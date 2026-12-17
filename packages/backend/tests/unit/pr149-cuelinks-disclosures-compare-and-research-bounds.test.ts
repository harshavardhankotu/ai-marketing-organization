import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDb, getDb } from '../../src/db/client.js';
import { D1Client } from '../../src/db/d1-client.js';
import { app } from '../../src/index.js';
import { AutomationRegistryEngine } from '../../src/automation/automation-registry-engine.js';
import { CuelinksSyncManager } from '../../src/commission/cuelinks-sync-manager.js';
import { CuelinksV3Client } from '../../src/commission/cuelinks-v3-client.js';
import { clearCampaignComparisonCache } from '../../src/commission/campaign-comparison-page.js';
import { StaticSiteGenerator } from '../../src/commission/static-site-generator.js';
import { GoogleSuggestClient } from '../../src/integrations/google-suggest-client.js';
import { AutonomousDealDiscoveryEngine } from '../../src/commission/autonomous-deal-discovery-engine.js';

describe('PR #149 — Cuelinks Summary Isolation, Policy Disclosures, /compare + Canonical Sitemap, Research Bounds & CLI package.json', () => {
  const originalEnv = { ...process.env };
  const tempDirs: string[] = [];

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
    process.env.DATABASE_PATH = ':memory:';
    delete process.env.CLOUDFLARE_D1_DATABASE_ID;
    delete process.env.CLOUDFLARE_API_TOKEN;
    delete process.env.CLOUDFLARE_ACCOUNT_ID;

    closeDb();
    getDb();
    D1Client.resetInstance();
    AutomationRegistryEngine.resetInstance();
    AutonomousDealDiscoveryEngine.resetInstance();
    CuelinksSyncManager.resetInstance();
    GoogleSuggestClient.resetInstance();
    clearCampaignComparisonCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    GoogleSuggestClient.resetInstance();
    closeDb();
    process.env = { ...originalEnv };
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()!;
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  });

  it('1) Separates cuelinks_cron_reconciliation_latest from cuelinks_reconciliation_summary_latest and preserves verified totals on error/skip', async () => {
    const db = getDb();
    const verifiedSnapshot = {
      channelId: 331585,
      fetchStatus: 'OK',
      lastError: null,
      reportFetchStatus: 'VERIFIED_LIVE',
      providerClicks: 224,
      reportedConversions: 3,
      reconciledAt: '2026-12-17T06:00:00.000Z'
    };
    db.prepare(`
      INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
      VALUES ('cuelinks_reconciliation_summary_latest', 'CUELINKS_RECONCILIATION_SUMMARY', 'org_owner_primary', ?, datetime('now'))
    `).run(JSON.stringify(verifiedSnapshot));

    process.env.CUELINKS_API_KEY = ['unit_cuelinks', 'fixture', 'key_149'].join('_');
    process.env.CUELINKS_CHANNEL_ID = '331585';

    const syncMgr = CuelinksSyncManager.getInstance();
    vi.spyOn(syncMgr, 'reconcileTransactionsIncremental').mockRejectedValueOnce(new Error('CUELINKS_TIMEOUT_UPSTREAM'));
    vi.spyOn(AutonomousDealDiscoveryEngine.getInstance(), 'refreshStalePublicDeals').mockResolvedValue({
      checked: 0,
      refreshed: 0,
      failed: 0,
      outOfStock: 0,
      hasMoreStale: false,
      stoppedByBudget: false,
      refreshedIds: []
    } as any);
    vi.spyOn(AutonomousDealDiscoveryEngine.getInstance(), 'promoteUnverifiedRawCuelinksDeals').mockResolvedValue({
      rawFeedProbed: 0,
      rawFeedPromoted: 0,
      promotedIds: [],
      stoppedByBudget: false
    } as any);

    await AutomationRegistryEngine.getInstance().executeWorkflow('affiliate_offer_reconciliation', 'CLOUDFLARE_CRON', 15000);

    // Canonical verified summary row MUST NOT be overwritten to 0
    const primaryRow = db
      .prepare(`SELECT payload_json FROM durable_events WHERE id = 'cuelinks_reconciliation_summary_latest'`)
      .get() as any;
    const primaryParsed = JSON.parse(primaryRow.payload_json);
    expect(primaryParsed.providerClicks).toBe(224);
    expect(primaryParsed.reportedConversions).toBe(3);

    // Cron reconciliation status lives separately with fetchStatus=ERROR & lastError + preserved snapshot
    const cronRow = db
      .prepare(`SELECT event_type, payload_json FROM durable_events WHERE id = 'cuelinks_cron_reconciliation_latest'`)
      .get() as any;
    expect(cronRow?.event_type).toBe('CUELINKS_CRON_RECONCILIATION_SUMMARY');
    const cronParsed = JSON.parse(cronRow.payload_json);
    expect(cronParsed.fetchStatus).toBe('ERROR');
    expect(cronParsed.lastError).toContain('CUELINKS_TIMEOUT_UPSTREAM');
    expect(cronParsed.lastVerifiedProviderClicks).toBe(224);
    expect(cronParsed.lastVerifiedConversions).toBe(3);
  });

  it('2) Discloses Cuelinks & tracking cookies on /privacy and /affiliate-disclosure (Render + static) and strips Deals/Coupons from card /c/* pages', async () => {
    const db = getDb();
    const nowIso = new Date().toISOString();
    process.env.PUBLIC_SITE_NAME = 'Price Drop Deals India';

    db.prepare(`
      INSERT INTO cuelinks_campaigns (
        campaign_id, name, merchant_domain, category, payout_model, payout_rate, cookie_days, status, created_at, updated_at
      ) VALUES
        ('5507', 'HDFC Swiggy Credit Card', 'hdfcbank.com', 'Finance', 'CPL', '1829.25', 30, 'ACTIVE', ?, ?),
        ('4615', 'Axis Bank Credit Card', 'axisbank.com', 'Finance', 'CPL', '1890', 30, 'ACTIVE', ?, ?)
    `).run(nowIso, nowIso, nowIso, nowIso);

    for (const legalPath of ['/privacy', '/affiliate-disclosure', '/disclosure', '/public/disclosure']) {
      const res = await app.request(legalPath);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('Cuelinks');
      expect(html.toLowerCase()).toContain('cookies');
    }

    const ssg = StaticSiteGenerator.getInstance();
    const cfg = {
      siteName: 'Price Drop Deals India',
      authorName: 'Editorial Team',
      contactEmail: 'editorial@example.test',
      siteUrl: 'https://price-drop-deals-india.pages.dev',
      canonicalBaseUrl: 'https://ai-marketing-organization.onrender.com'
    };
    expect(ssg.renderPrivacyHtml(cfg)).toContain('Cuelinks');
    expect(ssg.renderPrivacyHtml(cfg).toLowerCase()).toContain('cookies');
    expect(ssg.renderDisclosureHtml(cfg)).toContain('Cuelinks');
    expect(ssg.renderDisclosureHtml(cfg).toLowerCase()).toContain('cookies');

    // Card /c/* pages must NOT carry Deals / Price Drop Deals / Coupons wording even when PUBLIC_SITE_NAME has "Deals"
    for (const cardPath of ['/c/hdfc-swiggy-calculator', '/c/hdfc-swiggy-vs-axis']) {
      const res = await app.request(cardPath);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).not.toMatch(/\b(price\s*drop\s*deals?|coupons?|deals?)\b/i);
      expect(html).toContain('Related Calculators &amp; Card Comparisons');
      expect(html).toContain('/go/campaign/');
    }
  });

  it('3) Serves HTTP 200 on GET /compare and /compare/ and unifies Pages sitemap.xml + robots.txt + canonical/og:url origin', async () => {
    const db = getDb();
    const nowIso = new Date().toISOString();
    process.env.PUBLIC_BASE_URL = 'https://ai-marketing-organization.onrender.com';

    db.prepare(`
      INSERT INTO cuelinks_campaigns (
        campaign_id, name, merchant_domain, category, payout_model, payout_rate, cookie_days, status, created_at, updated_at
      ) VALUES ('5507', 'HDFC Swiggy Credit Card', 'hdfcbank.com', 'Finance', 'CPL', '1829.25', 30, 'ACTIVE', ?, ?)
    `).run(nowIso, nowIso);

    for (const pathUrl of ['/compare', '/compare/']) {
      const res = await app.request(pathUrl);
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).toContain('<link rel="canonical" href="https://ai-marketing-organization.onrender.com/compare">');
      expect(html).toContain('<meta property="og:url" content="https://ai-marketing-organization.onrender.com/compare">');
      expect(html).toContain('/c/hdfc-swiggy-calculator');
    }

    const sitemapRes = await app.request('/sitemap.xml');
    expect(sitemapRes.status).toBe(200);
    expect(await sitemapRes.text()).toContain('<loc>https://ai-marketing-organization.onrender.com/compare</loc>');

    // Verify StaticSiteGenerator unifies sitemap.xml + robots.txt + canonical + og:url under canonicalBaseUrl
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr149-pages-canon-'));
    tempDirs.push(outDir);
    await StaticSiteGenerator.getInstance().build({
      outputDir: outDir,
      config: {
        siteName: 'Editorial Hub',
        authorName: 'Editorial',
        contactEmail: 'editorial@example.test',
        siteUrl: 'https://price-drop-deals-india.pages.dev',
        canonicalBaseUrl: 'https://ai-marketing-organization.onrender.com'
      },
      requireFreshDeals: true,
      deals: [
        {
          id: 'd_lap_canon_1',
          slug: 'asus-vivobook-15',
          canonicalSlug: 'asus-vivobook-15',
          title: 'ASUS Vivobook 15 Core i5 Laptop 16GB RAM',
          brand: 'ASUS',
          merchant: 'Croma',
          category: 'Electronics',
          subCategory: 'laptops',
          sectorCode: 'SECTOR_B_ELECTRONICS',
          productUrl: 'https://www.croma.com/asus-vivobook-15/p/12345',
          trackingUrl: 'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fwww.croma.com%2Fasus-vivobook-15%2Fp%2F12345',
          currentPriceINR: 48990,
          referencePriceINR: 59990,
          availability: 'IN_STOCK',
          productVerified: true,
          affiliateVerified: true,
          lastVerifiedAt: nowIso
        }
      ]
    });

    const pagesSitemap = fs.readFileSync(path.join(outDir, 'sitemap.xml'), 'utf-8');
    const pagesRobots = fs.readFileSync(path.join(outDir, 'robots.txt'), 'utf-8');
    const dealHtml = fs.readFileSync(path.join(outDir, 'deals', 'asus-vivobook-15', 'index.html'), 'utf-8');
    expect(pagesSitemap).toContain('<loc>https://ai-marketing-organization.onrender.com/deals/asus-vivobook-15</loc>');
    expect(pagesSitemap).not.toContain('price-drop-deals-india.pages.dev');
    expect(pagesRobots).toContain('Sitemap: https://ai-marketing-organization.onrender.com/sitemap.xml');
    expect(dealHtml).toContain('<link rel="canonical" href="https://ai-marketing-organization.onrender.com/deals/asus-vivobook-15">');
    expect(dealHtml).toContain('<meta property="og:url" content="https://ai-marketing-organization.onrender.com/deals/asus-vivobook-15">');
    expect(fs.existsSync(path.join(outDir, 'affiliate-disclosure', 'index.html'))).toBe(true);
  });

  it('4) Aborts hanging outbound fetches in daily_market_demand_research, clears RUNNING lock cleanly, and validates normalized packages/cli/package.json', async () => {
    const db = getDb();
    let abortedSignals = 0;

    GoogleSuggestClient.getInstance().setFetchFn(((_url: string, init?: RequestInit) => {
      return new Promise((_resolve, reject) => {
        const sig = init?.signal;
        if (sig?.aborted) {
          abortedSignals += 1;
          reject(new Error('ABORTED'));
          return;
        }
        sig?.addEventListener('abort', () => {
          abortedSignals += 1;
          reject(new Error('ABORTED'));
        });
      });
    }) as any);

    const started = Date.now();
    const res = await AutomationRegistryEngine.getInstance().executeWorkflow(
      'daily_market_demand_research',
      'CLOUDFLARE_CRON',
      4500
    );
    const elapsed = Date.now() - started;

    expect(abortedSignals).toBeGreaterThanOrEqual(1);
    expect(elapsed).toBeLessThan(8000);
    expect(res.status).not.toBe('RUNNING');

    const regRow = db
      .prepare(`SELECT last_status FROM automation_registry WHERE id = 'daily_market_demand_research'`)
      .get() as any;
    expect(regRow?.last_status).not.toBe('RUNNING');

    // Simulate wedged RUNNING state > 3m ago -> recoverStaleAndBlockedWorkflows recovers it even when global threshold is 10m
    db.prepare(`
      UPDATE automation_registry
      SET last_status = 'RUNNING', last_started_at = datetime('now', '-4 minutes'), updated_at = datetime('now', '-4 minutes')
      WHERE id = 'daily_market_demand_research'
    `).run();
    const recovery = await AutomationRegistryEngine.getInstance().recoverStaleAndBlockedWorkflows({ staleRunningMinutes: 10 });
    expect(recovery.staleRunningRecovered).toContain('daily_market_demand_research');

    const cliPkgPath = [
      path.resolve(process.cwd(), '../cli/package.json'),
      path.resolve(process.cwd(), 'packages/cli/package.json')
    ].find((p) => fs.existsSync(p));
    expect(cliPkgPath).toBeTruthy();
    const cliPkg = JSON.parse(fs.readFileSync(cliPkgPath!, 'utf-8'));
    expect(cliPkg.bin['sitefix-guard']).toBe('dist/cli.js');
    expect(cliPkg.bin['sitefix-check']).toBe('dist/cli.js');
    expect(cliPkg.repository?.url).toBe('git+https://github.com/harshavardhankotu/ai-marketing-organization.git');
  });
});
