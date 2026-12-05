#!/usr/bin/env node
import fs from 'fs';
import path from 'path';
import { fileURLToPath, pathToFileURL } from 'url';
import { spawnSync } from 'child_process';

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

  const py = spawnSync('python3', ['-c', pyCode, expectedOrigin || ''], {
    input: raw,
    encoding: 'utf8',
    timeout: 10000
  });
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
  const outputDir = path.resolve(
    options.outputDir || process.env.OUTPUT_DIR || path.join(REPO_ROOT, 'dist-storefront')
  );
  const freshnessWindowDays = Math.max(1, Math.floor(Number(options.freshnessWindowDays ?? 7)));
  const fetchImpl = options.fetchImpl || globalThis.fetch;

  if (typeof fetchImpl !== 'function') {
    throw new Error('RUNTIME_ERROR: fetch is unavailable in this Node runtime');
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

  // 1. Fetch live verified deals from backend API (with 30s timeout)
  const dealsUrl = `${backendApiUrl}/api/v1/public/deals?limit=200`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Number(options.timeoutMs || 30000));
  let res;
  try {
    res = await fetchImpl(dealsUrl, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: controller.signal
    });
  } finally {
    clearTimeout(timer);
  }

  if (!res || !res.ok) {
    throw new Error(`DEALS_FETCH_FAILED: HTTP ${res?.status ?? 'NETWORK_ERROR'} from ${dealsUrl}`);
  }

  const payload = await res.json();
  const rawDeals = Array.isArray(payload?.deals)
    ? payload.deals
    : Array.isArray(payload?.data?.deals)
      ? payload.data.deals
      : Array.isArray(payload?.data)
        ? payload.data
        : [];

  const nowMs = Date.now();
  const freshDeals = rawDeals.filter((d) => isFreshVerifiedDealFn(d, freshnessWindowDays, nowMs));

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

  // Clean staging output directory only AFTER freshness gate passes
  if (fs.existsSync(outputDir)) {
    fs.rmSync(outputDir, { recursive: true, force: true });
  }
  fs.mkdirSync(outputDir, { recursive: true });

  const config = {
    siteName: String(options.siteName || process.env.PUBLIC_SITE_NAME || 'Price Drop Deals India').trim(),
    authorName: String(options.authorName || process.env.PUBLIC_AUTHOR_NAME || 'Price Drop Deals Editorial').trim(),
    contactEmail: String(
      options.contactEmail || process.env.PUBLIC_CONTACT_EMAIL || 'support@ai-marketing-organization.onrender.com'
    ).trim(),
    siteUrl: publicSiteUrl,
    apiBaseUrl: backendApiUrl,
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

  const sitemapPath = path.join(outputDir, 'sitemap.xml');
  const sitemapXml = fs.readFileSync(sitemapPath, 'utf-8');
  const sitemapValidation = validateSitemapXmlWithPython(sitemapXml, publicSiteUrl);
  if (!sitemapValidation.ok || sitemapValidation.dealUrls < 1) {
    throw new Error(
      `SITEMAP_VALIDATION_FAILED: ${sitemapValidation.error || 'Missing /deals/ entries in generated sitemap.xml'}`
    );
  }

  const htmlFilesCount = buildResult.filesGenerated.filter((f) => f.endsWith('.html')).length;
  const summary = {
    status: 'OK',
    publicSiteUrl,
    backendApiUrl,
    outputDir,
    totalReturnedDeals: rawDeals.length,
    freshDealsCount: freshDeals.length,
    dealsRendered: buildResult.dealsRendered ?? freshDeals.length,
    comparisonsRendered: buildResult.comparisonsRendered ?? 0,
    bestHubsRendered: buildResult.bestHubsRendered ?? 0,
    guidesRendered: buildResult.guidesRendered ?? 0,
    htmlFilesCount,
    totalFilesGenerated: buildResult.filesGenerated.length,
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
