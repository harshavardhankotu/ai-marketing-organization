import fs from 'fs';
import os from 'os';
import path from 'path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  sanitizeGeminiApiKey,
  getGeminiKeyDiagnostics,
  validateProductionSecrets,
  ProductionSecretViolationError
} from '../../src/config/env.js';
import { GeminiProvider } from '../../src/ai/gemini-provider.js';
import { SystemReadinessEngine } from '../../src/control-plane/system-readiness.js';
import { AutomationRegistryEngine } from '../../src/automation/automation-registry-engine.js';
import { D1Client } from '../../src/db/d1-client.js';
import { closeDb, getDb } from '../../src/db/client.js';
import { classifyDealSectorAndCategory } from '../../src/commission/deal-category-classifier.js';
import { AutonomousDealDiscoveryEngine } from '../../src/commission/autonomous-deal-discovery-engine.js';
import { LiveSystemAuditor } from '../../src/audit/live-system-auditor.js';
import { StaticSiteGenerator } from '../../src/commission/static-site-generator.js';
import { resolveCanonicalSector } from '@ai-marketing/shared';
import { apiRouter } from '../../src/routes/api.js';
import { Hono } from 'hono';
import {
  buildStaticStorefront,
  validateStaticSitemapTargets
} from '../../../../scripts/build-static-storefront.mjs';

describe('P0/P1 Production Remediation (Dec 15)', () => {
  const originalEnv = { ...process.env };
  let tmpDir = '';

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
    process.env.DATABASE_PATH = ':memory:';
    delete process.env.CLOUDFLARE_D1_DATABASE_ID;
    delete process.env.CLOUDFLARE_API_TOKEN;
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    closeDb();
    getDb();
    GeminiProvider.resetHealthForTesting();
    D1Client.resetInstance();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeDb();
    process.env = { ...originalEnv };
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = '';
    }
  });

  describe('Fix 1: GEMINI_API_KEY sanitization, CONFIG_INVALID_NEEDS_KEY, and zero 15m retry spam', () => {
    it('strips accidental quotes/whitespace and exposes non-secret diagnostics without prefix leakage', () => {
      const syntheticKey = ['AI', 'za', 'SyValidQuotedKeyTest000000000000001'].join('');
      expect(sanitizeGeminiApiKey(`  "${syntheticKey}"  `)).toBe(syntheticKey);
      expect(sanitizeGeminiApiKey(`'  ${syntheticKey} '`)).toBe(syntheticKey);

      const diag = getGeminiKeyDiagnostics({ GEMINI_API_KEY: ` "${syntheticKey}" ` } as NodeJS.ProcessEnv);
      expect(diag).toEqual({
        configured: true,
        formatValid: true,
        sourceEnvVar: 'GEMINI_API_KEY'
      });

      const entries = GeminiProvider.getCandidateKeyEntries({ GEMINI_API_KEY: ` "${syntheticKey}" ` } as NodeJS.ProcessEnv);
      expect(entries[0].key).toBe(syntheticKey);
      expect(entries[0].fingerprint).toBe('configured (len=39)');
      expect(entries[0].fingerprint).not.toContain(['AI', 'za'].join(''));
    });

    it('trips immediately to CONFIG_INVALID_NEEDS_KEY with no 15-minute auto-retry and leaves Readiness honest', async () => {
      process.env.RENDER = 'true';
      process.env.NODE_ENV = 'production';
      process.env.GEMINI_API_KEY = 'malformed_short_key_without_prefix';

      await expect(
        new GeminiProvider().generateStructured({
          agentId: 'test_invalid_key',
          systemInstruction: 'Return JSON',
          prompt: 'hello',
          skipCache: true
        })
      ).rejects.toThrow(/CONFIG_INVALID_NEEDS_KEY|invalid/i);

      const h1 = GeminiProvider.getHealthStatus();
      expect(h1.state).toBe('BLOCKED_KEY_INVALID');
      expect(h1.configStatus).toBe('CONFIG_INVALID_NEEDS_KEY');

      // Advance clock beyond 15m -> unchanged invalid key must NOT auto-reset
      const futureSpy = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 20 * 60 * 1000);
      const h2 = GeminiProvider.getHealthStatus();
      expect(h2.state).toBe('BLOCKED_KEY_INVALID');
      expect(h2.configStatus).toBe('CONFIG_INVALID_NEEDS_KEY');
      futureSpy.mockRestore();

      const readiness = SystemReadinessEngine.evaluateReadiness('biz_test_remediation');
      expect(readiness.capabilities?.PROVIDER.configStatus).toBe('CONFIG_INVALID_NEEDS_KEY');
      expect(readiness.capabilities?.PROVIDER.verified).toBe(false);
    });

    it('parks CONFIG_INVALID_NEEDS_KEY workflow failures as BLOCKED (>=24h cooldown) instead of 15m retry loop', async () => {
      process.env.RENDER = 'true';
      process.env.GEMINI_API_KEY = 'malformed_short_key_without_prefix';

      const engine = AutomationRegistryEngine.getInstance();
      const spyRunner = vi
        .spyOn(engine as any, 'dispatchWorkflowRunner')
        .mockResolvedValue({
          status: 'ERROR',
          itemsProcessed: 1,
          itemsSucceeded: 0,
          itemsFailed: 1,
          errorMessage: 'CONFIG_INVALID_NEEDS_KEY: invalid key',
          summary: { configStatus: 'CONFIG_INVALID_NEEDS_KEY' }
        });

      const res = await engine.executeWorkflow('quota_health_checks', 'CLOUDFLARE_CRON', 15000);
      expect(spyRunner).toHaveBeenCalledTimes(1);
      expect(res.status).toBe('BLOCKED');

      const row = getDb()
        .prepare(`SELECT last_status, next_retry_at, next_scheduled_at, owner_action_required FROM automation_registry WHERE id = ?`)
        .get('quota_health_checks') as any;
      expect(row.last_status).toBe('BLOCKED');
      expect(row.next_retry_at).toBeNull();
      expect(String(row.owner_action_required)).toContain('CONFIG_INVALID_NEEDS_KEY');
      const nextRunDeltaMs = Date.parse(row.next_scheduled_at) - Date.now();
      expect(nextRunDeltaMs).toBeGreaterThan(20 * 60 * 60 * 1000);
    });
  });

  describe('Fix 2: Sitemap target validation, 404.html, and strict public identity', () => {
    it('fails closed when PUBLIC_SITE_NAME / PUBLIC_AUTHOR_NAME / PUBLIC_CONTACT_EMAIL are missing', async () => {
      delete process.env.PUBLIC_SITE_NAME;
      delete process.env.PUBLIC_AUTHOR_NAME;
      delete process.env.PUBLIC_CONTACT_EMAIL;
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p0-sf-ident-'));

      await expect(
        buildStaticStorefront({
          outputDir: tmpDir,
          fetchImpl: vi.fn(),
          StaticSiteGeneratorClass: StaticSiteGenerator,
          isFreshVerifiedDeal: () => true
        })
      ).rejects.toThrow(/MISSING_PUBLIC_IDENTITY_CONFIG|PUBLIC_SITE_NAME/i);
    });

    it('detects missing static targets and homepage title fallbacks in sitemap validation and emits 404.html', async () => {
      tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p0-sf-valid-'));
      fs.writeFileSync(path.join(tmpDir, 'index.html'), '<html><head><title>Verified Deals Hub</title></head><body>Home</body></html>');
      fs.mkdirSync(path.join(tmpDir, 'vs', 'a-vs-b'), { recursive: true });
      fs.writeFileSync(
        path.join(tmpDir, 'vs', 'a-vs-b', 'index.html'),
        '<html><head><title>Verified Deals Hub</title></head><body>Fallback copy</body></html>'
      );
      const fallbackXml = `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://example.pages.dev/vs/a-vs-b</loc></url></urlset>`;
      const resFallback = validateStaticSitemapTargets(tmpDir, fallbackXml, 'https://example.pages.dev');
      expect(resFallback.ok).toBe(false);
      expect(resFallback.error).toContain('SITEMAP_HOMEPAGE_FALLBACK_DETECTED');

      const missingXml = `<?xml version="1.0" encoding="UTF-8"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://example.pages.dev/vs/does-not-exist</loc></url></urlset>`;
      const resMissing = validateStaticSitemapTargets(tmpDir, missingXml, 'https://example.pages.dev');
      expect(resMissing.ok).toBe(false);
      expect(resMissing.error).toContain('SITEMAP_TARGET_FILE_MISSING');

      // StaticSiteGenerator.build() writes 404.html and excludes unrendered /revenue
      const outDir = path.join(tmpDir, 'built');
      const nowIso = new Date().toISOString();
      const sampleDeals = [
        {
          id: 'd_lap_1',
          slug: 'acer-aspire-lite-i5',
          canonicalSlug: 'acer-aspire-lite-i5',
          title: 'Acer Aspire Lite Core i5 Laptop',
          brand: 'Acer',
          merchant: 'Acer India',
          category: 'Electronics',
          subCategory: 'laptops',
          sectorCode: 'SECTOR_B_ELECTRONICS',
          productUrl: 'https://store.acer.com/en-in/aspire-lite',
          trackingUrl: 'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fstore.acer.com%2Fen-in%2Faspire-lite',
          currentPriceINR: 45990,
          referencePriceINR: 54990,
          availability: 'IN_STOCK',
          productVerified: true,
          affiliateVerified: true,
          isMonetizable: true,
          affiliateNetwork: 'CUELINKS',
          lastVerifiedAt: nowIso,
          evidenceJson: { isSeedFallback: false }
        }
      ];
      const genRes = await StaticSiteGenerator.getInstance().build({
        outputDir: outDir,
        config: {
          siteName: 'Test Storefront',
          authorName: 'Editorial Team',
          contactEmail: 'editorial@example.test',
          siteUrl: 'https://example.pages.dev'
        },
        deals: sampleDeals,
        requireFreshDeals: true
      });
      expect(genRes.success).toBe(true);
      expect(fs.existsSync(path.join(outDir, '404.html'))).toBe(true);
      const xml = fs.readFileSync(path.join(outDir, 'sitemap.xml'), 'utf-8');
      expect(xml).not.toContain('https://example.pages.dev/revenue</loc>');
      expect(validateStaticSitemapTargets(outDir, xml, 'https://example.pages.dev').ok).toBe(true);
    });

    it('resolves Render /api/v1/vs/:slug and /api/v1/best/:slug consistently with limit=1000 and excluded-merchant filters', async () => {
      const nowIso = new Date().toISOString();
      const deals: any[] = [];
      for (let i = 1; i <= 85; i++) {
        deals.push({
          id: `pad_deal_${i}`,
          slug: `pad-home-deal-${i}`,
          canonicalSlug: `pad-home-deal-${i}`,
          title: `Havells Fan Model ${i}`,
          brand: 'Havells',
          merchant: 'Havells India',
          category: 'Home Appliances',
          subCategory: 'appliance',
          sectorCode: 'SECTOR_C_HOME_APPLIANCES',
          productUrl: `https://havells.com/p/${i}`,
          trackingUrl: `https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fhavells.com%2Fp%2F${i}`,
          currentPriceINR: 2000 + i,
          referencePriceINR: 3500 + i,
          availability: 'IN_STOCK',
          productVerified: true,
          affiliateVerified: true,
          isMonetizable: true,
          affiliateNetwork: 'CUELINKS',
          lastVerifiedAt: nowIso,
          evidenceJson: { isSeedFallback: false }
        });
      }
      // Ranked past index 80: two earbuds under 2000 (audio-and-earbuds-under-2000 hub & vs pair)
      deals.push(
        {
          id: 'ear_low_rank_1',
          slug: 'boat-airdopes-141',
          canonicalSlug: 'boat-airdopes-141',
          title: 'boAt Airdopes 141 Wireless Earbuds',
          brand: 'boAt',
          merchant: 'boAt Lifestyle',
          category: 'Audio & Wearables',
          subCategory: 'earbuds',
          sectorCode: 'SECTOR_B_ELECTRONICS',
          productUrl: 'https://www.boat-lifestyle.com/products/airdopes-141',
          trackingUrl: 'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fwww.boat-lifestyle.com%2Fproducts%2Fairdots-141',
          currentPriceINR: 1299,
          referencePriceINR: 4490,
          availability: 'IN_STOCK',
          productVerified: true,
          affiliateVerified: true,
          isMonetizable: true,
          affiliateNetwork: 'CUELINKS',
          lastVerifiedAt: nowIso,
          evidenceJson: { isSeedFallback: false, subCategory: 'earbuds' }
        },
        {
          id: 'ear_low_rank_2',
          slug: 'noise-buds-vs104',
          canonicalSlug: 'noise-buds-vs104',
          title: 'Noise Buds VS104 Bluetooth Earbuds',
          brand: 'Noise',
          merchant: 'Noise India',
          category: 'Audio & Wearables',
          subCategory: 'earbuds',
          sectorCode: 'SECTOR_B_ELECTRONICS',
          productUrl: 'https://www.gonoise.com/products/buds-vs104',
          trackingUrl: 'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fwww.gonoise.com%2Fproducts%2Fbuds-vs104',
          currentPriceINR: 1499,
          referencePriceINR: 3499,
          availability: 'IN_STOCK',
          productVerified: true,
          affiliateVerified: true,
          isMonetizable: true,
          affiliateNetwork: 'CUELINKS',
          lastVerifiedAt: nowIso,
          evidenceJson: { isSeedFallback: false, subCategory: 'earbuds' }
        }
      );

      vi.spyOn(AutonomousDealDiscoveryEngine.getInstance(), 'getEligiblePublicDeals').mockResolvedValue({
        deals,
        total: deals.length,
        sourcesUsed: ['MOCK']
      });

      const app = new Hono();
      app.route('/api/v1', apiRouter);
      const vsRes = await app.request('/api/v1/vs/boat-airdopes-141-vs-noise-buds-vs104');
      expect(vsRes.status).toBe(200);
      const bestRes = await app.request('/api/v1/best/audio-and-earbuds-under-2000');
      expect(bestRes.status).toBe(200);
    });
  });

  describe('Fix 3: Pets taxonomy and null-payout isMonetizable truth', () => {
    it('routes Pets deals cleanly to SECTOR_G_LIFESTYLE and never SECTOR_B_ELECTRONICS', () => {
      const cat = classifyDealSectorAndCategory('Pedigree Adult Dog Food 3kg', 'Pets');
      expect(cat.sectorCode).toBe('SECTOR_G_LIFESTYLE');
      expect(cat.sectorCode).not.toBe('SECTOR_B_ELECTRONICS');

      const canonical = resolveCanonicalSector({
        name: 'Royal Canin Persian Cat Food',
        category: 'Pets',
        sector_code: 'SECTOR_B_ELECTRONICS',
        merchant_domain: 'supertails.com'
      });
      expect(canonical.commercialSectorCode).toBe('SECTOR_G_LIFESTYLE');
      expect(canonical.primarySector).not.toBe('ELECTRONICS_APPLIANCES');
    });

    it('marks null-payout deals isMonetizable=false and sectorCode=SECTOR_G_LIFESTYLE in /api/v1/public/deals while preserving trackingUrl', async () => {
      const nowIso = new Date().toISOString();
      const dealEngine = AutonomousDealDiscoveryEngine.getInstance();
      vi.spyOn(dealEngine, 'getEligiblePublicDeals').mockResolvedValue({
        deals: [
          {
            id: 'deal_pets_null_payout',
            slug: 'pedigree-dog-food-3kg',
            canonicalSlug: 'pedigree-dog-food-3kg',
            title: 'Pedigree Adult Dry Dog Food 3kg',
            brand: 'Pedigree',
            merchant: 'Supertails',
            merchantDomain: 'supertails.com',
            category: 'Pets',
            sectorCode: 'SECTOR_B_ELECTRONICS',
            productUrl: 'https://supertails.com/products/pedigree-3kg',
            trackingUrl: 'https://linksredirect.com/?cid=331585&source=linkkit&url=https%3A%2F%2Fsupertails.com%2Fproducts%2Fpedigree-3kg',
            currentPriceINR: 799,
            referencePriceINR: 950,
            verifiedDiscountPercent: 16,
            currency: 'INR',
            availability: 'IN_STOCK',
            productVerified: true,
            affiliateVerified: true,
            isMonetizable: true,
            affiliateNetwork: 'CUELINKS',
            lastVerifiedAt: nowIso,
            verifiedCommissionRatePercent: null,
            grossCommissionPerApprovedOrderINR: null,
            providerEpc7dINR: null,
            evidenceJson: { isSeedFallback: false }
          } as any
        ],
        total: 1,
        sourcesUsed: ['MOCK']
      });

      const app = new Hono();
      app.route('/api/v1', apiRouter);
      const res = await app.request('/api/v1/public/deals?fresh=true&limit=20');
      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.data.deals.length).toBe(1);
      const deal = body.data.deals[0];
      expect(deal.sectorCode).toBe('SECTOR_G_LIFESTYLE');
      expect(deal.verifiedCommissionRatePercent).toBeNull();
      expect(deal.grossCommissionPerApprovedOrderINR).toBeNull();
      expect(deal.providerEpc7dINR).toBeNull();
      expect(deal.isMonetizable).toBe(false);
      expect(deal.monetizable).toBe(false);
      expect(deal.payoutStatus).toBe('UNVERIFIED_PAYOUT');
      expect(deal.trackingUrl).toContain('linksredirect.com');
      expect(deal.affiliateVerified).toBe(true);
    });
  });

  describe('Fix 4: Bounded daily_commercial_summary and truthful /api/v1/health provenance', () => {
    it('executes daily_commercial_summary in boundedCronMode without unbounded durable_events scan', async () => {
      const auditor = LiveSystemAuditor.getInstance();
      const auditSpy = vi.spyOn(auditor, 'sendDailyOwnerAuditDigest').mockResolvedValue({
        sent: false,
        channel: 'NONE'
      });

      const d1 = D1Client.getInstance();
      d1.startBackgroundCycle(D1Client.CRON_SINGLE_CYCLE_READ_CAP);
      try {
        const res = await AutomationRegistryEngine.getInstance().executeWorkflow(
          'daily_commercial_summary',
          'CLOUDFLARE_CRON',
          15000
        );
        expect(res.status).toBe('COMPLETED');
        expect(auditSpy).toHaveBeenCalledWith({ boundedCronMode: true });
        expect(d1.getCycleUsage().rowsRead).toBeLessThan(2500);
      } finally {
        d1.endBackgroundCycle();
      }
    });

    it('exposes deployedCommitSha, lastCycleRowsRead, and lastCycleBudgetExceeded on GET /api/v1/health after cycle closes', async () => {
      process.env.RENDER_GIT_COMMIT = 'abc123def456';
      const d1 = D1Client.getInstance();
      d1.startBackgroundCycle(3000);
      d1.recordCycleUsage(4200, 0, true);
      d1.endBackgroundCycle();

      const status = d1.getD1Status();
      expect(status.cycleActive).toBe(false);
      expect(status.currentCycleRowsRead).toBe(0);
      expect(status.cycleBudgetExceeded).toBe(false);
      expect(status.lastCycleRowsRead).toBe(4200);
      expect(status.lastCycleBudgetExceeded).toBe(true);

      const app = new Hono();
      app.route('/api/v1', apiRouter);
      const res = await app.request('/api/v1/health');
      expect(res.status).toBe(200);
      const health = (await res.json()) as any;
      expect(health.deployedCommitSha).toBe('abc123def456');
      expect(health.lastCycleRowsRead).toBe(4200);
      expect(health.lastCycleBudgetExceeded).toBe(true);
    });
  });

  describe('Fix 5: Synthetic placeholder secret hygiene', () => {
    it('rejects TEST_GEMINI_KEY_PLACEHOLDER in production secret validation', () => {
      process.env.NODE_ENV = 'production';
      process.env.GEMINI_API_KEY = 'TEST_GEMINI_KEY_PLACEHOLDER';
      expect(() => validateProductionSecrets(process.env)).toThrow(ProductionSecretViolationError);
    });
  });
});
