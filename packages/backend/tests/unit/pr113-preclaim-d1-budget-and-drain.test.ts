import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_PATH = ':memory:';
});

import { Hono } from 'hono';
import { getDb, closeDb } from '../../src/db/client.js';
import { D1Client } from '../../src/db/d1-client.js';
import { apiRouter, resetLastCronDrainSummaryForTesting } from '../../src/routes/api.js';
import { AutomationRegistryEngine } from '../../src/automation/automation-registry-engine.js';
import { DurableJobQueue } from '../../src/automation/durable-job-queue.js';

describe('PR #113 — Bounded Pre-Claim Maintenance & D1 Budget Protection', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    closeDb();
    getDb();
    AutomationRegistryEngine.resetInstance();
    DurableJobQueue.resetInstance();
    resetLastCronDrainSummaryForTesting();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it('a) Skips heavy getQueueStats & all-workflow reschedule during pre-claim recovery so due allowlisted jobs claim and complete', async () => {
    const db = getDb();
    const queue = DurableJobQueue.getInstance();
    const statsSpy = vi.spyOn(queue, 'getQueueStats');

    // Seed a due allowlisted job before cold-start drain
    db.prepare(
      `INSERT INTO automation_jobs (id, workflow_id, business_id, organization_id, idempotency_key, status, priority, payload_json, checkpoint_json, attempts, max_attempts, available_at, result_json, created_at, updated_at)
       VALUES ('job_pr113_allow', 'quota_health_checks', 'biz_platform_aro', 'org_owner_primary', 'pr113_allow_key', 'QUEUED', 0, '{}', '{}', 0, 3, datetime('now', '-5 minutes'), '{}', datetime('now'), datetime('now'))`
    ).run();

    const app = new Hono();
    app.route('/api/v1', apiRouter);

    const res = await app.request('/api/v1/cron/worker/claim-and-run?budgetMs=15000&maxJobs=1', {
      method: 'POST',
      headers: { 'X-Cron-Secret': 'cron_ping_default_dev' }
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;

    expect(statsSpy).not.toHaveBeenCalled();
    expect(json.preclaimBudgetExhausted).toBe(false);
    expect(json.claimed).toBe(true);
    expect(json.claimedWorkflowIds).toContain('quota_health_checks');
    expect(json.completedWorkflowIds).toContain('quota_health_checks');

    const row = db.prepare(`SELECT status FROM automation_jobs WHERE id = 'job_pr113_allow'`).get() as any;
    expect(['COMPLETED', 'COMPLETED_NO_FINDINGS', 'COMPLETED_WITH_FINDINGS', 'NO_ACTION_DUE']).toContain(row.status);
  });

  it('b) Reports preclaimBudgetExhausted: true and queueCountAfter: null when pre-claim D1 cycle budget is exceeded', async () => {
    const queue = DurableJobQueue.getInstance();
    const claimSpy = vi.spyOn(queue, 'claimDueJob');
    vi.spyOn(queue, 'recoverStaleAndBlockedJobs').mockRejectedValueOnce(new Error('D1_BACKGROUND_BUDGET_EXCEEDED: 2500'));
    vi.spyOn(D1Client.getInstance(), 'isCycleBudgetExceeded').mockReturnValue(true);

    const app = new Hono();
    app.route('/api/v1', apiRouter);

    const res = await app.request('/api/v1/cron/worker/claim-and-run?budgetMs=15000&maxJobs=5', {
      method: 'POST',
      headers: { 'X-Cron-Secret': 'cron_ping_default_dev' }
    });
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;

    expect(json.preclaimBudgetExhausted).toBe(true);
    expect(json.budgetStopped).toBe(true);
    expect(json.budgetStopReason).toBe('D1_ROW_BUDGET');
    expect(json.queueCountAfter).toBeNull();
    expect(json.claimedWorkflowIds).toEqual([]);
    expect(claimSpy).not.toHaveBeenCalled();
  });

  it('c) Complete-registry cold start: ordinary ensureInitialized() runs recovery once, skipQueueRecovery skips it, and missing ID is re-seeded even if count matches', async () => {
    const db = getDb();
    // Pre-seed complete registry via a first instance, then reset singleton to simulate cold start
    await AutomationRegistryEngine.getInstance().ensureInitialized(false, { skipQueueRecovery: true });
    AutomationRegistryEngine.resetInstance();

    const queue = DurableJobQueue.getInstance();
    const recoverSpy = vi.spyOn(queue, 'recoverStaleAndBlockedJobs');

    // 1. Cold start with skipQueueRecovery: true skips recovery
    await AutomationRegistryEngine.getInstance().ensureInitialized(false, { skipQueueRecovery: true });
    expect(recoverSpy).not.toHaveBeenCalled();

    // 2. Cold start with ordinary ensureInitialized() on complete registry runs recovery once
    AutomationRegistryEngine.resetInstance();
    await AutomationRegistryEngine.getInstance().ensureInitialized();
    expect(recoverSpy).toHaveBeenCalledTimes(1);

    // 3. Delete one expected workflow and insert a dummy row so COUNT(*) still >= WORKFLOW_DEFINITIONS.length
    db.prepare(`DELETE FROM automation_registry WHERE id = 'quota_health_checks'`).run();
    db.prepare(
      `INSERT INTO automation_registry (id, name, description, category, enabled, trigger_type, cadence_minutes, timezone, next_scheduled_at, last_status, execution_budget_ms, quota_service_caps_json, dedup_policy, checkpoint_json, retry_count, max_retries, last_result_summary_json, created_at, updated_at)
       VALUES ('dummy_extra_wf', 'Dummy', 'Dummy', 'OPS', 0, 'CRON', 60, 'UTC', datetime('now'), 'IDLE', 5000, '{}', 'NONE', '{}', 0, 3, '{}', datetime('now'), datetime('now'))`
    ).run();

    AutomationRegistryEngine.resetInstance();
    await AutomationRegistryEngine.getInstance().ensureInitialized(false, { skipQueueRecovery: true });
    const restored = db.prepare(`SELECT id FROM automation_registry WHERE id = 'quota_health_checks'`).get() as any;
    expect(restored?.id).toBe('quota_health_checks');
  });

  it('d) Warm fast path detects missing expected ID despite equal row count, and cold start repairs outdated V5.6 cadence on complete registry', async () => {
    const db = getDb();
    const engine = AutomationRegistryEngine.getInstance();
    await engine.ensureInitialized(false, { skipQueueRecovery: true });

    // 1. Delete quota_health_checks and insert a dummy row to keep total COUNT(*) equal
    db.prepare(`DELETE FROM automation_registry WHERE id = 'quota_health_checks'`).run();
    db.prepare(
      `INSERT INTO automation_registry (id, name, description, category, enabled, trigger_type, cadence_minutes, timezone, next_scheduled_at, last_status, execution_budget_ms, quota_service_caps_json, dedup_policy, checkpoint_json, retry_count, max_retries, last_result_summary_json, created_at, updated_at)
       VALUES ('dummy_warm_extra', 'Dummy', 'Dummy', 'OPS', 0, 'CRON', 60, 'UTC', datetime('now'), 'IDLE', 5000, '{}', 'NONE', '{}', 0, 3, '{}', datetime('now'), datetime('now'))`
    ).run();

    // Call ensureInitialized() again on the SAME warm instance
    await engine.ensureInitialized(false, { skipQueueRecovery: true });
    const restoredWarm = db.prepare(`SELECT id FROM automation_registry WHERE id = 'quota_health_checks'`).get() as any;
    expect(restoredWarm?.id).toBe('quota_health_checks');

    // 2. On a complete pre-seeded registry with outdated cadence (1440), cold-start ensureInitialized() repairs cadence to 60
    db.prepare(`DELETE FROM automation_registry WHERE id = 'dummy_warm_extra'`).run();
    db.prepare(`UPDATE automation_registry SET cadence_minutes = 1440 WHERE id = 'daily_market_demand_research'`).run();
    AutomationRegistryEngine.resetInstance();
    await AutomationRegistryEngine.getInstance().ensureInitialized(false, { skipQueueRecovery: true });
    const dailyRow = db.prepare(`SELECT cadence_minutes FROM automation_registry WHERE id = 'daily_market_demand_research'`).get() as any;
    expect(dailyRow?.cadence_minutes).toBe(60);
  });
});
