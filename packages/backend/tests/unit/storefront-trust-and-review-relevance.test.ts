import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_PATH = ':memory:';
});

import { getDb, closeDb } from '../../src/db/client.js';
import { YouTubeReviewEnricher } from '../../src/integrations/youtube-review-enricher.js';
import { apiRouter } from '../../src/routes/api.js';
import { Hono } from 'hono';

describe('Storefront Trust & YouTube Review Relevance', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    closeDb();
    getDb();
    YouTubeReviewEnricher.resetInstance();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it('filters out mismatched YouTube reviews and accepts matching product reviews', async () => {
    const enricher = YouTubeReviewEnricher.getInstance();
    const deal = {
      id: 'deal_minimalist_serum',
      title: 'Minimalist 10% Niacinamide Face Serum 30ml',
      brand: 'Minimalist',
      merchant: 'Nykaa',
      category: 'Skincare'
    };

    expect(
      enricher.isRelevantReview(
        { title: 'Samsung Galaxy S24 Ultra Camera Review', channelTitle: 'TechReviewer' },
        deal
      )
    ).toBe(false);

    expect(
      enricher.isRelevantReview(
        { title: 'Minimalist 10% Niacinamide Serum Honest Review India', channelTitle: 'SkinScience' },
        deal
      )
    ).toBe(true);
  });

  it('defaults public deal feeds and comparison pages to Price Drop Deals when PUBLIC_SITE_NAME is unset', async () => {
    delete process.env.PUBLIC_SITE_NAME;
    const app = new Hono();
    app.route('/api/v1', apiRouter);

    const feedRes = await app.request('/api/v1/feeds/deals.xml');
    expect(feedRes.status).toBe(200);
    const feedXml = await feedRes.text();
    expect(feedXml).toContain('Price Drop Deals — Verified Commercial Deals Feed');
    expect(feedXml).not.toContain('AI Marketing Organization — Verified Commercial Deals Feed');
  });
});
