import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..', '..');

function toPosix(p: string): string {
  return p.replace(/\\/g, '/');
}

function resolvePosixBash(): string | null {
  if (process.platform === 'linux') {
    const check = spawnSync('bash', ['--version'], { encoding: 'utf8' });
    if (check.status !== 0) {
      throw new Error(`bash is required on Linux CI to verify action.yml composite script: ${check.stderr || check.error?.message}`);
    }
    return 'bash';
  }
  if (process.platform === 'win32') {
    const candidates = [
      'C:\\Program Files\\Git\\bin\\bash.exe',
      'C:\\Program Files\\Git\\usr\\bin\\bash.exe'
    ];
    for (const candidate of candidates) {
      if (fs.existsSync(candidate)) {
        const res = spawnSync(candidate, ['-c', 'echo ok'], { encoding: 'utf8' });
        if (res.status === 0 && res.stdout.trim() === 'ok') {
          return candidate;
        }
      }
    }
    return null;
  }
  const check = spawnSync('bash', ['-c', 'echo ok'], { encoding: 'utf8' });
  return check.status === 0 ? 'bash' : null;
}

function extractCompositeActionScript(): string {
  const rawYml = fs.readFileSync(path.join(REPO_ROOT, 'action.yml'), 'utf8').replace(/\r\n/g, '\n');
  const lines = rawYml.split('\n');
  const startIdx = lines.findIndex(l => /^\s{6}run:\s*\|/.test(l));
  if (startIdx === -1) {
    throw new Error('Could not locate composite run: | block inside action.yml');
  }
  const bodyLines: string[] = [];
  for (let i = startIdx + 1; i < lines.length; i++) {
    const line = lines[i];
    if (line.trim() === '') {
      bodyLines.push('');
      continue;
    }
    if (!line.startsWith('        ')) {
      break;
    }
    bodyLines.push(line.slice(8));
  }
  const script = bodyLines.join('\n').replace(/\$\{\{\s*github\.action_path\s*\}\}/g, toPosix(REPO_ROOT));
  if (/github\.action_path/.test(script)) {
    throw new Error('Unexpanded github.action_path placeholder in extracted action.yml script.');
  }
  return script;
}

interface ActionHarness {
  rootDir: string;
  remoteDir: string;
  workDir: string;
  runnerTemp: string;
  githubOutput: string;
  githubSummary: string;
  ghCallsFile: string;
  ghStateFile: string;
  binDir: string;
  scriptPath: string;
}

function createGhStub(binDir: string, ghCallsFile: string, ghStateFile: string): void {
  fs.mkdirSync(binDir, { recursive: true });
  const jsStubPath = path.join(binDir, 'gh-stub.cjs');
  const jsStubCode = [
    'const fs = require("fs");',
    'const args = process.argv.slice(2);',
    `const callsFile = ${JSON.stringify(ghCallsFile)};`,
    `const stateFile = ${JSON.stringify(ghStateFile)};`,
    'function readState() {',
    '  try { return JSON.parse(fs.readFileSync(stateFile, "utf8")); } catch { return { nextNumber: 101, prs: [] }; }',
    '}',
    'function writeState(st) { fs.writeFileSync(stateFile, JSON.stringify(st, null, 2), "utf8"); }',
    'function flagVal(name) {',
    '  const idx = args.indexOf(name);',
    '  return idx !== -1 && idx + 1 < args.length ? args[idx + 1] : "";',
    '}',
    'const sub = args.slice(0, 2).join(" ");',
    'if (sub === "pr list") {',
    '  const st = readState();',
    '  const head = flagVal("--head");',
    '  const base = flagVal("--base");',
    '  const found = st.prs.find(p => p.state === "open" && p.head === head && (!base || p.base === base));',
    '  fs.appendFileSync(callsFile, JSON.stringify({ cmd: "pr list", head, base, found: found ? found.number : null }) + "\\n");',
    '  if (found) process.stdout.write(String(found.number));',
    '  process.exit(0);',
    '}',
    'if (sub === "pr create") {',
    '  const st = readState();',
    '  const head = flagVal("--head");',
    '  const base = flagVal("--base");',
    '  const title = flagVal("--title");',
    '  const bodyFile = flagVal("--body-file");',
    '  const body = bodyFile && fs.existsSync(bodyFile) ? fs.readFileSync(bodyFile, "utf8") : "";',
    '  const num = st.nextNumber++;',
    '  st.prs.push({ number: num, head, base, title, state: "open", body });',
    '  writeState(st);',
    '  fs.appendFileSync(callsFile, JSON.stringify({ cmd: "pr create", number: num, head, base, title, body }) + "\\n");',
    '  console.log("https://github.com/stub/repo/pull/" + num);',
    '  process.exit(0);',
    '}',
    'if (sub === "pr edit") {',
    '  const st = readState();',
    '  const target = args[2] || "";',
    '  const bodyFile = flagVal("--body-file");',
    '  const body = bodyFile && fs.existsSync(bodyFile) ? fs.readFileSync(bodyFile, "utf8") : "";',
    '  const pr = st.prs.find(p => String(p.number) === target || p.head === target);',
    '  if (!pr) { console.error("PR not found: " + target); process.exit(1); }',
    '  pr.body = body;',
    '  writeState(st);',
    '  fs.appendFileSync(callsFile, JSON.stringify({ cmd: "pr edit", target, number: pr.number, body }) + "\\n");',
    '  process.exit(0);',
    '}',
    'console.error("Unexpected gh args: " + args.join(" "));',
    'process.exit(1);'
  ].join('\n');

  fs.writeFileSync(jsStubPath, jsStubCode, 'utf8');
  const posixJs = toPosix(jsStubPath);
  const shShim = `#!/usr/bin/env bash\nexec node "${posixJs}" "$@"\n`;
  fs.writeFileSync(path.join(binDir, 'gh'), shShim, 'utf8');
  try {
    fs.chmodSync(path.join(binDir, 'gh'), 0o755);
  } catch {}
  if (process.platform === 'win32') {
    fs.writeFileSync(path.join(binDir, 'gh.cmd'), `@echo off\r\nnode "${jsStubPath}" %*\r\n`, 'utf8');
  }
}

describe('SiteFix Composite Action (action.yml) Real Shell Integration Tests', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const d of tempDirs.splice(0)) {
      try {
        fs.rmSync(d, { recursive: true, force: true });
      } catch {}
    }
  });

  function setupGitHarness(): ActionHarness {
    const rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sitefix-action-shell-'));
    tempDirs.push(rootDir);

    const remoteDir = path.join(rootDir, 'remote.git');
    const workDir = path.join(rootDir, 'workspace');
    const runnerTemp = path.join(rootDir, 'runner-temp');
    const githubOutput = path.join(rootDir, 'github-output.txt');
    const githubSummary = path.join(rootDir, 'github-summary.md');
    const ghCallsFile = path.join(rootDir, 'gh-calls.jsonl');
    const ghStateFile = path.join(rootDir, 'gh-state.json');
    const binDir = path.join(rootDir, 'bin');
    const scriptPath = path.join(rootDir, 'run-action.sh');

    fs.mkdirSync(runnerTemp, { recursive: true });
    fs.writeFileSync(githubOutput, '', 'utf8');
    fs.writeFileSync(githubSummary, '', 'utf8');
    fs.writeFileSync(ghCallsFile, '', 'utf8');

    execFileSync('git', ['init', '--bare', remoteDir], { stdio: 'pipe' });
    execFileSync('git', ['--git-dir', remoteDir, 'symbolic-ref', 'HEAD', 'refs/heads/main'], { stdio: 'pipe' });

    execFileSync('git', ['clone', remoteDir, workDir], { stdio: 'pipe' });
    execFileSync('git', ['-C', workDir, 'checkout', '-b', 'main'], { stdio: 'pipe' });
    execFileSync('git', ['-C', workDir, 'config', 'user.name', 'Test Maintainer'], { stdio: 'pipe' });
    execFileSync('git', ['-C', workDir, 'config', 'user.email', 'maintainer@example.com'], { stdio: 'pipe' });

    // Seed workspace with durable public/ + dist/ missing canonical/description/OG + protected files
    fs.mkdirSync(path.join(workDir, 'public'), { recursive: true });
    fs.mkdirSync(path.join(workDir, 'dist'), { recursive: true });
    fs.mkdirSync(path.join(workDir, '.agent'), { recursive: true });

    const pageHtml = [
      '<!doctype html>',
      '<html lang="en">',
      '<head>',
      '  <meta charset="utf-8">',
      '  <title>Action Shell Integration Launch Page</title>',
      '  <meta property="og:image" content="https://action-shell.example/og.png">',
      '</head>',
      '<body>',
      '  <h1>Action Shell Integration Launch Page</h1>',
      '  <p>Substantive genuine product overview copy exceeding fifty characters for clean remediation.</p>',
      '</body>',
      '</html>',
      ''
    ].join('\n');

    fs.writeFileSync(path.join(workDir, 'public', 'index.html'), pageHtml, 'utf8');
    fs.writeFileSync(path.join(workDir, 'dist', 'index.html'), pageHtml, 'utf8');
    fs.writeFileSync(path.join(workDir, '.agent', 'rules.md'), '# Protected Workspace Rule\n', 'utf8');
    fs.writeFileSync(path.join(workDir, 'GEMINI.md'), '# Protected Repo Instructions\n', 'utf8');
    fs.writeFileSync(
      path.join(workDir, 'rebuild.cjs'),
      'const fs = require("fs"); fs.cpSync("public", "dist", { recursive: true, force: true });\n',
      'utf8'
    );

    execFileSync('git', ['-C', workDir, 'add', '.'], { stdio: 'pipe' });
    execFileSync('git', ['-C', workDir, 'commit', '-m', 'Initial fixture build with missing SEO artifacts'], { stdio: 'pipe' });
    execFileSync('git', ['-C', workDir, 'push', '-u', 'origin', 'main'], { stdio: 'pipe' });

    // Also place untracked secret file to confirm strict manifest staging never adds untracked sensitive files
    fs.writeFileSync(path.join(workDir, '.env.local'), 'SECRET_KEY=do_not_commit\n', 'utf8');

    createGhStub(binDir, ghCallsFile, ghStateFile);
    fs.writeFileSync(scriptPath, extractCompositeActionScript() + '\n', 'utf8');

    return {
      rootDir,
      remoteDir,
      workDir,
      runnerTemp,
      githubOutput,
      githubSummary,
      ghCallsFile,
      ghStateFile,
      binDir,
      scriptPath
    };
  }

  function runExtractedAction(
    bashBin: string,
    harness: ActionHarness,
    envOverrides: Record<string, string>,
    cwdOverride?: string
  ) {
    const pathSep = path.delimiter;
    const baseEnv: Record<string, string> = {
      PATH: `${harness.binDir}${pathSep}${process.env.PATH || ''}`,
      HOME: harness.rootDir,
      RUNNER_TEMP: toPosix(harness.runnerTemp),
      GITHUB_OUTPUT: toPosix(harness.githubOutput),
      GITHUB_STEP_SUMMARY: toPosix(harness.githubSummary),
      GITHUB_RUN_ID: '9001',
      INPUT_URL: '',
      INPUT_BUILD_DIR: 'dist',
      INPUT_SOURCE_DIR: 'public',
      INPUT_REBUILD_CMD: 'node rebuild.cjs',
      INPUT_FIX_CRITICAL_INDEXING: 'false',
      INPUT_HTML_FILE: '',
      INPUT_BASE_URL: 'https://action-shell.example',
      INPUT_CONFIRM_AUTHORIZED: '',
      INPUT_FAIL_ON: 'critical',
      INPUT_CONFIG: '',
      INPUT_FAIL_ON_CRITICAL: 'false',
      INPUT_MAX_PAGES: '100',
      INPUT_API_URL: 'https://ai-marketing-organization.onrender.com',
      INPUT_AUTO_PR: 'true',
      INPUT_PR_BRANCH_PREFIX: 'sitefix/remediation',
      INPUT_GITHUB_TOKEN: 'stub-token',
      GITHUB_EVENT_NAME: 'push',
      GITHUB_REF_TYPE: 'branch',
      GITHUB_REF: 'refs/heads/main',
      GITHUB_REF_NAME: 'main',
      ...envOverrides
    };
    return spawnSync(bashBin, [toPosix(harness.scriptPath)], {
      cwd: cwdOverride || harness.workDir,
      encoding: 'utf8',
      env: baseEnv
    });
  }

  it('executes real action.yml bash script across Scenarios A-E (create PR, idempotent PR edit, protected files, PR skip notice, rebuild failure exit 2)', () => {
    const bashBin = resolvePosixBash();
    if (!bashBin) {
      // Only permissible on non-Linux hosts without Git Bash installed
      return;
    }

    // --- Scenarios A, B, C: First push creates PR; second push edits same PR; protected files untouched ---
    const h = setupGitHarness();
    const initialMainOid = execFileSync('git', ['--git-dir', h.remoteDir, 'rev-parse', 'refs/heads/main'], { encoding: 'utf8' }).trim();

    // Scenario A: First push on refs/heads/main
    const runA = runExtractedAction(bashBin, h, {});
    expect(runA.status, `Run A stderr: ${runA.stderr}\nstdout: ${runA.stdout}`).toBe(0);

    // Bare remote main is untouched; remediation branch created on remote
    const mainAfterA = execFileSync('git', ['--git-dir', h.remoteDir, 'rev-parse', 'refs/heads/main'], { encoding: 'utf8' }).trim();
    expect(mainAfterA).toBe(initialMainOid);
    const prBranchOidA = execFileSync('git', ['--git-dir', h.remoteDir, 'rev-parse', 'refs/heads/sitefix/remediation/main'], { encoding: 'utf8' }).trim();
    expect(prBranchOidA).toBeTruthy();

    // Verify Scenario C: ONLY SiteFix-remediated durable files committed; .agent/, GEMINI.md, .env.local untouched & uncommitted
    const changedFilesA = execFileSync(
      'git',
      ['--git-dir', h.remoteDir, 'diff-tree', '--no-commit-id', '--name-only', '-r', 'refs/heads/main', 'refs/heads/sitefix/remediation/main'],
      { encoding: 'utf8' }
    )
      .trim()
      .split(/\r?\n/)
      .filter(Boolean)
      .sort();
    expect(changedFilesA).toEqual(['public/index.html', 'public/robots.txt', 'public/sitemap.xml']);
    expect(changedFilesA.some(f => f.startsWith('.agent/') || f === 'GEMINI.md' || f === '.env.local')).toBe(false);

    // Check gh CLI calls: exactly 1 pr create, 0 pr edit
    const callsAfterA = fs.readFileSync(h.ghCallsFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
    expect(callsAfterA.filter(c => c.cmd === 'pr create')).toHaveLength(1);
    expect(callsAfterA.filter(c => c.cmd === 'pr edit')).toHaveLength(0);

    // Scenario B: Second push from fresh clone of main after adding another defective page -> reuses branch & calls pr edit
    const workDir2 = path.join(h.rootDir, 'workspace-run2');
    execFileSync('git', ['clone', h.remoteDir, workDir2], { stdio: 'pipe' });
    execFileSync('git', ['-C', workDir2, 'checkout', 'main'], { stdio: 'pipe' });
    execFileSync('git', ['-C', workDir2, 'config', 'user.name', 'Test Maintainer'], { stdio: 'pipe' });
    execFileSync('git', ['-C', workDir2, 'config', 'user.email', 'maintainer@example.com'], { stdio: 'pipe' });
    fs.mkdirSync(path.join(workDir2, 'public', 'about'), { recursive: true });
    fs.mkdirSync(path.join(workDir2, 'dist', 'about'), { recursive: true });
    const aboutHtml = [
      '<!doctype html>',
      '<html lang="en">',
      '<head><meta charset="utf-8"><title>About Team Run Two</title><meta property="og:image" content="https://action-shell.example/og-about.png"></head>',
      '<body><h1>About Engineering Team</h1><p>Substantive about page paragraph describing architecture cleanly for SiteFix checks.</p></body>',
      '</html>',
      ''
    ].join('\n');
    fs.writeFileSync(path.join(workDir2, 'public', 'about', 'index.html'), aboutHtml, 'utf8');
    fs.writeFileSync(path.join(workDir2, 'dist', 'about', 'index.html'), aboutHtml, 'utf8');
    execFileSync('git', ['-C', workDir2, 'add', 'public/about/index.html', 'dist/about/index.html'], { stdio: 'pipe' });
    execFileSync('git', ['-C', workDir2, 'commit', '-m', 'Add about page missing SEO tags'], { stdio: 'pipe' });
    execFileSync('git', ['-C', workDir2, 'push', 'origin', 'main'], { stdio: 'pipe' });

    const runB = runExtractedAction(bashBin, h, { GITHUB_RUN_ID: '9002' }, workDir2);
    expect(runB.status, `Run B stderr: ${runB.stderr}\nstdout: ${runB.stdout}`).toBe(0);

    const prBranchOidB = execFileSync('git', ['--git-dir', h.remoteDir, 'rev-parse', 'refs/heads/sitefix/remediation/main'], { encoding: 'utf8' }).trim();
    expect(prBranchOidB).not.toBe(prBranchOidA);

    const callsAfterB = fs.readFileSync(h.ghCallsFile, 'utf8').trim().split(/\r?\n/).filter(Boolean).map(l => JSON.parse(l));
    // Total pr create MUST still be 1 (no duplicate PR spam); pr edit called once on existing PR
    expect(callsAfterB.filter(c => c.cmd === 'pr create')).toHaveLength(1);
    expect(callsAfterB.filter(c => c.cmd === 'pr edit')).toHaveLength(1);

    // --- Scenario D: pull_request skips auto-PR cleanly while still scanning ---
    const hPr = setupGitHarness();
    const runD = runExtractedAction(bashBin, hPr, {
      GITHUB_EVENT_NAME: 'pull_request',
      GITHUB_REF: 'refs/pull/42/merge',
      GITHUB_REF_TYPE: 'branch',
      GITHUB_REF_NAME: '42/merge'
    });
    expect(runD.status, `Run D stderr: ${runD.stderr}\nstdout: ${runD.stdout}`).toBe(0);
    expect(runD.stdout).toContain('::notice::Skipping SiteFix auto-PR on event pull_request (ref refs/pull/42/merge).');
    expect(runD.stdout).toContain('SiteFix Build Scanner:');
    const remoteHeadsD = execFileSync('git', ['--git-dir', hPr.remoteDir, 'for-each-ref', '--format=%(refname)', 'refs/heads/'], { encoding: 'utf8' })
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    expect(remoteHeadsD).toEqual(['refs/heads/main']);
    expect(fs.readFileSync(hPr.ghCallsFile, 'utf8').trim()).toBe('');

    // --- Scenario E: Failing rebuild-cmd exits 2 and creates zero branches/PRs ---
    const hFail = setupGitHarness();
    const runE = runExtractedAction(bashBin, hFail, {
      INPUT_REBUILD_CMD: 'node -e "process.exit(7)"'
    });
    expect(runE.status).toBe(2);
    expect(runE.stderr).toContain('exit code 2');
    const remoteHeadsE = execFileSync('git', ['--git-dir', hFail.remoteDir, 'for-each-ref', '--format=%(refname)', 'refs/heads/'], { encoding: 'utf8' })
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    expect(remoteHeadsE).toEqual(['refs/heads/main']);
    expect(fs.readFileSync(hFail.ghCallsFile, 'utf8').trim()).toBe('');

    // --- Scenario F: Malicious leading-dash / traversal PR branch prefix is sanitized cleanly ---
    const hSanitize = setupGitHarness();
    const runF = runExtractedAction(bashBin, hSanitize, {
      INPUT_PR_BRANCH_PREFIX: '--upload-pack=evil/../../sitefix'
    });
    expect(runF.status, `Run F stderr: ${runF.stderr}\nstdout: ${runF.stdout}`).toBe(0);
    const remoteHeadsF = execFileSync('git', ['--git-dir', hSanitize.remoteDir, 'for-each-ref', '--format=%(refname)', 'refs/heads/'], { encoding: 'utf8' })
      .trim()
      .split(/\r?\n/)
      .filter(Boolean);
    const createdBranchF = remoteHeadsF.find(r => r !== 'refs/heads/main') || '';
    expect(createdBranchF).toBeTruthy();
    const shortBranchF = createdBranchF.replace(/^refs\/heads\//, '');
    expect(shortBranchF.startsWith('-')).toBe(false);
    expect(shortBranchF).not.toContain('..');
  });
});
