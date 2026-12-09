/**
 * Layer 1 & Layer 4 Core State-Machine Contracts, Refinement Types & Runtime Invariants.
 *
 * Designed so illegal states in Outbox dispatch and Revenue Recognition are
 * unrepresentable at compile time and fail closed at runtime.
 */

declare const BRAND: unique symbol;
type Brand<T, Name extends string> = T & { readonly [BRAND]: Name };

export type PositiveInrAmount = Brand<number, 'PositiveInrAmount'>;
export type UtcIsoTimestamp = Brand<string, 'UtcIsoTimestamp'>;
export type VerifiedDeliveryId = Brand<string, 'VerifiedDeliveryId'>;
export type NonEmptyVpa = Brand<string, 'NonEmptyVpa'>;

/**
 * Compile-time exhaustiveness guard for discriminated unions.
 */
export function assertNever(value: never, context = 'Unexpected variant'): never {
  throw new Error(`EXHAUSTIVENESS_VIOLATION (${context}): ${JSON.stringify(value)}`);
}

export function parsePositiveInrAmount(value: unknown): PositiveInrAmount | null {
  if (typeof value !== 'number' && typeof value !== 'string') return null;
  const num = Number(value);
  if (!Number.isFinite(num) || num <= 0) return null;
  return num as PositiveInrAmount;
}

export function parseUtcIsoTimestamp(value: unknown): UtcIsoTimestamp | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|[+-]\d{2}:\d{2})$/.test(trimmed)) {
    return null;
  }
  const ms = Date.parse(trimmed);
  if (!Number.isFinite(ms)) return null;
  return trimmed as UtcIsoTimestamp;
}

const INVALID_DELIVERY_ID_LITERALS = new Set(['0', '-1', 'null', 'undefined', 'nan', 'false', 'none']);

export function parseVerifiedDeliveryId(value: unknown): VerifiedDeliveryId | null {
  if (typeof value !== 'string' && typeof value !== 'number') return null;
  const trimmed = String(value).trim();
  if (!trimmed || trimmed.length > 256) return null;
  if (INVALID_DELIVERY_ID_LITERALS.has(trimmed.toLowerCase())) return null;
  if (/^-\d+$/.test(trimmed)) return null;
  return trimmed as VerifiedDeliveryId;
}

export function parseNonEmptyVpa(value: unknown): NonEmptyVpa | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!/^[a-zA-Z0-9._-]{2,128}@[a-zA-Z0-9.-]{2,64}$/.test(trimmed)) {
    return null;
  }
  return trimmed as NonEmptyVpa;
}

// ============================================================================
// 1. Outbox State-Machine Contract (MultiChannelOutbox)
// ============================================================================

export type OutboxLifecycleState = 'PENDING' | 'RESERVED' | 'SENT' | 'FAILED_RETRYABLE' | 'DEAD_LETTER';

export type OutboxTransitionCommand =
  | { to: 'PENDING'; nextRetryAt?: string | null }
  | { to: 'RESERVED'; reservedAt: string }
  | { to: 'SENT'; deliveryId?: string | null }
  | { to: 'FAILED_RETRYABLE'; lastError: string; nextRetryAt?: string | null }
  | { to: 'DEAD_LETTER'; lastError: string; nextRetryAt?: null };

export class OutboxTransitionError extends Error {
  public readonly code: string;
  public readonly fromState: OutboxLifecycleState | 'UNKNOWN';
  public readonly toState: OutboxLifecycleState;

  constructor(
    code: string,
    fromState: OutboxLifecycleState | 'UNKNOWN',
    toState: OutboxLifecycleState,
    message: string
  ) {
    super(`${code} (${fromState} -> ${toState}): ${message}`);
    this.name = 'OutboxTransitionError';
    this.code = code;
    this.fromState = fromState;
    this.toState = toState;
  }
}

const ALLOWED_OUTBOX_TRANSITIONS: Readonly<Record<OutboxLifecycleState, readonly OutboxLifecycleState[]>> = {
  PENDING: ['RESERVED', 'SENT', 'FAILED_RETRYABLE', 'DEAD_LETTER'],
  RESERVED: ['SENT', 'FAILED_RETRYABLE', 'DEAD_LETTER'],
  FAILED_RETRYABLE: ['RESERVED', 'SENT', 'FAILED_RETRYABLE', 'DEAD_LETTER'],
  // Terminal states: SENT can never be re-dispatched; DEAD_LETTER can never bypass compliance
  SENT: [],
  DEAD_LETTER: []
};

export interface OutboxTransitionValidationContext {
  fromState: OutboxLifecycleState | null | undefined;
  toState: OutboxLifecycleState;
  operationType?: string | null;
  deliveryId?: string | null;
  lastError?: string | null;
  nextRetryAt?: string | null;
}

export interface ValidatedOutboxPatch {
  state: OutboxLifecycleState;
  deliveryId?: string;
  lastError?: string;
  nextRetryAt?: string | null;
}

/**
 * Enforces Outbox state-machine preconditions and postconditions:
 * 1. SENT and DEAD_LETTER are strictly terminal (cannot transition to any state).
 * 2. channel_deal_card cannot enter SENT without a verified non-empty deliveryId.
 * 3. DEAD_LETTER requires a non-empty reason and forces nextRetryAt = null.
 * 4. FAILED_RETRYABLE requires a non-empty lastError.
 */
export function validateOutboxTransition(ctx: OutboxTransitionValidationContext): ValidatedOutboxPatch {
  const from = ctx.fromState ?? null;
  if (from !== null) {
    const allowedTargets = ALLOWED_OUTBOX_TRANSITIONS[from];
    if (!allowedTargets || !allowedTargets.includes(ctx.toState)) {
      throw new OutboxTransitionError(
        'ILLEGAL_OUTBOX_TRANSITION',
        from,
        ctx.toState,
        `Terminal or invalid state transition blocked (${from} -> ${ctx.toState}).`
      );
    }
  }

  switch (ctx.toState) {
    case 'SENT': {
      const parsedDelivery = parseVerifiedDeliveryId(ctx.deliveryId);
      if (ctx.operationType === 'channel_deal_card' && !parsedDelivery) {
        throw new OutboxTransitionError(
          'UNVERIFIED_DELIVERY_ID',
          from ?? 'UNKNOWN',
          'SENT',
          'channel_deal_card cannot transition to SENT without a verified non-empty deliveryId.'
        );
      }
      return {
        state: 'SENT',
        ...(parsedDelivery ? { deliveryId: parsedDelivery } : {}),
        nextRetryAt: null
      };
    }
    case 'DEAD_LETTER': {
      const reason = typeof ctx.lastError === 'string' ? ctx.lastError.trim() : '';
      if (!reason) {
        throw new OutboxTransitionError(
          'DEAD_LETTER_REASON_REQUIRED',
          from ?? 'UNKNOWN',
          'DEAD_LETTER',
          'DEAD_LETTER transition requires a non-empty compliance or failure reason.'
        );
      }
      return {
        state: 'DEAD_LETTER',
        lastError: reason,
        nextRetryAt: null
      };
    }
    case 'FAILED_RETRYABLE': {
      const reason = typeof ctx.lastError === 'string' ? ctx.lastError.trim() : '';
      if (!reason) {
        throw new OutboxTransitionError(
          'RETRY_ERROR_REASON_REQUIRED',
          from ?? 'UNKNOWN',
          'FAILED_RETRYABLE',
          'FAILED_RETRYABLE transition requires a non-empty lastError.'
        );
      }
      return {
        state: 'FAILED_RETRYABLE',
        lastError: reason,
        ...(ctx.nextRetryAt !== undefined ? { nextRetryAt: ctx.nextRetryAt } : {})
      };
    }
    case 'RESERVED': {
      return { state: 'RESERVED' };
    }
    case 'PENDING': {
      return {
        state: 'PENDING',
        ...(ctx.nextRetryAt !== undefined ? { nextRetryAt: ctx.nextRetryAt } : {})
      };
    }
    default:
      return assertNever(ctx.toState, 'validateOutboxTransition');
  }
}

// ============================================================================
// 2. Payment / Revenue Recognition Invariant Contract
// ============================================================================

export type PaymentRecognitionRecord =
  | {
      kind: 'TEST_SANDBOX';
      orderId: string;
      amountINR: number;
    }
  | {
      kind: 'PAYMENT_CLAIMED';
      claimId: string;
      utr: string;
      amountINR: number;
    }
  | {
      kind: 'LIVE_CAPTURED';
      orderId: string;
      providerPaymentId: string;
      amountINR: number;
    }
  | {
      kind: 'BANK_VERIFIED';
      claimId: string;
      bankReference: string;
      amountINR: number;
    };

export class RevenueInvariantError extends Error {
  public readonly code: string;
  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = 'RevenueInvariantError';
    this.code = code;
  }
}

/**
 * Computes recognized bank-verified / live-captured cash INR for a single payment record.
 * Exhaustively guarantees TEST_SANDBOX and PAYMENT_CLAIMED ALWAYS return strictly 0.
 */
export function computeRecognizedCashINR(record: PaymentRecognitionRecord): number {
  switch (record.kind) {
    case 'TEST_SANDBOX':
      return 0;
    case 'PAYMENT_CLAIMED':
      return 0;
    case 'LIVE_CAPTURED': {
      const paymentId = parseVerifiedDeliveryId(record.providerPaymentId);
      const amount = parsePositiveInrAmount(record.amountINR);
      if (!paymentId || amount === null) {
        throw new RevenueInvariantError(
          'INVALID_LIVE_CAPTURE_EVIDENCE',
          'LIVE_CAPTURED requires a verified providerPaymentId and positive finite amountINR.'
        );
      }
      return amount;
    }
    case 'BANK_VERIFIED': {
      const bankRef = parseVerifiedDeliveryId(record.bankReference);
      const amount = parsePositiveInrAmount(record.amountINR);
      if (!bankRef || amount === null) {
        throw new RevenueInvariantError(
          'INVALID_BANK_VERIFICATION_EVIDENCE',
          'BANK_VERIFIED requires a verified bankReference and positive finite amountINR.'
        );
      }
      return amount;
    }
    default:
      return assertNever(record, 'computeRecognizedCashINR');
  }
}

export function assertRevenueRecognitionInvariant(
  records: readonly PaymentRecognitionRecord[],
  reportedCashReceivedINR: number
): void {
  if (!Number.isFinite(reportedCashReceivedINR) || reportedCashReceivedINR < 0) {
    throw new RevenueInvariantError(
      'NEGATIVE_OR_NONFINITE_CASH',
      `Reported cashReceivedINR must be a non-negative finite number (got ${reportedCashReceivedINR}).`
    );
  }
  const expectedCash = records.reduce((sum, rec) => sum + computeRecognizedCashINR(rec), 0);
  if (Math.abs(reportedCashReceivedINR - expectedCash) > 0.001) {
    throw new RevenueInvariantError(
      'UNVERIFIED_REVENUE_RECOGNITION',
      `Reported cashReceivedINR (₹${reportedCashReceivedINR}) disagrees with verified evidence total (₹${expectedCash}).`
    );
  }
}
