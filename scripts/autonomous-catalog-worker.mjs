#!/usr/bin/env node
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

export const LEDGER_HEADER =
  'date,deal_id,merchant,price_inr,unit_price,availability,source_url,prev_hash,entry_hash';

export const APPROVED_SHOPIFY_SKINCARE_MERCHANTS = [
  {
    merchant: 'Plum Goodness',
    brand: 'Plum',
    slug: 'plum',
    origin: 'https://plumgoodness.com',
    campaignId: '4098',
    maxPriceINR: 800
  },
  {
    merchant: 'Dot & Key',
    brand: 'Dot & Key',
    slug: 'dotandkey',
    origin: 'https://www.dotandkey.com',
    campaignId: '4879',
    maxPriceINR: 800
  }
];

const SKINCARE_POSITIVE_REGEX =
  /\b(?:serum|niacinamide|vitamin\s*c|hyaluronic|salicylic|retinol|glycolic|sunscreen|moisturizer|moisturiser|face\s*wash|cleanser|toner|gel|sleeping\s*mask|ceramide)\b/i;

const SKINCARE_EXCLUDE_REGEX =
  /\b(?:combo|kit|gift\s*set|bundle|pack\s*of\s*[2-9]|supplement|nutrition|protein|tablet|capsule|gummies|perfume|body\s*mist|shampoo|conditioner)\b/i;

export function normalizeCanonicalUrl(rawUrl) {
  return String(rawUrl || '').trim().toLowerCase().replace(/\/+$/, '');
}

export function isAllowedCuelinksTrackingUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'clnk.in' ||
      host.endsWith('.clnk.in') ||
      host === 'linksredirect.com' ||
      host.endsWith('.linksredirect.com')
    );
  } catch {
    return false;
  }
}

export function isIndividualProductPageUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return false;
    const pathname = u.pathname.replace(/\/+$/, '').toLowerCase();
    if (!pathname || pathname === '/') return false;
    if (
      /^\/(collections?|categor(?:y|ies)|search|blogs?|pages?|brands?|offers?|sales?|deals?|shop|store|cart|checkout|account|login|register|about|contact|faq|privacy|terms)(?:\/|$)/i.test(
        pathname
      )
    ) {
      return false;
    }
    if (/^\/(?:products?|p|dp|item|sku|buy)\/[a-z0-9][a-z0-9._-]{2,}/i.test(pathname)) {
      return true;
    }
    if (/\/(?:products?|p|dp)\/[a-z0-9][a-z0-9._-]{2,}/i.test(pathname)) {
      return true;
    }
    const segments = pathname.split('/').filter(Boolean);
    const lastSeg = segments[segments.length - 1] || '';
    return segments.length >= 2 && lastSeg.includes('-') && lastSeg.length >= 6;
  } catch {
    return false;
  }
}

export function computeUnitPriceInfo(title, priceINR) {
  const numPrice = Number(priceINR);
  if (!Number.isFinite(numPrice) || numPrice <= 0) {
    return { volumeMl: null, pricePerMlINR: null, unitPriceLabel: '' };
  }
  const text = String(title || '');
  const match = text.match(/\b(\d+(?:\.\d+)?)\s*(ml|g|gm)\b/i);
  if (!match) {
    return { volumeMl: null, pricePerMlINR: null, unitPriceLabel: '' };
  }
  const qty = Number(match[1]);
  const unit = match[2].toLowerCase() === 'gm' ? 'g' : match[2].toLowerCase();
  if (!Number.isFinite(qty) || qty <= 0 || qty > 2000) {
    return { volumeMl: null, pricePerMlINR: null, unitPriceLabel: '' };
  }
  const perUnit = Math.round((numPrice / qty) * 100) / 100;
  return {
    volumeMl: unit === 'ml' ? qty : null,
    pricePerMlINR: unit === 'ml' ? perUnit : null,
    unitPriceLabel: `₹${perUnit.toFixed(2)}/${unit}`
  };
}

function slugify(input) {
  return String(input || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 72);
}

function raceWithAbort(promise, signal, timeoutMs, label) {
  if (signal.aborted) {
    const err = new Error(`${label} aborted after ${timeoutMs}ms`);
    err.name = 'AbortError';
    return Promise.reject(err);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      const err = new Error(`${label} aborted after ${timeoutMs}ms`);
      err.name = 'AbortError';
      reject(err);
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

/**
 * Fetch + full body read bounded by ONE end-to-end AbortController deadline.
 * Never clears timeout on HTTP headers arrival.
 */
export async function fetchBodyWithDeadline(url, { fetchImpl = globalThis.fetch, method = 'GET', headers = {}, body, timeoutMs = 8000, parseAs = 'text' } = {}) {
  const controller = new AbortController();
  const effectiveTimeout = Math.max(200, Math.floor(Number(timeoutMs) || 8000));
  const timer = setTimeout(() => controller.abort(), effectiveTimeout);
  try {
    const res = await raceWithAbort(
      fetchImpl(url, {
        method,
        headers,
        body,
        signal: controller.signal
      }),
      controller.signal,
      effectiveTimeout,
      `fetch(${url})`
    );
    const rawText = await raceWithAbort(res.text(), controller.signal, effectiveTimeout, `body(${url})`);
    let parsed = rawText;
    if (parseAs === 'json') {
      parsed = rawText ? JSON.parse(rawText) : null;
    }
    return {
      ok: Boolean(res.ok),
      status: Number(res.status || 0),
      data: parsed,
      rawText
    };
  } finally {
    clearTimeout(timer);
  }
}

function parseShopifyPriceINR(rawPrice) {
  if (rawPrice === null || rawPrice === undefined || rawPrice === '') return null;
  if (typeof rawPrice === 'number') {
    // Shopify /products/<handle>.js returns integer paise (e.g., 49900 -> 499.00)
    if (Number.isInteger(rawPrice) && rawPrice >= 1000) {
      return Math.round(rawPrice / 100);
    }
    return rawPrice > 0 ? Math.round(rawPrice) : null;
  }
  const str = String(rawPrice).replace(/,/g, '').trim();
  const num = Number(str);
  if (!Number.isFinite(num) || num <= 0) return null;
  return Math.round(num);
}

/**
 * Product-Feed-First Discovery: pulls real product variants from approved active skincare
 * merchant Shopify /products.json feeds (Plum Goodness campaign 4098, Dot & Key campaign 4879).
 */
export async function discoverShopifySkincareProducts({
  merchants = APPROVED_SHOPIFY_SKINCARE_MERCHANTS,
  fetchImpl = globalThis.fetch,
  timeoutMs = 8000,
  maxPerMerchant = 8
} = {}) {
  const discovered = [];
  const errors = [];

  for (const m of merchants) {
    const feedUrl = `${m.origin.replace(/\/+$/, '')}/products.json?limit=50`;
    try {
      const res = await fetchBodyWithDeadline(feedUrl, {
        fetchImpl,
        headers: {
          Accept: 'application/json',
          'User-Agent': 'PriceDropDealsBot/1.0 (+https://price-drop-deals-india.pages.dev)'
        },
        timeoutMs,
        parseAs: 'json'
      });
      if (!res.ok || !Array.isArray(res.data?.products)) {
        errors.push(`Shopify feed ${m.merchant} returned HTTP ${res.status}`);
        continue;
      }

      let picked = 0;
      for (const product of res.data.products) {
        if (picked >= maxPerMerchant) break;
        const handle = String(product?.handle || '').trim();
        const title = String(product?.title || '').trim();
        const productType = String(product?.product_type || '').trim();
        const tags = Array.isArray(product?.tags) ? product.tags.join(' ') : String(product?.tags || '');
        const combinedText = `${title} ${productType} ${tags}`;

        if (!handle || !title) continue;
        if (!SKINCARE_POSITIVE_REGEX.test(combinedText)) continue;
        if (SKINCARE_EXCLUDE_REGEX.test(combinedText)) continue;

        const variants = Array.isArray(product?.variants) ? product.variants : [];
        const eligibleVariant = variants.find((v) => {
          if (v?.available === false) return false;
          const p = parseShopifyPriceINR(v?.price);
          return p !== null && p > 0 && p <= (m.maxPriceINR || 800);
        });
        if (!eligibleVariant) continue;

        const priceINR = parseShopifyPriceINR(eligibleVariant.price);
        const compareAtINR = parseShopifyPriceINR(eligibleVariant.compare_at_price);
        const variantTitle =
          eligibleVariant.title && eligibleVariant.title !== 'Default Title'
            ? ` (${eligibleVariant.title})`
            : '';
        const fullTitle = title.includes(String(eligibleVariant.title || ''))
          ? title
          : `${title}${variantTitle}`;
        const productUrl = `${m.origin.replace(/\/+$/, '')}/products/${handle}`;
        if (!isIndividualProductPageUrl(productUrl)) continue;

        const dealId = `deal_auto_${m.slug}_${slugify(handle)}`.slice(0, 64);
        discovered.push({
          id: dealId,
          slug: slugify(`${m.brand}-${handle}`),
          canonicalSlug: slugify(`${m.brand}-${handle}`),
          title: fullTitle.slice(0, 160),
          brand: m.brand,
          merchant: m.merchant,
          category: 'Skincare',
          sectorCode: 'SECTOR_C_BEAUTY_SKINCARE',
          productUrl,
          campaignId: m.campaignId,
          seedPriceINR: priceINR,
          seedReferencePriceINR: compareAtINR && compareAtINR >= priceINR ? compareAtINR : null,
          maxPriceCapINR: m.maxPriceINR || 800,
          source: 'SHOPIFY_FEED'
        });
        picked++;
      }
    } catch (err) {
      errors.push(`Shopify discovery failed for ${m.merchant}: ${String(err?.message || err).slice(0, 160)}`);
    }
  }

  return { discovered, errors };
}

/**
 * Live merchant product probe with strict end-to-end 8000ms timeout covering headers + full body read.
 */
export async function probeProductWithTimeout(productUrl, { fetchImpl = globalThis.fetch, timeoutMs = 8000 } = {}) {
  const startedAt = Date.now();
  const checkedAtIso = new Date().toISOString();
  const parsedUrl = new URL(productUrl);

  // Shopify /products/<handle>.js structured probe first
  const shopifyMatch = parsedUrl.pathname.match(/^\/products\/([^/?#]+)\/?$/i);
  if (shopifyMatch) {
    const jsUrl = `${parsedUrl.origin}/products/${shopifyMatch[1]}.js`;
    try {
      const res = await fetchBodyWithDeadline(jsUrl, {
        fetchImpl,
        headers: {
          Accept: 'application/json',
          'User-Agent': 'PriceDropDealsBot/1.0 (+https://price-drop-deals-india.pages.dev)'
        },
        timeoutMs,
        parseAs: 'json'
      });
      if (res.ok && res.data && typeof res.data === 'object') {
        const variants = Array.isArray(res.data.variants) ? res.data.variants : [];
        const activeVariant =
          variants.find((v) => v?.available === true && parseShopifyPriceINR(v?.price)) ||
          variants[0];
        const available = Boolean(res.data.available === true || activeVariant?.available === true);
        const priceINR = parseShopifyPriceINR(activeVariant?.price ?? res.data.price);
        const compareAtINR = parseShopifyPriceINR(
          activeVariant?.compare_at_price ?? res.data.compare_at_price
        );
        if (!available) {
          return {
            ok: false,
            availability: 'OUT_OF_STOCK',
            priceINR: priceINR || 0,
            referencePriceINR: compareAtINR,
            title: res.data.title || null,
            checkedAtIso,
            httpStatus: res.status,
            error: 'OUT_OF_STOCK'
          };
        }
        if (priceINR && priceINR > 0) {
          return {
            ok: true,
            availability: 'IN_STOCK',
            priceINR,
            referencePriceINR: compareAtINR && compareAtINR >= priceINR ? compareAtINR : null,
            title: res.data.title || null,
            checkedAtIso,
            httpStatus: res.status
          };
        }
      }
    } catch (err) {
      const elapsed = Date.now() - startedAt;
      if (elapsed >= timeoutMs - 250) {
        return {
          ok: false,
          availability: 'UNKNOWN',
          priceINR: 0,
          referencePriceINR: null,
          checkedAtIso,
          httpStatus: 408,
          error: `PROBE_TIMEOUT (${String(err?.message || err).slice(0, 100)})`
        };
      }
    }
  }

  // Fallback HTML JSON-LD probe sharing remaining end-to-end deadline
  const remainingMs = timeoutMs - (Date.now() - startedAt);
  if (remainingMs < 300) {
    return {
      ok: false,
      availability: 'UNKNOWN',
      priceINR: 0,
      referencePriceINR: null,
      checkedAtIso,
      httpStatus: 408,
      error: 'PROBE_DEADLINE_EXCEEDED'
    };
  }

  try {
    const res = await fetchBodyWithDeadline(productUrl, {
      fetchImpl,
      headers: {
        Accept: 'text/html,application/xhtml+xml',
        'User-Agent': 'PriceDropDealsBot/1.0 (+https://price-drop-deals-india.pages.dev)'
      },
      timeoutMs: remainingMs,
      parseAs: 'text'
    });
    if (!res.ok) {
      return {
        ok: false,
        availability: res.status === 404 || res.status === 410 ? 'OUT_OF_STOCK' : 'UNKNOWN',
        priceINR: 0,
        referencePriceINR: null,
        checkedAtIso,
        httpStatus: res.status,
        error: `HTTP_${res.status}`
      };
    }

    const html = String(res.data || '');
    const ldMatches = [...html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)];
    for (const m of ldMatches) {
      try {
        const json = JSON.parse(m[1].trim());
        const nodes = Array.isArray(json) ? json : Array.isArray(json?.['@graph']) ? json['@graph'] : [json];
        for (const node of nodes) {
          const offers = node?.offers ? (Array.isArray(node.offers) ? node.offers : [node.offers]) : [];
          for (const offer of offers) {
            const p = parseShopifyPriceINR(offer?.price ?? offer?.lowPrice);
            const availStr = String(offer?.availability || '');
            const outOfStock = /OutOfStock|Discontinued|SoldOut/i.test(availStr);
            if (outOfStock) {
              return {
                ok: false,
                availability: 'OUT_OF_STOCK',
                priceINR: p || 0,
                referencePriceINR: null,
                checkedAtIso,
                httpStatus: res.status,
                error: 'OUT_OF_STOCK'
              };
            }
            if (p && p > 0) {
              return {
                ok: true,
                availability: 'IN_STOCK',
                priceINR: p,
                referencePriceINR: null,
                checkedAtIso,
                httpStatus: res.status
              };
            }
          }
        }
      } catch {}
    }

    return {
      ok: false,
      availability: 'UNKNOWN',
      priceINR: 0,
      referencePriceINR: null,
      checkedAtIso,
      httpStatus: res.status,
      error: 'UNPARSEABLE_PRICE'
    };
  } catch (err) {
    return {
      ok: false,
      availability: 'UNKNOWN',
      priceINR: 0,
      referencePriceINR: null,
      checkedAtIso,
      httpStatus: 0,
      error: String(err?.message || 'PROBE_ERROR').slice(0, 120)
    };
  }
}

export async function convertCuelinksAffiliateLink(
  productUrl,
  {
    apiKey = process.env.CUELINKS_API_KEY,
    channelId = process.env.CUELINKS_CHANNEL_ID || '331585',
    subid = '',
    fetchImpl = globalThis.fetch,
    timeoutMs = 8000,
    baseUrl = process.env.CUELINKS_API_BASE_URL || 'https://api.cuelinks.com/pub_api/v3'
  } = {}
) {
  const cleanedKey = String(apiKey || '').trim();
  if (!cleanedKey) {
    return { affiliated: false, trackingUrl: null, reason: 'CUELINKS_API_KEY_MISSING' };
  }
  const endpoint = `${String(baseUrl).replace(/\/+$/, '')}/links/convert`;
  const payload = {
    url: productUrl,
    channel_id: Number(channelId) || 331585,
    shorten: false,
    ...(subid ? { subid: String(subid).slice(0, 50) } : {})
  };
  try {
    const res = await fetchBodyWithDeadline(endpoint, {
      fetchImpl,
      method: 'POST',
      headers: {
        Authorization: `Token token=${cleanedKey}`,
        'Content-Type': 'application/json',
        Accept: 'application/json'
      },
      body: JSON.stringify(payload),
      timeoutMs,
      parseAs: 'json'
    });
    if (!res.ok || !res.data) {
      return { affiliated: false, trackingUrl: null, reason: `CUELINKS_HTTP_${res.status}` };
    }
    const body = res.data?.data || res.data;
    const candidate = body?.tracking_url || body?.short_url || body?.url || '';
    if (body?.affiliated === true && isAllowedCuelinksTrackingUrl(candidate)) {
      return {
        affiliated: true,
        trackingUrl: candidate,
        campaignId: body?.campaign?.id ? String(body.campaign.id) : null
      };
    }
    return { affiliated: false, trackingUrl: null, reason: 'NOT_AFFILIATED_OR_DISALLOWED_HOST' };
  } catch (err) {
    return {
      affiliated: false,
      trackingUrl: null,
      reason: String(err?.message || 'CUELINKS_ERROR').slice(0, 120)
    };
  }
}

export async function queryCloudflareD1(
  sql,
  params = [],
  {
    accountId = process.env.CLOUDFLARE_ACCOUNT_ID,
    apiToken = process.env.CLOUDFLARE_API_TOKEN,
    databaseId = process.env.CLOUDFLARE_D1_DATABASE_ID,
    fetchImpl = globalThis.fetch,
    timeoutMs = 12000
  } = {}
) {
  const acct = String(accountId || '').trim();
  const tok = String(apiToken || '').trim();
  const dbId = String(databaseId || '').trim();
  if (!acct || !tok || !dbId) {
    throw new Error('D1_CREDENTIALS_MISSING');
  }
  const url = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(acct)}/d1/database/${encodeURIComponent(dbId)}/query`;
  const res = await fetchBodyWithDeadline(url, {
    fetchImpl,
    method: 'POST',
    headers: {
      Authorization: `Bearer ${tok}`,
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    body: JSON.stringify({ sql, params }),
    timeoutMs,
    parseAs: 'json'
  });
  if (!res.ok || res.data?.success === false) {
    const errDetail = JSON.stringify(res.data?.errors || []).slice(0, 200);
    throw new Error(`D1_REST_ERROR (HTTP ${res.status}): ${errDetail}`);
  }
  const first = Array.isArray(res.data?.result) ? res.data.result[0] : res.data?.result;
  return {
    results: Array.isArray(first?.results) ? first.results : [],
    meta: first?.meta || {}
  };
}

function escapeCsvField(val) {
  const s = String(val ?? '');
  if (/[",\r\n]/.test(s)) {
    return `"${s.replace(/"/g, '""')}"`;
  }
  return s;
}

function parseCsvLine(line) {
  const fields = [];
  let cur = '';
  let inQuotes = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuotes) {
      if (ch === '"' && line[i + 1] === '"') {
        cur += '"';
        i++;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        cur += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      fields.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  fields.push(cur);
  return fields;
}

export function computeLedgerEntryHash(row) {
  const payload = [
    row.date,
    row.deal_id,
    row.merchant,
    String(row.price_inr),
    String(row.unit_price || ''),
    row.availability,
    row.source_url,
    row.prev_hash
  ].join('|');
  return crypto.createHash('sha256').update(payload, 'utf8').digest('hex');
}

export function verifyLedgerHashChain(csvContent) {
  const lines = String(csvContent || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length === 0) return { valid: false, rowCount: 0, error: 'EMPTY_LEDGER' };
  if (lines[0] !== LEDGER_HEADER) return { valid: false, rowCount: 0, error: 'INVALID_HEADER' };
  let expectedPrev = 'GENESIS';
  for (let i = 1; i < lines.length; i++) {
    const cols = parseCsvLine(lines[i]);
    if (cols.length !== 9) {
      return { valid: false, rowCount: i - 1, error: `MALFORMED_ROW_${i}` };
    }
    const [date, deal_id, merchant, price_inr, unit_price, availability, source_url, prev_hash, entry_hash] = cols;
    if (prev_hash !== expectedPrev) {
      return { valid: false, rowCount: i - 1, error: `BROKEN_PREV_HASH_AT_ROW_${i}` };
    }
    const computed = computeLedgerEntryHash({
      date,
      deal_id,
      merchant,
      price_inr,
      unit_price,
      availability,
      source_url,
      prev_hash
    });
    if (computed !== entry_hash) {
      return { valid: false, rowCount: i - 1, error: `HASH_MISMATCH_AT_ROW_${i}` };
    }
    expectedPrev = entry_hash;
  }
  return { valid: true, rowCount: lines.length - 1, lastHash: expectedPrev, error: null };
}

/**
 * Deduplicates by (date, deal_id) and appends SHA-256 hash-chained verified price observations.
 */
export function appendTamperEvidentLedgerRows(existingCsv, observations) {
  const lines = String(existingCsv || '')
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);

  const outputLines = [LEDGER_HEADER];
  const seenKeys = new Set();
  let lastHash = 'GENESIS';

  if (lines.length > 1 && lines[0] === LEDGER_HEADER) {
    const check = verifyLedgerHashChain(lines.join('\n'));
    if (check.valid) {
      for (let i = 1; i < lines.length; i++) {
        const cols = parseCsvLine(lines[i]);
        seenKeys.add(`${cols[0]}::${cols[1]}`);
        outputLines.push(lines[i]);
      }
      lastHash = check.lastHash || 'GENESIS';
    }
  }

  let added = 0;
  for (const obs of observations || []) {
    const priceNum = Number(obs?.price_inr ?? obs?.currentPriceINR);
    if (!obs?.deal_id && !obs?.id) continue;
    if (!Number.isFinite(priceNum) || priceNum <= 0) continue;

    const dealId = String(obs.deal_id || obs.id).trim();
    const date = String(obs.date || new Date().toISOString().slice(0, 10)).slice(0, 10);
    const key = `${date}::${dealId}`;
    if (seenKeys.has(key)) continue;

    const merchant = String(obs.merchant || 'Merchant').trim();
    const unitInfo = obs.unit_price
      ? { unitPriceLabel: String(obs.unit_price) }
      : computeUnitPriceInfo(obs.title || '', priceNum);
    const availability = String(obs.availability || 'IN_STOCK').trim();
    const sourceUrl = String(obs.source_url || obs.productUrl || '').trim();
    const prev_hash = lastHash;
    const entry_hash = computeLedgerEntryHash({
      date,
      deal_id: dealId,
      merchant,
      price_inr: Math.round(priceNum),
      unit_price: unitInfo.unitPriceLabel || '',
      availability,
      source_url: sourceUrl,
      prev_hash
    });

    const rowCsv = [
      date,
      dealId,
      merchant,
      String(Math.round(priceNum)),
      unitInfo.unitPriceLabel || '',
      availability,
      sourceUrl,
      prev_hash,
      entry_hash
    ]
      .map(escapeCsvField)
      .join(',');

    outputLines.push(rowCsv);
    seenKeys.add(key);
    lastHash = entry_hash;
    added++;
  }

  return {
    csv: `${outputLines.join('\n')}\n`,
    added,
    totalRows: outputLines.length - 1,
    lastHash
  };
}

async function runWithConcurrency(items, concurrency, workerFn) {
  const limit = Math.max(1, Math.min(items.length || 1, Number(concurrency) || 5));
  const results = new Array(items.length);
  let cursor = 0;
  async function runner() {
    while (cursor < items.length) {
      const idx = cursor++;
      results[idx] = await workerFn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: limit }, () => runner()));
  return results;
}

export async function runAutonomousCatalogWorker(options = {}) {
  const fetchImpl = options.fetchImpl || globalThis.fetch;
  const maxProbes = Math.max(1, Math.min(20, Number(options.maxProbes ?? 20)));
  const concurrency = Math.max(1, Math.min(5, Number(options.concurrency ?? 5)));
  const perProbeTimeoutMs = Math.max(500, Number(options.perProbeTimeoutMs ?? 8000));
  const outputDir = path.resolve(
    options.outputDir || process.env.OUTPUT_DIR || path.join(REPO_ROOT, 'dist-storefront')
  );
  const ledgerPath = path.join(outputDir, 'ledger', 'prices.csv');
  const d1Configured = Boolean(
    (options.accountId || process.env.CLOUDFLARE_ACCOUNT_ID || '').trim() &&
      (options.apiToken || process.env.CLOUDFLARE_API_TOKEN || '').trim() &&
      (options.databaseId || process.env.CLOUDFLARE_D1_DATABASE_ID || '').trim()
  );
  const d1Opts = {
    accountId: options.accountId || process.env.CLOUDFLARE_ACCOUNT_ID,
    apiToken: options.apiToken || process.env.CLOUDFLARE_API_TOKEN,
    databaseId: options.databaseId || process.env.CLOUDFLARE_D1_DATABASE_ID,
    fetchImpl
  };
  const cuelinksApiKey = String(options.cuelinksApiKey || process.env.CUELINKS_API_KEY || '').trim();
  const cuelinksChannelId = String(options.cuelinksChannelId || process.env.CUELINKS_CHANNEL_ID || '331585').trim();
  const publicSiteUrl = String(options.publicSiteUrl || process.env.PUBLIC_SITE_URL || '').trim().replace(/\/+$/, '');

  const summary = {
    status: 'OK',
    d1Configured,
    cuelinksConfigured: Boolean(cuelinksApiKey),
    discoveredCount: 0,
    staleLoadedCount: 0,
    probedCount: 0,
    verifiedCount: 0,
    writtenToD1Count: 0,
    outOfStockCount: 0,
    failedCount: 0,
    ledgerRowsAdded: 0,
    ledgerTotalRows: 0,
    errors: [],
    completedAt: null
  };

  // 1. Discover fresh skincare variants from approved Shopify feeds
  const { discovered, errors: discErrors } = await discoverShopifySkincareProducts({
    merchants: options.merchants || APPROVED_SHOPIFY_SKINCARE_MERCHANTS,
    fetchImpl,
    timeoutMs: perProbeTimeoutMs,
    maxPerMerchant: Math.ceil(maxProbes / 2)
  });
  summary.discoveredCount = discovered.length;
  summary.errors.push(...discErrors);

  // 2. Load stale Tier-1/Tier-2 deals from Cloudflare D1 (if configured)
  const staleDeals = [];
  if (d1Configured) {
    try {
      const staleSql = `
        SELECT id, slug, canonical_slug, title, brand, merchant, category, sector_code,
               product_url, affiliate_url, current_price_inr, reference_price_inr,
               availability, last_verified_at, product_verified, affiliate_verified, evidence_json
        FROM public_deals
        WHERE product_url IS NOT NULL AND product_url != ''
          AND (expiry_date IS NULL OR expiry_date > datetime('now'))
          AND (
            product_verified = 0
            OR last_verified_at IS NULL
            OR datetime(last_verified_at) < datetime('now', '-24 hours')
          )
        ORDER BY
          CASE WHEN product_verified = 1 THEN 0 ELSE 1 END ASC,
          COALESCE(last_verified_at, '') ASC
        LIMIT ?
      `;
      const d1Res = await queryCloudflareD1(staleSql, [maxProbes], d1Opts);
      for (const row of d1Res.results || []) {
        if (!isIndividualProductPageUrl(row.product_url)) continue;
        staleDeals.push({
          id: String(row.id),
          slug: String(row.slug || slugify(row.title || row.id)),
          canonicalSlug: String(row.canonical_slug || row.slug || slugify(row.title || row.id)),
          title: String(row.title || 'Verified Deal'),
          brand: String(row.brand || row.merchant || 'Brand'),
          merchant: String(row.merchant || 'Merchant'),
          category: String(row.category || 'Skincare'),
          sectorCode: String(row.sector_code || 'SECTOR_C_BEAUTY_SKINCARE'),
          productUrl: String(row.product_url),
          existingAffiliateUrl: row.affiliate_url ? String(row.affiliate_url) : null,
          existingPriceINR: Number(row.current_price_inr || 0),
          existingLastVerifiedAt: row.last_verified_at || null,
          existingEvidenceJson: row.evidence_json || null,
          maxPriceCapINR: /laptop|electronics/i.test(`${row.category} ${row.title}`) ? 80000 : 800,
          source: 'D1_STALE_REFRESH'
        });
      }
      summary.staleLoadedCount = staleDeals.length;
    } catch (err) {
      summary.errors.push(`D1 stale query failed: ${String(err?.message || err).slice(0, 180)}`);
      summary.status = 'D1_QUERY_FAILED';
      summary.completedAt = new Date().toISOString();
      throw Object.assign(new Error(summary.errors[summary.errors.length - 1]), { summary });
    }
  }

  // Merge candidates (prioritize stale existing D1 deals, then fill remaining slots with Shopify discoveries)
  const seenUrls = new Set();
  const candidates = [];
  for (const item of [...staleDeals, ...discovered]) {
    if (candidates.length >= maxProbes) break;
    const canon = normalizeCanonicalUrl(item.productUrl);
    if (!canon || seenUrls.has(canon)) continue;
    seenUrls.add(canon);
    candidates.push(item);
  }

  const verifiedObservations = [];

  // 3. Probe up to 20 URLs in parallel (concurrency: 5, strict 8s end-to-end timeout)
  await runWithConcurrency(candidates, concurrency, async (item) => {
    summary.probedCount++;
    const probe = await probeProductWithTimeout(item.productUrl, {
      fetchImpl,
      timeoutMs: perProbeTimeoutMs
    });

    if (!probe.ok || probe.availability !== 'IN_STOCK' || !(probe.priceINR > 0)) {
      if (probe.availability === 'OUT_OF_STOCK') {
        summary.outOfStockCount++;
        if (d1Configured && item.source === 'D1_STALE_REFRESH') {
          try {
            await queryCloudflareD1(
              `UPDATE public_deals SET availability = 'OUT_OF_STOCK', updated_at = datetime('now') WHERE id = ?`,
              [item.id],
              d1Opts
            );
          } catch {}
        }
      } else {
        summary.failedCount++;
      }
      return;
    }

    if (item.maxPriceCapINR && probe.priceINR > item.maxPriceCapINR) {
      summary.failedCount++;
      return;
    }

    // Resolve pre-converted Cuelinks affiliate link
    let trackingUrl =
      item.existingAffiliateUrl && isAllowedCuelinksTrackingUrl(item.existingAffiliateUrl)
        ? item.existingAffiliateUrl
        : null;
    let campaignId = item.campaignId || null;

    if (!trackingUrl && cuelinksApiKey) {
      const conv = await convertCuelinksAffiliateLink(item.productUrl, {
        apiKey: cuelinksApiKey,
        channelId: cuelinksChannelId,
        subid: `ghw_${item.id}`.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 50),
        fetchImpl,
        timeoutMs: perProbeTimeoutMs
      });
      if (conv.affiliated && conv.trackingUrl) {
        trackingUrl = conv.trackingUrl;
        if (conv.campaignId) campaignId = conv.campaignId;
      }
    }

    if (!trackingUrl || !isAllowedCuelinksTrackingUrl(trackingUrl)) {
      summary.failedCount++;
      return;
    }

    const observedAt = new Date().toISOString();
    const title = item.title || probe.title || 'Verified Deal';
    const unitInfo = computeUnitPriceInfo(title, probe.priceINR);
    const refPrice =
      probe.referencePriceINR && probe.referencePriceINR >= probe.priceINR
        ? probe.referencePriceINR
        : item.seedReferencePriceINR || null;
    const discountPct =
      refPrice && refPrice > probe.priceINR
        ? Math.round(((refPrice - probe.priceINR) / refPrice) * 100)
        : 0;

    summary.verifiedCount++;
    verifiedObservations.push({
      date: observedAt.slice(0, 10),
      deal_id: item.id,
      merchant: item.merchant,
      title,
      price_inr: probe.priceINR,
      unit_price: unitInfo.unitPriceLabel,
      availability: 'IN_STOCK',
      source_url: item.productUrl
    });

    if (d1Configured) {
      let priorEvidence = {};
      try {
        priorEvidence = item.existingEvidenceJson ? JSON.parse(item.existingEvidenceJson) : {};
      } catch {}
      const prevHistory = Array.isArray(priorEvidence.priceHistory) ? priorEvidence.priceHistory : [];
      const nextHistory = [
        ...prevHistory.slice(-9),
        {
          observedAt,
          currentPriceINR: probe.priceINR,
          price: probe.priceINR,
          referencePriceINR: refPrice,
          stockStatus: 'IN_STOCK',
          merchant: item.merchant
        }
      ];
      const evidencePayload = {
        ...priorEvidence,
        sources: Array.from(new Set([...(Array.isArray(priorEvidence.sources) ? priorEvidence.sources : []), item.productUrl])),
        isSeedFallback: false,
        merchantProbeStatus: 'IN_STOCK',
        lastFreshnessRefreshAt: observedAt,
        lastCheckedAt: observedAt,
        last_checked_at: observedAt,
        consecutiveProbeFailures: 0,
        probeParkedUntil: null,
        affiliateNetwork: 'CUELINKS',
        ...(campaignId ? { affiliateCampaignId: campaignId } : {}),
        ...(unitInfo.volumeMl ? { volumeMl: unitInfo.volumeMl, pricePerMlINR: unitInfo.pricePerMlINR } : {}),
        ...(unitInfo.unitPriceLabel ? { unitPriceLabel: unitInfo.unitPriceLabel } : {}),
        priceHistory: nextHistory
      };

      const nextRecheck = new Date(Date.now() + 24 * 3600 * 1000).toISOString();
      const expiryDate = new Date(Date.now() + 30 * 24 * 3600 * 1000).toISOString();
      const upsertSql = `
        INSERT INTO public_deals (
          id, slug, canonical_slug, title, brand, merchant, category, sector_code,
          product_url, affiliate_url, current_price_inr, currency, reference_price_inr,
          discount_percent, availability, verification_status, deal_kind, evidence_json,
          is_monetizable, discount_verification_type, next_recheck_at, last_verified_at,
          expiry_date, product_verified, affiliate_verified, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'INR', ?, ?, 'IN_STOCK', 'AFFILIATE_VERIFIED', 'PRODUCT', ?, 1, ?, ?, ?, ?, 1, 1, datetime('now'))
        ON CONFLICT(id) DO UPDATE SET
          slug = excluded.slug,
          canonical_slug = excluded.canonical_slug,
          title = excluded.title,
          brand = excluded.brand,
          merchant = excluded.merchant,
          category = excluded.category,
          sector_code = excluded.sector_code,
          product_url = excluded.product_url,
          affiliate_url = excluded.affiliate_url,
          current_price_inr = excluded.current_price_inr,
          reference_price_inr = excluded.reference_price_inr,
          discount_percent = excluded.discount_percent,
          availability = 'IN_STOCK',
          verification_status = 'AFFILIATE_VERIFIED',
          deal_kind = 'PRODUCT',
          evidence_json = excluded.evidence_json,
          is_monetizable = 1,
          discount_verification_type = excluded.discount_verification_type,
          next_recheck_at = excluded.next_recheck_at,
          last_verified_at = excluded.last_verified_at,
          expiry_date = excluded.expiry_date,
          product_verified = 1,
          affiliate_verified = 1,
          updated_at = datetime('now')
      `;
      try {
        await queryCloudflareD1(
          upsertSql,
          [
            item.id,
            item.slug,
            item.canonicalSlug,
            title,
            item.brand,
            item.merchant,
            item.category,
            item.sectorCode,
            item.productUrl,
            trackingUrl,
            probe.priceINR,
            refPrice,
            discountPct,
            JSON.stringify(evidencePayload),
            refPrice && refPrice > probe.priceINR ? 'MERCHANT_LISTED_MRP' : 'NONE',
            nextRecheck,
            observedAt,
            expiryDate
          ],
          d1Opts
        );
        summary.writtenToD1Count++;
      } catch (err) {
        summary.errors.push(`D1 upsert failed for ${item.id}: ${String(err?.message || err).slice(0, 140)}`);
      }
    }
  });

  // 4. Append deduplicated tamper-evident price ledger snapshots to dist-storefront/ledger/prices.csv
  let existingLedgerCsv = '';
  if (fs.existsSync(ledgerPath)) {
    existingLedgerCsv = fs.readFileSync(ledgerPath, 'utf8');
  } else if (publicSiteUrl && /^https?:\/\//i.test(publicSiteUrl)) {
    try {
      const priorRes = await fetchBodyWithDeadline(`${publicSiteUrl}/ledger/prices.csv`, {
        fetchImpl,
        headers: { Accept: 'text/csv,text/plain' },
        timeoutMs: 5000,
        parseAs: 'text'
      });
      if (priorRes.ok && String(priorRes.data || '').startsWith(LEDGER_HEADER)) {
        existingLedgerCsv = priorRes.data;
      }
    } catch {}
  }

  const ledgerResult = appendTamperEvidentLedgerRows(existingLedgerCsv, verifiedObservations);
  fs.mkdirSync(path.dirname(ledgerPath), { recursive: true });
  fs.writeFileSync(ledgerPath, ledgerResult.csv, 'utf8');
  summary.ledgerRowsAdded = ledgerResult.added;
  summary.ledgerTotalRows = ledgerResult.totalRows;
  summary.completedAt = new Date().toISOString();

  const summaryPath = options.summaryJsonPath || process.env.WORKER_SUMMARY_JSON_PATH;
  if (summaryPath) {
    fs.writeFileSync(path.resolve(summaryPath), JSON.stringify(summary, null, 2), 'utf8');
  }

  return summary;
}

const isCliEntry =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isCliEntry) {
  runAutonomousCatalogWorker()
    .then((summary) => {
      console.log(JSON.stringify(summary, null, 2));
      process.exit(0);
    })
    .catch((err) => {
      const summaryPath = process.env.WORKER_SUMMARY_JSON_PATH;
      const failureSummary = err?.summary || {
        status: 'CATALOG_WORKER_FAILED',
        error: String(err?.message || err),
        completedAt: new Date().toISOString()
      };
      if (summaryPath) {
        try {
          fs.writeFileSync(path.resolve(summaryPath), JSON.stringify(failureSummary, null, 2), 'utf8');
        } catch {}
      }
      console.error(`[autonomous-catalog-worker] FAILED: ${String(err?.message || err)}`);
      process.exit(1);
    });
}
