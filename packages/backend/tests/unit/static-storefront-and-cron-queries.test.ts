import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Hono } from 'hono';
import { closeDb, getDb } from '../../src/db/client.js';
import { D1Client } from '../../src/db/d1-client.js';
import { D1RevenueRepository } from '../../src/db/d1-revenue-repository.js';
import { DurableJobQueue } from '../../src/automation/durable-job-queue.js';
import { AutomationRegistryEngine } from '../../src/automation/automation-registry-engine.js';
import { AutonomousDealDiscoveryEngine } from '../../src/commission/autonomous-deal-discovery-engine.js';
import { CuelinksV3Client } from '../../src/commission/cuelinks-v3-client.js';
import { CuelinksSyncManager } from '../../src/commission/cuelinks-sync-manager.js';
import { CommercialOpportunitySelector } from '../../src/commission/commercial-opportunity-selector.js';
import { StaticSiteGenerator, isFreshVerifiedDeal } from '../../src/commission/static-site-generator.js';
import { apiRouter } from '../../src/routes/api.js';
import { buildStaticStorefront, validateSitemapXmlWithPython } from '../../../../scripts/build-static-storefront.mjs';

function makeFreshSkincareDeals(nowIso: string) {
  return [
    {
      id: 'deal_fresh_acer_aspire_lite',
      slug: 'acer-aspire-lite-al15-52-core-i5-16gb-laptop',
      canonicalSlug: 'acer-aspire-lite-al15-52-core-i5-16gb-laptop',
      title: 'Acer Aspire Lite AL15-52 Intel Core i5 16GB RAM 512GB SSD Laptop',
      brand: 'Acer',
      merchant: 'Acer India',
      category: 'Electronics',
      subCategory: 'laptops',
      sectorCode: 'SECTOR_B_ELECTRONICS',
      productUrl: 'https://store.acer.com/en-in/acer-aspire-lite-al15-52',
      trackingUrl: 'https://linksredirect.com/?cid=331585&source=linkkit&url=https%3A%2F%2Fstore.acer.com%2Fen-in%2Facer-aspire-lite-al15-52',
      currentPriceINR: 45990,
      referencePriceINR: 56990,
      currency: 'INR',
      availability: 'IN_STOCK',
      productVerified: true,
      affiliateVerified: true,
      isMonetizable: true,
      affiliateNetwork: 'CUELINKS',
      lastVerifiedAt: nowIso,
      lastCheckedAt: nowIso,
      evidenceJson: { isSeedFallback: false, subCategory: 'laptops' }
    },
    {
      id: 'deal_fresh_acer_swift_go',
      slug: 'acer-swift-go-14-ryzen-5-16gb-laptop',
      canonicalSlug: 'acer-swift-go-14-ryzen-5-16gb-laptop',
      title: 'Acer Swift Go 14 AMD Ryzen 5 16GB RAM 512GB SSD Laptop',
      brand: 'Acer',
      merchant: 'Acer India',
      category: 'Electronics',
      subCategory: 'laptops',
      sectorCode: 'SECTOR_B_ELECTRONICS',
      productUrl: 'https://store.acer.com/en-in/acer-swift-go-14-ryzen5',
      trackingUrl: 'https://linksredirect.com/?cid=331585&source=linkkit&url=https%3A%2F%2Fstore.acer.com%2Fen-in%2Facer-swift-go-14-ryzen5',
      currentPriceINR: 52990,
      referencePriceINR: 62990,
      currency: 'INR',
      availability: 'IN_STOCK',
      productVerified: true,
      affiliateVerified: true,
      isMonetizable: true,
      affiliateNetwork: 'CUELINKS',
      lastVerifiedAt: nowIso,
      lastCheckedAt: nowIso,
      evidenceJson: { isSeedFallback: false, subCategory: 'laptops' }
    }
  ];
}

describe('Static storefront publisher & bounded cron query regression suite', () => {
  let tmpDir = '';

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env.DATABASE_PATH = ':memory:';
    delete process.env.CLOUDFLARE_D1_DATABASE_ID;
    delete process.env.CLOUDFLARE_API_TOKEN;
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    closeDb();
    D1Client.resetInstance();
    DurableJobQueue.resetInstance();
    AutomationRegistryEngine.resetInstance();
    AutonomousDealDiscoveryEngine.resetInstance();
    CuelinksV3Client.resetInstance();
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aro-storefront-test-'));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeDb();
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('1) StaticSiteGenerator.build() emits /index, /deals, /deals/:slug, /vs/:slug, /best/:slug, /sitemap.xml, /robots.txt with clean storefront vs API origin separation', async () => {
    const storefrontOrigin = 'https://price-drop-deals-india.pages.dev';
    const backendApiOrigin = 'https://ai-marketing-organization.onrender.com';
    const nowIso = new Date().toISOString();
    const freshDeals = makeFreshSkincareDeals(nowIso);

    const ssg = StaticSiteGenerator.getInstance();
    const result = await ssg.build({
      outputDir: tmpDir,
      deals: freshDeals,
      requireFreshDeals: true,
      config: {
        siteName: 'Price Drop Deals India',
        authorName: 'Price Drop Deals Editorial',
        contactEmail: 'support@ai-marketing-organization.onrender.com',
        siteUrl: storefrontOrigin,
        apiBaseUrl: backendApiOrigin
      }
    });

    expect(result.success).toBe(true);
    expect(result.dealsRendered).toBe(2);
    expect((result.comparisonsRendered || 0)).toBeGreaterThanOrEqual(1);
    expect((result.bestHubsRendered || 0)).toBeGreaterThanOrEqual(1);

    // Core files exist
    const indexPath = path.join(tmpDir, 'index.html');
    const dealsIndexPath = path.join(tmpDir, 'deals', 'index.html');
    const deal1Path = path.join(tmpDir, 'deals', freshDeals[0].slug, 'index.html');
    const deal2Path = path.join(tmpDir, 'deals', freshDeals[1].slug, 'index.html');
    const sitemapPath = path.join(tmpDir, 'sitemap.xml');
    const robotsPath = path.join(tmpDir, 'robots.txt');

    for (const p of [indexPath, dealsIndexPath, deal1Path, deal2Path, sitemapPath, robotsPath]) {
      expect(fs.existsSync(p)).toBe(true);
    }

    // Verify /vs/:slug and /best/:slug HTML files emitted
    const vsDirs = fs.readdirSync(path.join(tmpDir, 'vs'));
    const bestDirs = fs.readdirSync(path.join(tmpDir, 'best'));
    expect(vsDirs.length).toBeGreaterThanOrEqual(1);
    expect(bestDirs.length).toBeGreaterThanOrEqual(1);
    const firstVsHtml = fs.readFileSync(path.join(tmpDir, 'vs', vsDirs[0], 'index.html'), 'utf-8');
    const firstBestHtml = fs.readFileSync(path.join(tmpDir, 'best', bestDirs[0], 'index.html'), 'utf-8');
    const dealsHtml = fs.readFileSync(dealsIndexPath, 'utf-8');
    const deal1Html = fs.readFileSync(deal1Path, 'utf-8');

    // Storefront origin used for canonicals & sitemap/robots
    expect(dealsHtml).toContain(`<link rel="canonical" href="${storefrontOrigin}/deals">`);
    expect(deal1Html).toContain(`<link rel="canonical" href="${storefrontOrigin}/deals/${freshDeals[0].slug}">`);
    expect(firstVsHtml).toContain(`<link rel="canonical" href="${storefrontOrigin}/vs/${vsDirs[0]}">`);
    expect(firstBestHtml).toContain(`<link rel="canonical" href="${storefrontOrigin}/best/${bestDirs[0]}">`);

    // ALL affiliate redirects, watchlists, shopping-event beacons, and fair-price checks point to backendApiOrigin (NOT storefrontOrigin)
    expect(dealsHtml).toContain(`${backendApiOrigin}/api/v1/public/deals/${freshDeals[0].id}/redirect`);
    expect(dealsHtml).toContain(`${backendApiOrigin}/api/v1/public/watchlists/subscribe`);
    expect(dealsHtml).toContain(`var __API_BASE__ = "${backendApiOrigin}";`);
    expect(dealsHtml).not.toContain(`${storefrontOrigin}/api/v1/public/`);

    expect(deal1Html).toContain(`${backendApiOrigin}/api/v1/public/deals/${freshDeals[0].id}/redirect`);
    expect(deal1Html).toContain(`${backendApiOrigin}/api/v1/public/watchlists/subscribe`);
    expect(deal1Html).not.toContain(`${storefrontOrigin}/api/v1/public/`);

    expect(firstVsHtml).toContain(`${backendApiOrigin}/api/v1/public/deals/`);
    expect(firstVsHtml).toContain(`${backendApiOrigin}/api/v1/public/watchlists/subscribe`);
    expect(firstVsHtml).not.toContain(`${storefrontOrigin}/api/v1/public/`);

    expect(firstBestHtml).toContain(`${backendApiOrigin}/api/v1/public/deals/`);
    expect(firstBestHtml).toContain(`${backendApiOrigin}/api/v1/public/watchlists/subscribe`);
    expect(firstBestHtml).toContain(`fetch("${backendApiOrigin}" + '/api/v1/public/fair-price-check'`);
    expect(firstBestHtml).not.toContain(`${storefrontOrigin}/api/v1/public/`);

    // Sitemap XML strictly valid & contains /deals/, /vs/, /best/ under storefrontOrigin
    const sitemapXml = fs.readFileSync(sitemapPath, 'utf-8');
    const xmlCheck = validateSitemapXmlWithPython(sitemapXml, storefrontOrigin);
    expect(xmlCheck.ok).toBe(true);
    expect(xmlCheck.dealUrls).toBe(2);
    expect(xmlCheck.vsUrls).toBeGreaterThanOrEqual(1);
    expect(xmlCheck.bestUrls).toBeGreaterThanOrEqual(1);

    // robots.txt allows indexing & points to storefront sitemap
    const robotsTxt = fs.readFileSync(robotsPath, 'utf-8');
    expect(robotsTxt).toContain('Allow: /');
    expect(robotsTxt).toContain(`Sitemap: ${storefrontOrigin}/sitemap.xml`);
  });

  it('2) Freshness gate aborts cleanly with STALE_OR_EMPTY_CATALOG_ABORT when 0 fresh deals exist without overwriting existing files', async () => {
    const sentinelFile = path.join(tmpDir, 'index.html');
    fs.writeFileSync(sentinelFile, '<html><body>EXISTING_LIVE_STOREFRONT</body></html>', 'utf-8');

    const staleDeals = makeFreshSkincareDeals('2026-11-25T15:00:00.000Z');
    const ssg = StaticSiteGenerator.getInstance();

    await expect(
      ssg.build({
        outputDir: tmpDir,
        deals: staleDeals,
        requireFreshDeals: true,
        config: {
          siteName: 'Price Drop Deals India',
          authorName: 'Price Drop Deals Editorial',
          contactEmail: 'support@ai-marketing-organization.onrender.com',
          siteUrl: 'https://price-drop-deals-india.pages.dev',
          apiBaseUrl: 'https://ai-marketing-organization.onrender.com'
        }
      })
    ).rejects.toThrow(/STALE_OR_EMPTY_CATALOG_ABORT/);

    // CLI helper also enforces the exact same gate & preserves existing directory
    await expect(
      buildStaticStorefront({
        outputDir: tmpDir,
        siteName: 'Test Storefront',
        authorName: 'Test Editorial',
        contactEmail: 'editorial@example.test',
        publicSiteUrl: 'https://price-drop-deals-india.pages.dev',
        backendApiUrl: 'https://ai-marketing-organization.onrender.com',
        StaticSiteGeneratorClass: StaticSiteGenerator,
        isFreshVerifiedDeal,
        fetchImpl: async () =>
          new Response(JSON.stringify({ deals: staleDeals }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' }
          })
      })
    ).rejects.toThrow(/STALE_OR_EMPTY_CATALOG_ABORT/);

    expect(fs.readFileSync(sentinelFile, 'utf-8')).toContain('EXISTING_LIVE_STOREFRONT');
  });

  it('3) refreshStalePublicDeals batches deal writes (1 write/deal, 0 redundant evidence reads), records explicit freshness counts, and exits PARTIAL_FRESHNESS_COMMITTED under tight budget', async () => {
    process.env.CUELINKS_API_KEY = 'test_cuelinks_budget_key';
    process.env.CUELINKS_CHANNEL_ID = '331585';
    delete process.env.TELEGRAM_BOT_TOKEN;
    delete process.env.INSTAGRAM_ACCESS_TOKEN;

    const db = getDb();
    const staleTs = '2026-11-25T15:00:00.000Z';
    const insertSql = `
      INSERT INTO public_deals (
        id, slug, canonical_slug, title, brand, merchant, category, sector_code,
        product_url, affiliate_url, current_price_inr, currency, reference_price_inr,
        discount_percent, availability, verification_status, deal_kind, evidence_json,
        is_monetizable, discount_verification_type, next_recheck_at, last_verified_at,
        expiry_date, product_verified, affiliate_verified, created_at, updated_at
      ) VALUES (
        ?, ?, ?, ?, 'Minimalist', 'BeMinimalist', 'Skincare', 'HEALTH_SKINCARE',
        ?, ?, 569, 'INR', 599,
        5, 'IN_STOCK', 'AFFILIATE_VERIFIED', 'PRODUCT', ?,
        1, 'MERCHANT_VERIFIED', NULL, ?,
        NULL, 1, 1, ?, ?
      )
    `;
    for (const n of [1, 2, 3, 4]) {
      const productUrl = `https://beminimalist.co/products/serum-tight-${n}`;
      db.prepare(insertSql).run(
        `deal_tight_${n}`,
        `minimalist-tight-serum-${n}`,
        `minimalist-tight-serum-${n}`,
        `Minimalist 10% Vitamin C Serum Tight Batch ${n}`,
        productUrl,
        `https://linksredirect.com/?cid=331585&source=linkkit&url=${encodeURIComponent(productUrl)}`,
        JSON.stringify({ isSeedFallback: false, affiliateNetwork: 'CUELINKS', affiliateCampaignId: '5010', priceHistory: [] }),
        staleTs,
        staleTs,
        staleTs
      );
    }

    const d1Repo = D1RevenueRepository.getInstance();
    const batchSpy = vi.spyOn(d1Repo, 'executeBatch');
    const evidenceReadSpy = vi.spyOn(d1Repo, 'queryOne');
    const cuelinksClient = CuelinksV3Client.getInstance();
    vi.spyOn(cuelinksClient, 'isConfigured').mockReturnValue(true);
    const syncMgr = CuelinksSyncManager.getInstance(cuelinksClient);
    const channelSpy = vi.spyOn(syncMgr, 'getApprovedChannel');
    const syncSpy = vi.spyOn(syncMgr, 'syncCuelinks');

    // Wave 1 (3x bounded concurrency): deal #1 refreshes IN_STOCK, deals #2 & #3 are OUT_OF_STOCK (1700ms);
    // Wave 2 (deal #4) is stopped by tight 4000ms deadline so early exit triggers PARTIAL_FRESHNESS_COMMITTED
    vi.spyOn(CommercialOpportunitySelector.getInstance(), 'probeMerchantProduct').mockImplementation(async (url: string) => {
      if (url.includes('serum-tight-1')) {
        return { probed: true, status: 'IN_STOCK', httpStatus: 200, available: true, priceINR: 549, referencePriceINR: 599 };
      }
      if (url.includes('serum-tight-2') || url.includes('serum-tight-3')) {
        // Delay slightly so tight 4000ms budget reaches freshness cutoff cleanly after Wave 1
        await new Promise((r) => setTimeout(r, 1700));
        return { probed: true, status: 'DEAD_OR_OUT_OF_STOCK', httpStatus: 200, available: false };
      }
      return { probed: true, status: 'IN_STOCK', httpStatus: 200, available: true, priceINR: 549, referencePriceINR: 599 };
    });

    const engine = AutomationRegistryEngine.getInstance();
    await engine.ensureInitialized(false, { skipQueueRecovery: true });

    const execRes = await engine.executeWorkflow('affiliate_offer_reconciliation', 'CLOUDFLARE_CRON', 4000);
    expect(execRes.status).toBe('PARTIAL');
    expect(execRes.resultSummary.exitReason).toBe('PARTIAL_FRESHNESS_COMMITTED');
    expect(execRes.resultSummary.stageCheckpoints.freshness).toEqual(
      expect.objectContaining({
        status: 'PARTIAL_FRESHNESS_COMMITTED',
        checked: 3,
        refreshed: 1,
        failed: 0,
        outOfStock: 2
      })
    );

    // 1 batched write for the 1 refreshed deal, 0 redundant evidence reads, 0 eager getApprovedChannel calls, 0 heavy syncCuelinks calls
    expect(batchSpy).toHaveBeenCalledTimes(1);
    const evidenceReads = evidenceReadSpy.mock.calls.filter((c) => String(c[1] || '').includes('SELECT evidence_json FROM public_deals'));
    expect(evidenceReads.length).toBe(0);
    expect(channelSpy).not.toHaveBeenCalled();
    expect(syncSpy).not.toHaveBeenCalled();

    // Committed deal #1 persisted fresh last_verified_at & lastCheckedAt in evidence_json
    const updatedDeal1 = db
      .prepare(`SELECT current_price_inr, last_verified_at, evidence_json FROM public_deals WHERE id = 'deal_tight_1'`)
      .get() as any;
    expect(Number(updatedDeal1.current_price_inr)).toBe(549);
    expect(Date.now() - Date.parse(updatedDeal1.last_verified_at)).toBeLessThan(60_000);
    expect(JSON.parse(updatedDeal1.evidence_json).lastCheckedAt).toBeTruthy();
  });

  it('4) Cron preclaim + claim hot path stays strictly <= 6 DB queries on a warm worker cycle', async () => {
    const prevCronSecret = process.env.CRON_PING_SECRET;
    process.env.CRON_PING_SECRET = 'cron_secret_hotpath_test';
    try {
    const db = getDb();
    const engine = AutomationRegistryEngine.getInstance();
    await engine.ensureInitialized(false, { skipQueueRecovery: true });

    // Seed 1 due QUEUED job for an allowlisted workflow
    db.prepare(
      `INSERT INTO automation_jobs (
        id, workflow_id, business_id, organization_id, idempotency_key,
        status, priority, payload_json, checkpoint_json, attempts, max_attempts,
        available_at, result_json, created_at, updated_at
      ) VALUES (
        'job_hotpath_1', 'affiliate_offer_reconciliation', 'biz_platform_aro', 'org_owner_primary', 'hotpath_key_1',
        'QUEUED', 0, '{}', '{}', 0, 3, datetime('now', '-5 minutes'), '{}', datetime('now'), datetime('now')
      )`
    ).run();

    // Prime one-time warm-worker singletons & legacy timestamp normalization (already cached on warm worker)
    await D1Client.getInstance().syncDailyUsageWithD1('load');
    await DurableJobQueue.getInstance().normalizeLegacyAvailableAtTimestamps(100);

    // Spy on db.prepare BEFORE executeWorkflow starts to count exact preclaim + enqueue + claim DB queries
    let preclaimAndClaimQueries = 0;
    const capturedSqls: string[] = [];
    let enteredExecute = false;
    const origPrepare = db.prepare.bind(db);
    vi.spyOn(db, 'prepare').mockImplementation(((sql: string) => {
      if (!enteredExecute) {
        preclaimAndClaimQueries++;
        capturedSqls.push(String(sql).replace(/\s+/g, ' ').trim().slice(0, 100));
      }
      return origPrepare(sql);
    }) as any);

    vi.spyOn(engine, 'executeWorkflow').mockImplementation(async () => {
      enteredExecute = true;
      return {
        id: 'aex_stub_1',
        workflowId: 'affiliate_offer_reconciliation',
        triggerSource: 'CLOUDFLARE_CRON',
        startedAt: new Date().toISOString(),
        completedAt: new Date().toISOString(),
        durationMs: 12,
        status: 'COMPLETED_NO_FINDINGS',
        itemsProcessed: 0,
        itemsSucceeded: 0,
        itemsFailed: 0,
        checkpoint: {},
        resultSummary: { stageCheckpoints: { freshness: { status: 'NONE_STALE', checked: 0, refreshed: 0, failed: 0, outOfStock: 0 } } },
        ownerActionRequired: null,
        errorMessage: null,
        createdAt: new Date().toISOString()
      };
    });

    const app = new Hono();
    app.route('/api/v1', apiRouter);
    const res = await app.request('/api/v1/cron/worker/claim-and-run?maxJobs=1', {
      method: 'POST',
      headers: { 'x-cron-secret': 'cron_secret_hotpath_test' }
    });

    expect(res.status).toBe(200);
    const json: any = await res.json();
    expect(json.claimedWorkflowIds).toEqual(['affiliate_offer_reconciliation']);
    expect(enteredExecute).toBe(true);
    // Warm preclaim + claim stays strictly <= 6 queries (listWorkflows + recoverStaleLeases + combinedScan + claim SELECT + claim UPDATE + attempt INSERT)
    expect(preclaimAndClaimQueries, `Queries (${preclaimAndClaimQueries}):\n${capturedSqls.join('\n')}`).toBeLessThanOrEqual(6);
    } finally {
      if (prevCronSecret === undefined) delete process.env.CRON_PING_SECRET;
      else process.env.CRON_PING_SECRET = prevCronSecret;
    }
  });
});
