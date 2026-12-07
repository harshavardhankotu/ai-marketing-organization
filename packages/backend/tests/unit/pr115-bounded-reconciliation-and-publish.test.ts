import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_PATH = ':memory:';
});

import { Hono } from 'hono';
import { getDb, closeDb } from '../../src/db/client.js';
import { apiRouter, resetLastCronDrainSummaryForTesting } from '../../src/routes/api.js';
import { AutomationRegistryEngine } from '../../src/automation/automation-registry-engine.js';
import { DurableJobQueue } from '../../src/automation/durable-job-queue.js';
import { AutonomousDealDiscoveryEngine } from '../../src/commission/autonomous-deal-discovery-engine.js';
import { CuelinksV3Client } from '../../src/commission/cuelinks-v3-client.js';
import { CuelinksSyncManager } from '../../src/commission/cuelinks-sync-manager.js';
import { TelegramBotAdapter } from '../../src/integrations/telegram-adapter.js';
import { InstagramBusinessAdapter } from '../../src/integrations/instagram-business-adapter.js';

describe('PR #115 — Workflow Deadline, Bounded Reconciliation & Decoupled Telegram Publishing', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    closeDb();
    getDb();
    AutomationRegistryEngine.resetInstance();
    DurableJobQueue.resetInstance();
    TelegramBotAdapter.resetInstance();
    resetLastCronDrainSummaryForTesting();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it('a) Halts a slow runner at hard execution deadline and transitions cleanly out of RUNNING with automation_execution_log persisted', async () => {
    const db = getDb();
    const engine = AutomationRegistryEngine.getInstance();
    await engine.ensureInitialized();

    // Spy on internal dispatchWorkflowRunner to simulate a hung 5s runner against a 120ms deadline
    vi.spyOn(engine as any, 'dispatchWorkflowRunner').mockImplementation(
      () => new Promise((resolve) => setTimeout(() => resolve({ status: 'COMPLETED', itemsProcessed: 1, itemsSucceeded: 1, itemsFailed: 0, summary: {} }), 5000))
    );

    const exec = await engine.executeWorkflow('quota_health_checks', 'MANUAL', 120);
    expect(exec.status).toBe('PARTIAL');
    expect(exec.errorMessage).toContain('WORKFLOW_DEADLINE_EXCEEDED');
    expect(exec.checkpoint?.deadlineExceeded).toBe(true);

    const wfRow = db
      .prepare(`SELECT last_status FROM automation_registry WHERE id = 'quota_health_checks'`)
      .get() as { last_status: string };
    expect(wfRow.last_status).toBe('PARTIAL');

    const logRow = db
      .prepare(`SELECT status, error_message FROM automation_execution_log WHERE id = ?`)
      .get(exec.id) as { status: string; error_message: string };
    expect(logRow).toBeDefined();
    expect(logRow.status).toBe('PARTIAL');
    expect(logRow.error_message).toContain('WORKFLOW_DEADLINE_EXCEEDED');
  });

  it('b) Skips disabled Instagram polling, checkpoints Cuelinks sync, stays under D1 row budget, and dispatches 1 Telegram deal', async () => {
    delete process.env.INSTAGRAM_ACCESS_TOKEN;
    process.env.TELEGRAM_BOT_TOKEN = '123456789:AAFakeTelegramBotTokenForTestingOnly';
    process.env.TELEGRAM_CHAT_ID = '@primary_chat_handle';
    process.env.TELEGRAM_ENABLED = 'true';
    process.env.CUELINKS_API_KEY = 'cuelinks_test_key_115';
    process.env.CRON_PING_SECRET = 'cron_secret_test_115';

    const cuelinksClient = CuelinksV3Client.getInstance();
    vi.spyOn(cuelinksClient, 'isConfigured').mockReturnValue(true);
    const syncMgr = CuelinksSyncManager.getInstance(cuelinksClient);
    const syncSpy = vi.spyOn(syncMgr, 'syncCuelinks').mockResolvedValue({
      success: true,
      status: { status: 'OK', offersRetrieved: 2, campaignsDiscovered: 1 },
      dealCandidates: []
    } as any);
    const hydSpy = vi.spyOn(syncMgr, 'hydrateMissingCampaignPayoutsD1').mockResolvedValue({ updated: 0 } as any);

    const dealEngine = AutonomousDealDiscoveryEngine.getInstance();
    const ingestSpy = vi.spyOn(dealEngine, 'ingestLiveCuelinksOffers').mockResolvedValue({
      fetched: 2,
      ingested: 1,
      skippedUnchanged: 1,
      stoppedByBudget: false,
      monetizable: 1,
      categories: ['Audio'],
      deals: []
    } as any);
    const recSpy = vi.spyOn(dealEngine, 'reconcileExistingDealCandidates').mockResolvedValue({
      reconciled: 1,
      processed: 1,
      failed: 0,
      deals: []
    } as any);
    vi.spyOn(dealEngine, 'getEligiblePublicDeals').mockResolvedValue({
      deals: [
        {
          id: 'deal_pr115_tg',
          title: 'boAt Rockerz 550 ANC',
          merchant: 'Flipkart',
          currentPriceINR: 1599,
          referencePriceINR: 4999,
          affiliateVerified: true,
          socialMediaPublishersAllowed: true,
          estimatedCommissionINR: 125
        }
      ]
    } as any);

    const igPollSpy = vi.spyOn(InstagramBusinessAdapter.getInstance(), 'pollAndReplyInstagramCommentsAndDms');
    const tgPostSpy = vi.spyOn(TelegramBotAdapter.getInstance(), 'postRichDealCard').mockResolvedValue({
      posted: true,
      messageId: 915
    });

    const db = getDb();
    db.prepare(
      `INSERT INTO automation_jobs (id, workflow_id, business_id, organization_id, idempotency_key, status, priority, payload_json, checkpoint_json, attempts, max_attempts, available_at, result_json, created_at, updated_at)
       VALUES ('job_pr115_recon', 'affiliate_offer_reconciliation', 'biz_platform_aro', 'org_owner_primary', 'pr115_recon_key_1', 'QUEUED', 0, '{}', '{}', 0, 3, datetime('now', '-5 minutes'), '{}', datetime('now'), datetime('now'))`
    ).run();

    const app = new Hono();
    app.route('/api/v1', apiRouter);

    const res1 = await app.request('/api/v1/cron/worker/claim-and-run?maxJobs=1', {
      method: 'POST',
      headers: { 'x-cron-secret': 'cron_secret_test_115' }
    });
    expect(res1.status).toBe(200);
    const json1: any = await res1.json();
    expect(json1.budgetStopped).toBe(false);
    expect(json1.completedWorkflowIds).toContain('affiliate_offer_reconciliation');
    expect(json1.telegramDispatched).toBe(true);
    expect(json1.stageCheckpoints).toEqual(
      expect.objectContaining({
        cuelinks: 'COMPLETED',
        telegram: 'DISPATCHED',
        instagram: 'SKIPPED_DISABLED'
      })
    );
    expect(igPollSpy).not.toHaveBeenCalled();
    expect(tgPostSpy).toHaveBeenCalledTimes(1);
    expect(syncSpy).toHaveBeenCalledTimes(1);

    const utcDate = new Date().toISOString().split('T')[0];
    const ckptRow = db
      .prepare(`SELECT id, payload_json FROM durable_events WHERE id = ?`)
      .get(`aff_recon_ckpt_cuelinks_${utcDate}`) as { id: string; payload_json: string };
    expect(ckptRow).toBeDefined();
    expect(JSON.parse(ckptRow.payload_json).completed).toBe(true);

    // EXPLAIN QUERY PLAN proof for checkpoint PK lookup
    const plan = db
      .prepare('EXPLAIN QUERY PLAN SELECT id, payload_json FROM durable_events WHERE id = ? LIMIT 1')
      .all(`aff_recon_ckpt_cuelinks_${utcDate}`) as Array<{ detail: string }>;
    expect(plan[0]?.detail).toMatch(/SEARCH durable_events USING COVERING INDEX|SEARCH durable_events USING INDEX/i);

    // c) Second run on same UTC day honors the D1 Cuelinks checkpoint and avoids redundant catalog sync/writes
    syncSpy.mockClear();
    hydSpy.mockClear();
    ingestSpy.mockClear();
    recSpy.mockClear();
    tgPostSpy.mockClear();

    db.prepare(
      `INSERT INTO automation_jobs (id, workflow_id, business_id, organization_id, idempotency_key, status, priority, payload_json, checkpoint_json, attempts, max_attempts, available_at, result_json, created_at, updated_at)
       VALUES ('job_pr115_recon_2', 'affiliate_offer_reconciliation', 'biz_platform_aro', 'org_owner_primary', 'pr115_recon_key_2', 'QUEUED', 0, '{}', '{}', 0, 3, datetime('now', '-5 minutes'), '{}', datetime('now'), datetime('now'))`
    ).run();

    const res2 = await app.request('/api/v1/cron/worker/claim-and-run?maxJobs=1', {
      method: 'POST',
      headers: { 'x-cron-secret': 'cron_secret_test_115' }
    });
    expect(res2.status).toBe(200);
    const json2: any = await res2.json();
    expect(json2.budgetStopped).toBe(false);
    expect(json2.stageCheckpoints.cuelinks).toBe('SKIPPED_CHECKPOINTED_TODAY');
    expect(syncSpy).not.toHaveBeenCalled();
    expect(hydSpy).not.toHaveBeenCalled();
    expect(ingestSpy).not.toHaveBeenCalled();
    expect(recSpy).not.toHaveBeenCalled();
  });

  it('c) Chunked affiliate_offer_reconciliation completes within soft deadline, persists partial progress, and resumes cleanly on next run', async () => {
    delete process.env.INSTAGRAM_ACCESS_TOKEN;
    delete process.env.TELEGRAM_BOT_TOKEN;
    process.env.CUELINKS_API_KEY = 'cuelinks_test_key_chunk_131';

    const cuelinksClient = CuelinksV3Client.getInstance();
    vi.spyOn(cuelinksClient, 'isConfigured').mockReturnValue(true);
    const syncMgr = CuelinksSyncManager.getInstance(cuelinksClient);
    const syncSpy = vi.spyOn(syncMgr, 'syncCuelinks').mockResolvedValue({
      success: true,
      status: { status: 'SUCCESS', offersRetrieved: 4, campaignsDiscovered: 1, lastSyncTimestamp: '2026-12-07T12:00:00.000Z' },
      dealCandidates: []
    } as any);

    let hydCall = 0;
    const hydSpy = vi.spyOn(syncMgr, 'hydrateMissingCampaignPayoutsD1').mockImplementation(async (_org, _biz, _limit, deadlineMs) => {
      hydCall++;
      expect(typeof deadlineMs).toBe('number');
      if (hydCall === 1) {
        // Simulate soft-deadline slice consumed during chunk 1
        const waitMs = Math.max(0, Number(deadlineMs) - Date.now() + 20);
        if (waitMs > 0) await new Promise((r) => setTimeout(r, Math.min(waitMs, 3500)));
        return {
          inspected: 5,
          updatedCampaigns: 1,
          syncedPublicDeals: 1,
          missingPayoutBreakdown: {},
          stoppedByBudget: true,
          hasMore: true
        };
      }
      return {
        inspected: 2,
        updatedCampaigns: 1,
        syncedPublicDeals: 1,
        missingPayoutBreakdown: {},
        stoppedByBudget: false,
        hasMore: false
      };
    });

    const dealEngine = AutonomousDealDiscoveryEngine.getInstance();
    const ingestSpy = vi.spyOn(dealEngine, 'ingestLiveCuelinksOffers').mockResolvedValue({
      fetched: 2,
      ingested: 1,
      stoppedByBudget: false,
      monetizable: 1,
      categories: ['Audio'],
      deals: []
    } as any);
    const recSpy = vi.spyOn(dealEngine, 'reconcileExistingDealCandidates').mockResolvedValue({
      reconciled: 1,
      processed: 1,
      failed: 0,
      deals: []
    } as any);
    vi.spyOn(dealEngine, 'evolveAndRotateCatalog').mockResolvedValue({ evaluated: 1, boosted: 0, rotatedOut: 0, featuredIds: [] } as any);

    const engine = AutomationRegistryEngine.getInstance();
    await engine.ensureInitialized(false, { skipQueueRecovery: true });

    // Run 1 with tight 4000ms budget exits cleanly before hard deadline without WORKFLOW_DEADLINE_EXCEEDED
    const exec1 = await engine.executeWorkflow('affiliate_offer_reconciliation', 'CLOUDFLARE_CRON', 4000);
    expect(exec1.status).toBe('PARTIAL');
    expect(exec1.errorMessage).toBeNull();
    expect(exec1.resultSummary.chunkedResumable).toBe(true);
    expect(exec1.resultSummary.completedPhases).toEqual(
      expect.objectContaining({ sync: true, hydration: false })
    );
    expect(syncSpy).toHaveBeenCalledTimes(1);
    expect(hydSpy).toHaveBeenCalledTimes(1);
    expect(ingestSpy).not.toHaveBeenCalled();

    const db = getDb();
    const utcDate = new Date().toISOString().split('T')[0];
    const ckpt1 = JSON.parse(
      (db.prepare(`SELECT payload_json FROM durable_events WHERE id = ?`).get(`aff_recon_ckpt_cuelinks_${utcDate}`) as any).payload_json
    );
    expect(ckpt1.completed).toBe(false);
    expect(ckpt1.completedPhases.sync).toBe(true);
    expect(ckpt1.completedPhases.hydration).toBe(false);

    // Run 2 skips completed sync phase, resumes hydration, and completes remaining phases
    const exec2 = await engine.executeWorkflow('affiliate_offer_reconciliation', 'CLOUDFLARE_CRON', 4000);
    expect(exec2.errorMessage).toBeNull();
    expect(exec2.status).toBe('COMPLETED');
    expect(syncSpy).toHaveBeenCalledTimes(1);
    expect(hydSpy).toHaveBeenCalledTimes(2);
    expect(ingestSpy).toHaveBeenCalledTimes(1);
    expect(recSpy).toHaveBeenCalledTimes(1);

    const ckpt2 = JSON.parse(
      (db.prepare(`SELECT payload_json FROM durable_events WHERE id = ?`).get(`aff_recon_ckpt_cuelinks_${utcDate}`) as any).payload_json
    );
    expect(ckpt2.completed).toBe(true);
    expect(ckpt2.completedPhases).toEqual(
      expect.objectContaining({ sync: true, hydration: true, liveOffers: true, candidates: true, rotate: true })
    );
  });

  it('d) syncCuelinks chunks offer conversion via wf_cuelinks_offer_sync_cursor and resumes remaining offers on next run', async () => {
    process.env.CUELINKS_API_KEY = 'cuelinks_test_key_offer_chunk_131';
    process.env.CUELINKS_CHANNEL_ID = '331585';

    const cuelinksClient = CuelinksV3Client.getInstance();
    vi.spyOn(cuelinksClient, 'isConfigured').mockReturnValue(true);
    vi.spyOn(cuelinksClient, 'ping').mockResolvedValue({
      connected: true,
      publisherId: '281897',
      scopes: ['read:campaigns', 'read:offers', 'write:links', 'read:channels', 'read:transactions', 'read:reports'],
      hasRequiredScopes: true,
      missingScopes: []
    } as any);
    vi.spyOn(cuelinksClient, 'getChannels').mockResolvedValue([
      { id: 331585, name: 'ARO', url: 'https://ai-marketing-organization.onrender.com', status: 'approved' }
    ] as any);
    vi.spyOn(cuelinksClient, 'searchCampaigns').mockResolvedValue({
      total: 1,
      total_pages: 1,
      campaigns: [{ id: 101, name: 'Plum', status: 'active', access_status: 'approved', domain: 'plumgoodness.com', payout: '10%', payout_type: 'CPS', epc_7d: 2.5 }]
    } as any);
    vi.spyOn(cuelinksClient, 'getLiveOffers').mockResolvedValue({
      total_pages: 1,
      offers: [1, 2, 3, 4].map((n) => ({
        id: 900 + n,
        campaign_id: 101,
        campaign_name: 'Plum',
        title: `Plum Offer ${n}`,
        url: `https://plumgoodness.com/products/serum-${n}`,
        discount_price: 500 + n * 10
      }))
    } as any);
    const convertSpy = vi.spyOn(cuelinksClient, 'convertLink').mockImplementation(async ({ url }: any) => ({
      affiliated: true,
      tracking_url: `https://linksredirect.com/?url=${encodeURIComponent(url)}`,
      short_url: `https://clnk.in/test_${url.slice(-1)}`
    }) as any);
    vi.spyOn(cuelinksClient, 'getTransactions').mockResolvedValue({ transactions: [], total_pages: 1 } as any);
    vi.spyOn(cuelinksClient, 'getPerformanceReport').mockResolvedValue({ data: [], totals: { clicks: 12, transactions: 0 } } as any);

    const syncMgr = CuelinksSyncManager.getInstance(cuelinksClient);

    // Run 1 converts first 2 offers and saves offset=2 cursor
    const res1 = await syncMgr.syncCuelinks('org_owner_primary', 'biz_platform_aro', {
      maxOfferConversions: 2,
      deadlineMs: Date.now() + 5000
    });
    expect(res1.success).toBe(true);
    expect(res1.status.status).toBe('PARTIAL_SUCCESS');
    expect(res1.dealCandidates).toHaveLength(2);
    expect(res1.dealCandidates.map((d) => d.title)).toEqual(['Plum Offer 1', 'Plum Offer 2']);
    expect(res1.hasMore).toBe(true);
    expect(res1.stoppedByBudget).toBe(true);
    expect(res1.reason).toMatch(/continuation|chunk|budget/i);
    expect(res1.status.lastSyncTimestamp).not.toBe('NEVER');
    expect(convertSpy).toHaveBeenCalledTimes(2);

    const db = getDb();
    const cursor1 = JSON.parse(
      (db.prepare(`SELECT outputs_json FROM workflows WHERE id = 'wf_cuelinks_offer_sync_cursor'`).get() as any).outputs_json
    );
    expect(cursor1.inProgress).toBe(true);
    expect(cursor1.offerOffset).toBe(2);

    // Run 2 resumes from offerOffset=2 and completes remaining 2 offers
    const res2 = await syncMgr.syncCuelinks('org_owner_primary', 'biz_platform_aro', {
      maxOfferConversions: 2,
      deadlineMs: Date.now() + 5000
    });
    expect(res2.success).toBe(true);
    expect(res2.status.status).toBe('SUCCESS');
    expect(res2.dealCandidates).toHaveLength(2);
    expect(res2.dealCandidates.map((d) => d.title)).toEqual(['Plum Offer 3', 'Plum Offer 4']);
    expect(res2.hasMore).toBeFalsy();
    expect(convertSpy).toHaveBeenCalledTimes(4);

    const cursor2 = JSON.parse(
      (db.prepare(`SELECT outputs_json FROM workflows WHERE id = 'wf_cuelinks_offer_sync_cursor'`).get() as any).outputs_json
    );
    expect(cursor2.inProgress).toBe(false);
    expect(cursor2.offerOffset).toBe(0);
  });
});
