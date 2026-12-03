import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_PATH = ':memory:';
});

import { getDb, closeDb } from '../../src/db/client.js';
import { handleWorkerFetch } from '../../../cloudflare-worker/src/worker.js';
import { TelegramBotAdapter } from '../../src/integrations/telegram-adapter.js';
import { AttentionLedgerAndAdDesk } from '../../src/commerce/attention-ledger-and-ad-desk.js';
import { StaticSiteGenerator } from '../../src/commission/static-site-generator.js';

describe('PR #118 — Storefront Front Door, Cloudflare Edge Ingress, Attention Ledger & Ad Desk', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    closeDb();
    getDb();
    TelegramBotAdapter.resetInstance();
    AttentionLedgerAndAdDesk.resetInstance();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it('1) Cloudflare Worker validates webhook secret, fast-acks chat_join_request, serves Allow:/ robots.txt, and never caches owner/redirect routes', async () => {
    const env = {
      BACKEND_URL: 'https://backend.example.com',
      CRON_PING_SECRET: 'cron_sec',
      TELEGRAM_WEBHOOK_SECRET: 'tg_edge_secret_118',
      TELEGRAM_BOT_TOKEN: '123456:AAFakeBotToken'
    };

    // Unauthorized webhook rejected with 401
    const unauthRes = await handleWorkerFetch(
      new Request('https://edge.example.com/webhooks/telegram', {
        method: 'POST',
        headers: { 'x-telegram-bot-api-secret-token': 'wrong' },
        body: JSON.stringify({ update_id: 1 })
      }),
      env
    );
    expect(unauthRes.status).toBe(401);

    // Authorized chat_join_request sends 3-button quiz + forwards to backend
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    const joinRes = await handleWorkerFetch(
      new Request('https://edge.example.com/webhooks/telegram', {
        method: 'POST',
        headers: {
          'x-telegram-bot-api-secret-token': 'tg_edge_secret_118',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          chat_join_request: { chat: { id: -100123 }, from: { id: 998877 } }
        })
      }),
      env
    );
    expect(joinRes.status).toBe(200);
    const joinJson: any = await joinRes.json();
    expect(joinJson.fastAck).toBe('chat_join_request');
    expect(fetchSpy).toHaveBeenCalled();

    // Edge /robots.txt returns Allow: /
    const robotsRes = await handleWorkerFetch(new Request('https://edge.example.com/robots.txt', { method: 'GET' }), env);
    expect(robotsRes.status).toBe(200);
    expect(await robotsRes.text()).toContain('Allow: /');

    // Owner and redirect routes always return Cache-Control: no-store
    const ownerRes = await handleWorkerFetch(new Request('https://edge.example.com/api/v1/owner/media-kit', { method: 'GET' }), env);
    expect(ownerRes.headers.get('cache-control')).toBe('no-store');
    const redirRes = await handleWorkerFetch(new Request('https://edge.example.com/api/v1/public/deals/d1/redirect', { method: 'GET' }), env);
    expect(redirRes.headers.get('cache-control')).toBe('no-store');

    // verifyAndBindWebhook respects TELEGRAM_WEBHOOK_BASE_URL and subscribes to 4 update types
    process.env.TELEGRAM_BOT_TOKEN = '123456:AAFakeBotToken';
    process.env.TELEGRAM_CHAT_ID = '@PriceDropDealsIndia101';
    process.env.TELEGRAM_ENABLED = 'true';
    process.env.TELEGRAM_WEBHOOK_SECRET = 'tg_edge_secret_118';
    process.env.TELEGRAM_WEBHOOK_BASE_URL = 'https://edge.example.com';
    const tgFetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes('/getMe')) return new Response(JSON.stringify({ ok: true, result: { id: 1, username: 'marketing101bot' } }), { status: 200 });
      if (url.includes('/getChatMember')) return new Response(JSON.stringify({ ok: true, result: { status: 'administrator', can_post_messages: true } }), { status: 200 });
      if (url.includes('/getChat')) return new Response(JSON.stringify({ ok: true, result: { type: 'channel', title: 'Price Drop Deals' } }), { status: 200 });
      return new Response(JSON.stringify({ ok: true, result: { pending_update_count: 0 } }), { status: 200 });
    });
    const bindRes = await TelegramBotAdapter.getInstance().verifyAndBindWebhook({ fetchFn: tgFetch as any });
    expect(bindRes.webhookUrl).toBe('https://edge.example.com/webhooks/telegram');
    const setWebhookCall = tgFetch.mock.calls.find((c) => String(c[0]).includes('/setWebhook'));
    const setBody = JSON.parse(String(setWebhookCall?.[1]?.body || '{}'));
    expect(setBody.allowed_updates).toEqual(['message', 'callback_query', 'chat_join_request', 'chat_member']);
  });

  it('2) AttentionLedger records campaign invite joins without personal profiles, stores member snapshots, and uses PK index', async () => {
    const desk = AttentionLedgerAndAdDesk.getInstance();
    const rec = await desk.recordCampaignInviteLink({
      campaignName: 'skincare_launch',
      inviteLink: 'https://t.me/+InviteAbc123',
      variant: 'join_request'
    });
    expect(rec.aggregateJoins).toBe(0);

    await TelegramBotAdapter.getInstance().handleWebhookUpdate({
      chat_member: { invite_link: { invite_link: 'https://t.me/+InviteAbc123' } }
    });
    await desk.recordMemberSnapshot({ memberCount: 142, publicPreviewViews: null, dateKey: '2026-12-03' });

    const kit = await desk.getFactOnlyMediaKit();
    expect(kit.telegramMembers).toBe(142);
    expect(kit.telegramPreviewViewsUnofficial).toBeNull();
    expect(kit.sponsorshipAdDeskEligible).toBe(true);
    expect(kit.campaignInvites[0].aggregateJoins).toBe(1);

    const plan = getDb()
      .prepare('EXPLAIN QUERY PLAN SELECT payload_json FROM durable_events WHERE id = ? LIMIT 1')
      .all('tg_member_snap_2026-12-03') as Array<{ detail: string }>;
    expect(plan[0]?.detail).toMatch(/SEARCH durable_events USING INDEX/i);
  });

  it('3) Suggested Posts L0/L1 policy screening auto-declines missing #Ad, queues compliant offers, and probes admin rights', async () => {
    const desk = AttentionLedgerAndAdDesk.getInstance();
    const bad = await desk.enqueueSuggestedPost({
      suggestedPostId: 'sp_bad_1',
      chatId: '-1001',
      text: 'Buy this skincare kit now!',
      currency: 'XTR',
      amount: 500
    });
    expect(bad.status).toBe('AUTO_DECLINED');
    expect(bad.policyReasons).toContain('MISSING_UPFRONT_AD_OR_SPONSORED_DISCLOSURE');

    const good = await desk.enqueueSuggestedPost({
      suggestedPostId: 'sp_good_1',
      chatId: '-1001',
      text: '#Ad Sponsored: Minimalist Serum 20% off on Nykaa',
      currency: 'XTR',
      amount: 750
    });
    expect(good.status).toBe('PENDING_OWNER_APPROVAL');

    process.env.TELEGRAM_BOT_TOKEN = '123456:AAFakeBotToken';
    process.env.TELEGRAM_CHAT_ID = '@PriceDropDealsIndia101';
    const probeFetch = vi.fn().mockImplementation(async (url: string) => {
      if (url.includes('/getMe')) return new Response(JSON.stringify({ ok: true, result: { id: 1 } }), { status: 200 });
      return new Response(
        JSON.stringify({ ok: true, result: { status: 'administrator', can_post_messages: true, can_manage_direct_messages: false, can_invite_users: true } }),
        { status: 200 }
      );
    });
    const cap = await TelegramBotAdapter.getInstance().probeSuggestedPostCapabilities(probeFetch as any);
    expect(cap.ready).toBe(false);
    expect(cap.status).toBe('BLOCKED_MISSING_ADMIN_RIGHTS');
    expect(cap.missingRights).toContain('can_manage_direct_messages');
  });

  it('4) 5-line revenue ledger keeps Stars (XTR), TON, and pending commissions strictly separate from bankSettledInr', async () => {
    const desk = AttentionLedgerAndAdDesk.getInstance();
    await desk.enqueueSuggestedPost({
      suggestedPostId: 'sp_stars_1',
      chatId: '-1001',
      text: '#Ad Sponsored tech deal',
      currency: 'XTR',
      amount: 1200
    });
    await TelegramBotAdapter.getInstance().handleWebhookUpdate({
      suggested_post_paid: { suggested_post_id: 'sp_stars_1' }
    });
    await desk.enqueueSuggestedPost({
      suggestedPostId: 'sp_ton_1',
      chatId: '-1001',
      text: '#Sponsored laptop deal',
      currency: 'TON',
      amount: 5
    });
    await TelegramBotAdapter.getInstance().handleWebhookUpdate({
      suggested_post_paid: { suggested_post_id: 'sp_ton_1' }
    });

    const ledger = await desk.getFiveLineRevenueLedger();
    expect(ledger.telegramStarsXtr).toBe(1200);
    expect(ledger.telegramTon).toBe(5);
    expect(ledger.bankSettledInr).toBe(0);
  });

  it('5) Storefront SSR pages render Price-Drop Watchlist signup form (/api/v1/public/watchlists/subscribe) and Telegram CTA bar', () => {
    const html = StaticSiteGenerator.getInstance().renderPriceDropAlertBoxHtml({
      productSlug: 'minimalist-niacinamide',
      category: 'Skincare',
      currentPriceINR: 549,
      dealId: 'deal_1'
    });
    expect(html).toContain('/api/v1/public/watchlists/subscribe');
    expect(html).toContain('Double opt-in');

    const ctaHtml = StaticSiteGenerator.getInstance().renderTelegramAudienceCtaBarHtml('deals_directory');
    expect(ctaHtml).toContain('@PriceDropDealsIndia101');
    expect(ctaHtml).toContain('@marketing101bot');
  });
});
