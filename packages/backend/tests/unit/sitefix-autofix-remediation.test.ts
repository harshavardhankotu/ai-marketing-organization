import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  planAndApplyBuildFixes,
  scanBuildDirectory,
  formatBuildRemediationMarkdown,
  formatBuildRemediationText
} from '@ai-marketing/sitefix-core';
import { runSitefixCheck } from '../../../cli/src/cli.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

function makeFixtureHtml(opts: {
  title?: string;
  description?: string;
  canonical?: string;
  ogTitle?: string;
  ogDescription?: string;
  ogImage?: string;
  robotsMeta?: string;
  extraScript?: string;
  body?: string;
}): string {
  const headParts: string[] = ['<meta charset="utf-8">'];
  if (opts.title !== undefined) headParts.push(`<title>${opts.title}</title>`);
  if (opts.description !== undefined) headParts.push(`<meta name="description" content="${opts.description}">`);
  if (opts.canonical !== undefined) headParts.push(`<link rel="canonical" href="${opts.canonical}">`);
  if (opts.robotsMeta !== undefined) headParts.push(`<meta name="robots" content="${opts.robotsMeta}">`);
  if (opts.ogTitle !== undefined) headParts.push(`<meta property="og:title" content="${opts.ogTitle}">`);
  if (opts.ogDescription !== undefined) headParts.push(`<meta property="og:description" content="${opts.ogDescription}">`);
  if (opts.ogImage !== undefined) headParts.push(`<meta property="og:image" content="${opts.ogImage}">`);
  if (opts.extraScript) headParts.push(opts.extraScript);
  return [
    '<!doctype html>',
    '<html lang="en">',
    '<head>',
    ...headParts.map(p => `  ${p}`),
    '</head>',
    '<body>',
    `  ${opts.body || '<h1>SiteFix Auto-Fix Page</h1><p>Deterministic static content paragraph with technical launch metadata details.</p>'}`,
    '</body>',
    '</html>',
    ''
  ].join('\n');
}

describe('SiteFix Guard Capability 2 — Deterministic Auto-Fix Engine & Opt-In Fix PRs', () => {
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

  it('1) --dry-run (default) leaves all fixture files untouched while outputting unified diffs and projected verification delta', async () => {
    const staticDir = makeTempDir('sitefix-fix-dryrun-');
    const baseUrl = 'https://dryrun-remed.example';

    fs.mkdirSync(path.join(staticDir, 'about'), { recursive: true });
    const indexHtmlBefore = makeFixtureHtml({
      title: 'Dry Run Home Page — SiteFix',
      ogImage: `${baseUrl}/og-home.png`
    });
    const aboutHtmlBefore = makeFixtureHtml({
      title: 'About Dry Run Engineering',
      ogImage: `${baseUrl}/og-about.png`
    });
    fs.writeFileSync(path.join(staticDir, 'index.html'), indexHtmlBefore, 'utf8');
    fs.writeFileSync(path.join(staticDir, 'about', 'index.html'), aboutHtmlBefore, 'utf8');

    const dryCli = await runSitefixCheck([
      'fix',
      '--dir',
      staticDir,
      '--base-url',
      baseUrl,
      '--format',
      'json'
    ]);
    expect(dryCli.exitCode).toBe(0);
    const result = JSON.parse(dryCli.stdout);

    expect(result.mode).toBe('DRY_RUN');
    expect(result.verificationMode).toBe('PROJECTED_DRY_RUN');
    expect(result.wroteFiles).toBe(false);
    expect(result.appliedFixes.length).toBe(4);
    expect(result.appliedFixes.every((f: any) => f.action === 'PLANNED_DRY_RUN')).toBe(true);
    expect(result.unifiedDiff).toContain('--- a/index.html');
    expect(result.unifiedDiff).toContain('--- /dev/null');
    expect(result.unifiedDiff).toContain('+++ b/robots.txt');
    expect(result.unifiedDiff).toContain('+++ b/sitemap.xml');
    expect(result.beforeSummary.totalFindings).toBeGreaterThan(0);
    expect(result.afterSummary.totalFindings).toBe(0);

    // Zero filesystem mutations under default dry-run
    expect(fs.existsSync(path.join(staticDir, 'robots.txt'))).toBe(false);
    expect(fs.existsSync(path.join(staticDir, 'sitemap.xml'))).toBe(false);
    expect(fs.readFileSync(path.join(staticDir, 'index.html'), 'utf8')).toBe(indexHtmlBefore);
    expect(fs.readFileSync(path.join(staticDir, 'about', 'index.html'), 'utf8')).toBe(aboutHtmlBefore);

    const mdText = formatBuildRemediationMarkdown(result);
    expect(mdText).toContain('Before -> After');
    const plainText = formatBuildRemediationText(result);
    expect(plainText).toContain('PLANNED_DRY_RUN');
  });

  it('2) --write creates robots.txt & sitemap.xml, injects canonical/description/OG into HTML without corruption, and re-scan proves defects drop to 0', async () => {
    const staticDir = makeTempDir('sitefix-fix-write-');
    const baseUrl = 'https://write-remed.example';

    fs.mkdirSync(path.join(staticDir, 'docs'), { recursive: true });
    fs.writeFileSync(
      path.join(staticDir, 'index.html'),
      makeFixtureHtml({
        title: 'Write Verify Launch Page — Quotes &amp; &lt;Escaped&gt; "Safe"',
        ogImage: `${baseUrl}/og.png`,
        extraScript: '<script type="application/ld+json">{"@context":"https://schema.org","@type":"WebSite","name":"WriteVerify"}</script>',
        body: '<main data-custom="keep-me"><h1>Launch Home</h1><p>Existing visible copy that must remain completely untouched after head injection.</p></main>'
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(staticDir, 'docs', 'index.html'),
      makeFixtureHtml({
        title: 'Documentation Portal — WriteVerify',
        ogImage: `${baseUrl}/og-docs.png`
      }),
      'utf8'
    );
    // Error template and ignored route should NOT be placed in sitemap.xml
    fs.writeFileSync(
      path.join(staticDir, '404.html'),
      makeFixtureHtml({
        title: '404 Not Found — WriteVerify',
        description: 'Requested page could not be located on WriteVerify static hosting.',
        canonical: `${baseUrl}/404.html`,
        ogTitle: '404 Not Found',
        ogDescription: 'Requested page could not be located on WriteVerify static hosting.',
        ogImage: `${baseUrl}/og-404.png`
      }),
      'utf8'
    );

    const fixCli = await runSitefixCheck([
      'fix',
      '--dir',
      staticDir,
      '--base-url',
      baseUrl,
      '--write',
      '--format',
      'json'
    ]);
    expect(fixCli.exitCode).toBe(0);
    const fixRes = JSON.parse(fixCli.stdout);

    expect(fixRes.mode).toBe('WRITE');
    expect(fixRes.verificationMode).toBe('DIRECT_DIRECTORY_RESCAN');
    expect(fixRes.wroteFiles).toBe(true);
    expect(fixRes.beforeSummary.totalFindings).toBeGreaterThanOrEqual(6);
    expect(fixRes.afterSummary.criticalCount).toBe(0);
    expect(fixRes.afterSummary.warningCount).toBe(0);
    expect(fixRes.afterSummary.status).toBe('PASS');
    expect(fixRes.verifiedResolvedRuleIds).toContain('DIR_ROBOTS_MISSING');
    expect(fixRes.verifiedResolvedRuleIds).toContain('DIR_SITEMAP_MISSING');
    expect(fixRes.verifiedResolvedRuleIds).toContain('DIR_CANONICAL_MISSING');
    expect(fixRes.verifiedResolvedRuleIds).toContain('DIR_META_DESCRIPTION_MISSING');
    expect(fixRes.verifiedResolvedRuleIds).toContain('DIR_OPENGRAPH_INCOMPLETE');

    // Verify generated robots.txt and sitemap.xml
    const robotsTxt = fs.readFileSync(path.join(staticDir, 'robots.txt'), 'utf8');
    expect(robotsTxt).toContain('Allow: /');
    expect(robotsTxt).toContain(`Sitemap: ${baseUrl}/sitemap.xml`);

    const sitemapXml = fs.readFileSync(path.join(staticDir, 'sitemap.xml'), 'utf8');
    expect(sitemapXml).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">');
    expect(sitemapXml).toContain(`<loc>${baseUrl}/</loc>`);
    expect(sitemapXml).toContain(`<loc>${baseUrl}/docs/</loc>`);
    expect(sitemapXml).not.toContain('404.html');

    // Existing body, JSON-LD, and HTML-escaped quotes must be preserved cleanly
    const updatedIndex = fs.readFileSync(path.join(staticDir, 'index.html'), 'utf8');
    expect(updatedIndex).toContain('<link rel="canonical" href="https://write-remed.example/">');
    expect(updatedIndex).toContain('og:title" content="Write Verify Launch Page — Quotes &amp; &lt;Escaped&gt; &quot;Safe&quot;"');
    expect(updatedIndex).toContain('<main data-custom="keep-me"><h1>Launch Home</h1>');
    expect(updatedIndex).toContain('"@type":"WebSite"');

    // Independent rescan confirms 0 defects, and second fix run is strictly idempotent (0 writes)
    const verifyRescan = await scanBuildDirectory(staticDir, { baseUrl });
    expect(verifyRescan.summary.totalFindings).toBe(0);

    const secondPass = await planAndApplyBuildFixes({
      buildDir: staticDir,
      baseUrl,
      write: true
    });
    expect(secondPass.appliedFixes.length).toBe(0);
    expect(secondPass.wroteFiles).toBe(false);
  });

  it('3) separates sourceDir from dist, flags framework routes MANUAL_PATCH_SUGGESTED, guards critical indexing flags, and rejects symlinks safely', async () => {
    const workspace = makeTempDir('sitefix-sep-source-');
    const buildDir = path.join(workspace, 'dist');
    const sourceDir = path.join(workspace, 'public');
    const baseUrl = 'https://sep-remed.example';

    fs.mkdirSync(path.join(buildDir, 'generated-route'), { recursive: true });
    fs.mkdirSync(sourceDir, { recursive: true });

    const distIndex = makeFixtureHtml({
      title: 'Home Page — Durable Root',
      ogImage: `${baseUrl}/og.png`
    });
    const distGenerated = makeFixtureHtml({
      title: 'Framework Generated Route Page',
      ogImage: `${baseUrl}/og-gen.png`
    });

    // index.html exists in BOTH dist/ and public/; generated-route ONLY exists in dist/
    fs.writeFileSync(path.join(buildDir, 'index.html'), distIndex, 'utf8');
    fs.writeFileSync(path.join(sourceDir, 'index.html'), distIndex, 'utf8');
    fs.writeFileSync(path.join(buildDir, 'generated-route', 'index.html'), distGenerated, 'utf8');

    // Intentional/accidental noindex file in public + dist should NOT flip unless --fix-critical-indexing is set
    fs.mkdirSync(path.join(buildDir, 'staging'), { recursive: true });
    fs.mkdirSync(path.join(sourceDir, 'staging'), { recursive: true });
    const stagingHtml = makeFixtureHtml({
      title: 'Staging Route Check',
      description: 'Staging page description over fifty characters for clean validation.',
      canonical: `${baseUrl}/staging/`,
      ogTitle: 'Staging Route',
      ogDescription: 'Staging page description over fifty characters for clean validation.',
      ogImage: `${baseUrl}/og-staging.png`,
      robotsMeta: 'noindex, nofollow'
    });
    fs.writeFileSync(path.join(buildDir, 'staging', 'index.html'), stagingHtml, 'utf8');
    fs.writeFileSync(path.join(sourceDir, 'staging', 'index.html'), stagingHtml, 'utf8');

    const guardedRun = await planAndApplyBuildFixes({
      buildDir,
      sourceDir,
      baseUrl,
      write: true,
      fixCriticalIndexing: false
    });

    expect(guardedRun.verificationMode).toBe('UNREBUILT_BUILD_RESCAN');
    expect(guardedRun.verificationStatus).toBe('APPLIED_TO_SOURCE_REBUILD_REQUIRED');
    expect(guardedRun.verifiedResolvedRuleIds).toEqual([]);
    expect(guardedRun.appliedToSourceRuleIds).toContain('DIR_ROBOTS_MISSING');
    expect(guardedRun.appliedToSourceRuleIds).toContain('DIR_SITEMAP_MISSING');
    expect(guardedRun.modifiedFiles.length).toBeGreaterThanOrEqual(3);
    // Durable files written into public/, NOT dist/
    expect(fs.existsSync(path.join(sourceDir, 'robots.txt'))).toBe(true);
    expect(fs.existsSync(path.join(sourceDir, 'sitemap.xml'))).toBe(true);
    expect(fs.existsSync(path.join(buildDir, 'robots.txt'))).toBe(false);
    expect(fs.readFileSync(path.join(buildDir, 'index.html'), 'utf8')).toBe(distIndex);

    // Framework-generated route must emit MANUAL_PATCH_SUGGESTED
    expect(
      guardedRun.manualSuggestions.some(
        s => s.status === 'MANUAL_PATCH_SUGGESTED' && s.reason === 'FRAMEWORK_GENERATED_ROUTE' && s.route === '/generated-route/'
      )
    ).toBe(true);

    // noindex remains untouched without --fix-critical-indexing, emitting a proposal
    expect(fs.readFileSync(path.join(sourceDir, 'staging', 'index.html'), 'utf8')).toContain('noindex');
    expect(
      guardedRun.manualSuggestions.some(
        s => s.ruleId === 'DIR_META_NOINDEX' && s.requiresFlag === '--fix-critical-indexing'
      )
    ).toBe(true);

    // Passing fixCriticalIndexing: true updates durable source file; without rebuildCmd it honestly stays APPLIED_TO_SOURCE_REBUILD_REQUIRED
    const unlockedRun = await planAndApplyBuildFixes({
      buildDir,
      sourceDir,
      baseUrl,
      write: true,
      fixCriticalIndexing: true
    });
    expect(fs.readFileSync(path.join(sourceDir, 'staging', 'index.html'), 'utf8')).toContain('index, follow');
    expect(unlockedRun.verificationStatus).toBe('APPLIED_TO_SOURCE_REBUILD_REQUIRED');
    expect(unlockedRun.appliedToSourceRuleIds).toContain('DIR_META_NOINDEX');
    expect(unlockedRun.verifiedResolvedRuleIds).toEqual([]);

    // Symlink safety: symlinked root or symlinked file in sourceDir is rejected safely without writing target
    const outsideTarget = path.join(makeTempDir('sitefix-outside-'), 'secret.txt');
    fs.writeFileSync(outsideTarget, 'DO_NOT_MODIFY', 'utf8');
    const symlinkTarget = path.join(sourceDir, 'evil-robots.txt');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(outsideTarget, path.join(sourceDir, 'symlink-dir'), 'dir');
      symlinkCreated = true;
    } catch {
      // Windows developer mode disabled: test path traversal error via null byte / non-existent escaping
    }
    if (symlinkCreated) {
      await expect(
        planAndApplyBuildFixes({ buildDir: path.join(sourceDir, 'symlink-dir'), baseUrl, write: true })
      ).rejects.toThrow(/SYMLINK_REJECTED/);
    }
    expect(fs.existsSync(symlinkTarget)).toBe(false);
    expect(fs.readFileSync(outsideTarget, 'utf8')).toBe('DO_NOT_MODIFY');
    await expect(
      planAndApplyBuildFixes({ buildDir: `${workspace}\0bad`, baseUrl, write: true })
    ).rejects.toThrow(/INVALID_BUILD_DIRECTORY_PATH/);
  });

  it('4) runs action-dist/cli.mjs fix from isolated zero-node_modules dir and verifies action.yml opt-in auto-pr guardrails', () => {
    const isolatedRoot = makeTempDir('sitefix-isolated-fix-');
    const bundlePath = path.join(isolatedRoot, 'cli.mjs');
    const staticDir = path.join(isolatedRoot, 'public');
    const baseUrl = 'https://isolated-fix.example';

    fs.copyFileSync(path.join(REPO_ROOT, 'action-dist', 'cli.mjs'), bundlePath);
    fs.mkdirSync(staticDir, { recursive: true });
    fs.writeFileSync(
      path.join(staticDir, 'index.html'),
      makeFixtureHtml({
        title: 'Isolated Auto-Fix Landing Page',
        ogImage: `${baseUrl}/og.png`
      }),
      'utf8'
    );

    const dryOut = spawnSync(
      'node',
      [bundlePath, 'fix', '--dir', staticDir, '--base-url', baseUrl, '--format', 'json'],
      { cwd: isolatedRoot, encoding: 'utf8', env: { PATH: process.env.PATH } }
    );
    expect(dryOut.status).toBe(0);
    const dryJson = JSON.parse(dryOut.stdout);
    expect(dryJson.mode).toBe('DRY_RUN');
    expect(fs.existsSync(path.join(staticDir, 'robots.txt'))).toBe(false);

    const writeOut = spawnSync(
      'node',
      [bundlePath, 'fix', '--dir', staticDir, '--base-url', baseUrl, '--write', '--format', 'json'],
      { cwd: isolatedRoot, encoding: 'utf8', env: { PATH: process.env.PATH } }
    );
    expect(writeOut.status).toBe(0);
    const writeJson = JSON.parse(writeOut.stdout);
    expect(writeJson.mode).toBe('WRITE');
    expect(writeJson.afterSummary.status).toBe('PASS');
    expect(writeJson.afterSummary.totalFindings).toBe(0);

    // Confirm action.yml has opt-in auto-pr (default false) & never pushes to main
    const actionYml = fs.readFileSync(path.join(REPO_ROOT, 'action.yml'), 'utf8');
    for (const token of [
      'auto-pr:',
      "default: 'false'",
      'source-dir:',
      'rebuild-cmd:',
      'pr-branch-prefix:',
      'github-token:',
      'Before -> After',
      'modifiedFiles',
      'git add -- "$rel_file"',
      '--force-with-lease',
      'gh pr list',
      'gh pr edit',
      'gh pr create',
      'Refusing to commit directly to protected branch'
    ]) {
      expect(actionYml).toContain(token);
    }
    expect(actionYml).not.toContain('git add -A');
  });

  it('5) verifies real --rebuild-cmd syncs public -> dist, refuses generic filler copy (CONTENT_REQUIRED), and enforces scoped ignoreRuleRoutes', async () => {
    // 5a. Real distinct public/ + dist/ with rebuild script copying public/ -> dist/
    const workspace = makeTempDir('sitefix-rebuild-e2e-');
    const sourceDir = path.join(workspace, 'public');
    const buildDir = path.join(workspace, 'dist');
    const copyScript = path.join(workspace, 'rebuild.cjs');
    const baseUrl = 'https://rebuild-verify.example';

    fs.mkdirSync(sourceDir, { recursive: true });
    fs.mkdirSync(buildDir, { recursive: true });

    const srcIndex = makeFixtureHtml({
      title: 'Rebuild E2E Product Landing Page',
      ogImage: `${baseUrl}/og.png`
    });
    fs.writeFileSync(path.join(sourceDir, 'index.html'), srcIndex, 'utf8');
    fs.writeFileSync(path.join(buildDir, 'index.html'), srcIndex, 'utf8');
    fs.writeFileSync(
      copyScript,
      `const fs = require('fs'); const path = require('path'); fs.cpSync(${JSON.stringify(sourceDir)}, ${JSON.stringify(buildDir)}, { recursive: true, force: true });`,
      'utf8'
    );

    const rebuiltCli = await runSitefixCheck([
      'fix',
      '--dir',
      buildDir,
      '--source-dir',
      sourceDir,
      '--rebuild-cmd',
      `node "${copyScript}"`,
      '--base-url',
      baseUrl,
      '--write',
      '--format',
      'json'
    ]);
    expect(rebuiltCli.exitCode).toBe(0);
    const rebuiltJson = JSON.parse(rebuiltCli.stdout);
    expect(rebuiltJson.rebuildExecuted).toBe(true);
    expect(rebuiltJson.verificationStatus).toBe('VERIFIED_IN_BUILD');
    expect(rebuiltJson.verificationMode).toBe('REBUILT_DIRECTORY_RESCAN');
    expect(rebuiltJson.afterSummary.totalFindings).toBe(0);
    expect(rebuiltJson.afterSummary.status).toBe('PASS');
    expect(fs.existsSync(path.join(buildDir, 'robots.txt'))).toBe(true);
    expect(fs.existsSync(path.join(buildDir, 'sitemap.xml'))).toBe(true);

    // 5b. Zero fabricated metadata: thin HTML with insufficient genuine text emits CONTENT_REQUIRED instead of filler
    const thinDir = makeTempDir('sitefix-thin-content-');
    const thinHtml = '<!doctype html><html><head></head><body><h1>Hi</h1></body></html>\n';
    fs.writeFileSync(path.join(thinDir, 'index.html'), thinHtml, 'utf8');
    fs.writeFileSync(path.join(thinDir, 'robots.txt'), 'User-agent: *\nAllow: /\n', 'utf8');
    fs.writeFileSync(
      path.join(thinDir, 'sitemap.xml'),
      `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${baseUrl}/</loc></url></urlset>`,
      'utf8'
    );

    const thinFix = await planAndApplyBuildFixes({
      buildDir: thinDir,
      baseUrl,
      write: true
    });
    const patchedThinHtml = fs.readFileSync(path.join(thinDir, 'index.html'), 'utf8');
    expect(patchedThinHtml).not.toContain('Welcome to our website');
    expect(patchedThinHtml).not.toContain('Technical overview, page metadata');
    expect(patchedThinHtml).not.toContain('<meta name="description"');
    expect(patchedThinHtml).not.toContain('<title>');
    expect(thinFix.manualSuggestions.some(s => s.reason === 'CONTENT_REQUIRED')).toBe(true);

    // 5c. Route + rule scoped suppressions (ignoreRuleRoutes) suppress ONLY the named rule on that route
    const scopedDir = makeTempDir('sitefix-scoped-rules-');
    fs.mkdirSync(path.join(scopedDir, 'tools', 'site-audit'), { recursive: true });
    fs.writeFileSync(
      path.join(scopedDir, 'index.html'),
      makeFixtureHtml({
        title: 'Scoped Rules Home Page — Clean Metadata',
        description: 'Clean home page description exceeding fifty characters cleanly.',
        canonical: `${baseUrl}/`,
        ogTitle: 'Scoped Rules Home',
        ogDescription: 'Clean home page description exceeding fifty characters cleanly.',
        ogImage: `${baseUrl}/og.png`
      }),
      'utf8'
    );
    // Intentional noindex + broken JSON-LD on /tools/site-audit/
    fs.writeFileSync(
      path.join(scopedDir, 'tools', 'site-audit', 'index.html'),
      makeFixtureHtml({
        title: 'SiteFix Audit Tool',
        description: 'Audit tool description exceeding fifty characters cleanly.',
        canonical: `${baseUrl}/tools/site-audit/`,
        ogTitle: 'SiteFix Audit Tool',
        ogDescription: 'Audit tool description exceeding fifty characters cleanly.',
        ogImage: `${baseUrl}/og-audit.png`,
        robotsMeta: 'noindex, nofollow',
        extraScript: '<script type="application/ld+json">{ invalid json syntax </script>'
      }),
      'utf8'
    );
    fs.writeFileSync(path.join(scopedDir, 'robots.txt'), 'User-agent: *\nAllow: /\n', 'utf8');
    fs.writeFileSync(
      path.join(scopedDir, 'sitemap.xml'),
      `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>${baseUrl}/</loc></url></urlset>`,
      'utf8'
    );

    const scopedReport = await scanBuildDirectory(scopedDir, {
      baseUrl,
      ignoreRuleRoutes: {
        '/tools/site-audit/*': ['DIR_META_NOINDEX']
      }
    });
    expect(scopedReport.summary.suppressedCount).toBe(1);
    expect(scopedReport.suppressedFindings[0].ruleId).toBe('DIR_META_NOINDEX');
    // Unrelated CRITICAL JSON-LD bug on /tools/site-audit/ MUST NOT be hidden!
    expect(scopedReport.summary.criticalCount).toBe(1);
    expect(scopedReport.findings[0].ruleId).toBe('DIR_JSONLD_SYNTAX_ERROR');
  });
});
