import { D1RevenueRepository } from '../db/d1-revenue-repository.js';
import { isDemoBusiness } from '../security/public-tenant-guard.js';

export type AdmissionsShadowErrorCode =
  | 'INVALID_INPUT'
  | 'DEMO_BUSINESS_REJECTED'
  | 'TENANT_NOT_FOUND'
  | 'UNSUPPORTED_VERTICAL';

export class AdmissionsShadowError extends Error {
  public readonly code: AdmissionsShadowErrorCode;
  public readonly httpStatus: number;

  constructor(code: AdmissionsShadowErrorCode, message: string, httpStatus: number) {
    super(message);
    this.name = 'AdmissionsShadowError';
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export interface AdmissionsShadowEvaluateInput {
  organizationId: string;
  businessId: string;
  now?: Date | string;
}

export interface SnapshotBusinessMeta {
  organizationId: string;
  businessId: string;
  businessName: string;
  verticalId: string;
  verticalName: string;
  killSwitchActive?: boolean;
  killSwitchReason?: string | null;
}

export interface SnapshotJourneyRow {
  id: string;
  stage: string;
  classification?: string | null;
  firstTouchChannel?: string | null;
  createdAt: string;
  hasActivePipeline?: boolean;
  feeAmountINR?: number | null;
}

export interface SnapshotPipelineRow {
  id: string;
  journeyId?: string | null;
  stage: string;
  ownerAgent?: string | null;
  nextAction?: string | null;
  nextActionAt?: string | null;
  isTest?: number | boolean | null;
  isJunk?: number | boolean | null;
  expectedRevenueINR?: number | null;
  feeAmountINR?: number | null;
}

export interface SnapshotBookingRow {
  id: string;
  slotId?: string | null;
  serviceTitle?: string | null;
  status: string;
  startTime: string;
  endTime?: string | null;
  metadataJson?: string | Record<string, unknown> | null;
  classification?: string | null;
  isTest?: number | boolean | null;
  intakeSource?: string | null;
  feeAmountINR?: number | null;
}

export interface SnapshotApplicationTaskRow {
  id: string;
  orderId: string;
  title?: string | null;
  fulfillmentType: string;
  state: string;
  slaHours?: number | null;
  createdAt: string;
  orderIsTest?: number | boolean | null;
  orderOfferId?: string | null;
  orderAmountMinor?: number | null;
  orderCurrency?: string | null;
  feeAmountINR?: number | null;
}

export interface SnapshotFeeRequestRow {
  id: string;
  offerId?: string | null;
  offerDescription?: string | null;
  amountINR?: number | null;
  currency?: string | null;
  status: string;
  classification?: string | null;
  isTest?: number | boolean | null;
  expiresAt?: string | null;
  createdAt?: string | null;
}

export interface SnapshotUpiClaimRow {
  id: string;
  invoiceRef?: string | null;
  amountINR?: number | null;
  serviceRendered?: string | null;
  status: string;
  claimedAt?: string | null;
  isTest?: number | boolean | null;
}

export interface SnapshotCourseRecordRow {
  offerId: string;
  courseTitle: string;
  recordType: 'ORDER' | 'PAYMENT_REQUEST';
  recordId: string;
  status: string;
}

export interface AdmissionsSnapshot {
  business: SnapshotBusinessMeta;
  now?: Date | string;
  journeys?: SnapshotJourneyRow[];
  pipelineRows?: SnapshotPipelineRow[];
  bookings?: SnapshotBookingRow[];
  applicationTasks?: SnapshotApplicationTaskRow[];
  feeRequests?: SnapshotFeeRequestRow[];
  upiClaims?: SnapshotUpiClaimRow[];
  courseRecords?: SnapshotCourseRecordRow[];
  sourceBreakdownOverride?: Array<{ source: string; count: number }>;
}

export type AdmissionsLeakCategory =
  | 'UNANSWERED_ENQUIRY'
  | 'MISSED_FOLLOW_UP'
  | 'DEMO_CONFIRMATION_DUE'
  | 'DEMO_NO_SHOW'
  | 'OVERDUE_APPLICATION_TASK'
  | 'OVERDUE_FEE_REQUEST'
  | 'UPI_VERIFICATION_REQUIRED';

export interface AdmissionsLeakEvidence {
  table:
    | 'customer_journeys'
    | 'sales_pipeline'
    | 'booking_reservations'
    | 'fulfillment_tasks'
    | 'payment_requests'
    | 'manual_upi_claims';
  recordId: string;
  status: string;
  ageOrDueTime: string;
}

export interface AdmissionsShadowRecommendation {
  category: AdmissionsLeakCategory;
  leakProblem: string;
  evidence: AdmissionsLeakEvidence;
  decision: 'SHADOW_RECOMMENDATION' | 'OWNER_VERIFICATION_REQUIRED';
  recommendedAction: string;
  estimatedQuotaAndCashCostINR: 0;
  verifiedResult: {
    status: 'SHADOW_ONLY';
    verifiedCashINR: 0;
  };
  declaredFeeAmountINR?: number;
}

export interface AdmissionsSourceBreakdownItem {
  source: string;
  count: number;
}

export interface AdmissionsCourseBreakdownItem {
  offerId: string;
  courseTitle: string;
  orderCount: number;
  paymentRequestCount: number;
  totalRealRecords: number;
}

export interface AdmissionsOwnerAssignmentBreakdownItem {
  ownerAssignment: string;
  count: number;
}

export interface AdmissionsFeeAtRiskSummary {
  declaredFeeAtRiskINR: number;
  recordsWithDeclaredFeeCount: number;
  recordsWithoutDeclaredFeeCount: number;
  byCategoryINR: Record<AdmissionsLeakCategory, number>;
}

export interface AdmissionsShadowReport {
  mode: 'SHADOW_ONLY';
  readOnly: true;
  evaluatedAt: string;
  organizationId: string;
  businessId: string;
  businessName: string;
  verticalId: string;
  verticalName: string;
  killSwitchActive: boolean;
  killSwitchReason: string | null;
  counts: {
    unansweredEnquiries: number;
    missedFollowUps: number;
    demoConfirmationsDue: number;
    demoNoShows: number;
    demoConfirmationsAndNoShows: number;
    overdueApplicationTasks: number;
    overdueFeeRequests: number;
    pendingFeeRequests: number;
    upiClaimsAwaitingVerification: number;
    totalActionableLeaks: number;
  };
  recommendations: AdmissionsShadowRecommendation[];
  sourceBreakdown: AdmissionsSourceBreakdownItem[];
  courseBreakdown: AdmissionsCourseBreakdownItem[];
  ownerAssignmentBreakdown: AdmissionsOwnerAssignmentBreakdownItem[];
  excludedUnclassifiedBookingCount: number;
  excludedTestBookingCount: number;
  warnings: string[];
  feeAtRiskSummary: AdmissionsFeeAtRiskSummary;
  externalMessagesSent: 0;
  paymentMutations: 0;
  pipelineMutations: 0;
  revenueMutations: 0;
}

const ENQUIRY_MIN_AGE_MS = 5 * 60 * 1000;
const DEMO_CONFIRMATION_LOOKAHEAD_MS = 2 * 60 * 60 * 1000;
const DEFAULT_TASK_SLA_HOURS = 24;

const TERMINAL_PIPELINE_STAGES = new Set([
  'PAID',
  'ONBOARDED',
  'RETAINED',
  'LOST',
  'CANCELLED',
  'COMPLETED',
  'CLOSED',
  'TEST_QUARANTINED'
]);

const TERMINAL_PAYMENT_REQUEST_STATUSES = new Set([
  'PAID',
  'CAPTURED',
  'SETTLED',
  'CANCELLED',
  'REFUNDED',
  'VOID',
  'TEST_QUARANTINED'
]);

const APPLICATION_FULFILLMENT_TYPE_REGEX =
  /application|document|doc|admission|enrol|kyc|verification|onboarding/i;

const HEALTHCARE_VERTICAL_REGEX =
  /health|dental|clinic|medical|hospital|pharma|ortho|derma|patient/i;

const EDUCATION_VERTICAL_REGEX =
  /education|coaching|training|academy|institute|test[_\s-]?prep|edtech|tuition|bootcamp|upskilling|course/i;

export function isEducationTrainingVertical(
  verticalId?: string | null,
  verticalName?: string | null
): boolean {
  const combined = `${String(verticalId || '').trim()} ${String(verticalName || '').trim()}`.trim();
  if (!combined) return false;
  if (HEALTHCARE_VERTICAL_REGEX.test(combined)) return false;
  return EDUCATION_VERTICAL_REGEX.test(combined);
}

export function parseUtcTimestampMs(value?: string | Date | null): number | null {
  if (value === undefined || value === null) return null;
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  const raw = String(value).trim();
  if (!raw) return null;

  // SQLite datetime('now') produces 'YYYY-MM-DD HH:MM:SS' in UTC without a trailing Z.
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d+)?$/.test(raw)
    ? `${raw.replace(' ', 'T')}Z`
    : raw;

  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

function toIsoOrRaw(value?: string | null, ms?: number | null): string {
  if (ms !== null && ms !== undefined && Number.isFinite(ms)) {
    return new Date(ms).toISOString();
  }
  return String(value || '');
}

function parseJsonObject(value?: string | Record<string, unknown> | null): Record<string, unknown> | null {
  if (!value) return null;
  if (typeof value === 'object' && !Array.isArray(value)) {
    return value;
  }
  if (typeof value !== 'string') return null;
  try {
    const parsed = JSON.parse(value);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return null;
  } catch {
    return null;
  }
}

function normalizeBinaryFlag(value: unknown): 0 | 1 | null {
  if (value === 0 || value === false || value === '0') return 0;
  if (value === 1 || value === true || value === '1') return 1;
  return null;
}

function positiveFiniteInr(value: unknown): number | undefined {
  const num = Number(value);
  if (Number.isFinite(num) && num > 0) {
    return Math.round(num * 100) / 100;
  }
  return undefined;
}

function classifyBookingProvenance(booking: SnapshotBookingRow): 'REAL' | 'TEST' | 'UNCLASSIFIED' {
  const meta = parseJsonObject(booking.metadataJson);
  const rawClassification =
    meta && typeof meta.classification === 'string'
      ? meta.classification.trim().toUpperCase()
      : typeof booking.classification === 'string'
        ? booking.classification.trim().toUpperCase()
        : '';

  const rawIsTest =
    meta && meta.is_test !== undefined
      ? normalizeBinaryFlag(meta.is_test)
      : booking.isTest !== undefined
        ? normalizeBinaryFlag(booking.isTest)
        : null;

  if (rawClassification === 'REAL' && rawIsTest === 0) {
    return 'REAL';
  }
  if (rawClassification === 'TEST' || rawClassification === 'SIMULATED' || rawIsTest === 1) {
    return 'TEST';
  }
  return 'UNCLASSIFIED';
}

function formatAgeMinutesLabel(ageMs: number): string {
  const mins = Math.max(0, Math.floor(ageMs / 60000));
  if (mins < 60) return `age=${mins}m`;
  const hours = Math.floor(mins / 60);
  const remMins = mins % 60;
  return remMins > 0 ? `age=${hours}h${remMins}m` : `age=${hours}h`;
}

function validateSnapshotTenant(business: SnapshotBusinessMeta): void {
  const orgId = String(business?.organizationId || '').trim();
  const bizId = String(business?.businessId || '').trim();
  if (!orgId || !bizId) {
    throw new AdmissionsShadowError(
      'INVALID_INPUT',
      'Both organizationId and businessId are required for admissions shadow evaluation.',
      400
    );
  }
  if (isDemoBusiness(bizId)) {
    throw new AdmissionsShadowError(
      'DEMO_BUSINESS_REJECTED',
      `Business '${bizId}' is a demo/platform identifier and is excluded from admissions shadow evaluation.`,
      404
    );
  }
  if (!isEducationTrainingVertical(business.verticalId, business.verticalName)) {
    throw new AdmissionsShadowError(
      'UNSUPPORTED_VERTICAL',
      `Admissions Shadow Evaluator supports education/coaching/training tenants only (received verticalId='${business.verticalId}', verticalName='${business.verticalName}').`,
      422
    );
  }
}

/**
 * Pure deterministic evaluator shared by both D1 shadow evaluation and anonymized CSV/JSON prospect audits.
 * Never performs DB I/O, never mutates state, never calls external providers, and never emits PII.
 */
export function evaluateAdmissionsSnapshot(snapshot: AdmissionsSnapshot): AdmissionsShadowReport {
  validateSnapshotTenant(snapshot.business);

  const nowMs = parseUtcTimestampMs(snapshot.now ?? new Date()) ?? Date.now();
  const evaluatedAt = new Date(nowMs).toISOString();

  const journeys = snapshot.journeys || [];
  const pipelineRows = snapshot.pipelineRows || [];
  const bookings = snapshot.bookings || [];
  const applicationTasks = snapshot.applicationTasks || [];
  const feeRequests = snapshot.feeRequests || [];
  const upiClaims = snapshot.upiClaims || [];
  const courseRecords = snapshot.courseRecords || [];

  const recommendations: AdmissionsShadowRecommendation[] = [];
  const warnings: string[] = [];

  if (snapshot.business.killSwitchActive) {
    warnings.push(
      `KILL_SWITCH_ACTIVE: Business kill switch is active${snapshot.business.killSwitchReason ? ` (${snapshot.business.killSwitchReason})` : ''}. Shadow report is read-only and zero actions were executed.`
    );
  }

  // Track active non-test, non-junk pipeline journey IDs for NOT EXISTS check
  const activePipelineJourneyIds = new Set<string>();
  const ownerAssignmentCounts = new Map<string, number>();

  for (const row of pipelineRows) {
    const isTest = normalizeBinaryFlag(row.isTest) ?? 0;
    const isJunk = normalizeBinaryFlag(row.isJunk) ?? 0;
    if (isTest !== 0 || isJunk !== 0) continue;

    if (row.journeyId) {
      activePipelineJourneyIds.add(row.journeyId);
    }

    const stage = String(row.stage || '').trim().toUpperCase();
    if (TERMINAL_PIPELINE_STAGES.has(stage)) continue;

    const ownerAssignment = String(row.ownerAgent || '').trim() || 'unassigned';
    ownerAssignmentCounts.set(ownerAssignment, (ownerAssignmentCounts.get(ownerAssignment) || 0) + 1);
  }

  // 1. Unanswered enquiries (customer_journeys REAL, LEAD/QUALIFIED_LEAD, no active sales_pipeline row, >= 5m old)
  let unansweredEnquiries = 0;
  const sourceCounts = new Map<string, number>();

  for (const journey of journeys) {
    const classification = String(journey.classification || '').trim().toUpperCase();
    if (classification !== 'REAL') continue;

    const channel = String(journey.firstTouchChannel || '').trim() || 'UNKNOWN';
    sourceCounts.set(channel, (sourceCounts.get(channel) || 0) + 1);

    const stage = String(journey.stage || '').trim().toUpperCase();
    if (stage !== 'LEAD' && stage !== 'QUALIFIED_LEAD') continue;

    if (journey.hasActivePipeline === true || activePipelineJourneyIds.has(journey.id)) {
      continue;
    }

    const createdMs = parseUtcTimestampMs(journey.createdAt);
    if (createdMs === null) continue;

    const ageMs = nowMs - createdMs;
    if (ageMs < ENQUIRY_MIN_AGE_MS) continue;

    unansweredEnquiries++;
    recommendations.push({
      category: 'UNANSWERED_ENQUIRY',
      leakProblem: `Unanswered REAL enquiry in stage ${stage} without an active pipeline follow-up row.`,
      evidence: {
        table: 'customer_journeys',
        recordId: journey.id,
        status: stage,
        ageOrDueTime: formatAgeMinutesLabel(ageMs)
      },
      decision: 'SHADOW_RECOMMENDATION',
      recommendedAction: 'Assign enquiry to admissions triage queue and log counsellor follow-up SLA (shadow only; no message sent).',
      estimatedQuotaAndCashCostINR: 0,
      verifiedResult: { status: 'SHADOW_ONLY', verifiedCashINR: 0 },
      ...(positiveFiniteInr(journey.feeAmountINR) !== undefined
        ? { declaredFeeAmountINR: positiveFiniteInr(journey.feeAmountINR) }
        : {})
    });
  }

  // 2. Missed counsellor follow-ups (active sales_pipeline, is_test=0, is_junk=0, explicit next_action_at < now, non-terminal)
  let missedFollowUps = 0;
  for (const row of pipelineRows) {
    const isTest = normalizeBinaryFlag(row.isTest) ?? 0;
    const isJunk = normalizeBinaryFlag(row.isJunk) ?? 0;
    if (isTest !== 0 || isJunk !== 0) continue;

    const stage = String(row.stage || '').trim().toUpperCase();
    if (TERMINAL_PIPELINE_STAGES.has(stage)) continue;

    const dueMs = parseUtcTimestampMs(row.nextActionAt);
    if (dueMs === null || dueMs >= nowMs) continue;

    missedFollowUps++;
    const declaredFee =
      positiveFiniteInr(row.feeAmountINR) ?? positiveFiniteInr(row.expectedRevenueINR);
    recommendations.push({
      category: 'MISSED_FOLLOW_UP',
      leakProblem: `Active sales pipeline record in stage ${stage} has an overdue next_action_at timestamp.`,
      evidence: {
        table: 'sales_pipeline',
        recordId: row.id,
        status: stage,
        ageOrDueTime: `dueAt=${toIsoOrRaw(row.nextActionAt, dueMs)}`
      },
      decision: 'SHADOW_RECOMMENDATION',
      recommendedAction: 'Escalate overdue follow-up for owner/staff review (shadow only; no outbound message sent).',
      estimatedQuotaAndCashCostINR: 0,
      verifiedResult: { status: 'SHADOW_ONLY', verifiedCashINR: 0 },
      ...(declaredFee !== undefined ? { declaredFeeAmountINR: declaredFee } : {})
    });
  }

  // 3. Demo/class bookings (strictly metadata_json.classification === 'REAL' && metadata_json.is_test === 0)
  let demoConfirmationsDue = 0;
  let demoNoShows = 0;
  let excludedUnclassifiedBookingCount = 0;
  let excludedTestBookingCount = 0;

  for (const booking of bookings) {
    const provenance = classifyBookingProvenance(booking);
    if (provenance === 'UNCLASSIFIED') {
      excludedUnclassifiedBookingCount++;
      continue;
    }
    if (provenance === 'TEST') {
      excludedTestBookingCount++;
      continue;
    }

    const status = String(booking.status || '').trim().toUpperCase();
    const startMs = parseUtcTimestampMs(booking.startTime);

    if (status === 'NO_SHOW') {
      demoNoShows++;
      recommendations.push({
        category: 'DEMO_NO_SHOW',
        leakProblem: 'Confirmed REAL demo/class booking ended as NO_SHOW without resolution.',
        evidence: {
          table: 'booking_reservations',
          recordId: booking.id,
          status: 'NO_SHOW',
          ageOrDueTime: `startTime=${toIsoOrRaw(booking.startTime, startMs)}`
        },
        decision: 'SHADOW_RECOMMENDATION',
        recommendedAction: 'Prepare demo reschedule offer for owner review (shadow only; no outbound message sent).',
        estimatedQuotaAndCashCostINR: 0,
        verifiedResult: { status: 'SHADOW_ONLY', verifiedCashINR: 0 },
        ...(positiveFiniteInr(booking.feeAmountINR) !== undefined
          ? { declaredFeeAmountINR: positiveFiniteInr(booking.feeAmountINR) }
          : {})
      });
    } else if (
      status === 'PENDING_CONFIRMATION' &&
      startMs !== null &&
      startMs <= nowMs + DEMO_CONFIRMATION_LOOKAHEAD_MS
    ) {
      demoConfirmationsDue++;
      recommendations.push({
        category: 'DEMO_CONFIRMATION_DUE',
        leakProblem: 'REAL demo/class booking is still PENDING_CONFIRMATION within 2 hours of start time or already past start.',
        evidence: {
          table: 'booking_reservations',
          recordId: booking.id,
          status: 'PENDING_CONFIRMATION',
          ageOrDueTime: `startTime=${toIsoOrRaw(booking.startTime, startMs)}`
        },
        decision: 'SHADOW_RECOMMENDATION',
        recommendedAction: 'Confirm demo attendance slot with student/counsellor before session start (shadow only; no message sent).',
        estimatedQuotaAndCashCostINR: 0,
        verifiedResult: { status: 'SHADOW_ONLY', verifiedCashINR: 0 },
        ...(positiveFiniteInr(booking.feeAmountINR) !== undefined
          ? { declaredFeeAmountINR: positiveFiniteInr(booking.feeAmountINR) }
          : {})
      });
    }
  }

  if (excludedUnclassifiedBookingCount > 0) {
    warnings.push(
      `EXCLUDED_UNCLASSIFIED_BOOKINGS: ${excludedUnclassifiedBookingCount} legacy/unclassified booking row(s) lacked provenance (classification='REAL', is_test=0) and were excluded from REAL metrics.`
    );
  }
  if (excludedTestBookingCount > 0) {
    warnings.push(
      `EXCLUDED_TEST_BOOKINGS: ${excludedTestBookingCount} TEST/SIMULATED booking row(s) were excluded from REAL metrics.`
    );
  }

  // 4. Application/document drop-offs (fulfillment_tasks joined to universal_orders with is_test = 0)
  let overdueApplicationTasks = 0;
  for (const task of applicationTasks) {
    const orderIsTest = normalizeBinaryFlag(task.orderIsTest);
    if (orderIsTest !== 0) continue;

    const state = String(task.state || '').trim().toUpperCase();
    if (state !== 'PENDING' && state !== 'IN_PROGRESS' && state !== 'BLOCKED') continue;

    const fType = String(task.fulfillmentType || '').trim();
    if (!APPLICATION_FULFILLMENT_TYPE_REGEX.test(fType)) continue;

    const createdMs = parseUtcTimestampMs(task.createdAt);
    if (createdMs === null) continue;

    const rawSla = Number(task.slaHours);
    const slaHours = Number.isFinite(rawSla) && rawSla >= 0 ? rawSla : DEFAULT_TASK_SLA_HOURS;
    const dueMs = createdMs + slaHours * 3600 * 1000;
    if (dueMs >= nowMs) continue;

    overdueApplicationTasks++;
    const declaredFee =
      positiveFiniteInr(task.feeAmountINR) ??
      (String(task.orderCurrency || 'INR').toUpperCase() === 'INR' &&
      Number(task.orderAmountMinor) > 0
        ? positiveFiniteInr(Number(task.orderAmountMinor) / 100)
        : undefined);

    recommendations.push({
      category: 'OVERDUE_APPLICATION_TASK',
      leakProblem: `Application/document task (${fType}) in state ${state} exceeded its ${slaHours}h SLA.`,
      evidence: {
        table: 'fulfillment_tasks',
        recordId: task.id,
        status: state,
        ageOrDueTime: `dueAt=${new Date(dueMs).toISOString()}`
      },
      decision: 'SHADOW_RECOMMENDATION',
      recommendedAction: 'Flag pending application/document verification for admissions ops follow-up (shadow only).',
      estimatedQuotaAndCashCostINR: 0,
      verifiedResult: { status: 'SHADOW_ONLY', verifiedCashINR: 0 },
      ...(declaredFee !== undefined ? { declaredFeeAmountINR: declaredFee } : {})
    });
  }

  // 5. Fee requests (payment_requests, classification = 'REAL' AND is_test = 0)
  let overdueFeeRequests = 0;
  let pendingFeeRequests = 0;
  for (const req of feeRequests) {
    const classification = String(req.classification || '').trim().toUpperCase();
    const isTest = normalizeBinaryFlag(req.isTest);
    if (classification !== 'REAL' || isTest !== 0) continue;

    const status = String(req.status || '').trim().toUpperCase();
    if (TERMINAL_PAYMENT_REQUEST_STATUSES.has(status)) continue;

    const expiresMs = parseUtcTimestampMs(req.expiresAt);
    if (expiresMs !== null && expiresMs < nowMs) {
      overdueFeeRequests++;
      recommendations.push({
        category: 'OVERDUE_FEE_REQUEST',
        leakProblem: `REAL fee request in status ${status} is past its explicit expires_at deadline.`,
        evidence: {
          table: 'payment_requests',
          recordId: req.id,
          status,
          ageOrDueTime: `expiresAt=${toIsoOrRaw(req.expiresAt, expiresMs)}`
        },
        decision: 'SHADOW_RECOMMENDATION',
        recommendedAction: 'Prepare fee reminder draft for owner approval before reissue (shadow only; no payment link created or sent).',
        estimatedQuotaAndCashCostINR: 0,
        verifiedResult: { status: 'SHADOW_ONLY', verifiedCashINR: 0 },
        ...(positiveFiniteInr(req.amountINR) !== undefined
          ? { declaredFeeAmountINR: positiveFiniteInr(req.amountINR) }
          : {})
      });
    } else {
      pendingFeeRequests++;
    }
  }

  // 6. UPI claims (manual_upi_claims, is_test = 0, PAYMENT_CLAIMED -> OWNER_VERIFICATION_REQUIRED, never cash)
  let upiClaimsAwaitingVerification = 0;
  for (const claim of upiClaims) {
    const isTest = normalizeBinaryFlag(claim.isTest);
    if (isTest !== 0) continue;

    const status = String(claim.status || '').trim().toUpperCase();
    if (status !== 'PAYMENT_CLAIMED') continue;

    upiClaimsAwaitingVerification++;
    const claimedMs = parseUtcTimestampMs(claim.claimedAt);
    recommendations.push({
      category: 'UPI_VERIFICATION_REQUIRED',
      leakProblem: 'Manual UPI claim is in PAYMENT_CLAIMED state and requires owner bank-statement verification (never counted as cash).',
      evidence: {
        table: 'manual_upi_claims',
        recordId: claim.id,
        status: 'PAYMENT_CLAIMED',
        ageOrDueTime: claimedMs !== null
          ? `claimedAt=${new Date(claimedMs).toISOString()}`
          : `claimedAt=${String(claim.claimedAt || 'unknown')}`
      },
      decision: 'OWNER_VERIFICATION_REQUIRED',
      recommendedAction: 'Owner must verify bank credit in statement before confirming cash; zero automated payment mutation performed.',
      estimatedQuotaAndCashCostINR: 0,
      verifiedResult: { status: 'SHADOW_ONLY', verifiedCashINR: 0 },
      ...(positiveFiniteInr(claim.amountINR) !== undefined
        ? { declaredFeeAmountINR: positiveFiniteInr(claim.amountINR) }
        : {})
    });
  }

  // 7. Breakdowns (source, course/offer, ownerAssignment)
  const sourceBreakdown: AdmissionsSourceBreakdownItem[] = snapshot.sourceBreakdownOverride
    ? [...snapshot.sourceBreakdownOverride]
        .filter((s) => s.count > 0)
        .sort((a, b) => b.count - a.count || a.source.localeCompare(b.source))
    : Array.from(sourceCounts.entries())
        .map(([source, count]) => ({ source, count }))
        .sort((a, b) => b.count - a.count || a.source.localeCompare(b.source));

  const courseMap = new Map<string, AdmissionsCourseBreakdownItem>();
  for (const rec of courseRecords) {
    const offerId = String(rec.offerId || '').trim();
    const courseTitle = String(rec.courseTitle || '').trim() || offerId;
    if (!offerId) continue;
    const existing = courseMap.get(offerId) || {
      offerId,
      courseTitle,
      orderCount: 0,
      paymentRequestCount: 0,
      totalRealRecords: 0
    };
    if (rec.recordType === 'ORDER') existing.orderCount++;
    if (rec.recordType === 'PAYMENT_REQUEST') existing.paymentRequestCount++;
    existing.totalRealRecords++;
    courseMap.set(offerId, existing);
  }
  const courseBreakdown = Array.from(courseMap.values()).sort(
    (a, b) => b.totalRealRecords - a.totalRealRecords || a.courseTitle.localeCompare(b.courseTitle)
  );

  const ownerAssignmentBreakdown: AdmissionsOwnerAssignmentBreakdownItem[] = Array.from(
    ownerAssignmentCounts.entries()
  )
    .map(([ownerAssignment, count]) => ({ ownerAssignment, count }))
    .sort((a, b) => b.count - a.count || a.ownerAssignment.localeCompare(b.ownerAssignment));

  const demoConfirmationsAndNoShows = demoConfirmationsDue + demoNoShows;
  const totalActionableLeaks =
    unansweredEnquiries +
    missedFollowUps +
    demoConfirmationsAndNoShows +
    overdueApplicationTasks +
    overdueFeeRequests +
    upiClaimsAwaitingVerification;

  // Fee-at-risk summary strictly from explicit fee amounts declared on detected leak rows
  const byCategoryINR: Record<AdmissionsLeakCategory, number> = {
    UNANSWERED_ENQUIRY: 0,
    MISSED_FOLLOW_UP: 0,
    DEMO_CONFIRMATION_DUE: 0,
    DEMO_NO_SHOW: 0,
    OVERDUE_APPLICATION_TASK: 0,
    OVERDUE_FEE_REQUEST: 0,
    UPI_VERIFICATION_REQUIRED: 0
  };
  let declaredFeeAtRiskINR = 0;
  let recordsWithDeclaredFeeCount = 0;
  let recordsWithoutDeclaredFeeCount = 0;

  for (const rec of recommendations) {
    if (rec.declaredFeeAmountINR !== undefined && rec.declaredFeeAmountINR > 0) {
      declaredFeeAtRiskINR += rec.declaredFeeAmountINR;
      byCategoryINR[rec.category] += rec.declaredFeeAmountINR;
      recordsWithDeclaredFeeCount++;
    } else {
      recordsWithoutDeclaredFeeCount++;
    }
  }
  declaredFeeAtRiskINR = Math.round(declaredFeeAtRiskINR * 100) / 100;
  for (const key of Object.keys(byCategoryINR) as AdmissionsLeakCategory[]) {
    byCategoryINR[key] = Math.round(byCategoryINR[key] * 100) / 100;
  }

  return {
    mode: 'SHADOW_ONLY',
    readOnly: true,
    evaluatedAt,
    organizationId: snapshot.business.organizationId,
    businessId: snapshot.business.businessId,
    businessName: snapshot.business.businessName,
    verticalId: snapshot.business.verticalId,
    verticalName: snapshot.business.verticalName,
    killSwitchActive: Boolean(snapshot.business.killSwitchActive),
    killSwitchReason: snapshot.business.killSwitchReason ?? null,
    counts: {
      unansweredEnquiries,
      missedFollowUps,
      demoConfirmationsDue,
      demoNoShows,
      demoConfirmationsAndNoShows,
      overdueApplicationTasks,
      overdueFeeRequests,
      pendingFeeRequests,
      upiClaimsAwaitingVerification,
      totalActionableLeaks
    },
    recommendations,
    sourceBreakdown,
    courseBreakdown,
    ownerAssignmentBreakdown,
    excludedUnclassifiedBookingCount,
    excludedTestBookingCount,
    warnings,
    feeAtRiskSummary: {
      declaredFeeAtRiskINR,
      recordsWithDeclaredFeeCount,
      recordsWithoutDeclaredFeeCount,
      byCategoryINR
    },
    externalMessagesSent: 0,
    paymentMutations: 0,
    pipelineMutations: 0,
    revenueMutations: 0
  };
}

/**
 * AdmissionsShadowEvaluator
 *
 * Read-only, deterministic Admissions-to-Cash shadow evaluator for independent Indian
 * coaching and training institutes. Uses only D1RevenueRepository async reads on
 * <= 0050 D1 tables. Zero writes, zero external provider calls, zero PII in output.
 */
export class AdmissionsShadowEvaluator {
  private readonly repo: D1RevenueRepository;

  constructor(repo?: D1RevenueRepository) {
    this.repo = repo || D1RevenueRepository.getInstance();
  }

  public static async evaluate(
    input: AdmissionsShadowEvaluateInput,
    repo?: D1RevenueRepository
  ): Promise<AdmissionsShadowReport> {
    return new AdmissionsShadowEvaluator(repo).evaluate(input);
  }

  public async evaluate(input: AdmissionsShadowEvaluateInput): Promise<AdmissionsShadowReport> {
    const organizationId = String(input?.organizationId || '').trim();
    const businessId = String(input?.businessId || '').trim();

    if (!organizationId || !businessId) {
      throw new AdmissionsShadowError(
        'INVALID_INPUT',
        'Both organizationId and businessId are strictly required.',
        400
      );
    }

    if (isDemoBusiness(businessId)) {
      throw new AdmissionsShadowError(
        'DEMO_BUSINESS_REJECTED',
        `Business '${businessId}' is a demo/platform identifier and is excluded from admissions shadow evaluation.`,
        404
      );
    }

    // 1. Resolve business strictly scoped by both id AND organization_id (no fallback)
    const biz = await this.repo.queryOne<any>(
      'businesses',
      `SELECT id, organization_id, name, vertical_id, vertical_name, kill_switch_active, kill_switch_reason
       FROM businesses
       WHERE id = ? AND organization_id = ?
       LIMIT 1`,
      [businessId, organizationId]
    );

    if (!biz) {
      throw new AdmissionsShadowError(
        'TENANT_NOT_FOUND',
        `Business '${businessId}' not found for organization '${organizationId}'.`,
        404
      );
    }

    if (!isEducationTrainingVertical(biz.vertical_id, biz.vertical_name)) {
      throw new AdmissionsShadowError(
        'UNSUPPORTED_VERTICAL',
        `Business '${businessId}' has vertical '${biz.vertical_id}' ('${biz.vertical_name}'), which is not an education/coaching/training vertical.`,
        422
      );
    }

    // 2. Bounded read-only queries against <= 0050 D1 tables (selecting zero PII columns)
    const unansweredJourneyRows = await this.repo.query<any>(
      'customer_journeys',
      `SELECT cj.id, cj.stage, cj.first_touch_channel, cj.classification, cj.created_at
       FROM customer_journeys cj
       WHERE cj.business_id = ?
         AND cj.classification = 'REAL'
         AND UPPER(cj.stage) IN ('LEAD', 'QUALIFIED_LEAD')
         AND NOT EXISTS (
           SELECT 1 FROM sales_pipeline sp
           WHERE sp.journey_id = cj.id
             AND sp.organization_id = ?
             AND sp.business_id = ?
             AND sp.is_test = 0
             AND sp.is_junk = 0
         )
       ORDER BY cj.created_at ASC, cj.id ASC
       LIMIT 200`,
      [businessId, organizationId, businessId]
    );

    const sourceBreakdownRows = await this.repo.query<any>(
      'customer_journeys',
      `SELECT COALESCE(NULLIF(TRIM(first_touch_channel), ''), 'UNKNOWN') AS source, COUNT(*) AS count
       FROM customer_journeys
       WHERE business_id = ?
         AND classification = 'REAL'
       GROUP BY COALESCE(NULLIF(TRIM(first_touch_channel), ''), 'UNKNOWN')
       ORDER BY count DESC, source ASC
       LIMIT 50`,
      [businessId]
    );

    const pipelineRows = await this.repo.query<any>(
      'sales_pipeline',
      `SELECT id, journey_id, stage, owner_agent, next_action, next_action_at,
              expected_revenue_inr, is_test, is_junk
       FROM sales_pipeline
       WHERE organization_id = ?
         AND business_id = ?
         AND is_test = 0
         AND is_junk = 0
         AND UPPER(stage) NOT IN ('PAID', 'ONBOARDED', 'RETAINED', 'LOST', 'CANCELLED', 'COMPLETED', 'CLOSED', 'TEST_QUARANTINED')
       ORDER BY CASE WHEN next_action_at IS NULL OR next_action_at = '' THEN 1 ELSE 0 END ASC, next_action_at ASC, id ASC
       LIMIT 200`,
      [organizationId, businessId]
    );

    const bookingRows = await this.repo.query<any>(
      'booking_reservations',
      `SELECT id, slot_id, service_title, status, start_time, end_time, metadata_json
       FROM booking_reservations
       WHERE organization_id = ?
         AND business_id = ?
       ORDER BY start_time ASC, id ASC
       LIMIT 300`,
      [organizationId, businessId]
    );

    const applicationTaskRows = await this.repo.query<any>(
      'fulfillment_tasks',
      `SELECT ft.id, ft.order_id, ft.title, ft.fulfillment_type, ft.sla_hours, ft.state, ft.created_at,
              uo.is_test AS order_is_test, uo.offer_id AS order_offer_id,
              uo.amount_minor AS order_amount_minor, uo.currency AS order_currency
       FROM fulfillment_tasks ft
       INNER JOIN universal_orders uo
         ON uo.id = ft.order_id
        AND uo.organization_id = ft.organization_id
        AND uo.business_id = ft.business_id
       WHERE ft.organization_id = ?
         AND ft.business_id = ?
         AND uo.is_test = 0
         AND UPPER(ft.state) IN ('PENDING', 'IN_PROGRESS', 'BLOCKED')
       ORDER BY ft.created_at ASC, ft.id ASC
       LIMIT 200`,
      [organizationId, businessId]
    );

    const feeRequestRows = await this.repo.query<any>(
      'payment_requests',
      `SELECT id, offer_id, offer_description, amount_inr, currency, status, classification, is_test, expires_at, created_at
       FROM payment_requests
       WHERE organization_id = ?
         AND business_id = ?
         AND classification = 'REAL'
         AND is_test = 0
         AND UPPER(status) NOT IN ('PAID', 'CAPTURED', 'SETTLED', 'CANCELLED', 'REFUNDED', 'VOID', 'TEST_QUARANTINED')
       ORDER BY CASE WHEN expires_at IS NULL OR expires_at = '' THEN 1 ELSE 0 END ASC, expires_at ASC, id ASC
       LIMIT 200`,
      [organizationId, businessId]
    );

    const upiClaimRows = await this.repo.query<any>(
      'manual_upi_claims',
      `SELECT id, invoice_ref, amount_inr, service_rendered, status, claimed_at, is_test
       FROM manual_upi_claims
       WHERE organization_id = ?
         AND business_id = ?
         AND is_test = 0
         AND status = 'PAYMENT_CLAIMED'
       ORDER BY claimed_at ASC, id ASC
       LIMIT 200`,
      [organizationId, businessId]
    );

    const courseOrderRows = await this.repo.query<any>(
      'universal_orders',
      `SELECT co.id AS offer_id, co.title AS course_title, uo.id AS record_id, uo.status AS status
       FROM customer_offers co
       INNER JOIN universal_orders uo
         ON uo.offer_id = co.id
        AND uo.organization_id = co.organization_id
        AND uo.business_id = co.business_id
       WHERE co.organization_id = ?
         AND co.business_id = ?
         AND uo.is_test = 0
         AND UPPER(uo.status) != 'TEST_QUARANTINED'
       ORDER BY co.title ASC, uo.id ASC
       LIMIT 300`,
      [organizationId, businessId]
    );

    const coursePaymentReqRows = await this.repo.query<any>(
      'payment_requests',
      `SELECT co.id AS offer_id, co.title AS course_title, pr.id AS record_id, pr.status AS status
       FROM customer_offers co
       INNER JOIN payment_requests pr
         ON pr.offer_id = co.id
        AND pr.organization_id = co.organization_id
        AND pr.business_id = co.business_id
       WHERE co.organization_id = ?
         AND co.business_id = ?
         AND pr.classification = 'REAL'
         AND pr.is_test = 0
         AND UPPER(pr.status) != 'TEST_QUARANTINED'
       ORDER BY co.title ASC, pr.id ASC
       LIMIT 300`,
      [organizationId, businessId]
    );

    const snapshot: AdmissionsSnapshot = {
      business: {
        organizationId: biz.organization_id,
        businessId: biz.id,
        businessName: biz.name,
        verticalId: biz.vertical_id,
        verticalName: biz.vertical_name,
        killSwitchActive: Boolean(biz.kill_switch_active),
        killSwitchReason: biz.kill_switch_reason || null
      },
      now: input.now,
      journeys: (unansweredJourneyRows || []).map((r: any) => ({
        id: r.id,
        stage: r.stage,
        classification: r.classification,
        firstTouchChannel: r.first_touch_channel,
        createdAt: r.created_at,
        hasActivePipeline: false
      })),
      sourceBreakdownOverride: (sourceBreakdownRows || []).map((r: any) => ({
        source: String(r.source || 'UNKNOWN'),
        count: Number(r.count || 0)
      })),
      pipelineRows: (pipelineRows || []).map((r: any) => ({
        id: r.id,
        journeyId: r.journey_id,
        stage: r.stage,
        ownerAgent: r.owner_agent,
        nextAction: r.next_action,
        nextActionAt: r.next_action_at,
        expectedRevenueINR: r.expected_revenue_inr,
        isTest: r.is_test,
        isJunk: r.is_junk
      })),
      bookings: (bookingRows || []).map((r: any) => ({
        id: r.id,
        slotId: r.slot_id,
        serviceTitle: r.service_title,
        status: r.status,
        startTime: r.start_time,
        endTime: r.end_time,
        metadataJson: r.metadata_json
      })),
      applicationTasks: (applicationTaskRows || []).map((r: any) => ({
        id: r.id,
        orderId: r.order_id,
        title: r.title,
        fulfillmentType: r.fulfillment_type,
        slaHours: r.sla_hours,
        state: r.state,
        createdAt: r.created_at,
        orderIsTest: r.order_is_test,
        orderOfferId: r.order_offer_id,
        orderAmountMinor: r.order_amount_minor,
        orderCurrency: r.order_currency
      })),
      feeRequests: (feeRequestRows || []).map((r: any) => ({
        id: r.id,
        offerId: r.offer_id,
        offerDescription: r.offer_description,
        amountINR: r.amount_inr,
        currency: r.currency,
        status: r.status,
        classification: r.classification,
        isTest: r.is_test,
        expiresAt: r.expires_at,
        createdAt: r.created_at
      })),
      upiClaims: (upiClaimRows || []).map((r: any) => ({
        id: r.id,
        invoiceRef: r.invoice_ref,
        amountINR: r.amount_inr,
        serviceRendered: r.service_rendered,
        status: r.status,
        claimedAt: r.claimed_at,
        isTest: r.is_test
      })),
      courseRecords: [
        ...(courseOrderRows || []).map((r: any) => ({
          offerId: r.offer_id,
          courseTitle: r.course_title,
          recordType: 'ORDER' as const,
          recordId: r.record_id,
          status: r.status
        })),
        ...(coursePaymentReqRows || []).map((r: any) => ({
          offerId: r.offer_id,
          courseTitle: r.course_title,
          recordType: 'PAYMENT_REQUEST' as const,
          recordId: r.record_id,
          status: r.status
        }))
      ]
    };

    return evaluateAdmissionsSnapshot(snapshot);
  }
}
