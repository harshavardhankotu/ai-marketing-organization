import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import { getDb } from '../../src/db/client.js';
import {
  AutomationRegistryEngine,
  WORKFLOW_DEFINITIONS,
  DAILY_MARKET_DEMAND_RESEARCH_BUDGET_MS
} from '../../src/automation/automation-registry-engine.js';
import { YouTubeReviewEnricher } from '../../src/integrations/youtube-review-enricher.js';
import { apiRouter } from '../../src/routes/api.js';

describe('Production Runtime Scheduler & Quota Guard Regression Suite', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    getDb();
    AutomationRegistryEngine.resetInstance();
    YouTubeReviewEnricher.resetInstance();
    process.env.CRON_PING_SECRET = 'cron_ping_default_dev';
  });

  afterEach(() => {
    vi.restoreAllMocks();
    try {
      const db = getDb();
      db.prepare(`DELETE FROM search_queries_log WHERE LOWER(provider) IN ('youtube', 'youtube_api', 'youtube_search')`).run();
      db.prepare(`DELETE FROM durable_events WHERE id = 'youtube_review_engine_latest' OR event_type = 'YOUTUBE_REVIEW_CACHED'`).run();
    } catch {}
    AutomationRegistryEngine.resetInstance();
    YouTubeReviewEnricher.resetInstance();
    for (const k of Object.keys(process.env)) {
      if (!(k in originalEnv)) delete process.env[k];
    }
    Object.assign(process.env, originalEnv);
  });

  it('1. Gives daily_market_demand_research a >= 20,000ms budget and auto-recovers transient WORKFLOW_DEADLINE_EXCEEDED BLOCKED rows after cooldown', async () => {
    const db = getDb();
    const def = WORKFLOW_DEFINITIONS.find((w) => w.id === 'daily_market_demand_research');
    expect(def).toBeDefined();
    expect(def!.executionBudgetMs).toBeGreaterThanOrEqual(20000);
    expect(DAILY_MARKET_DEMAND_RESEARCH_BUDGET_MS).toBeGreaterThanOrEqual(20000);

    const engine = AutomationRegistryEngine.getInstance();
    await engine.ensureInitialized(false, { skipQueueRecovery: true });

    // Seed production-observed failure: BLOCKED with retry_count=3 and WORKFLOW_DEADLINE_EXCEEDED:4062ms
    const recentIso = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    const staleBlockedIso = new Date(Date.now() - 75 * 60 * 1000).toISOString();
    const checkpointPayload = JSON.stringify({ lastSector: 'SECTOR_C_TRAVEL', deadlineExceeded: true });

    // Case A: Still inside 60m cooldown -> must NOT recover prematurely
    db.prepare(`
      UPDATE automation_registry
      SET enabled = 1,
          last_status = 'BLOCKED',
          retry_count = 3,
          last_error = 'WORKFLOW_DEADLINE_EXCEEDED:4062ms',
          owner_action_required = 'CIRCUIT_BREAKER_TRIGGERED: Workflow failed/deferred 3 consecutive times. Last error: WORKFLOW_DEADLINE_EXCEEDED:4062ms',
          last_completed_at = ?,
          updated_at = ?,
          checkpoint_json = ?
      WHERE id = 'daily_market_demand_research'
    `).run(recentIso, recentIso, checkpointPayload);

    const insideCooldown = await engine.recoverStaleAndBlockedWorkflows();
    expect(insideCooldown.blockedDeadlineRecovered).not.toContain('daily_market_demand_research');

    // Case B: Non-deadline BLOCKED workflow (e.g., auth failure) must NOT auto-recover
    db.prepare(`
      UPDATE automation_registry
      SET enabled = 1,
          last_status = 'BLOCKED',
          retry_count = 3,
          last_error = 'INVALID_CREDENTIALS_401',
          owner_action_required = 'API key expired',
          last_completed_at = ?,
          updated_at = ?
      WHERE id = 'seasonal_demand_research'
    `).run(staleBlockedIso, staleBlockedIso);

    // Case C: Past 60m cooldown with WORKFLOW_DEADLINE_EXCEEDED -> auto-recovers cleanly to IDLE/DUE with retry_count = 0
    db.prepare(`
      UPDATE automation_registry
      SET last_completed_at = ?,
          updated_at = ?
      WHERE id = 'daily_market_demand_research'
    `).run(staleBlockedIso, staleBlockedIso);

    const recovered = await engine.recoverStaleAndBlockedWorkflows();
    expect(recovered.blockedDeadlineRecovered).toContain('daily_market_demand_research');
    expect(recovered.blockedDeadlineRecovered).not.toContain('seasonal_demand_research');

    const researchRow = db
      .prepare(`SELECT last_status, retry_count, last_error, owner_action_required, checkpoint_json, next_scheduled_at FROM automation_registry WHERE id = 'daily_market_demand_research'`)
      .get() as any;
    expect(researchRow.last_status).toBe('IDLE');
    expect(Number(researchRow.retry_count)).toBe(0);
    expect(researchRow.last_error).toBeNull();
    expect(researchRow.owner_action_required).toBeNull();
    expect(JSON.parse(researchRow.checkpoint_json)).toEqual(JSON.parse(checkpointPayload));

    // Verify non-deadline blocked workflow remained BLOCKED
    const seasonalRow = db
      .prepare(`SELECT last_status, retry_count FROM automation_registry WHERE id = 'seasonal_demand_research'`)
      .get() as any;
    expect(seasonalRow.last_status).toBe('BLOCKED');
    expect(Number(seasonalRow.retry_count)).toBe(3);
  });

  it('2. Auto-recovers stale RUNNING workflows (>10m) preserving checkpoint_json and resumes them on the next scheduler tick', async () => {
    const db = getDb();
    const engine = AutomationRegistryEngine.getInstance();
    await engine.ensureInitialized(false, { skipQueueRecovery: true });

    // Park all workflows in the future so only our test workflows are evaluated
    const futureIso = new Date(Date.now() + 3 * 60 * 60 * 1000).toISOString();
    db.prepare(`UPDATE automation_registry SET next_scheduled_at = ?, next_retry_at = NULL, last_status = 'COMPLETED'`).run(futureIso);

    // Seed affiliate_offer_reconciliation wedged in RUNNING for 7 hours with an active continuation checkpoint
    const sevenHoursAgo = new Date(Date.now() - 7 * 60 * 60 * 1000).toISOString();
    const preservedCheckpoint = JSON.stringify({
      phase: 'open',
      nextPage: 4,
      campaignsIngested: 840,
      chunkedResumable: true
    });
    db.prepare(`
      UPDATE automation_registry
      SET enabled = 1,
          last_status = 'RUNNING',
          last_started_at = ?,
          updated_at = ?,
          checkpoint_json = ?
      WHERE id = 'affiliate_offer_reconciliation'
    `).run(sevenHoursAgo, sevenHoursAgo, preservedCheckpoint);

    // Seed a fresh RUNNING workflow (2 minutes old) -> must NOT be falsely recovered
    const twoMinutesAgo = new Date(Date.now() - 2 * 60 * 1000).toISOString();
    db.prepare(`
      UPDATE automation_registry
      SET enabled = 1,
          last_status = 'RUNNING',
          last_started_at = ?,
          updated_at = ?
      WHERE id = 'quota_health_checks'
    `).run(twoMinutesAgo, twoMinutesAgo);

    const execSpy = vi.spyOn(engine, 'executeWorkflow').mockImplementation(async (wfId) => {
      const current = db.prepare(`SELECT checkpoint_json FROM automation_registry WHERE id = ?`).get(wfId) as any;
      expect(JSON.parse(current.checkpoint_json)).toEqual(JSON.parse(preservedCheckpoint));
      const nowIso = new Date().toISOString();
      return {
        id: 'aex_resumed_test',
        workflowId: wfId,
        triggerSource: 'CLOUDFLARE_CRON',
        startedAt: nowIso,
        completedAt: nowIso,
        durationMs: 120,
        status: 'COMPLETED',
        itemsProcessed: 10,
        itemsSucceeded: 10,
        itemsFailed: 0,
        checkpoint: JSON.parse(preservedCheckpoint),
        resultSummary: { resumedFromStaleLease: true },
        ownerActionRequired: null,
        errorMessage: null,
        createdAt: nowIso
      };
    });

    const app = new Hono();
    app.route('/api/v1', apiRouter);

    const dispatchRes = await app.request('/api/v1/cron/worker/due-dispatch?budgetMs=25000&maxJobs=2', {
      method: 'POST',
      headers: { 'X-Cron-Secret': 'cron_ping_default_dev' }
    });
    expect(dispatchRes.status).toBe(200);
    const dispatchJson = (await dispatchRes.json()) as any;

    expect(dispatchJson.success).toBe(true);
    expect(dispatchJson.dueWorkflowIds).toContain('affiliate_offer_reconciliation');
    expect(dispatchJson.dueWorkflowIds).not.toContain('quota_health_checks');
    expect(execSpy).toHaveBeenCalledWith(
      'affiliate_offer_reconciliation',
      'CLOUDFLARE_CRON',
      expect.any(Number)
    );

    // Verify stale workflow was transitioned out of RUNNING while preserving checkpoint_json
    const recoveredRow = db
      .prepare(`SELECT last_status, checkpoint_json, last_error FROM automation_registry WHERE id = 'affiliate_offer_reconciliation'`)
      .get() as any;
    expect(recoveredRow.last_status).toBe('PARTIAL');
    expect(recoveredRow.last_error).toBe('STALE_RUNNING_LEASE_RECOVERED');
    expect(JSON.parse(recoveredRow.checkpoint_json)).toEqual(JSON.parse(preservedCheckpoint));

    // Verify fresh RUNNING workflow stayed RUNNING
    const freshRow = db
      .prepare(`SELECT last_status FROM automation_registry WHERE id = 'quota_health_checks'`)
      .get() as any;
    expect(freshRow.last_status).toBe('RUNNING');
  });

  it('3. Enforces strict per-call YouTube dailyCap = 15 across 30 sequential and parallel candidates and stops cleanly with DAILY_CAP_REACHED', async () => {
    const db = getDb();
    db.prepare(`DELETE FROM search_queries_log WHERE LOWER(provider) IN ('youtube', 'youtube_api', 'youtube_search')`).run();
    db.prepare(`DELETE FROM durable_events WHERE id = 'youtube_review_engine_latest' OR event_type = 'YOUTUBE_REVIEW_CACHED'`).run();

    process.env.YOUTUBE_DAILY_SEARCH_CAP = '15';
    process.env.YOUTUBE_API_KEY = 'AIzaSyRealFormatYoutubeCapTestKey1234567';
    process.env.TAVILY_API_KEY = 'tvly-RealFormatTavilyFallbackKey1234567';
    process.env.ALLOW_YT_LOG_IN_TEST = 'true';

    let outboundCalls = 0;
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any) => {
      outboundCalls += 1;
      const url = String(input);
      if (url.includes('googleapis.com/youtube')) {
        // Return empty items so Tavily fallback would also try to fire per target if cap wasn't enforced per-call!
        return new Response(JSON.stringify({ items: [] }), {
          status: 200,
          headers: { 'Content-Type': 'application/json' }
        });
      }
      return new Response(JSON.stringify({ results: [] }), {
        status: 200,
        headers: { 'Content-Type': 'application/json' }
      });
    });

    const enricher = YouTubeReviewEnricher.getInstance();
    const thirtyTargets = Array.from({ length: 30 }, (_, idx) => ({
      id: `yt_cap_target_${idx + 1}`,
      title: `Samsung Galaxy Model ${idx + 1} Honest Review India`,
      brand: 'Samsung',
      sectorSlug: 'electronics'
    }));

    // Test A: Sequential batch enrichment with 30 uncached targets
    const batchRes = await enricher.enrichSectorHubsAndTopComparisons({
      maxLiveSearches: 30,
      targets: thirtyTargets
    });

    expect(outboundCalls).toBeLessThanOrEqual(15);
    expect(outboundCalls).toBe(15);
    expect(fetchSpy).toHaveBeenCalledTimes(15);
    expect(batchRes.stoppedByQuotaCap).toBe(true);

    const telemetryAfterBatch = await enricher.getExecutionTelemetry();
    expect(telemetryAfterBatch.dailyCap).toBe(15);
    expect(telemetryAfterBatch.liveSearchesToday).toBe(15);
    expect(telemetryAfterBatch.executionStatus).toBe('DAILY_CAP_REACHED');

    // Test B: Concurrent Promise.all burst of 30 fresh items after cap is reached -> 0 additional live calls
    await Promise.all(
      Array.from({ length: 30 }, (_, idx) =>
        enricher.resolveReviewsForDeal({
          id: `yt_burst_after_cap_${idx + 1}`,
          title: `Sony WH1000XM${idx + 1} Headphones Review India`,
          brand: 'Sony'
        })
      )
    );
    expect(outboundCalls).toBe(15);
    expect(fetchSpy).toHaveBeenCalledTimes(15);

    // Test C: Fresh instance with 30 concurrent Promise.all items from 0 usage -> STILL <= 15 total live calls!
    db.prepare(`DELETE FROM search_queries_log WHERE LOWER(provider) IN ('youtube', 'youtube_api', 'youtube_search')`).run();
    db.prepare(`DELETE FROM durable_events WHERE id = 'youtube_review_engine_latest' OR event_type = 'YOUTUBE_REVIEW_CACHED'`).run();
    YouTubeReviewEnricher.resetInstance();
    const freshEnricher = YouTubeReviewEnricher.getInstance();
    outboundCalls = 0;
    fetchSpy.mockClear();

    await Promise.all(
      Array.from({ length: 30 }, (_, idx) =>
        freshEnricher.resolveReviewsForDeal({
          id: `yt_parallel_burst_${idx + 1}`,
          title: `OnePlus Nord Series ${idx + 1} Review India`,
          brand: 'OnePlus'
        })
      )
    );

    expect(outboundCalls).toBeLessThanOrEqual(15);
    expect(outboundCalls).toBe(15);
    expect(fetchSpy).toHaveBeenCalledTimes(15);

    const telemetryAfterBurst = await freshEnricher.getExecutionTelemetry();
    expect(telemetryAfterBurst.liveSearchesToday).toBe(15);
    expect(telemetryAfterBurst.executionStatus).toBe('DAILY_CAP_REACHED');
  });
});
