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

  it('e) Resumable PARTIAL progress (chunkedResumable: true, errorMessage: null) never increments retryCount or trips circuit breaker across > maxRetries runs', async () => {
    const db = getDb();
    const engine = AutomationRegistryEngine.getInstance();
    await engine.ensureInitialized(false, { skipQueueRecovery: true });

    const { AutonomousLearningEngine } = await import('../../src/audit/autonomous-learning-engine.js');
    const recordFailureSpy = vi.spyOn(AutonomousLearningEngine.getInstance(), 'recordFailure');

    vi.spyOn(engine as any, 'dispatchWorkflowRunner').mockImplementation(async (_wfId: any, _budgetMs: any) => ({
      status: 'PARTIAL',
      itemsProcessed: 4,
      itemsSucceeded: 4,
      itemsFailed: 0,
      checkpoint: { stage: 'freshness', nextStage: 'freshness', batch: 1 },
      summary: { configured: true, chunkedResumable: true, exitReason: 'PARTIAL_FRESHNESS_BATCH_HAS_MORE' }
    }));

    const wfBefore = db
      .prepare(`SELECT max_retries FROM automation_registry WHERE id = 'affiliate_offer_reconciliation'`)
      .get() as { max_retries: number };
    const totalRuns = Math.max(5, Number(wfBefore?.max_retries || 3) + 2);

    for (let i = 0; i < totalRuns; i++) {
      const startedBeforeMs = Date.now();
      const exec = await engine.executeWorkflow('affiliate_offer_reconciliation', 'CLOUDFLARE_CRON', 25000);
      expect(exec.status).toBe('PARTIAL');
      expect(exec.errorMessage).toBeNull();
      expect(exec.ownerActionRequired).toBeNull();
      expect(exec.checkpoint).toEqual(expect.objectContaining({ stage: 'freshness', nextStage: 'freshness' }));
      expect(exec.resultSummary?.chunkedResumable).toBe(true);

      const wfRow = db
        .prepare(`SELECT last_status, retry_count, owner_action_required, next_retry_at, next_scheduled_at FROM automation_registry WHERE id = 'affiliate_offer_reconciliation'`)
        .get() as any;
      expect(wfRow.last_status).toBe('PARTIAL');
      expect(wfRow.retry_count).toBe(0);
      expect(wfRow.owner_action_required).toBeNull();

      const nextRetryMs = Date.parse(wfRow.next_retry_at);
      const nextSchedMs = Date.parse(wfRow.next_scheduled_at);
      expect(nextRetryMs - startedBeforeMs).toBeGreaterThanOrEqual(55_000);
      expect(nextRetryMs - startedBeforeMs).toBeLessThanOrEqual(130_000);
      expect(nextSchedMs).toBe(nextRetryMs);
    }

    expect(recordFailureSpy).not.toHaveBeenCalled();
  });

  it('f) Real errors, hard-deadline PARTIAL, and non-resumable PARTIAL still increment retryCount and trip CIRCUIT_BREAKER_TRIGGERED', async () => {
    const db = getDb();
    const engine = AutomationRegistryEngine.getInstance();
    await engine.ensureInitialized(false, { skipQueueRecovery: true });

    const { AutonomousLearningEngine } = await import('../../src/audit/autonomous-learning-engine.js');
    const recordFailureSpy = vi.spyOn(AutonomousLearningEngine.getInstance(), 'recordFailure');

    // Run 1: non-resumable PARTIAL (chunkedResumable missing)
    vi.spyOn(engine as any, 'dispatchWorkflowRunner')
      .mockResolvedValueOnce({
        status: 'PARTIAL',
        itemsProcessed: 1,
        itemsSucceeded: 0,
        itemsFailed: 1,
        error: 'PARTIAL_PROVIDER_FAILURE',
        summary: { configured: true }
      })
      // Run 2: hard deadline exceeded
      .mockImplementationOnce(
        () => new Promise((resolve) => setTimeout(() => resolve({ status: 'COMPLETED' }), 5000))
      )
      // Run 3: real error -> hits default maxRetries (3) and blocks
      .mockRejectedValueOnce(new Error('UPSTREAM_DOWN_CRITICAL'));

    const exec1 = await engine.executeWorkflow('quota_health_checks', 'MANUAL', 5000);
    expect(exec1.status).toBe('PARTIAL');
    let wfRow = db.prepare(`SELECT retry_count, last_status FROM automation_registry WHERE id = 'quota_health_checks'`).get() as any;
    expect(wfRow.retry_count).toBe(1);

    const exec2 = await engine.executeWorkflow('quota_health_checks', 'MANUAL', 80);
    expect(exec2.status).toBe('PARTIAL');
    expect(exec2.errorMessage).toContain('WORKFLOW_DEADLINE_EXCEEDED');
    wfRow = db.prepare(`SELECT retry_count, last_status FROM automation_registry WHERE id = 'quota_health_checks'`).get() as any;
    expect(wfRow.retry_count).toBe(2);
    expect(recordFailureSpy).toHaveBeenCalledWith(
      expect.objectContaining({ workflow: 'quota_health_checks', errorClass: 'TIME_BUDGET_EXCEEDED' })
    );

    const exec3 = await engine.executeWorkflow('quota_health_checks', 'MANUAL', 5000);
    expect(exec3.status).toBe('BLOCKED');
    expect(exec3.ownerActionRequired).toContain('CIRCUIT_BREAKER_TRIGGERED');
    wfRow = db.prepare(`SELECT retry_count, last_status, owner_action_required FROM automation_registry WHERE id = 'quota_health_checks'`).get() as any;
    expect(wfRow.last_status).toBe('BLOCKED');
    expect(wfRow.retry_count).toBe(3);
    expect(wfRow.owner_action_required).toContain('CIRCUIT_BREAKER_TRIGGERED');
  });

  it('g) Hard deadline aborts in-flight runner signal and prevents any late D1 writes after completedAt', async () => {
    const { D1RevenueRepository } = await import('../../src/db/d1-revenue-repository.js');
    const engine = AutomationRegistryEngine.getInstance();
    await engine.ensureInitialized(false, { skipQueueRecovery: true });

    let observedAborted = false;
    let lateWriteAttempted = false;
    const writeSpy = vi.spyOn(D1RevenueRepository.getInstance(), 'executeWrite');

    vi.spyOn(engine as any, 'dispatchWorkflowRunner').mockImplementation(async (_wfId: string, _budgetMs: number, signal?: AbortSignal) => {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          if (!signal?.aborted) {
            lateWriteAttempted = true;
            void D1RevenueRepository.getInstance().executeWrite('durable_events', 'SELECT 1', []);
          }
          resolve();
        }, 400);
        signal?.addEventListener('abort', () => {
          observedAborted = true;
          clearTimeout(timer);
          resolve();
        }, { once: true });
      });
      return { status: 'COMPLETED', itemsProcessed: 0, itemsSucceeded: 0, itemsFailed: 0, summary: {} };
    });

    const exec = await engine.executeWorkflow('affiliate_offer_reconciliation', 'CLOUDFLARE_CRON', 90);
    const writesAtReturn = writeSpy.mock.calls.length;
    await new Promise((r) => setTimeout(r, 150));

    expect(exec.status).toBe('PARTIAL');
    expect(exec.errorMessage).toContain('WORKFLOW_DEADLINE_EXCEEDED');
    expect(observedAborted).toBe(true);
    expect(lateWriteAttempted).toBe(false);
    // Zero late D1 writes occur from any detached runner after executeWorkflow settles/completes
    expect(writeSpy.mock.calls.length).toBe(writesAtReturn);
  });

  it('h) affiliate_offer_reconciliation exits immediately after freshness slice when staleDealsHasMore: true without entering Cuelinks hydration, then advances next slice', async () => {
    delete process.env.INSTAGRAM_ACCESS_TOKEN;
    delete process.env.TELEGRAM_BOT_TOKEN;
    process.env.CUELINKS_API_KEY = 'cuelinks_test_key_freshness_gate';

    const db = getDb();
    db.prepare(`DELETE FROM public_deals`).run();
    const staleTs = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
    const insertDeal = db.prepare(`
      INSERT INTO public_deals (
        id, slug, canonical_slug, title, brand, merchant, category, sector_code, product_url, affiliate_url,
        current_price_inr, currency, reference_price_inr, discount_percent, availability, verification_status,
        deal_kind, evidence_json, product_verified, discount_verification_type, last_verified_at,
        affiliate_verified, is_monetizable, created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, 'Minimalist', 'Minimalist', 'Skincare', 'HEALTH_SKINCARE', ?, ?, 599, 'INR', 699, 14, 'IN_STOCK', 'AFFILIATE_VERIFIED',
        'PRODUCT', ?, 1, 'MERCHANT_VERIFIED', ?, 1, 1, ?, ?
      )
    `);
    for (const n of [1, 2, 3, 4, 5]) {
      const url = `https://beminimalist.co/products/item-${n}`;
      insertDeal.run(
        `deal_fresh_gate_${n}`,
        `minimalist-item-${n}`,
        `minimalist-item-${n}`,
        `Minimalist Serum Gate ${n}`,
        url,
        `https://linksredirect.com/?cid=331585&source=linkkit&url=${encodeURIComponent(url)}`,
        JSON.stringify({ isSeedFallback: false, affiliateNetwork: 'CUELINKS', affiliateCampaignId: '5010', priceHistory: [] }),
        staleTs,
        staleTs,
        staleTs
      );
    }

    const { CommercialOpportunitySelector } = await import('../../src/commission/commercial-opportunity-selector.js');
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
    const syncMgr = CuelinksSyncManager.getInstance(cuelinksClient);
    const syncSpy = vi.spyOn(syncMgr, 'syncCuelinks').mockResolvedValue({
      success: true,
      status: { status: 'SUCCESS', offersRetrieved: 0, campaignsDiscovered: 0 },
      dealCandidates: []
    } as any);
    const hydSpy = vi.spyOn(syncMgr, 'hydrateMissingCampaignPayoutsD1').mockResolvedValue({
      inspected: 0, updatedCampaigns: 0, syncedPublicDeals: 0, missingPayoutBreakdown: {}, hasMore: false
    });

    const dealEngine = AutonomousDealDiscoveryEngine.getInstance();
    vi.spyOn(dealEngine, 'ingestLiveCuelinksOffers').mockResolvedValue({ fetched: 0, ingested: 0, stoppedByBudget: false, monetizable: 0, categories: [], deals: [] } as any);
    vi.spyOn(dealEngine, 'reconcileExistingDealCandidates').mockResolvedValue({ reconciled: 0, processed: 0, failed: 0, deals: [] } as any);
    vi.spyOn(dealEngine, 'evolveAndRotateCatalog').mockResolvedValue({ evaluated: 0, boosted: 0, rotatedOut: 0, featuredIds: [] } as any);

    const engine = AutomationRegistryEngine.getInstance();
    await engine.ensureInitialized(false, { skipQueueRecovery: true });

    // Run 1: Refreshes 4/5 deals, sees staleDealsHasMore=true -> exits immediately WITHOUT calling syncCuelinks or hydrateMissingCampaignPayoutsD1
    const run1 = await engine.executeWorkflow('affiliate_offer_reconciliation', 'CLOUDFLARE_CRON', 25000);
    expect(run1.status).toBe('PARTIAL');
    expect(run1.errorMessage).toBeNull();
    expect(run1.resultSummary.chunkedResumable).toBe(true);
    expect(run1.resultSummary.staleDealsChecked).toBe(4);
    expect(run1.resultSummary.staleDealsRefreshed).toBe(4);
    expect(run1.resultSummary.staleDealsHasMore).toBe(true);
    expect(run1.resultSummary.nextStage).toBe('freshness');
    expect(syncSpy).not.toHaveBeenCalled();
    expect(hydSpy).not.toHaveBeenCalled();

    const wfAfterRun1 = db
      .prepare(`SELECT retry_count, last_status, owner_action_required FROM automation_registry WHERE id = 'affiliate_offer_reconciliation'`)
      .get() as any;
    expect(wfAfterRun1.retry_count).toBe(0);
    expect(wfAfterRun1.last_status).toBe('PARTIAL');
    expect(wfAfterRun1.owner_action_required).toBeNull();

    // Run 2: Advances cleanly to the 5th stale deal (staleDealsHasMore=false) and completes Cuelinks phases
    const run2 = await engine.executeWorkflow('affiliate_offer_reconciliation', 'CLOUDFLARE_CRON', 25000);
    expect(run2.status).toBe('COMPLETED');
    expect(run2.resultSummary.staleDealsChecked).toBe(1);
    expect(run2.resultSummary.staleDealsRefreshed).toBe(1);
    expect(run2.resultSummary.staleDealsHasMore).toBe(false);
    expect(syncSpy).toHaveBeenCalledTimes(1);
    expect(hydSpy).toHaveBeenCalledTimes(1);
  });

  it('h) runDueWorkflows handles ISO-8601 UTC timestamps, skips BLOCKED/RUNNING/future rows, and enforces single-flight overlap guard', async () => {
    const db = getDb();
    const engine = AutomationRegistryEngine.getInstance();
    await engine.ensureInitialized(false, { skipQueueRecovery: true });

    // Set future default for all rows
    db.prepare(`UPDATE automation_registry SET next_scheduled_at = '2099-01-01T00:00:00.000Z', next_retry_at = NULL`).run();

    // Future ISO-8601 same-day string vs overdue ISO-8601 string ('T'/'Z' separator test!)
    const futureIso = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    const pastIso = '2026-12-08T01:06:30.855Z';

    db.prepare(`UPDATE automation_registry SET enabled = 1, last_status = 'IDLE', next_scheduled_at = ? WHERE id = 'payment_status_reconciliation'`).run(futureIso);
    db.prepare(`UPDATE automation_registry SET enabled = 1, last_status = 'BLOCKED', next_scheduled_at = ? WHERE id = 'daily_market_demand_research'`).run(pastIso);
    db.prepare(`UPDATE automation_registry SET enabled = 1, last_status = 'RUNNING', last_started_at = datetime('now'), next_scheduled_at = ? WHERE id = 'b2b_suppression_and_compliance_audit'`).run(pastIso);
    db.prepare(
      `UPDATE automation_registry
       SET enabled = 1, last_status = 'PARTIAL', next_scheduled_at = ?, next_retry_at = ?
       WHERE id = 'affiliate_offer_reconciliation'`
    ).run(pastIso, pastIso);

    let activeConcurrent = 0;
    let maxConcurrent = 0;
    const runnerSpy = vi.spyOn(engine as any, 'dispatchWorkflowRunner').mockImplementation(async () => {
      activeConcurrent++;
      maxConcurrent = Math.max(maxConcurrent, activeConcurrent);
      await new Promise((r) => setTimeout(r, 40));
      activeConcurrent--;
      return {
        status: 'PARTIAL',
        itemsProcessed: 2,
        itemsSucceeded: 2,
        itemsFailed: 0,
        summary: { chunkedResumable: true }
      };
    });

    const [tick1, tick2] = await Promise.all([
      engine.runDueWorkflows('CLOUDFLARE_CRON', 20000, 1),
      engine.runDueWorkflows('CLOUDFLARE_CRON', 20000, 1)
    ]);

    const totalExecuted = tick1.workflowsExecuted + tick2.workflowsExecuted;
    expect(totalExecuted).toBe(1);
    expect(maxConcurrent).toBe(1);
    expect(runnerSpy).toHaveBeenCalledTimes(1);
    const executedTick = tick1.workflowsExecuted === 1 ? tick1 : tick2;
    expect(executedTick.results[0].id).toBe('affiliate_offer_reconciliation');
    expect(executedTick.results[0].status).toBe('PARTIAL');
  });

  it('i) affiliate_offer_reconciliation socialCandidates strictly exclude Health & Beauty / skincare / sunscreen / supplements', async () => {
    process.env.TELEGRAM_BOT_TOKEN = '123456789:AAFakeTelegramBotTokenForTestingOnly';
    process.env.TELEGRAM_CHAT_ID = '@PriceDropDealsIndia101';
    process.env.TELEGRAM_ENABLED = 'true';

    const cuelinksClient = CuelinksV3Client.getInstance();
    vi.spyOn(cuelinksClient, 'isConfigured').mockReturnValue(true);
    const syncMgr = CuelinksSyncManager.getInstance(cuelinksClient);
    vi.spyOn(syncMgr, 'syncCuelinks').mockResolvedValue({
      success: true,
      status: { status: 'OK', offersRetrieved: 0, campaignsDiscovered: 0 },
      dealCandidates: []
    } as any);
    vi.spyOn(syncMgr, 'hydrateMissingCampaignPayoutsD1').mockResolvedValue({ updated: 0 } as any);

    const dealEngine = AutonomousDealDiscoveryEngine.getInstance();
    vi.spyOn(dealEngine, 'ingestLiveCuelinksOffers').mockResolvedValue({ fetched: 0, ingested: 0, deals: [] } as any);
    vi.spyOn(dealEngine, 'reconcileExistingDealCandidates').mockResolvedValue({ reconciled: 0, processed: 0, failed: 0, deals: [] } as any);
    vi.spyOn(dealEngine, 'evolveAndRotateCatalog').mockResolvedValue({ evaluated: 0, boosted: 0, rotatedOut: 0, featuredIds: [] } as any);

    vi.spyOn(dealEngine, 'getEligiblePublicDeals').mockResolvedValue({
      deals: [
        {
          id: 'deal_skincare_blocked',
          title: 'Minimalist 10% Niacinamide Face Serum + SPF 50 Sunscreen',
          category: 'Health & Beauty',
          merchant: 'Minimalist',
          currentPriceINR: 599,
          affiliateVerified: true,
          socialMediaPublishersAllowed: true,
          estimatedCommissionINR: 500
        },
        {
          id: 'deal_supplement_blocked',
          title: 'Plant Protein Vitamin Supplement 1kg',
          category: 'Health',
          merchant: 'Kapiva',
          currentPriceINR: 1199,
          affiliateVerified: true,
          socialMediaPublishersAllowed: true,
          estimatedCommissionINR: 450
        },
        {
          id: 'deal_headphones_allowed',
          title: 'JBL Tune 510BT Wireless Headphones',
          category: 'Electronics',
          merchant: 'Flipkart',
          currentPriceINR: 2499,
          affiliateVerified: true,
          socialMediaPublishersAllowed: true,
          estimatedCommissionINR: 90
        }
      ]
    } as any);

    const tgPostSpy = vi.spyOn(TelegramBotAdapter.getInstance(), 'postRichDealCard').mockResolvedValue({
      posted: true,
      messageId: 777
    });

    const engine = AutomationRegistryEngine.getInstance();
    await engine.ensureInitialized(false, { skipQueueRecovery: true });
    const exec = await engine.executeWorkflow('affiliate_offer_reconciliation', 'CLOUDFLARE_CRON', 25000);

    expect(tgPostSpy).toHaveBeenCalledTimes(1);
    expect(tgPostSpy.mock.calls[0][0].id).toBe('deal_headphones_allowed');
    expect(exec.resultSummary.telegramAutopilotDealId).toBe('deal_headphones_allowed');
  });
});
