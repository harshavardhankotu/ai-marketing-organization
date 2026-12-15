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

  it('4. Cloudflare Worker scheduled() routes */30 * * * * strictly to /api/v1/cron/worker/due-dispatch and 30 3,15 * * * to ping + claim-and-run', async () => {
    let wranglerPath = path.resolve(process.cwd(), 'packages/cloudflare-worker/wrangler.toml');
    if (!fs.existsSync(wranglerPath)) {
      wranglerPath = path.resolve(process.cwd(), '../cloudflare-worker/wrangler.toml');
    }
    const toml = fs.readFileSync(wranglerPath, 'utf8');
    expect(toml).toContain('"30 3,15 * * *"');
    expect(toml).toContain('"*/30 * * * *"');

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

    const minuteRes = await handleWorkerScheduled({ cron: '*/30 * * * *', scheduledTime: Date.now() }, env);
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

  it('6. Strictly enforces lrn_block_health_skincare_supplements across evaluateSocialDealEligibility, MultiChannelOutbox (dispatchIsolated + processRetryableOutbox -> DEAD_LETTER), and social adapters', async () => {
    const { evaluateSocialDealEligibility } = await import('@ai-marketing/shared');
    const { MultiChannelOutbox } = await import('../../src/commerce/multi-channel-outbox.js');
    const { TelegramBotAdapter } = await import('../../src/integrations/telegram-adapter.js');
    const { isSocialPublisherEligible } = await import('../../src/integrations/telegram-bot.js');
    const { FacebookPageAdapter } = await import('../../src/integrations/facebook-page-adapter.js');
    const { InstagramBusinessAdapter } = await import('../../src/integrations/instagram-business-adapter.js');

    const baseDeal = {
      currentPriceINR: 599,
      referencePriceINR: 999,
      affiliateUrl: 'https://linksredirect.com/?cid=331585&source=linkkit&url=https%3A%2F%2Fexample.com%2Fp',
      affiliateVerified: true,
      productVerified: true,
      socialMediaPublishersAllowed: true,
      availability: 'IN_STOCK',
      verificationStatus: 'AFFILIATE_VERIFIED',
      isMonetizable: true,
      lastVerifiedAt: new Date().toISOString()
    };

    const blockedSamples = [
      { id: 'deal_blk_hb', title: 'Minimalist Everyday Kit', brand: 'Minimalist', merchant: 'Minimalist', category: 'Health & Beauty' },
      { id: 'deal_blk_sun', title: 'Minimalist SPF 50 Sunscreen', brand: 'Minimalist', merchant: 'Minimalist', category: 'Personal Care' },
      { id: 'deal_blk_ser', title: 'Asaya 10% Niacinamide Serum', brand: 'Asaya', merchant: 'Asaya', category: 'Personal Care' },
      { id: 'deal_blk_moist', title: 'Barrier Repair Moisturizer & Face Wash', brand: 'Plum', merchant: 'Plum', category: 'Lifestyle' },
      { id: 'deal_blk_supp', title: 'Whey Protein & Vitamin D3 Supplement Capsule', brand: 'HealthKart', merchant: 'HealthKart', category: 'Fitness' },
      { id: 'deal_blk_med', title: 'Daily Relief Medical Pharma Tablet', brand: 'Netmeds', merchant: 'Netmeds', category: 'Wellness' }
    ];

    for (const sample of blockedSamples) {
      const check = evaluateSocialDealEligibility({ ...baseDeal, ...sample });
      expect(check.allowed).toBe(false);
      expect(check.reason).toBe('POLICY_BLOCKED:LRN_BLOCK_HEALTH_SKINCARE_SUPPLEMENTS');
    }

    const outbox = MultiChannelOutbox.getInstance();
    const sendSpy = vi.fn().mockResolvedValue({ ok: true, deliveryId: 'tg_should_never_fire' });

    // A) dispatchIsolated() blocks prohibited health/skincare/supplement deals and moves directly to DEAD_LETTER
    const isolatedResults = await outbox.dispatchIsolated(
      blockedSamples.map((sample) => ({
        dealId: sample.id,
        contentId: `tg_isolated_${sample.id}`,
        channel: 'telegram' as const,
        clickId: `clk_${sample.id}`,
        operationType: 'channel_deal_card',
        recipient: '-1001234567890',
        payload: { operationType: 'channel_deal_card', deal: { ...baseDeal, ...sample } },
        utcDate: '2026-12-08',
        send: sendSpy
      }))
    );

    expect(sendSpy).not.toHaveBeenCalled();
    expect(isolatedResults).toHaveLength(blockedSamples.length);
    for (const res of isolatedResults) {
      expect(res.state).toBe('DEAD_LETTER');
      expect(res.error).toBe('POLICY_BLOCKED:LRN_BLOCK_HEALTH_SKINCARE_SUPPLEMENTS');
    }

    const db = getDb();
    for (const res of isolatedResults) {
      const row = db
        .prepare(`SELECT payload_json FROM durable_events WHERE id = ? AND event_type = 'MULTI_CHANNEL_OUTBOX_ITEM'`)
        .get(res.outboxId) as { payload_json: string } | undefined;
      expect(row).toBeDefined();
      const parsed = JSON.parse(row!.payload_json);
      expect(parsed.state).toBe('DEAD_LETTER');
      expect(parsed.lastError).toBe('POLICY_BLOCKED:LRN_BLOCK_HEALTH_SKINCARE_SUPPLEMENTS');
      expect(parsed.nextRetryAt).toBeNull();
    }

    // B) processRetryableOutbox() also fails closed to DEAD_LETTER with zero Telegram handler calls
    const retryDeal = { ...baseDeal, ...blockedSamples[1] };
    const pastIso = new Date(Date.now() - 60_000).toISOString();
    const retryEntry = await outbox.enqueue({
      dealId: retryDeal.id,
      contentId: 'tg_retry_sunscreen_1',
      channel: 'telegram',
      clickId: 'clk_retry_sunscreen_1',
      operationType: 'channel_deal_card',
      recipient: '-1001234567890',
      payload: { operationType: 'channel_deal_card', deal: retryDeal },
      utcDate: '2026-12-08'
    });
    await outbox.transition(retryEntry.id, 'FAILED_RETRYABLE', {
      lastError: 'TRANSIENT_NETWORK_ERR',
      nextRetryAt: pastIso
    });

    const retrySendSpy = vi.fn().mockResolvedValue({ ok: true, deliveryId: 'tg_retry_should_never_fire' });
    const retrySummary = await outbox.processRetryableOutbox({ telegram: retrySendSpy }, 10);
    expect(retrySendSpy).not.toHaveBeenCalled();
    expect(retrySummary.attempted).toBe(1);
    expect(retrySummary.sent).toBe(0);
    expect(retrySummary.failed).toBe(1);

    const retryRow = db
      .prepare(`SELECT payload_json FROM durable_events WHERE id = ? AND event_type = 'MULTI_CHANNEL_OUTBOX_ITEM'`)
      .get(retryEntry.id) as { payload_json: string } | undefined;
    expect(retryRow).toBeDefined();
    const retryParsed = JSON.parse(retryRow!.payload_json);
    expect(retryParsed.state).toBe('DEAD_LETTER');
    expect(retryParsed.lastError).toBe('POLICY_BLOCKED:LRN_BLOCK_HEALTH_SKINCARE_SUPPLEMENTS');
    expect(retryParsed.nextRetryAt).toBeNull();

    // C) Direct adapter checks all fail closed without making network calls
    process.env.TELEGRAM_ENABLED = 'true';
    process.env.TELEGRAM_BOT_TOKEN = '123456:TEST_TOKEN_SECRET';
    process.env.TELEGRAM_CHAT_ID = '-1001234567890';
    process.env.FACEBOOK_PAGE_ID = '9876543210';
    process.env.FACEBOOK_PAGE_ACCESS_TOKEN = 'EAAG_TEST_FB_TOKEN_VALID_FORMAT_123456';
    TelegramBotAdapter.resetInstance();
    const fetchSpy = vi.fn();
    const tgRes = await TelegramBotAdapter.getInstance().postRichDealCard(retryDeal as any, { fetchFn: fetchSpy as any });
    expect(tgRes.posted).toBe(false);
    expect(tgRes.reason).toBe('POLICY_BLOCKED:LRN_BLOCK_HEALTH_SKINCARE_SUPPLEMENTS');
    expect(fetchSpy).not.toHaveBeenCalled();

    expect(isSocialPublisherEligible(retryDeal as any)).toBe(false);

    const fbRes = await FacebookPageAdapter.getInstance().publishDealPost(retryDeal as any, { fetchFn: fetchSpy as any });
    expect(fbRes.posted).toBe(false);
    expect(fbRes.status).toBe('BLOCKED_POLICY');
    expect(fbRes.reason).toBe('POLICY_BLOCKED:LRN_BLOCK_HEALTH_SKINCARE_SUPPLEMENTS');
    expect(fetchSpy).not.toHaveBeenCalled();

    const igRes = await InstagramBusinessAdapter.getInstance().publishDealToInstagram(retryDeal as any, { fetchFn: fetchSpy as any });
    expect(igRes.ok).toBe(false);
    expect(igRes.blocked).toBe(true);
    expect(igRes.reason).toBe('POLICY_BLOCKED:LRN_BLOCK_HEALTH_SKINCARE_SUPPLEMENTS');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('7. affiliate_offer_reconciliation socialCandidates excludes Health & Beauty/skincare deals and dispatches only compliant Electronics (boAt/Noise) deal', async () => {
    delete process.env.INSTAGRAM_ACCESS_TOKEN;
    delete process.env.FACEBOOK_PAGE_ACCESS_TOKEN;
    process.env.TELEGRAM_BOT_TOKEN = ['123456789', ':', 'AA', 'SyntheticBotTokenForUnitTests01'].join('');
    process.env.TELEGRAM_CHAT_ID = '@primary_chat_handle';
    process.env.TELEGRAM_ENABLED = 'true';
    process.env.CUELINKS_API_KEY = 'cuelinks_test_key_compliance_133';

    const { CuelinksV3Client } = await import('../../src/commission/cuelinks-v3-client.js');
    const { CuelinksSyncManager } = await import('../../src/commission/cuelinks-sync-manager.js');
    const { AutonomousDealDiscoveryEngine } = await import('../../src/commission/autonomous-deal-discovery-engine.js');
    const { TelegramBotAdapter } = await import('../../src/integrations/telegram-adapter.js');

    const cuelinksClient = CuelinksV3Client.getInstance();
    vi.spyOn(cuelinksClient, 'isConfigured').mockReturnValue(true);
    const syncMgr = CuelinksSyncManager.getInstance(cuelinksClient);
    vi.spyOn(syncMgr, 'syncCuelinks').mockResolvedValue({
      success: true,
      status: { status: 'OK', offersRetrieved: 3, campaignsDiscovered: 2 },
      dealCandidates: []
    } as any);
    vi.spyOn(syncMgr, 'hydrateMissingCampaignPayoutsD1').mockResolvedValue({ updated: 0 } as any);

    const dealEngine = AutonomousDealDiscoveryEngine.getInstance();
    vi.spyOn(dealEngine, 'ingestLiveCuelinksOffers').mockResolvedValue({
      fetched: 3,
      ingested: 0,
      skippedUnchanged: 3,
      stoppedByBudget: false,
      monetizable: 3,
      categories: ['Health & Beauty', 'Electronics'],
      deals: []
    } as any);
    vi.spyOn(dealEngine, 'reconcileExistingDealCandidates').mockResolvedValue({
      reconciled: 0,
      processed: 0,
      failed: 0,
      deals: []
    } as any);
    vi.spyOn(dealEngine, 'evolveAndRotateCatalog').mockResolvedValue({
      evaluated: 3,
      boosted: 0,
      rotatedOut: 0,
      featuredIds: []
    } as any);

    const nowIso = new Date().toISOString();
    vi.spyOn(dealEngine, 'getEligiblePublicDeals').mockResolvedValue({
      deals: [
        {
          id: 'deal_hb_high_comm',
          title: 'Minimalist SPF 50 Sunscreen Serum',
          brand: 'Minimalist',
          merchant: 'Minimalist',
          category: 'Health & Beauty',
          currentPriceINR: 599,
          referencePriceINR: 899,
          affiliateUrl: 'https://linksredirect.com/?cid=331585&source=linkkit&url=https%3A%2F%2Fbeminimalist.co%2Fproducts%2Fspf',
          affiliateVerified: true,
          socialMediaPublishersAllowed: true,
          availability: 'IN_STOCK',
          verificationStatus: 'AFFILIATE_VERIFIED',
          isMonetizable: true,
          lastVerifiedAt: nowIso,
          estimatedCommissionINR: 500
        },
        {
          id: 'deal_supp_high_comm',
          title: 'Whey Protein & Vitamin Supplement',
          brand: 'HealthKart',
          merchant: 'HealthKart',
          category: 'Supplements',
          currentPriceINR: 1899,
          referencePriceINR: 2499,
          affiliateUrl: 'https://linksredirect.com/?cid=331585&source=linkkit&url=https%3A%2F%2Fhealthkart.com%2Fp',
          affiliateVerified: true,
          socialMediaPublishersAllowed: true,
          availability: 'IN_STOCK',
          verificationStatus: 'AFFILIATE_VERIFIED',
          isMonetizable: true,
          lastVerifiedAt: nowIso,
          estimatedCommissionINR: 450
        },
        {
          id: 'deal_electronics_boat_compliant',
          title: 'boAt Rockerz 550 Over-Ear Headphones',
          brand: 'boAt',
          merchant: 'boAt',
          category: 'Electronics',
          currentPriceINR: 1599,
          referencePriceINR: 4999,
          affiliateUrl: 'https://linksredirect.com/?cid=331585&source=linkkit&url=https%3A%2F%2Fwww.boat-lifestyle.com%2Fproducts%2Frockerz-550',
          affiliateVerified: true,
          socialMediaPublishersAllowed: true,
          availability: 'IN_STOCK',
          verificationStatus: 'AFFILIATE_VERIFIED',
          isMonetizable: true,
          lastVerifiedAt: nowIso,
          estimatedCommissionINR: 120
        }
      ]
    } as any);

    TelegramBotAdapter.resetInstance();
    const tgPostSpy = vi.spyOn(TelegramBotAdapter.getInstance(), 'postRichDealCard').mockResolvedValue({
      posted: true,
      messageId: 777
    });

    const engine = AutomationRegistryEngine.getInstance();
    await engine.ensureInitialized(false, { skipQueueRecovery: true });

    const exec = await engine.executeWorkflow('affiliate_offer_reconciliation', 'CLOUDFLARE_CRON', 20000);
    expect(exec.status).toBe('COMPLETED');
    expect(tgPostSpy).toHaveBeenCalledTimes(1);
    const postedDeal = tgPostSpy.mock.calls[0][0] as any;
    expect(postedDeal.id).toBe('deal_electronics_boat_compliant');
    expect(postedDeal.category).toBe('Electronics');
    expect(postedDeal.brand).toBe('boAt');
  });
});

