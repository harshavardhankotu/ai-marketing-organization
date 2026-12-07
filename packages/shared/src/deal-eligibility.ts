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
