import { describe, it, expect, beforeEach, afterEach } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_PATH = ':memory:';
});

import { vi } from 'vitest';
import { getDb, closeDb } from '../../src/db/client.js';
import { StaticSiteGenerator } from '../../src/commission/static-site-generator.js';
import { BuyerTargetingEngine } from '../../src/commerce/buyer-targeting-engine.js';
import { SystemReadinessEngine } from '../../src/control-plane/system-readiness.js';
import { renderSiteAuditPage } from '../../src/tools/site-audit/site-audit-page.js';

describe('PR #120 — Conversion Loop, Dual-Track Indexing, Cuelinks Hydration & Audit Closure', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    closeDb();
    getDb();
    BuyerTargetingEngine.resetInstance();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it('1) GET /public/watchlists/confirm returns branded HTML for browsers and JSON for API clients', async () => {
    process.env.WATCHLIST_SIGNING_SECRET = 'test_watchlist_secret_120';
    const { apiRouter } = await import('../../src/routes/api.js');
    const engine = BuyerTargetingEngine.getInstance();
    const { confirmToken } = await engine.subscribeWithTokens({
      channel: 'email',
      contact: 'shopper120@example.com',
      category: 'Skincare',
      maxBudgetINR: 800
    });

    // Browser Accept: text/html -> branded HTML page
    const htmlRes = await apiRouter.request(`/public/watchlists/confirm?token=${encodeURIComponent(confirmToken)}`, {
      method: 'GET',
      headers: { Accept: 'text/html,application/xhtml+xml' }
    });
    expect(htmlRes.status).toBe(200);
    expect(htmlRes.headers.get('content-type')).toContain('text/html');
    const html = await htmlRes.text();
    expect(html).toContain('Price Drop Deals');
    expect(html).toContain('Browse Verified Deals');
    expect(html).toContain('1-click unsubscribe');

    // API Accept: application/json -> JSON response
    const { confirmToken: token2 } = await engine.subscribeWithTokens({
      channel: 'email',
      contact: 'api120@example.com',
      category: 'Laptops',
      maxBudgetINR: 45000
    });
    const jsonRes = await apiRouter.request(`/public/watchlists/confirm?token=${encodeURIComponent(token2)}`, {
      method: 'GET',
      headers: { Accept: 'application/json' }
    });
    expect(jsonRes.status).toBe(200);
    const jsonBody: any = await jsonRes.json();
    expect(jsonBody.success).toBe(true);
    expect(jsonBody.confirmed).toBe(true);
  });

  it('2) Campaign invite CTA wiring uses PUBLIC_TELEGRAM_CAMPAIGN_INVITE_URL when configured', async () => {
    process.env.PUBLIC_TELEGRAM_CAMPAIGN_INVITE_URL = 'https://t.me/+TrackedInvite120';
    const ssgHtml = StaticSiteGenerator.getInstance().renderTelegramAudienceCtaBarHtml('deals_page');
    expect(ssgHtml).toContain('https://t.me/+TrackedInvite120');

    const { apiRouter } = await import('../../src/routes/api.js');
    const statusRes = await apiRouter.request('/integrations/telegram/status', { method: 'GET' });
    expect(statusRes.status).toBe(200);
    const statusJson: any = await statusRes.json();
    expect(statusJson.publicTelegramCampaignInviteUrl).toBe('https://t.me/+TrackedInvite120');
  });

  it('3) SiteFix renderResults emits preview_displayed and /referrals/beacon records it', async () => {
    const html = renderSiteAuditPage();
    expect(html).toContain("stage: 'preview_displayed'");

    const { apiRouter } = await import('../../src/routes/api.js');

    const beaconRes = await apiRouter.request('/referrals/beacon', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/120.0.0.0 Safari/537.36'
      },
      body: JSON.stringify({
        stage: 'preview_displayed',
        auditId: 'audit_pr120_1',
        source: 'web'
      })
    });
    expect(beaconRes.status).toBe(200);
    const beaconJson: any = await beaconRes.json();
    expect(beaconJson.stage).toBe('preview_displayed');

    const funnelRes = await apiRouter.request('/public/revenue-funnel', { method: 'GET' });
    expect(funnelRes.status).toBe(200);
    const funnelJson: any = await funnelRes.json();
    expect(funnelJson.data?.selfServeSaaSFunnel?.preview_displayed).toBeGreaterThanOrEqual(1);
  });

  it('4) Sitemap emits per-deal lastmod from verified timestamps and OUT_OF_STOCK redirect renders recovery HTML with alternatives', async () => {
    const db = getDb();
    db.pragma('foreign_keys = OFF');
    const oosEvidence = JSON.stringify({
      isMonetizable: true,
      productVerified: true,
      affiliateVerified: true,
      affiliateNetwork: 'CUELINKS',
      affiliateCampaignId: 'cmp_1',
      socialMediaPublishersAllowed: true,
      lastVerifiedAt: '2026-12-01T10:00:00.000Z',
      sourceDomain: 'nykaa.com',
      sourceType: 'CUELINKS_API'
    });
    const inEvidence = JSON.stringify({
      isMonetizable: true,
      productVerified: true,
      affiliateVerified: true,
      affiliateNetwork: 'CUELINKS',
      affiliateCampaignId: 'cmp_1',
      socialMediaPublishersAllowed: true,
      lastVerifiedAt: '2026-12-02T10:00:00.000Z',
      sourceDomain: 'nykaa.com',
      sourceType: 'CUELINKS_API',
      confidenceScore: 95,
      buyerValueScore: 90,
      buyerFitSummary: 'Great for daily niacinamide skincare routine.'
    });
    db.prepare(
      `INSERT OR REPLACE INTO public_deals (
        id, slug, canonical_slug, title, brand, merchant, category, sector_code,
        product_url, affiliate_url, current_price_inr, reference_price_inr,
        availability, verification_status, evidence_json, updated_at
      ) VALUES (
        'deal_120_oos', 'oos-serum-120', 'oos-serum-120', 'OOS Serum', 'Plum', 'Nykaa', 'Skincare', 'BEAUTY_SKINCARE',
        'https://nykaa.com/oos', 'https://clnk.in/oos120', 499, 699,
        'OUT_OF_STOCK', 'OUT_OF_STOCK', ?, '2026-12-01T10:00:00.000Z'
      )`
    ).run(oosEvidence);
    db.prepare(
      `INSERT OR REPLACE INTO public_deals (
        id, slug, canonical_slug, title, brand, merchant, category, sector_code,
        product_url, affiliate_url, current_price_inr, reference_price_inr,
        availability, verification_status, evidence_json, updated_at
      ) VALUES (
        'deal_120_in', 'in-stock-serum-120', 'in-stock-serum-120', 'In-Stock Niacinamide Serum', 'Minimalist', 'Nykaa', 'Skincare', 'BEAUTY_SKINCARE',
        'https://nykaa.com/in', 'https://clnk.in/in120', 549, 699,
        'IN_STOCK', 'VERIFIED', ?, '2026-12-02T10:00:00.000Z'
      )`
    ).run(inEvidence);

    const { apiRouter } = await import('../../src/routes/api.js');
    const redirHtmlRes = await apiRouter.request('/public/deals/deal_120_oos/redirect', {
      method: 'GET',
      headers: { Accept: 'text/html' }
    });
    expect(redirHtmlRes.status).toBe(503);
    expect(redirHtmlRes.headers.get('content-type')).toContain('text/html');
    const recoveryHtml = await redirHtmlRes.text();
    expect(recoveryHtml).toContain('In-Stock Niacinamide Serum');
    expect(recoveryHtml).toContain('Browse All Live Deals');

    const { AutonomousDealDiscoveryEngine } = await import('../../src/commission/autonomous-deal-discovery-engine.js');
    vi.spyOn(AutonomousDealDiscoveryEngine.getInstance(), 'getEligiblePublicDeals').mockResolvedValue({
      deals: [
        {
          id: 'deal_120_in',
          slug: 'in-stock-serum-120',
          canonicalSlug: 'in-stock-serum-120',
          title: 'In-Stock Niacinamide Serum',
          brand: 'Minimalist',
          merchant: 'Nykaa',
          category: 'Skincare',
          sectorCode: 'BEAUTY_SKINCARE',
          productUrl: 'https://nykaa.com/in',
          affiliateUrl: 'https://clnk.in/in120',
          currentPriceINR: 549,
          referencePriceINR: 699,
          availability: 'IN_STOCK',
          verificationStatus: 'VERIFIED',
          isMonetizable: true,
          productVerified: true,
          affiliateVerified: true,
          socialMediaPublishersAllowed: true,
          confidenceScore: 95,
          buyerValueScore: 90,
          verifiedCommissionRatePercent: 5,
          lastVerifiedAt: '2026-12-02T10:00:00.000Z',
          sourceType: 'CUELINKS_API',
          buyerFitSummary: 'Great for daily niacinamide skincare routine.'
        }
      ],
      source: 'TEST'
    } as any);

    const { app } = await import('../../src/index.js');
    const sitemapRes = await app.request('/sitemap.xml');
    expect(sitemapRes.status).toBe(200);
    const xml = await sitemapRes.text();
    expect(xml).toContain('<lastmod>2026-12-02</lastmod>');
  });

  it('5) SystemReadinessEngine replaces SmileKraft label with Price Drop Deals and passes campaign_ids_persistent via cuelinks_campaigns', () => {
    const db = getDb();
    db.pragma('foreign_keys = OFF');
    db.prepare(
      `INSERT OR REPLACE INTO businesses (id, organization_id, name, vertical_id, vertical_name, city, neighborhood, service_area_json, brand_voice)
       VALUES ('biz_smilekraft_120', 'org_owner_primary', 'SmileKraft Dental Clinic Hyderabad', 'deals', 'Deals', 'Hyderabad', 'Central', '[]', 'Helpful')`
    ).run();
    db.prepare(
      `INSERT OR IGNORE INTO cuelinks_campaigns (campaign_id, name, merchant_domain, status, verification_source)
       VALUES ('cl_120', 'Nykaa', 'nykaa.com', 'ACTIVE', 'CUELINKS_API_V3')`
    ).run();

    const report = SystemReadinessEngine.evaluateReadiness('biz_smilekraft_120');
    const landingCheck = report.checks.find((c) => c.id === 'landing_page_active');
    expect(landingCheck?.details).not.toContain('SmileKraft');
    expect(landingCheck?.details).toContain('Price Drop Deals');

    const campCheck = report.checks.find((c) => c.id === 'campaign_ids_persistent');
    expect(campCheck?.passed).toBe(true);
    expect(report.metrics?.activeCampaignsCount).toBeGreaterThanOrEqual(1);
  });
});
