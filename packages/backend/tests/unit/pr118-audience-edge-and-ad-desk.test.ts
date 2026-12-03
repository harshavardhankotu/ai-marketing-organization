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

  it('1) Worker uses user_chat_id for join quiz, returns 502 on backend forward failure, fails closed on pre_checkout_query, and excludes it from allowed_updates', async () => {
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

    // Authorized chat_join_request sends quiz to user_chat_id (distinct from from.id), immediately calls approveChatJoinRequest, and awaits backend forward
    const sentPayloads: any[] = [];
    const approvePayloads: any[] = [];
    const callOrder: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any, init?: any) => {
      const u = String(url);
      if (u.includes('/sendMessage')) {
        callOrder.push('sendMessage');
        sentPayloads.push(JSON.parse(String(init?.body || '{}')));
      } else if (u.includes('/approveChatJoinRequest')) {
        callOrder.push('approveChatJoinRequest');
        approvePayloads.push(JSON.parse(String(init?.body || '{}')));
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const joinRes = await handleWorkerFetch(
      new Request('https://edge.example.com/webhooks/telegram', {
        method: 'POST',
        headers: {
          'x-telegram-bot-api-secret-token': 'tg_edge_secret_118',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          update_id: 1001,
          chat_join_request: {
            chat: { id: -100123 },
            from: { id: 998877 },
            user_chat_id: 55443322
          }
        })
      }),
      env
    );
    expect(joinRes.status).toBe(200);
    expect(sentPayloads.length).toBe(1);
    expect(sentPayloads[0].chat_id).toBe(55443322);
    expect(approvePayloads.length).toBe(1);
    expect(approvePayloads[0]).toEqual({ chat_id: -100123, user_id: 998877 });
    expect(callOrder).toEqual(['sendMessage', 'approveChatJoinRequest']);

    // Backend forwarding failure returns non-2xx (502) so Telegram retries
    vi.restoreAllMocks();
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any) => {
      if (String(url).includes('/api/v1/webhooks/telegram')) {
        return new Response('Bad Gateway', { status: 502 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const failForwardRes = await handleWorkerFetch(
      new Request('https://edge.example.com/webhooks/telegram', {
        method: 'POST',
        headers: {
          'x-telegram-bot-api-secret-token': 'tg_edge_secret_118',
          'content-type': 'application/json'
        },
        body: JSON.stringify({ update_id: 1002, message: { chat: { id: 1 }, text: '/deals' } })
      }),
      env
    );
    expect(failForwardRes.status).toBe(502);

    // pre_checkout_query fails closed (ok: false)
    vi.restoreAllMocks();
    const preCheckoutBodies: any[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any, init?: any) => {
      if (String(url).includes('/answerPreCheckoutQuery')) {
        preCheckoutBodies.push(JSON.parse(String(init?.body || '{}')));
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    const pcqRes = await handleWorkerFetch(
      new Request('https://edge.example.com/webhooks/telegram', {
        method: 'POST',
        headers: {
          'x-telegram-bot-api-secret-token': 'tg_edge_secret_118',
          'content-type': 'application/json'
        },
        body: JSON.stringify({
          update_id: 1003,
          pre_checkout_query: { id: 'pcq_1', currency: 'XTR', total_amount: 500 }
        })
      }),
      env
    );
    expect(pcqRes.status).toBe(200);
    expect(preCheckoutBodies[0]).toEqual({
      pre_checkout_query_id: 'pcq_1',
      ok: false,
      error_message: 'Checkout validation not enabled'
    });

    // Edge /health marks custom domain requirement honestly on workers.dev
    const healthRes = await handleWorkerFetch(new Request('https://edge.example.com/health', { method: 'GET' }), env);
    const healthJson: any = await healthRes.json();
    expect(healthJson.edgeSeoProxyingStatus).toBe('REQUIRES_CUSTOM_DOMAIN_ROUTE');

    // verifyAndBindWebhook excludes pre_checkout_query from allowed_updates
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
    expect(setBody.allowed_updates).not.toContain('pre_checkout_query');
  });

  it('2) Join quiz persists pending request, approves on callback with segment, deduplicates update_id, and separates join_requests_count from confirmed_joins_count', async () => {
    process.env.TELEGRAM_BOT_TOKEN = '123456:AAFakeBotToken';
    const desk = AttentionLedgerAndAdDesk.getInstance();
    await desk.recordCampaignInviteLink({
      campaignName: 'skincare_launch',
      inviteLink: 'https://t.me/+InviteAbc123',
      variant: 'join_request'
    });

    const adapter = TelegramBotAdapter.getInstance();
    const tgCalls: string[] = [];
    const mockFetch = vi.fn().mockImplementation(async (url: string) => {
      tgCalls.push(String(url));
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    });

    // Step 1: chat_join_request -> does NOT auto-approve immediately, increments ONLY joinRequestsCount
    await adapter.handleWebhookUpdate(
      {
        update_id: 2001,
        chat_join_request: {
          chat: { id: -100123 },
          from: { id: 777111 },
          user_chat_id: 888222,
          invite_link: { invite_link: 'https://t.me/+InviteAbc123' }
        }
      },
      { fetchFn: mockFetch as any }
    );
    expect(tgCalls.some((u) => u.includes('/approveChatJoinRequest'))).toBe(false);

    // Duplicate update_id is ignored
    const dupRes = await adapter.handleWebhookUpdate(
      {
        update_id: 2001,
        chat_join_request: {
          chat: { id: -100123 },
          from: { id: 777111 },
          invite_link: { invite_link: 'https://t.me/+InviteAbc123' }
        }
      },
      { fetchFn: mockFetch as any }
    );
    expect(dupRes.duplicate).toBe(true);

    // Step 2: callback_query -> persists segment & calls approveChatJoinRequest
    await adapter.handleWebhookUpdate(
      {
        update_id: 2002,
        callback_query: {
          id: 'cbq_1',
          from: { id: 777111 },
          data: 'quiz_join:skincare:-100123'
        }
      },
      { fetchFn: mockFetch as any }
    );
    expect(tgCalls.some((u) => u.includes('/approveChatJoinRequest'))).toBe(true);

    // Step 3: real chat_member non-member -> member transition increments confirmedJoinsCount once
    await adapter.handleWebhookUpdate({
      update_id: 2003,
      chat_member: {
        chat: { id: -100123 },
        old_chat_member: { status: 'left' },
        new_chat_member: { status: 'member' },
        invite_link: { invite_link: 'https://t.me/+InviteAbc123' }
      }
    });

    // Non-transition (member -> member) must NOT increment confirmedJoinsCount
    await adapter.handleWebhookUpdate({
      update_id: 2004,
      chat_member: {
        chat: { id: -100123 },
        old_chat_member: { status: 'member' },
        new_chat_member: { status: 'member' },
        invite_link: { invite_link: 'https://t.me/+InviteAbc123' }
      }
    });

    const invites = await desk.listCampaignInvites(10);
    expect(invites[0].joinRequestsCount).toBe(1);
    expect(invites[0].confirmedJoinsCount).toBe(1);
  });

  it('3) update.message.suggested_post_paid records confirmed XTR/TON separately from INR and bankSettledInr stays 0 without bank proof', async () => {
    const desk = AttentionLedgerAndAdDesk.getInstance();
    const adapter = TelegramBotAdapter.getInstance();

    // Even if an internal transactions SUCCESS row exists, bankSettledInr stays 0 without BANK_SETTLEMENT_PROOF
    const db = getDb();
    db.pragma('foreign_keys = OFF');
    db.prepare(
      `INSERT INTO transactions (id, organization_id, business_id, invoice_number, amount_inr, payment_method, status, classification, created_at)
       VALUES ('tx_gw_1', 'org_1', 'biz_1', 'INV-GW-1', 999, 'UPI', 'SUCCESS', 'REAL', datetime('now'))`
    ).run();

    // Enqueue proposal with estimate 1000 XTR, but Telegram confirms 1500 XTR via update.message.suggested_post_paid
    await desk.enqueueSuggestedPost({
      suggestedPostId: '501',
      chatId: '-1001',
      text: '#Ad Sponsored tech deal',
      currency: 'XTR',
      amount: 1000
    });
    await adapter.handleWebhookUpdate({
      update_id: 3001,
      message: {
        message_id: 502,
        chat: { id: -1001 },
        suggested_post_paid: {
          suggested_post_message: { message_id: 501 },
          currency: 'XTR',
          star_amount: { star_count: 1500, nanostar_amount: 0 }
        }
      }
    });

    // TON suggested post paid via update.message.suggested_post_paid
    await desk.enqueueSuggestedPost({
      suggestedPostId: '601',
      chatId: '-1001',
      text: '#Sponsored laptop deal',
      currency: 'TON',
      amount: 3
    });
    await adapter.handleWebhookUpdate({
      update_id: 3002,
      message: {
        message_id: 602,
        chat: { id: -1001 },
        suggested_post_paid: {
          suggested_post_message: { message_id: 601 },
          currency: 'TON',
          amount: 5
        }
      }
    });

    const ledger = await desk.getFiveLineRevenueLedger();
    expect(ledger.telegramStarsXtr).toBe(1500);
    expect(ledger.telegramTon).toBe(5);
    expect(ledger.directSponsorshipInr).toBe(0);
    expect(ledger.bankSettledInr).toBe(0);
  });

  it('4) sponsorshipAdDeskEligible remains false (BASELINE_BUILDING) at 2 subscribers and flips true only once real baseline threshold is met', async () => {
    const desk = AttentionLedgerAndAdDesk.getInstance();

    // At 2 subscribers and 1 snapshot day -> BASELINE_BUILDING (false)
    await desk.recordMemberSnapshot({ memberCount: 2, publicPreviewViews: null, dateKey: '2026-12-03' });
    const kitLow = await desk.getFactOnlyMediaKit();
    expect(kitLow.sponsorshipAdDeskEligible).toBe(false);
    expect(kitLow.adDeskStatus).toBe('BASELINE_BUILDING');
    expect(kitLow.adDeskProgress.verifiedMemberCount).toBe(2);

    // Add 7 snapshot days (>=7), >=100 members, and >=10 verified human clicks
    const days = ['2026-11-27', '2026-11-28', '2026-11-29', '2026-11-30', '2026-12-01', '2026-12-02', '2026-12-03'];
    for (const d of days) {
      await desk.recordMemberSnapshot({ memberCount: 120, publicPreviewViews: null, dateKey: d });
    }
    const db = getDb();
    db.pragma('foreign_keys = OFF');
    for (let i = 0; i < 10; i++) {
      db.prepare(
        `INSERT INTO referral_click_events (id, organization_id, referral_id, click_id, offer_id, partner_id, placement, source, destination_url, device_class, created_at)
         VALUES (?, 'org_owner_primary', ?, ?, 'offer_1', 'cuelinks', 'deals', 'web', 'https://example.com', 'human', datetime('now'))`
      ).run(`rce_118_${i}`, `ref_118_${i}`, `cid_118_${i}`);
    }

    const kitReady = await desk.getFactOnlyMediaKit();
    expect(kitReady.sponsorshipAdDeskEligible).toBe(true);
    expect(kitReady.adDeskStatus).toBe('ELIGIBLE');
    expect(kitReady.adDeskProgress.verifiedMemberCount).toBe(120);
    expect(kitReady.adDeskProgress.snapshotDays).toBe(7);
    expect(kitReady.adDeskProgress.attributableClicks).toBe(10);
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
