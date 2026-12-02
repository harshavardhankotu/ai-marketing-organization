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
});
