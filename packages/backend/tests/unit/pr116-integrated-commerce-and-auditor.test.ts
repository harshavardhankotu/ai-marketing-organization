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

    const ranked = targeting.rankDealsForPreference([eligibleSocialDeal], subJson.subscription);
    expect(ranked.length).toBe(1);
    expect(ranked[0].priceVsHistoryLabel).toContain('Below 90d high');

    // Duplicate alert suppression
    await targeting.recordAlertSent(subJson.subscription.id, 'deal_serum_116', 'email');
    expect(await targeting.hasAlertBeenSent(subJson.subscription.id, 'deal_serum_116')).toBe(true);

    const unsubRes = await app.request('/api/v1/public/watchlists/unsubscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'shopper@example.com' })
    });
    expect(unsubRes.status).toBe(200);
    const reloaded = await targeting.getPreferenceById(subJson.subscription.id);
    expect(reloaded?.unsubscribedAt).toBeTruthy();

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
  });
});
