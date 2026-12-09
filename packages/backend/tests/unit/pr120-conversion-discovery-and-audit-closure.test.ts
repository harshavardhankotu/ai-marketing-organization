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

    // Rejects missing auditId (400) and unknown/fabricated auditId (404)
    const missingRes = await apiRouter.request('/referrals/beacon', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stage: 'preview_displayed', source: 'web' })
    });
    expect(missingRes.status).toBe(400);

    const unknownRes = await apiRouter.request('/referrals/beacon', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ stage: 'preview_displayed', auditId: 'audit_fake_999', source: 'web' })
    });
    expect(unknownRes.status).toBe(404);

    // Record a real scan event for audit_pr120_1, then verify preview_displayed is recorded
    const { recordSiteFixFunnelEvent } = await import('../../src/tools/site-audit/sitefix-funnel-attribution.js');
    await recordSiteFixFunnelEvent({
      stage: 'scan',
      source: 'web',
      isProbe: false,
      auditId: 'audit_pr120_1',
      url: 'https://example.com'
    });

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
      sourceDomain: 'boat-lifestyle.com',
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
      sourceDomain: 'boat-lifestyle.com',
      sourceType: 'CUELINKS_API',
      confidenceScore: 95,
      buyerValueScore: 90,
      buyerFitSummary: 'Great daily wireless ANC audio pick for calls and travel.'
    });
    db.prepare(
      `INSERT OR REPLACE INTO public_deals (
        id, slug, canonical_slug, title, brand, merchant, category, sector_code,
        product_url, affiliate_url, current_price_inr, reference_price_inr,
        availability, verification_status, evidence_json, updated_at
      ) VALUES (
        'deal_120_oos', 'oos-earbuds-120', 'oos-earbuds-120', 'OOS Wireless Earbuds', 'boAt', 'boAt Lifestyle', 'Electronics', 'SECTOR_B_ELECTRONICS',
        'https://www.boat-lifestyle.com/oos', 'https://clnk.in/oos120', 1499, 2999,
        'OUT_OF_STOCK', 'OUT_OF_STOCK', ?, '2026-12-01T10:00:00.000Z'
      )`
    ).run(oosEvidence);
    db.prepare(
      `INSERT OR REPLACE INTO public_deals (
        id, slug, canonical_slug, title, brand, merchant, category, sector_code,
        product_url, affiliate_url, current_price_inr, reference_price_inr,
        availability, verification_status, evidence_json, updated_at
      ) VALUES (
        'deal_120_in', 'in-stock-earbuds-120', 'in-stock-earbuds-120', 'In-Stock boAt ANC Earbuds', 'boAt', 'boAt Lifestyle', 'Electronics', 'SECTOR_B_ELECTRONICS',
        'https://www.boat-lifestyle.com/in', 'https://clnk.in/in120', 1799, 2999,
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
    expect(recoveryHtml).toContain('In-Stock boAt ANC Earbuds');
    expect(recoveryHtml).toContain('Browse All Live Deals');

    const { AutonomousDealDiscoveryEngine } = await import('../../src/commission/autonomous-deal-discovery-engine.js');
    vi.spyOn(AutonomousDealDiscoveryEngine.getInstance(), 'getEligiblePublicDeals').mockResolvedValue({
      deals: [
        {
          id: 'deal_120_in',
          slug: 'in-stock-earbuds-120',
          canonicalSlug: 'in-stock-earbuds-120',
          title: 'In-Stock boAt ANC Earbuds',
          brand: 'boAt',
          merchant: 'boAt Lifestyle',
          category: 'Electronics',
          sectorCode: 'SECTOR_B_ELECTRONICS',
          productUrl: 'https://www.boat-lifestyle.com/in',
          affiliateUrl: 'https://clnk.in/in120',
          currentPriceINR: 1799,
          referencePriceINR: 2999,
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
          buyerFitSummary: 'Great daily wireless ANC audio pick for calls and travel.'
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

  it('5) SystemReadinessEngine rejects SmileKraft-only DB on landing_page_active, passes real storefront, and enforces RESTRICTIONS.md quota & watchlist consent', async () => {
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

    const smileReport = SystemReadinessEngine.evaluateReadiness('biz_smilekraft_120');
    const smileLanding = smileReport.checks.find((c) => c.id === 'landing_page_active');
    expect(smileLanding?.passed).toBe(false);
    expect(smileLanding?.details).toContain('Rejected synthetic/healthcare');

    // Real non-synthetic storefront passes landing_page_active
    db.prepare(
      `INSERT OR REPLACE INTO businesses (id, organization_id, name, vertical_id, vertical_name, city, neighborhood, service_area_json, brand_voice)
       VALUES ('biz_real_120', 'org_owner_primary', 'Price Drop Deals', 'deals', 'Deals', 'India', 'National', '[]', 'Helpful')`
    ).run();
    const realReport = SystemReadinessEngine.evaluateReadiness('biz_real_120');
    const realLanding = realReport.checks.find((c) => c.id === 'landing_page_active');
    expect(realLanding?.passed).toBe(true);
    expect(realLanding?.details).toContain('Price Drop Deals');

    const campCheck = realReport.checks.find((c) => c.id === 'campaign_ids_persistent');
    expect(campCheck?.passed).toBe(true);
    expect(realReport.metrics?.activeCampaignsCount).toBeGreaterThanOrEqual(1);

    // Strict RESTRICTIONS.md quota ceilings ignore unsigned env inflation
    const { getSharedDailyQuotaCaps } = await import('../../src/quota/unified-quota-service.js');
    process.env.GEMINI_DAILY_CAP = '500';
    process.env.TAVILY_DAILY_CAP = '50';
    delete process.env.OWNER_QUOTA_OVERRIDE_SIGNED;
    expect(getSharedDailyQuotaCaps()).toEqual({ geminiDailyCap: 5, tavilyDailyCap: 2, tavilyMonthlyCap: 60 });

    // Watchlist consent required
    const { apiRouter } = await import('../../src/routes/api.js');
    const noConsentRes = await apiRouter.request('/public/watchlists/subscribe', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ email: 'noconsent@example.com' })
    });
    expect(noConsentRes.status).toBe(400);
    const ssgBox = StaticSiteGenerator.getInstance().renderPriceDropAlertBoxHtml({ productSlug: 'test', currentPriceINR: 500 });
    expect(ssgBox).toContain('name="consentAccepted"');
  });
});
