#!/usr/bin/env node
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { spawnSync } from 'child_process';
import { appendTamperEvidentLedgerRows, queryCloudflareD1 } from './autonomous-catalog-worker.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function validateOriginUrl(raw, label) {
  const cleaned = String(raw || '').trim().replace(/\/+$/, '');
  if (!cleaned) {
    throw new Error(`CONFIG_ERROR: ${label} is empty`);
  }
  let parsed;
  try {
    parsed = new URL(cleaned);
  } catch {
    throw new Error(`CONFIG_ERROR: ${label} is not a valid URL (${cleaned})`);
  }
  const isHttps = parsed.protocol === 'https:';
  const isLocalHttp =
    parsed.protocol === 'http:' &&
    (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1');
  if (!isHttps && !isLocalHttp) {
    throw new Error(`CONFIG_ERROR: ${label} must use https:// (or http://localhost)`);
  }
  return `${parsed.protocol}//${parsed.host}`;
}

export function validateSitemapXmlWithPython(xmlContent, expectedOrigin) {
  const raw = typeof xmlContent === 'string' ? xmlContent : '';
  if (!raw.trim()) {
    return { ok: false, error: 'EMPTY_SITEMAP_XML', totalUrls: 0, dealUrls: 0, vsUrls: 0, bestUrls: 0 };
  }
  if (/<!(?:DOCTYPE|ENTITY)\b/i.test(raw)) {
    return { ok: false, error: 'DISALLOWED_XML_DOCTYPE_OR_ENTITY', totalUrls: 0, dealUrls: 0, vsUrls: 0, bestUrls: 0 };
  }
  const pyCode = [
    'import sys, json',
    'import xml.etree.ElementTree as ET',
    'from urllib.parse import urlparse',
    'expected_origin = (sys.argv[1] if len(sys.argv) > 1 else "").rstrip("/")',
    'raw = sys.stdin.read()',
    'try:',
    '    root = ET.fromstring(raw)',
    'except Exception as exc:',
    '    print(json.dumps({"ok": False, "error": f"MALFORMED_XML ({exc})", "totalUrls": 0, "dealUrls": 0, "vsUrls": 0, "bestUrls": 0}))',
    '    sys.exit(0)',
    'tag = root.tag',
    'ns, local = ("", tag)',
    'if tag.startswith("{") and "}" in tag:',
    '    ns, local = tag[1:].split("}", 1)',
    'if local != "urlset":',
    '    print(json.dumps({"ok": False, "error": f"INVALID_ROOT_ELEMENT ({local})", "totalUrls": 0, "dealUrls": 0, "vsUrls": 0, "bestUrls": 0}))',
    '    sys.exit(0)',
    'if ns not in ("", "http://www.sitemaps.org/schemas/sitemap/0.9"):',
    '    print(json.dumps({"ok": False, "error": f"INVALID_NAMESPACE ({ns})", "totalUrls": 0, "dealUrls": 0, "vsUrls": 0, "bestUrls": 0}))',
    '    sys.exit(0)',
    'url_tag = f"{{{ns}}}url" if ns else "url"',
    'loc_tag = f"{{{ns}}}loc" if ns else "loc"',
    'locs = []',
    'for u in root.findall(url_tag):',
    '    for l in u.findall(loc_tag):',
    '        locs.append((l.text or "").strip())',
    'if not locs:',
    '    print(json.dumps({"ok": False, "error": "EMPTY_SITEMAP_LOCS", "totalUrls": 0, "dealUrls": 0, "vsUrls": 0, "bestUrls": 0}))',
    '    sys.exit(0)',
    'for loc in locs:',
    '    p = urlparse(loc)',
    '    if not loc or p.scheme not in ("http", "https") or not p.netloc:',
    '        print(json.dumps({"ok": False, "error": f"INVALID_LOC_URL ({loc[:80]})", "totalUrls": 0, "dealUrls": 0, "vsUrls": 0, "bestUrls": 0}))',
    '        sys.exit(0)',
    '    if expected_origin and f"{p.scheme}://{p.netloc}" != expected_origin:',
    '        print(json.dumps({"ok": False, "error": f"ORIGIN_MISMATCH ({loc[:80]})", "totalUrls": 0, "dealUrls": 0, "vsUrls": 0, "bestUrls": 0}))',
    '        sys.exit(0)',
    'deal_urls = sum(1 for u in locs if "/deals/" in urlparse(u).path)',
    'vs_urls = sum(1 for u in locs if "/vs/" in urlparse(u).path)',
    'best_urls = sum(1 for u in locs if "/best/" in urlparse(u).path)',
    'print(json.dumps({"ok": True, "error": None, "totalUrls": len(locs), "dealUrls": deal_urls, "vsUrls": vs_urls, "bestUrls": best_urls}))'
  ].join('\n');

  let py = spawnSync('python3', ['-c', pyCode, expectedOrigin || ''], {
    input: raw,
    encoding: 'utf8',
    timeout: 10000
  });
  if (py.error || py.status !== 0) {
    const pyFallback = spawnSync('python', ['-c', pyCode, expectedOrigin || ''], {
      input: raw,
      encoding: 'utf8',
      timeout: 10000
    });
    if (!pyFallback.error && pyFallback.status === 0) {
      py = pyFallback;
    }
  }
  if (py.error || py.status !== 0) {
    return {
      ok: false,
      error: `PYTHON_XML_VALIDATOR_ERROR (${py.error?.message || py.stderr || `exit ${py.status}`})`,
      totalUrls: 0,
      dealUrls: 0,
      vsUrls: 0,
      bestUrls: 0
    };
  }
  try {
    return JSON.parse(String(py.stdout || '').trim());
  } catch (err) {
    return {
      ok: false,
      error: `PYTHON_XML_OUTPUT_PARSE_ERROR (${err?.message || 'invalid json'})`,
      totalUrls: 0,
      dealUrls: 0,
      vsUrls: 0,
      bestUrls: 0
    };
  }
}

function extractHtmlTitleText(html) {
  const m = String(html || '').match(/<title>([\s\S]*?)<\/title>/i);
  return m ? m[1].trim() : '';
}

export function validateStaticSitemapTargets(outputDir, xmlContent, expectedOrigin) {
  const rootDir = path.resolve(outputDir);
  const homePath = path.join(rootDir, 'index.html');
  if (!fs.existsSync(homePath)) {
    return { ok: false, checked: 0, error: 'MISSING_HOMEPAGE_INDEX_HTML' };
  }
  const homeTitle = extractHtmlTitleText(fs.readFileSync(homePath, 'utf-8'));
  const locs = [];
  const locRegex = /<loc>([\s\S]*?)<\/loc>/gi;
  let match;
  while ((match = locRegex.exec(String(xmlContent || ''))) !== null) {
    const loc = String(match[1] || '').trim();
    if (loc) locs.push(loc);
  }
  if (locs.length === 0) {
    return { ok: false, checked: 0, error: 'EMPTY_SITEMAP_LOCS' };
  }
  const normalizedOrigin = String(expectedOrigin || '').replace(/\/+$/, '');
  for (const loc of locs) {
    let parsed;
    try {
      parsed = new URL(loc);
    } catch {
      return { ok: false, checked: locs.length, error: `INVALID_LOC_URL (${loc})` };
    }
    if (normalizedOrigin && `${parsed.protocol}//${parsed.host}` !== normalizedOrigin) {
      return { ok: false, checked: locs.length, error: `ORIGIN_MISMATCH (${loc})` };
    }
    const pathname = (parsed.pathname || '/').replace(/\/+$/, '') || '/';
    if (pathname === '/') continue;
    const relParts = pathname.split('/').filter(Boolean);
    const candidates = [
      path.join(rootDir, ...relParts, 'index.html'),
      path.join(rootDir, ...relParts) + '.html'
    ];
    const targetFile = candidates.find((p) => fs.existsSync(p));
    if (!targetFile) {
      return { ok: false, checked: locs.length, error: `SITEMAP_TARGET_FILE_MISSING: ${loc}` };
    }
    const pageTitle = extractHtmlTitleText(fs.readFileSync(targetFile, 'utf-8'));
    if (!pageTitle || (homeTitle && pageTitle === homeTitle)) {
      return { ok: false, checked: locs.length, error: `SITEMAP_HOMEPAGE_FALLBACK_DETECTED: ${loc}` };
    }
  }
  return { ok: true, checked: locs.length, error: null };
}

export async function buildStaticStorefront(options = {}) {
  const projectName = String(
    options.projectName || process.env.CLOUDFLARE_PAGES_PROJECT || 'price-drop-deals-india'
  ).trim();
  const backendApiUrl = validateOriginUrl(
    options.backendApiUrl || process.env.BACKEND_API_URL || 'https://ai-marketing-organization.onrender.com',
    'BACKEND_API_URL'
  );
  const publicSiteUrl = validateOriginUrl(
    options.publicSiteUrl || process.env.PUBLIC_SITE_URL || `https://${projectName}.pages.dev`,
    'PUBLIC_SITE_URL'
  );
  const canonicalBaseRaw = String(
    options.canonicalBaseUrl || process.env.PUBLIC_BASE_URL || ''
  ).trim();
  const canonicalBaseUrl = canonicalBaseRaw
    ? validateOriginUrl(canonicalBaseRaw, 'PUBLIC_BASE_URL')
    : (!options.disableCanonicalOverride && !process.env.VITEST ? backendApiUrl : undefined);
  const edgeRedirectRaw = String(
    options.edgeRedirectBaseUrl || process.env.EDGE_REDIRECT_BASE_URL || ''
  ).trim();
  const edgeRedirectBaseUrl = edgeRedirectRaw
    ? validateOriginUrl(edgeRedirectRaw, 'EDGE_REDIRECT_BASE_URL')
    : undefined;
  const outputDir = path.resolve(
    options.outputDir || process.env.OUTPUT_DIR || path.join(REPO_ROOT, 'dist-storefront')
  );
  const freshnessWindowDays = Math.max(1, Math.floor(Number(options.freshnessWindowDays ?? 7)));
  const fetchImpl = options.fetchImpl || globalThis.fetch;

  if (typeof fetchImpl !== 'function') {
    throw new Error('RUNTIME_ERROR: fetch is unavailable in this Node runtime');
  }

  const resolvedSiteName = String(options.siteName || process.env.PUBLIC_SITE_NAME || '').trim();
  const resolvedAuthorName = String(options.authorName || process.env.PUBLIC_AUTHOR_NAME || '').trim();
  const resolvedContactEmail = String(options.contactEmail || process.env.PUBLIC_CONTACT_EMAIL || '').trim();
  if (!resolvedSiteName || !resolvedAuthorName || !resolvedContactEmail) {
    const err = new Error(
      'CONFIG_ERROR: PUBLIC_SITE_NAME, PUBLIC_AUTHOR_NAME, and PUBLIC_CONTACT_EMAIL must be configured explicitly (no guessed defaults allowed).'
    );
    err.code = 'MISSING_PUBLIC_IDENTITY_CONFIG';
    throw err;
  }

  // Load StaticSiteGenerator from compiled backend dist unless injected (e.g. unit test)
  let StaticSiteGeneratorClass = options.StaticSiteGeneratorClass;
  let isFreshVerifiedDealFn = options.isFreshVerifiedDeal;
  if (!StaticSiteGeneratorClass || !isFreshVerifiedDealFn) {
    const distModulePath = path.resolve(
      REPO_ROOT,
      'packages/backend/dist/commission/static-site-generator.js'
    );
    if (!fs.existsSync(distModulePath)) {
      throw new Error(
        `BUILD_PREREQ_MISSING: ${distModulePath} not found. Run "npm run build --workspace=@ai-marketing/backend" first.`
      );
    }
    const mod = await import(pathToFileURL(distModulePath).href);
    StaticSiteGeneratorClass = StaticSiteGeneratorClass || mod.StaticSiteGenerator;
    isFreshVerifiedDealFn = isFreshVerifiedDealFn || mod.isFreshVerifiedDeal;
  }

  // 1. Fetch live verified deals from backend API (with 30s timeout), falling back to Cloudflare D1 REST if configured
  const dealsUrl = `${backendApiUrl}/api/v1/public/deals?limit=200`;
  let rawDeals = [];
  let dealsFetchError = null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Number(options.timeoutMs || 30000));
  try {
    const res = await fetchImpl(dealsUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal
    });
    if (!res || !res.ok) {
      dealsFetchError = new Error(`DEALS_FETCH_FAILED: HTTP ${res?.status ?? 'NETWORK_ERROR'} from ${dealsUrl}`);
    } else {
      const payload = await res.json();
      rawDeals = Array.isArray(payload?.deals)
        ? payload.deals
        : Array.isArray(payload?.data?.deals)
          ? payload.data.deals
          : Array.isArray(payload?.data)
            ? payload.data
            : [];
    }
  } catch (err) {
    dealsFetchError = err;
  } finally {
    clearTimeout(timer);
  }

  const normalizeDealShape = (d) => ({
    ...d,
    productVerified: d?.productVerified === true || d?.productVerified === 1 || d?.product_verified === 1,
    affiliateVerified: d?.affiliateVerified === true || d?.affiliateVerified === 1 || d?.affiliate_verified === 1
  });
  const nowMs = Date.now();
  let freshDeals = rawDeals
    .map(normalizeDealShape)
    .filter((d) => isFreshVerifiedDealFn(d, freshnessWindowDays, nowMs));

  const d1FallbackAvailable = Boolean(
    !options.disableD1Fallback &&
      (process.env.CLOUDFLARE_ACCOUNT_ID || '').trim() &&
      (process.env.CLOUDFLARE_API_TOKEN || '').trim() &&
      (process.env.CLOUDFLARE_D1_DATABASE_ID || '').trim()
  );

  if (d1FallbackAvailable && (freshDeals.length === 0 || freshDeals.length < 15)) {
    try {
      const d1RowsRes = await queryCloudflareD1(
        `SELECT id, slug, canonical_slug, title, brand, merchant, category, sector_code,
                product_url, affiliate_url, current_price_inr, currency, reference_price_inr,
                discount_percent, availability, verification_status, deal_kind, evidence_json,
                is_monetizable, discount_verification_type, next_recheck_at, last_verified_at,
                expiry_date, product_verified, affiliate_verified
         FROM public_deals
         WHERE product_verified = 1 AND affiliate_verified = 1 AND current_price_inr > 0
           AND availability = 'IN_STOCK'
           AND last_verified_at IS NOT NULL
         ORDER BY datetime(last_verified_at) DESC
         LIMIT 200`,
        [],
        { fetchImpl }
      );
      const mapped = (d1RowsRes.results || []).map((r) => {
        let ev = {};
        try {
          ev = r.evidence_json ? JSON.parse(r.evidence_json) : {};
        } catch {}
        return {
          id: r.id,
          slug: r.slug,
          canonicalSlug: r.canonical_slug || r.slug,
          title: r.title,
          brand: r.brand,
          merchant: r.merchant,
          category: r.category,
          sectorCode: r.sector_code,
          productUrl: r.product_url,
          trackingUrl: r.affiliate_url,
          currentPriceINR: Number(r.current_price_inr),
          currency: r.currency || 'INR',
          referencePriceINR: r.reference_price_inr != null ? Number(r.reference_price_inr) : undefined,
          verifiedDiscountPercent: Number(r.discount_percent || 0),
          availability: r.availability,
          verificationStatus: r.verification_status,
          dealKind: r.deal_kind || 'PRODUCT',
          isMonetizable: Boolean(r.is_monetizable),
          discountVerificationType: r.discount_verification_type || 'NONE',
          lastVerifiedAt: r.last_verified_at,
          observedAt: r.last_verified_at,
          productVerified: Boolean(r.product_verified),
          affiliateVerified: Boolean(r.affiliate_verified),
          evidenceJson: ev
        };
      });
      if (mapped.length > 0) {
        const mergedById = new Map();
        for (const item of [...freshDeals, ...mapped.filter((d) => isFreshVerifiedDealFn(d, freshnessWindowDays, nowMs))]) {
          if (item?.id && !mergedById.has(item.id)) {
            mergedById.set(item.id, item);
          }
        }
        if (rawDeals.length === 0) {
          rawDeals = mapped;
        }
        freshDeals = Array.from(mergedById.values());
        dealsFetchError = null;
      }
    } catch {}
  }

  if (dealsFetchError && freshDeals.length === 0) {
    throw dealsFetchError;
  }

  // Hard Freshness Gate: NEVER emit or overwrite a live Cloudflare Pages storefront with 0 fresh deals
  if (freshDeals.length === 0) {
    const err = new Error(
      `STALE_OR_EMPTY_CATALOG_ABORT: 0 fresh verified deals within ${freshnessWindowDays} days from ${dealsUrl} (totalReturned=${rawDeals.length}).`
    );
    err.code = 'STALE_OR_EMPTY_CATALOG_ABORT';
    err.totalReturned = rawDeals.length;
    err.freshDealsCount = 0;
    throw err;
  }

  // Preserve tamper-evident price ledger generated by autonomous-catalog-worker.mjs before cleaning outputDir
  const existingLedgerPath = path.join(outputDir, 'ledger', 'prices.csv');
  const existingLedgerCsv = fs.existsSync(existingLedgerPath)
    ? fs.readFileSync(existingLedgerPath, 'utf8')
    : '';

  // Clean staging output directory only AFTER freshness gate passes
  if (fs.existsSync(outputDir)) {
    fs.rmSync(outputDir, { recursive: true, force: true });
  }
  fs.mkdirSync(outputDir, { recursive: true });

  const config = {
    siteName: resolvedSiteName,
    authorName: resolvedAuthorName,
    contactEmail: resolvedContactEmail,
    siteUrl: publicSiteUrl,
    ...(canonicalBaseUrl ? { canonicalBaseUrl } : {}),
    apiBaseUrl: backendApiUrl,
    ...(edgeRedirectBaseUrl ? { edgeRedirectBaseUrl } : {}),
    ...(process.env.GOOGLE_SITE_VERIFICATION ? { googleSiteVerification: process.env.GOOGLE_SITE_VERIFICATION.trim() } : {}),
    ...(process.env.CUELINKS_VERIFICATION_CODE ? { cuelinksVerificationCode: process.env.CUELINKS_VERIFICATION_CODE.trim() } : {})
  };

  const generator = options.generator || StaticSiteGeneratorClass.getInstance();
  const buildResult = await generator.build({
    outputDir,
    config,
    deals: freshDeals,
    requireFreshDeals: true,
    freshnessWindowDays
  });

  // Restore & merge verified deals into tamper-evident /ledger/prices.csv
  const ledgerResult = appendTamperEvidentLedgerRows(
    existingLedgerCsv,
    freshDeals.map((d) => ({
      date: String(d.lastVerifiedAt || new Date().toISOString()).slice(0, 10),
      deal_id: d.id,
      merchant: d.merchant,
      title: d.title,
      price_inr: d.currentPriceINR,
      availability: d.availability || 'IN_STOCK',
      source_url: d.productUrl
    }))
  );
  const outLedgerPath = path.join(outputDir, 'ledger', 'prices.csv');
  fs.mkdirSync(path.dirname(outLedgerPath), { recursive: true });
  fs.writeFileSync(outLedgerPath, ledgerResult.csv, 'utf8');

  const sitemapPath = path.join(outputDir, 'sitemap.xml');
  const sitemapXml = fs.readFileSync(sitemapPath, 'utf-8');
  const sitemapExpectedOrigin = canonicalBaseUrl || publicSiteUrl;
  const sitemapValidation = validateSitemapXmlWithPython(sitemapXml, sitemapExpectedOrigin);
  if (!sitemapValidation.ok || sitemapValidation.dealUrls < 1) {
    throw new Error(
      `SITEMAP_VALIDATION_FAILED: ${sitemapValidation.error || 'Missing /deals/ entries in generated sitemap.xml'}`
    );
  }
  const targetValidation = validateStaticSitemapTargets(outputDir, sitemapXml, sitemapExpectedOrigin);
  if (!targetValidation.ok) {
    throw new Error(
      `SITEMAP_TARGET_VALIDATION_FAILED: ${targetValidation.error || 'Invalid sitemap target'}`
    );
  }

  const htmlFilesCount = buildResult.filesGenerated.filter((f) => f.endsWith('.html')).length;
  const redirectsPath = path.join(outputDir, '_redirects');
  const redirectsGenerated = fs.existsSync(redirectsPath);
  const summary = {
    status: 'OK',
    publicSiteUrl,
    backendApiUrl,
    edgeRedirectBaseUrl: edgeRedirectBaseUrl || null,
    outputDir,
    totalReturnedDeals: rawDeals.length,
    freshDealsCount: freshDeals.length,
    dealsRendered: buildResult.dealsRendered ?? freshDeals.length,
    comparisonsRendered: buildResult.comparisonsRendered ?? 0,
    bestHubsRendered: buildResult.bestHubsRendered ?? 0,
    guidesRendered: buildResult.guidesRendered ?? 0,
    htmlFilesCount,
    redirectsGenerated,
    totalFilesGenerated: buildResult.filesGenerated.length + 1,
    ledgerTotalRows: ledgerResult.totalRows,
    sitemapUrlCount: sitemapValidation.totalUrls,
    sitemapDealUrlCount: sitemapValidation.dealUrls,
    sitemapVsUrlCount: sitemapValidation.vsUrls,
    sitemapBestUrlCount: sitemapValidation.bestUrls,
    builtAt: new Date().toISOString()
  };

  const summaryPath = options.summaryJsonPath || process.env.SUMMARY_JSON_PATH;
  if (summaryPath) {
    fs.writeFileSync(path.resolve(summaryPath), JSON.stringify(summary, null, 2), 'utf-8');
  }

  return summary;
}

const isCliEntry =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);

if (isCliEntry) {
  buildStaticStorefront()
    .then((summary) => {
      console.log(JSON.stringify(summary, null, 2));
      process.exit(0);
    })
    .catch((err) => {
      const code = err?.code || 'STOREFRONT_BUILD_ERROR';
      const summaryPath = process.env.SUMMARY_JSON_PATH;
      const failureSummary = {
        status: code,
        error: String(err?.message || err),
        freshDealsCount: Number(err?.freshDealsCount ?? 0),
        totalReturnedDeals: Number(err?.totalReturned ?? 0),
        htmlFilesCount: 0,
        sitemapUrlCount: 0,
        builtAt: new Date().toISOString()
      };
      if (summaryPath) {
        try {
          fs.writeFileSync(path.resolve(summaryPath), JSON.stringify(failureSummary, null, 2), 'utf-8');
        } catch {}
      }
      console.error(`[build-static-storefront] ${failureSummary.status}: ${failureSummary.error}`);
      process.exit(code === 'STALE_OR_EMPTY_CATALOG_ABORT' ? 2 : 1);
    });
}
