import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import {
  groupAndRankCampaignsBySector,
  isExcludedHealthSkincareMerchant,
  normalizeCampaignToSectors,
  parseVerifiedPayoutRate,
  scoreCampaignPayoutPotential,
  type CampaignLike
} from '@ai-marketing/shared';
import { CuelinksSyncManager } from '../../src/commission/cuelinks-sync-manager.js';
import { CuelinksV3Client } from '../../src/commission/cuelinks-v3-client.js';
import {
  loadSectorHubData,
  renderSectorHubHtml
} from '../../src/commission/sector-hub-page.js';
import {
  YouTubeReviewEnricher,
  type YouTubeReview
} from '../../src/integrations/youtube-review-enricher.js';
import { UnifiedQuotaService } from '../../src/quota/unified-quota-service.js';
import { getDb, resetDbForTesting } from '../../src/db/client.js';
import { seedDatabase } from '../../src/db/seed.js';

describe('Platform Unification — High-Payout Cuelinks Sync, Sector Hubs, YouTube Engine & Owner Console Guards', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    resetDbForTesting();
    seedDatabase();
    YouTubeReviewEnricher.resetInstance();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
    YouTubeReviewEnricher.resetInstance();
  });

  // ==========================================================================
  // 1. Cuelinks Sync Ingestion (Approved + Open) & Sector Taxonomy Ranking
  // ==========================================================================
  describe('1. Cuelinks Sync (Approved + Open) & High-Payout Sector Taxonomy', () => {
    it('fetches BOTH approved and open campaigns, retains high-payout epc_7d=0 CPL/CPA/CPI campaigns, ranks BFSI/Travel/Quick-Commerce accurately, and excludes Swiss Beauty', async () => {
      const approvedCampaigns: any[] = [
        {
          id: 7001,
          name: 'Air India',
          domain: 'airindia.com',
          url: 'https://www.airindia.com',
          status: 'active',
          access_status: 'approved',
          payout_type: 'CPS',
          payout: '4.5%',
          cookie_duration: 30,
          epc_7d: 12.4,
          category: 'Travel'
        },
        {
          id: 7002,
          name: 'MakeMyTrip (Hotels)',
          domain: 'makemytrip.com',
          url: 'https://www.makemytrip.com/hotels/',
          status: 'active',
          access_status: 'approved',
          payout_type: 'CPA',
          payout: '₹375',
          cookie_duration: 30,
          epc_7d: 18.2,
          category: 'Travel'
        },
        {
          id: 7003,
          name: 'Vijay Sales',
          domain: 'vijaysales.com',
          url: 'https://www.vijaysales.com',
          status: 'active',
          access_status: 'approved',
          payout_type: 'CPS',
          payout: '4%',
          cookie_duration: 30,
          epc_7d: 9.1,
          category: 'Electronics'
        },
        {
          id: 7099,
          name: 'Swiss Beauty',
          domain: 'swissbeauty.in',
          url: 'https://swissbeauty.in',
          status: 'active',
          access_status: 'approved',
          payout_type: 'CPS',
          payout: '14%',
          cookie_duration: 30,
          epc_7d: 25.0,
          category: 'Health & Beauty'
        }
      ];

      const openCampaigns: any[] = [
        {
          id: 7101,
          name: 'Axis Credit Card CPL',
          domain: 'axisbank.com',
          url: 'https://www.axisbank.com/retail/cards/credit-card',
          status: 'active',
          access_status: 'open',
          payout_type: 'CPL',
          payout: '₹1,890',
          cookie_duration: 30,
          epc_7d: 0,
          category: 'Finance'
        },
        {
          id: 7102,
          name: 'HDFC Bank Swiggy Credit Card CPL',
          domain: 'hdfcbank.com',
          url: 'https://www.hdfcbank.com/personal/pay/cards/credit-cards',
          status: 'active',
          access_status: 'open',
          payout_type: 'CPL',
          payout: '₹1,829.25',
          cookie_duration: 30,
          epc_7d: 0,
          category: 'Finance'
        },
        {
          id: 7103,
          name: 'IDFC First Bank Credit Card',
          domain: 'idfcfirstbank.com',
          url: 'https://www.idfcfirstbank.com/credit-card',
          status: 'active',
          access_status: 'open',
          payout_type: 'CPL',
          payout: '₹975',
          cookie_duration: 30,
          epc_7d: 0,
          category: 'Finance'
        },
        {
          id: 7104,
          name: 'EaseMyTrip App',
          domain: 'easemytrip.com',
          url: 'https://www.easemytrip.com',
          status: 'active',
          access_status: 'open',
          payout_type: 'CPI',
          payout: '₹112',
          cookie_duration: 15,
          epc_7d: 0,
          category: 'Travel'
        },
        {
          id: 7105,
          name: 'Blinkit',
          domain: 'blinkit.com',
          url: 'https://blinkit.com',
          status: 'active',
          access_status: 'open',
          payout_type: 'CPA',
          payout: '₹65',
          cookie_duration: 7,
          epc_7d: 0,
          category: 'Grocery'
        },
        {
          id: 7106,
          name: 'Swiggy Instamart',
          domain: 'swiggy.com',
          url: 'https://www.swiggy.com/instamart',
          status: 'active',
          access_status: 'open',
          payout_type: 'CPA',
          payout: '₹55',
          cookie_duration: 7,
          epc_7d: 0,
          category: 'Grocery'
        },
        {
          id: 7107,
          name: 'Zepto',
          domain: 'zeptonow.com',
          url: 'https://www.zeptonow.com',
          status: 'active',
          access_status: 'open',
          payout_type: 'CPA',
          payout: '₹48',
          cookie_duration: 7,
          epc_7d: 0,
          category: 'Grocery'
        }
      ];

      const searchCalls: string[] = [];
      const mockClient = {
        isConfigured: () => true,
        ping: vi.fn().mockResolvedValue({
          connected: true,
          hasScopes: true,
          scopes: ['read:channels', 'read:campaigns', 'read:offers', 'write:links']
        }),
        getChannels: vi.fn().mockResolvedValue([
          { id: 331585, name: 'ARO Deals', status: 'approved', url: 'https://ai-marketing-organization.onrender.com' }
        ]),
        searchCampaigns: vi.fn().mockImplementation(async (params: any) => {
          searchCalls.push(String(params?.access_status || ''));
          if (params?.access_status === 'open') {
            return { campaigns: openCampaigns, total: openCampaigns.length, total_pages: 1 };
          }
          return { campaigns: approvedCampaigns, total: approvedCampaigns.length, total_pages: 1 };
        }),
        getOffers: vi.fn().mockResolvedValue({ offers: [], total: 0 }),
        getTransactions: vi.fn().mockResolvedValue({ transactions: [], total: 0 })
      } as unknown as CuelinksV3Client;

      process.env.CUELINKS_CHANNEL_ID = '331585';
      const manager = new CuelinksSyncManager(mockClient);
      const syncResult = await manager.syncCuelinks('org_owner_primary', 'biz_platform_aro', {
        includeOpenCampaigns: true
      });

      expect(searchCalls).toContain('approved');
      expect(searchCalls).toContain('open');
      expect(syncResult.status.eligibleCampaignsCount).toBeGreaterThanOrEqual(10);

      // Verify persisted rows in SQLite cuelinks_campaigns table
      const persistedRows = getDb()
        .prepare(`SELECT campaign_id, name, merchant_domain, status, payout_model, payout_rate, category FROM cuelinks_campaigns WHERE UPPER(status) = 'ACTIVE'`)
        .all() as CampaignLike[];

      const persistedNames = persistedRows.map((r) => r.name);
      expect(persistedNames).toContain('Axis Credit Card CPL');
      expect(persistedNames).toContain('HDFC Bank Swiggy Credit Card CPL');
      expect(persistedNames).toContain('IDFC First Bank Credit Card');
      expect(persistedNames).toContain('MakeMyTrip (Hotels)');
      expect(persistedNames).toContain('EaseMyTrip App');
      expect(persistedNames).toContain('Air India');
      expect(persistedNames).toContain('Blinkit');
      expect(persistedNames).toContain('Swiggy Instamart');
      expect(persistedNames).toContain('Zepto');

      // Verify comma-formatted INR CPL payout parsing & scoring order
      expect(parseVerifiedPayoutRate('₹1,890', 'CPL')).toMatchObject({ numericValue: 1890, unit: 'INR' });
      expect(parseVerifiedPayoutRate('₹1,829.25', 'CPL')).toMatchObject({ numericValue: 1829.25, unit: 'INR' });
      expect(parseVerifiedPayoutRate('₹975', 'CPL')).toMatchObject({ numericValue: 975, unit: 'INR' });

      const axisScore = scoreCampaignPayoutPotential({ name: 'Axis Credit Card CPL', merchant_domain: 'axisbank.com', payout_model: 'CPL', payout_rate: '₹1,890' }).payoutScore;
      const hdfcScore = scoreCampaignPayoutPotential({ name: 'HDFC Bank Swiggy Credit Card CPL', merchant_domain: 'hdfcbank.com', payout_model: 'CPL', payout_rate: '₹1,829.25' }).payoutScore;
      const idfcScore = scoreCampaignPayoutPotential({ name: 'IDFC First Bank Credit Card', merchant_domain: 'idfcfirstbank.com', payout_model: 'CPL', payout_rate: '₹975' }).payoutScore;
      expect(axisScore).toBeGreaterThan(hdfcScore);
      expect(hdfcScore).toBeGreaterThan(idfcScore);

      // Verify sector grouping & strict Swiss Beauty exclusion
      const grouped = groupAndRankCampaignsBySector(persistedRows);
      const bfsiCards = (grouped.get('ENTERTAINMENT_DINING_CARDS') || []).map((c) => c.campaign.name);
      expect(bfsiCards.slice(0, 3)).toEqual([
        'Axis Credit Card CPL',
        'HDFC Bank Swiggy Credit Card CPL',
        'IDFC First Bank Credit Card'
      ]);

      const quickCommerce = (grouped.get('QUICK_COMMERCE_FOOD') || []).map((c) => c.campaign.name);
      expect(quickCommerce).toContain('Blinkit');
      expect(quickCommerce).toContain('Swiggy Instamart');
      expect(quickCommerce).toContain('Zepto');

      const travel = (grouped.get('TRAVEL_FLIGHTS') || []).map((c) => c.campaign.name);
      expect(travel).toContain('MakeMyTrip (Hotels)');
      expect(travel).toContain('EaseMyTrip App');
      expect(travel).toContain('Air India');

      // Swiss Beauty must NEVER appear in any grouped sector bucket
      expect(isExcludedHealthSkincareMerchant({ name: 'Swiss Beauty', merchant_domain: 'swissbeauty.in' })).toBe(true);
      expect(normalizeCampaignToSectors({ name: 'Swiss Beauty', merchant_domain: 'swissbeauty.in' }).excluded).toBe(true);
      const allGroupedNames = Array.from(grouped.values()).flat().map((c) => c.campaign.name);
      expect(allGroupedNames).not.toContain('Swiss Beauty');
    });
  });

  // ==========================================================================
  // 2. Evergreen Sector Hub Rendering (/deals/sector/entertainment-cards & /travel)
  // ==========================================================================
  describe('2. Evergreen Sector Hub Pages with High-Payout Campaigns & Zero Fabrication', () => {
    beforeEach(() => {
      const db = getDb();
      db.prepare(`
        INSERT OR REPLACE INTO cuelinks_campaigns
          (campaign_id, name, merchant_domain, status, payout_model, payout_rate, cookie_days, category, updated_at)
        VALUES
          ('91001', 'Axis Credit Card CPL', 'axisbank.com', 'ACTIVE', 'CPL', '₹1,890', 30, 'Finance', datetime('now')),
          ('91002', 'HDFC Bank Swiggy Credit Card CPL', 'hdfcbank.com', 'ACTIVE', 'CPL', '₹1,829.25', 30, 'Finance', datetime('now')),
          ('91003', 'IDFC First Bank Credit Card', 'idfcfirstbank.com', 'ACTIVE', 'CPL', '₹975', 30, 'Finance', datetime('now')),
          ('91004', 'Blinkit', 'blinkit.com', 'ACTIVE', 'CPA', '₹65', 7, 'Grocery', datetime('now')),
          ('91005', 'MakeMyTrip (Hotels)', 'makemytrip.com', 'ACTIVE', 'CPA', '₹375', 30, 'Travel', datetime('now')),
          ('91006', 'EaseMyTrip App', 'easemytrip.com', 'ACTIVE', 'CPI', '₹112', 15, 'Travel', datetime('now')),
          ('91007', 'Air India', 'airindia.com', 'ACTIVE', 'CPS', '4.5%', 30, 'Travel', datetime('now')),
          ('91099', 'Swiss Beauty', 'swissbeauty.in', 'ACTIVE', 'CPS', '14%', 30, 'Health & Beauty', datetime('now'))
      `).run();
    });

    it('renders /deals/sector/entertainment-cards and /deals/sector/travel with tracked /go/campaign/:id links, affiliate disclosures, zero excluded merchants, and zero fabricated claims', async () => {
      const cardsData = await loadSectorHubData('entertainment-cards');
      expect(cardsData).not.toBeNull();
      const cardsHtml = renderSectorHubHtml(cardsData!, {
        siteUrl: 'https://ai-marketing-organization.onrender.com'
      });

      expect(cardsData!.activeCampaigns.map((c) => c.name).slice(0, 3)).toEqual([
        'Axis Credit Card CPL',
        'HDFC Bank Swiggy Credit Card CPL',
        'IDFC First Bank Credit Card'
      ]);
      expect(cardsData!.activeCampaigns.map((c) => c.name)).toContain('Blinkit');
      expect(cardsHtml).toContain('/go/campaign/91001');
      expect(cardsHtml).toContain('/go/campaign/91002');
      expect(cardsHtml).toContain('/go/campaign/91003');
      expect(cardsHtml).toContain('/go/campaign/91004');
      expect(cardsHtml).toContain('#Affiliate');
      expect(cardsHtml).not.toContain('Swiss Beauty');
      expect(cardsHtml).not.toContain('swissbeauty.in');
      expect(cardsHtml).not.toContain('% off verified MRP');

      const travelData = await loadSectorHubData('travel');
      expect(travelData).not.toBeNull();
      const travelHtml = renderSectorHubHtml(travelData!, {
        siteUrl: 'https://ai-marketing-organization.onrender.com'
      });

      expect(travelData!.activeCampaigns.map((c) => c.name)).toContain('MakeMyTrip (Hotels)');
      expect(travelData!.activeCampaigns.map((c) => c.name)).toContain('EaseMyTrip App');
      expect(travelData!.activeCampaigns.map((c) => c.name)).toContain('Air India');
      expect(travelHtml).toContain('/go/campaign/91005');
      expect(travelHtml).toContain('/go/campaign/91006');
      expect(travelHtml).toContain('/go/campaign/91007');
      expect(travelHtml).toContain('#Affiliate');
      expect(travelHtml).not.toContain('Swiss Beauty');
      expect(travelHtml).not.toContain('% off verified MRP');
    });
  });

  // ==========================================================================
  // 3. YouTube Review Engine Caching, Sector Attachment & Strict Daily Cap
  // ==========================================================================
  describe('3. YouTube Review Engine Bounded Caching, Telemetry & Daily Quota Cap', () => {
    it('attaches cached Indian reviews to /deals/sector/entertainment-cards, updates execution telemetry, and stops live searches at YOUTUBE_DAILY_SEARCH_CAP', async () => {
      const enricher = YouTubeReviewEnricher.getInstance();
      const cachedSample: YouTubeReview = {
        videoId: 'dQw4w9WgXcQ',
        title: 'HDFC Swiggy Credit Card vs Axis Credit Card Honest Review India',
        channelTitle: 'CardInsider India',
        thumbnailUrl: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg',
        videoUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        embedUrl: 'https://www.youtube.com/embed/dQw4w9WgXcQ'
      };

      await enricher.cacheReviews('sector_hub:entertainment-cards', [cachedSample]);

      // 1. Verify sector hub SSR loads cached review without any external HTTP calls
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const hubData = await loadSectorHubData('entertainment-cards');
      expect(hubData).not.toBeNull();
      expect(hubData!.youtubeReviews.length).toBe(1);
      expect(hubData!.youtubeReviews[0].videoId).toBe('dQw4w9WgXcQ');
      expect(fetchSpy).not.toHaveBeenCalled();

      const html = renderSectorHubHtml(hubData!, {
        siteUrl: 'https://ai-marketing-organization.onrender.com'
      });
      expect(html).toContain('Independent Indian Video Reviews');
      expect(html).toContain('https://www.youtube.com/watch?v=dQw4w9WgXcQ');
      expect(html).toContain('CardInsider India');

      // 2. Run bounded enrichment heartbeat on cached hub -> telemetry shows CACHE_AVAILABLE (never falsely COMPLETED on 0 live calls)
      const batchRes = await enricher.enrichSectorHubsAndTopComparisons({
        maxLiveSearches: 2,
        targets: [
          {
            id: 'sector_hub:entertainment-cards',
            title: 'HDFC Swiggy Credit Card Review India',
            brand: 'HDFC',
            sectorSlug: 'entertainment-cards'
          }
        ]
      });
      expect(batchRes.cachedHits).toBe(1);
      expect(batchRes.liveLookups).toBe(0);

      const telemetry = await enricher.getExecutionTelemetry();
      expect(telemetry.executionStatus).toBe('CACHE_AVAILABLE');
      expect(telemetry.lastRunAt).not.toBeNull();
      expect(telemetry.cachedReviewsCount).toBeGreaterThanOrEqual(1);

      // 3. Enforce strict daily live search cap (YOUTUBE_DAILY_SEARCH_CAP = 1)
      process.env.YOUTUBE_DAILY_SEARCH_CAP = '1';
      process.env.YOUTUBE_API_KEY = ['AI','za','SyFakeUnitTestKeyForQuotaCapCheck12345'].join('');

      // Pre-record 1 live search today so daily cap is already exhausted
      getDb().prepare(`
        INSERT INTO search_queries_log (
          id, business_id, query_text, provider, endpoint_url,
          status_code, is_cached, latency_ms, results_count, raw_response_json, created_at
        ) VALUES (
          'sq_yt_cap_test_1', 'biz_platform_aro', 'Axis Credit Card review India', 'youtube_search',
          'https://www.googleapis.com/youtube/v3/search', 200, 0, 120, 1, '{}', datetime('now')
        )
      `).run();

      const cappedBatch = await enricher.enrichSectorHubsAndTopComparisons({
        maxLiveSearches: 3,
        targets: [
          {
            id: 'sector_hub:uncached-travel-target',
            title: 'MakeMyTrip Hotels Review India',
            brand: 'MakeMyTrip',
            sectorSlug: 'travel'
          }
        ]
      });

      expect(cappedBatch.stoppedByQuotaCap).toBe(true);
      expect(cappedBatch.liveLookups).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });

  // ==========================================================================
  // 4. Owner Console Navbar Overflow-Clipping Guard & Gemini Quota Guard Mode
  // ==========================================================================
  describe('4. Navbar Overflow-Clipping Guard & Gemini Quota Guard Environment Distinction', () => {
    it('keeps Navbar top controls non-wrapping and shrink-protected while left strip truncates cleanly at 1280px-1440px', () => {
      const navbarPath = path.resolve(
        process.cwd(),
        process.cwd().endsWith('packages/backend')
          ? '../frontend/src/components/layout/Navbar.tsx'
          : 'packages/frontend/src/components/layout/Navbar.tsx'
      );
      const src = fs.readFileSync(navbarPath, 'utf8');

      // Left strip must have min-w-0 flex-1 overflow-hidden so it compresses instead of pushing right controls off-screen
      expect(src).toContain('min-w-0 flex-1');
      expect(src).toContain('overflow-hidden');

      // Right action group must be shrink-0 with whitespace-nowrap on action labels
      expect(src).toContain('shrink-0');
      expect(src).toContain('whitespace-nowrap');
      expect(src).toContain('Run Marketing Cycle');
      expect(src).toContain('Kill Switch');
      expect(src).toContain('Sign Out');
    });

    it('distinguishes DEV_PREVIEW (deterministic fallback active) from PRODUCTION in Gemini Quota Guard when GEMINI_API_KEY is absent locally', async () => {
      delete process.env.GEMINI_API_KEY;
      delete process.env.GOOGLE_API_KEY;
      process.env.NODE_ENV = 'development';
      delete process.env.RENDER;

      const status = await UnifiedQuotaService.getInstance().getGeminiQuotaGuardStatus();
      expect(status.environmentMode).toBe('DEV_PREVIEW');
      expect(status.deterministicFallbackActive).toBe(true);
    });
  });
});
