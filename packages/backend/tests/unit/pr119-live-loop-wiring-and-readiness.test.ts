import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_PATH = ':memory:';
});

import { getDb, closeDb } from '../../src/db/client.js';
import { handleWorkerFetch, handleScheduledEvent } from '../../../cloudflare-worker/src/worker.js';
import { TelegramBotAdapter } from '../../src/integrations/telegram-adapter.js';
import { AttentionLedgerAndAdDesk } from '../../src/commerce/attention-ledger-and-ad-desk.js';
import { SystemReadinessEngine } from '../../src/control-plane/system-readiness.js';
import { DurableJobQueue } from '../../src/automation/durable-job-queue.js';

describe('PR #119 — Live Loop Wiring, Readiness & Queue Priority Regression Suite', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    closeDb();
    getDb();
    TelegramBotAdapter.resetInstance();
    AttentionLedgerAndAdDesk.resetInstance();
    DurableJobQueue.resetInstance();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it('1) Worker supports TELEGRAM_BOT_HTTP_API fallback, skips approveChatJoinRequest when sendMessage fails, and sends X-Edge-Join-Approved when quiz succeeds', async () => {
    const envWithAlias = {
      BACKEND_URL: 'https://backend.example.com',
      CRON_PING_SECRET: 'cron_sec',
      TELEGRAM_WEBHOOK_SECRET: 'tg_edge_secret_119',
      TELEGRAM_BOT_HTTP_API: '987654:AAAliasToken'
    };

    // Case A: sendMessage returns 403 -> approveChatJoinRequest MUST NOT be called, X-Edge-Join-Approved not sent
    const callsA: Array<{ url: string; headers?: any }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any, init?: any) => {
      const u = String(url);
      callsA.push({ url: u, headers: init?.headers });
      if (u.includes('/sendMessage')) {
        return new Response(JSON.stringify({ ok: false, description: 'Forbidden' }), { status: 403 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const resA = await handleWorkerFetch(
      new Request('https://edge.example.com/webhooks/telegram', {
        method: 'POST',
        headers: { 'x-telegram-bot-api-secret-token': 'tg_edge_secret_119', 'content-type': 'application/json' },
        body: JSON.stringify({
          update_id: 9001,
          chat_join_request: { chat: { id: -100123 }, from: { id: 111 }, user_chat_id: 222 }
        })
      }),
      envWithAlias
    );
    expect(resA.status).toBe(200);
    expect(callsA.some((c) => c.url.includes('/approveChatJoinRequest'))).toBe(false);
    const fwdA = callsA.find((c) => c.url.includes('/api/v1/webhooks/telegram'));
    expect(fwdA?.headers?.['X-Edge-Join-Approved']).toBeUndefined();

    // Case B: sendMessage succeeds -> approveChatJoinRequest called, X-Edge-Join-Approved: '1' forwarded
    vi.restoreAllMocks();
    const callsB: Array<{ url: string; headers?: any }> = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any, init?: any) => {
      const u = String(url);
      callsB.push({ url: u, headers: init?.headers });
      return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
    });

    const resB = await handleWorkerFetch(
      new Request('https://edge.example.com/webhooks/telegram', {
        method: 'POST',
        headers: { 'x-telegram-bot-api-secret-token': 'tg_edge_secret_119', 'content-type': 'application/json' },
        body: JSON.stringify({
          update_id: 9002,
          chat_join_request: { chat: { id: -100123 }, from: { id: 111 }, user_chat_id: 222 }
        })
      }),
      envWithAlias
    );
    expect(resB.status).toBe(200);
    expect(callsB.some((c) => c.url.includes('/approveChatJoinRequest'))).toBe(true);
    const fwdB = callsB.find((c) => c.url.includes('/api/v1/webhooks/telegram'));
    expect(fwdB?.headers?.['X-Edge-Join-Approved']).toBe('1');
  });

  it('2) Backend records edge-approved join as APPROVED_AFTER_QUIZ and still persists callback_query segment', async () => {
    process.env.TELEGRAM_BOT_TOKEN = '123456:AAFakeToken';
    const adapter = TelegramBotAdapter.getInstance();
    await adapter.handleWebhookUpdate(
      {
        update_id: 9101,
        chat_join_request: { chat: { id: -100555 }, from: { id: 333444 }, user_chat_id: 777888 }
      },
      { edgeJoinApproved: true }
    );

    const pk = AttentionLedgerAndAdDesk.buildPendingJoinId(-100555, 333444);
    const row1 = getDb().prepare(`SELECT payload_json FROM durable_events WHERE id = ?`).get(pk) as any;
    expect(JSON.parse(row1.payload_json).status).toBe('APPROVED_AFTER_QUIZ');

    // Callback query after edge approval still persists selectedSegment
    const mockFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    await adapter.handleWebhookUpdate(
      {
        update_id: 9102,
        callback_query: { id: 'cb_119', from: { id: 333444 }, data: 'quiz_join:tech:-100555' }
      },
      { fetchFn: mockFetch as any }
    );
    const row2 = getDb().prepare(`SELECT payload_json FROM durable_events WHERE id = ?`).get(pk) as any;
    const parsed2 = JSON.parse(row2.payload_json);
    expect(parsed2.status).toBe('APPROVED');
    expect(parsed2.selectedSegment).toBe('tech');
  });

  it('3) SystemReadinessEngine passes campaign_ids_persistent when cuelinks_campaigns has active CUELINKS_API_V3 rows', () => {
    const db = getDb();
    db.pragma('foreign_keys = OFF');
    db.prepare(
      `INSERT OR IGNORE INTO businesses (id, organization_id, name, vertical_id, vertical_name, city, neighborhood)
       VALUES ('biz_119', 'org_owner_primary', 'Price Drop Deals', 'deals', 'Deals', 'Hyderabad', 'Central')`
    ).run();
    db.prepare(
      `INSERT OR IGNORE INTO cuelinks_campaigns (campaign_id, name, merchant_domain, status, verification_source)
       VALUES ('cl_1', 'Flipkart', 'flipkart.com', 'ACTIVE', 'CUELINKS_API_V3')`
    ).run();

    const report = SystemReadinessEngine.evaluateReadiness('biz_119');
    const campCheck = report.checks.find((c) => c.id === 'campaign_ids_persistent');
    expect(campCheck?.passed).toBe(true);
    expect(report.metrics?.activeCampaignsCount).toBeGreaterThanOrEqual(1);
  });

  it('4) DurableJobQueue.claimDueJob orders by priority ASC before LIMIT 20 so priority-0 jobs are never starved by a backlog', async () => {
    const db = getDb();
    db.pragma('foreign_keys = OFF');
    const queue = DurableJobQueue.getInstance();

    // Insert 22 older priority-1 jobs
    for (let i = 0; i < 22; i++) {
      db.prepare(
        `INSERT INTO automation_jobs (id, organization_id, business_id, workflow_id, status, priority, available_at, idempotency_key, created_at, updated_at)
         VALUES (?, 'org_owner_primary', 'biz_119', ?, 'QUEUED', 1, datetime('now', '-10 minutes'), ?, datetime('now', '-10 minutes'), datetime('now'))`
      ).run(`job_low_${i}`, `low_wf_${i}`, `idem_low_${i}`);
    }

    // Insert 1 newer priority-0 job (affiliate_offer_reconciliation)
    db.prepare(
      `INSERT INTO automation_jobs (id, organization_id, business_id, workflow_id, status, priority, available_at, idempotency_key, created_at, updated_at)
       VALUES ('job_high_aff', 'org_owner_primary', 'biz_119', 'affiliate_offer_reconciliation', 'QUEUED', 0, datetime('now', '-1 minute'), 'idem_high_aff', datetime('now', '-1 minute'), datetime('now'))`
    ).run();

    const claimed = await queue.claimDueJob('worker_test', 90, { skipMaintenance: true });
    expect(claimed?.workflowId).toBe('affiliate_offer_reconciliation');
  });

  it('5) claim-and-run clamps per-workflow budget to Math.min(remainingBudget, wf.executionBudgetMs)', async () => {
    const { apiRouter } = await import('../../src/routes/api.js');
    const { AutomationRegistryEngine } = await import('../../src/automation/automation-registry-engine.js');
    const engine = AutomationRegistryEngine.getInstance();
    const queue = DurableJobQueue.getInstance();
    const db = getDb();
    db.pragma('foreign_keys = OFF');

    await engine.ensureInitialized(false, { skipQueueRecovery: true });
    db.prepare(
      `INSERT INTO automation_jobs (id, organization_id, business_id, workflow_id, status, priority, available_at, idempotency_key, created_at, updated_at)
       VALUES ('job_clamp_1', 'org_owner_primary', 'biz_119', 'new_inquiry_processing', 'QUEUED', 0, datetime('now', '-10 minutes'), 'idem_clamp_1', datetime('now', '-10 minutes'), datetime('now'))`
    ).run();

    const execSpy = vi.spyOn(engine, 'executeWorkflow').mockResolvedValue({
      workflowId: 'new_inquiry_processing',
      status: 'NO_ACTION_DUE',
      durationMs: 25,
      resultSummary: { message: 'ok' }
    } as any);

    const secret = process.env.CRON_PING_SECRET || 'cron_ping_default_dev';
    const res = await apiRouter.request('/cron/worker/claim-and-run?budgetMs=25000&maxJobs=2', {
      method: 'POST',
      headers: { 'X-Cron-Secret': secret }
    });
    expect(res.status).toBe(200);
    expect(execSpy).toHaveBeenCalled();
    expect(execSpy.mock.calls[0]?.[0]).toBe('new_inquiry_processing');
    const passedBudget = execSpy.mock.calls[0]?.[2];
    expect(typeof passedBudget).toBe('number');
    expect(passedBudget).toBeLessThanOrEqual(10000);
    expect(execSpy.mock.calls.length).toBe(2);
  });

  it('6) verifyAndBindWebhook targets TELEGRAM_WEBHOOK_BASE_URL/webhooks/telegram and subscribes to all 4 allowed_updates', async () => {
    process.env.TELEGRAM_BOT_TOKEN = '123456:AAFakeToken';
    process.env.TELEGRAM_CHAT_ID = '@PriceDropDealsIndia101';
    process.env.TELEGRAM_ENABLED = 'true';
    process.env.TELEGRAM_WEBHOOK_SECRET = 'tg_secret_119';
    process.env.TELEGRAM_WEBHOOK_BASE_URL = 'https://edge.example.com';

    const tgFetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes('/getMe')) return new Response(JSON.stringify({ ok: true, result: { id: 1, username: 'marketing101bot' } }), { status: 200 });
      if (url.includes('/getChatMember')) return new Response(JSON.stringify({ ok: true, result: { status: 'administrator', can_post_messages: true } }), { status: 200 });
      if (url.includes('/getChat')) return new Response(JSON.stringify({ ok: true, result: { type: 'channel', title: 'Price Drop Deals' } }), { status: 200 });
      return new Response(JSON.stringify({ ok: true, result: { pending_update_count: 0 } }), { status: 200 });
    });

    const res = await TelegramBotAdapter.getInstance().verifyAndBindWebhook({ fetchFn: tgFetch as any });
    expect(res.webhookUrl).toBe('https://edge.example.com/webhooks/telegram');
    const setWebhookCall = tgFetch.mock.calls.find((c) => String(c[0]).includes('/setWebhook'));
    const setBody = JSON.parse(String(setWebhookCall?.[1]?.body || '{}'));
    expect(setBody.url).toBe('https://edge.example.com/webhooks/telegram');
    expect(setBody.allowed_updates).toEqual(['message', 'callback_query', 'chat_join_request', 'chat_member']);
  });

  it('7) Worker routes * * * * * to lightweight /cron/worker/due-dispatch and keeps 30 3,15 * * * on heavy runCycle', async () => {
    const calledUrls: string[] = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      calledUrls.push(String(input));
      return new Response(JSON.stringify({ success: true, idle: true, claimed: false }), { status: 200 });
    });

    const waitPromises1: Promise<any>[] = [];
    const route1 = handleScheduledEvent(
      { cron: '* * * * *' },
      { BACKEND_URL: 'https://backend.example.com', CRON_PING_SECRET: 'cron_secret_119' } as any,
      { waitUntil: (p: Promise<any>) => waitPromises1.push(p) }
    );
    await Promise.all(waitPromises1);
    expect(route1).toBe('due-dispatch');
    expect(calledUrls).toEqual(['https://backend.example.com/api/v1/cron/worker/due-dispatch?budgetMs=20000&maxWorkflows=1']);

    calledUrls.length = 0;
    const waitPromises2: Promise<any>[] = [];
    const route2 = handleScheduledEvent(
      { cron: '30 3,15 * * *' },
      { BACKEND_URL: 'https://backend.example.com', CRON_PING_SECRET: 'cron_secret_119' } as any,
      { waitUntil: (p: Promise<any>) => waitPromises2.push(p) }
    );
    await Promise.all(waitPromises2);
    expect(route2).toBe('heavy-cycle');
    expect(calledUrls[0]).toBe('https://backend.example.com/api/v1/cron/ping');
    expect(calledUrls[1]).toContain('/api/v1/cron/worker/claim-and-run');
    fetchSpy.mockRestore();
  });

  it('8) POST /cron/worker/due-dispatch enforces auth, skips idle ticks with zero lock writes, and dispatches overdue ISO continuations', async () => {
    const { apiRouter } = await import('../../src/routes/api.js');
    const { AutomationRegistryEngine } = await import('../../src/automation/automation-registry-engine.js');
    const db = getDb();
    const engine = AutomationRegistryEngine.getInstance();
    await engine.ensureInitialized(false, { skipQueueRecovery: true });

    const unauth = await apiRouter.request('/cron/worker/due-dispatch', { method: 'POST' });
    expect(unauth.status).toBe(401);

    // Push all workflows far into the future so tick is cleanly idle
    db.prepare(`UPDATE automation_registry SET next_scheduled_at = '2099-01-01T00:00:00.000Z', next_retry_at = NULL`).run();
    const secret = process.env.CRON_PING_SECRET || 'cron_ping_default_dev';
    const idleRes = await apiRouter.request('/cron/worker/due-dispatch?budgetMs=20000&maxWorkflows=1', {
      method: 'POST',
      headers: { 'X-Cron-Secret': secret }
    });
    expect(idleRes.status).toBe(200);
    const idleJson = (await idleRes.json()) as any;
    expect(idleJson.idle).toBe(true);
    expect(idleJson.dispatched).toBe(false);
    expect(idleJson.workflowsExecuted).toBe(0);

    // Zero cron_execution_lock rows or automation_execution_log writes on idle tick
    const lockRow = db.prepare(`SELECT COUNT(*) AS cnt FROM durable_events WHERE id LIKE '%cron_execution_lock%'`).get() as { cnt: number };
    expect(lockRow.cnt).toBe(0);
    const execLogs = db.prepare(`SELECT COUNT(*) AS cnt FROM automation_execution_log`).get() as { cnt: number };
    expect(execLogs.cnt).toBe(0);

    // Now mark one allowlisted workflow due via ISO-8601 next_retry_at in the past -> due-dispatch executes 1 slice
    db.prepare(
      `UPDATE automation_registry
       SET enabled = 1, last_status = 'PARTIAL', next_scheduled_at = '2026-12-08T01:06:30.855Z', next_retry_at = '2026-12-08T01:06:30.855Z'
       WHERE id = 'quota_health_checks'`
    ).run();
    const dispatchSpy = vi.spyOn(engine as any, 'dispatchWorkflowRunner').mockResolvedValue({
      status: 'COMPLETED_NO_FINDINGS',
      itemsProcessed: 1,
      itemsSucceeded: 1,
      itemsFailed: 0,
      summary: { ok: true }
    });

    const activeRes = await apiRouter.request('/cron/worker/due-dispatch?budgetMs=20000&maxWorkflows=1', {
      method: 'POST',
      headers: { 'X-Cron-Secret': secret }
    });
    expect(activeRes.status).toBe(200);
    const activeJson = (await activeRes.json()) as any;
    expect(activeJson.idle).toBe(false);
    expect(activeJson.dispatched).toBe(true);
    expect(activeJson.workflowsExecuted).toBe(1);
    expect(activeJson.results[0].id).toBe('quota_health_checks');
    expect(dispatchSpy).toHaveBeenCalledTimes(1);
  });
});
