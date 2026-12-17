import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';

vi.hoisted(() => {
  process.env.DATABASE_PATH = ':memory:';
});

import { getDb, closeDb } from '../../src/db/client.js';
import { AutonomousDealDiscoveryEngine } from '../../src/commission/autonomous-deal-discovery-engine.js';
import { CommercialOpportunitySelector } from '../../src/commission/commercial-opportunity-selector.js';
import { CuelinksV3Client } from '../../src/commission/cuelinks-v3-client.js';
import { CuelinksSyncManager } from '../../src/commission/cuelinks-sync-manager.js';
import { GeminiProvider } from '../../src/ai/gemini-provider.js';
import { UnifiedQuotaService } from '../../src/quota/unified-quota-service.js';
import { SystemReadinessEngine } from '../../src/control-plane/system-readiness.js';
import { StaticSiteGenerator } from '../../src/commission/static-site-generator.js';
import { handleWorkerFetch } from '../../../cloudflare-worker/src/worker.js';
import {
  appendTamperEvidentLedgerRows,
  verifyLedgerHashChain,
  runAutonomousCatalogWorker,
  probeProductWithTimeout
} from '../../../../scripts/autonomous-catalog-worker.mjs';
import { checkSourceInvariants } from '../../../../scripts/lint-repo-invariants.mjs';

describe('Post-ebb5885 Safety Fixes, Autonomous Commerce Worker, Edge Redirect & Front-Door Intent Matcher', () => {
  const originalEnv = { ...process.env };
  const tempDirs: string[] = [];

  beforeEach(() => {
    closeDb();
    getDb();
    AutonomousDealDiscoveryEngine.resetInstance();
    AutonomousDealDiscoveryEngine.invalidateEligibleDealsCache();
    GeminiProvider.resetHealthForTesting();
    UnifiedQuotaService.getInstance().resetForTesting?.();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  });

  it('1) persistDealToD1 invalidates old product_verified and last_verified_at when product_url changes for the same deal ID', async () => {
    const db = getDb();
    db.pragma('foreign_keys = OFF');
    const engine = AutonomousDealDiscoveryEngine.getInstance();
    const verifiedTs = new Date().toISOString();

    await (engine as any).persistDealToD1(
      {
        id: 'deal_identity_guard_1',
        slug: 'plum-niacinamide-30ml',
        canonicalSlug: 'plum-niacinamide-30ml',
        title: 'Plum 10% Niacinamide Face Serum 30ml',
        brand: 'Plum',
        merchant: 'Plum Goodness',
        category: 'Skincare',
        sectorCode: 'SECTOR_C_BEAUTY_SKINCARE',
        productUrl: 'https://plumgoodness.com/products/10-niacinamide-face-serum-30ml',
        trackingUrl: 'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fplumgoodness.com%2Fproducts%2F10-niacinamide-face-serum-30ml',
        currentPriceINR: 549,
        currency: 'INR',
        referencePriceINR: 649,
        verifiedDiscountPercent: 15,
        availability: 'IN_STOCK',
        verificationStatus: 'AFFILIATE_VERIFIED',
        discountVerificationType: 'MERCHANT_LISTED_MRP',
        dealKind: 'PRODUCT',
        isMonetizable: true,
        productVerified: true,
        affiliateVerified: true,
        lastVerifiedAt: verifiedTs,
        rejectionReasons: [],
        evidenceJson: { sources: ['https://plumgoodness.com/products/10-niacinamide-face-serum-30ml'], verificationLogs: [] }
      } as any,
      'org_owner_primary',
      'biz_platform_aro'
    );

    const beforeRow = db
      .prepare(`SELECT product_url, product_verified, last_verified_at, current_price_inr FROM public_deals WHERE id = 'deal_identity_guard_1'`)
      .get() as any;
    expect(Number(beforeRow.product_verified)).toBe(1);
    expect(beforeRow.last_verified_at).toBe(verifiedTs);

    // Same ID, DIFFERENT product_url -> MUST invalidate old verification (product_verified=0, last_verified_at=NULL)
    await (engine as any).persistDealToD1(
      {
        id: 'deal_identity_guard_1',
        slug: 'plum-retinol-30ml',
        canonicalSlug: 'plum-retinol-30ml',
        title: 'Plum 1% Retinol Night Serum 30ml',
        brand: 'Plum',
        merchant: 'Plum Goodness',
        category: 'Skincare',
        sectorCode: 'SECTOR_C_BEAUTY_SKINCARE',
        productUrl: 'https://plumgoodness.com/products/1-retinol-night-serum-30ml',
        trackingUrl: 'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fplumgoodness.com%2Fproducts%2F1-retinol-night-serum-30ml',
        currentPriceINR: 0,
        currency: 'INR',
        availability: 'UNKNOWN',
        verificationStatus: 'UNVERIFIED',
        discountVerificationType: 'NONE',
        dealKind: 'PRODUCT',
        isMonetizable: false,
        productVerified: false,
        affiliateVerified: true,
        lastVerifiedAt: undefined,
        rejectionReasons: [],
        evidenceJson: { sources: ['https://plumgoodness.com/products/1-retinol-night-serum-30ml'], verificationLogs: [] }
      } as any,
      'org_owner_primary',
      'biz_platform_aro'
    );

    const afterRow = db
      .prepare(`SELECT product_url, product_verified, last_verified_at, verification_status FROM public_deals WHERE id = 'deal_identity_guard_1'`)
      .get() as any;
    expect(afterRow.product_url).toBe('https://plumgoodness.com/products/1-retinol-night-serum-30ml');
    expect(Number(afterRow.product_verified)).toBe(0);
    expect(afterRow.last_verified_at).toBeNull();
    expect(afterRow.verification_status).toBe('UNVERIFIED');
  });

  it('2) promoteUnverifiedRawCuelinksDeals rejects non-deal_cl_* IDs, homepage/collection URLs, and skincare live prices > ₹800', async () => {
    const db = getDb();
    db.prepare(`DELETE FROM public_deals`).run();
    const createdAt = '2026-12-01T00:00:00.000Z';

    const insertSql = `
      INSERT INTO public_deals (
        id, slug, canonical_slug, title, brand, merchant, category, sector_code,
        product_url, affiliate_url, current_price_inr, currency, reference_price_inr,
        discount_percent, availability, verification_status, deal_kind, evidence_json,
        is_monetizable, discount_verification_type, next_recheck_at, last_verified_at,
        expiry_date, product_verified, affiliate_verified, created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, 'Plum', 'PlumGoodness', 'Skincare', 'SECTOR_C_BEAUTY_SKINCARE',
        ?, ?, ?, 'INR', 799,
        0, 'UNKNOWN', 'UNVERIFIED_FEED', 'PRODUCT', '{}',
        0, 'NONE', NULL, NULL,
        NULL, 0, 1, ?, ?
      )
    `;

    // 1. Non-deal_cl_* ID -> MUST be ignored
    db.prepare(insertSql).run(
      'deal_manual_non_cl',
      'manual-non-cl-serum',
      'manual-non-cl-serum',
      'Plum 10% Niacinamide Face Serum 30ml',
      'https://plumgoodness.com/products/manual-non-cl-serum',
      'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fplumgoodness.com%2Fproducts%2Fmanual-non-cl-serum',
      500,
      createdAt,
      createdAt
    );

    // 2. Homepage URL -> MUST be rejected
    db.prepare(insertSql).run(
      'deal_cl_homepage',
      'plum-homepage',
      'plum-homepage',
      'Plum Skincare Serum Storefront',
      'https://plumgoodness.com/',
      'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fplumgoodness.com%2F',
      500,
      createdAt,
      createdAt
    );

    // 3. Collection page URL -> MUST be rejected
    db.prepare(insertSql).run(
      'deal_cl_collection',
      'plum-collection-serums',
      'plum-collection-serums',
      'Plum Skincare Serums Collection',
      'https://plumgoodness.com/collections/face-serums',
      'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fplumgoodness.com%2Fcollections%2Fface-serums',
      500,
      createdAt,
      createdAt
    );

    // 4. Valid deal_cl_* product page, but LIVE probed price is ₹950 (> ₹800 skincare serum cap) -> MUST NOT promote
    db.prepare(insertSql).run(
      'deal_cl_over_800',
      'plum-luxury-serum-over-800',
      'plum-luxury-serum-over-800',
      'Plum Vitamin C Serum 50ml',
      'https://plumgoodness.com/products/plum-vitamin-c-serum-50ml',
      'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fplumgoodness.com%2Fproducts%2Fplum-vitamin-c-serum-50ml',
      450, // misleading feed price <= 800, but live probe returns 950!
      createdAt,
      createdAt
    );

    // 5. Valid deal_cl_* product page with LIVE probed price ₹549 <= ₹800 -> MUST promote
    db.prepare(insertSql).run(
      'deal_cl_valid_under_800',
      'plum-niacinamide-valid-549',
      'plum-niacinamide-valid-549',
      'Plum 10% Niacinamide Face Serum 30ml',
      'https://plumgoodness.com/products/plum-niacinamide-valid-549',
      'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fplumgoodness.com%2Fproducts%2Fplum-niacinamide-valid-549',
      0,
      createdAt,
      createdAt
    );

    const probedUrls: string[] = [];
    vi.spyOn(CommercialOpportunitySelector.getInstance(), 'probeMerchantProduct').mockImplementation(async (url: string) => {
      probedUrls.push(url);
      if (url.includes('plum-vitamin-c-serum-50ml')) {
        return { probed: true, status: 'IN_STOCK', httpStatus: 200, available: true, priceINR: 950, referencePriceINR: 1099 };
      }
      return { probed: true, status: 'IN_STOCK', httpStatus: 200, available: true, priceINR: 549, referencePriceINR: 649 };
    });

    const engine = AutonomousDealDiscoveryEngine.getInstance();
    const res = await engine.promoteUnverifiedRawCuelinksDeals({ limit: 5, concurrency: 2 });

    expect(probedUrls).not.toContain('https://plumgoodness.com/products/manual-non-cl-serum');
    expect(probedUrls).not.toContain('https://plumgoodness.com/');
    expect(probedUrls).not.toContain('https://plumgoodness.com/collections/face-serums');
    expect(res.rawFeedProbed).toBe(2);
    expect(res.rawFeedPromoted).toBe(1);
    expect(res.promotedIds).toEqual(['deal_cl_valid_under_800']);
    expect(res.telemetry.failures.some((f) => f.dealId === 'deal_cl_over_800' && f.failedStage === 'raw_price_cap_exceeded')).toBe(true);

    const overRow = db.prepare(`SELECT product_verified, last_verified_at FROM public_deals WHERE id = 'deal_cl_over_800'`).get() as any;
    expect(Number(overRow.product_verified)).toBe(0);
    expect(overRow.last_verified_at).toBeNull();
  });

  it('3) Hanging Cuelinks conversion aborts cleanly within shared deadline (maxRetries=0) without marking deal product_verified=1', async () => {
    const db = getDb();
    db.prepare(`DELETE FROM public_deals`).run();
    const createdAt = '2026-12-01T00:00:00.000Z';

    db.prepare(`
      INSERT INTO public_deals (
        id, slug, canonical_slug, title, brand, merchant, category, sector_code,
        product_url, affiliate_url, current_price_inr, currency, reference_price_inr,
        discount_percent, availability, verification_status, deal_kind, evidence_json,
        is_monetizable, discount_verification_type, next_recheck_at, last_verified_at,
        expiry_date, product_verified, affiliate_verified, created_at, updated_at
      ) VALUES (
        'deal_cl_hanging_conv', 'plum-hanging-conv', 'plum-hanging-conv',
        'Plum 10% Niacinamide Face Serum 30ml', 'Plum', 'PlumGoodness', 'Skincare', 'SECTOR_C_BEAUTY_SKINCARE',
        'https://plumgoodness.com/products/plum-hanging-conv', '', 0, 'INR', 649,
        0, 'UNKNOWN', 'UNVERIFIED_FEED', 'PRODUCT', '{}',
        0, 'NONE', NULL, NULL,
        NULL, 0, 0, ?, ?
      )
    `).run(createdAt, createdAt);

    process.env.CUELINKS_CHANNEL_ID = '331585';
    let convertFetchCalls = 0;
    const hangingClient = new CuelinksV3Client({
      apiKey: 'test_cuelinks_hanging_key',
      timeoutMs: 30_000,
      maxRetries: 3,
      fetchFn: (async (_url: any, init: any) => {
        convertFetchCalls++;
        return await new Promise((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      }) as any
    });

    const syncMgr = CuelinksSyncManager.getInstance(hangingClient);
    vi.spyOn(syncMgr, 'getApprovedChannel').mockResolvedValue({
      approved: true,
      channel: { id: '331585', name: 'ARO Deals', approval_status: 'approved' }
    } as any);

    vi.spyOn(CommercialOpportunitySelector.getInstance(), 'probeMerchantProduct').mockResolvedValue({
      probed: true,
      status: 'IN_STOCK',
      httpStatus: 200,
      available: true,
      priceINR: 525,
      referencePriceINR: 649
    });

    const engine = AutonomousDealDiscoveryEngine.getInstance();
    const startMs = Date.now();
    const res = await engine.promoteUnverifiedRawCuelinksDeals({
      limit: 1,
      concurrency: 1,
      perProbeTimeoutMs: 400,
      deadlineMs: Date.now() + 900,
      client: hangingClient
    });
    const elapsedMs = Date.now() - startMs;

    expect(elapsedMs).toBeLessThan(2000);
    expect(convertFetchCalls).toBe(1); // maxRetries=0 -> single attempt, zero retries
    expect(res.rawFeedPromoted).toBe(0);
    expect(res.rawFeedFailed).toBe(1);

    const row = db.prepare(`SELECT product_verified, last_verified_at FROM public_deals WHERE id = 'deal_cl_hanging_conv'`).get() as any;
    expect(Number(row.product_verified)).toBe(0);
    expect(row.last_verified_at).toBeNull();
  });

  it('4) Gemini HTTP 429 transitions directly to UNAVAILABLE after exactly 1 request with zero model-fallback retries', async () => {
    process.env.GEMINI_API_KEY = ['AI','za','SyTestLiveKeyFor429Terminal00000001'].join('');
    delete process.env.API_KEY;
    GeminiProvider.resetHealthForTesting();

    let calls = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      calls++;
      return new Response(
        JSON.stringify({ error: { code: 429, status: 'RESOURCE_EXHAUSTED', message: 'Quota exceeded' } }),
        { status: 429 }
      );
    });

    const provider = new GeminiProvider();
    await expect(
      provider.generateStructured({
        agentId: 'test_429_terminal',
        systemInstruction: 'Return JSON',
        prompt: 'first call',
        skipCache: true
      })
    ).rejects.toThrow(/429|RESOURCE_EXHAUSTED|UNAVAILABLE/i);

    expect(calls).toBe(1);
    expect(GeminiProvider.getHealthStatus().state).toBe('UNAVAILABLE');

    // Subsequent call during cooldown short-circuits without hitting fetch
    await expect(
      provider.generateStructured({
        agentId: 'test_429_terminal_second',
        systemInstruction: 'Return JSON',
        prompt: 'second call',
        skipCache: true
      })
    ).rejects.toThrow(/GEMINI_UNAVAILABLE|QUOTA LOCK ACTIVE/i);
    expect(calls).toBe(1);
    fetchSpy.mockRestore();
  });

  it('5) SystemReadinessEngine passes 12/12 READY for configured Price Drop Deals storefront even with legacy SmileKraft row, and lint-repo-invariants blocks legacy literals', () => {
    const db = getDb();
    db.pragma('foreign_keys = OFF');
    db.prepare(
      `INSERT OR REPLACE INTO businesses (id, organization_id, name, vertical_id, vertical_name, city, neighborhood, service_area_json, brand_voice)
       VALUES ('biz_legacy_dental_01', 'org_owner_primary', 'SmileKraft Dental Clinic Hyderabad', 'deals', 'Deals', 'Hyderabad', 'Central', '[]', 'Helpful')`
    ).run();
    db.prepare(
      `INSERT OR IGNORE INTO cuelinks_campaigns (campaign_id, name, merchant_domain, status, verification_source)
       VALUES ('cl_plum_4098', 'Plum Goodness', 'plumgoodness.com', 'ACTIVE', 'CUELINKS_API_V3')`
    ).run();

    process.env.PUBLIC_SITE_NAME = 'Price Drop Deals';
    process.env.PUBLIC_SITE_URL = 'https://price-drop-deals-india.pages.dev';
    process.env.PUBLIC_BASE_URL = 'https://price-drop-deals-india.pages.dev';

    const report = SystemReadinessEngine.evaluateReadiness('biz_legacy_dental_01');
    const landingCheck = report.checks.find((c) => c.id === 'landing_page_active');
    expect(landingCheck?.passed).toBe(true);
    expect(landingCheck?.details).toContain('Price Drop Deals');
    expect(landingCheck?.details).toContain('https://price-drop-deals-india.pages.dev');

    const passedCount = report.checks.filter((c) => c.passed).length;
    expect(passedCount).toBe(report.checks.length);
    expect(report.operatingState).toBe('READY_FOR_REAL_EXPERIMENT');

    // Verify lint-repo-invariants blocks legacy dental campaign literals in active commerce/readiness files
    const violations = checkSourceInvariants(
      `const url = 'https://smilekraftdental.in/aligners'; const id = 'conv_smilekraft_purchase';`,
      'packages/backend/src/commission/example-module.ts'
    );
    expect(violations.length).toBeGreaterThanOrEqual(1);
    expect(violations[0]).toContain('Hardcoded legacy dental/vertical campaign literal');
  });

  it('6) Cloudflare Worker GET /go/:dealId performs edge 302 redirect with subid & subid5, logs click asynchronously, and falls back to Render when D1 is unconfigured', async () => {
    const waitUntilPromises: Promise<unknown>[] = [];
    const loggedQueries: Array<{ sql: string; params: unknown[] }> = [];

    const mockD1 = {
      prepare(sql: string) {
        return {
          bind(...params: unknown[]) {
            return {
              async first<T>() {
                if (sql.includes('FROM public_deals')) {
                  return {
                    id: 'deal_plum_niacinamide',
                    affiliate_url: 'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fplumgoodness.com%2Fproducts%2Fniacinamide',
                    product_url: 'https://plumgoodness.com/products/niacinamide',
                    merchant: 'Plum Goodness',
                    category: 'Skincare',
                    availability: 'IN_STOCK',
                    product_verified: 1,
                    affiliate_verified: 1,
                    current_price_inr: 499,
                    is_monetizable: 1,
                    verification_status: 'AFFILIATE_VERIFIED',
                    last_verified_at: new Date().toISOString(),
                    expiry_date: null
                  } as unknown as T;
                }
                return null;
              },
              async run() {
                loggedQueries.push({ sql, params });
                return { success: true };
              }
            };
          }
        };
      }
    };

    const edgeRes = await handleWorkerFetch(
      new Request('https://edge.pricedropdeals.in/go/deal_plum_niacinamide?placement_id=intent_matcher', {
        method: 'GET',
        headers: { 'user-agent': 'Mozilla/5.0 Mobile', referer: 'https://price-drop-deals-india.pages.dev/' }
      }),
      {
        BACKEND_URL: 'https://ai-marketing-organization.onrender.com',
        CRON_PING_SECRET: 'test_cron_secret',
        DB: mockD1
      },
      {
        waitUntil: (p: Promise<unknown>) => {
          waitUntilPromises.push(p);
        }
      }
    );

    expect(edgeRes.status).toBe(302);
    expect(edgeRes.headers.get('cache-control')).toBe('no-store');
    expect(edgeRes.headers.get('x-edge-redirect')).toBe('hit');
    const location = edgeRes.headers.get('location') || '';
    const locUrl = new URL(location);
    expect(locUrl.hostname).toBe('linksredirect.com');
    expect(locUrl.searchParams.get('subid')).toMatch(/^clk_edge_/);
    expect(locUrl.searchParams.get('subid5')).toBe('intent_matcher');

    await Promise.all(waitUntilPromises);
    expect(loggedQueries.some((q) => q.sql.includes('INSERT INTO referral_click_events'))).toBe(true);

    // Fallback test when D1 binding and D1 REST credentials are NOT configured
    const fallbackRes = await handleWorkerFetch(
      new Request('https://edge.pricedropdeals.in/go/deal_plum_niacinamide?placement_id=intent_matcher', {
        method: 'GET'
      }),
      {
        BACKEND_URL: 'https://ai-marketing-organization.onrender.com',
        CRON_PING_SECRET: 'test_cron_secret'
      }
    );
    expect(fallbackRes.status).toBe(302);
    expect(fallbackRes.headers.get('location')).toBe(
      'https://ai-marketing-organization.onrender.com/api/v1/public/deals/deal_plum_niacinamide/redirect?placement_id=intent_matcher'
    );
  });

  it('7) Static storefront HTML includes 2-tap Intent Matcher, real Checked trust stamps, 1-tap Telegram deep link, edge /go/:dealId links, /ledger/prices.csv, and tamper-evident SHA-256 ledger chain', async () => {
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'post-ebb5885-ssg-'));
    tempDirs.push(outDir);
    const verifiedAt = new Date(Date.now() - 2 * 60 * 60 * 1000).toISOString();

    const deals = [
      {
        id: 'deal_boat_nirvana_anc',
        slug: 'boat-nirvana-ion-anc-earbuds',
        canonicalSlug: 'boat-nirvana-ion-anc-earbuds',
        title: 'boAt Nirvana Ion ANC Wireless Earbuds',
        brand: 'boAt',
        merchant: 'boAt Lifestyle',
        category: 'Electronics',
        productUrl: 'https://www.boat-lifestyle.com/products/nirvana-ion-anc',
        trackingUrl: 'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fwww.boat-lifestyle.com%2Fproducts%2Fnirvana-ion-anc',
        currentPriceINR: 1799,
        referencePriceINR: 2499,
        availability: 'IN_STOCK',
        productVerified: true,
        affiliateVerified: true,
        lastVerifiedAt: verifiedAt,
        evidenceJson: { isSeedFallback: false }
      },
      {
        id: 'deal_wakefit_pillow_set',
        slug: 'wakefit-memory-foam-pillow-set',
        canonicalSlug: 'wakefit-memory-foam-pillow-set',
        title: 'Wakefit Sleeping Pillow Set of 2',
        brand: 'Wakefit',
        merchant: 'Wakefit',
        category: 'Home & Furniture',
        productUrl: 'https://www.wakefit.co/pillows/sleeping-pillow-set',
        trackingUrl: 'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fwww.wakefit.co%2Fpillows%2Fsleeping-pillow-set',
        currentPriceINR: 1199,
        referencePriceINR: 1599,
        availability: 'IN_STOCK',
        productVerified: true,
        affiliateVerified: true,
        lastVerifiedAt: verifiedAt,
        evidenceJson: { isSeedFallback: false }
      }
    ];

    const generator = StaticSiteGenerator.getInstance();
    await generator.build({
      outputDir: outDir,
      deals,
      requireFreshDeals: true,
      config: {
        siteName: 'Price Drop Deals India',
        authorName: 'Price Drop Deals Editorial',
        contactEmail: 'support@ai-marketing-organization.onrender.com',
        siteUrl: 'https://price-drop-deals-india.pages.dev',
        apiBaseUrl: 'https://ai-marketing-organization.onrender.com',
        edgeRedirectBaseUrl: 'https://edge.pricedropdeals.in'
      }
    });

    const homeHtml = fs.readFileSync(path.join(outDir, 'index.html'), 'utf8');
    const dealsHtml = fs.readFileSync(path.join(outDir, 'deals', 'index.html'), 'utf8');

    for (const html of [homeHtml, dealsHtml]) {
      expect(html).toContain('interactive-intent-matcher');
      expect(html).toContain('Electronics &amp; Laptops');
      expect(html).toContain('Travel &amp; Flights');
      expect(html).toContain('Under ₹2,000');
      expect(html).toContain('Under ₹10,000');
      expect(html).toContain('Checked 2h ago at boAt Lifestyle: ₹1,799 · In Stock');
      expect(html).toContain('https://t.me/marketing101bot?start=w_all_all');
      expect(html).toContain('https://edge.pricedropdeals.in/go/deal_boat_nirvana_anc?placement_id=intent_matcher');
      expect(html).toContain('Verified Fresh Deals:');
      expect(html).toContain('/ledger/prices.csv');
    }

    // Verify tamper-evident SHA-256 ledger append, deduplication, and tamper detection
    const ledger1 = appendTamperEvidentLedgerRows('', [
      {
        date: '2026-12-05',
        deal_id: 'deal_plum_10_niac',
        merchant: 'Plum Goodness',
        title: 'Plum 10% Niacinamide Face Serum 30ml',
        price_inr: 499,
        availability: 'IN_STOCK',
        source_url: 'https://plumgoodness.com/products/10-niacinamide-face-serum-30ml'
      }
    ]);
    expect(ledger1.added).toBe(1);
    expect(verifyLedgerHashChain(ledger1.csv).valid).toBe(true);

    // Re-appending same (date, deal_id) deduplicates cleanly
    const ledger2 = appendTamperEvidentLedgerRows(ledger1.csv, [
      {
        date: '2026-12-05',
        deal_id: 'deal_plum_10_niac',
        merchant: 'Plum Goodness',
        title: 'Plum 10% Niacinamide Face Serum 30ml',
        price_inr: 499,
        availability: 'IN_STOCK',
        source_url: 'https://plumgoodness.com/products/10-niacinamide-face-serum-30ml'
      },
      {
        date: '2026-12-05',
        deal_id: 'deal_dotkey_vitc',
        merchant: 'Dot & Key',
        title: 'Dot & Key Vitamin C Serum 30ml',
        price_inr: 595,
        availability: 'IN_STOCK',
        source_url: 'https://www.dotandkey.com/products/vitamin-c-serum-30ml'
      }
    ]);
    expect(ledger2.added).toBe(1);
    expect(ledger2.totalRows).toBe(2);
    expect(verifyLedgerHashChain(ledger2.csv).valid).toBe(true);

    // Tampering with price breaks SHA-256 hash chain
    const tamperedCsv = ledger2.csv.replace(',499,', ',199,');
    expect(verifyLedgerHashChain(tamperedCsv).valid).toBe(false);

    // Smoke-test runAutonomousCatalogWorker end-to-end with mocked Shopify + Cuelinks fetch
    const workerOutDir = fs.mkdtempSync(path.join(os.tmpdir(), 'post-ebb5885-worker-'));
    tempDirs.push(workerOutDir);
    const workerSummary = await runAutonomousCatalogWorker({
      outputDir: workerOutDir,
      cuelinksApiKey: 'test_cuelinks_worker_key',
      cuelinksChannelId: '331585',
      accountId: '',
      apiToken: '',
      databaseId: '',
      maxProbes: 2,
      concurrency: 2,
      merchants: [
        {
          merchant: 'boAt Lifestyle',
          brand: 'boAt',
          slug: 'boat',
          origin: 'https://www.boat-lifestyle.com',
          campaignId: '7192',
          maxPriceINR: 25000,
          category: 'Electronics',
          sectorCode: 'SECTOR_B_ELECTRONICS',
          allowNonSkincare: true
        }
      ],
      fetchImpl: (async (url: string) => {
        if (url.includes('/products.json')) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                products: [
                  {
                    handle: 'boat-airdopes-141',
                    title: 'boAt Airdopes 141 Wireless Earbuds',
                    product_type: 'Electronics',
                    tags: ['earbuds', 'audio'],
                    variants: [{ id: 1, title: 'Black', price: '1299.00', compare_at_price: '4490.00', available: true }]
                  }
                ]
              })
          };
        }
        if (url.includes('/products/boat-airdopes-141.js')) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                title: 'boAt Airdopes 141 Wireless Earbuds',
                available: true,
                price: 129900,
                compare_at_price: 449000,
                variants: [{ id: 1, available: true, price: 129900, compare_at_price: 449000 }]
              })
          };
        }
        if (url.includes('/links/convert')) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                affiliated: true,
                tracking_url: 'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fwww.boat-lifestyle.com%2Fproducts%2Fboat-airdopes-141',
                campaign: { id: 7192 }
              })
          };
        }
        return { ok: false, status: 404, text: async () => '' };
      }) as any
    });

    expect(workerSummary.status).toBe('OK');
    expect(workerSummary.verifiedCount).toBeGreaterThanOrEqual(1);
    const emittedLedger = fs.readFileSync(path.join(workerOutDir, 'ledger', 'prices.csv'), 'utf8');
    expect(verifyLedgerHashChain(emittedLedger).valid).toBe(true);
  });

  it('9) Hardening regressions: edge /go fails closed on OOS/unverified/stale/expired deals, ledger refuses corrupt history, merchant probe blocks private URLs/redirects, and workflow passes CRON_PING_SECRET', async () => {
    const freshIso = new Date().toISOString();
    const staleIso = new Date(Date.now() - 10 * 24 * 60 * 60 * 1000).toISOString();
    const expiredIso = new Date(Date.now() - 60 * 60 * 1000).toISOString();

    const badRows: Array<{ label: string; row: Record<string, unknown>; expectedReason: string }> = [
      {
        label: 'out_of_stock',
        expectedReason: 'fallback:deal_not_publishable',
        row: {
          id: 'deal_oos',
          affiliate_url: 'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fplumgoodness.com%2Fproducts%2Fa',
          merchant: 'Plum Goodness',
          category: 'Skincare',
          availability: 'OUT_OF_STOCK',
          product_verified: 1,
          affiliate_verified: 1,
          current_price_inr: 499,
          is_monetizable: 1,
          verification_status: 'AFFILIATE_VERIFIED',
          last_verified_at: freshIso,
          expiry_date: null
        }
      },
      {
        label: 'unverified_product',
        expectedReason: 'fallback:deal_not_publishable',
        row: {
          id: 'deal_unv',
          affiliate_url: 'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fplumgoodness.com%2Fproducts%2Fb',
          merchant: 'Plum Goodness',
          category: 'Skincare',
          availability: 'IN_STOCK',
          product_verified: 0,
          affiliate_verified: 1,
          current_price_inr: 499,
          is_monetizable: 1,
          verification_status: 'AFFILIATE_VERIFIED',
          last_verified_at: freshIso,
          expiry_date: null
        }
      },
      {
        label: 'zero_price',
        expectedReason: 'fallback:deal_not_publishable',
        row: {
          id: 'deal_zero',
          affiliate_url: 'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fplumgoodness.com%2Fproducts%2Fc',
          merchant: 'Plum Goodness',
          category: 'Skincare',
          availability: 'IN_STOCK',
          product_verified: 1,
          affiliate_verified: 1,
          current_price_inr: 0,
          is_monetizable: 1,
          verification_status: 'AFFILIATE_VERIFIED',
          last_verified_at: freshIso,
          expiry_date: null
        }
      },
      {
        label: 'expired_deal',
        expectedReason: 'fallback:deal_expired',
        row: {
          id: 'deal_exp',
          affiliate_url: 'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fplumgoodness.com%2Fproducts%2Fd',
          merchant: 'Plum Goodness',
          category: 'Skincare',
          availability: 'IN_STOCK',
          product_verified: 1,
          affiliate_verified: 1,
          current_price_inr: 499,
          is_monetizable: 1,
          verification_status: 'AFFILIATE_VERIFIED',
          last_verified_at: freshIso,
          expiry_date: expiredIso
        }
      },
      {
        label: 'stale_over_7d',
        expectedReason: 'fallback:deal_stale_unverified',
        row: {
          id: 'deal_stale',
          affiliate_url: 'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fplumgoodness.com%2Fproducts%2Fe',
          merchant: 'Plum Goodness',
          category: 'Skincare',
          availability: 'IN_STOCK',
          product_verified: 1,
          affiliate_verified: 1,
          current_price_inr: 499,
          is_monetizable: 1,
          verification_status: 'AFFILIATE_VERIFIED',
          last_verified_at: staleIso,
          expiry_date: null
        }
      }
    ];

    for (const tc of badRows) {
      const mockD1 = {
        prepare() {
          return {
            bind() {
              return {
                async first<T>() {
                  return tc.row as unknown as T;
                },
                async run() {
                  return { success: true };
                }
              };
            }
          };
        }
      };
      const res = await handleWorkerFetch(
        new Request(`https://edge.pricedropdeals.in/go/${tc.row.id}`, { method: 'GET' }),
        {
          BACKEND_URL: 'https://ai-marketing-organization.onrender.com',
          CRON_PING_SECRET: 'test_cron_secret',
          DB: mockD1
        }
      );
      expect(res.status, tc.label).toBe(302);
      expect(res.headers.get('x-edge-redirect'), tc.label).toBe(tc.expectedReason);
      expect(res.headers.get('location') || '', tc.label).not.toContain('linksredirect.com');
    }

    // Tamper-evident ledger must fail closed instead of wiping corrupted history
    const baseLedger = appendTamperEvidentLedgerRows('', [
      {
        date: '2026-04-14',
        deal_id: 'deal_ledger_1',
        merchant: 'Plum Goodness',
        title: 'Plum Niacinamide 30ml',
        price_inr: 499,
        availability: 'IN_STOCK',
        source_url: 'https://plumgoodness.com/products/niacinamide'
      }
    ]);
    const corrupted = baseLedger.csv.replace(',499,', ',99,');
    expect(() =>
      appendTamperEvidentLedgerRows(corrupted, [
        {
          date: '2026-04-15',
          deal_id: 'deal_ledger_2',
          merchant: 'Plum Goodness',
          title: 'Plum Serum 30ml',
          price_inr: 599,
          availability: 'IN_STOCK',
          source_url: 'https://plumgoodness.com/products/serum'
        }
      ])
    ).toThrow(/LEDGER_CHAIN_CORRUPTED/);

    // Merchant probe rejects loopback/metadata URLs and private redirect targets
    let fetchInvoked = false;
    const metaProbe = await probeProductWithTimeout('http://169.254.169.254/latest/meta-data', {
      fetchImpl: (async () => {
        fetchInvoked = true;
        return { ok: true, status: 200, text: async () => '' };
      }) as any
    });
    expect(metaProbe.ok).toBe(false);
    expect(metaProbe.error).toBe('UNSAFE_PRODUCT_URL');
    expect(fetchInvoked).toBe(false);

    const redirectProbe = await probeProductWithTimeout('https://plumgoodness.com/products/test-redirect', {
      fetchImpl: (async () => ({
        ok: false,
        status: 302,
        headers: new Headers({ location: 'http://127.0.0.1:8080/internal' }),
        text: async () => ''
      })) as any
    });
    expect(redirectProbe.ok).toBe(false);
    expect(redirectProbe.error).toBe('UNSAFE_REDIRECT_TARGET');

    // Cloudflare Pages workflow wires CRON_PING_SECRET for authenticated catalog sync
    const workflowPath = path.resolve(__dirname, '../../../../.github/workflows/deploy-cloudflare-pages.yml');
    const workflowContent = fs.readFileSync(workflowPath, 'utf8');
    expect(workflowContent).toContain('CRON_PING_SECRET: ${{ secrets.CRON_PING_SECRET }}');
  });
});
