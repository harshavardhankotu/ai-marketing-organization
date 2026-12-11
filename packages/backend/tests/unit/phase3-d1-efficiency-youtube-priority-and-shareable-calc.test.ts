import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { getDb } from '../../src/db/client.js';
import { D1Client } from '../../src/db/d1-client.js';
import { app } from '../../src/index.js';
import {
  DAILY_MARKET_DEMAND_RESEARCH_BUDGET_MS,
  DAILY_MARKET_DEMAND_RESEARCH_MIN_START_BUDGET_MS,
  AFFILIATE_RECON_PARTIAL_COOLDOWN_MS,
  AFFILIATE_RECON_CONTINUATION_COOLDOWN_MS,
  RESEARCH_RETRY_MIN_COOLDOWN_MS
} from '../../src/automation/automation-registry-engine.js';
import { CuelinksSyncManager } from '../../src/commission/cuelinks-sync-manager.js';
import {
  YouTubeReviewEnricher,
  isLowPayoutApparelItem,
  classifyYouTubePriorityTier
} from '../../src/integrations/youtube-review-enricher.js';
import { clearCampaignComparisonCache } from '../../src/commission/campaign-comparison-page.js';
import { clearSectorHubCache } from '../../src/commission/sector-hub-page.js';
import { OwnerAuthService } from '../../src/auth/owner-auth.js';

function seedPhase3Fixtures() {
  const db = getDb();
  const campaigns = [
    {
      id: '5507',
      name: 'HDFC Swiggy Credit Card CPL',
      domain: 'applyonline.hdfc.bank.in',
      status: 'ACTIVE',
      payout_model: 'CPL',
      payout_rate: '1800',
      cookie_days: 30,
      category: 'BFSI Credit Cards'
    },
    {
      id: '4615',
      name: 'Axis Bank Credit Card CPL',
      domain: 'web.axis.bank.in',
      status: 'ACTIVE',
      payout_model: 'CPL',
      payout_rate: '1500',
      cookie_days: 30,
      category: 'BFSI Credit Cards'
    },
    {
      id: '3011',
      name: 'MakeMyTrip Flights & Hotels',
      domain: 'makemytrip.com',
      status: 'ACTIVE',
      payout_model: 'CPS',
      payout_rate: '3%',
      cookie_days: 7,
      category: 'Travel Flights'
    },
    {
      id: '3013',
      name: 'Air India Direct Bookings',
      domain: 'airindia.com',
      status: 'ACTIVE',
      payout_model: 'CPS',
      payout_rate: '2%',
      cookie_days: 7,
      category: 'Travel Flights'
    },
    {
      id: '4012',
      name: 'Vijay Sales Electronics',
      domain: 'vijaysales.com',
      status: 'ACTIVE',
      payout_model: 'CPS',
      payout_rate: '3%',
      cookie_days: 15,
      category: 'Electronics & Appliances'
    },
    {
      id: '9995',
      name: 'Minimalist Skincare Vitamin C',
      domain: 'beminimalist.co',
      status: 'ACTIVE',
      payout_model: 'CPS',
      payout_rate: '8%',
      cookie_days: 7,
      category: 'Skincare'
    }
  ];

  const stmt = db.prepare(`
    INSERT INTO cuelinks_campaigns (
      campaign_id, name, merchant_domain, status, payout_model, payout_rate, cookie_days, category, updated_at
    )
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(campaign_id) DO UPDATE SET
      name = excluded.name,
      merchant_domain = excluded.merchant_domain,
      status = excluded.status,
      payout_model = excluded.payout_model,
      payout_rate = excluded.payout_rate,
      cookie_days = excluded.cookie_days,
      category = excluded.category,
      updated_at = datetime('now')
  `);
  for (const c of campaigns) {
    stmt.run(c.id, c.name, c.domain, c.status, c.payout_model, c.payout_rate, c.cookie_days, c.category);
  }
}

describe('Phase 3: 24-Hour D1 Stability, High-Payout YouTube/Tavily Routing, Shareable Calculators & Per-Page Funnel', () => {
  beforeEach(() => {
    clearCampaignComparisonCache();
    clearSectorHubCache();
    seedPhase3Fixtures();
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('1. Enforces bounded D1 cron caps (<= 3,000 rows/cycle, 150k daily soft cap) & aligned >= 25s research deadline without 90s re-trigger loops', () => {
    expect(D1Client.PER_CYCLE_READ_BUDGET_CAP).toBe(50_000);
    expect(D1Client.CRON_SINGLE_CYCLE_READ_CAP).toBeLessThanOrEqual(3_000);
    expect(D1Client.DAILY_TARGET_READ_SOFT_CAP).toBeLessThanOrEqual(150_000);

    expect(DAILY_MARKET_DEMAND_RESEARCH_BUDGET_MS).toBeGreaterThanOrEqual(25_000);
    expect(DAILY_MARKET_DEMAND_RESEARCH_MIN_START_BUDGET_MS).toBeGreaterThanOrEqual(15_000);
    expect(AFFILIATE_RECON_CONTINUATION_COOLDOWN_MS).toBeGreaterThanOrEqual(10 * 60 * 1000);
    expect(AFFILIATE_RECON_PARTIAL_COOLDOWN_MS).toBeGreaterThanOrEqual(30 * 60 * 1000);
    expect(RESEARCH_RETRY_MIN_COOLDOWN_MS).toBeGreaterThanOrEqual(30 * 60 * 1000);
  });

  it('2. Protects verified ACTIVE campaigns & classified categories during partial syncs while deactivating explicit paused or excluded skincare campaigns', async () => {
    const db = getDb();
    const mgr = CuelinksSyncManager.getInstance() as any;

    // Partial sync returns ambiguous status & missing category for verified ACTIVE HDFC card:
    // Must NEVER mark INACTIVE or overwrite classified 'BFSI Credit Cards' back to 'General'
    await mgr.persistCampaignsD1(
      'org_owner_primary',
      'biz_platform_aro',
      [
        {
          id: '5507',
          name: 'HDFC Swiggy Credit Card CPL',
          domain: 'applyonline.hdfc.bank.in',
          status: 'paused',
          payout_type: '',
          payout: '',
          categories: []
        }
      ],
      { isPartialSync: true, skipWorkflowRow: true }
    );

    const hdfcAfterPartial = db
      .prepare(`SELECT status, category, payout_model FROM cuelinks_campaigns WHERE campaign_id = '5507'`)
      .get() as any;
    expect(hdfcAfterPartial.status).toBe('ACTIVE');
    expect(hdfcAfterPartial.category).toBe('BFSI Credit Cards');
    expect(hdfcAfterPartial.payout_model).toBe('CPL');

    // Complete authoritative sync explicitly reporting 'paused' + excluded skincare merchant must deactivate
    await mgr.persistCampaignsD1(
      'org_owner_primary',
      'biz_platform_aro',
      [
        {
          id: '4615',
          name: 'Axis Bank Credit Card CPL',
          domain: 'web.axis.bank.in',
          status: 'paused',
          payout_type: 'CPL',
          payout: '1500',
          categories: ['BFSI Credit Cards']
        },
        {
          id: '9995',
          name: 'Minimalist Skincare Vitamin C',
          domain: 'beminimalist.co',
          status: 'active',
          payout_type: 'CPS',
          payout: '8%',
          categories: ['Skincare']
        }
      ],
      { isPartialSync: false, skipWorkflowRow: true }
    );

    const axisAfterPause = db
      .prepare(`SELECT status FROM cuelinks_campaigns WHERE campaign_id = '4615'`)
      .get() as any;
    const skincareAfterSync = db
      .prepare(`SELECT status FROM cuelinks_campaigns WHERE campaign_id = '9995'`)
      .get() as any;
    expect(axisAfterPause.status).toBe('INACTIVE');
    expect(skincareAfterSync.status).toBe('INACTIVE');
  });

  it('3. Routes 100% of YouTube live lookups strictly to Tier 1 BFSI -> Tier 2 Travel -> Tier 3 High-Ticket Electronics/Home and blocks apparel quota burn', async () => {
    const poloApparel = {
      title: 'Apex Flatknit Black Grey Full Sleeve Boxy Polo T-Shirt',
      brand: 'Apex',
      category: 'Fashion Apparel'
    };
    expect(isLowPayoutApparelItem(poloApparel)).toBe(true);
    expect(classifyYouTubePriorityTier(poloApparel)).toBe(0);

    const enricher = YouTubeReviewEnricher.getInstance();
    const targets = await enricher.buildHighPayoutYouTubeTargets([
      {
        campaign_id: '7777',
        name: 'Apex Flatknit Black Grey Full Sleeve Boxy Polo T-Shirt',
        merchant_domain: 'apexfashion.in',
        category: 'Apparel'
      },
      {
        campaign_id: '4012',
        name: 'Vijay Sales Electronics',
        merchant_domain: 'vijaysales.com',
        category: 'Electronics'
      },
      {
        campaign_id: '3011',
        name: 'MakeMyTrip Flights & Hotels',
        merchant_domain: 'makemytrip.com',
        category: 'Travel'
      },
      {
        campaign_id: '5507',
        name: 'HDFC Swiggy Credit Card CPL',
        merchant_domain: 'applyonline.hdfc.bank.in',
        category: 'BFSI Credit Cards'
      },
      {
        campaign_id: '9995',
        name: 'Minimalist Skincare Vitamin C',
        merchant_domain: 'beminimalist.co',
        category: 'Skincare'
      }
    ]);

    expect(targets.length).toBeGreaterThanOrEqual(3);
    // Zero apparel or excluded skincare items in YouTube lookup targets
    expect(targets.some((t) => /polo|t-shirt|minimalist|skincare/i.test(t.title))).toBe(false);
    // Strict tier order: Tier 1 (BFSI) before Tier 2 (Travel) before Tier 3 (Electronics/Home)
    expect(targets[0].priorityTier).toBe(1);
    const tierOrder = targets.map((t) => t.priorityTier);
    const sortedOrder = [...tierOrder].sort((a, b) => a - b);
    expect(tierOrder).toEqual(sortedOrder);

    // Public deal listing enrichment defaults to cacheOnly and never triggers live YouTube HTTP fetch for apparel
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const prevYtKey = process.env.YOUTUBE_API_KEY;
    process.env.YOUTUBE_API_KEY = 'test_yt_key_phase3';
    try {
      const resDeals = await enricher.enrichDeals([
        {
          id: 'deal_polo_1',
          title: 'Apex Flatknit Black Grey Full Sleeve Boxy Polo T-Shirt',
          brand: 'Apex',
          category: 'Apparel'
        }
      ]);
      expect(resDeals.length).toBe(1);
      // Even with cacheOnly: false explicitly passed, low-payout apparel must NOT burn live YouTube API quota
      await enricher.resolveReviewsForDeal(
        {
          title: 'Apex Flatknit Black Grey Full Sleeve Boxy Polo T-Shirt',
          brand: 'Apex',
          category: 'Apparel'
        },
        1,
        { cacheOnly: false }
      );
      expect(fetchSpy).not.toHaveBeenCalled();
    } finally {
      if (prevYtKey === undefined) delete process.env.YOUTUBE_API_KEY;
      else process.env.YOUTUBE_API_KEY = prevYtKey;
    }
  });

  it('4. Renders URL-synced shareable calculators, Copy Shareable Link buttons, deterministic OG SVG cards (with 410 on excluded skincare), and valid RSS 2.0 feed', async () => {
    // Comparison page HTML
    const cmpRes = await app.request('/compare/hdfc-swiggy-vs-axis-credit-card');
    expect(cmpRes.status).toBe(200);
    const cmpHtml = await cmpRes.text();
    expect(cmpHtml).toContain('Copy Shareable Calculation Link');
    expect(cmpHtml).toContain('cmp-copy-share-btn');
    expect(cmpHtml).toContain("qs.has('s1')");
    expect(cmpHtml).toContain("qs.has('s3')");
    expect(cmpHtml).toContain("qs.has('rate')");
    expect(cmpHtml).toContain('window.history.replaceState');
    expect(cmpHtml).toContain('/og/compare/hdfc-swiggy-vs-axis-credit-card.svg');
    expect(cmpHtml).toContain('type="application/rss+xml"');
    expect(cmpHtml).toContain('/feeds/comparisons.xml');

    // Sector hub calculator HTML (entertainment-cards)
    const secRes = await app.request('/deals/sector/entertainment-cards');
    expect(secRes.status).toBe(200);
    const secHtml = await secRes.text();
    expect(secHtml).toContain('Copy Shareable Calculation Link');
    expect(secHtml).toContain('est-copy-share-btn');
    expect(secHtml).toContain("['s1', 's2', 's3']");
    expect(secHtml).toContain('window.history.replaceState');
    expect(secHtml).toContain('/og/sector/entertainment-cards.svg');
    expect(secHtml).toContain('/feeds/comparisons.xml');

    // Deterministic OG SVG for comparison page
    const ogCmpRes = await app.request('/og/compare/hdfc-swiggy-vs-axis-credit-card.svg');
    expect(ogCmpRes.status).toBe(200);
    expect(ogCmpRes.headers.get('content-type')).toContain('image/svg+xml');
    expect(ogCmpRes.headers.get('x-content-type-options')).toBe('nosniff');
    expect(ogCmpRes.headers.get('content-security-policy')).toContain("default-src 'none'");
    const ogCmpSvg = await ogCmpRes.text();
    expect(ogCmpSvg).toContain('<svg');
    expect(ogCmpSvg).toContain('viewBox="0 0 1200 630"');

    // Deterministic OG SVG for sector hub
    const ogSecRes = await app.request('/og/sector/travel.svg');
    expect(ogSecRes.status).toBe(200);
    expect(ogSecRes.headers.get('content-type')).toContain('image/svg+xml');
    const ogSecSvg = await ogSecRes.text();
    expect(ogSecSvg).toContain('<svg');
    expect(ogSecSvg).toContain('Travel');

    // Excluded skincare/health slugs MUST fail closed with 410 on OG SVG routes
    const ogBlockedCmp = await app.request('/og/compare/minimalist-skincare-serum.svg');
    expect(ogBlockedCmp.status).toBe(410);
    const ogBlockedSec = await app.request('/og/sector/skincare-supplements.svg');
    expect(ogBlockedSec.status).toBe(410);

    // Automatic RSS 2.0 XML feed
    const rssRes = await app.request('/feeds/comparisons.xml');
    expect(rssRes.status).toBe(200);
    expect(rssRes.headers.get('content-type')).toContain('application/rss+xml');
    const rssXml = await rssRes.text();
    expect(rssXml).toContain('<rss version="2.0"');
    expect(rssXml).toContain('/compare/hdfc-swiggy-vs-axis-credit-card');
    expect(rssXml).toContain('/deals/sector/entertainment-cards');
    expect(rssXml.toLowerCase()).not.toContain('minimalist');
    expect(rssXml.toLowerCase()).not.toContain('skincare');
  });

  it('5. Tracks real human visits & calculator uses while strictly excluding bots/probes, and aggregates per-page funnel in authenticated GET /api/v1/owner/page-funnel', async () => {
    const db = getDb();
    db.prepare(
      `DELETE FROM durable_events WHERE event_type IN ('PAGE_FUNNEL_VISIT', 'PAGE_FUNNEL_CALCULATOR_USE', 'CAMPAIGN_OUTBOUND_CLICK')`
    ).run();

    // Unauthenticated access to owner funnel MUST be rejected
    const unauthRes = await app.request('/api/v1/owner/page-funnel');
    expect(unauthRes.status).toBe(401);

    // Bot & diagnostic traffic to public funnel-event MUST be ignored
    const botFunnelRes = await app.request('/api/v1/public/funnel-event', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'curl/8.5.0'
      },
      body: JSON.stringify({
        pagePath: '/compare/hdfc-swiggy-vs-axis-credit-card',
        eventType: 'CALCULATOR_USE'
      })
    });
    expect(botFunnelRes.status).toBe(200);
    const botJson = (await botFunnelRes.json()) as any;
    expect(botJson.recorded).toBe(false);

    // Invalid pagePath MUST fail closed with 400
    const badPathRes = await app.request('/api/v1/public/funnel-event', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/128.0.0.0'
      },
      body: JSON.stringify({
        pagePath: '/admin/secret',
        eventType: 'CALCULATOR_USE'
      })
    });
    expect(badPathRes.status).toBe(400);

    // Genuine human browser visit + calculator use + outbound click
    const humanUa = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/129.0.0.0 Safari/537.36';
    const visitRes = await app.request('/compare/hdfc-swiggy-vs-axis-credit-card', {
      headers: { 'User-Agent': humanUa, 'X-Forwarded-For': '203.0.113.42' }
    });
    expect(visitRes.status).toBe(200);

    // Also send a bot visit (must NOT be counted)
    await app.request('/compare/hdfc-swiggy-vs-axis-credit-card', {
      headers: { 'User-Agent': 'Googlebot/2.1 (+http://www.google.com/bot.html)' }
    });

    const calcRes = await app.request('/api/v1/public/funnel-event', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': humanUa,
        'X-Forwarded-For': '203.0.113.42'
      },
      body: JSON.stringify({
        pagePath: '/compare/hdfc-swiggy-vs-axis-credit-card',
        eventType: 'CALCULATOR_USE'
      })
    });
    expect(calcRes.status).toBe(200);
    const calcJson = (await calcRes.json()) as any;
    expect(calcJson.recorded).toBe(true);

    // Record one real human outbound click attributed to that comparison page
    db.prepare(
      `INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
       VALUES (?, 'CAMPAIGN_OUTBOUND_CLICK', 'org_owner_primary', ?, datetime('now'))`
    ).run(
      'evt_cclk_phase3_test_1',
      JSON.stringify({
        campaignId: '5507',
        merchantName: 'HDFC Swiggy Credit Card CPL',
        sourcePagePath: '/compare/hdfc-swiggy-vs-axis-credit-card',
        subId: 'compare_hdfc-swiggy-vs-axis-credit-card'
      })
    );

    // Wait a brief tick for fire-and-forget visit write
    await new Promise((r) => setTimeout(r, 30));

    // Authenticated owner session request
    const session = OwnerAuthService.getInstance().createSession();
    const ownerRes = await app.request('/api/v1/owner/page-funnel?windowDays=30', {
      headers: { Cookie: `owner_session=${session.token}` }
    });
    expect(ownerRes.status).toBe(200);
    const ownerJson = (await ownerRes.json()) as any;
    expect(ownerJson.success).toBe(true);
    expect(ownerJson.summary.botTrafficExcluded).toBe(true);

    const cmpRow = ownerJson.pages.find((p: any) => p.pagePath === '/compare/hdfc-swiggy-vs-axis-credit-card');
    expect(cmpRow).toBeTruthy();
    expect(cmpRow.verifiedHumanVisits).toBe(1);
    expect(cmpRow.calculatorUses).toBe(1);
    expect(cmpRow.trackedGoClicks).toBe(1);
    expect(cmpRow.visitToClickRatePct).toBe(100);
  });
});
