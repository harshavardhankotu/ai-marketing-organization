/**
 * SiteFix Core: Deterministic Build & Discoverability Auto-Fix Engine
 *
 * Separates durable repository source files (sourceDir) from disposable build artifacts (buildDir),
 * derives metadata strictly from genuine page content (never generic filler),
 * computes deterministic unified diffs (--dry-run by default), applies high-confidence repairs under --write,
 * optionally runs --rebuild-cmd when sourceDir !== buildDir, and honestly reports
 * VERIFIED_IN_BUILD vs APPLIED_TO_SOURCE_REBUILD_REQUIRED.
 */

import { execSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { URL } from 'node:url';
import type {
  AppliedBuildFix,
  BuildFixOptions,
  BuildRemediationResult,
  DirectoryScanOptions,
  DirectoryScanReport,
  ManualPatchSuggestion
} from './types.js';
import {
  isErrorTemplateRoute,
  normalizeOriginBaseUrl,
  normalizeRouteKeyForSitemap,
  parseLocalRobotsTxt,
  scanBuildDirectory,
  toPosixPath,
  validateLocalSitemapXml
} from './directory-scanner.js';

const PROTECTED_REPO_PREFIXES = ['owner/', '.agents/', '.agent/', '.github/', '.git/', 'node_modules/'];
const PROTECTED_FILE_PATTERNS = [
  /(?:^|\/)\.env(?:\.|$)/i,
  /(?:^|\/)gemini\.md$/i,
  /(?:^|\/)[^/]*rzp[^/]*\.csv$/i,
  /\.(?:pem|key|p12|pfx|sqlite|sqlite3|db)(?:-(?:wal|shm))?$/i
];

function escapeRemediationHtmlAttr(value: string): string {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');
}

function escapeRemediationXml(value: string): string {
  return String(value || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function stripTagsAndCollapse(rawHtml: string): string {
  return String(rawHtml || '')
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function isProtectedRepoRelativePath(posixRelPath: string): boolean {
  const clean = toPosixPath(posixRelPath).replace(/^\/+/, '');
  if (!clean || clean === '..' || clean.startsWith('../')) return true;
  const lower = clean.toLowerCase();
  if (PROTECTED_REPO_PREFIXES.some(prefix => lower === prefix.slice(0, -1) || lower.startsWith(prefix))) {
    return true;
  }
  return PROTECTED_FILE_PATTERNS.some(pat => pat.test(clean));
}

function assertSafeRemediationDirectory(dirPath: string, label: string): string {
  const raw = String(dirPath || '').trim();
  if (!raw || raw.includes('\0')) {
    throw new Error(`INVALID_${label}_PATH: Invalid directory path.`);
  }
  const resolved = path.resolve(raw);
  if (!fs.existsSync(resolved)) {
    throw new Error(`${label}_NOT_FOUND: Directory does not exist: ${resolved}`);
  }
  const lst = fs.lstatSync(resolved);
  if (lst.isSymbolicLink()) {
    throw new Error(`SYMLINK_REJECTED: Refusing symlinked ${label} directory: ${resolved}`);
  }
  if (!lst.isDirectory()) {
    throw new Error(`NOT_A_DIRECTORY: ${label} path is not a directory: ${resolved}`);
  }
  return resolved;
}

function isSafePathInsideRoot(
  rootDir: string,
  relPath: string
): { safe: boolean; absPath: string; reason?: string } {
  if (!relPath || relPath.includes('\0')) {
    return { safe: false, absPath: '', reason: 'Malformed or null-byte file path.' };
  }
  const normalizedRel = toPosixPath(relPath).replace(/^\/+/, '');
  if (!normalizedRel || normalizedRel.split('/').some(seg => seg === '..' || seg === '')) {
    return { safe: false, absPath: '', reason: `Path traversal segment rejected in "${relPath}".` };
  }
  if (isProtectedRepoRelativePath(normalizedRel)) {
    return { safe: false, absPath: '', reason: `Protected path rejected: "${normalizedRel}".` };
  }
  const absPath = path.resolve(rootDir, normalizedRel);
  const relFromRoot = path.relative(rootDir, absPath);
  if (!relFromRoot || relFromRoot.startsWith('..') || path.isAbsolute(relFromRoot)) {
    return { safe: false, absPath: '', reason: `Resolved path "${absPath}" escapes root "${rootDir}".` };
  }

  const repoRel = toPosixPath(path.relative(process.cwd(), absPath));
  if (!repoRel.startsWith('..') && !path.isAbsolute(repoRel) && isProtectedRepoRelativePath(repoRel)) {
    return { safe: false, absPath: '', reason: `Protected repository path rejected: "${repoRel}".` };
  }

  const segments = normalizedRel.split('/');
  let cursor = rootDir;
  for (const seg of segments) {
    cursor = path.join(cursor, seg);
    if (fs.existsSync(cursor)) {
      try {
        if (fs.lstatSync(cursor).isSymbolicLink()) {
          return {
            safe: false,
            absPath,
            reason: `Symlink component rejected at "${toPosixPath(path.relative(rootDir, cursor))}".`
          };
        }
      } catch {
        return { safe: false, absPath, reason: `Unable to stat path "${cursor}".` };
      }
    }
  }

  return { safe: true, absPath };
}

export function createUnifiedFileDiff(relPath: string, beforeContent: string, afterContent: string): string {
  if (beforeContent === afterContent) return '';
  const beforeLines = beforeContent === '' ? [] : beforeContent.replace(/\r\n/g, '\n').split('\n');
  const afterLines = afterContent === '' ? [] : afterContent.replace(/\r\n/g, '\n').split('\n');

  const n = beforeLines.length;
  const m = afterLines.length;

  if (n * m > 250000) {
    return [
      `--- a/${relPath}`,
      `+++ b/${relPath}`,
      `@@ -1,${n} +1,${m} @@`,
      ...beforeLines.slice(0, 20).map(l => `-${l}`),
      ...afterLines.slice(0, 20).map(l => `+${l}`)
    ].join('\n');
  }

  const dp: Uint32Array[] = Array.from({ length: n + 1 }, () => new Uint32Array(m + 1));
  for (let i = n - 1; i >= 0; i--) {
    for (let j = m - 1; j >= 0; j--) {
      if (beforeLines[i] === afterLines[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1;
      } else {
        dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1]);
      }
    }
  }

  type DiffOp = { kind: ' ' | '-' | '+'; line: string; oldLine: number; newLine: number };
  const ops: DiffOp[] = [];
  let i = 0;
  let j = 0;
  let oldNum = 1;
  let newNum = 1;

  while (i < n && j < m) {
    if (beforeLines[i] === afterLines[j]) {
      ops.push({ kind: ' ', line: beforeLines[i], oldLine: oldNum++, newLine: newNum++ });
      i++;
      j++;
    } else if (dp[i + 1][j] >= dp[i][j + 1]) {
      ops.push({ kind: '-', line: beforeLines[i], oldLine: oldNum++, newLine: newNum });
      i++;
    } else {
      ops.push({ kind: '+', line: afterLines[j], oldLine: oldNum, newLine: newNum++ });
      j++;
    }
  }
  while (i < n) {
    ops.push({ kind: '-', line: beforeLines[i++], oldLine: oldNum++, newLine: newNum });
  }
  while (j < m) {
    ops.push({ kind: '+', line: afterLines[j++], oldLine: oldNum, newLine: newNum++ });
  }

  const changedIndices: number[] = [];
  for (let idx = 0; idx < ops.length; idx++) {
    if (ops[idx].kind !== ' ') changedIndices.push(idx);
  }
  if (changedIndices.length === 0) return '';

  const context = 3;
  const hunks: Array<{ start: number; end: number }> = [];
  for (const idx of changedIndices) {
    const start = Math.max(0, idx - context);
    const end = Math.min(ops.length - 1, idx + context);
    if (hunks.length > 0 && start <= hunks[hunks.length - 1].end + 1) {
      hunks[hunks.length - 1].end = end;
    } else {
      hunks.push({ start, end });
    }
  }

  const headerPrefix = beforeLines.length === 0 ? '/dev/null' : `a/${relPath}`;
  const outLines = [`--- ${headerPrefix}`, `+++ b/${relPath}`];

  for (const h of hunks) {
    const slice = ops.slice(h.start, h.end + 1);
    const firstOld = slice[0].oldLine;
    const firstNew = slice[0].newLine;
    const oldCount = slice.filter(o => o.kind !== '+').length;
    const newCount = slice.filter(o => o.kind !== '-').length;
    const oldStart = oldCount === 0 ? Math.max(0, firstOld - 1) : firstOld;
    const newStart = newCount === 0 ? Math.max(0, firstNew - 1) : firstNew;
    outLines.push(`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`);
    for (const op of slice) {
      outLines.push(`${op.kind}${op.line}`);
    }
  }

  return outLines.join('\n');
}

function trimToWordBoundary(text: string, maxLen: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  const sliced = clean.slice(0, maxLen - 1);
  const lastSpace = sliced.lastIndexOf(' ');
  const base = lastSpace > 45 ? sliced.slice(0, lastSpace) : sliced;
  return `${base.replace(/[.,;:\s]+$/, '')}.`;
}

/**
 * Derives a title strictly from existing page <title> or substantive <h1> content.
 * Returns null instead of fabricating generic filler ("Home Page", "Website Page", etc.).
 */
function deriveGenuinePageTitle(html: string): string | null {
  const titleMatch = html.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const existing = titleMatch ? stripTagsAndCollapse(titleMatch[1]) : '';
  if (existing) return existing;

  const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const h1Text = h1Match ? stripTagsAndCollapse(h1Match[1]) : '';
  if (h1Text.length >= 10) {
    return h1Text.slice(0, 65);
  }
  return null;
}

/**
 * Derives a meta description (>= 50 chars) strictly from genuine page content
 * (<title>, <h1>, and substantive <p> paragraphs). Never emits generic filler text.
 */
function deriveGenuinePageDescription(html: string, titleText: string | null): string | null {
  const pMatches = [...html.matchAll(/<p[^>]*>([\s\S]*?)<\/p>/gi)]
    .map(m => stripTagsAndCollapse(m[1]))
    .filter(t => t.length >= 20);
  const h1Match = html.match(/<h1[^>]*>([\s\S]*?)<\/h1>/i);
  const h1Text = h1Match ? stripTagsAndCollapse(h1Match[1]) : '';

  const parts: string[] = [];
  const seenLower = new Set<string>();
  const pushUnique = (text: string) => {
    const clean = text.trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seenLower.has(key)) return;
    seenLower.add(key);
    parts.push(clean);
  };

  if (titleText) pushUnique(titleText);
  if (h1Text) pushUnique(h1Text);
  for (const para of pMatches) {
    pushUnique(para);
    if (parts.join(' — ').length >= 110) break;
  }

  const combined = parts.join(' — ').replace(/\s+/g, ' ').trim();
  if (combined.length < 50) {
    return null;
  }
  return trimToWordBoundary(combined, 156);
}

function removeNoindexFromHtml(html: string): { updatedHtml: string; changed: boolean } {
  let changed = false;
  const metaTagRegex = /<meta\b[^>]*\bname=["']robots["'][^>]*>/gi;
  const updatedHtml = html.replace(metaTagRegex, tag => {
    const contentMatch = tag.match(/\bcontent=["']([^"']*)["']/i);
    if (!contentMatch || !/\bnoindex\b/i.test(contentMatch[1])) {
      return tag;
    }
    changed = true;
    const tokens = contentMatch[1]
      .split(',')
      .map(t => t.trim())
      .filter(Boolean)
      .map(t => {
        if (/^noindex$/i.test(t)) return 'index';
        if (/^nofollow$/i.test(t)) return 'follow';
        return t;
      });
    const deduped = Array.from(new Set(tokens.map(t => t.toLowerCase())));
    if (deduped.length === 0) deduped.push('index', 'follow');
    return tag.replace(contentMatch[0], `content="${deduped.join(', ')}"`);
  });
  return { updatedHtml, changed };
}

function removeDisallowAllFromRobots(robotsContent: string, effectiveOrigin: string): string {
  const eol = robotsContent.includes('\r\n') ? '\r\n' : '\n';
  const lines = robotsContent.split(/\r?\n/);
  const updatedLines = lines.map(line => {
    const trimmed = line.trim();
    if (/^Disallow:\s*\/(?:\s*#.*)?$/i.test(trimmed)) {
      const commentIdx = line.indexOf('#');
      const comment = commentIdx !== -1 ? ` ${line.slice(commentIdx).trim()}` : '';
      return `Allow: /${comment}`;
    }
    return line;
  });

  const hasSitemap = updatedLines.some(l => /^\s*Sitemap:/i.test(l));
  if (!hasSitemap) {
    if (updatedLines.length > 0 && updatedLines[updatedLines.length - 1].trim() !== '') {
      updatedLines.push('');
    }
    updatedLines.push(`Sitemap: ${effectiveOrigin}/sitemap.xml`);
  }
  return updatedLines.join(eol).replace(/\n*$/, eol);
}

function buildSitemapXmlContent(routes: string[], effectiveOrigin: string): string {
  const sorted = Array.from(new Set(routes)).sort((a, b) => {
    if (a === '/') return -1;
    if (b === '/') return 1;
    return a.localeCompare(b);
  });
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">'
  ];
  for (const route of sorted) {
    const cleanRoute = route.startsWith('/') ? route : `/${route}`;
    const fullUrl = `${effectiveOrigin}${cleanRoute}`;
    lines.push('  <url>');
    lines.push(`    <loc>${escapeRemediationXml(fullUrl)}</loc>`);
    lines.push('  </url>');
  }
  lines.push('</urlset>', '');
  return lines.join('\n');
}

function injectOrUpdateHeadTags(
  html: string,
  opts: {
    route: string;
    effectiveOrigin: string;
    fixTitle: boolean;
    fixDescription: boolean;
    fixCanonical: boolean;
    replaceCanonical: boolean;
    fixOgTitle: boolean;
    fixOgDescription: boolean;
  }
): {
  updatedHtml: string;
  injectedSnippets: string[];
  missingContentFields: string[];
  unsupportedMarkup: boolean;
} {
  const eol = html.includes('\r\n') ? '\r\n' : '\n';
  let workingHtml = html;
  const injectedSnippets: string[] = [];
  const missingContentFields: string[] = [];

  const titleText = deriveGenuinePageTitle(workingHtml);
  const existingDescMatch =
    workingHtml.match(/<meta[^>]*\bname=["']description["'][^>]*\bcontent=["']([^"']*)["'][^>]*>/i) ||
    workingHtml.match(/<meta[^>]*\bcontent=["']([^"']*)["'][^>]*\bname=["']description["'][^>]*>/i);
  const existingDesc = existingDescMatch ? existingDescMatch[1].trim() : '';
  const descriptionText = existingDesc || deriveGenuinePageDescription(workingHtml, titleText);

  const canonicalHref = `${opts.effectiveOrigin}${opts.route.startsWith('/') ? opts.route : `/${opts.route}`}`;

  if (opts.replaceCanonical && /<link[^>]*\brel=["']canonical["'][^>]*>/i.test(workingHtml)) {
    workingHtml = workingHtml.replace(
      /<link\b([^>]*\brel=["']canonical["'][^>]*)>/gi,
      (full, attrs) => {
        if (/\bhref=["'][^"']*["']/i.test(attrs)) {
          return `<link${attrs.replace(/\bhref=["'][^"']*["']/i, `href="${escapeRemediationHtmlAttr(canonicalHref)}"`)}>`;
        }
        return full;
      }
    );
  }

  const headCloseMatch = workingHtml.match(/([ \t]*)<\/head>/i);
  if (!headCloseMatch && (opts.fixTitle || opts.fixDescription || opts.fixCanonical || opts.fixOgTitle || opts.fixOgDescription)) {
    return { updatedHtml: workingHtml, injectedSnippets: [], missingContentFields: [], unsupportedMarkup: true };
  }

  const indent = headCloseMatch ? `${headCloseMatch[1]}  ` : '  ';
  const tagsToAdd: string[] = [];

  if (opts.fixTitle && !/<title\b[^>]*>[\s\S]*?<\/title>/i.test(workingHtml)) {
    if (titleText) {
      const tag = `<title>${escapeRemediationHtmlAttr(titleText)}</title>`;
      tagsToAdd.push(`${indent}${tag}`);
      injectedSnippets.push(tag);
    } else {
      missingContentFields.push('title');
    }
  }
  if (opts.fixDescription && !existingDesc) {
    if (descriptionText) {
      const tag = `<meta name="description" content="${escapeRemediationHtmlAttr(descriptionText)}">`;
      tagsToAdd.push(`${indent}${tag}`);
      injectedSnippets.push(tag);
    } else {
      missingContentFields.push('meta[name="description"]');
    }
  }
  if (opts.fixCanonical && !/<link[^>]*\brel=["']canonical["'][^>]*>/i.test(workingHtml)) {
    const tag = `<link rel="canonical" href="${escapeRemediationHtmlAttr(canonicalHref)}">`;
    tagsToAdd.push(`${indent}${tag}`);
    injectedSnippets.push(tag);
  }
  if (opts.fixOgTitle && !/<meta[^>]*\bproperty=["']og:title["'][^>]*>/i.test(workingHtml)) {
    if (titleText) {
      const tag = `<meta property="og:title" content="${escapeRemediationHtmlAttr(titleText)}">`;
      tagsToAdd.push(`${indent}${tag}`);
      injectedSnippets.push(tag);
    } else {
      missingContentFields.push('og:title');
    }
  }
  if (opts.fixOgDescription && !/<meta[^>]*\bproperty=["']og:description["'][^>]*>/i.test(workingHtml)) {
    if (descriptionText) {
      const tag = `<meta property="og:description" content="${escapeRemediationHtmlAttr(descriptionText)}">`;
      tagsToAdd.push(`${indent}${tag}`);
      injectedSnippets.push(tag);
    } else {
      missingContentFields.push('og:description');
    }
  }

  if (tagsToAdd.length > 0 && headCloseMatch && headCloseMatch.index !== undefined) {
    const insertIdx = headCloseMatch.index;
    const block = tagsToAdd.join(eol) + eol;
    workingHtml = workingHtml.slice(0, insertIdx) + block + workingHtml.slice(insertIdx);
  }

  return {
    updatedHtml: workingHtml,
    injectedSnippets,
    missingContentFields: Array.from(new Set(missingContentFields)),
    unsupportedMarkup: false
  };
}

function resolveArtifactTargetInSource(
  sourceDir: string,
  buildDir: string,
  artifactName: 'robots.txt' | 'sitemap.xml'
): { relPath: string; exists: boolean } {
  if (sourceDir === buildDir) {
    return {
      relPath: artifactName,
      exists: fs.existsSync(path.join(sourceDir, artifactName))
    };
  }
  const direct = path.join(sourceDir, artifactName);
  const publicDir = path.join(sourceDir, 'public');
  const publicArtifact = path.join(publicDir, artifactName);
  if (fs.existsSync(direct)) {
    return { relPath: artifactName, exists: true };
  }
  if (fs.existsSync(publicDir) && fs.lstatSync(publicDir).isDirectory()) {
    return { relPath: `public/${artifactName}`, exists: fs.existsSync(publicArtifact) };
  }
  return { relPath: artifactName, exists: false };
}

function resolveHtmlTargetInSource(
  sourceDir: string,
  buildDir: string,
  buildRelPath: string
): { relPath: string; found: boolean } {
  if (sourceDir === buildDir) {
    return {
      relPath: buildRelPath,
      found: fs.existsSync(path.join(sourceDir, buildRelPath))
    };
  }
  const directCandidate = path.join(sourceDir, buildRelPath);
  if (fs.existsSync(directCandidate)) {
    return { relPath: buildRelPath, found: true };
  }
  const publicCandidate = path.join(sourceDir, 'public', buildRelPath);
  if (fs.existsSync(publicCandidate)) {
    return { relPath: `public/${buildRelPath}`, found: true };
  }
  return { relPath: buildRelPath, found: false };
}

function copyDirectorySafely(srcDir: string, dstDir: string): void {
  fs.mkdirSync(dstDir, { recursive: true });
  const entries = fs.readdirSync(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === 'node_modules' || entry.name === '.git') continue;
    const srcPath = path.join(srcDir, entry.name);
    const dstPath = path.join(dstDir, entry.name);
    const lst = fs.lstatSync(srcPath);
    if (lst.isSymbolicLink()) continue;
    if (lst.isDirectory()) {
      copyDirectorySafely(srcPath, dstPath);
    } else if (lst.isFile()) {
      fs.copyFileSync(srcPath, dstPath);
    }
  }
}

function computeRepoRelativeManifestPath(absPath: string, sourceDir: string): string {
  const cwd = process.cwd();
  const relToCwd = toPosixPath(path.relative(cwd, absPath));
  if (relToCwd && !relToCwd.startsWith('..') && !path.isAbsolute(relToCwd)) {
    return relToCwd;
  }
  const relToSrc = toPosixPath(path.relative(sourceDir, absPath));
  return relToSrc;
}

export async function planAndApplyBuildFixes(options: BuildFixOptions): Promise<BuildRemediationResult> {
  const resolvedBuildDir = assertSafeRemediationDirectory(options.buildDir, 'BUILD_DIRECTORY');
  const resolvedSourceDir = options.sourceDir
    ? assertSafeRemediationDirectory(options.sourceDir, 'SOURCE_DIRECTORY')
    : resolvedBuildDir;
  const isSeparateSource = resolvedSourceDir !== resolvedBuildDir;

  const baseUrl = normalizeOriginBaseUrl(options.baseUrl ?? options.config?.baseUrl);
  const effectiveOrigin = baseUrl || 'https://predeploy.local';
  const writeMode = Boolean(options.write);
  const fixCriticalIndexing = Boolean(options.fixCriticalIndexing);
  const rebuildCmd = String(options.rebuildCmd || '').trim() || null;
  const maxPages = options.maxPages ?? options.config?.maxPages;
  const ignoreRoutes = options.ignoreRoutes ?? options.config?.ignoreRoutes ?? [];
  const ignoreRules = options.ignoreRules ?? options.config?.ignoreRules ?? [];
  const ignoreRuleRoutes = options.ignoreRuleRoutes ?? options.config?.ignoreRuleRoutes;

  const scanOpts: DirectoryScanOptions = {
    maxPages,
    baseUrl: baseUrl || undefined,
    ignoreRoutes,
    ignoreRules,
    ignoreRuleRoutes
  };

  const beforeReport = await scanBuildDirectory(resolvedBuildDir, scanOpts);
  const activeRuleIdsByFile = new Map<string, Set<string>>();
  for (const finding of beforeReport.findings) {
    if (!activeRuleIdsByFile.has(finding.filePath)) {
      activeRuleIdsByFile.set(finding.filePath, new Set());
    }
    activeRuleIdsByFile.get(finding.filePath)!.add(finding.ruleId);
  }

  const appliedFixes: AppliedBuildFix[] = [];
  const manualSuggestions: ManualPatchSuggestion[] = [];
  const pendingWrites = new Map<
    string,
    { targetRelPath: string; buildRelPath: string; before: string; after: string; ruleIds: string[] }
  >();
  const noindexClearedRoutes = new Set<string>();

  // 1. Per-page HTML metadata & indexing fixes
  for (const page of beforeReport.pages) {
    const fileRules = activeRuleIdsByFile.get(page.filePath);
    if (!fileRules || fileRules.size === 0) continue;

    const needsTitle = fileRules.has('DIR_TITLE_MISSING');
    const needsDesc = fileRules.has('DIR_META_DESCRIPTION_MISSING');
    const needsCanonical = fileRules.has('DIR_CANONICAL_MISSING');
    const needsCanonicalFix =
      fileRules.has('DIR_CANONICAL_ORIGIN_MISMATCH') || fileRules.has('DIR_CANONICAL_INVALID_URL');
    const needsOgComplete = fileRules.has('DIR_OPENGRAPH_INCOMPLETE');
    const needsOgTitle = needsOgComplete && !page.ogTitle;
    const needsOgDesc = needsOgComplete && !page.ogDescription;
    const needsOgImage = needsOgComplete && !page.ogImage;
    const hasNoindex = fileRules.has('DIR_META_NOINDEX');

    const wantsAnyHtmlFix =
      needsTitle || needsDesc || needsCanonical || needsCanonicalFix || needsOgTitle || needsOgDesc || hasNoindex;
    if (!wantsAnyHtmlFix && !needsOgImage) continue;

    const buildSafe = isSafePathInsideRoot(resolvedBuildDir, page.filePath);
    if (!buildSafe.safe) {
      manualSuggestions.push({
        ruleId: Array.from(fileRules)[0],
        filePath: page.filePath,
        route: page.route,
        reason: 'UNSAFE_PATH',
        status: 'MANUAL_PATCH_SUGGESTED',
        title: `Unsafe path skipped (${buildSafe.reason})`,
        snippet: page.filePath
      });
      continue;
    }

    const originalBuildHtml = fs.readFileSync(buildSafe.absPath, 'utf8');
    const sourceTarget = resolveHtmlTargetInSource(resolvedSourceDir, resolvedBuildDir, page.filePath);

    if (!sourceTarget.found) {
      const dryInject = injectOrUpdateHeadTags(originalBuildHtml, {
        route: page.route,
        effectiveOrigin,
        fixTitle: needsTitle,
        fixDescription: needsDesc,
        fixCanonical: needsCanonical,
        replaceCanonical: needsCanonicalFix,
        fixOgTitle: needsOgTitle,
        fixOgDescription: needsOgDesc
      });
      if (dryInject.injectedSnippets.length > 0) {
        manualSuggestions.push({
          ruleId: Array.from(fileRules)[0],
          filePath: page.filePath,
          route: page.route,
          reason: 'FRAMEWORK_GENERATED_ROUTE',
          status: 'MANUAL_PATCH_SUGGESTED',
          title: `Framework-generated route "${page.route}" has no static file in ${toPosixPath(path.relative(process.cwd(), resolvedSourceDir) || '.')}`,
          snippet: dryInject.injectedSnippets.join('\n')
        });
      } else if (dryInject.missingContentFields.length > 0) {
        manualSuggestions.push({
          ruleId: Array.from(fileRules)[0],
          filePath: page.filePath,
          route: page.route,
          reason: 'CONTENT_REQUIRED',
          status: 'MANUAL_PATCH_SUGGESTED',
          title: `Insufficient real page content to derive ${dryInject.missingContentFields.join(', ')} for "${page.route}"`,
          snippet: `<!-- Add real author-written ${dryInject.missingContentFields.join(', ')} metadata for ${page.route} -->`
        });
      }
      if (needsOgImage) {
        manualSuggestions.push({
          ruleId: 'DIR_OPENGRAPH_INCOMPLETE',
          filePath: page.filePath,
          route: page.route,
          reason: 'ASSET_REQUIRED',
          status: 'MANUAL_PATCH_SUGGESTED',
          title: `Add verified https:// og:image asset for "${page.route}"`,
          snippet: `<meta property="og:image" content="${escapeRemediationHtmlAttr(`${effectiveOrigin}/og-image.png`)}">`
        });
      }
      continue;
    }

    const sourceSafe = isSafePathInsideRoot(resolvedSourceDir, sourceTarget.relPath);
    if (!sourceSafe.safe) {
      manualSuggestions.push({
        ruleId: Array.from(fileRules)[0],
        filePath: sourceTarget.relPath,
        route: page.route,
        reason: 'UNSAFE_PATH',
        status: 'MANUAL_PATCH_SUGGESTED',
        title: `Unsafe source path skipped (${sourceSafe.reason})`,
        snippet: sourceTarget.relPath
      });
      continue;
    }

    const originalSourceHtml = fs.readFileSync(sourceSafe.absPath, 'utf8');
    let nextHtml = originalSourceHtml;
    const patchedRules: string[] = [];

    if (hasNoindex) {
      const noindexAttempt = removeNoindexFromHtml(nextHtml);
      if (noindexAttempt.changed) {
        if (fixCriticalIndexing) {
          nextHtml = noindexAttempt.updatedHtml;
          patchedRules.push('DIR_META_NOINDEX');
          noindexClearedRoutes.add(page.route);
        } else {
          const proposalDiff = createUnifiedFileDiff(
            sourceTarget.relPath,
            originalSourceHtml,
            noindexAttempt.updatedHtml
          );
          manualSuggestions.push({
            ruleId: 'DIR_META_NOINDEX',
            filePath: sourceTarget.relPath,
            route: page.route,
            reason: 'REQUIRES_EXPLICIT_INDEXING_FLAG',
            status: 'MANUAL_PATCH_SUGGESTED',
            title: `Remove noindex meta directive on "${page.route}" (requires --fix-critical-indexing)`,
            snippet: '<meta name="robots" content="index, follow">',
            proposedDiff: proposalDiff,
            requiresFlag: '--fix-critical-indexing'
          });
        }
      }
    }

    const headRes = injectOrUpdateHeadTags(nextHtml, {
      route: page.route,
      effectiveOrigin,
      fixTitle: needsTitle,
      fixDescription: needsDesc,
      fixCanonical: needsCanonical,
      replaceCanonical: needsCanonicalFix,
      fixOgTitle: needsOgTitle,
      fixOgDescription: needsOgDesc
    });

    if (headRes.unsupportedMarkup) {
      manualSuggestions.push({
        ruleId: Array.from(fileRules)[0],
        filePath: sourceTarget.relPath,
        route: page.route,
        reason: 'UNSUPPORTED_MARKUP',
        status: 'MANUAL_PATCH_SUGGESTED',
        title: `Missing </head> tag in ${sourceTarget.relPath}; paste metadata manually`,
        snippet: `<link rel="canonical" href="${escapeRemediationHtmlAttr(`${effectiveOrigin}${page.route}`)}">`
      });
    } else {
      if (headRes.updatedHtml !== nextHtml) {
        nextHtml = headRes.updatedHtml;
        if (needsTitle && !headRes.missingContentFields.includes('title')) patchedRules.push('DIR_TITLE_MISSING');
        if (needsDesc && !headRes.missingContentFields.includes('meta[name="description"]')) {
          patchedRules.push('DIR_META_DESCRIPTION_MISSING');
        }
        if (needsCanonical) patchedRules.push('DIR_CANONICAL_MISSING');
        if (needsCanonicalFix) patchedRules.push('DIR_CANONICAL_ORIGIN_MISMATCH');
        if (
          (needsOgTitle || needsOgDesc) &&
          !needsOgImage &&
          !headRes.missingContentFields.includes('og:title') &&
          !headRes.missingContentFields.includes('og:description')
        ) {
          patchedRules.push('DIR_OPENGRAPH_INCOMPLETE');
        }
      }

      if (headRes.missingContentFields.length > 0) {
        const missingRule = headRes.missingContentFields.includes('title')
          ? 'DIR_TITLE_MISSING'
          : headRes.missingContentFields.includes('meta[name="description"]')
            ? 'DIR_META_DESCRIPTION_MISSING'
            : 'DIR_OPENGRAPH_INCOMPLETE';
        manualSuggestions.push({
          ruleId: missingRule,
          filePath: sourceTarget.relPath,
          route: page.route,
          reason: 'CONTENT_REQUIRED',
          status: 'MANUAL_PATCH_SUGGESTED',
          title: `Insufficient real page content in ${sourceTarget.relPath} to derive ${headRes.missingContentFields.join(', ')} (at least 50 chars of genuine copy or an explicit <h1> required)`,
          snippet: `<meta name="description" content="Write an accurate 50-160 character summary for ${escapeRemediationHtmlAttr(page.route)}.">`
        });
      }
    }

    if (needsOgImage) {
      manualSuggestions.push({
        ruleId: 'DIR_OPENGRAPH_INCOMPLETE',
        filePath: sourceTarget.relPath,
        route: page.route,
        reason: 'ASSET_REQUIRED',
        status: 'MANUAL_PATCH_SUGGESTED',
        title: `Specify a real https:// og:image asset in ${sourceTarget.relPath}`,
        snippet: `<meta property="og:image" content="${escapeRemediationHtmlAttr(`${effectiveOrigin}/og-image.png`)}">`
      });
    }

    if (nextHtml !== originalSourceHtml) {
      const diff = createUnifiedFileDiff(sourceTarget.relPath, originalSourceHtml, nextHtml);
      pendingWrites.set(sourceSafe.absPath, {
        targetRelPath: sourceTarget.relPath,
        buildRelPath: page.filePath,
        before: originalSourceHtml,
        after: nextHtml,
        ruleIds: patchedRules.length > 0 ? patchedRules : [Array.from(fileRules)[0]]
      });
      appliedFixes.push({
        ruleId: patchedRules.join(', ') || Array.from(fileRules)[0],
        filePath: sourceTarget.relPath,
        targetFilePath: sourceSafe.absPath,
        route: page.route,
        action: writeMode ? 'UPDATED' : 'PLANNED_DRY_RUN',
        description: `Injected/updated durable <head> tags (${patchedRules.join(', ') || 'metadata'}) in ${sourceTarget.relPath}.`,
        unifiedDiff: diff
      });
    }
  }

  // 2. robots.txt repair / creation
  const robotsRules = activeRuleIdsByFile.get('robots.txt');
  if (robotsRules && (robotsRules.has('DIR_ROBOTS_MISSING') || robotsRules.has('DIR_ROBOTS_DISALLOW_ALL'))) {
    const robotsTarget = resolveArtifactTargetInSource(resolvedSourceDir, resolvedBuildDir, 'robots.txt');
    const safeRobots = isSafePathInsideRoot(resolvedSourceDir, robotsTarget.relPath);
    if (!safeRobots.safe) {
      manualSuggestions.push({
        ruleId: Array.from(robotsRules)[0],
        filePath: robotsTarget.relPath,
        route: '/robots.txt',
        reason: 'UNSAFE_PATH',
        status: 'MANUAL_PATCH_SUGGESTED',
        title: `Unsafe robots.txt path rejected (${safeRobots.reason})`,
        snippet: robotsTarget.relPath
      });
    } else if (robotsRules.has('DIR_ROBOTS_MISSING') && !robotsTarget.exists) {
      const generatedRobots = `User-agent: *\nAllow: /\n\nSitemap: ${effectiveOrigin}/sitemap.xml\n`;
      const diff = createUnifiedFileDiff(robotsTarget.relPath, '', generatedRobots);
      pendingWrites.set(safeRobots.absPath, {
        targetRelPath: robotsTarget.relPath,
        buildRelPath: 'robots.txt',
        before: '',
        after: generatedRobots,
        ruleIds: ['DIR_ROBOTS_MISSING']
      });
      appliedFixes.push({
        ruleId: 'DIR_ROBOTS_MISSING',
        filePath: robotsTarget.relPath,
        targetFilePath: safeRobots.absPath,
        route: '/robots.txt',
        action: writeMode ? 'CREATED' : 'PLANNED_DRY_RUN',
        description: `Created ${robotsTarget.relPath} allowing search crawlers and linking ${effectiveOrigin}/sitemap.xml.`,
        unifiedDiff: diff
      });
    } else if (robotsRules.has('DIR_ROBOTS_DISALLOW_ALL')) {
      const buildRobotsPath = path.join(resolvedBuildDir, 'robots.txt');
      const sourceRobotsBefore = fs.existsSync(safeRobots.absPath)
        ? fs.readFileSync(safeRobots.absPath, 'utf8')
        : fs.existsSync(buildRobotsPath)
          ? fs.readFileSync(buildRobotsPath, 'utf8')
          : '';
      const parsedRobots = parseLocalRobotsTxt(sourceRobotsBefore);
      if (parsedRobots.disallowsAll) {
        const nextRobots = removeDisallowAllFromRobots(sourceRobotsBefore, effectiveOrigin);
        const diff = createUnifiedFileDiff(robotsTarget.relPath, sourceRobotsBefore, nextRobots);
        if (fixCriticalIndexing) {
          pendingWrites.set(safeRobots.absPath, {
            targetRelPath: robotsTarget.relPath,
            buildRelPath: 'robots.txt',
            before: sourceRobotsBefore,
            after: nextRobots,
            ruleIds: ['DIR_ROBOTS_DISALLOW_ALL']
          });
          appliedFixes.push({
            ruleId: 'DIR_ROBOTS_DISALLOW_ALL',
            filePath: robotsTarget.relPath,
            targetFilePath: safeRobots.absPath,
            route: '/robots.txt',
            action: writeMode ? 'UPDATED' : 'PLANNED_DRY_RUN',
            description: `Replaced global "Disallow: /" with "Allow: /" in ${robotsTarget.relPath}.`,
            unifiedDiff: diff
          });
        } else {
          manualSuggestions.push({
            ruleId: 'DIR_ROBOTS_DISALLOW_ALL',
            filePath: robotsTarget.relPath,
            route: '/robots.txt',
            reason: 'REQUIRES_EXPLICIT_INDEXING_FLAG',
            status: 'MANUAL_PATCH_SUGGESTED',
            title: `Remove global "Disallow: /" in ${robotsTarget.relPath} (requires --fix-critical-indexing)`,
            snippet: nextRobots.trim(),
            proposedDiff: diff,
            requiresFlag: '--fix-critical-indexing'
          });
        }
      }
    }
  }

  // 3. sitemap.xml creation / synchronization for all non-ignored indexable routes
  const hasSitemapFinding = beforeReport.findings.some(
    f =>
      f.ruleId === 'DIR_SITEMAP_MISSING' ||
      f.ruleId === 'DIR_SITEMAP_INVALID_XML' ||
      f.ruleId === 'DIR_SITEMAP_ROUTE_MISSING' ||
      f.ruleId === 'DIR_SITEMAP_ORIGIN_MISMATCH'
  );

  if (hasSitemapFinding) {
    const sitemapTarget = resolveArtifactTargetInSource(resolvedSourceDir, resolvedBuildDir, 'sitemap.xml');
    const safeSitemap = isSafePathInsideRoot(resolvedSourceDir, sitemapTarget.relPath);
    if (!safeSitemap.safe) {
      manualSuggestions.push({
        ruleId: 'DIR_SITEMAP_MISSING',
        filePath: sitemapTarget.relPath,
        route: '/sitemap.xml',
        reason: 'UNSAFE_PATH',
        status: 'MANUAL_PATCH_SUGGESTED',
        title: `Unsafe sitemap.xml path rejected (${safeSitemap.reason})`,
        snippet: sitemapTarget.relPath
      });
    } else {
      const beforeSitemap = fs.existsSync(safeSitemap.absPath)
        ? fs.readFileSync(safeSitemap.absPath, 'utf8')
        : '';

      const indexableRoutes: string[] = [];
      for (const page of beforeReport.pages) {
        if (page.ignored || isErrorTemplateRoute(page.route)) continue;
        if (page.hasNoindex && !noindexClearedRoutes.has(page.route)) continue;
        indexableRoutes.push(page.route);
      }

      if (beforeSitemap) {
        const parsedExisting = validateLocalSitemapXml(beforeSitemap);
        if (parsedExisting.valid) {
          const excludedKeys = new Set(
            beforeReport.pages
              .filter(p => p.ignored || isErrorTemplateRoute(p.route) || (p.hasNoindex && !noindexClearedRoutes.has(p.route)))
              .map(p => normalizeRouteKeyForSitemap(p.route))
          );
          for (const loc of parsedExisting.locs) {
            try {
              const u = new URL(loc);
              if (u.origin === effectiveOrigin) {
                const key = normalizeRouteKeyForSitemap(u.pathname);
                if (!excludedKeys.has(key)) {
                  indexableRoutes.push(u.pathname || '/');
                }
              }
            } catch {}
          }
        }
      }

      if (indexableRoutes.length > 0) {
        const nextSitemap = buildSitemapXmlContent(indexableRoutes, effectiveOrigin);
        if (nextSitemap !== beforeSitemap) {
          const triggeredSitemapRules = Array.from(
            new Set(
              beforeReport.findings
                .filter(f => f.ruleId.startsWith('DIR_SITEMAP_'))
                .map(f => f.ruleId)
            )
          );
          const diff = createUnifiedFileDiff(sitemapTarget.relPath, beforeSitemap, nextSitemap);
          pendingWrites.set(safeSitemap.absPath, {
            targetRelPath: sitemapTarget.relPath,
            buildRelPath: 'sitemap.xml',
            before: beforeSitemap,
            after: nextSitemap,
            ruleIds: triggeredSitemapRules
          });
          appliedFixes.push({
            ruleId: triggeredSitemapRules.join(', '),
            filePath: sitemapTarget.relPath,
            targetFilePath: safeSitemap.absPath,
            route: '/sitemap.xml',
            action: writeMode ? (beforeSitemap ? 'UPDATED' : 'CREATED') : 'PLANNED_DRY_RUN',
            description: `${beforeSitemap ? 'Updated' : 'Created'} valid <urlset> in ${sitemapTarget.relPath} covering ${Array.from(new Set(indexableRoutes)).length} indexable route(s) under ${effectiveOrigin}.`,
            unifiedDiff: diff
          });
        }
      }
    }
  }

  // 4. Write deterministic patches (when --write), optionally rebuild, and verify honestly
  let wroteFiles = false;
  const modifiedFilesSet = new Set<string>();
  const touchedSourceRules = new Set<string>();

  if (writeMode && pendingWrites.size > 0) {
    for (const [absTarget, patch] of pendingWrites.entries()) {
      const recheckSafe = isSafePathInsideRoot(resolvedSourceDir, patch.targetRelPath);
      if (!recheckSafe.safe) {
        throw new Error(`UNSAFE_WRITE_BLOCKED: ${recheckSafe.reason}`);
      }
      fs.mkdirSync(path.dirname(absTarget), { recursive: true });
      fs.writeFileSync(absTarget, patch.after, 'utf8');
      wroteFiles = true;
      const manifestPath = computeRepoRelativeManifestPath(absTarget, resolvedSourceDir);
      if (!isProtectedRepoRelativePath(manifestPath)) {
        modifiedFilesSet.add(manifestPath);
      }
      for (const r of patch.ruleIds) touchedSourceRules.add(r);
    }
  }

  let rebuildExecuted = false;
  if (writeMode && wroteFiles && isSeparateSource && rebuildCmd) {
    try {
      execSync(rebuildCmd, {
        cwd: options.rebuildCwd ? path.resolve(options.rebuildCwd) : process.cwd(),
        encoding: 'utf8',
        stdio: 'pipe',
        timeout: 120000
      });
      rebuildExecuted = true;
    } catch (err: any) {
      const detail = (err?.stderr || err?.stdout || err?.message || String(err)).toString().trim();
      throw new Error(`REBUILD_COMMAND_FAILED (${rebuildCmd}): ${detail.slice(0, 400)}`);
    }
  }

  let afterReport: DirectoryScanReport;
  let verificationMode: BuildRemediationResult['verificationMode'];
  let verificationStatus: BuildRemediationResult['verificationStatus'];
  let verifiedResolvedRuleIds: string[] = [];
  let appliedToSourceRuleIds: string[] = [];

  if (!writeMode) {
    verificationMode = 'PROJECTED_DRY_RUN';
    verificationStatus = 'PROJECTED_DRY_RUN';
    const tmpVerifyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sitefix-dryrun-verify-'));
    try {
      copyDirectorySafely(resolvedBuildDir, tmpVerifyDir);
      for (const patch of pendingWrites.values()) {
        const dest = path.join(tmpVerifyDir, patch.buildRelPath);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, patch.after, 'utf8');
      }
      const scannedTmp = await scanBuildDirectory(tmpVerifyDir, scanOpts);
      afterReport = { ...scannedTmp, directory: resolvedBuildDir };
    } finally {
      try {
        fs.rmSync(tmpVerifyDir, { recursive: true, force: true });
      } catch {}
    }
    const beforeRuleIds = new Set(beforeReport.findings.map(f => f.ruleId));
    const afterRuleIds = new Set(afterReport.findings.map(f => f.ruleId));
    verifiedResolvedRuleIds = Array.from(beforeRuleIds).filter(r => !afterRuleIds.has(r)).sort();
    for (const fix of appliedFixes) {
      fix.verificationStatus = 'PLANNED_DRY_RUN';
    }
  } else if (!wroteFiles) {
    verificationMode = isSeparateSource ? 'UNREBUILT_BUILD_RESCAN' : 'DIRECT_DIRECTORY_RESCAN';
    verificationStatus = 'NO_CHANGES_APPLIED';
    afterReport = await scanBuildDirectory(resolvedBuildDir, scanOpts);
  } else if (!isSeparateSource || rebuildExecuted) {
    verificationMode = rebuildExecuted ? 'REBUILT_DIRECTORY_RESCAN' : 'DIRECT_DIRECTORY_RESCAN';
    verificationStatus = 'VERIFIED_IN_BUILD';
    afterReport = await scanBuildDirectory(resolvedBuildDir, scanOpts);
    const beforeRuleIds = new Set(beforeReport.findings.map(f => f.ruleId));
    const afterRuleIds = new Set(afterReport.findings.map(f => f.ruleId));
    verifiedResolvedRuleIds = Array.from(beforeRuleIds).filter(r => !afterRuleIds.has(r)).sort();
    for (const fix of appliedFixes) {
      fix.verificationStatus = 'VERIFIED_IN_BUILD';
    }
  } else {
    // sourceDir !== buildDir and no rebuild ran: honestly scan unmodified buildDir and report rebuild-required
    verificationMode = 'UNREBUILT_BUILD_RESCAN';
    verificationStatus = 'APPLIED_TO_SOURCE_REBUILD_REQUIRED';
    afterReport = await scanBuildDirectory(resolvedBuildDir, scanOpts);
    verifiedResolvedRuleIds = [];
    appliedToSourceRuleIds = Array.from(touchedSourceRules).sort();
    for (const fix of appliedFixes) {
      fix.verificationStatus = 'APPLIED_TO_SOURCE_REBUILD_REQUIRED';
    }
  }

  const remainingRuleIds = Array.from(new Set(afterReport.findings.map(f => f.ruleId))).sort();
  const modifiedFiles = Array.from(modifiedFilesSet).sort();

  const combinedUnifiedDiff = appliedFixes
    .map(f => f.unifiedDiff)
    .filter(Boolean)
    .join('\n\n');

  return {
    remediationVersion: '1.0.0',
    mode: writeMode ? 'WRITE' : 'DRY_RUN',
    verificationStatus,
    verificationMode,
    buildDir: resolvedBuildDir,
    sourceDir: resolvedSourceDir,
    baseUrl,
    fixCriticalIndexing,
    rebuildExecuted,
    rebuildCommand: rebuildCmd,
    wroteFiles,
    modifiedFiles,
    appliedFixes,
    manualSuggestions,
    beforeSummary: beforeReport.summary,
    afterSummary: afterReport.summary,
    verifiedResolvedRuleIds,
    appliedToSourceRuleIds,
    remainingRuleIds,
    beforeReport,
    afterReport,
    unifiedDiff: combinedUnifiedDiff
  };
}

export function formatBuildRemediationMarkdown(result: BuildRemediationResult): string {
  const esc = (v: string) => String(v || '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
  const actionVerb = result.mode === 'WRITE' ? 'Applied' : 'Planned (Dry-Run)';

  const lines: string[] = [
    `## SiteFix Launch Gate — Deterministic Auto-Fix (${result.mode})`,
    '',
    `- **Mode:** \`${result.mode}\` (\`${result.verificationStatus}\` via \`${result.verificationMode}\`)`,
    `- **Build Directory:** \`${result.buildDir}\``,
    `- **Durable Source Directory:** \`${result.sourceDir}\``,
    `- **Base URL:** ${result.baseUrl ? `\`${result.baseUrl}\`` : '_(relative / local)_'}`,
    `- **Fixes ${actionVerb}:** \`${result.appliedFixes.length}\` file(s) · **Manual Suggestions:** \`${result.manualSuggestions.length}\``,
    ''
  ];

  if (result.verificationStatus === 'APPLIED_TO_SOURCE_REBUILD_REQUIRED') {
    lines.push(
      '> **Rebuild Required (`APPLIED_TO_SOURCE_REBUILD_REQUIRED`):** Fixes were written to the durable source directory, but `buildDir` was not rebuilt yet (`--rebuild-cmd` not supplied). Re-run your build to clear defects inside `buildDir`.',
      ''
    );
  }

  lines.push(
    '### Before -> After Summary',
    '',
    '| Metric | Before | After |',
    '| --- | ---: | ---: |',
    `| **Gate Status** | **${result.beforeSummary.status}** | **${result.afterSummary.status}** |`,
    `| **CRITICAL** | \`${result.beforeSummary.criticalCount}\` | \`${result.afterSummary.criticalCount}\` |`,
    `| **WARNING** | \`${result.beforeSummary.warningCount}\` | \`${result.afterSummary.warningCount}\` |`,
    `| **Total Active Findings** | \`${result.beforeSummary.totalFindings}\` | \`${result.afterSummary.totalFindings}\` |`,
    `| **Suppressed** | \`${result.beforeSummary.suppressedCount}\` | \`${result.afterSummary.suppressedCount}\` |`,
    ''
  );

  if (result.verifiedResolvedRuleIds.length > 0) {
    lines.push(
      `- **Verified Resolved in Build (\`VERIFIED_IN_BUILD\`):** ${result.verifiedResolvedRuleIds.map(r => `\`${r}\``).join(', ')}`
    );
  }
  if (result.appliedToSourceRuleIds.length > 0) {
    lines.push(
      `- **Applied to Source (Rebuild Required):** ${result.appliedToSourceRuleIds.map(r => `\`${r}\``).join(', ')}`
    );
  }
  if (result.remainingRuleIds.length > 0) {
    lines.push(
      `- **Remaining in Build:** ${result.remainingRuleIds.map(r => `\`${r}\``).join(', ')}`
    );
  }
  lines.push('');

  if (result.appliedFixes.length > 0) {
    lines.push(
      '### File Patches',
      '',
      '| Action | Verification | File Path | Route | Rules | Summary |',
      '| --- | --- | --- | --- | --- | --- |'
    );
    for (const fix of result.appliedFixes) {
      lines.push(
        `| \`${fix.action}\` | \`${fix.verificationStatus || result.verificationStatus}\` | \`${esc(fix.filePath)}\` | \`${esc(fix.route)}\` | \`${esc(fix.ruleId)}\` | ${esc(fix.description)} |`
      );
    }
    lines.push('');
  }

  if (result.unifiedDiff) {
    lines.push('### Unified Diff Preview', '', '```diff', result.unifiedDiff, '```', '');
  }

  if (result.manualSuggestions.length > 0) {
    lines.push('### Manual Patch Suggestions (`MANUAL_PATCH_SUGGESTED`)', '');
    for (const s of result.manualSuggestions) {
      lines.push(`- **\`${s.ruleId}\` (${s.reason})** — \`${s.filePath}\` (\`${s.route}\`): ${s.title}`);
      lines.push('  ```html', `  ${s.snippet}`, '  ```');
      if (s.proposedDiff) {
        lines.push('  ```diff', s.proposedDiff, '  ```');
      }
    }
    lines.push('');
  }

  return lines.join('\n');
}

export function formatBuildRemediationText(result: BuildRemediationResult): string {
  const lines: string[] = [
    '',
    `SiteFix Launch Gate — Deterministic Auto-Fix (${result.mode})`,
    '='.repeat(78),
    `Build Directory:     ${result.buildDir}`,
    `Durable Target:      ${result.sourceDir}`,
    `Base URL:            ${result.baseUrl || '(none)'}`,
    `Verification Status: ${result.verificationStatus} (${result.verificationMode})`,
    `Before -> After:     Status ${result.beforeSummary.status} -> ${result.afterSummary.status} | Critical ${result.beforeSummary.criticalCount} -> ${result.afterSummary.criticalCount} | Warning ${result.beforeSummary.warningCount} -> ${result.afterSummary.warningCount} | Total ${result.beforeSummary.totalFindings} -> ${result.afterSummary.totalFindings}`,
    `Verified Fixed:      ${result.verifiedResolvedRuleIds.length > 0 ? result.verifiedResolvedRuleIds.join(', ') : '(none)'}`
  ];

  if (result.appliedToSourceRuleIds.length > 0) {
    lines.push(`Applied (Rebuild):   ${result.appliedToSourceRuleIds.join(', ')}`);
  }
  lines.push('-'.repeat(78));

  if (result.appliedFixes.length === 0) {
    lines.push('No automatic file changes planned or applied.');
  } else {
    for (const fix of result.appliedFixes) {
      lines.push(
        `[${fix.action} | ${fix.verificationStatus || result.verificationStatus}] ${fix.filePath} (${fix.route}) | ${fix.ruleId}`
      );
      lines.push(`  ${fix.description}`);
    }
  }

  if (result.unifiedDiff) {
    lines.push('', 'Unified Diff:', result.unifiedDiff);
  }

  if (result.manualSuggestions.length > 0) {
    lines.push('', 'Manual Patch Suggestions (MANUAL_PATCH_SUGGESTED):');
    for (const s of result.manualSuggestions) {
      lines.push(`[${s.status}] ${s.ruleId} | ${s.filePath} (${s.route}) [${s.reason}]`);
      lines.push(`  ${s.title}`);
      lines.push(`  Snippet: ${s.snippet.replace(/\r?\n/g, ' ')}`);
    }
  }

  lines.push('');
  return lines.join('\n');
}
