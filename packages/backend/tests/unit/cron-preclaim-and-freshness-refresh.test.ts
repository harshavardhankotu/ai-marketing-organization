import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_PATH = ':memory:';
});

import fs from 'fs';
import os from 'os';
import path from 'path';
import { Hono } from 'hono';
import { getDb, closeDb } from '../../src/db/client.js';
import { apiRouter, resetLastCronDrainSummaryForTesting } from '../../src/routes/api.js';
import { app as rootApp, resetSitemapCacheForTesting } from '../../src/index.js';
import {
  AutomationRegistryEngine,
  draftVerifiedTelegramBuyerHook
} from '../../src/automation/automation-registry-engine.js';
import { DurableJobQueue } from '../../src/automation/durable-job-queue.js';
import { AutonomousDealDiscoveryEngine } from '../../src/commission/autonomous-deal-discovery-engine.js';
import { CommercialOpportunitySelector } from '../../src/commission/commercial-opportunity-selector.js';
import { CuelinksV3Client } from '../../src/commission/cuelinks-v3-client.js';
import { CuelinksSyncManager } from '../../src/commission/cuelinks-sync-manager.js';
import { GeminiProvider } from '../../src/ai/gemini-provider.js';
import { UnifiedQuotaService } from '../../src/quota/unified-quota-service.js';
import { AutonomousLearningEngine } from '../../src/audit/autonomous-learning-engine.js';
import {
  STATIC_SEED_PRICE_VERIFIED_AT,
  LAPTOP_SEED_PRICE_VERIFIED_AT
} from '../../src/commission/starter-deals.js';
import {
  StaticSiteGenerator,
  passesEditorialQualityGate,
  isFreshVerifiedDeal
} from '../../src/commission/static-site-generator.js';

describe('Cron Preclaim Unblock & Bounded Live Deal Freshness Refresh', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    closeDb();
    getDb();
    AutomationRegistryEngine.resetInstance();
    DurableJobQueue.resetInstance();
    AutonomousDealDiscoveryEngine.invalidateEligibleDealsCache();
    resetLastCronDrainSummaryForTesting();
    resetSitemapCacheForTesting();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it('1) POST /api/v1/cron/worker/claim-and-run with maxJobs=0 returns read-only queue count without mutating preclaim recovery', async () => {
    const db = getDb();
    const queue = DurableJobQueue.getInstance();

    // Seed a queued job, a blocked job, and an expired running lease
    db.prepare(`
      INSERT INTO automation_jobs (
        id, workflow_id, business_id, organization_id, idempotency_key,
        status, priority, payload_json, checkpoint_json, attempts, max_attempts,
        available_at, lease_expires_at, last_error, result_json, created_at, updated_at
      ) VALUES
        ('job_dry_q1', 'quota_health_checks', 'biz_platform_aro', 'org_owner_primary', 'dry_q1', 'QUEUED', 0, '{}', '{}', 0, 3, datetime('now', '-5 minutes'), NULL, NULL, '{}', datetime('now', '-2 hours'), datetime('now', '-2 hours')),
        ('job_dry_blk1', 'affiliate_offer_reconciliation', 'biz_platform_aro', 'org_owner_primary', 'dry_blk1', 'BLOCKED', 0, '{}', '{}', 1, 3, datetime('now', '-10 minutes'), NULL, 'TRANSIENT_ERR', '{}', datetime('now', '-1 hour'), datetime('now', '-1 hour')),
        ('job_dry_run1', 'payment_status_reconciliation', 'biz_platform_aro', 'org_owner_primary', 'dry_run1', 'RUNNING', 0, '{}', '{}', 1, 3, datetime('now', '-20 minutes'), datetime('now', '-5 minutes'), NULL, '{}', datetime('now', '-20 minutes'), datetime('now', '-20 minutes'))
    `).run();

    const recoverSpy = vi.spyOn(queue, 'recoverStaleAndBlockedJobs');
    const normSpy = vi.spyOn(queue, 'normalizeLegacyAvailableAtTimestamps');
    const leaseSpy = vi.spyOn(queue, 'recoverStaleLeases');
    const compactSpy = vi.spyOn(queue, 'compactStaleDuplicateQueueJobs');
    const enqueueSpy = vi.spyOn(queue, 'enqueueJobsBatch');
    const statsSpy = vi.spyOn(queue, 'getQueueStats');

    const app = new Hono();
    app.route('/api/v1', apiRouter);

    const res = await app.request('/api/v1/cron/worker/claim-and-run?budgetMs=15000&maxJobs=0', {
      method: 'POST',
      headers: { 'X-Cron-Secret': 'cron_ping_default_dev' }
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;

    expect(json.success).toBe(true);
    expect(json.dryRun).toBe(true);
    expect(json.readOnly).toBe(true);
    expect(json.message).toBe('DRY_PING_READ_ONLY');
    expect(json.claimed).toBe(false);
    expect(json.queueCountBefore).toBe(1);
    expect(json.queueCountAfter).toBe(1);
    expect(json.recoveryStats).toBeNull();
    expect(json.preclaimBudgetExhausted).toBe(false);

    // Zero mutating preclaim/recovery calls
    expect(recoverSpy).not.toHaveBeenCalled();
    expect(normSpy).not.toHaveBeenCalled();
    expect(leaseSpy).not.toHaveBeenCalled();
    expect(compactSpy).not.toHaveBeenCalled();
    expect(enqueueSpy).not.toHaveBeenCalled();
    expect(statsSpy).not.toHaveBeenCalled();

    // Verify zero DB mutations occurred on any seeded job
    const blkRow = db.prepare(`SELECT status FROM automation_jobs WHERE id = 'job_dry_blk1'`).get() as any;
    const runRow = db.prepare(`SELECT status FROM automation_jobs WHERE id = 'job_dry_run1'`).get() as any;
    expect(blkRow.status).toBe('BLOCKED');
    expect(runRow.status).toBe('RUNNING');
  });

  it('2) Preclaim bounds D1 query count (<= 6) and stops repeatedly blocked jobs from infinitely recycling', async () => {
    const db = getDb();
    const engine = AutomationRegistryEngine.getInstance();
    await engine.ensureInitialized(false, { skipQueueRecovery: true });
    const queue = DurableJobQueue.getInstance();

    // Seed:
    // - job_blk_cred: missing credential -> DEFERRED immediately (0 requeues)
    // - job_active_q + job_blk_dup: active workflow already queued -> duplicate BLOCKED superseded (0 requeues)
    // - job_blk_repeat: enabled workflow with transient block -> allowed 2 bounded auto-requeues (2nd with +30m cooldown), then terminally parked
    db.prepare(`
      INSERT INTO automation_jobs (
        id, workflow_id, business_id, organization_id, idempotency_key,
        status, priority, payload_json, checkpoint_json, attempts, max_attempts,
        available_at, last_error, result_json, created_at, updated_at
      ) VALUES
        ('job_blk_cred', 'affiliate_offer_reconciliation', 'biz_platform_aro', 'org_owner_primary', 'blk_cred_1', 'BLOCKED', 0, '{}', '{}', 1, 3, datetime('now'), 'CUELINKS_UNCONFIGURED: Set CUELINKS_API_KEY', '{}', datetime('now'), datetime('now')),
        ('job_active_q', 'quota_health_checks', 'biz_platform_aro', 'org_owner_primary', 'active_q_1', 'QUEUED', 0, '{}', '{}', 0, 3, datetime('now'), NULL, '{}', datetime('now'), datetime('now')),
        ('job_blk_dup', 'quota_health_checks', 'biz_platform_aro', 'org_owner_primary', 'blk_dup_1', 'BLOCKED', 0, '{}', '{}', 1, 3, datetime('now'), 'TRANSIENT_OLD_BLOCK', '{}', datetime('now'), datetime('now')),
        ('job_blk_repeat', 'payment_status_reconciliation', 'biz_platform_aro', 'org_owner_primary', 'blk_repeat_1', 'BLOCKED', 0, '{}', '{}', 1, 3, datetime('now'), 'UPSTREAM_503', '{}', datetime('now'), datetime('now'))
    `).run();

    // Measure SQL query count inside recoverStaleAndBlockedJobs on Drain 1
    const origPrepare = db.prepare.bind(db);
    let statementCount = 0;
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      statementCount++;
      return origPrepare(sql);
    }) as any);

    const rec1 = await queue.recoverStaleAndBlockedJobs({
      skipSystemDoctor: true,
      skipQueueStats: true,
      skipReschedule: true
    });
    prepareSpy.mockRestore();

    expect(rec1.deferredMissingCredentialCount).toBe(1);
    expect(rec1.requeuedActiveBlockedCount).toBe(1);
    expect(rec1.parkedBlockedLimitCount).toBe(0);

    const credRow = db.prepare(`SELECT status, last_error FROM automation_jobs WHERE id = 'job_blk_cred'`).get() as any;
    expect(credRow.status).toBe('DEFERRED');
    expect(credRow.last_error).toBe('DEFERRED_MISSING_CREDENTIAL:CUELINKS_API');

    const dupRow = db.prepare(`SELECT status, last_error FROM automation_jobs WHERE id = 'job_blk_dup'`).get() as any;
    expect(dupRow.status).toBe('DEFERRED');
    expect(dupRow.last_error).toBe('SUPERSEDED_BY_ACTIVE_QUEUED');

    const rep1 = db.prepare(`SELECT status, checkpoint_json FROM automation_jobs WHERE id = 'job_blk_repeat'`).get() as any;
    expect(rep1.status).toBe('QUEUED');
    expect(JSON.parse(rep1.checkpoint_json).blockedRequeueCount).toBe(1);

    // Clean pass (no blocked rows, no registry reset needed) must execute <= 4 queries
    let cleanStatementCount = 0;
    const cleanSpy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      cleanStatementCount++;
      return origPrepare(sql);
    }) as any);
    await queue.recoverStaleAndBlockedJobs({
      skipSystemDoctor: true,
      skipQueueStats: true,
      skipReschedule: true
    });
    cleanSpy.mockRestore();
    expect(cleanStatementCount).toBeLessThanOrEqual(6);
    expect(statementCount).toBeGreaterThan(0);

    // Simulate job_blk_repeat returning BLOCKED again -> Drain 2 applies 30-minute cooldown (blockedRequeueCount = 2)
    db.prepare(`UPDATE automation_jobs SET status = 'BLOCKED', last_error = 'UPSTREAM_503' WHERE id = 'job_blk_repeat'`).run();
    const rec2 = await queue.recoverStaleAndBlockedJobs({
      skipSystemDoctor: true,
      skipQueueStats: true,
      skipReschedule: true
    });
    expect(rec2.requeuedActiveBlockedCount).toBe(1);
    expect(rec2.parkedBlockedLimitCount).toBe(0);
    const rep2 = db.prepare(`SELECT status, checkpoint_json, available_at FROM automation_jobs WHERE id = 'job_blk_repeat'`).get() as any;
    expect(rep2.status).toBe('QUEUED');
    expect(JSON.parse(rep2.checkpoint_json).blockedRequeueCount).toBe(2);
    const availMs2 = new Date(`${String(rep2.available_at).replace(' ', 'T')}Z`).getTime();
    expect(availMs2).toBeGreaterThan(Date.now() + 20 * 60 * 1000);

    // Simulate job_blk_repeat returning BLOCKED a 3rd time -> Drain 3 terminally parks as DEFERRED (never recycles again!)
    db.prepare(`UPDATE automation_jobs SET status = 'BLOCKED', last_error = 'UPSTREAM_503' WHERE id = 'job_blk_repeat'`).run();
    const rec3 = await queue.recoverStaleAndBlockedJobs({
      skipSystemDoctor: true,
      skipQueueStats: true,
      skipReschedule: true
    });
    expect(rec3.requeuedActiveBlockedCount).toBe(0);
    expect(rec3.parkedBlockedLimitCount).toBe(1);
    const rep3 = db.prepare(`SELECT status, last_error FROM automation_jobs WHERE id = 'job_blk_repeat'`).get() as any;
    expect(rep3.status).toBe('DEFERRED');
    expect(rep3.last_error).toBe('BLOCKED_REQUEUE_LIMIT_EXCEEDED');

    // Drain 4 sees zero blocked jobs and zero requeues
    const rec4 = await queue.recoverStaleAndBlockedJobs({
      skipSystemDoctor: true,
      skipQueueStats: true,
      skipReschedule: true
    });
    expect(rec4.requeuedActiveBlockedCount).toBe(0);
    expect(rec4.parkedBlockedLimitCount).toBe(0);
  });

  it('3) Bounded affiliate_offer_reconciliation refreshes stale public_deals incrementally within budget and restores them to /sitemap.xml without changing starter-deals.ts', async () => {
    // Verify static seed timestamps in starter-deals.ts remain honest and untouched
    expect(STATIC_SEED_PRICE_VERIFIED_AT).toBe('2026-11-25T15:00:00.000Z');
    expect(LAPTOP_SEED_PRICE_VERIFIED_AT).toBe('2026-11-27T01:00:00.000Z');

    process.env.CUELINKS_API_KEY = 'test_cuelinks_freshness_key';
    process.env.CUELINKS_CHANNEL_ID = '331585';
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.INSTAGRAM_ACCESS_TOKEN;

    const db = getDb();
    const staleTs = '2026-11-25T15:00:00.000Z';

    // Seed 5 real-shape verified public_deals aged >7 days (matching the live production staleness state)
    const seededDeals = [1, 2, 3, 4, 5].map((n) => ({
      id: `deal_stale_live_${n}`,
      slug: `boat-airdopes-141-v${n}`,
      title: `boAt Airdopes 141 Wireless Earbuds Edition ${n}`,
      productUrl: `https://www.boat-lifestyle.com/products/airdopes-141-v${n}`,
      affiliateUrl: `https://linksredirect.com/?cid=331585&source=linkkit&url=${encodeURIComponent(`https://www.boat-lifestyle.com/products/airdopes-141-v${n}`)}`
    }));

    const insertSql = `
      INSERT INTO public_deals (
        id, slug, canonical_slug, title, brand, merchant, category, sector_code,
        product_url, affiliate_url, current_price_inr, currency, reference_price_inr,
        discount_percent, availability, verification_status, deal_kind, evidence_json,
        is_monetizable, discount_verification_type, next_recheck_at, last_verified_at,
        expiry_date, product_verified, affiliate_verified, created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, 'boAt', 'boAt Lifestyle', 'Electronics', 'SECTOR_B_ELECTRONICS',
        ?, ?, 569, 'INR', 599,
        5, 'IN_STOCK', 'AFFILIATE_VERIFIED', 'PRODUCT', ?,
        1, 'MERCHANT_VERIFIED', NULL, ?,
        NULL, 1, 1, ?, ?
      )
    `;
    for (const d of seededDeals) {
      db.prepare(insertSql).run(
        d.id,
        d.slug,
        d.slug,
        d.title,
        d.productUrl,
        d.affiliateUrl,
        JSON.stringify({
          isSeedFallback: false,
          affiliateNetwork: 'CUELINKS',
          affiliateCampaignId: '5010',
          priceHistory: [{ priceINR: 569, currentPriceINR: 569, observedAt: staleTs }]
        }),
        staleTs,
        staleTs,
        staleTs
      );
    }

    // Before reconciliation: 7-day Deals Freshness Guard strictly drops all 5 stale deals from /sitemap.xml
    const dealEngine = AutonomousDealDiscoveryEngine.getInstance();
    const eligibleBefore = await dealEngine.getEligiblePublicDeals({ limit: 50 });
    expect(eligibleBefore.deals.length).toBe(0);

    const sitemapBeforeRes = await rootApp.request('/sitemap.xml');
    expect(sitemapBeforeRes.status).toBe(200);
    const sitemapBeforeXml = await sitemapBeforeRes.text();
    for (const d of seededDeals) {
      expect(sitemapBeforeXml).not.toContain(`/deals/${d.slug}`);
    }

    // Mock live merchant probe & Cuelinks client
    const cuelinksClient = CuelinksV3Client.getInstance();
    vi.spyOn(cuelinksClient, 'isConfigured').mockReturnValue(true);
    vi.spyOn(cuelinksClient, 'convertLink').mockImplementation(async (req: any) => ({
      affiliated: true,
      tracking_url: `https://linksredirect.com/?cid=331585&source=linkkit&url=${encodeURIComponent(req.url)}`,
      campaign: { id: 4232, name: 'boAt Lifestyle' }
    }) as any);

    const syncMgr = CuelinksSyncManager.getInstance(cuelinksClient);
    vi.spyOn(syncMgr, 'getApprovedChannel').mockResolvedValue({
      approved: true,
      channel: { id: '331585', name: 'ARO Deals', url: 'https://ai-marketing-organization.onrender.com', status: 'active' }
    } as any);
    vi.spyOn(syncMgr, 'syncCuelinks').mockResolvedValue({
      success: true,
      status: { status: 'OK', offersRetrieved: 0, campaignsDiscovered: 1 },
      dealCandidates: []
    } as any);
    vi.spyOn(syncMgr, 'hydrateMissingCampaignPayoutsD1').mockResolvedValue({ syncedPublicDeals: 0 } as any);
    vi.spyOn(dealEngine, 'ingestLiveCuelinksOffers').mockResolvedValue({
      fetched: 0,
      ingested: 0,
      stoppedByBudget: false,
      monetizable: 0,
      categories: [],
      deals: []
    } as any);

    vi.spyOn(CommercialOpportunitySelector.getInstance(), 'probeMerchantProduct').mockResolvedValue({
      probed: true,
      status: 'IN_STOCK',
      httpStatus: 200,
      available: true,
      priceINR: 549,
      referencePriceINR: 599
    });

    const engine = AutomationRegistryEngine.getInstance();
    await engine.ensureInitialized(false, { skipQueueRecovery: true });

    // Cycle 1: Refreshes bounded batch of 4/5 deals inside a 20s clamped budget and commits incrementally
    const exec1 = await engine.executeWorkflow('affiliate_offer_reconciliation', 'CLOUDFLARE_CRON', 20000);
    expect(['COMPLETED', 'PARTIAL']).toContain(exec1.status);
    expect(exec1.resultSummary.staleDealsChecked).toBe(4);
    expect(exec1.resultSummary.staleDealsRefreshed).toBe(4);
    expect(exec1.resultSummary.staleDealsHasMore).toBe(true);
    expect(exec1.resultSummary.stageCheckpoints.freshness).toEqual(
      expect.objectContaining({
        status: 'PARTIAL_BATCH',
        checked: 4,
        refreshed: 4,
        failed: 0,
        outOfStock: 0,
        hasMoreStale: true
      })
    );

    // Verify 4 refreshed rows have updated last_verified_at, price=549, and appended priceHistory
    const nowMs = Date.now();
    const refreshedRows = db
      .prepare(`SELECT id, slug, current_price_inr, last_verified_at, evidence_json FROM public_deals WHERE datetime(last_verified_at) > datetime('now', '-1 hour')`)
      .all() as any[];
    expect(refreshedRows.length).toBe(4);
    for (const r of refreshedRows) {
      expect(Number(r.current_price_inr)).toBe(549);
      expect(nowMs - new Date(r.last_verified_at).getTime()).toBeLessThan(60 * 1000);
      const ev = JSON.parse(r.evidence_json || '{}');
      expect(Array.isArray(ev.priceHistory)).toBe(true);
      expect(ev.priceHistory.length).toBeGreaterThanOrEqual(2);
    }

    // Sitemap immediately restores all 4 freshly verified deals (while the 5th stale deal remains filtered out)
    const sitemapAfter1Res = await rootApp.request('/sitemap.xml');
    expect(sitemapAfter1Res.status).toBe(200);
    const sitemapAfter1Xml = await sitemapAfter1Res.text();
    for (const r of refreshedRows) {
      expect(sitemapAfter1Xml).toContain(`/deals/${r.slug}`);
    }
    const stillStaleRow = db
      .prepare(`SELECT slug FROM public_deals WHERE datetime(last_verified_at) <= datetime('now', '-1 hour')`)
      .get() as any;
    expect(stillStaleRow?.slug).toBeTruthy();
    expect(sitemapAfter1Xml).not.toContain(`/deals/${stillStaleRow.slug}`);

    // Cycle 2: Because Cycle 1 had remaining stale deals, daily checkpoint stayed open and Cycle 2 finishes the 5th deal
    const exec2 = await engine.executeWorkflow('affiliate_offer_reconciliation', 'CLOUDFLARE_CRON', 20000);
    expect(exec2.status).toBe('COMPLETED');
    expect(exec2.resultSummary.staleDealsChecked).toBe(1);
    expect(exec2.resultSummary.staleDealsRefreshed).toBe(1);
    expect(exec2.resultSummary.staleDealsHasMore).toBe(false);
    expect(exec2.resultSummary.stageCheckpoints.freshness).toEqual(
      expect.objectContaining({
        status: 'COMPLETED',
        checked: 1,
        refreshed: 1,
        failed: 0,
        outOfStock: 0,
        hasMoreStale: false
      })
    );

    const sitemapAfter2Res = await rootApp.request('/sitemap.xml');
    expect(sitemapAfter2Res.status).toBe(200);
    const sitemapAfter2Xml = await sitemapAfter2Res.text();
    for (const d of seededDeals) {
      expect(sitemapAfter2Xml).toContain(`/deals/${d.slug}`);
    }
  });

  it('4) refreshStalePublicDeals preserves last_verified_at on probe error/unparseable price, marks OUT_OF_STOCK & excludes from sitemap, and bumps last_verified_at only on full verification', async () => {
    const db = getDb();
    db.prepare(`DELETE FROM public_deals`).run();
    db.prepare(`DELETE FROM workflows WHERE workflow_type = 'PUBLIC_DEAL'`).run();
    AutonomousDealDiscoveryEngine.resetInstance();
    AutonomousDealDiscoveryEngine.invalidateEligibleDealsCache();
    const staleTs = '2026-11-25T15:00:00.000Z';

    const insertSql = `
      INSERT INTO public_deals (
        id, slug, canonical_slug, title, brand, merchant, category, sector_code,
        product_url, affiliate_url, current_price_inr, currency, reference_price_inr,
        discount_percent, availability, verification_status, deal_kind, evidence_json,
        is_monetizable, discount_verification_type, next_recheck_at, last_verified_at,
        expiry_date, product_verified, affiliate_verified, created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, 'boAt', 'boAt Lifestyle', 'Electronics', 'SECTOR_B_ELECTRONICS',
        ?, ?, 569, 'INR', 599,
        5, 'IN_STOCK', 'AFFILIATE_VERIFIED', 'PRODUCT', ?,
        1, 'MERCHANT_VERIFIED', NULL, ?,
        NULL, 1, ?, ?, ?
      )
    `;

    const cases = [
      { id: 'deal_sem_timeout', slug: 'boat-sem-timeout', url: 'https://www.boat-lifestyle.com/products/sem-timeout', aff: 1, track: 'https://linksredirect.com/?cid=331585&source=linkkit&url=https%3A%2F%2Fwww.boat-lifestyle.com%2Fproducts%2Fsem-timeout' },
      { id: 'deal_sem_noprice', slug: 'boat-sem-noprice', url: 'https://www.boat-lifestyle.com/products/sem-noprice', aff: 1, track: 'https://linksredirect.com/?cid=331585&source=linkkit&url=https%3A%2F%2Fwww.boat-lifestyle.com%2Fproducts%2Fsem-noprice' },
      { id: 'deal_sem_oos', slug: 'boat-sem-oos', url: 'https://www.boat-lifestyle.com/products/sem-oos', aff: 1, track: 'https://linksredirect.com/?cid=331585&source=linkkit&url=https%3A%2F%2Fwww.boat-lifestyle.com%2Fproducts%2Fsem-oos' },
      { id: 'deal_sem_verified', slug: 'boat-sem-verified', url: 'https://www.boat-lifestyle.com/products/sem-verified', aff: 1, track: 'https://linksredirect.com/?cid=331585&source=linkkit&url=https%3A%2F%2Fwww.boat-lifestyle.com%2Fproducts%2Fsem-verified' }
    ];

    for (const c of cases) {
      db.prepare(insertSql).run(
        c.id,
        c.slug,
        c.slug,
        `boAt Earbuds ${c.id}`,
        c.url,
        c.track,
        JSON.stringify({ isSeedFallback: false, affiliateNetwork: 'CUELINKS', affiliateCampaignId: '4232', priceHistory: [] }),
        staleTs,
        c.aff,
        staleTs,
        staleTs
      );
    }

    vi.spyOn(CommercialOpportunitySelector.getInstance(), 'probeMerchantProduct').mockImplementation(async (url: string) => {
      if (url.includes('sem-timeout')) {
        throw new Error('AbortError: merchant request timed out');
      }
      if (url.includes('sem-noprice')) {
        return { probed: true, status: 'IN_STOCK', httpStatus: 200, available: true, priceINR: undefined };
      }
      if (url.includes('sem-oos')) {
        return { probed: true, status: 'DEAD_OR_OUT_OF_STOCK', httpStatus: 200, available: false };
      }
      return { probed: true, status: 'IN_STOCK', httpStatus: 200, available: true, priceINR: 529, referencePriceINR: 599 };
    });

    const dealEngine = AutonomousDealDiscoveryEngine.getInstance();
    const res = await dealEngine.refreshStalePublicDeals({ limit: 4 });

    expect(res.checked).toBe(4);
    expect(res.refreshed).toBe(1);
    expect(res.outOfStock).toBe(1);
    expect(res.failed).toBe(2);
    expect(res.refreshedIds).toEqual(['deal_sem_verified']);

    const rowOf = (id: string) =>
      db.prepare(`SELECT availability, current_price_inr, last_verified_at, evidence_json FROM public_deals WHERE id = ?`).get(id) as any;

    // (a1) Timeout error: ONLY lastCheckedAt updated, last_verified_at untouched
    const rTimeout = rowOf('deal_sem_timeout');
    expect(rTimeout.last_verified_at).toBe(staleTs);
    expect(rTimeout.availability).toBe('IN_STOCK');
    const evTimeout = JSON.parse(rTimeout.evidence_json);
    expect(Date.now() - Date.parse(evTimeout.lastCheckedAt)).toBeLessThan(60_000);
    expect(evTimeout.lastProbeStatus).toBe('PROBE_ERROR');

    // (a2) Unparseable/missing price: ONLY lastCheckedAt updated, last_verified_at untouched
    const rNoPrice = rowOf('deal_sem_noprice');
    expect(rNoPrice.last_verified_at).toBe(staleTs);
    const evNoPrice = JSON.parse(rNoPrice.evidence_json);
    expect(Date.now() - Date.parse(evNoPrice.lastCheckedAt)).toBeLessThan(60_000);
    expect(evNoPrice.lastProbeStatus).toBe('UNPARSEABLE_PRICE');

    // (b) OUT_OF_STOCK: persisted as OUT_OF_STOCK, lastCheckedAt updated, last_verified_at NOT bumped
    const rOos = rowOf('deal_sem_oos');
    expect(rOos.availability).toBe('OUT_OF_STOCK');
    expect(rOos.last_verified_at).toBe(staleTs);
    const evOos = JSON.parse(rOos.evidence_json);
    expect(Date.now() - Date.parse(evOos.lastCheckedAt)).toBeLessThan(60_000);

    // (c) Fully verified deal: price, lastCheckedAt, and last_verified_at updated
    const rVerified = rowOf('deal_sem_verified');
    expect(rVerified.availability).toBe('IN_STOCK');
    expect(Number(rVerified.current_price_inr)).toBe(529);
    expect(Date.now() - Date.parse(rVerified.last_verified_at)).toBeLessThan(60_000);
    expect(Date.now() - Date.parse(JSON.parse(rVerified.evidence_json).lastCheckedAt)).toBeLessThan(60_000);

    // Public catalog & sitemap include ONLY the fully verified in-stock deal (OUT_OF_STOCK & failed deals excluded)
    const eligible = await dealEngine.getEligiblePublicDeals({ limit: 50 });
    expect(eligible.deals.map((d) => d.id)).toEqual(['deal_sem_verified']);

    const sitemapRes = await rootApp.request('/sitemap.xml');
    expect(sitemapRes.status).toBe(200);
    const sitemapXml = await sitemapRes.text();
    expect(sitemapXml).toContain('/deals/boat-sem-verified');
    expect(sitemapXml).not.toContain('/deals/boat-sem-oos');
    expect(sitemapXml).not.toContain('/deals/boat-sem-timeout');
    expect(sitemapXml).not.toContain('/deals/boat-sem-noprice');
  });

  it('5) Stalled response body (headers returned immediately, body hangs) aborts cleanly within end-to-end probe deadline, records stage telemetry, and still commits remaining deals', async () => {
    const db = getDb();
    db.prepare(`DELETE FROM public_deals`).run();
    db.prepare(`DELETE FROM workflows WHERE workflow_type = 'PUBLIC_DEAL'`).run();
    AutonomousDealDiscoveryEngine.resetInstance();
    AutonomousDealDiscoveryEngine.invalidateEligibleDealsCache();

    const staleTsOlder = '2026-11-24T10:00:00.000Z';
    const staleTsNewer = '2026-11-25T10:00:00.000Z';

    const insertSql = `
      INSERT INTO public_deals (
        id, slug, canonical_slug, title, brand, merchant, category, sector_code,
        product_url, affiliate_url, current_price_inr, currency, reference_price_inr,
        discount_percent, availability, verification_status, deal_kind, evidence_json,
        is_monetizable, discount_verification_type, next_recheck_at, last_verified_at,
        expiry_date, product_verified, affiliate_verified, created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, 'Plum', 'PlumGoodness', 'Skincare', 'SECTOR_G_LIFESTYLE',
        ?, ?, 599, 'INR', 699,
        14, 'IN_STOCK', 'AFFILIATE_VERIFIED', 'PRODUCT', ?,
        1, 'MERCHANT_VERIFIED', NULL, ?,
        NULL, 1, 1, ?, ?
      )
    `;

    db.prepare(insertSql).run(
      'deal_stalled_body_1',
      'plum-niacinamide-serum-stalled',
      'plum-niacinamide-serum-stalled',
      'Plum 10% Niacinamide Face Serum 30ml (Stalled Body)',
      'https://plumgoodness.com/products/niacinamide-stalled',
      'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fplumgoodness.com%2Fproducts%2Fniacinamide-stalled',
      JSON.stringify({ isSeedFallback: false, affiliateNetwork: 'CUELINKS', affiliateCampaignId: '4098', priceHistory: [] }),
      staleTsOlder,
      staleTsOlder,
      staleTsOlder
    );

    db.prepare(insertSql).run(
      'deal_healthy_after_stall_2',
      'plum-vitamin-c-serum-healthy',
      'plum-vitamin-c-serum-healthy',
      'Plum 15% Vitamin C Face Serum 30ml (Healthy)',
      'https://plumgoodness.com/products/vitamin-c-healthy',
      'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fplumgoodness.com%2Fproducts%2Fvitamin-c-healthy',
      JSON.stringify({ isSeedFallback: false, affiliateNetwork: 'CUELINKS', affiliateCampaignId: '4098', priceHistory: [] }),
      staleTsNewer,
      staleTsNewer,
      staleTsNewer
    );

    let canceledStalledBody = false;
    const mockFetch: typeof fetch = (async (input: any) => {
      const url = String(input);
      if (url.includes('niacinamide-stalled')) {
        // Headers arrive immediately, but body.text() hangs forever unless aborted by end-to-end deadline
        return {
          status: 200,
          ok: true,
          headers: new Headers({ 'content-type': 'application/json' }),
          body: {
            cancel: async () => {
              canceledStalledBody = true;
            }
          },
          text: () => new Promise<string>(() => {})
        } as any;
      }
      return {
        status: 200,
        ok: true,
        headers: new Headers({ 'content-type': 'application/json' }),
        text: async () => JSON.stringify({
          available: true,
          price: 54900,
          compare_at_price: 69900,
          variants: [{ id: 1, available: true, price: 54900, compare_at_price: 69900 }]
        })
      } as any;
    }) as any;

    const dealEngine = AutonomousDealDiscoveryEngine.getInstance();
    const startMs = Date.now();
    const res = await dealEngine.refreshStalePublicDeals({
      limit: 4,
      perProbeTimeoutMs: 180,
      deadlineMs: Date.now() + 4000,
      fetchFn: mockFetch
    });
    const elapsedMs = Date.now() - startMs;

    // Aborts stalled body cleanly near 180ms without hanging, and still commits the second deal
    expect(elapsedMs).toBeLessThan(2000);
    expect(canceledStalledBody).toBe(true);
    expect(res.checked).toBe(2);
    expect(res.refreshed).toBe(1);
    expect(res.failed).toBe(1);
    expect(res.refreshedIds).toEqual(['deal_healthy_after_stall_2']);

    expect(res.telemetry).toEqual(
      expect.objectContaining({
        probe_started: 2,
        response_headers_received: 2,
        body_read_completed: 1,
        stock_verified: 1,
        price_validated: 1,
        tracking_verified: 1,
        d1_committed: 1
      })
    );
    expect(res.telemetry.failures).toEqual([
      expect.objectContaining({
        dealId: 'deal_stalled_body_1',
        failedStage: 'body_read',
        reason: expect.stringContaining('PROBE_TIMEOUT')
      })
    ]);

    // Stalled deal kept original last_verified_at; healthy deal committed new price & fresh last_verified_at
    const rStalled = db.prepare(`SELECT last_verified_at FROM public_deals WHERE id = 'deal_stalled_body_1'`).get() as any;
    const rHealthy = db.prepare(`SELECT current_price_inr, last_verified_at FROM public_deals WHERE id = 'deal_healthy_after_stall_2'`).get() as any;
    expect(rStalled.last_verified_at).toBe(staleTsOlder);
    expect(Number(rHealthy.current_price_inr)).toBe(549);
    expect(Date.now() - Date.parse(rHealthy.last_verified_at)).toBeLessThan(60_000);
  });

  it('6) ingestLiveCuelinksOffers, passesEditorialQualityGate, and isFreshVerifiedDeal never fake lastVerifiedAt or fall back to lastCheckedAt', async () => {
    const db = getDb();
    db.prepare(`DELETE FROM public_deals`).run();
    AutonomousDealDiscoveryEngine.resetInstance();
    AutonomousDealDiscoveryEngine.invalidateEligibleDealsCache();

    const nowIso = new Date().toISOString();
    const staleIso = '2026-11-25T15:00:00.000Z';

    // Freshness & editorial gates must reject deals that only have lastCheckedAt (no lastVerifiedAt)
    const checkedOnlyDeal = {
      id: 'deal_checked_only',
      title: 'Minimalist 10% Niacinamide Face Serum 30ml',
      currentPriceINR: 599,
      availability: 'IN_STOCK',
      productVerified: true,
      affiliateVerified: true,
      isSeedFallback: false,
      lastCheckedAt: nowIso,
      lastVerifiedAt: undefined
    };
    expect(passesEditorialQualityGate(checkedOnlyDeal)).toBe(false);
    expect(isFreshVerifiedDeal(checkedOnlyDeal)).toBe(false);

    // Stale lastVerifiedAt + fresh lastCheckedAt must still FAIL isFreshVerifiedDeal
    const staleVerifiedFreshCheck = {
      ...checkedOnlyDeal,
      lastVerifiedAt: staleIso,
      lastCheckedAt: nowIso
    };
    expect(passesEditorialQualityGate(staleVerifiedFreshCheck)).toBe(true);
    expect(isFreshVerifiedDeal(staleVerifiedFreshCheck)).toBe(false);

    // Positive control: fresh lastVerifiedAt + IN_STOCK + priceINR > 0 passes both
    const trulyFreshDeal = {
      ...checkedOnlyDeal,
      lastVerifiedAt: nowIso
    };
    expect(passesEditorialQualityGate(trulyFreshDeal)).toBe(true);
    expect(isFreshVerifiedDeal(trulyFreshDeal)).toBe(true);

    // Raw Cuelinks feed ingestion must NEVER stamp lastVerifiedAt or productVerified: true
    process.env.CUELINKS_API_KEY = 'test_cuelinks_ingest_key';
    process.env.CUELINKS_CHANNEL_ID = '331585';
    const cuelinksClient = CuelinksV3Client.getInstance();
    vi.spyOn(cuelinksClient, 'isConfigured').mockReturnValue(true);
    vi.spyOn(cuelinksClient, 'searchCampaigns').mockResolvedValue({ campaigns: [] } as any);
    vi.spyOn(cuelinksClient, 'convertLink').mockImplementation(async (req: any) => ({
      affiliated: true,
      tracking_url: `https://linksredirect.com/?cid=331585&source=linkkit&url=${encodeURIComponent(req.url)}`,
      campaign: { id: 5010, name: 'BeMinimalist' }
    }) as any);
    vi.spyOn(cuelinksClient as any, 'getLiveOffers').mockResolvedValue({
      offers: [
        {
          id: 991001,
          title: 'Plum Skincare Flat 20% Off Coupon Offer ₹599',
          campaign_name: 'PlumGoodness',
          campaign_id: 4098,
          categories: ['Health & Beauty'],
          url: 'https://plumgoodness.com/products/raw-feed-offer',
          tracking_url: 'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fplumgoodness.com%2Fproducts%2Fraw-feed-offer',
          coupon_code: 'PLUM20'
        },
        {
          id: 991002,
          title: 'Minimalist Niacinamide Serum Direct Feed ₹549',
          campaign_name: 'BeMinimalist',
          campaign_id: 5010,
          categories: ['Skincare'],
          discount_price: 549,
          original_price: 699,
          url: 'https://beminimalist.co/products/raw-feed-serum',
          tracking_url: 'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fbeminimalist.co%2Fproducts%2Fraw-feed-serum'
        }
      ]
    } as any);
    vi.spyOn(CuelinksSyncManager.getInstance(cuelinksClient), 'getApprovedChannel').mockResolvedValue({
      approved: true,
      channel: { id: '331585', name: 'ARO', approval_status: 'approved' }
    } as any);

    const dealEngine = AutonomousDealDiscoveryEngine.getInstance();
    const ingestRes = await dealEngine.ingestLiveCuelinksOffers({ maxPages: 1, maxIngest: 5, client: cuelinksClient });
    expect(ingestRes.ingested).toBe(2);
    for (const ingestedDeal of ingestRes.deals) {
      expect(ingestedDeal.lastVerifiedAt).toBeUndefined();
      expect(ingestedDeal.productVerified).toBe(false);
      expect(ingestedDeal.lastCheckedAt).toBeTruthy();
      expect(passesEditorialQualityGate(ingestedDeal)).toBe(false);
      expect(isFreshVerifiedDeal(ingestedDeal)).toBe(false);
    }

    // Persisted DB rows from raw feed ingestion must have last_verified_at IS NULL and product_verified = 0
    const dbRows = db.prepare(`SELECT id, last_verified_at, product_verified FROM public_deals`).all() as any[];
    expect(dbRows.length).toBeGreaterThanOrEqual(1);
    for (const r of dbRows) {
      expect(r.last_verified_at).toBeNull();
      expect(Number(r.product_verified)).toBe(0);
    }

    // Raw Cuelinks feed rows must NEVER leak into public eligible deals or queryPublicDeals
    const eligible = await dealEngine.getEligiblePublicDeals({ limit: 50 });
    expect(eligible.deals.length).toBe(0);
    const queried = dealEngine.queryPublicDeals({ limit: 50 });
    expect(queried.deals.length).toBe(0);
  });

  it('7) refreshStalePublicDeals prioritizes Tier-1 skincare serums under ₹800 and Tier-2 budget laptops ahead of older unrelated Tier-3 items', async () => {
    const db = getDb();
    db.prepare(`DELETE FROM public_deals`).run();
    db.prepare(`DELETE FROM workflows WHERE workflow_type = 'PUBLIC_DEAL'`).run();
    AutonomousDealDiscoveryEngine.resetInstance();
    AutonomousDealDiscoveryEngine.invalidateEligibleDealsCache();

    const insertSql = `
      INSERT INTO public_deals (
        id, slug, canonical_slug, title, brand, merchant, category, sector_code,
        product_url, affiliate_url, current_price_inr, currency, reference_price_inr,
        discount_percent, availability, verification_status, deal_kind, evidence_json,
        is_monetizable, discount_verification_type, next_recheck_at, last_verified_at,
        expiry_date, product_verified, affiliate_verified, created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, 'INR', ?,
        10, 'IN_STOCK', 'AFFILIATE_VERIFIED', 'PRODUCT', ?,
        1, 'MERCHANT_VERIFIED', NULL, ?,
        NULL, 1, 1, ?, ?
      )
    `;

    // Older Tier-3 items (2026-11-10) should NOT beat newer-stale Tier-1 serums (2026-11-25) or Tier-2 laptops (2026-11-27)
    const fixtures = [
      {
        id: 'deal_tier3_boat_earbuds',
        slug: 'boat-airdopes-141-earbuds',
        title: 'boAt Airdopes 141 Wireless Earbuds Bluetooth',
        brand: 'boAt',
        merchant: 'boAt Lifestyle',
        category: 'Electronics',
        sector: 'SECTOR_B_ELECTRONICS',
        url: 'https://www.boat-lifestyle.com/products/airdopes-141',
        price: 1299,
        mrp: 1999,
        verifiedAt: '2026-11-10T08:00:00.000Z'
      },
      {
        id: 'deal_tier3_wellbeing_nutrition',
        slug: 'wellbeing-nutrition-marine-collagen',
        title: 'Wellbeing Nutrition Marine Collagen Supplement Powder',
        brand: 'Wellbeing Nutrition',
        merchant: 'Wellbeing Nutrition',
        category: 'Health & Beauty',
        sector: 'SECTOR_G_LIFESTYLE',
        url: 'https://wellbeingnutrition.com/products/marine-collagen',
        price: 699,
        mrp: 799,
        verifiedAt: '2026-11-11T08:00:00.000Z'
      },
      {
        id: 'deal_tier2_acer_laptop',
        slug: 'acer-aspire-lite-ryzen-5-laptop',
        title: 'Acer Aspire Lite AMD Ryzen 5 16GB RAM 512GB SSD Laptop',
        brand: 'Acer',
        merchant: 'Acer India',
        category: 'Electronics',
        sector: 'SECTOR_B_ELECTRONICS',
        url: 'https://store.acer.com/en-in/acer-aspire-lite-ryzen-5-laptop',
        price: 42999,
        mrp: 52999,
        verifiedAt: '2026-11-27T01:00:00.000Z'
      },
      {
        id: 'deal_tier1_vitamin_c_serum',
        slug: 'dot-and-key-vitamin-c-serum-30ml',
        title: 'Dot & Key 10% Vitamin C + E Super Bright Face Serum 30ml',
        brand: 'Dot & Key',
        merchant: 'Dot & Key',
        category: 'Skincare & Beauty',
        sector: 'SECTOR_G_LIFESTYLE',
        url: 'https://www.dotandkey.com/products/vitamin-c-e-super-bright-face-serum',
        price: 549,
        mrp: 695,
        verifiedAt: '2026-11-25T16:00:00.000Z'
      },
      {
        id: 'deal_tier1_niacinamide_serum',
        slug: 'minimalist-niacinamide-10-serum-30ml',
        title: 'Minimalist 10% Niacinamide Face Serum 30ml',
        brand: 'Minimalist',
        merchant: 'BeMinimalist',
        category: 'Skincare & Beauty',
        sector: 'SECTOR_G_LIFESTYLE',
        url: 'https://beminimalist.co/products/niacinamide-10-face-serum',
        price: 599,
        mrp: 699,
        verifiedAt: '2026-11-25T15:00:00.000Z'
      }
    ];

    for (const f of fixtures) {
      db.prepare(insertSql).run(
        f.id,
        f.slug,
        f.slug,
        f.title,
        f.brand,
        f.merchant,
        f.category,
        f.sector,
        f.url,
        `https://linksredirect.com/?cid=331585&url=${encodeURIComponent(f.url)}`,
        f.price,
        f.mrp,
        JSON.stringify({ isSeedFallback: false, affiliateNetwork: 'CUELINKS', affiliateCampaignId: '5010', priceHistory: [] }),
        f.verifiedAt,
        f.verifiedAt,
        f.verifiedAt
      );
    }

    const probedOrder: string[] = [];
    vi.spyOn(CommercialOpportunitySelector.getInstance(), 'probeMerchantProduct').mockImplementation(async (url: string) => {
      probedOrder.push(url);
      return {
        probed: true,
        status: 'IN_STOCK',
        httpStatus: 200,
        available: true,
        priceINR: url.includes('store.acer.com') ? 41999 : 549,
        referencePriceINR: url.includes('store.acer.com') ? 52999 : 699
      };
    });

    const dealEngine = AutonomousDealDiscoveryEngine.getInstance();
    // Batch limit 3 must pick BOTH Tier-1 skincare serums (oldest first) + Tier-2 budget laptop, BEFORE older boAt / Wellbeing Nutrition
    const res1 = await dealEngine.refreshStalePublicDeals({ limit: 3 });
    expect(res1.refreshed).toBe(3);
    expect(res1.refreshedIds).toEqual([
      'deal_tier1_niacinamide_serum',
      'deal_tier1_vitamin_c_serum',
      'deal_tier2_acer_laptop'
    ]);
    expect(probedOrder[0]).toContain('beminimalist.co');
    expect(probedOrder[1]).toContain('dotandkey.com');
    expect(probedOrder[2]).toContain('store.acer.com');

    // Now that Tiers 1-2 are fresh within 7 days, next batch refreshes the remaining Tier-3 items (oldest first)
    const res2 = await dealEngine.refreshStalePublicDeals({ limit: 3 });
    expect(res2.refreshed).toBe(2);
    expect(res2.refreshedIds).toEqual([
      'deal_tier3_boat_earbuds',
      'deal_tier3_wellbeing_nutrition'
    ]);
  });

  it('8) Re-ingesting an unverified raw Cuelinks feed row NEVER overwrites existing product_verified=1, last_verified_at, positive price, or availability', async () => {
    const db = getDb();
    db.prepare(`DELETE FROM public_deals`).run();
    db.prepare(`DELETE FROM workflows WHERE workflow_type = 'PUBLIC_DEAL'`).run();
    AutonomousDealDiscoveryEngine.resetInstance();
    AutonomousDealDiscoveryEngine.invalidateEligibleDealsCache();

    const verifiedAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();
    const productUrl = 'https://beminimalist.co/products/niacinamide-10-verified-keep';
    const affiliateUrl = `https://linksredirect.com/?cid=331585&url=${encodeURIComponent(productUrl)}`;

    db.prepare(`
      INSERT INTO public_deals (
        id, slug, canonical_slug, title, brand, merchant, category, sector_code,
        product_url, affiliate_url, current_price_inr, currency, reference_price_inr,
        discount_percent, availability, verification_status, deal_kind, evidence_json,
        is_monetizable, discount_verification_type, next_recheck_at, last_verified_at,
        expiry_date, product_verified, affiliate_verified, created_at, updated_at
      ) VALUES (
        'deal_verified_existing_1', 'minimalist-niacinamide-verified-keep', 'minimalist-niacinamide-verified-keep',
        'Minimalist 10% Niacinamide Face Serum 30ml', 'Minimalist', 'BeMinimalist', 'Skincare', 'HEALTH_SKINCARE',
        ?, ?, 549, 'INR', 599,
        8, 'IN_STOCK', 'AFFILIATE_VERIFIED', 'PRODUCT', ?,
        1, 'MERCHANT_VERIFIED', NULL, ?,
        NULL, 1, 1, ?, ?
      )
    `).run(
      productUrl,
      affiliateUrl,
      JSON.stringify({ isSeedFallback: false, affiliateNetwork: 'CUELINKS', affiliateCampaignId: '5010', priceHistory: [{ priceINR: 549, observedAt: verifiedAt }] }),
      verifiedAt,
      verifiedAt,
      verifiedAt
    );

    const dealEngine = AutonomousDealDiscoveryEngine.getInstance();

    // (a) Direct ON CONFLICT(id) upsert with an unverified row must preserve verified columns
    await (dealEngine as any).persistDealToD1(
      {
        id: 'deal_verified_existing_1',
        slug: 'minimalist-niacinamide-verified-keep',
        canonicalSlug: 'minimalist-niacinamide-verified-keep',
        dealKind: 'OFFER',
        title: 'Minimalist Offer Raw Feed Row',
        brand: 'Minimalist',
        merchant: 'BeMinimalist',
        category: 'Skincare',
        sectorCode: 'HEALTH_SKINCARE',
        productUrl,
        trackingUrl: affiliateUrl,
        currentPriceINR: 0,
        referencePriceINR: 0,
        currency: 'INR',
        verifiedDiscountPercent: 0,
        availability: 'UNKNOWN',
        verificationStatus: 'AFFILIATE_VERIFIED',
        discountVerificationType: 'UNVERIFIED_OFFER',
        isMonetizable: false,
        productVerified: false,
        affiliateVerified: false,
        lastVerifiedAt: undefined,
        lastCheckedAt: new Date().toISOString(),
        observedAt: new Date().toISOString(),
        rejectionReasons: [],
        evidenceJson: { source: 'raw_feed_conflict' }
      },
      'org_owner_primary',
      'biz_platform_aro',
      { skipEvidenceRead: true }
    );

    const afterDirectConflict = db
      .prepare(`SELECT product_verified, last_verified_at, current_price_inr, availability, affiliate_verified FROM public_deals WHERE id = 'deal_verified_existing_1'`)
      .get() as any;
    expect(Number(afterDirectConflict.product_verified)).toBe(1);
    expect(afterDirectConflict.last_verified_at).toBe(verifiedAt);
    expect(Number(afterDirectConflict.current_price_inr)).toBe(549);
    expect(afterDirectConflict.availability).toBe('IN_STOCK');
    expect(Number(afterDirectConflict.affiliate_verified)).toBe(1);

    // (b) Re-ingesting via ingestLiveCuelinksOffers with a DIFFERENT deal_cl_* ID for the SAME product_url preserves verified state
    process.env.CUELINKS_API_KEY = 'test_cuelinks_upsert_key';
    process.env.CUELINKS_CHANNEL_ID = '331585';
    const cuelinksClient = CuelinksV3Client.getInstance();
    vi.spyOn(cuelinksClient, 'isConfigured').mockReturnValue(true);
    vi.spyOn(cuelinksClient, 'searchCampaigns').mockResolvedValue({ campaigns: [] } as any);
    vi.spyOn(cuelinksClient, 'convertLink').mockResolvedValue({
      affiliated: true,
      tracking_url: affiliateUrl,
      campaign: { id: 5010, name: 'BeMinimalist' }
    } as any);
    vi.spyOn(cuelinksClient as any, 'getLiveOffers').mockResolvedValue({
      offers: [
        {
          id: 992001,
          title: 'Minimalist Flat 10% Off Feed Row',
          campaign_name: 'BeMinimalist',
          campaign_id: 5010,
          categories: ['Skincare'],
          url: `${productUrl}/`,
          tracking_url: affiliateUrl
        }
      ]
    } as any);
    vi.spyOn(CuelinksSyncManager.getInstance(cuelinksClient), 'getApprovedChannel').mockResolvedValue({
      approved: true,
      channel: { id: '331585', name: 'ARO', approval_status: 'approved' }
    } as any);

    await dealEngine.ingestLiveCuelinksOffers({ maxPages: 1, maxIngest: 5, client: cuelinksClient });

    const rowsAfterIngest = db
      .prepare(`SELECT id, product_verified, last_verified_at, current_price_inr, availability FROM public_deals WHERE LOWER(RTRIM(product_url, '/')) = LOWER(RTRIM(?, '/'))`)
      .all(productUrl) as any[];
    expect(rowsAfterIngest.length).toBeGreaterThanOrEqual(1);
    for (const r of rowsAfterIngest) {
      expect(Number(r.product_verified)).toBe(1);
      expect(r.last_verified_at).toBe(verifiedAt);
      expect(Number(r.current_price_inr)).toBe(549);
      expect(r.availability).toBe('IN_STOCK');
    }
  });

  it('9) affiliate_offer_reconciliation runs controlled raw-feed handoff (<=3 approved-host Tier-1 rows), promotes only live-verified items, and reports rawFeedProbed/rawFeedPromoted', async () => {
    const db = getDb();
    db.prepare(`DELETE FROM public_deals`).run();
    db.prepare(`DELETE FROM workflows WHERE workflow_type = 'PUBLIC_DEAL'`).run();
    AutonomousDealDiscoveryEngine.resetInstance();
    AutonomousDealDiscoveryEngine.invalidateEligibleDealsCache();

    process.env.CUELINKS_API_KEY = 'test_cuelinks_handoff_key';
    process.env.CUELINKS_CHANNEL_ID = '331585';
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.INSTAGRAM_ACCESS_TOKEN;

    const createdAt = '2026-12-01T10:00:00.000Z';
    const insertRawSql = `
      INSERT INTO public_deals (
        id, slug, canonical_slug, title, brand, merchant, category, sector_code,
        product_url, affiliate_url, current_price_inr, currency, reference_price_inr,
        discount_percent, availability, verification_status, deal_kind, evidence_json,
        is_monetizable, discount_verification_type, next_recheck_at, last_verified_at,
        expiry_date, product_verified, affiliate_verified, created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, ?, 'INR', ?,
        0, 'UNKNOWN', 'AFFILIATE_VERIFIED', 'OFFER', ?,
        0, 'UNVERIFIED_OFFER', NULL, NULL,
        NULL, 0, 1, ?, ?
      )
    `;

    // Seed 5 unverified raw rows:
    // - 3 approved-host Tier-1 skincare serums (2 succeed live probe, 1 fails probe)
    // - 1 unapproved host skincare serum (must be skipped)
    // - 1 approved-host Tier-3 item (must be deferred behind the 3 Tier-1 rows due to limit=3)
    const rawFixtures = [
      {
        id: 'deal_cl_raw_t1_ok_1',
        slug: 'raw-minimalist-niacinamide-serum',
        title: 'Minimalist 10% Niacinamide Face Serum 30ml',
        brand: 'Minimalist',
        merchant: 'BeMinimalist',
        category: 'Skincare',
        sector: 'SECTOR_G_LIFESTYLE',
        url: 'https://beminimalist.co/products/raw-handoff-niacinamide',
        price: 549,
        mrp: 599
      },
      {
        id: 'deal_cl_raw_t1_ok_2',
        slug: 'raw-plum-vitamin-c-serum',
        title: 'Plum 15% Vitamin C Face Serum 30ml',
        brand: 'Plum',
        merchant: 'PlumGoodness',
        category: 'Skincare',
        sector: 'SECTOR_G_LIFESTYLE',
        url: 'https://plumgoodness.com/products/raw-handoff-vitc',
        price: 595,
        mrp: 699
      },
      {
        id: 'deal_cl_raw_t1_fail_3',
        slug: 'raw-dotandkey-salicylic-serum',
        title: 'Dot & Key 2% Salicylic Acid Face Serum 30ml',
        brand: 'Dot & Key',
        merchant: 'Dot & Key',
        category: 'Skincare',
        sector: 'SECTOR_G_LIFESTYLE',
        url: 'https://www.dotandkey.com/products/raw-handoff-fail',
        price: 525,
        mrp: 595
      },
      {
        id: 'deal_cl_raw_unapproved_host',
        slug: 'raw-unapproved-serum',
        title: 'Random Brand 10% Niacinamide Face Serum 30ml',
        brand: 'Random',
        merchant: 'UnapprovedShop',
        category: 'Skincare',
        sector: 'SECTOR_G_LIFESTYLE',
        url: 'https://random-unapproved-shop.example/products/niacinamide-serum',
        price: 499,
        mrp: 699
      },
      {
        id: 'deal_cl_raw_t3_extra',
        slug: 'raw-boat-earbuds-extra',
        title: 'boAt Airdopes Wireless Earbuds',
        brand: 'boAt',
        merchant: 'boAt Lifestyle',
        category: 'Electronics',
        sector: 'SECTOR_B_ELECTRONICS',
        url: 'https://www.boat-lifestyle.com/products/raw-handoff-earbuds',
        price: 1299,
        mrp: 1999
      }
    ];

    for (const f of rawFixtures) {
      db.prepare(insertRawSql).run(
        f.id,
        f.slug,
        f.slug,
        f.title,
        f.brand,
        f.merchant,
        f.category,
        f.sector,
        f.url,
        `https://linksredirect.com/?cid=331585&url=${encodeURIComponent(f.url)}`,
        f.price,
        f.mrp,
        JSON.stringify({ isSeedFallback: false, affiliateNetwork: 'CUELINKS', affiliateCampaignId: '5010', source: 'cuelinks_live_feed' }),
        createdAt,
        createdAt
      );
    }

    const dealEngine = AutonomousDealDiscoveryEngine.getInstance();
    const cuelinksClient = CuelinksV3Client.getInstance();
    vi.spyOn(cuelinksClient, 'isConfigured').mockReturnValue(true);
    vi.spyOn(cuelinksClient, 'convertLink').mockImplementation(async (req: any) => ({
      affiliated: true,
      tracking_url: `https://linksredirect.com/?cid=331585&url=${encodeURIComponent(req.url)}`,
      campaign: { id: 5010, name: 'CuelinksMerchant' }
    }) as any);
    const syncMgr = CuelinksSyncManager.getInstance(cuelinksClient);
    vi.spyOn(syncMgr, 'getApprovedChannel').mockResolvedValue({
      approved: true,
      channel: { id: '331585', name: 'ARO Deals', approval_status: 'approved' }
    } as any);
    vi.spyOn(syncMgr, 'syncCuelinks').mockResolvedValue({
      success: true,
      status: { status: 'OK', offersRetrieved: 0, campaignsDiscovered: 1 },
      dealCandidates: []
    } as any);
    vi.spyOn(syncMgr, 'hydrateMissingCampaignPayoutsD1').mockResolvedValue({ syncedPublicDeals: 0 } as any);
    vi.spyOn(dealEngine, 'ingestLiveCuelinksOffers').mockResolvedValue({
      fetched: 0,
      ingested: 0,
      stoppedByBudget: false,
      monetizable: 0,
      categories: [],
      deals: []
    } as any);

    const probedUrls: string[] = [];
    vi.spyOn(CommercialOpportunitySelector.getInstance(), 'probeMerchantProduct').mockImplementation(async (url: string) => {
      probedUrls.push(url);
      if (url.includes('raw-handoff-fail')) {
        return { probed: true, status: 'IN_STOCK', httpStatus: 200, available: true, priceINR: undefined };
      }
      return { probed: true, status: 'IN_STOCK', httpStatus: 200, available: true, priceINR: 539, referencePriceINR: 699 };
    });

    const engine = AutomationRegistryEngine.getInstance();
    await engine.ensureInitialized(false, { skipQueueRecovery: true });

    const exec = await engine.executeWorkflow('affiliate_offer_reconciliation', 'CLOUDFLARE_CRON', 20000);
    expect(['COMPLETED', 'PARTIAL']).toContain(exec.status);
    expect(exec.resultSummary.stageCheckpoints.freshness).toEqual(
      expect.objectContaining({
        rawFeedProbed: 3,
        rawFeedPromoted: 2
      })
    );
    expect(probedUrls.length).toBe(3);
    expect(probedUrls.some((u) => u.includes('random-unapproved-shop.example'))).toBe(false);
    expect(probedUrls.some((u) => u.includes('boat-lifestyle.com'))).toBe(false);

    // Promoted rows have product_verified=1, current_price_inr=539, availability='IN_STOCK', fresh last_verified_at
    const ok1 = db.prepare(`SELECT product_verified, current_price_inr, availability, last_verified_at FROM public_deals WHERE id = 'deal_cl_raw_t1_ok_1'`).get() as any;
    const ok2 = db.prepare(`SELECT product_verified, current_price_inr, availability, last_verified_at FROM public_deals WHERE id = 'deal_cl_raw_t1_ok_2'`).get() as any;
    expect(Number(ok1.product_verified)).toBe(1);
    expect(Number(ok1.current_price_inr)).toBe(539);
    expect(ok1.availability).toBe('IN_STOCK');
    expect(Date.now() - Date.parse(ok1.last_verified_at)).toBeLessThan(60_000);
    expect(Number(ok2.product_verified)).toBe(1);
    expect(Number(ok2.current_price_inr)).toBe(539);

    // Failed raw row remains unverified (product_verified=0, last_verified_at IS NULL) while tracking last_checked_at & consecutiveProbeFailures=1
    const failedRow = db.prepare(`SELECT product_verified, last_verified_at, evidence_json FROM public_deals WHERE id = 'deal_cl_raw_t1_fail_3'`).get() as any;
    expect(Number(failedRow.product_verified)).toBe(0);
    expect(failedRow.last_verified_at).toBeNull();
    const failEv = JSON.parse(failedRow.evidence_json || '{}');
    expect(failEv.last_checked_at).toBeTruthy();
    expect(failEv.consecutiveProbeFailures).toBe(1);

    // Unapproved host row untouched
    const unapprovedRow = db.prepare(`SELECT product_verified, last_verified_at FROM public_deals WHERE id = 'deal_cl_raw_unapproved_host'`).get() as any;
    expect(Number(unapprovedRow.product_verified)).toBe(0);
    expect(unapprovedRow.last_verified_at).toBeNull();
  });

  it('10) Failure rotation uses last_checked_at so broken deals do not starve healthy ones, parks after 3 consecutive failures for 24h, and resets on recovery', async () => {
    const db = getDb();
    db.prepare(`DELETE FROM public_deals`).run();
    db.prepare(`DELETE FROM workflows WHERE workflow_type = 'PUBLIC_DEAL'`).run();
    AutonomousDealDiscoveryEngine.resetInstance();
    AutonomousDealDiscoveryEngine.invalidateEligibleDealsCache();

    const olderStaleTs = '2026-11-20T10:00:00.000Z';
    const newerStaleTs = '2026-11-25T10:00:00.000Z';
    const insertSql = `
      INSERT INTO public_deals (
        id, slug, canonical_slug, title, brand, merchant, category, sector_code,
        product_url, affiliate_url, current_price_inr, currency, reference_price_inr,
        discount_percent, availability, verification_status, deal_kind, evidence_json,
        is_monetizable, discount_verification_type, next_recheck_at, last_verified_at,
        expiry_date, product_verified, affiliate_verified, created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, 'Minimalist', 'BeMinimalist', 'Skincare', 'SECTOR_G_LIFESTYLE',
        ?, ?, 569, 'INR', 599,
        5, 'IN_STOCK', 'AFFILIATE_VERIFIED', 'PRODUCT', ?,
        1, 'MERCHANT_VERIFIED', NULL, ?,
        NULL, 1, 1, ?, ?
      )
    `;

    db.prepare(insertSql).run(
      'deal_rot_fail',
      'minimalist-rot-fail-serum',
      'minimalist-rot-fail-serum',
      'Minimalist 10% Niacinamide Face Serum 30ml (Flaky)',
      'https://beminimalist.co/products/rot-fail',
      'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fbeminimalist.co%2Fproducts%2Frot-fail',
      JSON.stringify({ isSeedFallback: false, affiliateNetwork: 'CUELINKS', affiliateCampaignId: '5010', priceHistory: [] }),
      olderStaleTs,
      olderStaleTs,
      olderStaleTs
    );
    db.prepare(insertSql).run(
      'deal_rot_good',
      'minimalist-rot-good-serum',
      'minimalist-rot-good-serum',
      'Minimalist 16% Vitamin C Face Serum 30ml (Healthy)',
      'https://beminimalist.co/products/rot-good',
      'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fbeminimalist.co%2Fproducts%2Frot-good',
      JSON.stringify({ isSeedFallback: false, affiliateNetwork: 'CUELINKS', affiliateCampaignId: '5010', priceHistory: [] }),
      newerStaleTs,
      newerStaleTs,
      newerStaleTs
    );

    let failMode = true;
    const probedUrls: string[] = [];
    vi.spyOn(CommercialOpportunitySelector.getInstance(), 'probeMerchantProduct').mockImplementation(async (url: string) => {
      probedUrls.push(url);
      if (url.includes('rot-fail') && failMode) {
        throw new Error('HTTP 503 merchant upstream error');
      }
      return { probed: true, status: 'IN_STOCK', httpStatus: 200, available: true, priceINR: 549, referencePriceINR: 599 };
    });

    const dealEngine = AutonomousDealDiscoveryEngine.getInstance();

    // Run 1 (limit=1): picks older deal_rot_fail -> fails -> records last_checked_at & consecutiveProbeFailures=1; last_verified_at untouched
    const run1 = await dealEngine.refreshStalePublicDeals({ limit: 1, concurrency: 1 });
    expect(run1.checked).toBe(1);
    expect(run1.failed).toBe(1);
    expect(probedUrls[0]).toContain('rot-fail');

    const failAfter1 = db.prepare(`SELECT last_verified_at, evidence_json FROM public_deals WHERE id = 'deal_rot_fail'`).get() as any;
    expect(failAfter1.last_verified_at).toBe(olderStaleTs);
    const ev1 = JSON.parse(failAfter1.evidence_json || '{}');
    expect(ev1.last_checked_at).toBeTruthy();
    expect(ev1.consecutiveProbeFailures).toBe(1);
    expect(ev1.probeParkedUntil).toBeNull();

    // Run 2 (limit=1): rotates past recently checked deal_rot_fail and refreshes healthy deal_rot_good!
    const run2 = await dealEngine.refreshStalePublicDeals({ limit: 1, concurrency: 1 });
    expect(run2.checked).toBe(1);
    expect(run2.refreshed).toBe(1);
    expect(run2.refreshedIds).toEqual(['deal_rot_good']);
    expect(probedUrls[1]).toContain('rot-good');

    // Run 3 & Run 4: deal_rot_fail fails 2 more times -> hits 3 consecutive failures -> parked for 24h!
    const run3 = await dealEngine.refreshStalePublicDeals({ limit: 1, concurrency: 1 });
    expect(run3.failed).toBe(1);
    expect(run3.parkedCount).toBe(0);

    const run4 = await dealEngine.refreshStalePublicDeals({ limit: 1, concurrency: 1 });
    expect(run4.failed).toBe(1);
    expect(run4.parkedCount).toBe(1);

    const failAfter3 = db.prepare(`SELECT last_verified_at, evidence_json FROM public_deals WHERE id = 'deal_rot_fail'`).get() as any;
    expect(failAfter3.last_verified_at).toBe(olderStaleTs);
    const ev3 = JSON.parse(failAfter3.evidence_json || '{}');
    expect(ev3.consecutiveProbeFailures).toBe(3);
    expect(Date.parse(ev3.probeParkedUntil)).toBeGreaterThan(Date.now() + 23 * 60 * 60 * 1000);

    // Run 5: parked deal_rot_fail is excluded from candidate selection (0 checked)
    const run5 = await dealEngine.refreshStalePublicDeals({ limit: 4, concurrency: 3 });
    expect(run5.checked).toBe(0);

    // Expire park window in DB & recover merchant -> next run probes deal_rot_fail, succeeds, resets failure counter & park, bumps last_verified_at
    const expiredEv = { ...ev3, probeParkedUntil: new Date(Date.now() - 60_000).toISOString() };
    db.prepare(`UPDATE public_deals SET evidence_json = ? WHERE id = 'deal_rot_fail'`).run(JSON.stringify(expiredEv));
    failMode = false;

    const run6 = await dealEngine.refreshStalePublicDeals({ limit: 4, concurrency: 3 });
    expect(run6.checked).toBe(1);
    expect(run6.refreshed).toBe(1);
    expect(run6.refreshedIds).toEqual(['deal_rot_fail']);

    const recovered = db.prepare(`SELECT last_verified_at, evidence_json FROM public_deals WHERE id = 'deal_rot_fail'`).get() as any;
    expect(Date.now() - Date.parse(recovered.last_verified_at)).toBeLessThan(60_000);
    const evRecovered = JSON.parse(recovered.evidence_json || '{}');
    expect(evRecovered.consecutiveProbeFailures).toBe(0);
    expect(evRecovered.probeParkedUntil).toBeNull();
  });

  it('11) refreshStalePublicDeals runs up to 3 bounded concurrent probes inside outer deadline without exceeding concurrency=3 or D1 write races', async () => {
    const db = getDb();
    db.prepare(`DELETE FROM public_deals`).run();
    db.prepare(`DELETE FROM workflows WHERE workflow_type = 'PUBLIC_DEAL'`).run();
    AutonomousDealDiscoveryEngine.resetInstance();
    AutonomousDealDiscoveryEngine.invalidateEligibleDealsCache();

    const staleTs = '2026-11-25T15:00:00.000Z';
    const insertSql = `
      INSERT INTO public_deals (
        id, slug, canonical_slug, title, brand, merchant, category, sector_code,
        product_url, affiliate_url, current_price_inr, currency, reference_price_inr,
        discount_percent, availability, verification_status, deal_kind, evidence_json,
        is_monetizable, discount_verification_type, next_recheck_at, last_verified_at,
        expiry_date, product_verified, affiliate_verified, created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, 'Minimalist', 'BeMinimalist', 'Skincare', 'SECTOR_G_LIFESTYLE',
        ?, ?, 569, 'INR', 599,
        5, 'IN_STOCK', 'AFFILIATE_VERIFIED', 'PRODUCT', ?,
        1, 'MERCHANT_VERIFIED', NULL, ?,
        NULL, 1, 1, ?, ?
      )
    `;
    for (let i = 1; i <= 6; i++) {
      const url = `https://beminimalist.co/products/conc-serum-${i}`;
      db.prepare(insertSql).run(
        `deal_conc_${i}`,
        `minimalist-conc-serum-${i}`,
        `minimalist-conc-serum-${i}`,
        `Minimalist 10% Niacinamide Face Serum 30ml Batch ${i}`,
        url,
        `https://linksredirect.com/?cid=331585&url=${encodeURIComponent(url)}`,
        JSON.stringify({ isSeedFallback: false, affiliateNetwork: 'CUELINKS', affiliateCampaignId: '5010', priceHistory: [] }),
        staleTs,
        staleTs,
        staleTs
      );
    }

    let inFlight = 0;
    let maxInFlight = 0;
    vi.spyOn(CommercialOpportunitySelector.getInstance(), 'probeMerchantProduct').mockImplementation(async (url: string) => {
      inFlight++;
      if (inFlight > maxInFlight) maxInFlight = inFlight;
      await new Promise((r) => setTimeout(r, 120));
      inFlight--;
      const idx = Number(url.slice(-1)) || 1;
      return {
        probed: true,
        status: 'IN_STOCK',
        httpStatus: 200,
        available: true,
        priceINR: 500 + idx * 10,
        referencePriceINR: 699
      };
    });

    const dealEngine = AutonomousDealDiscoveryEngine.getInstance();
    const startMs = Date.now();
    const res = await dealEngine.refreshStalePublicDeals({
      limit: 6,
      concurrency: 3,
      deadlineMs: Date.now() + 4000
    });
    const elapsedMs = Date.now() - startMs;

    expect(res.checked).toBe(6);
    expect(res.refreshed).toBe(6);
    expect(res.failed).toBe(0);
    expect(maxInFlight).toBe(3);
    // 2 waves of 120ms (~240ms) should comfortably finish well below sequential 6*120ms=720ms
    expect(elapsedMs).toBeLessThan(650);

    // Verify all 6 rows committed cleanly with their exact distinct prices
    const committed = db
      .prepare(`SELECT id, current_price_inr, last_verified_at FROM public_deals ORDER BY id ASC`)
      .all() as any[];
    expect(committed.length).toBe(6);
    for (let i = 1; i <= 6; i++) {
      const row = committed.find((r) => r.id === `deal_conc_${i}`);
      expect(Number(row.current_price_inr)).toBe(500 + i * 10);
      expect(Date.now() - Date.parse(row.last_verified_at)).toBeLessThan(60_000);
    }

    // Second check: tight outer deadline aborts remaining probes cleanly without hanging
    db.prepare(`UPDATE public_deals SET last_verified_at = ?`).run(staleTs);
    vi.spyOn(CommercialOpportunitySelector.getInstance(), 'probeMerchantProduct').mockImplementation(async (_url, opts) => {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(resolve, 600);
        opts?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new Error('AbortError: outer deadline reached'));
        }, { once: true });
      });
      return { probed: true, status: 'IN_STOCK', httpStatus: 200, available: true, priceINR: 549, referencePriceINR: 699 };
    });
    const tightStart = Date.now();
    const tightRes = await dealEngine.refreshStalePublicDeals({
      limit: 6,
      concurrency: 3,
      deadlineMs: Date.now() + 180
    });
    expect(Date.now() - tightStart).toBeLessThan(1000);
    expect(tightRes.stoppedByBudget).toBe(true);
    expect(tightRes.refreshed).toBe(0);
  });

  it('12) Gemini HTTP 402 RESOURCE_EXHAUSTED transitions cleanly to UNAVAILABLE without retries, while deal refresh, raw-feed handoff, Telegram hook fallback, and static storefront build succeed', async () => {
    const db = getDb();
    db.prepare(`DELETE FROM public_deals`).run();
    db.prepare(`DELETE FROM workflows WHERE workflow_type = 'PUBLIC_DEAL'`).run();
    AutonomousDealDiscoveryEngine.resetInstance();
    AutonomousDealDiscoveryEngine.invalidateEligibleDealsCache();
    GeminiProvider.resetHealthForTesting();
    UnifiedQuotaService.resetInstanceForTesting();

    process.env.GEMINI_API_KEY = ['AI','za','SyBillingDepletedLiveKey98765432101'].join('');
    process.env.CUELINKS_API_KEY = 'test_cuelinks_gemini402_key';
    process.env.CUELINKS_CHANNEL_ID = '331585';

    const geminiFetchMock = vi.fn().mockResolvedValue(
      new Response(
        JSON.stringify({
          error: {
            code: 402,
            status: 'RESOURCE_EXHAUSTED',
            message: 'Spending limit reached / billing depleted'
          }
        }),
        { status: 402, headers: { 'Content-Type': 'application/json' } }
      )
    );
    const origFetch = globalThis.fetch;
    vi.stubGlobal('fetch', geminiFetchMock);

    try {
      const provider = new GeminiProvider();
      await expect(
        provider.generateStructured({
          agentId: 'test_agent_402',
          prompt: 'Return JSON {"ok":true}',
          skipCache: true
        })
      ).rejects.toThrow(/402|RESOURCE_EXHAUSTED|UNAVAILABLE/i);

      // Zero blind retries across models or backoff attempts: strictly 1 fetch call!
      expect(geminiFetchMock).toHaveBeenCalledTimes(1);

      const health = GeminiProvider.getHealthStatus();
      expect(health.state).toBe('UNAVAILABLE');
      expect(health.failureFingerprint).toMatch(/^GEMINI_HTTP_402:402_RESOURCE_EXHAUSTED:/);

      // Second call short-circuits cleanly without hitting fetch again
      await expect(
        provider.generateStructured({
          agentId: 'test_agent_402_second',
          prompt: 'Return JSON {"ok":true}',
          skipCache: true
        })
      ).rejects.toThrow(/GEMINI_UNAVAILABLE/i);
      expect(geminiFetchMock).toHaveBeenCalledTimes(1);

      // Telegram buyer hook drafting short-circuits cleanly (returns null, 0 Gemini calls)
      const hook = await draftVerifiedTelegramBuyerHook({
        id: 'deal_hook_1',
        title: 'Minimalist 10% Niacinamide Face Serum 30ml',
        brand: 'Minimalist',
        currentPriceINR: 549,
        referencePriceINR: 599
      });
      expect(hook).toBeNull();
      expect(geminiFetchMock).toHaveBeenCalledTimes(1);

      // Wait briefly for fire-and-forget guard event persist, then verify UnifiedQuotaService & AutonomousLearningEngine
      await new Promise((r) => setTimeout(r, 40));
      const guardStatus = await UnifiedQuotaService.getInstance().getGeminiQuotaGuardStatus();
      expect(guardStatus.status).toBe('UNAVAILABLE');
      expect(guardStatus.state).toBe('UNAVAILABLE');
      expect(guardStatus.failureFingerprint).toMatch(/^GEMINI_HTTP_402:402_RESOURCE_EXHAUSTED:/);

      const overview = await AutonomousLearningEngine.getInstance().getOverview({ windowDays: 7 });
      const aiRow = overview.auditLadder.find((r) => r.subsystem === 'ai_providers');
      expect(aiRow).toBeTruthy();
      expect(aiRow!.stages.READY).toBe(false);
      expect(aiRow!.details.unavailable).toBe(true);
      expect(aiRow!.details.geminiState).toBe('UNAVAILABLE');
      expect(aiRow!.details.failureFingerprint).toMatch(/^GEMINI_HTTP_402:402_RESOURCE_EXHAUSTED:/);

      // Commerce loop: deal refresh + raw-feed handoff + static storefront build all succeed completely decoupled from Gemini!
      const staleTs = '2026-11-25T15:00:00.000Z';
      db.prepare(`
        INSERT INTO public_deals (
          id, slug, canonical_slug, title, brand, merchant, category, sector_code,
          product_url, affiliate_url, current_price_inr, currency, reference_price_inr,
          discount_percent, availability, verification_status, deal_kind, evidence_json,
          is_monetizable, discount_verification_type, next_recheck_at, last_verified_at,
          expiry_date, product_verified, affiliate_verified, created_at, updated_at
        ) VALUES
          ('deal_g402_stale', 'minimalist-g402-stale', 'minimalist-g402-stale', 'Minimalist 10% Niacinamide Face Serum 30ml', 'Minimalist', 'BeMinimalist', 'Skincare', 'SECTOR_G_LIFESTYLE',
           'https://beminimalist.co/products/g402-stale', 'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fbeminimalist.co%2Fproducts%2Fg402-stale', 569, 'INR', 599, 5, 'IN_STOCK', 'AFFILIATE_VERIFIED', 'PRODUCT', '{"isSeedFallback":false,"affiliateNetwork":"CUELINKS"}', 1, 'MERCHANT_VERIFIED', NULL, ?, NULL, 1, 1, ?, ?),
          ('deal_cl_g402_raw', 'plum-g402-raw', 'plum-g402-raw', 'Plum 15% Vitamin C Face Serum 30ml', 'Plum', 'PlumGoodness', 'Skincare', 'SECTOR_G_LIFESTYLE',
           'https://plumgoodness.com/products/g402-raw', 'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fplumgoodness.com%2Fproducts%2Fg402-raw', 550, 'INR', 699, 0, 'UNKNOWN', 'AFFILIATE_VERIFIED', 'OFFER', '{"isSeedFallback":false,"affiliateNetwork":"CUELINKS"}', 0, 'UNVERIFIED_OFFER', NULL, NULL, NULL, 0, 1, ?, ?)
      `).run(staleTs, staleTs, staleTs, staleTs, staleTs);

      vi.spyOn(CommercialOpportunitySelector.getInstance(), 'probeMerchantProduct').mockResolvedValue({
        probed: true,
        status: 'IN_STOCK',
        httpStatus: 200,
        available: true,
        priceINR: 549,
        referencePriceINR: 699
      });
      const cuelinksClient = CuelinksV3Client.getInstance();
      vi.spyOn(cuelinksClient, 'isConfigured').mockReturnValue(true);
      vi.spyOn(cuelinksClient, 'convertLink').mockImplementation(async (req: any) => ({
        affiliated: true,
        tracking_url: `https://linksredirect.com/?cid=331585&url=${encodeURIComponent(req.url)}`,
        campaign: { id: 5010, name: 'Merchant' }
      }) as any);

      const dealEngine = AutonomousDealDiscoveryEngine.getInstance();
      const refreshRes = await dealEngine.refreshStalePublicDeals({ limit: 4, concurrency: 3 });
      expect(refreshRes.refreshed).toBe(1);

      const promoRes = await dealEngine.promoteUnverifiedRawCuelinksDeals({ limit: 3, concurrency: 3 });
      expect(promoRes.rawFeedProbed).toBe(1);
      expect(promoRes.rawFeedPromoted).toBe(1);

      const eligible = await dealEngine.getEligiblePublicDeals({ limit: 20 });
      expect(eligible.deals.length).toBe(2);

      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aro-g402-ssg-'));
      try {
        const buildRes = await StaticSiteGenerator.getInstance().build({
          outputDir: tmpDir,
          deals: eligible.deals,
          requireFreshDeals: true,
          config: {
            siteName: 'Price Drop Deals India',
            authorName: 'Price Drop Deals Editorial',
            contactEmail: 'support@ai-marketing-organization.onrender.com',
            siteUrl: 'https://price-drop-deals-india.pages.dev',
            apiBaseUrl: 'https://ai-marketing-organization.onrender.com'
          }
        });
        expect(buildRes.success).toBe(true);
        expect(buildRes.dealsRendered).toBe(2);
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }

      // Gemini was still never called again during the entire commerce + SSG pipeline
      expect(geminiFetchMock).toHaveBeenCalledTimes(1);
    } finally {
      vi.stubGlobal('fetch', origFetch);
      GeminiProvider.resetHealthForTesting();
      UnifiedQuotaService.resetInstanceForTesting();
    }
  });

  it('15) Bounded affiliate_offer_reconciliation skips/quarantines UNALLOWLISTED_MERCHANT_DOMAIN deals, avoids partner_offers full-table scans, and keeps per-slice reads bounded below 3,000 rows', async () => {
    process.env.CUELINKS_API_KEY = 'test_cuelinks_bounded_key';
    process.env.CUELINKS_CHANNEL_ID = '331585';
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.INSTAGRAM_ACCESS_TOKEN;

    const db = getDb();
    db.pragma('foreign_keys = OFF');
    db.prepare(`DELETE FROM public_deals`).run();
    db.prepare(`DELETE FROM partner_offers`).run();
    db.prepare(`DELETE FROM workflows WHERE workflow_type IN ('FRESHNESS_SCAN_CURSOR', 'CUELINKS_PAYOUT_HYDRATION_CURSOR')`).run();
    AutonomousDealDiscoveryEngine.resetInstance();
    AutonomousDealDiscoveryEngine.invalidateEligibleDealsCache();

    const staleTs = '2026-12-01T00:00:00.000Z';
    const freshTs = new Date().toISOString();
    const insertDealSql = `
      INSERT INTO public_deals (
        id, slug, canonical_slug, title, brand, merchant, category, sector_code,
        product_url, affiliate_url, current_price_inr, currency, reference_price_inr,
        discount_percent, availability, verification_status, deal_kind, evidence_json,
        is_monetizable, discount_verification_type, next_recheck_at, last_verified_at,
        expiry_date, product_verified, affiliate_verified, created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, ?, ?, ?, ?,
        ?, ?, 599, 'INR', 799,
        25, 'IN_STOCK', 'AFFILIATE_VERIFIED', 'PRODUCT', ?,
        1, 'MERCHANT_VERIFIED', NULL, ?,
        NULL, 1, 1, ?, ?
      )
    `;
    const insertOfferSql = `
      INSERT INTO partner_offers (
        id, partner_id, organization_id, title, offer_slug, category, target_customer,
        price_inr, destination_url, authorized_tracking_url, availability, active, status,
        last_verified_at, created_at, updated_at
      ) VALUES (?, 'part_cuelinks', 'org_owner_primary', ?, ?, 'Skincare', 'All', 599, ?, 'https://linksredirect.com/?cid=331585', 'IN_STOCK', 1, 'ACTIVE', ?, ?, ?)
    `;

    // Seed 3 stale unallowlisted gharsoaps deals + 150 fresh deals + 2 stale allowlisted plum deals + 200 partner_offers
    for (let i = 1; i <= 3; i++) {
      const id = `deal_gharsoaps_test_${i}`;
      const slug = `gharsoaps-test-${i}`;
      const url = `https://gharsoaps.shop/products/magic-soap-${i}`;
      db.prepare(insertDealSql).run(
        id, slug, slug, `GharSoaps Test ${i}`, 'GharSoaps', 'Ghar Soaps', 'Skincare', 'SECTOR_G_LIFESTYLE',
        url, `https://linksredirect.com/?cid=331585&url=${encodeURIComponent(url)}`,
        JSON.stringify({ isSeedFallback: false, affiliateNetwork: 'CUELINKS', affiliateCampaignId: '5010', priceHistory: [] }),
        staleTs, staleTs, staleTs
      );
    }
    for (let i = 1; i <= 150; i++) {
      const id = `deal_fresh_pad_${String(i).padStart(4, '0')}`;
      const slug = `fresh-pad-${i}`;
      const url = `https://www.boat-lifestyle.com/products/pad-${i}`;
      db.prepare(insertDealSql).run(
        id, slug, slug, `boAt Pad ${i}`, 'boAt', 'boAt Lifestyle', 'Electronics', 'SECTOR_B_ELECTRONICS',
        url, `https://linksredirect.com/?cid=331585&url=${encodeURIComponent(url)}`,
        JSON.stringify({ isSeedFallback: false, affiliateNetwork: 'CUELINKS', affiliateCampaignId: '4232', verifiedCommissionRatePercent: 5 }),
        freshTs, freshTs, freshTs
      );
      db.prepare(insertOfferSql).run(id, `boAt Pad ${i}`, slug, url, freshTs, freshTs, freshTs);
    }
    for (let i = 1; i <= 2; i++) {
      const id = `deal_zz_plum_stale_${i}`;
      const slug = `plum-stale-serum-${i}`;
      const url = `https://plumgoodness.com/products/vitamin-c-serum-${i}`;
      db.prepare(insertDealSql).run(
        id, slug, slug, `Plum Vitamin C Serum ${i}`, 'Plum', 'PlumGoodness', 'Skincare', 'SECTOR_G_LIFESTYLE',
        url, `https://linksredirect.com/?cid=331585&url=${encodeURIComponent(url)}`,
        JSON.stringify({ isSeedFallback: false, affiliateNetwork: 'CUELINKS', affiliateCampaignId: '5010', verifiedCommissionRatePercent: 10, priceHistory: [] }),
        staleTs, staleTs, staleTs
      );
      db.prepare(insertOfferSql).run(id, `Plum Vitamin C Serum ${i}`, slug, url, staleTs, staleTs, staleTs);
    }

    const cuelinksClient = CuelinksV3Client.getInstance();
    vi.spyOn(cuelinksClient, 'isConfigured').mockReturnValue(true);
    vi.spyOn(cuelinksClient, 'convertLink').mockImplementation(async (req: any) => ({
      affiliated: true,
      tracking_url: `https://linksredirect.com/?cid=331585&source=linkkit&url=${encodeURIComponent(req.url)}`,
      campaign: { id: 5010, name: 'PlumGoodness' }
    }) as any);
    const syncMgr = CuelinksSyncManager.getInstance(cuelinksClient);
    vi.spyOn(syncMgr, 'getApprovedChannel').mockResolvedValue({
      approved: true,
      channel: { id: '331585', name: 'ARO Deals', url: 'https://ai-marketing-organization.onrender.com', status: 'active' }
    } as any);
    vi.spyOn(syncMgr, 'reconcileTransactionsIncremental').mockResolvedValue({
      status: 'COMPLETED',
      providerAttributedClicks: 10,
      reportedConversions: 0,
      pendingCommissionINR: 0,
      validatedCommissionINR: 0,
      paginationIncomplete: false
    } as any);
    vi.spyOn(syncMgr, 'syncCuelinks').mockResolvedValue({
      success: true,
      status: { status: 'OK', offersRetrieved: 0, campaignsDiscovered: 1 },
      dealCandidates: []
    } as any);

    const probedUrls: string[] = [];
    vi.spyOn(CommercialOpportunitySelector.getInstance(), 'probeMerchantProduct').mockImplementation(async (url: string) => {
      probedUrls.push(url);
      return { probed: true, status: 'IN_STOCK', httpStatus: 200, available: true, priceINR: 549, referencePriceINR: 799 };
    });

    // Spy SQL queries to prove zero unindexed partner_offers destination_url full-table scans and bounded PK slices (<= 120 rows/query)
    const executedSqls: string[] = [];
    const origPrepare = db.prepare.bind(db);
    const prepareSpy = vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      executedSqls.push(String(sql));
      return origPrepare(sql);
    }) as any);

    const dealEngine = AutonomousDealDiscoveryEngine.getInstance();
    const res1 = await dealEngine.refreshStalePublicDeals({ limit: 4, concurrency: 3 });
    const res2 = await dealEngine.refreshStalePublicDeals({ limit: 4, concurrency: 3 });
    prepareSpy.mockRestore();

    // Unallowlisted gharsoaps deals must NEVER be probed or counted as probe failures
    expect(probedUrls.some((u) => u.includes('gharsoaps'))).toBe(false);
    expect(res1.failed + res2.failed).toBe(0);
    expect(res1.telemetry.failures.length + res2.telemetry.failures.length).toBe(0);

    // Quarantined cleanly as UNALLOWLISTED; allowlisted plum deals refreshed
    const gharStatuses = db.prepare(`SELECT id, verification_status, is_monetizable, product_verified FROM public_deals WHERE id LIKE 'deal_gharsoaps_test_%'`).all() as any[];
    expect(gharStatuses.length).toBe(3);
    for (const g of gharStatuses) {
      expect(g.verification_status).toBe('UNALLOWLISTED');
      expect(Number(g.is_monetizable)).toBe(0);
      expect(Number(g.product_verified)).toBe(0);
    }
    expect(res1.refreshed + res2.refreshed).toBe(2);

    // Verify no unindexed destination_url full scan and bounded PK scan LIMIT
    expect(executedSqls.some((s) => s.includes('destination_url ='))).toBe(false);
    expect(executedSqls.some((s) => s.includes('FROM public_deals') && s.includes('WHERE id > ?') && s.includes('LIMIT ?'))).toBe(true);

    // Confirm /cron/worker/claim-and-run stays bounded well below 3,000 rows read
    const appTest = new Hono();
    appTest.route('/api/v1', apiRouter);
    const cronRes = await appTest.request('/api/v1/cron/worker/claim-and-run?maxJobs=1', {
      method: 'POST',
      headers: { 'X-Cron-Secret': 'cron_ping_default_dev' }
    });
    expect(cronRes.status).toBe(200);
    const cronJson = await cronRes.json() as any;
    expect(Number(cronJson.d1CycleTelemetry?.rowsRead || 0)).toBeLessThan(3000);
  });

  it('16) affiliate_offer_reconciliation runs Cuelinks priority reconciliation FIRST inside a tight 9s/20s cycle budget under < 3,000 rows', async () => {
    process.env.CUELINKS_API_KEY = 'test_cuelinks_first_key';
    process.env.CUELINKS_CHANNEL_ID = '331585';
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.INSTAGRAM_ACCESS_TOKEN;

    const { D1Client } = await import('../../src/db/d1-client.js');
    const cuelinksClient = CuelinksV3Client.getInstance();
    vi.spyOn(cuelinksClient, 'isConfigured').mockReturnValue(true);
    const syncMgr = CuelinksSyncManager.getInstance(cuelinksClient);
    vi.spyOn(syncMgr, 'getApprovedChannel').mockResolvedValue({
      approved: true,
      channel: { id: '331585', name: 'ARO Deals', url: 'https://ai-marketing-organization.onrender.com', status: 'active' }
    } as any);

    const callOrder: string[] = [];
    vi.spyOn(syncMgr, 'reconcileTransactionsIncremental').mockImplementation(async () => {
      callOrder.push('cuelinks_reconcile_tx');
      return {
        status: 'COMPLETED',
        transactionsFetched: 1,
        commissionsCreated: 1,
        providerAttributedClicks: 5,
        reportedConversions: 1,
        pendingCommissionINR: 150,
        validatedCommissionINR: 0,
        paginationIncomplete: false
      } as any;
    });
    vi.spyOn(syncMgr, 'syncCuelinks').mockImplementation(async () => {
      callOrder.push('cuelinks_sync');
      return {
        success: true,
        status: { status: 'OK', offersRetrieved: 0, campaignsDiscovered: 1 },
        dealCandidates: []
      } as any;
    });
    vi.spyOn(syncMgr, 'syncCampaignsChunkedContinuation').mockResolvedValue({
      ran: true,
      hasMore: false,
      pagesScanned: 1,
      campaignsIngested: 0,
      nextPage: 1
    } as any);
    vi.spyOn(syncMgr, 'hydrateMissingCampaignPayoutsD1').mockResolvedValue({
      scanned: 0,
      hydrated: 0,
      quarantined: 0,
      hasMore: false
    } as any);
    const dealEngine = AutonomousDealDiscoveryEngine.getInstance();
    vi.spyOn(dealEngine, 'ingestLiveCuelinksOffers').mockResolvedValue({
      fetched: 0,
      ingested: 0,
      skipped: 0
    } as any);
    vi.spyOn(dealEngine, 'refreshStalePublicDeals').mockImplementation(async () => {
      callOrder.push('freshness_refresh');
      return {
        checked: 0,
        refreshed: 0,
        skippedOutOfStock: 0,
        outOfStock: 0,
        failed: 0,
        parkedCount: 0,
        hasMoreStale: false,
        stoppedByBudget: false,
        refreshedIds: [],
        telemetry: { selected: 0, url_verified: 0, probe_ok: 0, price_validated: 0, tracking_verified: 0, d1_committed: 0, failures: [] }
      };
    });
    vi.spyOn(dealEngine, 'promoteUnverifiedRawCuelinksDeals').mockResolvedValue({
      probed: 0, promoted: 0, outOfStock: 0, failed: 0, promotedIds: [], telemetry: { selected: 0, url_verified: 0, probe_ok: 0, price_validated: 0, tracking_verified: 0, d1_committed: 0, failures: [] }
    } as any);
    vi.spyOn(dealEngine, 'reconcileExistingDealCandidates').mockResolvedValue({
      processed: 0, reconciled: 0, failed: 0, deals: []
    } as any);
    vi.spyOn(dealEngine, 'evolveAndRotateCatalog').mockResolvedValue({
      evaluated: 0, boosted: 0, rotatedOut: 0, featuredIds: []
    } as any);

    const engine = AutomationRegistryEngine.getInstance();
    await engine.ensureInitialized(false, { skipQueueRecovery: true });

    const d1Client = D1Client.getInstance();
    d1Client.startBackgroundCycle(3000);
    // 9s budget previously dropped effectiveBudgetMs <= 6000 and skipped Cuelinks Priority Sync completely
    const runRes = await engine.executeWorkflow(
      'affiliate_offer_reconciliation',
      'CLOUDFLARE_CRON',
      9000
    );
    const cycle = d1Client.endBackgroundCycle();

    expect(runRes.errorMessage).toBeNull();
    expect(callOrder[0]).toBe('cuelinks_reconcile_tx');
    expect(runRes.resultSummary?.cuelinksReconciliation?.ran).toBe(true);
    expect(runRes.resultSummary?.cuelinksReconciliation?.status).toBe('COMPLETED');
    expect(runRes.status).toBe('COMPLETED');
    expect(cycle.rowsRead).toBeLessThan(3000);
  });

  it('17) /cron/worker/due-dispatch stops cleanly without claiming follow-up jobs when < 8,000ms remains', async () => {
    const db = getDb();
    const engine = AutomationRegistryEngine.getInstance();
    await engine.ensureInitialized(false, { skipQueueRecovery: true });

    db.prepare(`
      UPDATE automation_registry
      SET enabled = 1,
          last_status = 'PARTIAL',
          retry_count = 0,
          next_scheduled_at = datetime('now', '-2 minutes'),
          next_retry_at = NULL
      WHERE id IN ('affiliate_offer_reconciliation', 'daily_commercial_summary')
    `).run();

    db.prepare(`
      INSERT INTO automation_jobs (
        id, workflow_id, business_id, organization_id, idempotency_key,
        status, priority, payload_json, checkpoint_json, attempts, max_attempts,
        available_at, last_error, result_json, created_at, updated_at
      ) VALUES
        ('job_due_first', 'affiliate_offer_reconciliation', 'biz_platform_aro', 'org_owner_primary', 'due_first_1', 'QUEUED', 0, '{}', '{}', 0, 3, datetime('now', '-2 minutes'), NULL, '{}', datetime('now'), datetime('now')),
        ('job_due_second', 'daily_commercial_summary', 'biz_platform_aro', 'org_owner_primary', 'due_second_1', 'QUEUED', 5, '{}', '{}', 0, 3, datetime('now', '-2 minutes'), NULL, '{}', datetime('now'), datetime('now'))
    `).run();

    const executedWorkflows: string[] = [];
    vi.spyOn(engine, 'executeWorkflow').mockImplementation(async (wfId: string) => {
      executedWorkflows.push(wfId);
      await new Promise((r) => setTimeout(r, 150));
      return {
        status: 'COMPLETED',
        itemsProcessed: 1,
        itemsSucceeded: 1,
        itemsFailed: 0,
        resultSummary: { ok: true }
      } as any;
    });

    const appTest = new Hono();
    appTest.route('/api/v1', apiRouter);

    // budgetMs=8100 leaves < 8000ms right after job 1 sleeps 150ms -> follow-up job_due_second must NOT be claimed
    const res = await appTest.request('/api/v1/cron/worker/due-dispatch?budgetMs=8100&maxJobs=2', {
      method: 'POST',
      headers: { 'X-Cron-Secret': 'cron_ping_default_dev' }
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;

    expect(executedWorkflows).toEqual(['affiliate_offer_reconciliation']);
    expect(json.executedJobs?.length).toBe(1);
    expect(json.executedJobs?.[0]?.workflowId).toBe('affiliate_offer_reconciliation');

    const secondJobRow = db.prepare(`SELECT status, attempts, last_error FROM automation_jobs WHERE id = 'job_due_second'`).get() as any;
    expect(secondJobRow.status).toBe('QUEUED');
    expect(Number(secondJobRow.attempts)).toBe(0);
    expect(secondJobRow.last_error).toBeNull();
  });

  it('18) refreshStalePublicDeals never returns hasMoreStale=true on checked=0 and quota_health_checks storefront gate stays < 3,000 rows in cron cycles', async () => {
    const db = getDb();
    const staleTs = '2026-11-25T15:00:00.000Z';
    db.prepare(`
      INSERT INTO public_deals (
        id, slug, canonical_slug, title, brand, merchant, category, sector_code,
        product_url, affiliate_url, current_price_inr, currency, reference_price_inr,
        discount_percent, availability, verification_status, deal_kind, evidence_json,
        is_monetizable, discount_verification_type, next_recheck_at, last_verified_at,
        expiry_date, product_verified, affiliate_verified, created_at, updated_at
      ) VALUES (
        'deal_zero_spin_guard', 'zero-spin-guard', 'zero-spin-guard', 'boAt Zero Spin Guard', 'boAt', 'boAt Lifestyle',
        'Electronics', 'SECTOR_B_ELECTRONICS',
        'https://www.boat-lifestyle.com/products/zero-spin',
        'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fwww.boat-lifestyle.com%2Fproducts%2Fzero-spin',
        999, 'INR', 1499, 33, 'IN_STOCK', 'AFFILIATE_VERIFIED', 'PRODUCT',
        '{"isSeedFallback":false,"affiliateNetwork":"CUELINKS"}',
        1, 'PERCENTAGE', ?, ?, '2027-12-31T23:59:59.000Z', 1, 1, ?, ?
      )
    `).run(staleTs, staleTs, staleTs, staleTs);

    const dealEngine = AutonomousDealDiscoveryEngine.getInstance();
    const zeroBudgetRes = await dealEngine.refreshStalePublicDeals({
      limit: 4,
      deadlineMs: Date.now() + 50
    });
    expect(zeroBudgetRes.checked).toBe(0);
    expect(zeroBudgetRes.hasMoreStale).toBe(false);

    // Seed campaign outbound clicks in durable_events; cron-cycle quota_health_checks must not scan them
    db.prepare(`
      INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
      VALUES ('evt_click_1', 'CAMPAIGN_OUTBOUND_CLICK', 'org_owner_primary', '{"campaignId":"4615"}', datetime('now'))
    `).run();

    const { D1Client } = await import('../../src/db/d1-client.js');
    const d1Client = D1Client.getInstance();
    d1Client.startBackgroundCycle(3000);
    const quotaRun = await AutomationRegistryEngine.getInstance().executeWorkflow('quota_health_checks', 'CLOUDFLARE_CRON', 15000);
    const quotaCycle = d1Client.endBackgroundCycle();

    expect(['COMPLETED', 'NO_ACTION_DUE']).toContain(quotaRun.status);
    expect(quotaRun.resultSummary?.storefrontSelfCheck).toBeDefined();
    expect(quotaCycle.rowsRead).toBeLessThan(3000);
  });
});
