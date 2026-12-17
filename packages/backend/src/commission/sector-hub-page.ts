/**
 * Evergreen Dynamic Sector Hubs (/deals/sector/:slug)
 *
 * Serves Google-indexable, zero-fabrication multi-sector hub pages backed strictly
 * by live ACTIVE Cuelinks campaigns, verified public_deals, and active partner_offers
 * using bounded SQL LIMITs to protect D1 read quota.
 */

import {
  compareRankedCampaignsByPayout,
  EVERGREEN_SECTOR_HUBS,
  getSectorHubBySlug,
  groupAndRankCampaignsBySector,
  hasVerifiedPayoutEvidence,
  isDealEligibleForPublic,
  isExcludedHealthSkincareMerchant,
  normalizeCampaignToSectors,
  sanitizeConsumerBrandName,
  type CampaignLike,
  type EvergreenSectorHubDefinition,
  type PayoutUnit,
  type RankedSectorCampaign,
  type TrendSectorCode
} from '@ai-marketing/shared';
import { D1RevenueRepository } from '../db/d1-revenue-repository.js';
import { D1Client } from '../db/d1-client.js';
import { getDb } from '../db/client.js';
import {
  getSectorTrendBanner,
  type SectorTrendBanner
} from '../discovery/trend-calendar-radar.js';
import { getCanonicalBaseUrl } from '../config/env.js';
import {
  getComparisonSummariesForSector,
  type ComparisonPageSummary
} from './campaign-comparison-page.js';
import {
  YouTubeReviewEnricher,
  type YouTubeReview
} from '../integrations/youtube-review-enricher.js';
import {
  FirecrawlAdapter,
  type FirecrawlMerchantOfferFact
} from '../research/firecrawl-adapter.js';
import {
  buildDeterministicBuyerVerdict,
  getCachedBuyerVerdictsMap,
  isStrictVerifiedLaptopDeal,
  LAPTOP_EXCLUDED_ACCESSORY_REGEX,
  type BuyerVerdictResult
} from '../ai/openai-compatible-provider.js';

export interface SectorHubUtmParams {
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
}

export interface SectorHubDealItem {
  id: string;
  slug: string;
  title: string;
  merchant: string;
  brand: string;
  currentPriceINR: number | null;
  referencePriceINR: number | null;
  discountPercent: number | null;
  verifiedAt: string | null;
  trackedGoUrl: string;
  detailUrl: string;
}

export interface SectorHubOfferItem {
  id: string;
  offerSlug: string;
  title: string;
  description: string;
  priceINR: number | null;
  priceRange: string | null;
  verifiedAt: string | null;
  trackedGoUrl: string;
}

export interface SectorHubCampaignItem {
  campaignId: string;
  name: string;
  merchantDomain: string;
  payoutModel: string;
  payoutUnit: PayoutUnit;
  payoutValue: number | null;
  payoutDisplay: string;
  payoutStatus?: 'VERIFIED_PAYOUT' | 'UNVERIFIED_PAYOUT';
  cookieDays: number | null;
  payoutScore: number;
  localClicks?: number;
  updatedAt: string | null;
  trackedGoUrl: string;
}

export interface SectorHubData {
  hub: EvergreenSectorHubDefinition;
  banner: SectorTrendBanner;
  deals: SectorHubDealItem[];
  partnerOffers: SectorHubOfferItem[];
  activeCampaigns: SectorHubCampaignItem[];
  youtubeReviews: Array<YouTubeReview & { targetTitle: string }>;
  verifiedMerchantFacts?: FirecrawlMerchantOfferFact[];
  comparisons?: ComparisonPageSummary[];
  relatedActiveHubs?: Array<{ slug: string; shortLabel: string }>;
  buyerVerdict?: BuyerVerdictResult;
  totalVerifiedItems: number;
  isIndexable: boolean;
  minIndexableOffers: number;
  lastUpdatedDate: string;
}

export const MIN_INDEXABLE_HUB_OFFERS = 3;
const SECTOR_HUB_CACHE_TTL_MS = 180_000;
const sectorHubCache = new Map<string, { data: SectorHubData; expiresAt: number }>();
let populatedSectorSlugsCache: { slugs: Set<string>; expiresAt: number } | null = null;
let sectorHubDbQueryCount = 0;

export function clearSectorHubCache(): void {
  sectorHubCache.clear();
  populatedSectorSlugsCache = null;
  sectorHubDbQueryCount = 0;
}

export function getSectorHubDbQueryCount(): number {
  return sectorHubDbQueryCount;
}

/**
 * Bounded query returning the exact set of evergreen sector hub slugs that currently have
 * >= MIN_INDEXABLE_HUB_OFFERS (3) verified fresh offers (active Cuelinks campaigns + fresh verified in-stock deals).
 * Empty or thin hubs (< 3 verified fresh offers) are excluded from /sitemap.xml and automatically re-included once >= 3.
 */
export async function getPopulatedSectorHubSlugs(options?: {
  useCache?: boolean;
  minOffers?: number;
}): Promise<Set<string>> {
  const minOffers = Math.max(1, Number(options?.minOffers ?? MIN_INDEXABLE_HUB_OFFERS));
  const allowCache =
    (options?.useCache !== undefined ? options.useCache : !process.env.VITEST) &&
    minOffers === MIN_INDEXABLE_HUB_OFFERS;
  if (allowCache && populatedSectorSlugsCache && Date.now() < populatedSectorSlugsCache.expiresAt) {
    return new Set(populatedSectorSlugsCache.slugs);
  }

  const d1Repo = D1RevenueRepository.getInstance();
  const [campaignRows, dealRows] = await Promise.all([
    d1Repo
      .query<any>(
        'cuelinks_campaigns',
        `SELECT campaign_id, name, merchant_domain, status, payout_model, payout_rate, cookie_days, category, updated_at
         FROM cuelinks_campaigns
         WHERE status IN ('ACTIVE', 'active')
         ORDER BY updated_at DESC
         LIMIT 180`,
        []
      )
      .catch(() => []),
    d1Repo
      .query<any>(
        'public_deals',
        `SELECT id, title, brand, merchant, category, sector_code, product_url,
                current_price_inr, availability, verification_status, last_verified_at, updated_at
         FROM public_deals
         WHERE availability IN ('IN_STOCK', 'in_stock')
           AND current_price_inr > 0
           AND verification_status IN ('VERIFIED', 'AFFILIATE_VERIFIED', 'LIVE_VERIFIED', 'verified', 'live_verified')
         ORDER BY updated_at DESC
         LIMIT 48`,
        []
      )
      .catch(() => [])
  ]);

  const hubItemCounts = new Map<string, number>();
  const grouped = groupAndRankCampaignsBySector(campaignRows || []);
  for (const hub of EVERGREEN_SECTOR_HUBS) {
    const codes: TrendSectorCode[] = [hub.sectorCode, ...(hub.additionalSectorCodes || [])];
    const seenCampaignIds = new Set<string>();
    for (const code of codes) {
      for (const item of grouped.get(code) || []) {
        const cid = String(item.campaign.campaign_id || '');
        if (cid) seenCampaignIds.add(cid);
      }
    }
    hubItemCounts.set(hub.slug, seenCampaignIds.size);
  }

  for (const row of dealRows || []) {
    if (isExcludedHealthSkincareMerchant(row)) continue;
    const normalizedStatus = String(row.verification_status || '').trim().toUpperCase();
    const elig = isDealEligibleForPublic(
      {
        ...row,
        verification_status: normalizedStatus === 'LIVE_VERIFIED' ? 'VERIFIED' : normalizedStatus
      },
      {
        requireVerifiedStatus: true,
        requireMonetizable: false
      }
    );
    if (!elig) continue;
    const norm = normalizeCampaignToSectors({
      title: row.title,
      brand: row.brand,
      merchant: row.merchant,
      category: row.category,
      sector_code: row.sector_code,
      url: row.product_url
    });
    if (!norm.excluded && norm.canonicalHubSlug) {
      hubItemCounts.set(norm.canonicalHubSlug, (hubItemCounts.get(norm.canonicalHubSlug) || 0) + 1);
    }
  }

  const populated = new Set<string>();
  for (const hub of EVERGREEN_SECTOR_HUBS) {
    if ((hubItemCounts.get(hub.slug) || 0) >= minOffers) {
      populated.add(hub.slug);
    }
  }

  if (allowCache) {
    populatedSectorSlugsCache = {
      slugs: new Set(populated),
      expiresAt: Date.now() + 120_000
    };
  }
  return populated;
}

function escapeHtml(raw: unknown): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeUtm(raw: unknown, maxLen = 64): string {
  const clean = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._:/-]+/g, '_')
    .slice(0, maxLen);
  return clean;
}

function buildTrackedGoUrl(
  basePath: string,
  slug: string,
  utm: SectorHubUtmParams,
  explicitSubId?: string
): string {
  const params = new URLSearchParams();
  const src = sanitizeUtm(utm.utmSource);
  const shortCode = src.includes('google') ? 'g' : src.includes('bing') ? 'b' : src.includes('telegram') ? 'tg' : 's';
  params.set('r', shortCode);
  params.set('subid', sanitizeUtm(explicitSubId || `sector_${slug}`, 64));
  return `${basePath}?${params.toString()}`;
}

function getTargetSectorSet(hub: EvergreenSectorHubDefinition): Set<TrendSectorCode> {
  return new Set<TrendSectorCode>([hub.sectorCode, ...(hub.additionalSectorCodes || [])]);
}

function matchesHubSectors(
  record: CampaignLike,
  targetSectors: ReadonlySet<TrendSectorCode>,
  activeMerchantDomains: ReadonlySet<string>
): boolean {
  if (isExcludedHealthSkincareMerchant(record)) {
    return false;
  }
  const norm = normalizeCampaignToSectors(record);
  if (norm.excluded) return false;
  if (norm.sectors.length > 0) {
    return norm.sectors.some((s) => targetSectors.has(s));
  }
  if (norm.normalizedDomain && activeMerchantDomains.has(norm.normalizedDomain)) {
    return true;
  }
  return false;
}

/**
 * Loads bounded, strictly verified active campaigns, deals, and partner offers
 * for a single evergreen sector hub without spiking D1 read quotas.
 */
export async function loadSectorHubData(
  slug: string,
  options: { now?: Date; utm?: SectorHubUtmParams; useCache?: boolean } = {}
): Promise<SectorHubData | null> {
  const cleanSlug = String(slug || '').trim().toLowerCase();
  const isLaptopAlias = cleanSlug === 'laptops';
  const isFinanceAlias = cleanSlug === 'finance-cards';
  const targetLookupSlug = isLaptopAlias ? 'electronics' : isFinanceAlias ? 'entertainment-cards' : cleanSlug;
  const baseHub = getSectorHubBySlug(targetLookupSlug);
  if (!baseHub) return null;

  const hub: EvergreenSectorHubDefinition = isLaptopAlias
    ? {
        ...baseHub,
        slug: 'laptops' as any,
        title: 'Verified Laptops & Electronics Deals in India',
        shortLabel: 'Laptops & Computers',
        description:
          'Verified Indian electronics retailers, laptop partner stores, and net-price bank discount calculators backed strictly by live database campaigns.'
      }
    : isFinanceAlias
      ? {
          ...baseHub,
          slug: 'finance-cards' as any,
          title: 'Verified Credit Cards, Finance & Dining Offers in India',
          shortLabel: 'Finance & Credit Cards'
        }
      : baseHub;

  const now = options.now ?? new Date();
  const utm = options.utm ?? {};
  const allowCache = options.useCache !== undefined ? options.useCache : !process.env.VITEST;
  if (allowCache) {
    const cached = sectorHubCache.get(hub.slug);
    if (cached && Date.now() < cached.expiresAt) {
      return {
        ...cached.data,
        activeCampaigns: cached.data.activeCampaigns.map((c) => ({
          ...c,
          trackedGoUrl: buildTrackedGoUrl(
            `/go/campaign/${encodeURIComponent(c.campaignId)}`,
            hub.slug,
            utm,
            `sector_${hub.slug}`
          )
        })),
        deals: cached.data.deals.map((d) => ({
          ...d,
          trackedGoUrl: buildTrackedGoUrl(`/go/${encodeURIComponent(d.id)}`, hub.slug, utm)
        })),
        partnerOffers: cached.data.partnerOffers.map((o) => ({
          ...o,
          trackedGoUrl: buildTrackedGoUrl(`/go/offer/${encodeURIComponent(o.offerSlug)}`, hub.slug, utm)
        }))
      };
    }
  }

  sectorHubDbQueryCount += 1;
  const banner = getSectorTrendBanner(hub.sectorCode, now);
  const targetSectors = getTargetSectorSet(hub);
  const d1Repo = D1RevenueRepository.getInstance();

  const d1Client = D1Client.getInstance();
  const isBoundedBackgroundCycle = d1Client.isCycleActive() && d1Client.getCycleUsage().budgetLimit <= 3000;

  // Bounded index-friendly queries to protect D1 row-read budgets while covering all 7 active sectors
  const [rawCampaignRows, rawDealRows, rawOfferRows] = await Promise.all([
    d1Repo
      .query<any>(
        'cuelinks_campaigns',
        isBoundedBackgroundCycle
          ? `SELECT campaign_id, name, merchant_domain, status, payout_model, payout_rate, cookie_days, category, updated_at
             FROM cuelinks_campaigns
             WHERE id > ''
             ORDER BY id ASC
             LIMIT 180`
          : `SELECT campaign_id, name, merchant_domain, status, payout_model, payout_rate, cookie_days, category, updated_at
             FROM cuelinks_campaigns
             WHERE status IN ('ACTIVE', 'active')
             ORDER BY updated_at DESC
             LIMIT 180`,
        []
      )
      .catch(() => []),
    d1Repo
      .query<any>(
        'public_deals',
        isBoundedBackgroundCycle
          ? `SELECT id, slug, canonical_slug, title, brand, merchant, category, sector_code,
                    product_url, affiliate_url, current_price_inr, reference_price_inr,
                    discount_percent, availability, verification_status, last_verified_at, updated_at
             FROM public_deals
             WHERE id > ''
             ORDER BY id ASC
             LIMIT 60`
          : `SELECT id, slug, canonical_slug, title, brand, merchant, category, sector_code,
                    product_url, affiliate_url, current_price_inr, reference_price_inr,
                    discount_percent, availability, verification_status, last_verified_at, updated_at
             FROM public_deals
             WHERE availability IN ('IN_STOCK', 'in_stock')
               AND verification_status IN ('VERIFIED', 'LIVE_VERIFIED', 'verified', 'live_verified')
             ORDER BY updated_at DESC
             LIMIT 32`,
        []
      )
      .catch(() => []),
    d1Repo
      .query<any>(
        'partner_offers',
        isBoundedBackgroundCycle
          ? `SELECT id, title, offer_slug, category, description, price_inr, price_range,
                    destination_url, authorized_tracking_url, status, availability, active, last_verified_at, updated_at
             FROM partner_offers
             WHERE id > ''
             ORDER BY id ASC
             LIMIT 40`
          : `SELECT id, title, offer_slug, category, description, price_inr, price_range,
                    destination_url, authorized_tracking_url, status, availability, active, last_verified_at, updated_at
             FROM partner_offers
             WHERE active = 1 AND status IN ('ACTIVE', 'active')
             ORDER BY updated_at DESC
             LIMIT 32`,
        []
      )
      .catch(() => [])
  ]);

  const campaignRows = (rawCampaignRows || []).filter((r: any) => ['ACTIVE', 'active'].includes(String(r?.status || '')));
  const dealRows = (rawDealRows || []).filter((r: any) =>
    ['IN_STOCK', 'in_stock'].includes(String(r?.availability || '')) &&
    ['VERIFIED', 'LIVE_VERIFIED', 'AFFILIATE_VERIFIED', 'verified', 'live_verified', 'affiliate_verified'].includes(String(r?.verification_status || ''))
  );
  const offerRows = (rawOfferRows || []).filter((r: any) => Number(r?.active || 0) === 1 && ['ACTIVE', 'active'].includes(String(r?.status || '')));

  // Bounded query of verified human outbound campaign clicks (skipped during 3,000-row cron cycles to avoid scanning durable_events)
  const campaignClickCounts = new Map<string, number>();
  if (!isBoundedBackgroundCycle) try {
    let clickRows = await d1Repo
      .query<{ payload_json?: string }>(
        'durable_events',
        `SELECT payload_json
         FROM durable_events
         WHERE event_type = 'CAMPAIGN_OUTBOUND_CLICK'
         ORDER BY created_at DESC
         LIMIT 120`,
        []
      )
      .catch(() => []);
    if (!clickRows || clickRows.length === 0) {
      clickRows = getDb()
        .prepare(
          `SELECT payload_json
           FROM durable_events
           WHERE event_type = 'CAMPAIGN_OUTBOUND_CLICK'
           ORDER BY created_at DESC
           LIMIT 120`
        )
        .all() as any[];
    }
    for (const row of clickRows || []) {
      try {
        const parsed = JSON.parse(String(row?.payload_json || '{}'));
        const cid = String(parsed?.campaignId || '').trim();
        if (cid) {
          campaignClickCounts.set(cid, (campaignClickCounts.get(cid) || 0) + 1);
        }
      } catch {}
    }
  } catch {}

  const grouped = groupAndRankCampaignsBySector(campaignRows || []);
  const seenCampaignIds = new Set<string>();
  const rankedCampaigns: RankedSectorCampaign<any>[] = [];
  for (const sector of targetSectors) {
    for (const item of grouped.get(sector) || []) {
      const cid = String(item.campaign.campaign_id || '');
      if (!cid || seenCampaignIds.has(cid)) continue;
      seenCampaignIds.add(cid);
      rankedCampaigns.push(item);
    }
  }
  // Closed-loop ranking: genuine verified human outbound clicks boost spotlight order,
  // with unit-safe payout tie-breaking (never comparing raw % directly against flat ₹)
  rankedCampaigns.sort((a, b) => {
    const aClicks = campaignClickCounts.get(String(a.campaign.campaign_id || '')) || 0;
    const bClicks = campaignClickCounts.get(String(b.campaign.campaign_id || '')) || 0;
    if (bClicks !== aClicks) return bClicks - aClicks;
    return compareRankedCampaignsByPayout(a, b);
  });

  const activeMerchantDomains = new Set<string>(
    rankedCampaigns.map((c) => c.normalizedDomain).filter(Boolean)
  );

  const activeCampaigns: SectorHubCampaignItem[] = rankedCampaigns
    .filter((item) => !isLaptopAlias || !LAPTOP_EXCLUDED_ACCESSORY_REGEX.test(`${item.campaign.name || ''} ${item.normalizedDomain} ${item.campaign.category || ''}`))
    .slice(0, 16)
    .map((item) => {
    const cid = String(item.campaign.campaign_id);
    return {
      campaignId: cid,
      name: String(item.campaign.name || item.normalizedDomain),
      merchantDomain: item.normalizedDomain,
      payoutModel: item.payoutModel,
      payoutUnit: item.payoutUnit,
      payoutValue: item.payoutValue,
      payoutDisplay: item.payoutDisplay,
      payoutStatus: hasVerifiedPayoutEvidence(item.campaign) ? 'VERIFIED_PAYOUT' : 'UNVERIFIED_PAYOUT',
      cookieDays:
        Number.isFinite(Number(item.campaign.cookie_days)) && Number(item.campaign.cookie_days) > 0
          ? Number(item.campaign.cookie_days)
          : null,
      payoutScore: item.payoutScore,
      localClicks: campaignClickCounts.get(cid) || 0,
      updatedAt: item.campaign.updated_at ? String(item.campaign.updated_at) : null,
      trackedGoUrl: buildTrackedGoUrl(
        `/go/campaign/${encodeURIComponent(cid)}`,
        hub.slug,
        utm,
        `sector_${hub.slug}`
      )
    };
  });

  const deals: SectorHubDealItem[] = [];
  for (const row of dealRows || []) {
    // Reject stale (>7d) or 0-stock / invalid-price rows before publishing on sector hubs
    const normalizedStatus = String(row.verification_status || '').trim().toUpperCase();
    const dealEligible = isDealEligibleForPublic(
      {
        ...row,
        verification_status: normalizedStatus === 'LIVE_VERIFIED' ? 'VERIFIED' : normalizedStatus
      },
      {
        nowMs: now.getTime(),
        requireVerifiedStatus: true,
        requireMonetizable: false
      }
    );
    if (!dealEligible) {
      continue;
    }
    if (isLaptopAlias && !isStrictVerifiedLaptopDeal(row)) {
      continue;
    }
    if (
      !matchesHubSectors(
        {
          title: row.title,
          brand: row.brand,
          merchant: row.merchant,
          category: row.category,
          sector_code: row.sector_code,
          url: row.product_url
        },
        targetSectors,
        activeMerchantDomains
      )
    ) {
      continue;
    }
    const price = Number(row.current_price_inr);
    const refPrice = Number(row.reference_price_inr);
    const discountPct = Number(row.discount_percent);
    const validPrice = Number.isFinite(price) && price > 0 ? price : null;
    const validRef =
      validPrice !== null && Number.isFinite(refPrice) && refPrice > validPrice ? refPrice : null;
    const validDiscount =
      validRef !== null && Number.isFinite(discountPct) && discountPct > 0 && discountPct < 95
        ? Math.round(discountPct)
        : null;

    const dealSlug = String(row.slug || row.canonical_slug || row.id);
    deals.push({
      id: String(row.id),
      slug: dealSlug,
      title: String(row.title || ''),
      merchant: String(row.merchant || ''),
      brand: String(row.brand || row.merchant || ''),
      currentPriceINR: validPrice,
      referencePriceINR: validRef,
      discountPercent: validDiscount,
      verifiedAt: row.last_verified_at || row.updated_at || null,
      trackedGoUrl: buildTrackedGoUrl(`/go/${encodeURIComponent(String(row.id))}`, hub.slug, utm),
      detailUrl: `/deals/${encodeURIComponent(dealSlug)}`
    });
    if (deals.length >= 12) break;
  }
  if (isLaptopAlias && deals.length > 1) {
    const laptopScore = (d: SectorHubDealItem) =>
      (/\b(laptop|notebook|macbook|thinkpad|ssd|monitor|computer|keyboard|mouse)\b/i.test(`${d.title} ${d.brand}`) ? 2 : 0) +
      (/\b(acer|lenovo|dell|hp|asus|vijay\s*sales|croma)\b/i.test(`${d.title} ${d.merchant}`) ? 1 : 0);
    deals.sort((a, b) => laptopScore(b) - laptopScore(a));
  }

  const partnerOffers: SectorHubOfferItem[] = [];
  for (const row of offerRows || []) {
    if (isLaptopAlias && (LAPTOP_EXCLUDED_ACCESSORY_REGEX.test(`${row.title || ''} ${row.category || ''}`) || !(Number(row.price_inr) > 0))) {
      continue;
    }
    if (
      !matchesHubSectors(
        {
          title: row.title,
          category: row.category,
          destination_url: row.destination_url
        },
        targetSectors,
        activeMerchantDomains
      )
    ) {
      continue;
    }
    const price = Number(row.price_inr);
    partnerOffers.push({
      id: String(row.id),
      offerSlug: String(row.offer_slug || row.id),
      title: String(row.title || ''),
      description: String(row.description || ''),
      priceINR: Number.isFinite(price) && price > 0 ? price : null,
      priceRange: row.price_range ? String(row.price_range) : null,
      verifiedAt: row.last_verified_at || row.updated_at || null,
      trackedGoUrl: buildTrackedGoUrl(
        `/go/offer/${encodeURIComponent(String(row.offer_slug || row.id))}`,
        hub.slug,
        utm
      )
    });
    if (partnerOffers.length >= 12) break;
  }

  const allTimestamps = [
    ...deals.map((d) => d.verifiedAt),
    ...partnerOffers.map((o) => o.verifiedAt),
    ...activeCampaigns.map((c) => c.updatedAt)
  ]
    .filter((v): v is string => typeof v === 'string' && v.length > 0 && Number.isFinite(Date.parse(v)))
    .map((v) => new Date(Date.parse(v)).toISOString().slice(0, 10))
    .sort();

  const lastUpdatedDate =
    allTimestamps.length > 0 ? allTimestamps[allTimestamps.length - 1] : banner.istDate;

  const [youtubeReviews, comparisons, factsMap, cachedVerdicts] = await Promise.all([
    YouTubeReviewEnricher.getInstance()
      .getCachedReviewsForSector(
        hub.slug,
        [
          ...deals.slice(0, 4).map((d) => ({ id: d.id, title: d.title, brand: d.brand || d.merchant })),
          ...activeCampaigns.slice(0, 3).map((c) => ({ id: `camp_${c.campaignId}`, title: c.name, brand: c.name }))
        ]
      )
      .catch(() => []),
    getComparisonSummariesForSector(
      String(hub.slug) === 'laptops'
        ? 'electronics'
        : String(hub.slug) === 'finance-cards'
          ? 'entertainment-cards'
          : hub.slug,
      4,
      { useCache: allowCache }
    ).catch(() => []),
    FirecrawlAdapter.getInstance()
      .getCachedMerchantOfferFactsByCampaignIds(activeCampaigns.slice(0, 8).map((c) => c.campaignId))
      .catch(() => new Map<string, FirecrawlMerchantOfferFact>()),
    getCachedBuyerVerdictsMap([`sector:${hub.slug}`]).catch(() => new Map<string, BuyerVerdictResult>())
  ]);

  const verifiedMerchantFacts: FirecrawlMerchantOfferFact[] = [];
  for (const camp of activeCampaigns.slice(0, 8)) {
    const fact = factsMap.get(camp.campaignId);
    if (fact) verifiedMerchantFacts.push(fact);
  }

  const totalVerifiedItems = deals.length + partnerOffers.length + activeCampaigns.length;
  const isIndexable = totalVerifiedItems >= MIN_INDEXABLE_HUB_OFFERS;
  const relatedActiveHubs: Array<{ slug: string; shortLabel: string }> = [];
  if (!isIndexable) {
    for (const candidateHub of EVERGREEN_SECTOR_HUBS) {
      if (candidateHub.slug === hub.slug) continue;
      const candidateCodes: TrendSectorCode[] = [
        candidateHub.sectorCode,
        ...(candidateHub.additionalSectorCodes || [])
      ];
      const count = candidateCodes.reduce((sum, code) => sum + (grouped.get(code) || []).length, 0);
      if (count >= MIN_INDEXABLE_HUB_OFFERS) {
        relatedActiveHubs.push({ slug: candidateHub.slug, shortLabel: candidateHub.shortLabel });
      }
    }
  }

  const minDealPrice = deals.length > 0
    ? Math.min(...deals.map((d) => Number(d.currentPriceINR || 0)).filter((n) => n > 0))
    : null;
  const buyerVerdict =
    cachedVerdicts.get(`sector:${hub.slug}`) ||
    buildDeterministicBuyerVerdict({
      slug: `sector:${hub.slug}`,
      title: hub.title,
      sectorLabel: hub.shortLabel,
      partnerNames: [
        ...activeCampaigns.slice(0, 3).map((c) => c.name),
        ...deals.slice(0, 2).map((d) => d.merchant)
      ],
      minPriceINR: Number.isFinite(minDealPrice) ? minDealPrice : null
    });

  const result: SectorHubData = {
    hub,
    banner,
    deals,
    partnerOffers,
    activeCampaigns,
    youtubeReviews,
    verifiedMerchantFacts,
    comparisons,
    relatedActiveHubs,
    buyerVerdict,
    totalVerifiedItems,
    isIndexable,
    minIndexableOffers: MIN_INDEXABLE_HUB_OFFERS,
    lastUpdatedDate
  };

  if (allowCache) {
    sectorHubCache.set(hub.slug, {
      data: result,
      expiresAt: Date.now() + SECTOR_HUB_CACHE_TTL_MS
    });
  }

  return result;
}

/**
 * Renders the SSR evergreen HTML page for /deals/sector/:slug with full SEO metadata,
 * valid Schema.org JSON-LD, live verified offers/campaigns, and mounted UTM-preserving
 * Buyer Preference Capture form.
 */
export function renderSectorHubHtml(
  data: SectorHubData,
  options: {
    siteUrl: string;
    siteName: string;
    utm?: SectorHubUtmParams;
  }
): string {
  const siteUrl = (options.siteUrl || getCanonicalBaseUrl()).replace(/\/+$/, '');
  const siteName = sanitizeConsumerBrandName(options.siteName);
  const utm = options.utm ?? {};
  const { hub, banner, deals, partnerOffers, activeCampaigns, youtubeReviews = [], comparisons = [] } = data;
  const canonicalUrl = `${siteUrl}/deals/sector/${hub.slug}`;
  const ogImageUrl = `${siteUrl}/og/sector/${encodeURIComponent(hub.slug)}.svg`;
  const pageTitle = `${hub.title} | ${siteName}`;
  const pageDesc = `${banner.headline} — ${hub.description}`;
  const hubSlugStr = String(hub.slug);
  const isEstimatorSector =
    hubSlugStr === 'entertainment-cards' ||
    hubSlugStr === 'finance-cards' ||
    hubSlugStr === 'travel' ||
    hubSlugStr === 'laptops';

  const safeUtmSource = sanitizeUtm(utm.utmSource);
  const safeUtmMedium = sanitizeUtm(utm.utmMedium);
  const safeUtmCampaign = sanitizeUtm(utm.utmCampaign);

  const itemListElements = [
    ...deals.map((d, idx) => ({
      '@type': 'ListItem',
      position: idx + 1,
      name: d.title,
      url: `${siteUrl}${d.detailUrl}`
    })),
    ...activeCampaigns.map((c, idx) => ({
      '@type': 'ListItem',
      position: deals.length + idx + 1,
      name: `${c.name} (${c.merchantDomain})`,
      url: `${siteUrl}${c.trackedGoUrl}`
    }))
  ];

  const sectorFaqs = [
    {
      question: `How are ${hub.shortLabel} partners and offers verified on this hub?`,
      answer: `Only currently ACTIVE affiliate partner campaigns and verified in-stock offers stored in our database appear here. Final prices, eligibility, and terms are always confirmed directly on the official partner website.`
    },
    {
      question: `Do outgoing ${hub.shortLabel} links earn an affiliate commission?`,
      answer: `Yes (#Affiliate / #Ad). Clicking verified partner links may earn us a referral commission at zero extra cost to you.`
    },
    ...(isEstimatorSector
      ? [
          {
            question: 'Are the savings estimator numbers guaranteed bank or merchant payouts?',
            answer:
              'No. The interactive estimator computes illustrative math strictly from your own monthly spend and assumed percentage inputs. Always verify official bank fees, cashback caps, and merchant exclusions before applying or booking.'
          }
        ]
      : [])
  ];

  const primaryCollectionJsonLd = JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    name: hub.title,
    description: pageDesc,
    url: canonicalUrl,
    dateModified: data.lastUpdatedDate,
    isPartOf: {
      '@type': 'WebSite',
      name: siteName,
      url: `${siteUrl}/`
    },
    mainEntity: {
      '@type': 'ItemList',
      numberOfItems: itemListElements.length,
      itemListElement: itemListElements
    }
  }).replace(/</g, '\\u003c');

  const richSnippetGraph: Record<string, unknown>[] = [
    {
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: 'Home', item: `${siteUrl}/` },
        { '@type': 'ListItem', position: 2, name: 'Verified Deals', item: `${siteUrl}/deals` },
        { '@type': 'ListItem', position: 3, name: hub.shortLabel, item: canonicalUrl }
      ]
    },
    {
      '@type': 'FAQPage',
      mainEntity: sectorFaqs.map((faq) => ({
        '@type': 'Question',
        name: faq.question,
        acceptedAnswer: {
          '@type': 'Answer',
          text: faq.answer
        }
      }))
    }
  ];

  if (isEstimatorSector) {
    richSnippetGraph.push({
      '@type': 'WebApplication',
      name:
        hub.slug === 'entertainment-cards'
          ? 'Monthly Card & Dining Spend Savings Estimator'
          : 'Monthly Indian Travel Spend Savings Estimator',
      url: `${canonicalUrl}#monthly-spend-savings-estimator`,
      applicationCategory: 'FinanceApplication',
      operatingSystem: 'Any',
      offers: {
        '@type': 'Offer',
        price: '0',
        priceCurrency: 'INR'
      },
      description:
        'Zero-login client-side spend calculator helping Indian consumers model annualized spend alongside verified active partner programs.'
    });
  }

  const richSnippetJsonLd = JSON.stringify({
    '@context': 'https://schema.org',
    '@graph': richSnippetGraph
  }).replace(/</g, '\\u003c');

  const navSectorLinks = EVERGREEN_SECTOR_HUBS.map((item) => {
    const activeClass = item.slug === hub.slug ? ' class="pill active"' : ' class="pill"';
    return `<a href="/deals/sector/${escapeHtml(item.slug)}"${activeClass}>${escapeHtml(item.shortLabel)}</a>`;
  }).join('\n      ');

  const dealsSectionHtml =
    deals.length > 0
      ? `<section class="section" aria-labelledby="verified-deals-heading">
      <div class="section-head">
        <h2 id="verified-deals-heading">Live Verified Deals (${deals.length})</h2>
        <span class="disclosure-chip">#Affiliate &bull; #Ad &bull; Verified Price &amp; Stock</span>
      </div>
      <div class="card-grid">
        ${deals
          .map(
            (d) => `<article class="offer-card">
          <div>
            <div class="meta-row">
              <span class="merchant-tag">${escapeHtml(d.brand || d.merchant)}</span>
              <span class="badge-live">Verified In Stock</span>
            </div>
            <h3><a href="${escapeHtml(d.detailUrl)}">${escapeHtml(d.title)}</a></h3>
            <div class="price-row">
              ${d.currentPriceINR !== null ? `<span class="price-now">₹${d.currentPriceINR.toLocaleString('en-IN')}</span>` : `<span class="price-note">Check live price at store</span>`}
              ${d.referencePriceINR !== null ? `<span class="price-mrp">₹${d.referencePriceINR.toLocaleString('en-IN')}</span>` : ''}
              ${d.discountPercent !== null ? `<span class="discount-tag">${d.discountPercent}% off verified MRP</span>` : ''}
            </div>
          </div>
          <div class="card-actions">
            <a href="${escapeHtml(d.trackedGoUrl)}" target="_blank" rel="sponsored noopener noreferrer" class="btn btn-primary">Shop Verified Deal &rarr;</a>
            <a href="${escapeHtml(d.detailUrl)}" class="btn btn-secondary">Details</a>
          </div>
        </article>`
          )
          .join('')}
      </div>
    </section>`
      : '';

  const partnerOffersSectionHtml =
    partnerOffers.length > 0
      ? `<section class="section" aria-labelledby="partner-offers-heading">
      <div class="section-head">
        <h2 id="partner-offers-heading">Verified Partner Offers (${partnerOffers.length})</h2>
        <span class="disclosure-chip">Tracked Affiliate Partner Links</span>
      </div>
      <div class="card-grid">
        ${partnerOffers
          .map(
            (o) => `<article class="offer-card">
          <div>
            <div class="meta-row">
              <span class="merchant-tag">Verified Partner</span>
              <span class="badge-live">Active</span>
            </div>
            <h3>${escapeHtml(o.title)}</h3>
            ${o.description ? `<p class="card-desc">${escapeHtml(o.description.slice(0, 180))}</p>` : ''}
            <div class="price-row">
              ${o.priceINR !== null ? `<span class="price-now">₹${o.priceINR.toLocaleString('en-IN')}</span>` : o.priceRange ? `<span class="price-note">${escapeHtml(o.priceRange)}</span>` : '<span class="price-note">Live merchant pricing</span>'}
            </div>
          </div>
          <div class="card-actions">
            <a href="${escapeHtml(o.trackedGoUrl)}" target="_blank" rel="sponsored noopener noreferrer" class="btn btn-primary">Visit Official Partner &rarr;</a>
          </div>
        </article>`
          )
          .join('')}
      </div>
    </section>`
      : '';

  const campaignsSectionHtml =
    activeCampaigns.length > 0
      ? `<section class="section" aria-labelledby="active-partners-heading">
      <div class="section-head">
        <h2 id="active-partners-heading">Active Verified ${escapeHtml(hub.shortLabel)} Partners (${activeCampaigns.length})</h2>
        <span class="disclosure-chip">#Affiliate &bull; Direct Official Store Tracking</span>
      </div>
      <div class="card-grid">
        ${activeCampaigns
          .map(
            (c) => `<article class="offer-card">
          <div>
            <div class="meta-row">
              <span class="merchant-tag">${escapeHtml(c.merchantDomain)}</span>
              <span class="badge-live">Active Partner</span>
            </div>
            <h3>${escapeHtml(c.name)}</h3>
            <p class="card-desc">Verified active affiliate partner store for ${escapeHtml(hub.shortLabel)}. Live prices and availability are confirmed directly on the official store.</p>
          </div>
          <div class="card-actions">
            <a href="${escapeHtml(c.trackedGoUrl)}" target="_blank" rel="sponsored noopener noreferrer" class="btn btn-primary">Shop ${escapeHtml(c.name)} (#Affiliate) &rarr;</a>
          </div>
        </article>`
          )
          .join('')}
      </div>
    </section>`
      : '';

  const verifiedMerchantFacts = data.verifiedMerchantFacts || [];
  const merchantFactsSectionHtml =
    verifiedMerchantFacts.length > 0
      ? `<section class="section" aria-labelledby="sector-merchant-facts-heading">
      <div class="section-head">
        <h2 id="sector-merchant-facts-heading">Scraped Official Partner Terms Snapshots (${verifiedMerchantFacts.length})</h2>
        <span class="disclosure-chip">SCRAPED_TERMS_ONLY &bull; Live Stock &amp; Pricing Must Be Confirmed on Official Site</span>
      </div>
      <div class="card-grid">
        ${verifiedMerchantFacts
          .map(
            (fact) => `<article class="offer-card">
          <div>
            <div class="meta-row">
              <span class="merchant-tag">${escapeHtml(fact.merchantName)}</span>
              <span class="badge-live">${escapeHtml(fact.verificationLabel || 'SCRAPED_TERMS_ONLY')} &bull; ${escapeHtml(String(fact.retrievedAt || '').slice(0, 10))}</span>
            </div>
            <h3>${escapeHtml(fact.title)}</h3>
            <ul style="padding-left:1.1rem;margin:0.4rem 0 0.5rem;font-size:0.8rem;color:#cbd5e1;display:grid;gap:0.25rem;">
              ${[...fact.offerHighlights.slice(0, 2), ...fact.feeAndTermsSnippets.slice(0, 2)]
                .slice(0, 3)
                .map((line) => `<li>${escapeHtml(line)}</li>`)
                .join('')}
            </ul>
          </div>
          <div class="card-actions">
            <a href="${escapeHtml(fact.sourceUrl)}" target="_blank" rel="noopener noreferrer" class="btn btn-secondary">Official Source Page &rarr;</a>
          </div>
        </article>`
          )
          .join('')}
      </div>
    </section>`
      : '';

  const youtubeReviewsSectionHtml =
    youtubeReviews.length > 0
      ? `<section class="section" aria-labelledby="sector-reviews-heading">
      <div class="section-head">
        <h2 id="sector-reviews-heading">Independent Indian Video Reviews (${youtubeReviews.length})</h2>
        <span class="disclosure-chip">Verified YouTube Reviews &bull; Cached in D1</span>
      </div>
      <div class="card-grid">
        ${youtubeReviews
          .map(
            (rev) => `<article class="offer-card">
          <div>
            <div class="meta-row">
              <span class="merchant-tag">${escapeHtml(rev.channelTitle || 'YouTube Review')}</span>
              <span class="badge-live">Independent Video</span>
            </div>
            <h3>${escapeHtml(rev.title)}</h3>
            <p class="card-desc">Independent review reference for ${escapeHtml(hub.shortLabel)} buyers.</p>
          </div>
          <div class="card-actions">
            <a href="${escapeHtml(rev.videoUrl)}" target="_blank" rel="noopener noreferrer" class="btn btn-secondary">Watch on YouTube &rarr;</a>
          </div>
        </article>`
          )
          .join('')}
      </div>
    </section>`
      : '';

  const comparisonsSectionHtml =
    comparisons.length > 0
      ? `<section class="section" id="sector-partner-comparisons" aria-labelledby="sector-comparisons-heading">
      <div class="section-head">
        <h2 id="sector-comparisons-heading">Side-by-Side ${escapeHtml(hub.shortLabel)} Comparisons (${comparisons.length})</h2>
        <span class="disclosure-chip">Active D1 Partners &bull; Zero Fabricated Claims</span>
      </div>
      <div class="card-grid">
        ${comparisons
          .map(
            (cmp) => `<article class="offer-card">
          <div>
            <div class="meta-row">
              <span class="merchant-tag">${escapeHtml(cmp.sectorLabel)}</span>
              <span class="badge-live">${cmp.partnerCount} Verified Partners</span>
            </div>
            <h3><a href="${escapeHtml(cmp.urlPath)}">${escapeHtml(cmp.shortTitle)}</a></h3>
            <p class="card-desc">${escapeHtml(cmp.description)}</p>
          </div>
          <div class="card-actions">
            <a href="${escapeHtml(cmp.urlPath)}" class="btn btn-secondary">Open Comparison Guide &rarr;</a>
          </div>
        </article>`
          )
          .join('')}
      </div>
    </section>`
      : '';

  const estimatorConfig =
    hubSlugStr === 'entertainment-cards' || hubSlugStr === 'finance-cards'
      ? {
          heading: 'Interactive Monthly Spend Savings Estimator (Cards & Dining)',
          subtitle:
            'Enter your typical monthly spend across dining, entertainment, and online shopping to model your annualized spend and compare currently ACTIVE verified partner campaigns from our database.',
          buckets: [
            { id: 'est-b1', label: 'Swiggy, Dining & Quick-Commerce (₹/mo)', defaultVal: 6000, max: 50000, step: 500 },
            { id: 'est-b2', label: 'Movies, OTT & Entertainment (₹/mo)', defaultVal: 2000, max: 25000, step: 250 },
            { id: 'est-b3', label: 'Online Shopping & Utility Bills (₹/mo)', defaultVal: 8000, max: 100000, step: 500 }
          ],
          rateLabel: 'Your Assumed Reward / Discount Rate (%) — illustrative user input only',
          caveat:
            'Approval, joining/annual fees, merchant exclusions, and monthly cashback caps are determined solely by the issuing bank. No bank approval or fixed cashback rate is guaranteed.'
        }
      : hubSlugStr === 'laptops'
        ? {
            heading: 'Interactive Laptop & Electronics Net-Cost Estimator',
            subtitle:
              'Model your laptop base budget, RAM/SSD upgrade buffer, and assumed instant card discount across currently ACTIVE verified Indian electronics stores.',
            buckets: [
              { id: 'est-b1', label: 'Laptop / Desktop Base Price (₹)', defaultVal: 55000, max: 250000, step: 1000 },
              { id: 'est-b2', label: 'RAM / SSD Upgrade & Protection (₹)', defaultVal: 4500, max: 50000, step: 500 },
              { id: 'est-b3', label: 'USB-C Hub / Mouse / Sleeve (₹)', defaultVal: 2500, max: 25000, step: 500 }
            ],
            rateLabel: 'Your Assumed Card Instant Discount / Cashback (%) — illustrative user input only',
            caveat:
              'Final store prices, bank instant discount caps, no-cost EMI processing fees, and stock vary by SKU. Confirm terms directly on the official merchant checkout.'
          }
        : {
          heading: 'Interactive Monthly Travel Spend Savings Estimator',
          subtitle:
            'Estimate your annualized flight and hotel spend and compare currently ACTIVE verified Indian travel partners from our database before booking.',
          buckets: [
            { id: 'est-b1', label: 'Flights — Domestic & International (₹/mo avg)', defaultVal: 8000, max: 100000, step: 500 },
            { id: 'est-b2', label: 'Hotels, Resorts & Stays (₹/mo avg)', defaultVal: 5000, max: 100000, step: 500 },
            { id: 'est-b3', label: 'Trains, Cabs & Holiday Bookings (₹/mo avg)', defaultVal: 2000, max: 50000, step: 250 }
          ],
          rateLabel: 'Your Assumed Booking Discount / Reward Rate (%) — illustrative user input only',
          caveat:
            'Final fares, convenience fees, promo-code eligibility, and cancellation rules are governed solely by the respective travel partner or airline. Verify official terms on the partner checkout page.'
        };

  const estimatorActivePartnersHtml =
    data.activeCampaigns.length > 0
      ? `<div class="estimator-partners">
          <div class="estimator-partners-head">
            <h3>Compare Active Verified Partners (${data.activeCampaigns.length} Live in D1)</h3>
            <span class="badge-live">#Affiliate &bull; Tracked /go/ Links</span>
          </div>
          <div class="estimator-table-wrap">
            <table class="estimator-table">
              <thead>
                <tr>
                  <th>Verified Partner</th>
                  <th>Domain</th>
                  <th>Eligibility &amp; Terms</th>
                  <th>Action</th>
                </tr>
              </thead>
              <tbody>
                ${data.activeCampaigns
                  .slice(0, 8)
                  .map(
                    (c) => `<tr>
                  <td><strong>${escapeHtml(c.name)}</strong></td>
                  <td><code>${escapeHtml(c.merchantDomain)}</code></td>
                  <td class="muted-cell">Active partner program${c.cookieDays ? ` &bull; ${c.cookieDays}d tracking window` : ''}. Verify bank/partner T&amp;C, fees &amp; caps on official site.</td>
                  <td>
                    <a
                      href="/go/campaign/${encodeURIComponent(c.campaignId)}?r=${safeUtmSource.includes('google') ? 'g' : safeUtmSource.includes('bing') ? 'b' : safeUtmSource.includes('telegram') ? 'tg' : 's'}&amp;subid=${encodeURIComponent(`sector_${hub.slug}_estimator`)}"
                      class="btn btn-primary estimator-cta"
                      data-base-go="/go/campaign/${encodeURIComponent(c.campaignId)}"
                      rel="sponsored nofollow noopener noreferrer"
                      target="_blank"
                    >Check Offer &rarr;</a>
                  </td>
                </tr>`
                  )
                  .join('')}
              </tbody>
            </table>
          </div>
        </div>`
      : `<div class="estimator-empty" id="estimator-empty-state">
          <strong>No active verified partner campaigns are live for comparison right now.</strong>
          We strictly compare only currently <code>ACTIVE</code> verified partner campaigns from our database and never display placeholder offers or fabricated cashback rates.
        </div>`;

  const savingsEstimatorHtml = isEstimatorSector
    ? `<section class="section estimator-card" id="monthly-spend-savings-estimator" aria-labelledby="estimator-heading">
      <div class="section-head">
        <div>
          <span class="trend-badge" style="margin-bottom:0.45rem;">Zero-Login Interactive Tool &bull; #Affiliate #Ad</span>
          <h2 id="estimator-heading">${escapeHtml(estimatorConfig.heading)}</h2>
          <p class="estimator-sub">${escapeHtml(estimatorConfig.subtitle)}</p>
        </div>
      </div>

      ${
        data.activeCampaigns.length > 0
          ? `<div class="estimator-grid">
        <div class="estimator-inputs">
          ${estimatorConfig.buckets
            .map(
              (b) => `<div class="est-field">
            <div class="est-field-head">
              <label for="${b.id}">${escapeHtml(b.label)}</label>
              <span class="est-val" id="${b.id}-val">₹${b.defaultVal.toLocaleString('en-IN')}</span>
            </div>
            <div class="est-control-row">
              <input type="range" id="${b.id}-range" min="0" max="${b.max}" step="${b.step}" value="${b.defaultVal}" aria-label="${escapeHtml(b.label)} slider">
              <input type="number" id="${b.id}" min="0" max="${b.max * 5}" step="${b.step}" value="${b.defaultVal}" class="est-num-input">
            </div>
          </div>`
            )
            .join('')}

          <div class="est-field">
            <div class="est-field-head">
              <label for="est-rate">${escapeHtml(estimatorConfig.rateLabel)}</label>
              <span class="est-val" id="est-rate-val">2.0%</span>
            </div>
            <div class="est-control-row">
              <input type="range" id="est-rate-range" min="0.5" max="10" step="0.5" value="2" aria-label="Assumed reward rate slider">
              <input type="number" id="est-rate" min="0.5" max="15" step="0.5" value="2" class="est-num-input">
            </div>
          </div>
        </div>

        <div class="estimator-summary" aria-live="polite">
          <div class="est-kpi">
            <span class="est-kpi-label">Monthly Spend Input</span>
            <strong class="est-kpi-num" id="est-monthly-total">₹${estimatorConfig.buckets.reduce((s, b) => s + b.defaultVal, 0).toLocaleString('en-IN')}</strong>
          </div>
          <div class="est-kpi">
            <span class="est-kpi-label">Annualized Spend (12 Months)</span>
            <strong class="est-kpi-num" id="est-annual-total">₹${(estimatorConfig.buckets.reduce((s, b) => s + b.defaultVal, 0) * 12).toLocaleString('en-IN')}</strong>
          </div>
          <div class="est-kpi est-kpi-accent">
            <span class="est-kpi-label">Illustrative Annual Value (at Your Chosen Rate)</span>
            <strong class="est-kpi-num" id="est-annual-savings">₹${Math.round(estimatorConfig.buckets.reduce((s, b) => s + b.defaultVal, 0) * 12 * 0.02).toLocaleString('en-IN')}</strong>
            <span class="est-kpi-note">Pure math based only on your slider input — verify actual reward caps on the partner site.</span>
          </div>
          <button type="button" id="est-copy-share-btn" class="btn btn-secondary" style="width:100%;border:1px solid rgba(56,189,248,0.5);color:#bae6fd;">
            Copy Shareable Calculation Link
          </button>
          <span id="est-copy-status" class="est-kpi-note" role="status" aria-live="polite" style="min-height:1rem;"></span>
          <button type="button" id="est-save-alert-btn" class="btn btn-secondary" style="width:100%;border:1px solid rgba(6,182,212,0.45);color:#67e8f9;">
            Save My Estimate to Price-Drop Alerts &darr;
          </button>
        </div>
      </div>`
          : ''
      }

      ${estimatorActivePartnersHtml}

      <p class="estimator-caveat">
        <strong>#Affiliate Disclosure &amp; Factual Caveat:</strong> ${escapeHtml(estimatorConfig.caveat)} Outbound links route via tracked <code>/go/campaign/:id</code> URLs and may earn a commission at no extra cost to you.
      </p>
    </section>`
    : '';

  const relatedActiveHubsList = data.relatedActiveHubs || [];
  const emptyStateHtml =
    data.totalVerifiedItems === 0
      ? `<section class="section empty-card" aria-labelledby="tracking-upcoming-heading">
      <h2 id="tracking-upcoming-heading">Tracking upcoming verified partner offers</h2>
      <p>
        We do not publish unverified listings, stale 0-stock rows, or fabricated discounts. No active verified partner campaigns are currently live in
        <strong>${escapeHtml(hub.shortLabel)}</strong>. This hub automatically populates the moment an authorized partner campaign becomes active—subscribe below to get alerted first.
      </p>
      ${
        relatedActiveHubsList.length > 0
          ? `<div style="margin-top:0.9rem;">
        <p style="font-size:0.84rem;color:#bae6fd;margin-bottom:0.5rem;"><strong>Explore currently active verified hubs instead:</strong></p>
        <div style="display:flex;flex-wrap:wrap;gap:0.5rem;">
          ${relatedActiveHubsList
            .map(
              (rh) =>
                `<a href="/deals/sector/${escapeHtml(rh.slug)}" class="btn btn-primary">${escapeHtml(rh.shortLabel)} &rarr;</a>`
            )
            .join('\n          ')}
        </div>
      </div>`
          : ''
      }
    </section>`
      : '';

  const isHubIndexable =
    typeof data.isIndexable === 'boolean'
      ? data.isIndexable
      : data.totalVerifiedItems >= MIN_INDEXABLE_HUB_OFFERS;
  const robotsMeta = isHubIndexable ? 'index, follow' : 'noindex, follow';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(pageTitle)}</title>
  <meta name="description" content="${escapeHtml(pageDesc)}">
  <meta name="robots" content="${robotsMeta}">
  <link rel="canonical" href="${escapeHtml(canonicalUrl)}">
  <link rel="alternate" type="application/rss+xml" title="${escapeHtml(siteName)} Comparisons &amp; Sector Hubs RSS" href="${escapeHtml(siteUrl)}/feeds/comparisons.xml">
  <meta property="og:title" content="${escapeHtml(pageTitle)}">
  <meta property="og:description" content="${escapeHtml(pageDesc)}">
  <meta property="og:type" content="website">
  <meta property="og:url" content="${escapeHtml(canonicalUrl)}">
  <meta property="og:site_name" content="${escapeHtml(siteName)}">
  <meta property="og:image" content="${escapeHtml(ogImageUrl)}">
  <meta property="og:image:type" content="image/svg+xml">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${escapeHtml(pageTitle)}">
  <meta name="twitter:description" content="${escapeHtml(pageDesc)}">
  <meta name="twitter:image" content="${escapeHtml(ogImageUrl)}">
  <script type="application/ld+json">${primaryCollectionJsonLd}</script>
  <script type="application/ld+json">${richSnippetJsonLd}</script>
  <style>
    :root {
      color-scheme: dark;
      --bg: #070b14;
      --surface: #0f172a;
      --card: #111827;
      --border: #1e293b;
      --text: #f8fafc;
      --muted: #94a3b8;
      --accent: #06b6d4;
      --accent-2: #10b981;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.6;
    }
    nav.top-nav {
      background: rgba(11, 17, 32, 0.95);
      border-bottom: 1px solid var(--border);
      padding: 0.75rem 1rem;
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 0.6rem;
      position: sticky;
      top: 0;
      z-index: 30;
    }
    .brand { font-weight: 800; color: #fff; text-decoration: none; font-size: 0.95rem; }
    .nav-links { display: flex; gap: 0.9rem; flex-wrap: wrap; }
    .nav-links a { color: var(--muted); text-decoration: none; font-size: 0.84rem; font-weight: 600; }
    .nav-links a:hover, .nav-links a.active { color: var(--accent); }
    .container { max-width: 1040px; margin: 0 auto; padding: 1.75rem 1rem 3rem; }
    .sector-strip { display: flex; flex-wrap: wrap; gap: 0.45rem; margin-bottom: 1.4rem; }
    .pill {
      display: inline-block;
      padding: 0.35rem 0.75rem;
      border-radius: 6px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: #cbd5e1;
      text-decoration: none;
      font-size: 0.8rem;
      font-weight: 600;
    }
    .pill:hover, .pill.active {
      border-color: var(--accent);
      color: #fff;
      background: rgba(6, 182, 212, 0.16);
    }
    .trend-banner {
      background: linear-gradient(135deg, rgba(6, 182, 212, 0.14), rgba(16, 185, 129, 0.1));
      border: 1px solid rgba(6, 182, 212, 0.35);
      border-radius: 12px;
      padding: 1.25rem 1.35rem;
      margin-bottom: 1.5rem;
    }
    .trend-badge {
      display: inline-block;
      font-size: 0.73rem;
      font-weight: 700;
      letter-spacing: 0.04em;
      text-transform: uppercase;
      color: #67e8f9;
      margin-bottom: 0.4rem;
    }
    .trend-banner h1 { font-size: 1.65rem; line-height: 1.25; margin-bottom: 0.45rem; color: #fff; }
    .trend-banner p { color: #cbd5e1; font-size: 0.94rem; }
    .disclosure-bar {
      font-size: 0.8rem;
      color: var(--muted);
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 0.65rem 0.9rem;
      margin-bottom: 1.5rem;
    }
    .disclosure-bar a { color: #38bdf8; text-decoration: none; }
    .section { margin-bottom: 1.85rem; }
    .section-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 0.5rem;
      margin-bottom: 0.9rem;
    }
    .section-head h2 { font-size: 1.2rem; color: #fff; }
    .disclosure-chip { font-size: 0.75rem; color: var(--muted); }
    .card-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
      gap: 0.95rem;
    }
    .offer-card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 1rem;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      gap: 0.75rem;
    }
    .meta-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 0.4rem;
      margin-bottom: 0.4rem;
    }
    .merchant-tag { font-size: 0.74rem; font-weight: 700; color: #38bdf8; text-transform: uppercase; }
    .badge-live {
      font-size: 0.7rem;
      font-weight: 700;
      color: #34d399;
      background: rgba(16, 185, 129, 0.14);
      border: 1px solid rgba(16, 185, 129, 0.3);
      padding: 0.12rem 0.45rem;
      border-radius: 4px;
    }
    .offer-card h3 { font-size: 1rem; line-height: 1.35; color: #fff; margin-bottom: 0.35rem; }
    .offer-card h3 a { color: #fff; text-decoration: none; }
    .card-desc { font-size: 0.84rem; color: var(--muted); }
    .price-row { display: flex; align-items: baseline; flex-wrap: wrap; gap: 0.45rem; margin-top: 0.45rem; }
    .price-now { font-size: 1.2rem; font-weight: 800; color: #fff; }
    .price-mrp { font-size: 0.82rem; color: var(--muted); text-decoration: line-through; }
    .discount-tag { font-size: 0.74rem; font-weight: 700; color: #34d399; }
    .price-note { font-size: 0.8rem; color: #cbd5e1; }
    .card-actions { display: flex; gap: 0.5rem; flex-wrap: wrap; padding-top: 0.55rem; border-top: 1px solid var(--border); }
    .btn {
      display: inline-block;
      padding: 0.52rem 0.85rem;
      border-radius: 7px;
      font-size: 0.82rem;
      font-weight: 700;
      text-decoration: none;
      cursor: pointer;
      border: none;
      text-align: center;
    }
    .btn-primary { background: #0284c7; color: #fff; flex: 1 1 auto; }
    .btn-primary:hover { background: #0369a1; }
    .btn-secondary { background: #1e293b; color: #e2e8f0; }
    .empty-card, .capture-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 1.25rem;
    }
    .empty-card h2, .capture-card h2 { font-size: 1.15rem; margin-bottom: 0.45rem; color: #fff; }
    .empty-card p, .capture-card p { font-size: 0.88rem; color: #cbd5e1; margin-bottom: 0.9rem; }
    .form-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
      gap: 0.75rem;
      margin-bottom: 0.8rem;
    }
    label { display: block; font-size: 0.78rem; font-weight: 600; color: #cbd5e1; margin-bottom: 0.25rem; }
    input[type="email"], input[type="number"], input[type="text"] {
      width: 100%;
      background: #090d16;
      border: 1px solid #334155;
      border-radius: 7px;
      padding: 0.58rem 0.75rem;
      color: #fff;
      font-size: 0.86rem;
    }
    .consent-row {
      display: flex;
      align-items: flex-start;
      gap: 0.5rem;
      font-size: 0.8rem;
      color: #cbd5e1;
      margin-bottom: 0.9rem;
      cursor: pointer;
    }
    .form-status { margin-top: 0.65rem; font-size: 0.84rem; min-height: 1.2rem; }
    .estimator-card {
      background: linear-gradient(180deg, rgba(15, 23, 42, 0.96), rgba(9, 13, 22, 0.98));
      border: 1px solid rgba(6, 182, 212, 0.35);
      border-radius: 14px;
      padding: 1.35rem;
    }
    .estimator-sub { font-size: 0.88rem; color: #cbd5e1; margin-top: 0.35rem; max-width: 760px; }
    .estimator-grid {
      display: grid;
      grid-template-columns: minmax(0, 1.5fr) minmax(0, 1fr);
      gap: 1.15rem;
      margin-top: 1rem;
    }
    @media (max-width: 780px) {
      .estimator-grid { grid-template-columns: 1fr; }
    }
    .estimator-inputs { display: flex; flex-direction: column; gap: 0.85rem; }
    .est-field-head { display: flex; justify-content: space-between; align-items: center; gap: 0.5rem; margin-bottom: 0.25rem; }
    .est-val { font-size: 0.82rem; font-weight: 700; color: #38bdf8; font-variant-numeric: tabular-nums; }
    .est-control-row { display: flex; align-items: center; gap: 0.65rem; }
    .est-control-row input[type="range"] { flex: 1; accent-color: #06b6d4; cursor: pointer; }
    .est-num-input { width: 112px !important; text-align: right; font-variant-numeric: tabular-nums; }
    .estimator-summary { display: flex; flex-direction: column; gap: 0.7rem; justify-content: center; }
    .est-kpi {
      background: #0b1120;
      border: 1px solid #1e293b;
      border-radius: 10px;
      padding: 0.85rem 1rem;
    }
    .est-kpi-accent { border-color: rgba(16, 185, 129, 0.4); background: rgba(16, 185, 129, 0.08); }
    .est-kpi-label { display: block; font-size: 0.75rem; color: #94a3b8; }
    .est-kpi-num { display: block; font-size: 1.35rem; font-weight: 800; color: #fff; margin-top: 0.15rem; font-variant-numeric: tabular-nums; }
    .est-kpi-accent .est-kpi-num { color: #34d399; }
    .est-kpi-note { display: block; font-size: 0.72rem; color: #cbd5e1; margin-top: 0.25rem; }
    .estimator-partners { margin-top: 1.15rem; }
    .estimator-partners-head { display: flex; justify-content: space-between; align-items: center; gap: 0.5rem; flex-wrap: wrap; margin-bottom: 0.65rem; }
    .estimator-partners-head h3 { font-size: 0.98rem; color: #fff; }
    .estimator-table-wrap { overflow-x: auto; border: 1px solid #1e293b; border-radius: 10px; }
    .estimator-table { width: 100%; border-collapse: collapse; font-size: 0.83rem; }
    .estimator-table th, .estimator-table td { padding: 0.65rem 0.75rem; text-align: left; border-bottom: 1px solid #1e293b; }
    .estimator-table th { background: #0b1120; color: #94a3b8; font-size: 0.74rem; text-transform: uppercase; letter-spacing: 0.04em; }
    .estimator-table tr:last-child td { border-bottom: none; }
    .muted-cell { color: #94a3b8; font-size: 0.78rem; }
    .estimator-empty {
      margin-top: 1rem;
      background: rgba(15, 23, 42, 0.85);
      border: 1px dashed #334155;
      border-radius: 10px;
      padding: 0.95rem 1rem;
      font-size: 0.85rem;
      color: #cbd5e1;
    }
    .estimator-caveat {
      margin-top: 0.9rem;
      font-size: 0.77rem;
      color: #94a3b8;
      border-top: 1px solid #1e293b;
      padding-top: 0.75rem;
    }
    footer {
      border-top: 1px solid var(--border);
      background: #0b1120;
      padding: 1.5rem 1rem;
      text-align: center;
      color: var(--muted);
      font-size: 0.82rem;
    }
    footer a { color: #38bdf8; text-decoration: none; }
  </style>
</head>
<body>
  <nav class="top-nav" aria-label="Primary Navigation">
    <a href="/" class="brand">${escapeHtml(siteName)}</a>
    <div class="nav-links">
      <a href="/">Home</a>
      <a href="/deals" class="active">Verified Deals</a>
      <a href="/tools/financial-radar">Financial Radar</a>
      <a href="/sitefix">SiteFix AI</a>
      <a href="/disclosure">Disclosure</a>
      <a href="/privacy">Privacy</a>
    </div>
  </nav>

  <main class="container">
    <div class="sector-strip" aria-label="Verified Deal Sectors">
      ${navSectorLinks}
    </div>

    <header class="trend-banner">
      <div class="trend-badge">${escapeHtml(banner.badge)} &bull; Updated ${escapeHtml(data.lastUpdatedDate)}</div>
      <h1>${escapeHtml(hub.title)}</h1>
      <p><strong>${escapeHtml(banner.headline)}:</strong> ${escapeHtml(banner.subtitle)}</p>
    </header>

    <div class="disclosure-bar">
      <strong>#Affiliate &bull; #Ad Disclosure:</strong> Outgoing partner links route through tracked <code>/go/</code> affiliate URLs and may earn a commission at zero extra cost to you. Prices and stock are shown only when verified in our database; never fabricated. <a href="/disclosure">Read full disclosure</a>.
    </div>

    ${(() => {
      const verdict =
        data.buyerVerdict ||
        buildDeterministicBuyerVerdict({
          slug: `sector:${hub.slug}`,
          title: hub.title,
          sectorLabel: hub.shortLabel,
          partnerNames: activeCampaigns.slice(0, 3).map((c) => c.name)
        });
      return `<section class="section" id="sector-buyer-verdict" aria-labelledby="sector-verdict-heading">
      <div class="estimator-card" style="border-color:rgba(16,185,129,0.35);">
        <div class="section-head" style="margin-bottom:0.5rem;">
          <h2 id="sector-verdict-heading">Who Should Buy vs. Who Should Skip (${escapeHtml(hub.shortLabel)})</h2>
          <span class="disclosure-chip">Verified D1 Facts Only &bull; ${escapeHtml(verdict.cached ? '7-Day Cached Verdict' : 'Instant Fact Verdict')}</span>
        </div>
        <p style="font-size:0.9rem;color:#d1fae5;margin-bottom:0.4rem;"><strong>Who Should Buy:</strong> ${escapeHtml(verdict.buyIf)}</p>
        <p style="font-size:0.9rem;color:#fde68a;"><strong>Who Should Skip:</strong> ${escapeHtml(verdict.skipIf)}</p>
      </div>
    </section>`;
    })()}

    ${savingsEstimatorHtml}
    ${comparisonsSectionHtml}
    ${dealsSectionHtml}
    ${partnerOffersSectionHtml}
    ${campaignsSectionHtml}
    ${merchantFactsSectionHtml}
    ${youtubeReviewsSectionHtml}
    ${emptyStateHtml}

    <section class="section" id="related-hubs-and-tools" aria-labelledby="related-hubs-heading">
      <div class="section-head">
        <h2 id="related-hubs-heading">Related Sector Hubs &amp; Free Interactive Tools</h2>
        <span class="disclosure-chip">Crawlable Internal Guides &amp; Zero-Login Utilities</span>
      </div>
      <div class="card-grid">
        ${(() => {
          const contextualBridges: Record<string, Array<{ href: string; tag: string; title: string; desc: string }>> = {
            'entertainment-cards': [
              { href: '/c/hdfc-swiggy-calculator', tag: 'Spend Calculator', title: 'HDFC Swiggy Cashback & Fee Breakeven Calculator', desc: 'Model monthly dining & quick-commerce spend against annual fee waiver thresholds.' },
              { href: '/c/hdfc-swiggy-vs-axis', tag: 'Side-by-Side', title: 'HDFC Swiggy vs Axis Credit Card Comparison', desc: 'Compare partner terms and fee breakeven math side by side.' },
              { href: '/c/idfc-vs-hdfc', tag: 'Card Math', title: 'IDFC FIRST vs HDFC Bank Card Calculator', desc: 'Estimate net annual reward value with user-adjustable rates.' },
              { href: '/deals/sector/travel', tag: 'Related Hub', title: 'Travel & Flight Bookings Savings Hub', desc: 'Model annual flight and hotel spend alongside active verified Indian travel partners.' },
              { href: '/deals/sector/laptops', tag: 'Laptops Hub', title: 'Laptops & Electronics Savings Hub', desc: 'Combine instant bank card discounts with live verified laptop retailers.' }
            ],
            'finance-cards': [
              { href: '/c/hdfc-swiggy-calculator', tag: 'Spend Calculator', title: 'HDFC Swiggy Cashback & Fee Breakeven Calculator', desc: 'Model monthly dining & quick-commerce spend against annual fee waiver thresholds.' },
              { href: '/c/hdfc-swiggy-vs-axis', tag: 'Side-by-Side', title: 'HDFC Swiggy vs Axis Credit Card Comparison', desc: 'Compare partner terms and fee breakeven math side by side.' },
              { href: '/c/idfc-vs-hdfc', tag: 'Card Math', title: 'IDFC FIRST vs HDFC Bank Card Calculator', desc: 'Estimate net annual reward value with user-adjustable rates.' },
              { href: '/deals/sector/travel', tag: 'Related Hub', title: 'Travel & Flight Bookings Savings Hub', desc: 'Explore verified airline & hotel partner offers.' }
            ],
            travel: [
              { href: '/c/makemytrip-vs-easemytrip', tag: 'Travel Calculator', title: 'MakeMyTrip vs EaseMyTrip Booking Comparison', desc: 'Estimate annual flight and hotel savings across verified Indian travel partners.' },
              { href: '/c/air-india-vs-mmt', tag: 'Flight Comparison', title: 'Air India vs MakeMyTrip Savings Calculator', desc: 'Compare airline direct vs OTA booking value with live tracked partner links.' },
              { href: '/deals/sector/finance-cards', tag: 'Cards Hub', title: 'Credit Cards, Finance & Dining Hub', desc: 'Pair travel bookings with active verified travel & dining credit cards.' },
              { href: '/deals/sector/home-furniture', tag: 'Home Hub', title: 'Home & Appliances Verified Hub', desc: 'Explore verified Indian home and furniture partners.' }
            ],
            'home-furniture': [
              { href: '/c/hdfc-swiggy-calculator', tag: 'Spend Calculator', title: 'Card Cashback & Home Purchase Calculator', desc: 'Model monthly household and online card spend before checking out.' },
              { href: '/deals/sector/electronics', tag: 'Electronics Hub', title: 'Electronics & Appliances Verified Hub', desc: 'Compare verified home appliance and electronics partners in India.' },
              { href: '/deals/sector/laptops', tag: 'Laptops Hub', title: 'Laptops & Computers Savings Hub', desc: 'Browse verified Indian laptop retailers and net price calculators.' },
              { href: '/deals/sector/fashion', tag: 'Fashion Hub', title: 'Fashion & Footwear Deals Hub', desc: 'Explore verified Indian footwear and apparel offers.' }
            ],
            electronics: [
              { href: '/c/best-laptops-india', tag: 'Laptop Guide', title: 'Best Laptops in India (2026) Calculator', desc: 'Model laptop price + RAM/SSD upgrade + bank instant discount before buying.' },
              { href: '/c/laptops-under-50000', tag: 'Budget Guide', title: 'Laptops Under ₹50,000 Buyer Guide', desc: 'Compare verified electronics partners and EMI/bank-offer savings under ₹50k.' },
              { href: '/c/hdfc-swiggy-calculator', tag: 'Spend Calculator', title: 'Card Cashback & Electronics Purchase Calculator', desc: 'Calculate net card savings on big-ticket gadget purchases before buying.' },
              { href: '/deals/sector/home-furniture', tag: 'Related Hub', title: 'Home & Kitchen Deals Hub', desc: 'Browse verified Indian home and appliance offers.' }
            ],
            laptops: [
              { href: '/c/best-laptops-india', tag: 'Laptop Guide', title: 'Best Laptops in India (2026) Calculator', desc: 'Model net laptop purchase cost across verified Indian retailers.' },
              { href: '/c/laptops-under-50000', tag: 'Budget Guide', title: 'Laptops Under ₹50,000 India Guide', desc: 'Sub-₹50k budget breakdown, upgrade checklist, and bank instant discount math.' },
              { href: '/deals/sector/electronics', tag: 'Electronics Hub', title: 'All Electronics & Audio Partners', desc: 'Browse headphones, smartwatches, and appliance partners.' },
              { href: '/deals/sector/finance-cards', tag: 'Card Discounts', title: 'Credit Cards for Instant Bank Discounts', desc: 'Compare active Axis, HDFC, SBI & IDFC card partners.' }
            ],
            fashion: [
              { href: '/c/hdfc-swiggy-calculator', tag: 'Spend Calculator', title: 'Everyday Fashion & Card Cashback Calculator', desc: 'Estimate annual rewards on everyday shopping & apparel spend.' },
              { href: '/deals/sector/home-furniture', tag: 'Home Hub', title: 'Home & Living Deals Hub', desc: 'Explore verified mattress, home, and appliance deals.' },
              { href: '/deals/sector/electronics', tag: 'Electronics Hub', title: 'Electronics & Audio Deals Hub', desc: 'Browse verified audio, wearables, and laptop retailers.' }
            ],
            gifting: [
              { href: '/c/hdfc-swiggy-calculator', tag: 'Spend Calculator', title: 'Gift & Shopping Card Cashback Calculator', desc: 'Model annual rewards on gifting and online purchases.' },
              { href: '/deals/sector/fashion', tag: 'Fashion Hub', title: 'Fashion & Accessories Deals Hub', desc: 'Explore verified bags, watches, and footwear partners.' },
              { href: '/deals/sector/home-furniture', tag: 'Home Hub', title: 'Home & Living Verified Hub', desc: 'Discover verified home and appliance offers.' }
            ],
            'saas-tools': [
              { href: '/sitefix', tag: 'Developer Tool', title: 'SiteFix AI Technical SEO & Link Scanner', desc: 'Audit Open Graph, WhatsApp link previews, JSON-LD, and robots.txt before deploy.' },
              { href: '/deals/sector/laptops', tag: 'Hardware Hub', title: 'Developer Laptops & Workstations Hub', desc: 'Verified Indian electronics stores and laptop savings math.' },
              { href: '/tools/whatsapp-link-preview-checker', tag: 'Free Tool', title: 'WhatsApp Link Preview Checker', desc: 'Verify OG title, description, and preview image tags with zero login.' },
              { href: '/tools/open-graph-checker', tag: 'Free Tool', title: 'Open Graph Meta Tag Checker', desc: 'Validate social card tags for web apps and landing pages.' },
              { href: '/tools/json-ld-tester', tag: 'Free Tool', title: 'JSON-LD Structured Data Tester', desc: 'Inspect Schema.org JSON-LD blocks on any live URL.' },
              { href: '/tools/site-audit', tag: 'Free Tool', title: 'Robots & Sitemap Validator', desc: 'Catch accidental noindex headers and robots.txt crawl blocks.' }
            ]
          };
          const defaultBridges: Array<{ href: string; tag: string; title: string; desc: string }> = [
            { href: '/c/hdfc-swiggy-calculator', tag: 'Spend Calculator', title: 'HDFC Swiggy Card Cashback Calculator', desc: 'Model monthly dining & online spend to estimate annual fee breakeven.' },
            { href: '/c/makemytrip-vs-easemytrip', tag: 'Travel Calculator', title: 'MakeMyTrip vs EaseMyTrip Comparison', desc: 'Estimate annual domestic flight and hotel booking savings.' },
            { href: '/tools/financial-radar', tag: 'Free Calculator', title: 'India Financial & Yield Radar', desc: 'Explore public AMFI NAV & G-Sec educational yield analytics.' },
            { href: '/sitefix', tag: 'Free Scanner', title: 'SiteFix AI Website Scanner', desc: 'Run instant WhatsApp preview, Open Graph, JSON-LD, and sitemap checks.' },
            { href: '/tools/whatsapp-link-preview-checker', tag: 'Free Tool', title: 'WhatsApp Link Preview Checker', desc: 'Test how any URL renders in WhatsApp link previews.' },
            { href: '/tools/open-graph-checker', tag: 'Free Tool', title: 'Open Graph Tag Checker', desc: 'Inspect Open Graph metadata and social image dimensions.' },
            { href: '/tools/json-ld-tester', tag: 'Free Tool', title: 'JSON-LD Schema Tester', desc: 'Validate Schema.org structured data markup live.' },
            { href: '/tools/site-audit', tag: 'Free Tool', title: 'Robots & Sitemap Validator', desc: 'Verify robots.txt directives and XML sitemap indexability.' }
          ];
          const selected = [...(contextualBridges[hub.slug] || []), ...defaultBridges];
          const seenHref = new Set<string>();
          return selected
            .filter((b) => {
              if (seenHref.has(b.href)) return false;
              seenHref.add(b.href);
              return true;
            })
            .slice(0, 6)
            .map(
              (b) => `<article class="offer-card">
          <div>
            <div class="meta-row">
              <span class="merchant-tag">${escapeHtml(b.tag)}</span>
            </div>
            <h3><a href="${escapeHtml(b.href)}">${escapeHtml(b.title)}</a></h3>
            <p class="card-desc">${escapeHtml(b.desc)}</p>
          </div>
          <div class="card-actions">
            <a href="${escapeHtml(b.href)}" class="btn btn-secondary">Open Tool / Hub &rarr;</a>
          </div>
        </article>`
            )
            .join('');
        })()}
      </div>
    </section>

    <section class="capture-card" id="sector-preference-capture" aria-labelledby="capture-heading">
      <h2 id="capture-heading">Get Verified ${escapeHtml(hub.shortLabel)} Price-Drop Alerts</h2>
      <p>
        Tell us your budget for <strong>${escapeHtml(hub.shortLabel)}</strong>. We send double-opt-in alerts only when verified partners drop prices or activate seasonal offers—1-click unsubscribe anytime.
      </p>
      <form id="sectorWatchlistForm" action="/api/v1/public/watchlists/subscribe" method="POST">
        <input type="hidden" name="category" id="pref-category" value="${escapeHtml(hub.watchlistCategory)}">
        <input type="hidden" name="sectorSlug" id="pref-sector-slug" value="${escapeHtml(hub.slug)}">
        <input type="hidden" name="utm_source" id="pref-utm-source" value="${escapeHtml(safeUtmSource)}">
        <input type="hidden" name="utm_medium" id="pref-utm-medium" value="${escapeHtml(safeUtmMedium)}">
        <input type="hidden" name="utm_campaign" id="pref-utm-campaign" value="${escapeHtml(safeUtmCampaign)}">
        <div class="form-grid">
          <div>
            <label for="pref-email">Email Address *</label>
            <input id="pref-email" name="email" type="email" required placeholder="you@example.com">
          </div>
          <div>
            <label for="pref-budget">Max Budget (₹ INR, optional)</label>
            <input id="pref-budget" name="maxBudgetINR" type="number" min="100" max="500000" placeholder="e.g. ${hub.defaultBudgetPlaceholderINR}">
          </div>
          <div>
            <label for="pref-concern">Specific Need / Brand (optional)</label>
            <input id="pref-concern" name="concern" type="text" maxlength="120" placeholder="e.g. ${escapeHtml(banner.headline.slice(0, 48))}">
          </div>
        </div>
        <label class="consent-row">
          <input id="pref-consent" name="consentAccepted" type="checkbox" required>
          <span>I consent to double-opt-in ${escapeHtml(hub.shortLabel)} deal alerts and understand I can unsubscribe in 1 click anytime (<a href="/privacy" style="color:#38bdf8;">Privacy Policy</a>).</span>
        </label>
        <button type="submit" id="pref-submit" class="btn btn-primary">Subscribe to ${escapeHtml(hub.shortLabel)} Alerts</button>
        <div id="pref-status" class="form-status" role="status" aria-live="polite"></div>
      </form>
    </section>
  </main>

  <footer>
    <p>&copy; ${new Date().getFullYear()} ${escapeHtml(siteName)} &bull; #Affiliate Disclosure: Qualifying partner links may earn a commission.</p>
    <p style="margin-top:0.5rem;">
      <a href="/">Home</a> &bull;
      <a href="/deals">All Verified Deals</a> &bull;
      <a href="/tools/financial-radar">Financial Radar</a> &bull;
      <a href="/sitefix">SiteFix AI</a> &bull;
      <a href="/sitemap.xml">Sitemap</a> &bull;
      <a href="/disclosure">Disclosure</a> &bull;
      <a href="/privacy">Privacy</a>
    </p>
  </footer>

  <script>
    (function () {
      var params = new URLSearchParams(window.location.search);
      var setIfPresent = function (key, id) {
        var val = params.get(key);
        var el = document.getElementById(id);
        if (val && el && !el.value) el.value = val.slice(0, 64);
      };
      setIfPresent('utm_source', 'pref-utm-source');
      setIfPresent('utm_medium', 'pref-utm-medium');
      setIfPresent('utm_campaign', 'pref-utm-campaign');

      ${
        isEstimatorSector && data.activeCampaigns.length > 0
          ? `// Interactive Monthly Spend Savings Estimator (zero-login client-side math + UTM preservation)
      var estSection = document.getElementById('monthly-spend-savings-estimator');
      if (estSection) {
        var fmtINR = function (n) {
          return '₹' + Math.max(0, Math.round(Number(n) || 0)).toLocaleString('en-IN');
        };
        var bucketIds = ['est-b1', 'est-b2', 'est-b3'];
        var rateInput = document.getElementById('est-rate');
        var rateRange = document.getElementById('est-rate-range');
        var rateValEl = document.getElementById('est-rate-val');
        var monthlyOut = document.getElementById('est-monthly-total');
        var annualOut = document.getElementById('est-annual-total');
        var savingsOut = document.getElementById('est-annual-savings');

        var prefBudgetEl = document.getElementById('pref-budget');
        var prefConcernEl = document.getElementById('pref-concern');
        var userEditedBudget = false;
        var userEditedConcern = false;
        if (prefBudgetEl) {
          prefBudgetEl.addEventListener('input', function () { userEditedBudget = true; });
        }
        if (prefConcernEl) {
          prefConcernEl.addEventListener('input', function () { userEditedConcern = true; });
        }

        var syncEstimateToOptIn = function (force) {
          var monthly = 0;
          for (var i = 0; i < bucketIds.length; i++) {
            var numEl = document.getElementById(bucketIds[i]);
            monthly += numEl ? Math.max(0, Number(numEl.value) || 0) : 0;
          }
          var rate = rateInput ? Math.max(0, Math.min(15, Number(rateInput.value) || 0)) : 2;
          if (prefBudgetEl && monthly > 0 && (force || !userEditedBudget)) {
            prefBudgetEl.value = String(Math.min(500000, Math.round(monthly)));
          }
          if (prefConcernEl && monthly > 0 && (force || !userEditedConcern)) {
            prefConcernEl.value = ('Monthly spend ' + fmtINR(monthly) + ' @ ' + rate.toFixed(1) + '% (${escapeHtml(hub.shortLabel)})').slice(0, 120);
          }
        };

        var calcTracked = false;
        var clampEst = function (raw, min, max, fallback) {
          var n = Number(raw);
          if (!Number.isFinite(n)) return fallback;
          return Math.max(min, Math.min(max, n));
        };
        var paramKeys = ['s1', 's2', 's3'];
        for (var h = 0; h < bucketIds.length; h++) {
          var pKey = paramKeys[h];
          if (params.has(pKey)) {
            var hNumEl = document.getElementById(bucketIds[h]);
            var hRangeEl = document.getElementById(bucketIds[h] + '-range');
            if (hNumEl) {
              var clamped = clampEst(params.get(pKey), 0, Number(hNumEl.max || 500000), Number(hNumEl.value || 0));
              hNumEl.value = String(Math.round(clamped));
              if (hRangeEl) hRangeEl.value = String(Math.min(Number(hRangeEl.max || 100000), Math.round(clamped)));
            }
          }
        }
        if (params.has('rate') && rateInput) {
          var clampedRate = clampEst(params.get('rate'), 0.5, 15, Number(rateInput.value || 2));
          rateInput.value = String(clampedRate);
          if (rateRange) rateRange.value = String(Math.min(10, Math.max(0.5, clampedRate)));
        }

        var buildEstShareUrl = function () {
          var u = new URL(window.location.href);
          for (var bi = 0; bi < bucketIds.length; bi++) {
            var bEl = document.getElementById(bucketIds[bi]);
            if (bEl) u.searchParams.set(paramKeys[bi], String(Math.max(0, Math.round(Number(bEl.value) || 0))));
          }
          if (rateInput) u.searchParams.set('rate', String(Math.max(0.5, Math.min(15, Number(rateInput.value) || 2)).toFixed(1)));
          return u.toString();
        };

        var syncEstUrl = function () {
          try {
            if (window.history && window.history.replaceState) {
              var nextU = new URL(buildEstShareUrl());
              window.history.replaceState(null, '', nextU.pathname + nextU.search + nextU.hash);
            }
          } catch {}
        };

        var trackEstUse = function () {
          if (calcTracked) return;
          calcTracked = true;
          try {
            fetch('/api/v1/public/funnel-event', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              keepalive: true,
              body: JSON.stringify({
                pagePath: '/deals/sector/${escapeHtml(hub.slug)}',
                eventType: 'CALCULATOR_USE'
              })
            }).catch(function () {});
          } catch {}
        };

        var recalcEstimator = function (fromUser) {
          var monthly = 0;
          for (var i = 0; i < bucketIds.length; i++) {
            var numEl = document.getElementById(bucketIds[i]);
            var valEl = document.getElementById(bucketIds[i] + '-val');
            var v = numEl ? Math.max(0, Number(numEl.value) || 0) : 0;
            monthly += v;
            if (valEl) valEl.textContent = fmtINR(v);
          }
          var rate = rateInput ? Math.max(0, Math.min(15, Number(rateInput.value) || 0)) : 2;
          if (rateValEl) rateValEl.textContent = rate.toFixed(1) + '%';
          var annual = monthly * 12;
          var scenario = Math.round(annual * (rate / 100));
          if (monthlyOut) monthlyOut.textContent = fmtINR(monthly);
          if (annualOut) annualOut.textContent = fmtINR(annual);
          if (savingsOut) savingsOut.textContent = fmtINR(scenario);
          syncEstimateToOptIn(false);
          if (fromUser) {
            syncEstUrl();
            trackEstUse();
          }
        };

        for (var j = 0; j < bucketIds.length; j++) {
          (function (id) {
            var numEl = document.getElementById(id);
            var rangeEl = document.getElementById(id + '-range');
            if (rangeEl && numEl) {
              rangeEl.addEventListener('input', function () {
                numEl.value = rangeEl.value;
                recalcEstimator(true);
              });
              numEl.addEventListener('input', function () {
                rangeEl.value = String(Math.min(Number(rangeEl.max || 100000), Math.max(0, Number(numEl.value) || 0)));
                recalcEstimator(true);
              });
            }
          })(bucketIds[j]);
        }

        if (rateRange && rateInput) {
          rateRange.addEventListener('input', function () {
            rateInput.value = rateRange.value;
            recalcEstimator(true);
          });
          rateInput.addEventListener('input', function () {
            rateRange.value = String(Math.min(10, Math.max(0.5, Number(rateInput.value) || 0.5)));
            recalcEstimator(true);
          });
        }
        recalcEstimator(false);

        var copyShareBtn = document.getElementById('est-copy-share-btn');
        var copyShareStatus = document.getElementById('est-copy-status');
        if (copyShareBtn) {
          copyShareBtn.addEventListener('click', async function () {
            syncEstUrl();
            trackEstUse();
            var shareUrl = buildEstShareUrl();
            try {
              if (navigator.clipboard && navigator.clipboard.writeText) {
                await navigator.clipboard.writeText(shareUrl);
                if (copyShareStatus) {
                  copyShareStatus.style.color = '#34d399';
                  copyShareStatus.textContent = 'Shareable calculation link copied!';
                }
              } else if (copyShareStatus) {
                copyShareStatus.style.color = '#67e8f9';
                copyShareStatus.textContent = 'Share URL updated in address bar: ' + shareUrl;
              }
            } catch {
              if (copyShareStatus) {
                copyShareStatus.style.color = '#67e8f9';
                copyShareStatus.textContent = 'URL synced in address bar — copy to share.';
              }
            }
          });
        }

        var saveAlertBtn = document.getElementById('est-save-alert-btn');
        if (saveAlertBtn) {
          saveAlertBtn.addEventListener('click', function () {
            syncEstimateToOptIn(true);
            var captureSec = document.getElementById('sector-preference-capture');
            if (captureSec && captureSec.scrollIntoView) {
              captureSec.scrollIntoView({ behavior: 'smooth', block: 'start' });
            }
            var emailEl = document.getElementById('pref-email');
            if (emailEl && emailEl.focus) emailEl.focus();
          });
        }

        // Preserve visitor UTM parameters on every /go/campaign/:id estimator CTA
        var liveUtmSource = params.get('utm_source');
        var liveUtmMedium = params.get('utm_medium');
        var liveUtmCampaign = params.get('utm_campaign');
        if (liveUtmSource || liveUtmMedium || liveUtmCampaign) {
          var ctaLinks = estSection.querySelectorAll('a.estimator-cta');
          for (var k = 0; k < ctaLinks.length; k++) {
            try {
              var u = new URL(ctaLinks[k].getAttribute('href') || '', window.location.origin);
              if (liveUtmSource) u.searchParams.set('utm_source', liveUtmSource.slice(0, 64));
              if (liveUtmMedium) u.searchParams.set('utm_medium', liveUtmMedium.slice(0, 64));
              if (liveUtmCampaign) u.searchParams.set('utm_campaign', liveUtmCampaign.slice(0, 64));
              ctaLinks[k].setAttribute('href', u.pathname + u.search);
            } catch {}
          }
        }
      }`
          : ''
      }

      var form = document.getElementById('sectorWatchlistForm');
      var statusEl = document.getElementById('pref-status');
      var submitBtn = document.getElementById('pref-submit');
      if (!form) return;

      form.addEventListener('submit', async function (ev) {
        ev.preventDefault();
        var consent = document.getElementById('pref-consent');
        if (!consent || !consent.checked) {
          statusEl.style.color = '#fbbf24';
          statusEl.textContent = 'Please check the consent box to subscribe.';
          return;
        }
        submitBtn.disabled = true;
        statusEl.style.color = '#94a3b8';
        statusEl.textContent = 'Saving your preference...';
        try {
          var payload = {
            email: (document.getElementById('pref-email').value || '').trim(),
            category: document.getElementById('pref-category').value || '${escapeHtml(hub.watchlistCategory)}',
            sectorSlug: document.getElementById('pref-sector-slug').value || '${escapeHtml(hub.slug)}',
            concern: (document.getElementById('pref-concern').value || '').trim() || undefined,
            maxBudgetINR: document.getElementById('pref-budget').value ? Number(document.getElementById('pref-budget').value) : undefined,
            consentAccepted: true,
            utm_source: document.getElementById('pref-utm-source').value || undefined,
            utm_medium: document.getElementById('pref-utm-medium').value || undefined,
            utm_campaign: document.getElementById('pref-utm-campaign').value || undefined
          };
          var res = await fetch('/api/v1/public/watchlists/subscribe', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
          });
          var json = await res.json().catch(function () { return {}; });
          if (res.ok && json.success) {
            statusEl.style.color = '#34d399';
            statusEl.textContent = json.confirmationEmailSent
              ? 'Subscribed! Check your inbox to confirm your double-opt-in alerts.'
              : 'Preference saved! Your verified alert request is recorded.';
            form.reset();
          } else {
            statusEl.style.color = '#f87171';
            statusEl.textContent = json.error || 'Unable to save subscription right now. Please try again.';
          }
        } catch (err) {
          statusEl.style.color = '#f87171';
          statusEl.textContent = 'Network error. Please retry in a moment.';
        } finally {
          submitBtn.disabled = false;
        }
      });
    })();
  </script>
</body>
</html>`;
}
