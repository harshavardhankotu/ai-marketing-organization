import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import app from '../../src/index.js';
import { resetDbForTesting } from '../../src/db/client.js';
import { seedDatabase } from '../../src/db/seed.js';
import { OwnerAuthService } from '../../src/auth/owner-auth.js';

const ORIGINAL_OWNER_KEY = process.env.OWNER_API_KEY;
const ORIGINAL_DB_PATH = process.env.DATABASE_PATH;
const ORIGINAL_GITHUB_TOKEN = process.env.GITHUB_TOKEN;
const ORIGINAL_GH_TOKEN = process.env.GH_TOKEN;
const ORIGINAL_GITHUB_PAT = process.env.GITHUB_PAT;
const ORIGINAL_GITHUB_OWNER = process.env.GITHUB_OWNER;
const ORIGINAL_GITHUB_REPO = process.env.GITHUB_REPO;
const ORIGINAL_GITHUB_REPOSITORY = process.env.GITHUB_REPOSITORY;

describe('Backend GitHub Deploy Bridge Hardening', () => {
  beforeEach(() => {
    process.env.DATABASE_PATH = ':memory:';
    process.env.OWNER_API_KEY = ['gh_bridge', 'test_owner_key_1234'].join('_');
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_TOKEN;
    delete process.env.GITHUB_PAT;
    delete process.env.GITHUB_OWNER;
    delete process.env.GITHUB_REPO;
    delete process.env.GITHUB_REPOSITORY;
    resetDbForTesting();
    seedDatabase({ withDemoData: false });
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (ORIGINAL_OWNER_KEY === undefined) delete process.env.OWNER_API_KEY;
    else process.env.OWNER_API_KEY = ORIGINAL_OWNER_KEY;
    if (ORIGINAL_DB_PATH === undefined) delete process.env.DATABASE_PATH;
    else process.env.DATABASE_PATH = ORIGINAL_DB_PATH;
    if (ORIGINAL_GITHUB_TOKEN === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = ORIGINAL_GITHUB_TOKEN;
    if (ORIGINAL_GH_TOKEN === undefined) delete process.env.GH_TOKEN;
    else process.env.GH_TOKEN = ORIGINAL_GH_TOKEN;
    if (ORIGINAL_GITHUB_PAT === undefined) delete process.env.GITHUB_PAT;
    else process.env.GITHUB_PAT = ORIGINAL_GITHUB_PAT;
    if (ORIGINAL_GITHUB_OWNER === undefined) delete process.env.GITHUB_OWNER;
    else process.env.GITHUB_OWNER = ORIGINAL_GITHUB_OWNER;
    if (ORIGINAL_GITHUB_REPO === undefined) delete process.env.GITHUB_REPO;
    else process.env.GITHUB_REPO = ORIGINAL_GITHUB_REPO;
    if (ORIGINAL_GITHUB_REPOSITORY === undefined) delete process.env.GITHUB_REPOSITORY;
    else process.env.GITHUB_REPOSITORY = ORIGINAL_GITHUB_REPOSITORY;
  });

  function makeAuthHeaders() {
    const session = OwnerAuthService.getInstance().createSession('127.0.0.1', 'Vitest');
    return {
      Authorization: `Bearer ${session.token}`,
      'Content-Type': 'application/json'
    };
  }

  it('rejects invalid Git branch refs and case-insensitive protected branches cleanly with HTTP 400', async () => {
    const headers = makeAuthHeaders();
    const fakeToken = ['ghp', 'FakeTokenForBranchTest00001'].join('_');

    for (const badBranch of ['feat/../evil', '.hidden', 'feat//double', 'branch.lock', 'bad branch name', 'feat/a@{b}']) {
      const res = await app.request('/api/v1/owner/deploy/push-to-github', {
        method: 'POST',
        headers,
        body: JSON.stringify({ githubToken: fakeToken, branch: badBranch, files: ['package.json'] })
      });
      expect(res.status, `expected 400 for ${badBranch}`).toBe(400);
      const json = (await res.json()) as any;
      expect(json.error).toBe('INVALID_BRANCH_NAME');
    }

    for (const protectedRef of ['main', 'MAIN', 'Master', 'HEAD', 'refs/heads/main']) {
      const res = await app.request('/api/v1/owner/deploy/push-to-github', {
        method: 'POST',
        headers,
        body: JSON.stringify({ githubToken: fakeToken, branch: protectedRef, files: ['package.json'] })
      });
      expect(res.status, `expected 400 for ${protectedRef}`).toBe(400);
      const json = (await res.json()) as any;
      expect(json.error).toBe('DIRECT_MAIN_PUSH_FORBIDDEN');
    }
  });

  it('rejects path traversal entries in files[] with HTTP 400 INVALID_FILE_PATH', async () => {
    const headers = makeAuthHeaders();
    const fakeToken = ['ghp', 'FakeTokenForPathTest00002'].join('_');

    for (const badFiles of [['../secret.txt'], ['/etc/passwd'], ['packages/backend/../../package.json']]) {
      const res = await app.request('/api/v1/owner/deploy/push-to-github', {
        method: 'POST',
        headers,
        body: JSON.stringify({ githubToken: fakeToken, branch: 'feat/safe-path-test', files: badFiles })
      });
      expect(res.status).toBe(400);
      const json = (await res.json()) as any;
      expect(json.error).toBe('INVALID_FILE_PATH');
    }
  });

  it('uses canonical slash-separated Git ref URLs (no %2F) and fails closed on truncated trees', async () => {
    const headers = makeAuthHeaders();
    const fakeToken = ['ghp', 'FakeTokenForRefUrlTest00003'].join('_');
    const seenUrls: string[] = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      const url = String(input);
      seenUrls.push(url);
      if (url.includes('/git/ref/heads/feat/pr150-sync')) {
        return new Response(JSON.stringify({ object: { sha: 'abc1234567890' } }), { status: 200 });
      }
      if (url.includes('/git/commits/abc1234567890')) {
        return new Response(JSON.stringify({ sha: 'abc1234567890', tree: { sha: 'def1234567890' } }), { status: 200 });
      }
      if (url.includes('/git/trees/def1234567890')) {
        return new Response(JSON.stringify({ sha: 'def1234567890', truncated: true, tree: [] }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    const res = await app.request('/api/v1/owner/deploy/push-to-github', {
      method: 'POST',
      headers,
      body: JSON.stringify({ githubToken: fakeToken, branch: 'feat/pr150-sync' })
    });
    expect(res.status).toBe(409);
    const json = (await res.json()) as any;
    expect(json.error).toBe('GITHUB_TREE_TRUNCATED');
    expect(seenUrls.some((u) => u.includes('/git/ref/heads/feat/pr150-sync'))).toBe(true);
    expect(seenUrls.some((u) => u.includes('%2F'))).toBe(false);
  });

  it('catches blob upload failures as structured JSON and strictly redacts the GitHub token', async () => {
    const headers = makeAuthHeaders();
    const fakeToken = ['ghp', 'SecretTokenMustBeRedacted99999'].join('_');

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      const url = String(input);
      if (url.includes('/git/ref/heads/feat/blob-err')) {
        return new Response(JSON.stringify({ object: { sha: 'head_sha_123' } }), { status: 200 });
      }
      if (url.includes('/git/commits/head_sha_123')) {
        return new Response(JSON.stringify({ sha: 'head_sha_123', tree: { sha: 'tree_sha_123' } }), { status: 200 });
      }
      if (url.includes('/git/trees/tree_sha_123')) {
        return new Response(JSON.stringify({ sha: 'tree_sha_123', truncated: false, tree: [] }), { status: 200 });
      }
      if (url.includes('/git/blobs')) {
        return new Response(`Invalid argument for Bearer ${fakeToken}`, { status: 422 });
      }
      return new Response('{}', { status: 404 });
    });

    const res = await app.request('/api/v1/owner/deploy/push-to-github', {
      method: 'POST',
      headers,
      body: JSON.stringify({ githubToken: fakeToken, branch: 'feat/blob-err', files: ['package.json'] })
    });
    expect(res.status).toBe(400);
    const json = (await res.json()) as any;
    expect(json.error).toBe('GITHUB_BLOB_UPLOAD_FAILED');
    expect(JSON.stringify(json)).not.toContain(fakeToken);
    expect(json.message).toContain('[REDACTED]');
  });

  it('returns GITHUB_REF_INVALID when upstream GitHub returns an empty object.sha', async () => {
    const headers = makeAuthHeaders();
    const fakeToken = ['ghp', 'FakeTokenForEmptySha00004'].join('_');

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      const url = String(input);
      if (url.includes('/git/ref/heads/feat/empty-sha')) {
        return new Response(JSON.stringify({ object: { sha: '' } }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    });

    const res = await app.request('/api/v1/owner/deploy/push-to-github', {
      method: 'POST',
      headers,
      body: JSON.stringify({ githubToken: fakeToken, branch: 'feat/empty-sha', files: ['package.json'] })
    });
    expect(res.status).toBe(502);
    const json = (await res.json()) as any;
    expect(json.error).toBe('GITHUB_REF_INVALID');
  });

  it('sanitizes pasted GITHUB_TOKEN env prefixes/quotes and reports non-secret diagnostics', async () => {
    const headers = makeAuthHeaders();
    const rawToken = ['ghp', 'EnvSanitizedTokenValue12345678'].join('_');
    process.env.GITHUB_TOKEN = `"Bearer GITHUB_TOKEN=${rawToken}\n"`;
    let seenAuthHeader = '';

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (_input: any, init: any) => {
      seenAuthHeader = String(init?.headers?.Authorization || '');
      return new Response(JSON.stringify({ sha: 'tree_sha_ok', truncated: false, tree: [] }), { status: 200 });
    });

    const res = await app.request('/api/v1/owner/deploy/changed-files-manifest?branch=main', {
      headers
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(seenAuthHeader).toBe(`Bearer ${rawToken}`);
    expect(json.data.tokenConfigured).toBe(true);
    expect(json.data.tokenSource).toBe('env:GITHUB_TOKEN');
    expect(json.data.tokenFormatValid).toBe(true);
    expect(json.data.tokenType).toBe('classic');
    expect(json.data.authStatus).toBe('AUTHENTICATED');
    expect(JSON.stringify(json)).not.toContain(rawToken);
  });

  it('rejects placeholder GitHub tokens with HTTP 400 INVALID_GITHUB_TOKEN', async () => {
    const headers = makeAuthHeaders();
    const res = await app.request('/api/v1/owner/deploy/push-to-github', {
      method: 'POST',
      headers,
      body: JSON.stringify({ githubToken: 'your_key_here', branch: 'feat/placeholder-check' })
    });
    expect(res.status).toBe(400);
    const json = (await res.json()) as any;
    expect(json.error).toBe('INVALID_GITHUB_TOKEN');
    expect(json.authStatus).toBe('PLACEHOLDER');
    expect(json.remediation).toContain('Settings -> Secrets');
  });

  it('classifies HTTP 401 and 403 auth failures with remediation and never leaks the token', async () => {
    const headers = makeAuthHeaders();
    const fakeToken = ['github_pat', '11AAAA0000BBBB1111CCCC2222'].join('_');

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(`Bad credentials for ${fakeToken}`, { status: 401 })
    );
    const res401 = await app.request('/api/v1/owner/deploy/changed-files-manifest?branch=main', {
      headers: { ...headers, 'x-github-token': fakeToken }
    });
    expect(res401.status).toBe(403);
    const json401 = (await res401.json()) as any;
    expect(json401.authStatus).toBe('INVALID_TOKEN');
    expect(json401.remediation).toContain('GITHUB_TOKEN');
    expect(JSON.stringify(json401)).not.toContain(fakeToken);

    vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response('Resource not accessible by personal access token', { status: 403 })
    );
    const res403 = await app.request('/api/v1/owner/deploy/push-to-github', {
      method: 'POST',
      headers,
      body: JSON.stringify({ githubToken: fakeToken, branch: 'feat/scope-check', files: ['package.json'] })
    });
    expect(res403.status).toBe(403);
    const json403 = (await res403.json()) as any;
    expect(json403.authStatus).toBe('FORBIDDEN_SCOPE');
    expect(json403.remediation).toContain('Contents: Read and write');
    expect(JSON.stringify(json403)).not.toContain(fakeToken);
  });

  it('surfaces prWarning when commit succeeds but PR creation returns HTTP 403', async () => {
    const headers = makeAuthHeaders();
    const fakeToken = ['github_pat', '11ZZZZ9999YYYY8888XXXX7777'].join('_');

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init: any) => {
      const url = String(input);
      const method = String(init?.method || 'GET').toUpperCase();
      if (url.includes('/git/ref/heads/feat/pr-warn')) {
        return new Response(JSON.stringify({ object: { sha: 'head_sha_pr1' } }), { status: 200 });
      }
      if (url.includes('/git/commits/head_sha_pr1')) {
        return new Response(JSON.stringify({ sha: 'head_sha_pr1', tree: { sha: 'tree_sha_pr1' } }), { status: 200 });
      }
      if (url.includes('/git/trees/tree_sha_pr1')) {
        return new Response(JSON.stringify({ sha: 'tree_sha_pr1', truncated: false, tree: [] }), { status: 200 });
      }
      if (url.includes('/git/blobs')) {
        return new Response(JSON.stringify({ sha: 'blob_sha_pr1' }), { status: 201 });
      }
      if (url.includes('/git/trees') && method === 'POST') {
        return new Response(JSON.stringify({ sha: 'new_tree_pr1' }), { status: 201 });
      }
      if (url.includes('/git/commits') && method === 'POST') {
        return new Response(JSON.stringify({ sha: 'new_commit_pr1' }), { status: 201 });
      }
      if (url.includes('/git/refs/heads/feat/pr-warn') && method === 'PATCH') {
        return new Response(JSON.stringify({ object: { sha: 'new_commit_pr1' } }), { status: 200 });
      }
      if (url.includes('/pulls') && method === 'GET') {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.includes('/pulls') && method === 'POST') {
        return new Response('Resource not accessible by personal access token', { status: 403 });
      }
      return new Response('{}', { status: 404 });
    });

    const res = await app.request('/api/v1/owner/deploy/push-to-github', {
      method: 'POST',
      headers,
      body: JSON.stringify({ githubToken: fakeToken, branch: 'feat/pr-warn', files: ['package.json'] })
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(json.success).toBe(true);
    expect(json.data.prUrl).toBeNull();
    expect(json.data.prWarning).toContain('Pull requests: Read and write');
    expect(JSON.stringify(json)).not.toContain(fakeToken);
  });

  it('respects valid GITHUB_REPOSITORY overrides and ignores unsafe path segments', async () => {
    const headers = makeAuthHeaders();
    const fakeToken = ['ghp', 'RepoOverrideTestToken12345678'].join('_');
    const seenUrls: string[] = [];

    process.env.GITHUB_REPOSITORY = 'octo-org/safe-repo';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      seenUrls.push(String(input));
      return new Response(JSON.stringify({ sha: 'tree_sha_override', truncated: false, tree: [] }), { status: 200 });
    });

    const okRes = await app.request('/api/v1/owner/deploy/changed-files-manifest?branch=main', {
      headers: { ...headers, 'x-github-token': fakeToken }
    });
    expect(okRes.status).toBe(200);
    const okJson = (await okRes.json()) as any;
    expect(okJson.data.repo).toBe('octo-org/safe-repo');
    expect(okJson.data.repoSource).toBe('env');
    expect(seenUrls[0]).toContain('https://api.github.com/repos/octo-org/safe-repo/git/trees/main');

    seenUrls.length = 0;
    process.env.GITHUB_REPOSITORY = '../evil/repo';
    const fallbackRes = await app.request('/api/v1/owner/deploy/changed-files-manifest?branch=main', {
      headers: { ...headers, 'x-github-token': fakeToken }
    });
    expect(fallbackRes.status).toBe(200);
    const fallbackJson = (await fallbackRes.json()) as any;
    expect(fallbackJson.data.repo).toBe('harshavardhankotu/ai-marketing-organization');
    expect(fallbackJson.data.repoSource).toBe('default');
  });

  it('rejects identical head and base branches cleanly with HTTP 400 SAME_HEAD_AND_BASE_BRANCH', async () => {
    const headers = makeAuthHeaders();
    const fakeToken = ['ghp', 'SameBranchCheckToken12345678'].join('_');

    const res = await app.request('/api/v1/owner/deploy/push-to-github', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        githubToken: fakeToken,
        branch: 'feat/release-a',
        baseBranch: 'FEAT/RELEASE-A',
        files: ['package.json']
      })
    });
    expect(res.status).toBe(400);
    const json = (await res.json()) as any;
    expect(json.error).toBe('SAME_HEAD_AND_BASE_BRANCH');
  });

  it('sends valid GitHub API headers (no Content-Type on GET), handles prefix-match ref arrays, and sanitizes PR title to one line', async () => {
    const headers = makeAuthHeaders();
    const fakeToken = ['ghp', 'PayloadAuditTokenValue1234567'].join('_');
    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body: any }> = [];

    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init: any) => {
      const url = String(input);
      const method = String(init?.method || 'GET').toUpperCase();
      const hdrs = (init?.headers || {}) as Record<string, string>;
      const parsedBody = init?.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ url, method, headers: hdrs, body: parsedBody });

      if (url.includes('/git/ref/heads/feat/sync') && method === 'GET') {
        // GitHub returns prefix-matched array when exact branch does not exist
        return new Response(
          JSON.stringify([{ ref: 'refs/heads/feat/sync-old', object: { sha: 'old_sha_999' } }]),
          { status: 200 }
        );
      }
      if (url.includes('/git/ref/heads/main') && method === 'GET') {
        return new Response(
          JSON.stringify({ ref: 'refs/heads/main', object: { sha: 'main_sha_001' } }),
          { status: 200 }
        );
      }
      if (url.endsWith('/git/refs') && method === 'POST') {
        return new Response(
          JSON.stringify({ ref: 'refs/heads/feat/sync', object: { sha: 'main_sha_001' } }),
          { status: 201 }
        );
      }
      if (url.includes('/git/commits/main_sha_001') && method === 'GET') {
        return new Response(
          JSON.stringify({ sha: 'main_sha_001', tree: { sha: 'base_tree_001' } }),
          { status: 200 }
        );
      }
      if (url.includes('/git/trees/base_tree_001') && method === 'GET') {
        return new Response(
          JSON.stringify({ sha: 'base_tree_001', truncated: false, tree: [] }),
          { status: 200 }
        );
      }
      if (url.endsWith('/git/blobs') && method === 'POST') {
        return new Response(JSON.stringify({ sha: 'blob_sha_001' }), { status: 201 });
      }
      if (url.endsWith('/git/trees') && method === 'POST') {
        return new Response(JSON.stringify({ sha: 'new_tree_001' }), { status: 201 });
      }
      if (url.endsWith('/git/commits') && method === 'POST') {
        return new Response(JSON.stringify({ sha: 'new_commit_001' }), { status: 201 });
      }
      if (url.includes('/git/refs/heads/feat/sync') && method === 'PATCH') {
        return new Response(JSON.stringify({ object: { sha: 'new_commit_001' } }), { status: 200 });
      }
      if (url.includes('/pulls?') && method === 'GET') {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (url.endsWith('/pulls') && method === 'POST') {
        return new Response(
          JSON.stringify({ number: 151, html_url: 'https://github.com/harshavardhankotu/ai-marketing-organization/pull/151' }),
          { status: 201 }
        );
      }
      return new Response('{}', { status: 404 });
    });

    const res = await app.request('/api/v1/owner/deploy/push-to-github', {
      method: 'POST',
      headers,
      body: JSON.stringify({
        githubToken: fakeToken,
        branch: 'feat/sync',
        baseBranch: 'main',
        commitMessage: 'feat: sync bridge\n\nDetailed second paragraph',
        files: ['package.json']
      })
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(json.data.prNumber).toBe(151);

    for (const c of calls) {
      expect(c.headers.Accept).toBe('application/vnd.github+json');
      expect(c.headers['X-GitHub-Api-Version']).toBe('2022-11-28');
      expect(c.headers['User-Agent']).toBeTruthy();
      expect(c.headers.Authorization).toBe(`Bearer ${fakeToken}`);
      if (c.method === 'GET') {
        expect(c.headers['Content-Type']).toBeUndefined();
      } else {
        expect(c.headers['Content-Type']).toBe('application/json');
      }
    }

    const createRef = calls.find((c) => c.method === 'POST' && c.url.endsWith('/git/refs'));
    expect(createRef?.body).toEqual({ ref: 'refs/heads/feat/sync', sha: 'main_sha_001' });

    const blobCall = calls.find((c) => c.method === 'POST' && c.url.endsWith('/git/blobs'));
    expect(blobCall?.body?.encoding).toBe('base64');
    expect(typeof blobCall?.body?.content).toBe('string');

    const treeCall = calls.find((c) => c.method === 'POST' && c.url.endsWith('/git/trees'));
    expect(treeCall?.body?.base_tree).toBe('base_tree_001');
    expect(treeCall?.body?.tree?.[0]).toEqual({
      path: 'package.json',
      mode: '100644',
      type: 'blob',
      sha: 'blob_sha_001'
    });

    const commitCall = calls.find((c) => c.method === 'POST' && c.url.endsWith('/git/commits'));
    expect(commitCall?.body).toEqual({
      message: 'feat: sync bridge\n\nDetailed second paragraph',
      tree: 'new_tree_001',
      parents: ['main_sha_001']
    });

    const patchRef = calls.find((c) => c.method === 'PATCH' && c.url.includes('/git/refs/heads/feat/sync'));
    expect(patchRef?.body).toEqual({ sha: 'new_commit_001', force: false });

    const prCall = calls.find((c) => c.method === 'POST' && c.url.endsWith('/pulls'));
    expect(prCall?.body?.title).toBe('feat: sync bridge');
    expect(prCall?.body?.head).toBe('feat/sync');
    expect(prCall?.body?.base).toBe('main');
  });
});
