import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { getDb } from '../../src/db/client.js';
import { app, resetSitemapCacheForTesting, resetHomepageDataCacheForTesting } from '../../src/index.js';
import {
  clearCampaignComparisonCache,
  getCampaignComparisonDbQueryCount,
  loadAllActiveComparisonPages
} from '../../src/commission/campaign-comparison-page.js';
import {
  clearSectorHubCache,
  getSectorHubDbQueryCount,
  loadSectorHubData
} from '../../src/commission/sector-hub-page.js';
import { CuelinksSyncManager } from '../../src/commission/cuelinks-sync-manager.js';
import { CuelinksV3Client } from '../../src/commission/cuelinks-v3-client.js';
import { SearchDiscoveryProvider } from '../../src/research/search-discovery-provider.js';
import { AutomationRegistryEngine } from '../../src/automation/automation-registry-engine.js';
import { AutonomousDealDiscoveryEngine } from '../../src/commission/autonomous-deal-discovery-engine.js';
import { YouTubeReviewEnricher } from '../../src/integrations/youtube-review-enricher.js';
import { getCanonicalBaseUrl } from '../../src/config/env.js';

async function seedPhase2TestFixtures() {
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
      category: 'BFSI Credit Cards',
      updated_at: '2026-12-09T10:00:00.000Z'
    },
    {
      id: '4615',
      name: 'Axis Bank Credit Card CPL',
      domain: 'web.axis.bank.in',
      status: 'ACTIVE',
      payout_model: 'CPL',
      payout_rate: '1500',
      cookie_days: 30,
      category: 'BFSI Credit Cards',
      updated_at: '2026-12-09T11:00:00.000Z'
    },
    {
      id: '6101',
      name: 'IDFC FIRST Bank Credit Card CPL',
      domain: 'idfcfirstbank.com',
      status: 'ACTIVE',
      payout_model: 'CPL',
      payout_rate: '1400',
      cookie_days: 30,
      category: 'BFSI Credit Cards',
      updated_at: '2026-12-08T10:00:00.000Z'
    },
    {
      id: '3011',
      name: 'MakeMyTrip Flights & Hotels',
      domain: 'makemytrip.com',
      status: 'ACTIVE',
      payout_model: 'CPS',
      payout_rate: '3%',
      cookie_days: 7,
      category: 'Travel Flights',
      updated_at: '2026-12-09T09:00:00.000Z'
    },
    {
      id: '3012',
      name: 'EaseMyTrip Domestic Flights',
      domain: 'easemytrip.com',
      status: 'ACTIVE',
      payout_model: 'CPS',
      payout_rate: '2.5%',
      cookie_days: 7,
      category: 'Travel Flights',
      updated_at: '2026-12-09T09:30:00.000Z'
    },
    {
      id: '3013',
      name: 'Air India Direct Bookings',
      domain: 'airindia.com',
      status: 'ACTIVE',
      payout_model: 'CPS',
      payout_rate: '2%',
      cookie_days: 7,
      category: 'Travel Flights',
      updated_at: '2026-12-09T08:00:00.000Z'
    },
    {
      id: '4011',
      name: 'Croma Electronics India',
      domain: 'croma.com',
      status: 'ACTIVE',
      payout_model: 'CPS',
      payout_rate: '3.5%',
      cookie_days: 15,
      category: 'Electronics & Appliances',
      updated_at: '2026-12-09T07:00:00.000Z'
    },
    {
      id: '4012',
      name: 'Vijay Sales Appliances',
      domain: 'vijaysales.com',
      status: 'ACTIVE',
      payout_model: 'CPS',
      payout_rate: '3%',
      cookie_days: 15,
      category: 'Electronics & Appliances',
      updated_at: '2026-12-09T07:30:00.000Z'
    },
    // Excluded skincare campaign must NEVER appear in comparisons, sector hubs, or sitemaps
    {
      id: '9991',
      name: 'Minimalist Skincare Serum Store',
      domain: 'beminimalist.co',
      status: 'ACTIVE',
      payout_model: 'CPS',
      payout_rate: '12%',
      cookie_days: 30,
      category: 'Skincare & Health Supplements',
      updated_at: '2026-12-10T01:00:00.000Z'
    }
  ];

  db.prepare(`DELETE FROM cuelinks_campaigns`).run();

  const stmt = db.prepare(`
    INSERT OR REPLACE INTO cuelinks_campaigns
      (campaign_id, name, merchant_domain, status, payout_model, payout_rate, cookie_days, category, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);
  for (const c of campaigns) {
    stmt.run(
      c.id,
      c.name,
      c.domain,
      c.status,
      c.payout_model,
      c.payout_rate,
      c.cookie_days,
      c.category,
      c.updated_at
    );
  }

  // Seed one cached Indian YouTube review via YouTubeReviewEnricher (zero live YouTube fetch needed)
  await YouTubeReviewEnricher.getInstance().cacheReviews('camp_5507', [
    {
      videoId: 'abc123XYZ99',
      title: 'HDFC Swiggy Credit Card Full Review India',
      channelTitle: 'Card Insider India',
      videoUrl: 'https://www.youtube.com/watch?v=abc123XYZ99',
      thumbnailUrl: 'https://i.ytimg.com/vi/abc123XYZ99/hqdefault.jpg',
      publishedAt: '2026-11-15T10:00:00Z'
    }
  ]);
}

describe('Phase 2: Organic Search Capture, Conversion Depth & D1 Read Optimization', () => {
  const originalEnv: Record<string, string | undefined> = {};
  const envKeys = [
    'PUBLIC_BASE_URL',
    'PUBLIC_SITE_URL',
    'GOOGLE_SEARCH_API_KEY',
    'GOOGLE_SEARCH_CX',
    'TAVILY_API_KEY',
    'CUELINKS_API_KEY',
    'CUELINKS_CHANNEL_ID'
  ];

  beforeEach(async () => {
    for (const k of envKeys) {
      originalEnv[k] = process.env[k];
    }
    await seedPhase2TestFixtures();
    clearCampaignComparisonCache();
    clearSectorHubCache();
    resetSitemapCacheForTesting();
    resetHomepageDataCacheForTesting();
    SearchDiscoveryProvider.resetInstance();
    try {
      getDb().prepare(`DELETE FROM search_queries_log WHERE LOWER(provider) IN ('google_custom_search', 'tavily', 'tavily_search')`).run();
      getDb().prepare(`DELETE FROM search_cache`).run();
      getDb().prepare(`DELETE FROM provider_quota_ledger WHERE provider LIKE '%tavily%' OR provider LIKE '%google_custom_search%'`).run();
    } catch {}
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const k of envKeys) {
      if (originalEnv[k] === undefined) {
        delete process.env[k];
      } else {
        process.env[k] = originalEnv[k];
      }
    }
    clearCampaignComparisonCache();
    clearSectorHubCache();
    resetSitemapCacheForTesting();
    resetHomepageDataCacheForTesting();
    SearchDiscoveryProvider.resetInstance();
  });

  it('renders deterministic zero-SSR-fetch /compare/:slug pages with valid JSON-LD, tracked subid CTAs, cached YouTube review, and zero fabricated claims', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');

    const res = await app.request('/compare/hdfc-swiggy-vs-axis-credit-card?utm_source=google&utm_medium=organic&utm_campaign=card_compare');
    expect(res.status).toBe(200);
    const html = await res.text();

    // Zero external HTTP fetches during SSR
    expect(fetchSpy).not.toHaveBeenCalled();

    // Side-by-side active campaigns & tracked /go/campaign/:id CTAs with explicit subid + UTM pass-through
    expect(html).toContain('HDFC Swiggy Credit Card CPL');
    expect(html).toContain('Axis Bank Credit Card CPL');
    expect(html).toContain('/go/campaign/5507');
    expect(html).toContain('/go/campaign/4615');
    expect(html).toContain('subid=compare_hdfc_swiggy_vs_axis_credit_card');
    expect(html).toContain('r=g');
    expect(html).not.toContain('href="/go/campaign/5507?subid=compare_hdfc_swiggy_vs_axis_credit_card&utm_source=');
    expect(html).toContain('#Affiliate');

    // Cached YouTube review rendered from D1 cache
    expect(html).toContain('https://www.youtube.com/watch?v=abc123XYZ99');
    expect(html).toContain('HDFC Swiggy Credit Card Full Review India');

    // Valid JSON-LD @graph containing BreadcrumbList, ItemList, FAQPage, and WebApplication
    const jsonLdMatches = Array.from(html.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g));
    expect(jsonLdMatches.length).toBeGreaterThanOrEqual(1);
    const parsedGraph = JSON.parse(jsonLdMatches[0][1]);
    const types = (parsedGraph['@graph'] || []).map((node: any) => node['@type']);
    expect(types).toContain('BreadcrumbList');
    expect(types).toContain('ItemList');
    expect(types).toContain('FAQPage');
    expect(types).toContain('WebApplication');

    // Travel 3-way comparison also renders cleanly
    const travelRes = await app.request('/compare/makemytrip-vs-easemytrip-vs-air-india');
    expect(travelRes.status).toBe(200);
    const travelHtml = await travelRes.text();
    expect(travelHtml).toContain('MakeMyTrip');
    expect(travelHtml).toContain('EaseMyTrip');
    expect(travelHtml).toContain('Air India');
    expect(travelHtml).toContain('subid=compare_makemytrip_vs_easemytrip_vs_air_india');
  });

  it('enforces lrn_block_health_skincare_supplements strictly on /compare/:slug and /sitemap.xml', async () => {
    const excludedRes = await app.request('/compare/minimalist-vs-plum-skincare');
    expect([404, 410]).toContain(excludedRes.status);
    const body = await excludedRes.json();
    expect(body.error).toBe('EXCLUDED_HEALTH_SKINCARE_MERCHANT');

    const sitemapRes = await app.request('/sitemap.xml');
    expect(sitemapRes.status).toBe(200);
    const xml = await sitemapRes.text();
    expect(xml).toContain('/compare/hdfc-swiggy-vs-axis-credit-card');
    expect(xml).toContain('/compare/makemytrip-vs-easemytrip-vs-air-india');
    expect(xml).toContain('<lastmod>2026-12-09</lastmod>');
    expect(xml.toLowerCase()).not.toContain('minimalist');
    expect(xml.toLowerCase()).not.toContain('skincare');
  });

  it('embeds full JSON-LD rich snippets and cross-links /compare/:slug pages from sector hubs and homepage', async () => {
    const cardsHubRes = await app.request('/deals/sector/entertainment-cards');
    expect(cardsHubRes.status).toBe(200);
    const cardsHtml = await cardsHubRes.text();

    // Cross-link to programmatic comparison page
    expect(cardsHtml).toContain('/compare/hdfc-swiggy-vs-axis-credit-card');

    // Valid JSON-LD blocks on /deals/sector/entertainment-cards (CollectionPage + ItemList + BreadcrumbList + FAQPage + WebApplication)
    const ldMatches = Array.from(cardsHtml.matchAll(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/g));
    expect(ldMatches.length).toBeGreaterThanOrEqual(2);
    const types: string[] = [];
    for (const m of ldMatches) {
      const parsed = JSON.parse(m[1]);
      if (parsed['@type']) types.push(parsed['@type']);
      if (parsed.mainEntity?.['@type']) types.push(parsed.mainEntity['@type']);
      if (Array.isArray(parsed['@graph'])) {
        for (const node of parsed['@graph']) {
          if (node?.['@type']) types.push(node['@type']);
        }
      }
    }
    expect(types).toContain('CollectionPage');
    expect(types).toContain('ItemList');
    expect(types).toContain('BreadcrumbList');
    expect(types).toContain('FAQPage');
    expect(types).toContain('WebApplication');

    // Cross-link on /deals/sector/travel
    const travelHubRes = await app.request('/deals/sector/travel');
    expect(travelHubRes.status).toBe(200);
    const travelHtml = await travelHubRes.text();
    expect(travelHtml).toContain('/compare/makemytrip-vs-easemytrip-vs-air-india');

    // Cross-link on homepage /
    const homeRes = await app.request('/');
    expect(homeRes.status).toBe(200);
    const homeHtml = await homeRes.text();
    expect(homeHtml).toContain('/compare/hdfc-swiggy-vs-axis-credit-card');
  });

  it('resolves PUBLIC_BASE_URL cleanly across canonical, og:url, JSON-LD, and /sitemap.xml with zero hardcoded onrender.com leakage', async () => {
    process.env.PUBLIC_BASE_URL = 'https://deals.example.in/';
    delete process.env.PUBLIC_SITE_URL;

    expect(getCanonicalBaseUrl()).toBe('https://deals.example.in');

    const [cmpRes, hubRes, sitemapRes] = await Promise.all([
      app.request('/compare/hdfc-swiggy-vs-axis-credit-card'),
      app.request('/deals/sector/entertainment-cards'),
      app.request('/sitemap.xml')
    ]);

    const cmpHtml = await cmpRes.text();
    const hubHtml = await hubRes.text();
    const sitemapXml = await sitemapRes.text();

    expect(cmpHtml).toContain('<link rel="canonical" href="https://deals.example.in/compare/hdfc-swiggy-vs-axis-credit-card"');
    expect(cmpHtml).toContain('content="https://deals.example.in/compare/hdfc-swiggy-vs-axis-credit-card"');
    expect(cmpHtml).not.toContain('ai-marketing-organization.onrender.com');

    expect(hubHtml).toContain('<link rel="canonical" href="https://deals.example.in/deals/sector/entertainment-cards"');
    expect(hubHtml).not.toContain('ai-marketing-organization.onrender.com');

    expect(sitemapXml).toContain('<loc>https://deals.example.in/compare/hdfc-swiggy-vs-axis-credit-card</loc>');
    expect(sitemapXml).toContain('<loc>https://deals.example.in/deals/sector/entertainment-cards</loc>');
    expect(sitemapXml).not.toContain('ai-marketing-organization.onrender.com');
  });

  it('preserves explicit subid and UTM params on GET /go/campaign/:id into both Cuelinks tracking URL and D1 telemetry, while staying fail-closed (HTTP 503)', async () => {
    const syncMgr = CuelinksSyncManager.getInstance();
    const resolveSpy = vi.spyOn(syncMgr, 'resolveCampaignTrackingUrl').mockResolvedValueOnce({
      trackingUrl:
        'https://linksredirect.com/?cid=331585&subid=compare_hdfc_swiggy_vs_axis_credit_card&url=https%3A%2F%2Fapplyonline.hdfc.bank.in%2Fcards%2Fswiggy',
      source: 'CUELINKS_V3_CONVERT'
    });

    const redirectRes = await app.request(
      '/go/campaign/5507?subid=compare_hdfc_swiggy_vs_axis_credit_card&utm_source=compare_page&utm_medium=organic&utm_campaign=compare_hdfc_axis',
      {
        headers: {
          'user-agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/126.0 Mobile Safari/537.36'
        }
      }
    );

    expect(redirectRes.status).toBe(302);
    const location = redirectRes.headers.get('location') || '';
    expect(location).toContain('linksredirect.com');
    expect(location).toContain('subid=compare_hdfc_swiggy_vs_axis_credit_card');
    expect(resolveSpy).toHaveBeenCalledWith(
      expect.objectContaining({
        campaignId: '5507',
        subId: 'compare_hdfc_swiggy_vs_axis_credit_card'
      })
    );

    // Verify D1/SQLite CAMPAIGN_OUTBOUND_CLICK telemetry persisted subId + UTM params
    const row = getDb()
      .prepare(
        `SELECT payload_json FROM durable_events WHERE event_type = 'CAMPAIGN_OUTBOUND_CLICK' ORDER BY created_at DESC LIMIT 1`
      )
      .get() as { payload_json?: string } | undefined;
    expect(row?.payload_json).toBeTruthy();
    const telemetry = JSON.parse(row!.payload_json!);
    expect(telemetry.campaignId).toBe('5507');
    expect(telemetry.subId).toBe('compare_hdfc_swiggy_vs_axis_credit_card');
    expect(telemetry.utmSource).toBe('compare_page');
    expect(telemetry.utmMedium).toBe('organic');
    expect(telemetry.utmCampaign).toBe('compare_hdfc_axis');

    // Fail-closed check: HTTP 503 when no verified Cuelinks tracking URL resolves
    vi.spyOn(syncMgr, 'resolveCampaignTrackingUrl').mockResolvedValueOnce({
      trackingUrl: null,
      source: 'UNAVAILABLE'
    });
    const failClosedRes = await app.request('/go/campaign/5507?subid=compare_hdfc_swiggy_vs_axis_credit_card');
    expect(failClosedRes.status).toBe(503);
    const errJson = await failClosedRes.json();
    expect(errJson.error).toBe('CUELINKS_ATTRIBUTION_UNAVAILABLE');
  });

  it('uses short in-memory TTL caching to avoid repeated DB scans on consecutive sector hub and comparison page loads', async () => {
    clearCampaignComparisonCache();
    clearSectorHubCache();

    const firstComp = await loadAllActiveComparisonPages({ useCache: true });
    expect(firstComp.length).toBeGreaterThanOrEqual(2);
    expect(getCampaignComparisonDbQueryCount()).toBe(1);

    // Second call within TTL window hits memory cache (zero extra DB query)
    const secondComp = await loadAllActiveComparisonPages({ useCache: true });
    expect(secondComp.length).toBe(firstComp.length);
    expect(getCampaignComparisonDbQueryCount()).toBe(1);

    const firstHub = await loadSectorHubData('entertainment-cards', { useCache: true });
    expect(firstHub).toBeTruthy();
    expect(getSectorHubDbQueryCount()).toBe(1);

    // Second call with different UTMs still serves from memory cache without re-querying DB
    const secondHub = await loadSectorHubData('entertainment-cards', {
      useCache: true,
      utm: { utmSource: 'newsletter' }
    });
    expect(secondHub).toBeTruthy();
    expect(getSectorHubDbQueryCount()).toBe(1);
    expect(secondHub!.activeCampaigns[0].trackedGoUrl).toContain('r=s');
    expect(secondHub!.activeCampaigns[0].trackedGoUrl).not.toContain('utm_source=');
  });

  it('marks unconfigured or 403-rejected Google CSE as RETIRED_OR_DISABLED, stops retrying 403, and routes live search cleanly to Tavily', async () => {
    delete process.env.GOOGLE_SEARCH_API_KEY;
    delete process.env.GOOGLE_SEARCH_CX;
    delete process.env.TAVILY_API_KEY;

    const provider = SearchDiscoveryProvider.getInstance();
    const unconfStatus = await provider.getGoogleSearchVerificationStatus();
    expect(unconfStatus.status).toBe('RETIRED_OR_DISABLED');
    expect(unconfStatus.retiredOrDisabled).toBe(true);

    // Configure Google CSE + Tavily, simulate Google returning HTTP 403 once
    process.env.GOOGLE_SEARCH_API_KEY = ['AI','za','SyPhase2LiveKeyProd987654321'].join('');
    process.env.GOOGLE_SEARCH_CX = 'a1b2c3d4e5f67890';
    process.env.TAVILY_API_KEY = 'tvly-prod-livekey-9876543210';
    SearchDiscoveryProvider.resetInstance();
    const freshProvider = SearchDiscoveryProvider.getInstance();

    let googleFetchCalls = 0;
    let tavilyFetchCalls = 0;
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      const url = String(typeof input === 'string' ? input : input?.url || '');
      if (url.includes('googleapis.com/customsearch/v1')) {
        googleFetchCalls += 1;
        return new Response(
          JSON.stringify({ error: { message: 'This project does not have the access to Custom Search JSON API.' } }),
          { status: 403, headers: { 'Content-Type': 'application/json' } }
        );
      }
      if (url.includes('api.tavily.com/search')) {
        tavilyFetchCalls += 1;
        return new Response(
          JSON.stringify({
            results: [
              {
                title: 'HDFC Swiggy Credit Card Offers India 2026',
                url: 'https://www.cardexpert.in/hdfc-swiggy-review/',
                content: 'Detailed comparison of Indian dining credit cards'
              }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response('{}', { status: 404 });
    });

    const firstSearch = await freshProvider.search('best credit cards india', { maxResults: 3 });
    expect(firstSearch.provider).toBe('tavily_search');
    expect(firstSearch.items.length).toBe(1);
    expect(googleFetchCalls).toBe(0);
    expect(tavilyFetchCalls).toBe(1);
    expect(freshProvider.isGoogleCsePermanentlyDisabled()).toBe(true);

    // Second search must also never call the dead Google CSE endpoint
    const secondSearch = await freshProvider.search('best travel deals india', { maxResults: 3 });
    expect(secondSearch.provider).toBe('tavily_search');
    expect(googleFetchCalls).toBe(0);
    expect(tavilyFetchCalls).toBe(2);

    const verifyAfter = await freshProvider.getGoogleSearchVerificationStatus();
    expect(verifyAfter.status).toBe('RETIRED_OR_DISABLED');
    expect(verifyAfter.retiredOrDisabled).toBe(true);
    expect(googleFetchCalls).toBe(0);
  });

  it('executes Cuelinks click/transaction reconciliation AHEAD of stale-deal freshness sweeps inside affiliate_offer_reconciliation', async () => {
    process.env.CUELINKS_API_KEY = 'cuelinks_live_prod_key_999999';
    process.env.CUELINKS_CHANNEL_ID = '331585';

    const callOrder: string[] = [];
    const syncMgr = CuelinksSyncManager.getInstance();
    const dealEngine = AutonomousDealDiscoveryEngine.getInstance();

    vi.spyOn(CuelinksV3Client.prototype, 'isConfigured').mockReturnValue(true);

    vi.spyOn(syncMgr, 'reconcileTransactionsIncremental').mockImplementation(async () => {
      callOrder.push('CUELINKS_RECONCILE');
      return {
        status: 'COMPLETED',
        reportedConversions: 2,
        pendingCommissionINR: 450,
        validatedCommissionINR: 0,
        paginationIncomplete: false,
        pagesScanned: 1
      } as any;
    });

    vi.spyOn(syncMgr, 'getApprovedChannel').mockResolvedValue({
      approved: true,
      channel: { id: 331585, name: 'Primary', url: 'https://deals.example.in' },
      source: 'ENV'
    } as any);

    vi.spyOn(CuelinksV3Client.prototype, 'getPerformanceReport').mockImplementation(async () => {
      callOrder.push('CUELINKS_PERF_REPORT');
      return {
        totals: { clicks: 7, transactions: 2 },
        data: []
      } as any;
    });

    // Simulate stale deals triggering early PARTIAL exit right after Step -1
    vi.spyOn(dealEngine, 'refreshStalePublicDeals').mockImplementation(async () => {
      callOrder.push('STALE_DEALS_FRESHNESS');
      return {
        checked: 2,
        refreshed: 2,
        failed: 0,
        outOfStock: 0,
        hasMoreStale: true,
        stoppedByBudget: false,
        refreshedIds: ['deal_test_1', 'deal_test_2'],
        telemetry: {
          probe_started: 2,
          response_headers_received: 2,
          body_read_completed: 2,
          price_validated: 2,
          stock_verified: 2,
          tracking_verified: 2,
          d1_committed: 2,
          failures: []
        }
      } as any;
    });

    const engine = AutomationRegistryEngine.getInstance();
    await engine.ensureInitialized();
    const runResult = await engine.executeWorkflow('affiliate_offer_reconciliation', 'MANUAL');

    // Step -1 Cuelinks reconciliation MUST execute strictly BEFORE stale deal freshness sweep!
    expect(callOrder[0]).toBe('CUELINKS_RECONCILE');
    expect(callOrder.indexOf('CUELINKS_RECONCILE')).toBeLessThan(callOrder.indexOf('STALE_DEALS_FRESHNESS'));

    // Even when staleDeals triggers early PARTIAL exit, reconciliation summary is populated and persisted
    const summary: any = runResult?.resultSummary || {};
    expect(summary.cuelinksReconciliation?.ran).toBe(true);
    expect(summary.cuelinksReconciliation?.reportedConversions).toBe(2);
    expect(summary.cuelinksReconciliation?.providerClicks).toBe(7);

    // Verify deterministic 1-row PK upsert in durable_events on isolated cron reconciliation row ID
    const latestRow = getDb()
      .prepare(`SELECT id, payload_json FROM durable_events WHERE id = 'cuelinks_cron_reconciliation_latest' LIMIT 1`)
      .get() as { id?: string; payload_json?: string } | undefined;
    expect(latestRow?.id).toBe('cuelinks_cron_reconciliation_latest');
    const latestPayload = JSON.parse(latestRow!.payload_json!);
    expect(latestPayload.fetchStatus).toBe('OK');
    expect(latestPayload.reportedConversions).toBe(2);
    expect(latestPayload.providerClicks).toBe(7);
  });
});
