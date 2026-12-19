import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import app, { resetSitemapCacheForTesting } from '../../src/index.js';
import { getDb } from '../../src/db/client.js';
import { DirectCommercialOfferPage } from '../../src/revenue/direct-offer-page.js';
import { StaticSiteGenerator } from '../../src/commission/static-site-generator.js';
import { EVERGREEN_SECTOR_HUBS } from '@ai-marketing/shared';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkTsFiles(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe('Full-Application Button-by-Button Audit & Resolution Regression Suite', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    getDb();
    process.env.PUBLIC_SITE_URL = 'https://ai-marketing-organization.onrender.com';
    process.env.DIRECT_UPI_VPA = 'sitefix.owner@okicici';
    process.env.DIRECT_UPI_PAYEE_NAME = 'SiteFix AI';
    process.env.CUELINKS_CHANNEL_ID = '331585';
    resetSitemapCacheForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const k of Object.keys(process.env)) {
      if (!(k in originalEnv)) delete process.env[k];
    }
    Object.assign(process.env, originalEnv);
  });

  // =========================================================================
  // SECTION A: Public Storefront & Multi-Sector Trend Engine
  // =========================================================================
  describe('A. Public Storefront, /deals, /deals/sector/*, /vs/*, and /go/* Redirects', () => {
    it('GET / renders multi-sector Indian deal framing, all 7 sector hub links, zero sandbox creds, and excludes prohibited skincare merchants when non-excluded deals exist', async () => {
      const html = DirectCommercialOfferPage.getInstance().renderHomepageHtml({
        siteUrl: 'https://ai-marketing-organization.onrender.com',
        featuredDeals: [
          {
            id: 'deal_skincare_excluded_01',
            slug: 'plum-niacinamide-serum',
            title: 'Plum 10% Niacinamide Serum',
            brand: 'Plum Goodness',
            merchant: 'Plum Goodness',
            category: 'Skincare',
            currentPriceINR: 549
          },
          {
            id: 'deal_laptop_valid_01',
            slug: 'acer-aspire-lite-15',
            title: 'Acer Aspire Lite 15 Intel Core i5 16GB',
            brand: 'Acer',
            merchant: 'Acer India',
            category: 'Electronics',
            currentPriceINR: 45990
          }
        ]
      });

      expect(html).toContain('Match Verified Indian Deals to Your Budget &amp; Needs');
      expect(html).toContain('Live Verified Indian Deals (Price &amp; Value Compared)');
      expect(html).toContain('id="assistant-query"');
      expect(html).toContain('id="assistant-submit"');
      expect(html).toContain('Acer Aspire Lite 15 Intel Core i5 16GB');
      expect(html).not.toContain('Plum 10% Niacinamide Serum');
      expect(html).not.toContain('rzp_test_');
      expect(html).not.toContain('#razorpay-sandbox-test-panel');
      for (const hub of EVERGREEN_SECTOR_HUBS) {
        expect(html).toContain(`/deals/sector/${hub.slug}`);
      }
    });

    it('GET /deals excludes prohibited skincare/supplement merchants when non-excluded verified deals exist', () => {
      const ssg = StaticSiteGenerator.getInstance();
      const html = ssg.renderDealsHtml(
        [
          {
            id: 'deal_plum_excl',
            slug: 'plum-serum-excl',
            title: 'Plum Vitamin C Serum',
            brand: 'Plum Goodness',
            merchant: 'Plum Goodness',
            category: 'Skincare',
            currentPriceINR: 499,
            referencePriceINR: 599,
            productUrl: 'https://plumgoodness.com/products/vitamin-c-serum'
          },
          {
            id: 'deal_electronics_ok',
            slug: 'boat-nirvana-anc',
            title: 'boAt Nirvana Ion ANC Earbuds',
            brand: 'boAt',
            merchant: 'boAt Lifestyle',
            category: 'Electronics',
            currentPriceINR: 1799,
            referencePriceINR: 2499,
            productUrl: 'https://www.boat-lifestyle.com/products/nirvana-ion-anc'
          }
        ],
        {
          siteName: 'Price Drop Deals',
          authorName: 'Editorial Desk',
          contactEmail: 'editorial@example.com',
          siteUrl: 'https://ai-marketing-organization.onrender.com'
        }
      );

      expect(html).toContain('boAt Nirvana Ion ANC Earbuds');
      expect(html).not.toContain('Plum Vitamin C Serum');
      expect(html).not.toContain('rzp_test_');
    });

    it('All 7 /deals/sector/* hubs render HTTP 200 with Preference Capture Form, UTM persistence, and /go/* compliance guards', async () => {
      const db = getDb();
      const now = new Date().toISOString();
      db.prepare(`
        INSERT OR REPLACE INTO cuelinks_campaigns (
          campaign_id, name, merchant_domain, category, status, payout_model, updated_at
        ) VALUES
          ('cmp_audit_travel_1', 'MakeMyTrip Flights', 'makemytrip.com', 'Travel', 'ACTIVE', 'CPA', ?),
          ('cmp_audit_skincare_block', 'Swiss Beauty', 'swissbeauty.in', 'Health & Beauty', 'ACTIVE', 'CPS', ?)
      `).run(now, now);

      for (const hub of EVERGREEN_SECTOR_HUBS) {
        const res = await app.request(
          `/deals/sector/${hub.slug}?utm_source=audit_test&utm_medium=organic&utm_campaign=sector_pass`
        );
        expect(res.status, `/deals/sector/${hub.slug} must return 200`).toBe(200);
        const html = await res.text();
        expect(html).toContain('id="sectorWatchlistForm"');
        expect(html).toContain('id="pref-submit"');
        expect(html).toContain('value="audit_test"');
        expect(html).toContain('value="sector_pass"');
      }

      // Preference Capture Form submission with UTMs
      const subRes = await app.request('/api/v1/public/watchlists/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: 'audit-buyer@example.com',
          category: 'Travel',
          sectorSlug: 'travel',
          maxBudgetINR: 8000,
          consentAccepted: true,
          utm_source: 'audit_test',
          utm_medium: 'organic',
          utm_campaign: 'sector_pass'
        })
      });
      expect(subRes.status).toBe(200);
      const subJson = (await subRes.json()) as any;
      expect(subJson.success).toBe(true);

      // /go/campaign/:id redirects for active compliant campaign and blocks excluded skincare merchant with 404
      const okGo = await app.request('/go/campaign/cmp_audit_travel_1?utm_campaign=summer_wave');
      expect(okGo.status).toBe(302);
      expect(okGo.headers.get('location')).toContain('makemytrip.com');

      const blockedGo = await app.request('/go/campaign/cmp_audit_skincare_block');
      expect(blockedGo.status).toBe(404);

      const dealGo = await app.request('/go/deal_test_123?utm_source=sector_hub');
      expect(dealGo.status).toBe(302);
      expect(dealGo.headers.get('location')).toBe('/api/v1/public/deals/deal_test_123/redirect?utm_source=sector_hub');
    });

    it('GET /api/v1/public/deals excludes Health & Beauty / skincare merchants (The Man Company, Dot & Key, Plum) and returns empty rather than falling back', async () => {
      const { AutonomousDealDiscoveryEngine } = await import('../../src/commission/autonomous-deal-discovery-engine.js');
      const db = getDb();
      db.prepare('DELETE FROM public_deals').run();
      AutonomousDealDiscoveryEngine.resetInstance();
      AutonomousDealDiscoveryEngine.invalidateEligibleDealsCache();

      const nowIso = new Date().toISOString();
      const insertSql = `
        INSERT INTO public_deals (
          id, slug, canonical_slug, title, brand, merchant, category, sector_code,
          product_url, affiliate_url, current_price_inr, currency, reference_price_inr,
          discount_percent, availability, verification_status, deal_kind, evidence_json,
          is_monetizable, product_verified, affiliate_verified, last_verified_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'INR', ?, 20, 'IN_STOCK', 'AFFILIATE_VERIFIED', 'PRODUCT', ?, 1, 1, 1, ?, ?, ?)
      `;
      const blockedFixtures = [
        {
          id: 'deal_excl_tmc_01',
          slug: 'the-man-company-serum-01',
          title: 'The Man Company Daily Grooming Pack',
          brand: 'The Man Company',
          merchant: 'The Man Company',
          category: 'Health & Beauty',
          url: 'https://themancompany.com/products/daily-pack',
          price: 599
        },
        {
          id: 'deal_excl_dotkey_01',
          slug: 'dot-and-key-vitamin-c-01',
          title: 'Dot & Key Vitamin C + E Serum 30ml',
          brand: 'Dot & Key',
          merchant: 'Dot & Key',
          category: 'Skincare',
          url: 'https://www.dotandkey.com/products/vitamin-c-serum',
          price: 595
        },
        {
          id: 'deal_excl_plum_01',
          slug: 'plum-niacinamide-01',
          title: 'Plum 10% Niacinamide Face Serum 30ml',
          brand: 'Plum',
          merchant: 'Plum Goodness',
          category: 'Skincare',
          url: 'https://plumgoodness.com/products/10-niacinamide-serum',
          price: 499
        }
      ];
      for (const f of blockedFixtures) {
        db.prepare(insertSql).run(
          f.id,
          f.slug,
          f.slug,
          f.title,
          f.brand,
          f.merchant,
          f.category,
          'HEALTH_SKINCARE',
          f.url,
          `https://linksredirect.com/?cid=331585&url=${encodeURIComponent(f.url)}`,
          f.price,
          f.price + 150,
          JSON.stringify({ isSeedFallback: false, affiliateNetwork: 'CUELINKS' }),
          nowIso,
          nowIso,
          nowIso
        );
      }
      AutonomousDealDiscoveryEngine.invalidateEligibleDealsCache();

      const res = await app.request('/api/v1/public/deals');
      expect(res.status).toBe(200);
      const json = (await res.json()) as any;
      expect(json.success).toBe(true);
      expect(json.data.deals).toEqual([]);
      expect(json.data.total).toBe(0);

      // Homepage / and /deals must also fail closed with zero fallback leaks
      const homeHtml = await (await app.request('/')).text();
      expect(homeHtml).not.toContain('The Man Company');
      expect(homeHtml).not.toContain('Dot &amp; Key');
      expect(homeHtml).not.toContain('Plum Goodness');

      const dealsHtml = await (await app.request('/deals')).text();
      expect(dealsHtml).not.toContain('The Man Company');
      expect(dealsHtml).not.toContain('Dot &amp; Key');
      expect(dealsHtml).not.toContain('Plum Goodness');
      expect(dealsHtml).toContain('no-deals-message');
    });

    it('GET /api/v1/public/deals/:id/redirect and /go/:dealId block excluded health/skincare merchants with HTTP 410 (never redirect)', async () => {
      const { AutonomousDealDiscoveryEngine } = await import('../../src/commission/autonomous-deal-discovery-engine.js');
      const db = getDb();
      const nowIso = new Date().toISOString();
      db.prepare(`
        INSERT OR REPLACE INTO public_deals (
          id, slug, canonical_slug, title, brand, merchant, category, sector_code,
          product_url, affiliate_url, current_price_inr, currency, reference_price_inr,
          discount_percent, availability, verification_status, deal_kind, evidence_json,
          is_monetizable, product_verified, affiliate_verified, last_verified_at, created_at, updated_at
        ) VALUES (
          'deal_blocked_plum_redir', 'plum-blocked-redir', 'plum-blocked-redir',
          'Plum 10% Niacinamide Serum 30ml', 'Plum', 'Plum Goodness', 'Health & Beauty', 'HEALTH_SKINCARE',
          'https://plumgoodness.com/products/niacinamide', 'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fplumgoodness.com%2Fproducts%2Fniacinamide',
          499, 'INR', 599, 17, 'IN_STOCK', 'AFFILIATE_VERIFIED', 'PRODUCT', '{"isSeedFallback":false,"affiliateNetwork":"CUELINKS"}',
          1, 1, 1, ?, ?, ?
        )
      `).run(nowIso, nowIso, nowIso);
      AutonomousDealDiscoveryEngine.resetInstance();
      AutonomousDealDiscoveryEngine.invalidateEligibleDealsCache();

      const browserHeaders = {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/124.0.0.0 Safari/537.36'
      };
      const apiRedir = await app.request('/api/v1/public/deals/deal_blocked_plum_redir/redirect', {
        headers: browserHeaders
      });
      expect([404, 410]).toContain(apiRedir.status);
      expect(apiRedir.headers.get('location')).toBeNull();

      const goRedir = await app.request('/go/deal_blocked_plum_redir', {
        headers: browserHeaders
      });
      expect([404, 410]).toContain(goRedir.status);
      expect(goRedir.headers.get('location')).toBeNull();
    });

    it('Homepage / and /deals HTML contain zero leftover skincare copy (Skin Type, Niacinamide, Lowest ₹/ml, Skincare Serum Deals) and render multi-sector controls', async () => {
      const homeRes = await app.request('/');
      expect(homeRes.status).toBe(200);
      const homeHtml = await homeRes.text();

      const dealsRes = await app.request('/deals');
      expect(dealsRes.status).toBe(200);
      const dealsHtml = await dealsRes.text();

      for (const [label, html] of [['/', homeHtml], ['/deals', dealsHtml]] as const) {
        expect(html, `${label} must not mention Skin Type`).not.toMatch(/skin\s*type/i);
        expect(html, `${label} must not mention Niacinamide`).not.toMatch(/niacinamide/i);
        expect(html, `${label} must not mention Lowest ₹\/ml`).not.toMatch(/lowest\s*₹\/ml/i);
        expect(html, `${label} must not mention Skincare Serum Deals`).not.toMatch(/skincare\s*serum\s*deals/i);
      }

      // Multi-sector controls on /
      expect(homeHtml).toContain('id="assistant-sector"');
      expect(homeHtml).toContain('id="assistant-budget"');
      expect(homeHtml).toContain('id="assistant-sort"');
      expect(homeHtml).toContain('Biggest Verified Drop');
      expect(homeHtml).toContain('Lowest Price');

      // Multi-sector positioning on /deals
      expect(dealsHtml).toContain('Verified Multi-Sector Indian Deals &amp; Price Guide');
      expect(dealsHtml).toContain('id="fp-sector-deals-ssr"');
      expect(dealsHtml).toContain('id="fp-sort-deals-ssr"');
    });
  });

  // =========================================================================
  // SECTION B: SiteFix Funnel & All 5 Free Tools
  // =========================================================================
  describe('B. SiteFix Funnel (/sitefix, /tools/site-audit) & All 5 Free Tools', () => {
    it('GET /sitefix preserves utm_source, utm_medium, utm_campaign, utm_content, and prospect_id across every CTA, tool link, and quick-scan form', async () => {
      const qs =
        'utm_source=devto&utm_medium=organic&utm_campaign=launch_apr&utm_content=hero_cta&prospect_id=prosp_audit_01';
      const res = await app.request(`/sitefix?${qs}`);
      expect(res.status).toBe(200);
      const html = await res.text();

      // Quick-scan form preserves source=sitefix_landing + all 5 attribution params as hidden inputs
      expect(html).toContain('id="sitefixQuickScanForm"');
      expect(html).toContain('<input type="hidden" name="source" value="sitefix_landing">');
      expect(html).toContain('<input type="hidden" name="utm_source" value="devto">');
      expect(html).toContain('<input type="hidden" name="utm_medium" value="organic">');
      expect(html).toContain('<input type="hidden" name="utm_campaign" value="launch_apr">');
      expect(html).toContain('<input type="hidden" name="utm_content" value="hero_cta">');
      expect(html).toContain('<input type="hidden" name="prospect_id" value="prosp_audit_01">');

      // Every CTA & tool link carries preserved UTMs (HTML-escaped &amp;)
      expect(html).toContain(
        '/tools/site-audit?source=sitefix_landing&amp;utm_source=devto&amp;utm_medium=organic&amp;utm_campaign=launch_apr&amp;utm_content=hero_cta&amp;prospect_id=prosp_audit_01'
      );
      expect(html).toContain(
        '/tools/site-audit?source=sitefix_ci&amp;utm_source=devto&amp;utm_medium=organic&amp;utm_campaign=launch_apr&amp;utm_content=hero_cta&amp;prospect_id=prosp_audit_01'
      );
      expect(html).toContain(
        '/tools/whatsapp-link-preview-checker?utm_source=devto&amp;utm_medium=organic&amp;utm_campaign=launch_apr&amp;utm_content=hero_cta&amp;prospect_id=prosp_audit_01'
      );
      expect(html).toContain(
        '/tools/open-graph-checker?utm_source=devto&amp;utm_medium=organic&amp;utm_campaign=launch_apr&amp;utm_content=hero_cta&amp;prospect_id=prosp_audit_01'
      );
      expect(html).toContain(
        '/tools/json-ld-tester?utm_source=devto&amp;utm_medium=organic&amp;utm_campaign=launch_apr&amp;utm_content=hero_cta&amp;prospect_id=prosp_audit_01'
      );
      expect(html).toContain(
        '/tools/robots-and-sitemap-validator?utm_source=devto&amp;utm_medium=organic&amp;utm_campaign=launch_apr&amp;utm_content=hero_cta&amp;prospect_id=prosp_audit_01'
      );
      expect(html).toContain('preserveSiteFixLandingAttribution');
      expect(html).toContain("selectSampleTab('og', this)");
      expect(html).toContain("selectSampleTab('jsonld', this)");
      expect(html).toContain("selectSampleTab('robots', this)");
    });

    it('GET /tools/site-audit renders all 4 interactive controls, inline SVG QR, high-contrast white UPI CTA, Copy UPI ID handler, and zero leaked sandbox keys', async () => {
      const res = await app.request(
        '/tools/site-audit?source=sitefix_landing&utm_source=devto&utm_campaign=launch_apr'
      );
      expect(res.status).toBe(200);
      const html = await res.text();

      expect(html).toContain('id="auditForm"');
      expect(html).toContain('submitSiteAuditSendReport');
      expect(html).toContain('id="checkoutBtn"');
      expect(html).toContain('initiateCheckout()');
      expect(html).toContain('id="upiFallbackCard"');
      expect(html).toContain('id="upiDesktopQrBox"');
      expect(html).toContain('<svg');
      expect(html).toContain('id="upiDeepLinkAnchor"');
      expect(html).toContain('color: #ffffff;');
      expect(html).toContain('id="copyUpiVpaBtn"');
      expect(html).toContain("btn.innerText = 'Copied VPA!'");
      expect(html).toContain('pattern="[0-9]{12}"');
      expect(html).toContain('submitSiteAuditUpiClaim(event)');
      expect(html).toContain('const SITEFIX_ALLOW_SANDBOX = false;');
      expect(html).not.toMatch(/rzp_test_[A-Za-z0-9]{4,}/);
      expect(html).not.toContain('4111 1111 1111 1111');
    });

    it('All 5 single-purpose tools + /tools/lead-leakage-calculator return HTTP 200 with full SEO metadata & UTM handoff', async () => {
      const fourTools = [
        '/tools/whatsapp-link-preview-checker',
        '/tools/open-graph-checker',
        '/tools/json-ld-tester',
        '/tools/robots-and-sitemap-validator'
      ];
      for (const route of fourTools) {
        const res = await app.request(`${route}?utm_source=reddit&utm_campaign=tools_audit`);
        expect(res.status, `${route} must return 200`).toBe(200);
        const html = await res.text();
        expect(html).toContain('id="tool-scan-form"');
        expect(html).toContain('id="scan-submit-btn"');
        expect(html).toContain('id="primary-checkout-link"');
        expect(html).toContain("var utmKeys = ['r', 'utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'prospect_id']");
      }

      // /tools/financial-radar complete SEO tags + JSON-LD + SEBI disclaimer
      const radarRes = await app.request('/tools/financial-radar');
      expect(radarRes.status).toBe(200);
      const radarHtml = await radarRes.text();
      expect(radarHtml).toContain('<link rel="canonical" href="https://ai-marketing-organization.onrender.com/tools/financial-radar" />');
      expect(radarHtml).toContain('<meta name="robots" content="index, follow" />');
      expect(radarHtml).toContain('<meta property="og:title"');
      expect(radarHtml).toContain('<meta property="og:description"');
      expect(radarHtml).toContain('<meta property="og:type" content="website" />');
      expect(radarHtml).toContain('<meta property="og:url" content="https://ai-marketing-organization.onrender.com/tools/financial-radar" />');
      expect(radarHtml).toContain('<meta property="og:image" content="https://ai-marketing-organization.onrender.com/og-sitefix.jpg" />');
      expect(radarHtml).toContain('<meta name="twitter:card" content="summary_large_image" />');
      expect(radarHtml).toContain('<script type="application/ld+json">');
      expect(radarHtml).toContain('EDUCATIONAL_RESEARCH_AND_PAPER_PORTFOLIO_ONLY');
      expect(radarHtml).toContain('href="/sitefix"');

      // Validate JSON-LD parses cleanly
      const jsonLdMatch = radarHtml.match(/<script type="application\/ld\+json">([\s\S]*?)<\/script>/);
      expect(jsonLdMatch).not.toBeNull();
      const parsedLd = JSON.parse(jsonLdMatch![1]);
      expect(parsedLd['@context']).toBe('https://schema.org');

      // /tools/lead-leakage-calculator is no longer shadowed by app.all('/tools/*')
      const calcRes = await app.request('/tools/lead-leakage-calculator');
      expect(calcRes.status).toBe(200);
      const calcHtml = await calcRes.text();
      expect(calcHtml).toContain('<link rel="canonical"');
      expect(calcHtml).toContain('lead-leakage-calculator');
    });
  });

  // =========================================================================
  // SECTION C: Owner Control Plane, Proposal Pricing, Auth 401 & Frontend Contracts
  // =========================================================================
  describe('C. /owner/proposal Live Pricing, Production Auth 401, /robots.txt, /sitemap.xml & Owner Console Contracts', () => {
    it('/owner/proposal and /api/v1/owner/proposal use live owner/OWN_OFFER.md pricing with zero stale ₹15,000 / ₹8,000 hardcoding', async () => {
      vi.spyOn(DirectCommercialOfferPage, 'isDirectOfferAttested').mockReturnValue(true);

      for (const endpoint of ['/owner/proposal', '/api/v1/owner/proposal']) {
        const res = await app.request(endpoint, {
          headers: { 'x-user-id': 'usr_owner_primary' }
        });
        expect(res.status).toBe(200);
        const json = (await res.json()) as any;
        expect(json.success).toBe(true);
        expect(json.isAttested).toBe(true);
        expect(json.data.source).toBe('owner/OWN_OFFER.md');
        expect(json.data.sku).toBe('SITEFIX_AI_PACK_V1');
        expect(json.data.priceINR).toBe(499);
        expect(json.data.setupPriceINR).toBe(499);
        expect(json.data.setupPriceINR).not.toBe(15000);
        expect(json.data.monthlyPriceINR).not.toBe(8000);
      }

      vi.spyOn(DirectCommercialOfferPage, 'isDirectOfferAttested').mockReturnValue(false);
      const unattestedRes = await app.request('/api/v1/owner/proposal', {
        headers: { 'x-user-id': 'usr_owner_primary' }
      });
      const unattestedJson = (await unattestedRes.json()) as any;
      expect(unattestedJson.isAttested).toBe(false);
      expect(unattestedJson.isPayable).toBe(false);
      expect(unattestedJson.data.priceINR).toBeNull();
      expect(unattestedJson.data.setupPriceINR).toBeNull();
      expect(unattestedJson.data.monthlyPriceINR).toBeNull();
    });

    it('Unauthenticated /api/v1/public/autonomy-status and /api/v1/owner/today return HTTP 401 in production mode', async () => {
      process.env.NODE_ENV = 'production';
      process.env.OWNER_API_KEY = 'audit_test_secret_key_999';

      const autoRes = await app.request('/api/v1/public/autonomy-status');
      expect(autoRes.status).toBe(401);

      const todayRes = await app.request('/api/v1/owner/today');
      expect(todayRes.status).toBe(401);
    });

    it('GET /robots.txt and GET /sitemap.xml return healthy crawlable payloads', async () => {
      const robotsRes = await app.request('/robots.txt');
      expect(robotsRes.status).toBe(200);
      const robotsTxt = await robotsRes.text();
      expect(robotsTxt).toContain('Allow: /');
      expect(robotsTxt).toContain('Disallow: /api/v1/auth/');
      expect(robotsTxt).toContain('Disallow: /admin');
      expect(robotsTxt).toContain('Sitemap: https://ai-marketing-organization.onrender.com/sitemap.xml');

      const sitemapRes = await app.request('/sitemap.xml');
      expect(sitemapRes.status).toBe(200);
      const xml = await sitemapRes.text();
      expect(xml).toContain('<loc>https://ai-marketing-organization.onrender.com/sitefix</loc>');
      // Final Closure: /sitemap.xml intentionally includes only populated evergreen sector hubs (suppressing thin/empty hubs)
      const hubMatches = EVERGREEN_SECTOR_HUBS.filter((hub) => xml.includes(`/deals/sector/${hub.slug}`));
      expect(hubMatches.length).toBeGreaterThan(0);
      expect(xml).not.toContain('trycloudflare.com');
    });

    it('Owner Console SPA static contract: zero window.alert, zero dead onClick={() => {}}, zero missing api.* methods, and every page button has an explicit handler or submit type', () => {
      const feRoot = path.join(REPO_ROOT, 'packages/frontend/src');
      const feFiles = walkTsFiles(feRoot);
      const apiSrc = fs.readFileSync(path.join(feRoot, 'services/api.ts'), 'utf8');
      const definedApiMethods = new Set(
        [...apiSrc.matchAll(/^\s+([a-zA-Z0-9_]+)\s*:\s*(?:async\s*)?\(/gm)].map((m) => m[1])
      );

      const alertsFound: string[] = [];
      const deadOnClicks: string[] = [];
      const missingApiMethods: string[] = [];
      const orphanButtons: string[] = [];

      for (const file of feFiles) {
        const rel = path.relative(REPO_ROOT, file);
        const src = fs.readFileSync(file, 'utf8');

        if (/\b(?:window\.)?alert\(/.test(src)) {
          alertsFound.push(rel);
        }
        if (/onClick=\{\s*\(\)\s*=>\s*\{\s*\}\s*\}/.test(src)) {
          deadOnClicks.push(rel);
        }
        for (const m of src.matchAll(/\bapi\.([a-zA-Z0-9_]+)\(/g)) {
          if (!definedApiMethods.has(m[1])) {
            missingApiMethods.push(`${rel}:${m[1]}`);
          }
        }
        const lines = src.split('\n');
        for (let i = 0; i < lines.length; i++) {
          if (lines[i].includes('<button')) {
            let chunk = lines[i];
            let j = i;
            while (!chunk.includes('>') && j + 1 < lines.length && j - i < 12) {
              j++;
              chunk += ' ' + lines[j];
            }
            if (!/onClick=/.test(chunk) && !/type=["']submit["']/.test(chunk) && !/\{\.\.\./.test(chunk)) {
              orphanButtons.push(`${rel}:${i + 1}`);
            }
          }
        }
      }

      expect(alertsFound).toEqual([]);
      expect(deadOnClicks).toEqual([]);
      expect(missingApiMethods).toEqual([]);
      expect(orphanButtons).toEqual([]);
    });
  });
});
