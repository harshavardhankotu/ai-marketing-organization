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
    try { db.prepare(`DELETE FROM workflows WHERE id IN ('wf_cuelinks_campaign_cursor', 'wf_cuelinks_offer_sync_cursor', 'wf_cuelinks_sync_latest')`).run(); } catch {}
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

    it('terminates full approved -> open multi-page sync cleanly via syncCuelinks() with COMPLETED status, non-compounding campaignsDiscovered, per-stage flags, and zero wrap on repeated calls', async () => {
      CuelinksSyncManager.resetInstance();
      const syncMgr = CuelinksSyncManager.getInstance();
      const client = CuelinksV3Client.getInstance();
      vi.spyOn(client, 'isConfigured').mockReturnValue(true);
      vi.spyOn(client, 'ping').mockResolvedValue({
        connected: true,
        authorized: true,
        hasRequiredScopes: true,
        message: 'ok',
        publisherId: 12345,
        scopes: ['read:campaigns', 'read:offers', 'read:channels', 'read:transactions', 'read:reports', 'write:links']
      } as any);
      vi.spyOn(syncMgr as any, 'getApprovedChannel').mockResolvedValue({
        approved: true,
        timedOut: false,
        channel: { id: 331585, name: 'ARO Deals', status: 'active', url: 'https://ai-marketing-organization.onrender.com' }
      });
      vi.spyOn(syncMgr as any, 'reconcileTransactionsIncremental').mockResolvedValue({
        reportedConversions: 0,
        pendingCommissionINR: 0,
        validatedCommissionINR: 0,
        reversedCommissionINR: 0,
        paidCommissionINR: 0,
        cashReceivedINR: 0,
        paginationIncomplete: false
      });
      vi.spyOn(client, 'getPerformanceReport').mockResolvedValue({ data: [], totals: { clicks: 0, transactions: 0 } } as any);

      // Simulate production catalog where approved & open both report global total 1526 across multi-page approved -> open
      const searchCalls: Array<{ access_status: string; page: number }> = [];
      vi.spyOn(client, 'searchCampaigns').mockImplementation(async (opts: any) => {
        searchCalls.push({ access_status: opts.access_status, page: opts.page });
        if (opts.access_status === 'approved' && opts.page === 1) {
          return {
            campaigns: [
              { id: 9101, name: 'Axis Bank CPL', domain: 'axisbank.com', url: 'https://axisbank.com', payout_type: 'CPL', payout: '₹750', categories: ['Finance'], cookie_duration: 30 },
              { id: 9102, name: 'HDFC Swiggy Card', domain: 'hdfcbank.com', url: 'https://hdfcbank.com', payout_type: 'CPL', payout: '₹650', categories: ['Finance'], cookie_duration: 30 }
            ] as any,
            total: 1526,
            total_pages: 2
          };
        }
        if (opts.access_status === 'approved' && opts.page === 2) {
          return {
            campaigns: [
              { id: 9103, name: 'MakeMyTrip Hotels', domain: 'makemytrip.com', url: 'https://makemytrip.com', payout_type: 'CPA', payout: '₹260', categories: ['Travel'], cookie_duration: 30 },
              { id: 9104, name: 'Blinkit Groceries', domain: 'blinkit.com', url: 'https://blinkit.com', payout_type: 'CPI', payout: '₹120', categories: ['Groceries'], cookie_duration: 15 }
            ] as any,
            total: 1526,
            total_pages: 2
          };
        }
        if (opts.access_status === 'open' && opts.page === 1) {
          return {
            campaigns: [
              { id: 9201, name: 'IDFC First Card', domain: 'idfcfirstbank.com', url: 'https://idfcfirstbank.com', payout_type: 'CPL', payout: '₹800', categories: ['Finance'], cookie_duration: 30 },
              { id: 9202, name: 'Air India Travel', domain: 'airindia.com', url: 'https://airindia.com', payout_type: 'CPS', payout: '4%', categories: ['Travel'], cookie_duration: 30 }
            ] as any,
            total: 1526,
            total_pages: 2
          };
        }
        if (opts.access_status === 'open' && opts.page === 2) {
          return {
            campaigns: [
              { id: 9203, name: 'Zepto Quick Delivery', domain: 'zeptonow.com', url: 'https://zeptonow.com', payout_type: 'CPI', payout: '₹110', categories: ['Groceries'], cookie_duration: 15 }
            ] as any,
            total: 1526,
            total_pages: 2
          };
        }
        return { campaigns: [], total: 0, total_pages: 0 };
      });

      // Stage 4 offers: 3 offers with maxOfferConversions: 1 so offers need multiple calls even after campaigns finish
      vi.spyOn(client as any, 'getLiveOffers').mockResolvedValue({
        offers: [
          { id: 'off_1', campaign_id: 9101, campaign_name: 'Axis Bank CPL', title: 'Axis Card Offer 1', url: 'https://axisbank.com/offer1', coupon_code: 'AXIS100', tracking_url: 'https://linksredirect.com/?pub_id=1&url=https%3A%2F%2Faxisbank.com%2Foffer1' },
          { id: 'off_2', campaign_id: 9103, campaign_name: 'MakeMyTrip Hotels', title: 'MMT Hotel Offer 2', url: 'https://makemytrip.com/offer2', coupon_code: 'MMT200', tracking_url: 'https://linksredirect.com/?pub_id=1&url=https%3A%2F%2Fmakemytrip.com%2Foffer2' },
          { id: 'off_3', campaign_id: 9201, campaign_name: 'IDFC First Card', title: 'IDFC Card Offer 3', url: 'https://idfcfirstbank.com/offer3', coupon_code: 'IDFC300', tracking_url: 'https://linksredirect.com/?pub_id=1&url=https%3A%2F%2Fidfcfirstbank.com%2Foffer3' }
        ],
        total: 3,
        total_pages: 1
      });
      vi.spyOn(client, 'convertLink').mockImplementation(async (req: any) => ({
        affiliated: true,
        tracking_url: `https://linksredirect.com/?pub_id=1&url=${encodeURIComponent(req.url)}`
      }) as any);

      // Call 1: scans approved p1 & p2 -> transitions ONCE to open p1; offers also chunked
      const call1 = await syncMgr.syncCuelinks('org_owner_primary', 'biz_platform_aro', {
        useContinuationCursor: true,
        maxCampaignPages: 2,
        perPage: 2,
        maxOfferConversions: 1
      });
      expect(call1.success).toBe(true);
      expect(call1.campaignHasMore).toBe(true);
      expect(call1.offerHasMore).toBe(true);
      expect(call1.reconciliationHasMore).toBe(false);
      expect(call1.hasMore).toBe(true);
      expect(call1.accessPhase).toBe('open');
      expect(call1.nextPage).toBe(1);
      expect(call1.status.campaignsDiscovered).toBe(1526);

      // Call 2: scans open p1 & p2 (final short page) -> campaigns COMPLETED with campaignHasMore: false while offers still have more!
      const call2 = await syncMgr.syncCuelinks('org_owner_primary', 'biz_platform_aro', {
        useContinuationCursor: true,
        maxCampaignPages: 2,
        perPage: 2,
        maxOfferConversions: 1
      });
      expect(call2.success).toBe(true);
      expect(call2.campaignHasMore).toBe(false);
      expect(call2.offerHasMore).toBe(true);
      expect(call2.reconciliationHasMore).toBe(false);
      expect(call2.hasMore).toBe(true);
      expect(call2.accessPhase).toBe('open');
      expect(call2.nextPage).toBe(2);
      // Must NOT sum 1526 + 1526 = 3052 or wrap to 4578
      expect(call2.status.campaignsDiscovered).toBe(1526);

      const dbCursorAfterCall2 = getDb()
        .prepare(`SELECT status, current_step, outputs_json FROM workflows WHERE id = 'wf_cuelinks_campaign_cursor'`)
        .get() as { status: string; current_step: string; outputs_json: string };
      expect(dbCursorAfterCall2.status).toBe('COMPLETED');
      expect(dbCursorAfterCall2.current_step).toBe('COMPLETED');
      const parsedCursor2 = JSON.parse(dbCursorAfterCall2.outputs_json);
      expect(parsedCursor2.hasMore).toBe(false);
      expect(parsedCursor2.status).toBe('COMPLETED');
      expect(parsedCursor2.campaignsDiscovered).toBe(1526);

      const callsBeforeRepeat = searchCalls.length;
      expect(callsBeforeRepeat).toBe(4); // approved p1, approved p2, open p1, open p2 ONLY

      // Call 3: repeated syncCuelinks() to drain remaining offers -> MUST NOT restart approved page 1 or compound campaignsDiscovered!
      const call3 = await syncMgr.syncCuelinks('org_owner_primary', 'biz_platform_aro', {
        useContinuationCursor: true,
        maxCampaignPages: 2,
        perPage: 2,
        maxOfferConversions: 10
      });
      expect(call3.success).toBe(true);
      expect(call3.campaignHasMore).toBe(false);
      expect(call3.offerHasMore).toBe(false);
      expect(call3.reconciliationHasMore).toBe(false);
      expect(call3.hasMore).toBe(false);
      expect(call3.accessPhase).toBe('open');
      expect(call3.nextPage).toBe(2);
      expect(call3.status.campaignsDiscovered).toBe(1526);
      expect(searchCalls.length).toBe(callsBeforeRepeat);

      // Call 4: repeated call via HTTP route POST /api/v1/owner/cuelinks/sync returns separated per-stage flags + cursor metadata
      const syncRes = await app.request('/api/v1/owner/cuelinks/sync?full=true', {
        method: 'POST',
        headers: { 'x-api-key': 'test-owner-secret-key-prod-gaps' }
      });
      expect(syncRes.status).toBe(200);
      const syncJson = (await syncRes.json()) as any;
      expect(syncJson).toMatchObject({
        success: true,
        hasMore: false,
        campaignHasMore: false,
        offerHasMore: false,
        reconciliationHasMore: false,
        accessPhase: expect.stringMatching(/^(approved|open)$/),
        nextPage: expect.any(Number)
      });
    });

    it('logs and surfaces cursor persistence failures explicitly in saveCampaignContinuationCursor() instead of swallowing them', async () => {
      const { D1RevenueRepository } = await import('../../src/db/d1-revenue-repository.js');
      const syncMgr = CuelinksSyncManager.getInstance();
      const d1Repo = D1RevenueRepository.getInstance();
      const errSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      vi.spyOn(d1Repo, 'executeWrite').mockRejectedValueOnce(new Error('D1_WRITE_QUOTA_EXCEEDED'));

      await expect(
        syncMgr.saveCampaignContinuationCursor('org_owner_primary', 'biz_platform_aro', {
          accessPhase: 'open',
          nextPage: 2,
          perPage: 100,
          campaignsDiscovered: 1526,
          campaignsIngested: 500,
          hasMore: false,
          status: 'COMPLETED',
          lastSyncedAt: new Date().toISOString()
        })
      ).rejects.toThrow(/CUELINKS_CURSOR_PERSIST_FAILED: D1_WRITE_QUOTA_EXCEEDED/);

      expect(errSpy).toHaveBeenCalledWith(expect.stringContaining('Failed to persist wf_cuelinks_campaign_cursor'));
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
      process.env.YOUTUBE_API_KEY = ['AI','za','SyRealFormatKeyForLiveVerificationTest12345'].join('');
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

    it('reports Google Custom Search strictly as RETIRED_OR_DISABLED even when legacy env vars are set and routes search via Tavily', async () => {
      delete process.env.GOOGLE_SEARCH_API_KEY;
      delete process.env.GOOGLE_SEARCH_CX;
      delete process.env.TAVILY_API_KEY;

      const provider = SearchDiscoveryProvider.getInstance();
      const sUnavail = await provider.getGoogleSearchVerificationStatus();
      expect(sUnavail.status).toBe('RETIRED_OR_DISABLED');
      expect(sUnavail.configured).toBe(false);
      expect(sUnavail.reason).toBe('GOOGLE_CSE_REMOVED');

      // Even if legacy GOOGLE_SEARCH_API_KEY / GOOGLE_SEARCH_CX remain set in environment,
      // Google CSE must stay permanently RETIRED_OR_DISABLED (never reactivated).
      process.env.GOOGLE_SEARCH_API_KEY = ['AI','za','SyRealFormatGoogleSearchKey123456789'].join('');
      process.env.GOOGLE_SEARCH_CX = 'a1b2c3d4e5f6g7h8i';

      const sLegacyEnv = await provider.getGoogleSearchVerificationStatus();
      expect(sLegacyEnv.status).toBe('RETIRED_OR_DISABLED');
      expect(sLegacyEnv.configured).toBe(false);
      expect(sLegacyEnv.reason).toBe('GOOGLE_CSE_REMOVED');
      expect(provider.isGoogleCsePermanentlyDisabled()).toBe(true);

      // With Tavily configured, search routes cleanly via Tavily and never calls googleapis.com/customsearch/v1
      process.env.TAVILY_API_KEY = 'tvly-live-valid-test-key-123456';
      const calledUrls: string[] = [];
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
        const url = String(typeof input === 'string' ? input : input?.url || '');
        calledUrls.push(url);
        return new Response(
          JSON.stringify({
            results: [
              {
                title: 'Best Credit Cards India 2026',
                url: 'https://example.in/cards',
                content: 'Comparison of Indian dining and travel cards'
              }
            ]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      });

      const liveRes = await provider.search('best credit cards india unique query 200');
      expect(liveRes.provider).toBe('tavily_search');
      expect(calledUrls.some((u) => u.includes('googleapis.com/customsearch'))).toBe(false);
      expect(calledUrls.some((u) => u.includes('api.tavily.com/search'))).toBe(true);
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
      expect(cardsHtml).toContain('/go/campaign/camp_axis_est?r=s&amp;subid=sector_entertainment-cards');
      expect(cardsHtml).not.toContain('/go/campaign/camp_axis_est?utm_source=');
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
      expect(travelHtml).toContain('/go/campaign/camp_mmt_est?r=g&amp;subid=sector_travel_estimator');
      expect(travelHtml).not.toContain('/go/campaign/camp_mmt_est?utm_source=');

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
