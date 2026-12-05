import { createHash } from 'crypto';
import { D1RevenueRepository } from '../db/d1-revenue-repository.js';
import { D1Client } from '../db/d1-client.js';
import { GeminiProvider } from '../ai/gemini-provider.js';
import { TelegramBotAdapter } from '../integrations/telegram-adapter.js';
import { CuelinksV3Client } from '../commission/cuelinks-v3-client.js';
import { isPlaceholderCredential } from '../config/env.js';
import { TargetingAnalyticsEngine } from '../commerce/targeting-analytics-engine.js';
import { UnifiedQuotaService } from '../quota/unified-quota-service.js';
import {
  rankCandidatesWithGeminiEmbeddings,
  type SemanticSearchCandidate,
  type SemanticSearchResult
} from '../ai/semantic-embedding-service.js';

export const AUDIT_LADDER_STAGES = [
  'CONFIGURED',
  'AUTHENTICATED',
  'READY',
  'EXECUTED',
  'DELIVERED',
  'ATTRIBUTED',
  'PAID'
] as const;

export type AuditLadderStage = (typeof AUDIT_LADDER_STAGES)[number];
export type ProvenLadderStage = 'UNCONFIGURED' | AuditLadderStage;

export type CoreSubsystemKey =
  | 'cron_queue'
  | 'd1_database'
  | 'telegram_bot'
  | 'buyer_targeting'
  | 'cuelinks_affiliate'
  | 'sitefix_razorpay'
  | 'ai_providers'
  | 'seo_indexing';

export interface SubsystemAuditRow {
  subsystem: CoreSubsystemKey;
  label: string;
  stages: Record<AuditLadderStage, boolean>;
  lastProvenStage: ProvenLadderStage;
  evidenceSource: string;
  observedAt: string;
  window: string;
  sampleSize: number;
  sampleStatus: 'OBSERVED' | 'INSUFFICIENT_DATA';
  misleadingGreenWarnings: string[];
  details: Record<string, any>;
}

export type FailureSeverity = 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
export type FailureVerificationStatus = 'OPEN' | 'FIXED' | 'VERIFIED' | 'REGRESSION_DETECTED';

export interface FailureMemoryRecord {
  failureId: string;
  workflow: string;
  subsystem: string;
  errorFingerprint: string;
  errorClass: string;
  rootCause: string;
  latestMessage: string;
  severity: FailureSeverity;
  recurrenceCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
  fixApplied: string | null;
  regressionTestRef: string | null;
  verificationStatus: FailureVerificationStatus;
  recurredAfterFix: boolean;
}

export interface SuccessMemoryRecord {
  successId: string;
  domain: string;
  workflowOrCampaign: string;
  segment: string;
  configSnapshot: Record<string, any>;
  delivered: number;
  attributedClicks: number;
  conversions: number;
  approvedRevenueINR: number;
  costINR: number;
  sampleSize: number;
  confidence: 'INSUFFICIENT_DATA' | 'LOW' | 'MEDIUM' | 'HIGH';
  recordedAt: string;
}

export type DecisionVerdict = 'PENDING' | 'REPEAT' | 'MODIFY' | 'RETIRE';

export interface DecisionLedgerRecord {
  decisionId: string;
  decision: string;
  evidenceUsed: string;
  alternativesConsidered: string[];
  expectedOutcome: string;
  actualOutcome: string | null;
  verdict: DecisionVerdict;
  createdAt: string;
  evaluatedAt: string | null;
}

export type ImprovementStatus = 'OPEN' | 'APPROVED' | 'IMPLEMENTED' | 'VERIFIED' | 'REJECTED';

export interface ImprovementBacklogItem {
  id: string;
  domain: string;
  problem: string;
  evidence: string;
  source: string;
  sampleSize: number;
  businessImpact: 'HIGH' | 'MEDIUM' | 'LOW';
  confidence: 'HIGH' | 'MEDIUM' | 'LOW' | 'INSUFFICIENT_DATA';
  effort: 'LOW' | 'MEDIUM' | 'HIGH';
  priority: 'P0' | 'P1' | 'P2';
  acceptanceCriteria: string;
  status: ImprovementStatus;
  updatedAt?: string;
  ownerNote?: string;
}

export interface AutonomousLearningOverview {
  generatedAt: string;
  windowDays: number;
  window: string;
  source: string;
  auditLadder: SubsystemAuditRow[];
  misleadingGreenCount: number;
  failureMemory: {
    source: string;
    window: string;
    sampleSize: number;
    sampleStatus: 'OBSERVED' | 'INSUFFICIENT_DATA';
    totalTracked: number;
    activeRegressions: number;
    unresolvedRecurring: number;
    fixedCount: number;
    items: FailureMemoryRecord[];
  };
  successMemory: {
    source: string;
    window: string;
    sampleSize: number;
    sampleStatus: 'OBSERVED' | 'INSUFFICIENT_DATA';
    items: SuccessMemoryRecord[];
  };
  decisionLedger: {
    source: string;
    sampleSize: number;
    sampleStatus: 'OBSERVED' | 'INSUFFICIENT_DATA';
    retiredCount: number;
    repeatCount: number;
    items: DecisionLedgerRecord[];
  };
  improvementBacklog: {
    source: string;
    sampleSize: number;
    openCount: number;
    approvedCount: number;
    verifiedCount: number;
    items: ImprovementBacklogItem[];
  };
  truthNote: string;
}

const FAILURE_EVENT_TYPE = 'AUTONOMOUS_FAILURE_MEMORY';
const SUCCESS_EVENT_TYPE = 'AUTONOMOUS_SUCCESS_MEMORY';
const DECISION_EVENT_TYPE = 'AUTONOMOUS_DECISION_LEDGER';
const IMPROVEMENT_STATUS_EVENT_TYPE = 'AUTONOMOUS_IMPROVEMENT_STATUS';

function sha256Short(input: string, length = 24): string {
  return createHash('sha256').update(input).digest('hex').slice(0, length);
}

function normalizeErrorSignature(raw: string): string {
  return String(raw || 'UNKNOWN_ERROR')
    .toLowerCase()
    .replace(/\b\d{4}-\d{2}-\d{2}[t ]\d{2}:\d{2}:\d{2}(?:\.\d+)?z?\b/g, '<ts>')
    .replace(/\b[0-9a-f]{8,}\b/g, '<hex>')
    .replace(/\b\d{3,}\b/g, '<num>')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 140);
}

function inferConfidence(sampleSize: number): 'INSUFFICIENT_DATA' | 'LOW' | 'MEDIUM' | 'HIGH' {
  if (!Number.isFinite(sampleSize) || sampleSize <= 0) return 'INSUFFICIENT_DATA';
  if (sampleSize < 10) return 'LOW';
  if (sampleSize < 50) return 'MEDIUM';
  return 'HIGH';
}

function resolveLastProvenStage(stages: Record<AuditLadderStage, boolean>): ProvenLadderStage {
  if (!stages.CONFIGURED) return 'UNCONFIGURED';
  let last: ProvenLadderStage = 'CONFIGURED';
  for (const s of AUDIT_LADDER_STAGES) {
    if (stages[s]) {
      last = s;
    } else {
      break;
    }
  }
  return last;
}

function buildMisleadingGreenWarnings(
  label: string,
  stages: Record<AuditLadderStage, boolean>,
  sampleSize: number
): string[] {
  const warnings: string[] = [];
  if (stages.READY && !stages.EXECUTED) {
    warnings.push(`${label} is READY but has 0 verified executions (n=${sampleSize}) — do not treat READY as working.`);
  } else if (stages.EXECUTED && !stages.DELIVERED) {
    warnings.push(`${label} EXECUTED (n=${sampleSize}) but has not yet proven end-to-end DELIVERY.`);
  }
  if (stages.DELIVERED && !stages.ATTRIBUTED) {
    warnings.push(`${label} DELIVERED outputs, but 0 downstream clicks/conversions are ATTRIBUTED yet.`);
  }
  return warnings;
}

/**
 * AutonomousLearningEngine — Deterministic, evidence-backed self-audit, failure/success/decision
 * memory, and prioritized improvement backlog stored strictly in existing `durable_events`
 * (zero new D1 migrations beyond 0050).
 */
export class AutonomousLearningEngine {
  private static instance: AutonomousLearningEngine | null = null;
  private d1Repo = D1RevenueRepository.getInstance();

  public static getInstance(): AutonomousLearningEngine {
    if (!AutonomousLearningEngine.instance) {
      AutonomousLearningEngine.instance = new AutonomousLearningEngine();
    }
    return AutonomousLearningEngine.instance;
  }

  public static resetInstance(): void {
    AutonomousLearningEngine.instance = null;
  }

  public static buildErrorFingerprint(subsystem: string, workflow: string, errorClass: string, message: string): string {
    const base = `${String(subsystem || 'system').trim().toLowerCase()}::${String(workflow || 'global').trim().toLowerCase()}::${String(errorClass || 'Error').trim().toLowerCase()}::${normalizeErrorSignature(message)}`;
    return `fp_${sha256Short(base, 20)}`;
  }

  public static buildFailurePk(errorFingerprint: string): string {
    return `fail_mem_${sha256Short(errorFingerprint, 24)}`;
  }

  /**
   * 2. Failure Memory & Recurring Root-Cause Grouping.
   * Automatically groups identical errorFingerprints and flags REGRESSION_DETECTED if a
   * previously FIXED/VERIFIED fingerprint recurs.
   */
  public async recordFailure(input: {
    workflow: string;
    subsystem: string;
    errorClass?: string;
    rootCause?: string;
    message: string;
    severity?: FailureSeverity;
    errorFingerprint?: string;
    observedAt?: string;
  }): Promise<FailureMemoryRecord> {
    const workflow = String(input.workflow || 'unknown_workflow').trim().slice(0, 80);
    const subsystem = String(input.subsystem || 'cron_queue').trim().slice(0, 60);
    const errorClass = String(input.errorClass || 'RUNTIME_ERROR').trim().slice(0, 64);
    const latestMessage = String(input.message || 'Unknown failure').trim().slice(0, 400);
    const errorFingerprint =
      String(input.errorFingerprint || '').trim().slice(0, 80) ||
      AutonomousLearningEngine.buildErrorFingerprint(subsystem, workflow, errorClass, latestMessage);
    const pk = AutonomousLearningEngine.buildFailurePk(errorFingerprint);
    const nowIso = input.observedAt || new Date().toISOString();

    const existingRow = await this.d1Repo
      .queryOne<{ payload_json?: string }>(
        'durable_events',
        `SELECT payload_json FROM durable_events WHERE id = ? LIMIT 1`,
        [pk]
      )
      .catch(() => null);

    let existing: FailureMemoryRecord | null = null;
    if (existingRow?.payload_json) {
      try {
        existing = JSON.parse(existingRow.payload_json) as FailureMemoryRecord;
      } catch {}
    }

    let record: FailureMemoryRecord;
    if (existing) {
      const wasFixed = existing.verificationStatus === 'FIXED' || existing.verificationStatus === 'VERIFIED';
      const recurredAfterFix = existing.recurredAfterFix || wasFixed;
      const nextStatus: FailureVerificationStatus = recurredAfterFix ? 'REGRESSION_DETECTED' : existing.verificationStatus;
      const nextSeverity: FailureSeverity = recurredAfterFix
        ? 'CRITICAL'
        : (input.severity || existing.severity);

      record = {
        ...existing,
        rootCause: input.rootCause ? String(input.rootCause).trim().slice(0, 260) : existing.rootCause,
        latestMessage,
        severity: nextSeverity,
        recurrenceCount: Number(existing.recurrenceCount || 1) + 1,
        lastSeenAt: nowIso,
        verificationStatus: nextStatus,
        recurredAfterFix
      };
    } else {
      record = {
        failureId: pk,
        workflow,
        subsystem,
        errorFingerprint,
        errorClass,
        rootCause: String(input.rootCause || latestMessage).trim().slice(0, 260),
        latestMessage,
        severity: input.severity || 'MEDIUM',
        recurrenceCount: 1,
        firstSeenAt: nowIso,
        lastSeenAt: nowIso,
        fixApplied: null,
        regressionTestRef: null,
        verificationStatus: 'OPEN',
        recurredAfterFix: false
      };
    }

    await this.d1Repo.executeWrite(
      'durable_events',
      `INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
       VALUES (?, ?, 'org_owner_primary', ?, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json, created_at = datetime('now')`,
      [pk, FAILURE_EVENT_TYPE, JSON.stringify(record)]
    );

    return record;
  }

  public async markFailureFixed(input: {
    failureId: string;
    fixApplied: string;
    regressionTestRef?: string;
    verificationStatus?: 'FIXED' | 'VERIFIED';
  }): Promise<FailureMemoryRecord | null> {
    const pk = String(input.failureId || '').trim();
    if (!pk) return null;
    const row = await this.d1Repo
      .queryOne<{ payload_json?: string }>(
        'durable_events',
        `SELECT payload_json FROM durable_events WHERE id = ? AND event_type = ? LIMIT 1`,
        [pk, FAILURE_EVENT_TYPE]
      )
      .catch(() => null);
    if (!row?.payload_json) return null;

    const existing = JSON.parse(row.payload_json) as FailureMemoryRecord;
    const updated: FailureMemoryRecord = {
      ...existing,
      fixApplied: String(input.fixApplied || '').trim().slice(0, 300),
      regressionTestRef: input.regressionTestRef
        ? String(input.regressionTestRef).trim().slice(0, 180)
        : existing.regressionTestRef,
      verificationStatus: input.verificationStatus || 'FIXED',
      recurredAfterFix: false
    };

    await this.d1Repo.executeWrite(
      'durable_events',
      `UPDATE durable_events SET payload_json = ? WHERE id = ?`,
      [JSON.stringify(updated), pk]
    );
    return updated;
  }

  /**
   * 3a. Success Memory — records real proven operational/commercial wins.
   */
  public async recordSuccess(input: {
    successId?: string;
    domain: string;
    workflowOrCampaign: string;
    segment?: string;
    configSnapshot?: Record<string, any>;
    delivered: number;
    attributedClicks?: number;
    conversions?: number;
    approvedRevenueINR?: number;
    costINR?: number;
    sampleSize?: number;
    recordedAt?: string;
  }): Promise<SuccessMemoryRecord> {
    const nowIso = input.recordedAt || new Date().toISOString();
    const domain = String(input.domain || 'operations').trim().slice(0, 64);
    const workflowOrCampaign = String(input.workflowOrCampaign || 'workflow').trim().slice(0, 100);
    const segment = String(input.segment || 'general').trim().slice(0, 64);
    const delivered = Math.max(0, Math.round(Number(input.delivered || 0)));
    const attributedClicks = Math.max(0, Math.round(Number(input.attributedClicks || 0)));
    const conversions = Math.max(0, Math.round(Number(input.conversions || 0)));
    const approvedRevenueINR = Math.round(Math.max(0, Number(input.approvedRevenueINR || 0)) * 100) / 100;
    const costINR = Math.round(Math.max(0, Number(input.costINR || 0)) * 100) / 100;
    const sampleSize = Math.max(
      0,
      Math.round(Number(input.sampleSize ?? (delivered + attributedClicks + conversions)))
    );

    const dayBucket = nowIso.slice(0, 10);
    const successId =
      String(input.successId || '').trim().slice(0, 64) ||
      `succ_mem_${sha256Short(`${domain}:${workflowOrCampaign}:${segment}:${dayBucket}`, 20)}`;

    const record: SuccessMemoryRecord = {
      successId,
      domain,
      workflowOrCampaign,
      segment,
      configSnapshot: input.configSnapshot || {},
      delivered,
      attributedClicks,
      conversions,
      approvedRevenueINR,
      costINR,
      sampleSize,
      confidence: inferConfidence(sampleSize),
      recordedAt: nowIso
    };

    await this.d1Repo.executeWrite(
      'durable_events',
      `INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
       VALUES (?, ?, 'org_owner_primary', ?, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json, created_at = datetime('now')`,
      [successId, SUCCESS_EVENT_TYPE, JSON.stringify(record)]
    );

    return record;
  }

  /**
   * 3b. Decision Ledger — records or evaluates owner/system decisions.
   * Failed experiments retained as 'RETIRE' so they are never repeatedly proposed.
   */
  public async recordOrEvaluateDecision(input: {
    decisionId?: string;
    decision: string;
    evidenceUsed: string;
    alternativesConsidered?: string[];
    expectedOutcome: string;
    actualOutcome?: string | null;
    verdict?: DecisionVerdict;
  }): Promise<DecisionLedgerRecord> {
    const nowIso = new Date().toISOString();
    const cleanDecision = String(input.decision || '').trim().slice(0, 240);
    if (!cleanDecision) {
      throw new Error('DECISION_TEXT_REQUIRED');
    }
    const decisionId =
      String(input.decisionId || '').trim().replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) ||
      `dec_mem_${sha256Short(`${cleanDecision.toLowerCase()}:${nowIso.slice(0, 10)}`, 20)}`;

    const existingRow = await this.d1Repo
      .queryOne<{ payload_json?: string }>(
        'durable_events',
        `SELECT payload_json FROM durable_events WHERE id = ? AND event_type = ? LIMIT 1`,
        [decisionId, DECISION_EVENT_TYPE]
      )
      .catch(() => null);

    let existing: DecisionLedgerRecord | null = null;
    if (existingRow?.payload_json) {
      try {
        existing = JSON.parse(existingRow.payload_json) as DecisionLedgerRecord;
      } catch {}
    }

    const allowedVerdicts: DecisionVerdict[] = ['PENDING', 'REPEAT', 'MODIFY', 'RETIRE'];
    const verdict: DecisionVerdict =
      input.verdict && allowedVerdicts.includes(input.verdict)
        ? input.verdict
        : (existing?.verdict || 'PENDING');

    const record: DecisionLedgerRecord = {
      decisionId,
      decision: cleanDecision,
      evidenceUsed: String(input.evidenceUsed || existing?.evidenceUsed || 'Observed system telemetry').trim().slice(0, 320),
      alternativesConsidered: Array.isArray(input.alternativesConsidered)
        ? input.alternativesConsidered.map((a) => String(a || '').trim().slice(0, 120)).filter(Boolean).slice(0, 6)
        : (existing?.alternativesConsidered || []),
      expectedOutcome: String(input.expectedOutcome || existing?.expectedOutcome || '').trim().slice(0, 240),
      actualOutcome:
        input.actualOutcome !== undefined
          ? (input.actualOutcome ? String(input.actualOutcome).trim().slice(0, 280) : null)
          : (existing?.actualOutcome ?? null),
      verdict,
      createdAt: existing?.createdAt || nowIso,
      evaluatedAt: verdict !== 'PENDING' ? nowIso : (existing?.evaluatedAt ?? null)
    };

    await this.d1Repo.executeWrite(
      'durable_events',
      `INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
       VALUES (?, ?, 'org_owner_primary', ?, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json, created_at = datetime('now')`,
      [decisionId, DECISION_EVENT_TYPE, JSON.stringify(record)]
    );

    return record;
  }

  /**
   * Owner governance mutation for Improvement Backlog items (never auto-approved or auto-deployed).
   */
  public async updateImprovementStatus(input: {
    improvementId: string;
    status: ImprovementStatus;
    ownerNote?: string;
  }): Promise<{ id: string; status: ImprovementStatus; updatedAt: string; ownerNote?: string }> {
    const cleanId = String(input.improvementId || '').trim().replace(/[^a-zA-Z0-9_:-]/g, '').slice(0, 80);
    if (!cleanId) {
      throw new Error('INVALID_IMPROVEMENT_ID');
    }
    const allowed: ImprovementStatus[] = ['OPEN', 'APPROVED', 'IMPLEMENTED', 'VERIFIED', 'REJECTED'];
    if (!allowed.includes(input.status)) {
      throw new Error('INVALID_IMPROVEMENT_STATUS');
    }

    const pk = `imp_stat_${sha256Short(cleanId, 24)}`;
    const updatedAt = new Date().toISOString();
    const payload = {
      id: cleanId,
      status: input.status,
      updatedAt,
      ...(input.ownerNote ? { ownerNote: String(input.ownerNote).trim().slice(0, 240) } : {})
    };

    await this.d1Repo.executeWrite(
      'durable_events',
      `INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
       VALUES (?, ?, 'org_owner_primary', ?, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json, created_at = datetime('now')`,
      [pk, IMPROVEMENT_STATUS_EVENT_TYPE, JSON.stringify(payload)]
    );

    return payload;
  }

  /**
   * 1. Builds the 7-stage subsystem audit ladder across all 8 core subsystems.
   */
  public async buildSubsystemAuditLadder(windowDays = 30): Promise<SubsystemAuditRow[]> {
    const nowIso = new Date().toISOString();
    const sqlCutoff = `-${windowDays} days`;
    const windowLabel = `last_${windowDays}d`;

    const d1Client = D1Client.getInstance();
    const dailyUsage = d1Client.getDailyBackgroundUsage();
    const geminiHealth = GeminiProvider.getHealthStatus();
    const cuelinksConfigured = CuelinksV3Client.getInstance().isConfigured();
    const tg = TelegramBotAdapter.getInstance();
    const tgStatus = await tg.getStatus().catch(() => ({
      connected: false,
      botUsername: null,
      chatIdConfigured: false,
      status: 'READY_AWAITING_BOT_TOKEN' as const,
      missingRequirement: 'MISSING_BOT_TOKEN' as const
    }));

    const razorpayConfigured = Boolean(
      (process.env.RAZORPAY_KEY_ID || '').trim() &&
      !isPlaceholderCredential(process.env.RAZORPAY_KEY_ID) &&
      (process.env.RAZORPAY_KEY_SECRET || '').trim() &&
      !isPlaceholderCredential(process.env.RAZORPAY_KEY_SECRET)
    );
    const siteUrlConfigured = Boolean((process.env.PUBLIC_SITE_URL || '').trim());
    const indexNowConfigured = Boolean((process.env.INDEXNOW_KEY || '').trim());

    const [
      d1Probe,
      cronRow,
      tgDispatchRow,
      clickRow,
      commRow,
      dealsRow,
      sitefixRow,
      ordersRow,
      bankCashRow,
      quotaRow,
      targetingSnap
    ] = await Promise.all([
      this.d1Repo.queryOne<{ ok: number }>('durable_events', `SELECT 1 as ok`, []).catch(() => null),
      this.d1Repo
        .queryOne<{ total: number; succeeded: number; failed: number }>(
          'automation_execution_log',
          `SELECT
             COUNT(*) as total,
             COALESCE(SUM(CASE WHEN status IN ('SUCCESS', 'COMPLETED', 'NO_ACTION_DUE') THEN 1 ELSE 0 END), 0) as succeeded,
             COALESCE(SUM(CASE WHEN status IN ('ERROR', 'BLOCKED') THEN 1 ELSE 0 END), 0) as failed
           FROM automation_execution_log
           WHERE created_at >= datetime('now', ?)`,
          [sqlCutoff]
        )
        .catch(() => null),
      this.d1Repo
        .queryOne<{ cnt: number }>(
          'durable_events',
          `SELECT COUNT(*) as cnt
           FROM durable_events
           WHERE (
             event_type = 'TELEGRAM_AUTOPILOT_DISPATCHED'
             OR (event_type = 'MULTI_CHANNEL_OUTBOX_ITEM' AND json_extract(payload_json, '$.channel') = 'telegram' AND json_extract(payload_json, '$.state') = 'SENT')
           )
           AND created_at >= datetime('now', ?)`,
          [sqlCutoff]
        )
        .catch(() => null),
      this.d1Repo
        .queryOne<{ total_human: number; tg_human: number; seo_human: number }>(
          'referral_click_events',
          `SELECT
             COUNT(*) as total_human,
             COALESCE(SUM(CASE WHEN LOWER(COALESCE(source, '')) LIKE '%telegram%' OR LOWER(COALESCE(placement, '')) LIKE '%telegram%' THEN 1 ELSE 0 END), 0) as tg_human,
             COALESCE(SUM(CASE WHEN LOWER(COALESCE(source, '')) = 'seo' THEN 1 ELSE 0 END), 0) as seo_human
           FROM referral_click_events
           WHERE device_class IS NOT NULL AND TRIM(device_class) != '' AND LOWER(device_class) != 'bot'
             AND created_at >= datetime('now', ?)`,
          [sqlCutoff]
        )
        .catch(() => null),
      this.d1Repo
        .queryOne<{ approved_cnt: number; paid_cnt: number; approved_inr: number; paid_inr: number }>(
          'commission_records',
          `SELECT
             COALESCE(SUM(CASE WHEN status IN ('COMMISSION_APPROVED', 'COMMISSION_PAID') OR LOWER(COALESCE(external_status, '')) IN ('approved', 'validated', 'payable', 'paid') THEN 1 ELSE 0 END), 0) as approved_cnt,
             COALESCE(SUM(CASE WHEN status = 'COMMISSION_PAID' OR LOWER(COALESCE(external_status, '')) = 'paid' THEN 1 ELSE 0 END), 0) as paid_cnt,
             COALESCE(SUM(verified_commission_inr), 0) as approved_inr,
             COALESCE(SUM(received_commission_inr), 0) as paid_inr
           FROM commission_records
           WHERE created_at >= datetime('now', ?)`,
          [sqlCutoff]
        )
        .catch(() => null),
      this.d1Repo
        .queryOne<{ live_cnt: number }>(
          'public_deals',
          `SELECT COUNT(*) as live_cnt FROM public_deals WHERE product_verified = 1 AND availability = 'IN_STOCK' AND current_price_inr > 0 AND last_verified_at IS NOT NULL AND datetime(last_verified_at) > datetime('now', '-7 days') AND verification_status IN ('VERIFIED', 'AFFILIATE_VERIFIED')`,
          []
        )
        .catch(() => null),
      this.d1Repo
        .queryOne<{ scans: number; previews: number }>(
          'durable_events',
          `SELECT
             COALESCE(SUM(CASE WHEN json_extract(payload_json, '$.stage') = 'scan' THEN 1 ELSE 0 END), 0) as scans,
             COALESCE(SUM(CASE WHEN json_extract(payload_json, '$.stage') = 'preview_displayed' THEN 1 ELSE 0 END), 0) as previews
           FROM durable_events
           WHERE event_type = 'SITEFIX_FUNNEL_EVENT' AND created_at >= datetime('now', ?)`,
          [sqlCutoff]
        )
        .catch(() => null),
      this.d1Repo
        .queryOne<{ paid_orders: number; gross_inr: number }>(
          'universal_orders',
          `SELECT
             COUNT(*) as paid_orders,
             COALESCE(SUM(amount_minor), 0) / 100.0 as gross_inr
           FROM universal_orders
           WHERE status IN ('PAID', 'FULFILLMENT', 'COMPLETED', 'CAPTURED', 'DELIVERED', 'HUMAN_VERIFIED_PAYMENT')
             AND COALESCE(is_test, 0) = 0
             AND created_at >= datetime('now', ?)`,
          [sqlCutoff]
        )
        .catch(() => null),
      this.d1Repo
        .queryOne<{ total_inr: number }>(
          'transactions',
          `SELECT COALESCE(SUM(amount_inr), 0) as total_inr FROM transactions WHERE classification = 'REAL' AND status = 'SUCCESS'`,
          []
        )
        .catch(() => null),
      this.d1Repo
        .queryOne<{ used_total: number }>(
          'provider_quota_ledger',
          `SELECT COALESCE(SUM(used_count), 0) as used_total FROM provider_quota_ledger WHERE LOWER(provider) IN ('gemini', 'gemini_flash', 'tavily', 'tavily_search', 'tavily_search_daily')`,
          []
        )
        .catch(() => null),
      TargetingAnalyticsEngine.getInstance().getSnapshot({ windowDays }).catch(() => null)
    ]);
    const geminiGuardStatus = await UnifiedQuotaService.getInstance().getGeminiQuotaGuardStatus().catch(() => null);

    const d1Healthy = Number(d1Probe?.ok) === 1;
    const cronTotal = Number(cronRow?.total || 0);
    const cronSucceeded = Number(cronRow?.succeeded || 0);
    const tgDispatches = Number(tgDispatchRow?.cnt || 0);
    const totalHumanClicks = Number(clickRow?.total_human || 0);
    const tgHumanClicks = Number(clickRow?.tg_human || 0);
    const seoHumanClicks = Number(clickRow?.seo_human || 0);
    const approvedCommCount = Number(commRow?.approved_cnt || 0);
    const paidCommCount = Number(commRow?.paid_cnt || 0);
    const liveDealsCount = Number(dealsRow?.live_cnt || 0);
    const sitefixScans = Number(sitefixRow?.scans || 0);
    const sitefixPreviews = Number(sitefixRow?.previews || 0);
    const paidOrders = Number(ordersRow?.paid_orders || 0);
    const bankCashINR = Number(bankCashRow?.total_inr || 0);
    const aiUsedCount = Number(quotaRow?.used_total || 0);

    const mkRow = (
      subsystem: CoreSubsystemKey,
      label: string,
      stages: Record<AuditLadderStage, boolean>,
      evidenceSource: string,
      sampleSize: number,
      details: Record<string, any>
    ): SubsystemAuditRow => {
      const lastProvenStage = resolveLastProvenStage(stages);
      return {
        subsystem,
        label,
        stages,
        lastProvenStage,
        evidenceSource,
        observedAt: nowIso,
        window: windowLabel,
        sampleSize,
        sampleStatus: sampleSize > 0 ? 'OBSERVED' : 'INSUFFICIENT_DATA',
        misleadingGreenWarnings: buildMisleadingGreenWarnings(label, stages, sampleSize),
        details
      };
    };

    const cronConfigured = Boolean((process.env.CRON_PING_SECRET || '').trim());
    const cronStages: Record<AuditLadderStage, boolean> = {
      CONFIGURED: cronConfigured,
      AUTHENTICATED: cronConfigured && d1Healthy,
      READY: cronConfigured && d1Healthy,
      EXECUTED: cronTotal > 0,
      DELIVERED: cronSucceeded > 0,
      ATTRIBUTED: totalHumanClicks > 0,
      PAID: bankCashINR > 0 || paidOrders > 0
    };

    const d1Configured = d1Client.isRemoteD1Configured() || d1Healthy;
    const d1Sample = dailyUsage.dailyRowsRead + dailyUsage.dailyRowsWritten + (d1Healthy ? 1 : 0);
    const d1Stages: Record<AuditLadderStage, boolean> = {
      CONFIGURED: d1Configured,
      AUTHENTICATED: d1Healthy,
      READY: d1Healthy && !dailyUsage.dailyBudgetExceeded,
      EXECUTED: dailyUsage.dailyRowsRead > 0 || dailyUsage.dailyRowsWritten > 0,
      DELIVERED: dailyUsage.dailyRowsWritten > 0,
      ATTRIBUTED: totalHumanClicks > 0 || approvedCommCount > 0,
      PAID: bankCashINR > 0
    };

    const tgConfigured = tg.isEnabled();
    const tgAuth = Boolean(tgStatus.connected && tgStatus.botUsername);
    const tgReady = Boolean(tgConfigured && tgAuth && tgStatus.chatIdConfigured);
    const tgStages: Record<AuditLadderStage, boolean> = {
      CONFIGURED: tgConfigured,
      AUTHENTICATED: tgAuth,
      READY: tgReady,
      EXECUTED: tgDispatches > 0,
      DELIVERED: tgDispatches > 0,
      ATTRIBUTED: tgHumanClicks > 0,
      PAID: paidCommCount > 0 && tgHumanClicks > 0
    };

    const btActive = targetingSnap?.funnel.activeSubscriptions ?? 0;
    const btAlerts = targetingSnap?.funnel.alertsDispatched ?? 0;
    const btClicks = targetingSnap?.funnel.verifiedAlertClicks ?? 0;
    const btConv = targetingSnap?.funnel.attributedConversions ?? 0;
    const btComm = targetingSnap?.funnel.approvedCommissionINR ?? 0;
    const btStages: Record<AuditLadderStage, boolean> = {
      CONFIGURED: d1Healthy,
      AUTHENTICATED: d1Healthy,
      READY: d1Healthy && liveDealsCount > 0,
      EXECUTED: btActive > 0 || btAlerts > 0,
      DELIVERED: btAlerts > 0,
      ATTRIBUTED: btClicks > 0 || btConv > 0,
      PAID: btComm > 0 && bankCashINR > 0
    };

    const cueStages: Record<AuditLadderStage, boolean> = {
      CONFIGURED: cuelinksConfigured,
      AUTHENTICATED: cuelinksConfigured && liveDealsCount > 0,
      READY: cuelinksConfigured && liveDealsCount > 0,
      EXECUTED: liveDealsCount > 0 && totalHumanClicks > 0,
      DELIVERED: totalHumanClicks > 0,
      ATTRIBUTED: approvedCommCount > 0,
      PAID: paidCommCount > 0 && bankCashINR > 0
    };

    const sitefixStages: Record<AuditLadderStage, boolean> = {
      CONFIGURED: razorpayConfigured,
      AUTHENTICATED: razorpayConfigured && d1Healthy,
      READY: razorpayConfigured && d1Healthy,
      EXECUTED: sitefixScans > 0,
      DELIVERED: sitefixPreviews > 0,
      ATTRIBUTED: paidOrders > 0,
      PAID: paidOrders > 0 && bankCashINR > 0
    };

    const aiConfigured = geminiHealth.configuredKeysCount > 0;
    const aiUsedEffective = Math.max(aiUsedCount, Number(geminiGuardStatus?.usedToday || 0));
    const aiUnavailable =
      geminiHealth.state === 'UNAVAILABLE' ||
      geminiGuardStatus?.status === 'UNAVAILABLE' ||
      geminiGuardStatus?.state === 'UNAVAILABLE';
    const aiAuthenticated =
      aiConfigured &&
      !aiUnavailable &&
      geminiHealth.state !== 'BLOCKED_KEY_INVALID' &&
      geminiGuardStatus?.status !== 'BLOCKED_KEY_INVALID' &&
      (geminiHealth.state === 'OK' ||
        geminiGuardStatus?.state === 'OK' ||
        geminiGuardStatus?.status === 'AUTHENTICATED' ||
        geminiGuardStatus?.status === 'EXECUTED' ||
        geminiGuardStatus?.status === 'BLOCKED_QUOTA');
    const aiExecuted =
      aiAuthenticated && (aiUsedEffective > 0 || Boolean(geminiGuardStatus?.lastExecutedAt));
    const aiStages: Record<AuditLadderStage, boolean> = {
      CONFIGURED: aiConfigured,
      AUTHENTICATED: aiAuthenticated,
      READY: aiAuthenticated && !aiUnavailable,
      EXECUTED: aiExecuted,
      DELIVERED: aiExecuted,
      ATTRIBUTED: false,
      PAID: false
    };

    const seoStages: Record<AuditLadderStage, boolean> = {
      CONFIGURED: siteUrlConfigured,
      AUTHENTICATED: siteUrlConfigured && (indexNowConfigured || liveDealsCount > 0),
      READY: siteUrlConfigured && liveDealsCount > 0,
      EXECUTED: liveDealsCount > 0 && seoHumanClicks > 0,
      DELIVERED: seoHumanClicks > 0,
      ATTRIBUTED: seoHumanClicks > 0 && approvedCommCount > 0,
      PAID: seoHumanClicks > 0 && bankCashINR > 0
    };

    return [
      mkRow('cron_queue', 'Cron Queue & Workflows', cronStages, 'automation_execution_log', cronTotal, {
        totalRuns: cronTotal,
        succeededRuns: cronSucceeded,
        failedRuns: Number(cronRow?.failed || 0)
      }),
      mkRow('d1_database', 'D1 / SQLite Revenue Store', d1Stages, 'd1_client_budget + durable_events', d1Sample, {
        d1Healthy,
        dailyRowsRead: dailyUsage.dailyRowsRead,
        dailyRowsWritten: dailyUsage.dailyRowsWritten,
        dailyBudgetExceeded: dailyUsage.dailyBudgetExceeded
      }),
      mkRow('telegram_bot', 'Telegram Bot & Channel', tgStages, 'durable_events + referral_click_events', tgDispatches, {
        connected: tgAuth,
        chatIdConfigured: tgStatus.chatIdConfigured,
        dispatches: tgDispatches,
        telegramClicks: tgHumanClicks
      }),
      mkRow('buyer_targeting', 'Individual Buyer Targeting', btStages, 'durable_events + referral_click_events + commission_records', btAlerts + btActive, {
        activeWatchlists: btActive,
        alertsDispatched: btAlerts,
        verifiedAlertClicks: btClicks,
        attributedConversions: btConv
      }),
      mkRow('cuelinks_affiliate', 'Cuelinks Affiliate Loop', cueStages, 'public_deals + referral_click_events + commission_records', totalHumanClicks + approvedCommCount, {
        liveDealsCount,
        verifiedHumanClicks: totalHumanClicks,
        approvedCommissions: approvedCommCount,
        paidCommissions: paidCommCount
      }),
      mkRow('sitefix_razorpay', 'SiteFix Audit & Razorpay', sitefixStages, 'durable_events + universal_orders + transactions', sitefixScans + paidOrders, {
        razorpayConfigured,
        scans: sitefixScans,
        previews: sitefixPreviews,
        paidOrders,
        bankCashINR
      }),
      mkRow('ai_providers', 'AI Providers (Gemini 5/d • Tavily 2/d)', aiStages, 'gemini_provider + provider_quota_ledger + durable_events(GEMINI_QUOTA_GUARD_STATUS)', aiUsedEffective, {
        geminiState: aiUnavailable ? 'UNAVAILABLE' : (geminiGuardStatus?.state || geminiHealth.state),
        geminiGuardStatus: aiUnavailable ? 'UNAVAILABLE' : (geminiGuardStatus?.status || geminiHealth.state),
        unavailable: aiUnavailable,
        failureFingerprint: geminiGuardStatus?.failureFingerprint ?? geminiHealth.failureFingerprint ?? null,
        lastError: geminiGuardStatus?.lastError ?? geminiHealth.reason ?? null,
        configuredKeysCount: geminiHealth.configuredKeysCount,
        recordedQuotaUsage: aiUsedEffective,
        geminiUsedToday: geminiGuardStatus?.usedToday ?? 0,
        geminiDailyCap: geminiGuardStatus?.dailyCap ?? 5,
        checkedAt: geminiGuardStatus?.checkedAt ?? geminiHealth.checkedAt,
        lastExecutedAt: geminiGuardStatus?.lastExecutedAt ?? null
      }),
      mkRow('seo_indexing', 'SEO Pages & Indexing', seoStages, 'public_deals + referral_click_events', seoHumanClicks, {
        siteUrlConfigured,
        indexNowConfigured,
        liveDealsCount,
        seoVisits: seoHumanClicks
      })
    ];
  }

  /**
   * 4. Synthesizes prioritized improvement backlog from recurring failures, regressions,
   * stalled ladder subsystems, unmet buyer demand, and MODIFY decisions.
   */
  public async getOverview(options?: { windowDays?: number }): Promise<AutonomousLearningOverview> {
    const windowDays = Math.min(90, Math.max(1, Math.round(Number(options?.windowDays || 30))));
    const windowLabel = `last_${windowDays}d`;

    const [auditLadder, failureRows, successRows, decisionRows, statusRows, targetingSnap] = await Promise.all([
      this.buildSubsystemAuditLadder(windowDays),
      this.d1Repo
        .query<{ payload_json?: string }>(
          'durable_events',
          `SELECT payload_json FROM durable_events WHERE event_type = ? ORDER BY created_at DESC LIMIT 100`,
          [FAILURE_EVENT_TYPE]
        )
        .catch(() => []),
      this.d1Repo
        .query<{ payload_json?: string }>(
          'durable_events',
          `SELECT payload_json FROM durable_events WHERE event_type = ? ORDER BY created_at DESC LIMIT 100`,
          [SUCCESS_EVENT_TYPE]
        )
        .catch(() => []),
      this.d1Repo
        .query<{ payload_json?: string }>(
          'durable_events',
          `SELECT payload_json FROM durable_events WHERE event_type = ? ORDER BY created_at DESC LIMIT 100`,
          [DECISION_EVENT_TYPE]
        )
        .catch(() => []),
      this.d1Repo
        .query<{ payload_json?: string }>(
          'durable_events',
          `SELECT payload_json FROM durable_events WHERE event_type = ? LIMIT 200`,
          [IMPROVEMENT_STATUS_EVENT_TYPE]
        )
        .catch(() => []),
      TargetingAnalyticsEngine.getInstance().getSnapshot({ windowDays }).catch(() => null)
    ]);

    const failures: FailureMemoryRecord[] = [];
    for (const r of failureRows) {
      if (!r?.payload_json) continue;
      try {
        const parsed = JSON.parse(r.payload_json) as FailureMemoryRecord;
        if (parsed?.failureId) failures.push(parsed);
      } catch {}
    }
    failures.sort((a, b) => {
      const regDiff = Number(b.verificationStatus === 'REGRESSION_DETECTED') - Number(a.verificationStatus === 'REGRESSION_DETECTED');
      if (regDiff !== 0) return regDiff;
      return b.recurrenceCount - a.recurrenceCount;
    });

    const successes: SuccessMemoryRecord[] = [];
    for (const r of successRows) {
      if (!r?.payload_json) continue;
      try {
        const parsed = JSON.parse(r.payload_json) as SuccessMemoryRecord;
        if (parsed?.successId) successes.push(parsed);
      } catch {}
    }

    const decisions: DecisionLedgerRecord[] = [];
    for (const r of decisionRows) {
      if (!r?.payload_json) continue;
      try {
        const parsed = JSON.parse(r.payload_json) as DecisionLedgerRecord;
        if (parsed?.decisionId) decisions.push(parsed);
      } catch {}
    }

    const statusOverrides = new Map<string, { status: ImprovementStatus; updatedAt?: string; ownerNote?: string }>();
    for (const r of statusRows) {
      if (!r?.payload_json) continue;
      try {
        const parsed = JSON.parse(r.payload_json);
        if (parsed?.id && parsed?.status) {
          statusOverrides.set(String(parsed.id), {
            status: parsed.status,
            updatedAt: parsed.updatedAt,
            ownerNote: parsed.ownerNote
          });
        }
      } catch {}
    }

    const backlog: ImprovementBacklogItem[] = [];
    const seenIds = new Set<string>();
    const addItem = (item: Omit<ImprovementBacklogItem, 'status' | 'updatedAt' | 'ownerNote'>) => {
      if (seenIds.has(item.id)) return;
      seenIds.add(item.id);
      const override = statusOverrides.get(item.id);
      backlog.push({
        ...item,
        status: override?.status || 'OPEN',
        updatedAt: override?.updatedAt,
        ownerNote: override?.ownerNote
      });
    };

    // 4a. Recurring unresolved failures & regressions
    for (const f of failures) {
      const isRegression = f.verificationStatus === 'REGRESSION_DETECTED' || f.recurredAfterFix;
      const isRecurringUnresolved = f.verificationStatus === 'OPEN' && f.recurrenceCount >= 2;
      if (!isRegression && !isRecurringUnresolved) continue;

      addItem({
        id: `imp_fail_${f.errorFingerprint}`,
        domain: f.subsystem,
        problem: isRegression
          ? `Regression detected in ${f.workflow}: "${f.rootCause}" recurred after prior fix`
          : `Recurring failure (${f.recurrenceCount}×) in ${f.workflow}: ${f.rootCause}`,
        evidence: `fingerprint=${f.errorFingerprint} · recurrence=${f.recurrenceCount} · lastSeen=${f.lastSeenAt.slice(0, 16)}`,
        source: FAILURE_EVENT_TYPE,
        sampleSize: f.recurrenceCount,
        businessImpact: isRegression || f.severity === 'CRITICAL' ? 'HIGH' : 'MEDIUM',
        confidence: f.recurrenceCount >= 3 ? 'HIGH' : 'MEDIUM',
        effort: 'MEDIUM',
        priority: isRegression || f.severity === 'CRITICAL' ? 'P0' : 'P1',
        acceptanceCriteria: `Root cause patched in ${f.subsystem}/${f.workflow}, unit regression test added, and 0 recurrences across 2 consecutive cron cycles.`
      });
    }

    // 4b. Stalled audit ladder subsystems (READY without EXECUTED/DELIVERED)
    for (const row of auditLadder) {
      if (row.stages.READY && (!row.stages.EXECUTED || !row.stages.DELIVERED)) {
        addItem({
          id: `imp_ladder_${row.subsystem}`,
          domain: row.subsystem,
          problem: `${row.label} is marked READY but stalled at ${row.lastProvenStage} (0 verified deliveries)`,
          evidence: `${row.evidenceSource} (${row.window}, n=${row.sampleSize})`,
          source: row.evidenceSource,
          sampleSize: row.sampleSize,
          businessImpact: row.subsystem === 'cuelinks_affiliate' || row.subsystem === 'sitefix_razorpay' || row.subsystem === 'buyer_targeting' ? 'HIGH' : 'MEDIUM',
          confidence: 'HIGH',
          effort: 'LOW',
          priority: row.subsystem === 'cuelinks_affiliate' || row.subsystem === 'sitefix_razorpay' ? 'P0' : 'P1',
          acceptanceCriteria: `Observe >= 1 real ${row.label} execution and verified delivery row in ${row.evidenceSource} without synthetic traffic.`
        });
      }
    }

    // 4c. Unmet buyer demand clusters from TargetingAnalyticsEngine (UNDERSERVED_DEMAND)
    const unmetClusters = targetingSnap?.unmetDemand || [];
    for (const cluster of unmetClusters) {
      const slug = sha256Short(`${cluster.category.toLowerCase()}::${(cluster.concern || '').toLowerCase()}`, 12);
      addItem({
        id: `imp_demand_${slug}`,
        domain: 'buyer_targeting',
        problem: `Underserved buyer demand: ${cluster.activeBuyers} active buyer(s) requesting "${cluster.concern || cluster.category}" (${cluster.matchingLiveDeals} live deals)`,
        evidence: `BUYER_WATCHLIST_SUBSCRIPTION vs public_deals (n=${cluster.activeBuyers}${cluster.avgMaxBudgetINR ? `, avgCap=₹${cluster.avgMaxBudgetINR}` : ''})`,
        source: 'TargetingAnalyticsEngine',
        sampleSize: cluster.activeBuyers,
        businessImpact: cluster.matchingLiveDeals === 0 ? 'HIGH' : 'MEDIUM',
        confidence: cluster.activeBuyers >= 3 ? 'HIGH' : 'MEDIUM',
        effort: 'LOW',
        priority: cluster.matchingLiveDeals === 0 ? 'P1' : 'P2',
        acceptanceCriteria: `${cluster.recommendedAction}; verify >= 2 IN_STOCK Cuelinks deals match buyer budget.`
      });
    }

    // 4d. Decisions flagged MODIFY requiring follow-up iteration
    for (const dec of decisions) {
      if (dec.verdict !== 'MODIFY') continue;
      addItem({
        id: `imp_dec_${dec.decisionId}`,
        domain: 'decision_ledger',
        problem: `Decision requires modification: ${dec.decision}`,
        evidence: dec.actualOutcome || dec.evidenceUsed,
        source: DECISION_EVENT_TYPE,
        sampleSize: 1,
        businessImpact: 'MEDIUM',
        confidence: 'MEDIUM',
        effort: 'MEDIUM',
        priority: 'P2',
        acceptanceCriteria: `Apply revised experiment parameters and re-evaluate decision verdict in ledger.`
      });
    }

    const priorityRank = { P0: 0, P1: 1, P2: 2 };
    backlog.sort((a, b) => priorityRank[a.priority] - priorityRank[b.priority]);

    const activeRegressions = failures.filter((f) => f.verificationStatus === 'REGRESSION_DETECTED' || f.recurredAfterFix).length;
    const unresolvedRecurring = failures.filter((f) => f.verificationStatus === 'OPEN' && f.recurrenceCount >= 2).length;
    const fixedCount = failures.filter((f) => f.verificationStatus === 'FIXED' || f.verificationStatus === 'VERIFIED').length;
    const misleadingGreenCount = auditLadder.reduce((acc, r) => acc + r.misleadingGreenWarnings.length, 0);

    return {
      generatedAt: new Date().toISOString(),
      windowDays,
      window: windowLabel,
      source: 'durable_events + automation_execution_log + referral_click_events + commission_records + public_deals + universal_orders + transactions',
      auditLadder,
      misleadingGreenCount,
      failureMemory: {
        source: FAILURE_EVENT_TYPE,
        window: 'all_time_grouped',
        sampleSize: failures.length,
        sampleStatus: failures.length > 0 ? 'OBSERVED' : 'INSUFFICIENT_DATA',
        totalTracked: failures.length,
        activeRegressions,
        unresolvedRecurring,
        fixedCount,
        items: failures.slice(0, 30)
      },
      successMemory: {
        source: SUCCESS_EVENT_TYPE,
        window: windowLabel,
        sampleSize: successes.length,
        sampleStatus: successes.length > 0 ? 'OBSERVED' : 'INSUFFICIENT_DATA',
        items: successes.slice(0, 30)
      },
      decisionLedger: {
        source: DECISION_EVENT_TYPE,
        sampleSize: decisions.length,
        sampleStatus: decisions.length > 0 ? 'OBSERVED' : 'INSUFFICIENT_DATA',
        retiredCount: decisions.filter((d) => d.verdict === 'RETIRE').length,
        repeatCount: decisions.filter((d) => d.verdict === 'REPEAT').length,
        items: decisions.slice(0, 30)
      },
      improvementBacklog: {
        source: 'AutonomousLearningEngine + TargetingAnalyticsEngine',
        sampleSize: backlog.length,
        openCount: backlog.filter((b) => b.status === 'OPEN').length,
        approvedCount: backlog.filter((b) => b.status === 'APPROVED').length,
        verifiedCount: backlog.filter((b) => b.status === 'VERIFIED').length,
        items: backlog.slice(0, 25)
      },
      truthNote:
        'Every audit stage, failure count, success record, and backlog item is computed strictly from persisted database rows. Zero synthetic traffic or fabricated revenue; metrics with n=0 report INSUFFICIENT_DATA.'
    };
  }

  /**
   * Server-side semantic & multimodal search across failure memory, success memory,
   * decision ledger, and improvement backlog powered by `gemini-embedding-2`.
   */
  public async semanticSearchMemory(input: {
    query: string;
    inlineMedia?: { data: string; mimeType: string };
    windowDays?: number;
    topK?: number;
    embedFn?: (contents: any[]) => Promise<number[][]>;
  }): Promise<SemanticSearchResult> {
    const overview = await this.getOverview({ windowDays: input.windowDays ?? 30 });
    const candidates: SemanticSearchCandidate[] = [];

    for (const f of overview.failureMemory.items) {
      candidates.push({
        id: f.failureId,
        kind: 'failure',
        title: `[${f.verificationStatus}] ${f.subsystem} / ${f.workflow}`,
        text: `${f.rootCause} (${f.errorClass}, ${f.recurrenceCount}×)`,
        metadata: { severity: f.severity, recurrenceCount: f.recurrenceCount, verificationStatus: f.verificationStatus }
      });
    }
    for (const s of overview.successMemory.items) {
      candidates.push({
        id: s.successId,
        kind: 'success',
        title: `${s.domain} / ${s.workflowOrCampaign}`,
        text: `Segment ${s.segment} · delivered ${s.delivered} · clicks ${s.attributedClicks} · conv ${s.conversions} · ₹${s.approvedRevenueINR}`,
        metadata: { domain: s.domain, sampleSize: s.sampleSize, confidence: s.confidence }
      });
    }
    for (const d of overview.decisionLedger.items) {
      candidates.push({
        id: d.decisionId,
        kind: 'decision',
        title: `[${d.verdict}] ${d.decision}`,
        text: `${d.evidenceUsed} | Expected: ${d.expectedOutcome}${d.actualOutcome ? ` | Actual: ${d.actualOutcome}` : ''}`,
        metadata: { verdict: d.verdict }
      });
    }
    for (const imp of overview.improvementBacklog.items) {
      candidates.push({
        id: imp.id,
        kind: 'improvement',
        title: `[${imp.priority} ${imp.status}] ${imp.domain}`,
        text: `${imp.problem} — ${imp.evidence}`,
        metadata: { priority: imp.priority, status: imp.status, domain: imp.domain }
      });
    }

    return rankCandidatesWithGeminiEmbeddings({
      query: input.query,
      inlineMedia: input.inlineMedia,
      candidates,
      topK: input.topK ?? 8,
      embedFn: input.embedFn
    });
  }
}
