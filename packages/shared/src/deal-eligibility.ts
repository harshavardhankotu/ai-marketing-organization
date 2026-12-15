export const DEAL_FRESHNESS_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
export const DEAL_FUTURE_CLOCK_SKEW_TOLERANCE_MS = 5 * 60 * 1000;

export const BLOCKED_DEAL_STATUSES = new Set([
  'EXPIRED',
  'REJECTED',
  'OUT_OF_STOCK',
  'INACTIVE',
  'UNVERIFIED',
  'UNVERIFIED_FEED',
  'FAILED',
  'TEST',
  'SIMULATED',
  'PRODUCT_ONLY_UNMONETIZED',
  'PAUSED',
  'PAUSED_SEEDED_DEMAND'
]);

export const HARD_BLOCKED_DEAL_STATUSES = new Set([
  'EXPIRED',
  'REJECTED',
  'OUT_OF_STOCK',
  'INACTIVE',
  'UNVERIFIED',
  'UNVERIFIED_FEED',
  'FAILED',
  'TEST',
  'SIMULATED',
  'PAUSED',
  'PAUSED_SEEDED_DEMAND'
]);

export const ALLOWED_DEAL_VERIFICATION_STATUSES = new Set([
  'VERIFIED',
  'AFFILIATE_VERIFIED',
  'VERIFIED_WITH_CONDITIONS'
]);

export interface DealEligibilityResult {
  eligible: boolean;
  reason?: string;
}

export interface DealEligibilityOptions {
  nowMs?: number;
  maxVerifiedAgeMs?: number;
  maxFutureSkewMs?: number;
  requireVerifiedStatus?: boolean;
  requireMonetizable?: boolean;
  requireProdFlags?: boolean;
  allowMissingLastVerifiedAt?: boolean;
}

/**
 * Parses ISO or SQLite UTC ('YYYY-MM-DD HH:MM:SS') timestamps to epoch ms.
 */
export function parseDealTimestampMs(value: unknown): number | null {
  if (value === undefined || value === null) return null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value !== 'string') return null;
  const raw = value.trim();
  if (!raw) return null;
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(raw)
    ? `${raw.replace(' ', 'T')}Z`
    : raw;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

function readBinaryFlag(value: unknown): 0 | 1 | null {
  if (value === true || value === 1 || value === '1') return 1;
  if (value === false || value === 0 || value === '0') return 0;
  return null;
}

/**
 * Canonical public deal eligibility predicate shared across catalogue queries,
 * deal resolution, customer-desk matching, and outbound /go/:dealId redirects.
 */
export function evaluateDealEligibility(
  deal: Record<string, any> | null | undefined,
  options: DealEligibilityOptions = {}
): DealEligibilityResult {
  if (!deal || typeof deal !== 'object') {
    return { eligible: false, reason: 'DEAL_MISSING' };
  }

  const nowMs = options.nowMs ?? Date.now();
  const maxVerifiedAgeMs = options.maxVerifiedAgeMs ?? DEAL_FRESHNESS_MAX_AGE_MS;
  const maxFutureSkewMs = options.maxFutureSkewMs ?? DEAL_FUTURE_CLOCK_SKEW_TOLERANCE_MS;

  const isRotatedOut =
    deal.isRotatedOut === true ||
    deal.is_rotated_out === true ||
    deal.is_rotated_out === 1 ||
    String(deal.catalogSlot ?? deal.catalog_slot ?? '').trim().toUpperCase() === 'ROTATED_OUT_STALE' ||
    String(deal.evolutionStatus ?? deal.evolution_status ?? '').trim().toUpperCase() === 'STALE_ROTATED_OUT';
  if (isRotatedOut) {
    return { eligible: false, reason: 'DEAL_ROTATED_OUT' };
  }

  const expiryRaw = deal.expiryDate ?? deal.expiry_date ?? deal.expiresAt ?? deal.expires_at;
  if (expiryRaw !== undefined && expiryRaw !== null && String(expiryRaw).trim() !== '') {
    const expiryMs = parseDealTimestampMs(expiryRaw);
    if (expiryMs === null || expiryMs <= nowMs) {
      return { eligible: false, reason: 'DEAL_EXPIRED' };
    }
  }

  const availability = String(deal.availability ?? '').trim().toUpperCase();
  if (availability !== 'IN_STOCK') {
    return {
      eligible: false,
      reason: availability === 'OUT_OF_STOCK' ? 'DEAL_OUT_OF_STOCK' : 'DEAL_AVAILABILITY_INVALID'
    };
  }

  const rawPrice =
    deal.currentPriceINR ??
    deal.current_price_inr ??
    deal.priceINR ??
    deal.price_inr;
  const price = Number(rawPrice);
  if (!Number.isFinite(price) || price <= 0) {
    return { eligible: false, reason: 'DEAL_PRICE_INVALID' };
  }

  const status = String(deal.verificationStatus ?? deal.verification_status ?? '').trim().toUpperCase();
  if (HARD_BLOCKED_DEAL_STATUSES.has(status)) {
    return { eligible: false, reason: `DEAL_STATUS_${status}` };
  }
  if (options.requireVerifiedStatus !== false) {
    if (!ALLOWED_DEAL_VERIFICATION_STATUSES.has(status)) {
      return { eligible: false, reason: 'DEAL_UNVERIFIED_STATUS' };
    }
  }

  const verifiedAtRaw = deal.lastVerifiedAt ?? deal.last_verified_at;
  if (verifiedAtRaw === undefined || verifiedAtRaw === null || String(verifiedAtRaw).trim() === '') {
    if (!options.allowMissingLastVerifiedAt) {
      return { eligible: false, reason: 'DEAL_LAST_VERIFIED_MISSING' };
    }
  } else {
    const verifiedMs = parseDealTimestampMs(verifiedAtRaw);
    if (verifiedMs === null) {
      return { eligible: false, reason: 'DEAL_LAST_VERIFIED_INVALID' };
    }
    if (verifiedMs - nowMs > maxFutureSkewMs) {
      return { eligible: false, reason: 'DEAL_LAST_VERIFIED_FUTURE' };
    }
    if (nowMs - verifiedMs > maxVerifiedAgeMs) {
      return { eligible: false, reason: 'DEAL_STALE_UNVERIFIED' };
    }
  }

  if (options.requireMonetizable !== false) {
    const monetizableFlag = readBinaryFlag(deal.isMonetizable ?? deal.is_monetizable);
    if (monetizableFlag !== 1) {
      return { eligible: false, reason: 'DEAL_NOT_MONETIZABLE' };
    }
    const productVerifiedFlag = readBinaryFlag(deal.productVerified ?? deal.product_verified);
    if (productVerifiedFlag === 0) {
      return { eligible: false, reason: 'DEAL_PRODUCT_UNVERIFIED' };
    }
    if (options.requireProdFlags) {
      const affiliateVerifiedFlag = readBinaryFlag(deal.affiliateVerified ?? deal.affiliate_verified);
      if (productVerifiedFlag !== 1 || affiliateVerifiedFlag !== 1) {
        return { eligible: false, reason: 'DEAL_PROD_VERIFICATION_REQUIRED' };
      }
    }
  }

  return { eligible: true };
}

export function isDealEligibleForPublic(
  deal: Record<string, any> | null | undefined,
  options: DealEligibilityOptions = {}
): boolean {
  return evaluateDealEligibility(deal, options).eligible;
}

/**
 * Returns true ONLY when the deal has a valid monetizable flag AND at least one
 * non-null positive payout/EPC metric (`verifiedCommissionRatePercent`,
 * `grossCommissionPerApprovedOrderINR`, `providerEpc7dINR`, or positive `payoutRate`).
 */
export function resolveVerifiedPayoutMonetizable(deal: Record<string, any> | null | undefined): boolean {
  if (!deal || typeof deal !== 'object') return false;
  if (deal.isMonetizable === false || deal.is_monetizable === 0 || deal.is_monetizable === '0') {
    return false;
  }
  const numericCandidates = [
    deal.verifiedCommissionRatePercent,
    deal.verified_commission_rate_percent,
    deal.commissionRatePercent,
    deal.grossCommissionPerApprovedOrderINR,
    deal.gross_commission_per_approved_order_inr,
    deal.providerEpc7dINR,
    deal.epc7d,
    deal.epc_7d,
    deal.evidenceJson?.verifiedCommissionRatePercent,
    deal.evidenceJson?.grossCommissionPerApprovedOrderINR,
    deal.evidenceJson?.providerEpc7dINR,
    deal.evidenceJson?.epc_7d
  ];
  for (const candidate of numericCandidates) {
    if (candidate !== null && candidate !== undefined && candidate !== '') {
      const n = Number(candidate);
      if (Number.isFinite(n) && n > 0) return true;
    }
  }
  const payoutStr = String(deal.payoutRate ?? deal.payout_rate ?? deal.campaign?.payout_rate ?? '').trim();
  const match = payoutStr.replace(/,/g, '').match(/(\d+(?:\.\d+)?)/);
  return Boolean(match && Number(match[1]) > 0);
}

export interface SocialDealEligibilityResult {
  allowed: boolean;
  reason?: string;
}

const PROHIBITED_SOCIAL_CATEGORY_REGEX =
  /\b(?:health\s*(?:&|and)\s*beauty|health|skin\s*care|skincare|supplements?|medical|pharma(?:cy|ceuticals?)?|healthkart)\b/i;

const PROHIBITED_SOCIAL_KEYWORD_REGEX =
  /\b(?:skin\s*care|skincare|sunscreen|spf\s*\d*|spf|serums?|niacinamide|moisturi[sz]ers?|cleansers?|face\s*wash|vitamins?|supplements?|proteins?|tablets?|capsules?|medicines?|medical|pharma(?:cy|ceuticals?)?|health\s*(?:&|and)\s*beauty|healthkart|hk\s*vitals|hkvitals)\b/i;

export function isProhibitedHealthSkincareSupplementDeal(deal: Record<string, any>): boolean {
  const categoryFields = [
    deal.category,
    deal.subCategory,
    deal.sub_category,
    deal.department,
    deal.vertical,
    deal.sector
  ]
    .filter((v) => typeof v === 'string' && v.trim().length > 0)
    .join(' ');

  if (categoryFields && PROHIBITED_SOCIAL_CATEGORY_REGEX.test(categoryFields)) {
    return true;
  }

  const tagsText = Array.isArray(deal.tags)
    ? deal.tags.filter((t: unknown) => typeof t === 'string').join(' ')
    : (typeof deal.tags === 'string' ? deal.tags : '');

  const keywordFields = [
    deal.title,
    deal.name,
    deal.slug,
    deal.category,
    deal.subCategory,
    deal.sub_category,
    deal.brand,
    deal.merchant,
    deal.merchant_domain,
    deal.merchantDomain,
    deal.product_url,
    deal.productUrl,
    deal.destination_url,
    deal.url,
    deal.description,
    deal.summary,
    deal.buyerFitSummary,
    deal.buyer_fit_summary,
    tagsText
  ]
    .filter((v) => typeof v === 'string' && v.trim().length > 0)
    .join(' ');

  if (keywordFields && PROHIBITED_SOCIAL_KEYWORD_REGEX.test(keywordFields)) {
    return true;
  }

  return false;
}

/**
 * Canonical fail-closed compliance gate for social deal-card dispatches (Telegram/Facebook/Instagram).
 * Enforces lrn_block_health_skincare_supplements alongside missing-payload, price, merchant,
 * publisher-permission, affiliate-verification, and core deal-eligibility checks.
 */
export function evaluateSocialDealEligibility(deal: unknown): SocialDealEligibilityResult {
  if (!deal || typeof deal !== 'object' || Array.isArray(deal)) {
    return { allowed: false, reason: 'POLICY_BLOCKED:MISSING_DEAL_PAYLOAD' };
  }

  const record = deal as Record<string, any>;
  if (!record.id && !record.dealId && !record.slug && !record.title) {
    return { allowed: false, reason: 'POLICY_BLOCKED:MISSING_DEAL_PAYLOAD' };
  }

  const rawPrice =
    record.currentPriceINR ??
    record.current_price_inr ??
    record.priceINR ??
    record.price_inr;
  const price = Number(rawPrice);
  if (!Number.isFinite(price) || price <= 0) {
    return { allowed: false, reason: 'POLICY_BLOCKED:DEAL_PRICE_INVALID' };
  }

  if (
    record.socialMediaPublishersAllowed !== true ||
    record.evidence?.socialMediaPublishersAllowed === false ||
    record.evidence?.social_media_publishers_allowed === false ||
    record.evidenceJson?.socialMediaPublishersAllowed === false ||
    record.evidenceJson?.social_media_publishers_allowed === false
  ) {
    return {
      allowed: false,
      reason: 'POLICY_BLOCKED:SOCIAL_MEDIA_PUBLISHER_NOT_ALLOWED'
    };
  }

  if (/dot\s*&\s*key/i.test(String(record.merchant || record.brand || ''))) {
    return {
      allowed: false,
      reason: 'POLICY_BLOCKED:MERCHANT_SOCIAL_RESTRICTED'
    };
  }

  if (isProhibitedHealthSkincareSupplementDeal(record)) {
    return {
      allowed: false,
      reason: 'POLICY_BLOCKED:LRN_BLOCK_HEALTH_SKINCARE_SUPPLEMENTS'
    };
  }

  if (record.affiliateVerified === false || record.affiliate_verified === 0 || record.affiliate_verified === '0') {
    return { allowed: false, reason: 'POLICY_BLOCKED:DEAL_AFFILIATE_UNVERIFIED' };
  }

  const hasVerificationStatus =
    record.verificationStatus !== undefined || record.verification_status !== undefined;
  const hasMonetizableFlag =
    record.isMonetizable !== undefined || record.is_monetizable !== undefined;
  const hasAvailability = record.availability !== undefined;
  const hasLastVerifiedAt =
    record.lastVerifiedAt !== undefined || record.last_verified_at !== undefined;

  const normalizedCheck = evaluateDealEligibility(
    {
      ...record,
      availability: hasAvailability ? record.availability : 'IN_STOCK',
      currentPriceINR: price
    },
    {
      requireVerifiedStatus: hasVerificationStatus,
      requireMonetizable: hasMonetizableFlag,
      allowMissingLastVerifiedAt: !hasLastVerifiedAt
    }
  );
  if (!normalizedCheck.eligible) {
    return {
      allowed: false,
      reason: `POLICY_BLOCKED:${normalizedCheck.reason || 'DEAL_INELIGIBLE'}`
    };
  }

  return { allowed: true };
}

export type ShortAttributionCode = 'g' | 'b' | 'tg' | 's';

export interface ResolvedShortAttribution {
  code: ShortAttributionCode | null;
  utmSource: string;
  utmMedium: string;
  utmCampaign: string;
}

const SHORT_ATTRIBUTION_MAP: Record<ShortAttributionCode, Omit<ResolvedShortAttribution, 'code'>> = {
  g: { utmSource: 'google', utmMedium: 'organic_search', utmCampaign: 'search_discover' },
  b: { utmSource: 'bing', utmMedium: 'organic_search', utmCampaign: 'indexnow_discover' },
  tg: { utmSource: 'telegram', utmMedium: 'channel_button', utmCampaign: 'cmp_card' },
  s: { utmSource: 'social', utmMedium: 'share_link', utmCampaign: 'organic_share' }
};

/**
 * Resolves compact consumer-facing `?r=g|b|tg|s` source codes into structured
 * D1 attribution fields while supporting standard utm_* query fallbacks.
 */
export function resolveShortAttributionCode(
  shortCode?: string | null,
  explicitUtm?: { utmSource?: string; utmMedium?: string; utmCampaign?: string }
): ResolvedShortAttribution {
  const normalized = String(shortCode || '').trim().toLowerCase() as ShortAttributionCode;
  if (normalized && normalized in SHORT_ATTRIBUTION_MAP) {
    const mapped = SHORT_ATTRIBUTION_MAP[normalized];
    return {
      code: normalized,
      utmSource: String(explicitUtm?.utmSource || '').trim() || mapped.utmSource,
      utmMedium: String(explicitUtm?.utmMedium || '').trim() || mapped.utmMedium,
      utmCampaign: String(explicitUtm?.utmCampaign || '').trim() || mapped.utmCampaign
    };
  }
  return {
    code: null,
    utmSource: String(explicitUtm?.utmSource || '').trim() || 'direct',
    utmMedium: String(explicitUtm?.utmMedium || '').trim() || 'organic',
    utmCampaign: String(explicitUtm?.utmCampaign || '').trim() || 'consumer_guide'
  };
}

const INTERNAL_DEVELOPER_BRAND_REGEX =
  /\b(?:ai[\s_-]*marketing[\s_-]*organization(?:\s+engine)?|autonomous\s+(?:pipeline|commercial\s+engine|deal\s+discovery(?:\s+engine)?))\b/i;

/**
 * Strips internal system/developer brand labels from all consumer-facing HTML,
 * Open Graph tags, RSS feeds, and static pages.
 */
export function sanitizeConsumerBrandName(rawName?: string | null): string {
  const cleaned = String(rawName || '').trim();
  if (!cleaned || INTERNAL_DEVELOPER_BRAND_REGEX.test(cleaned)) {
    return 'Price Drop Deals India';
  }
  return cleaned;
}

export function stripInternalDeveloperCopy(text?: string | null): string {
  return String(text || '')
    .replace(/\bAI\s+Marketing\s+Organization(?:\s+Engine)?\b/gi, 'Price Drop Deals India')
    .replace(/\bAutonomous\s+(?:Pipeline|Commercial\s+Engine|Deal\s+Discovery(?:\s+Engine)?)\b/gi, 'Verified Savings Desk')
    .trim();
}

