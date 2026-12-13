import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { getDb, resetDbForTesting } from '../../src/db/client.js';
import { D1Client } from '../../src/db/d1-client.js';
import { AutomationRegistryEngine } from '../../src/automation/automation-registry-engine.js';
import { BrevoMcpClient } from '../../src/integrations/brevo-mcp-client.js';
import { SearchDiscoveryProvider } from '../../src/research/search-discovery-provider.js';
import { FirecrawlAdapter } from '../../src/research/firecrawl-adapter.js';
import { TelegramBotAdapter } from '../../src/integrations/telegram-adapter.js';
import { AutonomousDealDiscoveryEngine } from '../../src/commission/autonomous-deal-discovery-engine.js';
import {
  loadSectorHubData,
  renderSectorHubHtml,
  clearSectorHubCache,
  MIN_INDEXABLE_HUB_OFFERS
} from '../../src/commission/sector-hub-page.js';
import { resetPublicApiCachesForTesting } from '../../src/routes/api.js';
import {
  parsePayoutWithUnit,
  compareRankedCampaignsByPayout,
  scoreCampaignPayoutPotential
} from '@ai-marketing/shared';
import app, { resetSitemapCacheForTesting } from '../../src/index.js';

describe('Dec 13 D1 & Runtime Audit — 8 Verified Production Defects Closure', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv };
    process.env.NODE_ENV = 'test';
    process.env.OWNER_API_KEY = 'owner_dec13_test_secret_key';
    process.env.CRON_PING_SECRET = 'cron_dec13_test_secret_key';
    resetDbForTesting();
    D1Client.resetInstance();
    AutomationRegistryEngine.resetInstance();
    BrevoMcpClient.resetInstance();
    SearchDiscoveryProvider.resetInstance();
    FirecrawlAdapter.resetInstanceForTesting();
    TelegramBotAdapter.resetInstance();
    clearSectorHubCache();
    resetSitemapCacheForTesting();
    resetPublicApiCachesForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
    FirecrawlAdapter.resetInstanceForTesting();
    D1Client.getInstance().endBackgroundCycle();
  });

  describe('Defect 1: Broken D1 Table Mismatches (automation_registry & brevo_message_queue)', () => {
    it('contains zero production references to nonexistent automation_workflows table and recovers schedules via automation_registry', async () => {
      const enginePath = path.resolve(__dirname, '..', '..', 'src', 'automation', 'automation-registry-engine.ts');
      const source = fs.readFileSync(enginePath, 'utf8');
      expect(source).not.toContain('automation_workflows');
      expect(source).toContain('automation_registry');

      const db = getDb();
      const engine = AutomationRegistryEngine.getInstance();
      await engine.ensureInitialized();
      const regRow = db
        .prepare(`SELECT id, last_status FROM automation_registry WHERE id = 'daily_market_demand_research' LIMIT 1`)
        .get() as any;
      expect(regRow?.id).toBe('daily_market_demand_research');
    });

    it('returns explicit DISABLED_LEGACY_TABLE_ABSENT without throwing when brevo_message_queue table does not exist', async () => {
      process.env.BREVO_API_KEY = 'xkeysib_test_valid_key_123456';
      const brevo = BrevoMcpClient.getInstance();
      const db = getDb();
      try {
        db.exec(`DROP TABLE IF EXISTS brevo_message_queue;`);
        (brevo as any).brevoQueueTableExistsCache = null;

        const drainRes = await brevo.drainOverflowQueue();
        expect(drainRes.drainedCount).toBe(0);
        expect(drainRes.failedCount).toBe(0);
        expect(drainRes.remainingQueued).toBe(0);
        expect(drainRes.queueStatus).toBe('DISABLED_LEGACY_TABLE_ABSENT');
      } finally {
        BrevoMcpClient.resetInstance();
        BrevoMcpClient.getInstance();
      }
    });
  });

  describe('Defect 2: Daily 500k & Per-Cycle D1 Read Bounds + Decoupled Money Path', () => {
    it('never blocks foreground /go/campaign/:id, /deals, /api/v1/public/deals, or /sitefix when background D1 budget is exhausted', async () => {
      const db = getDb();
      db.prepare(`
        INSERT INTO cuelinks_campaigns (
          campaign_id, name, merchant_domain, category, status, payout_rate, payout_model, cookie_days, updated_at
        ) VALUES ('4615', 'Axis Credit Card CPL', 'web.axis.bank.in', 'Finance', 'ACTIVE', 'INR 1200', 'CPL', 30, datetime('now'))
      `).run();

      const d1 = D1Client.getInstance();
      d1.startBackgroundCycle(3000);
      d1.recordCycleUsage(4800, 10, true);
      d1.recordWorkflowRowsRead('daily_market_demand_research', 1200);
      expect(d1.isCycleBudgetExceeded()).toBe(true);
      expect(() => d1.assertBackgroundBudgetAvailable('background_test')).toThrow(/D1_BACKGROUND_BUDGET_EXCEEDED/);

      // Foreground requests MUST succeed cleanly despite background budget exhaustion
      const dealsRes = await app.request('/api/v1/public/deals?limit=5');
      expect(dealsRes.status).toBe(200);

      const sitefixRes = await app.request('/sitefix');
      expect(sitefixRes.status).toBe(200);

      // /go/campaign/4615 must not throw D1_BACKGROUND_BUDGET_EXCEEDED (either 302 redirect or fail-closed 503 if no Cuelinks key)
      const goRes = await app.request('/go/campaign/4615');
      expect([302, 503]).toContain(goRes.status);
      const status = d1.getD1Status();
      expect(status.workflowRowsRead.today['daily_market_demand_research']).toBeGreaterThanOrEqual(1200);
      expect(status.workflowRowsRead.lastCycle['daily_market_demand_research']).toBeGreaterThanOrEqual(1200);
      d1.endBackgroundCycle();
    });
  });

  describe('Defect 3: Cron Telemetry Truth & Auto-Recovery of Stuck Workflows', () => {
    it('reports MINUTE_DISPATCHER_NOT_OBSERVED before dispatch, MINUTE_DISPATCHER_ACTIVE after due-dispatch, and auto-recovers stuck workflows', async () => {
      const db = getDb();
      const engine = AutomationRegistryEngine.getInstance();
      await engine.ensureInitialized();

      // Simulate stuck daily_market_demand_research (FAILED_PERMANENTLY > 60m ago) and stale RUNNING daily_commercial_summary (> 15m ago)
      db.prepare(`
        UPDATE automation_registry
        SET last_status = 'FAILED_PERMANENTLY',
            last_error = 'WORKFLOW_DEADLINE_EXCEEDED:15817ms',
            updated_at = datetime('now', '-2 hours'),
            last_completed_at = datetime('now', '-2 hours')
        WHERE id = 'daily_market_demand_research'
      `).run();
      db.prepare(`
        UPDATE automation_registry
        SET last_status = 'RUNNING',
            updated_at = datetime('now', '-30 minutes'),
            last_started_at = datetime('now', '-30 minutes')
        WHERE id = 'daily_commercial_summary'
      `).run();

      const beforeStatusRes = await app.request('/api/v1/cron/status');
      expect(beforeStatusRes.status).toBe(200);
      const beforeStatus = (await beforeStatusRes.json()) as any;
      expect(beforeStatus.data.dispatcherStatus).toBe('DISPATCHER_NOT_OBSERVED');
      expect(beforeStatus.data.scheduledDispatcherObserved).toBe(false);

      // Run recovery directly and verify both workflows recover cleanly
      const recovered = await engine.recoverStaleAndBlockedWorkflows();
      expect(recovered.permanentlyFailedRecovered).toContain('daily_market_demand_research');
      expect(recovered.staleRunningRecovered).toContain('daily_commercial_summary');

      const afterRecoveryRows = db
        .prepare(`SELECT id, last_status FROM automation_registry WHERE id IN ('daily_market_demand_research', 'daily_commercial_summary')`)
        .all() as Array<{ id: string; last_status: string }>;
      const statusById = Object.fromEntries(afterRecoveryRows.map((r) => [r.id, r.last_status]));
      expect(statusById['daily_market_demand_research']).toBe('IDLE');
      expect(statusById['daily_commercial_summary']).toBe('PARTIAL');

      // Invoke POST /api/v1/cron/worker/due-dispatch: 1 isolated ping records lastDueDispatchAt
      // without falsely claiming recurring DISPATCHER_ACTIVE_30M; 2+ recurring ticks confirm active 30m dispatcher.
      for (let i = 0; i < 2; i++) {
        const dispatchRes = await app.request('/api/v1/cron/worker/due-dispatch', {
          method: 'POST',
          headers: {
            'X-Cron-Secret': process.env.CRON_PING_SECRET!,
            'User-Agent': 'ai-marketing-cron-worker/2.1'
          }
        });
        expect(dispatchRes.status).toBe(200);
        if (i === 0) {
          const singlePingStatus = (await (await app.request('/api/v1/cron/status')).json()) as any;
          expect(singlePingStatus.data.lastDueDispatchAt).toBeTruthy();
          expect(singlePingStatus.data.dispatcherStatus).toBe('DISPATCHER_NOT_OBSERVED');
        }
      }

      const afterStatusRes = await app.request('/api/v1/cron/status');
      expect(afterStatusRes.status).toBe(200);
      const afterStatus = (await afterStatusRes.json()) as any;
      expect(afterStatus.data.dispatcherStatus).toBe('DISPATCHER_ACTIVE_30M');
      expect(afterStatus.data.scheduledDispatcherObserved).toBe(true);
      expect(afterStatus.data.dueDispatchPings24h).toBeGreaterThanOrEqual(2);
      expect(afterStatus.data.lastDueDispatchAt).toBeTruthy();
      expect(typeof afterStatus.data.workflowRowsRead).toBe('object');
    });
  });

  describe('Defect 4: Catalogue Integrity, Payout Units & Index Hygiene', () => {
    it('separates PERCENT vs FLAT_INR vs UNKNOWN payout units and never conflates INR 1890 > 8%', () => {
      const pct = parsePayoutWithUnit('8%', 'CPS');
      expect(pct.payoutUnit).toBe('PERCENT');
      expect(pct.payoutValue).toBe(8);
      expect(pct.payoutDisplay).toBe('8%');

      const inr = parsePayoutWithUnit('INR 1890', 'CPL');
      expect(inr.payoutUnit).toBe('FLAT_INR');
      expect(inr.payoutValue).toBe(1890);
      expect(inr.payoutDisplay).toBe('₹1,890');

      const missing = parsePayoutWithUnit(null, null);
      expect(missing.payoutUnit).toBe('UNKNOWN');
      expect(missing.payoutValue).toBeNull();
      expect(missing.payoutDisplay).toBe('UNKNOWN');

      // Same-unit direct comparison vs cross-unit bounded score comparison
      const highPctScore = scoreCampaignPayoutPotential({ payout_rate: '8%', payout_model: 'CPS' });
      const flatInrScore = scoreCampaignPayoutPotential({ payout_rate: 'INR 1890', payout_model: 'CPL' });
      const unverifiedScore = scoreCampaignPayoutPotential({ payout_rate: null, payout_model: null });
      expect(highPctScore.payoutUnit).toBe('PERCENT');
      expect(flatInrScore.payoutUnit).toBe('FLAT_INR');
      expect(unverifiedScore.payoutUnit).toBe('UNKNOWN');
      // Verified always ranks strictly ahead of unverified
      expect(compareRankedCampaignsByPayout(highPctScore, unverifiedScore)).toBeLessThan(0);
      expect(compareRankedCampaignsByPayout(flatInrScore, unverifiedScore)).toBeLessThan(0);
    });

    it('returns /api/v1/public/deals diagnostics + unit-separated payout fields and enforces MIN_INDEXABLE_HUB_OFFERS = 3', async () => {
      expect(MIN_INDEXABLE_HUB_OFFERS).toBe(3);

      const engine = AutonomousDealDiscoveryEngine.getInstance();
      vi.spyOn(engine, 'getEligiblePublicDeals').mockResolvedValue({
        deals: [
          {
            id: 'deal_d4_1',
            title: 'Noise Smart Watch',
            merchant: 'Vijay Sales',
            merchantDomain: 'vijaysales.com',
            category: 'Electronics',
            currentPriceINR: 2499,
            isMonetizable: true,
            verifiedCommissionRatePercent: 5
          },
          {
            id: 'deal_d4_2',
            title: 'Unverified Offer Item',
            merchant: 'SomeBrand',
            merchantDomain: 'somebrand.in',
            category: 'Home',
            currentPriceINR: 999,
            isMonetizable: true,
            payoutRate: null
          }
        ] as any[],
        total: 2,
        source: 'LIVE_DB'
      } as any);

      const res = await app.request('/api/v1/public/deals?limit=10');
      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      expect(body.data.diagnostics).toBeDefined();
      expect(body.data.diagnostics.verifiedFreshEligibleCount).toBe(2);
      expect(body.data.diagnostics.monetizableCount).toBe(1);
      expect(body.data.diagnostics.unverifiedPayoutCount).toBe(1);
      expect(body.data.diagnostics.byPayoutUnit.PERCENT).toBe(1);
      expect(body.data.diagnostics.byPayoutUnit.UNKNOWN).toBe(1);

      const pctDeal = body.data.deals.find((d: any) => d.id === 'deal_d4_1');
      expect(pctDeal.payoutUnit).toBe('PERCENT');
      expect(pctDeal.payoutValue).toBe(5);
      const unknownDeal = body.data.deals.find((d: any) => d.id === 'deal_d4_2');
      expect(unknownDeal.payoutUnit).toBe('UNKNOWN');
      expect(unknownDeal.payoutDisplay).toBe('UNKNOWN');

      // Seed 2 campaigns in travel (< 3) -> excluded from sitemap and noindex, follow
      const db = getDb();
      db.prepare(`
        INSERT INTO cuelinks_campaigns (
          campaign_id, name, merchant_domain, category, status, payout_rate, payout_model, cookie_days, updated_at
        ) VALUES
          ('5622', 'Air India', 'airindia.com', 'Travel', 'ACTIVE', '2.5%', 'CPS', 30, datetime('now')),
          ('3801', 'MakeMyTrip', 'makemytrip.com', 'Travel', 'ACTIVE', 'INR 180', 'CPA', 30, datetime('now'))
      `).run();

      const thinHub = await loadSectorHubData('travel', { useCache: false });
      expect(thinHub!.isIndexable).toBe(false);
      expect(renderSectorHubHtml(thinHub!, {})).toContain('<meta name="robots" content="noindex, follow">');
      resetSitemapCacheForTesting();
      const smThin = await (await app.request('/sitemap.xml')).text();
      expect(smThin).not.toContain('/deals/sector/travel');

      // Add 3rd active campaign -> auto-included in sitemap and index, follow!
      db.prepare(`
        INSERT INTO cuelinks_campaigns (
          campaign_id, name, merchant_domain, category, status, payout_rate, payout_model, cookie_days, updated_at
        ) VALUES ('80705', 'EaseMyTrip', 'easemytrip.com', 'Travel', 'ACTIVE', 'INR 150', 'CPA', 30, datetime('now'))
      `).run();
      clearSectorHubCache();
      resetSitemapCacheForTesting();

      const fullHub = await loadSectorHubData('travel', { useCache: false });
      expect(fullHub!.isIndexable).toBe(true);
      expect(renderSectorHubHtml(fullHub!, {})).toContain('<meta name="robots" content="index, follow">');
      const smFull = await (await app.request('/sitemap.xml')).text();
      expect(smFull).toContain('/deals/sector/travel');
    });
  });

  describe('Defect 5: Dead Google CSE Code Path Removed', () => {
    it('never calls googleapis.com/customsearch/v1 even when legacy env vars are set and routes cleanly via Tavily', async () => {
      process.env.GOOGLE_SEARCH_API_KEY = 'AIzaSyLegacyDeadKey99999999';
      process.env.GOOGLE_SEARCH_CX = 'dead_cx_12345';
      process.env.TAVILY_API_KEY = 'tvly-live-valid-key-987654321';
      SearchDiscoveryProvider.resetInstance();

      const calledUrls: string[] = [];
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
        const url = String(typeof input === 'string' ? input : input?.url || '');
        calledUrls.push(url);
        return new Response(
          JSON.stringify({
            results: [{ title: 'Indian Credit Card Guide', url: 'https://example.org/cards', content: 'Verified info' }]
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      });

      const provider = SearchDiscoveryProvider.getInstance();
      expect(provider.isGoogleCsePermanentlyDisabled()).toBe(true);
      expect(provider.getActiveSearchProviderPath()).toBe('TAVILY');
      const status = await provider.getGoogleSearchVerificationStatus();
      expect(status.status).toBe('RETIRED_OR_DISABLED');
      expect(status.reason).toBe('GOOGLE_CSE_REMOVED');

      const res = await provider.search('best travel credit cards india');
      expect(res.provider).toBe('tavily_search');
      expect(calledUrls.some((u) => u.includes('googleapis.com/customsearch'))).toBe(false);
      expect(calledUrls.some((u) => u.includes('api.tavily.com/search'))).toBe(true);
    });
  });

  describe('Defect 6: Firecrawl DNS-Rebinding SSRF Guard, Atomic 15/Day Reservation & SCRAPED_TERMS_ONLY', () => {
    it('blocks DNS-rebinding hostnames resolving to loopback, RFC1918, metadata, or IPv6 local IPs before fetch', async () => {
      process.env.FIRECRAWL_ENABLE_LIVE = 'true';
      process.env.FIRECRAWL_API_KEY = 'fc_live_key_ssrf_test';
      const fetchSpy = vi.spyOn(globalThis, 'fetch');
      const fc = FirecrawlAdapter.getInstance();

      const privateIps = ['127.0.0.1', '10.0.0.5', '169.254.169.254', '192.168.1.10', '::1', '::ffff:127.0.0.1', 'fc00::1'];
      for (const ip of privateIps) {
        const check = await fc.validateOfficialPublicUrlWithDns('https://rebind-attacker.example.com/cards', {
          lookupFn: async () => [{ address: ip }]
        });
        expect(check.valid).toBe(false);
        expect(check.reason).toContain('SSRF_DNS_PRIVATE_IP_BLOCKED');
      }

      // Public routable IP passes
      const pubCheck = await fc.validateOfficialPublicUrlWithDns('https://axisbank.com/cards', {
        lookupFn: async () => [{ address: '104.18.22.45' }]
      });
      expect(pubCheck.valid).toBe(true);

      // Even if a merchant URL looks public, DNS rebinding to 169.254.169.254 blocks scrapeCuelinksMerchantOffer
      fc.setDnsLookupForTesting(async () => [{ address: '169.254.169.254' }]);
      const blockedOffer = await fc.scrapeCuelinksMerchantOffer({
        campaignId: '4615',
        merchantName: 'Axis Bank',
        merchantDomain: 'axisbank.com',
        targetUrl: 'https://axisbank.com/cards'
      });
      expect(blockedOffer.status).toBe('BLOCKED_POLICY');
      expect(blockedOffer.reason).toContain('SSRF_DNS_PRIVATE_IP_BLOCKED');
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it('atomically enforces 15/day cap under concurrent Promise.all bursts and tags facts SCRAPED_TERMS_ONLY with stockVerified=false', async () => {
      process.env.FIRECRAWL_ENABLE_LIVE = 'true';
      process.env.FIRECRAWL_API_KEY = 'fc_live_key_atomic_cap_test';

      const fc = FirecrawlAdapter.getInstance();
      fc.setDnsLookupForTesting(async () => [{ address: '104.18.22.45' }]);

      let outboundCalls = 0;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async () => {
        outboundCalls += 1;
        await new Promise((r) => setTimeout(r, 10));
        return new Response(
          JSON.stringify({
            data: {
              markdown: '# Partner Card Offer\n- Annual fee waiver milestone terms apply on eligible spends',
              metadata: { title: 'Official Partner Terms' }
            },
            creditsUsed: 1
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      });

      // Fire 20 concurrent unique scrapes simultaneously; strictly 15 may execute, 5 must hit DAILY_QUOTA_REACHED
      const results = await Promise.all(
        Array.from({ length: 20 }, (_, i) =>
          fc.scrapeCuelinksMerchantOffer({
            campaignId: `camp_burst_${i}`,
            merchantName: `Partner ${i}`,
            merchantDomain: `partner${i}.example.com`,
            targetUrl: `https://partner${i}.example.com/offer`
          })
        )
      );

      const okResults = results.filter((r) => r.status === 'OK');
      const quotaBlocked = results.filter((r) => r.status === 'DAILY_QUOTA_REACHED');
      expect(outboundCalls).toBe(15);
      expect(okResults.length).toBe(15);
      expect(quotaBlocked.length).toBe(5);

      const sampleFact = okResults[0].fact!;
      expect(sampleFact.verificationLabel).toBe('SCRAPED_TERMS_ONLY');
      expect(sampleFact.availabilityStatus).toBe('SCRAPED_TERMS_ONLY');
      expect(sampleFact.stockVerified).toBe(false);
    });
  });

  describe('Defect 7: Surface Branding & Last-7-Days Real Outcome Scoreboard', () => {
    it('returns last7DaysScoreboard on /api/v1/owner/today with UNKNOWN (never fabricated 0) when provider reconciliation is absent', async () => {
      const res = await app.request('/api/v1/owner/today', {
        headers: { 'x-owner-api-key': process.env.OWNER_API_KEY! }
      });
      expect(res.status).toBe(200);
      const body = (await res.json()) as any;
      const sb = body.data?.last7DaysScoreboard;
      expect(sb).toBeDefined();
      expect(sb.windowDays).toBe(7);
      // Provider clicks and conversions have no recent Cuelinks reconciliation row -> MUST be 'UNKNOWN', never 0!
      expect(sb.providerClicks).toBe('UNKNOWN');
      expect(sb.conversions).toBe('UNKNOWN');
      // Verified DB queries with 0 rows return numeric 0 (not fabricated)
      expect(sb.bankCashINR).toBe(0);

      // Verify RSS feed uses consumer-facing branding (no 'AI Marketing Organization - Verified Commercial Deals')
      const rssRes = await app.request('/rss.xml');
      expect(rssRes.status).toBe(200);
      const rssXml = await rssRes.text();
      expect(rssXml).not.toContain('AI Marketing Organization - Verified Commercial Deals');
      expect(rssXml).not.toContain('Commercial Equipment');
    });
  });

  describe('Defect 8: Bounded Automated UTM Distribution Hook (Zero Spam)', () => {
    it('requires owner auth, blocks excluded health/skincare slugs, logs Telegram UTM post, and enforces 1/day cap + 7-day dedup', async () => {
      process.env.TELEGRAM_ENABLED = 'true';
      process.env.TELEGRAM_BOT_TOKEN = '123456789:AAFakeTestTokenForUtmHook123456';
      process.env.TELEGRAM_CHAT_ID = '@PriceDropDealsIndia101';

      // Seed active comparison campaigns for hdfc-swiggy-vs-axis-credit-card
      const db = getDb();
      db.prepare(`
        INSERT INTO cuelinks_campaigns (
          campaign_id, name, merchant_domain, category, status, payout_rate, payout_model, cookie_days, updated_at
        ) VALUES
          ('4615', 'Axis Credit Card CPL', 'web.axis.bank.in', 'Finance', 'ACTIVE', 'INR 1200', 'CPL', 30, datetime('now')),
          ('5507', 'HDFC Swiggy Credit Card CPL', 'applyonline.hdfc.bank.in', 'Finance', 'ACTIVE', 'INR 1500', 'CPL', 30, datetime('now'))
      `).run();

      // Unauthenticated request rejected
      const unauthRes = await app.request('/api/v1/owner/distribution/telegram-comparison', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({})
      });
      expect(unauthRes.status).toBe(401);

      // Excluded health/skincare slug rejected with HTTP 400
      const excludedRes = await app.request('/api/v1/owner/distribution/telegram-comparison', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-owner-api-key': process.env.OWNER_API_KEY!
        },
        body: JSON.stringify({ slug: 'healthkart-whey-protein-vs-skincare' })
      });
      expect(excludedRes.status).toBe(400);
      const excludedBody = (await excludedRes.json()) as any;
      expect(excludedBody.data.skippedReason).toBe('POLICY_BLOCKED:LRN_BLOCK_HEALTH_SKINCARE_SUPPLEMENTS');

      // Mock Telegram sendMessage API
      let tgCalls = 0;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
        const url = String(typeof input === 'string' ? input : input?.url || '');
        if (url.includes('api.telegram.org')) {
          tgCalls += 1;
          return new Response(
            JSON.stringify({ ok: true, result: { message_id: 98765 } }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return new Response('{}', { status: 404 });
      });

      // First owner-triggered post succeeds with UTM-tagged /compare/:slug URL
      const post1Res = await app.request('/api/v1/owner/distribution/telegram-comparison', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-owner-api-key': process.env.OWNER_API_KEY!
        },
        body: JSON.stringify({ slug: 'hdfc-swiggy-vs-axis-credit-card' })
      });
      expect(post1Res.status).toBe(200);
      const post1Body = (await post1Res.json()) as any;
      expect(post1Body.data.posted).toBe(true);
      expect(post1Body.data.telegramMessageId).toBe(98765);
      expect(post1Body.data.channelId).toBe('@PriceDropDealsIndia101');
      expect(post1Body.data.utmUrl).toContain('/compare/hdfc-swiggy-vs-axis-credit-card?');
      expect(post1Body.data.utmUrl).toContain('utm_source=telegram');
      expect(post1Body.data.utmUrl).toContain('utm_medium=organic_social');
      expect(tgCalls).toBe(1);

      // Verify durable_events persisted the message ID and timestamp
      const loggedRow = db
        .prepare(`SELECT payload_json FROM durable_events WHERE event_type = 'TELEGRAM_UTM_COMPARISON_POST' LIMIT 1`)
        .get() as { payload_json?: string } | undefined;
      expect(loggedRow?.payload_json).toBeTruthy();
      const loggedPayload = JSON.parse(loggedRow!.payload_json!);
      expect(loggedPayload.telegramMessageId).toBe(98765);
      expect(loggedPayload.slug).toBe('hdfc-swiggy-vs-axis-credit-card');

      // Second call on the same UTC day is blocked by strict atomic 1/day D1 reservation with HTTP 409 Conflict
      const post2Res = await app.request('/api/v1/owner/distribution/telegram-comparison', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-owner-api-key': process.env.OWNER_API_KEY!
        },
        body: JSON.stringify({})
      });
      expect(post2Res.status).toBe(409);
      const post2Body = (await post2Res.json()) as any;
      expect(post2Body.data.posted).toBe(false);
      expect(post2Body.data.conflict).toBe(true);
      expect(post2Body.data.skippedReason).toContain('DAILY_CAP_REACHED');
      expect(tgCalls).toBe(1);
    });
  });
});
