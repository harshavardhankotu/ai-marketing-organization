import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  scanBuildDirectory,
  formatDirectoryScanMarkdown,
  formatDirectoryScanText
} from '@ai-marketing/sitefix-core';
import {
  AUTHORIZATION_REQUIRED_MESSAGE,
  parseCliArgs,
  runSitefixCheck
} from '../../../cli/src/cli.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

function makeHtmlPage(opts: {
  title?: string;
  description?: string;
  canonical?: string;
  ogTitle?: string;
  ogDescription?: string;
  ogImage?: string;
  robotsMeta?: string;
  jsonLdRaw?: string;
  body?: string;
}): string {
  const headParts: string[] = [];
  if (opts.title !== undefined) headParts.push(`<title>${opts.title}</title>`);
  if (opts.description !== undefined) headParts.push(`<meta name="description" content="${opts.description}">`);
  if (opts.canonical !== undefined) headParts.push(`<link rel="canonical" href="${opts.canonical}">`);
  if (opts.robotsMeta !== undefined) headParts.push(`<meta name="robots" content="${opts.robotsMeta}">`);
  if (opts.ogTitle !== undefined) headParts.push(`<meta property="og:title" content="${opts.ogTitle}">`);
  if (opts.ogDescription !== undefined) headParts.push(`<meta property="og:description" content="${opts.ogDescription}">`);
  if (opts.ogImage !== undefined) headParts.push(`<meta property="og:image" content="${opts.ogImage}">`);
  if (opts.jsonLdRaw !== undefined) {
    headParts.push(`<script type="application/ld+json">${opts.jsonLdRaw}</script>`);
  } else {
    headParts.push(
      `<script type="application/ld+json">{"@context":"https://schema.org","@type":"WebPage","name":"${opts.title || 'Page'}"}</script>`
    );
  }
  return `<!doctype html><html><head>${headParts.join('\n')}</head><body>${opts.body || '<h1>SiteFix Fixture</h1>'}</body></html>`;
}

describe('SiteFix Pre-Deploy Local Build Directory & Multi-Page Scanner', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  });

  function makeTempDir(prefix: string): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tempDirs.push(dir);
    return dir;
  }

  it('1) clean multi-page fixture build directory exits 0 with 0 critical and 0 warning defects across routes', async () => {
    const buildDir = makeTempDir('sitefix-clean-build-');
    const summaryFile = path.join(buildDir, 'step-summary.md');
    const reportFile = path.join(buildDir, 'out', 'report.json');
    const baseUrl = 'https://clean-launch.example';

    fs.mkdirSync(path.join(buildDir, 'about'), { recursive: true });
    fs.writeFileSync(
      path.join(buildDir, 'index.html'),
      makeHtmlPage({
        title: 'Clean Launch — Fast Pre-Deploy QA',
        description: 'Automated pre-deployment website quality assurance for production static sites.',
        canonical: `${baseUrl}/`,
        ogTitle: 'Clean Launch Home',
        ogDescription: 'Catch broken metadata before deploy.',
        ogImage: `${baseUrl}/og-home.png`
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(buildDir, 'about', 'index.html'),
      makeHtmlPage({
        title: 'About Clean Launch Engineering Team',
        description: 'Learn how our static site QA team catches broken tags before going live.',
        canonical: `${baseUrl}/about/`,
        ogTitle: 'About Clean Launch',
        ogDescription: 'Deterministic build checks.',
        ogImage: `${baseUrl}/og-about.png`
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(buildDir, 'pricing.html'),
      makeHtmlPage({
        title: 'Pricing Plans — Clean Launch QA',
        description: 'Transparent pricing and included verification recheck for production launches.',
        canonical: `${baseUrl}/pricing.html`,
        ogTitle: 'Pricing — Clean Launch',
        ogDescription: 'Single-pack pre-deploy QA.',
        ogImage: `${baseUrl}/og-pricing.png`
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(buildDir, 'robots.txt'),
      `User-agent: *\nAllow: /\nSitemap: ${baseUrl}/sitemap.xml\n`,
      'utf8'
    );
    fs.writeFileSync(
      path.join(buildDir, 'sitemap.xml'),
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
        `  <url><loc>${baseUrl}/</loc></url>`,
        `  <url><loc>${baseUrl}/about/</loc></url>`,
        `  <url><loc>${baseUrl}/pricing.html</loc></url>`,
        '</urlset>'
      ].join('\n'),
      'utf8'
    );

    const directReport = await scanBuildDirectory(buildDir, { baseUrl });
    expect(directReport.pagesScanned).toBe(3);
    expect(directReport.hasRobotsTxt).toBe(true);
    expect(directReport.hasSitemapXml).toBe(true);
    expect(directReport.summary.criticalCount).toBe(0);
    expect(directReport.summary.warningCount).toBe(0);
    expect(directReport.summary.suppressedCount).toBe(0);
    expect(directReport.summary.status).toBe('PASS');

    const md = formatDirectoryScanMarkdown(directReport);
    expect(md).toContain('PASS (0 Defects)');
    expect(md).toContain('Suppressed: `0`');
    const text = formatDirectoryScanText(directReport);
    expect(text).toContain('PASS: Zero pre-deployment defects found');
    expect(text).toContain('Suppressed: 0');

    // Run offline via CLI (--dir, --base-url, --fail-on warning, --format json, --summary-file, --report-file)
    const cliRes = await runSitefixCheck([
      '--dir',
      buildDir,
      '--base-url',
      baseUrl,
      '--fail-on',
      'warning',
      '--format',
      'json',
      '--summary-file',
      summaryFile,
      '--report-file',
      reportFile
    ]);
    expect(cliRes.exitCode).toBe(0);
    expect(cliRes.criticalCount).toBe(0);
    expect(cliRes.warningCount).toBe(0);
    expect(cliRes.pagesScanned).toBe(3);
    const parsedOut = JSON.parse(cliRes.stdout);
    expect(parsedOut.summary.status).toBe('PASS');
    expect(fs.existsSync(reportFile)).toBe(true);
    expect(fs.readFileSync(summaryFile, 'utf8')).toContain('PASS (0 Defects)');
  });

  it('2) broken multi-page fixture catches accidental noindex, robots.txt Disallow: /, duplicate <title>, malformed JSON-LD, missing OG/canonical, and sitemap missing route', async () => {
    const buildDir = makeTempDir('sitefix-broken-build-');
    const summaryFile = path.join(buildDir, 'summary.md');
    const baseUrl = 'https://broken-launch.example';

    fs.mkdirSync(path.join(buildDir, 'pricing'), { recursive: true });
    fs.mkdirSync(path.join(buildDir, 'features'), { recursive: true });
    fs.mkdirSync(path.join(buildDir, 'unlisted'), { recursive: true });

    // Route 1 (/): accidental noindex + malformed JSON-LD
    fs.writeFileSync(
      path.join(buildDir, 'index.html'),
      makeHtmlPage({
        title: 'Broken Home Page Title',
        description: 'Home page description for predeploy defect detection.',
        canonical: `${baseUrl}/`,
        ogTitle: 'Broken Home',
        ogDescription: 'OG desc present.',
        ogImage: `${baseUrl}/og.png`,
        robotsMeta: 'noindex, nofollow',
        jsonLdRaw: '{ "@context": "https://schema.org", invalid_json '
      }),
      'utf8'
    );

    // Route 2 (/pricing/): duplicate <title> + missing canonical + missing og:image
    fs.writeFileSync(
      path.join(buildDir, 'pricing', 'index.html'),
      makeHtmlPage({
        title: 'Shared Product Marketing Title',
        description: 'Unique pricing page description over 50 chars for validation.',
        ogTitle: 'Pricing OG Title',
        ogDescription: 'Pricing OG desc'
      }),
      'utf8'
    );

    // Route 3 (/features/): duplicate <title> matching /pricing/
    fs.writeFileSync(
      path.join(buildDir, 'features', 'index.html'),
      makeHtmlPage({
        title: 'Shared Product Marketing Title',
        description: 'Unique features page description over 50 chars for validation.',
        canonical: `${baseUrl}/features/`,
        ogTitle: 'Features OG Title',
        ogDescription: 'Features OG desc',
        ogImage: `${baseUrl}/og-features.png`
      }),
      'utf8'
    );

    // Route 4 (/unlisted/): missing from sitemap.xml
    fs.writeFileSync(
      path.join(buildDir, 'unlisted', 'index.html'),
      makeHtmlPage({
        title: 'Unlisted Route Page Not In Sitemap',
        description: 'Valid meta description on unlisted page missing from sitemap.',
        canonical: `${baseUrl}/unlisted/`,
        ogTitle: 'Unlisted Page',
        ogDescription: 'Missing from sitemap.xml.',
        ogImage: `${baseUrl}/og-unlisted.png`
      }),
      'utf8'
    );

    // Global robots.txt disallow
    fs.writeFileSync(path.join(buildDir, 'robots.txt'), 'User-agent: *\nDisallow: /\n', 'utf8');

    // Valid sitemap.xml omitting /unlisted/
    fs.writeFileSync(
      path.join(buildDir, 'sitemap.xml'),
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
        `  <url><loc>${baseUrl}/</loc></url>`,
        `  <url><loc>${baseUrl}/pricing/</loc></url>`,
        `  <url><loc>${baseUrl}/features/</loc></url>`,
        '</urlset>'
      ].join('\n'),
      'utf8'
    );

    // Default --dir mode must fail on critical defects without explicit --fail-on flag
    const cliDefault = await runSitefixCheck([
      '--dir',
      buildDir,
      '--base-url',
      baseUrl
    ]);
    expect(cliDefault.exitCode).toBe(1);
    expect(cliDefault.stdout).toContain('Suppressed: 0');

    const cliCrit = await runSitefixCheck([
      '--dir',
      buildDir,
      '--base-url',
      baseUrl,
      '--fail-on',
      'critical',
      '--format',
      'markdown',
      '--summary-file',
      summaryFile
    ]);

    expect(cliCrit.exitCode).toBe(1);
    expect(cliCrit.stderr).toContain('CRITICAL');
    expect(cliCrit.pagesScanned).toBe(4);
    const findings = cliCrit.directoryReport!.findings;

    // 1. Accidental noindex on index.html
    expect(findings.some(f => f.ruleId === 'DIR_META_NOINDEX' && f.filePath === 'index.html' && f.severity === 'CRITICAL')).toBe(true);
    // 2. robots.txt Disallow: /
    expect(findings.some(f => f.ruleId === 'DIR_ROBOTS_DISALLOW_ALL' && f.filePath === 'robots.txt' && f.severity === 'CRITICAL')).toBe(true);
    // 3. Malformed JSON-LD on index.html
    expect(findings.some(f => f.ruleId === 'DIR_JSONLD_SYNTAX_ERROR' && f.filePath === 'index.html' && f.severity === 'CRITICAL')).toBe(true);
    // 4. Duplicate <title> across pricing/index.html & features/index.html
    expect(findings.some(f => f.ruleId === 'DIR_DUPLICATE_TITLE' && f.filePath === 'pricing/index.html')).toBe(true);
    expect(findings.some(f => f.ruleId === 'DIR_DUPLICATE_TITLE' && f.filePath === 'features/index.html')).toBe(true);
    // 5. Missing canonical & incomplete OG on pricing/index.html
    expect(findings.some(f => f.ruleId === 'DIR_CANONICAL_MISSING' && f.filePath === 'pricing/index.html')).toBe(true);
    expect(findings.some(f => f.ruleId === 'DIR_OPENGRAPH_INCOMPLETE' && f.filePath === 'pricing/index.html' && f.evidence.includes('og:image'))).toBe(true);
    // 6. Built indexable route /unlisted/ missing from sitemap.xml
    expect(findings.some(f => f.ruleId === 'DIR_SITEMAP_ROUTE_MISSING' && f.filePath === 'unlisted/index.html' && f.route === '/unlisted/')).toBe(true);

    // Markdown output + step summary contain severity, rule IDs, and file paths
    expect(cliCrit.stdout).toContain('DIR_META_NOINDEX');
    expect(cliCrit.stdout).toContain('pricing/index.html');
    expect(fs.readFileSync(summaryFile, 'utf8')).toContain('DIR_ROBOTS_DISALLOW_ALL');

    // --fail-on none exits 0 even with critical defects
    const cliNone = await runSitefixCheck(['--dir', buildDir, '--fail-on', 'none']);
    expect(cliNone.exitCode).toBe(0);
    expect(cliNone.criticalCount).toBeGreaterThanOrEqual(3);
  });

  it('3) flags invalid XML sitemap.xml as CRITICAL and respects --max-pages cap safely', async () => {
    const buildDir = makeTempDir('sitefix-xml-maxpages-');
    for (const slug of ['p1', 'p2', 'p3']) {
      fs.mkdirSync(path.join(buildDir, slug), { recursive: true });
      fs.writeFileSync(
        path.join(buildDir, slug, 'index.html'),
        makeHtmlPage({
          title: `Page ${slug} Unique Title For Scan`,
          description: `Unique description for ${slug} exceeding fifty characters cleanly.`,
          canonical: `https://example.com/${slug}/`,
          ogTitle: `OG ${slug}`,
          ogDescription: `OG desc ${slug}`,
          ogImage: `https://example.com/${slug}.png`
        }),
        'utf8'
      );
    }
    fs.writeFileSync(path.join(buildDir, 'robots.txt'), 'User-agent: *\nAllow: /\n', 'utf8');
    // Unclosed <loc> / </urlset> invalid XML
    fs.writeFileSync(
      path.join(buildDir, 'sitemap.xml'),
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://example.com/p1/</url></urlset>',
      'utf8'
    );

    const res = await runSitefixCheck([
      '--dir',
      buildDir,
      '--max-pages',
      '2',
      '--fail-on',
      'critical',
      '--format',
      'json'
    ]);
    expect(res.exitCode).toBe(1);
    const parsed = JSON.parse(res.stdout);
    expect(parsed.pagesScanned).toBe(2);
    expect(parsed.totalHtmlFilesDiscovered).toBe(3);
    expect(parsed.truncated).toBe(true);
    expect(parsed.findings.some((f: any) => f.ruleId === 'DIR_SITEMAP_INVALID_XML' && f.severity === 'CRITICAL')).toBe(true);
  });

  it('4) preserves backwards compatibility for --html-file, live URL auth gate, action-dist/cli.mjs, and action.yml', async () => {
    const htmlDir = makeTempDir('sitefix-compat-');
    const htmlFile = path.join(htmlDir, 'landing.html');
    fs.writeFileSync(
      htmlFile,
      makeHtmlPage({
        title: 'Compatible Landing Page Title QA',
        description: 'Compatible single-file local scan verification with valid description length.',
        canonical: 'https://compat.example/landing.html',
        ogTitle: 'Compat OG',
        ogDescription: 'Compat OG Desc',
        ogImage: 'https://compat.example/og.png'
      }),
      'utf8'
    );

    // Live URL mode without --confirm-authorized still fails closed with exit 2
    const unauth = await runSitefixCheck(['https://compat.example/'], undefined, {});
    expect(unauth.exitCode).toBe(2);
    expect(unauth.stderr).toContain(AUTHORIZATION_REQUIRED_MESSAGE);

    // Existing --html-file + --json + --fail-on-critical still works identically
    const singleFileRes = await runSitefixCheck([
      'https://compat.example/landing.html',
      '--confirm-authorized',
      '--html-file',
      htmlFile,
      '--json',
      '--fail-on-critical'
    ]);
    expect(singleFileRes.exitCode).toBe(0);
    const parsedSingle = JSON.parse(singleFileRes.stdout);
    expect(parsedSingle.executionMode).toBe('LOCAL');
    expect(parsedSingle.criticalCount).toBe(0);

    // CLI arg parser supports both old and new flags cleanly
    const parsedFlags = parseCliArgs([
      '--dir',
      htmlDir,
      '--base-url',
      'https://compat.example',
      '--max-pages',
      '25',
      '--format',
      'markdown',
      '--fail-on',
      'warning'
    ]);
    expect(parsedFlags.dir).toBe(htmlDir);
    expect(parsedFlags.baseUrl).toBe('https://compat.example');
    expect(parsedFlags.maxPages).toBe(25);
    expect(parsedFlags.format).toBe('markdown');
    expect(parsedFlags.failOn).toBe('warning');

    // Execute standalone zero-node_modules action-dist/cli.mjs --dir from an isolated temp directory
    const isolatedDir = makeTempDir('sitefix-isolated-dir-cli-');
    const isolatedBundle = path.join(isolatedDir, 'cli.mjs');
    const targetBuild = path.join(isolatedDir, 'dist');
    fs.mkdirSync(targetBuild, { recursive: true });
    fs.copyFileSync(path.join(REPO_ROOT, 'action-dist', 'cli.mjs'), isolatedBundle);
    fs.writeFileSync(
      path.join(targetBuild, 'index.html'),
      makeHtmlPage({
        title: 'Standalone Action Dir Scan Page',
        description: 'Zero-dependency standalone action-dist bundle scanning dist build dir.',
        canonical: 'https://isolated-dir.example/',
        ogTitle: 'Standalone Action',
        ogDescription: 'Offline scan.',
        ogImage: 'https://isolated-dir.example/og.png',
        robotsMeta: 'noindex'
      }),
      'utf8'
    );
    fs.writeFileSync(path.join(targetBuild, 'robots.txt'), 'User-agent: *\nAllow: /\n', 'utf8');
    fs.writeFileSync(
      path.join(targetBuild, 'sitemap.xml'),
      '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://isolated-dir.example/</loc></url></urlset>',
      'utf8'
    );

    const runIsolated = spawnSync(
      'node',
      [isolatedBundle, '--dir', targetBuild, '--base-url', 'https://isolated-dir.example', '--fail-on', 'critical', '--format', 'json'],
      { cwd: isolatedDir, encoding: 'utf8', env: { PATH: process.env.PATH } }
    );
    expect(runIsolated.status).toBe(1);
    const isolatedJson = JSON.parse(runIsolated.stdout);
    expect(isolatedJson.summary.criticalCount).toBe(1);
    expect(isolatedJson.findings[0].ruleId).toBe('DIR_META_NOINDEX');

    // Also test clean isolated pass via execFile
    fs.writeFileSync(
      path.join(targetBuild, 'index.html'),
      makeHtmlPage({
        title: 'Standalone Clean Build Scan Page',
        description: 'Zero-dependency standalone action-dist bundle passing cleanly offline.',
        canonical: 'https://isolated-dir.example/',
        ogTitle: 'Standalone Clean',
        ogDescription: 'Offline clean.',
        ogImage: 'https://isolated-dir.example/og.png'
      }),
      'utf8'
    );
    const { stdout: cleanBundleOut } = await execFileAsync(
      'node',
      [isolatedBundle, '--dir', targetBuild, '--base-url', 'https://isolated-dir.example', '--fail-on', 'warning', '--format', 'json'],
      { cwd: isolatedDir, encoding: 'utf8', env: { PATH: process.env.PATH } }
    );
    const cleanBundleJson = JSON.parse(cleanBundleOut);
    expect(cleanBundleJson.summary.status).toBe('PASS');

    // action.yml exposes all new pre-deploy inputs and outputs while preserving legacy contract
    const actionYml = fs.readFileSync(path.join(REPO_ROOT, 'action.yml'), 'utf8');
    for (const token of [
      'build-dir:',
      'html-file:',
      'base-url:',
      'fail-on:',
      'config:',
      'max-pages:',
      'critical-count:',
      'warning-count:',
      'pages-scanned:',
      'status:',
      'report-path:',
      'GITHUB_STEP_SUMMARY'
    ]) {
      expect(actionYml).toContain(token);
    }
  });

  it('5. supports intentional exclusions via --ignore-route, --ignore-rule, and sitefix.config.json while still failing on unignored critical defects', async () => {
    const buildDir = makeTempDir('sitefix-exclusions-');
    const baseUrl = 'https://exclusions.example';

    fs.mkdirSync(path.join(buildDir, 'about'), { recursive: true });
    fs.mkdirSync(path.join(buildDir, 'tools', 'calculator'), { recursive: true });

    fs.writeFileSync(
      path.join(buildDir, 'index.html'),
      makeHtmlPage({
        title: 'Exclusions Example Home Page',
        description: 'Valid home page with canonical and complete Open Graph metadata for exclusion testing.',
        canonical: `${baseUrl}/`,
        ogTitle: 'Exclusions Home',
        ogDescription: 'Home page OG description.',
        ogImage: `${baseUrl}/og.png`
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(buildDir, 'about', 'index.html'),
      makeHtmlPage({
        title: 'About Exclusions Example Page',
        description: 'Valid about page with unique title and description for exclusion verification.',
        canonical: `${baseUrl}/about/`,
        ogTitle: 'About Exclusions',
        ogDescription: 'About page OG description.',
        ogImage: `${baseUrl}/og-about.png`
      }),
      'utf8'
    );
    // Intentional noindex staging/utility page under /tools/*
    fs.writeFileSync(
      path.join(buildDir, 'tools', 'calculator', 'index.html'),
      makeHtmlPage({
        title: 'Internal Calculator Utility Tool',
        description: 'Intentional noindex utility page excluded via ignoreRoutes in CI.',
        canonical: `${baseUrl}/tools/calculator/`,
        ogTitle: 'Calculator Utility',
        ogDescription: 'Utility page OG description.',
        ogImage: `${baseUrl}/og-calc.png`,
        robotsMeta: 'noindex, nofollow'
      }),
      'utf8'
    );
    fs.writeFileSync(path.join(buildDir, 'robots.txt'), 'User-agent: *\nAllow: /\n', 'utf8');
    fs.writeFileSync(
      path.join(buildDir, 'sitemap.xml'),
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
        `  <url><loc>${baseUrl}/</loc></url>`,
        `  <url><loc>${baseUrl}/about/</loc></url>`,
        '</urlset>'
      ].join('\n'),
      'utf8'
    );

    // Without exclusions, default --dir fails on intentional noindex (exitCode 1)
    const unexcludedFail = await runSitefixCheck(['--dir', buildDir, '--base-url', baseUrl, '--format', 'json']);
    expect(unexcludedFail.exitCode).toBe(1);
    const unexcludedJson = JSON.parse(unexcludedFail.stdout);
    expect(unexcludedJson.summary.criticalCount).toBe(1);
    expect(unexcludedJson.summary.suppressedCount).toBe(0);

    // With --ignore-route '/tools/*', intentional noindex is suppressed cleanly (exitCode 0)
    const suppressedPass = await runSitefixCheck([
      '--dir',
      buildDir,
      '--base-url',
      baseUrl,
      '--ignore-route',
      '/tools/*',
      '--format',
      'json'
    ]);
    expect(suppressedPass.exitCode).toBe(0);
    const suppressedJson = JSON.parse(suppressedPass.stdout);
    expect(suppressedJson.summary.criticalCount).toBe(0);
    expect(suppressedJson.summary.suppressedCount).toBeGreaterThanOrEqual(1);
    expect(suppressedJson.appliedExclusions.ignoreRoutes).toContain('/tools/*');
    expect(formatDirectoryScanMarkdown(suppressedJson)).toContain(`Suppressed: \`${suppressedJson.summary.suppressedCount}\``);
    expect(formatDirectoryScanText(suppressedJson)).toContain(`Suppressed: ${suppressedJson.summary.suppressedCount}`);

    // Now inject an UNIGNORED critical defect (broken JSON-LD) on /about/index.html
    fs.writeFileSync(
      path.join(buildDir, 'about', 'index.html'),
      makeHtmlPage({
        title: 'About Exclusions Example Page',
        description: 'Valid about page with unique title and description for exclusion verification.',
        canonical: `${baseUrl}/about/`,
        ogTitle: 'About Exclusions',
        ogDescription: 'About page OG description.',
        ogImage: `${baseUrl}/og-about.png`,
        jsonLdRaw: '{ "broken": true '
      }),
      'utf8'
    );

    // Ignoring /tools/* still fails CI on unignored critical defect on /about/
    const partialIgnoreFail = await runSitefixCheck([
      '--dir',
      buildDir,
      '--base-url',
      baseUrl,
      '--ignore-route',
      '/tools/*',
      '--format',
      'json'
    ]);
    expect(partialIgnoreFail.exitCode).toBe(1);
    const partialJson = JSON.parse(partialIgnoreFail.stdout);
    expect(partialJson.summary.criticalCount).toBe(1);
    expect(partialJson.findings[0].ruleId).toBe('DIR_JSONLD_SYNTAX_ERROR');
    expect(partialJson.summary.suppressedCount).toBeGreaterThanOrEqual(1);

    // Explicit sitefix.config.json (--config) with ignoreRoutes + ignoreRules
    const configPath = path.join(makeTempDir('sitefix-config-'), 'sitefix.config.json');
    fs.writeFileSync(
      configPath,
      JSON.stringify({
        baseUrl,
        failOn: 'critical',
        ignoreRoutes: ['/tools/*'],
        ignoreRules: ['DIR_JSONLD_SYNTAX_ERROR']
      }),
      'utf8'
    );
    const configPass = await runSitefixCheck(['--dir', buildDir, '--config', configPath, '--format', 'json']);
    expect(configPass.exitCode).toBe(0);
    const configJson = JSON.parse(configPass.stdout);
    expect(configJson.summary.criticalCount).toBe(0);
    expect(configJson.summary.suppressedCount).toBeGreaterThanOrEqual(2);
    expect(configJson.appliedExclusions.ignoreRules).toContain('DIR_JSONLD_SYNTAX_ERROR');

    // Auto-discovered sitefix.config.json inside buildDir when --config is omitted
    fs.writeFileSync(
      path.join(buildDir, 'sitefix.config.json'),
      JSON.stringify({
        ignoreRoutes: ['/tools/*'],
        ignoreRules: ['DIR_JSONLD_SYNTAX_ERROR']
      }),
      'utf8'
    );
    const autoConfigPass = await runSitefixCheck(['--dir', buildDir, '--base-url', baseUrl, '--format', 'json']);
    expect(autoConfigPass.exitCode).toBe(0);
    const autoConfigJson = JSON.parse(autoConfigPass.stdout);
    expect(autoConfigJson.summary.criticalCount).toBe(0);
    expect(autoConfigJson.summary.suppressedCount).toBeGreaterThanOrEqual(2);
  });

  it('6. enforces exact action.yml build-dir CLI flags: repo-root sitefix.config.json auto-discovery, explicit --config, $GITHUB_STEP_SUMMARY, and fail-on critical exit codes', async () => {
    const repoRootTmp = makeTempDir('sitefix-action-e2e-');
    const actionBundle = path.join(repoRootTmp, 'action-cli.mjs');
    const buildDir = path.join(repoRootTmp, 'dist');
    const summaryFailFile = path.join(repoRootTmp, 'step-summary-fail.md');
    const reportFailFile = path.join(repoRootTmp, 'report-fail.json');
    const summaryPassFile = path.join(repoRootTmp, 'step-summary-pass.md');
    const reportPassFile = path.join(repoRootTmp, 'report-pass.json');
    const baseUrl = 'https://action-e2e.example';

    fs.copyFileSync(path.join(REPO_ROOT, 'action-dist', 'cli.mjs'), actionBundle);
    fs.mkdirSync(path.join(buildDir, 'tools', 'site-audit'), { recursive: true });
    fs.mkdirSync(path.join(buildDir, 'pricing'), { recursive: true });

    // Repo root sitefix.config.json intentionally excludes legacy /tools/site-audit/*
    fs.writeFileSync(
      path.join(repoRootTmp, 'sitefix.config.json'),
      JSON.stringify({ ignoreRoutes: ['/tools/site-audit/*'] }, null, 2),
      'utf8'
    );

    fs.writeFileSync(
      path.join(buildDir, 'index.html'),
      makeHtmlPage({
        title: 'Action E2E Home Page',
        description: 'Clean home page with complete SEO metadata for GitHub Action gate check.',
        canonical: `${baseUrl}/`,
        ogTitle: 'Action E2E Home',
        ogDescription: 'Action E2E home OG description.',
        ogImage: `${baseUrl}/og.png`
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(buildDir, 'tools', 'site-audit', 'index.html'),
      makeHtmlPage({
        title: 'SiteFix Intentional Noindex Route',
        description: 'Legacy interactive route intentionally marked noindex and excluded via repo-root sitefix.config.json.',
        canonical: `${baseUrl}/tools/site-audit/`,
        ogTitle: 'SiteFix Route',
        ogDescription: 'Intentional noindex route.',
        ogImage: `${baseUrl}/og-tool.png`,
        robotsMeta: 'noindex, nofollow'
      }),
      'utf8'
    );
    // Unignored critical defect on /pricing/
    fs.writeFileSync(
      path.join(buildDir, 'pricing', 'index.html'),
      makeHtmlPage({
        title: 'Pricing Broken Page',
        description: 'Pricing page with accidental staging noindex that must fail CI.',
        canonical: `${baseUrl}/pricing/`,
        ogTitle: 'Pricing',
        ogDescription: 'Pricing OG.',
        ogImage: `${baseUrl}/og-pricing.png`,
        robotsMeta: 'noindex'
      }),
      'utf8'
    );
    fs.writeFileSync(path.join(buildDir, 'robots.txt'), 'User-agent: *\nAllow: /\n', 'utf8');
    fs.writeFileSync(
      path.join(buildDir, 'sitemap.xml'),
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
        `  <url><loc>${baseUrl}/</loc></url>`,
        `  <url><loc>${baseUrl}/pricing/</loc></url>`,
        '</urlset>'
      ].join('\n'),
      'utf8'
    );

    // Exact action.yml build-dir CLI invocation flags -> must FAIL (exit 1) due to unignored /pricing/ noindex
    const failRun = spawnSync(
      'node',
      [
        actionBundle,
        '--source', 'action',
        '--api-url', 'https://ai-marketing-organization.onrender.com',
        '--format', 'json',
        '--report-file', reportFailFile,
        '--summary-file', summaryFailFile,
        '--fail-on', 'critical',
        '--dir', 'dist',
        '--max-pages', '100',
        '--base-url', baseUrl
      ],
      { cwd: repoRootTmp, encoding: 'utf8', env: { PATH: process.env.PATH } }
    );
    expect(failRun.status).toBe(1);
    const failReport = JSON.parse(fs.readFileSync(reportFailFile, 'utf8'));
    expect(failReport.summary.criticalCount).toBe(1);
    expect(failReport.summary.suppressedCount).toBeGreaterThanOrEqual(1);
    expect(failReport.findings[0].route).toBe('/pricing/');
    expect(failReport.findings[0].ruleId).toBe('DIR_META_NOINDEX');
    const failSummaryMd = fs.readFileSync(summaryFailFile, 'utf8');
    expect(failSummaryMd).toContain('FAIL');
    expect(failSummaryMd).toContain('DIR_META_NOINDEX');
    expect(failSummaryMd).toContain(`Suppressed: \`${failReport.summary.suppressedCount}\``);

    // Fix /pricing/ accidental noindex while keeping /tools/site-audit/* noindex suppressed via repo-root sitefix.config.json
    fs.writeFileSync(
      path.join(buildDir, 'pricing', 'index.html'),
      makeHtmlPage({
        title: 'Pricing Fixed Page',
        description: 'Pricing page now indexable with complete SEO metadata.',
        canonical: `${baseUrl}/pricing/`,
        ogTitle: 'Pricing',
        ogDescription: 'Pricing OG.',
        ogImage: `${baseUrl}/og-pricing.png`
      }),
      'utf8'
    );

    const passRun = spawnSync(
      'node',
      [
        actionBundle,
        '--source', 'action',
        '--api-url', 'https://ai-marketing-organization.onrender.com',
        '--format', 'json',
        '--report-file', reportPassFile,
        '--summary-file', summaryPassFile,
        '--fail-on', 'critical',
        '--dir', 'dist',
        '--max-pages', '100',
        '--base-url', baseUrl
      ],
      { cwd: repoRootTmp, encoding: 'utf8', env: { PATH: process.env.PATH } }
    );
    expect(passRun.status).toBe(0);
    const passReport = JSON.parse(fs.readFileSync(reportPassFile, 'utf8'));
    expect(passReport.summary.status).toBe('PASS');
    expect(passReport.summary.criticalCount).toBe(0);
    expect(passReport.summary.suppressedCount).toBeGreaterThanOrEqual(1);
    expect(passReport.appliedExclusions.ignoreRoutes).toContain('/tools/site-audit/*');
    const passSummaryMd = fs.readFileSync(summaryPassFile, 'utf8');
    expect(passSummaryMd).toContain('PASS (0 Defects)');
    expect(passSummaryMd).toContain(`Suppressed: \`${passReport.summary.suppressedCount}\``);

    // Explicit --config input overrides auto-discovery cleanly
    const customConfig = path.join(repoRootTmp, 'custom.sitefix.json');
    fs.writeFileSync(customConfig, JSON.stringify({ ignoreRoutes: [] }), 'utf8');
    const strictRun = spawnSync(
      'node',
      [
        actionBundle,
        '--source', 'action',
        '--format', 'json',
        '--fail-on', 'critical',
        '--dir', 'dist',
        '--config', customConfig,
        '--base-url', baseUrl
      ],
      { cwd: repoRootTmp, encoding: 'utf8', env: { PATH: process.env.PATH } }
    );
    expect(strictRun.status).toBe(1);
    const strictJson = JSON.parse(strictRun.stdout);
    expect(strictJson.summary.criticalCount).toBe(1);
    expect(strictJson.summary.suppressedCount).toBe(0);
  });
});
