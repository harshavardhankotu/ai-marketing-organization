import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import app from '../../src/index.js';
import { getDb, resetDbForTesting } from '../../src/db/client.js';
import { seedDatabase } from '../../src/db/seed.js';
import { D1Client } from '../../src/db/d1-client.js';
import { AutomationRegistryEngine } from '../../src/automation/automation-registry-engine.js';
import { BrevoMcpClient } from '../../src/integrations/brevo-mcp-client.js';
import { TelegramBotAdapter } from '../../src/integrations/telegram-adapter.js';
import { AutonomousDealDiscoveryEngine } from '../../src/commission/autonomous-deal-discovery-engine.js';
import { SearchDiscoveryProvider } from '../../src/research/search-discovery-provider.js';
import {
  resetLastCronDrainSummaryForTesting,
  resetPublicApiCachesForTesting
} from '../../src/routes/api.js';
import {
  DUE_DISPATCH_CRON,
  TWICE_DAILY_CRON,
  handleWorkerScheduled,
  type Env as WorkerEnv
} from '../../../cloudflare-worker/src/worker.js';

describe('7 Surgical Optimizations Closure Verification', () => {
  const savedEnv: Record<string, string | undefined> = {};

  beforeEach(() => {
    for (const k of [
      'OWNER_API_KEY',
      'TELEGRAM_ENABLED',
      'TELEGRAM_BOT_TOKEN',
      'TELEGRAM_CHAT_ID',
      'TELEGRAM_CHANNEL_ID',
      'ALLOW_PUBLIC_API_CACHE_IN_TEST',
      'ALLOW_D1_CACHE_IN_TEST',
      'RENDER_GIT_COMMIT',
      'GITHUB_SHA',
      'GIT_COMMIT_SHA',
      'GOOGLE_SEARCH_API_KEY',
      'GOOGLE_SEARCH_CX'
    ]) {
      savedEnv[k] = process.env[k];
    }
    process.env.OWNER_API_KEY = process.env.OWNER_API_KEY || 'test_owner_key_surgical_7';
    resetDbForTesting();
    seedDatabase();
    D1Client.getInstance().resetQuotaCircuitBreakerForTesting();
    resetPublicApiCachesForTesting();
    resetLastCronDrainSummaryForTesting();
    AutonomousDealDiscoveryEngine.invalidateEligibleDealsCache();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    resetPublicApiCachesForTesting();
    resetLastCronDrainSummaryForTesting();
    AutonomousDealDiscoveryEngine.invalidateEligibleDealsCache();
  });

  afterAll(() => {
    resetDbForTesting();
  });

  it('Opt 1: Google CSE remains strictly RETIRED_OR_DISABLED even with legacy env vars', async () => {
    process.env.GOOGLE_SEARCH_API_KEY = 'legacy_key_should_not_reactivate';
    process.env.GOOGLE_SEARCH_CX = 'legacy_cx_should_not_reactivate';
    const health = await SearchDiscoveryProvider.getInstance().getGoogleSearchVerificationStatus();
    expect(health.status).toBe('RETIRED_OR_DISABLED');
    expect(health.configured).toBe(false);
    expect(health.reason).toBe('GOOGLE_CSE_REMOVED');
  });

  it('Opt 2: Telegram publishing uses atomic RESERVED -> PUBLISHED -> NEEDS_RECONCILIATION state machine with 409 Conflict', async () => {
    process.env.TELEGRAM_ENABLED = 'true';
    process.env.TELEGRAM_BOT_TOKEN = ['123456789', ':', 'AA', 'SyntheticBotTokenForUnitTests01'].join('');
    process.env.TELEGRAM_CHAT_ID = '@PriceDropDealsIndia101';
    const db = getDb();

    // Seed active non-health campaigns for hdfc-swiggy-vs-axis-credit-card
    db.prepare(`
      INSERT OR REPLACE INTO cuelinks_campaigns (
        campaign_id, name, merchant_domain, category, status, payout_rate, payout_model, cookie_days, updated_at
      ) VALUES
        ('4615', 'Axis Credit Card CPL', 'web.axis.bank.in', 'Finance', 'ACTIVE', 'INR 1200', 'CPL', 30, datetime('now')),
        ('5507', 'HDFC Swiggy Credit Card CPL', 'applyonline.hdfc.bank.in', 'Finance', 'ACTIVE', 'INR 1500', 'CPL', 30, datetime('now'))
    `).run();

    // 1. Ambiguous 504 timeout from Telegram -> marks NEEDS_RECONCILIATION (502), zero auto-retry, subsequent call gets 409 without calling Telegram
    let tgCalls = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      const url = String(typeof input === 'string' ? input : input?.url || '');
      if (url.includes('api.telegram.org')) {
        tgCalls += 1;
        // Verify slot was ALREADY persisted as RESERVED in durable_events BEFORE Telegram HTTP call!
        const row = db
          .prepare(`SELECT payload_json FROM durable_events WHERE event_type = 'TELEGRAM_UTM_COMPARISON_POST' LIMIT 1`)
          .get() as { payload_json?: string } | undefined;
        expect(row?.payload_json).toBeTruthy();
        expect(JSON.parse(row!.payload_json!).status).toBe('RESERVED');

        return new Response(JSON.stringify({ ok: false, description: 'Gateway Timeout' }), {
          status: 504,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response('{}', { status: 404 });
    });

    const timeoutRes = await app.request('/api/v1/owner/distribution/telegram-comparison', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-owner-api-key': process.env.OWNER_API_KEY!
      },
      body: JSON.stringify({ slug: 'hdfc-swiggy-vs-axis-credit-card' })
    });
    expect(timeoutRes.status).toBe(502);
    const timeoutBody = (await timeoutRes.json()) as any;
    expect(timeoutBody.data.status).toBe('NEEDS_RECONCILIATION');
    expect(timeoutBody.data.needsReconciliation).toBe(true);
    expect(tgCalls).toBe(1);

    // Retry while in NEEDS_RECONCILIATION must return 409 Conflict and NEVER invoke Telegram again
    const retryRes = await app.request('/api/v1/owner/distribution/telegram-comparison', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-owner-api-key': process.env.OWNER_API_KEY!
      },
      body: JSON.stringify({ slug: 'hdfc-swiggy-vs-axis-credit-card' })
    });
    expect(retryRes.status).toBe(409);
    const retryBody = (await retryRes.json()) as any;
    expect(retryBody.data.conflict).toBe(true);
    expect(retryBody.data.status).toBe('CONFLICT');
    const persistedSlot = db
      .prepare(`SELECT payload_json FROM durable_events WHERE event_type = 'TELEGRAM_UTM_COMPARISON_POST' LIMIT 1`)
      .get() as { payload_json?: string } | undefined;
    expect(JSON.parse(persistedSlot!.payload_json!).status).toBe('NEEDS_RECONCILIATION');
    expect(tgCalls).toBe(1);

    // Clear the test slot and verify happy-path RESERVED -> PUBLISHED + subsequent 409 Conflict
    db.prepare(`DELETE FROM durable_events WHERE event_type = 'TELEGRAM_UTM_COMPARISON_POST'`).run();
    fetchSpy.mockImplementation(async (input: any) => {
      const url = String(typeof input === 'string' ? input : input?.url || '');
      if (url.includes('api.telegram.org')) {
        tgCalls += 1;
        return new Response(JSON.stringify({ ok: true, result: { message_id: 424242 } }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response('{}', { status: 404 });
    });

    const okRes = await app.request('/api/v1/owner/distribution/telegram-comparison', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-owner-api-key': process.env.OWNER_API_KEY!
      },
      body: JSON.stringify({ slug: 'hdfc-swiggy-vs-axis-credit-card' })
    });
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as any;
    expect(okBody.data.status).toBe('PUBLISHED');
    expect(okBody.data.telegramMessageId).toBe(424242);
    expect(tgCalls).toBe(2);

    const dupRes = await app.request('/api/v1/owner/distribution/telegram-comparison', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-owner-api-key': process.env.OWNER_API_KEY!
      },
      body: JSON.stringify({ slug: 'hdfc-swiggy-vs-axis-credit-card' })
    });
    expect(dupRes.status).toBe(409);
    expect(tgCalls).toBe(2);
    expect(TelegramBotAdapter.getInstance()).toBeTruthy();
  });

  it('Opt 3: quota_health_checks removes Brevo drain, gates storefront check to 24h, recovers expired RUNNING leases, and logs subtaskMetrics < 1500 rows', async () => {
    const db = getDb();
    const engine = AutomationRegistryEngine.getInstance();
    await engine.ensureInitialized(false);

    // Seed expired RUNNING leases on daily_commercial_summary & affiliate_offer_reconciliation
    db.prepare(`
      UPDATE automation_registry
      SET last_status = 'RUNNING',
          last_started_at = datetime('now', '-25 minutes'),
          updated_at = datetime('now', '-25 minutes')
      WHERE id IN ('daily_commercial_summary', 'affiliate_offer_reconciliation')
    `).run();

    const brevoSpy = vi.spyOn(BrevoMcpClient.getInstance(), 'drainOverflowQueue');
    const d1Client = D1Client.getInstance();
    d1Client.startBackgroundCycle(3000);
    const run1 = await engine.executeWorkflow('quota_health_checks', 'CLOUDFLARE_CRON', 15000);
    const cycle1 = d1Client.endBackgroundCycle();

    expect(run1.status).toBe('COMPLETED');
    expect(brevoSpy).not.toHaveBeenCalled();
    expect(run1.resultSummary?.brevoQueueDrainRetired).toBe(true);
    expect(run1.resultSummary?.subtaskMetrics).toBeDefined();
    expect(run1.resultSummary?.subtaskMetrics?.unified_quota_sync).toEqual(
      expect.objectContaining({
        queriesExecuted: expect.any(Number),
        rowsRead: expect.any(Number),
        elapsedMs: expect.any(Number)
      })
    );
    expect(run1.resultSummary?.subtaskMetrics?.expired_running_lease_recovery).toBeDefined();
    expect(run1.resultSummary?.recoveredRunningLeases).toContain('daily_commercial_summary');
    expect(run1.resultSummary?.recoveredRunningLeases).toContain('affiliate_offer_reconciliation');
    expect(cycle1.rowsRead).toBeLessThan(1500);

    // Second run within 24h must skip storefront self-check cleanly
    d1Client.startBackgroundCycle(3000);
    const run2 = await engine.executeWorkflow('quota_health_checks', 'CLOUDFLARE_CRON', 15000);
    d1Client.endBackgroundCycle();
    expect(['COMPLETED', 'NO_ACTION_DUE']).toContain(run2.status);
    expect(run2.resultSummary?.storefrontSelfCheck?.skipped).toBe(true);
    expect(run2.resultSummary?.storefrontSelfCheck?.reason).toBe('RAN_WITHIN_24H');
  });

  it('Opt 4: /api/v1/public/deals serves 300s warm SWR cache without executing SELECT COUNT(*) FROM public_deals', async () => {
    process.env.ALLOW_PUBLIC_API_CACHE_IN_TEST = 'true';
    process.env.ALLOW_D1_CACHE_IN_TEST = 'true';

    const db = getDb();
    const prepareSpy = vi.spyOn(db, 'prepare');
    const engineSpy = vi.spyOn(AutonomousDealDiscoveryEngine.getInstance(), 'getEligiblePublicDeals');

    const res1 = await app.request('/api/v1/public/deals?limit=10');
    expect(res1.status).toBe(200);
    expect(res1.headers.get('X-Deals-Cache')).toBe('MISS');
    const body1 = (await res1.json()) as any;
    expect(body1.data.diagnostics.cacheTtlSeconds).toBe(300);

    const countQueries = prepareSpy.mock.calls
      .map((args) => String(args[0] || ''))
      .filter((sql) => /SELECT\s+COUNT\(\*\).*FROM\s+public_deals/i.test(sql));
    expect(countQueries.length).toBe(0);

    const callsAfterWarmup = engineSpy.mock.calls.length;
    const res2 = await app.request('/api/v1/public/deals?limit=10');
    expect(res2.status).toBe(200);
    expect(res2.headers.get('X-Deals-Cache')).toBe('FRESH_HIT');
    expect(engineSpy.mock.calls.length).toBe(callsAfterWarmup);
  });

  it('Opt 5 & 6: Cron Worker runs */30 * * * * cadence, CI caps maxWorkers=2, deploy-cron-worker avoids full backend suite, and deploy-guides removes schedule noise', async () => {
    expect(DUE_DISPATCH_CRON).toBe('*/30 * * * *');
    expect(TWICE_DAILY_CRON).toBe('30 3,15 * * *');

    let rootDir = process.cwd();
    if (!fs.existsSync(path.join(rootDir, '.github/workflows/ci.yml'))) {
      rootDir = path.resolve(rootDir, '../..');
    }

    const wranglerToml = fs.readFileSync(path.join(rootDir, 'packages/cloudflare-worker/wrangler.toml'), 'utf8');
    expect(wranglerToml).toContain('"*/30 * * * *"');
    expect(wranglerToml).not.toContain('"* * * * *"');

    const ciYml = fs.readFileSync(path.join(rootDir, '.github/workflows/ci.yml'), 'utf8');
    expect(ciYml).toContain('--maxWorkers=2');

    const deployWorkerYml = fs.readFileSync(path.join(rootDir, '.github/workflows/deploy-cron-worker.yml'), 'utf8');
    expect(deployWorkerYml).toContain('--maxWorkers=2');
    expect(deployWorkerYml).not.toContain('npm test --workspace=packages/backend');

    const deployGuidesYml = fs.readFileSync(path.join(rootDir, '.github/workflows/deploy-guides.yml'), 'utf8');
    expect(deployGuidesYml).toContain('workflow_dispatch:');
    expect(deployGuidesYml).not.toContain('schedule:');
    expect(deployGuidesYml).not.toContain('repository_dispatch:');

    // Worker scheduled() dispatches */30 * * * * to due-dispatch with cronExpression */30 * * * *
    let postedCronExpr = '';
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init?: any) => {
      const url = String(typeof input === 'string' ? input : input?.url || '');
      if (url.includes('/api/v1/cron/worker/due-dispatch')) {
        postedCronExpr = JSON.parse(String(init?.body || '{}')).cronExpression;
        return new Response(JSON.stringify({ success: true, dispatched: false, reason: 'NO_WORK_DUE' }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response('{}', { status: 404 });
    });

    const env: WorkerEnv = {
      BACKEND_URL: 'https://backend.example.com',
      CRON_PING_SECRET: 'test_secret'
    };
    const res = await handleWorkerScheduled({ cron: '*/30 * * * *', scheduledTime: Date.now() }, env);
    expect(res.mode).toBe('DUE_DISPATCH');
    expect(res.ok).toBe(true);
    expect(postedCronExpr).toBe('*/30 * * * *');
  });

  it('Opt 7: /api/v1/owner/today returns unified 5-state operatingScorecard keeping missing fields strictly UNKNOWN', async () => {
    delete process.env.RENDER_GIT_COMMIT;
    delete process.env.GITHUB_SHA;
    delete process.env.GIT_COMMIT_SHA;

    const res = await app.request('/api/v1/owner/today', {
      headers: { 'x-owner-api-key': process.env.OWNER_API_KEY! }
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as any;
    const sc = body.data?.operatingScorecard;

    expect(sc).toBeDefined();
    expect(sc.stages).toEqual(['BUILT', 'DEPLOYED', 'VERIFIED', 'USED', 'PRODUCING']);
    expect(sc.built.commitSha).toBe('UNKNOWN');
    expect(sc.deployed.renderSha).toBe('UNKNOWN');
    expect(sc.verified.lastCleanCycleRowsRead).toBe('UNKNOWN');
    expect(sc.verified.dealsLatencyMs).toBe('UNKNOWN');
    expect(sc.producing.cuelinksConversions7d).toBe('UNKNOWN');
    expect(typeof sc.used.verifiedHumanVisits7d === 'number' || sc.used.verifiedHumanVisits7d === 'UNKNOWN').toBe(true);
    expect(typeof sc.used.utmAttributedVisits7d === 'number' || sc.used.utmAttributedVisits7d === 'UNKNOWN').toBe(true);
    expect(typeof sc.producing.bankSettledCashINR === 'number' || sc.producing.bankSettledCashINR === 'UNKNOWN').toBe(true);
    expect(typeof sc.producing.siteFixPaidOrders7d === 'number' || sc.producing.siteFixPaidOrders7d === 'UNKNOWN').toBe(true);
  });
});
