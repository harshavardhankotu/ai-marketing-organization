import { describe, it, expect, beforeEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import app, { resetSitemapCacheForTesting } from '../../src/index.js';
import { resetDbForTesting } from '../../src/db/client.js';
import { seedDatabase } from '../../src/db/seed.js';

const CANONICAL_ORIGIN = 'https://ai-marketing-organization.onrender.com';

describe('SEO /robots.txt and /sitemap.xml regression checks', () => {
  beforeEach(() => {
    resetDbForTesting();
    seedDatabase();
    resetSitemapCacheForTesting();
  });

  it('GET /robots.txt returns HTTP 200 text/plain allowing crawl and referencing canonical sitemap', async () => {
    const res = await app.request('/robots.txt');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/plain');

    const body = await res.text();
    expect(body).toContain('User-agent: *');
    expect(body).toContain('Allow: /');
    expect(body).toContain('Disallow: /api/v1/auth/');
    expect(body).toContain('Disallow: /admin');
    expect(body).not.toMatch(/^Disallow:\s*\/$/m);
    expect(body).toContain(`Sitemap: ${CANONICAL_ORIGIN}/sitemap.xml`);
    expect(body).not.toContain('aimarketing.org');
  });

  it('GET /sitemap.xml returns HTTP 200 valid XML with canonical production URLs only', async () => {
    const res = await app.request('/sitemap.xml');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('application/xml');

    const body = await res.text();
    expect(body).toContain('<?xml version="1.0" encoding="UTF-8"?>');
    expect(body).toContain('<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">');
    expect(body).toContain(`<loc>${CANONICAL_ORIGIN}/</loc>`);
    expect(body).toContain(`<loc>${CANONICAL_ORIGIN}/deals</loc>`);
    expect(body).not.toContain('aimarketing.org');
  });

  it('public/sitemap.xml and packages/backend/public/sitemap.xml have no stale aimarketing.org URLs and use canonical origin only', () => {
    const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
    const staticSitemapPaths = [
      path.resolve(repoRoot, 'public/sitemap.xml'),
      path.resolve(repoRoot, 'packages/backend/public/sitemap.xml')
    ];

    for (const staticSitemapPath of staticSitemapPaths) {
      expect(fs.existsSync(staticSitemapPath)).toBe(true);
      const xml = fs.readFileSync(staticSitemapPath, 'utf-8');
      expect(xml).toContain(`<loc>${CANONICAL_ORIGIN}/</loc>`);
      expect(xml).not.toContain('aimarketing.org');
    }
  });
});
