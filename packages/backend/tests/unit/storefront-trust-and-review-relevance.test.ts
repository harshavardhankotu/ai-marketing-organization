import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_PATH = ':memory:';
});

import { getDb, closeDb } from '../../src/db/client.js';
import { YouTubeReviewEnricher } from '../../src/integrations/youtube-review-enricher.js';
import { apiRouter } from '../../src/routes/api.js';
import { Hono } from 'hono';

describe('Storefront Trust & YouTube Review Relevance', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    closeDb();
    getDb();
    YouTubeReviewEnricher.resetInstance();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it('filters out mismatched YouTube reviews and accepts matching product reviews', async () => {
    const enricher = YouTubeReviewEnricher.getInstance();
    const deal = {
      id: 'deal_minimalist_serum',
      title: 'Minimalist 10% Niacinamide Face Serum 30ml',
      brand: 'Minimalist',
      merchant: 'Nykaa',
      category: 'Skincare'
    };

    expect(
      enricher.isRelevantReview(
        { title: 'Samsung Galaxy S24 Ultra Camera Review', channelTitle: 'TechReviewer' },
        deal
      )
    ).toBe(false);

    // Same brand channel reviewing a DIFFERENT product must be rejected
    expect(
      enricher.isRelevantReview(
        { title: 'Minimalist Salicylic Acid 2% Cleanser How To Use', channelTitle: 'Minimalist' },
        deal
      )
    ).toBe(false);

    expect(
      enricher.isRelevantReview(
        { title: 'Minimalist 10% Niacinamide Serum Honest Review India', channelTitle: 'SkinScience' },
        deal
      )
    ).toBe(true);
  });

  it('D1Client load watermark preserves pre-load local reads so they are flushed to remote D1', async () => {
    process.env.CLOUDFLARE_ACCOUNT_ID = 'cf_acct_test';
    process.env.CLOUDFLARE_D1_DATABASE_ID = 'cf_db_test';
    process.env.CLOUDFLARE_API_TOKEN = 'cf_token_test';

    const { D1Client } = await import('../../src/db/d1-client.js');
    D1Client.resetInstance();
    const d1 = D1Client.getInstance();

    // Local reads occur BEFORE remote load
    d1.startBackgroundCycle(50_000);
    d1.recordCycleUsage(50, 5);
    d1.endBackgroundCycle();

    const execSpy = vi
      .spyOn(d1, 'executeQuery')
      .mockResolvedValueOnce({
        results: [{ payload_json: JSON.stringify({ dailyRowsRead: 200, dailyRowsWritten: 20 }) }],
        success: true,
        rowsAffected: 0,
        source: 'CLOUDFLARE_D1'
      } as any)
      .mockResolvedValueOnce({
        results: [],
        success: true,
        rowsAffected: 1,
        source: 'CLOUDFLARE_D1'
      } as any);

    await d1.syncDailyUsageWithD1('load');
    expect(d1.getDailyBackgroundUsage().dailyRowsRead).toBe(250);

    await d1.syncDailyUsageWithD1('flush');
    expect(execSpy).toHaveBeenCalledTimes(2);
    const flushParams = execSpy.mock.calls[1][1] as any[];
    expect(flushParams).toContain(50);
    expect(flushParams).toContain(5);
  });

  it('classifies Telegram in-app browser redirect as telegram_in_app_candidate (separate from verifiedHumanOutboundClicks) while true first-party counts as human and bots/probes stay excluded', async () => {
    const { classifyTraffic } = await import('../../src/commission/referral-tracking.js');
    const tgAndroidUa = 'Mozilla/5.0 (Linux; Android 13; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36 Telegram-Android/10.5.0';
    expect(classifyTraffic(tgAndroidUa, '1.2.3.4', {}, false)).toBe('telegram_in_app_candidate');
    expect(classifyTraffic(tgAndroidUa, '1.2.3.4', {}, true)).toBe('human');
    expect(classifyTraffic('TelegramBot (like TwitterBot)', '1.2.3.4', {}, true)).toBe('known_bot');
    expect(classifyTraffic(tgAndroidUa, '1.2.3.4', { 'x-diagnostic-probe': '1' }, true)).toBe('test');

    // Insert Telegram in-app candidate, true first-party human, bot, and diagnostic probe into referral_click_events
    getDb().prepare(
      `INSERT INTO referral_click_events (id, referral_id, click_id, organization_id, offer_id, partner_id, placement, source, medium, campaign, device_class, destination_url, created_at)
       VALUES
         ('evt_tg_cand_1', 'ref_tg_cand_1', 'clk_watch_1234', 'org_owner_primary', 'deal_1', 'part_cuelinks', 'tg_autopilot', 'telegram_autopilot', 'cpc_affiliate', 'camp_1', 'telegram_in_app_candidate', 'https://linksredirect.com/?subid=clk_watch_1234', datetime('now')),
         ('evt_human_1', 'ref_human_1', 'clk_human_1', 'org_owner_primary', 'deal_1', 'part_cuelinks', 'deal_card', 'deals_page', 'cpc_affiliate', 'camp_1', 'human', 'https://linksredirect.com/?subid=clk_human_1', datetime('now')),
         ('evt_bot_1', 'ref_bot_1', 'clk_bot_1', 'org_owner_primary', 'deal_1', 'part_cuelinks', 'tg_autopilot', 'telegram_autopilot', 'cpc_affiliate', 'camp_1', 'known_bot', 'https://example.com', datetime('now')),
         ('evt_diag_1', 'ref_diag_1', 'clk_diag_1', 'org_owner_primary', 'deal_1', 'part_cuelinks', 'tg_autopilot', 'telegram_autopilot', 'cpc_affiliate', 'camp_1', 'test', 'https://example.com', datetime('now'))`
    ).run();

    const app = new Hono();
    app.route('/api/v1', apiRouter);
    const statusRes = await app.request('/api/v1/public/revenue-funnel');
    expect(statusRes.status).toBe(200);
    const statusJson: any = await statusRes.json();
    const funnel = statusJson?.data?.funnel || statusJson?.funnel;
    expect(funnel.verifiedHumanOutboundClicks).toBe(1);
    expect(funnel.telegramInAppCandidateOutboundClicks).toBe(1);
  });

  it('defaults public deal feeds and comparison pages to Price Drop Deals when PUBLIC_SITE_NAME is unset', async () => {
    delete process.env.PUBLIC_SITE_NAME;
    const app = new Hono();
    app.route('/api/v1', apiRouter);

    const feedRes = await app.request('/api/v1/feeds/deals.xml');
    expect(feedRes.status).toBe(200);
    const feedXml = await feedRes.text();
    expect(feedXml).toContain('Price Drop Deals — Verified Commercial Deals Feed');
    expect(feedXml).not.toContain('AI Marketing Organization — Verified Commercial Deals Feed');
  });
});
