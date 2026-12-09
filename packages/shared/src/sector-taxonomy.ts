/**
 * Multi-Sector Commercial Taxonomy & Campaign Normalizer
 *
 * Solves the Cuelinks `category = "General"` blind spot by deterministically mapping
 * verified active merchant domains/names into structured Indian commercial sectors,
 * ranking by verified payout potential, and strictly excluding health/skincare/supplement
 * merchants governed by `lrn_block_health_skincare_supplements`.
 */

import { isProhibitedHealthSkincareSupplementDeal } from './deal-eligibility.js';

export type TrendSectorCode =
  | 'TRAVEL_FLIGHTS'
  | 'ELECTRONICS_APPLIANCES'
  | 'HOME_FURNITURE'
  | 'GIFTING_CELEBRATIONS'
  | 'FASHION_FOOTWEAR'
  | 'BABY_KIDS'
  | 'CREATOR_SAAS_HOSTING'
  | 'ENTERTAINMENT_DINING_CARDS'
  | 'QUICK_COMMERCE_FOOD';

export type EvergreenSectorHubSlug =
  | 'travel'
  | 'electronics'
  | 'home-furniture'
  | 'gifting'
  | 'fashion'
  | 'saas-tools'
  | 'entertainment-cards';

export interface EvergreenSectorHubDefinition {
  slug: EvergreenSectorHubSlug;
  sectorCode: TrendSectorCode;
  additionalSectorCodes?: readonly TrendSectorCode[];
  title: string;
  shortLabel: string;
  description: string;
  defaultBudgetPlaceholderINR: number;
  watchlistCategory: string;
}

export const EVERGREEN_SECTOR_HUBS: readonly EvergreenSectorHubDefinition[] = [
  {
    slug: 'travel',
    sectorCode: 'TRAVEL_FLIGHTS',
    title: 'Verified Travel & Flight Partner Offers in India',
    shortLabel: 'Travel & Flights',
    description:
      'Active verified airline, hotel, and travel booking partners in India with tracked affiliate links and zero fabricated discounts.',
    defaultBudgetPlaceholderINR: 15000,
    watchlistCategory: 'travel'
  },
  {
    slug: 'electronics',
    sectorCode: 'ELECTRONICS_APPLIANCES',
    title: 'Verified Electronics & Appliances Deals in India',
    shortLabel: 'Electronics & Appliances',
    description:
      'Live verified electronics, audio, smartwatches, and seasonal home appliance offers from authorized Indian retail partners.',
    defaultBudgetPlaceholderINR: 25000,
    watchlistCategory: 'electronics'
  },
  {
    slug: 'home-furniture',
    sectorCode: 'HOME_FURNITURE',
    title: 'Verified Home, Mattress & Furniture Offers in India',
    shortLabel: 'Home & Furniture',
    description:
      'Verified Indian home furniture, sleep, and home-upgrade partners with live tracked links and transparent disclosures.',
    defaultBudgetPlaceholderINR: 20000,
    watchlistCategory: 'home-furniture'
  },
  {
    slug: 'gifting',
    sectorCode: 'GIFTING_CELEBRATIONS',
    title: 'Verified Gifting, Jewellery & Celebration Offers in India',
    shortLabel: 'Gifting & Celebrations',
    description:
      'Verified Indian gifting, flowers, accessories, and festive celebration partner stores tracked live.',
    defaultBudgetPlaceholderINR: 3000,
    watchlistCategory: 'gifting'
  },
  {
    slug: 'fashion',
    sectorCode: 'FASHION_FOOTWEAR',
    additionalSectorCodes: ['BABY_KIDS'],
    title: 'Verified Fashion, Footwear & Family Apparel Deals in India',
    shortLabel: 'Fashion & Footwear',
    description:
      'Active verified Indian apparel, ethnicwear, formalwear, footwear, and family fashion partners with tracked links.',
    defaultBudgetPlaceholderINR: 4000,
    watchlistCategory: 'fashion'
  },
  {
    slug: 'saas-tools',
    sectorCode: 'CREATOR_SAAS_HOSTING',
    title: 'Verified Creator, SaaS & Web Hosting Offers',
    shortLabel: 'Creator SaaS & Hosting',
    description:
      'Verified web hosting, video editing, and online course platform offers for Indian creators, agencies, and startups.',
    defaultBudgetPlaceholderINR: 10000,
    watchlistCategory: 'saas-tools'
  },
  {
    slug: 'entertainment-cards',
    sectorCode: 'ENTERTAINMENT_DINING_CARDS',
    additionalSectorCodes: ['QUICK_COMMERCE_FOOD'],
    title: 'Verified Credit Cards, Dining & Quick-Commerce Offers in India',
    shortLabel: 'Cards, Dining & Quick-Commerce',
    description:
      'Live verified Indian credit card, dining, entertainment, and quick-commerce grocery partner offers tracked directly via official links.',
    defaultBudgetPlaceholderINR: 5000,
    watchlistCategory: 'entertainment-cards'
  }
];

export const EVERGREEN_SECTOR_HUB_SLUGS: readonly EvergreenSectorHubSlug[] = EVERGREEN_SECTOR_HUBS.map(
  (h) => h.slug
);

export function getSectorHubBySlug(slug: string): EvergreenSectorHubDefinition | null {
  const clean = String(slug || '').trim().toLowerCase();
  return EVERGREEN_SECTOR_HUBS.find((h) => h.slug === clean) ?? null;
}

export function getSectorHubByCode(code: TrendSectorCode): EvergreenSectorHubDefinition | null {
  return (
    EVERGREEN_SECTOR_HUBS.find(
      (h) => h.sectorCode === code || (h.additionalSectorCodes && h.additionalSectorCodes.includes(code))
    ) ?? null
  );
}

export interface CampaignLike {
  campaign_id?: string | number | null;
  campaignId?: string | number | null;
  name?: string | null;
  merchant_domain?: string | null;
  merchantDomain?: string | null;
  merchant?: string | null;
  brand?: string | null;
  title?: string | null;
  status?: string | null;
  payout_model?: string | null;
  payoutModel?: string | null;
  payout_rate?: string | number | null;
  payoutRate?: string | number | null;
  cookie_days?: number | null;
  cookieDays?: number | null;
  category?: string | null;
  subCategory?: string | null;
  description?: string | null;
  url?: string | null;
  productUrl?: string | null;
  product_url?: string | null;
  sourceDomain?: string | null;
  destination_url?: string | null;
  affiliate_url?: string | null;
  updated_at?: string | null;
  updatedAt?: string | null;
}

export interface NormalizedCampaignResult {
  sectors: TrendSectorCode[];
  primarySector: TrendSectorCode | null;
  excluded: boolean;
  exclusionReason?: string;
  normalizedDomain: string;
}

export interface RankedSectorCampaign<T extends CampaignLike = CampaignLike> {
  campaign: T;
  sectors: TrendSectorCode[];
  primarySector: TrendSectorCode;
  normalizedDomain: string;
  payoutScore: number;
  parsedPayoutNumber: number | null;
  payoutModel: string;
}

/**
 * Strictly excluded Health & Beauty / skincare / supplements / medical merchants
 * governed by lrn_block_health_skincare_supplements.
 */
const EXCLUDED_HEALTH_SKINCARE_DOMAINS: readonly string[] = [
  'swissbeauty.in',
  'ustraa.com',
  'themancompany.com',
  'wellbeingnutrition.com',
  'zanducare.com',
  'dotandkey.com',
  'plumgoodness.com',
  'hyugalife.com',
  'hkvitals.com',
  'gharsoaps.shop',
  'gharsoaps.com',
  'medibuddy.in',
  '1mg.com',
  'pharmeasy.in',
  'netmeds.com',
  'nykaa.com',
  'mamaearth.in',
  'minimalist.in',
  'beminimalist.co',
  'dermaco.com',
  'thedermaco.com',
  'healthkart.com'
];

const EXCLUDED_HEALTH_SKINCARE_NAME_REGEX =
  /\b(?:swiss\s*beauty|ustraa|the\s*man\s*company|wellbeing\s*nutrition|zandu\s*care|dot\s*&\s*key|dot\s*and\s*key|plum\s*goodness|hyugalife|hkvitals|hk\s*vitals|ghar\s*soaps?|medibuddy|pharmeasy|netmeds|healthkart)\b/i;

export function normalizeMerchantDomain(rawDomainOrUrl?: string | null): string {
  const raw = String(rawDomainOrUrl || '').trim().toLowerCase();
  if (!raw) return '';
  let host = raw;
  if (host.includes('://')) {
    try {
      host = new URL(host).hostname.toLowerCase();
    } catch {
      host = raw.replace(/^https?:\/\//i, '').split(/[/?#]/)[0] || '';
    }
  } else {
    host = host.split(/[/?#]/)[0] || '';
  }
  return host.replace(/^www\./, '').trim();
}

export function isExcludedHealthSkincareMerchant(input: CampaignLike | Record<string, unknown>): boolean {
  if (!input || typeof input !== 'object') return false;
  const rec = input as CampaignLike;
  const domain = normalizeMerchantDomain(
    rec.merchant_domain ||
      rec.merchantDomain ||
      rec.sourceDomain ||
      rec.productUrl ||
      rec.product_url ||
      rec.destination_url ||
      rec.url
  );
  if (domain) {
    for (const blocked of EXCLUDED_HEALTH_SKINCARE_DOMAINS) {
      if (domain === blocked || domain.endsWith(`.${blocked}`)) {
        return true;
      }
    }
  }

  const combinedText = [rec.name, rec.merchant, rec.brand, rec.title, rec.category, rec.subCategory]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .join(' ');
  if (combinedText && EXCLUDED_HEALTH_SKINCARE_NAME_REGEX.test(combinedText)) {
    return true;
  }

  return isProhibitedHealthSkincareSupplementDeal(input as Record<string, unknown>);
}

interface SectorMatchRule {
  sector: TrendSectorCode;
  domains: readonly string[];
  nameRegex: RegExp;
}

const SECTOR_MATCH_RULES: readonly SectorMatchRule[] = [
  {
    sector: 'TRAVEL_FLIGHTS',
    domains: [
      'airindia.com',
      'makemytrip.com',
      'goibibo.com',
      'easemytrip.com',
      'booking.com',
      'agoda.com',
      'cleartrip.com',
      'ixigo.com',
      'yatra.com',
      'akasaair.com',
      'goindigo.in',
      'redbus.in',
      'abhibus.com'
    ],
    nameRegex: /\b(?:air\s*india|makemytrip|make\s*my\s*trip|goibibo|easemytrip|ease\s*my\s*trip|booking\.com|agoda|cleartrip|ixigo|yatra|indigo\s*air|akasa\s*air|redbus|flight\s*booking|hotel\s*booking)\b/i
  },
  {
    sector: 'ELECTRONICS_APPLIANCES',
    domains: [
      'vijaysales.com',
      'tatacliq.com',
      'boat-lifestyle.com',
      'gonoise.com',
      'skullcandy.in',
      'havells.com',
      'moglix.com',
      'croma.com',
      'reliancedigital.in',
      'samsung.com',
      'lenovo.com',
      'dell.com',
      'hp.com'
    ],
    nameRegex: /\b(?:vijay\s*sales|tata\s*cliq|boat\s*lifestyle|\bboat\b|gonoise|noise\s*india|skullcandy|havells|moglix|croma|reliance\s*digital)\b/i
  },
  {
    sector: 'HOME_FURNITURE',
    domains: [
      'pepperfry.com',
      'kurlon.com',
      'havells.com',
      'wakefit.co',
      'urbanladder.com',
      'sleepyhead.in',
      'nilkamalfurniture.com'
    ],
    nameRegex: /\b(?:pepperfry|kurlon|kurl-on|havells|wakefit|urban\s*ladder|sleepyhead|nilkamal)\b/i
  },
  {
    sector: 'GIFTING_CELEBRATIONS',
    domains: [
      'floweraura.com',
      'palmonas.com',
      'lavieworld.com',
      'thewalletstore.in',
      'wishluck.in',
      'pandasbox.in',
      'fnp.com',
      'igp.com',
      'giva.co'
    ],
    nameRegex: /\b(?:flower\s*aura|floweraura|palmonas|lavie\s*world|\blavie\b|the\s*wallet\s*store|wishluck|pandasbox|ferns\s*n\s*petals|igp\.com|giva)\b/i
  },
  {
    sector: 'FASHION_FOOTWEAR',
    domains: [
      'pantaloons.com',
      'campusshoes.com',
      'libas.in',
      'sassafras.in',
      'oyela.in',
      'thehouseofrare.com',
      'theformalclub.in',
      'khadims.com',
      'tatacliq.com',
      'ajio.com',
      'myntra.com',
      'westside.com',
      'bata.in',
      'puma.com'
    ],
    nameRegex: /\b(?:pantaloons|campus\s*shoes|campusshoes|libas|sassafras|oyela|house\s*of\s*rare|rare\s*rabbit|the\s*formal\s*club|khadim'?s|tata\s*cliq|ajio|myntra)\b/i
  },
  {
    sector: 'BABY_KIDS',
    domains: ['firstcry.com', 'hopscotch.in', 'mothercare.in'],
    nameRegex: /\b(?:firstcry|first\s*cry|hopscotch|mothercare)\b/i
  },
  {
    sector: 'CREATOR_SAAS_HOSTING',
    domains: [
      'hostpapa.com',
      'learnworlds.com',
      'veed.io',
      'hostinger.in',
      'hostinger.com',
      'bluehost.in',
      'namecheap.com',
      'godaddy.com',
      'canva.com',
      'notion.so'
    ],
    nameRegex: /\b(?:hostpapa|learnworlds|veed\.io|\bveed\b|hostinger|bluehost|namecheap|godaddy)\b/i
  },
  {
    sector: 'ENTERTAINMENT_DINING_CARDS',
    domains: [
      'bookmyshow.com',
      'district.in',
      'swiggy.com',
      'zomato.com',
      'axisbank.com',
      'rblbank.com',
      'idfcfirstbank.com',
      'hdfcbank.com',
      'sbicard.com',
      'icicibank.com',
      'kotak.com',
      'hsbc.co.in',
      'indusind.com',
      'aubank.in',
      'bajajfinserv.in',
      'americanexpress.com',
      'sc.com'
    ],
    nameRegex: /\b(?:bookmyshow|district\s*by\s*zomato|\bdistrict\.in\b|axis\s*bank|axis\s*credit|rbl\s*bank|rbl\s*card|idfc\s*first|hdfc\s*bank|hdfc\s*card|hdfc\s*swiggy|sbi\s*card|icici\s*bank|icici\s*credit|kotak\s*(?:bank|credit|card)|hsbc\s*(?:credit|card)|indusind\s*(?:bank|credit|card)|au\s*(?:small\s*finance|bank)\s*(?:credit|card)?|credit\s*card\s*cpl|credit\s*card)\b/i
  },
  {
    sector: 'QUICK_COMMERCE_FOOD',
    domains: [
      'blinkit.com',
      'swiggy.com',
      'instamart.in',
      'zeptonow.com',
      'zepto.com',
      'bigbasket.com',
      'zomato.com',
      'dominos.co.in',
      'licious.in',
      'eatclub.in',
      'jiomart.com'
    ],
    nameRegex: /\b(?:blinkit|swiggy\s*instamart|instamart|swiggy|zepto|bigbasket|big\s*basket|zomato|domino'?s|licious|eatclub)\b/i
  }
];

/**
 * Verified high-payout / high-AOV anchor merchants prioritized when payout_rate
 * is equal or unparsed in Cuelinks campaign metadata.
 */
const HIGH_PAYOUT_ANCHOR_DOMAINS: Readonly<Record<string, number>> = {
  'axisbank.com': 24,
  'hdfcbank.com': 24,
  'idfcfirstbank.com': 22,
  'sbicard.com': 22,
  'icicibank.com': 22,
  'rblbank.com': 20,
  'kotak.com': 20,
  'hsbc.co.in': 20,
  'indusind.com': 20,
  'aubank.in': 20,
  'airindia.com': 20,
  'makemytrip.com': 18,
  'easemytrip.com': 16,
  'goibibo.com': 16,
  'cleartrip.com': 15,
  'booking.com': 16,
  'agoda.com': 15,
  'pepperfry.com': 19,
  'firstcry.com': 18,
  'hostpapa.com': 20,
  'learnworlds.com': 17,
  'vijaysales.com': 18,
  'tatacliq.com': 17,
  'kurlon.com': 16,
  'pantaloons.com': 15,
  'floweraura.com': 15,
  'havells.com': 15,
  'swiggy.com': 15,
  'blinkit.com': 14,
  'zeptonow.com': 14,
  'zepto.com': 14,
  'bigbasket.com': 14,
  'zomato.com': 14,
  'dominos.co.in': 12,
  'boat-lifestyle.com': 12,
  'gonoise.com': 12,
  'palmonas.com': 12
};

export function normalizeCampaignToSectors(campaign: CampaignLike): NormalizedCampaignResult {
  const normalizedDomain = normalizeMerchantDomain(
    campaign.merchant_domain || campaign.merchantDomain || campaign.destination_url || campaign.url
  );

  if (isExcludedHealthSkincareMerchant(campaign)) {
    return {
      sectors: [],
      primarySector: null,
      excluded: true,
      exclusionReason: 'POLICY_BLOCKED:LRN_BLOCK_HEALTH_SKINCARE_SUPPLEMENTS',
      normalizedDomain
    };
  }

  const text = [
    campaign.name,
    campaign.merchant,
    campaign.brand,
    campaign.title,
    campaign.category,
    campaign.subCategory
  ]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
    .join(' ');

  const matchedSectors: TrendSectorCode[] = [];
  for (const rule of SECTOR_MATCH_RULES) {
    const domainHit =
      Boolean(normalizedDomain) &&
      rule.domains.some((d) => normalizedDomain === d || normalizedDomain.endsWith(`.${d}`));
    const nameHit = Boolean(text) && rule.nameRegex.test(text);
    if (domainHit || nameHit) {
      if (!matchedSectors.includes(rule.sector)) {
        matchedSectors.push(rule.sector);
      }
    }
  }

  return {
    sectors: matchedSectors,
    primarySector: matchedSectors[0] ?? null,
    excluded: false,
    normalizedDomain
  };
}

/**
 * Parses numeric payout rate from verified Cuelinks payout_rate string (e.g. "8.5%", "₹1,890", "1829.25", "USD 35").
 * Returns null if no valid positive number is present (never fabricates a number).
 */
export function parseVerifiedPayoutRate(
  raw: string | number | null | undefined,
  payoutModel?: string | null
): {
  numericValue: number | null;
  unit: 'PERCENT' | 'INR' | 'USD' | 'UNKNOWN';
} {
  const normModel = String(payoutModel || '').trim().toUpperCase();
  const isFlatInrModel = normModel === 'CPL' || normModel === 'CPA' || normModel === 'CPI' || normModel === 'FLAT';

  if (typeof raw === 'number') {
    if (!Number.isFinite(raw) || raw <= 0) return { numericValue: null, unit: 'UNKNOWN' };
    return { numericValue: raw, unit: isFlatInrModel ? 'INR' : 'PERCENT' };
  }
  const str = String(raw || '').trim();
  if (!str) return { numericValue: null, unit: 'UNKNOWN' };
  const cleaned = str.replace(/,/g, '');
  const match = cleaned.match(/(\d+(?:\.\d+)?)/);
  if (!match) return { numericValue: null, unit: 'UNKNOWN' };
  const num = Number(match[1]);
  if (!Number.isFinite(num) || num <= 0) return { numericValue: null, unit: 'UNKNOWN' };

  if (cleaned.includes('%')) return { numericValue: num, unit: 'PERCENT' };
  if (/usd|\$/i.test(cleaned)) return { numericValue: num, unit: 'USD' };
  if (/₹|inr|rs\.?/i.test(cleaned) || isFlatInrModel) return { numericValue: num, unit: 'INR' };
  return { numericValue: num, unit: 'UNKNOWN' };
}

/**
 * Deterministic payout-potential score used strictly for internal ranking of
 * verified ACTIVE campaigns within each sector.
 */
export function scoreCampaignPayoutPotential(campaign: CampaignLike): {
  payoutScore: number;
  parsedPayoutNumber: number | null;
  payoutModel: string;
} {
  const rawModel = String(campaign.payout_model || campaign.payoutModel || '').trim().toUpperCase();
  const nameUpper = String(campaign.name || campaign.title || '').toUpperCase();
  const inferredModel = rawModel || (/\bCPL\b/.test(nameUpper) ? 'CPL' : /\bCPI\b/.test(nameUpper) ? 'CPI' : 'CPS');
  const parsed = parseVerifiedPayoutRate(campaign.payout_rate ?? campaign.payoutRate, inferredModel);
  const domain = normalizeMerchantDomain(campaign.merchant_domain || campaign.merchantDomain || campaign.url);

  let rateScore = 0;
  if (parsed.numericValue !== null) {
    if (parsed.unit === 'PERCENT') {
      // Percentage CPS/RevShare: 1%..30%+ mapped to 6..90
      rateScore = Math.min(90, parsed.numericValue * 6);
    } else if (parsed.unit === 'USD') {
      // High-payout USD SaaS/Hosting CPA (e.g. HostPapa $30+)
      rateScore = Math.min(180, parsed.numericValue * 3);
    } else if (parsed.unit === 'INR') {
      // Verified flat INR payout (e.g. ₹112..₹1,890+ BFSI CPL & Travel CPA)
      rateScore = Math.min(250, parsed.numericValue / 10);
    } else {
      rateScore = Math.min(80, parsed.numericValue * 4);
    }
  }

  let modelWeight = 5;
  if (inferredModel === 'CPL') modelWeight = 16;
  else if (inferredModel === 'CPA' || inferredModel === 'FLAT') modelWeight = 15;
  else if (inferredModel === 'CPS' || inferredModel === 'REVSHARE') modelWeight = 12;
  else if (inferredModel === 'CPI') modelWeight = 10;

  const anchorBoost = HIGH_PAYOUT_ANCHOR_DOMAINS[domain] ?? 0;
  const cookieDays = Number(campaign.cookie_days ?? campaign.cookieDays ?? 0);
  const cookieBoost = Number.isFinite(cookieDays) && cookieDays > 0 ? Math.min(5, cookieDays / 10) : 0;

  return {
    payoutScore: Number((rateScore + modelWeight + anchorBoost + cookieBoost).toFixed(2)),
    parsedPayoutNumber: parsed.numericValue,
    payoutModel: inferredModel || 'CPS'
  };
}

/**
 * Filters to ACTIVE, non-excluded campaigns, normalizes each into commercial sectors,
 * and returns a map of TrendSectorCode -> payout-ranked campaigns.
 */
export function groupAndRankCampaignsBySector<T extends CampaignLike>(
  campaigns: readonly T[]
): Map<TrendSectorCode, RankedSectorCampaign<T>[]> {
  const grouped = new Map<TrendSectorCode, RankedSectorCampaign<T>[]>();

  for (const campaign of campaigns) {
    if (!campaign) continue;
    const status = String(campaign.status ?? 'ACTIVE').trim().toUpperCase();
    if (status !== 'ACTIVE') continue;

    const norm = normalizeCampaignToSectors(campaign);
    if (norm.excluded || norm.sectors.length === 0 || !norm.primarySector) continue;

    const scored = scoreCampaignPayoutPotential(campaign);
    const rankedItem: RankedSectorCampaign<T> = {
      campaign,
      sectors: norm.sectors,
      primarySector: norm.primarySector,
      normalizedDomain: norm.normalizedDomain,
      payoutScore: scored.payoutScore,
      parsedPayoutNumber: scored.parsedPayoutNumber,
      payoutModel: scored.payoutModel
    };

    for (const sector of norm.sectors) {
      const bucket = grouped.get(sector) ?? [];
      bucket.push(rankedItem);
      grouped.set(sector, bucket);
    }
  }

  for (const [sector, items] of grouped.entries()) {
    items.sort((a, b) => {
      if (b.payoutScore !== a.payoutScore) return b.payoutScore - a.payoutScore;
      const aName = String(a.campaign.name || a.normalizedDomain);
      const bName = String(b.campaign.name || b.normalizedDomain);
      return aName.localeCompare(bName);
    });
    grouped.set(sector, items);
  }

  return grouped;
}
