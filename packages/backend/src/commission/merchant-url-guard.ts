import { DealSsrfGuard } from './deal-ssrf-guard.js';

/**
 * Canonical allowlist of approved Indian merchant root domain patterns.
 * Matches use exact root equality or dot-boundary subdomain matching (`*.domain`),
 * preventing prefix/suffix lookalike spoofing (e.g. `plumgoodness.com.attacker.test`).
 */
export const APPROVED_MERCHANT_DOMAIN_PATTERNS: readonly string[] = [
  // D2C / Shopify merchants
  'boat-lifestyle.com',
  'gonoise.com',
  'skullcandy.in',
  'palmonas.com',
  'swissbeauty.in',
  'ustraa.com',
  'themancompany.com',
  'wellbeingnutrition.com',
  'lavieworld.com',
  'zanducare.com',
  'worldofasaya.com',
  'dotandkey.com',
  'kamaayurveda.in',
  'plumgoodness.com',
  'mcaffeine.com',
  'beardo.in',
  'jaipurrugs.com',
  'kurlon.com',
  // Verified probeable D2C & OEM merchants
  'beminimalist.co',
  'thedermaco.com',
  'mamaearth.in',
  'aqualogica.in',
  'drsheths.com',
  'foxtale.in',
  'acer.com'
];

export const MAX_MERCHANT_REDIRECT_HOPS = 5;

/**
 * Generates a SQL pre-filter matching HTTPS URLs for allowlisted merchant domains
 * so background D1 scans skip unallowlisted hosts before TypeScript validation runs.
 */
export function buildApprovedMerchantUrlSqlPredicate(columnSql: string = 'product_url'): string {
  return `(${APPROVED_MERCHANT_DOMAIN_PATTERNS.map((domain) => {
    const safeDomain = domain.replace(/'/g, "''").toLowerCase();
    return `LOWER(COALESCE(${columnSql}, '')) LIKE 'https://%${safeDomain}%'`;
  }).join(' OR ')})`;
}

export interface MerchantUrlValidationOptions {
  allowAmazon?: boolean;
  extraAllowedDomains?: Iterable<string>;
}

export interface MerchantUrlValidationResult {
  allowed: boolean;
  hostname: string;
  rootDomain: string;
  isAmazon: boolean;
  normalizedUrl?: string;
  reason?: string;
}

export function normalizeMerchantHost(rawUrlOrDomain: string): string {
  const input = String(rawUrlOrDomain || '').trim().toLowerCase();
  if (!input) return '';
  try {
    const withScheme = input.includes('://') ? input : `https://${input}`;
    return new URL(withScheme).hostname.toLowerCase().replace(/^www\./, '').replace(/:\d+$/, '');
  } catch {
    return input
      .replace(/^https?:\/\//i, '')
      .split('/')[0]
      .split('?')[0]
      .split('#')[0]
      .replace(/^www\./, '')
      .replace(/:\d+$/, '')
      .toLowerCase();
  }
}

export function extractRegistrableDomain(urlOrDomain: string): string {
  const host = normalizeMerchantHost(urlOrDomain);
  if (!host || !host.includes('.')) return host;
  const parts = host.split('.').filter(Boolean);
  if (parts.length <= 2) return host;
  const lastTwo = parts.slice(-2).join('.');
  const twoPartTlds = new Set(['co.in', 'com.in', 'org.in', 'net.in', 'gov.in', 'ac.in', 'co.uk', 'com.au', 'co.jp']);
  if (twoPartTlds.has(lastTwo) && parts.length >= 3) {
    return parts.slice(-3).join('.');
  }
  return parts.slice(-2).join('.');
}

/**
 * Exact root or dot-boundary subdomain matcher (`host === domain || host.endsWith('.' + domain)`).
 */
export function matchesMerchantDomainBoundary(hostname: string, allowedDomain: string): boolean {
  const cleanHost = hostname.trim().toLowerCase().replace(/^www\./, '');
  const cleanDomain = normalizeMerchantHost(allowedDomain).replace(/\.+$/, '');
  if (!cleanHost || !cleanDomain || !cleanDomain.includes('.')) return false;
  return cleanHost === cleanDomain || cleanHost.endsWith(`.${cleanDomain}`);
}

/**
 * Validates any merchant URL before HTTP fetching, ingestion, probing, or affiliate conversion:
 * 1. Strictly HTTPS (`https:`)
 * 2. No embedded credentials (`username` / `password`)
 * 3. Standard port `443` only (empty port or `'443'`)
 * 4. Passes `DealSsrfGuard.isSafePublicUrl()` (blocks loopback, private IPs, metadata, internal TLDs)
 * 5. Exact root or dot-boundary match against `APPROVED_MERCHANT_DOMAIN_PATTERNS` (plus sanitized `extraAllowedDomains`)
 */
export function validateAllowedMerchantUrl(
  rawUrl?: string | null,
  options: MerchantUrlValidationOptions = {}
): MerchantUrlValidationResult {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) {
    return { allowed: false, hostname: '', rootDomain: '', isAmazon: false, reason: 'EMPTY_URL' };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { allowed: false, hostname: '', rootDomain: '', isAmazon: false, reason: 'INVALID_URL' };
  }

  if (parsed.username || parsed.password) {
    return {
      allowed: false,
      hostname: parsed.hostname.toLowerCase(),
      rootDomain: '',
      isAmazon: false,
      reason: 'URL_CREDENTIALS_FORBIDDEN'
    };
  }

  if (parsed.protocol.toLowerCase() !== 'https:') {
    return {
      allowed: false,
      hostname: parsed.hostname.toLowerCase(),
      rootDomain: '',
      isAmazon: false,
      reason: 'HTTPS_REQUIRED'
    };
  }

  if (parsed.port !== '' && parsed.port !== '443') {
    return {
      allowed: false,
      hostname: parsed.hostname.toLowerCase(),
      rootDomain: '',
      isAmazon: false,
      reason: 'NON_STANDARD_PORT_FORBIDDEN'
    };
  }

  const rawHostname = parsed.hostname.toLowerCase().trim();
  if (!rawHostname || rawHostname.endsWith('.')) {
    return {
      allowed: false,
      hostname: rawHostname,
      rootDomain: '',
      isAmazon: false,
      reason: 'INVALID_HOST'
    };
  }

  const ssrf = DealSsrfGuard.isSafePublicUrl(parsed.toString());
  if (!ssrf.safe) {
    return {
      allowed: false,
      hostname: rawHostname.replace(/^www\./, ''),
      rootDomain: '',
      isAmazon: false,
      reason: ssrf.reason || 'UNSAFE_URL'
    };
  }

  const hostname = rawHostname.replace(/^www\./, '');
  const rootDomain = extractRegistrableDomain(hostname);

  const isAmazonHost =
    matchesMerchantDomainBoundary(hostname, 'amazon.in') ||
    matchesMerchantDomainBoundary(hostname, 'amazon.com');

  if (isAmazonHost) {
    if (options.allowAmazon && matchesMerchantDomainBoundary(hostname, 'amazon.in')) {
      return {
        allowed: true,
        hostname,
        rootDomain,
        isAmazon: true,
        normalizedUrl: parsed.toString()
      };
    }
    return {
      allowed: false,
      hostname,
      rootDomain,
      isAmazon: true,
      reason: 'AMAZON_NOT_PROBEABLE'
    };
  }

  for (const domainPattern of APPROVED_MERCHANT_DOMAIN_PATTERNS) {
    if (matchesMerchantDomainBoundary(hostname, domainPattern)) {
      return {
        allowed: true,
        hostname,
        rootDomain: extractRegistrableDomain(domainPattern),
        isAmazon: false,
        normalizedUrl: parsed.toString()
      };
    }
  }

  if (options.extraAllowedDomains) {
    for (const extra of options.extraAllowedDomains) {
      const cleanExtra = normalizeMerchantHost(extra).replace(/\.+$/, '');
      if (
        !cleanExtra ||
        cleanExtra === 'amazon.in' ||
        cleanExtra.endsWith('.amazon.in') ||
        cleanExtra === 'amazon.com' ||
        cleanExtra.endsWith('.amazon.com')
      ) {
        continue;
      }
      if (!DealSsrfGuard.isSafePublicUrl(`https://${cleanExtra}`).safe) {
        continue;
      }
      if (matchesMerchantDomainBoundary(hostname, cleanExtra)) {
        return {
          allowed: true,
          hostname,
          rootDomain: extractRegistrableDomain(cleanExtra),
          isAmazon: false,
          normalizedUrl: parsed.toString()
        };
      }
    }
  }

  return {
    allowed: false,
    hostname,
    rootDomain,
    isAmazon: false,
    reason: 'UNALLOWLISTED_MERCHANT_DOMAIN'
  };
}

/**
 * Fetches an approved merchant URL with `redirect: 'manual'` and validates every
 * redirect hop against `validateAllowedMerchantUrl()` before following.
 */
export async function fetchApprovedMerchantWithRedirects(
  initialUrl: string,
  options: {
    fetchFn?: typeof fetch;
    init?: RequestInit;
    maxHops?: number;
    allowAmazon?: boolean;
    extraAllowedDomains?: Iterable<string>;
  } = {}
): Promise<{ response: Response; finalUrl: string }> {
  const fetchImpl = options.fetchFn || globalThis.fetch;
  const maxHops = Math.max(0, Math.min(10, options.maxHops ?? MAX_MERCHANT_REDIRECT_HOPS));

  let currentUrl = String(initialUrl || '').trim();
  const initialCheck = validateAllowedMerchantUrl(currentUrl, {
    allowAmazon: options.allowAmazon ?? false,
    extraAllowedDomains: options.extraAllowedDomains
  });
  if (!initialCheck.allowed) {
    throw new Error(`SSRF_OR_UNALLOWLISTED_URL: ${initialCheck.reason || 'UNALLOWLISTED_MERCHANT_DOMAIN'} (${currentUrl})`);
  }

  for (let hop = 0; hop <= maxHops; hop++) {
    const response = await fetchImpl(currentUrl, {
      ...(options.init || {}),
      redirect: 'manual'
    });

    if (response.status >= 300 && response.status < 400) {
      const rawLocation =
        typeof response.headers?.get === 'function'
          ? response.headers.get('location')
          : ((response.headers as any)?.location ?? null);
      try {
        await response.body?.cancel?.();
      } catch {}

      if (!rawLocation || !String(rawLocation).trim()) {
        throw new Error(`MERCHANT_REDIRECT_MISSING_LOCATION (HTTP ${response.status} at ${currentUrl})`);
      }

      if (hop >= maxHops) {
        throw new Error(`MERCHANT_REDIRECT_LIMIT_EXCEEDED: Exceeded ${maxHops} redirect hops from ${initialUrl}`);
      }

      let nextUrl: string;
      try {
        nextUrl = new URL(String(rawLocation).trim(), currentUrl).toString();
      } catch {
        throw new Error(`MERCHANT_REDIRECT_INVALID_LOCATION: '${rawLocation}'`);
      }

      const nextCheck = validateAllowedMerchantUrl(nextUrl, {
        allowAmazon: options.allowAmazon ?? false,
        extraAllowedDomains: options.extraAllowedDomains
      });
      if (!nextCheck.allowed) {
        throw new Error(
          `SSRF_OR_UNALLOWLISTED_REDIRECT: Redirect target '${nextUrl}' rejected (${nextCheck.reason || 'UNALLOWLISTED_MERCHANT_DOMAIN'})`
        );
      }

      currentUrl = nextUrl;
      continue;
    }

    return { response, finalUrl: currentUrl };
  }

  throw new Error(`MERCHANT_REDIRECT_LIMIT_EXCEEDED: Exceeded ${maxHops} redirect hops from ${initialUrl}`);
}
