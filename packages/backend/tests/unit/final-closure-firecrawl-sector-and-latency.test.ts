import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import {
  resolveCanonicalSector,
  normalizeCampaignToSectors,
  isExcludedHealthSkincareMerchant,
  isProhibitedHealthSkincareSupplementDeal,
  hasVerifiedPayoutEvidence,
  classifyPayoutStatus
} from '@ai-marketing/shared';
import { getDb } from '../../src/db/client.js';
import { D1Client } from '../../src/db/d1-client.js';
import { FirecrawlAdapter } from '../../src/research/firecrawl-adapter.js';
import { AutonomousDealDiscoveryEngine } from '../../src/commission/autonomous-deal-discovery-engine.js';
import { CuelinksSyncManager } from '../../src/commission/cuelinks-sync-manager.js';
import { AutomationRegistryEngine } from '../../src/automation/automation-registry-engine.js';
import {
  loadComparisonPageBySlug,
  renderCampaignComparisonHtml
} from '../../src/commission/campaign-comparison-page.js';
import {
  loadSectorHubData,
  renderSectorHubHtml,
  clearSectorHubCache
} from '../../src/commission/sector-hub-page.js';
import { resetPublicApiCachesForTesting } from '../../src/routes/api.js';
import app from '../../src/index.js';

describe('Final Production Closure: Sector Integrity, Firecrawl Verification, Latency Singleflight & SubID Attribution', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
    resetPublicApiCachesForTesting();
    clearSectorHubCache();
    FirecrawlAdapter.resetInstanceForTesting();
    const d1 = D1Client.getInstance();
    d1.resetDailyBackgroundUsage();
    d1.resetQuotaCircuitBreakerForTesting();
    d1.endBackgroundCycle();

    const db = getDb();
    try { db.prepare('DELETE FROM cuelinks_campaigns').run(); } catch {}
    try { db.prepare('DELETE FROM commission_records').run(); } catch {}
    try { db.prepare("DELETE FROM durable_events WHERE event_type IN ('FIRECRAWL_MERCHANT_OFFER_FACT','STOREFRONT_SELF_CHECK','PAGE_FUNNEL_VISIT','PAGE_FUNNEL_CALCULATOR_USE','CAMPAIGN_OUTBOUND_CLICK','CUELINKS_RECONCILIATION_SUMMARY')").run(); } catch {}
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
    resetPublicApiCachesForTesting();
    clearSectorHubCache();
    FirecrawlAdapter.resetInstanceForTesting();
    const d1 = D1Client.getInstance();
    d1.resetDailyBackgroundUsage();
    d1.resetQuotaCircuitBreakerForTesting();
    d1.endBackgroundCycle();
  });

  describe('Group 1: Canonical Sector Normalizer, HealthKart Block, Empty Hub Suppression & Honest Payouts', () => {
    it('maps all 10 legacy sector variants cleanly, blocks Sector H B2B, and rejects Purr and Mutt from Electronics', () => {
      const legacyCases: Array<[Record<string, any>, string]> = [
        [{ sector_code: 'SECTOR_A', name: 'Axis Credit Card CPL', merchant_domain: 'web.axis.bank.in' }, 'ENTERTAINMENT_DINING_CARDS'],
        [{ sector_code: 'SECTOR_B_ELECTRONICS', name: 'Vijay Sales', merchant_domain: 'vijaysales.com' }, 'ELECTRONICS_APPLIANCES'],
        [{ sector_code: 'ELECTRONICS', name: 'Croma', merchant_domain: 'croma.com' }, 'ELECTRONICS_APPLIANCES'],
        [{ sector_code: 'SECTOR_C_HOME_APPLIANCES', name: 'Pepperfry', merchant_domain: 'pepperfry.com' }, 'HOME_FURNITURE'],
        [{ sector_code: 'HOME_KITCHEN', name: 'Kurlon', merchant_domain: 'kurlon.com' }, 'HOME_FURNITURE'],
        [{ sector_code: 'SECTOR_D_TRAVEL', name: 'MakeMyTrip', merchant_domain: 'makemytrip.com' }, 'TRAVEL_FLIGHTS'],
        [{ sector_code: 'SECTOR_E_SOFTWARE', name: 'Hostinger', merchant_domain: 'hostinger.in' }, 'CREATOR_SAAS_HOSTING'],
        [{ sector_code: 'SECTOR_G_LIFESTYLE', name: 'Myntra', merchant_domain: 'myntra.com' }, 'FASHION_FOOTWEAR'],
        [{ sector_code: 'FASHION', name: 'Ajio', merchant_domain: 'ajio.com' }, 'FASHION_FOOTWEAR'],
        [{ category: 'Others', name: 'Air India Flights', merchant_domain: 'airindia.com' }, 'TRAVEL_FLIGHTS']
      ];

      for (const [input, expected] of legacyCases) {
        const res = resolveCanonicalSector(input);
        expect(res.excluded).toBe(false);
        expect(res.primarySector).toBe(expected);
      }

      // Sector H / B2B permanently disabled
      const b2bRes = resolveCanonicalSector({
        sector_code: 'SECTOR_H_LOCAL_SERVICES_B2B',
        name: 'Dental Clinic Growth Audit',
        category: 'B2B'
      });
      expect(b2bRes.excluded).toBe(true);
      expect(b2bRes.exclusionReason).toBe('POLICY_BLOCKED:SECTOR_H_B2B_DISABLED');

      // Purr and Mutt must NEVER land in ELECTRONICS_APPLIANCES even if upstream tags it as Electronics
      const petRes = resolveCanonicalSector({
        name: 'Purr and Mutt Custom Pet Portraits',
        merchant_domain: 'purrandmutt.com',
        category: 'Electronics',
        sector_code: 'SECTOR_B_ELECTRONICS'
      });
      expect(petRes.primarySector).not.toBe('ELECTRONICS_APPLIANCES');
      expect(normalizeCampaignToSectors({
        name: 'Purr and Mutt',
        merchant_domain: 'purrandmutt.com',
        category: 'Electronics'
      }).sectors).not.toContain('ELECTRONICS_APPLIANCES');
    });

    it('blocks healthkart / healthkart.com globally across helpers, sitemap, /deals/sector, and /go/campaign/:id', async () => {
      expect(isExcludedHealthSkincareMerchant({ name: 'HealthKart', merchant_domain: 'healthkart.com' })).toBe(true);
      expect(isExcludedHealthSkincareMerchant({ name: 'HK Vitals', merchant_domain: 'hkvitals.com' })).toBe(true);
      expect(isProhibitedHealthSkincareSupplementDeal({ title: 'HealthKart Whey', merchant_domain: 'healthkart.com' })).toBe(true);

      const db = getDb();
      db.prepare(`
        INSERT INTO cuelinks_campaigns (
          campaign_id, name, merchant_domain, category, status, payout_rate, payout_model, cookie_days, updated_at
        ) VALUES
          ('99001', 'HealthKart Protein', 'healthkart.com', 'Health & Fitness', 'ACTIVE', '8%', 'CPS', 30, datetime('now')),
          ('4615', 'Axis Credit Card CPL', 'web.axis.bank.in', 'Finance', 'ACTIVE', 'INR 1200', 'CPL', 30, datetime('now')),
          ('5507', 'HDFC Swiggy Credit Card CPL', 'applyonline.hdfc.bank.in', 'Finance', 'ACTIVE', 'INR 1500', 'CPL', 30, datetime('now')),
          ('4606', 'IDFC First Credit Card CPL', 'idfcfirstbank.com', 'Finance', 'ACTIVE', 'INR 1100', 'CPL', 30, datetime('now')),
          ('5622', 'Air India', 'airindia.com', 'Travel', 'ACTIVE', '2.5%', 'CPS', 30, datetime('now'))
      `).run();

      // /go/campaign/99001 must fail closed with HTTP 404
      const goRes = await app.request('/go/campaign/99001');
      expect(goRes.status).toBe(404);
      const goBody = await goRes.json();
      expect(goBody.error).toBe('EXCLUDED_HEALTH_SKINCARE_MERCHANT');

      // /sitemap.xml includes hubs with >= 3 verified offers, suppresses thin (< 3) and empty hubs, and never mentions healthkart
      const smRes = await app.request('/sitemap.xml');
      expect(smRes.status).toBe(200);
      const smXml = await smRes.text();
      expect(smXml).toContain('/deals/sector/entertainment-cards');
      expect(smXml).not.toContain('/deals/sector/travel');
      expect(smXml).not.toContain('/deals/sector/gifting');
      expect(smXml.toLowerCase()).not.toContain('healthkart');

      // Empty and thin (< 3) hubs render noindex, follow
      const emptyHub = await loadSectorHubData('gifting');
      expect(emptyHub).not.toBeNull();
      const emptyHtml = renderSectorHubHtml(emptyHub!, {});
      expect(emptyHtml).toContain('<meta name="robots" content="noindex, follow">');
      const thinHub = await loadSectorHubData('travel');
      expect(thinHub).not.toBeNull();
      expect(thinHub!.isIndexable).toBe(false);
      expect(renderSectorHubHtml(thinHub!, {})).toContain('<meta name="robots" content="noindex, follow">');
    });

    it('refuses to mark null-payout deals as monetizable=true on /api/v1/public/deals', async () => {
      expect(hasVerifiedPayoutEvidence({ payout_rate: null, payout_amount: null })).toBe(false);
      expect(classifyPayoutStatus({ payout_rate: null })).toBe('UNVERIFIED_PAYOUT');
      expect(hasVerifiedPayoutEvidence({ payout_rate: 'INR 1200' })).toBe(true);
      expect(classifyPayoutStatus({ payout_rate: 'INR 1200' })).toBe('VERIFIED_PAYOUT');

      const engine = AutonomousDealDiscoveryEngine.getInstance();
      vi.spyOn(engine, 'getEligiblePublicDeals').mockResolvedValue({
        deals: [
          {
            id: 'deal_unverified_1',
            title: 'Unverified Payout Laptop Stand',
            merchant: 'SomeStore',
            merchantDomain: 'somestore.in',
            category: 'Electronics',
            currentPriceINR: 999,
            isMonetizable: true,
            verifiedCommissionRatePercent: null,
            grossCommissionPerApprovedOrderINR: null,
            payoutRate: null,
            expectedCommissionPerClickINR: 12.5
          },
          {
            id: 'deal_healthkart_blocked',
            title: 'HealthKart Multivitamin',
            merchant: 'HealthKart',
            merchantDomain: 'healthkart.com',
            category: 'Supplements',
            currentPriceINR: 499,
            isMonetizable: true,
            verifiedCommissionRatePercent: 8
          },
          {
            id: 'deal_verified_1',
            title: 'Vijay Sales Smart TV Offer',
            merchant: 'Vijay Sales',
            merchantDomain: 'vijaysales.com',
            category: 'Electronics',
            currentPriceINR: 24999,
            isMonetizable: true,
            verifiedCommissionRatePercent: 4.5,
            expectedCommissionPerClickINR: 8.2
          }
        ] as any[],
        total: 3,
        source: 'LIVE_DB'
      } as any);

      const res = await app.request('/api/v1/public/deals?limit=10');
      expect(res.status).toBe(200);
      const body = await res.json();
      const deals = body.data.deals as any[];
      expect(deals.some((d) => String(d.merchant).toLowerCase().includes('healthkart'))).toBe(false);

      const unverified = deals.find((d) => d.id === 'deal_unverified_1');
      expect(unverified).toBeDefined();
      expect(unverified.payoutStatus).toBe('UNVERIFIED_PAYOUT');
      expect(unverified.monetizable).toBe(false);
      expect(unverified.expectedCommissionPerClickINR).toBeNull();

      const verified = deals.find((d) => d.id === 'deal_verified_1');
      expect(verified).toBeDefined();
      expect(verified.payoutStatus).toBe('VERIFIED_PAYOUT');
      expect(verified.monetizable).toBe(true);
    });
  });

  describe('Group 2: Firecrawl Official Cuelinks Verification & Zero Mock Scrapes', () => {
    it('returns DISABLED with 0 credits and zero mock specs when FIRECRAWL_ENABLE_LIVE is unset', async () => {
      delete process.env.FIRECRAWL_ENABLE_LIVE;
      process.env.FIRECRAWL_API_KEY = 'fc_test_key_disabled_mode';

      const db = getDb();
      db.prepare(`
        INSERT OR REPLACE INTO provider_quota_state (
          id, provider, provider_limit, application_limit, credits_consumed_month,
          credits_estimated_remaining, source, limit_source, updated_at
        ) VALUES ('firecrawl', 'FIRECRAWL', 927, 927, 0, 927, 'PROVIDER_API', 'PROVIDER_API', datetime('now'))
      `).run();

      FirecrawlAdapter.approveHostByOwner('epson.co.in');
      const fc = FirecrawlAdapter.getInstance();
      const res = await fc.scrapeManufacturerSpec('https://epson.co.in/printers/tm-t82');
      expect(res.status).toBe('DISABLED');
      expect(res.creditsConsumed).toBe(0);
      expect(res.markdown).toBe('');

      const offerRes = await fc.scrapeCuelinksMerchantOffer({
        campaignId: '4615',
        merchantName: 'Axis Credit Card CPL',
        merchantDomain: 'web.axis.bank.in',
        targetUrl: 'https://web.axis.bank.in/cards'
      });
      expect(offerRes.status).toBe('DISABLED');
      expect(offerRes.creditsConsumed).toBe(0);
      expect(offerRes.fact).toBeNull();
    });

    it('blocks SSRF internal IPs, Amazon domains, and healthkart.com before any outbound fetch', async () => {
      process.env.FIRECRAWL_ENABLE_LIVE = 'true';
      process.env.FIRECRAWL_API_KEY = 'fc_test_live_token_999';
      const fetchSpy = vi.spyOn(globalThis, 'fetch');

      const fc = FirecrawlAdapter.getInstance();
      await expect(fc.scrapeManufacturerSpec('http://127.0.0.1:3000/api/v1/health')).rejects.toThrow(/SECURITY_ERROR/);
      await expect(fc.scrapeManufacturerSpec('https://169.254.169.254/latest/meta-data/')).rejects.toThrow(/SECURITY_ERROR/);
      await expect(fc.scrapeManufacturerSpec('https://www.amazon.in/dp/B0TEST123')).rejects.toThrow(/SECURITY_ERROR/);
      await expect(fc.scrapeManufacturerSpec('https://www.healthkart.com/sv/whey')).rejects.toThrow(/SECURITY_ERROR/);

      const hkOffer = await fc.scrapeCuelinksMerchantOffer({
        campaignId: '99001',
        merchantName: 'HealthKart',
        merchantDomain: 'healthkart.com',
        targetUrl: 'https://www.healthkart.com/sv/whey'
      });
      expect(hkOffer.status).toBe('BLOCKED_POLICY');
      expect(hkOffer.creditsConsumed).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('scrapes official Cuelinks URL within daily cap, caches with 48h freshness TTL, and surfaces timestamped HTML-escaped facts on /compare/:slug', async () => {
      process.env.FIRECRAWL_ENABLE_LIVE = 'true';
      process.env.FIRECRAWL_API_KEY = 'fc_test_live_token_999';

      const db = getDb();
      db.prepare(`
        INSERT INTO cuelinks_campaigns (
          campaign_id, name, merchant_domain, category, status, payout_rate, payout_model, cookie_days, updated_at
        ) VALUES
          ('4615', 'Axis Credit Card CPL', 'web.axis.bank.in', 'Finance', 'ACTIVE', 'INR 1200', 'CPL', 30, datetime('now')),
          ('5507', 'HDFC Swiggy Credit Card CPL', 'applyonline.hdfc.bank.in', 'Finance', 'ACTIVE', 'INR 1500', 'CPL', 30, datetime('now'))
      `).run();

      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            markdown: '# Axis Bank Credit Card Application <script>alert(1)</script>\n- Official digital KYC onboarding for salaried & self-employed Indian residents\n- Fee schedule published directly on Axis Bank tariff page'
          }
        })
      } as any);

      const fc = FirecrawlAdapter.getInstance();
      const first = await fc.scrapeCuelinksMerchantOffer({
        campaignId: '4615',
        merchantName: 'Axis Credit Card CPL',
        merchantDomain: 'web.axis.bank.in',
        targetUrl: 'https://web.axis.bank.in/cards/apply'
      });
      expect(first.status).toBe('OK');
      expect(first.fromCache).toBe(false);
      expect(first.creditsConsumed).toBe(1);
      expect(first.fact?.campaignId).toBe('4615');
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      // Second call hits 48h freshness cache with 0 credits
      const second = await fc.scrapeCuelinksMerchantOffer({
        campaignId: '4615',
        merchantName: 'Axis Credit Card CPL',
        merchantDomain: 'web.axis.bank.in',
        targetUrl: 'https://web.axis.bank.in/cards/apply'
      });
      expect(second.status).toBe('OK');
      expect(second.fromCache).toBe(true);
      expect(second.creditsConsumed).toBe(0);
      expect(fetchSpy).toHaveBeenCalledTimes(1);

      // Renders safely (HTML-escaped, zero raw <script>, timestamped & source-linked) on /compare/hdfc-swiggy-vs-axis-credit-card
      const cmpLoaded = await loadComparisonPageBySlug('hdfc-swiggy-vs-axis-credit-card');
      expect(cmpLoaded.excluded).toBe(false);
      expect(cmpLoaded.page).not.toBeNull();
      expect(cmpLoaded.page!.merchantFacts.length).toBeGreaterThan(0);
      const html = renderCampaignComparisonHtml(cmpLoaded.page!);
      expect(html).toContain('Scraped Official Partner Terms');
      expect(html).toContain('SCRAPED_TERMS_ONLY');
      expect(html).toContain('https://web.axis.bank.in/cards/apply');
      expect(html).not.toContain('<script>alert(1)</script>');
    });
  });

  describe('Group 3: Public API Singleflight Coalescing & Unified /api/v1/health Budget Truth', () => {
    it('coalesces concurrent /api/v1/public/deals calls into strictly ONE catalog resolution per cache window', async () => {
      process.env.ALLOW_PUBLIC_API_CACHE_IN_TEST = 'true';
      const engine = AutonomousDealDiscoveryEngine.getInstance();
      const spy = vi.spyOn(engine, 'getEligiblePublicDeals').mockImplementation(async () => {
        await new Promise((r) => setTimeout(r, 25));
        return {
          deals: [
            {
              id: 'deal_sf_1',
              title: 'Havells Ceiling Fan',
              merchant: 'Havells',
              merchantDomain: 'havells.com',
              category: 'Home Appliances',
              currentPriceINR: 3499,
              isMonetizable: true,
              verifiedCommissionRatePercent: 5
            }
          ],
          total: 1,
          source: 'LIVE_DB'
        } as any;
      });

      // Fire 4 concurrent requests simultaneously + 1 follow-up within 60s TTL window
      const [r1, r2, r3, r4] = await Promise.all([
        app.request('/api/v1/public/deals?limit=10'),
        app.request('/api/v1/public/deals?limit=10&category=Home+Appliances'),
        app.request('/api/v1/public/deals?limit=10&q=Havells'),
        app.request('/api/v1/public/deals?limit=10&merchant=Havells')
      ]);
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(r3.status).toBe(200);
      expect(r4.status).toBe(200);

      const r5 = await app.request('/api/v1/public/deals?limit=10');
      expect(r5.status).toBe(200);

      // Strictly ONE catalog fetch across all 5 requests (eliminating the old double-fetch + thundering herd)
      expect(spy).toHaveBeenCalledTimes(1);
    });

    it('never emits contradictory healthy + DAILY_BACKGROUND_BUDGET_EXCEEDED or cycleActive:false + cycleBudgetExceeded:true on /api/v1/health', async () => {
      const d1 = D1Client.getInstance();
      d1.setDailyBackgroundBudgetCap(500);
      d1.startBackgroundCycle(250);
      d1.recordCycleUsage(600, 5);
      d1.endBackgroundCycle();

      const res = await app.request('/api/v1/health');
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.status).toBe('budget_throttled');
      expect(body.status).not.toBe('healthy');
      expect(body.d1Status.dailyBackgroundBudgetExceeded).toBe(true);
      expect(body.d1Status.cycleActive).toBe(false);
      expect(body.d1Status.cycleBudgetExceeded).toBe(false);
    });
  });

  describe('Group 4: End-to-End SubID Attribution, Storefront Self-Check & Cuelinks Reconciliation Ledger', () => {
    it('tracks the exact same campaignId + subid from /compare/:slug CTA through /go/campaign/:id redirect, Cuelinks reconciliation, and /api/v1/owner/page-funnel', async () => {
      process.env.CUELINKS_CHANNEL_ID = '331585';
      process.env.CUELINKS_API_KEY = 'test_cuelinks_key_verified';

      const db = getDb();
      db.prepare(`
        INSERT INTO cuelinks_campaigns (
          campaign_id, name, merchant_domain, category, status, payout_rate, payout_model, cookie_days, updated_at
        ) VALUES
          ('4615', 'Axis Credit Card CPL', 'web.axis.bank.in', 'Finance', 'ACTIVE', 'INR 1200', 'CPL', 30, datetime('now')),
          ('5507', 'HDFC Swiggy Credit Card CPL', 'applyonline.hdfc.bank.in', 'Finance', 'ACTIVE', 'INR 1500', 'CPL', 30, datetime('now'))
      `).run();

      // 1. Render /compare/hdfc-swiggy-vs-axis-credit-card and extract the real CTA link for campaign 4615
      const cmpRes = await app.request('/compare/hdfc-swiggy-vs-axis-credit-card');
      expect(cmpRes.status).toBe(200);
      const cmpHtml = await cmpRes.text();
      const ctaMatch = cmpHtml.match(/href="(\/go\/campaign\/4615\?[^"]+)"/);
      expect(ctaMatch).not.toBeNull();
      const ctaHref = ctaMatch![1].replace(/&amp;/g, '&');
      expect(ctaHref).toContain('subid=compare_hdfc_swiggy_vs_axis_credit_card');

      // 2. Follow CTA as a real browser user -> must 302 to Cuelinks Channel 331585 with the exact subid
      vi.spyOn(CuelinksSyncManager.getInstance(), 'resolveCampaignTrackingUrl').mockResolvedValue({
        trackingUrl: 'https://linksredirect.com/?cid=331585&subid=compare_hdfc_swiggy_vs_axis_credit_card&url=https%3A%2F%2Fweb.axis.bank.in%2Fcards%2Fapply',
        source: 'CAMPAIGN_AFFILIATE_URL',
        channelId: 331585
      } as any);

      const goRes = await app.request(ctaHref, {
        headers: {
          'user-agent': 'Mozilla/5.0 (Linux; Android 14) AppleWebKit/537.36 Chrome/125.0 Mobile Safari/537.36',
          referer: 'https://ai-marketing-organization.onrender.com/compare/hdfc-swiggy-vs-axis-credit-card'
        }
      });
      expect(goRes.status).toBe(302);
      const location = goRes.headers.get('location') || '';
      expect(location).toContain('cid=331585');
      expect(location).toContain('subid=compare_hdfc_swiggy_vs_axis_credit_card');

      // 3. Record a verified Cuelinks reconciliation summary + real commission_records transaction for the exact same subid
      db.prepare(`
        INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
        VALUES ('cuelinks_reconciliation_summary_latest', 'CUELINKS_RECONCILIATION_SUMMARY', 'org_owner_primary', ?, datetime('now'))
      `).run(JSON.stringify({
        channelId: 331585,
        providerClicks: 7,
        providerClicksBySubId: { 'compare_hdfc_swiggy_vs_axis_credit_card': 7 },
        reconciledAt: new Date().toISOString()
      }));

      db.prepare(`
        INSERT INTO commission_records (
          id, partner_id, organization_id, external_transaction_id, event_type, external_status,
          expected_commission_inr, verified_commission_inr, received_commission_inr,
          verification_source, evidence_json, status, created_at, updated_at
        ) VALUES
          ('comm_tx_p1', 'part_cuelinks', 'org_owner_primary', 'tx_p1', 'PURCHASE', 'pending', 1200, 0, 0, 'CUELINKS_API', ?, 'COMMISSION_PENDING', datetime('now'), datetime('now')),
          ('comm_tx_a1', 'part_cuelinks', 'org_owner_primary', 'tx_a1', 'PURCHASE', 'approved', 1200, 1200, 0, 'CUELINKS_API', ?, 'COMMISSION_APPROVED', datetime('now'), datetime('now'))
      `).run(
        JSON.stringify({ subids: ['compare_hdfc_swiggy_vs_axis_credit_card'], campaign_id: '4615', currency: 'INR' }),
        JSON.stringify({ subids: ['compare_hdfc_swiggy_vs_axis_credit_card'], campaign_id: '4615', currency: 'INR' })
      );

      // 4. Run Automated Storefront & Attribution Self-Check
      const selfCheck = await AutomationRegistryEngine.getInstance().runAutomatedStorefrontSelfCheck();
      expect(selfCheck.passed).toBe(true);
      expect(selfCheck.pagesChecked).toBeGreaterThan(0);
      expect(selfCheck.excludedMerchantViolations).toBe(0);
      expect(selfCheck.wrongSectorViolations).toBe(0);
      expect(selfCheck.ctasResolvedToCuelinks).toBeGreaterThan(0);

      // 5. Verify /api/v1/owner/page-funnel enforces owner auth and reconciles all separated buckets + exposes storefrontSelfCheck
      process.env.OWNER_API_KEY = 'owner_closure_test_secret_key_01';
      const unauthRes = await app.request('/api/v1/owner/page-funnel?windowDays=30');
      expect(unauthRes.status).toBe(401);

      const funnelRes = await app.request('/api/v1/owner/page-funnel?windowDays=30', {
        headers: {
          'x-api-key': 'owner_closure_test_secret_key_01',
          'x-organization-id': 'org_owner_primary'
        }
      });
      expect(funnelRes.status).toBe(200);
      const funnelBody = await funnelRes.json();
      expect(funnelBody.success).toBe(true);
      expect(funnelBody.storefrontSelfCheck?.passed).toBe(true);
      expect(funnelBody.summary.totalTrackedGoClicks).toBeGreaterThanOrEqual(1);
      expect(funnelBody.summary.cuelinksProviderClicksTotal).toBe(7);
      expect(funnelBody.summary.totalPendingConversions).toBe(1);
      expect(funnelBody.summary.totalApprovedConversions).toBe(1);
      expect(funnelBody.summary.totalApprovedCommissionINR).toBe(1200);
      expect(funnelBody.summary.bankSettledINR).toBe(0);

      const cmpRow = (funnelBody.pages as any[]).find(
        (p) => p.pagePath === '/compare/hdfc-swiggy-vs-axis-credit-card'
      );
      expect(cmpRow).toBeDefined();
      expect(cmpRow.trackedGoClicks).toBeGreaterThanOrEqual(1);
      expect(cmpRow.cuelinksProviderClicks).toBe(7);
      expect(cmpRow.pendingConversions).toBe(1);
      expect(cmpRow.approvedConversions).toBe(1);
      expect(cmpRow.approvedCommissionINR).toBe(1200);
      expect(cmpRow.bankSettledINR).toBe(0);
    });
  });
});
