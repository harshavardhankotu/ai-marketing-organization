import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_PATH = ':memory:';
});

import fs from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { getDb, closeDb } from '../../src/db/client.js';
import { apiRouter, resetLastCronDrainSummaryForTesting } from '../../src/routes/api.js';
import { AutomationRegistryEngine } from '../../src/automation/automation-registry-engine.js';
import { DurableJobQueue } from '../../src/automation/durable-job-queue.js';
import { CommercialSchedulePolicy } from '../../src/automation/commercial-schedule-policy.js';
import { handleWorkerScheduled, type Env as WorkerEnv } from '../../../cloudflare-worker/src/worker.js';

describe('PR #133 — Minute-Level Scheduler Due-Dispatch & Worker Routing', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    closeDb();
    getDb();
    AutomationRegistryEngine.resetInstance();
    DurableJobQueue.resetInstance();
    resetLastCronDrainSummaryForTesting();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it('1. Rejects unauthenticated /cron/worker/due-dispatch requests with 401 and rejects placeholder prod secret with 403', async () => {
    const app = new Hono();
    app.route('/api/v1', apiRouter);

    const noSecretRes = await app.request('/api/v1/cron/worker/due-dispatch', {
      method: 'POST'
    });
    expect(noSecretRes.status).toBe(401);

    const badSecretRes = await app.request('/api/v1/cron/worker/due-dispatch', {
      method: 'POST',
      headers: { 'X-Cron-Secret': 'wrong-secret' }
    });
    expect(badSecretRes.status).toBe(401);

    process.env.NODE_ENV = 'production';
    process.env.CRON_PING_SECRET = 'cron_ping_default_dev';
    const prodPlaceholderRes = await app.request('/api/v1/cron/worker/due-dispatch', {
      method: 'POST',
      headers: { 'X-Cron-Secret': 'cron_ping_default_dev' }
    });
    expect(prodPlaceholderRes.status).toBe(403);
  });

  it('2. Idle fast-path returns NO_WORK_DUE when allowlisted workflows are future-scheduled and ignores cron-excluded overdue workflows', async () => {
    const db = getDb();
    const engine = AutomationRegistryEngine.getInstance();
    await engine.ensureInitialized(false, { skipQueueRecovery: true });

    const futureIso = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    const pastIso = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    db.prepare(`UPDATE automation_registry SET next_scheduled_at = ?, next_retry_at = NULL, last_status = 'COMPLETED'`).run(futureIso);
    // Mark a cron-excluded workflow as past due — due-dispatch MUST ignore it
    db.prepare(`UPDATE automation_registry SET next_scheduled_at = ? WHERE id = 'prospect_discovery_validation'`).run(pastIso);

    const execSpy = vi.spyOn(engine, 'executeWorkflow');
    const app = new Hono();
    app.route('/api/v1', apiRouter);

    const res = await app.request('/api/v1/cron/worker/due-dispatch', {
      method: 'POST',
      headers: { 'X-Cron-Secret': 'cron_ping_default_dev' }
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(json.success).toBe(true);
    expect(json.dispatched).toBe(false);
    expect(json.idle).toBe(true);
    expect(json.reason).toBe('NO_WORK_DUE');
    expect(json.dueWorkflowIds).toEqual([]);
    expect(execSpy).not.toHaveBeenCalled();
  });

  it('3. Dispatches resumable PARTIAL affiliate_offer_reconciliation past a prior 12h bucket job and advances to COMPLETED with retry_count = 0', async () => {
    const db = getDb();
    const engine = AutomationRegistryEngine.getInstance();
    await engine.ensureInitialized(false, { skipQueueRecovery: true });

    const futureIso = new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString();
    const dueRetryIso = new Date(Date.now() - 2 * 60 * 1000).toISOString();
    db.prepare(`UPDATE automation_registry SET next_scheduled_at = ?, next_retry_at = NULL, last_status = 'COMPLETED'`).run(futureIso);

    // Seed an existing 12-hour bucket PARTIAL job (which previously blocked re-enqueueing)
    const bucketKey = CommercialSchedulePolicy.getIdempotencyKey('affiliate_offer_reconciliation', new Date());
    db.prepare(
      `INSERT INTO automation_jobs (id, workflow_id, business_id, organization_id, idempotency_key, status, priority, payload_json, checkpoint_json, attempts, max_attempts, available_at, result_json, created_at, updated_at)
       VALUES ('job_prior_partial_1', 'affiliate_offer_reconciliation', 'biz_platform_aro', 'org_owner_primary', ?, 'PARTIAL', 0, '{}', '{}', 1, 3, datetime('now', '-5 minutes'), '{"chunkedResumable":true}', datetime('now', '-5 minutes'), datetime('now', '-5 minutes'))`
    ).run(bucketKey);

    // Mark affiliate_offer_reconciliation as resumable PARTIAL whose 90s retry slot is now due
    db.prepare(
      `UPDATE automation_registry
       SET last_status = 'PARTIAL', retry_count = 0, next_scheduled_at = ?, next_retry_at = ?, last_error = NULL
       WHERE id = 'affiliate_offer_reconciliation'`
    ).run(dueRetryIso, dueRetryIso);

    vi.spyOn(engine, 'executeWorkflow').mockImplementationOnce(async (wfId) => {
      const nextRunIso = CommercialSchedulePolicy.calculateNextRunUTC(wfId).toISOString();
      db.prepare(
        `UPDATE automation_registry
         SET last_status = 'COMPLETED', retry_count = 0, next_scheduled_at = ?, next_retry_at = NULL, last_error = NULL
         WHERE id = ?`
      ).run(nextRunIso, wfId);
      const nowIso = new Date().toISOString();
      return {
        id: 'aex_due_resume_1',
        workflowId: wfId,
        triggerSource: 'CLOUDFLARE_CRON',
        startedAt: nowIso,
        completedAt: nowIso,
        durationMs: 120,
        status: 'COMPLETED',
        itemsProcessed: 4,
        itemsSucceeded: 4,
        itemsFailed: 0,
        checkpoint: {},
        resultSummary: {
          telegramDispatched: true,
          stageCheckpoints: { freshness: { status: 'COMPLETED' }, telegram: 'DISPATCHED' }
        },
        ownerActionRequired: null,
        errorMessage: null,
        createdAt: nowIso
      };
    });

    const app = new Hono();
    app.route('/api/v1', apiRouter);

    const res = await app.request('/api/v1/cron/worker/due-dispatch?budgetMs=20000&maxJobs=2', {
      method: 'POST',
      headers: { 'X-Cron-Secret': 'cron_ping_default_dev' }
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(json.success).toBe(true);
    expect(json.dispatched).toBe(true);
    expect(json.dueWorkflowIds).toEqual(['affiliate_offer_reconciliation']);
    expect(json.enqueuedWorkflowIds).toEqual(['affiliate_offer_reconciliation']);
    expect(json.completedWorkflowIds).toEqual(['affiliate_offer_reconciliation']);
    expect(json.telegramDispatched).toBe(true);

    const regRow = db
      .prepare(`SELECT last_status, retry_count, last_error FROM automation_registry WHERE id = 'affiliate_offer_reconciliation'`)
      .get() as any;
    expect(regRow.last_status).toBe('COMPLETED');
    expect(regRow.retry_count).toBe(0);
    expect(regRow.last_error).toBeNull();

    // Subsequent minute tick must immediately settle into idle NO_WORK_DUE
    const nextRes = await app.request('/api/v1/cron/worker/due-dispatch', {
      method: 'POST',
      headers: { 'X-Cron-Secret': 'cron_ping_default_dev' }
    });
    expect(nextRes.status).toBe(200);
    const nextJson = (await nextRes.json()) as any;
    expect(nextJson.dispatched).toBe(false);
    expect(nextJson.reason).toBe('NO_WORK_DUE');
  });

  it('4. Cloudflare Worker scheduled() routes * * * * * strictly to /api/v1/cron/worker/due-dispatch and 30 3,15 * * * to ping + claim-and-run', async () => {
    let wranglerPath = path.resolve(process.cwd(), 'packages/cloudflare-worker/wrangler.toml');
    if (!fs.existsSync(wranglerPath)) {
      wranglerPath = path.resolve(process.cwd(), '../cloudflare-worker/wrangler.toml');
    }
    const toml = fs.readFileSync(wranglerPath, 'utf8');
    expect(toml).toContain('"30 3,15 * * *"');
    expect(toml).toContain('"* * * * *"');

    const calls: Array<{ url: string; method?: string; secret?: string | null }> = [];
    const fetchMock = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init?: any) => {
      const url = typeof input === 'string' ? input : input?.url || '';
      const headers = new Headers(init?.headers || {});
      calls.push({ url, method: init?.method, secret: headers.get('X-Cron-Secret') });
      if (url.includes('/api/v1/cron/worker/due-dispatch')) {
        return new Response(JSON.stringify({ success: true, dispatched: false, reason: 'NO_WORK_DUE' }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (url.includes('/api/v1/cron/ping')) {
        return new Response(JSON.stringify({ success: true, accepted: true }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (url.includes('/api/v1/cron/worker/claim-and-run')) {
        return new Response(JSON.stringify({ success: true, claimed: false, jobsExecutedCount: 0, doctorMaintenanceDue: false }), {
          status: 200,
          headers: { 'content-type': 'application/json' }
        });
      }
      return new Response('unexpected', { status: 500 });
    });

    const env: WorkerEnv = {
      BACKEND_URL: 'https://backend.example.com',
      CRON_PING_SECRET: 'test_cron_secret_123'
    };

    const minuteRes = await handleWorkerScheduled({ cron: '* * * * *', scheduledTime: Date.now() }, env);
    expect(minuteRes.mode).toBe('DUE_DISPATCH');
    expect(minuteRes.ok).toBe(true);
    expect(minuteRes.dispatched).toBe(false);
    expect(minuteRes.reason).toBe('NO_WORK_DUE');
    expect(calls.length).toBe(1);
    expect(calls[0].url).toContain('https://backend.example.com/api/v1/cron/worker/due-dispatch');
    expect(calls[0].secret).toBe('test_cron_secret_123');

    calls.length = 0;
    const twiceDailyRes = await handleWorkerScheduled({ cron: '30 3,15 * * *', scheduledTime: Date.now() }, env);
    expect(twiceDailyRes.mode).toBe('TWICE_DAILY_CYCLE');
    expect(twiceDailyRes.ok).toBe(true);
    expect(calls.map((c) => new URL(c.url).pathname)).toEqual([
      '/api/v1/cron/ping',
      '/api/v1/cron/worker/claim-and-run'
    ]);
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it('5. TelegramBotAdapter requires ok===true & positive numeric message_id (no || 1 fallback) and MultiChannelOutbox never marks channel_deal_card SENT without verified deliveryId', async () => {
    const { TelegramBotAdapter } = await import('../../src/integrations/telegram-adapter.js');
    const { MultiChannelOutbox } = await import('../../src/commerce/multi-channel-outbox.js');

    process.env.TELEGRAM_ENABLED = 'true';
    process.env.TELEGRAM_BOT_TOKEN = '123456:TEST_TOKEN_SECRET';
    process.env.TELEGRAM_CHAT_ID = '-1001234567890';
    TelegramBotAdapter.resetInstance();
    const tg = TelegramBotAdapter.getInstance();

    // 1. postPublishedGuide rejects missing message_id (no || 1 fallback) and ok: false
    const missingIdGuide = await tg.postPublishedGuide({
      title: 'boAt Rockerz 450 Deal',
      summary: 'Verified audio deal',
      guideUrl: 'https://example.com/deals/boat-rockerz-450',
      fetchFn: vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 })
      ) as any
    });
    expect(missingIdGuide.posted).toBe(false);
    expect(missingIdGuide.reason).toContain('TELEGRAM_UNVERIFIED_DELIVERY');

    const okFalseGuide = await tg.postPublishedGuide({
      title: 'Noise Airwave Deal',
      summary: 'Verified audio deal',
      guideUrl: 'https://example.com/deals/noise-airwave',
      fetchFn: vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ ok: false, result: { message_id: 55 }, description: 'Bad Request' }), { status: 200 })
      ) as any
    });
    expect(okFalseGuide.posted).toBe(false);
    expect(okFalseGuide.reason).toContain('TELEGRAM_UNVERIFIED_DELIVERY');

    // 2. sendDirectMessage rejects missing message_id, non-positive message_id, and ok: false
    const missingIdDm = await tg.sendDirectMessage(
      '12345',
      '<b>Alert</b>',
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 })) as any
    );
    expect(missingIdDm.ok).toBe(false);
    expect(missingIdDm.error).toContain('TELEGRAM_UNVERIFIED_DELIVERY');

    const zeroIdDm = await tg.sendDirectMessage(
      '12345',
      '<b>Alert</b>',
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, result: { message_id: 0 } }), { status: 200 })) as any
    );
    expect(zeroIdDm.ok).toBe(false);

    const okFalseDm = await tg.sendDirectMessage(
      '12345',
      '<b>Alert</b>',
      vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: false, result: { message_id: 99 } }), { status: 200 })) as any
    );
    expect(okFalseDm.ok).toBe(false);

    // 3. MultiChannelOutbox never marks channel_deal_card SENT without verified deliveryId (dispatchIsolated + processRetryableOutbox)
    const outbox = MultiChannelOutbox.getInstance();
    const compliantDeal = {
      id: 'deal_boat_verified_1',
      title: 'boAt Rockerz 450 Wireless',
      merchant: 'boAt',
      currentPriceINR: 1299,
      referencePriceINR: 2990,
      affiliateVerified: true,
      socialMediaPublishersAllowed: true,
      availability: 'IN_STOCK',
      verificationStatus: 'VERIFIED',
      isMonetizable: true,
      lastVerifiedAt: new Date().toISOString()
    };

    const dispatchRes = await outbox.dispatchIsolated([
      {
        dealId: compliantDeal.id,
        contentId: 'tg_missing_delivery_id_test',
        channel: 'telegram',
        clickId: 'clk_no_id_1',
        operationType: 'channel_deal_card',
        recipient: '-1001234567890',
        payload: { operationType: 'channel_deal_card', deal: compliantDeal },
        utcDate: '2026-12-08',
        send: async () => ({ ok: true, deliveryId: '' })
      }
    ]);
    expect(dispatchRes[0].state).toBe('FAILED_RETRYABLE');
    expect(dispatchRes[0].error).toBe('UNVERIFIED_DELIVERY_MISSING_ID');

    const retryRes = await outbox.processRetryableOutbox(
      {
        telegram: async () => ({ ok: true })
      },
      5
    );
    expect(retryRes.attempted).toBe(1);
    expect(retryRes.sent).toBe(0);
    expect(retryRes.failed).toBe(1);
  });
});
