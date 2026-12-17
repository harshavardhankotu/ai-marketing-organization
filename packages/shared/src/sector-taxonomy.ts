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
  sector?: string | null;
  sectorCode?: string | null;
  sector_code?: string | null;
  description?: string | null;
  url?: string | null;
  productUrl?: string | null;
  product_url?: string | null;
  sourceDomain?: string | null;
  destination_url?: string | null;
  affiliate_url?: string | null;
  epc_7d?: number | string | null;
  providerEpc7dINR?: number | string | null;
  verifiedCommissionRatePercent?: number | string | null;
  verified_commission_rate_percent?: number | string | null;
  evidenceJson?: Record<string, unknown> | null;
  evidence_json?: string | Record<string, unknown> | null;
  updated_at?: string | null;
  updatedAt?: string | null;
}

export interface NormalizedCampaignResult {
  sectors: TrendSectorCode[];
  primarySector: TrendSectorCode | null;
  canonicalHubSlug: EvergreenSectorHubSlug | null;
  commercialSectorCode: string | null;
  excluded: boolean;
  exclusionReason?: string;
  normalizedDomain: string;
}

export type PayoutUnit = 'PERCENT' | 'FLAT_INR' | 'FLAT_USD' | 'UNKNOWN';

export interface ParsedPayoutInfo {
  payoutUnit: PayoutUnit;
  payoutValue: number | null;
  payoutDisplay: string;
}

export interface RankedSectorCampaign<T extends CampaignLike = CampaignLike> {
  campaign: T;
  sectors: TrendSectorCode[];
  primarySector: TrendSectorCode;
  normalizedDomain: string;
  payoutScore: number;
  parsedPayoutNumber: number | null;
  payoutUnit: PayoutUnit;
  payoutValue: number | null;
  payoutDisplay: string;
  payoutModel: string;
  hasVerifiedPayout: boolean;
  payoutStatus: 'VERIFIED_PAYOUT' | 'UNVERIFIED_PAYOUT';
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

/**
 * Explicitly verified multi-category merchants allowed to appear in more than one
 * canonical hub. Every other merchant maps strictly to ONE primary canonical sector
 * so storefronts never duplicate the same merchant across unrelated hubs.
 */
const VERIFIED_MULTI_CATEGORY_DOMAINS = new Set<string>(['havells.com']);

/**
 * Non-electronics novelty/pet/jewelry/wallet merchants that must NEVER be placed
 * into ELECTRONICS_APPLIANCES even if upstream feeds tag them as Electronics/General.
 */
const NON_ELECTRONICS_MERCHANT_DOMAINS = new Set<string>([
  'purrandmutt.com',
  'floweraura.com',
  'palmonas.com',
  'lavieworld.com',
  'thewalletstore.in',
  'wishluck.in',
  'pandasbox.in',
  'fnp.com',
  'igp.com',
  'giva.co',
  'caratlane.com',
  'tanishq.co.in',
  'bluestone.com',
  'kalyanjewellers.net',
  'headsupfortails.com',
  'supertails.com',
  'wiggles.in',
  'zigly.com',
  'petsy.online'
]);

const NON_ELECTRONICS_CONTENT_REGEX =
  /\b(?:purr\s*(?:&|and)\s*mutt|purrandmutt|pet\s*portraits?|custom\s*pet|dog\s*portrait|cat\s*portrait|pets?|pet\s*(?:food|care|suppl(?:y|ies)|treats?|toys?)|dog\s*(?:food|treats?|toys?|collar|leash)|cat\s*(?:food|treats?|litter|toys?)|headsupfortails|supertails|wiggles|zigly|petsy|jewel(?:lery|ry)|necklace|earrings?|bangles?|mangalsutra|anklet|wallet\s*store|leather\s*wallet|handbag|tote\s*bag|flower\s*bouquet)\b/i;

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
      if (domain === blocked || domain.endsWith(`.${blocked}`) || domain.includes('healthkart')) {
        return true;
      }
    }
  }

  const combinedText = [
    rec.name,
    rec.merchant,
    rec.brand,
    rec.title,
    rec.category,
    rec.subCategory,
    rec.merchant_domain,
    rec.merchantDomain,
    rec.destination_url,
    rec.product_url,
    rec.url
  ]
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
    sector: 'ENTERTAINMENT_DINING_CARDS',
    domains: [
      'axisbank.com',
      'axis.bank.in',
      'hdfcbank.com',
      'hdfc.bank.in',
      'idfcfirstbank.com',
      'sbicard.com',
      'icicibank.com',
      'rblbank.com',
      'kotak.com',
      'hsbc.co.in',
      'indusind.com',
      'aubank.in',
      'bajajfinserv.in',
      'americanexpress.com',
      'sc.com',
      'bookmyshow.com',
      'district.in',
      'swiggy.com',
      'zomato.com'
    ],
    nameRegex: /\b(?:bookmyshow|district\s*by\s*zomato|\bdistrict\.in\b|axis\s*bank|axis\s*credit|rbl\s*bank|rbl\s*card|idfc\s*first|hdfc\s*bank|hdfc\s*card|hdfc\s*swiggy|sbi\s*card|icici\s*bank|icici\s*credit|kotak\s*(?:bank|credit|card)|hsbc\s*(?:credit|card)|indusind\s*(?:bank|credit|card)|au\s*(?:small\s*finance|bank)\s*(?:credit|card)?|credit\s*card\s*cpl|credit\s*card)\b/i
  },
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
      'giva.co',
      'purrandmutt.com',
      'caratlane.com',
      'tanishq.co.in',
      'bluestone.com',
      'kalyanjewellers.net'
    ],
    nameRegex: /\b(?:flower\s*aura|floweraura|palmonas|lavie\s*world|\blavie\b|the\s*wallet\s*store|wishluck|pandasbox|ferns\s*n\s*petals|igp\.com|giva|purr\s*(?:&|and)\s*mutt|purrandmutt|caratlane|tanishq|bluestone|kalyan\s*jewellers)\b/i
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
    sector: 'FASHION_FOOTWEAR',
    domains: [
      'pantaloons.com',
      'campusshoes.com',
      'lavieworld.com',
      'skybags.co.in',
      'capresebags.com',
      'libas.in',
      'sassafras.in',
      'oyela.in',
      'thehouseofrare.com',
      'theformalclub.in',
      'khadims.com',
      'ajio.com',
      'myntra.com',
      'westside.com',
      'bata.in',
      'puma.com'
    ],
    nameRegex: /\b(?:pantaloons|campus\s*shoes|campusshoes|lavie(?:world)?|skybags|caprese|libas|sassafras|oyela|house\s*of\s*rare|rare\s*rabbit|the\s*formal\s*club|khadim'?s|ajio|myntra|handbags?|clutches?|tote\s*bags?|sneakers?|footwear)\b/i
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
    sector: 'QUICK_COMMERCE_FOOD',
    domains: [
      'blinkit.com',
      'instamart.in',
      'zeptonow.com',
      'zepto.com',
      'bigbasket.com',
      'dominos.co.in',
      'licious.in',
      'eatclub.in',
      'jiomart.com'
    ],
    nameRegex: /\b(?:blinkit|swiggy\s*instamart|instamart|zepto|bigbasket|big\s*basket|domino'?s|licious|eatclub)\b/i
  }
];

/**
 * Verified high-payout / high-AOV anchor merchants prioritized when payout_rate
 * is equal or unparsed in Cuelinks campaign metadata.
 */
const HIGH_PAYOUT_ANCHOR_DOMAINS: Readonly<Record<string, number>> = {
  'axisbank.com': 24,
  'axis.bank.in': 24,
  'hdfcbank.com': 24,
  'hdfc.bank.in': 24,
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

const TREND_TO_COMMERCIAL_SECTOR: Record<TrendSectorCode, string> = {
  TRAVEL_FLIGHTS: 'SECTOR_D_TRAVEL',
  ELECTRONICS_APPLIANCES: 'SECTOR_B_ELECTRONICS',
  HOME_FURNITURE: 'SECTOR_C_HOME_APPLIANCES',
  GIFTING_CELEBRATIONS: 'SECTOR_A_PRECIOUS_METALS',
  FASHION_FOOTWEAR: 'SECTOR_G_LIFESTYLE',
  BABY_KIDS: 'SECTOR_G_LIFESTYLE',
  CREATOR_SAAS_HOSTING: 'SECTOR_E_SOFTWARE',
  ENTERTAINMENT_DINING_CARDS: 'SECTOR_E_SOFTWARE',
  QUICK_COMMERCE_FOOD: 'SECTOR_G_LIFESTYLE'
};

/**
 * Consolidates all 10 fragmented legacy sector strings in `public_deals` & `cuelinks_campaigns`
 * into one authoritative allowed sector (A–G), keeping Sector H / B2B permanently disabled.
 */
function resolveLegacySectorTag(rawTag?: string | null): {
  trendSector: TrendSectorCode | null;
  commercialSector: string | null;
  disabledB2b?: boolean;
} {
  const clean = String(rawTag || '').trim().toUpperCase().replace(/[\s-]+/g, '_');
  if (!clean || clean === 'OTHERS' || clean === 'OTHER' || clean === 'GENERAL' || clean === 'SERVICES' || clean === 'UNKNOWN') {
    return { trendSector: null, commercialSector: null };
  }
  if (
    clean === 'SECTOR_H_LOCAL_SERVICES_B2B' ||
    clean === 'SECTOR_H' ||
    clean === 'LOCAL_SERVICES_B2B' ||
    clean === 'B2B' ||
    clean === 'CLINIC' ||
    clean === 'DENTAL'
  ) {
    return { trendSector: null, commercialSector: null, disabledB2b: true };
  }
  if (
    clean === 'SECTOR_A' ||
    clean === 'SECTOR_A_PRECIOUS_METALS' ||
    clean === 'PRECIOUS_METALS' ||
    clean === 'GOLD_SILVER_JEWELLERY' ||
    clean === 'JEWELLERY' ||
    clean === 'JEWELRY' ||
    clean === 'GIFTING' ||
    clean === 'GIFTING_CELEBRATIONS'
  ) {
    return { trendSector: 'GIFTING_CELEBRATIONS', commercialSector: 'SECTOR_A_PRECIOUS_METALS' };
  }
  if (
    clean === 'SECTOR_B' ||
    clean === 'SECTOR_B_ELECTRONICS' ||
    clean === 'ELECTRONICS' ||
    clean === 'ELECTRONICS_APPLIANCES' ||
    clean === 'ELECTRONICS_TECHNOLOGY' ||
    clean === 'SECTOR_F' ||
    clean === 'SECTOR_F_OFFICE_INDUSTRIAL'
  ) {
    return {
      trendSector: 'ELECTRONICS_APPLIANCES',
      commercialSector: clean.startsWith('SECTOR_F') ? 'SECTOR_F_OFFICE_INDUSTRIAL' : 'SECTOR_B_ELECTRONICS'
    };
  }
  if (
    clean === 'SECTOR_C' ||
    clean === 'SECTOR_C_HOME_APPLIANCES' ||
    clean === 'HOME_KITCHEN' ||
    clean === 'HOME_APPLIANCES' ||
    clean === 'HOME_FURNITURE' ||
    clean === 'HOME_AND_KITCHEN'
  ) {
    return { trendSector: 'HOME_FURNITURE', commercialSector: 'SECTOR_C_HOME_APPLIANCES' };
  }
  if (
    clean === 'SECTOR_D' ||
    clean === 'SECTOR_D_TRAVEL' ||
    clean === 'TRAVEL' ||
    clean === 'TRAVEL_FLIGHTS' ||
    clean === 'TRAVEL_EXPERIENCES' ||
    clean === 'FLIGHTS'
  ) {
    return { trendSector: 'TRAVEL_FLIGHTS', commercialSector: 'SECTOR_D_TRAVEL' };
  }
  if (
    clean === 'SECTOR_E' ||
    clean === 'SECTOR_E_SOFTWARE' ||
    clean === 'SOFTWARE' ||
    clean === 'SAAS' ||
    clean === 'SAAS_TOOLS' ||
    clean === 'CREATOR_SAAS_HOSTING' ||
    clean === 'SOFTWARE_DIGITAL_SERVICES'
  ) {
    return { trendSector: 'CREATOR_SAAS_HOSTING', commercialSector: 'SECTOR_E_SOFTWARE' };
  }
  if (
    clean === 'ENTERTAINMENT_DINING_CARDS' ||
    clean === 'ENTERTAINMENT_CARDS' ||
    clean === 'BFSI' ||
    clean === 'FINANCE' ||
    clean === 'CREDIT_CARDS'
  ) {
    return { trendSector: 'ENTERTAINMENT_DINING_CARDS', commercialSector: 'SECTOR_E_SOFTWARE' };
  }
  if (clean === 'QUICK_COMMERCE_FOOD' || clean === 'QUICK_COMMERCE') {
    return { trendSector: 'QUICK_COMMERCE_FOOD', commercialSector: 'SECTOR_G_LIFESTYLE' };
  }
  if (clean === 'BABY_KIDS') {
    return { trendSector: 'BABY_KIDS', commercialSector: 'SECTOR_G_LIFESTYLE' };
  }
  if (
    clean === 'SECTOR_G' ||
    clean === 'SECTOR_G_LIFESTYLE' ||
    clean === 'FASHION' ||
    clean === 'FASHION_FOOTWEAR' ||
    clean === 'LIFESTYLE' ||
    clean === 'APPAREL' ||
    clean === 'PETS' ||
    clean === 'PET_CARE' ||
    clean === 'PET_SUPPLIES' ||
    clean === 'PET_FOOD' ||
    clean === 'PETS_AND_PET_CARE'
  ) {
    return { trendSector: 'FASHION_FOOTWEAR', commercialSector: 'SECTOR_G_LIFESTYLE' };
  }
  return { trendSector: null, commercialSector: null };
}

function isNonElectronicsItem(normalizedDomain: string, combinedText: string): boolean {
  if (normalizedDomain) {
    for (const d of NON_ELECTRONICS_MERCHANT_DOMAINS) {
      if (normalizedDomain === d || normalizedDomain.endsWith(`.${d}`)) {
        return true;
      }
    }
  }
  return Boolean(combinedText) && NON_ELECTRONICS_CONTENT_REGEX.test(combinedText);
}

export function normalizeCampaignToSectors(campaign: CampaignLike): NormalizedCampaignResult {
  const normalizedDomain = normalizeMerchantDomain(
    campaign.merchant_domain ||
      campaign.merchantDomain ||
      campaign.sourceDomain ||
      campaign.product_url ||
      campaign.productUrl ||
      campaign.destination_url ||
      campaign.url
  );

  if (isExcludedHealthSkincareMerchant(campaign)) {
    return {
      sectors: [],
      primarySector: null,
      canonicalHubSlug: null,
      commercialSectorCode: null,
      excluded: true,
      exclusionReason: 'POLICY_BLOCKED:LRN_BLOCK_HEALTH_SKINCARE_SUPPLEMENTS',
      normalizedDomain
    };
  }

  const rawSectorTags = [campaign.sector_code, campaign.sectorCode, campaign.sector, campaign.category]
    .filter((v): v is string => typeof v === 'string' && v.trim().length > 0);

  for (const tag of rawSectorTags) {
    if (resolveLegacySectorTag(tag).disabledB2b) {
      return {
        sectors: [],
        primarySector: null,
        canonicalHubSlug: null,
        commercialSectorCode: null,
        excluded: true,
        exclusionReason: 'POLICY_BLOCKED:SECTOR_H_B2B_DISABLED',
        normalizedDomain
      };
    }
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

  const disallowElectronics = isNonElectronicsItem(normalizedDomain, text);
  const allowMultiSector = Boolean(
    normalizedDomain &&
      Array.from(VERIFIED_MULTI_CATEGORY_DOMAINS).some(
        (d) => normalizedDomain === d || normalizedDomain.endsWith(`.${d}`)
      )
  );

  const matchedSectors: TrendSectorCode[] = [];
  for (const rule of SECTOR_MATCH_RULES) {
    if (disallowElectronics && rule.sector === 'ELECTRONICS_APPLIANCES') {
      continue;
    }
    if (
      rule.sector === 'ENTERTAINMENT_DINING_CARDS' &&
      /\b(?:instamart|blinkit|zepto|bigbasket|big\s*basket)\b/i.test(text) &&
      !/\b(?:credit\s*card|hdfc|axis|rbl|sbi\s*card|icici|kotak|hsbc|indusind)\b/i.test(text)
    ) {
      continue;
    }
    const domainHit =
      Boolean(normalizedDomain) &&
      rule.domains.some((d) => normalizedDomain === d || normalizedDomain.endsWith(`.${d}`));
    const nameHit = Boolean(text) && rule.nameRegex.test(text);
    if (domainHit || nameHit) {
      if (!matchedSectors.includes(rule.sector)) {
        matchedSectors.push(rule.sector);
      }
      if (!allowMultiSector) {
        break;
      }
    }
  }

  // Fallback to canonical legacy sector tags ONLY when no merchant/domain rule matched
  // AND strictly refusing wrong-sector placement (e.g. Purr and Mutt tagged Electronics)
  let resolvedCommercial: string | null = null;
  if (matchedSectors.length === 0) {
    for (const tag of rawSectorTags) {
      const legacy = resolveLegacySectorTag(tag);
      if (legacy.trendSector) {
        if (disallowElectronics && legacy.trendSector === 'ELECTRONICS_APPLIANCES') {
          if (/\b(?:pets?|pet\s*(?:food|care|suppl(?:y|ies)|treats?|toys?)|dog\s*(?:food|treats?)|cat\s*(?:food|treats?|litter)|headsupfortails|supertails|wiggles|zigly|petsy)\b/i.test(text)) {
            matchedSectors.push('FASHION_FOOTWEAR');
            resolvedCommercial = 'SECTOR_G_LIFESTYLE';
          } else {
            // Re-route obvious jewelry/wallet/pet-portrait items into Gifting instead of Electronics
            matchedSectors.push('GIFTING_CELEBRATIONS');
            resolvedCommercial = 'SECTOR_A_PRECIOUS_METALS';
          }
          break;
        }
        matchedSectors.push(legacy.trendSector);
        resolvedCommercial = legacy.commercialSector;
        break;
      }
    }
  }

  // Final safety net: if still unmatched and clearly non-electronics pet/gift/jewelry, classify appropriately (never Electronics)
  if (matchedSectors.length === 0 && disallowElectronics) {
    if (/\b(?:pets?|pet\s*(?:food|care|suppl(?:y|ies)|treats?|toys?)|dog\s*(?:food|treats?)|cat\s*(?:food|treats?|litter)|headsupfortails|supertails|wiggles|zigly|petsy)\b/i.test(text)) {
      matchedSectors.push('FASHION_FOOTWEAR');
      resolvedCommercial = 'SECTOR_G_LIFESTYLE';
    } else {
      matchedSectors.push('GIFTING_CELEBRATIONS');
      resolvedCommercial = 'SECTOR_A_PRECIOUS_METALS';
    }
  }

  const primarySector = matchedSectors[0] ?? null;
  const hub = primarySector ? getSectorHubByCode(primarySector) : null;
  const commercialSectorCode =
    resolvedCommercial || (primarySector ? TREND_TO_COMMERCIAL_SECTOR[primarySector] : null);

  return {
    sectors: matchedSectors,
    primarySector,
    canonicalHubSlug: hub?.slug ?? null,
    commercialSectorCode,
    excluded: false,
    normalizedDomain
  };
}

/**
 * Authoritative single-call resolver normalizing any deal, campaign, or legacy sector tag
 * across the 10 fragmented legacy variants into ONE canonical sector A–G.
 */
export function resolveCanonicalSector(
  input: CampaignLike | Record<string, unknown> | string
): NormalizedCampaignResult {
  if (typeof input === 'string') {
    return normalizeCampaignToSectors({ sector_code: input, category: input });
  }
  return normalizeCampaignToSectors(input as CampaignLike);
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
 * Requires explicit, non-null positive payout evidence (verified payout_rate, verified
 * commission percentage, or provider epc_7d > 0) before any deal or campaign may be
 * marked `monetizable: true` or used to calculate EPC.
 */
export function hasVerifiedPayoutEvidence(item: CampaignLike | Record<string, unknown> | null | undefined): boolean {
  if (!item || typeof item !== 'object') return false;
  const rec = item as CampaignLike;

  const parsedRate = parseVerifiedPayoutRate(
    rec.payout_rate ?? rec.payoutRate,
    rec.payout_model ?? rec.payoutModel
  );
  if (parsedRate.numericValue !== null && parsedRate.numericValue > 0) {
    return true;
  }

  let evidenceObj: Record<string, unknown> = {};
  if (rec.evidenceJson && typeof rec.evidenceJson === 'object') {
    evidenceObj = rec.evidenceJson;
  } else if (typeof rec.evidence_json === 'string' && rec.evidence_json.trim()) {
    try {
      evidenceObj = JSON.parse(rec.evidence_json);
    } catch {}
  } else if (rec.evidence_json && typeof rec.evidence_json === 'object') {
    evidenceObj = rec.evidence_json;
  }

  const numericCandidates = [
    rec.verifiedCommissionRatePercent,
    rec.verified_commission_rate_percent,
    rec.epc_7d,
    rec.providerEpc7dINR,
    evidenceObj.verifiedCommissionRatePercent,
    evidenceObj.verifiedFlatCommissionINR,
    evidenceObj.epc_7d,
    evidenceObj.providerEpc7dINR
  ];
  for (const val of numericCandidates) {
    const n = Number(val);
    if (Number.isFinite(n) && n > 0) {
      return true;
    }
  }

  if (typeof evidenceObj.payout_rate === 'string' || typeof evidenceObj.payout_rate === 'number') {
    const evRate = parseVerifiedPayoutRate(
      evidenceObj.payout_rate as string | number,
      String(evidenceObj.payout_model || '')
    );
    if (evRate.numericValue !== null && evRate.numericValue > 0) {
      return true;
    }
  }

  return false;
}

export function classifyPayoutStatus(
  item: CampaignLike | Record<string, unknown> | null | undefined
): 'VERIFIED_PAYOUT' | 'UNVERIFIED_PAYOUT' {
  return hasVerifiedPayoutEvidence(item) ? 'VERIFIED_PAYOUT' : 'UNVERIFIED_PAYOUT';
}

/**
 * Parses payout rate with strict unit separation (`PERCENT` vs `FLAT_INR` vs `FLAT_USD` vs `UNKNOWN`).
 * Never mixes raw `%` values with flat `₹` values and marks missing/unverified payouts as `'UNKNOWN'`.
 */
export function parsePayoutWithUnit(
  raw: string | number | null | undefined,
  payoutModel?: string | null
): ParsedPayoutInfo {
  const parsed = parseVerifiedPayoutRate(raw, payoutModel);
  if (parsed.numericValue === null || !Number.isFinite(parsed.numericValue) || parsed.numericValue <= 0) {
    return {
      payoutUnit: 'UNKNOWN',
      payoutValue: null,
      payoutDisplay: 'UNKNOWN'
    };
  }
  const val = Number(parsed.numericValue);
  if (parsed.unit === 'PERCENT') {
    const formatted = Number.isInteger(val) ? `${val}%` : `${Number(val.toFixed(2))}%`;
    return {
      payoutUnit: 'PERCENT',
      payoutValue: val,
      payoutDisplay: formatted
    };
  }
  if (parsed.unit === 'INR') {
    const formatted = Number.isInteger(val)
      ? `₹${val.toLocaleString('en-IN')}`
      : `₹${val.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`;
    return {
      payoutUnit: 'FLAT_INR',
      payoutValue: val,
      payoutDisplay: formatted
    };
  }
  if (parsed.unit === 'USD') {
    const formatted = Number.isInteger(val) ? `$${val}` : `$${Number(val.toFixed(2))}`;
    return {
      payoutUnit: 'FLAT_USD',
      payoutValue: val,
      payoutDisplay: formatted
    };
  }
  // Ambiguous numeric without explicit unit or flat/percent model -> keep unit UNKNOWN so % and ₹ are never conflated
  const normModel = String(payoutModel || '').trim().toUpperCase();
  if (normModel === 'CPS' || normModel === 'REVSHARE') {
    const formatted = Number.isInteger(val) ? `${val}%` : `${Number(val.toFixed(2))}%`;
    return {
      payoutUnit: 'PERCENT',
      payoutValue: val,
      payoutDisplay: formatted
    };
  }
  return {
    payoutUnit: 'UNKNOWN',
    payoutValue: null,
    payoutDisplay: 'UNKNOWN'
  };
}

/**
 * Deterministic payout-potential score used strictly for internal ranking of
 * verified ACTIVE campaigns within each sector.
 * Keeps `PERCENT` and `FLAT_INR`/`FLAT_USD` unit representations explicitly separated.
 */
export function scoreCampaignPayoutPotential(campaign: CampaignLike): {
  payoutScore: number;
  parsedPayoutNumber: number | null;
  payoutUnit: PayoutUnit;
  payoutValue: number | null;
  payoutDisplay: string;
  payoutModel: string;
} {
  const rawModel = String(campaign.payout_model || campaign.payoutModel || '').trim().toUpperCase();
  const nameUpper = String(campaign.name || campaign.title || '').toUpperCase();
  const inferredModel = rawModel || (/\bCPL\b/.test(nameUpper) ? 'CPL' : /\bCPI\b/.test(nameUpper) ? 'CPI' : 'CPS');
  const parsed = parseVerifiedPayoutRate(campaign.payout_rate ?? campaign.payoutRate, inferredModel);
  const unitInfo = parsePayoutWithUnit(campaign.payout_rate ?? campaign.payoutRate, inferredModel);
  const domain = normalizeMerchantDomain(campaign.merchant_domain || campaign.merchantDomain || campaign.url);

  // Bounded 0..100 within-unit score (so raw INR numbers like 1890 never directly dwarf raw % numbers on one unscaled axis)
  let unitNormalizedRateScore = 0;
  if (unitInfo.payoutValue !== null) {
    if (unitInfo.payoutUnit === 'PERCENT') {
      // Log-damped percentage score (1% -> ~22, 5% -> ~54, 15% -> ~80, 30%+ -> ~95)
      unitNormalizedRateScore = Math.min(95, Math.log1p(unitInfo.payoutValue) * 28);
    } else if (unitInfo.payoutUnit === 'FLAT_USD') {
      // Log-damped flat USD bounty ($10 -> ~58, $35 -> ~86, $60 -> ~98)
      unitNormalizedRateScore = Math.min(100, Math.log1p(unitInfo.payoutValue) * 24);
    } else if (unitInfo.payoutUnit === 'FLAT_INR') {
      // Log-damped flat INR bounty (₹100 -> ~50, ₹500 -> ~68, ₹1500 -> ~80, ₹3000 -> ~88)
      unitNormalizedRateScore = Math.min(100, Math.log1p(unitInfo.payoutValue) * 11);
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
    payoutScore: Number((unitNormalizedRateScore + modelWeight + anchorBoost + cookieBoost).toFixed(2)),
    parsedPayoutNumber: parsed.numericValue,
    payoutUnit: unitInfo.payoutUnit,
    payoutValue: unitInfo.payoutValue,
    payoutDisplay: unitInfo.payoutDisplay,
    payoutModel: inferredModel || 'CPS'
  };
}

/**
 * Unit-safe comparator for ranked campaigns:
 * 1. Verified payouts always outrank unverified (`UNKNOWN`) payouts.
 * 2. When two campaigns share the same `payoutUnit` (`FLAT_INR`, `PERCENT`, or `FLAT_USD`),
 *    compare their verified `payoutValue` directly (never mixing `%` against `₹`).
 * 3. Across different units, compare by bounded unit-normalized `payoutScore` (not raw magnitude).
 */
export function compareRankedCampaignsByPayout<T extends CampaignLike>(
  a: RankedSectorCampaign<T>,
  b: RankedSectorCampaign<T>
): number {
  const aVerified = a.payoutStatus === 'VERIFIED_PAYOUT' && a.payoutUnit !== 'UNKNOWN';
  const bVerified = b.payoutStatus === 'VERIFIED_PAYOUT' && b.payoutUnit !== 'UNKNOWN';
  if (aVerified !== bVerified) return bVerified ? 1 : -1;

  if (aVerified && bVerified && a.payoutUnit === b.payoutUnit && a.payoutValue !== null && b.payoutValue !== null) {
    if (b.payoutValue !== a.payoutValue) {
      return b.payoutValue - a.payoutValue;
    }
  }

  if (b.payoutScore !== a.payoutScore) {
    return b.payoutScore - a.payoutScore;
  }
  const aName = String(a.campaign.name || a.normalizedDomain);
  const bName = String(b.campaign.name || b.normalizedDomain);
  return aName.localeCompare(bName);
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
    const verifiedPayout = hasVerifiedPayoutEvidence(campaign);
    const rankedItem: RankedSectorCampaign<T> = {
      campaign,
      sectors: norm.sectors,
      primarySector: norm.primarySector,
      normalizedDomain: norm.normalizedDomain,
      payoutScore: scored.payoutScore,
      parsedPayoutNumber: scored.parsedPayoutNumber,
      payoutUnit: scored.payoutUnit,
      payoutValue: scored.payoutValue,
      payoutDisplay: scored.payoutDisplay,
      payoutModel: scored.payoutModel,
      hasVerifiedPayout: verifiedPayout,
      payoutStatus: verifiedPayout ? 'VERIFIED_PAYOUT' : 'UNVERIFIED_PAYOUT'
    };

    for (const sector of norm.sectors) {
      const bucket = grouped.get(sector) ?? [];
      bucket.push(rankedItem);
      grouped.set(sector, bucket);
    }
  }

  for (const [sector, items] of grouped.entries()) {
    items.sort(compareRankedCampaignsByPayout);
    grouped.set(sector, items);
  }

  return grouped;
}

/**
 * Enforces balanced multi-sector visibility in public deal listings so no single
 * sector (e.g. Fashion/Lifestyle) monopolizes top slots when other verified sectors
 * have live offers. Preserves all items by deferring overflow behind diverse peers.
 */
const SECTOR_DIVERSE_ALIAS_MAP: Record<string, string> = {
  FASHION: 'SECTOR_G_LIFESTYLE',
  LIFESTYLE: 'SECTOR_G_LIFESTYLE',
  APPAREL: 'SECTOR_G_LIFESTYLE',
  FOOTWEAR: 'SECTOR_G_LIFESTYLE',
  SECTOR_D_FASHION_LIFESTYLE: 'SECTOR_G_LIFESTYLE',
  SECTOR_G_LIFESTYLE: 'SECTOR_G_LIFESTYLE',
  ELECTRONICS: 'SECTOR_B_ELECTRONICS',
  LAPTOPS: 'SECTOR_B_ELECTRONICS',
  COMPUTERS: 'SECTOR_B_ELECTRONICS',
  TECH: 'SECTOR_B_ELECTRONICS',
  AUDIO: 'SECTOR_B_ELECTRONICS',
  SECTOR_B_ELECTRONICS: 'SECTOR_B_ELECTRONICS',
  HOME: 'SECTOR_C_HOME_APPLIANCES',
  HOME_FURNITURE: 'SECTOR_C_HOME_APPLIANCES',
  APPLIANCES: 'SECTOR_C_HOME_APPLIANCES',
  SECTOR_C_HOME_APPLIANCES: 'SECTOR_C_HOME_APPLIANCES',
  SECTOR_E_HOME_APPLIANCES: 'SECTOR_C_HOME_APPLIANCES',
  TRAVEL: 'SECTOR_D_TRAVEL',
  FLIGHTS: 'SECTOR_D_TRAVEL',
  HOTELS: 'SECTOR_D_TRAVEL',
  SECTOR_D_TRAVEL: 'SECTOR_D_TRAVEL',
  FINANCE: 'SECTOR_F_FINANCE',
  FINANCE_CARDS: 'SECTOR_F_FINANCE',
  ENTERTAINMENT_CARDS: 'SECTOR_F_FINANCE',
  CARDS: 'SECTOR_F_FINANCE',
  SECTOR_A_FINANCE: 'SECTOR_F_FINANCE',
  SECTOR_F_FINANCE: 'SECTOR_F_FINANCE',
  SAAS: 'SECTOR_E_SOFTWARE',
  SAAS_TOOLS: 'SECTOR_E_SOFTWARE',
  SOFTWARE: 'SECTOR_E_SOFTWARE',
  SECTOR_E_SOFTWARE: 'SECTOR_E_SOFTWARE'
};

export function normalizeSectorCapKey(raw: unknown): string {
  const cleaned = String(raw || '')
    .trim()
    .toUpperCase()
    .replace(/[\s-]+/g, '_');
  if (!cleaned) return 'UNCLASSIFIED';
  return SECTOR_DIVERSE_ALIAS_MAP[cleaned] || cleaned;
}

export function applySectorDiverseCap<T>(
  items: readonly T[],
  options: {
    maxShare?: number;
    windowSize?: number;
    getSector?: (item: T) => string;
  } = {}
): T[] {
  if (!Array.isArray(items) || items.length <= 2) {
    return Array.isArray(items) ? [...items] : [];
  }
  const getSector =
    options.getSector
      ? (item: T) => normalizeSectorCapKey(options.getSector!(item))
      : (item: any) =>
          normalizeSectorCapKey(
            item?.canonicalSector ??
              item?.sectorCode ??
              item?.sector_code ??
              item?.category
          );

  const distinctSectors = new Set(items.map((item) => getSector(item)));
  if (distinctSectors.size <= 1) {
    return [...items];
  }

  const maxShare = Math.min(0.95, Math.max(0.15, Number(options.maxShare ?? 0.35)));
  const effectiveWindow = Math.max(1, Math.min(items.length, Math.floor(Number(options.windowSize ?? 50))));
  const maxPerSector = Math.max(1, Math.floor(effectiveWindow * maxShare));

  const windowItems: T[] = [];
  const deferred: T[] = [];
  const sectorCounts = new Map<string, number>();

  for (const item of items) {
    if (windowItems.length >= effectiveWindow) {
      deferred.push(item);
      continue;
    }
    const sec = getSector(item);
    const current = sectorCounts.get(sec) || 0;
    if (current < maxPerSector) {
      sectorCounts.set(sec, current + 1);
      windowItems.push(item);
    } else {
      deferred.push(item);
    }
  }

  return [...windowItems, ...deferred];
}
