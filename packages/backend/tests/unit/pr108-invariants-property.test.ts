import fc from 'fast-check';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_PATH = ':memory:';
});

import { getDb } from '../../src/db/client.js';
import { DurableJobQueue } from '../../src/automation/durable-job-queue.js';
import { GeminiProvider } from '../../src/ai/gemini-provider.js';
import { isGeminiAuthFailure, QuotaManager } from '../../src/ai/quota-manager.js';
import {
  AutonomousDealDiscoveryEngine,
  calculateExpectedProfitPer100Visitors,
  resolveProviderPayoutCategory
} from '../../src/commission/autonomous-deal-discovery-engine.js';
import { classifyDealSectorAndCategory } from '../../src/commission/deal-category-classifier.js';
import { createHighIntentStarterDeals } from '../../src/commission/starter-deals.js';
import {
  findComparisonPairBySlug,
  generateComparisonPairs,
  normalizeComparisonCategory
} from '../../src/commission/static-site-generator.js';
import { D1RevenueRepository } from '../../src/db/d1-revenue-repository.js';
import { UnifiedQuotaService } from '../../src/quota/unified-quota-service.js';
import { UniversalLockManager } from '../../src/quota/universal-lock-manager.js';

const PROPERTY_OPTIONS = { seed: 10820261129, numRuns: 100 };

describe('PR108 seeded invariants and regression coverage', () => {
  beforeEach(() => {
    getDb();
    vi.restoreAllMocks();
  });

  it('keeps analog watches out of wearables, routes skincare serums correctly, and recognizes plural fragrances', () => {
    fc.assert(
      fc.property(
        fc.constantFrom(
          'classic analog watch',
          'silver dial analog watches',
          'Beard Grooming Vitamin C Face Serum',
          'designer perfumes',
          'home fragrances',
          'colognes'
        ),
        (text) => {
          const result = classifyDealSectorAndCategory(text);
          if (/analog|watch/i.test(text)) {
            if (/\b(gold|silver|diamond)\b/i.test(text)) {
              expect(result.category).toBe('Jewellery');
              expect(result.sectorCode).toBe('SECTOR_A_PRECIOUS_METALS');
            } else {
              expect(result.category).toBe('Fashion');
              expect(result.sectorCode).toBe('SECTOR_G_LIFESTYLE');
            }
          } else if (/serum/i.test(text)) {
            expect(result.category).toBe('Skincare & Beauty');
          } else {
            expect(result.category).toBe('Fragrances & Perfumes');
          }
        }
      ),
      PROPERTY_OPTIONS
    );

    expect(classifyDealSectorAndCategory('gold analog watch').category).toBe('Jewellery');
    expect(classifyDealSectorAndCategory('diamond wristwatch').sectorCode).toBe('SECTOR_A_PRECIOUS_METALS');
    expect(classifyDealSectorAndCategory('smartwatch fitness wearable').category).toBe('Audio & Wearables');
  });

  it('enforces equivalent skincare categories and the same-subcategory 2.2 price-ratio bound for generated and direct /vs/ matches', () => {
    const makeDeal = (id: string, category: string, price: number) => ({
      id,
      slug: id,
      title: `${id} vitamin C serum`,
      category,
      currentPriceINR: price,
      productVerified: true,
      affiliateVerified: true,
      isMonetizable: true,
      availability: 'IN_STOCK',
      affiliateNetwork: 'CUELINKS'
    });

    fc.assert(
      fc.property(
        fc.integer({ min: 500, max: 5000 }),
        fc.constantFrom('Health & Beauty', 'Skincare & Beauty'),
        (price, legacyCategory) => {
          const left = makeDeal('serum-left', legacyCategory, price);
          const right = makeDeal(
            'serum-right',
            legacyCategory === 'Health & Beauty' ? 'Skincare & Beauty' : 'Health & Beauty',
            Math.floor(price * 2.2)
          );
          expect(normalizeComparisonCategory(legacyCategory)).toBe('Skincare & Beauty');
          const generated = generateComparisonPairs([left, right], 10);
          expect(generated).toHaveLength(1);
          expect(findComparisonPairBySlug([left, right], 'serum-left-vs-serum-right').matched).not.toBeNull();
        }
      ),
      PROPERTY_OPTIONS
    );

    fc.assert(
      fc.property(fc.integer({ min: 500, max: 5000 }), (price) => {
        const left = makeDeal('ratio-left', 'Skincare & Beauty', price);
        const right = makeDeal('ratio-right', 'Health & Beauty', Math.ceil(price * 2.21));
        expect(generateComparisonPairs([left, right], 10)).toHaveLength(0);
        expect(findComparisonPairBySlug([left, right], 'ratio-left-vs-ratio-right').matched).toBeNull();
      }),
      PROPERTY_OPTIONS
    );
  });

  it('hydrates verified skincare payout and EPC evidence from public deal rows instead of returning zero expected profit', () => {
    const engine = AutonomousDealDiscoveryEngine.getInstance();
    const targets = new Set([
      'deal_asaya_10_niacinamide_serum_30ml',
      'deal_kama_kumkumadi_silky_serum_15ml'
    ]);
    const starters = createHighIntentStarterDeals().filter((deal) => targets.has(deal.id));
    expect(starters.map((deal) => deal.id).sort()).toEqual(Array.from(targets).sort());

    for (const starter of starters) {
      const parsed = engine.parseDealFromPublicDealsRow({
        id: starter.id,
        slug: starter.slug,
        canonical_slug: starter.canonicalSlug,
        deal_kind: starter.dealKind,
        title: starter.title,
        brand: starter.brand,
        merchant: starter.merchant,
        category: starter.category,
        product_url: starter.productUrl,
        current_price_inr: starter.currentPriceINR,
        currency: starter.currency,
        reference_price_inr: starter.referencePriceINR,
        discount_percent: starter.verifiedDiscountPercent,
        availability: starter.availability,
        verification_status: starter.verificationStatus,
        product_verified: 1,
        affiliate_verified: 1,
        is_monetizable: 1,
        affiliate_url: starter.trackingUrl,
        evidence_json: JSON.stringify(starter.evidenceJson),
        created_at: starter.createdAt,
        updated_at: starter.updatedAt,
        last_verified_at: starter.lastVerifiedAt || starter.lastCheckedAt
      });

      expect(parsed).not.toBeNull();
      expect(parsed?.verifiedCommissionRatePercent).toBeGreaterThan(0);
      expect(parsed?.grossCommissionPerApprovedOrderINR).toBeGreaterThan(0);
      expect(parsed?.epc7d).toBeGreaterThan(0);
      expect(parsed?.providerEpc7dINR).toBeGreaterThan(0);
      expect(calculateExpectedProfitPer100Visitors(parsed!)).toBeGreaterThan(0);
      expect(parsed?.evidenceJson).toMatchObject({
        verifiedCommissionRatePercent: starter.evidenceJson.verifiedCommissionRatePercent,
        grossCommissionPerApprovedOrderINR: starter.evidenceJson.grossCommissionPerApprovedOrderINR,
        epc_7d: starter.evidenceJson.epc_7d,
        providerEpc7dINR: starter.evidenceJson.providerEpc7dINR
      });
    }
  });

  it('rejects placeholder provider payout categories while allowing the next valid category', () => {
    fc.assert(
      fc.property(
        fc.constantFrom('N/A', 'null', 'undefined', 'General', '[object Object]'),
        (placeholder) => {
          expect(resolveProviderPayoutCategory(placeholder, 'Skincare & Beauty')).toBe('Skincare & Beauty');
          expect(resolveProviderPayoutCategory(placeholder)).toBeNull();
        }
      ),
      PROPERTY_OPTIONS
    );
  });

  it('normalizes legacy available_at values, fences expired lease renewal, and keeps NO_ACTION_DUE rows from crowding terminal statistics', async () => {
    const db = getDb();
    const queue = DurableJobQueue.getInstance();
    db.prepare(`DELETE FROM automation_jobs WHERE id LIKE 'pr108_%'`).run();

    db.prepare(`
      INSERT INTO automation_jobs (
        id, workflow_id, business_id, organization_id, idempotency_key, status, priority,
        payload_json, checkpoint_json, attempts, max_attempts, available_at, result_json, created_at, updated_at
      ) VALUES ('pr108_legacy_due', 'pr108_legacy', 'biz_platform_aro', 'org_owner_primary',
        'pr108_legacy_due', 'QUEUED', 1, '{}', '{}', 0, 3, ?, '{}', datetime('now'), datetime('now'))
    `).run(new Date(Date.now() - 60_000).toISOString());
    expect(await queue.normalizeLegacyAvailableAtTimestamps(100)).toBe(1);
    const normalized = db.prepare(`SELECT available_at FROM automation_jobs WHERE id = 'pr108_legacy_due'`).get() as any;
    expect(normalized.available_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);

    db.prepare(`
      INSERT INTO automation_jobs (
        id, workflow_id, business_id, organization_id, idempotency_key, status, priority,
        payload_json, checkpoint_json, attempts, max_attempts, available_at, result_json,
        lease_token, lease_expires_at, created_at, updated_at
      ) VALUES ('pr108_expired_lease', 'pr108_expired', 'biz_platform_aro', 'org_owner_primary',
        'pr108_expired_lease', 'RUNNING', 1, '{}', '{}', 1, 3, datetime('now'), '{}',
        'valid-token', datetime('now', '-1 minute'), datetime('now'), datetime('now'))
    `).run();
    expect(await queue.renewLease('pr108_expired_lease', 'valid-token', 60)).toEqual({
      renewed: false,
      leaseExpiresAt: null
    });

    db.prepare(`DELETE FROM automation_jobs WHERE id LIKE 'pr108_%'`).run();
    const insertTerminal = db.prepare(`
      INSERT INTO automation_jobs (
        id, workflow_id, business_id, organization_id, idempotency_key, status, priority,
        payload_json, checkpoint_json, attempts, max_attempts, available_at, result_json,
        completed_at, created_at, updated_at
      ) VALUES (?, 'pr108_terminal', 'biz_platform_aro', 'org_owner_primary', ?, ?, 1,
        '{}', '{}', 1, 3, datetime('now'), '{}', datetime('now'), datetime('now'), datetime('now'))
    `);
    for (let i = 0; i < 205; i++) {
      insertTerminal.run(`pr108_noop_${i}`, `pr108_noop_${i}`, 'NO_ACTION_DUE');
    }
    insertTerminal.run('pr108_completed', 'pr108_completed', 'COMPLETED');

    const stats = await queue.getQueueStats();
    expect(stats.completed).toBe(1);
    expect(stats.noActionDue).toBe(200);
  });

  it('mirrors remote Tavily daily reservations and reconciliation to SQLite', async () => {
    const db = getDb();
    const service = UnifiedQuotaService.getInstance();
    const d1 = D1RevenueRepository.getInstance();
    const remoteWrites: string[] = [];
    vi.spyOn(d1, 'isRemoteD1Configured').mockReturnValue(true);
    vi.spyOn(d1, 'executeWrite').mockImplementation(async (_table: string, sql: string) => {
      remoteWrites.push(sql);
      return { meta: { changes: 1 } } as any;
    });

    const reservation = await service.reserveProviderQuota('tavily_search', 1);
    expect(reservation.allowed).toBe(true);
    const dailyKey = UnifiedQuotaService.getUtcDateKey();
    let dailyRow = db.prepare(`
      SELECT used_count, reserved_count FROM provider_quota_ledger
      WHERE provider = 'tavily_search_daily' AND window_key = ?
    `).get(dailyKey) as any;
    expect(dailyRow.reserved_count).toBe(1);

    await service.reconcileProviderQuota('tavily_search', reservation.reservationId, 'SUCCESS');
    dailyRow = db.prepare(`
      SELECT used_count, reserved_count FROM provider_quota_ledger
      WHERE provider = 'tavily_search_daily' AND window_key = ?
    `).get(dailyKey) as any;
    expect(dailyRow).toMatchObject({ used_count: 1, reserved_count: 0 });
    expect(remoteWrites.some((sql) => sql.includes("provider = 'tavily_search_daily'"))).toBe(true);
  });

  it('hydrates monthly Tavily status from authoritative D1 before returning async lock status', async () => {
    const d1 = D1RevenueRepository.getInstance();
    const monthKey = new Date().toISOString().slice(0, 7);
    vi.spyOn(d1, 'isRemoteD1Configured').mockReturnValue(true);
    vi.spyOn(d1, 'queryOne').mockResolvedValue({ used_count: 37, cap_limit: 750 } as any);

    const status = await UniversalLockManager.getInstance().getStatusAsync();
    expect(status.tavilyMonthly).toMatchObject({
      available: true,
      status: 'OK',
      windowKey: monthKey,
      used: 37,
      monthlyCap: 750
    });
    const local = getDb().prepare(`
      SELECT used_count FROM provider_quota_ledger WHERE provider = 'tavily_search' AND window_key = ?
    `).get(monthKey) as any;
    expect(local.used_count).toBe(37);
  });

  it('sends Gemini API credentials only in x-goog-api-key, uses free-tier defaults, and classifies auth failures narrowly', async () => {
    const originalRender = process.env.RENDER;
    const originalGeminiKey = process.env.GEMINI_API_KEY;
    process.env.RENDER = 'false';
    process.env.GEMINI_API_KEY = ['AI','za','SyPr108ValidShapeTestKey00000000001'].join('');
    GeminiProvider.resetHealthForTesting();

    const fetchMock = vi.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(
      JSON.stringify({
        candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }],
        usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1, totalTokenCount: 2 }
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } }
    ));
    const quota = UnifiedQuotaService.getInstance();
    vi.spyOn(quota, 'reserve').mockReturnValue({
      allowed: true,
      reservationId: 'pr108-gemini-reservation',
      provider: 'GEMINI',
      priority: 'P2',
      reservedUnits: 1,
      reason: '',
      mode: 'NORMAL',
      createdAt: Date.now()
    });
    vi.spyOn(quota, 'reconcile').mockImplementation(() => undefined);

    try {
      const provider = new GeminiProvider();
      await (provider as any).callLiveGeminiAPI(
        ['AI','za','SyPr108ValidShapeTestKey00000000001'].join(''),
        { agentId: 'pr108-test', systemInstruction: 'test', prompt: 'test' },
        'low',
        'gemini-3.8-flash'
      );
      const [requestUrl, requestInit] = fetchMock.mock.calls[0];
      expect(String(requestUrl)).not.toContain('?key=');
      expect(new Headers(requestInit?.headers).get('x-goog-api-key')).toBe(['AI','za','SyPr108ValidShapeTestKey00000000001'].join(''));

      const defaults = GeminiProvider.getCandidateModels({});
      expect(defaults).toEqual([
        'gemini-3.8-flash',
        'gemini-3.5-flash-lite'
      ]);
      expect(defaults).not.toContain('gemini-2.5-flash');
      expect(defaults).not.toContain('gemini-4-hydrogen');
      expect(GeminiProvider.getCandidateKeys({
        RENDER: 'true',
        GEMINI_API_KEY: '"pr108-render-key"',
        API_KEY: 'pr108-local-alias'
      })).toEqual(['pr108-render-key']);
      expect(GeminiProvider.getCandidateKeys({
        RENDER: 'true',
        GEMINI_API_KEY: 'replace_me',
        API_KEY: 'pr108-local-alias'
      })).toEqual([]);
      expect(GeminiProvider.getCandidateKeys({
        RENDER: 'false',
        GEMINI_API_KEY: '',
        API_KEY: 'pr108-local-alias'
      })).toEqual(['pr108-local-alias']);

      fc.assert(
        fc.property(
          fc.constantFrom(
            { status: 400, message: 'API_KEY_INVALID', expected: true },
            { status: 401, message: 'API_KEY_INVALID', expected: true },
            { status: 403, message: 'location is not supported', expected: false },
            { status: 403, message: 'billing is disabled', expected: false },
            { status: 403, message: 'PERMISSION_DENIED', expected: false },
            { status: 403, message: 'PERMISSION_DENIED', isAuthError: true, expected: false },
            { status: 403, message: 'SAFETY', expected: false }
          ),
          (errorCase) => {
            expect(isGeminiAuthFailure(errorCase)).toBe(errorCase.expected);
          }
        ),
        PROPERTY_OPTIONS
      );

      expect(GeminiProvider.getHealthStatus().state).toBe('OK');
      expect(GeminiProvider.getHealthStatus().generationVerified).toBe(true);
      expect(QuotaManager.getInstance().getStatus().statusLabel).toBe('HEALTHY');
    } finally {
      if (originalRender === undefined) delete process.env.RENDER;
      else process.env.RENDER = originalRender;
      if (originalGeminiKey === undefined) delete process.env.GEMINI_API_KEY;
      else process.env.GEMINI_API_KEY = originalGeminiKey;
      GeminiProvider.resetHealthForTesting();
    }
  });
});
