import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  EVERGREEN_SECTOR_HUBS,
  groupAndRankCampaignsBySector,
  isExcludedHealthSkincareMerchant,
  normalizeCampaignToSectors,
  type CampaignLike
} from '@ai-marketing/shared';
import {
  getActiveSeasonalWaves,
  getSectorTrendBanner,
  selectRotatingActiveSectorQuery
} from '../../src/discovery/trend-calendar-radar.js';
import { DemandDiscoveryEngine } from '../../src/commission/demand-discovery.js';
import { AutonomousRevenueOrchestrator } from '../../src/revenue/autonomous-revenue-orchestrator.js';
import { getDb, resetDbForTesting } from '../../src/db/client.js';
import { seedDatabase } from '../../src/db/seed.js';
import app, { resetSitemapCacheForTesting } from '../../src/index.js';

describe('Dynamic Multi-Sector Time-Oriented Trend-to-Offer Engine', () => {
  // ==========================================================================
  // 1. Wire 1: Sector Taxonomy Normalizer, Payout Ranking & Health Exclusion
  // ==========================================================================
  describe('Wire 1 — Sector Taxonomy Normalizer & Health/Skincare Exclusion', () => {
    const sampleGeneralCampaigns: CampaignLike[] = [
      { campaign_id: 'c_airindia', name: 'Air India', merchant_domain: 'airindia.com', status: 'ACTIVE', category: 'General', payout_model: 'CPS', payout_rate: '4.5%' },
      { campaign_id: 'c_pepperfry', name: 'Pepperfry', merchant_domain: 'pepperfry.com', status: 'ACTIVE', category: 'General', payout_model: 'CPS', payout_rate: '7%' },
      { campaign_id: 'c_vijaysales', name: 'Vijay Sales', merchant_domain: 'vijaysales.com', status: 'ACTIVE', category: 'General', payout_model: 'CPS', payout_rate: '3.5%' },
      { campaign_id: 'c_boat', name: 'boAt Lifestyle', merchant_domain: 'boat-lifestyle.com', status: 'ACTIVE', category: 'General', payout_model: 'CPS', payout_rate: '8%' },
      { campaign_id: 'c_floweraura', name: 'Flower Aura', merchant_domain: 'floweraura.com', status: 'ACTIVE', category: 'General', payout_model: 'CPS', payout_rate: '10%' },
      { campaign_id: 'c_havells', name: 'Havells India', merchant_domain: 'havells.com', status: 'ACTIVE', category: 'General', payout_model: 'CPS', payout_rate: '5%' },
      { campaign_id: 'c_pantaloons', name: 'Pantaloons', merchant_domain: 'pantaloons.com', status: 'ACTIVE', category: 'General', payout_model: 'CPS', payout_rate: '6%' },
      { campaign_id: 'c_hostpapa', name: 'HostPapa', merchant_domain: 'hostpapa.com', status: 'ACTIVE', category: 'General', payout_model: 'CPA', payout_rate: 'USD 35' },
      { campaign_id: 'c_firstcry', name: 'FirstCry', merchant_domain: 'firstcry.com', status: 'ACTIVE', category: 'General', payout_model: 'CPS', payout_rate: '6%' },
      // Excluded health/skincare/supplement merchants MUST be rejected
      { campaign_id: 'c_dotkey', name: 'Dot & Key', merchant_domain: 'dotandkey.com', status: 'ACTIVE', category: 'General', payout_model: 'CPS', payout_rate: '15%' },
      { campaign_id: 'c_plum', name: 'Plum Goodness', merchant_domain: 'plumgoodness.com', status: 'ACTIVE', category: 'General', payout_model: 'CPS', payout_rate: '14%' },
      { campaign_id: 'c_wellbeing', name: 'Wellbeing Nutrition', merchant_domain: 'wellbeingnutrition.com', status: 'ACTIVE', category: 'General', payout_model: 'CPS', payout_rate: '16%' },
      { campaign_id: 'c_swiss', name: 'Swiss Beauty', merchant_domain: 'swissbeauty.in', status: 'ACTIVE', category: 'General', payout_model: 'CPS', payout_rate: '12%' },
      { campaign_id: 'c_ustraa', name: 'Ustraa', merchant_domain: 'ustraa.com', status: 'ACTIVE', category: 'General', payout_model: 'CPS', payout_rate: '12%' },
      { campaign_id: 'c_tmc', name: 'The Man Company', merchant_domain: 'themancompany.com', status: 'ACTIVE', category: 'General', payout_model: 'CPS', payout_rate: '12%' },
      { campaign_id: 'c_zandu', name: 'Zandu Care', merchant_domain: 'zanducare.com', status: 'ACTIVE', category: 'General', payout_model: 'CPS', payout_rate: '12%' },
      { campaign_id: 'c_hyuga', name: 'Hyugalife', merchant_domain: 'hyugalife.com', status: 'ACTIVE', category: 'General', payout_model: 'CPS', payout_rate: '12%' },
      { campaign_id: 'c_hk', name: 'Hkvitals', merchant_domain: 'hkvitals.com', status: 'ACTIVE', category: 'General', payout_model: 'CPS', payout_rate: '12%' },
      { campaign_id: 'c_ghar', name: 'GharSoaps', merchant_domain: 'gharsoaps.shop', status: 'ACTIVE', category: 'General', payout_model: 'CPS', payout_rate: '12%' },
      { campaign_id: 'c_medibuddy', name: 'MediBuddy', merchant_domain: 'medibuddy.in', status: 'ACTIVE', category: 'General', payout_model: 'CPA', payout_rate: '₹300' }
    ];

    it('normalizes General-tagged campaigns into commercial sectors and strictly excludes health/skincare/supplement merchants', () => {
      expect(normalizeCampaignToSectors(sampleGeneralCampaigns[0]).primarySector).toBe('TRAVEL_FLIGHTS');
      expect(normalizeCampaignToSectors(sampleGeneralCampaigns[1]).primarySector).toBe('HOME_FURNITURE');
      expect(normalizeCampaignToSectors(sampleGeneralCampaigns[2]).primarySector).toBe('ELECTRONICS_APPLIANCES');
      expect(normalizeCampaignToSectors(sampleGeneralCampaigns[4]).primarySector).toBe('GIFTING_CELEBRATIONS');
      expect(normalizeCampaignToSectors(sampleGeneralCampaigns[5]).sectors).toEqual([
        'ELECTRONICS_APPLIANCES',
        'HOME_FURNITURE'
      ]);
      expect(normalizeCampaignToSectors(sampleGeneralCampaigns[6]).primarySector).toBe('FASHION_FOOTWEAR');
      expect(normalizeCampaignToSectors(sampleGeneralCampaigns[7]).primarySector).toBe('CREATOR_SAAS_HOSTING');
      expect(normalizeCampaignToSectors(sampleGeneralCampaigns[8]).primarySector).toBe('BABY_KIDS');

      for (const blocked of sampleGeneralCampaigns.slice(9)) {
        expect(isExcludedHealthSkincareMerchant(blocked)).toBe(true);
        const norm = normalizeCampaignToSectors(blocked);
        expect(norm.excluded).toBe(true);
        expect(norm.sectors).toEqual([]);
      }
    });

    it('groups ACTIVE campaigns by sector, ranks by verified payout potential, and excludes blocked merchants', () => {
      const grouped = groupAndRankCampaignsBySector(sampleGeneralCampaigns);

      expect(grouped.get('TRAVEL_FLIGHTS')?.map((c) => c.normalizedDomain)).toEqual(['airindia.com']);
      expect(grouped.get('HOME_FURNITURE')?.map((c) => c.normalizedDomain)).toEqual(['pepperfry.com', 'havells.com']);
      expect(grouped.get('GIFTING_CELEBRATIONS')?.map((c) => c.normalizedDomain)).toEqual(['floweraura.com']);
      expect(grouped.get('FASHION_FOOTWEAR')?.map((c) => c.normalizedDomain)).toEqual(['pantaloons.com']);
      expect(grouped.get('CREATOR_SAAS_HOSTING')?.map((c) => c.normalizedDomain)).toEqual(['hostpapa.com']);
      expect(grouped.get('BABY_KIDS')?.map((c) => c.normalizedDomain)).toEqual(['firstcry.com']);

      // In ELECTRONICS_APPLIANCES, boAt (8% CPS) outranks Havells (5%) and Vijay Sales (3.5%)
      const elec = grouped.get('ELECTRONICS_APPLIANCES') || [];
      expect(elec.map((c) => c.normalizedDomain)).toEqual(['boat-lifestyle.com', 'havells.com', 'vijaysales.com']);

      // Zero excluded domains appear in any sector bucket
      const allDomains = Array.from(grouped.values()).flat().map((c) => c.normalizedDomain);
      for (const blockedDomain of ['dotandkey.com', 'plumgoodness.com', 'wellbeingnutrition.com', 'swissbeauty.in', 'ustraa.com', 'medibuddy.in']) {
        expect(allDomains).not.toContain(blockedDomain);
      }
    });
  });

  // ==========================================================================
  // 2. Wire 2: Rolling 14-Day Indian Trend Radar & Orchestrator Wiring
  // ==========================================================================
  describe('Wire 2 — Rolling 14-Day Indian Trend Radar & Discovery Orchestration', () => {
    it('deterministically activates December waves on 2026-12-09 and switches for Jan Republic Day & Oct Diwali', () => {
      const decDate = new Date('2026-12-09T06:00:00.000Z');
      const decWaves = getActiveSeasonalWaves(decDate);
      const decIds = decWaves.map((w) => w.id);
      expect(decIds).toContain('dec_holiday_flights');
      expect(decIds).toContain('dec_winter_appliances');
      expect(decIds).toContain('dec_christmas_newyear_gifting');
      expect(decIds).toContain('dec_wedding_winter_fashion');
      expect(decIds).toContain('dec_yearend_creator_saas');

      const travelBannerDec = getSectorTrendBanner('TRAVEL_FLIGHTS', decDate);
      expect(travelBannerDec.waveId).toBe('dec_holiday_flights');
      expect(travelBannerDec.headline).toContain('December Holiday');

      const janDate = new Date('2026-01-18T06:00:00.000Z');
      const janWaves = getActiveSeasonalWaves(janDate);
      expect(janWaves.map((w) => w.id)).toContain('jan_sankranti_republic_day');
      expect(janWaves.map((w) => w.id)).not.toContain('sep_nov_diwali_festive_peak');

      const octDate = new Date('2026-10-18T06:00:00.000Z');
      const octWaves = getActiveSeasonalWaves(octDate);
      expect(octWaves.map((w) => w.id)).toContain('sep_nov_diwali_festive_peak');
      expect(octWaves.map((w) => w.id)).not.toContain('dec_holiday_flights');

      // 14-day lookahead catches Republic Day (starts Jan 5) on Dec 26
      const lateDecDate = new Date('2026-12-26T06:00:00.000Z');
      const lateDecWaves = getActiveSeasonalWaves(lateDecDate);
      const upcomingJan = lateDecWaves.find((w) => w.id === 'jan_sankranti_republic_day');
      expect(upcomingJan).toBeDefined();
      expect(upcomingJan?.windowStatus).toBe('UPCOMING_14D');
    });

    it('AutonomousRevenueOrchestrator DISCOVER_DEMAND replaces hardcoded accounting software query with active Cuelinks sector query', async () => {
      resetDbForTesting();
      seedDatabase();
      const db = getDb();
      db.prepare(`
        INSERT OR REPLACE INTO cuelinks_campaigns (campaign_id, name, merchant_domain, status, payout_model, payout_rate, category, updated_at)
        VALUES ('90001', 'Air India', 'airindia.com', 'ACTIVE', 'CPS', '5%', 'General', datetime('now'))
      `).run();

      const demandEngine = DemandDiscoveryEngine.getInstance();
      const capturedCategories: string[] = [];
      const discoverSpy = vi
        .spyOn(demandEngine, 'discoverDemand')
        .mockImplementation(async (_orgId, opts) => {
          if (opts?.category) capturedCategories.push(opts.category);
          return [];
        });

      const orchestrator = AutonomousRevenueOrchestrator.getInstance();
      const quotaSpy = vi
        .spyOn((orchestrator as any).quotaService, 'canMakeRequest')
        .mockReturnValue({ allowed: true });
      const execResult = await (orchestrator as any).executeAction(
        { actionType: 'DISCOVER_DEMAND', rationale: 'test dynamic sector trend discovery' },
        'org_owner_primary',
        'biz_owner_primary',
        'cycle_test_multi_sector',
        { id: 'biz_owner_primary', name: 'Owner Primary' }
      );

      quotaSpy.mockRestore();
      discoverSpy.mockRestore();

      expect(capturedCategories.length).toBe(1);
      expect(capturedCategories[0].toLowerCase()).not.toContain('accounting software');
      expect(String(execResult.details || '')).toContain('sector=');
      expect(String(execResult.details || '')).not.toContain('accounting software');

      // Fail-closed when zero active verified campaigns exist
      const emptySelection = selectRotatingActiveSectorQuery([
        { campaign_id: 'blocked_only', name: 'Dot & Key', merchant_domain: 'dotandkey.com', status: 'ACTIVE', category: 'General' }
      ]);
      expect(emptySelection).toBeNull();
    });
  });

  // ==========================================================================
  // 3. Wire 3 & 4: Evergreen /deals/sector/:slug Hubs, UTM Capture & Sitemap
  // ==========================================================================
  describe('Wire 3 & 4 — Evergreen Sector Hubs, Mounted Preference Capture & Sitemap', () => {
    beforeEach(() => {
      resetDbForTesting();
      seedDatabase();
      resetSitemapCacheForTesting();
      process.env.WATCHLIST_SIGNING_SECRET = 'test_watchlist_secret_for_multi_sector_hub';

      const db = getDb();
      db.prepare(`
        INSERT OR REPLACE INTO cuelinks_campaigns (campaign_id, name, merchant_domain, status, payout_model, payout_rate, cookie_days, category, updated_at)
        VALUES
          ('80101', 'Air India', 'airindia.com', 'ACTIVE', 'CPS', '4.5%', 30, 'General', datetime('now')),
          ('80111', 'MakeMyTrip', 'makemytrip.com', 'ACTIVE', 'CPA', 'INR 180', 30, 'Travel', datetime('now')),
          ('80112', 'EaseMyTrip', 'easemytrip.com', 'ACTIVE', 'CPA', 'INR 150', 30, 'Travel', datetime('now')),
          ('80102', 'Vijay Sales', 'vijaysales.com', 'ACTIVE', 'CPS', '3.5%', 30, 'General', datetime('now')),
          ('80113', 'Croma', 'croma.com', 'ACTIVE', 'CPS', '2.5%', 30, 'Electronics', datetime('now')),
          ('80103', 'Pepperfry', 'pepperfry.com', 'ACTIVE', 'CPS', '7%', 30, 'General', datetime('now')),
          ('80104', 'Flower Aura', 'floweraura.com', 'ACTIVE', 'CPS', '10%', 30, 'General', datetime('now')),
          ('80105', 'Pantaloons', 'pantaloons.com', 'ACTIVE', 'CPS', '6%', 30, 'General', datetime('now')),
          ('80106', 'HostPapa', 'hostpapa.com', 'ACTIVE', 'CPA', 'USD 35', 30, 'General', datetime('now')),
          ('80199', 'Dot & Key', 'dotandkey.com', 'ACTIVE', 'CPS', '15%', 30, 'General', datetime('now'))
      `).run();

      db.prepare(`
        INSERT OR REPLACE INTO public_deals (
          id, slug, canonical_slug, title, brand, merchant, category, sector_code,
          product_url, affiliate_url, current_price_inr, reference_price_inr, discount_percent,
          availability, verification_status, is_monetizable, product_verified, affiliate_verified,
          last_verified_at, updated_at
        ) VALUES (
          'deal_vs_heater_01', 'havells-room-heater-verified', 'havells-room-heater-verified',
          'Havells 2000W PTC Fan Room Heater', 'Havells', 'Vijay Sales', 'Electronics', 'ELECTRONICS_APPLIANCES',
          'https://www.vijaysales.com/havells-room-heater', 'https://linksredirect.com/?pub_id=1&url=https://www.vijaysales.com/havells-room-heater',
          3499, NULL, NULL, 'IN_STOCK', 'VERIFIED', 1, 1, 1, datetime('now'), datetime('now')
        )
      `).run();
    });

    it('serves /deals/sector/travel and /deals/sector/electronics with HTTP 200, index/follow, valid JSON-LD, /go/ links, UTM preference form, and zero fabricated discounts', async () => {
      const travelRes = await app.request(
        '/deals/sector/travel?utm_source=hn&utm_medium=organic&utm_campaign=dec_travel_wave'
      );
      expect(travelRes.status).toBe(200);
      const travelHtml = await travelRes.text();
      expect(travelHtml).toContain('<meta name="robots" content="index, follow">');
      expect(travelHtml).toContain('<link rel="canonical" href="https://ai-marketing-organization.onrender.com/deals/sector/travel">');
      expect(travelHtml).toContain('property="og:image"');
      expect(travelHtml).toContain('name="twitter:card"');
      expect(travelHtml).toContain('Air India');
      expect(travelHtml).toContain('/go/campaign/80101?r=s&amp;subid=sector_travel');
      expect(travelHtml).not.toContain('/go/campaign/80101?utm_source=hn');
      expect(travelHtml).toContain('action="/api/v1/public/watchlists/subscribe"');
      expect(travelHtml).toContain('value="hn"');
      expect(travelHtml).toContain('value="organic"');
      expect(travelHtml).toContain('value="dec_travel_wave"');
      expect(travelHtml).not.toContain('Dot &amp; Key');
      expect(travelHtml).not.toContain('dotandkey.com');
      // Zero fabricated discount percentages when DB has none
      expect(travelHtml).not.toContain('% off verified MRP');

      // Validate JSON-LD parses cleanly
      const jsonLdMatch = travelHtml.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
      expect(jsonLdMatch).not.toBeNull();
      const parsedLd = JSON.parse(jsonLdMatch![1]);
      expect(parsedLd['@type']).toBe('CollectionPage');
      expect(parsedLd.mainEntity['@type']).toBe('ItemList');

      // /deals/sector/electronics renders verified Vijay Sales + Havells deal without inventing MRP/discount
      const elecRes = await app.request('/deals/sector/electronics');
      expect(elecRes.status).toBe(200);
      const elecHtml = await elecRes.text();
      expect(elecHtml).toContain('<meta name="robots" content="index, follow">');
      expect(elecHtml).toContain('Havells 2000W PTC Fan Room Heater');
      expect(elecHtml).toContain('₹3,499');
      expect(elecHtml).toContain('/go/deal_vs_heater_01');
      expect(elecHtml).toContain('Vijay Sales');
      expect(elecHtml).not.toContain('% off verified MRP');
      expect(elecHtml).not.toContain('Swiss Beauty');
    });

    it('renders /deals/sector/entertainment-cards cleanly as tracking upcoming when 0 active campaigns exist, and auto-populates when BookMyShow activates', async () => {
      const emptyRes = await app.request('/deals/sector/entertainment-cards');
      expect(emptyRes.status).toBe(200);
      const emptyHtml = await emptyRes.text();
      expect(emptyHtml).toContain('Tracking upcoming verified partner offers');
      expect(emptyHtml).toContain('action="/api/v1/public/watchlists/subscribe"');

      // Activate BookMyShow in D1 — zero code changes required
      getDb().prepare(`
        INSERT OR REPLACE INTO cuelinks_campaigns (campaign_id, name, merchant_domain, status, payout_model, payout_rate, cookie_days, category, updated_at)
        VALUES ('80200', 'BookMyShow', 'bookmyshow.com', 'ACTIVE', 'CPS', '5%', 30, 'General', datetime('now'))
      `).run();

      const liveRes = await app.request('/deals/sector/entertainment-cards');
      expect(liveRes.status).toBe(200);
      const liveHtml = await liveRes.text();
      expect(liveHtml).toContain('BookMyShow');
      expect(liveHtml).toContain('/go/campaign/80200');
      expect(liveHtml).not.toContain('Tracking upcoming verified partner offers');
    });

    it('persists sectorSlug and UTM parameters through POST /api/v1/public/watchlists/subscribe', async () => {
      const subRes = await app.request('/api/v1/public/watchlists/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'buyer.travel@example.com',
          category: 'travel',
          sectorSlug: 'travel',
          maxBudgetINR: 12000,
          consentAccepted: true,
          utm_source: 'reddit',
          utm_medium: 'organic',
          utm_campaign: 'dec_travel_wave'
        })
      });
      expect(subRes.status).toBe(200);
      const body = await subRes.json();
      expect(body.success).toBe(true);
      expect(body.subscription.category).toBe('travel');
      expect(body.subscription.sectorSlug).toBe('travel');
      expect(body.subscription.utmSource).toBe('reddit');
      expect(body.subscription.utmMedium).toBe('organic');
      expect(body.subscription.utmCampaign).toBe('dec_travel_wave');
    });

    it('links populated evergreen sector hubs from homepage (/) and lists them in /sitemap.xml with lastmod while suppressing empty hubs', async () => {
      const homeRes = await app.request('/');
      expect(homeRes.status).toBe(200);
      const homeHtml = await homeRes.text();

      const sitemapRes = await app.request('/sitemap.xml');
      expect(sitemapRes.status).toBe(200);
      const sitemapXml = await sitemapRes.text();

      // Populated hubs (travel, electronics) are linked on homepage and included in /sitemap.xml
      for (const activeSlug of ['travel', 'electronics']) {
        expect(homeHtml).toContain(`/deals/sector/${activeSlug}`);
        expect(sitemapXml).toContain(
          `<loc>https://ai-marketing-organization.onrender.com/deals/sector/${activeSlug}</loc>`
        );
      }
      // Empty hubs (e.g. bfsi-cards with 0 active offers in this fixture) are excluded from /sitemap.xml
      expect(sitemapXml).not.toContain(
        `<loc>https://ai-marketing-organization.onrender.com/deals/sector/bfsi-cards</loc>`
      );
      expect(sitemapXml).toMatch(/<loc>https:\/\/ai-marketing-organization\.onrender\.com\/deals\/sector\/travel<\/loc>\s*<lastmod>\d{4}-\d{2}-\d{2}<\/lastmod>/);
    });
  });
});
