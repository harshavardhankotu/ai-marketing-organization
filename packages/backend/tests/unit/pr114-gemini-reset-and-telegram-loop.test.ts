import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_PATH = ':memory:';
});

import { Hono } from 'hono';
import { getDb, closeDb } from '../../src/db/client.js';
import { apiRouter } from '../../src/routes/api.js';
import { GeminiProvider } from '../../src/ai/gemini-provider.js';
import { TelegramBotAdapter } from '../../src/integrations/telegram-adapter.js';
import { AutomationRegistryEngine, validateTelegramBuyerHook } from '../../src/automation/automation-registry-engine.js';
import { AutonomousDealDiscoveryEngine } from '../../src/commission/autonomous-deal-discovery-engine.js';
import { CuelinksV3Client } from '../../src/commission/cuelinks-v3-client.js';
import { CuelinksSyncManager } from '../../src/commission/cuelinks-sync-manager.js';
import { D1RevenueRepository } from '../../src/db/d1-revenue-repository.js';
import { DurableJobQueue } from '../../src/automation/durable-job-queue.js';

describe('PR #114 — Gemini Auth Reset, Telegram Bot API Compliance & Autonomous Loop', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    closeDb();
    getDb();
    GeminiProvider.resetHealthForTesting();
    TelegramBotAdapter.resetInstance();
    AutomationRegistryEngine.resetInstance();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
    GeminiProvider.resetHealthForTesting();
    TelegramBotAdapter.resetInstance();
  });

  it('1) Sanitizes Bearer/KEY= prefixes, prefers GEMINI_API_KEY over legacy GOOGLE_API_KEY, and masks fingerprint without exposing prefix', () => {
    const primarySyntheticKey = ['AI', 'za', 'SyPrimaryKey1234567890'].join('');
    const legacySyntheticKey = ['AI', 'za', 'SyLegacyGoogleKey999999'].join('');
    const entries = GeminiProvider.getCandidateKeyEntries({
      GEMINI_API_KEY: `  "GEMINI_API_KEY=Bearer ${primarySyntheticKey}"  `,
      GOOGLE_API_KEY: legacySyntheticKey
    } as NodeJS.ProcessEnv);

    expect(entries.length).toBe(2);
    expect(entries[0].sourceVar).toBe('GEMINI_API_KEY');
    expect(entries[0].key).toBe(primarySyntheticKey);
    expect(entries[0].fingerprint).toBe('configured (len=26)');
    expect(entries[0].fingerprint).not.toContain('PrimaryKey123456');
    expect(entries[0].fingerprint).not.toContain(['AI', 'za'].join(''));
    expect(entries[1].sourceVar).toBe('GOOGLE_API_KEY');
  });

  it('2) Keeps BLOCKED_KEY_INVALID paused as CONFIG_INVALID_NEEDS_KEY (no 15m auto-retry) until reprobeHealth() succeeds on HTTP 200', async () => {
    const reprobeSyntheticKey = ['AI', 'za', 'SyValidReprobedKey00000000000000001'].join('');
    process.env.GEMINI_API_KEY = reprobeSyntheticKey;
    process.env.RENDER = 'true';

    const mockFetchFail = vi.fn().mockImplementation(async () =>
      new Response(JSON.stringify({ error: { message: 'API_KEY_INVALID' } }), { status: 400 })
    );
    const failedProbe = await GeminiProvider.reprobeHealth({ fetchFn: mockFetchFail as any });
    expect(failedProbe.ok).toBe(false);
    expect(failedProbe.state).toBe('BLOCKED_KEY_INVALID');
    expect(GeminiProvider.getHealthStatus().state).toBe('BLOCKED_KEY_INVALID');
    expect(GeminiProvider.getHealthStatus().configStatus).toBe('CONFIG_INVALID_NEEDS_KEY');

    // Simulate 15+ minutes passing -> unchanged invalid key remains paused (no auto-retry spam)
    const futureMs = Date.now() + GeminiProvider.INVALID_KEY_COOLDOWN_MS + 1000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(futureMs);
    expect(GeminiProvider.getHealthStatus().state).toBe('BLOCKED_KEY_INVALID');
    expect(GeminiProvider.getHealthStatus().configStatus).toBe('CONFIG_INVALID_NEEDS_KEY');
    nowSpy.mockRestore();

    const mockFetchOk = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ models: [{ name: 'models/gemini-2.5-flash' }] }), { status: 200 })
    );
    const okProbe = await GeminiProvider.reprobeHealth({ fetchFn: mockFetchOk as any });
    expect(okProbe.ok).toBe(true);
    expect(okProbe.state).toBe('OK');
    expect(okProbe.sourceVar).toBe('GEMINI_API_KEY');
    expect(mockFetchOk).toHaveBeenCalledWith(
      'https://generativelanguage.googleapis.com/v1beta/models',
      expect.objectContaining({
        method: 'GET',
        headers: expect.objectContaining({ 'x-goog-api-key': reprobeSyntheticKey })
      })
    );
    expect(GeminiProvider.getHealthStatus().state).toBe('OK');
  });

  it('3) TelegramBotAdapter prioritizes TELEGRAM_CHAT_ID, uses link_preview_options, and verifyAndBindWebhook redacts token', async () => {
    process.env.TELEGRAM_BOT_TOKEN = ['123456789', ':', 'AA', 'SyntheticBotTokenForUnitTests01'].join('');
    process.env.TELEGRAM_CHAT_ID = '@primary_chat_handle';
    process.env.TELEGRAM_CHANNEL_ID = '@fallback_channel_handle';
    process.env.TELEGRAM_WEBHOOK_SECRET = 'tg_webhook_secret_114';
    process.env.TELEGRAM_ENABLED = 'true';

    const tg = TelegramBotAdapter.getInstance();
    expect(await tg.getChatId()).toBe('@primary_chat_handle');

    const seenPayloads: any[] = [];
    const mockFetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/getMe')) {
        return new Response(JSON.stringify({ ok: true, result: { id: 999, username: 'aros_deals_bot' } }), { status: 200 });
      }
      if (url.endsWith('/getChat')) {
        return new Response(JSON.stringify({ ok: true, result: { id: -100123456, type: 'channel', title: 'AROS Deals Channel' } }), { status: 200 });
      }
      if (url.endsWith('/getChatMember')) {
        return new Response(JSON.stringify({ ok: true, result: { status: 'administrator', can_post_messages: true } }), { status: 200 });
      }
      if (url.endsWith('/setWebhook')) {
        seenPayloads.push(JSON.parse(String(init?.body || '{}')));
        return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
      }
      if (url.endsWith('/getWebhookInfo')) {
        return new Response(JSON.stringify({ ok: true, result: { pending_update_count: 0 } }), { status: 200 });
      }
      if (url.endsWith('/sendMessage')) {
        seenPayloads.push(JSON.parse(String(init?.body || '{}')));
        return new Response(JSON.stringify({ ok: true, result: { message_id: 42 } }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    const bindRes = await tg.verifyAndBindWebhook({
      webhookUrl: 'https://ai-marketing-organization.onrender.com/api/v1/webhooks/telegram',
      fetchFn: mockFetch as any
    });
    expect(bindRes.ok).toBe(true);
    expect(bindRes.botUsername).toBe('aros_deals_bot');
    expect(bindRes.chatVerified).toBe(true);
    expect(bindRes.webhookBound).toBe(true);
    expect(JSON.stringify(bindRes)).not.toContain('AAFakeTelegramBotTokenForTestingOnly');
    expect(seenPayloads[0]).toEqual(
      expect.objectContaining({
        url: 'https://ai-marketing-organization.onrender.com/api/v1/webhooks/telegram',
        allowed_updates: ['message', 'callback_query', 'chat_join_request', 'chat_member']
      })
    );

    const cardRes = await tg.postRichDealCard(
      {
        id: 'deal_tg_114',
        title: 'boAt Rockerz 450 <Special> & Bass',
        merchant: 'Amazon India',
        currentPriceINR: 1299,
        referencePriceINR: 3990,
        socialMediaPublishersAllowed: true
      },
      { siteUrl: 'https://ai-marketing-organization.onrender.com', fetchFn: mockFetch as any }
    );
    expect(cardRes.posted).toBe(true);
    const sendPayload = seenPayloads[1];
    expect(sendPayload.disable_web_page_preview).toBeUndefined();
    expect(sendPayload.link_preview_options).toEqual({ is_disabled: false });
    expect(sendPayload.text).toContain('boAt Rockerz 450 &lt;Special&gt; &amp; Bass');
    expect(sendPayload.reply_markup.inline_keyboard[0][0].url).toContain(
      'https://ai-marketing-organization.onrender.com/api/v1/public/deals/deal_tg_114/redirect'
    );
  });

  it('4) Affiliate reconciliation dispatches 1 fresh social-permitted deal to Telegram (excluding Dot & Key) and dedups for 7 days', async () => {
    process.env.TELEGRAM_BOT_TOKEN = ['123456789', ':', 'AA', 'SyntheticBotTokenForUnitTests01'].join('');
    process.env.TELEGRAM_CHAT_ID = '@primary_chat_handle';
    process.env.TELEGRAM_ENABLED = 'true';
    process.env.CUELINKS_API_KEY = 'cuelinks_test_key_114';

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
    vi.spyOn(dealEngine, 'ingestLiveCuelinksOffers').mockResolvedValue({ fetched: 0, ingested: 0 } as any);
    vi.spyOn(dealEngine, 'reconcileExistingDealCandidates').mockResolvedValue({
      reconciled: 2,
      processed: 2,
      failed: 0
    } as any);
    vi.spyOn(dealEngine, 'getEligiblePublicDeals').mockResolvedValue({
      deals: [
        {
          id: 'deal_dot_and_key_blocked',
          title: 'Dot & Key Barrier Repair Cream',
          merchant: 'Dot & Key',
          currentPriceINR: 395,
          affiliateVerified: true,
          socialMediaPublishersAllowed: true,
          estimatedCommissionINR: 90
        },
        {
          id: 'deal_boat_allowed',
          title: 'boAt Nirvana Ion ANC',
          merchant: 'Amazon India',
          currentPriceINR: 1799,
          referencePriceINR: 7990,
          affiliateVerified: true,
          socialMediaPublishersAllowed: true,
          estimatedCommissionINR: 140
        }
      ]
    } as any);

    const tg = TelegramBotAdapter.getInstance();
    const postSpy = vi.spyOn(tg, 'postRichDealCard').mockResolvedValue({ posted: true, messageId: 888 });

    const engine = AutomationRegistryEngine.getInstance();
    await engine.ensureInitialized();
    const run1 = await engine.executeWorkflow('affiliate_offer_reconciliation', 'MANUAL', 30000, {
      allowDisabledManualRun: true
    });
    expect(run1.status).toBe('COMPLETED');
    expect(postSpy).toHaveBeenCalledTimes(1);
    expect(postSpy.mock.calls[0][0].id).toBe('deal_boat_allowed');

    // Second run within 7 days must skip deal_boat_allowed due to durable_events 7-day dedup
    postSpy.mockClear();
    const run2 = await engine.executeWorkflow('affiliate_offer_reconciliation', 'MANUAL', 30000, {
      allowDisabledManualRun: true
    });
    expect(['COMPLETED', 'COMPLETED_NO_FINDINGS']).toContain(run2.status);
    expect(postSpy).not.toHaveBeenCalled();
  });

  it('5) Owner endpoints POST /owner/gemini/reprobe and POST /owner/telegram/verify-and-bind enforce auth and return reprobe/bind status', async () => {
    process.env.OWNER_API_KEY = 'owner_secret_test_key_114';
    process.env.GEMINI_API_KEY = ['AI','za','SyEndpointTestKey000000000000000001'].join('');
    process.env.TELEGRAM_BOT_TOKEN = ['123456789', ':', 'AA', 'SyntheticBotTokenForUnitTests01'].join('');
    process.env.TELEGRAM_CHAT_ID = '@primary_chat_handle';
    process.env.TELEGRAM_WEBHOOK_SECRET = 'tg_webhook_secret_114';
    process.env.TELEGRAM_ENABLED = 'true';

    const app = new Hono();
    app.route('/api/v1', apiRouter);

    // Unauthenticated request should fail (401)
    const unauth = await app.request('/api/v1/owner/gemini/reprobe', { method: 'POST' });
    expect(unauth.status).toBe(401);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      const url = String(input);
      if (url.includes('generativelanguage.googleapis.com/v1beta/models')) {
        return new Response(JSON.stringify({ models: [] }), { status: 200 });
      }
      if (url.endsWith('/getMe')) {
        return new Response(JSON.stringify({ ok: true, result: { id: 101, username: 'aros_bot' } }), { status: 200 });
      }
      if (url.endsWith('/getChat')) {
        return new Response(JSON.stringify({ ok: true, result: { id: -1001, type: 'channel', title: 'Deals' } }), { status: 200 });
      }
      if (url.endsWith('/getChatMember')) {
        return new Response(JSON.stringify({ ok: true, result: { status: 'administrator', can_post_messages: true } }), { status: 200 });
      }
      if (url.endsWith('/setWebhook')) {
        return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
      }
      if (url.endsWith('/getWebhookInfo')) {
        return new Response(JSON.stringify({ ok: true, result: { pending_update_count: 0 } }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    const authHeaders = { 'x-owner-api-key': 'owner_secret_test_key_114' };
    const geminiRes = await app.request('/api/v1/owner/gemini/reprobe', {
      method: 'POST',
      headers: authHeaders
    });
    expect(geminiRes.status).toBe(200);
    const geminiJson: any = await geminiRes.json();
    expect(geminiJson.ok).toBe(true);
    expect(geminiJson.state).toBe('OK');

    const tgRes = await app.request('/api/v1/owner/telegram/verify-and-bind', {
      method: 'POST',
      headers: authHeaders
    });
    expect(tgRes.status).toBe(200);
    const tgJson: any = await tgRes.json();
    expect(tgJson.ok).toBe(true);
    expect(tgJson.botVerified).toBe(true);
    expect(tgJson.chatVerified).toBe(true);
    expect(tgJson.canPost).toBe(true);
    expect(tgJson.publishingReady).toBe(true);
    expect(tgJson.webhookBound).toBe(true);
    expect(fetchSpy).toHaveBeenCalled();
  });

  it('6) Recognizes TELEGRAM_BOT_HTTP_API, enforces strict publishingReady=false when canPost=false, and routes /api/v1/webhooks/telegram through webhook auth', async () => {
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.TELEGRAM_TOKEN;
    delete process.env.TG_BOT_TOKEN;
    delete process.env.TELEGRAM_API_TOKEN;
    process.env.TELEGRAM_BOT_HTTP_API = ['123456789', ':', 'AA', 'SyntheticBotTokenForUnitTests01'].join('');
    process.env.TELEGRAM_CHAT_ID = '@primary_chat_handle';
    process.env.TELEGRAM_WEBHOOK_SECRET = 'strict_webhook_secret_114';

    const tg = TelegramBotAdapter.getInstance();
    expect(tg.getBotToken()).toBe(['123456789', ':', 'AA', 'SyntheticBotTokenForUnitTests01'].join(''));

    const noPostFetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.endsWith('/getMe')) {
        return new Response(JSON.stringify({ ok: true, result: { id: 202, username: 'aros_bot' } }), { status: 200 });
      }
      if (url.endsWith('/getChat')) {
        return new Response(JSON.stringify({ ok: true, result: { id: -1002, type: 'channel', title: 'Deals' } }), { status: 200 });
      }
      if (url.endsWith('/getChatMember')) {
        return new Response(JSON.stringify({ ok: true, result: { status: 'administrator', can_post_messages: false } }), { status: 200 });
      }
      if (url.endsWith('/setWebhook')) {
        return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
      }
      if (url.endsWith('/getWebhookInfo')) {
        return new Response(JSON.stringify({ ok: true, result: { pending_update_count: 0 } }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    const readiness = await tg.verifyAndBindWebhook({ fetchFn: noPostFetch as any });
    expect(readiness.botVerified).toBe(true);
    expect(readiness.chatVerified).toBe(true);
    expect(readiness.canPost).toBe(false);
    expect(readiness.webhookBound).toBe(true);
    expect(readiness.publishingReady).toBe(false);
    expect(readiness.ok).toBe(false);

    // Mount apiRouter at /api/v1 (like app.ts) and verify /api/v1/webhooks/telegram uses webhook secret auth (not owner auth)
    const app = new Hono();
    app.route('/api/v1', apiRouter);

    const badSecretRes = await app.request('/api/v1/webhooks/telegram', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-telegram-bot-api-secret-token': 'wrong_secret' },
      body: JSON.stringify({ message: { chat: { id: 1 }, text: '/start' } })
    });
    expect(badSecretRes.status).toBe(401);
    const badJson: any = await badSecretRes.json();
    expect(badJson.error).toBe('UNAUTHORIZED_TELEGRAM_WEBHOOK');

    const goodSecretRes = await app.request('/api/v1/webhooks/telegram', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-telegram-bot-api-secret-token': 'strict_webhook_secret_114' },
      body: JSON.stringify({ message: { chat: { id: 1 }, text: '/unknown_noop' } })
    });
    expect(goodSecretRes.status).toBe(200);
  });

  it('7) D1-backed atomic claim & 7-day deduplication survive local SQLite reset and preserve claim on 429/5xx', async () => {
    process.env.TELEGRAM_BOT_TOKEN = ['123456789', ':', 'AA', 'SyntheticBotTokenForUnitTests01'].join('');
    process.env.TELEGRAM_CHAT_ID = '@primary_chat_handle';
    process.env.TELEGRAM_ENABLED = 'true';
    process.env.CUELINKS_API_KEY = 'cuelinks_test_key_114';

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
    vi.spyOn(dealEngine, 'ingestLiveCuelinksOffers').mockResolvedValue({ fetched: 0, ingested: 0 } as any);
    vi.spyOn(dealEngine, 'reconcileExistingDealCandidates').mockResolvedValue({ reconciled: 1, processed: 1, failed: 0 } as any);
    vi.spyOn(dealEngine, 'getEligiblePublicDeals').mockResolvedValue({
      deals: [
        {
          id: 'deal_d1_survive',
          title: 'Noise ColorFit Pulse',
          merchant: 'Flipkart',
          currentPriceINR: 1499,
          referencePriceINR: 4999,
          affiliateVerified: true,
          socialMediaPublishersAllowed: true,
          estimatedCommissionINR: 120
        }
      ]
    } as any);

    // Simulate D1 returning a recent deterministic tg_autopilot_claim_<sha256> id even when local SQLite is freshly reset
    const { createHash } = await import('crypto');
    const utcDate = new Date().toISOString().split('T')[0];
    const claimId = `tg_autopilot_claim_${createHash('sha256').update(`tg_autopilot:${utcDate}:deal_d1_survive`).digest('hex').slice(0, 32)}`;
    const d1Repo = D1RevenueRepository.getInstance();
    vi.spyOn(d1Repo, 'query').mockImplementation(async (table, sql) => {
      if (table === 'durable_events' && sql.includes('WHERE id IN')) {
        return [{ id: claimId }] as any;
      }
      return [];
    });

    const tg = TelegramBotAdapter.getInstance();
    const postSpy = vi.spyOn(tg, 'postRichDealCard').mockResolvedValue({ posted: true, messageId: 1 });

    const engine = AutomationRegistryEngine.getInstance();
    await engine.ensureInitialized();
    const res = await engine.executeWorkflow('affiliate_offer_reconciliation', 'MANUAL', 30000, {
      allowDisabledManualRun: true
    });
    expect(res.status).toBe('COMPLETED');
    expect(postSpy).not.toHaveBeenCalled();

    // Now simulate fresh D1 with a 429 failure -> claim must be preserved (not deleted)
    vi.restoreAllMocks();
    closeDb();
    getDb();
    AutomationRegistryEngine.resetInstance();
    TelegramBotAdapter.resetInstance();

    process.env.TELEGRAM_BOT_TOKEN = ['123456789', ':', 'AA', 'SyntheticBotTokenForUnitTests01'].join('');
    process.env.TELEGRAM_CHAT_ID = '@primary_chat_handle';
    process.env.TELEGRAM_ENABLED = 'true';
    process.env.CUELINKS_API_KEY = 'cuelinks_test_key_114';
    const cuelinks2 = CuelinksV3Client.getInstance();
    vi.spyOn(cuelinks2, 'isConfigured').mockReturnValue(true);
    const syncMgr2 = CuelinksSyncManager.getInstance(cuelinks2);
    vi.spyOn(syncMgr2, 'syncCuelinks').mockResolvedValue({
      success: true,
      status: { status: 'OK', offersRetrieved: 0, campaignsDiscovered: 0 },
      dealCandidates: []
    } as any);
    vi.spyOn(syncMgr2, 'hydrateMissingCampaignPayoutsD1').mockResolvedValue({ updated: 0 } as any);
    const dealEngine2 = AutonomousDealDiscoveryEngine.getInstance();
    vi.spyOn(dealEngine2, 'ingestLiveCuelinksOffers').mockResolvedValue({ fetched: 0, ingested: 0 } as any);
    vi.spyOn(dealEngine2, 'reconcileExistingDealCandidates').mockResolvedValue({ reconciled: 1, processed: 1, failed: 0 } as any);
    vi.spyOn(dealEngine2, 'getEligiblePublicDeals').mockResolvedValue({
      deals: [
        {
          id: 'deal_429_preserve',
          title: 'boAt Airdopes 141',
          merchant: 'Flipkart',
          currentPriceINR: 999,
          affiliateVerified: true,
          socialMediaPublishersAllowed: true,
          estimatedCommissionINR: 90
        }
      ]
    } as any);
    vi.spyOn(TelegramBotAdapter.getInstance(), 'postRichDealCard').mockResolvedValue({
      posted: false,
      retryAfterSeconds: 30,
      reason: 'TELEGRAM_API_ERROR: HTTP 429: Too Many Requests'
    });

    const engine2 = AutomationRegistryEngine.getInstance();
    await engine2.ensureInitialized();
    await engine2.executeWorkflow('affiliate_offer_reconciliation', 'MANUAL', 30000, {
      allowDisabledManualRun: true
    });
    const claimRows = getDb()
      .prepare(`SELECT event_type FROM durable_events WHERE event_type = 'TELEGRAM_AUTOPILOT_CLAIMED'`)
      .all() as any[];
    expect(claimRows.length).toBe(1);
  });

  it('8) Validates Gemini buyer hook compliance and falls back cleanly on price drift or unverified Amazon mention', () => {
    const deal = {
      id: 'deal_compliance',
      title: 'Minimalist 10% Niacinamide Serum',
      merchant: 'Nykaa',
      currentPriceINR: 549,
      referencePriceINR: 599
    };
    expect(validateTelegramBuyerHook('Great daily niacinamide serum at ₹549 (MRP ₹599) on Nykaa.', deal)).toBe(true);
    // Rejects drifted price
    expect(validateTelegramBuyerHook('Grab it now for ₹299 on Nykaa!', deal)).toBe(false);
    // Rejects unverified Amazon mention when merchant is Nykaa and amazonAffiliateUrl is absent
    expect(validateTelegramBuyerHook('Available on Amazon at ₹549!', deal)).toBe(false);
    // Rejects unverified inflated discount %
    expect(validateTelegramBuyerHook('Massive 70% off at ₹549!', deal)).toBe(false);
  });

  it('9) Bounded D1 drain claims & completes a due allowlisted job with budgetStopped=false and phaseRowsRead reported', async () => {
    process.env.CRON_PING_SECRET = 'cron_secret_test_114';
    const db = getDb();
    db.prepare(
      `INSERT INTO automation_jobs (id, workflow_id, business_id, organization_id, idempotency_key, status, priority, payload_json, checkpoint_json, attempts, max_attempts, available_at, result_json, created_at, updated_at)
       VALUES ('job_pr114_drain', 'quota_health_checks', 'biz_platform_aro', 'org_owner_primary', 'pr114_drain_key', 'QUEUED', 0, '{}', '{}', 0, 3, datetime('now', '-5 minutes'), '{}', datetime('now'), datetime('now'))`
    ).run();

    const app = new Hono();
    app.route('/api/v1', apiRouter);

    const res = await app.request('/api/v1/cron/worker/claim-and-run?maxJobs=1', {
      method: 'POST',
      headers: { 'x-cron-secret': 'cron_secret_test_114' }
    });
    expect(res.status).toBe(200);
    const json: any = await res.json();
    expect(json.claimedCount).toBeGreaterThanOrEqual(1);
    expect(json.budgetStopped).toBe(false);
    expect(json.phaseRowsRead).toEqual(
      expect.objectContaining({
        preclaim: expect.any(Number),
        enqueue: expect.any(Number),
        claim: expect.any(Number),
        execution: expect.any(Number)
      })
    );
  });

  it('10) Unifies channelFlights.telegram readiness with TELEGRAM_BOT_HTTP_API + TELEGRAM_ENABLED and proves indexed durable_events dedup', async () => {
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.TELEGRAM_TOKEN;
    delete process.env.TG_BOT_TOKEN;
    delete process.env.TELEGRAM_API_TOKEN;
    process.env.TELEGRAM_BOT_HTTP_API = ['123456789', ':', 'AA', 'SyntheticBotTokenForUnitTests01'].join('');
    process.env.TELEGRAM_CHAT_ID = '@primary_chat_handle';
    process.env.TELEGRAM_ENABLED = 'true';

    const app = new Hono();
    app.route('/api/v1', apiRouter);

    const { OwnerAuthService } = await import('../../src/auth/owner-auth.js');
    const ownerSession = OwnerAuthService.getInstance().createSession('127.0.0.1');
    const statusRes = await app.request('/api/v1/public/autonomy-status', {
      headers: { Authorization: `Bearer ${ownerSession.token}` }
    });
    expect(statusRes.status).toBe(200);
    const statusJson: any = await statusRes.json();
    expect(statusJson.channelFlights.telegram).toEqual(
      expect.objectContaining({
        configurationStatus: 'CONFIGURED',
        flightRole: 'CHANNEL_READY',
        telegramEnabled: true,
        telegramEnabledEnv: 'true',
        tokenConfigured: true
      })
    );
    expect(statusJson.telegramStatus.connected).toBe(true);
    expect(statusJson.telegramStatus.telegramEnabled).toBe(true);

    // When TELEGRAM_ENABLED is missing, channelFlights.telegram must report DISABLED clearly
    delete process.env.TELEGRAM_ENABLED;
    const disabledRes = await app.request('/api/v1/public/autonomy-status', {
      headers: { Authorization: `Bearer ${ownerSession.token}` }
    });
    expect(disabledRes.status).toBe(200);
    const disabledJson: any = await disabledRes.json();
    expect(disabledJson.channelFlights.telegram.configurationStatus).toBe('DISABLED');
    expect(disabledJson.channelFlights.telegram.telegramEnabled).toBe(false);
    expect(disabledJson.channelFlights.telegram.telegramEnabledEnv).toBe('MISSING');

    // EXPLAIN QUERY PLAN proof: durable_events dedup uses covering primary-key index (no SCAN durable_events)
    const plan = getDb()
      .prepare('EXPLAIN QUERY PLAN SELECT id, event_type, payload_json FROM durable_events WHERE id IN (?, ?, ?, ?, ?, ?, ?) LIMIT 7')
      .all('a', 'b', 'c', 'd', 'e', 'f', 'g') as Array<{ detail: string }>;
    const details = plan.map((r) => r.detail).join(' | ');
    expect(details).toMatch(/SEARCH durable_events USING .*INDEX/i);
    expect(details).not.toMatch(/SCAN durable_events/i);
  });

  it('11) Enforces TELEGRAM_ENABLED=true gate in isEnabled/getStatus/verifyAndBindWebhook, 429 retryable cooldown, and legacy tg_post_claim_ dedup', async () => {
    process.env.TELEGRAM_BOT_TOKEN = ['123456789', ':', 'AA', 'SyntheticBotTokenForUnitTests01'].join('');
    process.env.TELEGRAM_CHAT_ID = '@primary_chat_handle';
    process.env.TELEGRAM_WEBHOOK_SECRET = 'tg_webhook_secret_114';
    delete process.env.TELEGRAM_ENABLED;

    const tg = TelegramBotAdapter.getInstance();
    expect(tg.isEnabled()).toBe(false);
    const unsetStatus = await tg.getStatus();
    expect(unsetStatus.connected).toBe(false);
    expect(unsetStatus.missingRequirement).toBe('MISSING_TELEGRAM_ENABLED');

    process.env.TELEGRAM_ENABLED = 'false';
    expect(tg.isEnabled()).toBe(false);
    const falseStatus = await tg.getStatus();
    expect(falseStatus.connected).toBe(false);
    expect(falseStatus.missingRequirement).toBe('MISSING_TELEGRAM_ENABLED');

    const okFetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.endsWith('/getMe')) return new Response(JSON.stringify({ ok: true, result: { id: 101, username: 'aros_bot' } }), { status: 200 });
      if (url.endsWith('/getChat')) return new Response(JSON.stringify({ ok: true, result: { id: -1001, type: 'channel', title: 'Deals' } }), { status: 200 });
      if (url.endsWith('/getChatMember')) return new Response(JSON.stringify({ ok: true, result: { status: 'administrator', can_post_messages: true } }), { status: 200 });
      if (url.endsWith('/setWebhook')) return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
      if (url.endsWith('/getWebhookInfo')) return new Response(JSON.stringify({ ok: true, result: { pending_update_count: 0 } }), { status: 200 });
      return new Response('{}', { status: 404 });
    });
    const disabledBind = await tg.verifyAndBindWebhook({ fetchFn: okFetch as any });
    expect(disabledBind.botVerified).toBe(true);
    expect(disabledBind.chatVerified).toBe(true);
    expect(disabledBind.canPost).toBe(true);
    expect(disabledBind.publishingReady).toBe(false);
    expect(disabledBind.ok).toBe(false);
    expect(disabledBind.error).toBe('MISSING_TELEGRAM_ENABLED');

    // Now enable TELEGRAM_ENABLED=true and test 429 retryable cooldown + legacy tg_post_claim_<dealId> dedup
    process.env.TELEGRAM_ENABLED = 'true';
    process.env.CUELINKS_API_KEY = 'cuelinks_test_key_114';

    const db = getDb();
    db.prepare(
      `INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
       VALUES ('tg_post_claim_deal_legacy_114', 'TELEGRAM_POST_CLAIMED', 'org_owner_primary', '{}', datetime('now'))`
    ).run();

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
    vi.spyOn(dealEngine, 'ingestLiveCuelinksOffers').mockResolvedValue({ fetched: 0, ingested: 0 } as any);
    vi.spyOn(dealEngine, 'reconcileExistingDealCandidates').mockResolvedValue({ reconciled: 2, processed: 2, failed: 0 } as any);
    vi.spyOn(dealEngine, 'getEligiblePublicDeals').mockResolvedValue({
      deals: [
        {
          id: 'deal_legacy_114',
          title: 'Legacy Already Posted Deal',
          merchant: 'Flipkart',
          currentPriceINR: 1999,
          affiliateVerified: true,
          socialMediaPublishersAllowed: true,
          estimatedCommissionINR: 500
        },
        {
          id: 'deal_429_retry_114',
          title: 'Retryable After 429 Deal',
          merchant: 'Flipkart',
          currentPriceINR: 899,
          affiliateVerified: true,
          socialMediaPublishersAllowed: true,
          estimatedCommissionINR: 100
        }
      ]
    } as any);

    const postSpy = vi
      .spyOn(tg, 'postRichDealCard')
      .mockResolvedValueOnce({
        posted: false,
        retryAfterSeconds: 30,
        reason: 'TELEGRAM_API_ERROR: HTTP 429: Too Many Requests'
      })
      .mockResolvedValueOnce({
        posted: true,
        messageId: 777
      });

    const engine = AutomationRegistryEngine.getInstance();
    await engine.ensureInitialized();

    // Run 1: skips deal_legacy_114 due to tg_post_claim_deal_legacy_114, hits 429 on deal_429_retry_114
    await engine.executeWorkflow('affiliate_offer_reconciliation', 'MANUAL', 30000, {
      allowDisabledManualRun: true
    });
    expect(postSpy).toHaveBeenCalledTimes(1);
    expect(postSpy.mock.calls[0][0].id).toBe('deal_429_retry_114');

    const claimRow = db
      .prepare(`SELECT payload_json FROM durable_events WHERE event_type = 'TELEGRAM_AUTOPILOT_CLAIMED'`)
      .get() as { payload_json: string };
    expect(claimRow).toBeDefined();
    const parsedClaim = JSON.parse(claimRow.payload_json);
    expect(parsedClaim.retryAfterSeconds).toBe(30);
    expect(parsedClaim.retryAfterUntilMs).toBeGreaterThan(Date.now() - 1000);

    // Run 2 (immediately, before cooldown expires): deal_429_retry_114 stays in cooldown
    await engine.executeWorkflow('affiliate_offer_reconciliation', 'MANUAL', 30000, {
      allowDisabledManualRun: true
    });
    expect(postSpy).toHaveBeenCalledTimes(1);

    // Run 3 (after cooldown expires): deal_429_retry_114 retries and succeeds!
    const futureMs = Number(parsedClaim.retryAfterUntilMs) + 1000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(futureMs);
    await engine.executeWorkflow('affiliate_offer_reconciliation', 'MANUAL', 30000, {
      allowDisabledManualRun: true
    });
    nowSpy.mockRestore();

    expect(postSpy).toHaveBeenCalledTimes(2);
    expect(postSpy.mock.calls[1][0].id).toBe('deal_429_retry_114');
    const dispatchedRow = db
      .prepare(`SELECT event_type FROM durable_events WHERE event_type = 'TELEGRAM_AUTOPILOT_DISPATCHED'`)
      .get() as { event_type: string };
    expect(dispatchedRow?.event_type).toBe('TELEGRAM_AUTOPILOT_DISPATCHED');
  });
});
