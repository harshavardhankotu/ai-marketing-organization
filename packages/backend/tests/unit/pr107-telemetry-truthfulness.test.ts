import { beforeEach, afterEach, describe, expect, it, vi } from 'vitest';
import { getDb } from '../../src/db/client.js';
import { UniversalLockManager } from '../../src/quota/universal-lock-manager.js';
import { GeminiProvider } from '../../src/ai/gemini-provider.js';
import { QuotaManager } from '../../src/ai/quota-manager.js';
import { apiRouter } from '../../src/routes/api.js';
import { resolveRuntimeLabel } from '../../../frontend/src/components/layout/Navbar.js';

describe('PR #107: Truthful Telemetry, Ledger Isolation & Runtime Labels', () => {
  beforeEach(() => {
    GeminiProvider.resetHealthForTesting();
    vi.restoreAllMocks();
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    GeminiProvider.resetHealthForTesting();
  });

  it('1) reads Tavily monthly usage strictly from provider_quota_ledger (cap 750) and reports missing rows as UNAVAILABLE', () => {
    const db = getDb();
    const todayKey = new Date().toISOString().split('T')[0];
    const monthKey = todayKey.slice(0, 7);

    // Seed daily universal_quota_locks with non-zero counts that MUST NOT be summed into tavilyMonthly
    db.prepare(`
      INSERT INTO universal_quota_locks (service, date_key, requests_count, max_free_requests, is_locked)
      VALUES ('TAVILY_SEARCH', ?, 19, 30, 0)
      ON CONFLICT(service, date_key) DO UPDATE SET requests_count = 19
    `).run(todayKey);
    db.prepare(`
      INSERT INTO universal_quota_locks (service, date_key, requests_count, max_free_requests, is_locked)
      VALUES ('GOOGLE_CUSTOM_SEARCH', ?, 77, 100, 0)
      ON CONFLICT(service, date_key) DO UPDATE SET requests_count = 77
    `).run(todayKey);

    // Case A: Missing provider_quota_ledger row -> UNAVAILABLE, used === null, monthlyCap === 750
    db.prepare(`DELETE FROM provider_quota_ledger WHERE provider = 'tavily_search' AND window_key = ?`).run(monthKey);
    const missingReport = UniversalLockManager.getInstance().getStatus();
    expect(missingReport.tavilyMonthly).toEqual({
      available: false,
      status: 'UNAVAILABLE',
      windowKey: monthKey,
      used: null,
      monthlyCap: 750,
      reason: 'Monthly ledger row missing in provider_quota_ledger'
    });

    // Case B: Present provider_quota_ledger row -> exact used_count and cap_limit = 750
    db.prepare(`
      INSERT INTO provider_quota_ledger (
        provider, window_key, window_type, configured_status, cap_limit, safety_reserve, used_count, reserved_count, failed_count
      ) VALUES ('tavily_search', ?, 'UTC_MONTH', 'CONFIGURED', 750, 50, 42, 0, 0)
      ON CONFLICT(provider, window_key) DO UPDATE SET used_count = 42, cap_limit = 750
    `).run(monthKey);

    const presentReport = UniversalLockManager.getInstance().getStatus();
    expect(presentReport.tavilyMonthly).toEqual({
      available: true,
      status: 'OK',
      windowKey: monthKey,
      used: 42,
      monthlyCap: 750
    });
  });

  it('2a) does NOT transition Gemini to AUTH_ERROR / INVALID_KEY on generic HTTP 400 validation errors', async () => {
    vi.stubEnv('GEMINI_API_KEY', ['AI','za','SyValidShapeTestKeyForGeneric400Chk'].join(''));
    vi.stubEnv('NODE_ENV', 'test');

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(
        JSON.stringify({
          error: {
            code: 400,
            message: 'Invalid JSON payload received. Unknown name "thinkingLevel".',
            status: 'INVALID_ARGUMENT'
          }
        }),
        { status: 400, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const provider = new GeminiProvider();
    await expect(
      provider.generateStructured({
        agentId: 'test_generic_400',
        prompt: 'Return JSON ok',
        priority: 'NORMAL' as any,
        skipCache: true
      })
    ).rejects.toThrow(/Invalid JSON payload/i);

    expect(GeminiProvider.getHealthStatus().state).toBe('CONFIGURED');
    const quotaStatus = QuotaManager.getInstance().getStatus();
    expect(quotaStatus.geminiAuthError).toBe(false);
    expect(quotaStatus.statusLabel).not.toBe('AUTH_ERROR / INVALID_KEY');
    fetchSpy.mockRestore();
  });

  it('2b) classifies key-specific 400/401 failures as invalid keys but leaves non-key 403s non-auth', async () => {
    vi.stubEnv('GEMINI_API_KEY', ['AI','za','SyFakeInvalidKeyForAuthChecks123456'].join(''));
    vi.stubEnv('NODE_ENV', 'test');

    for (const scenario of [
      { status: 401, body: { error: { code: 401, message: 'API_KEY_INVALID', status: 'UNAUTHENTICATED' } } },
      { status: 400, body: { error: { code: 400, message: 'API key not valid.', status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_INVALID' }] } } }
    ]) {
      GeminiProvider.resetHealthForTesting();
      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
        new Response(JSON.stringify(scenario.body), {
          status: scenario.status,
          headers: { 'Content-Type': 'application/json' }
        })
      );

      const provider = new GeminiProvider();
      await expect(
        provider.generateStructured({
          agentId: `test_auth_${scenario.status}`,
          prompt: 'Return JSON ok',
          priority: 'NORMAL' as any,
          skipCache: true
        })
      ).rejects.toThrow(/Gemini API/i);

      expect(GeminiProvider.getHealthStatus().state).toBe('BLOCKED_KEY_INVALID');
      const quotaStatus = QuotaManager.getInstance().getStatus();
      expect(quotaStatus.geminiAuthError).toBe(true);
      expect(quotaStatus.statusLabel).toBe('AUTH_ERROR / INVALID_KEY');

      // Subsequent call must short-circuit without invoking fetch()
      const callsBeforeShortCircuit = fetchSpy.mock.calls.length;
      await expect(
        provider.generateStructured({
          agentId: `test_short_circuit_${scenario.status}`,
          prompt: 'Return JSON ok 2',
          priority: 'NORMAL' as any,
          skipCache: true
        })
      ).rejects.toThrow(/short-circuited/i);
      expect(fetchSpy.mock.calls.length).toBe(callsBeforeShortCircuit);

      // Tavily search lock must remain unaffected
      const locks = UniversalLockManager.getInstance().getStatus();
      expect(locks.services.TAVILY_SEARCH.isLocked).toBe(false);
      fetchSpy.mockRestore();
    }

    GeminiProvider.resetHealthForTesting();
    const forbiddenSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async () =>
      new Response(JSON.stringify({
        error: { code: 403, message: 'The caller does not have permission', status: 'PERMISSION_DENIED' }
      }), { status: 403, headers: { 'Content-Type': 'application/json' } })
    );
    const provider = new GeminiProvider();
    await expect(
      provider.generateStructured({
        agentId: 'test_non_key_403',
        prompt: 'Return JSON ok',
        priority: 'NORMAL' as any,
        skipCache: true
      })
    ).rejects.toThrow(/Gemini API/i);
    expect(GeminiProvider.getHealthStatus().state).not.toBe('BLOCKED_KEY_INVALID');
    const nonKeyQuotaStatus = QuotaManager.getInstance().getStatus();
    expect(nonKeyQuotaStatus.geminiAuthError).toBe(false);
    expect(nonKeyQuotaStatus.statusLabel).not.toBe('AUTH_ERROR / INVALID_KEY');
    forbiddenSpy.mockRestore();
  });

  it('3) reports LOCAL_SQLITE (PRODUCTION) in QuotaManager.getStatus() when NODE_ENV=production is backed by local SQLite', () => {
    vi.stubEnv('NODE_ENV', 'production');
    const status = QuotaManager.getInstance().getStatus();
    expect(status.storageEngine).toBe('LOCAL_SQLITE');
    expect(status.runtimeEnvironment).toBe('LOCAL_SQLITE (PRODUCTION)');
    expect(status.runtimeEnvironment).not.toContain('CLOUDFLARE_D1');
  });

  it('4) Navbar resolveRuntimeLabel returns RUNTIME_UNAVAILABLE when runtime metadata is missing', () => {
    expect(resolveRuntimeLabel(undefined)).toBe('RUNTIME_UNAVAILABLE');
    expect(resolveRuntimeLabel('')).toBe('RUNTIME_UNAVAILABLE');
    expect(resolveRuntimeLabel('   ')).toBe('RUNTIME_UNAVAILABLE');
    expect(resolveRuntimeLabel('LOCAL_SQLITE (PRODUCTION)')).toBe('LOCAL_SQLITE (PRODUCTION)');
  });

  it('5) labels unconfigured DB campaign flights as plans and never counts cached YouTube reviews as live searches', async () => {
    vi.stubEnv('TELEGRAM_ENABLED', 'false');
    vi.stubEnv('TELEGRAM_BOT_TOKEN', '');
    vi.stubEnv('INSTAGRAM_ACCESS_TOKEN', '');
    vi.stubEnv('WHATSAPP_ACCESS_TOKEN', '');
    vi.stubEnv('BREVO_API_KEY', '');

    const db = getDb();
    const orgId = 'org-test-telemetry';
    const bizId = 'biz-test-telemetry';
    const goalId = 'goal-test-telemetry';
    const stratId = 'strat-test-telemetry';
    const campId = 'cmp-test-telemetry-plan';
    db.prepare(`INSERT OR IGNORE INTO organizations (id, name, slug) VALUES (?, 'Test Org', ?)`).run(orgId, orgId);
    db.prepare(`
      INSERT OR IGNORE INTO businesses (id, organization_id, name, vertical_id, vertical_name, city, neighborhood, brand_voice)
      VALUES (?, ?, 'Test Biz', 'tech', 'Technology', 'Hyderabad', 'Madhapur', 'Direct')
    `).run(bizId, orgId);
    db.prepare(`
      INSERT OR IGNORE INTO business_goals (id, organization_id, business_id, title, target_metric, target_value, start_date, target_date, budget_allocated_inr, status)
      VALUES (?, ?, ?, 'Test Goal', 'qualified_leads', 100, '2026-11-01', '2026-11-30', 1000, 'ACTIVE')
    `).run(goalId, orgId, bizId);
    db.prepare(`
      INSERT OR IGNORE INTO strategies (id, organization_id, business_id, goal_id, title, rationale, positioning, expected_leads, expected_cpql_inr, status)
      VALUES (?, ?, ?, ?, 'Test Strat', 'Rationale', 'Positioning', 50, 200, 'ACTIVE')
    `).run(stratId, orgId, bizId, goalId);
    db.prepare(`
      INSERT OR REPLACE INTO campaigns (
        id, organization_id, business_id, strategy_id, goal_id, title, objective, channels_json, target_audience, budget_inr, status, start_date, end_date, primary_kpi, target_qualified_leads
      ) VALUES (
        ?, ?, ?, ?, ?, 'Unconfigured Flight', 'LEAD_GEN', '["TELEGRAM","INSTAGRAM","WHATSAPP","EMAIL"]', 'SMB Owners', 1000, 'ACTIVE', '2026-11-01', '2026-11-30', 'qualified_leads', 20
      )
    `).run(campId, orgId, bizId, stratId, goalId);

    const campRes = await apiRouter.request('/campaigns', {
      headers: { 'x-organization-id': orgId }
    });
    expect(campRes.status).toBe(200);
    const campJson = (await campRes.json()) as any;
    const matched = (campJson.data || []).find((c: any) => c.id === campId);
    expect(matched).toBeDefined();
    expect(matched.isPlanOnly).toBe(true);
    expect(matched.flightKind).toBe('CAMPAIGN_PLAN');
    expect(matched.flightStatus).toBe('PLANNED_UNCONFIGURED');

    const { OwnerAuthService } = await import('../../src/auth/owner-auth.js');
    const ownerSession = OwnerAuthService.getInstance().createSession('127.0.0.1');
    const autoRes = await apiRouter.request('/public/autonomy-status', {
      headers: { Authorization: `Bearer ${ownerSession.token}` }
    });
    expect(autoRes.status).toBe(200);
    const autoJson = (await autoRes.json()) as any;
    expect(autoJson.youtubeDiscovery.liveSearchesCount).toBe(0);
    expect(autoJson.channelFlights.telegram.flightRole).toBe('PLAN_ONLY');
    expect(autoJson.channelFlights.instagram.flightRole).toBe('PLAN_ONLY');
    expect(autoJson.channelFlights.whatsapp.flightRole).toBe('PLAN_ONLY');
    expect(autoJson.channelFlights.brevo.flightRole).toBe('PLAN_ONLY');
  });
});
