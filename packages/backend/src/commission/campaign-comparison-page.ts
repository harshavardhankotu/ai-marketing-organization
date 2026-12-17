/**
 * Programmatic High-Intent Partner Comparison & Decision Pages (/compare/:slug)
 *
 * Deterministic, evergreen, zero-SSR-external-fetch HTML pages built strictly from:
 * - Currently ACTIVE, non-excluded `cuelinks_campaigns` in D1 / SQLite
 * - Cached Indian YouTube reviews from `YouTubeReviewEnricher` (D1 cache only, zero live fetches)
 * - Short in-memory TTL caching (180s) to minimize D1 row reads
 * - Full JSON-LD rich snippets (BreadcrumbList, ItemList, FAQPage, and WebApplication on estimator pages)
 * - Strict `lrn_block_health_skincare_supplements` enforcement (fail-closed exclusion)
 * - Zero fabricated cashback rates, annual fees, approval odds, clicks, or revenue
 */

import {
  EVERGREEN_SECTOR_HUBS,
  getSectorHubBySlug,
  groupAndRankCampaignsBySector,
  isExcludedHealthSkincareMerchant,
  isProhibitedHealthSkincareSupplementDeal,
  normalizeMerchantDomain,
  parsePayoutWithUnit,
  resolveShortAttributionCode,
  sanitizeConsumerBrandName,
  type PayoutUnit,
  type RankedSectorCampaign,
  type ShortAttributionCode,
  type TrendSectorCode
} from '@ai-marketing/shared';
import { getDb } from '../db/client.js';
import { D1RevenueRepository } from '../db/d1-revenue-repository.js';
import { getCanonicalBaseUrl, isProduction } from '../config/env.js';
import { YouTubeReview, YouTubeReviewEnricher } from '../integrations/youtube-review-enricher.js';
import {
  FirecrawlAdapter,
  type FirecrawlMerchantOfferFact
} from '../research/firecrawl-adapter.js';
import {
  buildDeterministicBuyerVerdict,
  getCachedBuyerVerdictsMap,
  isStrictVerifiedLaptopDeal,
  type BuyerVerdictResult
} from '../ai/openai-compatible-provider.js';

export type EvergreenSectorSlug = string;

export interface ComparedCampaignItem {
  campaignId: string;
  name: string;
  merchantDomain: string;
  category: string;
  payoutModel: string | null;
  payoutUnit: PayoutUnit;
  payoutValue: number | null;
  payoutDisplay: string;
  cookieDays: number | null;
  updatedAt: string | null;
  trackedGoUrl: string;
  isAndroidAppOnly?: boolean;
}

export interface ComparisonEstimatorDefaults {
  spendA: number;
  spendB: number;
  spendC: number;
  ratePercent: number;
  annualFeeINR?: number;
  waiverThresholdINR?: number;
  scenarioNote?: string;
}

export interface ComparisonPageSummary {
  slug: string;
  shortSlug?: string;
  aliases?: string[];
  canonicalShortPath?: string;
  title: string;
  shortTitle: string;
  description: string;
  sectorSlug: EvergreenSectorSlug;
  sectorLabel: string;
  hasEstimator: boolean;
  estimatorDefaults?: ComparisonEstimatorDefaults;
  questionQuery?: string;
  partnerCount: number;
  partnerNames: string[];
  lastmod: string;
  urlPath: string;
}

export interface ComparisonRelatedDeal {
  id: string;
  title: string;
  merchant: string;
  currentPriceINR: number;
  href: string;
  category: string;
  sectorSlug?: string;
}

export interface ComparisonPageData extends ComparisonPageSummary {
  campaigns: ComparedCampaignItem[];
  youtubeReviews: YouTubeReview[];
  merchantFacts: FirecrawlMerchantOfferFact[];
  relatedComparisons: ComparisonPageSummary[];
  relatedDeals?: ComparisonRelatedDeal[];
  buyerVerdict?: BuyerVerdictResult;
  faqs: Array<{ question: string; answer: string }>;
  checklist: string[];
}

interface CuratedComparisonBlueprint {
  slug: string;
  shortSlug?: string;
  aliases?: string[];
  preferShortCanonical?: boolean;
  minPartners?: number;
  title: string;
  shortTitle: string;
  description: string;
  sectorSlug: EvergreenSectorSlug;
  hasEstimator: boolean;
  estimatorDefaults?: ComparisonEstimatorDefaults;
  /** Each inner array is a list of regexes matching one slot partner (first active match wins) */
  partnerMatchers: RegExp[][];
  faqs: Array<{ question: string; answer: string }>;
  checklist: string[];
}

const CURATED_COMPARISON_BLUEPRINTS: CuratedComparisonBlueprint[] = [
  {
    slug: 'hdfc-swiggy-calculator',
    shortSlug: 'hdfc-swiggy-calculator',
    aliases: ['hdfc-swiggy-cashback-calculator'],
    preferShortCanonical: true,
    minPartners: 1,
    title: 'HDFC Swiggy Credit Card Cashback & Fee Breakeven Calculator (India)',
    shortTitle: 'HDFC Swiggy Card Calculator',
    description:
      'Model your monthly dining, quick-commerce, and online spend on HDFC partner card programs, estimate annual fee breakeven at your own assumed reward rate, and review official terms before applying.',
    sectorSlug: 'entertainment-cards',
    hasEstimator: true,
    estimatorDefaults: {
      spendA: 10000,
      spendB: 8000,
      spendC: 2000,
      ratePercent: 5,
      annualFeeINR: 500,
      waiverThresholdINR: 200000,
      scenarioNote: 'User-adjustable illustrative monthly spend assumptions for cashback & annual fee breakeven math — verify official HDFC Bank caps & waiver terms before applying.'
    },
    partnerMatchers: [
      [/hdfc.*swiggy|swiggy.*hdfc/i, /5507/],
      [/hdfc.*credit|hdfc.*card|hdfcbank|hdfc\.bank/i, /5465/]
    ],
    faqs: [
      {
        question: 'How much monthly spend do you need to break even on a ₹500 annual card fee?',
        answer:
          'At an illustrative 5% effective rate, ₹10,000/year in eligible spend earns ₹500 (about ₹834/month), though annual fee waivers usually depend on total annual spend. Adjust the sliders to model your exact spend and verify official HDFC MITC rules on the bank portal.'
      },
      {
        question: 'Are reward rates, monthly caps, or annual fee waivers guaranteed here?',
        answer:
          'No. Cashback caps, category exclusions, joining fees, and annual waiver thresholds are set exclusively by the issuing bank on its official application page.'
      },
      {
        question: 'How are partner links handled on this calculator page?',
        answer:
          'All outbound buttons route to verified partner campaigns (#Affiliate / #Ad) that may earn a referral commission at zero extra cost to you.'
      }
    ],
    checklist: [
      'Verify official joining fee, renewal fee, and annual spend waiver criteria on the issuing bank application page.',
      'Check monthly cashback caps for food delivery, quick-commerce, and online shopping transactions.',
      'Confirm excluded spend categories (rent, fuel, wallet loads, utilities, EMI) before estimating annual rewards.'
    ]
  },
  {
    slug: 'hdfc-swiggy-vs-axis-credit-card',
    shortSlug: 'hdfc-swiggy-vs-axis',
    aliases: ['hdfc-swiggy-vs-axis'],
    title: 'HDFC Swiggy vs Axis Bank Credit Card — India Partner Comparison & Spend Estimator',
    shortTitle: 'HDFC Swiggy vs Axis Credit Card',
    description:
      'Compare currently active verified Indian card partner programs from HDFC and Axis Bank side by side, model your own illustrative monthly spend, and review official bank terms before applying.',
    sectorSlug: 'entertainment-cards',
    hasEstimator: true,
    estimatorDefaults: {
      spendA: 6000,
      spendB: 8000,
      spendC: 3000,
      ratePercent: 2.5,
      annualFeeINR: 500,
      waiverThresholdINR: 200000
    },
    partnerMatchers: [
      [/hdfc.*swiggy|swiggy.*hdfc/i, /hdfc.*credit|hdfc.*card|hdfc\.bank|hdfcbank/i],
      [/axis.*credit|axis.*card|axis\.bank|axisbank/i]
    ],
    faqs: [
      {
        question: 'Are joining fees, cashback percentages, or bank approval guaranteed here?',
        answer:
          'No. Joining fees, annual renewal waivers, category exclusions, monthly reward caps, and credit approval are determined solely by the issuing bank on the official application page.'
      },
      {
        question: 'How does the interactive spend estimator on this comparison page work?',
        answer:
          'It multiplies your own user-entered monthly spend across dining, entertainment, and shopping by your chosen illustrative reward rate, subtracts any assumed annual fee you set, and shows the breakeven spend before checking official bank terms.'
      },
      {
        question: 'How are outbound links disclosed on this comparison page?',
        answer:
          'All outbound partner buttons route through verified partner affiliate links (#Affiliate / #Ad) that may earn a referral commission at zero extra cost to you.'
      }
    ],
    checklist: [
      'Confirm current joining fee, annual renewal fee, and annual spend waiver threshold directly on the bank application portal.',
      'Check monthly cashback/reward capping rules and excluded merchant categories (rent, fuel, wallet loads, EMI, government bills).',
      'Verify minimum income, credit score, and serviceable Indian pin-code eligibility before submitting an application.',
      'Compare redemption methods (statement credit vs reward points vs partner vouchers) and any redemption processing fees.'
    ]
  },
  {
    slug: 'idfc-first-vs-hdfc-credit-card',
    shortSlug: 'idfc-vs-hdfc',
    aliases: ['idfc-vs-hdfc'],
    title: 'IDFC FIRST vs HDFC Bank Credit Card — India Partner Comparison & Spend Estimator',
    shortTitle: 'IDFC FIRST vs HDFC Credit Card',
    description:
      'Side-by-side factual comparison of currently active IDFC FIRST and HDFC Bank card partner programs in India with an illustrative monthly spend estimator and official T&C verification checklist.',
    sectorSlug: 'entertainment-cards',
    hasEstimator: true,
    estimatorDefaults: {
      spendA: 5000,
      spendB: 10000,
      spendC: 5000,
      ratePercent: 2.0,
      annualFeeINR: 0,
      waiverThresholdINR: 150000
    },
    partnerMatchers: [
      [/idfc.*first|idfc.*card|idfcfirst/i],
      [/hdfc.*credit|hdfc.*card|hdfc.*swiggy|hdfcbank|hdfc\.bank/i]
    ],
    faqs: [
      {
        question: 'Why does this page only display active verified partner campaigns?',
        answer:
          'We strictly publish comparisons backed by currently ACTIVE partner campaigns in our database so links stay live and attributed without placeholder offers.'
      },
      {
        question: 'Can I verify live card features before applying?',
        answer:
          'Yes. Use the tracked official partner links below to review the latest Most Important Terms & Conditions (MITC), fee schedules, and eligibility directly on the issuing bank site.'
      },
      {
        question: 'Does clicking an affiliate link change my card fee or eligibility?',
        answer:
          'No. Tracked #Affiliate links do not add any surcharge or change bank underwriting decisions.'
      }
    ],
    checklist: [
      'Review the issuing bank MITC document for current joining/annual fees and finance charges.',
      'Check domestic/international airport lounge access spend requirements and quarterly caps.',
      'Verify whether rewards expire and check merchant category exclusions for UPI, utilities, and rent.',
      'Ensure your KYC and employment documents match the issuing bank eligibility rules.'
    ]
  },
  {
    slug: 'makemytrip-vs-easemytrip-vs-air-india',
    shortSlug: 'makemytrip-vs-easemytrip',
    aliases: ['makemytrip-vs-easemytrip'],
    title: 'MakeMyTrip vs EaseMyTrip vs Air India — India Flight & Hotel Partner Comparison',
    shortTitle: 'MakeMyTrip vs EaseMyTrip vs Air India',
    description:
      'Compare currently active verified Indian flight and hotel booking partners side by side, estimate your annual travel spend, and check convenience fee and cancellation terms before booking.',
    sectorSlug: 'travel',
    hasEstimator: true,
    estimatorDefaults: {
      spendA: 12000,
      spendB: 8000,
      spendC: 3000,
      ratePercent: 3.5,
      annualFeeINR: 0,
      waiverThresholdINR: 0
    },
    partnerMatchers: [
      [/makemytrip|mmt/i],
      [/easemytrip|emt/i],
      [/air\s*india|airindia|goibibo|cleartrip|indigo|ixigo|yatra/i]
    ],
    faqs: [
      {
        question: 'Why should Indian travelers compare OTAs against direct airline portals?',
        answer:
          'Online travel agencies (OTAs) and direct airline portals can differ on convenience fees, bank promo eligibility, seat/baggage bundles, and rescheduling refunds. Always compare final checkout totals.'
      },
      {
        question: 'Are live airfares or guaranteed discount percentages listed here?',
        answer:
          'No. Airfares and hotel tariffs change in real time. Use the tracked partner links to verify live checkout prices, taxes, convenience fees, and cancellation rules directly on each partner site.'
      },
      {
        question: 'Does the travel spend estimator use guaranteed promo codes?',
        answer:
          'No. It calculates pure illustrative annualized math strictly from the monthly travel budget and assumed savings percentage that you enter.'
      }
    ],
    checklist: [
      'Compare the final payment-screen total including convenience fees, GST, seat selection, and baggage charges.',
      'Verify free-cancellation and date-change penalties before completing checkout.',
      'Check bank card instant-discount terms and minimum booking value thresholds on the partner promo page.',
      'Confirm baggage allowance and web check-in rules directly on the airline or hotel voucher.'
    ]
  },
  {
    slug: 'air-india-vs-mmt',
    shortSlug: 'air-india-vs-mmt',
    aliases: ['air-india-vs-makemytrip'],
    preferShortCanonical: true,
    minPartners: 2,
    title: 'Air India Direct vs MakeMyTrip — Flight Price, Convenience Fee & Savings Comparison',
    shortTitle: 'Air India vs MakeMyTrip',
    description:
      'Compare booking directly on Air India versus MakeMyTrip across final checkout fare, convenience fees, cancellation penalties, and user-adjustable travel savings math.',
    sectorSlug: 'travel',
    hasEstimator: true,
    estimatorDefaults: {
      spendA: 14000,
      spendB: 6000,
      spendC: 2500,
      ratePercent: 4.0,
      annualFeeINR: 0,
      waiverThresholdINR: 0,
      scenarioNote: 'Adjust monthly flight and hotel spend to compare direct airline vs OTA savings before paying convenience fees.'
    },
    partnerMatchers: [
      [/air\s*india|airindia/i, /5622/],
      [/makemytrip|mmt/i, /3801/]
    ],
    faqs: [
      {
        question: 'Should you book domestic or international flights on Air India direct or MakeMyTrip?',
        answer:
          'Compare the final payment screen total on both sites: direct airline bookings can avoid third-party rescheduling markups, while OTAs sometimes run instant bank-card promo codes.'
      },
      {
        question: 'Are live seat fares or guaranteed discounts shown here?',
        answer:
          'No. Airline fares, baggage bundles, and bank issuer offers change dynamically. Click through to the official Air India or MakeMyTrip checkout screen to confirm live totals.'
      }
    ],
    checklist: [
      'Check total fare including seat selection, convenience fee, and GST on both Air India and MakeMyTrip.',
      'Review date-change and refund rules before issuing the ticket.',
      'Verify bank offer minimum spend caps directly on the checkout screen.'
    ]
  },
  {
    slug: 'best-laptops-india',
    shortSlug: 'best-laptops-india',
    aliases: ['laptops-india', 'laptop-buying-guide-india'],
    preferShortCanonical: true,
    minPartners: 1,
    title: 'Best Laptops in India (2026) — Verified Store & Net Price Calculator',
    shortTitle: 'Best Laptops India Calculator',
    description:
      'Model your net laptop budget after bank instant discounts and RAM/SSD upgrade costs, and compare currently active verified Indian electronics retailers before buying.',
    sectorSlug: 'electronics',
    hasEstimator: true,
    estimatorDefaults: {
      spendA: 48000,
      spendB: 4000,
      spendC: 1500,
      ratePercent: 5.0,
      annualFeeINR: 500,
      waiverThresholdINR: 50000,
      scenarioNote:
        'Adjust your laptop price, upgrade/accessory budget, and expected bank-card instant discount percentage to model net checkout cost. No hardware prices or stock are fabricated.'
    },
    partnerMatchers: [
      [/vijay\s*sales|vijaysales|croma|reliance\s*digital|tata\s*cliq|acer|lenovo|dell|hp|samsung|boat|noise|getscreen|havells/i],
      [/croma|reliance\s*digital|vijay\s*sales|tata\s*cliq|acer|lenovo|dell|hp|samsung/i]
    ],
    faqs: [
      {
        question: 'Are specific laptop prices or specs fabricated on this guide?',
        answer:
          'No. Only currently active, verified electronics store campaigns and verified live database offers appear here. Always verify final SKU RAM, SSD, and processor model on the official retailer checkout screen.'
      },
      {
        question: 'What minimum specs should Indian buyers look for in an everyday or coding laptop?',
        answer:
          'Compare at least 16GB RAM (or upgradeable SO-DIMM slot), NVMe SSD storage, an IPS anti-glare 1080p display, USB-C PD charging where supported, and official India onsite warranty.'
      },
      {
        question: 'Can bank card offers reduce effective laptop price at checkout?',
        answer:
          'Many Indian electronics retailers run instant EMI or non-EMI bank discounts on HDFC, Axis, SBI, and IDFC cards. Check the card eligibility terms directly on the retailer payment screen.'
      }
    ],
    checklist: [
      'Confirm whether the laptop includes a full India manufacturer warranty and GST invoice.',
      'Check if RAM is soldered or upgradeable before choosing an 8GB vs 16GB configuration.',
      'Verify open-box delivery inspection policy and dead-on-arrival replacement window on the official store.'
    ]
  },
  {
    slug: 'laptops-under-50000',
    shortSlug: 'laptops-under-50000',
    aliases: ['best-laptops-under-50000'],
    preferShortCanonical: true,
    minPartners: 1,
    title: 'Laptops Under ₹50,000 in India — Budget, EMI & Card Savings Calculator',
    shortTitle: 'Laptops Under ₹50,000 Guide',
    description:
      'Compare verified Indian electronics retailers, calculate instant card-discount breakeven on sub-₹50,000 laptops, and review open-box delivery & warranty checklists before buying.',
    sectorSlug: 'electronics',
    hasEstimator: true,
    estimatorDefaults: {
      spendA: 42000,
      spendB: 2500,
      spendC: 1000,
      ratePercent: 5.0,
      annualFeeINR: 500,
      waiverThresholdINR: 45000,
      scenarioNote:
        'Test a ₹40,000–₹50,000 student or coding laptop budget with accessory costs and assumed instant card savings.'
    },
    partnerMatchers: [
      [/vijay\s*sales|vijaysales|croma|reliance\s*digital|tata\s*cliq|acer|lenovo|dell|hp|samsung|getscreen/i]
    ],
    faqs: [
      {
        question: 'Is a laptop under ₹50,000 good enough for coding, college, and office work?',
        answer:
          'Yes, provided you verify modern multi-core CPUs (Intel Core i3/i5 12th/13th Gen or AMD Ryzen 5 5500U/7520U+), 512GB NVMe SSD, and either 16GB RAM out of the box or a free RAM slot.'
      },
      {
        question: 'Should you wait for bank instant discounts when buying under ₹50,000?',
        answer:
          'Instant bank discounts of ₹2,000–₹4,000 on eligible HDFC, Axis, SBI, or IDFC cards frequently bridge the price gap into a 16GB RAM model. Confirm instant discount eligibility before paying.'
      }
    ],
    checklist: [
      'Verify display panel type (IPS vs TN) and brightness before ordering.',
      'Check no-cost EMI processing fee and GST on interest before selecting EMI.',
      'Confirm return vs brand service-center replacement policy on the merchant checkout page.'
    ]
  },
  {
    slug: 'amazon-vs-flipkart-vs-croma-electronics',
    title: 'Electronics & Appliances Partner Comparison — Verified Indian Stores',
    shortTitle: 'Electronics Store Comparison (India)',
    description:
      'Compare currently active verified Indian electronics and appliance retail partners side by side with official warranty, open-box delivery, and return-policy verification checks.',
    sectorSlug: 'electronics',
    hasEstimator: false,
    partnerMatchers: [
      [/amazon|flipkart|croma|reliance\s*digital|vijay\s*sales|samsung|lenovo|dell|hp|boat|noise/i],
      [/flipkart|croma|reliance\s*digital|vijay\s*sales|samsung|lenovo|dell|hp|boat|noise|tata\s*cliq/i]
    ],
    faqs: [
      {
        question: 'What should buyers check before ordering high-ticket electronics online in India?',
        answer:
          'Verify authorized brand warranty eligibility, open-box delivery inspection rules, seller ratings, and replacement vs service-center return windows directly on the checkout page.'
      },
      {
        question: 'Are live product prices stored permanently on this comparison page?',
        answer:
          'No. Retail prices and stock fluctuate frequently; click through via verified partner links to confirm live pricing and availability on the official store.'
      }
    ],
    checklist: [
      'Verify official manufacturer warranty coverage in India and whether GST invoice is provided.',
      'Check replacement window vs brand service-center-only return policy on the store listing.',
      'Inspect open-box delivery terms for laptops, monitors, TVs, and large appliances.',
      'Compare no-cost EMI processing fees and bank discount caps at final checkout.'
    ]
  },
  {
    slug: 'pepperfry-vs-urban-ladder-home',
    title: 'Home, Furniture & Living Partner Comparison — Verified Indian Stores',
    shortTitle: 'Home & Furniture Partner Comparison',
    description:
      'Compare currently active verified Indian home and furniture partners side by side with installation, delivery pin-code, and warranty verification checks.',
    sectorSlug: 'home-furniture',
    hasEstimator: false,
    partnerMatchers: [
      [/pepperfry|urban\s*ladder|wakefit|sleepycat|ikea|home\s*centre|hometown|fabindia|chumbak/i],
      [/urban\s*ladder|wakefit|sleepycat|ikea|home\s*centre|hometown|pepperfry|nilkamal|godrej/i]
    ],
    faqs: [
      {
        question: 'What hidden costs should shoppers verify when buying furniture online in India?',
        answer:
          'Always verify shipping fees, floor-delivery charges, carpenter assembly charges, and return/cancellation fees on the merchant checkout page before ordering.'
      },
      {
        question: 'How are partners selected for this comparison?',
        answer:
          'Only currently ACTIVE, non-excluded verified affiliate partner campaigns in our database are included.'
      }
    ],
    checklist: [
      'Confirm delivery pin-code serviceability and whether assembly/installation is included.',
      'Measure doorway, lift, and room dimensions against the official product specification sheet.',
      'Check trial periods (for mattresses) and structural warranty terms directly on the partner website.',
      'Verify cancellation and damaged-in-transit replacement procedures prior to checkout.'
    ]
  }
];

interface CachedComparisonCatalog {
  pages: ComparisonPageData[];
  bySlug: Map<string, ComparisonPageData>;
  expiresAt: number;
}

const COMPARISON_CACHE_TTL_MS = 180_000; // 3 minutes
let cachedComparisonCatalog: CachedComparisonCatalog | null = null;
let comparisonDbQueryCount = 0;

export function clearCampaignComparisonCache(): void {
  cachedComparisonCatalog = null;
  comparisonDbQueryCount = 0;
}

export function getCampaignComparisonDbQueryCount(): number {
  return comparisonDbQueryCount;
}

function escapeHtml(val: unknown): string {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeSubId(raw: string): string {
  return String(raw || '')
    .toLowerCase()
    .replace(/[^a-z0-9_]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64);
}

function slugifyPartnerToken(raw: string): string {
  return String(raw || '')
    .toLowerCase()
    .replace(/\b(cpl|cps|cpa|cpi|india|in|official|campaign|affiliate|program|store|online)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 28);
}

function toIsoDate(raw?: string | null): string {
  if (!raw) return new Date().toISOString().slice(0, 10);
  const parsed = Date.parse(String(raw));
  if (Number.isFinite(parsed)) {
    return new Date(parsed).toISOString().slice(0, 10);
  }
  const m = String(raw).match(/^(\d{4}-\d{2}-\d{2})/);
  return m ? m[1] : new Date().toISOString().slice(0, 10);
}

export function isExcludedComparisonSlug(slug: string): boolean {
  const clean = String(slug || '').toLowerCase().trim();
  if (!clean) return false;
  return isExcludedHealthSkincareMerchant({
    name: clean.replace(/-/g, ' '),
    category: clean.replace(/-/g, ' '),
    merchant_domain: clean
  });
}

function buildTrackedCampaignUrl(
  campaignId: string,
  compareSlug: string,
  utm?: { utmSource?: string; utmMedium?: string; utmCampaign?: string; shortCode?: ShortAttributionCode | null }
): string {
  const subid = sanitizeSubId(`compare_${compareSlug}`);
  const params = new URLSearchParams();
  params.set('subid', subid);
  const shortCode = utm?.shortCode || resolveShortAttributionCode(null, utm).code;
  if (shortCode) {
    params.set('r', shortCode);
  } else if (utm?.utmSource || utm?.utmMedium || utm?.utmCampaign) {
    params.set('r', inferShortCodeFromUtm(utm));
  } else {
    params.set('r', 's');
  }
  return `/go/campaign/${encodeURIComponent(campaignId)}?${params.toString()}`;
}

function inferShortCodeFromUtm(utm?: { utmSource?: string; utmMedium?: string; utmCampaign?: string }): ShortAttributionCode {
  const src = String(utm?.utmSource || '').toLowerCase();
  if (src.includes('google')) return 'g';
  if (src.includes('bing') || src.includes('indexnow')) return 'b';
  if (src.includes('telegram')) return 'tg';
  return 's';
}

function toComparedCampaignItem(row: any, compareSlug: string): ComparedCampaignItem | null {
  if (!row || isExcludedHealthSkincareMerchant(row)) return null;
  const campaignId = String(row.campaign_id || '').trim();
  const rawName = String(row.name || '').trim();
  const domain = normalizeMerchantDomain(row.merchant_domain);
  if (!campaignId || !rawName || !domain) return null;
  const isAndroidAppOnly =
    campaignId === '80705' ||
    /play\.google\.com/i.test(domain) ||
    /\b(?:android|ios)\s*app\b/i.test(rawName);
  const name =
    isAndroidAppOnly && !/\((?:android|ios)\s*app\s*install\)/i.test(rawName)
      ? `${rawName.replace(/\s*\(Android App Install\)\s*/i, '').trim()} (Android App Install)`
      : rawName;
  const payoutModel = row.payout_model ? String(row.payout_model).toUpperCase() : null;
  const payoutInfo = parsePayoutWithUnit(row.payout_rate ?? row.payoutRate, payoutModel);
  return {
    campaignId,
    name,
    merchantDomain: domain,
    category: String(row.category || 'Verified Partner').trim(),
    payoutModel,
    payoutUnit: payoutInfo.payoutUnit,
    payoutValue: payoutInfo.payoutValue,
    payoutDisplay: payoutInfo.payoutDisplay,
    cookieDays: Number.isFinite(Number(row.cookie_days)) && Number(row.cookie_days) > 0 ? Number(row.cookie_days) : null,
    updatedAt: row.updated_at ? String(row.updated_at) : null,
    trackedGoUrl: buildTrackedCampaignUrl(campaignId, compareSlug),
    isAndroidAppOnly
  };
}

function sortWebPartnersFirst(items: ComparedCampaignItem[]): ComparedCampaignItem[] {
  return [...items].sort((a, b) => Number(Boolean(a.isAndroidAppOnly)) - Number(Boolean(b.isAndroidAppOnly)));
}

async function fetchActiveRelatedDealsForComparisons(): Promise<ComparisonRelatedDeal[]> {
  const sql = `SELECT id, slug, canonical_slug, title, brand, merchant, category, sector_code, current_price_inr, availability, product_url
               FROM public_deals
               WHERE availability = 'IN_STOCK' AND product_verified = 1 AND is_monetizable = 1 AND current_price_inr > 0
               ORDER BY last_verified_at DESC, updated_at DESC
               LIMIT 30`;
  let rows: any[] = [];
  try {
    if (isProduction() && !process.env.VITEST) {
      rows = await D1RevenueRepository.getInstance().query<any>('public_deals', sql, []);
    } else {
      rows = getDb().prepare(sql).all() as any[];
    }
  } catch {
    rows = [];
  }
  const out: ComparisonRelatedDeal[] = [];
  for (const r of rows) {
    if (!r || isExcludedHealthSkincareMerchant(r) || isProhibitedHealthSkincareSupplementDeal(r)) continue;
    const price = Number(r.current_price_inr || 0);
    if (!Number.isFinite(price) || price <= 0) continue;
    const slug = String(r.canonical_slug || r.slug || r.id || '').trim();
    if (!slug) continue;
    const code = String(r.sector_code || '').toUpperCase();
    const sectorSlug =
      code === 'SECTOR_D_TRAVEL' ? 'travel' :
      code === 'SECTOR_E_SOFTWARE' ? 'saas-tools' :
      code === 'SECTOR_C_HOME_APPLIANCES' || code === 'SECTOR_E_HOME_APPLIANCES' ? 'home-furniture' :
      code === 'SECTOR_B_ELECTRONICS' ? 'electronics' :
      code === 'SECTOR_D_FASHION_LIFESTYLE' || code === 'SECTOR_G_LIFESTYLE' ? 'fashion' : 'entertainment-cards';
    out.push({
      id: String(r.id || slug),
      title: String(r.title || '').trim(),
      merchant: String(r.merchant || '').trim(),
      currentPriceINR: price,
      href: `/deals/sector/${sectorSlug}`,
      category: String(r.category || 'Verified Deal').trim(),
      sectorSlug,
      ...(r.brand ? { brand: String(r.brand) } : {}),
      ...(r.availability ? { availability: String(r.availability) } : {}),
      ...(r.sector_code ? { sector_code: String(r.sector_code) } : {})
    } as ComparisonRelatedDeal);
  }
  return out;
}

async function fetchActiveCampaignRowsForComparisons(): Promise<any[]> {
  comparisonDbQueryCount += 1;
  const sql = `SELECT campaign_id, name, merchant_domain, status, payout_model, payout_rate, cookie_days, category, updated_at
               FROM cuelinks_campaigns
               WHERE status IN ('ACTIVE', 'active')
               ORDER BY updated_at DESC
               LIMIT 180`;
  try {
    if (isProduction() && !process.env.VITEST) {
      return await D1RevenueRepository.getInstance().query<any>('cuelinks_campaigns', sql, []);
    }
    return getDb().prepare(sql).all() as any[];
  } catch {
    return [];
  }
}

function buildGenericFaqs(sectorLabel: string, partnerNames: string[]): Array<{ question: string; answer: string }> {
  const namesText = partnerNames.slice(0, 3).join(' and ');
  return [
    {
      question: `How does this ${namesText} comparison stay accurate?`,
      answer: `Every partner listed on this ${sectorLabel} decision page is sourced strictly from currently ACTIVE verified affiliate campaigns in our database, with zero fabricated fees, discounts, or approval odds.`
    },
    {
      question: 'Where should I verify final pricing, fees, and eligibility?',
      answer:
        'Always review live prices, convenience or annual fees, eligibility rules, and cancellation terms directly on the official partner checkout or application page before completing a transaction.'
    },
    {
      question: 'Are outbound links affiliate links?',
      answer:
        'Yes (#Affiliate / #Ad). Clicking a verified partner link may earn us a referral commission at zero extra cost to you.'
    }
  ];
}

function buildGenericChecklist(sectorSlug: EvergreenSectorSlug): string[] {
  if (sectorSlug === 'entertainment-cards') {
    return [
      'Verify official joining fee, annual renewal fee, and waiver milestones directly on the issuing bank portal.',
      'Check monthly cashback caps and excluded spend categories (rent, fuel, wallet loads, utilities).',
      'Confirm credit eligibility and serviceable Indian pin codes before applying.'
    ];
  }
  if (sectorSlug === 'travel') {
    return [
      'Compare total payable amount after convenience fees, taxes, seat selection, and baggage add-ons.',
      'Check cancellation and rescheduling refund policies before paying.',
      'Verify official bank promo minimum spend thresholds on the partner checkout screen.'
    ];
  }
  return [
    'Verify live checkout price, delivery charges, and pin-code serviceability on the official store.',
    'Confirm brand warranty coverage and return/replacement window before paying.',
    'Review any bank card or merchant offer conditions directly on the official checkout page.'
  ];
}

export async function loadAllActiveComparisonPages(options?: {
  useCache?: boolean;
}): Promise<ComparisonPageData[]> {
  const allowCache = options?.useCache !== undefined ? options.useCache : !process.env.VITEST;
  if (allowCache && cachedComparisonCatalog && Date.now() < cachedComparisonCatalog.expiresAt) {
    return cachedComparisonCatalog.pages;
  }

  const rawRows = await fetchActiveCampaignRowsForComparisons();
  const compliantRows = (rawRows || []).filter((r) => !isExcludedHealthSkincareMerchant(r));
  const groupedBySector: Map<TrendSectorCode, RankedSectorCampaign<any>[]> = groupAndRankCampaignsBySector(compliantRows);
  const getSectorRows = (sectorSlug: string): any[] => {
    const hub = getSectorHubBySlug(sectorSlug);
    if (!hub) return [];
    const codes: TrendSectorCode[] = [hub.sectorCode, ...(hub.additionalSectorCodes || [])];
    const seen = new Set<string>();
    const out: any[] = [];
    for (const code of codes) {
      for (const ranked of groupedBySector.get(code) || []) {
        const row = ranked?.campaign;
        const cid = String(row?.campaign_id || '');
        if (!cid || seen.has(cid)) continue;
        seen.add(cid);
        out.push(row);
      }
    }
    return out;
  };
  const pages: ComparisonPageData[] = [];
  const usedSlugs = new Set<string>();

  // 1. Resolve curated evergreen high-intent comparison blueprints against currently ACTIVE campaigns
  for (const bp of CURATED_COMPARISON_BLUEPRINTS) {
    const sectorBucket = getSectorRows(bp.sectorSlug);
    const pool = sectorBucket.length > 0 ? sectorBucket : compliantRows;
    const matchedRows: any[] = [];
    const seenIds = new Set<string>();

    for (const matcherGroup of bp.partnerMatchers) {
      let found: any = null;
      for (const rx of matcherGroup) {
        found = pool.find((r) => {
          const cid = String(r.campaign_id || '');
          if (!cid || seenIds.has(cid)) return false;
          const hay = `${r.name || ''} ${r.merchant_domain || ''} ${r.category || ''}`;
          return rx.test(hay);
        });
        if (found) break;
      }
      if (found) {
        seenIds.add(String(found.campaign_id));
        matchedRows.push(found);
      }
    }

    const minRequired = bp.minPartners ?? 2;
    if (matchedRows.length >= minRequired) {
      const items = sortWebPartnersFirst(
        matchedRows
          .map((r) => toComparedCampaignItem(r, bp.slug))
          .filter((x): x is ComparedCampaignItem => Boolean(x))
      );
      if (items.length >= minRequired) {
        const hub = getSectorHubBySlug(bp.sectorSlug);
        const latestDate = items
          .map((it) => toIsoDate(it.updatedAt))
          .sort()
          .slice(-1)[0] || new Date().toISOString().slice(0, 10);
        const effectiveShort = bp.shortSlug || bp.slug;

        pages.push({
          slug: bp.slug,
          shortSlug: effectiveShort,
          aliases: bp.aliases || [],
          canonicalShortPath: `/c/${effectiveShort}`,
          title: bp.title,
          shortTitle: bp.shortTitle,
          description: bp.description,
          sectorSlug: bp.sectorSlug,
          sectorLabel: hub?.shortLabel || bp.sectorSlug,
          hasEstimator: bp.hasEstimator,
          estimatorDefaults: bp.estimatorDefaults,
          partnerCount: items.length,
          partnerNames: items.map((i) => i.name),
          lastmod: latestDate,
          urlPath: bp.preferShortCanonical ? `/c/${effectiveShort}` : `/compare/${bp.slug}`,
          campaigns: items,
          youtubeReviews: [],
          merchantFacts: [],
          relatedComparisons: [],
          faqs: bp.faqs,
          checklist: bp.checklist
        });
        usedSlugs.add(bp.slug);
        usedSlugs.add(effectiveShort);
      }
    }
  }

  // 2. Dynamically build top high-payout pairs from active non-excluded D1 campaigns across priority sectors
  const dynamicSectors: EvergreenSectorSlug[] = ['entertainment-cards', 'travel', 'electronics', 'home-furniture'];
  for (const sectorSlug of dynamicSectors) {
    const bucket = getSectorRows(sectorSlug).filter((r) => !isExcludedHealthSkincareMerchant(r));
    if (bucket.length < 2) continue;

    // Pick distinct merchant domains for clean head-to-head pairs
    const distinctByDomain: any[] = [];
    const seenDomains = new Set<string>();
    for (const row of bucket) {
      const dom = normalizeMerchantDomain(row.merchant_domain);
      if (!dom || seenDomains.has(dom)) continue;
      seenDomains.add(dom);
      distinctByDomain.push(row);
      if (distinctByDomain.length >= 4) break;
    }

    if (distinctByDomain.length >= 2) {
      const pair = distinctByDomain.slice(0, 2);
      const t1 = slugifyPartnerToken(pair[0].name || pair[0].merchant_domain);
      const t2 = slugifyPartnerToken(pair[1].name || pair[1].merchant_domain);
      const dynSlug = `${t1}-vs-${t2}`;
      if (t1 && t2 && t1 !== t2 && !usedSlugs.has(dynSlug) && !isExcludedComparisonSlug(dynSlug)) {
        const items = pair
          .map((r) => toComparedCampaignItem(r, dynSlug))
          .filter((x): x is ComparedCampaignItem => Boolean(x));
        if (items.length >= 2) {
          const hub = getSectorHubBySlug(sectorSlug);
          const sectorLabel = hub?.shortLabel || sectorSlug;
          const latestDate = items
            .map((it) => toIsoDate(it.updatedAt))
            .sort()
            .slice(-1)[0] || new Date().toISOString().slice(0, 10);
          pages.push({
            slug: dynSlug,
            title: `${items[0].name} vs ${items[1].name} — Verified ${sectorLabel} Comparison (India)`,
            shortTitle: `${items[0].name} vs ${items[1].name}`,
            description: `Compare currently active verified Indian partner programs ${items[0].name} and ${items[1].name} in ${sectorLabel} with official verification checks and tracked affiliate links.`,
            sectorSlug,
            sectorLabel,
            hasEstimator: sectorSlug === 'entertainment-cards' || sectorSlug === 'travel',
            partnerCount: items.length,
            partnerNames: items.map((i) => i.name),
            lastmod: latestDate,
            urlPath: `/compare/${dynSlug}`,
            campaigns: items,
            youtubeReviews: [],
            merchantFacts: [],
            relatedComparisons: [],
            faqs: buildGenericFaqs(sectorLabel, items.map((i) => i.name)),
            checklist: buildGenericChecklist(sectorSlug)
          });
          usedSlugs.add(dynSlug);
        }
      }
    }
  }

  // 3. Materialize stored Google Suggest long-tail question/calculator seeds linked to currently ACTIVE D1 campaigns
  try {
    const activeById = new Map<string, any>();
    for (const r of compliantRows) {
      if (r?.campaign_id) activeById.set(String(r.campaign_id), r);
    }
    const storedSeeds = await loadPersistedLongTailComparisonSeeds();
    for (const seed of storedSeeds) {
      if (!seed?.slug || usedSlugs.has(seed.slug) || isExcludedComparisonSlug(seed.slug)) continue;
      if (isProhibitedHealthSkincareSupplementDeal({ title: seed.question, name: seed.question, category: seed.sectorSlug })) {
        continue;
      }
      const linkedRows = (seed.campaignIds || [])
        .map((cid) => activeById.get(String(cid)))
        .filter(Boolean);
      if (linkedRows.length === 0) continue;
      const items = linkedRows
        .map((r) => toComparedCampaignItem(r, seed.slug))
        .filter((x): x is ComparedCampaignItem => Boolean(x));
      if (items.length === 0) continue;
      const sortedItems = sortWebPartnersFirst(items);

      const hub = getSectorHubBySlug(seed.sectorSlug);
      const sectorLabel = hub?.shortLabel || seed.sectorSlug;
      const latestDate =
        items.map((it) => toIsoDate(it.updatedAt)).sort().slice(-1)[0] ||
        toIsoDate(seed.updatedAt);

      pages.push({
        slug: seed.slug,
        shortSlug: seed.slug,
        canonicalShortPath: `/c/${seed.slug}`,
        title: seed.title,
        shortTitle: seed.shortTitle,
        description: seed.description,
        sectorSlug: seed.sectorSlug,
        sectorLabel,
        hasEstimator: true,
        estimatorDefaults: seed.estimatorDefaults,
        questionQuery: seed.question,
        partnerCount: sortedItems.length,
        partnerNames: sortedItems.map((i) => i.name),
        lastmod: latestDate,
        urlPath: `/c/${seed.slug}`,
        campaigns: sortedItems,
        youtubeReviews: [],
        merchantFacts: [],
        relatedComparisons: [],
        faqs: seed.faqs || buildGenericFaqs(sectorLabel, items.map((i) => i.name)),
        checklist: buildGenericChecklist(seed.sectorSlug)
      });
      usedSlugs.add(seed.slug);
    }
  } catch {}

  // Attach cached D1 YouTube reviews + cached Firecrawl official merchant facts (zero live SSR HTTP calls!)
  const reviewsBySector = new Map<EvergreenSectorSlug, YouTubeReview[]>();
  const uniqueSectors = Array.from(new Set(pages.map((p) => p.sectorSlug)));
  const allCampaignIds = Array.from(
    new Set(pages.flatMap((p) => p.campaigns.map((c) => c.campaignId)))
  );
  const [merchantFactsMap, relatedDealsPool, cachedVerdictsMap] = await Promise.all([
    FirecrawlAdapter.getInstance()
      .getCachedMerchantOfferFactsByCampaignIds(allCampaignIds)
      .catch(() => new Map<string, FirecrawlMerchantOfferFact>()),
    fetchActiveRelatedDealsForComparisons().catch(() => [] as ComparisonRelatedDeal[]),
    getCachedBuyerVerdictsMap(pages.map((p) => p.shortSlug || p.slug)).catch(
      () => new Map<string, BuyerVerdictResult>()
    ),
    ...uniqueSectors.map(async (sec) => {
      try {
        const secTargets = pages
          .filter((p) => p.sectorSlug === sec)
          .flatMap((p) =>
            p.campaigns.map((c) => ({
              id: `camp_${c.campaignId}`,
              title: c.name,
              brand: c.name
            }))
          )
          .slice(0, 8);
        const revs = await YouTubeReviewEnricher.getInstance().getCachedReviewsForSector(sec, secTargets);
        reviewsBySector.set(sec, (revs || []).slice(0, 4));
      } catch {
        reviewsBySector.set(sec, []);
      }
    })
  ]);

  const enricher = YouTubeReviewEnricher.getInstance();
  const pageReviewsList = await Promise.all(
    pages.map((p) =>
      enricher
        .getCachedReviewsForKeywords({
          targetIds: [
            `compare:${p.slug}`,
            `sector_hub:${p.sectorSlug}`,
            ...p.campaigns.map((c) => `camp_${c.campaignId}`)
          ],
          keywords: [p.shortTitle, p.title, ...p.campaigns.map((c) => c.name)],
          sectorSlug: p.sectorSlug,
          limit: 3
        })
        .catch(() => [])
    )
  );

  const summaries: ComparisonPageSummary[] = pages.map((p) => ({
    slug: p.slug,
    shortSlug: p.shortSlug || p.slug,
    aliases: p.aliases,
    canonicalShortPath: p.canonicalShortPath || `/c/${p.shortSlug || p.slug}`,
    title: p.title,
    shortTitle: p.shortTitle,
    description: p.description,
    sectorSlug: p.sectorSlug,
    sectorLabel: p.sectorLabel,
    hasEstimator: p.hasEstimator,
    estimatorDefaults: p.estimatorDefaults,
    questionQuery: p.questionQuery,
    partnerCount: p.partnerCount,
    partnerNames: p.partnerNames,
    lastmod: p.lastmod,
    urlPath: p.urlPath
  }));

  const bySlug = new Map<string, ComparisonPageData>();
  for (let idx = 0; idx < pages.length; idx++) {
    const page = pages[idx];
    const specificReviews = pageReviewsList[idx] || [];
    page.youtubeReviews = specificReviews.length > 0 ? specificReviews : (reviewsBySector.get(page.sectorSlug) || []);
    page.merchantFacts = page.campaigns
      .map((c) => merchantFactsMap.get(c.campaignId))
      .filter((f): f is FirecrawlMerchantOfferFact => Boolean(f));
    page.relatedComparisons = summaries.filter((s) => s.slug !== page.slug).slice(0, 6);
    const isLaptopPage = /laptop/i.test(`${page.slug} ${page.shortSlug || ''}`);
    const matchingSectorDeals = isLaptopPage
      ? relatedDealsPool.filter((d) => isStrictVerifiedLaptopDeal(d))
      : relatedDealsPool.filter((d) => d.sectorSlug === page.sectorSlug);
    page.relatedDeals = (isLaptopPage ? matchingSectorDeals : matchingSectorDeals.length > 0 ? matchingSectorDeals : relatedDealsPool).slice(0, 4);
    const minRelatedPrice = page.relatedDeals.length > 0
      ? Math.min(...page.relatedDeals.map((d) => Number(d.currentPriceINR || 0)).filter((n) => n > 0))
      : null;
    const verdictKey = String(page.shortSlug || page.slug).toLowerCase();
    page.buyerVerdict =
      cachedVerdictsMap.get(verdictKey) ||
      buildDeterministicBuyerVerdict({
        slug: verdictKey,
        title: page.title,
        sectorLabel: page.sectorLabel,
        partnerNames: page.partnerNames,
        minPriceINR: Number.isFinite(minRelatedPrice) ? minRelatedPrice : null
      });
    bySlug.set(page.slug, page);
    if (page.shortSlug) bySlug.set(page.shortSlug, page);
    for (const alias of page.aliases || []) bySlug.set(alias, page);
  }

  cachedComparisonCatalog = {
    pages,
    bySlug,
    expiresAt: Date.now() + COMPARISON_CACHE_TTL_MS
  };
  return pages;
}

export async function getComparisonSummariesForSector(
  sectorSlug?: EvergreenSectorSlug,
  limit = 6,
  options?: { useCache?: boolean }
): Promise<ComparisonPageSummary[]> {
  const all = await loadAllActiveComparisonPages(options);
  const filtered = sectorSlug ? all.filter((p) => p.sectorSlug === sectorSlug) : all;
  return filtered.slice(0, limit).map((p) => ({
    slug: p.slug,
    shortSlug: p.shortSlug || p.slug,
    aliases: p.aliases,
    canonicalShortPath: p.canonicalShortPath || `/c/${p.shortSlug || p.slug}`,
    title: p.title,
    shortTitle: p.shortTitle,
    description: p.description,
    sectorSlug: p.sectorSlug,
    sectorLabel: p.sectorLabel,
    hasEstimator: p.hasEstimator,
    estimatorDefaults: p.estimatorDefaults,
    questionQuery: p.questionQuery,
    partnerCount: p.partnerCount,
    partnerNames: p.partnerNames,
    lastmod: p.lastmod,
    urlPath: p.urlPath
  }));
}

export async function loadComparisonPageBySlug(
  slug: string,
  options?: {
    shortCode?: ShortAttributionCode | null;
    utm?: { utmSource?: string; utmMedium?: string; utmCampaign?: string };
    useCache?: boolean;
  }
): Promise<{ excluded: boolean; page: ComparisonPageData | null; canonicalShortSlug?: string; isAliasRoute?: boolean }> {
  const cleanSlug = String(slug || '').toLowerCase().trim().replace(/\.html$/i, '');
  if (!cleanSlug) return { excluded: false, page: null };
  if (isExcludedComparisonSlug(cleanSlug)) {
    return { excluded: true, page: null };
  }

  const all = await loadAllActiveComparisonPages({ useCache: options?.useCache });
  const matched =
    all.find(
      (p) =>
        p.slug === cleanSlug ||
        p.shortSlug === cleanSlug ||
        (Array.isArray(p.aliases) && p.aliases.includes(cleanSlug))
    ) || null;
  if (!matched) {
    return { excluded: false, page: null };
  }

  const canonicalShortSlug = matched.shortSlug || matched.slug;
  const isAliasRoute = cleanSlug !== canonicalShortSlug;

  if (options?.shortCode || options?.utm?.utmSource || options?.utm?.utmMedium || options?.utm?.utmCampaign) {
    const resolvedShort = resolveShortAttributionCode(options.shortCode, options.utm);
    return {
      excluded: false,
      canonicalShortSlug,
      isAliasRoute,
      page: {
        ...matched,
        campaigns: matched.campaigns.map((c) => ({
          ...c,
          trackedGoUrl: buildTrackedCampaignUrl(c.campaignId, matched.slug, {
            shortCode: resolvedShort.code,
            utmSource: resolvedShort.utmSource,
            utmMedium: resolvedShort.utmMedium,
            utmCampaign: resolvedShort.utmCampaign
          })
        }))
      }
    };
  }
  return { excluded: false, page: matched, canonicalShortSlug, isAliasRoute };
}

export function renderCampaignComparisonHtml(
  data: ComparisonPageData,
  options?: {
    siteUrl?: string;
    siteName?: string;
    canonicalBasePath?: '/c' | '/compare';
    shortCode?: ShortAttributionCode | null;
    utm?: { utmSource?: string; utmMedium?: string; utmCampaign?: string };
  }
): string {
  const siteUrl = (options?.siteUrl || getCanonicalBaseUrl()).replace(/\/+$/, '');
  const isCardOrFinancePage =
    data.sectorSlug === 'entertainment-cards' ||
    data.sectorSlug === 'finance-cards' ||
    /\b(card|hdfc|axis|idfc|sbi|icici|credit)\b/i.test(data.slug);
  const rawSiteName = sanitizeConsumerBrandName(options?.siteName || process.env.PUBLIC_SITE_NAME);
  const siteName = isCardOrFinancePage
    ? (/\b(deals?|coupons?)\b/i.test(rawSiteName)
        ? 'India Editorial Card Fee-Breakeven & Comparison Guide'
        : rawSiteName)
    : rawSiteName;
  const effectiveBasePath = options?.canonicalBasePath || (data.urlPath?.startsWith('/c/') ? '/c' : '/compare');
  const effectiveSlug = effectiveBasePath === '/c' ? (data.shortSlug || data.slug) : data.slug;
  const canonicalUrl = `${siteUrl}${effectiveBasePath}/${encodeURIComponent(effectiveSlug)}`;
  const sectionParentUrl = isCardOrFinancePage
    ? `${siteUrl}/compare`
    : `${siteUrl}/deals/sector/${encodeURIComponent(data.sectorSlug)}`;
  const sectionParentHref = isCardOrFinancePage
    ? '/compare'
    : `/deals/sector/${encodeURIComponent(data.sectorSlug)}`;
  const sectionParentLabel = isCardOrFinancePage ? 'Card Calculators & Comparisons' : data.sectorLabel;
  const ogImageUrl = `${siteUrl}/og/compare/${encodeURIComponent(data.slug)}.svg`;
  const resolvedAttr = resolveShortAttributionCode(options?.shortCode, options?.utm);
  const safeUtmSource = String(options?.utm?.utmSource || resolvedAttr.utmSource || 'compare_page').slice(0, 64);
  const safeUtmMedium = String(options?.utm?.utmMedium || resolvedAttr.utmMedium || 'organic').slice(0, 64);
  const safeUtmCampaign = String(options?.utm?.utmCampaign || resolvedAttr.utmCampaign || sanitizeSubId(`compare_${effectiveSlug}`)).slice(0, 64);
  const est = data.estimatorDefaults || {
    spendA: data.sectorSlug === 'travel' ? 12000 : 6000,
    spendB: data.sectorSlug === 'travel' ? 8000 : 8000,
    spendC: 3000,
    ratePercent: data.sectorSlug === 'travel' ? 3.5 : 2.0,
    annualFeeINR: data.sectorSlug === 'travel' ? 0 : 500,
    waiverThresholdINR: 200000
  };
  const initAnnualTotal = (est.spendA + est.spendB + est.spendC) * 12;
  const initGrossVal = Math.round(initAnnualTotal * (est.ratePercent / 100));
  const initFee = est.annualFeeINR ?? 0;
  const initNetVal = initGrossVal - initFee;

  const jsonLdGraph: any[] = [
    {
      '@type': 'BreadcrumbList',
      itemListElement: [
        { '@type': 'ListItem', position: 1, name: siteName, item: `${siteUrl}/` },
        { '@type': 'ListItem', position: 2, name: sectionParentLabel, item: sectionParentUrl },
        { '@type': 'ListItem', position: 3, name: data.shortTitle, item: canonicalUrl }
      ]
    },
    {
      '@type': 'ItemList',
      name: data.title,
      url: canonicalUrl,
      numberOfItems: data.campaigns.length,
      itemListElement: data.campaigns.map((c, idx) => ({
        '@type': 'ListItem',
        position: idx + 1,
        name: c.name,
        url: `${siteUrl}${c.trackedGoUrl}`
      }))
    },
    {
      '@type': 'FAQPage',
      mainEntity: data.faqs.map((f) => ({
        '@type': 'Question',
        name: f.question,
        acceptedAnswer: {
          '@type': 'Answer',
          text: f.answer
        }
      }))
    }
  ];

  if (data.hasEstimator) {
    jsonLdGraph.push({
      '@type': 'WebApplication',
      name: `${data.shortTitle} Spend & Savings Estimator`,
      url: `${canonicalUrl}#spend-estimator`,
      applicationCategory: 'FinanceApplication',
      operatingSystem: 'Web',
      offers: {
        '@type': 'Offer',
        price: '0',
        priceCurrency: 'INR'
      },
      description: 'Zero-login interactive client-side spend scenario estimator (illustrative user-entered inputs only).'
    });
  }

  const jsonLdString = JSON.stringify({
    '@context': 'https://schema.org',
    '@graph': jsonLdGraph
  }).replace(/</g, '\\u003c');

  const navSectorLinks = EVERGREEN_SECTOR_HUBS.map((hub) => {
    const active = hub.slug === data.sectorSlug ? ' class="pill active"' : ' class="pill"';
    return `<a href="/deals/sector/${escapeHtml(hub.slug)}"${active}>${escapeHtml(hub.shortLabel)}</a>`;
  }).join('\n      ');

  const comparisonTableHtml = `
    <section class="section" aria-labelledby="side-by-side-heading">
      <div class="section-head">
        <h2 id="side-by-side-heading">Side-by-Side Verified Partner Summary (${data.campaigns.length} Active Official Partners)</h2>
        <span class="disclosure-chip">#Affiliate &bull; #Ad &bull; Verified Official Partner Links</span>
      </div>
      <div class="table-wrap">
        <table class="compare-table">
          <thead>
            <tr>
              <th>Verified Partner Campaign</th>
              <th>Official Domain</th>
              <th>Status &amp; Tracking Window</th>
              <th>Verification Note</th>
              <th>Official Partner Link</th>
            </tr>
          </thead>
          <tbody>
            ${data.campaigns
              .map(
                (c) => `<tr>
              <td>
                <strong>${escapeHtml(c.name)}</strong>
                ${c.isAndroidAppOnly ? '<div class="est-kpi-note">Mobile Play Store app install link &mdash; desktop visitors can use web partners listed above.</div>' : ''}
              </td>
              <td><code>${escapeHtml(c.merchantDomain)}</code></td>
              <td><span class="badge-live">ACTIVE</span>${c.cookieDays ? ` &bull; ${c.cookieDays}d window` : ''}</td>
              <td class="muted-cell">Verify current fees, reward caps &amp; official T&amp;C on the partner site before applying or paying.</td>
              <td>
                <a
                  href="${escapeHtml(c.trackedGoUrl)}"
                  target="_blank"
                  rel="sponsored nofollow noopener noreferrer"
                  class="btn btn-primary"
                >${c.isAndroidAppOnly ? `Install ${escapeHtml(c.name.replace(/\s*\(Android App Install\)/i, ''))} (Android App)` : `Visit ${escapeHtml(c.name)} (#Affiliate)`} &rarr;</a>
              </td>
            </tr>`
              )
              .join('')}
          </tbody>
        </table>
      </div>
    </section>`;

  const estimatorHtml = data.hasEstimator
    ? `
    <section class="section estimator-card" id="spend-estimator" aria-labelledby="estimator-heading">
      <div class="section-head">
        <div>
          <span class="trend-badge">Interactive Client-Side Estimator &bull; Illustrative User Scenario Only</span>
          <h2 id="estimator-heading">${
            data.sectorSlug === 'travel'
              ? 'Illustrative Annual Travel Spend Estimator'
              : 'Illustrative Monthly Card & Dining Spend Estimator'
          }</h2>
          <p class="card-desc">
            ${escapeHtml(est.scenarioNote || 'Adjust your monthly spend, assumed reward rate, and annual fee below. User-adjustable scenario math only — verify official fees, caps, and exclusions on the partner site.')}
          </p>
        </div>
      </div>
      <div class="estimator-grid">
        <div class="estimator-inputs">
          <div class="est-field">
            <div class="est-head">
              <label for="cmp-spend-a">${
                data.sectorSlug === 'travel' ? 'Monthly Flights Spend (₹)' : 'Monthly Dining & Quick-Commerce Spend (₹)'
              }</label>
              <span class="est-val" id="cmp-spend-a-val">₹${est.spendA.toLocaleString('en-IN')}</span>
            </div>
            <input type="range" id="cmp-spend-a" min="0" max="50000" step="500" value="${est.spendA}">
          </div>
          <div class="est-field">
            <div class="est-head">
              <label for="cmp-spend-b">${
                data.sectorSlug === 'travel' ? 'Monthly Hotels & Stays Spend (₹)' : 'Monthly Online Shopping & Bills Spend (₹)'
              }</label>
              <span class="est-val" id="cmp-spend-b-val">₹${est.spendB.toLocaleString('en-IN')}</span>
            </div>
            <input type="range" id="cmp-spend-b" min="0" max="100000" step="500" value="${est.spendB}">
          </div>
          <div class="est-field">
            <div class="est-head">
              <label for="cmp-spend-c">${
                data.sectorSlug === 'travel' ? 'Monthly Transit, Cabs & Lounge Add-ons (₹)' : 'Monthly Groceries, Fuel & Other Spend (₹)'
              }</label>
              <span class="est-val" id="cmp-spend-c-val">₹${est.spendC.toLocaleString('en-IN')}</span>
            </div>
            <input type="range" id="cmp-spend-c" min="0" max="50000" step="500" value="${est.spendC}">
          </div>
          <div class="est-field">
            <div class="est-head">
              <label for="cmp-rate">Your Assumed Illustrative Reward / Discount Rate (%)</label>
              <span class="est-val" id="cmp-rate-val">${est.ratePercent.toFixed(1)}%</span>
            </div>
            <input type="range" id="cmp-rate" min="0.5" max="10" step="0.5" value="${est.ratePercent}">
          </div>
          <div class="est-field">
            <div class="est-head">
              <label for="cmp-fee">Assumed Annual Fee / Convenience Cost (₹, User-Adjustable)</label>
              <span class="est-val" id="cmp-fee-val">₹${initFee.toLocaleString('en-IN')}</span>
            </div>
            <input type="range" id="cmp-fee" min="0" max="5000" step="100" value="${initFee}">
          </div>
        </div>
        <div class="estimator-summary" aria-live="polite">
          <div class="est-kpi">
            <span class="est-kpi-label">Monthly Spend Input</span>
            <strong class="est-kpi-num" id="cmp-monthly-total">₹${(est.spendA + est.spendB + est.spendC).toLocaleString('en-IN')}</strong>
          </div>
          <div class="est-kpi">
            <span class="est-kpi-label">Annualized Spend (12 Months)</span>
            <strong class="est-kpi-num" id="cmp-annual-total">₹${initAnnualTotal.toLocaleString('en-IN')}</strong>
          </div>
          <div class="est-kpi est-kpi-accent">
            <span class="est-kpi-label">Illustrative Gross Annual Value (Before Fee)</span>
            <strong class="est-kpi-num" id="cmp-annual-value">₹${initGrossVal.toLocaleString('en-IN')}</strong>
            <span class="est-kpi-label" style="margin-top:0.55rem;">Estimated Net Scenario Value (After Assumed Fee)</span>
            <strong class="est-kpi-num" id="cmp-net-value" style="font-size:1.1rem;">₹${initNetVal.toLocaleString('en-IN')}</strong>
            <span class="est-kpi-note" id="cmp-breakeven">Fee breakeven spend: ${initFee > 0 ? `₹${Math.round(initFee / (est.ratePercent / 100) / 12).toLocaleString('en-IN')}/mo` : 'No assumed fee'} &bull; Verify actual fees &amp; caps on official partner terms.</span>
          </div>
          <button type="button" id="cmp-copy-share-btn" class="btn btn-secondary" style="width:100%;border:1px solid rgba(6,182,212,0.45);color:#67e8f9;">
            Copy Shareable Calculation Link
          </button>
          <span id="cmp-copy-status" class="est-kpi-note" role="status" aria-live="polite" style="min-height:1rem;"></span>
        </div>
      </div>
    </section>`
    : '';

  const merchantFactsSectionHtml =
    Array.isArray(data.merchantFacts) && data.merchantFacts.length > 0
      ? `
    <section class="section" id="verified-merchant-facts" aria-labelledby="compare-merchant-facts-heading">
      <div class="section-head">
        <h2 id="compare-merchant-facts-heading">Scraped Official Partner Terms (${data.merchantFacts.length})</h2>
        <span class="disclosure-chip">SCRAPED_TERMS_ONLY &bull; Stock &amp; Eligibility Unverified &mdash; Confirm on Official Site</span>
      </div>
      <div class="card-grid">
        ${data.merchantFacts
          .map(
            (fact) => `<article class="offer-card">
          <div>
            <div class="meta-row">
              <span class="merchant-tag">${escapeHtml(fact.merchantName)}</span>
              <span class="badge-live">${escapeHtml(fact.verificationLabel || 'SCRAPED_TERMS_ONLY')} &bull; ${escapeHtml(String(fact.retrievedAt || '').slice(0, 10))}</span>
            </div>
            <h3>${escapeHtml(fact.title)}</h3>
            <ul class="checklist" style="margin:0.45rem 0;">
              ${[...fact.offerHighlights.slice(0, 2), ...fact.feeAndTermsSnippets.slice(0, 2)]
                .slice(0, 4)
                .map((line) => `<li>${escapeHtml(line)}</li>`)
                .join('')}
            </ul>
          </div>
          <div class="card-actions">
            <a href="${escapeHtml(fact.sourceUrl)}" target="_blank" rel="noopener noreferrer" class="btn btn-secondary">Verify on Official Source &rarr;</a>
          </div>
        </article>`
          )
          .join('')}
      </div>
    </section>`
      : '';

  const youtubeSectionHtml =
    data.youtubeReviews.length > 0
      ? `
    <section class="section" aria-labelledby="compare-youtube-heading">
      <div class="section-head">
        <h2 id="compare-youtube-heading">Cached Indian YouTube Reviews (${data.youtubeReviews.length})</h2>
        <span class="disclosure-chip">Independent Creator Videos &bull; Cached in D1</span>
      </div>
      <div class="card-grid">
        ${data.youtubeReviews
          .map((rev) => {
            const safeVideoId = /^[A-Za-z0-9_-]{6,20}$/.test(String(rev.videoId || '')) ? String(rev.videoId) : '';
            const embedHtml = safeVideoId
              ? `<iframe src="https://www.youtube-nocookie.com/embed/${encodeURIComponent(safeVideoId)}" title="${escapeHtml(rev.title)}" loading="lazy" allow="accelerometer; autoplay; clipboard-write; encrypted-media; gyroscope; picture-in-picture" allowfullscreen style="width:100%;aspect-ratio:16/9;border:0;border-radius:8px;margin-bottom:0.75rem;"></iframe>`
              : '';
            return `<article class="offer-card">
          <div>
            ${embedHtml}
            <div class="meta-row">
              <span class="merchant-tag">${escapeHtml(rev.channelTitle || 'YouTube Review')}</span>
              <span class="badge-live">Independent Video</span>
            </div>
            <h3>${escapeHtml(rev.title)}</h3>
            <p class="card-desc">Independent Indian review video cached for ${escapeHtml(data.sectorLabel)}.</p>
          </div>
          <div class="card-actions">
            <a href="${escapeHtml(rev.videoUrl)}" target="_blank" rel="noopener noreferrer" class="btn btn-secondary">Watch on YouTube &rarr;</a>
          </div>
        </article>`;
          })
          .join('')}
      </div>
    </section>`
      : '';

  const checklistSectionHtml = `
    <section class="section card-box" aria-labelledby="verification-checklist-heading">
      <h2 id="verification-checklist-heading">Factual Disclosure &amp; Official T&amp;C Verification Checklist</h2>
      <p class="card-desc" style="margin-bottom:0.75rem;">
        <strong>#Affiliate / #Ad Disclosure:</strong> We never guarantee bank approval, cashback percentages, annual fee waivers, or live checkout fares. Confirm every item below on the official partner page before proceeding:
      </p>
      <ul class="checklist">
        ${data.checklist.map((item) => `<li>${escapeHtml(item)}</li>`).join('')}
      </ul>
    </section>`;

  const faqSectionHtml = `
    <section class="section card-box" aria-labelledby="compare-faq-heading">
      <h2 id="compare-faq-heading">Frequently Asked Questions</h2>
      <div class="faq-list">
        ${data.faqs
          .map(
            (f) => `<div class="faq-item">
          <h3>${escapeHtml(f.question)}</h3>
          <p>${escapeHtml(f.answer)}</p>
        </div>`
          )
          .join('')}
      </div>
    </section>`;

  const relatedDealsList = isCardOrFinancePage
    ? []
    : (Array.isArray(data.relatedDeals) ? data.relatedDeals : []);
  const relatedDealsGridHtml =
    relatedDealsList.length > 0
      ? `<div class="card-grid" style="margin-top:1rem;">
        ${relatedDealsList
          .map(
            (d) => `<article class="offer-card">
          <div>
            <div class="meta-row">
              <span class="merchant-tag">${escapeHtml(d.merchant)}</span>
              <span class="badge-live">₹${Number(d.currentPriceINR).toLocaleString('en-IN')}</span>
            </div>
            <h3><a href="${escapeHtml(d.href)}">${escapeHtml(d.title)}</a></h3>
            <p class="card-desc">Live ${escapeHtml(d.category)} offer in ${escapeHtml(data.sectorLabel)}.</p>
          </div>
          <div class="card-actions">
            <a href="${escapeHtml(d.href)}" class="btn btn-secondary">Explore Verified Deal &rarr;</a>
          </div>
        </article>`
          )
          .join('')}
      </div>`
      : '';

  const relatedSectionHtml =
    data.relatedComparisons.length > 0 || relatedDealsList.length > 0
      ? `
    <section class="section" aria-labelledby="related-compare-heading">
      <div class="section-head">
        <h2 id="related-compare-heading">${isCardOrFinancePage ? 'Related Calculators &amp; Card Comparisons' : 'Related Verified Deals &amp; Comparisons'}</h2>
        <a href="${escapeHtml(sectionParentHref)}" class="link-accent">${isCardOrFinancePage ? 'All Card Calculators &amp; Guides' : `All ${escapeHtml(data.sectorLabel)} Partners`} &rarr;</a>
      </div>
      <div class="pill-wrap">
        ${data.relatedComparisons
          .map(
            (rel) =>
              `<a href="${escapeHtml(rel.urlPath)}" class="pill">${escapeHtml(rel.shortTitle)}</a>`
          )
          .join('\n        ')}
      </div>
      ${relatedDealsGridHtml}
    </section>`
      : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(data.title)} | ${escapeHtml(siteName)}</title>
  <meta name="description" content="${escapeHtml(data.description)}">
  <meta name="robots" content="index, follow">
  <link rel="canonical" href="${escapeHtml(canonicalUrl)}">
  <link rel="alternate" type="application/rss+xml" title="${escapeHtml(siteName)} Comparisons &amp; Sector Hubs RSS" href="${escapeHtml(siteUrl)}/feeds/comparisons.xml">
  <meta property="og:title" content="${escapeHtml(data.title)}">
  <meta property="og:description" content="${escapeHtml(data.description)}">
  <meta property="og:type" content="website">
  <meta property="og:url" content="${escapeHtml(canonicalUrl)}">
  <meta property="og:site_name" content="${escapeHtml(siteName)}">
  <meta property="og:image" content="${escapeHtml(ogImageUrl)}">
  <meta property="og:image:type" content="image/svg+xml">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${escapeHtml(data.title)}">
  <meta name="twitter:description" content="${escapeHtml(data.description)}">
  <meta name="twitter:image" content="${escapeHtml(ogImageUrl)}">
  <script type="application/ld+json">${jsonLdString}</script>
  <style>
    :root { color-scheme: dark; --bg: #070b14; --surface: #0f172a; --card: #111827; --border: #1e293b; --text: #f8fafc; --muted: #94a3b8; --accent: #06b6d4; }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--text); line-height: 1.6; }
    nav.top-nav { background: rgba(11, 17, 32, 0.95); border-bottom: 1px solid var(--border); padding: 0.75rem 1rem; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 0.6rem; position: sticky; top: 0; z-index: 30; }
    .brand { font-weight: 800; color: #fff; text-decoration: none; font-size: 0.95rem; }
    .nav-links { display: flex; gap: 0.9rem; flex-wrap: wrap; }
    .nav-links a { color: var(--muted); text-decoration: none; font-size: 0.84rem; font-weight: 600; }
    .nav-links a:hover, .nav-links a.active { color: var(--accent); }
    .container { max-width: 1040px; margin: 0 auto; padding: 1.75rem 1rem 3rem; }
    .breadcrumbs { font-size: 0.8rem; color: var(--muted); margin-bottom: 0.9rem; }
    .breadcrumbs a { color: #38bdf8; text-decoration: none; }
    .sector-strip, .pill-wrap { display: flex; flex-wrap: wrap; gap: 0.45rem; margin-bottom: 1.25rem; }
    .pill { display: inline-block; padding: 0.35rem 0.75rem; border-radius: 6px; border: 1px solid var(--border); background: var(--surface); color: #cbd5e1; text-decoration: none; font-size: 0.8rem; font-weight: 600; }
    .pill:hover, .pill.active { border-color: var(--accent); color: #fff; background: rgba(6, 182, 212, 0.16); }
    .hero-box { background: linear-gradient(135deg, rgba(6, 182, 212, 0.14), rgba(16, 185, 129, 0.08)); border: 1px solid rgba(6, 182, 212, 0.35); border-radius: 12px; padding: 1.35rem; margin-bottom: 1.5rem; }
    .trend-badge { display: inline-block; font-size: 0.72rem; font-weight: 700; letter-spacing: 0.04em; text-transform: uppercase; color: #67e8f9; margin-bottom: 0.4rem; }
    .hero-box h1 { font-size: clamp(1.35rem, 3vw, 1.85rem); line-height: 1.25; color: #fff; margin-bottom: 0.5rem; }
    .hero-box p { color: #cbd5e1; font-size: 0.94rem; }
    .section { margin-bottom: 1.85rem; }
    .section-head { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 0.5rem; margin-bottom: 0.85rem; }
    .section-head h2 { font-size: 1.18rem; color: #fff; }
    .disclosure-chip { font-size: 0.75rem; color: var(--muted); }
    .link-accent { color: #38bdf8; font-size: 0.84rem; font-weight: 600; text-decoration: none; }
    .table-wrap { overflow-x: auto; border: 1px solid var(--border); border-radius: 10px; background: var(--card); }
    .compare-table { width: 100%; border-collapse: collapse; font-size: 0.85rem; }
    .compare-table th, .compare-table td { padding: 0.75rem 0.85rem; text-align: left; border-bottom: 1px solid var(--border); vertical-align: middle; }
    .compare-table th { background: #0b1120; color: var(--muted); font-size: 0.74rem; text-transform: uppercase; letter-spacing: 0.04em; }
    .compare-table tr:last-child td { border-bottom: none; }
    .muted-cell { color: var(--muted); font-size: 0.8rem; }
    .badge-live { font-size: 0.7rem; font-weight: 700; color: #34d399; background: rgba(16, 185, 129, 0.14); border: 1px solid rgba(16, 185, 129, 0.3); padding: 0.12rem 0.45rem; border-radius: 4px; }
    .btn { display: inline-block; padding: 0.52rem 0.85rem; border-radius: 7px; font-size: 0.82rem; font-weight: 700; text-decoration: none; cursor: pointer; border: none; text-align: center; }
    .btn-primary { background: #0284c7; color: #fff; }
    .btn-primary:hover { background: #0369a1; }
    .btn-secondary { background: #1e293b; color: #e2e8f0; }
    .card-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 0.95rem; }
    .offer-card, .card-box, .estimator-card { background: var(--surface); border: 1px solid var(--border); border-radius: 12px; padding: 1.2rem; }
    .offer-card { display: flex; flex-direction: column; justify-content: space-between; gap: 0.7rem; background: var(--card); }
    .meta-row { display: flex; justify-content: space-between; align-items: center; gap: 0.4rem; margin-bottom: 0.4rem; }
    .merchant-tag { font-size: 0.74rem; font-weight: 700; color: #38bdf8; text-transform: uppercase; }
    .offer-card h3 { font-size: 0.98rem; color: #fff; margin-bottom: 0.35rem; }
    .card-desc { font-size: 0.85rem; color: var(--muted); }
    .card-actions { padding-top: 0.55rem; border-top: 1px solid var(--border); }
    .estimator-grid { display: grid; grid-template-columns: minmax(0, 1.4fr) minmax(0, 1fr); gap: 1.1rem; margin-top: 0.9rem; }
    @media (max-width: 760px) { .estimator-grid { grid-template-columns: 1fr; } }
    .estimator-inputs { display: flex; flex-direction: column; gap: 0.9rem; }
    .est-head { display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.3rem; font-size: 0.82rem; color: #cbd5e1; }
    .est-val { color: #38bdf8; font-weight: 700; font-variant-numeric: tabular-nums; }
    .est-field input[type="range"] { width: 100%; accent-color: #06b6d4; }
    .estimator-summary { display: flex; flex-direction: column; gap: 0.7rem; }
    .est-kpi { background: #0b1120; border: 1px solid var(--border); border-radius: 10px; padding: 0.85rem 1rem; }
    .est-kpi-accent { border-color: rgba(16, 185, 129, 0.4); background: rgba(16, 185, 129, 0.08); }
    .est-kpi-label { display: block; font-size: 0.75rem; color: var(--muted); }
    .est-kpi-num { display: block; font-size: 1.3rem; font-weight: 800; color: #fff; margin-top: 0.15rem; font-variant-numeric: tabular-nums; }
    .est-kpi-accent .est-kpi-num { color: #34d399; }
    .est-kpi-note { display: block; font-size: 0.72rem; color: #cbd5e1; margin-top: 0.25rem; }
    .checklist { padding-left: 1.2rem; display: grid; gap: 0.45rem; font-size: 0.86rem; color: #cbd5e1; }
    .faq-list { display: grid; gap: 0.9rem; margin-top: 0.7rem; }
    .faq-item h3 { font-size: 0.96rem; color: #fff; margin-bottom: 0.25rem; }
    .faq-item p { font-size: 0.85rem; color: #cbd5e1; }
    .form-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 0.75rem; margin: 0.8rem 0; }
    label { display: block; font-size: 0.78rem; font-weight: 600; color: #cbd5e1; margin-bottom: 0.25rem; }
    input[type="email"], input[type="text"] { width: 100%; background: #090d16; border: 1px solid #334155; border-radius: 7px; padding: 0.58rem 0.75rem; color: #fff; font-size: 0.86rem; }
    .consent-row { display: flex; align-items: flex-start; gap: 0.5rem; font-size: 0.8rem; color: #cbd5e1; margin-bottom: 0.85rem; cursor: pointer; }
    .form-status { margin-top: 0.65rem; font-size: 0.84rem; min-height: 1.2rem; }
    footer { border-top: 1px solid var(--border); padding: 1.75rem 1rem; text-align: center; font-size: 0.82rem; color: var(--muted); }
    footer a { color: #38bdf8; text-decoration: none; }
  </style>
</head>
<body>
  <nav class="top-nav" aria-label="Primary Navigation">
    <a href="/" class="brand">${escapeHtml(siteName)}</a>
    <div class="nav-links">
      <a href="/">Home</a>
      ${isCardOrFinancePage ? '<a href="/compare" class="active">Card Calculators</a>' : `<a href="/deals">Verified Deals</a>\n      <a href="/deals/sector/${escapeHtml(data.sectorSlug)}" class="active">${escapeHtml(data.sectorLabel)}</a>`}
      <a href="/disclosure">Disclosure</a>
      <a href="/privacy">Privacy</a>
      <a href="/contact">Contact</a>
    </div>
  </nav>

  <main class="container">
    <div class="breadcrumbs" aria-label="Breadcrumb">
      <a href="/">Home</a> &rsaquo;
      <a href="${escapeHtml(sectionParentHref)}">${escapeHtml(sectionParentLabel)}</a> &rsaquo;
      <span>${escapeHtml(data.shortTitle)}</span>
    </div>

    ${isCardOrFinancePage ? '' : `<div class="sector-strip" aria-label="Verified Category Hubs">\n      ${navSectorLinks}\n    </div>\n`}
    <header class="hero-box">
      <span class="trend-badge">#Affiliate &bull; #Ad &bull; ${isCardOrFinancePage ? 'Independent Editorial Fee-Breakeven Calculator &amp; Card Comparison' : 'Verified Active Partner Comparison'} &bull; Updated ${escapeHtml(data.lastmod)}</span>
      <h1>${escapeHtml(data.title)}</h1>
      <p>${escapeHtml(data.description)}</p>
    </header>

    ${(() => {
      const sanitizeCardVerdictCopy = (txt: string): string =>
        isCardOrFinancePage
          ? String(txt || '')
              .replace(/\bprice\s+drop\s+deals?\b/gi, 'editorial card comparisons')
              .replace(/\bverified deal price\b/gi, 'annual fee benchmark')
              .replace(/\bcoupon\s+caps\b/gi, 'issuer reward caps')
              .replace(/\bcoupons?\b/gi, 'issuer terms')
              .replace(/\bdeals?\b/gi, 'card offers')
          : String(txt || '');
      const verdictRaw =
        data.buyerVerdict ||
        buildDeterministicBuyerVerdict({
          slug: data.shortSlug || data.slug,
          title: data.title,
          sectorLabel: data.sectorLabel,
          partnerNames: data.partnerNames
        });
      const verdict = {
        ...verdictRaw,
        buyIf: sanitizeCardVerdictCopy(verdictRaw.buyIf),
        skipIf: sanitizeCardVerdictCopy(verdictRaw.skipIf)
      };
      return `<section class="section card-box" id="buyer-verdict" aria-labelledby="buyer-verdict-heading" style="border-color:rgba(16,185,129,0.35);">
      <div class="section-head" style="margin-bottom:0.5rem;">
        <h2 id="buyer-verdict-heading">Who Should Buy vs. Who Should Skip</h2>
        <span class="disclosure-chip">Verified D1 Facts Only &bull; ${escapeHtml(verdict.cached ? '7-Day Cached Verdict' : 'Instant Fact Verdict')}</span>
      </div>
      <p style="font-size:0.9rem;color:#d1fae5;margin-bottom:0.4rem;"><strong>Who Should Buy:</strong> ${escapeHtml(verdict.buyIf)}</p>
      <p style="font-size:0.9rem;color:#fde68a;"><strong>Who Should Skip:</strong> ${escapeHtml(verdict.skipIf)}</p>
    </section>`;
    })()}

    ${comparisonTableHtml}
    ${estimatorHtml}
    ${merchantFactsSectionHtml}
    ${youtubeSectionHtml}
    ${checklistSectionHtml}
    ${faqSectionHtml}
    ${relatedSectionHtml}

    <section class="section card-box" id="watchlist-alert" aria-labelledby="compare-watchlist-heading">
      <h2 id="compare-watchlist-heading">Voluntary Offer &amp; Policy Change Watchlist</h2>
      <p class="card-desc">
        Opt in voluntarily to receive alerts when verified active partners in <strong>${escapeHtml(data.sectorLabel)}</strong> publish major updates. Zero cold outreach — unsubscribe anytime.
      </p>
      <form id="compare-watchlist-form">
        <input type="hidden" name="sectorSlug" value="${escapeHtml(data.sectorSlug)}">
        <input type="hidden" name="utmSource" value="${escapeHtml(safeUtmSource)}">
        <input type="hidden" name="utmMedium" value="${escapeHtml(safeUtmMedium)}">
        <input type="hidden" name="utmCampaign" value="${escapeHtml(safeUtmCampaign)}">
        <div class="form-grid">
          <div>
            <label for="cmp-email">Your Email Address *</label>
            <input id="cmp-email" name="email" type="email" required placeholder="you@example.com" autocomplete="email">
          </div>
          <div>
            <label for="cmp-keyword">Focus Note (Optional)</label>
            <input id="cmp-keyword" name="keyword" type="text" maxlength="120" value="${escapeHtml(data.shortTitle)}">
          </div>
        </div>
        <label class="consent-row">
          <input type="checkbox" id="cmp-consent" required>
          <span>${isCardOrFinancePage ? `I explicitly opt in to receive verified card fee and reward-policy change alerts for ${escapeHtml(data.sectorLabel)}.` : `I explicitly opt in to receive verified deal and partner offer alerts for ${escapeHtml(data.sectorLabel)}.`}</span>
        </label>
        <button type="submit" class="btn btn-primary" id="cmp-submit">Join Watchlist &rarr;</button>
        <div id="cmp-form-status" class="form-status" role="status" aria-live="polite"></div>
      </form>
    </section>
  </main>

  <footer>
    <p>&copy; ${new Date().getFullYear()} ${escapeHtml(siteName)} &bull; #Affiliate Disclosure: Outbound verified partner links may earn a referral commission at zero extra cost to you.</p>
    <p style="margin-top:0.5rem;">
      <a href="/">Home</a> &bull;
      ${isCardOrFinancePage ? '<a href="/compare">All Calculators</a> &bull;' : `<a href="/deals">All Deals</a> &bull;\n      <a href="/deals/sector/${escapeHtml(data.sectorSlug)}">${escapeHtml(data.sectorLabel)}</a> &bull;`}
      <a href="/disclosure">Affiliate Disclosure</a> &bull;
      <a href="/privacy">Privacy</a> &bull;
      <a href="/terms">Terms</a>
    </p>
  </footer>

  <script>
    (function() {
      var a = document.getElementById('cmp-spend-a');
      var b = document.getElementById('cmp-spend-b');
      var cEl = document.getElementById('cmp-spend-c');
      var r = document.getElementById('cmp-rate');
      var feeEl = document.getElementById('cmp-fee');
      var copyBtn = document.getElementById('cmp-copy-share-btn');
      var copyStatus = document.getElementById('cmp-copy-status');
      var calcTracked = false;
      function fmtInr(n) { return '₹' + Math.round(n).toLocaleString('en-IN'); }
      function clampNum(raw, min, max, fallback) {
        var n = Number(raw);
        if (!Number.isFinite(n)) return fallback;
        return Math.max(min, Math.min(max, n));
      }
      function hydrateFromUrl() {
        if (!a || !b || !r) return;
        try {
          var qs = new URLSearchParams(window.location.search || '');
          if (qs.has('s1')) a.value = String(clampNum(qs.get('s1'), 0, Number(a.max || 50000), Number(a.value || 0)));
          if (qs.has('s2')) b.value = String(clampNum(qs.get('s2'), 0, Number(b.max || 100000), Number(b.value || 0)));
          if (cEl && qs.has('s3')) cEl.value = String(clampNum(qs.get('s3'), 0, Number(cEl.max || 50000), Number(cEl.value || 0)));
          if (qs.has('rate')) r.value = String(clampNum(qs.get('rate'), 0.5, 10, Number(r.value || 2)));
          if (feeEl && qs.has('fee')) feeEl.value = String(clampNum(qs.get('fee'), 0, Number(feeEl.max || 5000), Number(feeEl.value || 0)));
        } catch {}
      }
      function buildShareUrl() {
        var u = new URL(window.location.href);
        if (a) u.searchParams.set('s1', String(Math.round(Number(a.value || 0))));
        if (b) u.searchParams.set('s2', String(Math.round(Number(b.value || 0))));
        if (cEl) u.searchParams.set('s3', String(Math.round(Number(cEl.value || 0))));
        if (r) u.searchParams.set('rate', String(Number(r.value || 2).toFixed(1)));
        if (feeEl) u.searchParams.set('fee', String(Math.round(Number(feeEl.value || 0))));
        return u.toString();
      }
      function syncUrlState() {
        try {
          if (window.history && window.history.replaceState) {
            var nextUrl = new URL(buildShareUrl());
            window.history.replaceState(null, '', nextUrl.pathname + nextUrl.search + nextUrl.hash);
          }
        } catch {}
      }
      function recordCalcUse(evType) {
        if (evType === 'CALCULATOR_USE' && calcTracked) return;
        if (evType === 'CALCULATOR_USE') calcTracked = true;
        try {
          fetch('/api/v1/public/funnel-event', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            keepalive: true,
            body: JSON.stringify({
              pagePath: '${escapeHtml(effectiveBasePath)}/${escapeHtml(effectiveSlug)}',
              eventType: evType || 'CALCULATOR_USE'
            })
          }).catch(function() {});
        } catch {}
      }
      function recalc(fromUser) {
        if (!a || !b || !r) return;
        var va = Number(a.value || 0);
        var vb = Number(b.value || 0);
        var vc = cEl ? Number(cEl.value || 0) : 0;
        var vr = Number(r.value || 0);
        var vfee = feeEl ? Number(feeEl.value || 0) : 0;
        var mTotal = va + vb + vc;
        var yTotal = mTotal * 12;
        var yVal = yTotal * (vr / 100);
        var netVal = yVal - vfee;
        var breakevenMo = (vfee > 0 && vr > 0) ? Math.round((vfee / (vr / 100)) / 12) : 0;
        var elA = document.getElementById('cmp-spend-a-val');
        var elB = document.getElementById('cmp-spend-b-val');
        var elC = document.getElementById('cmp-spend-c-val');
        var elR = document.getElementById('cmp-rate-val');
        var elFee = document.getElementById('cmp-fee-val');
        var elM = document.getElementById('cmp-monthly-total');
        var elY = document.getElementById('cmp-annual-total');
        var elV = document.getElementById('cmp-annual-value');
        var elNet = document.getElementById('cmp-net-value');
        var elBe = document.getElementById('cmp-breakeven');
        if (elA) elA.textContent = fmtInr(va);
        if (elB) elB.textContent = fmtInr(vb);
        if (elC) elC.textContent = fmtInr(vc);
        if (elR) elR.textContent = vr.toFixed(1) + '%';
        if (elFee) elFee.textContent = fmtInr(vfee);
        if (elM) elM.textContent = fmtInr(mTotal);
        if (elY) elY.textContent = fmtInr(yTotal);
        if (elV) elV.textContent = fmtInr(yVal);
        if (elNet) elNet.textContent = fmtInr(netVal);
        if (elBe) {
          elBe.textContent = vfee > 0
            ? 'Fee breakeven spend: ' + fmtInr(breakevenMo) + '/mo • Verify actual fees & caps on official partner terms.'
            : 'No assumed annual fee • Verify actual fees, caps & exclusions on official partner terms.';
        }
        if (fromUser) {
          syncUrlState();
          recordCalcUse('CALCULATOR_USE');
        }
      }
      if (a && b && r) {
        hydrateFromUrl();
        a.addEventListener('input', function() { recalc(true); });
        b.addEventListener('input', function() { recalc(true); });
        if (cEl) cEl.addEventListener('input', function() { recalc(true); });
        r.addEventListener('input', function() { recalc(true); });
        if (feeEl) feeEl.addEventListener('input', function() { recalc(true); });
        recalc(false);
      }
      if (copyBtn) {
        copyBtn.addEventListener('click', async function() {
          syncUrlState();
          var shareUrl = buildShareUrl();
          recordCalcUse('CALCULATOR_USE');
          try {
            if (navigator.clipboard && navigator.clipboard.writeText) {
              await navigator.clipboard.writeText(shareUrl);
              if (copyStatus) {
                copyStatus.style.color = '#34d399';
                copyStatus.textContent = 'Shareable calculation link copied!';
              }
            } else {
              if (copyStatus) {
                copyStatus.style.color = '#67e8f9';
                copyStatus.textContent = 'Share URL updated in address bar: ' + shareUrl;
              }
            }
          } catch {
            if (copyStatus) {
              copyStatus.style.color = '#67e8f9';
              copyStatus.textContent = 'URL synced in address bar — copy to share.';
            }
          }
        });
      }
      var form = document.getElementById('compare-watchlist-form');
      if (form) {
        form.addEventListener('submit', async function(e) {
          e.preventDefault();
          var statusEl = document.getElementById('cmp-form-status');
          var btn = document.getElementById('cmp-submit');
          var email = (document.getElementById('cmp-email') || {}).value || '';
          var keyword = (document.getElementById('cmp-keyword') || {}).value || '';
          var consent = Boolean((document.getElementById('cmp-consent') || {}).checked);
          if (!consent) return;
          if (btn) btn.disabled = true;
          if (statusEl) statusEl.textContent = 'Saving watchlist preference...';
          try {
            var res = await fetch('/api/v1/public/watchlists/subscribe', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                email: email.trim(),
                category: '${escapeHtml(data.sectorSlug)}',
                sectorSlug: '${escapeHtml(data.sectorSlug)}',
                concern: keyword.trim() || '${escapeHtml(data.shortTitle)}',
                consentAccepted: true,
                utm_source: '${escapeHtml(safeUtmSource)}',
                utm_medium: '${escapeHtml(safeUtmMedium)}',
                utm_campaign: '${escapeHtml(safeUtmCampaign)}'
              })
            });
            var json = await res.json();
            if (!res.ok || !json.success) throw new Error(json.message || json.error || 'Could not save alert');
            if (statusEl) {
              statusEl.style.color = '#34d399';
              statusEl.textContent = 'Watchlist saved. You will only receive verified updates for this sector.';
            }
          } catch (err) {
            if (statusEl) {
              statusEl.style.color = '#f87171';
              statusEl.textContent = err.message || 'Unable to save watchlist right now.';
            }
          } finally {
            if (btn) btn.disabled = false;
          }
        });
      }
    })();
  </script>
</body>
</html>`;
}

export interface LongTailComparisonSeed {
  slug: string;
  question: string;
  title: string;
  shortTitle: string;
  description: string;
  sectorSlug: EvergreenSectorSlug;
  campaignIds: string[];
  estimatorDefaults: ComparisonEstimatorDefaults;
  faqs: Array<{ question: string; answer: string }>;
  updatedAt: string;
}

const LONGTAIL_SEEDS_EVENT_ID = 'longtail_c_page_seeds_latest';

const HIGH_PAYOUT_SUGGEST_CAMPAIGN_TEMPLATES: Array<{
  campaignId: string;
  sectorSlug: EvergreenSectorSlug;
  seedQueries: string[];
  matcher: RegExp;
  defaultRatePercent: number;
  defaultFeeINR: number;
}> = [
  {
    campaignId: '5507',
    sectorSlug: 'entertainment-cards',
    seedQueries: ['hdfc swiggy credit card calculator worth it india', 'hdfc swiggy vs axis credit card fee waiver'],
    matcher: /hdfc.*swiggy|swiggy.*hdfc|^5507$/i,
    defaultRatePercent: 5,
    defaultFeeINR: 500
  },
  {
    campaignId: '4615',
    sectorSlug: 'entertainment-cards',
    seedQueries: ['axis credit card annual fee waiver spend india', 'axis vs hdfc credit card cashback comparison'],
    matcher: /axis.*credit|axis.*card|axis\.bank|^4615$/i,
    defaultRatePercent: 2.5,
    defaultFeeINR: 500
  },
  {
    campaignId: '5465',
    sectorSlug: 'entertainment-cards',
    seedQueries: ['hdfc credit card fee breakeven calculator india', 'hdfc vs idfc first credit card rewards'],
    matcher: /hdfc.*credit|hdfc.*card|hdfcbank|^5465$/i,
    defaultRatePercent: 2.5,
    defaultFeeINR: 500
  },
  {
    campaignId: '4606',
    sectorSlug: 'entertainment-cards',
    seedQueries: ['idfc first credit card benefits vs hdfc', 'idfc first card lounge spend threshold'],
    matcher: /idfc.*first|idfc.*card|^4606$/i,
    defaultRatePercent: 2.0,
    defaultFeeINR: 0
  },
  {
    campaignId: '3801',
    sectorSlug: 'travel',
    seedQueries: ['makemytrip vs easemytrip convenience fee flight', 'makemytrip vs air india ticket savings calculator'],
    matcher: /makemytrip|mmt|^3801$/i,
    defaultRatePercent: 3.5,
    defaultFeeINR: 0
  },
  {
    campaignId: '80705',
    sectorSlug: 'travel',
    seedQueries: ['easemytrip zero convenience fee vs makemytrip', 'easemytrip vs air india flight booking comparison'],
    matcher: /easemytrip|emt|^80705$/i,
    defaultRatePercent: 3.5,
    defaultFeeINR: 0
  },
  {
    campaignId: '5622',
    sectorSlug: 'travel',
    seedQueries: ['air india direct vs makemytrip booking benefits', 'air india flight discount vs ota convenience fee'],
    matcher: /air\s*india|airindia|^5622$/i,
    defaultRatePercent: 4.0,
    defaultFeeINR: 0
  }
];

function slugifyLongTailQuery(question: string): string {
  return String(question || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
}

export function buildEstimatorDefaultsFromQuestion(
  question: string,
  sectorSlug: EvergreenSectorSlug,
  fallbackRatePercent: number,
  fallbackFeeINR: number
): ComparisonEstimatorDefaults {
  const qLower = String(question || '').toLowerCase();
  const numMatch = qLower.match(/(\d{4,6})/);
  const explicitMonthly = numMatch ? Math.min(50000, Math.max(2000, Number(numMatch[1]))) : null;

  if (sectorSlug === 'travel') {
    const baseFlight = explicitMonthly ?? (qLower.includes('international') ? 22000 : 12000);
    return {
      spendA: baseFlight,
      spendB: 7000,
      spendC: 2500,
      ratePercent: qLower.includes('fee') ? 3.5 : fallbackRatePercent,
      annualFeeINR: 0,
      waiverThresholdINR: 0,
      scenarioNote: `Pre-filled user-adjustable travel scenario for "${question}" — verify live convenience fees & fares on official partner checkout.`
    };
  }

  const baseA = explicitMonthly
    ? Math.round(explicitMonthly * 0.5)
    : qLower.includes('swiggy') || qLower.includes('dining')
      ? 10000
      : qLower.includes('lounge')
        ? 15000
        : 7000;
  const baseB = explicitMonthly ? Math.round(explicitMonthly * 0.5) : 8000;
  return {
    spendA: baseA,
    spendB: baseB,
    spendC: 2500,
    ratePercent: qLower.includes('swiggy') ? 5.0 : fallbackRatePercent,
    annualFeeINR: qLower.includes('lifetime free') || qLower.includes('idfc') ? 0 : fallbackFeeINR,
    waiverThresholdINR: 200000,
    scenarioNote: `User-adjustable scenario pre-filled for "${question}" — confirm exact bank reward rates, caps, and fee waiver rules on official MITC.`
  };
}

export async function loadPersistedLongTailComparisonSeeds(): Promise<LongTailComparisonSeed[]> {
  try {
    const useRemote = isProduction() && !process.env.VITEST;
    const sql = `SELECT payload_json FROM durable_events WHERE id = ? AND event_type = 'LONGTAIL_COMPARISON_SEEDS' LIMIT 1`;
    const row = useRemote
      ? await D1RevenueRepository.getInstance().queryOne<{ payload_json?: string }>('durable_events', sql, [LONGTAIL_SEEDS_EVENT_ID])
      : (getDb().prepare(sql).get(LONGTAIL_SEEDS_EVENT_ID) as any);
    if (!row?.payload_json) return [];
    const parsed = JSON.parse(row.payload_json);
    const seeds = Array.isArray(parsed?.seeds) ? parsed.seeds : [];
    return seeds.filter(
      (s: any) =>
        s &&
        typeof s.slug === 'string' &&
        !isExcludedComparisonSlug(s.slug) &&
        !isExcludedHealthSkincareMerchant({ name: s.question || s.title, category: s.sectorSlug }) &&
        !isProhibitedHealthSkincareSupplementDeal({ title: s.question || s.title, name: s.question || s.title, category: s.sectorSlug })
    );
  } catch {
    return [];
  }
}

/**
 * Connects Google Suggest (within 80/day cap) to currently ACTIVE high-payout
 * Cuelinks campaigns and stores safe, verified long-tail `/c/:slug` calculator pages.
 */
export async function discoverLongTailComparisonSeedsFromGoogleSuggest(
  activeCampaignRows: any[],
  options?: { maxSeedQueries?: number; siteUrl?: string; timeoutMs?: number; signal?: AbortSignal }
): Promise<{
  queriesExecuted: number;
  seedsDiscovered: number;
  totalStoredSeeds: number;
  urlsToIndex: string[];
}> {
  const { GoogleSuggestClient } = await import('../integrations/google-suggest-client.js');
  const suggestClient = GoogleSuggestClient.getInstance();
  const siteUrl = String(options?.siteUrl || getCanonicalBaseUrl()).replace(/\/+$/, '');
  const compliantCampaigns = (activeCampaignRows || []).filter(
    (c) => c && c.campaign_id && String(c.status || 'ACTIVE').toUpperCase() === 'ACTIVE' && !isExcludedHealthSkincareMerchant(c)
  );
  if (compliantCampaigns.length === 0) {
    return { queriesExecuted: 0, seedsDiscovered: 0, totalStoredSeeds: 0, urlsToIndex: [] };
  }

  const maxQueries = Math.max(1, Math.min(8, Number(options?.maxSeedQueries ?? 2)));
  const existingSeeds = await loadPersistedLongTailComparisonSeeds();
  const seedMap = new Map<string, LongTailComparisonSeed>();
  for (const s of existingSeeds) {
    seedMap.set(s.slug, s);
  }

  const reservedSlugs = new Set<string>(
    CURATED_COMPARISON_BLUEPRINTS.flatMap((bp) => [bp.slug, bp.shortSlug || '', ...(bp.aliases || [])]).filter(Boolean)
  );

  let queriesExecuted = 0;
  let seedsDiscovered = 0;
  const nowIso = new Date().toISOString();
  const urlsToIndex: string[] = [];

  for (const tmpl of HIGH_PAYOUT_SUGGEST_CAMPAIGN_TEMPLATES) {
    if (queriesExecuted >= maxQueries) break;
    const matchedCampaign = compliantCampaigns.find((c) => {
      const cid = String(c.campaign_id || '').trim();
      const hay = `${c.name || ''} ${c.merchant_domain || ''} ${cid}`;
      return cid === tmpl.campaignId || tmpl.matcher.test(hay);
    });
    if (!matchedCampaign) continue;

    const companionCampaign = compliantCampaigns.find(
      (c) =>
        String(c.campaign_id) !== String(matchedCampaign.campaign_id) &&
        HIGH_PAYOUT_SUGGEST_CAMPAIGN_TEMPLATES.some(
          (other) =>
            other.sectorSlug === tmpl.sectorSlug &&
            other.campaignId !== tmpl.campaignId &&
            (String(c.campaign_id) === other.campaignId || other.matcher.test(`${c.name || ''} ${c.merchant_domain || ''}`))
        )
    );

    const seedQuery = tmpl.seedQueries[new Date().getUTCHours() % tmpl.seedQueries.length];
    const suggestRes = await suggestClient.fetchSuggestions(seedQuery, 'in', {
      timeoutMs: options?.timeoutMs ?? 4500,
      signal: options?.signal
    });
    queriesExecuted += 1;
    const suggestions = Array.isArray(suggestRes?.suggestions) ? suggestRes.suggestions : [];

    for (const rawSuggestion of suggestions.slice(0, 4)) {
      const q = String(rawSuggestion || '').trim();
      if (q.length < 8) continue;
      if (
        isExcludedHealthSkincareMerchant({ name: q, category: tmpl.sectorSlug }) ||
        isProhibitedHealthSkincareSupplementDeal({ title: q, name: q, category: tmpl.sectorSlug })
      ) {
        continue;
      }
      const slug = slugifyLongTailQuery(q);
      if (!slug || reservedSlugs.has(slug) || isExcludedComparisonSlug(slug)) continue;

      const campaignIds = [String(matchedCampaign.campaign_id)];
      if (companionCampaign?.campaign_id) {
        campaignIds.push(String(companionCampaign.campaign_id));
      }

      const prettyQuestion = q.charAt(0).toUpperCase() + q.slice(1);
      const shortTitle = prettyQuestion.slice(0, 56);
      const estimatorDefaults = buildEstimatorDefaultsFromQuestion(
        q,
        tmpl.sectorSlug,
        tmpl.defaultRatePercent,
        tmpl.defaultFeeINR
      );

      const newSeed: LongTailComparisonSeed = {
        slug,
        question: prettyQuestion,
        title: `${prettyQuestion} — Partner Comparison & Spend Calculator`,
        shortTitle,
        description: `Model illustrative Indian spend scenarios for "${prettyQuestion}" across currently active official partner links with fee breakeven math and official T&C verification checks.`,
        sectorSlug: tmpl.sectorSlug,
        campaignIds,
        estimatorDefaults,
        faqs: [
          {
            question: prettyQuestion.endsWith('?') ? prettyQuestion : `${prettyQuestion}?`,
            answer:
              'Use the interactive spend & annual fee breakeven calculator on this page with your actual monthly budget, then confirm live eligibility, reward caps, and waiver terms on the official partner page.'
          },
          {
            question: 'Are fee waivers, cashback percentages, or instant bank offers guaranteed here?',
            answer:
              'No. Bank fee waivers, category caps, and merchant promo discounts are controlled solely by the issuing partner and merchant checkout page.'
          }
        ],
        updatedAt: nowIso
      };

      if (!seedMap.has(slug)) {
        seedsDiscovered += 1;
      }
      seedMap.set(slug, newSeed);
      urlsToIndex.push(`${siteUrl}/c/${encodeURIComponent(slug)}`);
    }
  }

  const finalSeeds = Array.from(seedMap.values())
    .sort((a, b) => Date.parse(b.updatedAt) - Date.parse(a.updatedAt))
    .slice(0, 24);

  try {
    const payloadJson = JSON.stringify({
      updatedAt: nowIso,
      seeds: finalSeeds
    });
    const sql = `INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
                 VALUES (?, 'LONGTAIL_COMPARISON_SEEDS', 'org_owner_primary', ?, datetime('now'))
                 ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json, created_at = datetime('now')`;
    if (isProduction() && !process.env.VITEST) {
      await D1RevenueRepository.getInstance().executeWrite('durable_events', sql, [LONGTAIL_SEEDS_EVENT_ID, payloadJson]);
    } else {
      getDb().prepare(sql).run(LONGTAIL_SEEDS_EVENT_ID, payloadJson);
    }
    clearCampaignComparisonCache();
  } catch {}

  return {
    queriesExecuted,
    seedsDiscovered,
    totalStoredSeeds: finalSeeds.length,
    urlsToIndex
  };
}
