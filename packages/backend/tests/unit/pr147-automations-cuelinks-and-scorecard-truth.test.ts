import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { closeDb, getDb } from '../../src/db/client.js';
import { D1Client } from '../../src/db/d1-client.js';
import { app } from '../../src/index.js';
import { AutomationRegistryEngine } from '../../src/automation/automation-registry-engine.js';
import { CuelinksSyncManager } from '../../src/commission/cuelinks-sync-manager.js';
import { CuelinksV3Client } from '../../src/commission/cuelinks-v3-client.js';
import { FreeMultiLlmRouter, LLM_ROUTER_QUOTA_STATE_ID } from '../../src/ai/openai-compatible-provider.js';
import { GeminiProvider } from '../../src/ai/gemini-provider.js';
import { AutonomousDealDiscoveryEngine } from '../../src/commission/autonomous-deal-discovery-engine.js';
import { clearCampaignComparisonCache } from '../../src/commission/campaign-comparison-page.js';
import { resetPublicApiCachesForTesting, resetRevenueFunnelCacheForTesting } from '../../src/routes/api.js';

describe('PR #147 — Automations, Cuelinks Window & Scorecard Truth', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    vi.restoreAllMocks();
    process.env = { ...originalEnv };
    process.env.DATABASE_PATH = ':memory:';
    delete process.env.CLOUDFLARE_D1_DATABASE_ID;
    delete process.env.CLOUDFLARE_API_TOKEN;
    delete process.env.CLOUDFLARE_ACCOUNT_ID;
    delete process.env.TAVILY_API_KEY;
    delete process.env.GEMINI_API_KEY;
    delete process.env.GROQ_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    delete process.env.OPENAI_API_KEY;
    delete process.env.OPENAI_ALLOW_LIVE;

    closeDb();
    getDb();
    D1Client.resetInstance();
    AutomationRegistryEngine.resetInstance();
    AutonomousDealDiscoveryEngine.resetInstance();
    CuelinksSyncManager.resetInstance();
    GeminiProvider.resetHealthForTesting();
    FreeMultiLlmRouter.resetForTesting();
    clearCampaignComparisonCache();
    resetPublicApiCachesForTesting();
    resetRevenueFunnelCacheForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeDb();
    process.env = { ...originalEnv };
    GeminiProvider.resetHealthForTesting();
    FreeMultiLlmRouter.resetForTesting();
  });

  it('a) Disaggregates all traffic & click classes cleanly without inflating verifiedHumanVisits7d or humanClicks', async () => {
    const db = getDb();
    const nowIso = new Date().toISOString();
    const ownerSecret = ['unit_owner_scorecard', 'fixture', '147'].join('_');
    process.env.OWNER_API_KEY = ownerSecret;

    // Seed active card campaign so /c/hdfc-swiggy-calculator resolves HTTP 200
    db.prepare(`
      INSERT INTO cuelinks_campaigns (
        campaign_id, name, merchant_domain, category, payout_model, payout_rate, cookie_days, status, created_at, updated_at
      ) VALUES ('5507', 'HDFC Swiggy Credit Card', 'hdfcbank.com', 'Finance', 'CPL', '1829.25', 30, 'ACTIVE', ?, ?)
    `).run(nowIso, nowIso);
    db.prepare(`
      INSERT INTO cuelinks_campaigns (
        campaign_id, name, merchant_domain, category, payout_model, payout_rate, cookie_days, status, created_at, updated_at
      ) VALUES ('4615', 'Axis Credit Card', 'axisbank.com', 'Finance', 'CPL', '1890', 30, 'ACTIVE', ?, ?)
    `).run(nowIso, nowIso);

    // 1) Visit events: only explicit 'human' / 'verified_human' should count as verified human visits
    const insEvt = db.prepare(`
      INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
      VALUES (?, ?, 'org_owner_primary', ?, datetime('now'))
    `);
    insEvt.run('pfv_human_1', 'PAGE_FUNNEL_VISIT', JSON.stringify({ pagePath: '/c/hdfc-swiggy-calculator', trafficClass: 'verified_human', utmSource: 'reddit' }));
    insEvt.run('pfv_browser_1', 'PAGE_FUNNEL_VISIT', JSON.stringify({ pagePath: '/c/hdfc-swiggy-calculator', trafficClass: 'browser_candidate', utmSource: 'reddit' }));
    insEvt.run('pfv_unclassified_1', 'PAGE_FUNNEL_VISIT', JSON.stringify({ pagePath: '/c/hdfc-swiggy-calculator' }));
    insEvt.run('pfv_unclassified_2', 'PAGE_FUNNEL_VISIT', JSON.stringify({ pagePath: '/c/hdfc-swiggy-calculator' }));

    // CAMPAIGN_OUTBOUND_CLICK redirect telemetry must NEVER inflate humanClicks
    insEvt.run('coc_1', 'CAMPAIGN_OUTBOUND_CLICK', JSON.stringify({ campaignId: '5507' }));
    insEvt.run('coc_2', 'CAMPAIGN_OUTBOUND_CLICK', JSON.stringify({ campaignId: '5507' }));
    insEvt.run('coc_3', 'CAMPAIGN_OUTBOUND_CLICK', JSON.stringify({ campaignId: '4615' }));

    // Real GET to /c/hdfc-swiggy-calculator with browser UA (no human interaction proof) -> stored as browser_candidate
    const pageRes = await app.request('/c/hdfc-swiggy-calculator', {
      headers: { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36' }
    });
    expect(pageRes.status).toBe(200);
    await new Promise((r) => setTimeout(r, 40));

    // 2) referral_click_events across ALL classes (+ duplicate click_id & direct_beacon test)
    const insClick = db.prepare(`
      INSERT INTO referral_click_events (
        id, referral_id, click_id, organization_id, offer_id, partner_id, placement, source, medium, device_class, destination_url, created_at
      ) VALUES (?, ?, ?, 'org_owner_primary', 'off_1', 'prt_1', ?, ?, ?, ?, 'https://example.in/offer', datetime('now'))
    `);
    insClick.run('rc_h1a', 'ref_1', 'clk_human_1', 'cta', 'c_calc', 'organic', 'human');
    insClick.run('rc_h1b', 'ref_1', 'clk_human_1', 'cta', 'c_calc', 'organic', 'human'); // duplicate click_id -> counts once
    insClick.run('rc_h2', 'ref_2', 'clk_human_2', 'cta', 'c_calc', 'organic', 'verified_human');
    insClick.run('rc_beacon', 'ref_3', 'clk_beacon_1', 'direct_beacon', 'direct_beacon', 'beacon', 'human'); // direct_beacon excluded
    insClick.run('rc_bc1', 'ref_4', 'clk_bc_1', 'cta', 'web', 'organic', 'browser_candidate');
    insClick.run('rc_bc2', 'ref_5', 'clk_bc_2', 'cta', 'web', 'organic', 'browser_candidate');
    insClick.run('rc_sb1', 'ref_6', 'clk_sb_1', 'cta', 'web', 'organic', 'suspected_bot');
    insClick.run('rc_kb1', 'ref_7', 'clk_kb_1', 'cta', 'web', 'organic', 'known_bot');
    insClick.run('rc_t1', 'ref_8', 'clk_test_1', 'test', 'test', 'test', 'test');
    insClick.run('rc_d1', 'ref_9', 'clk_diag_1', 'diagnostic', 'diagnostic', 'diagnostic', 'diagnostic');
    insClick.run('rc_i1', 'ref_10', 'clk_int_1', 'cta', 'web', 'organic', 'internal');
    insClick.run('rc_u1', 'ref_11', 'clk_unk_1', 'cta', 'web', 'organic', null);

    const todayRes = await app.request('/api/v1/owner/today', {
      headers: { Authorization: `Bearer ${ownerSecret}` }
    });
    expect(todayRes.status).toBe(200);
    const body = (await todayRes.json()) as any;
    const sb = body.data.last7DaysScoreboard;
    const scUsed = body.data.operatingScorecard.used;

    // Strictly verified humans only
    expect(sb.visits).toBe(1);
    expect(scUsed.verifiedHumanVisits7d).toBe(1);
    expect(sb.browserCandidateVisits).toBeGreaterThanOrEqual(2);
    expect(sb.unclassifiedVisits).toBe(2);

    expect(sb.humanClicks).toBe(2);
    expect(scUsed.verifiedHumanClicks7d).toBe(2);
    expect(sb.campaignRedirectEvents).toBe(3);
    expect(sb.clickClassificationBreakdown).toEqual({
      verified_human: 2,
      browser_candidate: 2,
      suspected_bot: 1,
      known_bot: 1,
      test: 1,
      diagnostic: 2, // rc_d1 + direct_beacon rc_beacon
      internal: 1,
      unclassified: 1
    });
  });

  it('b) daily_market_demand_research finishes cleanly without invoking RETIRED_OR_DISABLED Google CSE or stale leases', async () => {
    const db = getDb();
    const nowIso = new Date().toISOString();
    db.prepare(`
      INSERT INTO cuelinks_campaigns (
        campaign_id, name, merchant_domain, category, payout_model, payout_rate, cookie_days, status, created_at, updated_at
      ) VALUES ('4164', 'Vijay Sales', 'vijaysales.com', 'Electronics', 'CPS', '4.31%', 30, 'ACTIVE', ?, ?)
    `).run(nowIso, nowIso);

    const engine = AutomationRegistryEngine.getInstance();
    const exec = await engine.executeWorkflow('daily_market_demand_research', { triggeredBy: 'CLOUDFLARE_CRON' });

    expect(['COMPLETED', 'COMPLETED_NO_FINDINGS', 'PARTIAL']).toContain(exec.status);
    expect(exec.errorMessage).toBeNull();
    expect(JSON.stringify(exec.resultSummary || {})).not.toContain('RETIRED_OR_DISABLED');
  });

  it('c) Unifies Cuelinks click/sync window (SINCE_2026_10_01) and preserves prior providerClicks on transient perf failure', async () => {
    process.env.CUELINKS_API_KEY = ['unit_cuelinks', 'fixture', 'key_147'].join('_');
    process.env.CUELINKS_CHANNEL_ID = '331585';

    const mockClient = new CuelinksV3Client({ apiKey: process.env.CUELINKS_API_KEY, channelId: '331585' });
    vi.spyOn(CuelinksV3Client, 'getInstance').mockReturnValue(mockClient);
    vi.spyOn(mockClient, 'ping').mockResolvedValue({
      connected: true,
      publisherId: '331585',
      email: 'owner@test.in',
      scopes: ['read:channels', 'read:transactions', 'read:reports']
    } as any);
    vi.spyOn(mockClient, 'getChannels').mockResolvedValue([
      { id: 331585, status: 'approved', name: 'Main', url: 'https://ai-marketing-organization.onrender.com' }
    ] as any);
    vi.spyOn(mockClient, 'getTransactions').mockResolvedValue({ transactions: [], total: 0 } as any);
    vi.spyOn(mockClient, 'getPerformanceReport').mockResolvedValueOnce({
      data: [{ campaign_id: 5507, clicks: 224, transactions: 2, commission: 0, sub_id: 'compare_hdfc-swiggy-calculator' }],
      totals: { clicks: 224, transactions: 2, commission: 0 }
    });

    const mgr = CuelinksSyncManager.getInstance(mockClient);
    await mgr.syncCuelinks('org_owner_primary', 'biz_platform_aro', { reconciliationOnly: true, skipOfferFetch: true });

    const db = getDb();
    const saved1 = JSON.parse(
      (db.prepare(`SELECT payload_json FROM durable_events WHERE id = 'cuelinks_reconciliation_summary_latest'`).get() as any).payload_json
    );
    expect(saved1.providerClicks).toBe(224);
    expect(saved1.dateWindow.startDate).toBe('2026-10-01');
    expect(saved1.dateWindow.scope).toBe('SINCE_2026_10_01');

    // Simulate transient error on next perf report call -> must preserve 224 instead of wiping to 0
    vi.spyOn(mockClient, 'getPerformanceReport').mockRejectedValue(new Error('CUELINKS_TIMEOUT'));
    await mgr.syncCuelinks('org_owner_primary', 'biz_platform_aro', { reconciliationOnly: true, skipOfferFetch: true });

    const saved2 = JSON.parse(
      (db.prepare(`SELECT payload_json FROM durable_events WHERE id = 'cuelinks_reconciliation_summary_latest'`).get() as any).payload_json
    );
    expect(saved2.providerClicks).toBe(224);
    expect(saved2.reportFetchStatus).toBe('STALE_PRESERVED');

    // Also verify /api/v1/public/revenue-funnel uses unified SINCE_2026_10_01 window and falls back cleanly
    const funnelRes = await app.request('/api/v1/public/revenue-funnel?fresh=true');
    expect(funnelRes.status).toBe(200);
    const funnelBody: any = await funnelRes.json();
    expect(funnelBody.data?.provider?.reportScope?.dateWindow?.startDate).toBe('2026-10-01');
    expect(funnelBody.data?.provider?.reportScope?.dateWindow?.scope).toBe('SINCE_2026_10_01');
    expect(funnelBody.data?.provider?.reportedClicks).toBe(224);
  });

  it('d) Enforces auth on POST /api/v1/owner/llm/test-verdict, persists BUYER_VERDICT_CACHED + LLM_ROUTER_QUOTA_STATE, and fixes SiteFix pitch accuracy', async () => {
    const ownerSecret = ['unit_owner_llm_test', 'fixture', '147'].join('_');
    const groqKey = ['unit_groq', 'fixture', '147_live'].join('_');
    process.env.OWNER_API_KEY = ownerSecret;
    process.env.GROQ_API_KEY = groqKey;

    const unauth = await app.request('/api/v1/owner/llm/test-verdict', { method: 'POST' });
    expect(unauth.status).toBe(401);

    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init: any) => {
        if (String(url).includes('api.groq.com')) {
          const parsedBody = JSON.parse(String(init?.body || '{}'));
          expect(parsedBody.model).toBe('openai/gpt-oss-120b');
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      buyIf: 'Best for urban Swiggy & dining spenders clearing ₹5,000+ monthly eligible card spend.',
                      skipIf: 'Skip if your annual online spend stays below fee-waiver breakeven levels.'
                    })
                  }
                }
              ],
              usage: { prompt_tokens: 35, completion_tokens: 24, total_tokens: 59 }
            }),
            { status: 200 }
          );
        }
        throw new Error(`Unexpected URL: ${url}`);
      })
    );

    const res = await app.request('/api/v1/owner/llm/test-verdict', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${ownerSecret}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ slug: 'hdfc-swiggy-calculator' })
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(json.success).toBe(true);
    expect(json.data.verdict.source).toBe('GROQ_FREE');
    expect(json.data.verdict.model).toBe('openai/gpt-oss-120b');
    expect(json.data.providerStatuses.providers.GROQ_FREE.usedToday).toBeGreaterThanOrEqual(1);

    await new Promise((r) => setTimeout(r, 30));
    const db = getDb();
    const verdictRow = db.prepare(`SELECT payload_json FROM durable_events WHERE id = 'bv_hdfc-swiggy-calculator'`).get() as any;
    expect(verdictRow?.payload_json).toContain('GROQ_FREE');

    const quotaRow = db.prepare(`SELECT payload_json FROM durable_events WHERE id = ?`).get(LLM_ROUTER_QUOTA_STATE_ID) as any;
    expect(quotaRow?.payload_json).toBeDefined();
    expect(JSON.parse(quotaRow.payload_json).providers.GROQ_FREE.usedToday).toBeGreaterThanOrEqual(1);

    // SiteFix pitch must never imply the prospect website was already scanned
    const kitRes = await app.request('/api/v1/owner/acquisition-kit', {
      headers: { Authorization: `Bearer ${ownerSecret}` }
    });
    expect(kitRes.status).toBe(200);
    const kitJson = (await kitRes.json()) as any;
    expect(kitJson.data.sitefixOutreachPitch.pitchText).not.toMatch(/I noticed the preview/i);
    expect(kitJson.data.sitefixOutreachPitch.pitchText).toContain('/tools/site-audit?r=s');
  });
});
