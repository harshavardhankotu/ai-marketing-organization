import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_PATH = ':memory:';
});

import fs from 'node:fs';
import path from 'node:path';
import app from '../../src/index.js';
import { resolveTelegramBotToken } from '../../src/config/env.js';
import { TelegramBotAdapter as NotificationsTelegramAdapter } from '../../src/notifications/telegram-adapter.js';
import { OwnerDigestService } from '../../src/revenue/owner-digest.js';
import { getDb } from '../../src/db/client.js';
import { D1Client } from '../../src/db/d1-client.js';
import { D1RevenueRepository } from '../../src/db/d1-revenue-repository.js';
import { SystemReadinessEngine } from '../../src/control-plane/system-readiness.js';
import { resetPublicApiCachesForTesting } from '../../src/routes/api.js';
import { AutonomousDealDiscoveryEngine } from '../../src/commission/autonomous-deal-discovery-engine.js';
import { YouTubeReviewEnricher } from '../../src/integrations/youtube-review-enricher.js';
import {
  clearCampaignComparisonCache,
  discoverLongTailComparisonSeedsFromGoogleSuggest,
  loadAllActiveComparisonPages
} from '../../src/commission/campaign-comparison-page.js';
import { IndexNowClient } from '../../src/integrations/indexnow-client.js';
import { TelegramBotAdapter } from '../../src/integrations/telegram-adapter.js';
import { GoogleSuggestClient } from '../../src/integrations/google-suggest-client.js';
import { renderSiteAuditPage } from '../../src/tools/site-audit/site-audit-page.js';

function seedBuyerFirstFixtures() {
  const db = getDb();

  const campaigns = [
    {
      id: '5507',
      name: 'HDFC Swiggy Credit Card CPL',
      domain: 'applyonline.hdfc.bank.in',
      status: 'ACTIVE',
      payout_model: 'CPL',
      payout_rate: '1800',
      cookie_days: 30,
      category: 'BFSI Credit Cards'
    },
    {
      id: '4615',
      name: 'Axis Bank Credit Card CPL',
      domain: 'web.axis.bank.in',
      status: 'ACTIVE',
      payout_model: 'CPL',
      payout_rate: '1500',
      cookie_days: 30,
      category: 'BFSI Credit Cards'
    },
    {
      id: '5465',
      name: 'HDFC Bank Credit Cards',
      domain: 'hdfcbank.com',
      status: 'ACTIVE',
      payout_model: 'CPL',
      payout_rate: '1600',
      cookie_days: 30,
      category: 'BFSI Credit Cards'
    },
    {
      id: '4606',
      name: 'IDFC First Credit Card',
      domain: 'idfcfirstbank.com',
      status: 'ACTIVE',
      payout_model: 'CPL',
      payout_rate: '1400',
      cookie_days: 30,
      category: 'BFSI Credit Cards'
    },
    {
      id: '3801',
      name: 'MakeMyTrip Flights & Hotels',
      domain: 'makemytrip.com',
      status: 'ACTIVE',
      payout_model: 'CPS',
      payout_rate: '3.5%',
      cookie_days: 30,
      category: 'Travel & Hospitality'
    },
    {
      id: '80705',
      name: 'EaseMyTrip Flights',
      domain: 'easemytrip.com',
      status: 'ACTIVE',
      payout_model: 'CPS',
      payout_rate: '3.5%',
      cookie_days: 30,
      category: 'Travel & Hospitality'
    },
    {
      id: '5622',
      name: 'Air India Official Booking',
      domain: 'airindia.com',
      status: 'ACTIVE',
      payout_model: 'CPS',
      payout_rate: '4.0%',
      cookie_days: 30,
      category: 'Travel & Hospitality'
    },
    {
      id: '9911',
      name: 'HealthKart Wellness & Supplements',
      domain: 'healthkart.com',
      status: 'ACTIVE',
      payout_model: 'CPS',
      payout_rate: '8%',
      cookie_days: 30,
      category: 'Health & Beauty'
    }
  ];

  const upsertCamp = db.prepare(`
    INSERT INTO cuelinks_campaigns (
      campaign_id, name, merchant_domain, category, payout_model, payout_rate,
      cookie_days, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, datetime('now'), datetime('now'))
    ON CONFLICT(campaign_id) DO UPDATE SET
      name = excluded.name,
      merchant_domain = excluded.merchant_domain,
      category = excluded.category,
      payout_rate = excluded.payout_rate,
      status = excluded.status,
      updated_at = datetime('now')
  `);

  for (const c of campaigns) {
    upsertCamp.run(
      c.id,
      c.name,
      c.domain,
      c.category,
      c.payout_model,
      c.payout_rate,
      c.cookie_days,
      c.status
    );
  }

  // Ensure valid partner + partner_offers + fresh public_deals exist for public deals warm cache
  db.prepare(`
    INSERT INTO partners (
      id, organization_id, name, industry, website, partner_type, commission_type,
      commission_rate, approval_status, active_status, network, authorization_status, category, updated_at
    ) VALUES ('part_warm_cache_electronics', 'org_owner_primary', 'Vijay Sales', 'Consumer Electronics', 'https://www.vijaysales.com', 'AFFILIATE', 'PERCENTAGE', 5.0, 'APPROVED', 1, 'CUELINKS', 'AUTHORIZED', 'Consumer Electronics', datetime('now'))
    ON CONFLICT(id) DO UPDATE SET approval_status = 'APPROVED', active_status = 1, authorization_status = 'AUTHORIZED', updated_at = datetime('now')
  `).run();

  for (let i = 1; i <= 5; i++) {
    const dealId = `deal_warm_cache_${i}`;
    const offerId = `off_warm_cache_${i}`;
    const targetUrl = `https://www.vijaysales.com/p/sony-wireless-earbuds-${i}`;
    db.prepare(`
      INSERT INTO partner_offers (
        id, partner_id, organization_id, title, offer_slug, category, target_customer,
        price_inr, commission_model, commission_amount_inr, destination_url, authorized_tracking_url,
        status, availability, active, last_verified_at, updated_at
      ) VALUES (?, 'part_warm_cache_electronics', 'org_owner_primary', ?, ?, 'Consumer Electronics', 'India buyers', ?, 'PERCENTAGE', 5.0, ?, ?, 'ACTIVE', 'IN_STOCK', 1, datetime('now'), datetime('now'))
      ON CONFLICT(id) DO UPDATE SET status = 'ACTIVE', active = 1, updated_at = datetime('now')
    `).run(
      offerId,
      `Sony Wireless Audio ${i}`,
      `sony-wireless-audio-warm-${i}`,
      2999 + i * 100,
      targetUrl,
      `https://linksredirect.com/?cid=331585&url=${encodeURIComponent(targetUrl)}`
    );

    db.prepare(`
      INSERT INTO public_deals (
        id, slug, canonical_slug, title, brand, merchant, category, sector_code,
        product_url, affiliate_url, current_price_inr, reference_price_inr,
        discount_percent, availability, verification_status, is_monetizable,
        product_verified, affiliate_verified, evidence_json,
        last_verified_at, created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, 'Sony', 'Vijay Sales', 'Consumer Electronics', 'SECTOR_A_ELECTRONICS_DEVICES',
        ?, ?, ?, ?, 25, 'IN_STOCK', 'VERIFIED', 1, 1, 1, ?,
        datetime('now'), datetime('now'), datetime('now')
      ) ON CONFLICT(id) DO UPDATE SET
        availability = 'IN_STOCK',
        verification_status = 'VERIFIED',
        is_monetizable = 1,
        product_verified = 1,
        affiliate_verified = 1,
        last_verified_at = datetime('now'),
        updated_at = datetime('now')
    `).run(
      dealId,
      `sony-wireless-earbuds-gen-${i}`,
      `sony-wireless-earbuds-gen-${i}`,
      `Sony Wireless Earbuds Generation ${i}`,
      targetUrl,
      `https://linksredirect.com/?cid=331585&url=${encodeURIComponent(targetUrl)}`,
      2999 + i * 100,
      3999 + i * 100,
      JSON.stringify({
        partnerId: 'part_warm_cache_electronics',
        offerId,
        sourceProvider: 'cuelinks',
        payoutRate: '5%',
        verifiedCommissionRatePercent: 5
      })
    );
  }
}

describe('Buyer-First Acquisition Loop, Warm Cache & Consumer Branding', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
    process.env.NODE_ENV = 'test';
    process.env.PUBLIC_SITE_NAME = 'AI Marketing Organization';
    process.env.PUBLIC_SITE_URL = 'https://ai-marketing-organization.onrender.com';
    process.env.ALLOW_PUBLIC_API_CACHE_IN_TEST = 'true';

    const db = getDb();
    try {
      db.prepare("DELETE FROM durable_events WHERE id IN ('longtail_c_page_seeds_latest') OR event_type IN ('INDEXNOW_BATCH_SUBMITTED', 'TELEGRAM_UTM_COMPARISON_POST', 'OWNER_REAL_EVENT_ALERT', 'CAMPAIGN_OUTBOUND_CLICK', 'PAGE_FUNNEL_VISIT')").run();
    } catch {}

    IndexNowClient.resetInstance();
    resetPublicApiCachesForTesting();
    clearCampaignComparisonCache();
    AutonomousDealDiscoveryEngine.invalidateEligibleDealsCache();
    YouTubeReviewEnricher.getInstance().clearMemoryCache();
    seedBuyerFirstFixtures();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    resetPublicApiCachesForTesting();
    clearCampaignComparisonCache();
    AutonomousDealDiscoveryEngine.invalidateEligibleDealsCache();
    YouTubeReviewEnricher.getInstance().clearMemoryCache();
    vi.restoreAllMocks();
  });

  it('1. Serves warm GET /api/v1/public/deals from memory cache with zero D1 reads on repeat calls', async () => {
    const engine = AutonomousDealDiscoveryEngine.getInstance();
    const yt = YouTubeReviewEnricher.getInstance();
    const d1Repo = D1RevenueRepository.getInstance();
    const engineSpy = vi.spyOn(engine, 'getEligiblePublicDeals');
    const ytSpy = vi.spyOn(yt, 'enrichDeals');
    const querySpy = vi.spyOn(d1Repo, 'query');
    const queryOneSpy = vi.spyOn(d1Repo, 'queryOne');

    const startCold = Date.now();
    const res1 = await app.request('/api/v1/public/deals?limit=10');
    const coldMs = Date.now() - startCold;
    expect(res1.status).toBe(200);
    const body1 = await res1.json();
    expect(body1.success).toBe(true);
    expect(Array.isArray(body1.data?.deals)).toBe(true);
    expect(body1.data.deals.length).toBeGreaterThan(0);
    expect(engineSpy).toHaveBeenCalledTimes(1);
    expect(ytSpy).toHaveBeenCalledTimes(1);
    expect(coldMs).toBeLessThan(2000);

    engineSpy.mockClear();
    ytSpy.mockClear();
    querySpy.mockClear();
    queryOneSpy.mockClear();

    const startWarm = Date.now();
    const res2 = await app.request('/api/v1/public/deals?limit=10');
    const warmMs = Date.now() - startWarm;
    expect(res2.status).toBe(200);
    const body2 = await res2.json();
    expect(res2.headers.get('X-Deals-Cache')).toBe('FRESH_HIT');
    expect(body2.data?.diagnostics?.cacheState).toBe('FRESH_HIT');
    expect(body2.data.deals.length).toBe(body1.data.deals.length);
    // Zero catalog reloads and zero post-cache YouTube/D1 queries on warm hit
    expect(engineSpy).not.toHaveBeenCalled();
    expect(ytSpy).not.toHaveBeenCalled();
    expect(querySpy).not.toHaveBeenCalled();
    expect(queryOneSpy).not.toHaveBeenCalled();
    expect(warmMs).toBeLessThan(300);
  });

  it('2. Renders clean consumer-first /c/:slug pages with breakeven calculator, zero developer branding, 301 aliases, and ?r= short attribution', async () => {
    const slugs = [
      'hdfc-swiggy-calculator',
      'hdfc-swiggy-vs-axis',
      'idfc-vs-hdfc',
      'makemytrip-vs-easemytrip',
      'air-india-vs-mmt'
    ];

    for (const slug of slugs) {
      const res = await app.request(`/c/${slug}?r=g`);
      expect(res.status).toBe(200);
      const html = await res.text();
      if (slug.includes('makemytrip') || slug.includes('air-india')) {
        expect(html).toContain('Price Drop Deals India');
      } else {
        expect(html).toContain('India Editorial Card Fee-Breakeven &amp; Comparison Guide');
        expect(html).not.toMatch(/\b(price\s*drop\s*deals?|coupons?|deals?)\b/i);
      }
      expect(html).not.toContain('AI Marketing Organization');
      expect(html).not.toContain('Autonomous Pipeline');
      expect(html).toContain('"@type":"FAQPage"');
      expect(html).toContain('"@type":"WebApplication"');
      expect(html).toContain('"@type":"BreadcrumbList"');
      expect(html).toContain('cmp-fee');
      expect(html).toContain('cmp-net-value');
      expect(html).toContain('cmp-breakeven');
      expect(html).toContain(`https://ai-marketing-organization.onrender.com/c/${slug}`);
      expect(html).toContain('/go/campaign/');
      expect(html).toContain('&amp;r=g');
    }

    // Legacy /c/:longSlug redirects 301 cleanly to canonical short slug while preserving ?r=
    const aliasRes = await app.request('/c/hdfc-swiggy-vs-axis-credit-card?r=tg');
    expect(aliasRes.status).toBe(301);
    expect(aliasRes.headers.get('location')).toBe('/c/hdfc-swiggy-vs-axis?r=tg');

    // Compact ?r=tg maps cleanly into /go/campaign/:id attribution and records structured D1 telemetry
    const { CuelinksSyncManager } = await import('../../src/commission/cuelinks-sync-manager.js');
    vi.spyOn(CuelinksSyncManager.getInstance(), 'resolveCampaignTrackingUrl').mockResolvedValueOnce({
      trackingUrl: 'https://linksredirect.com/?cid=331585&subid=compare_hdfc_swiggy_calculator&url=https%3A%2F%2Fapplyonline.hdfc.bank.in%2F',
      source: 'CAMPAIGN_AFFILIATE_URL',
      channelId: 331585
    } as any);
    const redirectRes = await app.request('/go/campaign/5507?r=tg&subid=compare_hdfc_swiggy_calculator', {
      headers: {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36'
      }
    });
    expect(redirectRes.status).toBe(302);

    // Owner alert + funnel visit recorded cleanly on real ?r=g human visit
    const tg = TelegramBotAdapter.getInstance();
    vi.spyOn(tg, 'sendOwnerAlert').mockResolvedValue(true);
    const visitRes = await app.request('/c/hdfc-swiggy-calculator?r=g', {
      headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/130.0.0.0 Safari/537.36' }
    });
    expect(visitRes.status).toBe(200);
    await new Promise((r) => setTimeout(r, 150));

    const db = getDb();
    const visitRows = db
      .prepare(`SELECT payload_json FROM durable_events WHERE event_type = 'PAGE_FUNNEL_VISIT' ORDER BY created_at DESC LIMIT 10`)
      .all() as Array<{ payload_json: string }>;
    const matchedVisit = visitRows
      .map((r) => JSON.parse(r.payload_json || '{}'))
      .find((p) => p.shortCode === 'g' && p.utmSource === 'google' && p.utmMedium === 'organic_search');
    expect(matchedVisit).toBeTruthy();
    expect(matchedVisit.utmCampaign).toBe('search_discover');

    const outboundRows = db
      .prepare(`SELECT payload_json FROM durable_events WHERE event_type = 'CAMPAIGN_OUTBOUND_CLICK' ORDER BY created_at DESC LIMIT 10`)
      .all() as Array<{ payload_json: string }>;
    const matchedOutbound = outboundRows
      .map((r) => JSON.parse(r.payload_json || '{}'))
      .find((p) => p.subId === 'compare_hdfc_swiggy_calculator' && p.utmSource === 'telegram' && p.utmMedium === 'channel_button');
    expect(matchedOutbound).toBeTruthy();
  });

  it('3. Interlinks Google Suggest with active high-payout campaigns while blocking health/skincare/healthkart and updating sitemap/RSS', async () => {
    vi.spyOn(GoogleSuggestClient.getInstance(), 'fetchSuggestions').mockImplementation(async (query: string) => ({
      query,
      provider: 'google_suggest',
      cached: false,
      suggestions: [
        `${query} fee waiver worth it`,
        'healthkart whey protein offer coupon',
        'minimalist sunscreen cashback offer'
      ]
    }));

    const db = getDb();
    const activeRows = db.prepare(`SELECT campaign_id, name, merchant_domain, status, payout_model, payout_rate, cookie_days, category FROM cuelinks_campaigns WHERE status = 'ACTIVE'`).all();
    const seedRes = await discoverLongTailComparisonSeedsFromGoogleSuggest(activeRows, {
      maxSeedQueries: 2,
      siteUrl: 'https://ai-marketing-organization.onrender.com'
    });

    expect(seedRes.queriesExecuted).toBe(2);
    expect(seedRes.seedsDiscovered).toBeGreaterThanOrEqual(2);
    expect(seedRes.urlsToIndex.every((u) => u.includes('/c/') && !u.includes('healthkart') && !u.includes('sunscreen'))).toBe(true);

    // Discovered long-tail pages render immediately under /c/:slug
    const firstSlug = seedRes.urlsToIndex[0].split('/c/')[1];
    const pageRes = await app.request(`/c/${firstSlug}`);
    expect(pageRes.status).toBe(200);
    const pageHtml = await pageRes.text();
    expect(pageHtml).not.toContain('healthkart');
    expect(pageHtml).not.toContain('sunscreen');

    // Loaded comparisons exclude prohibited merchants & expose clean /c/:shortSlug in sitemap + RSS feed
    const allPages = await loadAllActiveComparisonPages({ useCache: false });
    expect(allPages.some((p) => /healthkart|sunscreen/i.test(p.slug))).toBe(false);

    const sitemapRes = await app.request('/sitemap.xml');
    expect(sitemapRes.status).toBe(200);
    const sitemapXml = await sitemapRes.text();
    expect(sitemapXml).toContain('/c/hdfc-swiggy-calculator');
    expect(sitemapXml).toContain(`/c/${firstSlug}`);

    const feedRes = await app.request('/feeds/comparisons.xml');
    expect(feedRes.status).toBe(200);
    const feedXml = await feedRes.text();
    expect(feedXml).toContain('/c/hdfc-swiggy-calculator');
    expect(feedXml).not.toContain('AI Marketing Organization');
  });

  it('4. Serves IndexNow key file when configured (404 when unset) and enforces max 1 batch/UTC day without blocked URLs', async () => {
    delete process.env.INDEXNOW_KEY;
    const unsetRes = await app.request('/idxkey1234567890abcd.txt');
    expect(unsetRes.status).toBe(404);

    process.env.INDEXNOW_KEY = 'idxkey1234567890abcd';
    const keyRes = await app.request('/idxkey1234567890abcd.txt');
    expect(keyRes.status).toBe(200);
    expect((await keyRes.text()).trim()).toBe('idxkey1234567890abcd');

    const mockFetch = vi.fn().mockResolvedValue({ ok: true, status: 200, text: async () => '' });
    const client = IndexNowClient.getInstance();

    const batch1 = await client.submitDailyBatch(
      [
        'https://ai-marketing-organization.onrender.com/c/hdfc-swiggy-calculator',
        'https://ai-marketing-organization.onrender.com/c/hdfc-swiggy-calculator',
        'https://ai-marketing-organization.onrender.com/deals/healthkart-whey-offer',
        'https://ai-marketing-organization.onrender.com/owner/dashboard',
        'https://evil.example.com/c/hdfc-swiggy-calculator'
      ],
      {
        siteUrl: 'https://ai-marketing-organization.onrender.com',
        fetchFn: mockFetch as any,
        allowOutsideRender: true
      }
    );

    expect(batch1.submitted).toBe(true);
    expect(batch1.status).toBe('SUBMITTED');
    expect(batch1.submittedCount).toBe(1);
    expect(mockFetch).toHaveBeenCalledTimes(1);
    const sentBody = JSON.parse(mockFetch.mock.calls[0][1].body);
    expect(sentBody.urlList).toEqual(['https://ai-marketing-organization.onrender.com/c/hdfc-swiggy-calculator']);

    // Second submission same UTC day is bounded cleanly to max 1 batch/day
    const batch2 = await client.submitDailyBatch(
      ['https://ai-marketing-organization.onrender.com/c/idfc-vs-hdfc'],
      {
        siteUrl: 'https://ai-marketing-organization.onrender.com',
        fetchFn: mockFetch as any,
        allowOutsideRender: true
      }
    );
    expect(batch2.submitted).toBe(false);
    expect(batch2.status).toBe('SKIPPED_DAILY_BATCH_ALREADY_SUBMITTED');
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it('5. Formats Telegram comparisons with inline button + /c/:slug?r=tg (zero ugly URL), deduplicates owner alerts, and renders SiteFix ₹499 post-scan banner', async () => {
    process.env.TELEGRAM_ENABLED = 'true';
    process.env.TELEGRAM_BOT_TOKEN = '123456:TEST_TOKEN_SECRET';
    process.env.TELEGRAM_CHAT_ID = '@PriceDropDealsIndia101';
    process.env.TELEGRAM_CHANNEL_ID = '@PriceDropDealsIndia101';

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true, result: { message_id: 909 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    );

    const tg = TelegramBotAdapter.getInstance();
    const postRes = await tg.publishComparisonWithUtm({
      slug: 'hdfc-swiggy-vs-axis-credit-card',
      triggeredBy: 'MANUAL'
    });

    expect(postRes.posted).toBe(true);
    expect(postRes.telegramMessageId).toBe(909);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const tgPayload = JSON.parse(String((fetchSpy.mock.calls[0][1] as any).body));
    expect(tgPayload.text).not.toContain('utm_source=');
    expect(tgPayload.text).not.toContain('https://');
    expect(tgPayload.reply_markup?.inline_keyboard?.[0]?.[0]?.url).toContain('/c/hdfc-swiggy-vs-axis?r=tg');

    // Real-event owner alert fires once per dedup key
    vi.spyOn(tg, 'sendOwnerAlert').mockResolvedValue(true);
    const alert1 = await tg.sendOwnerRealEventAlert('first_cuelinks_conversion', '<b>First conversion!</b>');
    const alert2 = await tg.sendOwnerRealEventAlert('first_cuelinks_conversion', '<b>Duplicate conversion!</b>');
    expect(alert1.sent).toBe(true);
    expect(alert2.sent).toBe(false);
    expect(alert2.skipped).toBe(true);

    // SiteFix audit UI renders clean consumer footer and immediate ₹499 post-scan Fix-Pack CTA
    const auditHtml = renderSiteAuditPage();
    expect(auditHtml).toContain('postScanFixBanner');
    expect(auditHtml).toContain('Get ₹499 Fix-Pack');
    expect(auditHtml).toContain('Self-Serve Fix-Pack Available (₹499 One-Time)');
    expect(auditHtml).not.toContain('AI Marketing Organization');
  });

  it('6. Serves exact BingSiteAuth.xml at /BingSiteAuth.xml and msvalidate.01 meta tag in homepage <head>', async () => {
    const res = await app.request('/BingSiteAuth.xml');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type') || '').toContain('application/xml');
    const body = await res.text();
    expect(body).toContain('<user>33999DDBB036203517D34C320C79792D</user>');

    const homeRes = await app.request('/');
    expect(homeRes.status).toBe(200);
    const homeHtml = await homeRes.text();
    expect(homeHtml).toContain('<meta name="msvalidate.01" content="33999DDBB036203517D34C320C79792D" />');
  });

  it('7. Builds @ai-marketing/shared before D1 migrations in .github/workflows/deploy-cron-worker.yml', () => {
    const workflowPath = fs.existsSync(path.resolve(process.cwd(), '.github/workflows/deploy-cron-worker.yml'))
      ? path.resolve(process.cwd(), '.github/workflows/deploy-cron-worker.yml')
      : path.resolve(process.cwd(), '../../.github/workflows/deploy-cron-worker.yml');
    const yaml = fs.readFileSync(workflowPath, 'utf-8');
    const deployJobSlice = yaml.slice(yaml.indexOf('deploy-cron-worker:'));
    const npmCiIdx = deployJobSlice.indexOf('run: npm ci');
    const buildSharedIdx = deployJobSlice.indexOf('npm run build --workspace=packages/shared');
    const d1MigrateIdx = deployJobSlice.indexOf('Run Cloudflare D1 Migrations');
    expect(npmCiIdx).toBeGreaterThan(-1);
    expect(buildSharedIdx).toBeGreaterThan(npmCiIdx);
    expect(d1MigrateIdx).toBeGreaterThan(buildSharedIdx);
  });

  it('8. Resolves TELEGRAM_BOT_HTTP_API fallback across env helper, adapters, readiness, and OwnerDigestService private alerts', async () => {
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.TELEGRAM_TOKEN;
    delete process.env.TG_BOT_TOKEN;
    delete process.env.TELEGRAM_API_TOKEN;
    process.env.TELEGRAM_BOT_HTTP_API = ['123456789', ':', 'AA', 'SyntheticBotTokenForUnitTests01'].join('');
    process.env.TELEGRAM_OWNER_CHAT_ID = '1122334455';
    process.env.TELEGRAM_ENABLED = 'true';
    process.env.OWNER_API_KEY = 'owner_hygiene_test_key_01';

    expect(resolveTelegramBotToken(process.env)).toBe(['123456789', ':', 'AA', 'SyntheticBotTokenForUnitTests01'].join(''));
    expect(TelegramBotAdapter.getInstance().getToken()).toBe(['123456789', ':', 'AA', 'SyntheticBotTokenForUnitTests01'].join(''));
    expect(NotificationsTelegramAdapter.getInstance().isConfigured()).toBe(true);

    const mockTgFetch = vi.fn().mockResolvedValue(
      new Response(JSON.stringify({ ok: true, result: { message_id: 777 } }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      })
    );
    const digestSend = await OwnerDigestService.getInstance().dispatchDailyTelegramDigest({
      forceSend: true,
      customFetch: mockTgFetch as any
    });
    expect(digestSend.sent).toBe(true);
    expect(digestSend.messageId).toBe(777);
    expect(String(mockTgFetch.mock.calls[0][0])).toContain(['123456789', ':', 'AA', 'SyntheticBotTokenForUnitTests01'].join(''));
  });

  it('9. Excludes smoke_check, web_open_graph, web_robots_sitemap, web_json_ld, and web_whatsapp_preview from verifiedHumanVisits7d and human session totals', async () => {
    process.env.OWNER_API_KEY = 'owner_hygiene_test_key_02';
    const db = getDb();

    // Clear prior funnel/session rows cleanly inside isolated test DB
    db.prepare("DELETE FROM durable_events WHERE event_type IN ('PAGE_FUNNEL_VISIT', 'SHOPPING_PAGE_VIEW', 'CAMPAIGN_OUTBOUND_CLICK')").run();
    db.prepare("DELETE FROM traffic_sessions").run();

    // Seed 5 excluded preview/crawler visits + 1 genuine human visit in durable_events
    const excludedSources = ['smoke_check', 'web_open_graph', 'web_robots_sitemap', 'web_json_ld', 'web_whatsapp_preview'];
    excludedSources.forEach((src, idx) => {
      db.prepare(`
        INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
        VALUES (?, 'PAGE_FUNNEL_VISIT', 'org_owner_primary', ?, datetime('now'))
      `).run(
        `evt_excl_${idx}`,
        JSON.stringify({ pagePath: '/compare/hdfc-swiggy-vs-axis-credit-card', source: src, utmSource: src })
      );

      db.prepare(`
        INSERT INTO traffic_sessions (
          id, business_id, visitor_id, session_id, source, referrer, landing_page, timestamp,
          utm_source, traffic_evidence_status, is_external, verification_reason, created_at
        ) VALUES (?, 'biz_platform_aro', ?, ?, ?, '', '/sitefix', datetime('now'), ?, 'VERIFIED_EXTERNAL', 1, 'GENUINE_BROWSER_VISIT', datetime('now'))
      `).run(`sess_excl_${idx}`, `vis_excl_${idx}`, `s_excl_${idx}`, src, src);
    });

    db.prepare(`
      INSERT INTO traffic_sessions (
        id, business_id, visitor_id, session_id, source, referrer, landing_page, timestamp,
        utm_source, utm_medium, traffic_evidence_status, is_external, verification_reason, created_at
      ) VALUES ('sess_excl_utm_medium_only', 'biz_platform_aro', 'vis_excl_med', 's_excl_med', 'web', '', '/tools/open-graph-checker', datetime('now'), 'direct', 'web_open_graph', 'VERIFIED_EXTERNAL', 1, 'GENUINE_BROWSER_VISIT', datetime('now'))
    `).run();

    // Seed 1 genuine organic human visit + session
    db.prepare(`
      INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
      VALUES ('evt_real_human_1', 'PAGE_FUNNEL_VISIT', 'org_owner_primary', ?, datetime('now'))
    `).run(JSON.stringify({ pagePath: '/compare/hdfc-swiggy-vs-axis-credit-card', trafficClass: 'verified_human', utmSource: 'google', utmMedium: 'organic_search' }));

    db.prepare(`
      INSERT INTO traffic_sessions (
        id, business_id, visitor_id, session_id, source, referrer, landing_page, timestamp,
        utm_source, traffic_evidence_status, is_external, verification_reason, created_at
      ) VALUES ('sess_real_human_1', 'biz_platform_aro', 'vis_real_1', 's_real_1', 'web', 'https://google.com', '/sitefix', datetime('now'), 'google', 'VERIFIED_EXTERNAL', 1, 'GENUINE_BROWSER_VISIT', datetime('now'))
    `).run();

    // Direct visit to /c/... with excluded source=web_open_graph is ignored
    const previewVisitRes = await app.request('/c/hdfc-swiggy-calculator?source=web_open_graph&utm_source=smoke_check', {
      headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0' }
    });
    expect(previewVisitRes.status).toBe(200);
    await new Promise((r) => setTimeout(r, 100));

    const headers = { 'x-owner-api-key': 'owner_hygiene_test_key_02', 'x-organization-id': 'org_owner_primary' };
    const todayRes = await app.request('/api/v1/owner/today', { headers });
    expect(todayRes.status).toBe(200);
    const todayBody = await todayRes.json();
    expect(todayBody.data?.operatingScorecard?.used?.verifiedHumanVisits7d).toBe(1);

    const funnelRes = await app.request('/api/v1/owner/page-funnel?windowDays=7', { headers });
    expect(funnelRes.status).toBe(200);
    const funnelBody = await funnelRes.json();
    expect(funnelBody.summary?.totalVerifiedHumanVisits).toBe(1);

    const revFunnelRes = await app.request('/api/v1/public/revenue-funnel?fresh=true');
    expect(revFunnelRes.status).toBe(200);
    const revFunnelBody = await revFunnelRes.json();
    expect(revFunnelBody.data?.funnel?.verifiedExternalVisits).toBe(1);
    expect(revFunnelBody.data?.funnel?.externalPageViews).toBe(1);
  });

  it('10. /api/v1/system/readiness reports DEGRADED_BUDGET_EXHAUSTED (not READY_FOR_REAL_EXPERIMENT) when DAILY_BACKGROUND_BUDGET_EXCEEDED', async () => {
    const d1Client = D1Client.getInstance();
    const realStatus = d1Client.getD1Status();
    const statusSpy = vi.spyOn(d1Client, 'getD1Status').mockReturnValue({
      ...realStatus,
      status: 'DAILY_BACKGROUND_BUDGET_EXCEEDED',
      d1Health: 'DEGRADED_QUOTA_EXHAUSTED',
      quotaStatus: 'DEGRADED_QUOTA_EXHAUSTED',
      dailyBackgroundBudgetExceeded: true
    });

    try {
      const res = await app.request('/api/v1/system/readiness');
      expect(res.status).toBe(200);
      const body = await res.json();
      expect(body.success).toBe(true);
      expect(body.data?.operatingState).toBe('DEGRADED_BUDGET_EXHAUSTED');
      expect(body.data?.status).toBe('DEGRADED_BUDGET_EXHAUSTED');
      expect(body.data?.operatingState).not.toBe('READY_FOR_REAL_EXPERIMENT');

      const asyncReport = await SystemReadinessEngine.evaluateReadinessAsync('biz_platform_aro');
      expect(asyncReport.operatingState).toBe('DEGRADED_BUDGET_EXHAUSTED');
      expect(asyncReport.status).toBe('DEGRADED_BUDGET_EXHAUSTED');
    } finally {
      statusSpy.mockRestore();
    }
  });
});
