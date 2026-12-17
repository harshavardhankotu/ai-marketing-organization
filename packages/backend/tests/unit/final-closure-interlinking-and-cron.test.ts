import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { closeDb, getDb } from '../../src/db/client.js';
import { D1Client } from '../../src/db/d1-client.js';
import { apiRouter } from '../../src/routes/api.js';
import { StaticSiteGenerator } from '../../src/commission/static-site-generator.js';
import { classifyDealSectorAndCategory } from '../../src/commission/deal-category-classifier.js';
import { AutonomousDealDiscoveryEngine } from '../../src/commission/autonomous-deal-discovery-engine.js';
import {
  loadAllActiveComparisonPages,
  renderCampaignComparisonHtml,
  clearCampaignComparisonCache
} from '../../src/commission/campaign-comparison-page.js';
import { loadSectorHubData, renderSectorHubHtml } from '../../src/commission/sector-hub-page.js';
import { YouTubeReviewEnricher } from '../../src/integrations/youtube-review-enricher.js';
import { renderSiteAuditPage } from '../../src/tools/site-audit/site-audit-page.js';
import {
  getSiteFixFunnelAttributionSummarySync,
  resetSiteFixFunnelAttributionCacheForTesting
} from '../../src/tools/site-audit/sitefix-funnel-attribution.js';
import { AutomationRegistryEngine } from '../../src/automation/automation-registry-engine.js';
import { LiveSystemAuditor } from '../../src/audit/live-system-auditor.js';
import { TelegramBotAdapter } from '../../src/integrations/telegram-adapter.js';
import { IndexNowClient } from '../../src/integrations/indexnow-client.js';

describe('Final Interlinking, Conversion Trust & Cron Reliability Closure', () => {
  const originalEnv = { ...process.env };
  let tmpDir = '';

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
    process.env.DATABASE_PATH = ':memory:';
    delete process.env.CLOUDFLARE_D1_DATABASE_ID;
    delete process.env.CLOUDFLARE_API_TOKEN;
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    closeDb();
    getDb();
    D1Client.resetInstance();
    AutonomousDealDiscoveryEngine.resetInstance();
    YouTubeReviewEnricher.resetInstance();
    clearCampaignComparisonCache();
    resetSiteFixFunnelAttributionCacheForTesting();
    IndexNowClient.resetInstance();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeDb();
    process.env = { ...originalEnv };
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = '';
    }
  });

  describe('Fix 1: Cloudflare Pages fail-closed identity workflow, _redirects, and unified canonical', () => {
    it('fails deploy-cloudflare-pages.yml explicitly when identity variables are missing instead of silent success', () => {
      const workflowPath = path.resolve(process.cwd(), '../../.github/workflows/deploy-cloudflare-pages.yml');
      const altWorkflowPath = path.resolve(process.cwd(), '.github/workflows/deploy-cloudflare-pages.yml');
      const targetPath = fs.existsSync(workflowPath) ? workflowPath : altWorkflowPath;
      const yml = fs.readFileSync(targetPath, 'utf-8');

      expect(yml).toContain('MISSING_IDENTITY_CONFIG');
      expect(yml).toContain('::error::Missing required GitHub Repository Variables');
      expect(yml).toContain('exit 1');
      expect(yml).not.toContain("echo \"skip=true\"");
    });

    it('generates _redirects for /c/*, /compare/*, /sitefix, /go/*, /BingSiteAuth.xml and unifies canonical to PUBLIC_BASE_URL', async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'final-closure-pages-'));
      const outDir = path.join(tmpDir, 'out');
      const nowIso = new Date().toISOString();

      const res = await StaticSiteGenerator.getInstance().build({
        outputDir: outDir,
        config: {
          siteName: 'Verified India Deals',
          authorName: 'Editorial Desk',
          contactEmail: 'editorial@example.test',
          siteUrl: 'https://price-drop-deals-india.pages.dev',
          canonicalBaseUrl: 'https://ai-marketing-organization.onrender.com'
        },
        deals: [
          {
            id: 'deal_elec_1',
            slug: 'boat-airdopes-141',
            canonicalSlug: 'boat-airdopes-141',
            title: 'boAt Airdopes 141 Bluetooth Earbuds',
            brand: 'boAt',
            merchant: 'Croma',
            category: 'Electronics',
            subCategory: 'audio',
            sectorCode: 'SECTOR_B_ELECTRONICS',
            productUrl: 'https://www.croma.com/boat-airdopes-141',
            trackingUrl: 'https://linksredirect.com/?cid=4444&url=https%3A%2F%2Fwww.croma.com%2Fboat-airdopes-141',
            currentPriceINR: 1299,
            referencePriceINR: 4490,
            availability: 'IN_STOCK',
            productVerified: true,
            affiliateVerified: true,
            isMonetizable: true,
            verifiedCommissionRatePercent: 5,
            grossCommissionPerApprovedOrderINR: 64.95,
            affiliateNetwork: 'CUELINKS',
            lastVerifiedAt: nowIso,
            evidenceJson: { isSeedFallback: false }
          }
        ],
        requireFreshDeals: true
      });

      expect(res.success).toBe(true);
      const redirects = fs.readFileSync(path.join(outDir, '_redirects'), 'utf-8');
      expect(redirects).toContain('/c/* https://ai-marketing-organization.onrender.com/c/:splat 301');
      expect(redirects).toContain('/compare/* https://ai-marketing-organization.onrender.com/compare/:splat 301');
      expect(redirects).toContain('/sitefix https://ai-marketing-organization.onrender.com/sitefix 301');
      expect(redirects).toContain('/tools/site-audit https://ai-marketing-organization.onrender.com/tools/site-audit 301');
      expect(redirects).toContain('/go/* https://ai-marketing-organization.onrender.com/go/:splat 301');
      expect(redirects).toContain('/BingSiteAuth.xml https://ai-marketing-organization.onrender.com/BingSiteAuth.xml 301');
      expect(redirects).toContain('/revenue https://ai-marketing-organization.onrender.com/revenue 301');

      const dealsHtml = fs.readFileSync(path.join(outDir, 'deals', 'index.html'), 'utf-8');
      expect(dealsHtml).toContain('<link rel="canonical" href="https://ai-marketing-organization.onrender.com/deals">');
      expect(dealsHtml).toContain('/c/hdfc-swiggy-calculator');
      expect(dealsHtml).toContain('/c/makemytrip-vs-easemytrip');
    });
  });

  describe('Fix 2: Cuelinks campaign hydration (>150 campaigns), zero null-payout monetizable, sector reclassification, YouTube embeds, 80705 label, and hub cross-links', () => {
    it('reclassifies misrouted apparel/General items out of SECTOR_B_ELECTRONICS and keeps electronics intact', () => {
      const bag = classifyDealSectorAndCategory('Lavieworld Faux Leather Women Clutch Bag', 'General');
      expect(bag.sectorCode).toBe('SECTOR_G_LIFESTYLE');

      const shoes = classifyDealSectorAndCategory('Campus Shoes Mens Running Sneakers', 'General');
      expect(shoes.sectorCode).toBe('SECTOR_G_LIFESTYLE');

      const laptop = classifyDealSectorAndCategory('Acer Aspire Lite 12th Gen Intel Core i5 Laptop', 'General');
      expect(laptop.sectorCode).toBe('SECTOR_B_ELECTRONICS');
    });

    it('hydrates verified commission rates past LIMIT 150, forces null-payout deals isMonetizable=false, and reclassifies Lavieworld/Campus deals', async () => {
      const db = getDb();
      const nowIso = new Date().toISOString();

      // Seed 160 filler active campaigns with recent timestamps so Lavieworld/Campus fall past row 150
      const insertCamp = db.prepare(`
        INSERT INTO cuelinks_campaigns (
          campaign_id, name, merchant_domain, category, payout_model, payout_rate,
          cookie_days, status, verification_source, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'ACTIVE', 'CUELINKS_API_V3', ?, ?)
      `);
      for (let i = 1; i <= 160; i++) {
        insertCamp.run(
          String(90000 + i),
          `Filler Store ${i}`,
          `filler${i}.example.in`,
          'eCommerce',
          'CPS',
          '2%',
          30,
          nowIso,
          nowIso
        );
      }

      // Target campaigns (> row 150 or matched via domain/cid)
      insertCamp.run('58001', 'Lavieworld', 'lavieworld.com', 'Fashion', 'CPS', '15.0', 30, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
      insertCamp.run('5589', 'Campus Shoes', 'campusshoes.com', 'Footwear', 'CPS', '11.25%', 30, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');
      insertCamp.run('7366', 'Oyela', 'oyela.in', 'Fashion', 'CPS', '12%', 30, '2026-12-01T00:00:00Z', '2026-12-01T00:00:00Z');

      const insertDeal = db.prepare(`
        INSERT INTO public_deals (
          id, slug, canonical_slug, deal_kind, title, brand, merchant, category,
          sector_code, product_url, affiliate_url, current_price_inr, reference_price_inr,
          discount_percent, availability, verification_status, last_verified_at,
          is_monetizable, product_verified, affiliate_verified, evidence_json, created_at, updated_at
        ) VALUES (?, ?, ?, 'PRODUCT', ?, ?, ?, ?, ?, ?, ?, ?, ?, 40, 'IN_STOCK', 'VERIFIED', ?, 1, 1, 1, ?, ?, ?)
      `);

      // Lavieworld item wrongly stored as SECTOR_B_ELECTRONICS / General, without verifiedCommissionRatePercent in evidence_json
      insertDeal.run(
        'deal_lavie_1',
        'lavie-womens-tote-bag',
        'lavie-womens-tote-bag',
        'Lavie Women Tote Handbag',
        'Lavie',
        'Lavieworld',
        'General',
        'SECTOR_B_ELECTRONICS',
        'https://www.lavieworld.com/products/womens-tote',
        'https://linksredirect.com/?pub_id=331585&cid=58001&url=https%3A%2F%2Fwww.lavieworld.com%2Fproducts%2Fwomens-tote',
        999,
        1699,
        nowIso,
        JSON.stringify({ isSeedFallback: false }),
        nowIso,
        nowIso
      );

      // Campus Shoes item wrongly stored as SECTOR_B_ELECTRONICS / General, without verifiedCommissionRatePercent in evidence_json
      insertDeal.run(
        'deal_campus_1',
        'campus-mens-running-shoes',
        'campus-mens-running-shoes',
        'Campus Shoes Mens Running Sneakers',
        'Campus',
        'Campus Shoes',
        'General',
        'SECTOR_B_ELECTRONICS',
        'https://www.campusshoes.com/products/running-sneakers',
        'https://linksredirect.com/?pub_id=331585&cid=5589&url=https%3A%2F%2Fwww.campusshoes.com%2Fproducts%2Frunning-sneakers',
        1299,
        2199,
        nowIso,
        JSON.stringify({ isSeedFallback: false }),
        nowIso,
        nowIso
      );

      // Deal with NO matching campaign and ALL 3 payout metrics null, wrongly marked is_monetizable = 1 in DB
      insertDeal.run(
        'deal_null_payout_1',
        'unverified-payout-mixer',
        'unverified-payout-mixer',
        'Sample Unmapped Grinder Mixer',
        'SampleBrand',
        'UnknownStore',
        'Home & Kitchen',
        'SECTOR_C_HOME_APPLIANCES',
        'https://www.unknownstore.example.in/mixer',
        'https://linksredirect.com/?pub_id=331585&url=https%3A%2F%2Fwww.unknownstore.example.in%2Fmixer',
        2499,
        3999,
        nowIso,
        JSON.stringify({ isSeedFallback: false }),
        nowIso,
        nowIso
      );

      const app = new Hono();
      app.route('/api/v1', apiRouter);
      const res = await app.request('/api/v1/public/deals?limit=50');
      expect(res.status).toBe(200);
      const json = await res.json();
      const deals = json?.data?.deals || [];

      const lavieDeal = deals.find((d: any) => d.id === 'deal_lavie_1');
      expect(lavieDeal).toBeDefined();
      expect(lavieDeal.sectorCode).not.toBe('SECTOR_B_ELECTRONICS');
      expect(lavieDeal.verifiedCommissionRatePercent).toBe(15);
      expect(lavieDeal.isMonetizable).toBe(true);

      const campusDeal = deals.find((d: any) => d.id === 'deal_campus_1');
      expect(campusDeal).toBeDefined();
      expect(campusDeal.sectorCode).toBe('SECTOR_G_LIFESTYLE');
      expect(campusDeal.verifiedCommissionRatePercent).toBe(11.25);
      expect(campusDeal.isMonetizable).toBe(true);

      const nullPayoutDeal = deals.find((d: any) => d.id === 'deal_null_payout_1');
      expect(nullPayoutDeal).toBeDefined();
      expect(nullPayoutDeal.verifiedCommissionRatePercent).toBeNull();
      expect(nullPayoutDeal.grossCommissionPerApprovedOrderINR).toBeNull();
      expect(nullPayoutDeal.providerEpc7dINR).toBeNull();
      expect(nullPayoutDeal.isMonetizable).toBe(false);
    });

    it('renders cached YouTube <iframe> embeds on /c/hdfc-swiggy-calculator, labels 80705 Android App Install, and links deals <-> calculators', async () => {
      const db = getDb();
      const nowIso = new Date().toISOString();

      db.prepare(`
        INSERT INTO cuelinks_campaigns (
          campaign_id, name, merchant_domain, category, payout_model, payout_rate,
          cookie_days, status, verification_source, created_at, updated_at
        ) VALUES
          ('5507', 'HDFC Swiggy Credit Card', 'hdfcbank.com', 'Finance & Banking', 'CPL', '1200', 30, 'ACTIVE', 'CUELINKS_API_V3', ?, ?),
          ('4615', 'Axis Bank Credit Card', 'axisbank.com', 'Finance & Banking', 'CPL', '1800', 30, 'ACTIVE', 'CUELINKS_API_V3', ?, ?),
          ('3801', 'MakeMyTrip Hotels', 'makemytrip.com', 'Travel', 'CPA', '250', 30, 'ACTIVE', 'CUELINKS_API_V3', ?, ?),
          ('80705', 'EaseMyTrip App', 'play.google.com', 'Travel', 'CPI', '45', 30, 'ACTIVE', 'CUELINKS_API_V3', ?, ?)
      `).run(nowIso, nowIso, nowIso, nowIso, nowIso, nowIso, nowIso, nowIso);

      // Verified related deal for cross-link strip
      db.prepare(`
        INSERT INTO public_deals (
          id, slug, canonical_slug, deal_kind, title, brand, merchant, category,
          sector_code, product_url, affiliate_url, current_price_inr, availability,
          verification_status, last_verified_at, is_monetizable, product_verified, affiliate_verified,
          evidence_json, created_at, updated_at
        ) VALUES (
          'deal_card_ref', 'hdfc-dining-voucher', 'hdfc-dining-voucher', 'PRODUCT',
          'HDFC Verified Dining Offer Deal', 'HDFC', 'HDFC Bank', 'Finance & Banking',
          'SECTOR_E_SOFTWARE', 'https://www.hdfcbank.com/offers', 'https://linksredirect.com/?cid=5507',
          500, 'IN_STOCK', 'VERIFIED', ?, 1, 1, 1, '{}', ?, ?
        )
      `).run(nowIso, nowIso, nowIso);

      // Cached YouTube review stored under a custom event ID matching by keyword ("HDFC Swiggy Credit Card")
      db.prepare(`
        INSERT INTO durable_events (id, event_type, organization_id, business_id, payload_json, created_at)
        VALUES ('yt_custom_hdfc_swiggy', 'YOUTUBE_REVIEW_CACHED', 'org_owner_primary', 'biz_platform_aro', ?, datetime('now'))
      `).run(
        JSON.stringify([
          {
            videoId: 'dQw4w9WgXcQ',
            title: 'HDFC Swiggy Credit Card Review 2026 & Cashback Math India',
            channelTitle: 'CardWisdom India',
            videoUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
            thumbnailUrl: 'https://i.ytimg.com/vi/dQw4w9WgXcQ/hqdefault.jpg'
          }
        ])
      );

      const pages = await loadAllActiveComparisonPages({ useCache: false });
      const hdfcCalc = pages.find((p) => p.slug === 'hdfc-swiggy-calculator');
      expect(hdfcCalc).toBeDefined();
      expect(hdfcCalc!.youtubeReviews.length).toBeGreaterThanOrEqual(1);
      expect(hdfcCalc!.youtubeReviews[0].videoId).toBe('dQw4w9WgXcQ');

      const hdfcHtml = renderCampaignComparisonHtml(hdfcCalc!, { canonicalBasePath: '/c' });
      expect(hdfcHtml).toContain('https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ');
      expect(hdfcHtml).toContain('Related Calculators &amp; Card Comparisons');
      expect(hdfcHtml).not.toMatch(/\b(price\s*drop\s*deals?|coupons?|deals?)\b/i);

      const mmtVsEmt = pages.find((p) => p.shortSlug === 'makemytrip-vs-easemytrip' || p.slug === 'makemytrip-vs-easemytrip');
      expect(mmtVsEmt).toBeDefined();
      // Web-bookable MakeMyTrip (3801) MUST sort ahead of EaseMyTrip App (80705)
      expect(mmtVsEmt!.campaigns[0].campaignId).toBe('3801');
      expect(mmtVsEmt!.campaigns[1].campaignId).toBe('80705');
      expect(mmtVsEmt!.campaigns[1].name).toContain('(Android App Install)');

      const mmtHtml = renderCampaignComparisonHtml(mmtVsEmt!, { canonicalBasePath: '/c' });
      expect(mmtHtml).toContain('(Android App Install)');
      expect(mmtHtml).toContain('Mobile Play Store app install link');

      // Sector hub must link directly to relevant /c/* calculators
      const travelHubData = await loadSectorHubData('travel', { useCache: false });
      expect(travelHubData).not.toBeNull();
      const travelHubHtml = renderSectorHubHtml(
        travelHubData!,
        {
          siteUrl: 'https://ai-marketing-organization.onrender.com',
          siteName: 'Verified Deals'
        }
      );
      expect(travelHubHtml).toContain('/c/makemytrip-vs-easemytrip');
      expect(travelHubHtml).toContain('/c/air-india-vs-mmt');
    });
  });

  describe('Fix 3: Clean /tools/site-audit checkout & excluding TEST_CAPTURED/scans from siteFixCaptures', () => {
    it('removes Founding Pilot (₹1,999), /demo, Tier 2/3 upsells, and internal support email from /tools/site-audit', () => {
      const html = renderSiteAuditPage();
      expect(html).not.toContain('Founding Pilot');
      expect(html).not.toContain('1,999');
      expect(html).not.toContain('/demo');
      expect(html).not.toContain('support@ai-marketing-organization.com');
      expect(html).not.toContain('tier2OrderBumpSection');
      expect(html).not.toContain('tier3PartnerCrossSell');
      expect(html).toContain('WhatsApp &amp; Social Link Preview Cards');
      expect(html).toContain('Google Rich Result &amp; Business Info');
      expect(html).toContain("Why Google Can&apos;t Index Your Pages");
    });

    it('reports siteFixCaptures: 0 and totals.payment_captured: 0 when only TEST_CAPTURED / sandbox orders exist', async () => {
      const db = getDb();
      const nowIso = new Date().toISOString();

      db.prepare(`
        INSERT INTO site_audits (domain, target_url, business_name, performance_score, seo_score, created_at, updated_at)
        VALUES ('example.com', 'https://example.com', 'Example Store', 70, 72, ?, ?)
      `).run(nowIso, nowIso);

      db.prepare(`
        INSERT INTO universal_orders (
          id, business_id, organization_id, offer_id, customer_name, customer_email, customer_phone,
          amount_minor, currency, payment_provider, status, is_test, metadata_json, created_at, updated_at
        ) VALUES ('order_nov24_test', 'biz_platform_aro', 'org_owner_primary', 'SITEFIX_AI_PACK_V1', 'Test Buyer', 'test@example.com', '9999999999', 49900, 'INR', 'RAZORPAY', 'TEST_CAPTURED', 1, '{"mode":"TEST_SANDBOX"}', ?, ?)
      `).run(nowIso, nowIso);

      db.prepare(`
        INSERT INTO durable_events (id, event_type, organization_id, business_id, payload_json, created_at)
        VALUES ('evt_sf_test_cap', 'SITEFIX_FUNNEL_EVENT', 'org_owner_primary', 'biz_platform_aro', ?, datetime('now'))
      `).run(
        JSON.stringify({
          stage: 'payment_captured',
          orderId: 'order_nov24_test',
          orderStatus: 'TEST_CAPTURED',
          isSandbox: true,
          source: 'web'
        })
      );

      const attrSummary = getSiteFixFunnelAttributionSummarySync();
      expect(attrSummary.totals.payment_captured).toBe(0);
      expect(attrSummary.totals.capture).toBe(0);

      process.env.OWNER_API_KEY = 'test-owner-key-final-closure';
      const app = new Hono();
      app.route('/api/v1', apiRouter);
      const todayRes = await app.request('/api/v1/owner/today', {
        headers: { Authorization: 'Bearer test-owner-key-final-closure' }
      });
      expect(todayRes.status).toBe(200);
      const todayJson = await todayRes.json();
      expect(todayJson?.data?.last7DaysScoreboard?.siteFixCaptures).toBe(0);
      expect(todayJson?.data?.operatingScorecard?.producing?.siteFixPaidOrders7d).toBe(0);
    });
  });

  describe('Fix 4: Filter blocked skincare/supplement SKUs from /api/v1/public/revenue-funnel monetizedPartners', () => {
    it('blocks Plum (4957) and The Man Company (2514) while allowing compliant Electronics deals', async () => {
      const db = getDb();
      const nowIso = new Date().toISOString();

      db.prepare(`
        INSERT OR REPLACE INTO cuelinks_campaigns (
          campaign_id, name, merchant_domain, category, payout_model, payout_rate,
          cookie_days, status, verification_source, created_at, updated_at
        ) VALUES
          ('4957', 'Plum Goodness', 'plumgoodness.com', 'Health & Beauty', 'CPS', '18%', 30, 'ACTIVE', 'CUELINKS_API_V3', ?, ?),
          ('2514', 'The Man Company', 'themancompany.com', 'Health & Beauty', 'CPS', '15%', 30, 'ACTIVE', 'CUELINKS_API_V3', ?, ?),
          ('4444', 'Croma', 'croma.com', 'Electronics', 'CPS', '4%', 30, 'ACTIVE', 'CUELINKS_API_V3', ?, ?)
      `).run(nowIso, nowIso, nowIso, nowIso, nowIso, nowIso);

      db.prepare(`
        INSERT INTO public_deals (
          id, slug, canonical_slug, deal_kind, title, brand, merchant, category,
          sector_code, product_url, affiliate_url, current_price_inr, availability,
          verification_status, last_verified_at, is_monetizable, product_verified, affiliate_verified,
          evidence_json, created_at, updated_at
        ) VALUES
          ('d_plum_1', 'plum-niacinamide-serum', 'plum-niacinamide-serum', 'PRODUCT', 'Plum 10% Niacinamide Face Serum', 'Plum', 'Plum Goodness', 'Health & Beauty', 'SECTOR_G_LIFESTYLE', 'https://plumgoodness.com/serum', 'https://linksredirect.com/?pub_id=331585&subid3=4957', 499, 'IN_STOCK', 'VERIFIED', ?, 1, 1, 1, '{}', ?, ?),
          ('d_tmc_1', 'tmc-charcoal-face-wash', 'tmc-charcoal-face-wash', 'PRODUCT', 'The Man Company Charcoal Face Wash', 'The Man Company', 'The Man Company', 'Health & Beauty', 'SECTOR_G_LIFESTYLE', 'https://themancompany.com/facewash', 'https://linksredirect.com/?pub_id=331585&subid3=2514', 349, 'IN_STOCK', 'VERIFIED', ?, 1, 1, 1, '{}', ?, ?),
          ('d_croma_1', 'croma-usb-hub', 'croma-usb-hub', 'PRODUCT', 'Croma Type-C USB Hub Adapter', 'Croma', 'Croma', 'Electronics', 'SECTOR_B_ELECTRONICS', 'https://croma.com/usb-hub', 'https://linksredirect.com/?pub_id=331585&subid3=4444', 1299, 'IN_STOCK', 'VERIFIED', ?, 1, 1, 1, '{}', ?, ?)
      `).run(nowIso, nowIso, nowIso, nowIso, nowIso, nowIso, nowIso, nowIso, nowIso);

      const app = new Hono();
      app.route('/api/v1', apiRouter);
      const res = await app.request('/api/v1/public/revenue-funnel');
      expect(res.status).toBe(200);
      const json = await res.json();
      const partners = json?.data?.monetizedPartners || [];

      expect(partners.some((p: any) => Number(p.campaignId) === 4444)).toBe(true);
      expect(partners.some((p: any) => Number(p.campaignId) === 4957 || /plum/i.test(p.name))).toBe(false);
      expect(partners.some((p: any) => Number(p.campaignId) === 2514 || /man company/i.test(p.name))).toBe(false);
    });
  });

  describe('Fix 5: Bound hanging cron workflows & IndexNow timestamp update', () => {
    it('daily_commercial_summary skips Telegram snapshot/join-request network calls cleanly', async () => {
      const snapSpy = vi.spyOn(TelegramBotAdapter.getInstance(), 'captureMemberSnapshot');
      const joinSpy = vi.spyOn(TelegramBotAdapter.getInstance(), 'approveExpiredPendingJoinRequests');
      vi.spyOn(LiveSystemAuditor.getInstance(), 'sendDailyOwnerAuditDigest').mockResolvedValue({
        sent: false,
        channel: 'SKIPPED_IN_TEST'
      });

      const engine = AutomationRegistryEngine.getInstance();
      const exec = await engine.executeWorkflow('daily_commercial_summary', { triggeredBy: 'CLOUDFLARE_CRON' });

      expect(exec.status).toBe('COMPLETED');
      expect(exec.errorMessage).toBeNull();
      expect(snapSpy).not.toHaveBeenCalled();
      expect(joinSpy).not.toHaveBeenCalled();
    });

    it('quota_health_checks runs fast DB-only health check when D1 cron cycle is active without external HTTP self-fetches', async () => {
      const fetchSpy = vi.fn();
      vi.stubGlobal('fetch', fetchSpy);
      const d1 = D1Client.getInstance();
      d1.startBackgroundCycle(3000);
      try {
        const engine = AutomationRegistryEngine.getInstance();
        const exec = await engine.executeWorkflow('quota_health_checks', { triggeredBy: 'CLOUDFLARE_CRON' });

        expect(fetchSpy).not.toHaveBeenCalled();
        expect(['COMPLETED', 'NO_ACTION_DUE']).toContain(exec.status);
        expect((exec.resultSummary as any)?.storefrontSelfCheck?.mode).toBe('FAST_IN_PROCESS_DB_ONLY');
      } finally {
        d1.endBackgroundCycle();
      }
    });

    it('daily_market_demand_research returns clean resumable PARTIAL with retryCount=0 when D1 cycle budget headroom is tight', async () => {
      const d1 = D1Client.getInstance();
      d1.startBackgroundCycle(3000);
      // Consume 1,550 rows in cycle so the <1,500 headroom guard stops cleanly before heavy discovery
      d1.recordCycleUsage(1550, 0, true);
      try {
        const engine = AutomationRegistryEngine.getInstance();
        const exec = await engine.executeWorkflow('daily_market_demand_research', { triggeredBy: 'CLOUDFLARE_CRON' });

        expect(exec.status).toBe('PARTIAL');
        expect(exec.errorMessage).toBeNull();
        expect((exec.resultSummary as any)?.chunkedResumable).toBe(true);
        expect((exec.resultSummary as any)?.stoppedBySoftBudget).toBe(true);
      } finally {
        d1.endBackgroundCycle();
      }
    });

    it('IndexNow upsert updates created_at = datetime(now) on conflict', async () => {
      process.env.INDEXNOW_KEY = '8796ea9c0a59476eb97ae0f618c1bcd4';
      const fetchMock = vi.fn().mockResolvedValue(new Response('', { status: 200 }));

      const client = IndexNowClient.getInstance();
      const db = getDb();
      const todayBatchId = `indexnow_daily_batch_${new Date().toISOString().slice(0, 10).replace(/-/g, '')}`;
      // Pre-insert same PK id with stale 2026-01-01 timestamp so ON CONFLICT(id) DO UPDATE fires
      db.prepare(`
        INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
        VALUES (?, 'INDEXNOW_BATCH_STALE_SEED', 'org_owner_primary', '{"submittedCount":1}', '2026-01-01 00:00:00')
      `).run(todayBatchId);

      const res = await client.submitDailyBatch(['https://ai-marketing-organization.onrender.com/c/hdfc-swiggy-calculator'], {
        siteUrl: 'https://ai-marketing-organization.onrender.com',
        bypassDailyCap: false,
        allowOutsideRender: true,
        fetchFn: fetchMock as any
      });

      expect(res.submitted).toBe(true);
      const updated = db.prepare(`SELECT created_at FROM durable_events WHERE id = ?`).get(todayBatchId) as { created_at: string };
      expect(updated.created_at).not.toBe('2026-01-01 00:00:00');
    });
  });
});
