import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_PATH = ':memory:';
});

import { Hono } from 'hono';
import { getDb, closeDb } from '../../src/db/client.js';
import { apiRouter, resetLastCronDrainSummaryForTesting, countQueuedJobs } from '../../src/routes/api.js';
import { AutomationRegistryEngine } from '../../src/automation/automation-registry-engine.js';
import { DurableJobQueue } from '../../src/automation/durable-job-queue.js';
import {
  CommercialSchedulePolicy,
  ACTIVE_CRON_ALLOWLIST,
  ACTIVE_CRON_ALLOWLIST_SET,
  CRON_EXCLUDED_WORKFLOWS
} from '../../src/automation/commercial-schedule-policy.js';

describe('PR #112 — Workflow Control Plane, Single-Pass Maintenance & Observable Queue Drain', () => {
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

  it('1. Fail-closed disabled-workflow guard rejects CRON, EVENT, and MANUAL without override, while allowing allowDisabledManualRun', async () => {
    const engine = AutomationRegistryEngine.getInstance();
    await engine.ensureInitialized();

    const workflows = await engine.listWorkflows();
    expect(workflows.length).toBe(20);
    const initialCatchup = CommercialSchedulePolicy.getCronCatchupWorkflowIds(
      CommercialSchedulePolicy.istToUtc(2026, 12, 2, 9, 30)
    );
    for (const excludedId of CRON_EXCLUDED_WORKFLOWS) {
      expect(initialCatchup).not.toContain(excludedId);
    }

    await engine.toggleWorkflow('quota_health_checks', false);
    const enabledSet = new Set(
      (await engine.listWorkflows()).filter((w) => w.enabled).map((w) => w.id)
    );
    const morningCatchup = CommercialSchedulePolicy.getCronCatchupWorkflowIds(
      CommercialSchedulePolicy.istToUtc(2026, 12, 2, 9, 30),
      enabledSet
    );
    expect(morningCatchup).not.toContain('quota_health_checks');

    // Rejects CRON, EVENT, and MANUAL without override
    for (const trigger of ['CLOUDFLARE_CRON', 'EVENT', 'MANUAL'] as const) {
      const skipped = await engine.executeWorkflow('quota_health_checks', trigger, 5000);
      expect(skipped.status).toBe('DEFERRED');
      expect(skipped.resultSummary?.skipped).toBe(true);
      expect(skipped.resultSummary?.reason).toBe('SKIPPED_DISABLED');
    }

    // Explicit manual owner trigger with allowDisabledManualRun: true executes cleanly
    const manualRes = await engine.executeWorkflow('quota_health_checks', 'MANUAL', 5000, {
      allowDisabledManualRun: true
    });
    expect(manualRes.resultSummary?.skipped).not.toBe(true);
    expect(['COMPLETED', 'COMPLETED_NO_FINDINGS', 'COMPLETED_WITH_FINDINGS', 'NO_ACTION_DUE']).toContain(
      manualRes.status
    );
  });

  it('2. Normalizes legacy ISO T/Z available_at once at drain start, drains to terminal state, and persists durable lastDrainSummary across restarts', async () => {
    const db = getDb();
    const pastIso = new Date(Date.now() - 10 * 60 * 1000).toISOString();
    // Pre-insert legacy ISO-formatted QUEUED job BEFORE ensureInitialized
    db.prepare(
      `INSERT INTO automation_jobs (id, workflow_id, business_id, organization_id, idempotency_key, status, priority, payload_json, checkpoint_json, attempts, max_attempts, available_at, result_json, created_at, updated_at)
       VALUES ('job_legacy_iso_1', 'quota_health_checks', 'biz_platform_aro', 'org_owner_primary', 'legacy_iso_key_1', 'QUEUED', 0, '{}', '{}', 0, 3, ?, '{}', datetime('now'), datetime('now'))`
    ).run(pastIso);

    const queue = DurableJobQueue.getInstance();
    const normSpy = vi.spyOn(queue, 'normalizeLegacyAvailableAtTimestamps');

    const app = new Hono();
    app.route('/api/v1', apiRouter);

    const drainRes = await app.request('/api/v1/cron/worker/claim-and-run?budgetMs=15000&maxJobs=1', {
      method: 'POST',
      headers: { 'X-Cron-Secret': 'cron_ping_default_dev' }
    });
    expect(drainRes.status).toBe(200);
    const drainJson = (await drainRes.json()) as any;
    expect(normSpy).toHaveBeenCalledTimes(1);
    expect(drainJson.claimed).toBe(true);
    expect(drainJson.claimedWorkflowIds).toContain('quota_health_checks');

    const jobRow = db.prepare(`SELECT status, available_at FROM automation_jobs WHERE id = 'job_legacy_iso_1'`).get() as any;
    expect(jobRow.available_at).not.toContain('T');
    expect(['COMPLETED', 'COMPLETED_NO_FINDINGS', 'COMPLETED_WITH_FINDINGS', 'NO_ACTION_DUE']).toContain(jobRow.status);

    // Clear in-memory cache (simulating Render restart) and verify durable_events fallback
    resetLastCronDrainSummaryForTesting();
    const { OwnerAuthService } = await import('../../src/auth/owner-auth.js');
    const ownerSession = OwnerAuthService.getInstance().createSession('127.0.0.1');
    const statusRes = await app.request('/api/v1/public/autonomy-status', {
      headers: { Authorization: `Bearer ${ownerSession.token}` }
    });
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as any;
    expect(statusJson.recentWorkflowExecutions24h.totalExecutions).toBeGreaterThanOrEqual(1);
    expect(statusJson.arosControlCenter.scheduledExecutionTruth.lastDrainSummary).toBeTruthy();
    expect(statusJson.arosControlCenter.scheduledExecutionTruth.lastDrainSummary.claimedWorkflowIds).toContain(
      'quota_health_checks'
    );
  });

  it('3. Fresh cold-start AutomationRegistryEngine invokes recoverStaleAndBlockedJobs() exactly once during /cron/worker/claim-and-run', async () => {
    const queue = DurableJobQueue.getInstance();
    const recoverSpy = vi.spyOn(queue, 'recoverStaleAndBlockedJobs');
    const leaseSpy = vi.spyOn(queue, 'recoverStaleLeases');

    // Note: NO prior ensureInitialized() call — true cold start
    const app = new Hono();
    app.route('/api/v1', apiRouter);

    const drainRes = await app.request('/api/v1/cron/worker/claim-and-run?budgetMs=15000&maxJobs=2', {
      method: 'POST',
      headers: { 'X-Cron-Secret': 'cron_ping_default_dev' }
    });
    expect(drainRes.status).toBe(200);
    const drainJson = (await drainRes.json()) as any;

    expect(recoverSpy).toHaveBeenCalledTimes(1);
    expect(leaseSpy).toHaveBeenCalledTimes(1);
    expect(drainJson.d1CycleTelemetry).toMatchObject({
      queriesExecuted: expect.any(Number),
      rowsRead: expect.any(Number),
      rowsWritten: expect.any(Number)
    });
  });

  it('4. Excludes pre-existing duplicates from enqueuedWorkflowIds and separates partialWorkflowIds from completedWorkflowIds', async () => {
    const engine = AutomationRegistryEngine.getInstance();
    await engine.ensureInitialized(false, { skipQueueRecovery: true });

    const queue = DurableJobQueue.getInstance();
    const now = new Date();
    const morningOrEvening = CommercialSchedulePolicy.getCronCatchupWorkflowIds(now);
    const firstWf = morningOrEvening[0];
    // Pre-enqueue firstWf with same idempotencyKey
    await queue.enqueueJob({
      workflowId: firstWf,
      idempotencyKey: CommercialSchedulePolicy.getIdempotencyKey(firstWf, now),
      priority: 0
    });

    // Mock executeWorkflow to return PARTIAL for the first claimed job
    vi.spyOn(engine, 'executeWorkflow').mockResolvedValueOnce({
      id: 'aex_partial_1',
      workflowId: firstWf,
      triggerSource: 'CLOUDFLARE_CRON',
      startedAt: now.toISOString(),
      completedAt: now.toISOString(),
      durationMs: 10,
      status: 'PARTIAL',
      itemsProcessed: 2,
      itemsSucceeded: 1,
      itemsFailed: 1,
      checkpoint: {},
      resultSummary: { partial: true },
      ownerActionRequired: null,
      errorMessage: null,
      createdAt: now.toISOString()
    });

    const app = new Hono();
    app.route('/api/v1', apiRouter);

    const drainRes = await app.request('/api/v1/cron/worker/claim-and-run?budgetMs=15000&maxJobs=1', {
      method: 'POST',
      headers: { 'X-Cron-Secret': 'cron_ping_default_dev' }
    });
    expect(drainRes.status).toBe(200);
    const drainJson = (await drainRes.json()) as any;

    expect(drainJson.enqueuedWorkflowIds).not.toContain(firstWf);
    expect(drainJson.partialWorkflowIds).toContain(firstWf);
    expect(drainJson.completedWorkflowIds).not.toContain(firstWf);
  });

  it('5. Payment reconciliation processes test/manual UPI records without falsely recognizing bank-confirmed cash', async () => {
    const db = getDb();
    db.prepare(
      `INSERT INTO manual_upi_claims (id, organization_id, business_id, payer_name, utr, amount_inr, status, claimed_at)
       VALUES ('upi_pr112_test', 'org_owner_primary', 'biz_platform_aro', 'Test Buyer', 'UTR112000111', 499, 'PAYMENT_CLAIMED', datetime('now'))`
    ).run();

    const engine = AutomationRegistryEngine.getInstance();
    await engine.ensureInitialized(false, { skipQueueRecovery: true });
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

  it('6. Schedule policy computes exact 03:30 UTC / 15:30 UTC next runs for TWICE_DAILY_CRON and uses CRON_EXCLUDED_WORKFLOWS', () => {
    const meta = CommercialSchedulePolicy.getScheduleCadenceMetadata();
    expect(meta.cronExpression).toBe('30 3,15 * * *');
    expect(meta.cronCadence).toBe('TWICE_DAILY_IST');
    expect(meta.activeAllowlistCount).toBe(8);
    expect(meta.cronExcludedCount).toBe(12);
    expect(ACTIVE_CRON_ALLOWLIST.length).toBe(8);
    expect(CRON_EXCLUDED_WORKFLOWS.length).toBe(12);

    // Before 03:30 UTC -> next run is 03:30 UTC same day
    const next1 = CommercialSchedulePolicy.calculateNextRunUTC('quota_health_checks', new Date('2026-12-02T01:00:00Z'));
    expect(next1.toISOString()).toBe('2026-12-02T03:30:00.000Z');

    // Between 03:30 UTC and 15:30 UTC -> next run is 15:30 UTC same day
    const next2 = CommercialSchedulePolicy.calculateNextRunUTC('quota_health_checks', new Date('2026-12-02T05:00:00Z'));
    expect(next2.toISOString()).toBe('2026-12-02T15:30:00.000Z');

    // After 15:30 UTC -> next run is 03:30 UTC next day
    const next3 = CommercialSchedulePolicy.calculateNextRunUTC('quota_health_checks', new Date('2026-12-02T18:00:00Z'));
    expect(next3.toISOString()).toBe('2026-12-03T03:30:00.000Z');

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

  it('7. Enforces cron allowlist on pre-existing queued jobs (SKIPPED_CRON_EXCLUDED) while preserving MANUAL and EVENT triggers', async () => {
    const db = getDb();
    const engine = AutomationRegistryEngine.getInstance();
    await engine.ensureInitialized(false, { skipQueueRecovery: true });

    // Seed pre-existing due QUEUED job for an enabled cron-excluded workflow (prospect_discovery_validation)
    // alongside an allowlisted workflow (quota_health_checks)
    db.prepare(
      `INSERT INTO automation_jobs (id, workflow_id, business_id, organization_id, idempotency_key, status, priority, payload_json, checkpoint_json, attempts, max_attempts, available_at, result_json, created_at, updated_at)
       VALUES
         ('job_cron_excl_1', 'prospect_discovery_validation', 'biz_platform_aro', 'org_owner_primary', 'excl_key_1', 'QUEUED', 0, '{}', '{}', 0, 3, datetime('now', '-5 minutes'), '{}', datetime('now'), datetime('now')),
         ('job_allow_1', 'quota_health_checks', 'biz_platform_aro', 'org_owner_primary', 'allow_key_1', 'QUEUED', 0, '{}', '{}', 0, 3, datetime('now', '-5 minutes'), '{}', datetime('now'), datetime('now'))`
    ).run();

    const app = new Hono();
    app.route('/api/v1', apiRouter);

    const drainRes = await app.request('/api/v1/cron/worker/claim-and-run?budgetMs=15000&maxJobs=2', {
      method: 'POST',
      headers: { 'X-Cron-Secret': 'cron_ping_default_dev' }
    });
    expect(drainRes.status).toBe(200);
    const drainJson = (await drainRes.json()) as any;

    expect(drainJson.deferredCronExcludedCount).toBe(1);
    expect(drainJson.completedWorkflowIds).toContain('quota_health_checks');
    expect(drainJson.completedWorkflowIds).not.toContain('prospect_discovery_validation');

    const exclJob = db.prepare(`SELECT status, result_json FROM automation_jobs WHERE id = 'job_cron_excl_1'`).get() as any;
    expect(exclJob.status).toBe('DEFERRED');
    expect(JSON.parse(exclJob.result_json).reason).toBe('SKIPPED_CRON_EXCLUDED');

    // MANUAL and EVENT triggers on enabled cron-excluded workflow are NOT blocked
    const manualRes = await engine.executeWorkflow('prospect_discovery_validation', 'MANUAL', 5000);
    expect(manualRes.resultSummary?.reason).not.toBe('SKIPPED_CRON_EXCLUDED');
    const eventRes = await engine.executeWorkflow('prospect_discovery_validation', 'EVENT', 5000);
    expect(eventRes.resultSummary?.reason).not.toBe('SKIPPED_CRON_EXCLUDED');
  });

  it('8. Returns null from countQueuedJobs() on DB error and surfaces recovery-phase deferrals in recoveryStats', async () => {
    const db = getDb();
    const engine = AutomationRegistryEngine.getInstance();
    await engine.ensureInitialized(false, { skipQueueRecovery: true });

    // Disable quota_health_checks and leave a due QUEUED job so recovery phase defers it
    await engine.toggleWorkflow('quota_health_checks', false);
    db.prepare(
      `INSERT INTO automation_jobs (id, workflow_id, business_id, organization_id, idempotency_key, status, priority, payload_json, checkpoint_json, attempts, max_attempts, available_at, result_json, created_at, updated_at)
       VALUES ('job_rec_def_1', 'quota_health_checks', 'biz_platform_aro', 'org_owner_primary', 'rec_def_key_1', 'QUEUED', 0, '{}', '{}', 0, 3, datetime('now', '-5 minutes'), '{}', datetime('now'), datetime('now'))`
    ).run();

    const app = new Hono();
    app.route('/api/v1', apiRouter);
    const drainRes = await app.request('/api/v1/cron/worker/claim-and-run?budgetMs=15000&maxJobs=1', {
      method: 'POST',
      headers: { 'X-Cron-Secret': 'cron_ping_default_dev' }
    });
    expect(drainRes.status).toBe(200);
    const drainJson = (await drainRes.json()) as any;
    expect(drainJson.recoveryStats.recoveryDeferredDisabledCount).toBe(1);
    expect(drainJson.deferredDisabledCount).toBe(0);

    // Simulate DB error by closing DB and verifying countQueuedJobs() returns null (not 0)
    db.prepare(`DROP TABLE automation_jobs`).run();
    const countOnErr = await countQueuedJobs();
    expect(countOnErr).toBeNull();
  });
});
