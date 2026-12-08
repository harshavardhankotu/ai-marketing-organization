import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDb, getDb } from '../../src/db/client.js';
import {
  AutonomousDealDiscoveryEngine,
  type NormalizedDeal
} from '../../src/commission/autonomous-deal-discovery-engine.js';

import { OwnerAuthService } from '../../src/auth/owner-auth.js';

function makeDeal(id: string, slug: string): NormalizedDeal {
  return {
    id,
    slug,
    canonicalSlug: slug,
    title: 'Sony WH-1000XM5 Wireless Noise Cancelling Headphones',
    brand: 'Sony',
    merchant: 'Amazon India',
    category: 'Electronics',
    sectorCode: 'consumer_electronics',
    productUrl: 'https://www.amazon.in/dp/B09XS7JWHH',
    trackingUrl: 'https://www.amazon.in/dp/B09XS7JWHH?tag=test-21',
    currentPriceINR: 26990,
    currency: 'INR',
    referencePriceINR: 34990,
    verifiedDiscountPercent: 23,
    availability: 'IN_STOCK',
    verificationStatus: 'AFFILIATE_VERIFIED',
    dealKind: 'PRODUCT',
    isMonetizable: true,
    productVerified: true,
    affiliateVerified: true,
    affiliateNetwork: 'AMAZON_IN',
    lastVerifiedAt: new Date().toISOString()
  } as NormalizedDeal;
}

describe('DealEngine UNIQUE slug collision resilience (public_deals & partner_offers)', () => {
  beforeEach(() => {
    closeDb();
    const db = getDb();
    for (const tbl of ['public_deals', 'partner_offers', 'partners', 'workflows']) {
      try {
        db.prepare(`DELETE FROM ${tbl}`).run();
      } catch {}
    }
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('resolves public_deals.slug and partner_offers.offer_slug collisions across distinct deal IDs with identical merchant and productUrl without warnings', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const engine = AutonomousDealDiscoveryEngine.getInstance();

    const sharedSlug = 'sony-wh-1000xm5-wireless-headphones';
    const deals = [
      makeDeal('deal_2faf6d69-2', sharedSlug),
      makeDeal('deal_b436576a-6', sharedSlug),
      makeDeal('deal_6579e4d2-3', sharedSlug)
    ];

    for (const [idx, deal] of deals.entries()) {
      await (engine as any).persistDealToD1(
        deal,
        OwnerAuthService.OWNER_ORGANIZATION_ID,
        OwnerAuthService.PLATFORM_BUSINESS_ID,
        idx === 2 ? { batchWrite: true } : undefined
      );
      await engine.provisionMatchingPartnerOffer(
        deal,
        OwnerAuthService.OWNER_ORGANIZATION_ID,
        OwnerAuthService.PLATFORM_BUSINESS_ID
      );
    }

    const db = getDb();
    const publicRows = db.prepare(`SELECT id, slug FROM public_deals ORDER BY id ASC`).all() as Array<{ id: string; slug: string }>;
    const offerRows = db.prepare(`SELECT id, offer_slug FROM partner_offers ORDER BY id ASC`).all() as Array<{ id: string; offer_slug: string }>;

    expect(publicRows).toHaveLength(3);
    expect(new Set(publicRows.map((r) => r.slug)).size).toBe(3);

    expect(offerRows).toHaveLength(3);
    expect(new Set(offerRows.map((r) => r.offer_slug)).size).toBe(3);

    const uniqueWarnings = warnSpy.mock.calls
      .map((args) => args.map(String).join(' '))
      .filter((msg) => msg.includes('UNIQUE constraint failed'));
    expect(uniqueWarnings).toEqual([]);
  });

  it('resolves partner_offers.offer_slug collision even when another partner_offers row already owns the exact deal.slug', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const engine = AutonomousDealDiscoveryEngine.getInstance();

    const first = makeDeal('deal_legacy_seed_1', 'boat-airdopes-141-deal');
    const second = makeDeal('deal_1bb8a307-a', 'boat-airdopes-141-deal');

    await engine.provisionMatchingPartnerOffer(first);
    await engine.provisionMatchingPartnerOffer(second);

    const db = getDb();
    const rows = db.prepare(`SELECT id, offer_slug FROM partner_offers WHERE id IN (?, ?)`).all(first.id, second.id) as Array<{ id: string; offer_slug: string }>;
    expect(rows).toHaveLength(2);
    expect(new Set(rows.map((r) => r.offer_slug)).size).toBe(2);

    const uniqueWarnings = warnSpy.mock.calls
      .map((args) => args.map(String).join(' '))
      .filter((msg) => msg.includes('UNIQUE constraint failed'));
    expect(uniqueWarnings).toEqual([]);
  });
});
