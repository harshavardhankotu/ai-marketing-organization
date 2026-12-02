import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_PATH = ':memory:';
});

import { Hono } from 'hono';
import { getDb, closeDb } from '../../src/db/client.js';
import { D1Client } from '../../src/db/d1-client.js';
import { apiRouter } from '../../src/routes/api.js';
import { AutonomousDealDiscoveryEngine } from '../../src/commission/autonomous-deal-discovery-engine.js';
import { BuyerTargetingEngine } from '../../src/commerce/buyer-targeting-engine.js';
import { MultiChannelOutbox } from '../../src/commerce/multi-channel-outbox.js';
import { FacebookPageAdapter } from '../../src/integrations/facebook-page-adapter.js';
import { InstagramBusinessAdapter, INSTAGRAM_REQUIRED_SCOPES } from '../../src/integrations/instagram-business-adapter.js';
import { TelegramBotAdapter } from '../../src/integrations/telegram-adapter.js';
import { LiveSystemAuditor } from '../../src/audit/live-system-auditor.js';

describe('PR #116 — Integrated Autonomous Commerce & Live Audit Backbone', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    closeDb();
    getDb();
    D1Client.resetInstance();
    BuyerTargetingEngine.resetInstance();
    MultiChannelOutbox.resetInstance();
    FacebookPageAdapter.resetInstance();
    TelegramBotAdapter.resetInstance();
    LiveSystemAuditor.resetInstance();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it('1) Durable D1 daily budget persists across simulated restart with aligned 50k/500k caps', () => {
    expect(D1Client.PER_CYCLE_READ_BUDGET_CAP).toBe(50_000);
    expect(D1Client.DAILY_BACKGROUND_READ_BUDGET_CAP).toBe(500_000);

    const d1 = D1Client.getInstance();
    d1.startBackgroundCycle(D1Client.PER_CYCLE_READ_BUDGET_CAP);
    d1.recordCycleUsage(4200, 150);
    const cycleSummary = d1.endBackgroundCycle();
    expect(cycleSummary.budgetCap).toBe(50_000);
    expect(cycleSummary.dailyBudgetCap).toBe(500_000);
    expect(cycleSummary.dailyRowsRead).toBe(4200);

    // Simulate process restart (new singleton reading from durable_events)
    D1Client.resetInstance();
    const restartedD1 = D1Client.getInstance();
    const dailyAfterRestart = restartedD1.getDailyBackgroundUsage();
    expect(dailyAfterRestart.dailyRowsRead).toBe(4200);
    expect(dailyAfterRestart.dailyRowsWritten).toBe(150);
    expect(dailyAfterRestart.dailyBudgetCap).toBe(500_000);

    // EXPLAIN QUERY PLAN proof for durable_events PK lookup
    const plan = getDb()
      .prepare('EXPLAIN QUERY PLAN SELECT payload_json FROM durable_events WHERE id = ? LIMIT 1')
      .all(`d1_daily_usage_${dailyAfterRestart.dateKey}`) as Array<{ detail: string }>;
    expect(plan[0]?.detail).toMatch(/SEARCH durable_events USING INDEX/i);
  });

  it('2) appendPriceHistory() deduplicates daily and retains up to 90 entries without inventing points', () => {
    const engine = AutonomousDealDiscoveryEngine.getInstance();

    // < 2 observations -> honest "History building since <firstDate>"
    const oneEntry = engine.appendPriceHistory([], 599, '2026-12-02T09:00:00.000Z', {
      referencePriceINR: 799,
      stockStatus: 'IN_STOCK',
      merchant: 'Flipkart'
    });
    expect(oneEntry.length).toBe(1);
    expect(engine.formatPriceHistorySummary(oneEntry)).toBe('History building since 2026-12-02');

    // Same calendar day deduplicates to 1 entry
    const sameDay = engine.appendPriceHistory(oneEntry, 549, '2026-12-02T15:00:00.000Z', {
      referencePriceINR: 799,
      stockStatus: 'IN_STOCK',
      merchant: 'Flipkart'
    });
    expect(sameDay.length).toBe(1);
    expect(sameDay[0].currentPriceINR).toBe(549);

    // 95 distinct calendar days -> capped at latest 90
    let hist: any[] = [];
    const baseMs = Date.UTC(2026, 7, 1); // 2026-08-01
    for (let i = 0; i < 95; i++) {
      const obs = new Date(baseMs + i * 86400_000).toISOString();
      hist = engine.appendPriceHistory(hist, 500 + (i % 5), obs);
    }
    expect(hist.length).toBe(90);
    expect(hist[0].observedAt.slice(0, 10)).toBe(new Date(baseMs + 5 * 86400_000).toISOString().slice(0, 10));
  });

  it('3) BuyerTargetingEngine enforces deterministic eligibility, matches /watch & email watchlists, and suppresses duplicate alerts', async () => {
    const targeting = BuyerTargetingEngine.getInstance();
    const eligibleSocialDeal = {
      id: 'deal_serum_116',
      title: 'Minimalist 10% Niacinamide Face Serum 30ml',
      category: 'Skincare',
      merchant: 'Nykaa',
      currentPriceINR: 549,
      referencePriceINR: 599,
      pricePerMlINR: 18.3,
      availability: 'IN_STOCK',
      affiliateVerified: true,
      socialMediaPublishersAllowed: true,
      trackingUrl: 'https://linksredirect.com/?deal=116',
      lastVerifiedAt: new Date().toISOString(),
      evidenceJson: {
        priceHistory: [
          { currentPriceINR: 599, observedAt: '2026-11-30T10:00:00.000Z' },
          { currentPriceINR: 549, observedAt: '2026-12-02T10:00:00.000Z' }
        ]
      }
    };
    const dotAndKeyDeal = {
      ...eligibleSocialDeal,
      id: 'deal_dnk_116',
      merchant: 'Dot & Key',
      brand: 'Dot & Key',
      socialMediaPublishersAllowed: true
    };

    expect(targeting.isEligibleForChannel(eligibleSocialDeal, 'telegram')).toBe(true);
    expect(targeting.isEligibleForChannel(dotAndKeyDeal, 'telegram')).toBe(false);

    // Public email watchlist subscribe + unsubscribe routes
    const app = new Hono();
    app.route('/api/v1', apiRouter);

    const subRes = await app.request('/api/v1/public/watchlists/subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        email: 'shopper@example.com',
        category: 'Skincare',
        concern: 'niacinamide',
        maxBudgetINR: 600
      })
    });
    expect(subRes.status).toBe(200);
    const subJson: any = await subRes.json();
    expect(subJson.success).toBe(true);
    expect(subJson.subscription.channel).toBe('email');
    expect(subJson.status).toBe('PENDING_CONFIRMATION');
    expect(subJson.subscription.status).toBe('PENDING_CONFIRMATION');

    // Double opt-in confirmation activates subscription
    const confirmToken = BuyerTargetingEngine.signWatchlistToken({
      action: 'confirm',
      channel: 'email',
      contact: 'shopper@example.com'
    });
    const confirmRes = await app.request(`/api/v1/public/watchlists/confirm?token=${encodeURIComponent(confirmToken)}`);
    expect(confirmRes.status).toBe(200);
    const confirmJson: any = await confirmRes.json();
    expect(confirmJson.confirmed).toBe(true);
    expect(confirmJson.subscription.status).toBe('ACTIVE');

    const ranked = targeting.rankDealsForPreference([eligibleSocialDeal], confirmJson.subscription);
    expect(ranked.length).toBe(1);
    expect(ranked[0].priceVsHistoryLabel).toContain('Below observed high (2 checks)');

    // Duplicate alert suppression
    await targeting.recordAlertSent(subJson.subscription.id, 'deal_serum_116', 'email');
    expect(await targeting.hasAlertBeenSent(subJson.subscription.id, 'deal_serum_116')).toBe(true);

    // Raw unauthenticated email unsubscribe is rejected with 400
    const rawUnsubRes = await app.request('/api/v1/public/watchlists/unsubscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'shopper@example.com' })
    });
    expect(rawUnsubRes.status).toBe(400);

    // Tampered token is rejected with 403
    const badUnsubRes = await app.request('/api/v1/public/watchlists/unsubscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: 'tampered.token' })
    });
    expect(badUnsubRes.status).toBe(403);

    // Valid signed HMAC unsubscribe token succeeds
    const unsubToken = BuyerTargetingEngine.signWatchlistToken({
      action: 'unsubscribe',
      channel: 'email',
      contact: 'shopper@example.com'
    });
    const unsubRes = await app.request('/api/v1/public/watchlists/unsubscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token: unsubToken })
    });
    expect(unsubRes.status).toBe(200);
    const reloaded = await targeting.getPreferenceById(subJson.subscription.id);
    expect(reloaded?.unsubscribedAt).toBeTruthy();
    expect(reloaded?.status).toBe('UNSUBSCRIBED');

    // Telegram /watch & /stop webhook commands
    process.env.TELEGRAM_BOT_TOKEN = '123456789:AAFakeTelegramBotTokenForTestingOnly';
    const tgFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ ok: true, result: { message_id: 1 } }), { status: 200 }));
    const tg = TelegramBotAdapter.getInstance();
    const watchRes = await tg.handleWebhookUpdate(
      { message: { chat: { id: 987654 }, text: '/watch niacinamide under 600' } },
      { fetchFn: tgFetch as any }
    );
    expect(watchRes.handled).toBe(true);
    expect(watchRes.command).toBe('/watch');
    expect(watchRes.sent).toBe(true);

    const stopRes = await tg.handleWebhookUpdate(
      { message: { chat: { id: 987654 }, text: '/stop' } },
      { fetchFn: tgFetch as any }
    );
    expect(stopRes.handled).toBe(true);
    expect(stopRes.command).toBe('/stop');
    expect(stopRes.sent).toBe(true);
  });

  it('4) MultiChannelOutbox isolates channel failures, FacebookPageAdapter handles unconfigured vs mocked live, and Instagram fixes OAuth scope + D1 token lookup', async () => {
    const outbox = MultiChannelOutbox.getInstance();
    const dispatchRes = await outbox.dispatchIsolated([
      {
        dealId: 'deal_116',
        contentId: 'cnt_116',
        channel: 'facebook',
        clickId: 'clk_fb_116',
        send: async () => {
          throw new Error('FB_TIMEOUT');
        }
      },
      {
        dealId: 'deal_116',
        contentId: 'cnt_116',
        channel: 'telegram',
        clickId: 'clk_tg_116',
        send: async () => ({ ok: true, deliveryId: 'tg_msg_999' })
      }
    ]);
    expect(dispatchRes[0].state).toBe('FAILED_RETRYABLE');
    expect(dispatchRes[1].state).toBe('SENT');
    expect(dispatchRes[1].deliveryId).toBe('tg_msg_999');

    // FacebookPageAdapter: NOT_CONFIGURED when env unset
    delete process.env.FACEBOOK_PAGE_ID;
    delete process.env.FACEBOOK_PAGE_ACCESS_TOKEN;
    const fb = FacebookPageAdapter.getInstance();
    const unconfRes = await fb.publishDealPost({ id: 'd1', title: 'Test', currentPriceINR: 500, socialMediaPublishersAllowed: true });
    expect(unconfRes.posted).toBe(false);
    expect(unconfRes.status).toBe('NOT_CONFIGURED');

    // Mocked live Facebook publish
    process.env.FACEBOOK_PAGE_ID = '1122334455';
    process.env.FACEBOOK_PAGE_ACCESS_TOKEN = 'EAAB_MOCK_PAGE_TOKEN_116';
    const fbFetch = vi.fn().mockResolvedValue(new Response(JSON.stringify({ id: '1122334455_998877' }), { status: 200 }));
    const fbOk = await fb.publishDealPost(
      { id: 'd1', title: 'boAt Rockerz 450', merchant: 'Flipkart', currentPriceINR: 1299, socialMediaPublishersAllowed: true },
      { fetchFn: fbFetch as any }
    );
    expect(fbOk.posted).toBe(true);
    expect(fbOk.status).toBe('SENT');
    expect(fbOk.postId).toBe('1122334455_998877');

    // Instagram scope typo fixed + D1 OAuth token lookup
    expect(INSTAGRAM_REQUIRED_SCOPES).toContain('instagram_business_content_publishing');
    expect(INSTAGRAM_REQUIRED_SCOPES).not.toContain('instagram_business_content_publish');

    delete process.env.INSTAGRAM_ACCESS_TOKEN;
    getDb().prepare(
      `INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
       VALUES ('instagram_oauth_token', 'INSTAGRAM_OAUTH_TOKEN', 'org_owner_primary', ?, datetime('now'))`
    ).run(JSON.stringify({ accessToken: 'IGQV_D1_TOKEN_116' }));
    expect(await InstagramBusinessAdapter.getInstance().hasConfiguredToken()).toBe(true);
  });

  it('5) LiveSystemAuditor distinguishes CONFIGURED from EXECUTED/DELIVERED without synthetic clicks and serves /owner/system-audit', async () => {
    process.env.OWNER_API_KEY = 'owner_secret_116';
    process.env.TELEGRAM_BOT_TOKEN = '123456789:AAFakeTelegramBotTokenForTestingOnly';
    process.env.TELEGRAM_CHAT_ID = '@primary_chat_handle';
    process.env.TELEGRAM_ENABLED = 'true';

    const app = new Hono();
    app.route('/api/v1', apiRouter);

    const unauth = await app.request('/api/v1/owner/system-audit');
    expect(unauth.status).toBe(401);

    const authRes = await app.request('/api/v1/owner/system-audit', {
      headers: { 'x-owner-api-key': 'owner_secret_116' }
    });
    expect(authRes.status).toBe(200);
    const report: any = await authRes.json();
    expect(report.success).toBe(true);
    expect(report.syntheticTrafficGenerated).toBe(false);
    expect(report.subsystems.telegram.stage).toBe('READY');
    expect(report.subsystems.telegram.delivered).toBe(false);
    expect(report.subsystems.amazonPaApi).toEqual({
      status: 'RETIRED',
      reason: 'CREATORS_API_GATED_10_SALES'
    });
    expect(report.realCommercialProof.verifiedHumanOutboundClicks).toBe(0);
    expect(report.realCommercialProof.verifiedHumanClicks24h).toBe(0);
    expect(report.realCommercialProof.verifiedHumanClicks7d).toBe(0);
    expect(report.realCommercialProof.telegramDispatches24h).toBe(0);
    expect(report.realCommercialProof.paidOrders24h).toBe(0);
  });

  it('6) MultiChannelOutbox INSERT OR IGNORE preserves SENT state, atomic reserve blocks double-send, and processRetryableOutbox retries FAILED_RETRYABLE', async () => {
    const outbox = MultiChannelOutbox.getInstance();
    const utcDate = '2026-12-03';
    const first = await outbox.dispatchIsolated([
      {
        dealId: 'deal_idem_1',
        contentId: 'cnt_idem_1',
        channel: 'telegram',
        clickId: 'clk_1',
        utcDate,
        send: async () => ({ ok: true, deliveryId: 'tg_msg_101' })
      }
    ]);
    expect(first[0].state).toBe('SENT');

    // Re-enqueuing same deterministic outbox ID must NOT overwrite SENT back to PENDING
    const reEnqueued = await outbox.enqueue({
      dealId: 'deal_idem_1',
      contentId: 'cnt_idem_1',
      channel: 'telegram',
      clickId: 'clk_1',
      utcDate
    });
    expect(reEnqueued.state).toBe('SENT');
    expect(reEnqueued.deliveryId).toBe('tg_msg_101');
    expect(await outbox.reserve(reEnqueued.id)).toBe(false);

    // FAILED_RETRYABLE item is retried by processRetryableOutbox
    const failedDispatch = await outbox.dispatchIsolated([
      {
        dealId: 'deal_retry_1',
        contentId: 'cnt_retry_1',
        channel: 'telegram',
        clickId: 'clk_2',
        utcDate,
        send: async () => ({ ok: false, error: 'TEMP_TIMEOUT' })
      }
    ]);
    expect(failedDispatch[0].state).toBe('FAILED_RETRYABLE');

    const retryRes = await outbox.processRetryableOutbox({
      telegram: async () => ({ ok: true, deliveryId: 'tg_msg_retry_ok' })
    }, 5);
    expect(retryRes).toEqual({ attempted: 1, sent: 1, failed: 0, recoveredStale: 0 });
  });

  it('7) FacebookPageAdapter defaults to v27.0 and fails closed when tasks lacks CREATE_CONTENT', async () => {
    process.env.FACEBOOK_PAGE_ID = '1122334455';
    process.env.FACEBOOK_PAGE_ACCESS_TOKEN = 'EAAB_MOCK_PAGE_TOKEN_116';
    delete process.env.FACEBOOK_GRAPH_API_VERSION;

    const fb = FacebookPageAdapter.getInstance();
    const emptyTasksFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: '1122334455', name: 'Test Page', tasks: [] }), { status: 200 })
    );
    const failClosed = await fb.validatePageTokenAndPermissions({ fetchFn: emptyTasksFetch as any });
    expect(failClosed.authenticated).toBe(true);
    expect(failClosed.canPublish).toBe(false);
    expect(failClosed.reason).toBe('MISSING_CREATE_CONTENT_TASK');
    expect(emptyTasksFetch.mock.calls[0][0]).toContain('/v27.0/1122334455');

    const okTasksFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ id: '1122334455', name: 'Test Page', tasks: ['CREATE_CONTENT'] }), { status: 200 })
    );
    const passRes = await fb.validatePageTokenAndPermissions({ fetchFn: okTasksFetch as any });
    expect(passRes.canPublish).toBe(true);
  });

  it('8) LiveSystemAuditor refuses ready:true from env presence alone and D1Client persists incremental deltas', async () => {
    process.env.BREVO_API_KEY = 'xkeysib-test-not-sent-yet-123456';
    process.env.FACEBOOK_PAGE_ID = '1122334455';
    process.env.FACEBOOK_PAGE_ACCESS_TOKEN = 'EAAB_MOCK_PAGE_TOKEN_116';

    const report = await LiveSystemAuditor.getInstance().runAudit();
    expect(report.subsystems.brevo.configured).toBe(true);
    expect(report.subsystems.brevo.ready).toBe(false);
    expect(report.subsystems.facebook.configured).toBe(true);
    expect(report.subsystems.facebook.ready).toBe(false);
    expect(report.subsystems.revenue.executed).toBe(false);

    // D1Client incremental delta persistence check
    const d1 = D1Client.getInstance();
    d1.startBackgroundCycle(50_000);
    d1.recordCycleUsage(100, 10);
    d1.endBackgroundCycle();
    d1.startBackgroundCycle(50_000);
    d1.recordCycleUsage(250, 25);
    d1.endBackgroundCycle();
    const usage = d1.getDailyBackgroundUsage();
    expect(usage.dailyRowsRead).toBe(350);
    expect(usage.dailyRowsWritten).toBe(35);
  });

  it('9) Remote D1 syncDailyUsageWithD1(flush) executes with isWrite=true even after persistDailyUsageLocal() ran', async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = 'cf_acct_test';
    process.env.CLOUDFLARE_D1_DATABASE_ID = 'cf_db_test';
    process.env.CLOUDFLARE_API_TOKEN = 'cf_token_test';

    D1Client.resetInstance();
    const d1 = D1Client.getInstance();
    const execSpy = vi.spyOn(d1, 'executeQuery').mockResolvedValue({ results: [], success: true, rowsAffected: 1, source: 'CLOUDFLARE_D1' } as any);

    d1.startBackgroundCycle(50_000);
    d1.recordCycleUsage(400, 20);
    d1.endBackgroundCycle(); // Calls persistDailyUsageLocal()

    await d1.syncDailyUsageWithD1('flush');
    expect(execSpy).toHaveBeenCalledTimes(1);
    const callArgs = execSpy.mock.calls[0];
    expect(callArgs[2]).toBe(true); // isWrite = true
    expect(callArgs[1]).toContain(400);
    expect(callArgs[1]).toContain(20);

    // Second flush with no new usage is a no-op because remote watermark advanced
    await d1.syncDailyUsageWithD1('flush');
    expect(execSpy).toHaveBeenCalledTimes(1);
  });

  it('10) MultiChannelOutbox processRetryableOutbox retries to stored shopper recipient and recovers stale RESERVED leases', async () => {
    const outbox = MultiChannelOutbox.getInstance();
    const utcDate = '2026-12-03';
    const shopperChatId = '777888999';

    // Failed private shopper alert preserves recipient & payload
    const res = await outbox.dispatchIsolated([
      {
        dealId: 'deal_priv_1',
        contentId: 'watch_buyer_pref_1_deal_priv_1',
        channel: 'telegram',
        clickId: 'clk_priv_1',
        recipient: shopperChatId,
        payload: { text: 'Private price drop for shopper' },
        utcDate,
        send: async () => ({ ok: false, error: 'NETWORK_GLITCH' })
      }
    ]);
    expect(res[0].state).toBe('FAILED_RETRYABLE');

    // Stale RESERVED item (> 10 min old)
    const staleEntry = await outbox.enqueue({
      dealId: 'deal_stale_1',
      contentId: 'watch_buyer_pref_2_deal_stale_1',
      channel: 'telegram',
      clickId: 'clk_stale_1',
      recipient: '555666777',
      payload: { text: 'Stale reserved alert' },
      utcDate
    });
    await outbox.reserve(staleEntry.id);
    const staleDate = new Date(Date.now() - 15 * 60 * 1000).toISOString();
    getDb().prepare(
      `UPDATE durable_events SET payload_json = json_set(payload_json, '$.reservedAt', ?, '$.updatedAt', ?) WHERE id = ?`
    ).run(staleDate, staleDate, staleEntry.id);

    const deliveredRecipients: string[] = [];
    const retrySummary = await outbox.processRetryableOutbox(
      {
        telegram: async (entry) => {
          deliveredRecipients.push(String(entry.recipient));
          return { ok: true, deliveryId: `retried_${entry.dealId}` };
        }
      },
      10
    );
    expect(retrySummary.recoveredStale).toBe(1);
    expect(retrySummary.sent).toBe(2);
    expect(deliveredRecipients).toContain(shopperChatId);
    expect(deliveredRecipients).toContain('555666777');
  });

  it('11) Production fails closed without signing secret, unsubscribed user cannot be reactivated, and subscribe enforces rate limits', async () => {
    const app = new Hono();
    app.route('/api/v1', apiRouter);

    // 11a: Missing signing secret in production returns 503
    process.env.NODE_ENV = 'production';
    delete process.env.OWNER_SESSION_SECRET;
    delete process.env.AUTH_SECRET;
    delete process.env.OWNER_API_KEY;

    const prodNoSecretRes = await app.request('/api/v1/public/watchlists/subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '198.51.100.10' },
      body: JSON.stringify({ email: 'prod-fail-closed@example.com' })
    });
    expect(prodNoSecretRes.status).toBe(503);

    // 11b: Unsubscribed user cannot be reactivated by an old confirm token
    process.env.NODE_ENV = 'test';
    process.env.AUTH_SECRET = 'test_watchlist_hmac_secret_116';
    const targeting = BuyerTargetingEngine.getInstance();
    const { confirmToken, unsubscribeToken } = await targeting.subscribeWithTokens({
      channel: 'email',
      contact: 'optout@example.com'
    });
    const unsubRes = await targeting.unsubscribeWithToken(unsubscribeToken);
    expect(unsubRes.unsubscribed).toBe(true);
    const reactivateRes = await targeting.confirmSubscription(confirmToken);
    expect(reactivateRes.confirmed).toBe(false);
    expect(reactivateRes.error).toBe('ALREADY_UNSUBSCRIBED');

    // 11c: Rate limiting blocks 6th subscribe request from same IP with 429
    for (let i = 0; i < 5; i++) {
      const okRes = await app.request('/api/v1/public/watchlists/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '203.0.113.42' },
        body: JSON.stringify({ email: `ratelimit-${i}@example.com` })
      });
      expect(okRes.status).toBe(200);
    }
    const blockedRes = await app.request('/api/v1/public/watchlists/subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-forwarded-for': '203.0.113.42' },
      body: JSON.stringify({ email: 'ratelimit-6@example.com' })
    });
    expect(blockedRes.status).toBe(429);
  });

  it('12) Eligibility fails closed without availability/priceVerifiedAt, and listActivePreferences filters ACTIVE in SQL before LIMIT', async () => {
    const targeting = BuyerTargetingEngine.getInstance();
    expect(
      targeting.isEligibleForChannel(
        { id: 'd_missing_avail', affiliateVerified: true, currentPriceINR: 500, trackingUrl: 'https://x.test', lastVerifiedAt: new Date().toISOString() },
        'email'
      )
    ).toBe(false);
    expect(
      targeting.isEligibleForChannel(
        { id: 'd_missing_ts', affiliateVerified: true, currentPriceINR: 500, availability: 'IN_STOCK', trackingUrl: 'https://x.test' },
        'email'
      )
    ).toBe(false);

    // Insert 2 pending/unsubscribed rows and 1 active row; LIMIT 1 must still return the active row
    await targeting.subscribe({ channel: 'email', contact: 'pending1@example.com' });
    await targeting.subscribe({ channel: 'email', contact: 'pending2@example.com' });
    await targeting.subscribe({ channel: 'telegram', contact: 'active_tg_1' });
    const active = await targeting.listActivePreferences(1);
    expect(active.length).toBe(1);
    expect(active[0].contact).toBe('active_tg_1');
  });

  it('13) LiveSystemAuditor does not mark websiteSeo delivered or revenue attributed from a generic Telegram click', async () => {
    process.env.PUBLIC_SITE_URL = 'https://deals.example.com';
    // Seed a generic human click in referral_click_events (from Telegram) and a checkpoint without persisted IG post ID
    getDb().prepare(
      `INSERT INTO referral_click_events (id, referral_id, click_id, organization_id, offer_id, partner_id, source, destination_url, created_at)
       VALUES ('clk_generic_1', 'ref_1', 'clk_1', 'org_owner_primary', 'deal_1', 'partner_1', 'telegram_bot', 'https://merchant.example.com/deal', datetime('now'))`
    ).run();

    const report = await LiveSystemAuditor.getInstance().runAudit({
      lastDrainSummary: { stageCheckpoints: { instagram: 'COMPLETED' } }
    });
    expect(report.realCommercialProof.verifiedHumanClicks7d).toBe(1);
    expect(report.subsystems.websiteSeo.delivered).toBe(false);
    expect(report.subsystems.revenue.attributed).toBe(false);
    expect(report.subsystems.instagram.delivered).toBe(false);
  });
});
