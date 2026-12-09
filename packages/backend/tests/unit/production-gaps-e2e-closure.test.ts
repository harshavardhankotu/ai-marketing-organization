import fs from 'fs';
import path from 'path';
import { describe, it, expect, beforeAll, beforeEach, afterEach, vi } from 'vitest';
import { getDb, resetDbForTesting } from '../../src/db/client.js';
import { seedDatabase } from '../../src/db/seed.js';
import { CuelinksSyncManager } from '../../src/commission/cuelinks-sync-manager.js';
import { CuelinksV3Client } from '../../src/commission/cuelinks-v3-client.js';
import { YouTubeReviewEnricher } from '../../src/integrations/youtube-review-enricher.js';
import { SearchDiscoveryProvider } from '../../src/research/search-discovery-provider.js';
import {
  applyD1Migrations,
  getD1SchemaDiagnostics,
  resetBaseline0050VerifiedForTesting
} from '../../src/db/d1-migrations/index.js';
import { loadSectorHubData, renderSectorHubHtml } from '../../src/commission/sector-hub-page.js';
import app from '../../src/index.js';

describe('Production Gaps End-to-End Closure (4 Verified Gaps)', () => {
  const savedEnv = { ...process.env };

  beforeAll(async () => {
    process.env.NODE_ENV = 'test';
    process.env.OWNER_API_KEY = 'test-owner-secret-key-prod-gaps';
    resetDbForTesting();
    await seedDatabase();
  });

  beforeEach(() => {
    vi.restoreAllMocks();
    YouTubeReviewEnricher.resetInstance();
    SearchDiscoveryProvider.resetInstance();
    resetBaseline0050VerifiedForTesting();
    process.env.OWNER_API_KEY = 'test-owner-secret-key-prod-gaps';
    const db = getDb();
    try { db.prepare('DELETE FROM cuelinks_campaigns').run(); } catch {}
    try { db.prepare(`DELETE FROM workflows WHERE id = 'wf_cuelinks_campaign_cursor'`).run(); } catch {}
    try { db.prepare(`DELETE FROM durable_events WHERE id = 'youtube_review_engine_latest' OR event_type = 'YOUTUBE_REVIEW_CACHED'`).run(); } catch {}
    try { db.prepare(`DELETE FROM search_queries_log`).run(); } catch {}
    try { db.prepare(`DELETE FROM search_cache`).run(); } catch {}
    try { db.prepare(`DELETE FROM provider_quota_ledger WHERE provider = 'google_custom_search'`).run(); } catch {}
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const key of ['YOUTUBE_API_KEY', 'GOOGLE_API_KEY', 'TAVILY_API_KEY', 'GOOGLE_SEARCH_API_KEY', 'GOOGLE_SEARCH_CX', 'CUELINKS_API_KEY']) {
      if (savedEnv[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = savedEnv[key];
      }
    }
  });

  // -------------------------------------------------------------------------
  // GAP 1: Cuelinks Multi-Page Cursor Continuation & High-Payout Ingestion
  // -------------------------------------------------------------------------
  describe('1. Cuelinks Chunked Continuation & High-Payout Ingestion', () => {
    it('advances cursor across approved -> open pages, prioritizes high-payout BFSI/Travel/Quick-Commerce, excludes health/skincare, and exposes state in /owner/platform-intelligence', async () => {
      const syncMgr = CuelinksSyncManager.getInstance();
      const client = CuelinksV3Client.getInstance();
      vi.spyOn(client, 'isConfigured').mockReturnValue(true);

      const page1Approved = Array.from({ length: 10 }, (_, idx) => ({
        id: 5000 + idx,
        name: idx === 0 ? 'Axis Bank Credit Card CPL' : idx === 1 ? 'HDFC Swiggy Credit Card' : idx === 2 ? 'Swiss Beauty Skincare Store' : `Generic Merchant ${idx}`,
        domain: idx === 0 ? 'axisbank.com' : idx === 1 ? 'hdfcbank.com' : idx === 2 ? 'swissbeauty.in' : `generic${idx}.in`,
        url: idx === 0 ? 'https://www.axisbank.com/cards' : idx === 1 ? 'https://www.hdfcbank.com/swiggy-card' : idx === 2 ? 'https://swissbeauty.in' : `https://generic${idx}.in`,
        payout_type: idx <= 1 ? 'CPL' : 'CPS',
        payout: idx === 0 ? '₹750' : idx === 1 ? '₹650' : '3%',
        categories: idx === 2 ? ['Health & Beauty'] : ['Finance'],
        cookie_duration: 30
      }));

      const page2Approved = [
        {
          id: 6001,
          name: 'MakeMyTrip Hotels & Flights',
          domain: 'makemytrip.com',
          url: 'https://www.makemytrip.com',
          payout_type: 'CPA',
          payout: '₹260',
          categories: ['Travel'],
          cookie_duration: 30
        },
        {
          id: 6002,
          name: 'Blinkit Quick Commerce',
          domain: 'blinkit.com',
          url: 'https://blinkit.com',
          payout_type: 'CPI',
          payout: '₹120',
          categories: ['Groceries'],
          cookie_duration: 15
        }
      ];

      const page1Open = [
        {
          id: 7001,
          name: 'IDFC First Bank Credit Card',
          domain: 'idfcfirstbank.com',
          url: 'https://www.idfcfirstbank.com',
          payout_type: 'CPL',
          payout: '₹800',
          categories: ['Finance'],
          cookie_duration: 30
        },
        {
          id: 7002,
          name: 'Air India Flights',
          domain: 'airindia.com',
          url: 'https://www.airindia.com',
          payout_type: 'CPS',
          payout: '4%',
          categories: ['Travel'],
          cookie_duration: 30
        },
        {
          id: 7003,
          name: 'EaseMyTrip Travel',
          domain: 'easemytrip.com',
          url: 'https://www.easemytrip.com',
          payout_type: 'CPA',
          payout: '₹220',
          categories: ['Travel'],
          cookie_duration: 30
        },
        {
          id: 7004,
          name: 'Zepto Instant Delivery',
          domain: 'zeptonow.com',
          url: 'https://www.zeptonow.com',
          payout_type: 'CPI',
          payout: '₹110',
          categories: ['Groceries'],
          cookie_duration: 15
        }
      ];

      const searchSpy = vi.spyOn(client, 'searchCampaigns').mockImplementation(async (opts: any) => {
        if (opts.access_status === 'approved' && opts.page === 1) {
          return { campaigns: page1Approved as any, total: 1527, total_pages: 2 };
        }
        if (opts.access_status === 'approved' && opts.page === 2) {
          return { campaigns: page2Approved as any, total: 1527, total_pages: 2 };
        }
        if (opts.access_status === 'open' && opts.page === 1) {
          return { campaigns: page1Open as any, total: 4, total_pages: 1 };
        }
        return { campaigns: [], total: 0, total_pages: 0 };
      });

      // Tick 1: scan 1 page (approved page 1 -> hasMore = true, nextPage = 2)
      const tick1 = await syncMgr.syncCampaignsChunkedContinuation('org_owner_primary', 'biz_platform_aro', {
        maxPagesPerTick: 1,
        perPage: 10,
        maxPersistPerTick: 25
      });

      expect(tick1.pagesScanned).toBe(1);
      expect(tick1.hasMore).toBe(true);
      expect(tick1.cursor.accessPhase).toBe('approved');
      expect(tick1.cursor.nextPage).toBe(2);
      expect(tick1.campaignsDiscovered).toBeGreaterThanOrEqual(1527);
      expect(tick1.campaignsIngested).toBeGreaterThanOrEqual(2);

      // Tick 2: resume from approved page 2 -> transitions to open page 1 -> completes open
      const tick2 = await syncMgr.syncCampaignsChunkedContinuation('org_owner_primary', 'biz_platform_aro', {
        maxPagesPerTick: 4,
        perPage: 10,
        maxPersistPerTick: 40
      });

      expect(tick2.hasMore).toBe(false);
      expect(searchSpy).toHaveBeenCalledWith(expect.objectContaining({ access_status: 'approved', page: 2 }));
      expect(searchSpy).toHaveBeenCalledWith(expect.objectContaining({ access_status: 'open', page: 1 }));

      // Verify high-payout campaigns persisted & Swiss Beauty excluded
      const persisted = getDb()
        .prepare(`SELECT campaign_id, name, merchant_domain FROM cuelinks_campaigns WHERE UPPER(status) = 'ACTIVE'`)
        .all() as Array<{ campaign_id: string; name: string; merchant_domain: string }>;
      const names = persisted.map((p) => p.name);
      expect(names).toContain('Axis Bank Credit Card CPL');
      expect(names).toContain('HDFC Swiggy Credit Card');
      expect(names).toContain('IDFC First Bank Credit Card');
      expect(names).toContain('MakeMyTrip Hotels & Flights');
      expect(names).toContain('Air India Flights');
      expect(names).toContain('EaseMyTrip Travel');
      expect(names).toContain('Blinkit Quick Commerce');
      expect(names).toContain('Zepto Instant Delivery');
      expect(names).not.toContain('Swiss Beauty Skincare Store');

      // Verify /api/v1/owner/platform-intelligence exposes exact continuation state + revenueLedger
      const res = await app.request('/api/v1/owner/platform-intelligence', {
        headers: { 'x-api-key': 'test-owner-secret-key-prod-gaps' }
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.success).toBe(true);
      expect(body.data.cuelinksSync.campaignsDiscovered).toBeGreaterThanOrEqual(1527);
      expect(body.data.cuelinksSync.campaignsIngested).toBe(persisted.length);
      expect(body.data.cuelinksSync.hasMore).toBe(false);
      expect(body.data.cuelinksSync.lastSyncedAt).toBeTruthy();
      expect(body.data.revenueLedger).toMatchObject({
        localClicks: expect.any(Number),
        providerClicks: expect.any(Number),
        reportedConversions: expect.any(Number),
        bankSettledCashINR: expect.any(Number)
      });
    });
  });

  // -------------------------------------------------------------------------
  // GAP 2: Honest Telemetry (YouTube, Google Search, Settings, render.yaml)
  // -------------------------------------------------------------------------
  describe('2. Honest Telemetry States & Zero UNKNOWN MODE Fallbacks', () => {
    it('distinguishes UNAVAILABLE, CACHE_AVAILABLE, and LIVE_PROVIDER_VERIFIED for YouTubeReviewEnricher', async () => {
      delete process.env.YOUTUBE_API_KEY;
      delete process.env.GOOGLE_API_KEY;
      delete process.env.TAVILY_API_KEY;

      const enricher = YouTubeReviewEnricher.getInstance();

      // Case A: No keys + no cache -> UNAVAILABLE
      const t0 = await enricher.getExecutionTelemetry();
      expect(t0.executionStatus).toBe('UNAVAILABLE');

      // Case B: Cache-only run (0 live calls) -> CACHE_AVAILABLE (never COMPLETED!)
      await enricher.cacheReviews('sector_hub:travel', [
        {
          videoId: 'abc12345678',
          title: 'MakeMyTrip Hotels Review India',
          channelTitle: 'TravelTech India',
          thumbnailUrl: 'https://i.ytimg.com/vi/abc12345678/hqdefault.jpg',
          videoUrl: 'https://www.youtube.com/watch?v=abc12345678',
          embedUrl: 'https://www.youtube.com/embed/abc12345678'
        }
      ]);
      await enricher.enrichSectorHubsAndTopComparisons({
        maxLiveSearches: 1,
        targets: [{ id: 'sector_hub:travel', title: 'MakeMyTrip Hotels Review India', brand: 'MakeMyTrip', sectorSlug: 'travel' }]
      });
      const tCache = await enricher.getExecutionTelemetry();
      expect(tCache.executionStatus).toBe('CACHE_AVAILABLE');
      expect(tCache.liveVerifiedToday).toBe(0);

      // Case C: Real HTTP 200 YouTube API response -> LIVE_PROVIDER_VERIFIED
      process.env.YOUTUBE_API_KEY = 'AIzaSyRealFormatKeyForLiveVerificationTest12345';
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            items: [
              {
                id: { videoId: 'xyz98765432' },
                snippet: {
                  title: 'Axis Bank Credit Card Honest Review India',
                  channelTitle: 'CardInsider India',
                  thumbnails: { high: { url: 'https://i.ytimg.com/vi/xyz98765432/hqdefault.jpg' } }
                }
              }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );

      const resolved = await enricher.resolveReviewsForDeal({
        id: 'deal_axis_live_check',
        title: 'Axis Bank Credit Card',
        brand: 'Axis'
      });
      expect(resolved.length).toBe(1);

      const tLive = await enricher.getExecutionTelemetry();
      expect(tLive.executionStatus).toBe('LIVE_PROVIDER_VERIFIED');
      expect(tLive.liveVerifiedToday).toBeGreaterThanOrEqual(1);
      expect(tLive.lastStatusCode).toBe(200);
    });

    it('reports exact Google Custom Search verification states (UNAVAILABLE, CONFIGURED_NOT_YET_CALLED, LIVE_PROVIDER_VERIFIED, QUOTA_EXHAUSTED)', async () => {
      delete process.env.GOOGLE_SEARCH_API_KEY;
      delete process.env.GOOGLE_SEARCH_CX;
      delete process.env.TAVILY_API_KEY;

      const provider = SearchDiscoveryProvider.getInstance();
      const sUnavail = await provider.getGoogleSearchVerificationStatus();
      expect(sUnavail.status).toBe('UNAVAILABLE');
      expect(sUnavail.configured).toBe(false);

      process.env.GOOGLE_SEARCH_API_KEY = 'AIzaSyRealFormatGoogleSearchKey123456789';
      process.env.GOOGLE_SEARCH_CX = 'a1b2c3d4e5f6g7h8i';

      const sConfigured = await provider.getGoogleSearchVerificationStatus();
      expect(sConfigured.status).toBe('CONFIGURED_NOT_YET_CALLED');
      expect(sConfigured.configured).toBe(true);

      // Mock HTTP 200 live response
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            items: [
              {
                title: 'Best Credit Cards India 2026',
                link: 'https://example.in/cards',
                snippet: 'Comparison of Indian dining and travel cards',
                displayLink: 'example.in'
              }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );

      const liveRes = await provider.search('best credit cards india unique query 200');
      expect(liveRes.provider).toBe('google_custom_search');

      const sVerified = await provider.getGoogleSearchVerificationStatus();
      expect(sVerified.status).toBe('LIVE_PROVIDER_VERIFIED');
      expect(sVerified.lastHttpStatus).toBe(200);
      expect(sVerified.lastResultsCount).toBe(1);

      // Mock HTTP 429 quota exhausted response
      vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(JSON.stringify({ error: { code: 429, message: 'Quota exceeded' } }), { status: 429 })
      );
      await expect(provider.search('best flights india unique query 429')).rejects.toThrow();

      const sExhausted = await provider.getGoogleSearchVerificationStatus();
      expect(sExhausted.status).toBe('QUOTA_EXHAUSTED');
      expect(sExhausted.lastHttpStatus).toBe(429);
    });

    it('eliminates UNKNOWN MODE fallbacks in Settings.tsx and system-readiness.ts and declares sync: false keys in render.yaml', () => {
      const repoRoot = path.resolve(process.cwd(), '../..');
      const settingsPath = fs.existsSync(path.join(repoRoot, 'packages/frontend/src/pages/Settings.tsx'))
        ? path.join(repoRoot, 'packages/frontend/src/pages/Settings.tsx')
        : path.resolve(process.cwd(), 'packages/frontend/src/pages/Settings.tsx');
      const readinessPath = fs.existsSync(path.join(repoRoot, 'packages/backend/src/control-plane/system-readiness.ts'))
        ? path.join(repoRoot, 'packages/backend/src/control-plane/system-readiness.ts')
        : path.resolve(process.cwd(), 'packages/backend/src/control-plane/system-readiness.ts');
      const renderYamlPath = fs.existsSync(path.join(repoRoot, 'render.yaml'))
        ? path.join(repoRoot, 'render.yaml')
        : path.resolve(process.cwd(), 'render.yaml');

      const settingsSrc = fs.readFileSync(settingsPath, 'utf-8');
      expect(settingsSrc).not.toContain(": 'UNKNOWN'");
      expect(settingsSrc).not.toContain('UNKNOWN MODE');

      const readinessSrc = fs.readFileSync(readinessPath, 'utf-8');
      expect(readinessSrc).not.toContain("|| 'UNKNOWN'");

      const renderYaml = fs.readFileSync(renderYamlPath, 'utf-8');
      expect(renderYaml).toMatch(/key:\s*GOOGLE_SEARCH_API_KEY\s*\r?\n\s*sync:\s*false/);
      expect(renderYaml).toMatch(/key:\s*GOOGLE_SEARCH_CX\s*\r?\n\s*sync:\s*false/);
      expect(renderYaml).toMatch(/key:\s*YOUTUBE_API_KEY\s*\r?\n\s*sync:\s*false/);
    });
  });

  // -------------------------------------------------------------------------
  // GAP 3: D1 Migration 0050 Short-Circuit Table-Presence Verification
  // -------------------------------------------------------------------------
  describe('3. D1 Migration 0050 Schema Presence Verification & Safe Repair', () => {
    it('detects missing core table despite 0050 marker in _d1_migrations and replays only missing CREATE IF NOT EXISTS statements safely', async () => {
      const db = getDb();

      // Ensure baseline migrations applied & 0050 is recorded
      await applyD1Migrations();
      resetBaseline0050VerifiedForTesting();

      // Simulate schema drift: drop a core table while 0050 remains recorded in _d1_migrations
      db.prepare(`DROP TABLE IF EXISTS search_cache`).run();
      const beforeDropCheck = db
        .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='search_cache'`)
        .get() as any;
      expect(beforeDropCheck).toBeUndefined();

      const migRes = await applyD1Migrations();
      expect(migRes.repairedTables).toContain('search_cache');
      expect(migRes.missingTables).toEqual([]);

      const afterRepairCheck = db
        .prepare(`SELECT name FROM sqlite_master WHERE type='table' AND name='search_cache'`)
        .get() as any;
      expect(afterRepairCheck?.name).toBe('search_cache');

      const diag = getD1SchemaDiagnostics();
      expect(diag.verified).toBe(true);
      expect(diag.repairedTables).toContain('search_cache');
      expect(diag.missingTables).toEqual([]);
    });
  });

  // -------------------------------------------------------------------------
  // GAP 4: Interactive Monthly Spend Savings Estimator & Unified Overview Bar
  // -------------------------------------------------------------------------
  describe('4. Interactive Savings Estimator on Cards & Travel Hubs + Overview Pipeline Bar', () => {
    it('renders honest empty state with zero fabricated rates when no active campaigns exist', async () => {
      const cardsData = await loadSectorHubData('entertainment-cards');
      expect(cardsData).not.toBeNull();
      const emptyHtml = renderSectorHubHtml(cardsData!, {
        siteUrl: 'https://ai-marketing-organization.onrender.com',
        siteName: 'Price Drop Deals'
      });
      expect(emptyHtml).toContain('monthly-spend-savings-estimator');
      expect(emptyHtml).toContain('estimator-empty-state');
      expect(emptyHtml).toContain('No active verified partner campaigns are live for comparison right now');
      expect(emptyHtml).not.toContain('est-monthly-total');
    });

    it('renders interactive estimator with real active D1 campaigns, #Affiliate disclosure, caveats, and UTM-preserving /go/campaign/:id CTAs on cards & travel hubs', async () => {
      const db = getDb();
      db.prepare(`
        INSERT INTO cuelinks_campaigns (
          campaign_id, name, merchant_domain, status, payout_model, payout_rate, cookie_days, category, updated_at
        ) VALUES
          ('camp_axis_est', 'Axis Bank Credit Card', 'axisbank.com', 'ACTIVE', 'CPL', '₹750', 30, 'Finance', datetime('now')),
          ('camp_mmt_est', 'MakeMyTrip Hotels & Flights', 'makemytrip.com', 'ACTIVE', 'CPA', '₹250', 30, 'Travel', datetime('now'))
      `).run();

      const cardsData = await loadSectorHubData('entertainment-cards');
      const cardsHtml = renderSectorHubHtml(cardsData!, {
        siteUrl: 'https://ai-marketing-organization.onrender.com',
        siteName: 'Price Drop Deals',
        utm: {
          utmSource: 'reddit',
          utmMedium: 'organic',
          utmCampaign: 'cards_launch'
        }
      });

      expect(cardsHtml).toContain('Interactive Monthly Spend Savings Estimator');
      expect(cardsHtml).toContain('est-monthly-total');
      expect(cardsHtml).toContain('Axis Bank Credit Card');
      expect(cardsHtml).toContain('/go/campaign/camp_axis_est?utm_source=reddit&amp;utm_medium=organic&amp;utm_campaign=cards_launch');
      expect(cardsHtml).toContain('#Affiliate Disclosure');
      expect(cardsHtml).toContain('No bank approval or fixed cashback rate is guaranteed');

      const travelData = await loadSectorHubData('travel');
      const travelHtml = renderSectorHubHtml(travelData!, {
        siteUrl: 'https://ai-marketing-organization.onrender.com',
        siteName: 'Price Drop Deals',
        utm: {
          utmSource: 'google',
          utmMedium: 'organic'
        }
      });
      expect(travelHtml).toContain('Interactive Monthly Travel Spend Savings Estimator');
      expect(travelHtml).toContain('MakeMyTrip Hotels &amp; Flights');
      expect(travelHtml).toContain('/go/campaign/camp_mmt_est?utm_source=google&amp;utm_medium=organic&amp;utm_campaign=sector_travel_estimator');

      // Non-estimator hub must NOT render the cards/travel estimator
      const elecData = await loadSectorHubData('electronics');
      const elecHtml = renderSectorHubHtml(elecData!, {
        siteUrl: 'https://ai-marketing-organization.onrender.com',
        siteName: 'Price Drop Deals'
      });
      expect(elecHtml).not.toContain('monthly-spend-savings-estimator');
    });

    it('renders unified 6-stage commercial pipeline bar in Dashboard.tsx with strict click/cash separation', () => {
      const repoRoot = path.resolve(process.cwd(), '../..');
      const dashPath = fs.existsSync(path.join(repoRoot, 'packages/frontend/src/pages/Dashboard.tsx'))
        ? path.join(repoRoot, 'packages/frontend/src/pages/Dashboard.tsx')
        : path.resolve(process.cwd(), 'packages/frontend/src/pages/Dashboard.tsx');
      const dashSrc = fs.readFileSync(dashPath, 'utf-8');
      expect(dashSrc).toContain('1. Active High-Payout Campaigns');
      expect(dashSrc).toContain('2. Published Hubs');
      expect(dashSrc).toContain('3. Verified Human Visits');
      expect(dashSrc).toContain('4. Tracked Outbound Clicks');
      expect(dashSrc).toContain('5. Provider Conversions');
      expect(dashSrc).toContain('6. Bank-Settled ₹');
      expect(dashSrc).toContain('Local:');
      expect(dashSrc).toContain('Provider:');
      expect(dashSrc).not.toContain("|| 'UNKNOWN'");
    });
  });
});
