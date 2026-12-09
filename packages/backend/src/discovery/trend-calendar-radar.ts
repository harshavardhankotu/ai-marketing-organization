/**
 * Rolling 14-Day Multi-Sector Indian Trend & Event Radar
 *
 * Deterministic, injectable-clock (`now: Date`) seasonal demand calendar covering
 * January–December across all active Indian commercial sectors.
 * Never fabricates offers, prices, or discounts—only prioritizes discovery queries
 * and hub banners for sectors backed by live ACTIVE Cuelinks campaigns in D1.
 */

import {
  groupAndRankCampaignsBySector,
  type CampaignLike,
  type RankedSectorCampaign,
  type TrendSectorCode
} from '@ai-marketing/shared';

export interface SeasonalTrendWave {
  id: string;
  label: string;
  bannerTitle: string;
  bannerSubtitle: string;
  /** Month (1-12) and day (1-31) window in IST */
  startMonth: number;
  startDay: number;
  endMonth: number;
  endDay: number;
  sectors: readonly TrendSectorCode[];
  priority: number;
  queriesBySector: Partial<Record<TrendSectorCode, readonly string[]>>;
}

export interface ActiveSeasonalWave extends SeasonalTrendWave {
  daysUntilStart: number;
  isLiveNow: boolean;
  windowStatus: 'LIVE_NOW' | 'UPCOMING_14D';
}

export interface SectorTrendBanner {
  sectorCode: TrendSectorCode;
  waveId: string;
  badge: string;
  headline: string;
  subtitle: string;
  windowStatus: 'LIVE_NOW' | 'UPCOMING_14D' | 'EVERGREEN';
  istDate: string;
}

export interface DynamicSectorDiscoverySelection {
  sectorCode: TrendSectorCode;
  query: string;
  waveId: string;
  waveLabel: string;
  matchedMerchants: string[];
  activeSectorCount: number;
  istDate: string;
}

const LOOKAHEAD_DAYS = 14;

/**
 * Full 12-month Indian commercial & seasonal demand calendar.
 */
export const INDIAN_SEASONAL_TREND_WAVES: readonly SeasonalTrendWave[] = [
  // ── DECEMBER: Holiday Travel, Winter Appliances, Christmas/New Year Gifting, Wedding/Party Fashion, Year-End Upgrades & Creator Launches ──
  {
    id: 'dec_holiday_flights',
    label: 'Christmas & New Year Holiday Flight Bookings',
    bannerTitle: 'December Holiday & New Year Flight Bookings',
    bannerSubtitle: 'Peak year-end domestic and international travel demand across verified Indian airline & travel partners.',
    startMonth: 12,
    startDay: 1,
    endMonth: 12,
    endDay: 31,
    sectors: ['TRAVEL_FLIGHTS'],
    priority: 100,
    queriesBySector: {
      TRAVEL_FLIGHTS: [
        'best domestic flight booking deals India December New Year travel',
        'holiday flight ticket offers India Christmas vacation'
      ]
    }
  },
  {
    id: 'dec_winter_appliances',
    label: 'Winter Room Heaters, Geysers & Home Warmth',
    bannerTitle: 'Winter Room Heaters, Geysers & Year-End Appliance Upgrades',
    bannerSubtitle: 'North & Central India winter appliance demand across verified electronics and home partners.',
    startMonth: 12,
    startDay: 1,
    endMonth: 1,
    endDay: 20,
    sectors: ['ELECTRONICS_APPLIANCES', 'HOME_FURNITURE'],
    priority: 96,
    queriesBySector: {
      ELECTRONICS_APPLIANCES: [
        'best room heater and water geyser deals India winter',
        'year end home appliances and audio electronics offers India'
      ],
      HOME_FURNITURE: [
        'winter mattress quilts and living room furniture upgrade India',
        'year end home furniture deals India online'
      ]
    }
  },
  {
    id: 'dec_christmas_newyear_gifting',
    label: 'Christmas & New Year Gifting',
    bannerTitle: 'Christmas, Secret Santa & New Year Gifting Wave',
    bannerSubtitle: 'Curated gifting, flowers, jewellery, and accessories from verified Indian partner stores.',
    startMonth: 12,
    startDay: 1,
    endMonth: 12,
    endDay: 31,
    sectors: ['GIFTING_CELEBRATIONS'],
    priority: 95,
    queriesBySector: {
      GIFTING_CELEBRATIONS: [
        'best Christmas Secret Santa and New Year gift ideas India',
        'same day flowers cakes and jewellery gifts delivery India'
      ]
    }
  },
  {
    id: 'dec_wedding_winter_fashion',
    label: 'Wedding & Winter Party Fashion',
    bannerTitle: 'Indian Wedding Season & Winter Party Fashion',
    bannerSubtitle: 'Ethnicwear, winter layers, formalwear, and festive footwear from verified Indian fashion brands.',
    startMonth: 12,
    startDay: 1,
    endMonth: 12,
    endDay: 31,
    sectors: ['FASHION_FOOTWEAR', 'BABY_KIDS'],
    priority: 92,
    queriesBySector: {
      FASHION_FOOTWEAR: [
        'Indian wedding ethnic wear and winter party outfits deals',
        'winter jackets formal wear and sneakers offers India'
      ],
      BABY_KIDS: [
        'kids winter wear and festive clothing deals India'
      ]
    }
  },
  {
    id: 'dec_yearend_creator_saas',
    label: 'Year-End Creator, SaaS & Hosting Launches',
    bannerTitle: 'Year-End Creator, Web Hosting & SaaS Launch Window',
    bannerSubtitle: 'Founders and creators locking in annual web hosting, video editing, and course platform setups for the new year.',
    startMonth: 12,
    startDay: 1,
    endMonth: 12,
    endDay: 31,
    sectors: ['CREATOR_SAAS_HOSTING'],
    priority: 90,
    queriesBySector: {
      CREATOR_SAAS_HOSTING: [
        'best web hosting and online course platform for creators India',
        'year end video editing and website hosting deals for startups'
      ]
    }
  },

  // ── JANUARY: Sankranti / Pongal & Republic Day Sales ──
  {
    id: 'jan_sankranti_republic_day',
    label: 'Sankranti, Pongal & Republic Day Mega Sales',
    bannerTitle: 'Sankranti, Pongal & Republic Day Sale Wave',
    bannerSubtitle: 'Major January electronics, fashion, furniture, and travel savings across verified Indian partner stores.',
    startMonth: 1,
    startDay: 5,
    endMonth: 1,
    endDay: 28,
    sectors: ['ELECTRONICS_APPLIANCES', 'FASHION_FOOTWEAR', 'HOME_FURNITURE', 'TRAVEL_FLIGHTS', 'BABY_KIDS'],
    priority: 98,
    queriesBySector: {
      ELECTRONICS_APPLIANCES: ['Republic Day sale electronics laptops audio deals India'],
      FASHION_FOOTWEAR: ['Sankranti Pongal and Republic Day fashion footwear offers India'],
      HOME_FURNITURE: ['Republic Day furniture and mattress deals India'],
      TRAVEL_FLIGHTS: ['Republic Day long weekend flight booking deals India'],
      BABY_KIDS: ['January winter clearance baby and kids essentials India']
    }
  },

  // ── FEBRUARY: Valentine's Gifting & Dining ──
  {
    id: 'feb_valentines_gifting',
    label: "Valentine's Day Gifting & Dining",
    bannerTitle: "Valentine's Week Gifting, Jewellery & Celebration Offers",
    bannerSubtitle: 'Flowers, fine accessories, wallets, and celebration ideas from verified Indian partners.',
    startMonth: 2,
    startDay: 1,
    endMonth: 2,
    endDay: 16,
    sectors: ['GIFTING_CELEBRATIONS', 'FASHION_FOOTWEAR', 'ENTERTAINMENT_DINING_CARDS'],
    priority: 95,
    queriesBySector: {
      GIFTING_CELEBRATIONS: ['best Valentine day gifts flowers jewellery watches India'],
      FASHION_FOOTWEAR: ['Valentine week outfits and accessories offers India'],
      ENTERTAINMENT_DINING_CARDS: ['Valentine dining out and movie ticket card offers India']
    }
  },

  // ── MARCH: Financial Year-End SaaS/Tax & Early Summer AC/Cooler Prep ──
  {
    id: 'mar_fy_end_and_summer_prep',
    label: 'Financial Year-End SaaS & Early Summer Cooling Prep',
    bannerTitle: 'March FY-End Software Budgets & Summer AC/Cooler Prep',
    bannerSubtitle: 'Business annual SaaS/hosting renewals plus early-season cooling and home appliance upgrades.',
    startMonth: 3,
    startDay: 1,
    endMonth: 3,
    endDay: 31,
    sectors: ['CREATOR_SAAS_HOSTING', 'ELECTRONICS_APPLIANCES', 'HOME_FURNITURE'],
    priority: 92,
    queriesBySector: {
      CREATOR_SAAS_HOSTING: ['financial year end web hosting and creator SaaS tools India'],
      ELECTRONICS_APPLIANCES: ['best split AC air cooler and ceiling fan deals India summer'],
      HOME_FURNITURE: ['summer breathable mattress and home cooling upgrades India']
    }
  },

  // ── APRIL – MAY: IPL Entertainment/Cards & Summer Vacation Travel ──
  {
    id: 'apr_may_ipl_summer_travel',
    label: 'IPL Season Entertainment & Summer Vacation Travel',
    bannerTitle: 'IPL Season Dining/Cards & Summer Vacation Travel Wave',
    bannerSubtitle: 'Match-night dining, credit card perks, summer holiday flights, and cooling electronics across verified partners.',
    startMonth: 4,
    startDay: 1,
    endMonth: 5,
    endDay: 31,
    sectors: ['ENTERTAINMENT_DINING_CARDS', 'TRAVEL_FLIGHTS', 'ELECTRONICS_APPLIANCES', 'BABY_KIDS'],
    priority: 94,
    queriesBySector: {
      ENTERTAINMENT_DINING_CARDS: ['best dining food delivery and credit card offers India IPL season'],
      TRAVEL_FLIGHTS: ['summer vacation family flight booking deals India'],
      ELECTRONICS_APPLIANCES: ['summer AC smart TV and audio deals India'],
      BABY_KIDS: ['summer vacation kids clothing and travel essentials India']
    }
  },

  // ── JUNE – AUGUST: Monsoon, Back-to-School & Independence Day Sales ──
  {
    id: 'jun_aug_monsoon_back_to_school_independence',
    label: 'Monsoon Essentials, Back-to-School & Independence Day Sales',
    bannerTitle: 'Monsoon, Back-to-School & Independence Day Sale Wave',
    bannerSubtitle: 'Student laptops, monsoon footwear, home essentials, and Freedom Sale deals across verified Indian partners.',
    startMonth: 6,
    startDay: 1,
    endMonth: 8,
    endDay: 20,
    sectors: ['ELECTRONICS_APPLIANCES', 'FASHION_FOOTWEAR', 'HOME_FURNITURE', 'BABY_KIDS', 'CREATOR_SAAS_HOSTING'],
    priority: 92,
    queriesBySector: {
      ELECTRONICS_APPLIANCES: ['back to college laptop earbuds and Independence Day electronics deals India'],
      FASHION_FOOTWEAR: ['monsoon footwear and Independence Day fashion deals India'],
      HOME_FURNITURE: ['monsoon home organization and Independence Day furniture deals India'],
      BABY_KIDS: ['back to school bags shoes and kids essentials India'],
      CREATOR_SAAS_HOSTING: ['student and creator website hosting course tools India']
    }
  },

  // ── SEPTEMBER – NOVEMBER: Navratri, Dussehra, Diwali & Big Billion Festive Peaks ──
  {
    id: 'sep_nov_diwali_festive_peak',
    label: 'Navratri, Diwali & Festive Mega Sales',
    bannerTitle: 'Navratri, Dussehra & Diwali Festive Mega-Sale Wave',
    bannerSubtitle: 'Peak Indian festive demand across electronics, ethnicwear, home upgrades, Diwali gifting, and holiday travel.',
    startMonth: 9,
    startDay: 15,
    endMonth: 11,
    endDay: 25,
    sectors: [
      'ELECTRONICS_APPLIANCES',
      'FASHION_FOOTWEAR',
      'HOME_FURNITURE',
      'GIFTING_CELEBRATIONS',
      'TRAVEL_FLIGHTS',
      'BABY_KIDS',
      'ENTERTAINMENT_DINING_CARDS',
      'QUICK_COMMERCE_FOOD'
    ],
    priority: 100,
    queriesBySector: {
      ELECTRONICS_APPLIANCES: ['Diwali festive sale electronics TVs audio and appliances India'],
      FASHION_FOOTWEAR: ['Navratri and Diwali ethnic wear festive footwear deals India'],
      HOME_FURNITURE: ['Diwali home makeover furniture and mattress offers India'],
      GIFTING_CELEBRATIONS: ['Diwali festive gift hampers sweets flowers jewellery India'],
      TRAVEL_FLIGHTS: ['Diwali holiday flight tickets booking offers India'],
      BABY_KIDS: ['Diwali festive kids ethnic wear and gifts India'],
      ENTERTAINMENT_DINING_CARDS: ['Diwali festive credit card cashback and dining offers India'],
      QUICK_COMMERCE_FOOD: ['Diwali instant grocery sweets and food delivery deals Blinkit Swiggy Zepto India']
    }
  }
];

const EVERGREEN_DEFAULT_QUERIES: Readonly<Record<TrendSectorCode, string>> = {
  TRAVEL_FLIGHTS: 'best domestic and international flight and hotel booking offers India',
  ELECTRONICS_APPLIANCES: 'verified electronics audio smartwatches and home appliance deals India',
  HOME_FURNITURE: 'verified home furniture and mattress deals India',
  GIFTING_CELEBRATIONS: 'best online gifts flowers jewellery and accessories India',
  FASHION_FOOTWEAR: 'verified Indian fashion ethnic wear and footwear deals',
  BABY_KIDS: 'verified baby care toys and kids apparel offers India',
  CREATOR_SAAS_HOSTING: 'best web hosting video editing and online course SaaS tools India',
  ENTERTAINMENT_DINING_CARDS: 'best Indian credit card dining and movie offers',
  QUICK_COMMERCE_FOOD: 'best instant grocery food delivery offers Blinkit Swiggy Instamart Zepto India'
};

/**
 * Converts a Date into IST (UTC+05:30) year/month/day components deterministically.
 */
export function getIstDateParts(now: Date = new Date()): {
  year: number;
  month: number;
  day: number;
  isoDate: string;
} {
  const istMs = now.getTime() + 330 * 60_000;
  const d = new Date(istMs);
  const year = d.getUTCFullYear();
  const month = d.getUTCMonth() + 1;
  const day = d.getUTCDate();
  const isoDate = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return { year, month, day, isoDate };
}

function utcDayEpoch(year: number, month: number, day: number): number {
  return Math.floor(Date.UTC(year, month - 1, day) / 86_400_000);
}

/**
 * Checks whether a seasonal wave is currently active OR starts within `lookaheadDays` (default 14).
 * Handles year-boundary wrapping cleanly (e.g., Dec 20 looking ahead to Jan 5, or Dec 1 -> Jan 20).
 */
function evaluateWaveForDate(
  wave: SeasonalTrendWave,
  year: number,
  month: number,
  day: number,
  lookaheadDays: number = LOOKAHEAD_DAYS
): ActiveSeasonalWave | null {
  const todayEpoch = utcDayEpoch(year, month, day);
  const wrapsYear =
    wave.endMonth < wave.startMonth ||
    (wave.endMonth === wave.startMonth && wave.endDay < wave.startDay);

  const candidateYears = [year - 1, year, year + 1];
  let best: ActiveSeasonalWave | null = null;

  for (const startYear of candidateYears) {
    const startEpoch = utcDayEpoch(startYear, wave.startMonth, wave.startDay);
    const endYear = wrapsYear ? startYear + 1 : startYear;
    const endEpoch = utcDayEpoch(endYear, wave.endMonth, wave.endDay);

    if (todayEpoch >= startEpoch && todayEpoch <= endEpoch) {
      return {
        ...wave,
        daysUntilStart: 0,
        isLiveNow: true,
        windowStatus: 'LIVE_NOW'
      };
    }

    const daysUntilStart = startEpoch - todayEpoch;
    if (daysUntilStart > 0 && daysUntilStart <= lookaheadDays) {
      if (!best || daysUntilStart < best.daysUntilStart) {
        best = {
          ...wave,
          daysUntilStart,
          isLiveNow: false,
          windowStatus: 'UPCOMING_14D'
        };
      }
    }
  }

  return best;
}

/**
 * Returns all seasonal waves active today or starting within the next 14 days,
 * optionally filtered to only waves overlapping `activeSectors`.
 */
export function getActiveSeasonalWaves(
  now: Date = new Date(),
  activeSectors?: ReadonlySet<TrendSectorCode>,
  lookaheadDays: number = LOOKAHEAD_DAYS
): ActiveSeasonalWave[] {
  const { year, month, day } = getIstDateParts(now);
  const active: ActiveSeasonalWave[] = [];

  for (const wave of INDIAN_SEASONAL_TREND_WAVES) {
    if (activeSectors && !wave.sectors.some((s) => activeSectors.has(s))) {
      continue;
    }
    const match = evaluateWaveForDate(wave, year, month, day, lookaheadDays);
    if (match) {
      active.push(match);
    }
  }

  active.sort((a, b) => {
    if (a.isLiveNow !== b.isLiveNow) return a.isLiveNow ? -1 : 1;
    if (b.priority !== a.priority) return b.priority - a.priority;
    return a.daysUntilStart - b.daysUntilStart;
  });

  return active;
}

/**
 * Returns the time-oriented seasonal trend banner for a specific sector hub on `now`.
 */
export function getSectorTrendBanner(
  sectorCode: TrendSectorCode,
  now: Date = new Date()
): SectorTrendBanner {
  const { isoDate } = getIstDateParts(now);
  const waves = getActiveSeasonalWaves(now, new Set([sectorCode]));
  if (waves.length > 0) {
    const top = waves[0];
    return {
      sectorCode,
      waveId: top.id,
      badge: top.isLiveNow ? `LIVE TREND • ${top.label}` : `UPCOMING IN ${top.daysUntilStart}D • ${top.label}`,
      headline: top.bannerTitle,
      subtitle: top.bannerSubtitle,
      windowStatus: top.windowStatus,
      istDate: isoDate
    };
  }

  return {
    sectorCode,
    waveId: 'evergreen_verified',
    badge: 'VERIFIED ACTIVE SECTOR',
    headline: 'Live Verified Indian Partner Offers',
    subtitle: 'Tracking active verified merchants and fresh price-checked offers in this sector.',
    windowStatus: 'EVERGREEN',
    istDate: isoDate
  };
}

/**
 * Selects a dynamic, rotating discovery query strictly backed by ACTIVE Cuelinks
 * campaigns in D1 and prioritized by today's rolling 14-day seasonal demand waves.
 * Fails closed (`null`) if zero active verified non-excluded campaigns exist.
 */
export function selectRotatingActiveSectorQuery<T extends CampaignLike>(
  campaigns: readonly T[],
  options: { now?: Date; rotationIndex?: number } = {}
): DynamicSectorDiscoverySelection | null {
  const now = options.now ?? new Date();
  const { isoDate, year, month, day } = getIstDateParts(now);
  const grouped = groupAndRankCampaignsBySector(campaigns);
  const activeSectorCodes = new Set<TrendSectorCode>(grouped.keys());

  if (activeSectorCodes.size === 0) {
    return null;
  }

  const waves = getActiveSeasonalWaves(now, activeSectorCodes);

  interface CandidateSlot {
    sectorCode: TrendSectorCode;
    query: string;
    waveId: string;
    waveLabel: string;
    rankedCampaigns: RankedSectorCampaign<T>[];
    score: number;
  }

  const candidates: CandidateSlot[] = [];
  const seenSectorQuery = new Set<string>();

  for (const wave of waves) {
    for (const sector of wave.sectors) {
      const sectorCampaigns = grouped.get(sector);
      if (!sectorCampaigns || sectorCampaigns.length === 0) continue;
      const queries = wave.queriesBySector[sector] || [EVERGREEN_DEFAULT_QUERIES[sector]];
      const topPayout = sectorCampaigns[0]?.payoutScore ?? 0;
      for (const q of queries) {
        const key = `${sector}:${q}`;
        if (seenSectorQuery.has(key)) continue;
        seenSectorQuery.add(key);
        candidates.push({
          sectorCode: sector,
          query: q,
          waveId: wave.id,
          waveLabel: wave.label,
          rankedCampaigns: sectorCampaigns,
          score: wave.priority + (wave.isLiveNow ? 25 : 0) + topPayout * 0.2
        });
      }
    }
  }

  // Fallback to highest-payout active sectors if no specific seasonal wave matched today
  if (candidates.length === 0) {
    for (const [sector, sectorCampaigns] of grouped.entries()) {
      if (sectorCampaigns.length === 0) continue;
      candidates.push({
        sectorCode: sector,
        query: EVERGREEN_DEFAULT_QUERIES[sector],
        waveId: 'evergreen_active_sector',
        waveLabel: 'Active Verified Partner Sector',
        rankedCampaigns: sectorCampaigns,
        score: sectorCampaigns[0]?.payoutScore ?? 0
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score || a.sectorCode.localeCompare(b.sectorCode));

  const defaultRotationIndex = utcDayEpoch(year, month, day) + now.getUTCHours();
  const idx =
    Math.abs(options.rotationIndex ?? defaultRotationIndex) % Math.max(1, candidates.length);
  const chosen = candidates[idx];

  return {
    sectorCode: chosen.sectorCode,
    query: chosen.query,
    waveId: chosen.waveId,
    waveLabel: chosen.waveLabel,
    matchedMerchants: chosen.rankedCampaigns
      .slice(0, 5)
      .map((c) => String(c.campaign.name || c.normalizedDomain)),
    activeSectorCount: activeSectorCodes.size,
    istDate: isoDate
  };
}
