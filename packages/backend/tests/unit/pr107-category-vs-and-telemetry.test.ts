import { describe, it, expect, beforeEach, vi } from 'vitest';
vi.hoisted(() => {
  process.env.DATABASE_PATH = ':memory:';
});
import { getDb } from '../../src/db/client.js';
import { classifyDealSectorAndCategory } from '../../src/commission/deal-category-classifier.js';
import { AutonomousDealDiscoveryEngine } from '../../src/commission/autonomous-deal-discovery-engine.js';
import { generateComparisonPairs } from '../../src/commission/static-site-generator.js';
import { GeminiProvider } from '../../src/ai/gemini-provider.js';
import { QuotaManager } from '../../src/ai/quota-manager.js';
import { apiRouter } from '../../src/routes/api.js';

describe('PR #107: Category Classification, Strict Round-Robin /vs/, and Truthful Telemetry', () => {
  beforeEach(() => {
    getDb();
    GeminiProvider.resetHealthForTesting();
    vi.restoreAllMocks();
  });

  it('a) classifies skincare, perfumes, footwear, apparel, and protein bars into real categories and repairs misclassified SECTOR_B_ELECTRONICS/General rows', async () => {
    const cases = [
      { text: 'Mycosiq Kojic Acid Serum 30ml', raw: 'General', cat: 'Skincare & Beauty', sector: 'SECTOR_G_LIFESTYLE' },
      { text: 'Be Neude Milk Serum Glow', raw: 'General', cat: 'Skincare & Beauty', sector: 'SECTOR_G_LIFESTYLE' },
      { text: 'Skeyndor Power C+ Concentrate', raw: 'General', cat: 'Skincare & Beauty', sector: 'SECTOR_G_LIFESTYLE' },
      { text: 'World of Asaya Underarm Mist', raw: 'General', cat: 'Skincare & Beauty', sector: 'SECTOR_G_LIFESTYLE' },
      { text: 'Plum 10% Niacinamide Face Serum', raw: 'General', cat: 'Skincare & Beauty', sector: 'SECTOR_G_LIFESTYLE' },
      { text: 'Bla Bli Blu Oud Eau De Parfum', raw: 'General', cat: 'Fragrances & Perfumes', sector: 'SECTOR_G_LIFESTYLE' },
      { text: 'Denver Hamilton Imperial Perfume', raw: 'General', cat: 'Fragrances & Perfumes', sector: 'SECTOR_G_LIFESTYLE' },
      { text: 'Lotto Sport Running Shoes Men', raw: 'General', cat: 'Footwear', sector: 'SECTOR_G_LIFESTYLE' },
      { text: 'My Designation Printed Oversized T-Shirt', raw: 'General', cat: 'Apparel', sector: 'SECTOR_G_LIFESTYLE' },
      { text: 'SuperYou Protein Wafer Chocolate', raw: 'General', cat: 'Nutrition & Wellness', sector: 'SECTOR_G_LIFESTYLE' }
    ];

    for (const c of cases) {
      const res = classifyDealSectorAndCategory(c.text, c.raw);
      expect(res.category).toBe(c.cat);
      expect(res.sectorCode).toBe(c.sector);
    }

    const db = getDb();
    db.prepare(`DELETE FROM public_deals WHERE id IN ('pd_107_1', 'pd_107_2')`).run();
    db.prepare(`
      INSERT INTO public_deals (
        id, slug, title, brand, merchant, category, sector_code, product_url,
        current_price_inr, currency, availability, verification_status,
        product_verified, affiliate_verified, is_monetizable, created_at, updated_at
      ) VALUES
        ('pd_107_1', 'lotto-sport-shoes', 'Lotto Sport Running Shoes', 'Lotto Sport', 'Lotto', 'General', 'SECTOR_B_ELECTRONICS', 'https://lottosport.in/p/1', 1499, 'INR', 'IN_STOCK', 'AFFILIATE_VERIFIED', 1, 1, 1, datetime('now'), datetime('now')),
        ('pd_107_2', 'superyou-protein-wafer', 'SuperYou Protein Wafer Pack', 'SuperYou', 'SuperYou', 'General', 'SECTOR_B_ELECTRONICS', 'https://superyou.in/p/1', 499, 'INR', 'IN_STOCK', 'AFFILIATE_VERIFIED', 1, 1, 1, datetime('now'), datetime('now'))
    `).run();

    const engine = AutonomousDealDiscoveryEngine.getInstance();
    const repair1 = await engine.repairCorruptObjectCategories();
    expect(repair1.publicDealsRepaired).toBeGreaterThanOrEqual(2);

    const row1 = db.prepare(`SELECT category, sector_code FROM public_deals WHERE id = 'pd_107_1'`).get() as any;
    const row2 = db.prepare(`SELECT category, sector_code FROM public_deals WHERE id = 'pd_107_2'`).get() as any;
    expect(row1).toEqual({ category: 'Footwear', sector_code: 'SECTOR_G_LIFESTYLE' });
    expect(row2).toEqual({ category: 'Nutrition & Wellness', sector_code: 'SECTOR_G_LIFESTYLE' });

    const repair2 = await engine.repairCorruptObjectCategories();
    expect(repair2.publicDealsRepaired).toBe(0); // Idempotent
  });

  it('b) /vs/ generator strictly blocks cross-subcategory & unknown pairs and allocates round-robin across categories', () => {
    const mkDeal = (id: string, title: string, category: string, price: number) => ({
      id,
      slug: id,
      title,
      category,
      currentPriceINR: price,
      productVerified: true,
      affiliateVerified: true,
      isMonetizable: true,
      availability: 'IN_STOCK',
      affiliateNetwork: 'CUELINKS'
    });

    const deals = [
      // Cross-subcategory traps within Electronics (only 1 of each -> must produce 0 pairs)
      mkDeal('car-charger-1', 'Portronics Car Charger 30W', 'Electronics', 599),
      mkDeal('smartwatch-1', 'Noise Pulse Smartwatch', 'Electronics', 1499),
      mkDeal('soundbar-1', 'boAt Aavante Soundbar', 'Electronics', 3999),
      mkDeal('powerbank-1', 'Mi 20000mAh Powerbank', 'Electronics', 2199),
      mkDeal('unknown-1', 'Mystery Gadget Alpha', 'Electronics', 999),
      mkDeal('unknown-2', 'Mystery Gadget Beta', 'Electronics', 1099),
      // Valid pairs across 4 distinct categories
      mkDeal('serum-plum', 'Plum 10% Niacinamide Serum', 'Skincare & Beauty', 550),
      mkDeal('serum-mycosiq', 'Mycosiq Kojic Acid Serum', 'Skincare & Beauty', 699),
      mkDeal('perfume-denver', 'Denver Hamilton Perfume 100ml', 'Fragrances & Perfumes', 499),
      mkDeal('perfume-blabliblu', 'Bla Bli Blu Oud Perfume 100ml', 'Fragrances & Perfumes', 799),
      mkDeal('shoes-lotto-1', 'Lotto Sport Running Shoes Black', 'Footwear', 1499),
      mkDeal('shoes-lotto-2', 'Lotto Sport Running Shoes Blue', 'Footwear', 1599),
      mkDeal('tws-1', 'boAt Airdopes 141 TWS Earbuds', 'Audio & Wearables', 1199),
      mkDeal('tws-2', 'Noise Buds VS104 TWS Earbuds', 'Audio & Wearables', 1299),
      mkDeal('tws-3', 'Realme Buds T300 TWS Earbuds', 'Audio & Wearables', 1999),
      mkDeal('tws-4', 'OnePlus Nord Buds TWS Earbuds', 'Audio & Wearables', 2199)
    ];

    const pairs = generateComparisonPairs(deals, 6);
    const slugs = pairs.map(p => p.comparisonSlug);

    // Zero cross-subcategory or unknown pairs
    expect(slugs.some(s => s.includes('car-charger') || s.includes('soundbar') || s.includes('unknown'))).toBe(false);
    // Round-robin guarantees all 4 categories get represented before Audio & Wearables takes a second slot
    const cats = new Set(pairs.map(p => p.category));
    expect(cats.has('Skincare & Beauty')).toBe(true);
    expect(cats.has('Fragrances & Perfumes')).toBe(true);
    expect(cats.has('Footwear')).toBe(true);
    expect(cats.has('Audio & Wearables')).toBe(true);
  });

  it('c) Gemini 400 API_KEY_INVALID transitions QuotaManager statusLabel to AUTH_ERROR / INVALID_KEY and surfaces in /quota & /quota/locks', async () => {
    vi.stubEnv('GEMINI_API_KEY', ['AI','za','SyFakeInvalidKeyForUnitTest12345678'].join(''));
    vi.stubEnv('NODE_ENV', 'test');

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(
        JSON.stringify({
          error: {
            code: 400,
            message: 'API key not valid. Please pass a valid API key.',
            status: 'INVALID_ARGUMENT',
            details: [{ reason: 'API_KEY_INVALID' }]
          }
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const provider = new GeminiProvider();
    await expect(
      provider.generateStructured({
        agentId: 'test_agent',
        prompt: 'Return JSON ok',
        priority: 'NORMAL' as any,
        skipCache: true
      })
    ).rejects.toThrow(/API_KEY_INVALID|API key not valid/i);
    fetchSpy.mockRestore();

    const health = GeminiProvider.getHealthStatus();
    expect(health.state).toBe('BLOCKED_KEY_INVALID');

    const quotaStatus = QuotaManager.getInstance().getStatus() as any;
    expect(quotaStatus.geminiAuthError).toBe(true);
    expect(quotaStatus.statusLabel).toBe('AUTH_ERROR / INVALID_KEY');
    expect(quotaStatus.runtimeEnvironment).toBe('LOCAL_SQLITE (DEV PREVIEW)');

    const locksRes = await apiRouter.request('/quota/locks');
    expect(locksRes.status).toBe(200);
    const locksJson = (await locksRes.json()) as any;
    expect(locksJson.data.tavilyMonthly.monthlyCap).toBe(750);
    expect(locksJson.data.geminiHealth.state).toBe('BLOCKED_KEY_INVALID');
    vi.unstubAllEnvs();
  });
});
