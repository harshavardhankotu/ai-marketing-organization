import { describe, it, expect, beforeEach } from 'vitest';
vi.hoisted(() => {
  process.env.DATABASE_PATH = ':memory:';
});
import { vi } from 'vitest';
import { getDb } from '../../src/db/client.js';
import { classifyDealSectorAndCategory } from '../../src/commission/deal-category-classifier.js';
import {
  AutonomousDealDiscoveryEngine,
  calculateExpectedProfitPer100Visitors,
  calculateMarketArbitrageScore
} from '../../src/commission/autonomous-deal-discovery-engine.js';
import {
  generateComparisonPairs,
  generateComparisonPairsWithCoverage
} from '../../src/commission/static-site-generator.js';

describe('Catalog Classification, Provider Payout Preservation, Paginated Repair & Strict /vs/ Coverage', () => {
  beforeEach(() => {
    getDb();
    vi.restoreAllMocks();
  });

  it('1) product-type keywords override brand-only hints and map Jewellery/Precious Metals + all sectors consistently', () => {
    const cases = [
      { text: 'Plum Eau De Parfum Vanilla Vibes 50ml', raw: 'General', cat: 'Fragrances & Perfumes', sector: 'SECTOR_G_LIFESTYLE' },
      { text: 'Plum 10% Niacinamide Face Serum 30ml', raw: 'General', cat: 'Skincare & Beauty', sector: 'SECTOR_G_LIFESTYLE' },
      { text: 'Mycosiq Sunscreen SPF 50 PA++++', raw: 'General', cat: 'Skincare & Beauty', sector: 'SECTOR_G_LIFESTYLE' },
      { text: 'Tanishq 22K Gold Jewellery Necklace', raw: 'General', cat: 'Precious Metals', sector: 'SECTOR_A_PRECIOUS_METALS' },
      { text: 'Sterling Silver Jewelry Ring', raw: 'General', cat: 'Precious Metals', sector: 'SECTOR_A_PRECIOUS_METALS' },
      { text: 'Precious Metals 24K Gold Coin 5g', raw: 'General', cat: 'Precious Metals', sector: 'SECTOR_A_PRECIOUS_METALS' },
      { text: 'Acer Aspire 5 Laptop 16GB RAM', raw: 'General', cat: 'Laptops & Tech', sector: 'SECTOR_B_ELECTRONICS' },
      { text: 'MakeMyTrip Flight & Hotel Holiday', raw: 'General', cat: 'Travel', sector: 'SECTOR_D_TRAVEL' },
      { text: 'Philips Air Fryer Home Kitchen Appliance', raw: 'General', cat: 'Home & Kitchen', sector: 'SECTOR_C_HOME_APPLIANCES' },
      { text: 'Brother Industrial Barcode Label Printer Office', raw: 'General', cat: 'Office & Industrial', sector: 'SECTOR_F_OFFICE_INDUSTRIAL' },
      { text: 'Hyderabad Dental Clinic B2B Service', raw: 'General', cat: 'Local Services & B2B', sector: 'SECTOR_H_LOCAL_SERVICES_B2B' }
    ];

    for (const c of cases) {
      const res = classifyDealSectorAndCategory(c.text, c.raw);
      expect(res.category).toBe(c.cat);
      expect(res.sectorCode).toBe(c.sector);
    }
  });

  it('2) preserves providerCategory for Cuelinks payout_categories matching and falls back to display category only when absent', () => {
    const campaign = {
      campaign_id: 'camp_cl_999',
      payout_type: 'CPS',
      payout_categories: [
        { category: 'Personal Care', payout: '14%', payout_type: 'CPS' },
        { category: 'Skincare & Beauty', payout: '8%', payout_type: 'CPS' }
      ]
    };

    const dealWithProviderCat: any = {
      id: 'deal_prov_1',
      currentPriceINR: 1000,
      referencePriceINR: 1500,
      availability: 'IN_STOCK',
      verificationStatus: 'AFFILIATE_VERIFIED',
      category: 'Fragrances & Perfumes',
      campaign,
      evidenceJson: {
        providerCategory: 'Personal Care',
        displayCategory: 'Fragrances & Perfumes'
      }
    };

    const arb = calculateMarketArbitrageScore(dealWithProviderCat);
    expect(arb.verifiedCommissionRatePercent).toBe(14);
    expect(arb.grossCommissionPerApprovedOrderINR).toBe(140);
    expect(calculateExpectedProfitPer100Visitors(dealWithProviderCat)).toBeGreaterThan(0);

    // Fallback to display category when providerCategory is absent
    const dealWithoutProviderCat: any = {
      ...dealWithProviderCat,
      evidenceJson: {}
    };
    const arbNoProv = calculateMarketArbitrageScore(dealWithoutProviderCat);
    expect(arbNoProv.verifiedCommissionRatePercent).toBeNull();

    const dealWithDisplayMatch: any = {
      ...dealWithProviderCat,
      category: 'Skincare & Beauty',
      evidenceJson: {}
    };
    const arbFallback = calculateMarketArbitrageScore(dealWithDisplayMatch);
    expect(arbFallback.verifiedCommissionRatePercent).toBe(8);
  });

  it('3) repairCorruptObjectCategories paginates past >1 page of unchanged rows without tampering freshness timestamps or cron_telemetry', async () => {
    const db = getDb();
    db.prepare(`DELETE FROM public_deals WHERE id LIKE 'pd_pag_%'`).run();
    db.prepare(`DELETE FROM cuelinks_campaigns WHERE campaign_id LIKE 'cc_pag_%'`).run();
    db.prepare(`DELETE FROM partner_offers WHERE id LIKE 'po_pag_%'`).run();
    db.prepare(`DELETE FROM idempotent_actions WHERE idempotency_key = 'cursor_category_repair'`).run();

    const fixedTs = '2026-01-01T00:00:00.000Z';

    // 5 unchanged legitimate Electronics rows BEFORE 1 misclassified row
    const insertPd = db.prepare(`
      INSERT INTO public_deals (
        id, slug, title, brand, merchant, category, sector_code, product_url,
        current_price_inr, currency, availability, verification_status,
        product_verified, affiliate_verified, is_monetizable,
        evidence_json, last_verified_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'INR', 'IN_STOCK', 'AFFILIATE_VERIFIED', 1, 1, 1, ?, ?, ?, ?)
    `);

    for (let i = 1; i <= 5; i++) {
      const id = `pd_pag_0${i}`;
      insertPd.run(
        id, id, `Generic Bluetooth Gadget ${i}`, 'GadgetBrand', 'GadgetStore',
        'Electronics', 'SECTOR_B_ELECTRONICS', `https://example.com/${id}`, 999,
        '{"verifiedCommissionRatePercent":10}', fixedTs, fixedTs, fixedTs
      );
    }

    // Misclassified row after >1 page (pageSize=3)
    insertPd.run(
      'pd_pag_06', 'pd_pag_06', 'Plum Eau De Parfum 50ml', 'Plum', 'PlumGoodness',
      'General', 'SECTOR_B_ELECTRONICS', 'https://plumgoodness.com/p/edp', 799,
      '{"verifiedCommissionRatePercent":12,"providerCategory":"Personal Care"}',
      fixedTs, fixedTs, fixedTs
    );

    // Also >1 page of unchanged cuelinks_campaigns & partner_offers before a misclassified row
    for (let i = 1; i <= 4; i++) {
      db.prepare(`
        INSERT INTO cuelinks_campaigns (campaign_id, name, merchant_domain, status, category)
        VALUES (?, ?, ?, 'ACTIVE', 'General')
      `).run(`cc_pag_0${i}`, `Unknown Merchant ${i}`, `unknown${i}.in`);
      db.prepare(`
        INSERT INTO partner_offers (id, partner_id, organization_id, title, offer_slug, category, target_customer, destination_url, authorized_tracking_url)
        VALUES (?, 'part_1', 'org_owner_primary', ?, ?, 'General', 'Buyers', ?, ?)
      `).run(`po_pag_0${i}`, `Unknown Offer ${i}`, `po-pag-0${i}`, `https://unknown${i}.in/o`, `https://track.in/o${i}`);
    }
    db.prepare(`
      INSERT INTO cuelinks_campaigns (campaign_id, name, merchant_domain, status, category)
      VALUES ('cc_pag_05', 'Plum Eau De Parfum Store', 'plumgoodness.com', 'ACTIVE', 'General')
    `).run();
    db.prepare(`
      INSERT INTO partner_offers (id, partner_id, organization_id, title, offer_slug, category, target_customer, destination_url, authorized_tracking_url)
      VALUES ('po_pag_05', 'part_1', 'org_owner_primary', 'Mycosiq Sunscreen SPF 50', 'po-pag-05', 'General', 'Buyers', 'https://mycosiq.in/s', 'https://track.in/s')
    `).run();

    const engine = AutonomousDealDiscoveryEngine.getInstance();

    // Page 1 (size 3): scans pd_pag_01..03 (all unchanged), advances cursor to pd_pag_03
    const pass1 = await engine.repairCorruptObjectCategories({ pageSize: 3 });
    expect(pass1.publicDealsRepaired).toBe(0);
    expect(pass1.campaignsRepaired).toBe(0);
    expect(pass1.partnerOffersRepaired).toBe(0);
    expect(pass1.cursors.publicDealsCursor).toBe('pd_pag_03');

    // Page 2 (size 3): reaches pd_pag_06, cc_pag_05, po_pag_05 and repairs them!
    const pass2 = await engine.repairCorruptObjectCategories({ pageSize: 3 });
    expect(pass2.publicDealsRepaired).toBe(1);
    expect(pass2.campaignsRepaired).toBe(1);
    expect(pass2.partnerOffersRepaired).toBe(1);

    const repairedPd = db.prepare(`
      SELECT category, sector_code, evidence_json, last_verified_at, created_at, updated_at
      FROM public_deals WHERE id = 'pd_pag_06'
    `).get() as any;
    expect(repairedPd.category).toBe('Fragrances & Perfumes');
    expect(repairedPd.sector_code).toBe('SECTOR_G_LIFESTYLE');
    expect(JSON.parse(repairedPd.evidence_json).verifiedCommissionRatePercent).toBe(12);
    expect(repairedPd.last_verified_at).toBe(fixedTs);
    expect(repairedPd.created_at).toBe(fixedTs);
    expect(repairedPd.updated_at).toBe(fixedTs);

    const repairedCamp = db.prepare(`SELECT category FROM cuelinks_campaigns WHERE campaign_id = 'cc_pag_05'`).get() as any;
    expect(repairedCamp.category).toBe('Fragrances & Perfumes');

    const repairedPo = db.prepare(`SELECT category FROM partner_offers WHERE id = 'po_pag_05'`).get() as any;
    expect(repairedPo.category).toBe('Skincare & Beauty');

    // cron_telemetry must remain completely untouched
    const cronCount = (db.prepare(`SELECT COUNT(*) as cnt FROM cron_telemetry`).get() as any).cnt;
    expect(cronCount).toBe(0);
  });

  it('4) strict /vs/ subcategory pairing rejects cross-subcategory and null pairs, deduplicates, and flags insufficient categories', async () => {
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
      // Cross-subcategory traps (only 1 of each subcategory -> must NOT pair)
      mkDeal('plum-edp', 'Plum Eau De Parfum Vanilla', 'Skincare & Beauty', 599),
      mkDeal('plum-serum', 'Plum 10% Niacinamide Serum', 'Skincare & Beauty', 550),
      mkDeal('mycosiq-sunscreen', 'Mycosiq Sunscreen SPF 50', 'Skincare & Beauty', 499),
      mkDeal('minimalist-toner', 'Minimalist PHA 3% Toner', 'Skincare & Beauty', 399),
      mkDeal('cetaphil-moisturizer', 'Cetaphil Moisturizing Cream', 'Skincare & Beauty', 699),
      // Valid cleanser pair (face wash + cleanser grouped together)
      mkDeal('garnier-facewash', 'Garnier Vitamin C Face Wash', 'Skincare & Beauty', 299),
      mkDeal('cetaphil-cleanser', 'Cetaphil Gentle Skin Cleanser', 'Skincare & Beauty', 349),
      // Valid perfume pair
      mkDeal('perfume-a', 'Denver Hamilton Perfume 100ml', 'Fragrances & Perfumes', 499),
      mkDeal('perfume-b', 'Bla Bli Blu Oud Eau De Parfum', 'Fragrances & Perfumes', 799),
      // Insufficient category (only 1 footwear item)
      mkDeal('shoe-only-1', 'Lotto Sport Running Shoes', 'Footwear', 1499),
      // Null/unknown subcategory traps
      mkDeal('mystery-1', 'Mystery Item Alpha', 'General', 500),
      mkDeal('mystery-2', 'Mystery Item Beta', 'General', 550)
    ];

    const report = generateComparisonPairsWithCoverage(deals, 15);
    const slugs = report.pairs.map(p => p.comparisonSlug);

    // Must not pad 15 slots with bad pairs: only 2 valid pairs exist
    expect(report.pairs.length).toBe(2);
    expect(slugs).toContain('cetaphil-cleanser-vs-garnier-facewash');
    expect(slugs).toContain('perfume-a-vs-perfume-b');

    // Cross-subcategory & null pairs strictly rejected
    expect(slugs.some(s => s.includes('plum-edp') || s.includes('mycosiq-sunscreen') || s.includes('mystery'))).toBe(false);

    // Insufficient inventory flagged
    expect(report.insufficientCategories).toContain('Footwear');
    expect(report.insufficientCategories).toContain('General');

    // Deduplication check
    const dupes = generateComparisonPairs([...deals, ...deals], 15);
    expect(dupes.length).toBe(2);

    // Daily cycle coverage check uses existing verified data with zero Gemini/Tavily spend
    const engine = AutonomousDealDiscoveryEngine.getInstance();
    for (const d of deals) {
      (engine as any).dealsMap.set(d.id, d);
    }
    const cycleRes = await engine.runDiscoveryCycle('org_owner_primary', 'biz_platform_aro');
    expect(cycleRes.vsCoverage).toBeDefined();
    expect(cycleRes.vsCoverage?.pairsSelected).toBe(2);
    expect(cycleRes.vsCoverage?.insufficientCategories).toContain('Footwear');
  });
});
