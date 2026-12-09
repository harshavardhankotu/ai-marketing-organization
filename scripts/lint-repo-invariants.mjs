import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const MAX_D1_MIGRATION_NUMBER = 50;

const FORBIDDEN_LIVE_SECRET_PATTERNS = [
  { name: 'RAZORPAY_LIVE_KEY', regex: /\brzp_live_[A-Za-z0-9]{10,}\b/ },
  { name: 'GOOGLE_API_KEY', regex: /\bAIzaSy[A-Za-z0-9_-]{25,}\b/ },
  { name: 'BREVO_API_KEY', regex: /\bxkeysib-[A-Za-z0-9]{20,}\b/ },
  { name: 'TAVILY_API_KEY', regex: /\btvly-[A-Za-z0-9]{20,}\b/ }
];

const AMAZON_SCRAPE_REGEX = /\b(?:fetch|axios(?:\.get|\.request)?)\s*\(\s*[`'"]https?:\/\/(?:www\.)?amazon\.[a-z.]+/i;
const FIXTURE_DEMAND_REGEX = /https?:\/\/search\.community\/q\d+/i;
const LEGACY_VERTICAL_CAMPAIGN_REGEX = /\b(?:smilekraftdental\.in|conv_smilekraft_[a-z0-9_]*|biz_smilekraft_[a-z0-9_]*|org_smilekraft_[a-z0-9_]*|fnl_smilekraft_[a-z0-9_]*|smilekraft-dental-clinic)\b/i;

const STALE_INSTRUCTION_REFS = [
  '.agent/project-state.json',
  '.agent/validation-state.json',
  '.agent/decision-log.md',
  '.agent/architecture-state.md',
  '.agent/connectivity-test.md',
  '.agent/current-objective.md',
  '.agent/known-issues.md',
  '.antigravity/clm/working_memory.md'
];

export function checkD1MigrationBaseline(migrationsDir) {
  const errors = [];
  if (!fs.existsSync(migrationsDir)) {
    errors.push(`D1 migrations directory missing: ${migrationsDir}`);
    return errors;
  }
  const sqlFiles = fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();
  for (const file of sqlFiles) {
    const m = file.match(/^(\d+)_/);
    if (!m) {
      errors.push(`Unnumbered D1 migration file: ${file}`);
      continue;
    }
    const num = Number(m[1]);
    if (num > MAX_D1_MIGRATION_NUMBER) {
      errors.push(
        `D1 migration drift detected: ${file} exceeds frozen baseline ${String(MAX_D1_MIGRATION_NUMBER).padStart(4, '0')}`
      );
    }
  }
  return errors;
}

export function checkGitignoreSafety(gitignoreContent) {
  const errors = [];
  const requiredEntries = ['*.sqlite*', '*.db*', '*.env*', 'rzp-key.csv'];
  for (const entry of requiredEntries) {
    if (!gitignoreContent.includes(entry)) {
      errors.push(`.gitignore missing required sensitive/ephemeral ignore rule: ${entry}`);
    }
  }
  return errors;
}

export function checkForbiddenFilesInList(relPaths, { includeSqliteRuntime = false } = {}) {
  const errors = [];
  for (const rel of relPaths) {
    const base = path.basename(rel);
    if (/rzp.*\.csv$/i.test(base)) {
      errors.push(`Forbidden credential file present: ${rel}`);
    }
    if (includeSqliteRuntime && /\.(?:sqlite|db)-(?:wal|shm)$/i.test(base)) {
      errors.push(`Forbidden tracked SQLite WAL/SHM file present: ${rel}`);
    }
  }
  return errors;
}

export function checkSourceInvariants(content, relPath) {
  const errors = [];
  const lines = content.split('\n');
  const normalizedPath = relPath.replace(/\\/g, '/');
  const isBackendProdSrc =
    normalizedPath.startsWith('packages/backend/src/') &&
    !normalizedPath.includes('.test.') &&
    !normalizedPath.includes('/tests/');
  const isActiveStorefrontOrReadiness =
    !normalizedPath.includes('.test.') &&
    (normalizedPath.startsWith('packages/backend/src/commission/') ||
      normalizedPath.startsWith('packages/backend/src/commerce/') ||
      normalizedPath.startsWith('packages/backend/src/control-plane/') ||
      normalizedPath.startsWith('packages/cloudflare-worker/src/') ||
      normalizedPath === 'scripts/autonomous-catalog-worker.mjs' ||
      normalizedPath === 'scripts/build-static-storefront.mjs');

  lines.forEach((line, idx) => {
    for (const pat of FORBIDDEN_LIVE_SECRET_PATTERNS) {
      if (pat.regex.test(line)) {
        errors.push(`${relPath}:${idx + 1}: Hardcoded live secret pattern (${pat.name}) detected`);
      }
    }
    if (isBackendProdSrc) {
      if (AMAZON_SCRAPE_REGEX.test(line)) {
        errors.push(`${relPath}:${idx + 1}: Direct HTTP scraping of amazon.* is prohibited (amazon-associates-compliance)`);
      }
      if (FIXTURE_DEMAND_REGEX.test(line)) {
        errors.push(`${relPath}:${idx + 1}: Synthetic fixture demand URL (search.community/q*) forbidden in production source`);
      }
    }
    if (isActiveStorefrontOrReadiness && LEGACY_VERTICAL_CAMPAIGN_REGEX.test(line)) {
      errors.push(`${relPath}:${idx + 1}: Hardcoded legacy dental/vertical campaign literal forbidden in active commerce/readiness source`);
    }
  });
  return errors;
}

export function checkQuotaCeilings(unifiedQuotaSrc, relPath = 'packages/backend/src/quota/unified-quota-service.ts') {
  const errors = [];
  const geminiMatch = unifiedQuotaSrc.match(/GEMINI_DAILY_CAP\s*\|\|\s*process\.env\.GEMINI_APPLICATION_LIMIT\s*\|\|\s*(\d+)/);
  if (!geminiMatch) {
    errors.push(`${relPath}: Missing default GEMINI_DAILY_CAP ceiling definition`);
  } else if (Number(geminiMatch[1]) > 5) {
    errors.push(`${relPath}: Default GEMINI_DAILY_CAP (${geminiMatch[1]}) exceeds RESTRICTIONS.md ceiling of 5/day`);
  }

  const tavilyMatch = unifiedQuotaSrc.match(/TAVILY_DAILY_CAP\s*\|\|\s*(\d+)/);
  if (!tavilyMatch) {
    errors.push(`${relPath}: Missing default TAVILY_DAILY_CAP ceiling definition`);
  } else if (Number(tavilyMatch[1]) > 2) {
    errors.push(`${relPath}: Default TAVILY_DAILY_CAP (${tavilyMatch[1]}) exceeds RESTRICTIONS.md ceiling of 2/day`);
  }

  return errors;
}

export function checkInstructionText(content, filePath, repoRoot) {
  const errors = [];
  for (const staleRef of STALE_INSTRUCTION_REFS) {
    if (content.includes(staleRef)) {
      errors.push(`${path.relative(repoRoot, filePath)}: References retired/nonexistent artifact "${staleRef}"`);
    }
  }

  // Check relative markdown links `[label](target.md)` resolve on disk
  const linkRegex = /\[[^\]]+\]\(([^)#\s]+)\)/g;
  let m;
  while ((m = linkRegex.exec(content)) !== null) {
    const target = m[1];
    if (/^(?:https?:|mailto:|file:|#)/i.test(target)) continue;
    if (!/\.(?:md|json|cjs|mjs|ts|yml|yaml)$/i.test(target)) continue;
    const resolved = path.resolve(path.dirname(filePath), target);
    if (!fs.existsSync(resolved)) {
      errors.push(`${path.relative(repoRoot, filePath)}: Broken relative markdown link -> ${target}`);
    }
  }
  return errors;
}

function walkFiles(dir, repoRoot, acc = []) {
  if (!fs.existsSync(dir)) return acc;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git' || entry.name === '.aistudio') {
      continue;
    }
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkFiles(full, repoRoot, acc);
    } else {
      acc.push(path.relative(repoRoot, full).replace(/\\/g, '/'));
    }
  }
  return acc;
}

const WORKSPACE_FORBIDDEN_IMPORTS = {
  shared: [
    '@ai-marketing/sitefix-core',
    '@ai-marketing/backend',
    '@ai-marketing/frontend',
    '@ai-marketing/cron-worker',
    'sitefix-guard'
  ],
  'sitefix-core': [
    '@ai-marketing/backend',
    '@ai-marketing/frontend',
    '@ai-marketing/cron-worker',
    'sitefix-guard'
  ],
  frontend: [
    '@ai-marketing/backend',
    '@ai-marketing/cron-worker',
    'sitefix-guard'
  ],
  'cloudflare-worker': [
    '@ai-marketing/backend',
    '@ai-marketing/frontend',
    'sitefix-guard'
  ],
  cli: [
    '@ai-marketing/backend',
    '@ai-marketing/frontend',
    '@ai-marketing/cron-worker'
  ]
};

const CORE_NO_TS_SUPPRESS_WORKSPACES = new Set(['shared', 'sitefix-core']);
const TS_SUPPRESS_DIRECTIVE_REGEX = /\/\/\s*@ts-(?:ignore|expect-error)\b|\/\*\s*@ts-(?:ignore|expect-error)\b/;

export function checkWorkspaceImportBoundaries(content, relPath) {
  const errors = [];
  const normalizedPath = relPath.replace(/\\/g, '/');
  if (normalizedPath.includes('.test.') || normalizedPath.includes('/tests/')) {
    return errors;
  }

  const wsMatch = normalizedPath.match(/^packages\/([^/]+)\/src\//);
  if (!wsMatch) {
    return errors;
  }
  const workspace = wsMatch[1];
  const forbiddenPackages = WORKSPACE_FORBIDDEN_IMPORTS[workspace] || [];
  const lines = content.split('\n');

  lines.forEach((line, idx) => {
    for (const pkg of forbiddenPackages) {
      const escaped = pkg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const importRegex = new RegExp(`(?:from\\s+|import\\s*\\(\\s*)['"]${escaped}(?:\\/|['"])`);
      if (importRegex.test(line)) {
        errors.push(
          `${relPath}:${idx + 1}: Workspace boundary violation — packages/${workspace}/src must not import ${pkg}`
        );
      }
    }

    const relEscapeMatch = line.match(
      /(?:from\s+|import\s*\(\s*)['"](?:\.\.\/){2,}(shared|sitefix-core|backend|frontend|cloudflare-worker|cli)\//
    );
    if (relEscapeMatch) {
      const targetWs = relEscapeMatch[1];
      const isWranglerLeafSharedImport = workspace === 'cloudflare-worker' && targetWs === 'shared';
      if (!isWranglerLeafSharedImport) {
        errors.push(
          `${relPath}:${idx + 1}: Cross-workspace relative import escape forbidden — import via workspace package name instead`
        );
      }
    }

    if (CORE_NO_TS_SUPPRESS_WORKSPACES.has(workspace) && TS_SUPPRESS_DIRECTIVE_REGEX.test(line)) {
      errors.push(
        `${relPath}:${idx + 1}: TypeScript suppression (@ts-ignore/@ts-expect-error) forbidden in core package packages/${workspace}/src`
      );
    }
  });

  return errors;
}

export function runRepoInvariantsLint(repoRoot = process.cwd()) {
  const errors = [];

  // 1. D1 migration baseline <= 0050
  errors.push(...checkD1MigrationBaseline(path.join(repoRoot, 'packages/backend/src/db/d1-migrations')));

  // 2. Forbidden credential files & .gitignore ephemeral/secret protection
  const allFiles = walkFiles(repoRoot, repoRoot);
  errors.push(...checkForbiddenFilesInList(allFiles));
  const gitignorePath = path.join(repoRoot, '.gitignore');
  if (fs.existsSync(gitignorePath)) {
    errors.push(...checkGitignoreSafety(fs.readFileSync(gitignorePath, 'utf8')));
  } else {
    errors.push('Missing .gitignore');
  }

  // 3. Source invariants (no live secret literals, no amazon.* scraping, no fixture URLs, no legacy vertical literals)
  for (const rel of allFiles) {
    if (
      (rel.startsWith('packages/backend/src/') || rel.startsWith('packages/cloudflare-worker/src/') || rel.startsWith('scripts/')) &&
      /\.(?:ts|js|mjs|cjs)$/i.test(rel)
    ) {
      const content = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
      errors.push(...checkSourceInvariants(content, rel));
    }
  }

  // 4. Workspace import-boundary DAG & core-package TypeScript suppression ban
  for (const rel of allFiles) {
    if (/^packages\/[^/]+\/src\/.+\.(?:ts|tsx)$/i.test(rel)) {
      const content = fs.readFileSync(path.join(repoRoot, rel), 'utf8');
      errors.push(...checkWorkspaceImportBoundaries(content, rel));
    }
  }

  // 5. Quota ceiling defaults in UnifiedQuotaService
  const quotaFile = path.join(repoRoot, 'packages/backend/src/quota/unified-quota-service.ts');
  if (fs.existsSync(quotaFile)) {
    errors.push(...checkQuotaCeilings(fs.readFileSync(quotaFile, 'utf8')));
  } else {
    errors.push('Missing packages/backend/src/quota/unified-quota-service.ts');
  }

  // 6. Active agent instruction hygiene (AGENTS.md + .agents/**/*.md)
  const instructionFiles = ['AGENTS.md', ...allFiles.filter((f) => f.startsWith('.agents/') && f.endsWith('.md'))];
  for (const rel of instructionFiles) {
    const abs = path.join(repoRoot, rel);
    if (!fs.existsSync(abs)) continue;
    errors.push(...checkInstructionText(fs.readFileSync(abs, 'utf8'), abs, repoRoot));
  }

  return errors;
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  const errors = runRepoInvariantsLint(process.cwd());
  if (errors.length > 0) {
    console.error(`\n❌ [FAIL] Repo invariants lint found ${errors.length} violation(s):`);
    for (const err of errors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }
  console.log('✓ [PASS] All repository invariants verified (D1 baseline <= 0050, workspace DAG & core TS hygiene, quota ceilings, zero live secrets/Amazon scraping/fixture URLs, agent doc link hygiene).');
}
