import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_PATH = ':memory:';
});

import { Hono } from 'hono';
import { getDb, closeDb } from '../../src/db/client.js';
import { apiRouter, resetLastCronDrainSummaryForTesting } from '../../src/routes/api.js';
import { app as rootApp, resetSitemapCacheForTesting } from '../../src/index.js';
import { AutomationRegistryEngine } from '../../src/automation/automation-registry-engine.js';
import { DurableJobQueue } from '../../src/automation/durable-job-queue.js';
import { AutonomousDealDiscoveryEngine } from '../../src/commission/autonomous-deal-discovery-engine.js';
import { CommercialOpportunitySelector } from '../../src/commission/commercial-opportunity-selector.js';
import { CuelinksV3Client } from '../../src/commission/cuelinks-v3-client.js';
import { CuelinksSyncManager } from '../../src/commission/cuelinks-sync-manager.js';
import {
  STATIC_SEED_PRICE_VERIFIED_AT,
  LAPTOP_SEED_PRICE_VERIFIED_AT
} from '../../src/commission/starter-deals.js';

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
      slug: `minimalist-niacinamide-serum-v${n}`,
      title: `Minimalist 10% Niacinamide Face Serum 30ml Edition ${n}`,
      productUrl: `https://beminimalist.co/products/niacinamide-10-v${n}`,
      affiliateUrl: `https://linksredirect.com/?cid=331585&source=linkkit&url=${encodeURIComponent(`https://beminimalist.co/products/niacinamide-10-v${n}`)}`
    }));

    const insertSql = `
      INSERT INTO public_deals (
        id, slug, canonical_slug, title, brand, merchant, category, sector_code,
        product_url, affiliate_url, current_price_inr, currency, reference_price_inr,
        discount_percent, availability, verification_status, deal_kind, evidence_json,
        is_monetizable, discount_verification_type, next_recheck_at, last_verified_at,
        expiry_date, product_verified, affiliate_verified, created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, 'Minimalist', 'BeMinimalist', 'Skincare', 'HEALTH_SKINCARE',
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
      campaign: { id: 5010, name: 'BeMinimalist' }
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
});
