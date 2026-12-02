import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_PATH = ':memory:';
});

import { Hono } from 'hono';
import { getDb, closeDb } from '../../src/db/client.js';
import { apiRouter } from '../../src/routes/api.js';
import { GeminiProvider } from '../../src/ai/gemini-provider.js';
import { TelegramBotAdapter } from '../../src/integrations/telegram-adapter.js';
import { AutomationRegistryEngine } from '../../src/automation/automation-registry-engine.js';
import { AutonomousDealDiscoveryEngine } from '../../src/commission/autonomous-deal-discovery-engine.js';
import { CuelinksV3Client } from '../../src/commission/cuelinks-v3-client.js';
import { CuelinksSyncManager } from '../../src/commission/cuelinks-sync-manager.js';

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

  it('1) Sanitizes Bearer/KEY= prefixes, prefers GEMINI_API_KEY over legacy GOOGLE_API_KEY, and masks fingerprint', () => {
    const entries = GeminiProvider.getCandidateKeyEntries({
      GEMINI_API_KEY: '  "GEMINI_API_KEY=Bearer AIzaSyPrimaryKey1234567890"  ',
      GOOGLE_API_KEY: 'AIzaSyLegacyGoogleKey999999'
    } as NodeJS.ProcessEnv);

    expect(entries.length).toBe(2);
    expect(entries[0].sourceVar).toBe('GEMINI_API_KEY');
    expect(entries[0].key).toBe('AIzaSyPrimaryKey1234567890');
    expect(entries[0].fingerprint).toBe('AIza...7890 (len=26)');
    expect(entries[0].fingerprint).not.toContain('PrimaryKey123456');
    expect(entries[1].sourceVar).toBe('GOOGLE_API_KEY');
  });

  it('2) Resets BLOCKED_KEY_INVALID via reprobeHealth() on HTTP 200 /v1beta/models and auto-retries after 15m cooldown', async () => {
    process.env.GEMINI_API_KEY = 'AIzaSyValidReprobedKey1234567890';
    process.env.RENDER = 'true';

    const mockFetchFail = vi.fn().mockImplementation(async () =>
      new Response(JSON.stringify({ error: { message: 'API_KEY_INVALID' } }), { status: 400 })
    );
    const failedProbe = await GeminiProvider.reprobeHealth({ fetchFn: mockFetchFail as any });
    expect(failedProbe.ok).toBe(false);
    expect(failedProbe.state).toBe('BLOCKED_KEY_INVALID');
    expect(GeminiProvider.getHealthStatus().state).toBe('BLOCKED_KEY_INVALID');

    // Simulate 15+ minutes passing -> getHealthStatus() auto-clears BLOCKED_KEY_INVALID
    const futureMs = Date.now() + GeminiProvider.INVALID_KEY_COOLDOWN_MS + 1000;
    const nowSpy = vi.spyOn(Date, 'now').mockReturnValue(futureMs);
    expect(GeminiProvider.getHealthStatus().state).toBe('CONFIGURED');
    nowSpy.mockRestore();

    // Re-trigger invalid state, then verify reprobeHealth() immediately resets to OK on 200
    await GeminiProvider.reprobeHealth({ fetchFn: mockFetchFail as any });
    expect(GeminiProvider.getHealthStatus().state).toBe('BLOCKED_KEY_INVALID');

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
        headers: expect.objectContaining({ 'x-goog-api-key': 'AIzaSyValidReprobedKey1234567890' })
      })
    );
    expect(GeminiProvider.getHealthStatus().state).toBe('OK');
  });

  it('3) TelegramBotAdapter prioritizes TELEGRAM_CHAT_ID, uses link_preview_options, and verifyAndBindWebhook redacts token', async () => {
    process.env.TELEGRAM_BOT_TOKEN = '123456789:AAFakeTelegramBotTokenForTestingOnly';
    process.env.TELEGRAM_CHAT_ID = '@primary_chat_handle';
    process.env.TELEGRAM_CHANNEL_ID = '@fallback_channel_handle';

    const tg = TelegramBotAdapter.getInstance();
    expect(await tg.getChatId()).toBe('@primary_chat_handle');

    const seenPayloads: any[] = [];
    const mockFetch = vi.fn().mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith('/getMe')) {
        return new Response(JSON.stringify({ ok: true, result: { id: 999, username: 'aros_deals_bot' } }), { status: 200 });
      }
      if (url.endsWith('/getChat')) {
        return new Response(JSON.stringify({ ok: true, result: { id: -100123456, title: 'AROS Deals Channel' } }), { status: 200 });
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
        allowed_updates: ['message', 'callback_query']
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
    process.env.TELEGRAM_BOT_TOKEN = '123456789:AAFakeTelegramBotTokenForTestingOnly';
    process.env.TELEGRAM_CHAT_ID = '@primary_chat_handle';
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
    expect(run2.status).toBe('COMPLETED');
    expect(postSpy).not.toHaveBeenCalled();
  });

  it('5) Owner endpoints POST /owner/gemini/reprobe and POST /owner/telegram/verify-and-bind enforce auth and return reprobe/bind status', async () => {
    process.env.OWNER_API_KEY = 'owner_secret_test_key_114';
    process.env.GEMINI_API_KEY = 'AIzaSyEndpointTestKey1234567890';
    process.env.TELEGRAM_BOT_TOKEN = '123456789:AAFakeTelegramBotTokenForTestingOnly';
    process.env.TELEGRAM_CHAT_ID = '@primary_chat_handle';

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
        return new Response(JSON.stringify({ ok: true, result: { id: -1001, title: 'Deals' } }), { status: 200 });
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
    expect(tgJson.webhookBound).toBe(true);
    expect(fetchSpy).toHaveBeenCalled();
  });
});
