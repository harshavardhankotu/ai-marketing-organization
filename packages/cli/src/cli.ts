#!/usr/bin/env node
/**
 * sitefix-check — SiteFix Launch Gate Zero-Install Local CLI
 *
 * Runs deterministic pre-deployment website QA LOCALLY using @ai-marketing/sitefix-core
 * (zero Render cold-start latency, zero backend scan calls burned).
 * Uses the backend API ONLY when `--unlock <orderToken>` is passed to download a paid Fix-Pack.
 */

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  SiteAuditScanner,
  SiteAuditFixPackGenerator,
  SecureFetchError,
  getRecheckCheckId,
  scanBuildDirectory,
  formatDirectoryScanMarkdown,
  formatDirectoryScanText,
  planAndApplyBuildFixes,
  formatBuildRemediationMarkdown,
  formatBuildRemediationText,
  DEFAULT_DIRECTORY_MAX_PAGES,
  type AuditFinding,
  type SiteAuditResult,
  type FixPackDeliverable,
  type DirectoryScanReport,
  type BuildRemediationResult
} from '@ai-marketing/sitefix-core';

export const DEFAULT_SITEFIX_API_URL = 'https://ai-marketing-organization.onrender.com';

export interface CliAuditFinding {
  id: string;
  category: string;
  title: string;
  status: string;
  severity: string;
  location?: string;
  evidence?: string;
  recommendation?: string;
}

export interface CliAuditResult {
  auditId: string;
  url: string;
  scannedAt?: string;
  overallStatus: string;
  score: number;
  scoreExplanation?: string;
  findings: CliAuditFinding[];
  metrics?: {
    httpStatus?: number;
    responseTimeMs?: number;
    hasRobotsTxt?: boolean;
    hasSitemap?: boolean;
    jsonLdTypesFound?: string[];
  };
  preview?: {
    title?: string;
    metaDescription?: string;
    canonicalUrl?: string;
    ogTitle?: string;
    ogImage?: string;
    fixPackSnippetPreview?: string;
  };
}

export type SiteFixSource = 'cli' | 'action' | 'web' | 'mcp';

export function normalizeSource(raw: string | undefined | null, fallback: SiteFixSource = 'cli'): SiteFixSource {
  const clean = String(raw || '').trim().toLowerCase();
  if (clean === 'cli' || clean === 'action' || clean === 'web' || clean === 'mcp') {
    return clean;
  }
  return fallback;
}

export type CliOutputFormat = 'text' | 'json' | 'markdown';
export type CliFailOnLevel = 'critical' | 'warning' | 'none';

export function normalizeOutputFormat(
  raw: string | undefined | null,
  fallback: CliOutputFormat = 'text'
): CliOutputFormat {
  const clean = String(raw || '').trim().toLowerCase();
  if (clean === 'json') return 'json';
  if (clean === 'markdown' || clean === 'md') return 'markdown';
  if (clean === 'text') return 'text';
  return fallback;
}

export function normalizeFailOn(
  raw: string | undefined | null,
  fallback: CliFailOnLevel = 'none'
): CliFailOnLevel {
  const clean = String(raw || '').trim().toLowerCase();
  if (clean === 'critical') return 'critical';
  if (clean === 'warning' || clean === 'warn') return 'warning';
  if (clean === 'none') return 'none';
  return fallback;
}

export interface ParsedCliArgs {
  command: 'check' | 'fix';
  url: string | null;
  dir: string | null;
  sourceDir: string | null;
  baseUrl: string | null;
  maxPages: number | null;
  format: CliOutputFormat;
  failOn: CliFailOnLevel | null;
  configFile: string | null;
  ignoreRoutes: string[];
  ignoreRules: string[];
  write: boolean;
  fixCriticalIndexing: boolean;
  rebuildCmd: string | null;
  apiUrl: string;
  source: SiteFixSource;
  confirmAuthorized: boolean;
  failOnCritical: boolean;
  json: boolean;
  summaryFile: string | null;
  reportFile: string | null;
  unlockToken: string | null;
  outDir: string | null;
  htmlFile: string | null;
  help: boolean;
}

function splitCommaOrPush(target: string[], rawValue: string): void {
  for (const part of String(rawValue || '').split(',')) {
    const clean = part.trim();
    if (clean) target.push(clean);
  }
}

export interface SiteFixConfigFile {
  baseUrl?: string;
  maxPages?: number;
  failOn?: CliFailOnLevel;
  ignoreRoutes?: string[];
  ignoreRules?: string[];
  ignoreRuleRoutes?: Record<string, string[]>;
}

export function loadSiteFixConfig(
  configPath: string | null,
  dirPath: string | null,
  cwd: string = process.cwd()
): SiteFixConfigFile {
  const candidates: string[] = [];
  if (configPath) {
    candidates.push(path.resolve(cwd, configPath));
  } else {
    if (dirPath) candidates.push(path.join(path.resolve(cwd, dirPath), 'sitefix.config.json'));
    candidates.push(path.join(cwd, 'sitefix.config.json'));
  }

  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    let parsedJson: any;
    try {
      parsedJson = JSON.parse(fs.readFileSync(candidate, 'utf8'));
    } catch (err: any) {
      throw new Error(`INVALID_CONFIG_JSON (${candidate}): ${err?.message || String(err)}`);
    }
    if (!parsedJson || typeof parsedJson !== 'object') {
      throw new Error(`INVALID_CONFIG_OBJECT (${candidate}): Config must be a JSON object.`);
    }
    return {
      ...(typeof parsedJson.baseUrl === 'string' && parsedJson.baseUrl.trim() ? { baseUrl: parsedJson.baseUrl.trim() } : {}),
      ...(Number.isFinite(Number(parsedJson.maxPages)) && Number(parsedJson.maxPages) > 0
        ? { maxPages: Math.floor(Number(parsedJson.maxPages)) }
        : {}),
      ...(typeof parsedJson.failOn === 'string' && parsedJson.failOn.trim()
        ? { failOn: normalizeFailOn(parsedJson.failOn) }
        : {}),
      ...(Array.isArray(parsedJson.ignoreRoutes)
        ? { ignoreRoutes: parsedJson.ignoreRoutes.map((v: any) => String(v || '').trim()).filter(Boolean) }
        : {}),
      ...(Array.isArray(parsedJson.ignoreRules)
        ? { ignoreRules: parsedJson.ignoreRules.map((v: any) => String(v || '').trim()).filter(Boolean) }
        : {}),
      ...(parsedJson.ignoreRuleRoutes &&
      typeof parsedJson.ignoreRuleRoutes === 'object' &&
      !Array.isArray(parsedJson.ignoreRuleRoutes)
        ? {
            ignoreRuleRoutes: Object.fromEntries(
              Object.entries(parsedJson.ignoreRuleRoutes)
                .filter(([k, v]) => String(k || '').trim() && Array.isArray(v))
                .map(([k, v]) => [
                  String(k).trim(),
                  (v as any[]).map((r: any) => String(r || '').trim().toUpperCase()).filter(Boolean)
                ])
                .filter(([, rules]) => rules.length > 0)
            )
          }
        : {})
    };
  }

  if (configPath) {
    throw new Error(`CONFIG_FILE_NOT_FOUND: ${path.resolve(cwd, configPath)}`);
  }
  return {};
}

export function parseCliArgs(
  argv: string[],
  env: Record<string, string | undefined> = process.env
): ParsedCliArgs {
  let command: 'check' | 'fix' = 'check';
  let url: string | null = null;
  let dir: string | null = null;
  let sourceDir: string | null = null;
  let baseUrl: string | null = null;
  let maxPages: number | null = null;
  let format: CliOutputFormat = 'text';
  let failOn: CliFailOnLevel | null = null;
  let configFile: string | null = null;
  const ignoreRoutes: string[] = [];
  const ignoreRules: string[] = [];
  let write = false;
  let fixCriticalIndexing = false;
  let rebuildCmd: string | null = null;
  let apiUrl = (env.SITEFIX_API_URL || DEFAULT_SITEFIX_API_URL).replace(/\/+$/, '');
  let source: SiteFixSource = normalizeSource(env.SITEFIX_SOURCE, 'cli');
  let confirmAuthorized = String(env.SITEFIX_CONFIRM_AUTHORIZED || '').trim().toLowerCase() === 'true';
  let failOnCritical = false;
  let json = false;
  let summaryFile: string | null = null;
  let reportFile: string | null = null;
  let unlockToken: string | null = null;
  let outDir: string | null = null;
  let htmlFile: string | null = null;
  let help = false;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (i === 0 && arg === 'fix') {
      command = 'fix';
    } else if (arg === '--fix') {
      command = 'fix';
    } else if (arg === '--write') {
      write = true;
    } else if (arg === '--dry-run') {
      write = false;
    } else if (arg === '--fix-critical-indexing') {
      fixCriticalIndexing = true;
    } else if (arg === '--help' || arg === '-h') {
      help = true;
    } else if (arg === '--confirm-authorized') {
      confirmAuthorized = true;
    } else if (arg.startsWith('--confirm-authorized=')) {
      confirmAuthorized = arg.slice('--confirm-authorized='.length).trim().toLowerCase() === 'true';
    } else if (arg === '--fail-on-critical') {
      failOnCritical = true;
      if (!failOn) failOn = 'critical';
    } else if (arg === '--fail-on' && argv[i + 1]) {
      failOn = normalizeFailOn(argv[++i]);
      if (failOn === 'critical') failOnCritical = true;
    } else if (arg.startsWith('--fail-on=')) {
      failOn = normalizeFailOn(arg.slice('--fail-on='.length));
      if (failOn === 'critical') failOnCritical = true;
    } else if (arg === '--json') {
      json = true;
      format = 'json';
    } else if (arg === '--format' && argv[i + 1]) {
      format = normalizeOutputFormat(argv[++i]);
      json = format === 'json';
    } else if (arg.startsWith('--format=')) {
      format = normalizeOutputFormat(arg.slice('--format='.length));
      json = format === 'json';
    } else if (arg === '--dir' && argv[i + 1]) {
      dir = argv[++i].trim();
    } else if (arg.startsWith('--dir=')) {
      dir = arg.slice('--dir='.length).trim();
    } else if (arg === '--source-dir' && argv[i + 1]) {
      sourceDir = argv[++i].trim();
    } else if (arg.startsWith('--source-dir=')) {
      sourceDir = arg.slice('--source-dir='.length).trim();
    } else if (arg === '--rebuild-cmd' && argv[i + 1]) {
      rebuildCmd = argv[++i].trim() || null;
    } else if (arg.startsWith('--rebuild-cmd=')) {
      rebuildCmd = arg.slice('--rebuild-cmd='.length).trim() || null;
    } else if (arg === '--base-url' && argv[i + 1]) {
      baseUrl = argv[++i].trim();
    } else if (arg.startsWith('--base-url=')) {
      baseUrl = arg.slice('--base-url='.length).trim();
    } else if (arg === '--max-pages' && argv[i + 1]) {
      const parsedNum = Number(argv[++i]);
      if (Number.isFinite(parsedNum) && parsedNum > 0) maxPages = Math.floor(parsedNum);
    } else if (arg.startsWith('--max-pages=')) {
      const parsedNum = Number(arg.slice('--max-pages='.length));
      if (Number.isFinite(parsedNum) && parsedNum > 0) maxPages = Math.floor(parsedNum);
    } else if (arg === '--config' && argv[i + 1]) {
      configFile = argv[++i].trim();
    } else if (arg.startsWith('--config=')) {
      configFile = arg.slice('--config='.length).trim();
    } else if (arg === '--ignore-route' && argv[i + 1]) {
      splitCommaOrPush(ignoreRoutes, argv[++i]);
    } else if (arg.startsWith('--ignore-route=')) {
      splitCommaOrPush(ignoreRoutes, arg.slice('--ignore-route='.length));
    } else if (arg === '--ignore-rule' && argv[i + 1]) {
      splitCommaOrPush(ignoreRules, argv[++i]);
    } else if (arg.startsWith('--ignore-rule=')) {
      splitCommaOrPush(ignoreRules, arg.slice('--ignore-rule='.length));
    } else if (arg === '--source' && argv[i + 1]) {
      source = normalizeSource(argv[++i], 'cli');
    } else if (arg.startsWith('--source=')) {
      source = normalizeSource(arg.slice('--source='.length), 'cli');
    } else if (arg === '--api-url' && argv[i + 1]) {
      apiUrl = argv[++i].trim().replace(/\/+$/, '');
    } else if (arg.startsWith('--api-url=')) {
      apiUrl = arg.slice('--api-url='.length).trim().replace(/\/+$/, '');
    } else if (arg === '--summary-file' && argv[i + 1]) {
      summaryFile = argv[++i].trim();
    } else if (arg.startsWith('--summary-file=')) {
      summaryFile = arg.slice('--summary-file='.length).trim();
    } else if (arg === '--report-file' && argv[i + 1]) {
      reportFile = argv[++i].trim();
    } else if (arg.startsWith('--report-file=')) {
      reportFile = arg.slice('--report-file='.length).trim();
    } else if (arg === '--unlock' && argv[i + 1]) {
      unlockToken = argv[++i].trim();
    } else if (arg.startsWith('--unlock=')) {
      unlockToken = arg.slice('--unlock='.length).trim();
    } else if (arg === '--out' && argv[i + 1]) {
      outDir = argv[++i].trim();
    } else if (arg.startsWith('--out=')) {
      outDir = arg.slice('--out='.length).trim();
    } else if (arg === '--html-file' && argv[i + 1]) {
      htmlFile = argv[++i].trim();
    } else if (arg.startsWith('--html-file=')) {
      htmlFile = arg.slice('--html-file='.length).trim();
    } else if (!arg.startsWith('-') && !url) {
      url = arg.trim();
    }
  }

  return {
    command,
    url,
    dir,
    sourceDir,
    baseUrl,
    maxPages,
    format,
    failOn,
    configFile,
    ignoreRoutes,
    ignoreRules,
    write,
    fixCriticalIndexing,
    rebuildCmd,
    apiUrl,
    source,
    confirmAuthorized,
    failOnCritical,
    json,
    summaryFile,
    reportFile,
    unlockToken,
    outDir,
    htmlFile,
    help
  };
}

export function buildCheckoutUrl(
  targetUrl: string,
  apiUrl: string = DEFAULT_SITEFIX_API_URL,
  source: SiteFixSource = 'cli'
): string {
  const base = apiUrl.replace(/\/+$/, '');
  return `${base}/tools/site-audit?url=${encodeURIComponent(targetUrl)}&source=${encodeURIComponent(source)}`;
}

export function buildFixPackReferralUrl(
  targetUrl: string,
  apiUrl: string = DEFAULT_SITEFIX_API_URL,
  source: SiteFixSource = 'cli'
): string {
  const base = apiUrl.replace(/\/+$/, '');
  return `${base}/tools/site-audit?url=${encodeURIComponent(targetUrl)}&r=${encodeURIComponent(source)}`;
}

const FIX_PACK_DEFECT_MATCHER =
  /(og|whatsapp|open[_\s-]?graph|twitter|meta|title|description|canonical|noindex|json[_\s-]?ld|schema|sitemap|robots)/i;

export function hasFixPackRelevantDefects(
  findings: Array<{ id?: string; ruleId?: string; category?: string; title?: string; status?: string; severity?: string }>
): boolean {
  for (const f of findings || []) {
    const status = String(f.status || '').toUpperCase();
    const severity = String(f.severity || '').toUpperCase();
    const isDefect =
      status === 'ISSUE' ||
      status === 'WARNING' ||
      (!status && (severity === 'CRITICAL' || severity === 'WARNING'));
    if (!isDefect) continue;
    const hay = `${f.ruleId || ''} ${f.id || ''} ${f.category || ''} ${f.title || ''}`;
    if (FIX_PACK_DEFECT_MATCHER.test(hay)) {
      return true;
    }
  }
  return false;
}

export function formatFixPackOneLiner(
  targetUrl: string,
  apiUrl: string = DEFAULT_SITEFIX_API_URL,
  source: SiteFixSource = 'cli'
): string {
  return `Need copy-paste fixes? Generate the ₹499 SiteFix Fix-Pack: ${buildFixPackReferralUrl(targetUrl, apiUrl, source)}`;
}

export function getCheckId(findingId: string): string {
  return getRecheckCheckId(findingId);
}

export function countCriticalDefects(findings: CliAuditFinding[]): number {
  return (findings || []).filter(
    f => String(f.status || '').toUpperCase() === 'ISSUE' && String(f.severity || '').toUpperCase() === 'CRITICAL'
  ).length;
}

export function countFailedChecks(findings: CliAuditFinding[]): number {
  return (findings || []).filter(f => {
    const st = String(f.status || '').toUpperCase();
    return st === 'ISSUE' || st === 'WARNING';
  }).length;
}

function padCell(value: string, width: number): string {
  const clean = String(value || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= width) return clean.padEnd(width, ' ');
  return clean.slice(0, Math.max(1, width - 1)) + '…';
}

export interface FixPackPreviewSummary {
  headMetadataPreview: string;
  missingFieldsCount: number;
  disclosure: string;
}

export function buildFixPackPreview(audit: SiteAuditResult): FixPackPreviewSummary {
  const generator = new SiteAuditFixPackGenerator();
  const pack = generator.generateFixPack(audit);
  const headLines = pack.headMetadataSnippet.split('\n').slice(0, 8).join('\n');
  return {
    headMetadataPreview: headLines,
    missingFieldsCount: pack.missingFieldsRequiringOwnerInput?.length ?? 0,
    disclosure: pack.disclosure
  };
}

export function formatAuditTable(
  result: CliAuditResult,
  apiUrl: string = DEFAULT_SITEFIX_API_URL,
  source: SiteFixSource = 'cli',
  fixPackPreview?: FixPackPreviewSummary
): string {
  const findings = Array.isArray(result.findings) ? result.findings : [];
  const criticalCount = countCriticalDefects(findings);
  const failedCount = countFailedChecks(findings);
  const checkoutUrl = buildCheckoutUrl(result.url, apiUrl, source);

  const lines: string[] = [];
  lines.push('');
  lines.push('SiteFix Launch Gate — Local Pre-Deployment Website QA');
  lines.push('='.repeat(78));
  lines.push(`URL:      ${result.url}`);
  lines.push(`Audit ID: ${result.auditId} (Execution: LOCAL — Zero Backend Latency)`);
  lines.push(`Score:    ${result.score}/100 (${result.overallStatus}) | Failed Checks: ${failedCount} | Critical: ${criticalCount}`);
  if (result.metrics) {
    lines.push(
      `Crawl:    HTTP ${result.metrics.httpStatus ?? 'N/A'} | robots.txt: ${result.metrics.hasRobotsTxt ? 'YES' : 'NO'} | sitemap.xml: ${result.metrics.hasSitemap ? 'YES' : 'NO'} | JSON-LD: ${(result.metrics.jsonLdTypesFound || []).join(', ') || 'None'}`
    );
  }
  const checkIdWidth = Math.max(28, ...findings.map(f => getCheckId(f.id).length));
  const rowWidth = Math.max(78, 8 + 3 + 8 + 3 + checkIdWidth + 3 + 26);

  lines.push('-'.repeat(rowWidth));
  lines.push(
    `${padCell('STATUS', 8)} | ${padCell('SEVERITY', 8)} | ${padCell('CHECK ID', checkIdWidth)} | ${padCell('FINDING', 26)}`
  );
  lines.push('-'.repeat(rowWidth));

  for (const f of findings) {
    lines.push(
      `${padCell(f.status, 8)} | ${padCell(f.severity, 8)} | ${padCell(getCheckId(f.id), checkIdWidth)} | ${padCell(f.title, 26)}`
    );
  }

  lines.push('-'.repeat(rowWidth));
  if (fixPackPreview?.headMetadataPreview) {
    lines.push('Fix-Pack Preview (Observed Facts Only — Unknown Fields Remain Placeholders):');
    lines.push(fixPackPreview.headMetadataPreview);
    lines.push('-'.repeat(rowWidth));
  }
  if (hasFixPackRelevantDefects(findings)) {
    lines.push(formatFixPackOneLiner(result.url, apiUrl, source));
  }
  lines.push(
    `Unlock ₹499 Copy-Paste Fix-Pack (SKU: SITEFIX_AI_PACK_V1) + Included Verification Recheck:`
  );
  lines.push(`  ${checkoutUrl}`);
  lines.push(`After payment, download directly via CLI:`);
  lines.push(`  npx sitefix-guard --unlock <orderToken> --out ./sitefix-pack`);
  lines.push('');
  return lines.join('\n');
}

export function formatMarkdownSummary(
  result: CliAuditResult,
  apiUrl: string = DEFAULT_SITEFIX_API_URL,
  source: SiteFixSource = 'cli',
  fixPackPreview?: FixPackPreviewSummary
): string {
  const findings = Array.isArray(result.findings) ? result.findings : [];
  const criticalCount = countCriticalDefects(findings);
  const failedCount = countFailedChecks(findings);
  const checkoutUrl = buildCheckoutUrl(result.url, apiUrl, source);
  const statusBadge =
    criticalCount > 0 ? 'FAIL (Critical Defects Found)' : failedCount > 0 ? 'WARN (Non-Critical Issues)' : 'PASS';

  const escapeMd = (v: string) => String(v || '').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();

  const rows = findings.map(
    f =>
      `| ${escapeMd(f.status)} | ${escapeMd(f.severity)} | \`${escapeMd(getCheckId(f.id))}\` | ${escapeMd(f.title)} | ${escapeMd(f.evidence || '')} |`
  );

  const previewSection = fixPackPreview?.headMetadataPreview
    ? [
        '',
        '### Fix-Pack Preview',
        '```html',
        fixPackPreview.headMetadataPreview,
        '```'
      ]
    : [];

  return [
    `## SiteFix Launch Gate — Pre-Deployment Website QA`,
    '',
    `- **Target URL:** ${result.url}`,
    `- **Execution Mode:** Local (\`@ai-marketing/sitefix-core\`)`,
    `- **Gate Status:** **${statusBadge}**`,
    `- **Score:** \`${result.score}/100\` (${result.overallStatus})`,
    `- **Failed Checks:** \`${failedCount}\` (Critical: \`${criticalCount}\`)`,
    `- **Audit ID:** \`${result.auditId}\``,
    '',
    `| Status | Severity | Check ID | Finding | Evidence |`,
    `| --- | --- | --- | --- | --- |`,
    ...rows,
    ...previewSection,
    '',
    ...(hasFixPackRelevantDefects(findings)
      ? [formatFixPackOneLiner(result.url, apiUrl, source), '']
      : []),
    `### Fix All Defects + Verify Post-Deploy`,
    `Unlock the deterministic copy-paste **₹499 SiteFix Fix-Pack** (\`SITEFIX_AI_PACK_V1\`) + **included post-fix verification recheck**:`,
    `${checkoutUrl}`,
    ''
  ].join('\n');
}

export interface RunSitefixCheckResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  audit?: CliAuditResult;
  directoryReport?: DirectoryScanReport;
  remediationResult?: BuildRemediationResult;
  fixPackPreview?: FixPackPreviewSummary;
  unlockedDeliverable?: FixPackDeliverable;
  criticalCount: number;
  warningCount?: number;
  failedChecks: number;
  pagesScanned?: number;
  checkoutUrl?: string;
}

export const AUTHORIZATION_REQUIRED_MESSAGE =
  'Authorization required: pass --confirm-authorized to confirm you own or are authorized to audit the target URL.';

async function handleUnlockFixPack(
  parsed: ParsedCliArgs,
  fetchImpl: typeof fetch
): Promise<RunSitefixCheckResult> {
  const token = String(parsed.unlockToken || '').trim();
  if (!token) {
    return {
      exitCode: 2,
      stdout: '',
      stderr: 'Missing order token for --unlock.\n',
      criticalCount: 0,
      failedChecks: 0
    };
  }

  const endpoint = `${parsed.apiUrl}/api/v1/offer/download/${encodeURIComponent(token)}`;
  let response: Response;
  try {
    response = await fetchImpl(endpoint, {
      method: 'GET',
      headers: {
        'Accept': 'application/json',
        'User-Agent': parsed.source === 'action' ? 'sitefix-launch-gate-action/1.0.0' : 'sitefix-check-cli/1.0.0',
        'X-SiteFix-Source': parsed.source
      }
    });
  } catch (err: any) {
    return {
      exitCode: 2,
      stdout: '',
      stderr: `Failed to reach SiteFix unlock endpoint (${endpoint}): ${err?.message || String(err)}\n`,
      criticalCount: 0,
      failedChecks: 0
    };
  }

  const payload = (await response.json().catch(() => null)) as any;
  if (!response.ok || !payload?.success || !payload?.deliverable) {
    const errMsg = payload?.error || `HTTP ${response.status}`;
    return {
      exitCode: 2,
      stdout: '',
      stderr: `SiteFix unlock failed (${response.status}): ${errMsg}\n`,
      criticalCount: 0,
      failedChecks: 0
    };
  }

  const deliverable = payload.deliverable as FixPackDeliverable;

  if (parsed.outDir) {
    fs.mkdirSync(parsed.outDir, { recursive: true });
    fs.writeFileSync(path.join(parsed.outDir, 'head-metadata.html'), deliverable.headMetadataSnippet || '', 'utf8');
    fs.writeFileSync(path.join(parsed.outDir, 'open-graph.html'), deliverable.openGraphSnippet || '', 'utf8');
    fs.writeFileSync(path.join(parsed.outDir, 'twitter-card.html'), deliverable.twitterCardSnippet || '', 'utf8');
    fs.writeFileSync(path.join(parsed.outDir, 'schema-jsonld.html'), deliverable.schemaJsonLdSnippet || '', 'utf8');
    if (deliverable.robotsTxtSnippet) {
      fs.writeFileSync(path.join(parsed.outDir, 'robots.txt'), deliverable.robotsTxtSnippet, 'utf8');
    }
    if (deliverable.sitemapXmlSnippet) {
      fs.writeFileSync(path.join(parsed.outDir, 'sitemap.xml'), deliverable.sitemapXmlSnippet, 'utf8');
    }
    fs.writeFileSync(path.join(parsed.outDir, 'checklist.md'), deliverable.checklistMarkdown || '', 'utf8');
    fs.writeFileSync(path.join(parsed.outDir, 'fix-pack.json'), JSON.stringify(deliverable, null, 2), 'utf8');
  }

  const stdout = parsed.json
    ? JSON.stringify({ success: true, outDir: parsed.outDir, deliverable }, null, 2) + '\n'
    : [
        '',
        'SiteFix Paid Fix-Pack Unlocked (SKU: SITEFIX_AI_PACK_V1)',
        '='.repeat(78),
        `Target URL: ${deliverable.targetUrl}`,
        `Audit ID:   ${deliverable.auditId}`,
        parsed.outDir ? `Written to: ${path.resolve(parsed.outDir)}` : 'Output:     stdout (pass --out <dir> to write files)',
        '',
        deliverable.headMetadataSnippet,
        '',
        deliverable.openGraphSnippet,
        '',
        deliverable.schemaJsonLdSnippet,
        ''
      ].join('\n');

  return {
    exitCode: 0,
    stdout,
    stderr: '',
    unlockedDeliverable: deliverable,
    criticalCount: 0,
    failedChecks: 0
  };
}

export async function runSitefixCheck(
  argv: string[],
  fetchImpl?: typeof fetch,
  env: Record<string, string | undefined> = process.env
): Promise<RunSitefixCheckResult> {
  const parsed = parseCliArgs(argv, env);

  if (parsed.help || (parsed.command === 'fix' ? !parsed.dir : !parsed.url && !parsed.dir && !parsed.unlockToken)) {
    const usage = [
      'Usage:',
      '  npx sitefix-guard --dir <buildDir> [--base-url <origin>] [--max-pages <n>] [--ignore-route <pat>] [--ignore-rule <id>] [--config <path>] [--format text|json|markdown] [--fail-on critical|warning|none] [--summary-file <path>]',
      '  npx sitefix-guard fix --dir <buildDir> [--source-dir <durableDir>] [--base-url <origin>] [--dry-run | --write] [--fix-critical-indexing] [--config <path>] [--format text|json|markdown]',
      '  npx sitefix-guard <url> --confirm-authorized [--html-file <path>] [--source cli|action] [--fail-on-critical] [--format text|json|markdown] [--summary-file <path>]',
      '  npx sitefix-guard --unlock <orderToken> [--out <dir>] [--api-url <url>] [--json]',
      '',
      'Local Zero-Latency Execution:',
      '  Directory (--dir), fix, --html-file, and URL scans execute locally using @ai-marketing/sitefix-core.',
      '  Directory (--dir) scans run 100% offline with zero network calls and fail-on critical by default.',
      '  Remediation (`fix`) defaults to --dry-run; pass --write to apply deterministic patches and re-verify.',
      '',
      'Options:',
      '  --dir <path>              Scan a local build output directory (dist/, build/, out/, public/) across all HTML routes',
      '  --source-dir <path>       Durable repository source root for `fix` (default: same as --dir)',
      '  --dry-run                 Preview proposed fixes and unified diffs without writing files (default for `fix`)',
      '  --write                   Apply deterministic repairs to durable target files and run post-fix verification',
      '  --fix-critical-indexing   Allow `fix` to remove accidental noindex / Disallow: / (default: proposal only)',
      '  --rebuild-cmd <cmd>       Optional build command run after `--write` when `--source-dir != --dir`',
      '  --base-url <url>          Intended production origin used to validate canonical and sitemap.xml URLs',
      `  --max-pages <n>      Maximum HTML routes scanned in --dir mode (default: ${DEFAULT_DIRECTORY_MAX_PAGES})`,
      '  --ignore-route <pat> Exclude route or glob pattern (e.g. /tools/*, /404.html) (repeatable)',
      '  --ignore-rule <id>   Suppress a specific rule ID (e.g. DIR_META_NOINDEX) (repeatable)',
      '  --config <path>      Load sitefix.config.json (auto-discovered if omitted)',
      '  --format <fmt>       Output format: text | json | markdown (default: text)',
      '  --fail-on <level>    Exit 1 threshold: critical | warning | none (default in --dir mode: critical)',
      '  --fail-on-critical   Shorthand for --fail-on critical',
      '  --confirm-authorized Confirm you own or are authorized to audit the target live <url>',
      '  --html-file <path>   Scan a single local pre-deploy HTML file against target <url>',
      '  --source <src>       Attribution source: cli | action | web | mcp (default: cli)',
      '  --summary-file <p>   Append Markdown report (e.g. $GITHUB_STEP_SUMMARY)',
      '  --report-file <p>    Write machine-readable JSON report to <p>',
      '  --unlock <token>     Download a paid ₹499 Fix-Pack using your verified delivery token',
      '  --out <dir>          Write unlocked Fix-Pack snippets & checklist files to <dir>',
      `  --api-url <url>      Override SiteFix base URL for checkout & --unlock (default: ${DEFAULT_SITEFIX_API_URL})`,
      '  --json               Shorthand for --format json',
      '  -h, --help           Show help'
    ].join('\n');
    return {
      exitCode: parsed.help ? 0 : 2,
      stdout: parsed.help ? usage + '\n' : '',
      stderr: parsed.help ? '' : usage + '\n',
      criticalCount: 0,
      warningCount: 0,
      failedChecks: 0,
      pagesScanned: 0
    };
  }

  // Paid Fix-Pack download mode (ONLY path that calls backend API)
  if (parsed.unlockToken) {
    return handleUnlockFixPack(parsed, fetchImpl ?? fetch);
  }

  // Deterministic auto-fix remediation mode (`fix --dir <buildDir> [--source-dir <durableDir>] [--dry-run|--write]`)
  if (parsed.command === 'fix' && parsed.dir) {
    let remediationResult: BuildRemediationResult;
    try {
      const configData = loadSiteFixConfig(parsed.configFile, parsed.dir);
      const effectiveBaseUrl = parsed.baseUrl || parsed.url || configData.baseUrl || undefined;
      const effectiveMaxPages = parsed.maxPages ?? configData.maxPages ?? DEFAULT_DIRECTORY_MAX_PAGES;
      const effectiveIgnoreRoutes = [...(configData.ignoreRoutes || []), ...parsed.ignoreRoutes];
      const effectiveIgnoreRules = [...(configData.ignoreRules || []), ...parsed.ignoreRules];

      remediationResult = await planAndApplyBuildFixes({
        buildDir: parsed.dir,
        sourceDir: parsed.sourceDir || undefined,
        baseUrl: effectiveBaseUrl,
        write: parsed.write,
        fixCriticalIndexing: parsed.fixCriticalIndexing,
        rebuildCmd: parsed.rebuildCmd || undefined,
        maxPages: effectiveMaxPages,
        ignoreRoutes: effectiveIgnoreRoutes,
        ignoreRules: effectiveIgnoreRules,
        ignoreRuleRoutes: configData.ignoreRuleRoutes
      });
    } catch (err: any) {
      return {
        exitCode: 2,
        stdout: '',
        stderr: `SiteFix remediation failed: ${err?.message || String(err)}\n`,
        criticalCount: 0,
        warningCount: 0,
        failedChecks: 0,
        pagesScanned: 0
      };
    }

    try {
      if (parsed.reportFile) {
        fs.mkdirSync(path.dirname(path.resolve(parsed.reportFile)), { recursive: true });
        fs.writeFileSync(parsed.reportFile, JSON.stringify(remediationResult, null, 2) + '\n', 'utf8');
      }

      const md = formatBuildRemediationMarkdown(remediationResult);
      if (parsed.summaryFile) {
        fs.appendFileSync(parsed.summaryFile, md, 'utf8');
      }

      const stdout =
        parsed.format === 'json'
          ? JSON.stringify(remediationResult, null, 2) + '\n'
          : parsed.format === 'markdown'
            ? md
            : formatBuildRemediationText(remediationResult);

      const afterCritical = remediationResult.afterSummary.criticalCount;
      const afterWarning = remediationResult.afterSummary.warningCount;
      const shouldFail =
        (parsed.failOn === 'critical' && afterCritical > 0) ||
        (parsed.failOn === 'warning' && (afterCritical > 0 || afterWarning > 0));
      const exitCode = shouldFail ? 1 : 0;

      return {
        exitCode,
        stdout,
        stderr:
          exitCode === 1
            ? `SiteFix Launch Gate remediation finished with remaining defects (${parsed.failOn}): ${afterCritical} CRITICAL, ${afterWarning} WARNING.\n`
            : '',
        remediationResult,
        directoryReport: remediationResult.afterReport,
        criticalCount: afterCritical,
        warningCount: afterWarning,
        failedChecks: afterCritical + afterWarning,
        pagesScanned: remediationResult.afterReport.pagesScanned
      };
    } catch (ioErr: any) {
      return {
        exitCode: 2,
        stdout: '',
        stderr: `SiteFix remediation output error: ${ioErr?.message || String(ioErr)}\n`,
        criticalCount: 0,
        warningCount: 0,
        failedChecks: 0,
        pagesScanned: 0
      };
    }
  }

  // Multi-page offline build directory scan mode (--dir <path>)
  if (parsed.dir) {
    let report: DirectoryScanReport;
    let configData: SiteFixConfigFile = {};
    try {
      configData = loadSiteFixConfig(parsed.configFile, parsed.dir);
      const effectiveBaseUrl = parsed.baseUrl || parsed.url || configData.baseUrl || undefined;
      const effectiveMaxPages = parsed.maxPages ?? configData.maxPages ?? DEFAULT_DIRECTORY_MAX_PAGES;
      const effectiveIgnoreRoutes = [...(configData.ignoreRoutes || []), ...parsed.ignoreRoutes];
      const effectiveIgnoreRules = [...(configData.ignoreRules || []), ...parsed.ignoreRules];

      report = await scanBuildDirectory(parsed.dir, {
        maxPages: effectiveMaxPages,
        baseUrl: effectiveBaseUrl,
        ignoreRoutes: effectiveIgnoreRoutes,
        ignoreRules: effectiveIgnoreRules,
        ignoreRuleRoutes: configData.ignoreRuleRoutes
      });
    } catch (err: any) {
      return {
        exitCode: 2,
        stdout: '',
        stderr: `SiteFix build directory scan failed: ${err?.message || String(err)}\n`,
        criticalCount: 0,
        warningCount: 0,
        failedChecks: 0,
        pagesScanned: 0
      };
    }

    if (parsed.reportFile) {
      fs.mkdirSync(path.dirname(path.resolve(parsed.reportFile)), { recursive: true });
      fs.writeFileSync(parsed.reportFile, JSON.stringify(report, null, 2) + '\n', 'utf8');
    }

    const showFixPackHint = hasFixPackRelevantDefects(report.findings);
    const dirTargetForCta = report.baseUrl || parsed.baseUrl || parsed.url || report.directory;
    const fixPackHintLine = showFixPackHint
      ? formatFixPackOneLiner(dirTargetForCta, parsed.apiUrl, parsed.source)
      : '';
    const fixPackReferralUrl = showFixPackHint
      ? buildFixPackReferralUrl(dirTargetForCta, parsed.apiUrl, parsed.source)
      : undefined;

    const mdBase = formatDirectoryScanMarkdown(report);
    const md = showFixPackHint ? `${mdBase}\n${fixPackHintLine}\n` : mdBase;
    if (parsed.summaryFile) {
      fs.appendFileSync(parsed.summaryFile, md, 'utf8');
    }

    const textBase = formatDirectoryScanText(report);
    const stdout =
      parsed.format === 'json'
        ? JSON.stringify(report, null, 2) + '\n'
        : parsed.format === 'markdown'
          ? md
          : showFixPackHint
            ? `${textBase.trimEnd()}\n${fixPackHintLine}\n`
            : textBase;

    // Default --fail-on critical in pre-deploy --dir mode unless overridden by CLI/config
    const effectiveFailOn: CliFailOnLevel =
      parsed.failOn || configData.failOn || (parsed.failOnCritical ? 'critical' : 'critical');
    const criticalCount = report.summary.criticalCount;
    const warningCount = report.summary.warningCount;
    const failedChecks = criticalCount + warningCount;

    const shouldFail =
      (effectiveFailOn === 'critical' && criticalCount > 0) ||
      (effectiveFailOn === 'warning' && (criticalCount > 0 || warningCount > 0));
    const exitCode = shouldFail ? 1 : 0;

    return {
      exitCode,
      stdout,
      stderr:
        exitCode === 1
          ? `SiteFix Launch Gate failed (${effectiveFailOn}): ${criticalCount} CRITICAL, ${warningCount} WARNING defect(s) across ${report.pagesScanned} page(s).\n`
          : '',
      directoryReport: report,
      criticalCount,
      warningCount,
      failedChecks,
      pagesScanned: report.pagesScanned,
      ...(fixPackReferralUrl ? { checkoutUrl: fixPackReferralUrl } : {})
    };
  }

  if (!parsed.confirmAuthorized) {
    return {
      exitCode: 2,
      stdout: '',
      stderr: `${AUTHORIZATION_REQUIRED_MESSAGE}\n`,
      criticalCount: 0,
      warningCount: 0,
      failedChecks: 0
    };
  }

  let normalizedUrl = parsed.url!;
  if (!/^https?:\/\//i.test(normalizedUrl)) {
    normalizedUrl = `https://${normalizedUrl}`;
  }

  let audit: SiteAuditResult;
  try {
    const scanner = new SiteAuditScanner({
      fetchImpl,
      skipDnsForInjectedFetch: Boolean(fetchImpl),
      defaultFetchOptions: {
        timeoutMs: 5000,
        maxSizeBytes: 1024 * 1024,
        userAgent:
          parsed.source === 'action'
            ? 'sitefix-launch-gate-action/1.0.0 (+https://ai-marketing-organization.onrender.com/tools/site-audit)'
            : 'sitefix-check-cli/1.0.0 (+https://ai-marketing-organization.onrender.com/tools/site-audit)'
      }
    });

    if (parsed.htmlFile) {
      const htmlBody = fs.readFileSync(parsed.htmlFile, 'utf8');
      audit = await scanner.scanUrl(
        {
          url: normalizedUrl,
          websiteType: 'DEVELOPER_LAUNCH_QA',
          userConfirmedOwnership: true
        },
        {
          url: normalizedUrl,
          finalUrl: normalizedUrl,
          statusCode: 200,
          headers: { 'content-type': 'text/html; charset=utf-8' },
          body: htmlBody,
          timingMs: 1,
          bytesReceived: Buffer.byteLength(htmlBody, 'utf8'),
          contentType: 'text/html; charset=utf-8',
          redirectChain: [normalizedUrl]
        }
      );
    } else {
      audit = await scanner.scanUrl({
        url: normalizedUrl,
        websiteType: 'DEVELOPER_LAUNCH_QA',
        userConfirmedOwnership: true
      });
    }
  } catch (err: any) {
    const message =
      err instanceof SecureFetchError ? `${err.code}: ${err.message}` : err?.message || String(err);
    return {
      exitCode: 2,
      stdout: '',
      stderr: `SiteFix local scan failed: ${message}\n`,
      criticalCount: 0,
      failedChecks: 0
    };
  }

  const fixPackPreview = buildFixPackPreview(audit);
  const criticalCount = countCriticalDefects(audit.findings);
  const failedChecks = countFailedChecks(audit.findings);
  const warningCount = Math.max(0, failedChecks - criticalCount);
  const checkoutUrl = buildCheckoutUrl(audit.url || normalizedUrl, parsed.apiUrl, parsed.source);

  const md = formatMarkdownSummary(audit, parsed.apiUrl, parsed.source, fixPackPreview);
  if (parsed.summaryFile) {
    fs.appendFileSync(parsed.summaryFile, md, 'utf8');
  }

  const jsonPayload = {
    auditId: audit.auditId,
    url: audit.url,
    executionMode: 'LOCAL',
    source: parsed.source,
    score: audit.score,
    overallStatus: audit.overallStatus,
    failedChecks,
    criticalCount,
    warningCount,
    pagesScanned: 1,
    canonicalSku: 'SITEFIX_AI_PACK_V1',
    checkoutUrl,
    fixPackPreview,
    findings: audit.findings.map((f: AuditFinding) => ({ ...f, checkId: getCheckId(f.id) }))
  };

  if (parsed.reportFile) {
    fs.mkdirSync(path.dirname(path.resolve(parsed.reportFile)), { recursive: true });
    fs.writeFileSync(parsed.reportFile, JSON.stringify(jsonPayload, null, 2) + '\n', 'utf8');
  }

  const stdout =
    parsed.format === 'json'
      ? JSON.stringify(jsonPayload, null, 2) + '\n'
      : parsed.format === 'markdown'
        ? md
        : formatAuditTable(audit, parsed.apiUrl, parsed.source, fixPackPreview);

  const effectiveFailOn: CliFailOnLevel = parsed.failOn || (parsed.failOnCritical ? 'critical' : 'none');
  const shouldFail =
    (effectiveFailOn === 'critical' && criticalCount > 0) ||
    (effectiveFailOn === 'warning' && failedChecks > 0);
  const exitCode = shouldFail ? 1 : 0;

  return {
    exitCode,
    stdout,
    stderr:
      exitCode === 1
        ? `SiteFix Launch Gate failed (${effectiveFailOn}): ${criticalCount} CRITICAL, ${failedChecks} total defect(s) found.\n`
        : '',
    audit,
    fixPackPreview,
    criticalCount,
    warningCount,
    failedChecks,
    pagesScanned: 1,
    checkoutUrl
  };
}

function isInvokedDirectly(): boolean {
  if (typeof process === 'undefined' || !Array.isArray(process.argv) || !process.argv[1]) {
    return false;
  }
  try {
    const resolvedArgv = fs.realpathSync(process.argv[1]);
    return import.meta.url === pathToFileURL(resolvedArgv).href;
  } catch {
    return import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
  }
}

if (isInvokedDirectly()) {
  runSitefixCheck(process.argv.slice(2))
    .then(res => {
      if (res.stdout) process.stdout.write(res.stdout);
      if (res.stderr) process.stderr.write(res.stderr);
      process.exit(res.exitCode);
    })
    .catch(err => {
      process.stderr.write(`Fatal sitefix-check error: ${err?.message || String(err)}\n`);
      process.exit(2);
    });
}
