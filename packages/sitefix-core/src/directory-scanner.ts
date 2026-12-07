/**
 * SiteFix Core: Pre-Deploy Local Build Directory Multi-Page Scanner
 * Deterministic offline QA across dist/build/out/public HTML routes, robots.txt, and sitemap.xml.
 */

import fs from 'node:fs';
import path from 'node:path';
import { URL } from 'node:url';
import type {
  DirectoryAuditFinding,
  DirectoryFindingSeverity,
  DirectoryPageSummary,
  DirectoryScanOptions,
  DirectoryScanReport
} from './types.js';
import { SiteAuditScanner } from './scanner.js';

export const DEFAULT_DIRECTORY_MAX_PAGES = 100;
export const MAX_DIRECTORY_MAX_PAGES = 500;
export const DEFAULT_DIRECTORY_MAX_FILE_BYTES = 2 * 1024 * 1024;
const SKIPPED_BUILD_DIRS = new Set(['node_modules', '.git', '.hg', '.svn']);

export function toPosixPath(relPath: string): string {
  return relPath.split(path.sep).join('/');
}

export function relativeHtmlPathToRoute(relativeFilePath: string): string {
  const posix = toPosixPath(relativeFilePath).replace(/^\/+/, '');
  if (posix.toLowerCase() === 'index.html') {
    return '/';
  }
  if (/\/index\.html?$/i.test(posix)) {
    const dir = posix.replace(/\/index\.html?$/i, '');
    return `/${dir}/`;
  }
  return `/${posix}`;
}

export function normalizeRouteKeyForSitemap(routeOrPath: string): string {
  let clean = String(routeOrPath || '').trim();
  if (!clean) return '/';
  clean = clean.split('#')[0].split('?')[0];
  if (/^https?:\/\//i.test(clean)) {
    try {
      clean = new URL(clean).pathname || '/';
    } catch {}
  }
  if (!clean.startsWith('/')) clean = `/${clean}`;
  clean = clean.replace(/\/index\.html?$/i, '/');
  clean = clean.replace(/\.html?$/i, '');
  clean = clean.replace(/\/+$/, '');
  return clean || '/';
}

export function isErrorTemplateRoute(route: string): boolean {
  const norm = normalizeRouteKeyForSitemap(route).toLowerCase();
  return norm === '/404' || norm === '/500' || norm === '/_error' || norm === '/offline';
}

function normalizeStringList(items?: string[]): string[] {
  const seen = new Set<string>();
  for (const raw of items || []) {
    const clean = String(raw || '').trim();
    if (clean && !seen.has(clean)) seen.add(clean);
  }
  return Array.from(seen);
}

function compileRouteGlobRegex(pattern: string): RegExp {
  const clean = pattern.trim().replace(/\\/g, '/').slice(0, 256).replace(/\*+/g, '*');
  const withSlash = clean.startsWith('/') ? clean : `/${clean}`;
  const escaped = withSlash
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*/g, '.*')
    .replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

function isSafeRegularFile(filePath: string): boolean {
  try {
    const st = fs.lstatSync(filePath);
    return !st.isSymbolicLink() && st.isFile();
  } catch {
    return false;
  }
}

export function normalizeIgnoreRuleRoutes(
  raw?: Record<string, string[]>
): Record<string, string[]> {
  const normalized: Record<string, string[]> = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return normalized;
  }
  for (const [rawRoute, rawRules] of Object.entries(raw)) {
    const cleanRoute = String(rawRoute || '').trim();
    if (!cleanRoute || !Array.isArray(rawRules)) continue;
    const cleanRules = normalizeStringList(rawRules).map(r => r.toUpperCase());
    if (cleanRules.length > 0) {
      normalized[cleanRoute] = cleanRules;
    }
  }
  return normalized;
}

export function matchesIgnoreRuleRoute(
  route: string,
  filePath: string,
  ruleId: string,
  ignoreRuleRoutes: Record<string, string[]>
): boolean {
  const upperRule = String(ruleId || '').trim().toUpperCase();
  if (!upperRule) return false;
  for (const [pattern, rules] of Object.entries(ignoreRuleRoutes || {})) {
    if (!rules || !rules.includes(upperRule)) continue;
    if (matchesIgnoreRoutePattern(route, filePath, [pattern])) {
      return true;
    }
  }
  return false;
}

export function matchesIgnoreRoutePattern(
  route: string,
  filePath: string,
  patterns: string[]
): boolean {
  if (!patterns || patterns.length === 0) return false;
  const normalizedRoute = String(route || '/').trim() || '/';
  const normalizedFileRoute = `/${toPosixPath(String(filePath || '').trim()).replace(/^\/+/, '')}`;
  const sitemapRoute = normalizeRouteKeyForSitemap(normalizedRoute);

  for (const rawPat of patterns) {
    const pat = String(rawPat || '').trim();
    if (!pat) continue;
    const regex = compileRouteGlobRegex(pat);
    if (
      regex.test(normalizedRoute) ||
      regex.test(normalizedFileRoute) ||
      regex.test(sitemapRoute)
    ) {
      return true;
    }
    // Also match exact trailing-slash variants when pattern has no wildcard
    if (!pat.includes('*') && !pat.includes('?')) {
      const patNorm = normalizeRouteKeyForSitemap(pat);
      if (patNorm.toLowerCase() === sitemapRoute.toLowerCase()) {
        return true;
      }
    }
  }
  return false;
}

export function normalizeOriginBaseUrl(rawBaseUrl?: string | null): string | null {
  const trimmed = String(rawBaseUrl || '').trim();
  if (!trimmed) return null;
  const withProto = /^https?:\/\//i.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(withProto);
    return `${parsed.protocol}//${parsed.host}`;
  } catch {
    return null;
  }
}

function collectHtmlFilesSafely(
  rootDir: string
): Array<{ absPath: string; relPath: string; sizeBytes: number }> {
  const resolvedRoot = path.resolve(rootDir);
  const collected: Array<{ absPath: string; relPath: string; sizeBytes: number }> = [];

  function walk(currentDir: string): void {
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      let st: fs.Stats;
      try {
        st = fs.lstatSync(fullPath);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) {
        // Never follow symlinks outside the scanned build root
        continue;
      }
      if (st.isDirectory()) {
        if (SKIPPED_BUILD_DIRS.has(entry.name)) continue;
        walk(fullPath);
        continue;
      }
      if (st.isFile() && /\.html?$/i.test(entry.name)) {
        const relPath = toPosixPath(path.relative(resolvedRoot, fullPath));
        collected.push({ absPath: fullPath, relPath, sizeBytes: st.size });
      }
    }
  }

  walk(resolvedRoot);
  collected.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return collected;
}

interface ParsedLocalRobotsResult {
  disallowsAll: boolean;
  disallowedAgents: string[];
  sitemapUrls: string[];
}

export function parseLocalRobotsTxt(content: string): ParsedLocalRobotsResult {
  const lines = String(content || '').split(/\r?\n/);
  let currentAgents: string[] = [];
  let sawRuleInGroup = false;
  const disallowedAgents = new Set<string>();
  const sitemapUrls: string[] = [];

  for (const rawLine of lines) {
    const noComment = rawLine.replace(/#.*$/, '').trim();
    if (!noComment) {
      if (sawRuleInGroup) {
        currentAgents = [];
        sawRuleInGroup = false;
      }
      continue;
    }
    const colonIdx = noComment.indexOf(':');
    if (colonIdx === -1) continue;
    const field = noComment.slice(0, colonIdx).trim().toLowerCase();
    const value = noComment.slice(colonIdx + 1).trim();

    if (field === 'user-agent') {
      if (sawRuleInGroup) {
        currentAgents = [];
        sawRuleInGroup = false;
      }
      currentAgents.push(value.toLowerCase());
    } else if (field === 'disallow') {
      sawRuleInGroup = true;
      if (value === '/' && currentAgents.some(a => a === '*' || a === 'googlebot' || a === 'bingbot')) {
        for (const ag of currentAgents) {
          if (ag === '*' || ag === 'googlebot' || ag === 'bingbot') {
            disallowedAgents.add(ag);
          }
        }
      }
    } else if (field === 'allow') {
      sawRuleInGroup = true;
    } else if (field === 'sitemap' && value) {
      sitemapUrls.push(value);
    }
  }

  return {
    disallowsAll: disallowedAgents.size > 0,
    disallowedAgents: Array.from(disallowedAgents),
    sitemapUrls
  };
}

interface ValidatedSitemapResult {
  valid: boolean;
  error: string | null;
  locs: string[];
}

export function validateLocalSitemapXml(xmlContent: string): ValidatedSitemapResult {
  const raw = String(xmlContent || '').trim();
  if (!raw) {
    return { valid: false, error: 'sitemap.xml is empty.', locs: [] };
  }
  if (/<!(?:DOCTYPE|ENTITY)\b/i.test(raw)) {
    return { valid: false, error: 'Disallowed XML DOCTYPE or ENTITY declaration.', locs: [] };
  }

  const isUrlset = /<urlset\b[^>]*>/i.test(raw);
  const isSitemapIndex = /<sitemapindex\b[^>]*>/i.test(raw);
  if (!isUrlset && !isSitemapIndex) {
    return { valid: false, error: 'Missing <urlset> or <sitemapindex> root element.', locs: [] };
  }
  if (isUrlset && !/<\/urlset\s*>/i.test(raw)) {
    return { valid: false, error: 'Unclosed <urlset> root element (missing </urlset>).', locs: [] };
  }
  if (isSitemapIndex && !/<\/sitemapindex\s*>/i.test(raw)) {
    return { valid: false, error: 'Unclosed <sitemapindex> root element (missing </sitemapindex>).', locs: [] };
  }

  // Verify well-formed container & <loc> tag balance deterministically
  const openUrls = (raw.match(/<url(?:\s[^>]*)?>/gi) || []).length;
  const closeUrls = (raw.match(/<\/url\s*>/gi) || []).length;
  if (openUrls !== closeUrls) {
    return { valid: false, error: `Mismatched <url> (${openUrls}) and </url> (${closeUrls}) tags.`, locs: [] };
  }

  const openLocs = (raw.match(/<loc(?:\s[^>]*)?>/gi) || []).length;
  const closeLocs = (raw.match(/<\/loc\s*>/gi) || []).length;
  if (openLocs !== closeLocs) {
    return { valid: false, error: `Mismatched <loc> (${openLocs}) and </loc> (${closeLocs}) tags.`, locs: [] };
  }

  // Ensure no unclosed <loc> spans past another tag
  const locs: string[] = [];
  const locRegex = /<loc(?:\s[^>]*)?>([\s\S]*?)<\/loc\s*>/gi;
  let m: RegExpExecArray | null;
  while ((m = locRegex.exec(raw)) !== null) {
    const inner = m[1].trim();
    if (!inner || /<|>/.test(inner)) {
      return { valid: false, error: `Malformed <loc> content: "${inner.slice(0, 60)}"`, locs: [] };
    }
    locs.push(inner);
  }
  if (locs.length !== openLocs) {
    return { valid: false, error: 'Could not cleanly extract all <loc> elements (malformed XML nesting).', locs: [] };
  }

  // Validate tag nesting stack for key sitemap tags
  const tagStack: string[] = [];
  const tokenRegex = /<\/?([a-zA-Z_][\w:-]*)(?:\s[^>]*)?(\/?)>/g;
  let t: RegExpExecArray | null;
  while ((t = tokenRegex.exec(raw)) !== null) {
    const full = t[0];
    if (full.startsWith('<?') || full.startsWith('<!--')) continue;
    const tagName = t[1].toLowerCase();
    const selfClosing = t[2] === '/';
    const isClosing = full.startsWith('</');
    if (selfClosing) continue;
    if (!isClosing) {
      tagStack.push(tagName);
    } else {
      const top = tagStack.pop();
      if (top !== tagName) {
        return {
          valid: false,
          error: `Unexpected closing tag </${tagName}> (expected ${top ? `</${top}>` : 'none'}).`,
          locs: []
        };
      }
    }
  }
  if (tagStack.length > 0) {
    return {
      valid: false,
      error: `Unclosed XML element(s): <${tagStack.join('>, <')}>.`,
      locs: []
    };
  }

  return { valid: true, error: null, locs };
}

const SEVERITY_ORDER: Record<DirectoryFindingSeverity, number> = {
  CRITICAL: 0,
  WARNING: 1,
  INFO: 2
};

export async function scanBuildDirectory(
  dirPath: string,
  options: DirectoryScanOptions = {}
): Promise<DirectoryScanReport> {
  const resolvedDir = path.resolve(String(dirPath || '').trim());
  if (!resolvedDir || !fs.existsSync(resolvedDir)) {
    throw new Error(`DIRECTORY_NOT_FOUND: Build directory does not exist: ${resolvedDir}`);
  }
  const dirStat = fs.lstatSync(resolvedDir);
  if (dirStat.isSymbolicLink()) {
    throw new Error(`SYMLINK_REJECTED: Build directory cannot be a symlink: ${resolvedDir}`);
  }
  if (!dirStat.isDirectory()) {
    throw new Error(`NOT_A_DIRECTORY: Path is not a directory: ${resolvedDir}`);
  }

  const requestedMaxPages = Number(options.maxPages ?? DEFAULT_DIRECTORY_MAX_PAGES);
  const maxPages = Math.max(
    1,
    Math.min(MAX_DIRECTORY_MAX_PAGES, Number.isFinite(requestedMaxPages) ? Math.floor(requestedMaxPages) : DEFAULT_DIRECTORY_MAX_PAGES)
  );
  const maxFileSizeBytes = Math.max(
    1024,
    Number.isFinite(Number(options.maxFileSizeBytes)) ? Math.floor(Number(options.maxFileSizeBytes)) : DEFAULT_DIRECTORY_MAX_FILE_BYTES
  );
  const baseUrl = normalizeOriginBaseUrl(options.baseUrl);
  const effectiveOrigin = baseUrl || 'https://predeploy.local';
  const ignoreRoutes = normalizeStringList(options.ignoreRoutes);
  const ignoreRules = normalizeStringList(options.ignoreRules).map(r => r.toUpperCase());
  const ignoreRuleRoutes = normalizeIgnoreRuleRoutes(options.ignoreRuleRoutes);
  const ignoreRuleSet = new Set(ignoreRules);

  const discoveredHtml = collectHtmlFilesSafely(resolvedDir);
  const truncated = discoveredHtml.length > maxPages;
  const htmlFiles = discoveredHtml.slice(0, maxPages);

  const rawFindings: DirectoryAuditFinding[] = [];
  const findings: DirectoryAuditFinding[] = [];
  const suppressedFindings: DirectoryAuditFinding[] = [];
  const pages: DirectoryPageSummary[] = [];
  const scanner = new SiteAuditScanner();

  if (discoveredHtml.length === 0) {
    rawFindings.push({
      severity: 'CRITICAL',
      ruleId: 'DIR_NO_HTML_FILES',
      filePath: '.',
      route: '/',
      title: 'No Built HTML Files Found in Directory',
      evidence: `Zero .html files were discovered under ${resolvedDir}.`,
      remediation: 'Verify your build output path (e.g., dist/, build/, out/, public/) after running the production build.'
    });
  }

  if (truncated) {
    rawFindings.push({
      severity: 'INFO',
      ruleId: 'DIR_PAGE_LIMIT_TRUNCATED',
      filePath: '.',
      route: '/',
      title: `Build Scan Capped at ${maxPages} HTML Files`,
      evidence: `Discovered ${discoveredHtml.length} HTML files; scanned first ${maxPages} files cleanly within --max-pages=${maxPages}.`,
      remediation: `Pass --max-pages <n> (up to ${MAX_DIRECTORY_MAX_PAGES}) to inspect additional routes.`
    });
  }

  // 1. Scan each built HTML route deterministically via SiteAuditScanner
  for (const fileInfo of htmlFiles) {
    const route = relativeHtmlPathToRoute(fileInfo.relPath);
    const isRouteIgnored = matchesIgnoreRoutePattern(route, fileInfo.relPath, ignoreRoutes);
    if (fileInfo.sizeBytes > maxFileSizeBytes) {
      rawFindings.push({
        severity: 'WARNING',
        ruleId: 'DIR_FILE_TOO_LARGE',
        filePath: fileInfo.relPath,
        route,
        title: 'HTML File Exceeds Max Scan Size Cap',
        evidence: `${fileInfo.relPath} is ${fileInfo.sizeBytes} bytes (limit: ${maxFileSizeBytes} bytes).`,
        remediation: 'Reduce inline bundle bloat or split oversized static HTML pages.'
      });
      continue;
    }

    const htmlBody = fs.readFileSync(fileInfo.absPath, 'utf8');
    const pageUrl = `${effectiveOrigin}${route}`;
    const audit = await scanner.scanUrl(
      {
        url: pageUrl,
        websiteType: 'DEVELOPER_LAUNCH_QA',
        userConfirmedOwnership: true
      },
      {
        url: pageUrl,
        finalUrl: pageUrl,
        statusCode: 200,
        headers: { 'content-type': 'text/html; charset=utf-8' },
        body: htmlBody,
        timingMs: 0,
        bytesReceived: fileInfo.sizeBytes,
        contentType: 'text/html; charset=utf-8',
        redirectChain: [pageUrl]
      }
    );

    const findingIds = new Set(audit.findings.map(f => f.id));
    const missingTitle = findingIds.has('meta_title_missing');
    const missingDescription = findingIds.has('meta_description_missing');
    const missingCanonical = findingIds.has('canonical_tag_missing');
    const hasNoindex = Boolean(audit.diagnostics?.robotsAndSitemap?.metaRobotsNoindex);

    const title = missingTitle ? null : audit.preview.title.replace(/\s+/g, ' ').trim();
    const metaDescription = missingDescription ? null : audit.preview.metaDescription.replace(/\s+/g, ' ').trim();
    const canonicalUrl = missingCanonical ? null : audit.preview.canonicalUrl.trim();
    const ogTitle = audit.diagnostics?.openGraph?.ogTitle ?? null;
    const ogDescription = audit.diagnostics?.openGraph?.ogDescription ?? null;
    const ogImage = audit.diagnostics?.openGraph?.ogImage ?? null;
    const ogComplete = Boolean(ogTitle && ogDescription && ogImage);
    const jsonLdBlockCount = audit.diagnostics?.jsonLd?.blockCount ?? 0;
    const invalidJsonLdCount = audit.diagnostics?.jsonLd?.invalidBlockCount ?? 0;

    pages.push({
      filePath: fileInfo.relPath,
      route,
      ...(isRouteIgnored ? { ignored: true } : {}),
      title,
      metaDescription,
      canonicalUrl,
      hasNoindex,
      ogTitle,
      ogDescription,
      ogImage,
      ogComplete,
      jsonLdBlockCount,
      invalidJsonLdCount
    });

    if (hasNoindex) {
      rawFindings.push({
        severity: 'CRITICAL',
        ruleId: 'DIR_META_NOINDEX',
        filePath: fileInfo.relPath,
        route,
        title: 'Accidental noindex Meta Directive in Built Page',
        evidence: `Found noindex directive (${audit.diagnostics?.robotsAndSitemap?.metaRobotsContent || 'robots=noindex'}) in ${fileInfo.relPath}.`,
        remediation: `Remove the "noindex" directive from ${fileInfo.relPath} before deploying if "${route}" should be indexed by search engines.`
      });
    }

    if (missingTitle) {
      rawFindings.push({
        severity: 'CRITICAL',
        ruleId: 'DIR_TITLE_MISSING',
        filePath: fileInfo.relPath,
        route,
        title: 'Missing HTML <title> Tag',
        evidence: `No <title> tag found in ${fileInfo.relPath}.`,
        remediation: `Add a unique, descriptive <title> (30–65 characters) inside <head> for "${route}".`
      });
    }

    if (missingDescription) {
      rawFindings.push({
        severity: 'WARNING',
        ruleId: 'DIR_META_DESCRIPTION_MISSING',
        filePath: fileInfo.relPath,
        route,
        title: 'Missing Meta Description',
        evidence: `No <meta name="description"> tag found in ${fileInfo.relPath}.`,
        remediation: `Add a unique <meta name="description" content="..."> (50–160 characters) to ${fileInfo.relPath}.`
      });
    }

    if (missingCanonical) {
      rawFindings.push({
        severity: 'WARNING',
        ruleId: 'DIR_CANONICAL_MISSING',
        filePath: fileInfo.relPath,
        route,
        title: 'Missing Canonical Link Tag',
        evidence: `No <link rel="canonical"> tag found in ${fileInfo.relPath}.`,
        remediation: `Add <link rel="canonical" href="${effectiveOrigin}${route}"> to ${fileInfo.relPath}.`
      });
    } else if (baseUrl && canonicalUrl) {
      try {
        const canonicalOrigin = new URL(canonicalUrl, effectiveOrigin).origin;
        if (canonicalOrigin !== baseUrl) {
          rawFindings.push({
            severity: 'WARNING',
            ruleId: 'DIR_CANONICAL_ORIGIN_MISMATCH',
            filePath: fileInfo.relPath,
            route,
            title: 'Canonical URL Origin Does Not Match Base URL',
            evidence: `Canonical href="${canonicalUrl}" resolves to ${canonicalOrigin}, expected ${baseUrl}.`,
            remediation: `Update <link rel="canonical"> in ${fileInfo.relPath} to use production origin ${baseUrl}.`
          });
        }
      } catch {
        rawFindings.push({
          severity: 'WARNING',
          ruleId: 'DIR_CANONICAL_INVALID_URL',
          filePath: fileInfo.relPath,
          route,
          title: 'Malformed Canonical URL',
          evidence: `Canonical href="${canonicalUrl}" is not a valid URL.`,
          remediation: `Set <link rel="canonical" href="${effectiveOrigin}${route}"> in ${fileInfo.relPath}.`
        });
      }
    }

    if (!ogComplete) {
      const missingOg: string[] = [];
      if (!ogTitle) missingOg.push('og:title');
      if (!ogDescription) missingOg.push('og:description');
      if (!ogImage) missingOg.push('og:image');
      rawFindings.push({
        severity: 'WARNING',
        ruleId: 'DIR_OPENGRAPH_INCOMPLETE',
        filePath: fileInfo.relPath,
        route,
        title: 'Incomplete Open Graph Tags',
        evidence: `Missing ${missingOg.join(', ')} in ${fileInfo.relPath}.`,
        remediation: `Declare <meta property="og:title">, <meta property="og:description">, and https:// <meta property="og:image"> in ${fileInfo.relPath}.`
      });
    }

    const invalidBlocks = (audit.diagnostics?.jsonLd?.blocks || []).filter(b => !b.validSyntax);
    for (const blk of invalidBlocks) {
      rawFindings.push({
        severity: 'CRITICAL',
        ruleId: 'DIR_JSONLD_SYNTAX_ERROR',
        filePath: fileInfo.relPath,
        route,
        title: `Malformed JSON-LD in Script Block #${blk.blockIndex}`,
        evidence: `JSON.parse failed (${blk.syntaxError || 'syntax error'}) in ${fileInfo.relPath}: "${blk.rawSnippet.slice(0, 80)}"`,
        remediation: `Fix JSON syntax (trailing commas, quotes, or unescaped strings) in <script type="application/ld+json"> #${blk.blockIndex} of ${fileInfo.relPath}.`
      });
    }
  }

  // 2. Cross-page duplicate <title> and duplicate <meta name="description"> across distinct indexable routes
  const indexablePages = pages.filter(p => !p.hasNoindex && !p.ignored && !isErrorTemplateRoute(p.route));

  const pagesByTitle = new Map<string, DirectoryPageSummary[]>();
  const pagesByDesc = new Map<string, DirectoryPageSummary[]>();

  for (const page of indexablePages) {
    if (page.title) {
      const list = pagesByTitle.get(page.title) || [];
      list.push(page);
      pagesByTitle.set(page.title, list);
    }
    if (page.metaDescription) {
      const list = pagesByDesc.get(page.metaDescription) || [];
      list.push(page);
      pagesByDesc.set(page.metaDescription, list);
    }
  }

  for (const [dupTitle, group] of pagesByTitle.entries()) {
    const distinctRoutes = Array.from(new Set(group.map(p => p.route)));
    if (distinctRoutes.length >= 2) {
      const routeList = group.map(p => `${p.route} (${p.filePath})`).join(', ');
      for (const page of group) {
        rawFindings.push({
          severity: 'WARNING',
          ruleId: 'DIR_DUPLICATE_TITLE',
          filePath: page.filePath,
          route: page.route,
          title: 'Duplicate <title> Across Distinct Routes',
          evidence: `Title "${dupTitle}" is duplicated across ${distinctRoutes.length} routes: ${routeList}.`,
          remediation: `Give ${page.filePath} (${page.route}) a unique page-specific <title> distinct from other routes.`
        });
      }
    }
  }

  for (const [dupDesc, group] of pagesByDesc.entries()) {
    const distinctRoutes = Array.from(new Set(group.map(p => p.route)));
    if (distinctRoutes.length >= 2) {
      const routeList = group.map(p => `${p.route} (${p.filePath})`).join(', ');
      for (const page of group) {
        rawFindings.push({
          severity: 'WARNING',
          ruleId: 'DIR_DUPLICATE_META_DESCRIPTION',
          filePath: page.filePath,
          route: page.route,
          title: 'Duplicate Meta Description Across Distinct Routes',
          evidence: `Meta description "${dupDesc.slice(0, 80)}${dupDesc.length > 80 ? '…' : ''}" is shared across ${distinctRoutes.length} routes: ${routeList}.`,
          remediation: `Write a unique <meta name="description"> for ${page.filePath} (${page.route}).`
        });
      }
    }
  }

  // 3. Local robots.txt check
  const robotsPath = path.join(resolvedDir, 'robots.txt');
  const hasRobotsTxt = isSafeRegularFile(robotsPath);
  if (!hasRobotsTxt) {
    rawFindings.push({
      severity: 'WARNING',
      ruleId: 'DIR_ROBOTS_MISSING',
      filePath: 'robots.txt',
      route: '/robots.txt',
      title: 'Missing robots.txt in Build Output',
      evidence: `No robots.txt file found at ${toPosixPath(path.relative(resolvedDir, robotsPath))}.`,
      remediation: `Add a robots.txt in your build output allowing crawlers and referencing ${effectiveOrigin}/sitemap.xml.`
    });
  } else {
    const robotsBody = fs.readFileSync(robotsPath, 'utf8');
    const parsedRobots = parseLocalRobotsTxt(robotsBody);
    if (parsedRobots.disallowsAll) {
      rawFindings.push({
        severity: 'CRITICAL',
        ruleId: 'DIR_ROBOTS_DISALLOW_ALL',
        filePath: 'robots.txt',
        route: '/robots.txt',
        title: 'robots.txt Blocks Search Crawlers (Disallow: /)',
        evidence: `robots.txt contains global "Disallow: /" for user-agent(s): ${parsedRobots.disallowedAgents.join(', ')}.`,
        remediation: 'Replace "Disallow: /" with explicit allow rules (e.g. "User-agent: *\\nAllow: /") before production deploy.'
      });
    }
  }

  // 4. Local sitemap.xml hygiene & route coverage check
  const sitemapPath = path.join(resolvedDir, 'sitemap.xml');
  const hasSitemapXml = isSafeRegularFile(sitemapPath);
  if (!hasSitemapXml) {
    rawFindings.push({
      severity: 'WARNING',
      ruleId: 'DIR_SITEMAP_MISSING',
      filePath: 'sitemap.xml',
      route: '/sitemap.xml',
      title: 'Missing sitemap.xml in Build Output',
      evidence: 'No sitemap.xml file found in the root of the build directory.',
      remediation: 'Generate a valid sitemap.xml listing all indexable production routes before deployment.'
    });
  } else {
    const sitemapBody = fs.readFileSync(sitemapPath, 'utf8');
    const sitemapCheck = validateLocalSitemapXml(sitemapBody);
    if (!sitemapCheck.valid) {
      rawFindings.push({
        severity: 'CRITICAL',
        ruleId: 'DIR_SITEMAP_INVALID_XML',
        filePath: 'sitemap.xml',
        route: '/sitemap.xml',
        title: 'Invalid sitemap.xml Syntax',
        evidence: sitemapCheck.error || 'Failed XML well-formedness check.',
        remediation: 'Fix malformed XML tags/structure in sitemap.xml and ensure every URL is inside valid <url><loc>...</loc></url> tags.'
      });
    } else {
      const sitemapRouteKeys = new Set<string>();
      const mismatchedLocs: string[] = [];

      for (const loc of sitemapCheck.locs) {
        if (baseUrl && /^https?:\/\//i.test(loc)) {
          try {
            const locOrigin = new URL(loc).origin;
            if (locOrigin !== baseUrl) {
              mismatchedLocs.push(loc);
            }
          } catch {}
        }
        sitemapRouteKeys.add(normalizeRouteKeyForSitemap(loc));
      }

      if (mismatchedLocs.length > 0) {
        rawFindings.push({
          severity: 'WARNING',
          ruleId: 'DIR_SITEMAP_ORIGIN_MISMATCH',
          filePath: 'sitemap.xml',
          route: '/sitemap.xml',
          title: 'Sitemap Contains URLs Matching Different Origin Than --base-url',
          evidence: `Expected origin ${baseUrl}, found mismatched <loc> URLs: ${mismatchedLocs.slice(0, 5).join(', ')}`,
          remediation: `Regenerate sitemap.xml <loc> URLs using production origin ${baseUrl}.`
        });
      }

      for (const page of indexablePages) {
        const key = normalizeRouteKeyForSitemap(page.route);
        if (!sitemapRouteKeys.has(key)) {
          rawFindings.push({
            severity: 'WARNING',
            ruleId: 'DIR_SITEMAP_ROUTE_MISSING',
            filePath: page.filePath,
            route: page.route,
            title: 'Built Indexable Route Missing from sitemap.xml',
            evidence: `Route "${page.route}" (${page.filePath}) is not listed in sitemap.xml (${sitemapCheck.locs.length} URL(s) present).`,
            remediation: `Add <url><loc>${effectiveOrigin}${page.route}</loc></url> to sitemap.xml.`
          });
        }
      }
    }
  }

  for (const f of rawFindings) {
    const routeIgnored = matchesIgnoreRoutePattern(f.route, f.filePath, ignoreRoutes);
    const ruleIgnored = ignoreRuleSet.has(f.ruleId.toUpperCase());
    const routeRuleIgnored = matchesIgnoreRuleRoute(f.route, f.filePath, f.ruleId, ignoreRuleRoutes);
    if (routeIgnored || ruleIgnored || routeRuleIgnored) {
      suppressedFindings.push(f);
    } else {
      findings.push(f);
    }
  }

  const sortFindings = (arr: DirectoryAuditFinding[]) =>
    arr.sort((a, b) => {
      const sevDiff = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
      if (sevDiff !== 0) return sevDiff;
      const fileDiff = a.filePath.localeCompare(b.filePath);
      if (fileDiff !== 0) return fileDiff;
      return a.ruleId.localeCompare(b.ruleId);
    });

  sortFindings(findings);
  sortFindings(suppressedFindings);

  const criticalCount = findings.filter(f => f.severity === 'CRITICAL').length;
  const warningCount = findings.filter(f => f.severity === 'WARNING').length;
  const infoCount = findings.filter(f => f.severity === 'INFO').length;
  const suppressedCount = suppressedFindings.length;
  const status: 'FAIL' | 'WARN' | 'PASS' =
    criticalCount > 0 ? 'FAIL' : warningCount > 0 ? 'WARN' : 'PASS';

  return {
    scannerVersion: '1.0.0',
    directory: resolvedDir,
    baseUrl,
    scannedAt: new Date().toISOString(),
    pagesScanned: htmlFiles.length,
    totalHtmlFilesDiscovered: discoveredHtml.length,
    truncated,
    maxPages,
    hasRobotsTxt,
    hasSitemapXml,
    appliedExclusions: {
      ignoreRoutes,
      ignoreRules,
      ...(Object.keys(ignoreRuleRoutes).length > 0 ? { ignoreRuleRoutes } : {})
    },
    summary: {
      totalFindings: findings.length,
      criticalCount,
      warningCount,
      infoCount,
      suppressedCount,
      status
    },
    pages,
    findings,
    suppressedFindings
  };
}

export function formatDirectoryScanMarkdown(report: DirectoryScanReport): string {
  const esc = (v: string) => String(v || '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
  const statusBadge =
    report.summary.criticalCount > 0
      ? `FAIL (${report.summary.criticalCount} CRITICAL)`
      : report.summary.warningCount > 0
        ? `WARN (${report.summary.warningCount} WARNING)`
        : 'PASS (0 Defects)';
  const suppressed = report.summary.suppressedCount ?? 0;

  const lines: string[] = [
    '## SiteFix Launch Gate — Pre-Deploy Build Directory Scan',
    '',
    `- **Build Directory:** \`${report.directory}\``,
    `- **Base URL:** ${report.baseUrl ? `\`${report.baseUrl}\`` : '_(not specified; local relative routes)_'}`,
    `- **Gate Status:** **${statusBadge}**`,
    `- **Pages Scanned:** \`${report.pagesScanned}\` (Discovered: \`${report.totalHtmlFilesDiscovered}\`${report.truncated ? `, capped at \`${report.maxPages}\`` : ''})`,
    `- **Artifacts:** \`robots.txt\`: **${report.hasRobotsTxt ? 'YES' : 'MISSING'}** · \`sitemap.xml\`: **${report.hasSitemapXml ? 'YES' : 'MISSING'}**`,
    `- **Findings:** Critical \`${report.summary.criticalCount}\` · Warning \`${report.summary.warningCount}\` · Info \`${report.summary.infoCount}\` · Suppressed: \`${suppressed}\``,
    ''
  ];

  if (suppressed > 0) {
    const suppressedRules = Array.from(new Set((report.suppressedFindings || []).map(f => f.ruleId))).join(', ');
    lines.push(
      `> **Exclusions Applied (\`Suppressed: ${suppressed}\`):** Rules=[${suppressedRules}] | ignoreRoutes=${JSON.stringify(report.appliedExclusions?.ignoreRoutes || [])} | ignoreRules=${JSON.stringify(report.appliedExclusions?.ignoreRules || [])}${report.appliedExclusions?.ignoreRuleRoutes ? ` | ignoreRuleRoutes=${JSON.stringify(report.appliedExclusions.ignoreRuleRoutes)}` : ''}`,
      ''
    );
  }

  if (report.findings.length === 0) {
    lines.push('All active routes passed pre-deployment checks (`noindex`, `robots.txt`, `sitemap.xml`, metadata, Open Graph, canonicals, and JSON-LD).', '');
    return lines.join('\n');
  }

  lines.push(
    '| Severity | Rule ID | File Path | Route | Defect & Remediation |',
    '| --- | --- | --- | --- | --- |'
  );
  for (const f of report.findings) {
    lines.push(
      `| **${esc(f.severity)}** | \`${esc(f.ruleId)}\` | \`${esc(f.filePath)}\` | \`${esc(f.route)}\` | **${esc(f.title)}** — ${esc(f.evidence)} _Fix:_ ${esc(f.remediation)} |`
    );
  }
  lines.push('');
  return lines.join('\n');
}

export function formatDirectoryScanText(report: DirectoryScanReport): string {
  const suppressed = report.summary.suppressedCount ?? 0;
  const lines: string[] = [
    '',
    'SiteFix Launch Gate — Pre-Deploy Build Directory Scan (Offline)',
    '='.repeat(78),
    `Directory:     ${report.directory}`,
    `Base URL:      ${report.baseUrl || '(none)'}`,
    `Pages Scanned: ${report.pagesScanned}/${report.totalHtmlFilesDiscovered}${report.truncated ? ` (truncated at max-pages=${report.maxPages})` : ''}`,
    `Artifacts:     robots.txt=${report.hasRobotsTxt ? 'YES' : 'MISSING'} | sitemap.xml=${report.hasSitemapXml ? 'YES' : 'MISSING'}`,
    `Status:        ${report.summary.status} | Critical=${report.summary.criticalCount} | Warning=${report.summary.warningCount} | Info=${report.summary.infoCount} | Suppressed: ${suppressed}`,
    '-'.repeat(78)
  ];

  if (suppressed > 0) {
    const suppressedRules = Array.from(new Set((report.suppressedFindings || []).map(f => f.ruleId))).join(', ');
    lines.push(`Suppressed: ${suppressed} finding(s) excluded (${suppressedRules})`);
    lines.push('-'.repeat(78));
  }

  if (report.findings.length === 0) {
    lines.push('PASS: Zero pre-deployment defects found across all scanned routes.', '');
    return lines.join('\n');
  }

  for (const f of report.findings) {
    lines.push(`[${f.severity}] ${f.ruleId} | ${f.filePath} (${f.route})`);
    lines.push(`  Issue:    ${f.title} — ${f.evidence}`);
    lines.push(`  Fix:      ${f.remediation}`);
  }
  lines.push('');
  return lines.join('\n');
}
