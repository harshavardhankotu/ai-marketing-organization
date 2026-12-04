import { describe, it, expect, beforeEach, vi } from 'vitest';

process.env.DATABASE_PATH = ':memory:';

import { getDb, closeDb } from '../../src/db/client.js';
import { BuyerTargetingEngine } from '../../src/commerce/buyer-targeting-engine.js';
import { TargetingAnalyticsEngine } from '../../src/commerce/targeting-analytics-engine.js';
import { AttentionLedgerAndAdDesk } from '../../src/commerce/attention-ledger-and-ad-desk.js';
import { TelegramBotAdapter } from '../../src/integrations/telegram-adapter.js';

describe('Individual Buyer Targeting — Attribution, Event Dedup, Fatigue Caps, Telegram Opt-In & Analytics', () => {
  beforeEach(() => {
    closeDb();
    const db = getDb();
    db.pragma('foreign_keys = OFF');
    BuyerTargetingEngine.resetInstance();
    TargetingAnalyticsEngine.resetInstance();
    AttentionLedgerAndAdDesk.resetInstance();
    TelegramBotAdapter.resetInstance();
  });

  it('1) reconciles canonical watchlist_email_alert / watchlist_telegram_alert attribution, sample sizes, feedback, unmet demand, and affinity boosts', async () => {
    const db = getDb();
    const targeting = BuyerTargetingEngine.getInstance();
    const analytics = TargetingAnalyticsEngine.getInstance();
    const adDesk = AttentionLedgerAndAdDesk.getInstance();

    // Verify zero-sample snapshot reports INSUFFICIENT_SAMPLE honestly (zero fabricated CTR/EPC)
    const emptySnap = await analytics.getSnapshot({ windowDays: 30 });
    expect(emptySnap.funnel.alertCtrStatus).toBe('INSUFFICIENT_SAMPLE');
    expect(emptySnap.funnel.epcStatus).toBe('INSUFFICIENT_SAMPLE');
    expect(emptySnap.lift.liftStatus).toBe('INSUFFICIENT_SAMPLE');

    // Seed 2 live in-stock skincare deals and 0 laptop deals (triggers UNDERSERVED_DEMAND for laptops)
    db.prepare(
      `INSERT INTO public_deals (
        id, slug, title, brand, merchant, category, sector_code, product_url, current_price_inr,
        availability, verification_status
      ) VALUES
        ('deal_skin_1', 'minimalist-spf50-50ml', 'Minimalist SPF 50 Sunscreen 50ml', 'Minimalist', 'Nykaa', 'Skincare', 'HEALTH_BEAUTY', 'https://example.com/s1', 399, 'IN_STOCK', 'VERIFIED'),
        ('deal_skin_2', 'derma-co-hyaluronic-50ml', 'Derma Co Hyaluronic Sunscreen 50ml', 'Derma Co', 'Nykaa', 'Skincare', 'HEALTH_BEAUTY', 'https://example.com/s2', 449, 'IN_STOCK', 'VERIFIED')`
    ).run();

    // Register 4 watchlists: 1 confirmed skincare email, 1 pending email, 1 active Telegram laptop buyer, 1 paused Telegram buyer
    const skinSub = await targeting.subscribeWithTokens({
      channel: 'email',
      contact: 'shopper1@example.in',
      category: 'Skincare',
      concern: 'sunscreen',
      maxBudgetINR: 500
    });
    const confirmed = await targeting.confirmSubscription(skinSub.confirmToken);
    expect(confirmed.confirmed).toBe(true);

    await targeting.subscribeWithTokens({
      channel: 'email',
      contact: 'pending@example.in',
      category: 'Skincare',
      maxBudgetINR: 600
    });

    await targeting.subscribe({
      channel: 'telegram',
      contact: '99887766',
      category: 'Laptops',
      concern: 'coding laptop',
      maxBudgetINR: 45000
    });

    await targeting.subscribe({
      channel: 'telegram',
      contact: '55443322',
      category: 'Electronics',
      maxBudgetINR: 2000
    });
    await targeting.pauseSubscription('telegram', '55443322');

    await targeting.recordAlertFeedback({
      channel: 'telegram',
      contact: '99887766',
      dealId: 'deal_skin_2',
      category: 'Skincare',
      vote: 'more_like_this'
    });

    await adDesk.completePendingJoinRequestWithSegment({
      chatId: '-100123',
      userId: '112233',
      segment: 'skincare'
    });

    // Record 1 dispatched targeted skincare alert with canonical placement_id = watchlist_email_alert
    expect(BuyerTargetingEngine.getAlertPlacementId('email')).toBe('watchlist_email_alert');
    expect(BuyerTargetingEngine.getAlertPlacementId('telegram')).toBe('watchlist_telegram_alert');

    await targeting.recordAlertSent(skinSub.pref.id, 'deal_skin_1', 'email', {
      clickId: 'clk_watch_test_1',
      placementId: 'watchlist_email_alert',
      category: 'Skincare',
      concern: 'sunscreen',
      maxBudgetINR: 500,
      matchScore: 95,
      priceINR: 399,
      triggerEventKey: 'price_drop_12pct_399',
      triggerReason: '12% below 30d median'
    });

    // Insert 1 verified targeted click (with watchlist_email_alert placement) + 2 broadcast clicks + 1 approved commission record
    db.prepare(
      `INSERT INTO referral_click_events (
        id, referral_id, click_id, organization_id, offer_id, partner_id, source, placement, device_class, destination_url, created_at
      ) VALUES
        ('rce_1', 'ref_clk_watch_test_1', 'clk_watch_test_1', 'org_owner_primary', 'deal_skin_1', 'part_cuelinks', 'watchlist_email_alert', 'watchlist_email_alert', 'human', 'https://example.com/s1', datetime('now')),
        ('rce_2', 'ref_clk_broad_1', 'clk_broad_1', 'org_owner_primary', 'deal_skin_1', 'part_cuelinks', 'telegram', 'channel_post', 'human', 'https://example.com/s1', datetime('now')),
        ('rce_3', 'ref_clk_broad_2', 'clk_broad_2', 'org_owner_primary', 'deal_skin_2', 'part_cuelinks', 'web', 'deals_grid', 'human', 'https://example.com/s2', datetime('now'))`
    ).run();

    db.prepare(
      `INSERT INTO commission_records (
        id, referral_id, partner_id, organization_id, external_transaction_id,
        external_status, expected_commission_inr, verified_commission_inr, received_commission_inr,
        verification_source, evidence_json, status, created_at
      ) VALUES
        ('comm_1', 'ref_clk_watch_test_1', 'part_cuelinks', 'org_owner_primary', 'tx_100',
         'approved', 45, 45, 0,
         'CUELINKS_API', '{"subids":["clk_watch_test_1"]}', 'COMMISSION_APPROVED', datetime('now'))`
    ).run();

    const snap = await analytics.getSnapshot({ windowDays: 30 });

    expect(snap.funnel.totalSubscriptions).toBe(4);
    expect(snap.funnel.activeSubscriptions).toBe(2);
    expect(snap.funnel.pausedSubscriptions).toBe(1);
    expect(snap.funnel.pendingConfirmation).toBe(1);
    expect(snap.funnel.alertsDispatched).toBe(1);
    expect(snap.funnel.verifiedAlertClicks).toBe(1);
    expect(snap.funnel.alertCtrPct).toBe(100);
    expect(snap.funnel.alertCtrStatus).toBe('OBSERVED');
    expect(snap.funnel.attributedConversions).toBe(1);
    expect(snap.funnel.approvedCommissionINR).toBe(45);
    expect(snap.funnel.epcINR).toBe(45);
    expect(snap.funnel.epcStatus).toBe('OBSERVED');
    expect(snap.funnel.feedback.moreLikeThis).toBe(1);

    expect(snap.lift.targetedAlerts.clicks).toBe(1);
    expect(snap.lift.broadcastChannels.clicks).toBe(2);
    expect(snap.lift.clickShareTargetedPct).toBeCloseTo(33.33, 1);

    const skincareSeg = snap.segments.find((s) => s.segmentKey === 'skincare');
    const laptopSeg = snap.segments.find((s) => s.segmentKey === 'laptops');
    expect(skincareSeg?.coverageStatus).toBe('HEALTHY');
    expect(skincareSeg?.ctrStatus).toBe('OBSERVED');
    expect(skincareSeg?.telegramQuizJoins).toBe(1);
    expect(skincareSeg?.affinityBoostPoints).toBeGreaterThan(0);
    expect(laptopSeg?.coverageStatus).toBe('UNDERSERVED_DEMAND');
    expect(laptopSeg?.ctrStatus).toBe('INSUFFICIENT_SAMPLE');
    expect(laptopSeg?.matchingLiveDeals).toBe(0);

    expect(snap.unmetDemand.some((u) => u.category.toLowerCase() === 'laptops' && u.matchingLiveDeals === 0)).toBe(true);

    const boosts = snap.affinityBoostsByCategory;
    expect(boosts.skincare).toBeGreaterThan(0);
    const rankedWithBoost = targeting.rankDealsForPreference(
      [
        { id: 'd_a', title: 'Generic Product A', category: 'Home', currentPriceINR: 399 },
        { id: 'd_b', title: 'Skincare Product B', category: 'Skincare', currentPriceINR: 399 }
      ],
      { maxBudgetINR: 500 },
      undefined,
      boosts
    );
    expect(rankedWithBoost[0]?.deal.id).toBe('d_b');
    expect(rankedWithBoost[0]?.reasons.some((r) => r.includes('observed CTR/conv affinity'))).toBe(true);
  });

  it('2) enforces event-based re-alert deduplication (initial match, >=8% drop below 30d median, and OOS->IN_STOCK restock) with plain-English matchSummary', async () => {
    const targeting = BuyerTargetingEngine.getInstance();
    const pref = await targeting.subscribe({
      channel: 'telegram',
      contact: '777000111',
      category: 'Skincare',
      maxBudgetINR: 500
    });

    const nowIso = new Date().toISOString();
    const initialDeal = {
      id: 'deal_spf_50',
      title: 'Minimalist SPF 50 Sunscreen',
      category: 'Skincare',
      currentPriceINR: 490,
      availability: 'IN_STOCK',
      evidenceJson: {
        priceHistory: [
          { currentPriceINR: 500, observedAt: nowIso },
          { currentPriceINR: 495, observedAt: nowIso },
          { currentPriceINR: 500, observedAt: nowIso }
        ]
      }
    };

    const initialRank = targeting.rankDealsForPreference([initialDeal], pref)[0];
    expect(initialRank.triggerEventKey).toBe('initial_match');
    expect(initialRank.matchSummary).toContain('Matches Skincare');
    expect(initialRank.matchSummary).toContain('Under ₹500');

    // First send succeeds; second check for same initial_match is deduplicated
    expect(await targeting.hasAlertBeenSent(pref.id, initialDeal.id, initialRank.triggerEventKey)).toBe(false);
    await targeting.recordAlertSent(pref.id, initialDeal.id, 'telegram', {
      triggerEventKey: initialRank.triggerEventKey,
      triggerReason: initialRank.triggerReason
    });
    expect(await targeting.hasAlertBeenSent(pref.id, initialDeal.id, initialRank.triggerEventKey)).toBe(true);

    // Same deal drops 20% below 30d median (₹500 -> ₹400) -> gets new triggerEventKey and is allowed to re-alert
    const droppedDeal = {
      ...initialDeal,
      currentPriceINR: 400
    };
    const droppedRank = targeting.rankDealsForPreference([droppedDeal], pref)[0];
    expect(droppedRank.pctBelow30dMedian).toBe(20);
    expect(droppedRank.triggerEventKey).toBe('price_drop_20pct_400');
    expect(droppedRank.matchSummary).toContain('20% below 30d median');
    expect(await targeting.hasAlertBeenSent(pref.id, droppedDeal.id, droppedRank.triggerEventKey)).toBe(false);

    // Same deal transitions OUT_OF_STOCK -> IN_STOCK -> gets restock triggerEventKey and is allowed to re-alert
    const restockedDeal = {
      ...initialDeal,
      previousAvailability: 'OUT_OF_STOCK',
      availability: 'IN_STOCK',
      updatedAt: '2026-12-04T09:00:00.000Z'
    };
    const restockRank = targeting.rankDealsForPreference([restockedDeal], pref)[0];
    expect(restockRank.triggerEventKey).toBe('restock_2026-12-04');
    expect(restockRank.triggerReason).toBe('Back in stock');
    expect(restockRank.matchSummary).toContain('Back in stock');
    expect(await targeting.hasAlertBeenSent(pref.id, restockedDeal.id, restockRank.triggerEventKey)).toBe(false);
  });

  it('3) enforces per-buyer fatigue caps (max 1/day, max 2/week) and IST quiet hours (22:00–08:00 IST)', async () => {
    const targeting = BuyerTargetingEngine.getInstance();
    const pref = await targeting.subscribe({
      channel: 'telegram',
      contact: '888111222',
      category: 'Electronics',
      maxBudgetINR: 3000
    });

    // 17:30 UTC = 23:00 IST -> inside quiet hours (22:00-08:00 IST)
    const quietTime = new Date('2026-12-04T17:30:00.000Z');
    const quietCheck = await targeting.canDispatchAlertToBuyer(pref.id, { now: quietTime });
    expect(quietCheck.allowed).toBe(false);
    expect(quietCheck.reason).toBe('QUIET_HOURS_IST');

    // 06:30 UTC = 12:00 IST -> daytime allowed
    const dayTime = new Date('2026-12-04T06:30:00.000Z');
    const firstCheck = await targeting.canDispatchAlertToBuyer(pref.id, { now: dayTime });
    expect(firstCheck.allowed).toBe(true);

    // Record 1 alert sent 2 hours earlier -> blocks 2nd alert same day (DAILY_FATIGUE_CAP)
    await targeting.recordAlertSent(pref.id, 'deal_1', 'telegram', {
      triggerEventKey: 'initial_match',
      sentAt: '2026-12-04T04:30:00.000Z'
    });
    const dailyCapCheck = await targeting.canDispatchAlertToBuyer(pref.id, { now: dayTime });
    expect(dailyCapCheck.allowed).toBe(false);
    expect(dailyCapCheck.reason).toBe('DAILY_FATIGUE_CAP');

    // Record a 2nd alert 3 days earlier, then evaluate 2 days after the first -> 0 in last 24h, 2 in last 7d -> WEEKLY_FATIGUE_CAP
    await targeting.recordAlertSent(pref.id, 'deal_2', 'telegram', {
      triggerEventKey: 'initial_match',
      sentAt: '2026-12-02T06:00:00.000Z'
    });
    const twoDaysLater = new Date('2026-12-06T06:30:00.000Z');
    const weeklyCapCheck = await targeting.canDispatchAlertToBuyer(pref.id, { now: twoDaysLater });
    expect(weeklyCapCheck.allowed).toBe(false);
    expect(weeklyCapCheck.reason).toBe('WEEKLY_FATIGUE_CAP');
    expect(weeklyCapCheck.sentLast24h).toBe(0);
    expect(weeklyCapCheck.sentLast7d).toBe(2);
  });

  it('4) handles consent-safe 1-tap Telegram deep-link (/start w_<cat>_<budget>), join-quiz voluntary button, /mywatchlist, /pause, /unwatch, and alert feedback buttons', async () => {
    process.env.TELEGRAM_BOT_TOKEN = 'test_bot_token_123';
    process.env.TELEGRAM_ENABLED = 'true';

    const tg = TelegramBotAdapter.getInstance();
    const targeting = BuyerTargetingEngine.getInstance();
    const sentCalls: Array<{ url: string; body: any }> = [];
    const mockFetch = vi.fn(async (url: any, init?: any) => {
      sentCalls.push({
        url: String(url),
        body: init?.body ? JSON.parse(String(init.body)) : null
      });
      return new Response(JSON.stringify({ ok: true, result: { message_id: 42 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    }) as any;

    // Validate deep-link payload sanitizer rejects malformed or >64 char payloads
    expect(TelegramBotAdapter.parseWatchlistDeepLink('w_skincare_500')).toEqual({
      valid: true,
      category: 'skincare',
      maxBudgetINR: 500,
      rawPayload: 'w_skincare_500'
    });
    expect(TelegramBotAdapter.parseWatchlistDeepLink('w_' + 'a'.repeat(70)).valid).toBe(false);
    expect(TelegramBotAdapter.parseWatchlistDeepLink('w_bad$chars_500').valid).toBe(false);

    // 4a. /start w_skincare_500 sends preview + explicit "Confirm Personal Alerts" button and DOES NOT subscribe yet
    const previewRes = await tg.handleWebhookUpdate(
      {
        update_id: 9001,
        message: { chat: { id: 600123 }, text: '/start w_skincare_500' }
      },
      { fetchFn: mockFetch, siteUrl: 'https://example.in' }
    );
    expect(previewRes.command).toBe('/start_deeplink_preview');
    expect(previewRes.sent).toBe(true);
    const prefBeforeConfirm = await targeting.getPreferenceById(
      BuyerTargetingEngine.buildPreferenceId('telegram', '600123')
    );
    expect(prefBeforeConfirm).toBeNull();
    const previewMsg = sentCalls.find((c) => c.url.endsWith('/sendMessage'));
    expect(JSON.stringify(previewMsg?.body?.reply_markup)).toContain('confirm_watch:skincare:500');

    // 4b. Explicit click on confirm_watch:skincare:500 activates watchlist
    const confirmRes = await tg.handleWebhookUpdate(
      {
        update_id: 9002,
        callback_query: {
          id: 'cb_1',
          from: { id: 600123 },
          message: { chat: { id: 600123 } },
          data: 'confirm_watch:skincare:500'
        }
      },
      { fetchFn: mockFetch }
    );
    expect(confirmRes.command).toBe('confirm_watch');
    const prefAfterConfirm = await targeting.getPreferenceById(
      BuyerTargetingEngine.buildPreferenceId('telegram', '600123')
    );
    expect(prefAfterConfirm?.status).toBe('ACTIVE');
    expect(prefAfterConfirm?.category).toBe('skincare');
    expect(prefAfterConfirm?.maxBudgetINR).toBe(500);

    // 4c. /mywatchlist & /pause & /unwatch commands work cleanly
    const myRes = await tg.handleWebhookUpdate(
      { update_id: 9003, message: { chat: { id: 600123 }, text: '/mywatchlist' } },
      { fetchFn: mockFetch }
    );
    expect(myRes.command).toBe('/mywatchlist');
    expect(myRes.sent).toBe(true);

    const pauseRes = await tg.handleWebhookUpdate(
      { update_id: 9004, message: { chat: { id: 600123 }, text: '/pause' } },
      { fetchFn: mockFetch }
    );
    expect(pauseRes.command).toBe('/pause');
    const pausedPref = await targeting.getPreferenceById(
      BuyerTargetingEngine.buildPreferenceId('telegram', '600123')
    );
    expect(pausedPref?.status).toBe('PAUSED');
    expect((await targeting.listActivePreferences(10)).some((p) => p.id === pausedPref?.id)).toBe(false);

    // 4d. Alert feedback button "Not relevant" mutes the deal from future ranking
    const fbRes = await tg.handleWebhookUpdate(
      {
        update_id: 9005,
        callback_query: {
          id: 'cb_fb_1',
          from: { id: 600123 },
          message: { chat: { id: 600123 } },
          data: 'alert_fb:n:deal_muted_99:skincare'
        }
      },
      { fetchFn: mockFetch }
    );
    expect(fbRes.command).toBe('alert_feedback');
    const prefWithMute = await targeting.getPreferenceById(
      BuyerTargetingEngine.buildPreferenceId('telegram', '600123')
    );
    expect(prefWithMute?.mutedDealIds).toContain('deal_muted_99');
    const rankedMuted = targeting.rankDealsForPreference(
      [{ id: 'deal_muted_99', title: 'Muted Deal', category: 'Skincare', currentPriceINR: 300 }],
      prefWithMute!
    );
    expect(rankedMuted.length).toBe(0);

    // 4e. Join quiz callback NEVER auto-subscribes the user; only offers voluntary 1-tap opt-in button
    sentCalls.length = 0;
    const quizRes = await tg.handleWebhookUpdate(
      {
        update_id: 9006,
        callback_query: {
          id: 'cb_quiz_1',
          from: { id: 700999 },
          message: { chat: { id: 700999 } },
          data: 'quiz_join:laptops:-100999'
        }
      },
      { fetchFn: mockFetch }
    );
    expect(quizRes.command).toBe('quiz_join');
    const quizUserPref = await targeting.getPreferenceById(
      BuyerTargetingEngine.buildPreferenceId('telegram', '700999')
    );
    expect(quizUserPref).toBeNull();
    const quizPrompt = sentCalls.find((c) => c.url.endsWith('/sendMessage'));
    expect(JSON.stringify(quizPrompt?.body?.reply_markup)).toContain('confirm_watch:laptops:0');

    // 4f. /unwatch cleanly unsubscribes user
    const unwatchRes = await tg.handleWebhookUpdate(
      { update_id: 9007, message: { chat: { id: 600123 }, text: '/unwatch' } },
      { fetchFn: mockFetch }
    );
    expect(unwatchRes.command).toBe('/unwatch');
    const unsubPref = await targeting.getPreferenceById(
      BuyerTargetingEngine.buildPreferenceId('telegram', '600123')
    );
    expect(unsubPref?.status).toBe('UNSUBSCRIBED');
  });
});
