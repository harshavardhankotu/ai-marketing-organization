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
});
