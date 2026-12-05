import { describe, it, expect } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import {
  checkD1MigrationBaseline,
  checkGitignoreSafety,
  checkForbiddenFilesInList,
  checkSourceInvariants,
  checkQuotaCeilings,
  checkInstructionText,
  runRepoInvariantsLint
} from '../../../../scripts/lint-repo-invariants.mjs';

const REPO_ROOT = path.resolve(__dirname, '../../../..');

describe('Repository Invariants Linter (Executable Prose-to-Code Enforcement)', () => {
  it('passes cleanly on the current repository state', () => {
    const errors = runRepoInvariantsLint(REPO_ROOT);
    expect(errors).toEqual([]);
  });

  it('catches D1 migration drift above baseline 0050', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'd1-mig-lint-'));
    try {
      fs.writeFileSync(path.join(tmpDir, '0050_ok.sql'), '-- ok');
      expect(checkD1MigrationBaseline(tmpDir)).toEqual([]);

      fs.writeFileSync(path.join(tmpDir, '0051_unauthorized.sql'), '-- drift');
      const errors = checkD1MigrationBaseline(tmpDir);
      expect(errors.length).toBe(1);
      expect(errors[0]).toContain('0051_unauthorized.sql');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('catches forbidden credential files, tracked SQLite WAL/SHM artifacts, and missing .gitignore rules', () => {
    const errors = checkForbiddenFilesInList(
      [
        'README.md',
        'rzp-key.csv',
        'packages/backend/local.sqlite-wal',
        'packages/backend/data.db-shm'
      ],
      { includeSqliteRuntime: true }
    );
    expect(errors.length).toBe(3);
    expect(errors.join('\n')).toContain('rzp-key.csv');
    expect(errors.join('\n')).toContain('local.sqlite-wal');
    expect(errors.join('\n')).toContain('data.db-shm');

    const ignoreErrors = checkGitignoreSafety('node_modules/\ndist/\n');
    expect(ignoreErrors.length).toBe(4);
  });

  it('catches hardcoded live secrets, direct amazon.* scraping, and synthetic fixture URLs', () => {
    const sample = [
      `const key = "${['rzp', 'live', 'AbCdEf12345678'].join('_')}";`,
      `await fetch("https://www.amazon.in/dp/B0TEST1234");`,
      `const url = "https://search.community/q1";`
    ].join('\n');

    const errors = checkSourceInvariants(sample, 'packages/backend/src/commission/bad-adapter.ts');
    expect(errors.length).toBe(3);
    expect(errors[0]).toContain('RAZORPAY_LIVE_KEY');
    expect(errors[1]).toContain('amazon.*');
    expect(errors[2]).toContain('search.community/q*');
  });

  it('catches quota ceiling inflation above RESTRICTIONS.md caps (5 Gemini/day, 2 Tavily/day)', () => {
    const inflated = `
      const rawGemini = Number(process.env.GEMINI_DAILY_CAP || process.env.GEMINI_APPLICATION_LIMIT || 50);
      const rawTavily = Number(process.env.TAVILY_DAILY_CAP || 20);
    `;
    const errors = checkQuotaCeilings(inflated);
    expect(errors.length).toBe(2);
    expect(errors[0]).toContain('GEMINI_DAILY_CAP');
    expect(errors[1]).toContain('TAVILY_DAILY_CAP');
  });

  it('catches retired .agent/ state references and broken relative markdown links in agent instructions', () => {
    const badDoc = [
      'Always update `.agent/project-state.json` after builds.',
      'See [Missing Guide](does-not-exist.md).'
    ].join('\n');
    const errors = checkInstructionText(badDoc, path.join(REPO_ROOT, 'AGENTS.md'), REPO_ROOT);
    expect(errors.length).toBe(2);
    expect(errors[0]).toContain('.agent/project-state.json');
    expect(errors[1]).toContain('does-not-exist.md');
  });
});
