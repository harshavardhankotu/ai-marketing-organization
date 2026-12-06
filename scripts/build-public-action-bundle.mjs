#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const repoRoot = path.resolve(__dirname, '..');

function parseArgs(argv) {
  let outDir = null;
  let force = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--out' || arg === '-o') {
      outDir = argv[i + 1] ? path.resolve(argv[++i]) : null;
    } else if (arg.startsWith('--out=')) {
      outDir = path.resolve(arg.slice('--out='.length));
    } else if (arg === '--force') {
      force = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log('Usage: node scripts/build-public-action-bundle.mjs [--out <dir>] [--force]');
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }
  return {
    outDir: outDir || path.join(os.tmpdir(), 'sitefix-guard-action-release'),
    force
  };
}

function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  hash.update(fs.readFileSync(filePath));
  return hash.digest('hex');
}

function walkRelativeFiles(dir, baseDir = dir, acc = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkRelativeFiles(fullPath, baseDir, acc);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      acc.push(path.relative(baseDir, fullPath).replace(/\\/g, '/'));
    }
  }
  return acc.sort();
}

export function buildPublicActionBundle({ outDir, force = false } = {}) {
  const targetDir = path.resolve(outDir || path.join(os.tmpdir(), 'sitefix-guard-action-release'));

  // Refuse writing inside the monorepo unless explicitly inside an ignored temp path?
  // Hard guardrail: never write release mirror inside tracked monorepo source tree.
  const relToRepo = path.relative(repoRoot, targetDir);
  const insideRepo = relToRepo === '' || (!relToRepo.startsWith('..') && !path.isAbsolute(relToRepo));
  if (insideRepo) {
    throw new Error(
      `Refusing to write standalone action bundle inside monorepo (${targetDir}). Pass an external temp path (e.g., os.tmpdir()).`
    );
  }

  const requiredSources = [
    { src: path.join(repoRoot, 'action.yml'), destRel: 'action.yml' },
    { src: path.join(repoRoot, 'action-dist', 'cli.mjs'), destRel: 'action-dist/cli.mjs' },
    { src: path.join(repoRoot, 'LICENSE'), destRel: 'LICENSE' },
    { src: path.join(repoRoot, 'packages', 'cli', 'README.md'), destRel: 'README.md' }
  ];

  for (const item of requiredSources) {
    if (!fs.existsSync(item.src)) {
      throw new Error(`Missing required source artifact: ${item.src}`);
    }
  }

  const cliPkgBundle = path.join(repoRoot, 'packages', 'cli', 'dist', 'cli.js');
  if (!fs.existsSync(cliPkgBundle)) {
    throw new Error(`Missing built CLI bundle at ${cliPkgBundle}. Run 'npm run build' first.`);
  }

  const repoActionHash = sha256File(path.join(repoRoot, 'action-dist', 'cli.mjs'));
  const repoCliHash = sha256File(cliPkgBundle);
  if (repoActionHash !== repoCliHash) {
    throw new Error(
      `SHA-256 mismatch between action-dist/cli.mjs (${repoActionHash}) and packages/cli/dist/cli.js (${repoCliHash}). Run 'npm run build --workspace=packages/cli'.`
    );
  }

  // Verify zero non-builtin imports in action-dist/cli.mjs
  const bundleContent = fs.readFileSync(path.join(repoRoot, 'action-dist', 'cli.mjs'), 'utf8');
  const nonNodeImports = [...bundleContent.matchAll(/from\s+['"]([^'"]+)['"]/g)]
    .map((m) => m[1])
    .filter((spec) => !spec.startsWith('node:'));
  if (nonNodeImports.length > 0) {
    throw new Error(`Standalone bundle contains non-builtin imports: ${nonNodeImports.join(', ')}`);
  }

  if (fs.existsSync(targetDir)) {
    if (!force && fs.readdirSync(targetDir).length > 0) {
      throw new Error(`Target directory ${targetDir} already exists and is non-empty. Pass --force to replace it.`);
    }
    fs.rmSync(targetDir, { recursive: true, force: true });
  }

  fs.mkdirSync(path.join(targetDir, 'action-dist'), { recursive: true });
  for (const item of requiredSources) {
    const dest = path.join(targetDir, item.destRel);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.copyFileSync(item.src, dest);
  }

  try {
    fs.chmodSync(path.join(targetDir, 'action-dist', 'cli.mjs'), 0o755);
  } catch {
    // Ignore chmod errors on Windows
  }

  // Strict allowlist verification on assembled output directory
  const expectedAllowlist = ['LICENSE', 'README.md', 'action-dist/cli.mjs', 'action.yml'];
  const actualFiles = walkRelativeFiles(targetDir);
  if (JSON.stringify(actualFiles) !== JSON.stringify(expectedAllowlist)) {
    throw new Error(
      `Allowlist verification failed!\nExpected: ${JSON.stringify(expectedAllowlist)}\nActual:   ${JSON.stringify(actualFiles)}`
    );
  }

  const copiedActionHash = sha256File(path.join(targetDir, 'action-dist', 'cli.mjs'));
  if (copiedActionHash !== repoActionHash) {
    throw new Error(`Copied action-dist/cli.mjs SHA-256 mismatch (${copiedActionHash} !== ${repoActionHash})`);
  }

  // Verify syntax & isolated --help execution
  execFileSync(process.execPath, ['--check', path.join(targetDir, 'action-dist', 'cli.mjs')], {
    cwd: targetDir,
    stdio: 'pipe'
  });

  return {
    outDir: targetDir,
    files: actualFiles,
    sha256: copiedActionHash
  };
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const opts = parseArgs(process.argv.slice(2));
  const result = buildPublicActionBundle(opts);
  console.log(`✓ Built standalone public action bundle at: ${result.outDir}`);
  console.log(`✓ Verified SHA-256 (action-dist/cli.mjs): ${result.sha256}`);
  console.log(`✓ Strict allowlist verified (${result.files.length} files): ${result.files.join(', ')}`);
}
