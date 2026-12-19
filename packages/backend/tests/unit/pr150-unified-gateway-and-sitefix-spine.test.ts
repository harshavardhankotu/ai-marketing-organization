import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getDb, resetDbForTesting } from '../../src/db/client.js';
import { seedDatabase } from '../../src/db/seed.js';
import { FreeMultiLlmRouter, LLM_GATEWAY_EXECUTION_EVENT_TYPE, sanitizeLlmError } from '../../src/ai/openai-compatible-provider.js';
import { GeminiProvider } from '../../src/ai/gemini-provider.js';
import { AgentRuntime } from '../../src/agents/agent-runtime.js';
import { CoordinatedAgentOrchestrator } from '../../src/agents/coordinated-orchestrator.js';
import app from '../../src/index.js';

const ORIGINAL_ENV = { ...process.env };
const ORIGINAL_FETCH = globalThis.fetch;

describe('PR #150 — Unified Model Gateway, Truthful Orchestrator & SiteFix 7-Stage Spine', () => {
  beforeEach(() => {
    resetDbForTesting();
    seedDatabase({ withDemoData: false });
    const router = FreeMultiLlmRouter.getInstance();
    router.groqProvider.resetForTesting();
    router.openRouterProvider.resetForTesting();
    router.openAiOptionalProvider.resetForTesting();
    GeminiProvider.resetKeyCircuitForTesting?.();
    delete process.env.GROQ_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_API_KEY;
    delete process.env.GOOGLE_GENAI_API_KEY;
    delete process.env.API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_ALLOW_LIVE;
    delete process.env.XAI_API_KEY;
    process.env.OWNER_API_KEY = ['pr150_owner', 'test_secret_987654'].join('_');
    process.env.GROQ_API_KEY = ['gsk_', 'pr150_test_secret_token_alpha'].join('');
    process.env.GEMINI_API_KEY = ['AIza', 'SyFakeInvalidGeminiKeyFor402CircuitTest12345'].join('');
    process.env.OPENAI_API_KEY = ['sk-', 'pr150_paid_openai_must_stay_disabled_999'].join('');
    process.env.XAI_API_KEY = ['xai-', 'pr150_grok_must_never_be_called_999'].join('');
  });

  afterEach(() => {
    globalThis.fetch = ORIGINAL_FETCH;
    vi.restoreAllMocks();
    for (const k of Object.keys(process.env)) {
      if (!(k in ORIGINAL_ENV)) delete process.env[k];
    }
    Object.assign(process.env, ORIGINAL_ENV);
  });

  it('1) AgentRuntime routes through FreeMultiLlmRouter, calls GROQ_FREE first while GEMINI_FREE has open 402 circuit, and never calls xAI or paid OpenAI', async () => {
    const calledUrls: string[] = [];
    // Simulate Gemini already having an open 402/billing circuit
    vi.spyOn(GeminiProvider, 'getHealthStatus').mockReturnValue({
      state: 'UNAVAILABLE',
      reason: 'HTTP 402 billing/quota required',
      failureFingerprint: '402_billing',
      retryAt: new Date(Date.now() + 60_000).toISOString()
    } as any);

    globalThis.fetch = vi.fn(async (input: any) => {
      const url = typeof input === 'string' ? input : input.url;
      calledUrls.push(url);
      if (url.includes('api.groq.com')) {
        return new Response(
          JSON.stringify({
            id: 'chatcmpl_groq_pr150_1',
            model: 'openai/gpt-oss-120b',
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    summary: 'Groq Free routed cleanly through unified gateway',
                    recommendations: ['Use verified free-tier limits']
                  })
                }
              }
            ],
            usage: { prompt_tokens: 40, completion_tokens: 25, total_tokens: 65 }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ error: 'unexpected_url' }), { status: 500 });
    }) as any;

    const db = getDb();
    db.prepare(`
      INSERT OR IGNORE INTO workflows (id, organization_id, business_id, workflow_type, status, current_step, inputs_json, outputs_json)
      VALUES ('wf_pr150_1', 'org_owner_primary', 'biz_platform_aro', 'TEST', 'RUNNING', 'INIT', '{}', '{}')
    `).run();
    db.prepare(`
      INSERT OR IGNORE INTO tasks (id, organization_id, workflow_id, agent_id, title, status, idempotency_key)
      VALUES ('task_pr150_1', 'org_owner_primary', 'wf_pr150_1', 'res-01', 'PR150 Gateway Test', 'PENDING', 'idemp_pr150_1')
    `).run();

    const runtimeRes = await AgentRuntime.getInstance().execute({
      agentId: 'res-01',
      businessId: 'biz_platform_aro',
      organizationId: 'org_owner_primary',
      taskId: 'task_pr150_1',
      workflowId: 'wf_pr150_1',
      prompt: 'Analyze SEO tool market briefly in JSON.',
      priority: 'NORMAL'
    });

    expect(runtimeRes.success).toBe(true);
    expect(runtimeRes.provider).toBe('GROQ_FREE');
    expect(runtimeRes.executionMode).toBe('LLM');
    expect(calledUrls.some((u) => u.includes('api.groq.com'))).toBe(true);
    expect(calledUrls.some((u) => u.includes('generativelanguage.googleapis.com'))).toBe(false);
    expect(calledUrls.some((u) => u.includes('api.openai.com'))).toBe(false);
    expect(calledUrls.some((u) => u.includes('api.x.ai'))).toBe(false);

    // Telemetry must be persisted in durable_events
    const telemetryRow = db
      .prepare(`SELECT payload_json FROM durable_events WHERE event_type = ? ORDER BY created_at DESC LIMIT 1`)
      .get(LLM_GATEWAY_EXECUTION_EVENT_TYPE) as { payload_json?: string } | undefined;
    expect(telemetryRow?.payload_json).toBeTruthy();
    const parsedTelemetry = JSON.parse(String(telemetryRow?.payload_json || '{}'));
    expect(parsedTelemetry.provider).toBe('GROQ_FREE');
    expect(parsedTelemetry.executionMode).toBe('LLM');
    expect(parsedTelemetry.requestId).toBeTruthy();
  });

  it('2) When Groq fails, coordinated-orchestrator labels fallback tasks DETERMINISTIC_FALLBACK (never LLM) with 0 fabricated tokens', async () => {
    vi.spyOn(GeminiProvider, 'getHealthStatus').mockReturnValue({
      state: 'UNAVAILABLE',
      reason: 'HTTP 402 billing required',
      failureFingerprint: '402_billing'
    } as any);

    globalThis.fetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          error: {
            message: `Invalid key ${process.env.GROQ_API_KEY} and Bearer ${process.env.GROQ_API_KEY}`
          }
        }),
        { status: 401, headers: { 'Content-Type': 'application/json' } }
      );
    }) as any;

    const db = getDb();
    const result = await CoordinatedAgentOrchestrator.getInstance().executeCoordinatedCampaign({
      briefId: 'brief_pr150_fb',
      organizationId: 'org_owner_primary',
      businessId: 'biz_platform_aro',
      title: 'SiteFix Diagnostic Test Campaign',
      category: 'Technical SEO',
      targetAudience: 'Small site owners'
    });

    expect(result.executionModeCounts.LLM).toBe(0);
    expect(result.executionModeCounts.DETERMINISTIC_FALLBACK).toBeGreaterThan(0);
    expect(result.executionModeCounts.DETERMINISTIC_NATIVE).toBeGreaterThan(0);

    // Confirm persisted task outputs_json for res-01 is strictly DETERMINISTIC_FALLBACK
    const res01Task = db
      .prepare(`SELECT outputs_json FROM tasks WHERE agent_id = 'res-01' AND workflow_id = 'wf_coord_brief_pr150_fb' LIMIT 1`)
      .get() as { outputs_json?: string } | undefined;
    expect(res01Task?.outputs_json).toBeTruthy();
    const res01Data = JSON.parse(String(res01Task?.outputs_json || '{}'));
    expect(res01Data._runtime?.executionMode).toBe('DETERMINISTIC_FALLBACK');
    expect(res01Data._runtime?.provider).toBe('DETERMINISTIC');
    expect(res01Data._runtime?.model).not.toContain('gemini');

    // Confirm zero fabricated tokens in ai_cost_logs for deterministic entries
    const costRows = db
      .prepare(`SELECT total_tokens, input_tokens, output_tokens FROM ai_cost_logs WHERE business_id = 'biz_platform_aro' AND model LIKE 'deterministic%'`)
      .all() as Array<{ total_tokens: number; input_tokens: number; output_tokens: number }>;
    for (const row of costRows) {
      expect(row.total_tokens).toBe(0);
      expect(row.input_tokens).toBe(0);
      expect(row.output_tokens).toBe(0);
    }
  });

  it('3) Full SiteFix 7-stage cycle persists WAITING_APPROVAL asset -> approves -> emits UTM + ?r= bundle -> logs canonical analytics_events', async () => {
    const ownerHeader = { Authorization: `Bearer ${process.env.OWNER_API_KEY}` };

    // Auth enforcement
    const unauthCycle = await app.request('/api/v1/owner/workflows/sitefix-cycle', { method: 'POST' });
    expect(unauthCycle.status).toBe(401);

    // Groq succeeds cleanly for Content Studio
    globalThis.fetch = vi.fn(async (input: any) => {
      const url = typeof input === 'string' ? input : input.url;
      if (url.includes('api.groq.com')) {
        return new Response(
          JSON.stringify({
            id: 'chatcmpl_sf_1',
            model: 'openai/gpt-oss-120b',
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    title: 'Fix Missing WhatsApp Open Graph Previews',
                    technicalGuideMarkdown: '# WhatsApp Preview Fix\nCheck og:title, og:description, og:image HTTPS URL.',
                    demoScript35s: '[0-35s] Paste your URL into the free WhatsApp link preview checker.',
                    readmeSnippet: 'Check link previews at /tools/whatsapp-link-preview-checker',
                    callToAction: 'Run the free preview check'
                  })
                }
              }
            ],
            usage: { prompt_tokens: 55, completion_tokens: 45, total_tokens: 100 }
          }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        );
      }
      return new Response(JSON.stringify({ ok: false }), { status: 500 });
    }) as any;

    // Run 7-stage cycle
    const cycleRes = await app.request('/api/v1/owner/workflows/sitefix-cycle', {
      method: 'POST',
      headers: { ...ownerHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ utmCampaign: 'pr150_sitefix_test' })
    });
    expect(cycleRes.status).toBe(201);
    const cycleJson = await cycleRes.json();
    expect(cycleJson.success).toBe(true);
    const assetId = cycleJson.data.contentAssetId;
    expect(cycleJson.data.status).toBe('WAITING_APPROVAL');
    expect(cycleJson.data.stages.revenue.recheckEndpoint).toBe('/api/v1/tools/site-audit/recheck');
    expect(cycleJson.data.stages.revenue.recheckWiringStatus).toBe('WIRED_PUBLIC_TOKEN_GATED');

    // Verify persisted in content_assets with full content and WAITING_APPROVAL
    const db = getDb();
    const assetRow = db
      .prepare(`SELECT id, status, content FROM content_assets WHERE id = ?`)
      .get(assetId) as { id: string; status: string; content: string } | undefined;
    expect(assetRow?.id).toBe(assetId);
    expect(assetRow?.status).toBe('WAITING_APPROVAL');
    expect(assetRow?.content).toContain('WhatsApp Preview Fix');

    // Approve asset -> emits copy-ready UTM + ?r= bundle, zero auto-posting
    const approveRes = await app.request(`/api/v1/owner/content/${assetId}/approve`, {
      method: 'POST',
      headers: { ...ownerHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    });
    expect(approveRes.status).toBe(200);
    const approveJson = await approveRes.json();
    expect(approveJson.data.status).toBe('APPROVED');
    expect(approveJson.data.distributionBundle.autoPostPerformed).toBe(false);
    const firstChannelUrl = approveJson.data.distributionBundle.channels[0].whatsappCheckerUrl as string;
    expect(firstChannelUrl).toContain('r=');
    expect(firstChannelUrl).toContain('utm_source=');
    expect(firstChannelUrl).toContain('utm_medium=');
    expect(firstChannelUrl).toContain('utm_campaign=pr150_sitefix_test');

    // Reject path on unknown id returns 404
    const missingReject = await app.request('/api/v1/owner/content/does_not_exist_999/reject', {
      method: 'POST',
      headers: { ...ownerHeader, 'Content-Type': 'application/json' },
      body: JSON.stringify({ reason: 'test' })
    });
    expect(missingReject.status).toBe(404);

    // Visit WhatsApp checker with ?r= + utm_* -> records traffic_sessions
    const visitRes = await app.request('/tools/whatsapp-link-preview-checker?r=rd&utm_source=reddit&utm_medium=organic_community&utm_campaign=pr150_sitefix_test');
    expect(visitRes.status).toBe(200);
    const sessRow = db
      .prepare(`SELECT source, utm_source, utm_medium, utm_campaign FROM traffic_sessions WHERE utm_campaign = 'pr150_sitefix_test' LIMIT 1`)
      .get() as any;
    expect(sessRow?.utm_source).toBe('reddit');
    expect(sessRow?.utm_campaign).toBe('pr150_sitefix_test');

    // Beacon calculator_used + outbound_click -> records canonical analytics_events
    const calcBeacon = await app.request('/api/v1/referrals/beacon', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        stage: 'calculator_used',
        source: 'web_whatsapp_preview',
        r: 'rd',
        utm_source: 'reddit',
        utm_medium: 'organic_community',
        utm_campaign: 'pr150_sitefix_test',
        url: 'https://example.com'
      })
    });
    expect(calcBeacon.status).toBe(200);

    const clickBeacon = await app.request('/api/v1/referrals/beacon', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        stage: 'outbound_click',
        source: 'web_whatsapp_preview',
        r: 'rd',
        utm_source: 'reddit',
        utm_campaign: 'pr150_sitefix_test',
        url: 'https://ai-marketing-organization.onrender.com/tools/site-audit'
      })
    });
    expect(clickBeacon.status).toBe(200);

    const analyticsRows = db
      .prepare(`SELECT event_type, metadata_json FROM analytics_events WHERE event_type IN ('calculator_used', 'outbound_click')`)
      .all() as Array<{ event_type: string; metadata_json: string }>;
    const types = new Set(analyticsRows.map((r) => r.event_type));
    expect(types.has('calculator_used')).toBe(true);
    expect(types.has('outbound_click')).toBe(true);
    expect(analyticsRows.some((r) => r.metadata_json.includes('"r":"rd"'))).toBe(true);

    // /owner/today exposes systemWiringStatus and llmExecutionSummary truthfully
    const todayRes = await app.request('/api/v1/owner/today?fresh=1', { headers: ownerHeader });
    expect(todayRes.status).toBe(200);
    const todayJson = await todayRes.json();
    expect(Array.isArray(todayJson.data.systemWiringStatus)).toBe(true);
    expect(todayJson.data.systemWiringStatus.some((m: any) => m.key === 'modelGateway')).toBe(true);
    expect(todayJson.data.systemWiringStatus.some((m: any) => m.key === 'telegramDistribution')).toBe(true);
    expect(todayJson.data.llmExecutionSummary.executionModeCounts).toBeDefined();
  });

  it('4) Zero API key substrings appear in sanitized errors, persisted durable_events, tasks, or responses', async () => {
    const secrets = [
      process.env.GROQ_API_KEY!,
      process.env.GEMINI_API_KEY!,
      process.env.OPENAI_API_KEY!,
      process.env.XAI_API_KEY!
    ];

    const leakedSample = `Auth failed for ${secrets[0]} / ${secrets[1]} / ${secrets[2]} / ${secrets[3]}`;
    const sanitized = sanitizeLlmError(leakedSample, process.env);
    for (const s of secrets) {
      expect(sanitized).not.toContain(s);
    }

    globalThis.fetch = vi.fn(async () => new Response(leakedSample, { status: 401 })) as any;
    const db = getDb();

    await CoordinatedAgentOrchestrator.getInstance().executeCoordinatedCampaign({
      briefId: 'brief_sec_pr150',
      organizationId: 'org_owner_primary',
      businessId: 'biz_platform_aro',
      title: 'Secret Hygiene Check',
      category: 'SEO Tools',
      targetAudience: 'Founders'
    });

    const eventsDump = JSON.stringify(db.prepare(`SELECT payload_json FROM durable_events`).all());
    const tasksDump = JSON.stringify(db.prepare(`SELECT outputs_json FROM tasks`).all());
    for (const s of secrets) {
      expect(eventsDump).not.toContain(s);
      expect(tasksDump).not.toContain(s);
    }

    const locksRes = await app.request('/api/v1/quota/locks');
    const locksText = await locksRes.text();
    for (const s of secrets) {
      expect(locksText).not.toContain(s);
    }
  });
});
