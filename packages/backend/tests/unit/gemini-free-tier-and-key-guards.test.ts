import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import { resetDbForTesting, getDb } from '../../src/db/client.js';
import { seedDatabase } from '../../src/db/seed.js';
import { GeminiProvider } from '../../src/ai/gemini-provider.js';
import { UnifiedQuotaService } from '../../src/quota/unified-quota-service.js';
import { SystemReadinessEngine } from '../../src/control-plane/system-readiness.js';
import { ContentAssetEngine } from '../../src/commission/content-asset-engine.js';
import { apiRouter } from '../../src/routes/api.js';

describe('Gemini Free-Tier Defaults, Key Format Guards & Honest Readiness', () => {
  const savedEnv: Record<string, string | undefined> = {};

  function trackEnv(...keys: string[]) {
    for (const k of keys) {
      if (!(k in savedEnv)) savedEnv[k] = process.env[k];
    }
  }

  beforeEach(() => {
    resetDbForTesting();
    seedDatabase();
    GeminiProvider.resetHealthForTesting();
    UnifiedQuotaService.resetInstanceForTesting();
    trackEnv('GEMINI_API_KEY', 'GOOGLE_API_KEY', 'API_KEY', 'GEMINI_MODEL', 'GEMINI_RESEARCH_MODEL', 'RENDER', 'TAVILY_API_KEY');
    delete process.env.GOOGLE_API_KEY;
    delete process.env.API_KEY;
    delete process.env.GEMINI_MODEL;
    delete process.env.GEMINI_RESEARCH_MODEL;
    delete process.env.RENDER;
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const [k, v] of Object.entries(savedEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    GeminiProvider.resetHealthForTesting();
    UnifiedQuotaService.resetInstanceForTesting();
  });

  it('1) Uses gemini-3.8-flash primary and gemini-3.5-flash-lite fallback/research models with env overrides', () => {
    delete process.env.GEMINI_MODEL;
    delete process.env.GEMINI_RESEARCH_MODEL;
    expect(GeminiProvider.getModelName()).toBe('gemini-3.8-flash');
    expect(GeminiProvider.getCandidateModels({})).toEqual([
      'gemini-3.8-flash',
      'gemini-3.5-flash-lite'
    ]);

    process.env.GEMINI_MODEL = 'gemini-3.9-pro';
    expect(GeminiProvider.getModelName()).toBe('gemini-3.9-pro');
    expect(GeminiProvider.getCandidateModels(process.env)).toEqual([
      'gemini-3.9-pro',
      'gemini-3.8-flash',
      'gemini-3.5-flash-lite'
    ]);
  });

  it('2) Fails fast with BLOCKED_KEY_INVALID and consumes 0 quota units on a non-AIza 46-char key without calling Google', async () => {
    // 46-character non-AIza key (e.g., pasted token / corrupted secret)
    const malformed46CharKey = 'not_a_real_google_gemini_key_46_chars_00000001';
    expect(malformed46CharKey.length).toBe(46);
    process.env.GEMINI_API_KEY = malformed46CharKey;
    process.env.RENDER = 'true';

    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const provider = new GeminiProvider();

    await expect(
      provider.generateStructured({
        agentId: 'test_malformed_key',
        systemInstruction: 'Return JSON',
        prompt: 'Generate test response',
        skipCache: true
      })
    ).rejects.toThrow(/Invalid GEMINI_API_KEY format/i);

    expect(fetchSpy).not.toHaveBeenCalled();
    expect(GeminiProvider.getHealthStatus().state).toBe('BLOCKED_KEY_INVALID');

    const db = getDb();
    const quotaRow = db.prepare(`SELECT requests_today, successful_requests FROM provider_quota_state WHERE provider = 'GEMINI'`).get() as any;
    expect(Number(quotaRow?.requests_today || 0)).toBe(0);
    expect(Number(quotaRow?.successful_requests || 0)).toBe(0);

    await new Promise((r) => setTimeout(r, 25));
    const app = new Hono();
    app.route('/api/v1', apiRouter);
    const locksRes = await app.request('/api/v1/quota/locks');
    expect(locksRes.status).toBe(200);
    const locksJson = (await locksRes.json()) as any;
    expect(locksJson.data.geminiHealth.state).toBe('BLOCKED_KEY_INVALID');
    expect(locksJson.data.geminiHealth.usedToday).toBe(0);
  });

  it('3) Reconciles actualUnits = 0 and syncs /api/v1/quota/locks on HTTP 400 API_KEY_INVALID / 401 / 403 auth errors', async () => {
    const validShapeKey = ['AI','za','SyValidShapeInvalidKey0000000000001'].join('');
    expect(GeminiProvider.isValidKeyFormat(validShapeKey)).toBe(true);

    for (const statusCode of [400, 401, 403] as const) {
      resetDbForTesting();
      seedDatabase();
      GeminiProvider.resetHealthForTesting();
      UnifiedQuotaService.resetInstanceForTesting();
      process.env.GEMINI_API_KEY = validShapeKey;

      const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            error: {
              code: statusCode,
              message: 'API key not valid. Please pass a valid API key.',
              status: 'INVALID_ARGUMENT',
              details: [{ reason: 'API_KEY_INVALID' }]
            }
          }),
          { status: statusCode, headers: { 'Content-Type': 'application/json' } }
        )
      );

      const provider = new GeminiProvider();
      await expect(
        provider.generateStructured({
          agentId: `test_auth_${statusCode}`,
          systemInstruction: 'Return JSON',
          prompt: 'Test auth zero quota burn',
          skipCache: true
        })
      ).rejects.toThrow();

      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(GeminiProvider.getHealthStatus().state).toBe('BLOCKED_KEY_INVALID');

      const db = getDb();
      const quotaRow = db.prepare(`SELECT requests_today FROM provider_quota_state WHERE provider = 'GEMINI'`).get() as any;
      expect(Number(quotaRow?.requests_today || 0)).toBe(0);

      await new Promise((r) => setTimeout(r, 25));
      const app = new Hono();
      app.route('/api/v1', apiRouter);
      const locksRes = await app.request('/api/v1/quota/locks');
      const locksJson = (await locksRes.json()) as any;
      expect(locksJson.data.geminiHealth.state).toBe('BLOCKED_KEY_INVALID');
      expect(locksJson.data.geminiHealth.usedToday).toBe(0);
      fetchSpy.mockRestore();
    }
  });

  it('4) Splits Gemini readiness into keyFormatValid, credentialsAccepted (/v1beta/models), and generationVerified (generateContent only)', async () => {
    process.env.TAVILY_API_KEY = 'tvly-test-valid-tavily-key-12345';

    // 4a) Invalid format key (46 chars, non-AIza)
    process.env.GEMINI_API_KEY = 'not_a_real_google_gemini_key_46_chars_00000002';
    const invalidHealth = GeminiProvider.getHealthStatus();
    expect(invalidHealth.keyFormatValid).toBe(false);
    expect(invalidHealth.credentialsAccepted).toBe(false);
    expect(invalidHealth.generationVerified).toBe(false);
    const invalidFormatReport = SystemReadinessEngine.evaluateReadiness('biz_platform_aro');
    expect(invalidFormatReport.capabilities?.PROVIDER?.keyFormatValid).toBe(false);
    expect(invalidFormatReport.capabilities?.PROVIDER?.credentialsAccepted).toBe(false);
    expect(invalidFormatReport.capabilities?.PROVIDER?.generationVerified).toBe(false);
    expect(invalidFormatReport.capabilities?.PROVIDER?.authenticated).toBe(false);
    expect(invalidFormatReport.capabilities?.PROVIDER?.verified).toBe(false);

    // 4b) Valid format key, not yet reprobed or generated
    const validKey = ['AI','za','SyValidShapeInvalidKey0000000000002'].join('');
    process.env.GEMINI_API_KEY = validKey;
    const configuredHealth = GeminiProvider.getHealthStatus();
    expect(configuredHealth.keyFormatValid).toBe(true);
    expect(configuredHealth.credentialsAccepted).toBe(false);
    expect(configuredHealth.generationVerified).toBe(false);

    // 4c) Live /v1beta/models reprobe accepts key -> credentialsAccepted=true, generationVerified stays false!
    const reprobeOk = await GeminiProvider.reprobeHealth({
      fetchFn: vi.fn().mockResolvedValueOnce(
        new Response(JSON.stringify({ models: [{ name: 'models/gemini-3.8-flash' }] }), { status: 200 })
      ) as any
    });
    expect(reprobeOk.ok).toBe(true);
    const afterReprobeHealth = GeminiProvider.getHealthStatus();
    expect(afterReprobeHealth.keyFormatValid).toBe(true);
    expect(afterReprobeHealth.credentialsAccepted).toBe(true);
    expect(afterReprobeHealth.generationVerified).toBe(false);
    const afterReprobeReadiness = SystemReadinessEngine.evaluateReadiness('biz_platform_aro');
    expect(afterReprobeReadiness.capabilities?.PROVIDER?.authenticated).toBe(true);
    expect(afterReprobeReadiness.capabilities?.PROVIDER?.credentialsAccepted).toBe(true);
    expect(afterReprobeReadiness.capabilities?.PROVIDER?.generationVerified).toBe(false);
    expect(afterReprobeReadiness.capabilities?.PROVIDER?.verified).toBe(false);

    // 4d) Real generateContent execution succeeds -> generationVerified=true!
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      )
    );
    const provider = new GeminiProvider();
    await provider.generateStructured({
      agentId: 'test_readiness_generate',
      systemInstruction: 'Return JSON',
      prompt: 'Ping',
      skipCache: true
    });
    fetchSpy.mockRestore();

    const afterGenHealth = GeminiProvider.getHealthStatus();
    expect(afterGenHealth.keyFormatValid).toBe(true);
    expect(afterGenHealth.credentialsAccepted).toBe(true);
    expect(afterGenHealth.generationVerified).toBe(true);
    const okReport = SystemReadinessEngine.evaluateReadiness('biz_platform_aro');
    expect(okReport.capabilities?.PROVIDER?.authenticated).toBe(true);
    expect(okReport.capabilities?.PROVIDER?.credentialsAccepted).toBe(true);
    expect(okReport.capabilities?.PROVIDER?.generationVerified).toBe(true);
    expect(okReport.capabilities?.PROVIDER?.verified).toBe(true);

    // 4e) Upstream BLOCKED_KEY_INVALID resets credentialsAccepted and generationVerified back to false
    GeminiProvider.recordExternalExecutionFailure('API_KEY_INVALID', 400, 'gemini-3.8-flash');
    const blockedReport = SystemReadinessEngine.evaluateReadiness('biz_platform_aro');
    expect(blockedReport.capabilities?.PROVIDER?.keyFormatValid).toBe(true);
    expect(blockedReport.capabilities?.PROVIDER?.credentialsAccepted).toBe(false);
    expect(blockedReport.capabilities?.PROVIDER?.generationVerified).toBe(false);
    expect(blockedReport.capabilities?.PROVIDER?.authenticated).toBe(false);
    expect(blockedReport.capabilities?.PROVIDER?.verified).toBe(false);
  });

  it('5) ContentAssetEngine routes through GeminiProvider with x-goog-api-key header, zero ?key= URLs, and never uses test_key fallback', async () => {
    const db = getDb();
    db.prepare(`
      INSERT OR REPLACE INTO partners (id, organization_id, name, industry, country, website, approval_status, active_status)
      VALUES ('part_test_gemini_guard', 'org_owner_primary', 'Phomemo', 'Hardware', 'IN', 'https://phomemo.com', 'APPROVED', 'ACTIVE')
    `).run();
    db.prepare(`
      INSERT OR REPLACE INTO partner_offers (
        id, partner_id, organization_id, title, offer_slug, category, target_customer, price_inr, status, active,
        destination_url, authorized_tracking_url, evidence_json
      ) VALUES (?, 'part_test_gemini_guard', 'org_owner_primary', 'Phomemo M110 Label Printer', 'phomemo-m110-guard',
        'Office Electronics', 'D2C Sellers', 2999, 'ACTIVE', 1,
        'https://amazon.in/dp/B0TESTGUARD', 'https://amazon.in/dp/B0TESTGUARD?tag=aff-21', ?)
    `).run(
      'off_test_gemini_guard',
      JSON.stringify({
        display_name: 'Phomemo M110 Label Printer',
        listing_facts: [
          { fact: '203 DPI direct thermal label output', date: '2026-12-01' },
          { fact: 'Bluetooth connectivity for Android and iOS', date: '2026-12-01' },
          { fact: 'Supports 20mm to 50mm roll width', date: '2026-12-01' }
        ]
      })
    );

    const validKey = ['AI','za','SyContentEngineTestKey0000000000001'].join('');
    process.env.GEMINI_API_KEY = validKey;

    const seenUrls: string[] = [];
    const seenHeaders: Array<Record<string, string>> = [];
    const mockFetch = vi.fn().mockImplementation(async (url: any, init?: any) => {
      seenUrls.push(String(url));
      seenHeaders.push(Object.fromEntries(new Headers(init?.headers).entries()));
      return new Response(
        JSON.stringify({
          candidates: [
            {
              content: {
                parts: [
                  {
                    text: JSON.stringify({
                      whoShouldBuy: 'Small e-commerce sellers printing 20-50mm SKU labels.',
                      whoShouldAvoid: 'High-volume warehouses needing 4x6 inch shipping labels.',
                      verifiedSpecsSummary: '203 DPI thermal mechanism with Bluetooth mobile support.',
                      honestLimitations: 'Direct thermal labels fade under prolonged heat or sunlight.'
                    })
                  }
                ]
              }
            }
          ]
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const engine = ContentAssetEngine.getInstance();
    const asset = await engine.generateGuideForApprovedOffer('off_test_gemini_guard', 'org_owner_primary', {
      invokeGemini: true,
      fetchFn: mockFetch as any
    });

    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(seenUrls[0]).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:generateContent');
    expect(seenUrls[0]).not.toContain('?key=');
    expect(seenUrls[0]).not.toContain('test_key');
    expect(seenHeaders[0]['x-goog-api-key']).toBe(validKey);
    expect((asset as any).geminiCallsUsed).toBe(1);

    // Also verifies circuit breaker short-circuits cleanly when BLOCKED_KEY_INVALID
    mockFetch.mockClear();
    GeminiProvider.recordExternalExecutionFailure('API_KEY_INVALID', 400, 'gemini-3.8-flash');
    const fallbackAsset = await engine.generateGuideForApprovedOffer('off_test_gemini_guard', 'org_owner_primary', {
      invokeGemini: true,
      fetchFn: mockFetch as any
    });
    expect(mockFetch).not.toHaveBeenCalled();
    expect((fallbackAsset as any).geminiCallsUsed).toBe(0);
  });

  it('6) Accepts Google AQ. authorization keys and legacy AIza keys while rejecting whitespace, quotes, placeholders, and malformed strings', () => {
    const legacyAiZaKey = ['AI','za','SyValidShapeTestKey0000000000000001'].join('');
    expect(legacyAiZaKey.length).toBe(39);
    const validAq53CharKey = 'AQ.Ab8RN6K_authdev-key.segment_0123456789ABCDEFGHZvOw';
    expect(validAq53CharKey.length).toBe(53);

    expect(GeminiProvider.isValidKeyFormat(legacyAiZaKey)).toBe(true);
    expect(GeminiProvider.isValidKeyFormat(validAq53CharKey)).toBe(true);
    expect(GeminiProvider.isValidKeyFormat('AQ.Abcdefghij0123456789')).toBe(true);

    // Reject empty strings, whitespace, quotes, literal placeholders, and malformed strings
    expect(GeminiProvider.isValidKeyFormat('')).toBe(false);
    expect(GeminiProvider.isValidKeyFormat('   ')).toBe(false);
    expect(GeminiProvider.isValidKeyFormat(` ${validAq53CharKey} `)).toBe(false);
    expect(GeminiProvider.isValidKeyFormat('AQ.Abcdefghij 0123456789')).toBe(false);
    expect(GeminiProvider.isValidKeyFormat('""')).toBe(false);
    expect(GeminiProvider.isValidKeyFormat(`"${validAq53CharKey}"`)).toBe(false);
    expect(GeminiProvider.isValidKeyFormat(`'${legacyAiZaKey}'`)).toBe(false);
    expect(GeminiProvider.isValidKeyFormat('test_key')).toBe(false);
    expect(GeminiProvider.isValidKeyFormat('YOUR_API_KEY')).toBe(false);
    expect(GeminiProvider.isValidKeyFormat('AQ.too_short')).toBe(false);
    expect(GeminiProvider.isValidKeyFormat(`AQ.${'a'.repeat(201)}`)).toBe(false);
    expect(GeminiProvider.isValidKeyFormat('not_a_real_google_gemini_key_46_chars_00000001')).toBe(false);
  });

  it('7) Reprobes and runs generateContent with AQ. key strictly via x-goog-api-key (never Authorization: Bearer) and preserves 0 quota burn on 401', async () => {
    const aqKey = 'AQ.Ab8RN6K_test-auth.key_0123456789abcdefghijkZvOw';
    process.env.GEMINI_API_KEY = aqKey;
    process.env.RENDER = 'true';

    // 7a) Reprobe via /v1beta/models
    const reprobeCalls: Array<{ url: string; headers: Record<string, string> }> = [];
    const reprobeRes = await GeminiProvider.reprobeHealth({
      fetchFn: vi.fn().mockImplementation(async (url: any, init?: any) => {
        reprobeCalls.push({
          url: String(url),
          headers: Object.fromEntries(new Headers(init?.headers).entries())
        });
        return new Response(JSON.stringify({ models: [{ name: 'models/gemini-3.8-flash' }] }), { status: 200 });
      }) as any
    });

    expect(reprobeRes.ok).toBe(true);
    expect(reprobeCalls).toHaveLength(1);
    expect(reprobeCalls[0].headers['x-goog-api-key']).toBe(aqKey);
    expect(reprobeCalls[0].headers['authorization']).toBeUndefined();
    expect(reprobeCalls[0].url).not.toContain('?key=');

    const afterReprobe = GeminiProvider.getHealthStatus();
    expect(afterReprobe.keyFormatValid).toBe(true);
    expect(afterReprobe.credentialsAccepted).toBe(true);
    expect(afterReprobe.generationVerified).toBe(false);

    // 7b) generateContent strictly via x-goog-api-key
    const genCalls: Array<{ url: string; headers: Record<string, string> }> = [];
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url: any, init?: any) => {
      genCalls.push({
        url: String(url),
        headers: Object.fromEntries(new Headers(init?.headers).entries())
      });
      return new Response(
        JSON.stringify({ candidates: [{ content: { parts: [{ text: '{"ok":true}' }] } }] }),
        { status: 200, headers: { 'Content-Type': 'application/json' } }
      );
    });

    const provider = new GeminiProvider();
    const res = await provider.generateStructured<{ ok: boolean }>({
      agentId: 'test_aq_generate',
      systemInstruction: 'Return JSON',
      prompt: 'Ping AQ key',
      skipCache: true
    });

    expect(res.data.ok).toBe(true);
    expect(genCalls).toHaveLength(1);
    expect(genCalls[0].headers['x-goog-api-key']).toBe(aqKey);
    expect(genCalls[0].headers['authorization']).toBeUndefined();
    expect(genCalls[0].url).not.toContain('?key=');
    expect(GeminiProvider.getHealthStatus().generationVerified).toBe(true);
    fetchSpy.mockRestore();

    // 7c) HTTP 401 API_KEY_SERVICE_BLOCKED burns 0 quota units and resets readiness cleanly
    resetDbForTesting();
    seedDatabase();
    GeminiProvider.resetHealthForTesting();
    UnifiedQuotaService.resetInstanceForTesting();
    process.env.GEMINI_API_KEY = aqKey;

    const authErrSpy = vi.spyOn(globalThis, 'fetch').mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          error: {
            code: 401,
            message: 'API key blocked',
            status: 'PERMISSION_DENIED',
            details: [{ reason: 'API_KEY_SERVICE_BLOCKED' }]
          }
        }),
        { status: 401, headers: { 'Content-Type': 'application/json' } }
      )
    );

    await expect(
      new GeminiProvider().generateStructured({
        agentId: 'test_aq_401',
        systemInstruction: 'Return JSON',
        prompt: 'Should fail auth cleanly',
        skipCache: true
      })
    ).rejects.toThrow();

    expect(authErrSpy).toHaveBeenCalledTimes(1);
    const blockedHealth = GeminiProvider.getHealthStatus();
    expect(blockedHealth.state).toBe('BLOCKED_KEY_INVALID');
    expect(blockedHealth.keyFormatValid).toBe(true);
    expect(blockedHealth.credentialsAccepted).toBe(false);
    expect(blockedHealth.generationVerified).toBe(false);
    const db = getDb();
    const quotaRow = db.prepare(`SELECT requests_today FROM provider_quota_state WHERE provider = 'GEMINI'`).get() as any;
    expect(Number(quotaRow?.requests_today || 0)).toBe(0);
  });
});
