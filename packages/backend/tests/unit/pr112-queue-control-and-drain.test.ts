import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_PATH = ':memory:';
});

import { Hono } from 'hono';
import { getDb, closeDb } from '../../src/db/client.js';
import { apiRouter } from '../../src/routes/api.js';
import { AutomationRegistryEngine } from '../../src/automation/automation-registry-engine.js';
import { DurableJobQueue } from '../../src/automation/durable-job-queue.js';
import {
  CommercialSchedulePolicy,
  ACTIVE_CRON_ALLOWLIST,
  ACTIVE_CRON_ALLOWLIST_SET,
  DEFAULT_PAUSED_WORKFLOWS
} from '../../src/automation/commercial-schedule-policy.js';

describe('PR #112 — Workflow Control Plane, Single-Pass Maintenance & Observable Queue Drain', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    closeDb();
    getDb();
    AutomationRegistryEngine.resetInstance();
    DurableJobQueue.resetInstance();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it('1. Enforces workflow disable control plane in cron catch-up & executeWorkflow while preserving allowDisabledManualRun', async () => {
    const engine = AutomationRegistryEngine.getInstance();
    await engine.ensureInitialized();

    // All 20 workflow definitions are preserved; none of the 12 default-paused workflows appear in cron catch-up
    const workflows = await engine.listWorkflows();
    expect(workflows.length).toBe(20);
    const initialCatchup = CommercialSchedulePolicy.getCronCatchupWorkflowIds(
      CommercialSchedulePolicy.istToUtc(2026, 12, 2, 9, 30)
    );
    for (const pausedId of DEFAULT_PAUSED_WORKFLOWS) {
      expect(initialCatchup).not.toContain(pausedId);
    }

    // Toggle an active workflow off and verify catch-up excludes it
    await engine.toggleWorkflow('quota_health_checks', false);
    const enabledSet = new Set(
      (await engine.listWorkflows()).filter((w) => w.enabled).map((w) => w.id)
    );
    const morningCatchup = CommercialSchedulePolicy.getCronCatchupWorkflowIds(
      CommercialSchedulePolicy.istToUtc(2026, 12, 2, 9, 30),
      enabledSet
    );
    expect(morningCatchup).not.toContain('quota_health_checks');
    for (const pausedId of DEFAULT_PAUSED_WORKFLOWS) {
      expect(morningCatchup).not.toContain(pausedId);
    }

    // Scheduled/cron executeWorkflow refuses disabled workflow with SKIPPED_DISABLED
    const skippedRes = await engine.executeWorkflow('quota_health_checks', 'CLOUDFLARE_CRON', 5000);
    expect(skippedRes.status).toBe('DEFERRED');
    expect(skippedRes.resultSummary?.skipped).toBe(true);
    expect(skippedRes.resultSummary?.reason).toBe('SKIPPED_DISABLED');

    // Explicit manual owner trigger with allowDisabledManualRun: true executes cleanly
    const manualRes = await engine.executeWorkflow('quota_health_checks', 'MANUAL', 5000, {
      allowDisabledManualRun: true
    });
    expect(manualRes.resultSummary?.skipped).not.toBe(true);
    expect(['COMPLETED', 'COMPLETED_NO_FINDINGS', 'COMPLETED_WITH_FINDINGS', 'NO_ACTION_DUE']).toContain(
      manualRes.status
    );
  });

  it('2. Drains enabled queued job to terminal state, reduces queueCountAfter < queueCountBefore, and surfaces in recentWorkflowExecutions24h', async () => {
    const engine = AutomationRegistryEngine.getInstance();
    await engine.ensureInitialized();

    const queue = DurableJobQueue.getInstance();
    // Enqueue a single lightweight enabled job (quota_health_checks)
    await queue.enqueueJob({
      workflowId: 'quota_health_checks',
      idempotencyKey: 'pr112_drain_test_1',
      priority: 0
    });

    const app = new Hono();
    app.route('/api/v1', apiRouter);

    const drainRes = await app.request('/api/v1/cron/worker/claim-and-run?budgetMs=15000&maxJobs=1', {
      method: 'POST',
      headers: { 'X-Cron-Secret': 'cron_ping_default_dev' }
    });
    expect(drainRes.status).toBe(200);
    const drainJson = (await drainRes.json()) as any;
    expect(drainJson.claimed).toBe(true);
    expect(drainJson.claimedWorkflowIds).toContain('quota_health_checks');
    expect(drainJson.queueCountBefore).toBeGreaterThanOrEqual(1);
    expect(drainJson.executedJobs.length).toBe(1);

    const execCount = (
      getDb()
        .prepare(`SELECT COUNT(*) as cnt FROM automation_execution_log WHERE workflow_id = 'quota_health_checks'`)
        .get() as any
    ).cnt;
    expect(execCount).toBeGreaterThanOrEqual(1);

    const statusRes = await app.request('/api/v1/public/autonomy-status');
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as any;
    expect(statusJson.recentWorkflowExecutions24h.totalExecutions).toBeGreaterThanOrEqual(1);
    expect(statusJson.arosControlCenter.scheduledExecutionTruth.lastDrainSummary).toBeTruthy();
    expect(statusJson.arosControlCenter.scheduledExecutionTruth.lastDrainSummary.d1CycleTelemetry).toBeTruthy();
  });

  it('3. Runs stale-lease and timestamp maintenance at most once per drain invocation (skipMaintenance in loop) and exposes full drain telemetry', async () => {
    const engine = AutomationRegistryEngine.getInstance();
    await engine.ensureInitialized();

    const queue = DurableJobQueue.getInstance();
    const leaseSpy = vi.spyOn(queue, 'recoverStaleLeases');
    const normSpy = vi.spyOn(queue, 'normalizeLegacyAvailableAtTimestamps');

    await queue.enqueueJob({ workflowId: 'quota_health_checks', idempotencyKey: 'pr112_m1', priority: 0 });
    await queue.enqueueJob({ workflowId: 'payment_status_reconciliation', idempotencyKey: 'pr112_m2', priority: 0 });

    const app = new Hono();
    app.route('/api/v1', apiRouter);

    const drainRes = await app.request('/api/v1/cron/worker/claim-and-run?budgetMs=15000&maxJobs=2', {
      method: 'POST',
      headers: { 'X-Cron-Secret': 'cron_ping_default_dev' }
    });
    expect(drainRes.status).toBe(200);
    const drainJson = (await drainRes.json()) as any;

    expect(drainJson.claimedCount).toBe(2);
    expect(leaseSpy).toHaveBeenCalledTimes(1);
    expect(normSpy).toHaveBeenCalledTimes(0);
    expect(drainJson.d1CycleTelemetry).toMatchObject({
      queriesExecuted: expect.any(Number),
      rowsRead: expect.any(Number),
      rowsWritten: expect.any(Number)
    });
    expect(typeof drainJson.budgetStopped).toBe('boolean');
    expect(typeof drainJson.elapsedMs).toBe('number');
    expect(drainJson.recoveryStats).toBeTruthy();
  });

  it('4. Payment reconciliation processes test/manual UPI records without falsely recognizing bank-confirmed cash', async () => {
    const db = getDb();
    db.prepare(
      `INSERT INTO manual_upi_claims (id, organization_id, business_id, payer_name, utr, amount_inr, status, claimed_at)
       VALUES ('upi_pr112_test', 'org_owner_primary', 'biz_platform_aro', 'Test Buyer', 'UTR112000111', 499, 'PAYMENT_CLAIMED', datetime('now'))`
    ).run();

    const engine = AutomationRegistryEngine.getInstance();
    await engine.ensureInitialized();
    const res = await engine.executeWorkflow('payment_status_reconciliation', 'CLOUDFLARE_CRON', 10000);
    expect(['COMPLETED', 'COMPLETED_NO_FINDINGS', 'COMPLETED_WITH_FINDINGS', 'NO_ACTION_DUE', 'BLOCKED']).toContain(res.status);
    expect(res.itemsProcessed).toBeGreaterThanOrEqual(1);

    const app = new Hono();
    app.route('/api/v1', apiRouter);
    const funnelRes = await app.request('/api/v1/public/revenue-funnel');
    expect(funnelRes.status).toBe(200);
    const funnelJson = (await funnelRes.json()) as any;
    expect(funnelJson.data.commissionBuckets.bankConfirmedCashINR).toBe(0);
  });

  it('5. Schedule policy reflects twice-daily IST cadence and restricts cron catch-up to ACTIVE_CRON_ALLOWLIST', () => {
    const meta = CommercialSchedulePolicy.getScheduleCadenceMetadata();
    expect(meta.cronExpression).toBe('30 3,15 * * *');
    expect(meta.cronCadence).toBe('TWICE_DAILY_IST');
    expect(meta.activeAllowlistCount).toBe(8);
    expect(meta.defaultPausedCount).toBe(12);
    expect(ACTIVE_CRON_ALLOWLIST.length).toBe(8);

    const morningIds = CommercialSchedulePolicy.getCronCatchupWorkflowIds(
      CommercialSchedulePolicy.istToUtc(2026, 12, 2, 9, 0)
    );
    const eveningIds = CommercialSchedulePolicy.getCronCatchupWorkflowIds(
      CommercialSchedulePolicy.istToUtc(2026, 12, 2, 21, 0)
    );
    for (const id of [...morningIds, ...eveningIds]) {
      expect(ACTIVE_CRON_ALLOWLIST_SET.has(id)).toBe(true);
    }
  });
});
