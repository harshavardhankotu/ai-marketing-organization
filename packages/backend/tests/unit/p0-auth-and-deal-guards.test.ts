import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { getDb, resetDbForTesting } from '../../src/db/client.js';
import { seedDatabase } from '../../src/db/seed.js';
import { OwnerAuthService } from '../../src/auth/owner-auth.js';
import { AutonomousDealDiscoveryEngine } from '../../src/commission/autonomous-deal-discovery-engine.js';
import { CommercialOpportunitySelector } from '../../src/commission/commercial-opportunity-selector.js';
import { ConversionVerificationAdapter } from '../../src/commission/conversion-verification.js';
import { SalesConversationEngine } from '../../src/revenue/sales-conversation-engine.js';
import { FinancialTruthLedger } from '../../src/revenue/financial-truth-ledger.js';
import { validateAllowedMerchantUrl } from '../../src/commission/merchant-url-guard.js';
import { evaluateDealEligibility } from '@ai-marketing/shared';
import { handleWorkerFetch } from '../../../cloudflare-worker/src/worker.js';
import { app } from '../../src/index.js';

describe('P0/P1 Auth Boundary, Tenant Scoping, Shared Deal Eligibility, Partner Sync & Reversal Idempotency', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    resetDbForTesting();
    seedDatabase({ withDemoData: false });
    AutonomousDealDiscoveryEngine.resetInstance();
    AutonomousDealDiscoveryEngine.invalidateEligibleDealsCache();
    SalesConversationEngine.resetInstance?.();
    process.env = { ...originalEnv };
    process.env.VITEST = 'true';
    process.env.JWT_SECRET = 'test_jwt_secret_must_be_at_least_32_characters_long_for_security';
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  describe('1. P0 Auth Boundary & /organic/sessions Tenant Isolation', () => {
    it('rejects unauthenticated requests to /agents/divisions, /agents/:id, POST /agents/coordinate-campaign, and /organic/sessions with 401', async () => {
      const rDiv = await app.request('/api/v1/agents/divisions');
      expect(rDiv.status).toBe(401);

      const rAgent = await app.request('/api/v1/agents/res-01');
      expect(rAgent.status).toBe(401);

      const rCoord = await app.request('/api/v1/agents/coordinate-campaign', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ briefId: 'b_1', title: 'Test', category: 'Tech' })
      });
      expect(rCoord.status).toBe(401);

      const rOrgGet = await app.request('/api/v1/organic/sessions');
      expect(rOrgGet.status).toBe(401);

      const rOrgPost = await app.request('/api/v1/organic/sessions', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ visitorId: 'v1', landingPage: '/deals' })
      });
      expect(rOrgPost.status).toBe(401);
    });

    it('enforces organization tenant scope on GET/POST /organic/sessions and allows owner-scoped requests', async () => {
      const db = getDb();
      db.prepare(`INSERT OR IGNORE INTO organizations (id, name, slug) VALUES ('org_foreign_tenant', 'Foreign Org', 'foreign-org')`).run();
      db.prepare(`
        INSERT OR IGNORE INTO businesses (
          id, organization_id, name, vertical_id, vertical_name, city, neighborhood, brand_voice
        ) VALUES ('biz_foreign_tenant', 'org_foreign_tenant', 'Foreign Biz', 'coaching', 'Coaching', 'Pune', 'KP', 'Direct')
      `).run();

      const session = OwnerAuthService.getInstance().createSession('127.0.0.1');
      const authHeaders = {
        Authorization: `Bearer ${session.token}`,
        'Content-Type': 'application/json'
      };

      // Cross-tenant GET ?businessId=... must be rejected with 403
      const crossGet = await app.request('/api/v1/organic/sessions?businessId=biz_foreign_tenant', {
        headers: authHeaders
      });
      expect(crossGet.status).toBe(403);
      const crossGetJson = await crossGet.json() as any;
      expect(crossGetJson.error).toContain('FORBIDDEN_TENANT_SCOPE');

      // Cross-tenant POST body.businessId must be rejected with 403
      const crossPost = await app.request('/api/v1/organic/sessions', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          businessId: 'biz_foreign_tenant',
          visitorId: 'v_cross',
          landingPage: '/deals'
        })
      });
      expect(crossPost.status).toBe(403);

      // Owner-scoped GET and POST succeed cleanly
      const ownPost = await app.request('/api/v1/organic/sessions', {
        method: 'POST',
        headers: authHeaders,
        body: JSON.stringify({
          businessId: 'biz_platform_aro',
          visitorId: 'v_own',
          landingPage: '/deals'
        })
      });
      expect(ownPost.status).toBe(201);

      const ownGet = await app.request('/api/v1/organic/sessions?businessId=biz_platform_aro', {
        headers: authHeaders
      });
      expect(ownGet.status).toBe(200);
    });
  });

  describe('2. P0 Shared Deal Eligibility & Partner Offer Sync', () => {
    it('rejects stale (>7d), NULL last_verified_at, OUT_OF_STOCK/UNKNOWN availability, and priceINR <= 0 across catalogue, customer-desk, resolveDeal(), and redirects', async () => {
      const db = getDb();
      db.pragma('foreign_keys = OFF');
      db.prepare(`DELETE FROM public_deals`).run();
      db.prepare(`DELETE FROM partner_offers`).run();

      db.prepare(`
        INSERT OR REPLACE INTO partners (id, organization_id, name, industry, website, network, authorization_status, approval_status, active_status, updated_at)
        VALUES ('part_cuelinks', 'org_owner_primary', 'Cuelinks', 'E-commerce', 'https://cuelinks.com', 'CUELINKS', 'AUTHORIZED', 'APPROVED', 1, datetime('now'))
      `).run();

      const freshTs = new Date(Date.now() - 2 * 3600 * 1000).toISOString();
      const staleTs = new Date(Date.now() - 8 * 24 * 3600 * 1000).toISOString();

      const fixtures = [
        {
          id: 'deal_guard_valid',
          slug: 'guard-valid-serum-599',
          title: 'Valid Guard Serum 599',
          url: 'https://plumgoodness.com/products/valid-guard-serum',
          track: 'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fplumgoodness.com%2Fproducts%2Fvalid-guard-serum',
          price: 599,
          avail: 'IN_STOCK',
          status: 'AFFILIATE_VERIFIED',
          verifiedAt: freshTs
        },
        {
          id: 'deal_guard_stale',
          slug: 'guard-stale-serum-8d',
          title: 'Stale Guard Serum EightDays',
          url: 'https://plumgoodness.com/products/stale-guard-serum',
          track: 'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fplumgoodness.com%2Fproducts%2Fstale-guard-serum',
          price: 499,
          avail: 'IN_STOCK',
          status: 'AFFILIATE_VERIFIED',
          verifiedAt: staleTs
        },
        {
          id: 'deal_guard_null_ver',
          slug: 'guard-null-verified-serum',
          title: 'NullVerified Guard Serum',
          url: 'https://plumgoodness.com/products/nullver-guard-serum',
          track: 'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fplumgoodness.com%2Fproducts%2Fnullver-guard-serum',
          price: 499,
          avail: 'IN_STOCK',
          status: 'AFFILIATE_VERIFIED',
          verifiedAt: null
        },
        {
          id: 'deal_guard_oos',
          slug: 'guard-oos-serum',
          title: 'OutOfStock Guard Serum',
          url: 'https://plumgoodness.com/products/oos-guard-serum',
          track: 'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fplumgoodness.com%2Fproducts%2Foos-guard-serum',
          price: 499,
          avail: 'OUT_OF_STOCK',
          status: 'AFFILIATE_VERIFIED',
          verifiedAt: freshTs
        },
        {
          id: 'deal_guard_unknown_avail',
          slug: 'guard-unknown-avail-serum',
          title: 'UnknownAvail Guard Serum',
          url: 'https://plumgoodness.com/products/unknown-guard-serum',
          track: 'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fplumgoodness.com%2Fproducts%2Funknown-guard-serum',
          price: 499,
          avail: 'UNKNOWN',
          status: 'AFFILIATE_VERIFIED',
          verifiedAt: freshTs
        },
        {
          id: 'deal_guard_zero_price',
          slug: 'guard-zero-price-serum',
          title: 'ZeroPrice Guard Serum',
          url: 'https://plumgoodness.com/products/zero-guard-serum',
          track: 'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fplumgoodness.com%2Fproducts%2Fzero-guard-serum',
          price: 0,
          avail: 'IN_STOCK',
          status: 'AFFILIATE_VERIFIED',
          verifiedAt: freshTs
        }
      ];

      for (const f of fixtures) {
        db.prepare(`
          INSERT INTO public_deals (
            id, slug, canonical_slug, title, brand, merchant, category, sector_code,
            product_url, affiliate_url, current_price_inr, currency, reference_price_inr,
            discount_percent, availability, verification_status, deal_kind, evidence_json,
            is_monetizable, product_verified, affiliate_verified, last_verified_at, created_at, updated_at
          ) VALUES (
            ?, ?, ?, ?, 'Plum', 'Plum Goodness', 'Skincare', 'SECTOR_C_BEAUTY_SKINCARE',
            ?, ?, ?, 'INR', 699,
            29, ?, ?, 'PRODUCT', ?,
            1, 1, 1, ?, datetime('now'), datetime('now')
          )
        `).run(
          f.id,
          f.slug,
          f.slug,
          f.title,
          f.url,
          f.track,
          f.price,
          f.avail,
          f.status,
          JSON.stringify({ affiliateNetwork: 'CUELINKS', affiliateCampaignId: '4098' }),
          f.verifiedAt
        );

        // Also seed matching partner_offers so customer-desk LANE_C would hit if not gated
        db.prepare(`
          INSERT INTO partner_offers (
            id, partner_id, organization_id, title, offer_slug, category, target_customer,
            price_inr, destination_url, authorized_tracking_url, availability, active, status,
            last_verified_at, created_at, updated_at
          ) VALUES (
            ?, 'part_cuelinks', 'org_owner_primary', ?, ?, 'Skincare', 'All',
            ?, ?, ?, ?, 1, 'ACTIVE', ?, datetime('now'), datetime('now')
          )
        `).run(
          f.id,
          f.title,
          f.slug,
          f.price,
          f.url,
          f.track,
          f.avail,
          f.verifiedAt
        );
      }

      const engine = AutonomousDealDiscoveryEngine.getInstance();

      // A. Shared helper check
      expect(evaluateDealEligibility({ availability: 'IN_STOCK', currentPriceINR: 499, verificationStatus: 'VERIFIED', lastVerifiedAt: freshTs, isMonetizable: true }).eligible).toBe(true);
      expect(evaluateDealEligibility({ availability: 'UNKNOWN', currentPriceINR: 499, verificationStatus: 'VERIFIED', lastVerifiedAt: freshTs, isMonetizable: true }).eligible).toBe(false);
      expect(evaluateDealEligibility({ availability: 'IN_STOCK', currentPriceINR: 0, verificationStatus: 'VERIFIED', lastVerifiedAt: freshTs, isMonetizable: true }).eligible).toBe(false);
      expect(evaluateDealEligibility({ availability: 'IN_STOCK', currentPriceINR: 499, verificationStatus: 'VERIFIED', lastVerifiedAt: staleTs, isMonetizable: true }).eligible).toBe(false);
      expect(evaluateDealEligibility({ availability: 'IN_STOCK', currentPriceINR: 499, verificationStatus: 'VERIFIED', lastVerifiedAt: null, isMonetizable: true }).eligible).toBe(false);

      // B. Catalogue (getEligiblePublicDeals)
      const eligibleRes = await engine.getEligiblePublicDeals({ limit: 50 });
      expect(eligibleRes.deals.map((d) => d.id)).toEqual(['deal_guard_valid']);

      // C. resolveDeal()
      const validResolved = await engine.resolveDeal('deal_guard_valid');
      expect(validResolved?.id).toBe('deal_guard_valid');
      for (const badId of ['deal_guard_stale', 'deal_guard_null_ver', 'deal_guard_oos', 'deal_guard_unknown_avail', 'deal_guard_zero_price']) {
        expect(await engine.resolveDeal(badId), badId).toBeNull();
      }

      // D. Customer-desk matching (public_deals + partner_offers)
      const desk = SalesConversationEngine.getInstance();
      const validDesk = await desk.handleInboundMessage({
        organizationId: 'org_owner_primary',
        businessId: 'biz_platform_aro',
        senderContact: 'cust_valid',
        channel: 'WEB_DESK',
        messageText: 'price for Valid Guard Serum 599',
        productSlugOrContext: 'guard-valid-serum-599'
      });
      expect(validDesk.resolvedOffer?.idOrSlug).toBe('guard-valid-serum-599');

      for (const bad of fixtures.slice(1)) {
        const res = await desk.handleInboundMessage({
          organizationId: 'org_owner_primary',
          businessId: 'biz_platform_aro',
          senderContact: `cust_${bad.id}`,
          channel: 'WEB_DESK',
          messageText: `price for ${bad.title}`,
          productSlugOrContext: bad.slug
        });
        expect(res.resolvedOffer?.idOrSlug, bad.id).not.toBe(bad.slug);
      }

      // E. Backend /api/v1/public/deals/:id/redirect & Worker /go/:dealId reject all bad cases (no Cuelinks redirect)
      for (const bad of fixtures.slice(1)) {
        const redRes = await app.request(`/api/v1/public/deals/${bad.id}/redirect`, {
          headers: { 'User-Agent': 'Mozilla/5.0 Chrome/125.0.0.0' }
        });
        expect(redRes.status, bad.id).toBeGreaterThanOrEqual(400);
        expect(redRes.headers.get('location'), bad.id).toBeNull();

        const row = db.prepare(`SELECT * FROM public_deals WHERE id = ?`).get(bad.id) as any;
        const mockD1 = {
          prepare: () => ({
            bind: () => ({
              first: async () => row,
              run: async () => ({ success: true })
            })
          })
        };
        const edgeRes = await handleWorkerFetch(
          new Request(`https://edge.pricedropdeals.in/go/${bad.id}`, { method: 'GET' }),
          { BACKEND_URL: 'https://ai-marketing-organization.onrender.com', CRON_PING_SECRET: 's', DB: mockD1 as any }
        );
        expect(edgeRes.headers.get('x-edge-redirect'), bad.id).toMatch(/^fallback:/);
        expect(edgeRes.headers.get('location') || '', bad.id).not.toContain('linksredirect.com');
      }
    });

    it('deactivates corresponding partner_offers when merchant probe marks deal OUT_OF_STOCK or deactivateExpiredDeals marks EXPIRED', async () => {
      const db = getDb();
      db.pragma('foreign_keys = OFF');
      db.prepare(`DELETE FROM public_deals`).run();
      db.prepare(`DELETE FROM partner_offers`).run();

      db.prepare(`
        INSERT OR REPLACE INTO partners (id, organization_id, name, industry, website, network, authorization_status, approval_status, active_status, updated_at)
        VALUES ('part_cuelinks', 'org_owner_primary', 'Cuelinks', 'E-commerce', 'https://cuelinks.com', 'CUELINKS', 'AUTHORIZED', 'APPROVED', 1, datetime('now'))
      `).run();

      const staleTs = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
      db.prepare(`
        INSERT INTO public_deals (
          id, slug, canonical_slug, title, brand, merchant, category, sector_code,
          product_url, affiliate_url, current_price_inr, currency, reference_price_inr,
          discount_percent, availability, verification_status, deal_kind, evidence_json,
          is_monetizable, product_verified, affiliate_verified, last_verified_at, created_at, updated_at
        ) VALUES (
          'deal_probe_sync_oos', 'probe-sync-oos', 'probe-sync-oos', 'Probe OOS Toner', 'Minimalist', 'Minimalist', 'Skincare', 'SECTOR_C_BEAUTY_SKINCARE',
          'https://beminimalist.co/products/probe-sync-oos', 'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fbeminimalist.co%2Fproducts%2Fprobe-sync-oos', 399, 'INR', 499,
          20, 'IN_STOCK', 'AFFILIATE_VERIFIED', 'PRODUCT', ?,
          1, 1, 1, ?, datetime('now'), datetime('now')
        )
      `).run(JSON.stringify({ affiliateNetwork: 'CUELINKS', affiliateCampaignId: '5010' }), staleTs);

      db.prepare(`
        INSERT INTO partner_offers (
          id, partner_id, organization_id, title, offer_slug, category, target_customer,
          price_inr, destination_url, authorized_tracking_url, availability, active, status,
          last_verified_at, created_at, updated_at
        ) VALUES (
          'deal_probe_sync_oos', 'part_cuelinks', 'org_owner_primary', 'Probe OOS Toner', 'probe-sync-oos', 'Skincare', 'All',
          399, 'https://beminimalist.co/products/probe-sync-oos', 'https://linksredirect.com/?cid=331585', 'IN_STOCK', 1, 'ACTIVE',
          ?, datetime('now'), datetime('now')
        )
      `).run(new Date().toISOString());

      vi.spyOn(CommercialOpportunitySelector.getInstance(), 'probeMerchantProduct').mockResolvedValue({
        probed: true,
        status: 'DEAD_OR_OUT_OF_STOCK',
        httpStatus: 200,
        available: false
      });

      const engine = AutonomousDealDiscoveryEngine.getInstance();
      await engine.refreshStalePublicDeals({ limit: 5 });

      const dealRow = db.prepare(`SELECT availability FROM public_deals WHERE id = 'deal_probe_sync_oos'`).get() as any;
      expect(dealRow.availability).toBe('OUT_OF_STOCK');

      const offerRow = db.prepare(`SELECT active, status, availability FROM partner_offers WHERE id = 'deal_probe_sync_oos'`).get() as any;
      expect(Number(offerRow.active)).toBe(0);
      expect(offerRow.status).toBe('OUT_OF_STOCK');
      expect(offerRow.availability).toBe('OUT_OF_STOCK');

      // Customer-desk cannot surface deactivated offer anymore
      const deskRes = await SalesConversationEngine.getInstance().handleInboundMessage({
        organizationId: 'org_owner_primary',
        businessId: 'biz_platform_aro',
        senderContact: 'cust_probe_oos',
        channel: 'WEB_DESK',
        messageText: 'price for Probe OOS Toner',
        productSlugOrContext: 'probe-sync-oos'
      });
      expect(deskRes.resolvedOffer?.idOrSlug).not.toBe('probe-sync-oos');
    });
  });

  describe('3. P1 Idempotent Commission Reversals', () => {
    it('replaying REFUND/CANCEL/CHARGEBACK reversal inserts only ONE deterministic negative COMMISSION_REFUND row in revenue_records', async () => {
      const db = getDb();
      db.pragma('foreign_keys = OFF');
      db.prepare(`DELETE FROM revenue_records`).run();
      db.prepare(`DELETE FROM commission_records`).run();

      const adapter = new ConversionVerificationAdapter();
      const commId = 'comm_replay_test_01';

      db.prepare(`
        INSERT INTO commission_records (
          id, referral_id, partner_id, offer_id, organization_id, external_transaction_id,
          event_type, external_status, expected_commission_inr, verified_commission_inr,
          received_commission_inr, verification_source, evidence_json, status, created_at
        ) VALUES (
          ?, 'ref_1', 'cuelinks', 'offer_1', 'org_owner_primary', 'ext_tx_replay_01',
          'CONVERSION_APPROVED', 'approved', 250, 250,
          0, 'CUELINKS_API', '{}', 'COMMISSION_APPROVED', datetime('now')
        )
      `).run(commId);

      // Sync approved positive revenue entry
      await (adapter as any).syncRevenueLedger({
        id: commId,
        referralId: 'ref_1',
        partnerId: 'cuelinks',
        offerId: 'offer_1',
        organizationId: 'org_owner_primary',
        externalTransactionId: 'ext_tx_replay_01',
        eventType: 'CONVERSION_APPROVED',
        externalStatus: 'approved',
        expectedCommissionINR: 250,
        verifiedCommissionINR: 250,
        receivedCommissionINR: 0,
        verificationSource: 'CUELINKS_API',
        evidence: {},
        status: 'COMMISSION_APPROVED',
        createdAt: new Date().toISOString()
      });

      const refundPayload = {
        id: commId,
        referralId: 'ref_1',
        partnerId: 'cuelinks',
        offerId: 'offer_1',
        organizationId: 'org_owner_primary',
        externalTransactionId: 'ext_tx_replay_01',
        eventType: 'REFUND',
        externalStatus: 'refunded',
        expectedCommissionINR: 250,
        verifiedCommissionINR: 0,
        receivedCommissionINR: 0,
        verificationSource: 'CUELINKS_API',
        evidence: {},
        status: 'REFUNDED' as const,
        createdAt: new Date().toISOString()
      };

      // Replay REFUND, CANCELLED, and CHARGEBACK multiple times
      await (adapter as any).syncRevenueLedger(refundPayload);
      await (adapter as any).syncRevenueLedger(refundPayload);
      await (adapter as any).syncRevenueLedger({ ...refundPayload, status: 'CANCELLED' });
      await (adapter as any).syncRevenueLedger({ ...refundPayload, status: 'CHARGEBACK' });

      const refundRows = db
        .prepare(`SELECT * FROM revenue_records WHERE transaction_id = ? AND revenue_type = 'COMMISSION_REFUND'`)
        .all(commId) as any[];
      expect(refundRows).toHaveLength(1);
      expect(refundRows[0].id).toBe(`rev_refund_${commId}`);
      expect(Number(refundRows[0].amount_inr)).toBe(-250);

      const netRow = db
        .prepare(`SELECT COALESCE(SUM(amount_inr), 0) AS net FROM revenue_records WHERE transaction_id = ?`)
        .get(commId) as any;
      expect(Number(netRow.net)).toBe(0);
    });
  });

  describe('4. Remaining 4 Audit Closures (PR #129)', () => {
    it('blocks unauthenticated GET /api/v1/public/autonomy-status with 401 and keeps /public/financial-truth free of PII and tokens', async () => {
      const unauthStatus = await app.request('/api/v1/public/autonomy-status');
      expect(unauthStatus.status).toBe(401);

      const session = OwnerAuthService.getInstance().createSession('127.0.0.1');
      const authStatus = await app.request('/api/v1/public/autonomy-status', {
        headers: { Authorization: `Bearer ${session.token}` }
      });
      expect(authStatus.status).toBe(200);

      const truthRes = await app.request('/api/v1/public/financial-truth');
      expect(truthRes.status).toBe(200);
      const truthText = await truthRes.text();
      expect(truthText).not.toMatch(/wa\.me|whatsapp|token|@|prospect/i);
    });

    it('enforces validateAllowedMerchantUrl (dot-boundary, HTTPS, standard port, no credentials) and rejects unsafe redirect hops', async () => {
      // Valid root and dot-boundary subdomains pass
      expect(validateAllowedMerchantUrl('https://plumgoodness.com/products/serum').allowed).toBe(true);
      expect(validateAllowedMerchantUrl('https://shop.plumgoodness.com/products/serum').allowed).toBe(true);

      // Lookalike, HTTP, non-443 port, embedded credentials, and SSRF targets fail
      expect(validateAllowedMerchantUrl('https://plumgoodness.com.attacker.test/products/serum').allowed).toBe(false);
      expect(validateAllowedMerchantUrl('http://plumgoodness.com/products/serum').allowed).toBe(false);
      expect(validateAllowedMerchantUrl('https://plumgoodness.com:8443/products/serum').allowed).toBe(false);
      expect(validateAllowedMerchantUrl('https://user:pass@plumgoodness.com/products/serum').allowed).toBe(false);
      expect(validateAllowedMerchantUrl('https://169.254.169.254/latest/meta-data/').allowed).toBe(false);

      // probeMerchantProduct fetches with redirect: 'manual' and rejects redirect hop to unallowlisted / SSRF host
      const hopTargets: string[] = [];
      const redirectFetch = vi.fn().mockImplementation(async (url: any, init?: any) => {
        hopTargets.push(String(url));
        expect(init?.redirect).toBe('manual');
        if (String(url).includes('plumgoodness.com')) {
          return new Response('', {
            status: 302,
            headers: { location: 'https://169.254.169.254/latest/meta-data/' }
          });
        }
        return new Response('SHOULD_NOT_BE_REACHED', { status: 200 });
      });

      const probeRes = await CommercialOpportunitySelector.getInstance().probeMerchantProduct(
        'https://plumgoodness.com/products/vitamin-c-serum',
        redirectFetch as any
      );
      expect(probeRes.probed).toBe(false);
      expect(probeRes.error).toMatch(/SSRF|UNALLOWLISTED/i);
      expect(hopTargets.some((u) => u.includes('169.254.169.254'))).toBe(false);

      // inspectAndMonetizeProductUrl fetches with redirect: 'manual' and rejects lookalike redirect hop
      const monetizeFetch = vi.fn().mockImplementation(async (url: any, init?: any) => {
        expect(init?.redirect).toBe('manual');
        if (String(url).includes('plumgoodness.com/products/')) {
          return new Response('', {
            status: 302,
            headers: { location: 'https://plumgoodness.com.attacker.test/steal' }
          });
        }
        return new Response('<html><title>Evil</title></html>', { status: 200 });
      });
      const engine = AutonomousDealDiscoveryEngine.getInstance();
      engine.setFetchFn(monetizeFetch as any);
      const inspectRes = await engine.inspectAndMonetizeProductUrl('https://plumgoodness.com/products/niacinamide');
      expect(inspectRes.deal).toBeNull();
      expect(inspectRes.error).toBe('UNALLOWLISTED_MERCHANT_DOMAIN');
      expect(monetizeFetch).toHaveBeenCalledTimes(1);
    });

    it('rejects future lastVerifiedAt (>5m skew) and fails closed in refreshStalePublicDeals on PROBE_ERROR until re-verified', async () => {
      const nowMs = Date.now();
      const baseDeal = {
        availability: 'IN_STOCK',
        currentPriceINR: 599,
        verificationStatus: 'AFFILIATE_VERIFIED',
        isMonetizable: 1,
        productVerified: 1,
        affiliateVerified: 1
      };
      expect(
        evaluateDealEligibility({ ...baseDeal, lastVerifiedAt: new Date(nowMs + 2 * 60 * 1000).toISOString() }, { nowMs }).eligible
      ).toBe(true);
      const futureRes = evaluateDealEligibility(
        { ...baseDeal, lastVerifiedAt: new Date(nowMs + 10 * 60 * 1000).toISOString() },
        { nowMs }
      );
      expect(futureRes.eligible).toBe(false);
      expect(futureRes.reason).toBe('DEAL_LAST_VERIFIED_FUTURE');

      const db = getDb();
      db.pragma('foreign_keys = OFF');
      db.prepare(`DELETE FROM public_deals`).run();
      db.prepare(`DELETE FROM partner_offers`).run();
      db.prepare(`
        INSERT OR REPLACE INTO partners (id, organization_id, name, industry, website, network, authorization_status, approval_status, active_status, updated_at)
        VALUES ('part_cuelinks', 'org_owner_primary', 'Cuelinks', 'E-commerce', 'https://cuelinks.com', 'CUELINKS', 'AUTHORIZED', 'APPROVED', 1, datetime('now'))
      `).run();

      // Deal is within 7d window but older than stale threshold (48h) so refreshStalePublicDeals probes it
      const staleTs = new Date(Date.now() - 48 * 3600 * 1000).toISOString();
      db.prepare(`
        INSERT INTO public_deals (
          id, slug, canonical_slug, title, brand, merchant, category, sector_code,
          product_url, affiliate_url, current_price_inr, currency, reference_price_inr,
          discount_percent, availability, verification_status, deal_kind, evidence_json,
          is_monetizable, product_verified, affiliate_verified, last_verified_at, created_at, updated_at
        ) VALUES (
          'deal_fail_closed_probe', 'fail-closed-serum', 'fail-closed-serum', 'Fail Closed Serum', 'Minimalist', 'BeMinimalist', 'Skincare', 'SECTOR_C_BEAUTY_SKINCARE',
          'https://beminimalist.co/products/fail-closed-serum', 'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fbeminimalist.co%2Fproducts%2Ffail-closed-serum',
          549, 'INR', 599, 8, 'IN_STOCK', 'AFFILIATE_VERIFIED', 'PRODUCT', ?, 1, 1, 1, ?, datetime('now'), datetime('now')
        )
      `).run(JSON.stringify({ affiliateNetwork: 'CUELINKS', affiliateCampaignId: '5010' }), staleTs);

      db.prepare(`
        INSERT INTO partner_offers (
          id, partner_id, organization_id, title, offer_slug, category, target_customer,
          price_inr, destination_url, authorized_tracking_url, availability, active, status,
          last_verified_at, created_at, updated_at
        ) VALUES (
          'deal_fail_closed_probe', 'part_cuelinks', 'org_owner_primary', 'Fail Closed Serum', 'fail-closed-serum', 'Skincare', 'All',
          549, 'https://beminimalist.co/products/fail-closed-serum', 'https://linksredirect.com/?cid=331585',
          'IN_STOCK', 1, 'ACTIVE', ?, datetime('now'), datetime('now')
        )
      `).run(staleTs);

      const probeSpy = vi
        .spyOn(CommercialOpportunitySelector.getInstance(), 'probeMerchantProduct')
        .mockRejectedValueOnce(new Error('ETIMEDOUT: connect timeout'));

      const engine = AutonomousDealDiscoveryEngine.getInstance();
      await engine.refreshStalePublicDeals({ limit: 5 });

      const failedDeal = db.prepare(`SELECT product_verified, verification_status, is_monetizable FROM public_deals WHERE id = 'deal_fail_closed_probe'`).get() as any;
      expect(Number(failedDeal.product_verified)).toBe(0);
      expect(failedDeal.verification_status).toBe('UNVERIFIED');
      expect(Number(failedDeal.is_monetizable)).toBe(0);

      const failedOffer = db.prepare(`SELECT active, status FROM partner_offers WHERE id = 'deal_fail_closed_probe'`).get() as any;
      expect(Number(failedOffer.active)).toBe(0);
      expect(failedOffer.status).toBe('UNVERIFIED');

      const eligibleAfterFail = await engine.getEligiblePublicDeals({ limit: 20 });
      expect(eligibleAfterFail.deals.map((d) => d.id)).not.toContain('deal_fail_closed_probe');

      // Subsequent successful probe re-verifies the deal and reactivates partner_offers
      probeSpy.mockResolvedValueOnce({
        probed: true,
        status: 'IN_STOCK',
        httpStatus: 200,
        available: true,
        priceINR: 529,
        referencePriceINR: 599
      });
      await engine.refreshStalePublicDeals({ limit: 5 });

      const recoveredDeal = db.prepare(`SELECT product_verified, verification_status, is_monetizable, current_price_inr FROM public_deals WHERE id = 'deal_fail_closed_probe'`).get() as any;
      expect(Number(recoveredDeal.product_verified)).toBe(1);
      expect(recoveredDeal.verification_status).toBe('AFFILIATE_VERIFIED');
      expect(Number(recoveredDeal.is_monetizable)).toBe(1);
      expect(Number(recoveredDeal.current_price_inr)).toBe(529);

      const recoveredOffer = db.prepare(`SELECT active, status FROM partner_offers WHERE id = 'deal_fail_closed_probe'`).get() as any;
      expect(Number(recoveredOffer.active)).toBe(1);
      expect(recoveredOffer.status).toBe('ACTIVE');
    });

    it('reconciles FinancialTruthLedger affiliate revenue strictly from canonical revenue_records', () => {
      const db = getDb();
      db.pragma('foreign_keys = OFF');
      db.prepare(`DELETE FROM revenue_records`).run();

      // Insert divergent legacy SQLite row (must be ignored in favor of canonical revenue_records)
      try {
        db.exec(`CREATE TABLE IF NOT EXISTS affiliate_conversions (id TEXT PRIMARY KEY, commission_inr REAL, status TEXT, is_test INTEGER DEFAULT 0)`);
        db.prepare(`DELETE FROM affiliate_conversions`).run();
        db.prepare(`INSERT INTO affiliate_conversions (id, commission_inr, status, is_test) VALUES ('legacy_1', 99999, 'PAID_OUT', 0)`).run();
      } catch {}

      db.prepare(`
        INSERT INTO revenue_records (id, organization_id, business_id, revenue_type, source, transaction_id, amount_inr, currency, verified, verification_method, classification, timestamp)
        VALUES
          ('rev_aff_1', 'org_owner_primary', 'part_cuelinks', 'VERIFIED_COMMISSION', 'EXTERNAL_CONVERSION', 'comm_1', 600, 'INR', 1, 'CUELINKS_API', 'REAL', datetime('now')),
          ('rev_aff_2', 'org_owner_primary', 'part_cuelinks', 'VERIFIED_COMMISSION', 'EXTERNAL_CONVERSION', 'comm_2', 400, 'INR', 1, 'BANK_CLEARED', 'REAL', datetime('now')),
          ('rev_aff_refund', 'org_owner_primary', 'part_cuelinks', 'COMMISSION_REFUND', 'PARTNER_REVERSAL', 'comm_3', -150, 'INR', 1, 'CUELINKS_API', 'REAL', datetime('now')),
          ('rev_aff_test', 'org_owner_primary', 'part_cuelinks', 'VERIFIED_COMMISSION', 'EXTERNAL_CONVERSION', 'comm_test', 5000, 'INR', 1, 'CUELINKS_API', 'TEST', datetime('now'))
      `).run();

      const snapshot = FinancialTruthLedger.getInstance().getFinancialTruthSnapshot();
      expect(snapshot.affiliateCommissionEarnedINR).toBe(850); // 600 + 400 - 150 (ignores legacy 99999 and TEST 5000)
      expect(snapshot.affiliateCommissionReceivedINR).toBe(400);
    });
  });
});
