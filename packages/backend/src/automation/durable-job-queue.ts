/**
 * DurableJobQueue — Production-grade Cloudflare D1 / SQLite Automation Job Queue
 *
 * Implements V4.1 Phase 1 & Phase 2:
 * - Atomic lease-based job claims with durable lease recovery.
 * - Idempotent job enqueuing preventing duplicate executions.
 * - Resumable checkpoints preventing side-effect duplication on retry.
 * - Exponential backoff with jitter for transient provider failures.
 * - Full audit trail with attempt-level telemetry in automation_job_attempts.
 */

import { randomUUID } from 'crypto';
import { getDb } from '../db/client.js';
import { D1RevenueRepository } from '../db/d1-revenue-repository.js';
import { isProduction } from '../config/env.js';

export enum QueuePriorityLane {
  CRITICAL_INBOUND = 0,
  HIGH_FULFILLMENT = 1,
  NORMAL_COMMERCIAL = 2,
  NORMAL_RESEARCH = 3,
  LOW_SEO_CONTENT = 4,
  BACKGROUND_LEARNING = 5
}

const WORKFLOW_PRIORITY_MAP: Record<string, QueuePriorityLane> = {
  inbound_lead_capture_triage: QueuePriorityLane.CRITICAL_INBOUND,
  new_inquiry_processing: QueuePriorityLane.CRITICAL_INBOUND,
  reply_classification_followup: QueuePriorityLane.CRITICAL_INBOUND,
  webhook_whatsapp: QueuePriorityLane.CRITICAL_INBOUND,
  webhook_razorpay: QueuePriorityLane.CRITICAL_INBOUND,
  whatsapp_24h_reply: QueuePriorityLane.CRITICAL_INBOUND,
  proposal_prep_followup: QueuePriorityLane.HIGH_FULFILLMENT,
  site_audit_fulfillment: QueuePriorityLane.HIGH_FULFILLMENT,
  manual_upi_claim_review: QueuePriorityLane.HIGH_FULFILLMENT,
  daily_commercial_summary: QueuePriorityLane.HIGH_FULFILLMENT,
  affiliate_offer_reconciliation: QueuePriorityLane.HIGH_FULFILLMENT,
  affiliate_discovery_publish: QueuePriorityLane.NORMAL_COMMERCIAL,
  deal_integrity_verification: QueuePriorityLane.NORMAL_COMMERCIAL,
  daily_market_demand_research: QueuePriorityLane.NORMAL_RESEARCH,
  prospect_dedup_qualification: QueuePriorityLane.NORMAL_RESEARCH,
  multi_asset_opportunity_radar: QueuePriorityLane.NORMAL_RESEARCH,
  seo_guide_content_refresh: QueuePriorityLane.LOW_SEO_CONTENT,
  seo_audit_landing_pages: QueuePriorityLane.LOW_SEO_CONTENT,
  telemetry_digest_learnings: QueuePriorityLane.BACKGROUND_LEARNING,
  backlog_cleanup: QueuePriorityLane.BACKGROUND_LEARNING
};

export function getWorkflowPriorityLane(workflowId: string): number {
  const key = String(workflowId || '').trim().toLowerCase();
  if (key in WORKFLOW_PRIORITY_MAP) {
    return WORKFLOW_PRIORITY_MAP[key];
  }
  if (key.includes('inbound') || key.includes('reply') || key.includes('inquiry') || key.includes('webhook')) {
    return QueuePriorityLane.CRITICAL_INBOUND;
  }
  if (key.includes('proposal') || key.includes('audit') || key.includes('upi') || key.includes('commercial_summary')) {
    return QueuePriorityLane.HIGH_FULFILLMENT;
  }
  if (key.includes('affiliate') || key.includes('deal')) {
    return QueuePriorityLane.NORMAL_COMMERCIAL;
  }
  if (key.includes('seo') || key.includes('guide')) {
    return QueuePriorityLane.LOW_SEO_CONTENT;
  }
  if (key.includes('learn') || key.includes('digest') || key.includes('cleanup')) {
    return QueuePriorityLane.BACKGROUND_LEARNING;
  }
  return QueuePriorityLane.NORMAL_COMMERCIAL;
}

export type JobStatus =
  | 'QUEUED'
  | 'RUNNING'
  | 'COMPLETED'
  | 'COMPLETED_WITH_FINDINGS'
  | 'COMPLETED_NO_FINDINGS'
  | 'NO_ACTION_DUE'
  | 'PARTIAL'
  | 'DEFERRED'
  | 'BLOCKED'
  | 'RETRY_WAIT'
  | 'FAILED_PERMANENTLY'
  | 'NOT_IMPLEMENTED';

export interface AutomationJobRecord {
  id: string;
  workflowId: string;
  businessId: string;
  organizationId: string;
  idempotencyKey: string;
  status: JobStatus;
  priority: number;
  payload: Record<string, any>;
  checkpoint: Record<string, any>;
  attempts: number;
  maxAttempts: number;
  availableAt: string;
  lockedAt: string | null;
  leaseExpiresAt: string | null;
  workerSource: string | null;
  leaseToken: string | null;
  lastError: string | null;
  result: Record<string, any>;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface JobAttemptRecord {
  id: string;
  jobId: string;
  attemptNumber: number;
  startedAt: string;
  completedAt: string | null;
  durationMs: number | null;
  status: JobStatus;
  error: string | null;
  result: Record<string, any>;
  workerSource: string | null;
  createdAt: string;
}

export interface EnqueueOptions {
  workflowId: string;
  businessId?: string;
  organizationId?: string;
  idempotencyKey: string;
  payload?: Record<string, any>;
  priority?: number;
  availableAt?: string;
  maxAttempts?: number;
}

export class DurableJobQueue {
  private static instance: DurableJobQueue;
  private d1Repo = D1RevenueRepository.getInstance();
  private legacyTimestampNormalizationCursor = '';
  private legacyTimestampNormalizationComplete = false;

  public static getInstance(): DurableJobQueue {
    if (!DurableJobQueue.instance) {
      DurableJobQueue.instance = new DurableJobQueue();
    }
    return DurableJobQueue.instance;
  }

  public static resetInstance(): void {
    DurableJobQueue.instance = undefined as any;
  }

  /**
   * Enqueues a job idempotently. If a job with the given idempotencyKey already exists,
   * returns the existing job without creating a duplicate.
   */
  public async enqueueJob(options: EnqueueOptions): Promise<{ enqueued: boolean; job: AutomationJobRecord }> {
    const businessId = options.businessId || 'biz_platform_aro';
    const organizationId = options.organizationId || 'org_owner_primary';
    const priority = options.priority !== undefined ? options.priority : getWorkflowPriorityLane(options.workflowId);
    const maxAttempts = options.maxAttempts || 3;
    const availableAt = this.normalizeUtcTimestamp(options.availableAt);
    const payloadJson = JSON.stringify(options.payload || {});

    // First, check if job with idempotencyKey already exists
    const existing = await this.getJobByIdempotencyKey(options.idempotencyKey);
    if (existing) {
      return { enqueued: false, job: existing };
    }

    // Check if an active job (QUEUED or RUNNING) already exists for this workflow
    const activeJobSql = `SELECT id FROM automation_jobs WHERE workflow_id = ? AND status IN ('QUEUED', 'RUNNING') LIMIT 1`;
    let activeJobRow: any = null;
    try {
      if (isProduction()) {
        activeJobRow = await this.d1Repo.queryOne<any>('automation_jobs', activeJobSql, [options.workflowId]);
      } else {
        activeJobRow = getDb().prepare(activeJobSql).get(options.workflowId);
      }
    } catch {}

    if (activeJobRow && activeJobRow.id) {
      const activeJob = await this.getJobById(activeJobRow.id);
      if (activeJob) {
        return { enqueued: false, job: activeJob };
      }
    }

    const jobId = `job_${Date.now()}_${randomUUID().substring(0, 8)}`;
    const sql = `
      INSERT OR IGNORE INTO automation_jobs (
        id, workflow_id, business_id, organization_id, idempotency_key,
        status, priority, payload_json, checkpoint_json, attempts, max_attempts,
        available_at, result_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'QUEUED', ?, ?, '{}', 0, ?, ?, '{}', datetime('now'), datetime('now'))
    `;
    const params = [
      jobId,
      options.workflowId,
      businessId,
      organizationId,
      options.idempotencyKey,
      priority,
      payloadJson,
      maxAttempts,
      availableAt
    ];

    let inserted = true;
    if (isProduction()) {
      const res = await this.d1Repo.executeWrite('automation_jobs', sql, params);
      const affected = (res as any)?.rowsAffected ?? (res as any)?.changes;
      if (affected === 0) inserted = false;
    } else {
      const res = getDb().prepare(sql).run(...params);
      if (res.changes === 0) inserted = false;
    }

    const loaded = (inserted ? await this.getJobById(jobId) : null) || await this.getJobByIdempotencyKey(options.idempotencyKey);
    if (!loaded) {
      throw new Error(`Failed to load enqueued job '${jobId}'`);
    }

    return { enqueued: inserted, job: loaded };
  }

  /**
   * Enqueues a batch of jobs idempotently in bulk to eliminate N+1 round trips during cron pings.
   * Reports exact counts for attempted, enqueued, alreadyExisting, and failed without suppressing DB errors.
   */
  public async enqueueJobsBatch(
    optionsList: EnqueueOptions[],
    opts?: { knownActiveWorkflowIds?: Iterable<string> }
  ): Promise<{ attempted: number; enqueuedCount: number; enqueuedWorkflowIds: string[]; existingCount: number; failedCount: number; errors?: string[] }> {
    if (!optionsList || optionsList.length === 0) {
      return { attempted: 0, enqueuedCount: 0, enqueuedWorkflowIds: [], existingCount: 0, failedCount: 0 };
    }

    const errors: string[] = [];
    const activeWfSet = new Set<string>(opts?.knownActiveWorkflowIds ?? []);

    // If caller already scanned active queued workflows during preclaim, filter first so 0 D1 queries run when all are already active.
    const candidateOptions = opts?.knownActiveWorkflowIds
      ? optionsList.filter(o => !activeWfSet.has(o.workflowId))
      : optionsList;
    if (candidateOptions.length === 0) {
      return { attempted: optionsList.length, enqueuedCount: 0, enqueuedWorkflowIds: [], existingCount: optionsList.length, failedCount: 0 };
    }

    // When caller pre-supplied knownActiveWorkflowIds from preclaim, skip redundant SELECT idempotency_key
    // because INSERT OR IGNORE enforces UNIQUE(idempotency_key) atomically in 1 single write.
    let existingKeysSet = new Set<string>();
    if (!opts?.knownActiveWorkflowIds) {
      const keys = candidateOptions.map(o => o.idempotencyKey);
      const placeholders = keys.map(() => '?').join(', ');
      const checkSql = `SELECT idempotency_key FROM automation_jobs WHERE idempotency_key IN (${placeholders}) LIMIT ${Math.max(1, keys.length)}`;

      try {
        if (isProduction()) {
          const rows = await this.d1Repo.query<any>('automation_jobs', checkSql, keys);
          existingKeysSet = new Set(rows.map(r => r.idempotency_key));
        } else {
          const rows = getDb().prepare(checkSql).all(...keys) as any[];
          existingKeysSet = new Set(rows.map(r => r.idempotency_key));
        }
      } catch (checkErr: any) {
        const errMsg = `Database check failed during enqueueJobsBatch: ${checkErr.message}`;
        console.error(`[JobQueue] ${errMsg}`);
        errors.push(errMsg);
      }

      // Deduplicate against already active (QUEUED or RUNNING) jobs per workflow when not pre-supplied.
      const workflowIds = new Set(candidateOptions.map(o => o.workflowId));
      if (workflowIds.size > 0) {
        const activeWfSql = `SELECT DISTINCT workflow_id FROM automation_jobs WHERE status IN ('QUEUED', 'RUNNING') LIMIT 100`;
        try {
          const activeRows = isProduction()
            ? await this.d1Repo.query<any>('automation_jobs', activeWfSql, [])
            : (getDb().prepare(activeWfSql).all() as any[]);
          for (const r of activeRows) {
            if (r?.workflow_id && workflowIds.has(r.workflow_id)) {
              activeWfSet.add(r.workflow_id);
            }
          }
        } catch {}
      }
    }

    const toInsert = candidateOptions.filter(o => !existingKeysSet.has(o.idempotencyKey) && !activeWfSet.has(o.workflowId));
    if (toInsert.length === 0) {
      return { attempted: optionsList.length, enqueuedCount: 0, enqueuedWorkflowIds: [], existingCount: optionsList.length, failedCount: 0 };
    }

    // 2. Batch insert all new jobs in a single D1 executeBatch / SQLite transaction (eliminates N sequential HTTP roundtrips)
    let enqueuedCount = 0;
    const enqueuedWorkflowIds: string[] = [];
    let failedCount = 0;

    const insertSql = `
      INSERT OR IGNORE INTO automation_jobs (
        id, workflow_id, business_id, organization_id, idempotency_key,
        status, priority, payload_json, checkpoint_json, attempts, max_attempts,
        available_at, result_json, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, 'QUEUED', ?, ?, '{}', 0, ?, ?, '{}', datetime('now'), datetime('now'))
    `;

    const preparedOps = toInsert.map((opt) => {
      const jobId = `job_${Date.now()}_${randomUUID().substring(0, 8)}`;
      const businessId = opt.businessId || 'biz_platform_aro';
      const organizationId = opt.organizationId || 'org_owner_primary';
      const priority = opt.priority !== undefined ? opt.priority : getWorkflowPriorityLane(opt.workflowId);
      const maxAttempts = opt.maxAttempts || 3;
      const availableAt = this.normalizeUtcTimestamp(opt.availableAt);
      const payloadJson = JSON.stringify(opt.payload || {});
      return {
        opt,
        params: [
          jobId,
          opt.workflowId,
          businessId,
          organizationId,
          opt.idempotencyKey,
          priority,
          payloadJson,
          maxAttempts,
          availableAt
        ]
      };
    });

    if (isProduction()) {
      try {
        if (preparedOps.length === 1) {
          const res = await this.d1Repo.executeWrite('automation_jobs', insertSql, preparedOps[0].params);
          if (((res as any)?.rowsAffected ?? (res as any)?.changes ?? 0) > 0) {
            enqueuedCount = 1;
            enqueuedWorkflowIds.push(preparedOps[0].opt.workflowId);
          }
        } else {
          const res = await this.d1Repo.executeBatch(
            preparedOps.map((op) => ({ table: 'automation_jobs' as const, sql: insertSql, params: op.params }))
          );
          const insertedTotal = Number((res as any)?.rowsAffected ?? preparedOps.length);
          enqueuedCount = Math.min(preparedOps.length, Math.max(0, insertedTotal));
          enqueuedWorkflowIds.push(...preparedOps.slice(0, enqueuedCount).map((op) => op.opt.workflowId));
        }
      } catch (err: any) {
        failedCount = preparedOps.length;
        const msg = `Failed to batch insert ${preparedOps.length} jobs: ${err.message}`;
        console.error(`[JobQueue] ${msg}`);
        errors.push(msg);
      }
    } else {
      const db = getDb();
      const stmt = db.prepare(insertSql);
      for (const op of preparedOps) {
        try {
          const res = stmt.run(...op.params);
          if (res.changes > 0) {
            enqueuedCount++;
            enqueuedWorkflowIds.push(op.opt.workflowId);
          } else {
            existingKeysSet.add(op.opt.idempotencyKey);
          }
        } catch (err: any) {
          failedCount++;
          const msg = `Failed to insert job ${op.opt.idempotencyKey}: ${err.message}`;
          console.error(`[JobQueue] ${msg}`);
          errors.push(msg);
        }
      }
    }

    return {
      attempted: optionsList.length,
      enqueuedCount,
      enqueuedWorkflowIds,
      existingCount: optionsList.length - enqueuedCount - failedCount,
      failedCount,
      errors: errors.length > 0 ? errors : undefined
    };
  }

  /**
   * Atomically claims the next eligible due job.
   * Eligible criteria:
   * 1. Status is QUEUED or RETRY_WAIT and available_at <= current time, OR
   * 2. Status is RUNNING but lease_expires_at < current time (stale lease recovery).
   */
  public async claimDueJob(
    workerSource: string = 'worker_primary',
    leaseDurationSeconds: number = 90,
    options?: { skipMaintenance?: boolean; preloadedDueCandidates?: any[] }
  ): Promise<AutomationJobRecord | null> {
    if (!options?.skipMaintenance) {
      await this.normalizeLegacyAvailableAtTimestamps(100);

      // 1. Recover stale leases first
      await this.recoverStaleLeases();
    }

    const isExhaustedRow = (row: any): boolean => {
      const attempts = Number(row?.attempts || 0);
      const rawMax = Number(row?.max_attempts);
      const maxAttempts = Number.isFinite(rawMax) && rawMax > 0 ? rawMax : 3;
      return attempts >= maxAttempts;
    };

    const failExhaustedQueuedRows = async (ids: string[]): Promise<void> => {
      if (ids.length === 0) return;
      const placeholders = ids.map(() => '?').join(', ');
      const failSql = `
        UPDATE automation_jobs
        SET status = 'FAILED_PERMANENTLY',
          last_error = 'STALE_LEASE_MAX_ATTEMPTS_EXHAUSTED',
          completed_at = COALESCE(completed_at, datetime('now')),
          locked_at = NULL,
          lease_expires_at = NULL,
          lease_token = NULL,
          updated_at = datetime('now')
        WHERE id IN (${placeholders})
          AND status IN ('QUEUED', 'RETRY_WAIT')
      `;
      if (isProduction()) {
        await this.d1Repo.executeWrite('automation_jobs', failSql, ids);
      } else {
        getDb().prepare(failSql).run(...ids);
      }
    };

    // 2. Reuse preloaded due candidate from preclaim combined scan when available (0 extra SELECT query)
    let candidateRow: any = null;
    if (Array.isArray(options?.preloadedDueCandidates) && options!.preloadedDueCandidates.length > 0) {
      const preloadedExhaustedIds: string[] = [];
      for (const row of options!.preloadedDueCandidates) {
        if (isExhaustedRow(row)) {
          preloadedExhaustedIds.push(String(row.id));
        } else if (!candidateRow) {
          candidateRow = row;
        }
      }
      if (preloadedExhaustedIds.length > 0) {
        await failExhaustedQueuedRows(preloadedExhaustedIds);
      }
    }

    if (!candidateRow) {
      const dueSql = `
        SELECT * FROM automation_jobs
        WHERE status IN ('QUEUED', 'RETRY_WAIT')
          AND available_at <= datetime('now')
        ORDER BY priority ASC, available_at ASC, created_at ASC
        LIMIT 20
      `;

      for (let pass = 0; pass < 3; pass++) {
        const candidates: any[] = isProduction()
          ? await this.d1Repo.query<any>('automation_jobs', dueSql, [])
          : (getDb().prepare(dueSql).all() as any[]);

        if (candidates.length === 0) {
          return null;
        }

        const exhaustedIds: string[] = [];
        for (const row of candidates) {
          if (isExhaustedRow(row)) {
            exhaustedIds.push(String(row.id));
          } else if (!candidateRow) {
            candidateRow = row;
          }
        }

        if (exhaustedIds.length > 0) {
          await failExhaustedQueuedRows(exhaustedIds);
        }

        if (candidateRow) {
          break;
        }
      }

      if (!candidateRow) {
        return null;
      }
    }

    // 3. Atomically acquire lease with unique fencing token
    const nowMs = Date.now();
    const nowSqlTs = new Date(nowMs).toISOString().replace('T', ' ').slice(0, 19);
    const leaseExpiresSqlTs = new Date(nowMs + leaseDurationSeconds * 1000).toISOString().replace('T', ' ').slice(0, 19);
    const leaseToken = `lease_${nowMs}_${randomUUID().substring(0, 8)}`;
    const claimSql = `
      UPDATE automation_jobs
      SET status = 'RUNNING',
        locked_at = datetime('now'),
        lease_expires_at = datetime('now', '+' || ? || ' seconds'),
        attempts = attempts + 1,
        worker_source = ?,
        lease_token = ?,
        updated_at = datetime('now')
      WHERE id = ?
        AND status IN ('QUEUED', 'RETRY_WAIT')
        AND COALESCE(attempts, 0) < (CASE WHEN max_attempts IS NOT NULL AND max_attempts > 0 THEN max_attempts ELSE 3 END)
    `;
    const claimParams = [leaseDurationSeconds, workerSource, leaseToken, candidateRow.id];

    let changes = 0;
    if (isProduction()) {
      const res = await this.d1Repo.executeWrite('automation_jobs', claimSql, claimParams);
      changes = (res as any)?.rowsAffected ?? (res as any)?.changes ?? 1;
    } else {
      const res = getDb().prepare(claimSql).run(...claimParams);
      changes = res.changes;
    }

    if (changes === 0) {
      // Race condition: another worker claimed it concurrently
      return null;
    }

    // Construct claimedJob directly from candidateRow + lease update (eliminates redundant getJobById D1 SELECT)
    const claimedJob = this.mapJobRow({
      ...candidateRow,
      status: 'RUNNING',
      locked_at: nowSqlTs,
      lease_expires_at: leaseExpiresSqlTs,
      attempts: Number(candidateRow.attempts || 0) + 1,
      worker_source: workerSource,
      lease_token: leaseToken,
      updated_at: nowSqlTs
    });

    // 4. Record new attempt in automation_job_attempts
    const attemptId = `att_${Date.now()}_${randomUUID().substring(0, 8)}`;
    const attemptSql = `
      INSERT INTO automation_job_attempts (
        id, job_id, attempt_number, started_at, status, worker_source, created_at
      ) VALUES (?, ?, ?, datetime('now'), 'RUNNING', ?, datetime('now'))
    `;
    const attemptParams = [attemptId, claimedJob.id, claimedJob.attempts, workerSource];

    try {
      if (isProduction()) {
        await this.d1Repo.executeWrite('automation_job_attempts', attemptSql, attemptParams);
      } else {
        getDb().prepare(attemptSql).run(...attemptParams);
      }
    } catch (attErr: any) {
      console.warn(`[JobQueue] Notice logging job attempt: ${attErr.message}`);
    }

    return claimedJob;
  }

  /**
   * Persists an incremental progress checkpoint without completing the job.
   * Enables crash recovery without repeating completed external actions.
   * Enforces lease fencing: rejects writes if worker lease was stolen/expired.
   */
  public async updateCheckpoint(
    jobId: string,
    checkpoint: Record<string, any>,
    partialResult?: Record<string, any>,
    leaseToken?: string
  ): Promise<{ success: boolean; rowsAffected: number }> {
    const cpJson = JSON.stringify(checkpoint || {});
    const resJson = partialResult ? JSON.stringify(partialResult) : null;

    let sql = resJson
      ? `UPDATE automation_jobs SET checkpoint_json = ?, result_json = ?, updated_at = datetime('now') WHERE id = ? AND status = 'RUNNING'`
      : `UPDATE automation_jobs SET checkpoint_json = ?, updated_at = datetime('now') WHERE id = ? AND status = 'RUNNING'`;
    const params = resJson ? [cpJson, resJson, jobId] : [cpJson, jobId];

    if (leaseToken) {
      sql += ` AND lease_token = ? AND (lease_expires_at IS NULL OR datetime(lease_expires_at) >= datetime('now'))`;
      params.push(leaseToken);
    }

    let rowsAffected = 0;
    if (isProduction()) {
      const res = await this.d1Repo.executeWrite('automation_jobs', sql, params);
      rowsAffected = (res as any)?.rowsAffected ?? (res as any)?.changes ?? 0;
    } else {
      const res = getDb().prepare(sql).run(...params);
      rowsAffected = res.changes;
    }

    if (leaseToken && rowsAffected === 0) {
      console.warn(`[JobQueue] Lease lost during updateCheckpoint for job '${jobId}'. Worker write was fenced out.`);
    }

    return { success: rowsAffected > 0, rowsAffected };
  }

  /**
   * Marks a job as completed with terminal status.
   * Enforces lease fencing: rejects completion if worker lease was stolen/expired.
   */
  public async completeJob(
    jobId: string,
    status: JobStatus,
    result: Record<string, any> = {},
    leaseToken?: string,
    lastError?: string | null
  ): Promise<{ success: boolean; rowsAffected: number }> {
    const resJson = JSON.stringify(result || {});
    let sql = `
      UPDATE automation_jobs
      SET status = ?,
        result_json = ?,
        ${lastError !== undefined ? 'last_error = ?,' : ''}
        completed_at = datetime('now'),
        locked_at = NULL,
        lease_expires_at = NULL,
        lease_token = NULL,
        updated_at = datetime('now')
      WHERE id = ? AND status = 'RUNNING'
    `;
    const params: any[] = lastError !== undefined
      ? [status, resJson, lastError, jobId]
      : [status, resJson, jobId];

    if (leaseToken) {
      sql += ` AND lease_token = ? AND (lease_expires_at IS NULL OR datetime(lease_expires_at) >= datetime('now'))`;
      params.push(leaseToken);
    }

    let rowsAffected = 0;
    if (isProduction()) {
      const res = await this.d1Repo.executeWrite('automation_jobs', sql, params);
      rowsAffected = (res as any)?.rowsAffected ?? (res as any)?.changes ?? 0;
    } else {
      const res = getDb().prepare(sql).run(...params);
      rowsAffected = res.changes;
    }

    if (leaseToken && rowsAffected === 0) {
      console.warn(`[JobQueue] Lease lost during completeJob for job '${jobId}'. Terminal write was fenced out.`);
      return { success: false, rowsAffected: 0 };
    }

    // Close the latest open attempt
    const closeAttemptSql = `
      UPDATE automation_job_attempts
      SET status = ?,
        result_json = ?,
        completed_at = datetime('now'),
        duration_ms = CAST((strftime('%s', 'now') - strftime('%s', started_at)) * 1000 AS INTEGER)
      WHERE job_id = ? AND completed_at IS NULL
    `;
    try {
      if (isProduction()) {
        await this.d1Repo.executeWrite('automation_job_attempts', closeAttemptSql, [status, resJson, jobId]);
      } else {
        getDb().prepare(closeAttemptSql).run(status, resJson, jobId);
      }
    } catch {}

    return { success: true, rowsAffected };
  }

  /**
   * Handles a job failure with exponential backoff plus jitter for transient errors.
   * Enforces lease fencing: rejects state update if worker lease was stolen/expired.
   */
  public async failAttempt(
    jobId: string,
    errorMsg: string,
    isTransient: boolean = true,
    explicitRetryAfterSeconds?: number,
    leaseToken?: string
  ): Promise<JobStatus> {
    const job = await this.getJobById(jobId);
    if (!job) return 'FAILED_PERMANENTLY';

    if (leaseToken && job.leaseToken && job.leaseToken !== leaseToken) {
      console.warn(`[JobQueue] Lease lost during failAttempt for job '${jobId}'. Worker failure was fenced out.`);
      return job.status;
    }

    const canRetry = isTransient && job.attempts < job.maxAttempts;

    if (canRetry) {
      // Exponential backoff: base 30s * 2^(attempts-1) + jitter (0-15s)
      const baseDelay = explicitRetryAfterSeconds !== undefined
        ? explicitRetryAfterSeconds
        : Math.min(3600, Math.pow(2, job.attempts - 1) * 30 + Math.floor(Math.random() * 15));

      let sql = `
        UPDATE automation_jobs
        SET status = 'RETRY_WAIT',
          last_error = ?,
          available_at = datetime('now', '+' || ? || ' seconds'),
          locked_at = NULL,
          lease_expires_at = NULL,
          lease_token = NULL,
          updated_at = datetime('now')
        WHERE id = ? AND status = 'RUNNING'
      `;
      const params = [errorMsg, baseDelay, jobId];

      if (leaseToken) {
        sql += ` AND lease_token = ? AND (lease_expires_at IS NULL OR datetime(lease_expires_at) >= datetime('now'))`;
        params.push(leaseToken);
      }

      let rowsAffected = 0;
      if (isProduction()) {
        const res = await this.d1Repo.executeWrite('automation_jobs', sql, params);
        rowsAffected = (res as any)?.rowsAffected ?? (res as any)?.changes ?? 0;
      } else {
        const res = getDb().prepare(sql).run(...params);
        rowsAffected = res.changes;
      }

      if (rowsAffected === 0) {
        console.warn(`[JobQueue] Lease lost or expired during failAttempt for job '${jobId}'. Worker retry write was fenced out.`);
        return job.status;
      }

      await this.recordAttemptFailure(jobId, 'RETRY_WAIT', errorMsg);
      return 'RETRY_WAIT';
    } else {
      // Non-transient or exhausted retries
      let sql = `
        UPDATE automation_jobs
        SET status = 'FAILED_PERMANENTLY',
          last_error = ?,
          completed_at = datetime('now'),
          locked_at = NULL,
          lease_expires_at = NULL,
          lease_token = NULL,
          updated_at = datetime('now')
        WHERE id = ? AND status = 'RUNNING'
      `;
      const params = [errorMsg, jobId];

      if (leaseToken) {
        sql += ` AND lease_token = ? AND (lease_expires_at IS NULL OR datetime(lease_expires_at) >= datetime('now'))`;
        params.push(leaseToken);
      }

      let rowsAffected = 0;
      if (isProduction()) {
        const res = await this.d1Repo.executeWrite('automation_jobs', sql, params);
        rowsAffected = (res as any)?.rowsAffected ?? (res as any)?.changes ?? 0;
      } else {
        const res = getDb().prepare(sql).run(...params);
        rowsAffected = res.changes;
      }

      if (rowsAffected === 0) {
        console.warn(`[JobQueue] Lease lost or expired during failAttempt for job '${jobId}'. Permanent failure write was fenced out.`);
        return job.status;
      }

      await this.recordAttemptFailure(jobId, 'FAILED_PERMANENTLY', errorMsg);
      return 'FAILED_PERMANENTLY';
    }
  }

  /**
   * Renews an active job lease for long-running workflows.
   */
  public async renewLease(
    jobId: string,
    leaseToken: string,
    extensionSeconds: number = 60
  ): Promise<{ renewed: boolean; leaseExpiresAt: string | null }> {
    const sql = `
      UPDATE automation_jobs
      SET lease_expires_at = datetime('now', '+' || ? || ' seconds'),
        updated_at = datetime('now')
      WHERE id = ? AND lease_token = ? AND status = 'RUNNING'
        AND datetime(lease_expires_at) >= datetime('now')
    `;
    const params = [extensionSeconds, jobId, leaseToken];

    let rowsAffected = 0;
    if (isProduction()) {
      const res = await this.d1Repo.executeWrite('automation_jobs', sql, params);
      rowsAffected = (res as any)?.rowsAffected ?? (res as any)?.changes ?? 0;
    } else {
      const res = getDb().prepare(sql).run(...params);
      rowsAffected = res.changes;
    }

    if (rowsAffected === 0) {
      return { renewed: false, leaseExpiresAt: null };
    }

    const updated = await this.getJobById(jobId);
    return { renewed: true, leaseExpiresAt: updated?.leaseExpiresAt || null };
  }

  /**
   * Recovers jobs where lease expired while running (worker died / timed out).
   * Jobs that have reached or exceeded max_attempts transition directly to FAILED_PERMANENTLY
   * so stale leases cannot retry indefinitely.
   */
  public async recoverStaleLeases(): Promise<number> {
    const sql = `
      UPDATE automation_jobs
      SET status = CASE
          WHEN COALESCE(attempts, 0) >= (CASE WHEN max_attempts IS NOT NULL AND max_attempts > 0 THEN max_attempts ELSE 3 END)
          THEN 'FAILED_PERMANENTLY'
          ELSE 'RETRY_WAIT'
        END,
        available_at = CASE
          WHEN COALESCE(attempts, 0) >= (CASE WHEN max_attempts IS NOT NULL AND max_attempts > 0 THEN max_attempts ELSE 3 END)
          THEN available_at
          ELSE datetime('now')
        END,
        completed_at = CASE
          WHEN COALESCE(attempts, 0) >= (CASE WHEN max_attempts IS NOT NULL AND max_attempts > 0 THEN max_attempts ELSE 3 END)
          THEN COALESCE(completed_at, datetime('now'))
          ELSE completed_at
        END,
        locked_at = NULL,
        lease_expires_at = NULL,
        lease_token = NULL,
        last_error = CASE
          WHEN COALESCE(attempts, 0) >= (CASE WHEN max_attempts IS NOT NULL AND max_attempts > 0 THEN max_attempts ELSE 3 END)
          THEN 'STALE_LEASE_MAX_ATTEMPTS_EXHAUSTED'
          ELSE 'LEASE_EXPIRED_RECOVERED: Previous worker lease timed out or crashed.'
        END,
        updated_at = datetime('now')
      WHERE status = 'RUNNING'
        AND lease_expires_at IS NOT NULL
        AND datetime(lease_expires_at) < datetime('now')
    `;

    if (isProduction()) {
      const res = await this.d1Repo.executeWrite('automation_jobs', sql, []);
      return (res as any)?.rowsAffected ?? (res as any)?.changes ?? 0;
    } else {
      const res = getDb().prepare(sql).run();
      return res.changes;
    }
  }

  /**
   * Retrieves a job by ID.
   */
  public async getJobById(id: string): Promise<AutomationJobRecord | null> {
    const sql = `SELECT * FROM automation_jobs WHERE id = ?`;
    let row: any = null;
    if (isProduction()) {
      row = await this.d1Repo.queryOne('automation_jobs', sql, [id]);
    } else {
      row = getDb().prepare(sql).get(id);
    }
    return row ? this.mapJobRow(row) : null;
  }

  /**
   * Retrieves a job by idempotency key.
   */
  public async getJobByIdempotencyKey(key: string): Promise<AutomationJobRecord | null> {
    const sql = `SELECT * FROM automation_jobs WHERE idempotency_key = ?`;
    let row: any = null;
    if (isProduction()) {
      row = await this.d1Repo.queryOne('automation_jobs', sql, [key]);
    } else {
      row = getDb().prepare(sql).get(key);
    }
    return row ? this.mapJobRow(row) : null;
  }

  private normalizeUtcTimestamp(val?: string | Date | null): string {
    const formatUtc = (d: Date): string => d.toISOString().replace('T', ' ').slice(0, 19);
    if (!val) return formatUtc(new Date());
    if (val instanceof Date) {
      return Number.isFinite(val.getTime()) ? formatUtc(val) : formatUtc(new Date());
    }
    const s = String(val).trim();
    if (!s) return formatUtc(new Date());
    const parsed = /[zZ]$|[+\-]\d{2}:?\d{2}$/.test(s)
      ? new Date(s)
      : new Date(s.includes('T') ? `${s}Z` : `${s.replace(' ', 'T')}Z`);
    return Number.isFinite(parsed.getTime()) ? formatUtc(parsed) : formatUtc(new Date());
  }

  public async normalizeLegacyAvailableAtTimestamps(limit = 100): Promise<number> {
    if (this.legacyTimestampNormalizationComplete) return 0;
    const batchLimit = Math.max(1, Math.min(100, Math.floor(limit)));
    const combinedSql = `
      SELECT id, available_at
      FROM automation_jobs
      WHERE status IN ('QUEUED', 'RETRY_WAIT')
        AND (available_at GLOB '????-??-??T*' OR available_at GLOB '????-??-??*Z')
      LIMIT ?
    `;
    const rows = isProduction()
      ? await this.d1Repo.query<any>('automation_jobs', combinedSql, [batchLimit])
      : (getDb().prepare(combinedSql).all(batchLimit) as any[]);
    if (rows.length === 0) {
      this.legacyTimestampNormalizationComplete = true;
      return 0;
    }

    const invalidRows: string[] = [];
    const updates = rows.flatMap((row: any) => {
      const raw = String(row.available_at || '').trim();
      const parsed = new Date(raw);
      if (!Number.isFinite(parsed.getTime())) {
        invalidRows.push(String(row.id));
        return [];
      }
      const canonical = parsed.toISOString().replace('T', ' ').slice(0, 19);
      return canonical === raw ? [] : [{ id: row.id, raw, canonical }];
    });

    if (updates.length > 0 && isProduction()) {
      await this.d1Repo.executeBatch(updates.map(update => ({
        table: 'automation_jobs',
        sql: 'UPDATE automation_jobs SET available_at = ?, updated_at = datetime(\'now\') WHERE id = ? AND available_at = ?',
        params: [update.canonical, update.id, update.raw]
      })));
    } else if (updates.length > 0) {
      const db = getDb();
      const update = db.prepare(
        'UPDATE automation_jobs SET available_at = ?, updated_at = datetime(\'now\') WHERE id = ? AND available_at = ?'
      );
      db.transaction(() => {
        for (const row of updates) update.run(row.canonical, row.id, row.raw);
      })();
    }
    this.legacyTimestampNormalizationCursor = String(rows[rows.length - 1].id);
    this.legacyTimestampNormalizationComplete = rows.length < batchLimit;
    if (invalidRows.length > 0) {
      console.warn(`[JobQueue] Skipped ${invalidRows.length} invalid legacy available_at timestamp(s) in bounded normalization.`);
    }
    return updates.length;
  }

  /**
   * Retrieves queue telemetry and comprehensive observability metrics (V4.8 Spec Phase 2D).
   * Uses stateless, index-bounded queries (7-day window, LIMIT 200) and fails closed on read errors.
   */
  public async getQueueStats(): Promise<{
    status: 'OK' | 'UNAVAILABLE';
    terminalStatsScope: 'RECENT_BOUNDED_7D';
    queued: number | null;
    running: number | null;
    completed: number | null;
    completedWithFindings: number | null;
    noActionDue: number | null;
    partial: number | null;
    deferred: number | null;
    blocked: number | null;
    retryWait: number | null;
    failedPermanently: number | null;
    failedTotal: number | null;
    expiredLeases: number | null;
    overdueCount: number | null;
    oldestOverdueAgeMinutes: number | null;
    oldestQueuedAgeMinutes: number | null;
    lastSuccessfulExecutionAt: string | null;
  }> {
    const activeSql = `
      SELECT
        status,
        COUNT(*) as cnt,
        SUM(CASE WHEN status IN ('QUEUED', 'RETRY_WAIT') AND available_at < datetime('now') THEN 1 ELSE 0 END) as overdue,
        MIN(CASE WHEN status IN ('QUEUED', 'RETRY_WAIT') AND available_at < datetime('now') THEN available_at ELSE NULL END) as oldest_overdue,
        MIN(CASE WHEN status = 'QUEUED' THEN created_at ELSE NULL END) as oldest_queued,
        SUM(CASE WHEN status = 'RUNNING' AND lease_expires_at IS NOT NULL AND datetime(lease_expires_at) < datetime('now') THEN 1 ELSE 0 END) as expired_leases
      FROM automation_jobs
      WHERE status IN ('QUEUED', 'RETRY_WAIT', 'RUNNING', 'BLOCKED')
      GROUP BY status
    `;
    const recentTerminalSql = `
      SELECT status, COUNT(*) as cnt
      FROM (
        SELECT status
        FROM automation_jobs
        WHERE status IN ('COMPLETED', 'COMPLETED_WITH_FINDINGS', 'COMPLETED_NO_FINDINGS', 'PARTIAL', 'DEFERRED', 'FAILED_PERMANENTLY')
          AND COALESCE(completed_at, updated_at) >= datetime('now', '-7 days')
        ORDER BY COALESCE(completed_at, updated_at) DESC
        LIMIT 200
      )
      GROUP BY status
    `;
    const recentNoActionSql = `
      SELECT status, COUNT(*) as cnt
      FROM (
        SELECT status
        FROM automation_jobs
        WHERE status = 'NO_ACTION_DUE'
          AND COALESCE(completed_at, updated_at) >= datetime('now', '-7 days')
        ORDER BY COALESCE(completed_at, updated_at) DESC
        LIMIT 200
      )
      GROUP BY status
    `;
    const lastSuccessSql = `
      SELECT COALESCE(completed_at, updated_at) AS ts
      FROM automation_jobs
      WHERE status IN ('COMPLETED', 'COMPLETED_WITH_FINDINGS', 'COMPLETED_NO_FINDINGS', 'NO_ACTION_DUE')
        AND COALESCE(last_error, '') NOT IN ('SUPERSEDED_DEDUP', 'PARKED_CANCELLED', 'CANCELLED_WORKFLOW_PARKED')
      ORDER BY COALESCE(completed_at, updated_at) DESC
      LIMIT 1
    `;

    let rows: any[] = [];
    let terminalRows: any[] = [];
    let noActionRows: any[] = [];
    let lastSuccessRow: any = null;
    try {
      if (isProduction()) {
        [rows, terminalRows, noActionRows, lastSuccessRow] = await Promise.all([
          this.d1Repo.query('automation_jobs', activeSql, []),
          this.d1Repo.query('automation_jobs', recentTerminalSql, []),
          this.d1Repo.query('automation_jobs', recentNoActionSql, []),
          this.d1Repo.queryOne('automation_jobs', lastSuccessSql, [])
        ]);
      } else {
        const db = getDb();
        rows = db.prepare(activeSql).all() as any[];
        terminalRows = db.prepare(recentTerminalSql).all() as any[];
        noActionRows = db.prepare(recentNoActionSql).all() as any[];
        lastSuccessRow = db.prepare(lastSuccessSql).get() as any;
      }
    } catch {
      return {
        status: 'UNAVAILABLE',
        terminalStatsScope: 'RECENT_BOUNDED_7D',
        queued: null,
        running: null,
        completed: null,
        completedWithFindings: null,
        noActionDue: null,
        partial: null,
        deferred: null,
        blocked: null,
        retryWait: null,
        failedPermanently: null,
        failedTotal: null,
        expiredLeases: null,
        overdueCount: null,
        oldestOverdueAgeMinutes: null,
        oldestQueuedAgeMinutes: null,
        lastSuccessfulExecutionAt: null
      };
    }

    const counts: Record<string, number> = {};
    for (const t of [...terminalRows, ...noActionRows]) {
      counts[String(t.status || '')] = Number(t.cnt || 0);
    }
    let totalOverdue = 0;
    let totalExpiredLeases = 0;
    let oldestOverdueTs: string | null = null;
    let oldestQueuedTs: string | null = null;
    const lastSuccessTs: string | null = lastSuccessRow?.ts ? String(lastSuccessRow.ts) : null;

    const toUtcMs = (ts: string): number => {
      const s = String(ts || '').trim();
      if (!s) return NaN;
      if (/[zZ]$|[+\-]\d{2}:?\d{2}$/.test(s)) return new Date(s).getTime();
      return new Date(s.includes('T') ? `${s}Z` : `${s.replace(' ', 'T')}Z`).getTime();
    };

    for (const r of rows) {
      counts[r.status] = Number(r.cnt || 0);
      totalOverdue += Number(r.overdue || 0);
      totalExpiredLeases += Number(r.expired_leases || 0);

      if (r.oldest_overdue) {
        if (!oldestOverdueTs || toUtcMs(r.oldest_overdue) < toUtcMs(oldestOverdueTs)) {
          oldestOverdueTs = r.oldest_overdue;
        }
      }
      if (r.oldest_queued) {
        if (!oldestQueuedTs || toUtcMs(r.oldest_queued) < toUtcMs(oldestQueuedTs)) {
          oldestQueuedTs = r.oldest_queued;
        }
      }
    }

    let oldestOverdueAgeMinutes = 0;
    if (oldestOverdueTs) {
      const diffMs = Date.now() - toUtcMs(oldestOverdueTs);
      oldestOverdueAgeMinutes = Number.isFinite(diffMs) ? Math.max(0, Math.floor(diffMs / 60000)) : 0;
    }

    let oldestQueuedAgeMinutes = 0;
    if (oldestQueuedTs) {
      const diffMs = Date.now() - toUtcMs(oldestQueuedTs);
      oldestQueuedAgeMinutes = Number.isFinite(diffMs) ? Math.max(0, Math.floor(diffMs / 60000)) : 0;
    }

    return {
      status: 'OK',
      terminalStatsScope: 'RECENT_BOUNDED_7D',
      queued: counts['QUEUED'] || 0,
      running: counts['RUNNING'] || 0,
      completed: counts['COMPLETED'] || 0,
      completedWithFindings: counts['COMPLETED_WITH_FINDINGS'] || 0,
      noActionDue: counts['NO_ACTION_DUE'] || 0,
      partial: counts['PARTIAL'] || 0,
      deferred: counts['DEFERRED'] || 0,
      blocked: counts['BLOCKED'] || 0,
      retryWait: counts['RETRY_WAIT'] || 0,
      failedPermanently: counts['FAILED_PERMANENTLY'] || 0,
      failedTotal: (counts['FAILED_PERMANENTLY'] || 0) + (counts['RETRY_WAIT'] || 0),
      expiredLeases: totalExpiredLeases,
      overdueCount: totalOverdue,
      oldestOverdueAgeMinutes,
      oldestQueuedAgeMinutes,
      lastSuccessfulExecutionAt: lastSuccessTs
    };
  }

  /**
   * Compacts any stale duplicate QUEUED jobs across workflows,
   * retaining strictly at most ONE QUEUED job per workflow_id.
   * Duplicate jobs are transitioned to 'NO_ACTION_DUE' with last_error = 'SUPERSEDED_DEDUP'.
   */
  /**
   * Self-heals overdue (> max(cadence_minutes, 60)m) QUEUED/RETRY_WAIT jobs and BLOCKED jobs
   * while obeying SQLite/D1 0044 CHECK constraints (`status = 'DEFERRED'` with explicit `last_error` / `result_json` disposition,
   * never `'NO_ACTION_DUE'` for stale expiry so it is never confused with completed checks).
   * Enabled workflow BLOCKED jobs are inspected: missing-credential blocks move to DEFERRED + `DEFERRED_MISSING_CREDENTIAL:<CRED>`,
   * while transient/resolved blocks reset to QUEUED (`available_at = datetime('now')`, `attempts = 0`).
   */
  public async recoverStaleAndBlockedJobs(options?: {
    staleHoursThreshold?: number;
    staleMinutesThreshold?: number;
    activeWorkflowIds?: string[];
    parkedWorkflowIds?: string[];
    preloadedWorkflows?: Array<{
      id: string;
      enabled: boolean;
      cadenceMinutes?: number;
      lastStatus?: string;
      nextScheduledAt?: string | null;
    }>;
    skipSystemDoctor?: boolean;
    skipQueueStats?: boolean;
    skipReschedule?: boolean;
  }): Promise<{
    expiredLeasesRecovered: number;
    supersededStaleCount: number;
    recoveryDeferredDisabledCount: number;
    cancelledParkedBlockedCount: number;
    requeuedActiveBlockedCount: number;
    parkedBlockedLimitCount: number;
    deferredMissingCredentialCount: number;
    compactedDuplicateCount: number;
    freshJobsScheduledCount: number;
    queuedCountBefore?: number;
    activeQueuedWorkflows?: string[];
    dueCandidates?: any[];
    queueStatsAfter: Awaited<ReturnType<DurableJobQueue['getQueueStats']>> | null;
    systemDoctorSummary?: any;
  }> {
    const MAX_BLOCKED_AUTO_REQUEUES = 2;
    const parseUtc = (ts: string | null | undefined): number => {
      const s = String(ts || '').trim();
      if (!s) return NaN;
      if (/[zZ]$|[+\-]\d{2}:?\d{2}$/.test(s)) return new Date(s).getTime();
      return new Date(s.includes('T') ? `${s}Z` : `${s.replace(' ', 'T')}Z`).getTime();
    };

    const expiredLeasesRecovered = await this.recoverStaleLeases();

    // Reuse preloaded workflows from listWorkflows() when supplied to avoid a duplicate automation_registry SELECT
    const activeSet = new Set<string>(options?.activeWorkflowIds ?? []);
    const parkedSet = new Set<string>(options?.parkedWorkflowIds ?? []);
    const cadenceMap = new Map<string, number>();
    let needsRegistryReset = false;
    const nowMs = Date.now();
    if (Array.isArray(options?.preloadedWorkflows) && options.preloadedWorkflows.length > 0) {
      for (const wf of options.preloadedWorkflows) {
        if (!wf?.id) continue;
        const wfId = String(wf.id);
        cadenceMap.set(wfId, Math.max(60, Number(wf.cadenceMinutes || 60)));
        if (wf.enabled) {
          if (!options?.activeWorkflowIds) activeSet.add(wfId);
          // Trigger registry reset UPDATE when a workflow is stuck in BLOCKED or has an overdue next_scheduled_at
          const nextSchedMs = parseUtc(wf.nextScheduledAt);
          if (String(wf.lastStatus || '') === 'BLOCKED' || (Number.isFinite(nextSchedMs) && nextSchedMs < nowMs - 60000)) {
            needsRegistryReset = true;
          }
        } else if (!options?.parkedWorkflowIds) {
          parkedSet.add(wfId);
        }
      }
    } else {
      try {
        const regSql = `SELECT id, enabled, cadence_minutes, last_status, next_scheduled_at FROM automation_registry LIMIT 50`;
        const regRows = this.d1Repo.isRemoteD1ReadAllowed()
          ? await this.d1Repo.query<any>('automation_registry', regSql)
          : (getDb().prepare(regSql).all() as any[]);
        for (const r of regRows) {
          if (!r?.id) continue;
          const wfId = String(r.id);
          const cadence = Math.max(60, Number(r.cadence_minutes || 60));
          cadenceMap.set(wfId, cadence);
          if (Number(r.enabled) === 1) {
            if (!options?.activeWorkflowIds) activeSet.add(wfId);
            const nextSchedMs = parseUtc(r.next_scheduled_at);
            if (String(r.last_status || '') === 'BLOCKED' || (Number.isFinite(nextSchedMs) && nextSchedMs < nowMs - 60000)) {
              needsRegistryReset = true;
            }
          } else if (Number(r.enabled) === 0 && !options?.parkedWorkflowIds) {
            parkedSet.add(wfId);
          }
        }
      } catch {
        // automation_registry may be absent in minimal unit test DBs
      }
    }

    // 1. Consolidate QUEUED + RETRY_WAIT scan into 1 single status-indexed query (replaces 3 separate queries)
    const hasExplicitThreshold =
      options?.staleMinutesThreshold !== undefined || options?.staleHoursThreshold !== undefined;
    const explicitMinThreshold = options?.staleMinutesThreshold !== undefined
      ? Math.max(1, Math.floor(options.staleMinutesThreshold))
      : options?.staleHoursThreshold !== undefined
      ? Math.max(60, Math.floor(options.staleHoursThreshold * 60))
      : null;

    let supersededStaleCount = 0;
    let recoveryDeferredDisabledCount = 0;
    let queuedCountBefore: number | undefined = undefined;
    let scannedQueuedCount = 0;
    const activeQueuedWorkflows = new Set<string>();
    const staleDispositionJson = JSON.stringify({ disposition: 'SUPERSEDED_STALE_WINDOW' });
    const execBatchWrites = async (
      ops: Array<{ sql: string; params: any[]; countBucket?: string }>
    ): Promise<Record<string, number>> => {
      const counts: Record<string, number> = {};
      if (ops.length === 0) return counts;
      if (isProduction()) {
        if (ops.length === 1) {
          const res = await this.d1Repo.executeWrite('automation_jobs', ops[0].sql, ops[0].params);
          if (ops[0].countBucket) {
            counts[ops[0].countBucket] = (res as any)?.rowsAffected ?? (res as any)?.changes ?? 0;
          }
        } else {
          await this.d1Repo.executeBatch(
            ops.map((o) => ({ table: 'automation_jobs', sql: o.sql, params: o.params }))
          );
          // Batch succeeded atomically; bucket counts are tracked via exact candidate IDs passed in WHERE id IN (...)
          for (const o of ops) {
            if (o.countBucket) {
              counts[o.countBucket] = (counts[o.countBucket] || 0) + 1;
            }
          }
        }
        return counts;
      }
      const db = getDb();
      for (const o of ops) {
        const res = db.prepare(o.sql).run(...o.params);
        if (o.countBucket) {
          counts[o.countBucket] = (counts[o.countBucket] || 0) + (res.changes || 0);
        }
      }
      return counts;
    };

    let blockedRowsFromCombinedScan: any[] | null = null;
    const dueCandidates: any[] = [];
    try {
      const combinedQueuedSql = `
        SELECT *
        FROM automation_jobs
        WHERE status IN ('QUEUED', 'RETRY_WAIT', 'BLOCKED')
        ORDER BY available_at DESC, id DESC
        LIMIT 80
      `;
      const combinedRows = this.d1Repo.isRemoteD1ReadAllowed()
        ? await this.d1Repo.query<any>('automation_jobs', combinedQueuedSql)
        : (getDb().prepare(combinedQueuedSql).all() as any[]);
      const queuedRows = combinedRows.filter((r: any) => r.status === 'QUEUED' || r.status === 'RETRY_WAIT');
      blockedRowsFromCombinedScan = combinedRows.filter((r: any) => r.status === 'BLOCKED').slice(0, 25);
      scannedQueuedCount = queuedRows.length;
      if (combinedRows.length < 80) {
        queuedCountBefore = queuedRows.length;
      }

      const staleIds: string[] = [];
      const exhaustedQueuedIds: string[] = [];
      const parkedQueuedIds: string[] = [];
      const refreshIds: string[] = [];
      const isRowExhausted = (row: any): boolean => {
        const attempts = Number(row?.attempts || 0);
        const rawMax = Number(row?.max_attempts);
        const maxAttempts = Number.isFinite(rawMax) && rawMax > 0 ? rawMax : 3;
        return attempts >= maxAttempts;
      };

      if (!hasExplicitThreshold) {
        // Default production recovery: defer parked workflow QUEUED rows; fail exhausted rows permanently;
        // for enabled workflows, due jobs ALWAYS outrank future-scheduled jobs so a future job never displaces stale due work.
        const byWorkflow = new Map<string, Array<{ id: string; isDue: boolean; availMs: number; createdMs: number; ageMins: number }>>();
        for (const row of queuedRows) {
          if (isRowExhausted(row)) {
            exhaustedQueuedIds.push(String(row.id));
            continue;
          }
          const wfId = String(row.workflow_id || '');
          if (parkedSet.has(wfId)) {
            parkedQueuedIds.push(String(row.id));
            continue;
          }
          const createdMs = parseUtc(row.created_at);
          const availMs = parseUtc(row.available_at);
          const refMs = Number.isFinite(availMs) ? availMs : (Number.isFinite(createdMs) ? createdMs : nowMs);
          const isDue = !Number.isFinite(availMs) || availMs <= nowMs;
          const ageMins = (nowMs - refMs) / 60000;
          if (!byWorkflow.has(wfId)) byWorkflow.set(wfId, []);
          byWorkflow.get(wfId)!.push({
            id: String(row.id),
            isDue,
            availMs: Number.isFinite(availMs) ? availMs : 0,
            createdMs: Number.isFinite(createdMs) ? createdMs : 0,
            ageMins
          });
        }

        for (const [wfId, rows] of byWorkflow.entries()) {
          rows.sort((a, b) => {
            if (a.isDue !== b.isDue) return a.isDue ? -1 : 1;
            if (b.availMs !== a.availMs) return b.availMs - a.availMs;
            if (b.createdMs !== a.createdMs) return b.createdMs - a.createdMs;
            return b.id.localeCompare(a.id);
          });
          const newest = rows[0];
          if (newest) {
            activeQueuedWorkflows.add(wfId);
            if (newest.ageMins > 60) {
              refreshIds.push(newest.id);
            }
          }
          for (let i = 1; i < rows.length; i++) {
            staleIds.push(rows[i].id);
          }
        }
      } else {
        for (const row of queuedRows) {
          if (isRowExhausted(row)) {
            exhaustedQueuedIds.push(String(row.id));
            continue;
          }
          const wfId = String(row.workflow_id || '');
          const thresholdMins = explicitMinThreshold ?? Math.max(60, cadenceMap.get(wfId) ?? 60);
          const createdMs = parseUtc(row.created_at);
          const availMs = parseUtc(row.available_at);
          const refMs = Number.isFinite(availMs) && availMs > nowMs
            ? availMs
            : (Number.isFinite(createdMs) ? createdMs : availMs);
          const ageMins = Number.isFinite(refMs) ? (nowMs - refMs) / 60000 : 0;
          if (ageMins > thresholdMins) {
            staleIds.push(String(row.id));
          } else {
            activeQueuedWorkflows.add(wfId);
          }
        }
      }

      const step1Ops: Array<{ sql: string; params: any[]; countBucket?: string }> = [];
      if (exhaustedQueuedIds.length > 0) {
        const placeholders = exhaustedQueuedIds.map(() => '?').join(', ');
        step1Ops.push({
          sql: `UPDATE automation_jobs
                SET status = 'FAILED_PERMANENTLY',
                    last_error = 'STALE_LEASE_MAX_ATTEMPTS_EXHAUSTED',
                    completed_at = COALESCE(completed_at, datetime('now')),
                    locked_at = NULL,
                    lease_expires_at = NULL,
                    lease_token = NULL,
                    updated_at = datetime('now')
                WHERE id IN (${placeholders})
                  AND status IN ('QUEUED', 'RETRY_WAIT')`,
          params: exhaustedQueuedIds,
          countBucket: 'exhausted'
        });
      }
      if (parkedQueuedIds.length > 0) {
        const placeholders = parkedQueuedIds.map(() => '?').join(', ');
        step1Ops.push({
          sql: `UPDATE automation_jobs
                SET status = 'DEFERRED',
                    last_error = 'PARKED_WORKFLOW',
                    completed_at = COALESCE(completed_at, datetime('now')),
                    updated_at = datetime('now')
                WHERE id IN (${placeholders})
                  AND status IN ('QUEUED', 'RETRY_WAIT')`,
          params: parkedQueuedIds,
          countBucket: 'parked'
        });
      }
      if (refreshIds.length > 0) {
        const placeholders = refreshIds.map(() => '?').join(', ');
        step1Ops.push({
          sql: `UPDATE automation_jobs
                SET status = 'QUEUED',
                    available_at = datetime('now'),
                    created_at = datetime('now'),
                    updated_at = datetime('now')
                WHERE id IN (${placeholders})
                  AND status IN ('QUEUED', 'RETRY_WAIT')`,
          params: refreshIds
        });
      }
      if (staleIds.length > 0) {
        const placeholders = staleIds.map(() => '?').join(', ');
        step1Ops.push({
          sql: `UPDATE automation_jobs
                SET status = 'DEFERRED',
                    last_error = 'SUPERSEDED_STALE_WINDOW',
                    result_json = ?,
                    completed_at = COALESCE(completed_at, datetime('now')),
                    updated_at = datetime('now')
                WHERE id IN (${placeholders})
                  AND status IN ('QUEUED', 'RETRY_WAIT')`,
          params: [staleDispositionJson, ...staleIds],
          countBucket: 'stale'
        });
      }

      if (step1Ops.length > 0) {
        const resCounts = await execBatchWrites(step1Ops);
        recoveryDeferredDisabledCount = isProduction() && step1Ops.length > 1
          ? parkedQueuedIds.length
          : (resCounts.parked ?? 0);
        supersededStaleCount = isProduction() && step1Ops.length > 1
          ? staleIds.length
          : (resCounts.stale ?? 0);
      }

      // Populate surviving due candidates in exact claimDueJob() order (priority ASC, available_at ASC, created_at ASC)
      const excludedIds = new Set<string>([...exhaustedQueuedIds, ...parkedQueuedIds, ...staleIds]);
      const survivingDue = queuedRows.filter((r: any) => {
        if (excludedIds.has(String(r.id))) return false;
        const availMs = parseUtc(r.available_at);
        return !Number.isFinite(availMs) || availMs <= nowMs || refreshIds.includes(String(r.id));
      });
      survivingDue.sort((a: any, b: any) => {
        const pa = Number(a.priority ?? 10);
        const pb = Number(b.priority ?? 10);
        if (pa !== pb) return pa - pb;
        const aa = String(a.available_at || '');
        const ab = String(b.available_at || '');
        if (aa !== ab) return aa.localeCompare(ab);
        return String(a.created_at || '').localeCompare(String(b.created_at || ''));
      });
      dueCandidates.push(...survivingDue);
    } catch (err: any) {
      console.warn(`[JobQueue] recoverStaleAndBlockedJobs stale notice: ${err.message}`);
    }

    // 2. Single BLOCKED scan + batched mutations (0 writes if 0 blocked rows; bounded auto-requeue cap prevents infinite recycling)
    let cancelledParkedBlockedCount = 0;
    let requeuedActiveBlockedCount = 0;
    let parkedBlockedLimitCount = 0;
    let deferredMissingCredentialCount = 0;
    try {
      let blockedRows: any[] = [];
      if (blockedRowsFromCombinedScan !== null) {
        blockedRows = blockedRowsFromCombinedScan;
      } else {
        const blockedSql = `
          SELECT id, workflow_id, last_error, payload_json, checkpoint_json, result_json
          FROM automation_jobs
          WHERE status = 'BLOCKED'
          LIMIT 25
        `;
        blockedRows = this.d1Repo.isRemoteD1ReadAllowed()
          ? await this.d1Repo.query<any>('automation_jobs', blockedSql)
          : (getDb().prepare(blockedSql).all() as any[]);
      }

      if (blockedRows.length > 0) {
        const detectMissingCredential = (errText: string, wfId: string): string | null => {
          const hay = `${errText} ${wfId}`.toUpperCase();
          if (hay.includes('META_WHATSAPP') || (hay.includes('WHATSAPP') && /CREDENTIAL|TOKEN|UNCONFIGURED|MISSING|AUTH/.test(hay))) {
            return 'META_WHATSAPP';
          }
          if (hay.includes('BREVO_API_KEY') || (hay.includes('BREVO') && /CREDENTIAL|KEY|UNCONFIGURED|MISSING|AUTH/.test(hay))) {
            return 'BREVO_EMAIL';
          }
          if (hay.includes('CUELINKS_UNCONFIGURED') || (hay.includes('CUELINKS') && /UNCONFIGURED|NOT_CONFIGURED|MISSING|API_KEY|TOKEN|AUTH|CHANNEL/.test(hay))) {
            return 'CUELINKS_API';
          }
          if (hay.includes('GOOGLE_SEARCH_CONSOLE') || (hay.includes('GSC') && /UNCONFIGURED|NOT_CONFIGURED|MISSING|CREDENTIAL|TOKEN|AUTH/.test(hay))) {
            return 'GOOGLE_SEARCH_CONSOLE';
          }
          if (hay.includes('INSTAGRAM') && /UNCONFIGURED|NOT_CONFIGURED|MISSING|CREDENTIAL|TOKEN|AUTH/.test(hay)) {
            return 'INSTAGRAM_API';
          }
          if (hay.includes('FACEBOOK') && /UNCONFIGURED|NOT_CONFIGURED|MISSING|CREDENTIAL|TOKEN|AUTH/.test(hay)) {
            return 'FACEBOOK_API';
          }
          if (hay.includes('TELEGRAM') && /UNCONFIGURED|NOT_CONFIGURED|MISSING|CREDENTIAL|TOKEN|AUTH/.test(hay)) {
            return 'TELEGRAM_BOT';
          }
          if (hay.includes('RAZORPAY') && /UNCONFIGURED|NOT_CONFIGURED|MISSING|CREDENTIAL|KEY|SECRET|AUTH/.test(hay)) {
            return 'RAZORPAY_API';
          }
          if (/MISSING_CREDENTIAL|CREDENTIAL_MISSING|API_KEY_MISSING|TOKEN_MISSING|UNCONFIGURED|NOT_CONFIGURED|OWNER_ACTION_REQUIRED/.test(hay)) {
            const m = hay.match(/(?:META_WHATSAPP|BREVO_EMAIL|BREVO_API_KEY|WHATSAPP_ACCESS_TOKEN|GOOGLE_SEARCH_CONSOLE|RAZORPAY_KEY_SECRET|CUELINKS_API_KEY|GEMINI_API_KEY|TAVILY_API_KEY)/);
            return m ? m[0] : 'EXTERNAL_CREDENTIAL';
          }
          return null;
        };

        const parkedBlockedIds: string[] = [];
        const supersededBlockedIds: string[] = [];
        const blockedOps: Array<{ sql: string; params: any[]; countBucket?: string }> = [];
        let missingCredPlanned = 0;
        let requeuePlanned = 0;
        let parkedLimitPlanned = 0;
        const nowIso = new Date().toISOString();

        for (const b of blockedRows) {
          const wfId = String(b.workflow_id || '');
          const jobId = String(b.id || '');
          if (!jobId) continue;

          if (parkedSet.has(wfId)) {
            parkedBlockedIds.push(jobId);
            continue;
          }

          const errHaystack = `${String(b.last_error || '')} ${String(b.result_json || '')}`;
          const missingCred = detectMissingCredential(errHaystack, wfId);
          if (missingCred) {
            const errTag = `DEFERRED_MISSING_CREDENTIAL:${missingCred}`;
            const resJson = JSON.stringify({ disposition: 'DEFERRED_MISSING_CREDENTIAL', missingCredential: missingCred });
            missingCredPlanned++;
            blockedOps.push({
              sql: `UPDATE automation_jobs
                    SET status = 'DEFERRED',
                        last_error = ?,
                        result_json = ?,
                        completed_at = COALESCE(completed_at, datetime('now')),
                        updated_at = datetime('now')
                    WHERE id = ? AND status = 'BLOCKED'`,
              params: [errTag, resJson, jobId],
              countBucket: 'missingCred'
            });
            continue;
          }

          if (activeQueuedWorkflows.has(wfId)) {
            supersededBlockedIds.push(jobId);
            continue;
          }

          let checkpointObj: Record<string, any> = {};
          try {
            checkpointObj = typeof b.checkpoint_json === 'string'
              ? JSON.parse(b.checkpoint_json || '{}')
              : (b.checkpoint_json || {});
          } catch {}
          const priorRequeues = Math.max(0, Number(checkpointObj?.blockedRequeueCount || 0));

          if (priorRequeues >= MAX_BLOCKED_AUTO_REQUEUES) {
            const parkResJson = JSON.stringify({
              disposition: 'BLOCKED_REQUEUE_LIMIT_EXCEEDED',
              blockedRequeueCount: priorRequeues,
              lastBlockedError: b.last_error || null
            });
            parkedLimitPlanned++;
            blockedOps.push({
              sql: `UPDATE automation_jobs
                    SET status = 'DEFERRED',
                        last_error = 'BLOCKED_REQUEUE_LIMIT_EXCEEDED',
                        result_json = ?,
                        completed_at = COALESCE(completed_at, datetime('now')),
                        updated_at = datetime('now')
                    WHERE id = ? AND status = 'BLOCKED'`,
              params: [parkResJson, jobId],
              countBucket: 'parkedLimit'
            });
            continue;
          }

          activeQueuedWorkflows.add(wfId);
          const nextRequeues = priorRequeues + 1;
          const nextCheckpointJson = JSON.stringify({
            ...checkpointObj,
            blockedRequeueCount: nextRequeues,
            lastBlockedRequeueAt: nowIso,
            lastBlockedReason: b.last_error || null
          });
          // First auto-requeue is immediate; second auto-requeue enforces a 30-minute cooldown to stop drain thrashing
          const availableExpr = nextRequeues >= 2 ? `datetime('now', '+30 minutes')` : `datetime('now')`;
          requeuePlanned++;
          blockedOps.push({
            sql: `UPDATE automation_jobs
                  SET status = 'QUEUED',
                      attempts = 0,
                      available_at = ${availableExpr},
                      locked_at = NULL,
                      lease_expires_at = NULL,
                      last_error = NULL,
                      checkpoint_json = ?,
                      updated_at = datetime('now')
                  WHERE id = ? AND status = 'BLOCKED'`,
            params: [nextCheckpointJson, jobId],
            countBucket: 'requeued'
          });
        }

        if (parkedBlockedIds.length > 0) {
          const placeholders = parkedBlockedIds.map(() => '?').join(', ');
          blockedOps.unshift({
            sql: `UPDATE automation_jobs
                  SET status = 'NO_ACTION_DUE',
                      last_error = 'CANCELLED_WORKFLOW_PARKED',
                      completed_at = COALESCE(completed_at, datetime('now')),
                      updated_at = datetime('now')
                  WHERE id IN (${placeholders}) AND status = 'BLOCKED'`,
            params: parkedBlockedIds,
            countBucket: 'parkedBlocked'
          });
        }
        if (supersededBlockedIds.length > 0) {
          const placeholders = supersededBlockedIds.map(() => '?').join(', ');
          const supJson = JSON.stringify({ disposition: 'SUPERSEDED_BY_ACTIVE_QUEUED' });
          blockedOps.push({
            sql: `UPDATE automation_jobs
                  SET status = 'DEFERRED',
                      last_error = 'SUPERSEDED_BY_ACTIVE_QUEUED',
                      result_json = ?,
                      completed_at = COALESCE(completed_at, datetime('now')),
                      updated_at = datetime('now')
                  WHERE id IN (${placeholders}) AND status = 'BLOCKED'`,
            params: [supJson, ...supersededBlockedIds],
            countBucket: 'supersededBlocked'
          });
        }

        if (blockedOps.length > 0) {
          const resCounts = await execBatchWrites(blockedOps);
          const isProdBatch = isProduction() && blockedOps.length > 1;
          cancelledParkedBlockedCount = isProdBatch ? parkedBlockedIds.length : (resCounts.parkedBlocked ?? 0);
          deferredMissingCredentialCount = isProdBatch ? missingCredPlanned : (resCounts.missingCred ?? 0);
          requeuedActiveBlockedCount = isProdBatch ? requeuePlanned : (resCounts.requeued ?? 0);
          parkedBlockedLimitCount = isProdBatch ? parkedLimitPlanned : (resCounts.parkedLimit ?? 0);
        }
      }
    } catch (err: any) {
      console.warn(`[JobQueue] recoverStaleAndBlockedJobs active blocked notice: ${err.message}`);
    }

    // Clear stale BLOCKED status flags & past next_scheduled_at on enabled workflows ONLY when needed
    if (needsRegistryReset) {
      try {
        const clearRegistrySql = `
          UPDATE automation_registry
          SET last_status = CASE WHEN last_status = 'BLOCKED' THEN 'IDLE' ELSE last_status END,
              retry_count = CASE WHEN last_status = 'BLOCKED' THEN 0 ELSE retry_count END,
              last_error = CASE WHEN last_status = 'BLOCKED' THEN NULL ELSE last_error END,
              next_scheduled_at = CASE WHEN next_scheduled_at IS NOT NULL AND next_scheduled_at < datetime('now') THEN datetime('now') ELSE next_scheduled_at END,
              updated_at = datetime('now')
          WHERE enabled = 1
            AND (last_status = 'BLOCKED' OR (next_scheduled_at IS NOT NULL AND next_scheduled_at < datetime('now')))
        `;
        if (isProduction()) {
          await this.d1Repo.executeWrite('automation_registry', clearRegistrySql, []);
        } else {
          getDb().prepare(clearRegistrySql).run();
        }
      } catch (err: any) {
        console.warn(`[JobQueue] recoverStaleAndBlockedJobs registry reset notice: ${err.message}`);
      }
    }

    const { D1Client } = await import('../db/d1-client.js');
    const d1Client = D1Client.getInstance();

    // When !hasExplicitThreshold and all QUEUED rows fit inside our 150-row single scan,
    // Step 1 already deduped QUEUED rows per workflow and Step 2b prevented duplicate requeues — skip redundant 2-query rescan.
    const needsDuplicateCompactionScan = hasExplicitThreshold || scannedQueuedCount >= 150;
    const compactedDuplicateCount = (!needsDuplicateCompactionScan || d1Client.isCycleBudgetExceeded())
      ? 0
      : await this.compactStaleDuplicateQueueJobs();

    // 3. Schedule 1 fresh job for each active enabled workflow that has no remaining active job
    let freshJobsScheduledCount = 0;
    const activeIds = Array.from(activeSet);
    if (!options?.skipReschedule && !d1Client.isCycleBudgetExceeded() && activeIds.length > 0 && (supersededStaleCount > 0 || requeuedActiveBlockedCount > 0 || options?.activeWorkflowIds)) {
      try {
        const { ACTIVE_CRON_ALLOWLIST_SET } = await import('./commercial-schedule-policy.js');
        const allowedActiveIds = options?.activeWorkflowIds
          ? activeIds
          : activeIds.filter((id) => ACTIVE_CRON_ALLOWLIST_SET.has(id));
        if (allowedActiveIds.length > 0) {
          const activeSql = `SELECT DISTINCT workflow_id FROM automation_jobs WHERE status IN ('QUEUED', 'RUNNING', 'RETRY_WAIT') LIMIT 80`;
          const activeRows = this.d1Repo.isRemoteD1ReadAllowed()
            ? await this.d1Repo.query<any>('automation_jobs', activeSql)
            : (getDb().prepare(activeSql).all() as any[]);
          const alreadyActive = new Set(activeRows.map((r: any) => String(r.workflow_id || '')));

          const toEnqueue = allowedActiveIds
            .filter(id => !alreadyActive.has(id))
            .map(workflowId => ({
              workflowId,
              priority: getWorkflowPriorityLane(workflowId),
              payload: { triggeredBy: 'stale_queue_recovery' },
              idempotencyKey: `${workflowId}:recovery:${new Date().toISOString().slice(0, 13)}`
            }));

          if (toEnqueue.length > 0) {
            const created = await this.enqueueJobsBatch(toEnqueue);
            freshJobsScheduledCount = created.enqueuedCount;
          }
        }
      } catch (err: any) {
        console.warn(`[JobQueue] recoverStaleAndBlockedJobs reschedule notice: ${err.message}`);
      }
    }

    let systemDoctorSummary: any = undefined;
    if (!options?.skipSystemDoctor && !d1Client.isCycleBudgetExceeded()) {
      try {
        const { AutonomousSystemDoctor } = await import('./autonomous-system-doctor.js');
        const report = await AutonomousSystemDoctor.getInstance().runSelfHealingPass({
          skipRecoveryRecursion: true,
          skipLlm: true
        });
        systemDoctorSummary = {
          ...(await AutonomousSystemDoctor.getInstance().getPublicSystemDoctorSummary()),
          repairedPricesCount: report.priceRepair.repairedCount
        };
      } catch {}
    }

    const queueStatsAfter = (options?.skipQueueStats || d1Client.isCycleBudgetExceeded())
      ? null
      : await this.getQueueStats();
    return {
      expiredLeasesRecovered,
      supersededStaleCount,
      recoveryDeferredDisabledCount,
      cancelledParkedBlockedCount,
      requeuedActiveBlockedCount,
      parkedBlockedLimitCount,
      deferredMissingCredentialCount,
      compactedDuplicateCount,
      freshJobsScheduledCount,
      ...(queuedCountBefore !== undefined ? { queuedCountBefore } : {}),
      activeQueuedWorkflows: Array.from(activeQueuedWorkflows),
      dueCandidates,
      queueStatsAfter,
      ...(systemDoctorSummary ? { systemDoctorSummary } : {})
    };
  }

  public async compactStaleDuplicateQueueJobs(): Promise<number> {
    let totalChanged = 0;
    try {
      // PR #92 / PR #106: Identical deterministic ordering in SQL and JS (available_at DESC, id DESC) within due & future buckets
      const queuedDueSql = `SELECT id, workflow_id, available_at, created_at FROM automation_jobs WHERE status = 'QUEUED' AND available_at <= datetime('now') ORDER BY available_at DESC, id DESC LIMIT 100`;
      const queuedFutureSql = `SELECT id, workflow_id, available_at, created_at FROM automation_jobs WHERE status = 'QUEUED' AND available_at > datetime('now') ORDER BY available_at DESC, id DESC LIMIT 50`;
      const [dueRows, futureRows] = isProduction() && !process.env.VITEST
        ? await Promise.all([
            this.d1Repo.query<any>('automation_jobs', queuedDueSql),
            this.d1Repo.query<any>('automation_jobs', queuedFutureSql)
          ])
        : [
            getDb().prepare(queuedDueSql).all() as any[],
            getDb().prepare(queuedFutureSql).all() as any[]
          ];

      const parseUtcMs = (ts: string | null | undefined): number => {
        const s = String(ts || '').trim();
        if (!s) return 0;
        if (/[zZ]$|[+\-]\d{2}:?\d{2}$/.test(s)) return new Date(s).getTime() || 0;
        return new Date(s.includes('T') ? `${s}Z` : `${s.replace(' ', 'T')}Z`).getTime() || 0;
      };
      const sortNewest = (a: any, b: any) => {
        const availDiff = parseUtcMs(b.available_at) - parseUtcMs(a.available_at);
        if (availDiff !== 0) return availDiff;
        const createdDiff = parseUtcMs(b.created_at) - parseUtcMs(a.created_at);
        if (createdDiff !== 0) return createdDiff;
        return String(b.id || '').localeCompare(String(a.id || ''));
      };
      dueRows.sort(sortNewest);
      futureRows.sort(sortNewest);

      // Deduplicate candidate rows across due and future buckets in case datetime('now') ticks between queries
      const seenIds = new Set<string>();
      const rows: any[] = [];
      for (const row of [...dueRows, ...futureRows]) {
        const id = String(row?.id || '');
        if (!id || seenIds.has(id)) continue;
        seenIds.add(id);
        rows.push(row);
      }

      if (rows.length <= 1) return 0;

      const seenWorkflows = new Set<string>();
      const duplicateIds: string[] = [];
      for (const row of rows) {
        const wf = String(row.workflow_id || '');
        if (seenWorkflows.has(wf)) {
          duplicateIds.push(String(row.id));
        } else {
          seenWorkflows.add(wf);
        }
      }

      if (duplicateIds.length === 0) return 0;

      for (let i = 0; i < duplicateIds.length; i += 50) {
        const idsToUpdate = duplicateIds.slice(i, i + 50);
        const placeholders = idsToUpdate.map(() => '?').join(',');
        const updateSql = `
          UPDATE automation_jobs
          SET status = 'NO_ACTION_DUE', last_error = 'SUPERSEDED_DEDUP',
              completed_at = COALESCE(completed_at, datetime('now')),
              updated_at = datetime('now')
          WHERE id IN (${placeholders}) AND status = 'QUEUED'
        `;

        if (isProduction() && !process.env.VITEST) {
          const res = await this.d1Repo.executeWrite('automation_jobs', updateSql, idsToUpdate);
          const changed = (res as any)?.rowsAffected ?? (res as any)?.changes ?? 0;
          totalChanged += changed;
        } else {
          const res = getDb().prepare(updateSql).run(...idsToUpdate);
          totalChanged += res.changes ?? 0;
        }
      }
      return totalChanged;
    } catch (err: any) {
      console.warn(`[JobQueue] compactStaleDuplicateQueueJobs notice: ${err.message}`);
      return totalChanged;
    }
  }

  /**
   * Lists recent jobs.
   */
  public async listJobs(limit: number = 25): Promise<AutomationJobRecord[]> {
    const sql = `SELECT * FROM automation_jobs ORDER BY created_at DESC LIMIT ?`;
    let rows: any[] = [];
    if (isProduction()) {
      rows = await this.d1Repo.query('automation_jobs', sql, [limit]);
    } else {
      rows = getDb().prepare(sql).all(limit);
    }
    return rows.map(r => this.mapJobRow(r));
  }

  private async recordAttemptFailure(jobId: string, status: JobStatus, error: string): Promise<void> {
    const sql = `
      UPDATE automation_job_attempts
      SET status = ?,
        error = ?,
        completed_at = datetime('now'),
        duration_ms = CAST((strftime('%s', 'now') - strftime('%s', started_at)) * 1000 AS INTEGER)
      WHERE job_id = ? AND completed_at IS NULL
    `;
    try {
      if (isProduction()) {
        await this.d1Repo.executeWrite('automation_job_attempts', sql, [status, error, jobId]);
      } else {
        getDb().prepare(sql).run(status, error, jobId);
      }
    } catch {}
  }

  private mapJobRow(r: any): AutomationJobRecord {
    return {
      id: r.id,
      workflowId: r.workflow_id,
      businessId: r.business_id,
      organizationId: r.organization_id,
      idempotencyKey: r.idempotency_key,
      status: r.status as JobStatus,
      priority: Number(r.priority || 1),
      payload: typeof r.payload_json === 'string' ? JSON.parse(r.payload_json || '{}') : (r.payload_json || {}),
      checkpoint: typeof r.checkpoint_json === 'string' ? JSON.parse(r.checkpoint_json || '{}') : (r.checkpoint_json || {}),
      attempts: Number(r.attempts || 0),
      maxAttempts: Number(r.max_attempts || 3),
      availableAt: r.available_at,
      lockedAt: r.locked_at || null,
      leaseExpiresAt: r.lease_expires_at || null,
      workerSource: r.worker_source || null,
      leaseToken: r.lease_token || null,
      lastError: r.last_error || null,
      result: typeof r.result_json === 'string' ? JSON.parse(r.result_json || '{}') : (r.result_json || {}),
      createdAt: r.created_at,
      updatedAt: r.updated_at,
      completedAt: r.completed_at || null
    };
  }
}
