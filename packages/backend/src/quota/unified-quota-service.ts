/**
 * UnifiedQuotaService — Central authoritative quota, rate limit, and budget service.
 *
 * Implements Spec §§ 8, 9, 10, 11, 12, 13, 14, 26, 27, 31, 32:
 *
 * 1. Single source of truth: Consolidates QuotaManager & UniversalLockManager.
 * 2. Quota Reservation Model:
 *      reserve(provider, priority, units) -> execute -> reconcile(actualUnits)
 * 3. Tavily Calendar Month Reset:
 *      Resets on the 1st of each calendar month at 00:00:00 UTC (not rolling 30 days).
 *      Cap: 800 credits/mo application safety cap (from 1,000 provider allowance).
 * 4. Gemini Limits:
 *      providerLimit is UNKNOWN until verified.
 *      applicationSafetyLimit = 1,200 requests/day.
 *      Tracks provider reset metadata without assuming UTC.
 * 5. Priority Buckets:
 *      P0: 40% (Payment, Customer, Lead, Appointment)
 *      P1: 25% (Sales, Offer, Follow-up)
 *      P2: 20% (Experiment, Learning)
 *      P3: 10% (Research, Prospect Discovery)
 *      P4: 5%  (Content, Analysis)
 * 6. Idle wakes consume Gemini = 0, Tavily = 0.
 */

import { getDb } from '../db/client.js';
import { D1RevenueRepository } from '../db/d1-revenue-repository.js';
import { isProduction, isPlaceholderCredential } from '../config/env.js';

export type QuotaPriority = 'P0' | 'P1' | 'P2' | 'P3' | 'P4';
export type ProviderName = 'GEMINI' | 'TAVILY';

export type AutonomousProvider =
  | 'google_custom_search'
  | 'google_suggest'
  | 'google_pagespeed'
  | 'google_indexing'
  | 'gemini_flash'
  | 'brevo_mcp'
  | 'tavily_search'
  | 'cuelinks_v3'
  | 'youtube_upload';

export type QuotaWindowType = 'PT_DAY' | 'UTC_DAY' | 'UTC_MONTH' | 'UTC_HOUR';

export interface ProviderQuotaLedgerRecord {
  provider: AutonomousProvider | string;
  window_key: string;
  configured_status: string;
  cap_limit: number;
  safety_reserve: number;
  used_count: number;
  reserved_count: number;
  failed_count: number;
  last_reset_at: string;
  next_reset_at?: string;
  circuit_breaker_state: 'CLOSED' | 'OPEN' | 'HALF_OPEN';
  last_error?: string;
}

export interface ProviderQuotaReservationResult {
  allowed: boolean;
  reservationId?: string;
  provider: AutonomousProvider;
  windowKey: string;
  reservedUnits: number;
  remaining: number;
  reason?: string;
}

export function getSharedDailyQuotaCaps(): {
  geminiDailyCap: number;
  tavilyDailyCap: number;
  tavilyMonthlyCap: number;
} {
  const overrideSigned = String(process.env.OWNER_QUOTA_OVERRIDE_SIGNED || '').trim() === 'true';
  const rawGemini = Number(process.env.GEMINI_DAILY_CAP || process.env.GEMINI_APPLICATION_LIMIT || 5);
  const rawTavily = Number(process.env.TAVILY_DAILY_CAP || 2);
  const geminiDailyCap = overrideSigned
    ? Math.max(1, Number.isFinite(rawGemini) ? rawGemini : 5)
    : Math.max(1, Math.min(5, Number.isFinite(rawGemini) ? rawGemini : 5));
  const tavilyDailyCap = overrideSigned
    ? Math.max(1, Number.isFinite(rawTavily) ? rawTavily : 2)
    : Math.max(1, Math.min(2, Number.isFinite(rawTavily) ? rawTavily : 2));
  const rawMonthly = Number(process.env.TAVILY_MONTHLY_CAP || process.env.TAVILY_APPLICATION_LIMIT || tavilyDailyCap * 30);
  const tavilyMonthlyCap = overrideSigned
    ? Math.max(1, Number.isFinite(rawMonthly) ? rawMonthly : tavilyDailyCap * 30)
    : Math.max(1, Math.min(tavilyDailyCap * 30, Number.isFinite(rawMonthly) ? rawMonthly : tavilyDailyCap * 30));
  return { geminiDailyCap, tavilyDailyCap, tavilyMonthlyCap };
}

const SHARED_QUOTA_CAPS = getSharedDailyQuotaCaps();

export const AUTONOMOUS_PROVIDER_SPECS: Record<AutonomousProvider, { windowType: QuotaWindowType; capLimit: number; safetyReserve: number }> = {
  google_custom_search: { windowType: 'PT_DAY', capLimit: 60, safetyReserve: 10 },
  google_suggest: { windowType: 'UTC_DAY', capLimit: 80, safetyReserve: 8 },
  google_pagespeed: { windowType: 'PT_DAY', capLimit: 40, safetyReserve: 5 },
  google_indexing: { windowType: 'PT_DAY', capLimit: 180, safetyReserve: 20 },
  gemini_flash: { windowType: 'PT_DAY', capLimit: SHARED_QUOTA_CAPS.geminiDailyCap, safetyReserve: 1 },
  brevo_mcp: { windowType: 'UTC_DAY', capLimit: 200, safetyReserve: 20 },
  tavily_search: { windowType: 'UTC_DAY', capLimit: SHARED_QUOTA_CAPS.tavilyDailyCap, safetyReserve: 0 },
  cuelinks_v3: { windowType: 'UTC_HOUR', capLimit: 1, safetyReserve: 0 },
  youtube_upload: { windowType: 'PT_DAY', capLimit: 100, safetyReserve: 10 }
};

export interface QuotaReservation {
  reservationId: string;
  allowed: boolean;
  provider: ProviderName;
  priority: QuotaPriority;
  reservedUnits: number;
  reason: string;
  mode: 'NORMAL' | 'CONSERVATIVE' | 'LOCKED' | 'BLOCKED';
  createdAt: number;
}

export interface ProviderQuotaStatus {
  provider: ProviderName;
  providerLimit: number | null;
  providerLimitStatus: 'PROVIDER_LIMIT_VERIFIED' | 'PROVIDER_LIMIT_UNKNOWN';
  applicationLimit: number;
  used: number;
  remainingAllowance: number;
  safetyReserve: number;
  isLocked: boolean;
  lockReason?: string;
  calendarMonth?: string;
  lastReset: string;
  nextReset: string;
  mode: 'NORMAL' | 'CONSERVATIVE' | 'LOCKED';
}

export interface AutomationHealthSummary {
  organizationId: string;
  status: 'AUTONOMY_ONLINE' | 'NO_EXTERNAL_ACTION_YET' | 'AUTONOMY_BLOCKED' | 'AUTONOMY_PAUSED';
  lastSuccessfulWake?: string;
  lastSuccessfulExternalAction?: string;
  lastSuccessfulRevenueAction?: string;
  lastAttemptedExternalAction?: string;
  lastFailedExternalAction?: string;
  lastSandboxAction?: string;
  lastBlockedAuthorization?: string;
  consecutiveWakeFailures: number;
  consecutiveActionFailures: number;
  providerFailures: Record<string, number>;
  quotaLocks: string[];
  authorizationBlocks: number;
  totalWakes: number;
  totalExternalActions: number;
}

export class UnifiedQuotaService {
  private static instance: UnifiedQuotaService;
  private activeReservations: Map<string, QuotaReservation> = new Map();
  private activeProviderReservations: Map<string, { provider: AutonomousProvider; windowKey: string; units: number }> = new Map();
  private d1Repo = D1RevenueRepository.getInstance();

  private constructor() {
    this.ensureInitialized();
  }

  public static getInstance(): UnifiedQuotaService {
    if (!UnifiedQuotaService.instance) {
      UnifiedQuotaService.instance = new UnifiedQuotaService();
    }
    return UnifiedQuotaService.instance;
  }

  public static resetInstanceForTesting(): void {
    UnifiedQuotaService.instance = undefined as any;
  }

  /**
   * Returns current calendar month string e.g. "2026-09"
   */
  public static getCurrentCalendarMonth(): string {
    const now = new Date();
    const y = now.getUTCFullYear();
    const m = String(now.getUTCMonth() + 1).padStart(2, '0');
    return `${y}-${m}`;
  }

  /**
   * Returns 1st of next calendar month 00:00:00 UTC (Spec § 10)
   */
  public static getNextCalendarMonthReset(): string {
    const now = new Date();
    const y = now.getUTCFullYear();
    const m = now.getUTCMonth();
    const nextMonth = new Date(Date.UTC(y, m + 1, 1, 0, 0, 0, 0));
    return nextMonth.toISOString();
  }

  public static getPacificDateKey(d = new Date()): string {
    return new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(d);
  }

  public static getUtcDateKey(d = new Date()): string {
    return d.toISOString().slice(0, 10);
  }

  public static getUtcMonthKey(d = new Date()): string {
    return d.toISOString().slice(0, 7);
  }

  public static getUtcHourKey(d = new Date()): string {
    return d.toISOString().slice(0, 13);
  }

  public static computeWindowKey(windowType: QuotaWindowType, d = new Date()): string {
    switch (windowType) {
      case 'PT_DAY':
        return UnifiedQuotaService.getPacificDateKey(d);
      case 'UTC_DAY':
        return UnifiedQuotaService.getUtcDateKey(d);
      case 'UTC_MONTH':
        return UnifiedQuotaService.getUtcMonthKey(d);
      case 'UTC_HOUR':
        return UnifiedQuotaService.getUtcHourKey(d);
    }
  }

  public ensureInitialized(): void {
    try {
      const db = getDb();
      const now = new Date().toISOString();
      const monthKey = UnifiedQuotaService.getCurrentCalendarMonth();
      const nextMonthReset = UnifiedQuotaService.getNextCalendarMonthReset();

      // Ensure multi-provider atomic quota ledger table exists
      db.exec(`
        CREATE TABLE IF NOT EXISTS provider_quota_ledger (
          provider TEXT NOT NULL,
          window_key TEXT NOT NULL,
          window_type TEXT NOT NULL DEFAULT 'UTC_DAY',
          configured_status TEXT NOT NULL DEFAULT 'CONFIGURED',
          cap_limit INTEGER NOT NULL,
          safety_reserve INTEGER NOT NULL DEFAULT 0,
          used_count INTEGER NOT NULL DEFAULT 0,
          reserved_count INTEGER NOT NULL DEFAULT 0,
          failed_count INTEGER NOT NULL DEFAULT 0,
          last_reset_at TEXT NOT NULL DEFAULT (datetime('now')),
          next_reset_at TEXT,
          circuit_breaker_state TEXT NOT NULL DEFAULT 'CLOSED',
          last_error TEXT,
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now')),
          PRIMARY KEY (provider, window_key)
        );
      `);

      const geminiAppLimit = parseInt(process.env.GEMINI_APPLICATION_LIMIT || '1200', 10);
      const tavilyAppLimit = parseInt(process.env.TAVILY_APPLICATION_LIMIT || '800', 10);

      // Gemini row: providerLimit = NULL (UNKNOWN until verified from provider headers)
      const gemini = db.prepare(`SELECT id FROM provider_quota_state WHERE provider = 'GEMINI'`).get();
      if (!gemini) {
        db.prepare(`
          INSERT INTO provider_quota_state (
            id, provider, provider_limit, application_limit, requests_today,
            credits_consumed_month, rate_limit_responses, is_locked,
            last_reset, next_reset, reset_window_hours, updated_at
          ) VALUES (
            'gemini', 'GEMINI', NULL, ?, 0,
            0, 0, 0,
            ?, ?, 24, ?
          )
        `).run(geminiAppLimit, now, new Date(Date.now() + 24 * 3600 * 1000).toISOString(), now);
      }

      // Tavily row: providerLimit = NULL (UNKNOWN until verified from official docs), calendar month reset
      const tavily = db.prepare(`SELECT id FROM provider_quota_state WHERE provider = 'TAVILY'`).get();
      if (!tavily) {
        db.prepare(`
          INSERT INTO provider_quota_state (
            id, provider, provider_limit, application_limit, requests_today,
            credits_consumed_month, credits_estimated_remaining, rate_limit_responses, is_locked,
            last_reset, next_reset, reset_window_hours, updated_at
          ) VALUES (
            'tavily', 'TAVILY', NULL, ?, 0,
            0, ?, 0, 0,
            ?, ?, 720, ?
          )
        `).run(tavilyAppLimit, tavilyAppLimit, monthKey, nextMonthReset, now);
      }
    } catch {
      // test runner database swaps
    }
  }

  private checkAndPerformReset(row: any): any {
    const db = getDb();
    const now = new Date();

    if (row.provider === 'TAVILY') {
      // Spec § 10: Reset on first day of calendar month
      const currentMonth = UnifiedQuotaService.getCurrentCalendarMonth();
      const isNewMonth = row.last_reset && !row.last_reset.startsWith(currentMonth);
      const nextResetDate = new Date(row.next_reset || 0);

      if (now >= nextResetDate || isNewMonth) {
        const nextResetStr = UnifiedQuotaService.getNextCalendarMonthReset();
        db.prepare(`
          UPDATE provider_quota_state
          SET credits_consumed_month = 0, credits_estimated_remaining = 800,
              is_locked = 0, lock_reason = NULL,
              last_reset = ?, next_reset = ?, updated_at = ?
          WHERE id = ?
        `).run(currentMonth, nextResetStr, now.toISOString(), row.id);

        return db.prepare(`SELECT * FROM provider_quota_state WHERE id = ?`).get(row.id);
      }
      return row;
    }

    if (row.provider === 'GEMINI') {
      const nextReset = new Date(row.next_reset || 0);
      if (now >= nextReset) {
        const nextResetStr = new Date(now.getTime() + (row.reset_window_hours || 24) * 3600 * 1000).toISOString();
        db.prepare(`
          UPDATE provider_quota_state
          SET requests_today = 0, is_locked = 0, lock_reason = NULL,
              last_reset = ?, next_reset = ?, updated_at = ?
          WHERE id = ?
        `).run(now.toISOString(), nextResetStr, now.toISOString(), row.id);

        return db.prepare(`SELECT * FROM provider_quota_state WHERE id = ?`).get(row.id);
      }
      return row;
    }

    return row;
  }

  /**
   * Spec § 9: QUOTA RESERVATION MODEL
   * Reserves capacity prior to dispatching outbound provider calls.
   */
  public reserve(
    provider: ProviderName,
    priority: QuotaPriority,
    estimatedUnits = 1,
    purpose: string = 'api_call'
  ): QuotaReservation {
    this.ensureInitialized();
    const db = getDb();
    const reservationId = `resv_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;

    let row = db.prepare(`SELECT * FROM provider_quota_state WHERE provider = ?`).get(provider) as any;
    if (!row) {
      return {
        reservationId,
        allowed: false,
        provider,
        priority,
        reservedUnits: 0,
        reason: `PROVIDER_UNINITIALIZED: ${provider}`,
        mode: 'BLOCKED',
        createdAt: Date.now()
      };
    }

    row = this.checkAndPerformReset(row);

    if (row.is_locked) {
      return {
        reservationId,
        allowed: false,
        provider,
        priority,
        reservedUnits: 0,
        reason: `QUOTA_LOCKED: ${row.lock_reason || 'Provider cap reached'}`,
        mode: 'LOCKED',
        createdAt: Date.now()
      };
    }

    if (provider === 'GEMINI') {
      const appLimit = row.application_limit || 1200; // Local protective cap
      const usedToday = row.requests_today || 0;
      const remaining = Math.max(0, appLimit - usedToday);

      if (remaining <= 0 || remaining < estimatedUnits) {
        this.lockProvider('GEMINI', 'Application safety limit reached (1,200 requests/day protected)');
        return {
          reservationId,
          allowed: false,
          provider,
          priority,
          reservedUnits: 0,
          reason: 'APPLICATION_SAFETY_LIMIT_REACHED: Daily safety limit reached',
          mode: 'LOCKED',
          createdAt: Date.now()
        };
      }

      // Spec § 12: Request budget priority enforcement
      // P3/P4 are blocked if quota remaining is below 10% reserve for P0/P1 revenue operations
      if (remaining < appLimit * 0.1 && (priority === 'P3' || priority === 'P4')) {
        return {
          reservationId,
          allowed: false,
          provider,
          priority,
          reservedUnits: 0,
          reason: 'RESERVED_FOR_REVENUE_ACTIONS: Remaining quota protected for P0/P1 operations',
          mode: 'CONSERVATIVE',
          createdAt: Date.now()
        };
      }

      const reservation: QuotaReservation = {
        reservationId,
        allowed: true,
        provider,
        priority,
        reservedUnits: estimatedUnits,
        reason: 'RESERVATION_GRANTED',
        mode: 'NORMAL',
        createdAt: Date.now()
      };
      this.activeReservations.set(reservationId, reservation);
      return reservation;
    }

    if (provider === 'TAVILY') {
      const appLimit = row.application_limit || 800; // 800 credits/mo
      const creditsUsed = row.credits_consumed_month || 0;
      const remaining = Math.max(0, appLimit - creditsUsed);

      if (creditsUsed >= appLimit || remaining < estimatedUnits) {
        this.lockProvider('TAVILY', 'Monthly application credit cap (800 credits) reached');
        return {
          reservationId,
          allowed: false,
          provider,
          priority,
          reservedUnits: 0,
          reason: 'MONTHLY_CREDIT_CAP_REACHED: Locked until 1st of next month',
          mode: 'LOCKED',
          createdAt: Date.now()
        };
      }

      // At 80% (640 credits): conservative mode
      const isConservative = creditsUsed >= appLimit * 0.8;
      if (isConservative && (priority === 'P3' || priority === 'P4')) {
        return {
          reservationId,
          allowed: false,
          provider,
          priority,
          reservedUnits: 0,
          reason: 'CONSERVATIVE_MODE_ACTIVE: 80% credit cap reached; low-priority research paused',
          mode: 'CONSERVATIVE',
          createdAt: Date.now()
        };
      }

      const reservation: QuotaReservation = {
        reservationId,
        allowed: true,
        provider,
        priority,
        reservedUnits: estimatedUnits,
        reason: 'RESERVATION_GRANTED',
        mode: isConservative ? 'CONSERVATIVE' : 'NORMAL',
        createdAt: Date.now()
      };
      this.activeReservations.set(reservationId, reservation);
      return reservation;
    }

    return {
      reservationId,
      allowed: false,
      provider,
      priority,
      reservedUnits: 0,
      reason: 'UNKNOWN_PROVIDER',
      mode: 'BLOCKED',
      createdAt: Date.now()
    };
  }

  /**
   * Spec § 9: Reconciles actual usage after provider execution.
   */
  public reconcile(
    reservationId: string,
    actualUnits: number,
    success: boolean,
    resetWindowMs?: number,
    isRateLimit = false,
    options?: {
      actionType?: string;
      priority?: string;
      error?: string;
      query?: string;
      url?: string;
      skipLog?: boolean;
      isAuthError?: boolean;
      model?: string;
      statusCode?: number;
      failureFingerprint?: string;
      skipGuardUpdate?: boolean;
    }
  ): void {
    const resv = this.activeReservations.get(reservationId);
    this.activeReservations.delete(reservationId);

    const provider: ProviderName = resv?.provider || 'GEMINI';
    this.recordRequest(provider, success, actualUnits, resetWindowMs, isRateLimit, options);
  }

  /**
   * Synchronous check (used by ARO observe step & tests).
   */
  public canMakeRequest(provider: ProviderName, priority: QuotaPriority, purpose: string) {
    const res = this.reserve(provider, priority, 1, purpose);
    if (res.allowed) {
      // Release immediate reservation for check-only callers
      this.activeReservations.delete(res.reservationId);
    }
    const status = this.getStatus()[provider];
    return {
      allowed: res.allowed,
      reason: res.reason,
      provider,
      remainingAllowance: status?.remainingAllowance ?? 0,
      budgetBucketRemaining: status?.remainingAllowance ?? 0,
      mode: res.mode
    };
  }

  public async canMakeRequestAsync(provider: ProviderName, priority: QuotaPriority, purpose: string) {
    await this.syncFromD1Async();
    return this.canMakeRequest(provider, priority, purpose);
  }

  public async syncFromD1Async(): Promise<void> {
    if (!this.d1Repo.isRemoteD1ReadAllowed()) return;
    try {
      const rows = await this.d1Repo.query('provider_quota_state', `SELECT * FROM provider_quota_state LIMIT 50`);
      if (Array.isArray(rows) && rows.length > 0) {
        const db = getDb();
        for (const row of rows) {
          db.prepare(`
            INSERT INTO provider_quota_state (
              id, provider, provider_limit, application_limit, requests_today,
              credits_consumed_month, credits_estimated_remaining, rate_limit_responses,
              successful_requests, failed_requests, is_locked, lock_reason,
              last_reset, next_reset, reset_window_hours, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(provider) DO UPDATE SET
              requests_today = excluded.requests_today,
              credits_consumed_month = excluded.credits_consumed_month,
              credits_estimated_remaining = excluded.credits_estimated_remaining,
              rate_limit_responses = excluded.rate_limit_responses,
              successful_requests = excluded.successful_requests,
              failed_requests = excluded.failed_requests,
              is_locked = excluded.is_locked,
              lock_reason = excluded.lock_reason,
              last_reset = excluded.last_reset,
              next_reset = excluded.next_reset,
              updated_at = excluded.updated_at
          `).run(
            row.id, row.provider, row.provider_limit, row.application_limit, row.requests_today,
            row.credits_consumed_month, row.credits_estimated_remaining, row.rate_limit_responses,
            row.successful_requests || 0, row.failed_requests || 0, row.is_locked, row.lock_reason,
            row.last_reset, row.next_reset, row.reset_window_hours, row.updated_at
          );
        }
      }
    } catch (err: any) {
      console.warn(`[UnifiedQuotaService] syncFromD1Async error: ${err.message}`);
    }
  }

  public logCall(
    provider: ProviderName,
    actionType: string,
    priority: string,
    units: number,
    success: boolean,
    isRateLimit: boolean,
    error?: string,
    query?: string,
    url?: string
  ): void {
    const id = `call_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
    const sql = `
      INSERT INTO provider_call_logs (
        id, provider, action_type, priority, units, success, is_rate_limit, error, query, url, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    `;
    const params = [
      id,
      provider,
      actionType,
      priority,
      units,
      success ? 1 : 0,
      isRateLimit ? 1 : 0,
      error || null,
      query || null,
      url || null
    ];
    if (isProduction()) {
      this.d1Repo.executeWrite('provider_call_logs', sql, params).catch(() => {});
    }
    try {
      getDb().prepare(sql).run(...params);
    } catch {}
  }

  public recordRequest(
    provider: ProviderName,
    success: boolean,
    creditsConsumed = 1,
    resetWindowMs?: number,
    isRateLimit = false,
    options?: {
      actionType?: string;
      priority?: string;
      error?: string;
      query?: string;
      url?: string;
      skipLog?: boolean;
      isAuthError?: boolean;
      model?: string;
      statusCode?: number;
      failureFingerprint?: string;
      skipGuardUpdate?: boolean;
    }
  ): void {
    this.ensureInitialized();
    const db = getDb();
    const now = new Date().toISOString();

    const row = db.prepare(`SELECT * FROM provider_quota_state WHERE provider = ?`).get(provider) as any;
    if (!row) return;

    let nextReset = row.next_reset;
    if (resetWindowMs && resetWindowMs > 0) {
      nextReset = new Date(Date.now() + resetWindowMs).toISOString();
    }

    if (provider === 'GEMINI') {
      const unitsConsumed = success
        ? Math.max(1, Number.isFinite(creditsConsumed) ? creditsConsumed : 1)
        : Math.max(0, Number.isFinite(creditsConsumed) ? creditsConsumed : 0);
      const newRequests = (row.requests_today || 0) + unitsConsumed;
      const successful = (row.successful_requests || 0) + (success ? 1 : 0);
      const failed = (row.failed_requests || 0) + (success ? 0 : 1);
      const rateLimits = (row.rate_limit_responses || 0) + (isRateLimit ? 1 : 0);

      db.prepare(`
        UPDATE provider_quota_state
        SET requests_today = ?, successful_requests = ?, failed_requests = ?,
            rate_limit_responses = ?, last_successful_request = IIF(?, ?, last_successful_request),
            last_rate_limit = IIF(?, ?, last_rate_limit), next_reset = ?, updated_at = ?
        WHERE provider = ?
      `).run(
        newRequests, successful, failed, rateLimits,
        success ? 1 : 0, now,
        isRateLimit ? 1 : 0, now,
        nextReset, now, provider
      );

      if (isProduction()) {
        this.d1Repo.executeWrite(
          'provider_quota_state',
          `UPDATE provider_quota_state
           SET requests_today = requests_today + ?,
               successful_requests = successful_requests + ?,
               failed_requests = failed_requests + ?,
               rate_limit_responses = rate_limit_responses + ?,
               last_successful_request = IIF(?, ?, last_successful_request),
               last_rate_limit = IIF(?, ?, last_rate_limit),
               next_reset = COALESCE(?, next_reset),
               updated_at = ?
           WHERE provider = 'GEMINI'`,
          [
            unitsConsumed, success ? 1 : 0, success ? 0 : 1, isRateLimit ? 1 : 0,
            success ? 1 : 0, now,
            isRateLimit ? 1 : 0, now,
            nextReset || null, now
          ]
        ).catch(() => {});
      }

      // Mirror Gemini execution into provider_quota_ledger ('gemini_flash') so multi-provider telemetry stays unified
      try {
        const gfSpec = AUTONOMOUS_PROVIDER_SPECS.gemini_flash;
        const gfWindowKey = UnifiedQuotaService.computeWindowKey(gfSpec.windowType);
        const gfInsertSql = `
          INSERT INTO provider_quota_ledger (
            provider, window_key, window_type, configured_status, cap_limit, safety_reserve,
            used_count, reserved_count, failed_count, last_reset_at, next_reset_at, circuit_breaker_state
          ) VALUES ('gemini_flash', ?, ?, 'CONFIGURED', ?, ?, 0, 0, 0, datetime('now'), datetime('now', '+1 day'), 'CLOSED')
          ON CONFLICT(provider, window_key) DO NOTHING;
        `;
        const gfUpdateSql = `
          UPDATE provider_quota_ledger
          SET used_count = used_count + ?,
              failed_count = failed_count + ?,
              updated_at = datetime('now')
          WHERE provider = 'gemini_flash' AND window_key = ?;
        `;
        const usedInc = success ? unitsConsumed : 0;
        const failInc = success ? 0 : 1;
        db.prepare(gfInsertSql).run(gfWindowKey, gfSpec.windowType, gfSpec.capLimit, gfSpec.safetyReserve);
        db.prepare(gfUpdateSql).run(usedInc, failInc, gfWindowKey);
        if (isProduction() || this.d1Repo.isRemoteD1Configured()) {
          this.d1Repo.executeWrite('provider_quota_ledger', gfInsertSql, [
            gfWindowKey, gfSpec.windowType, gfSpec.capLimit, gfSpec.safetyReserve
          ]).then(() =>
            this.d1Repo.executeWrite('provider_quota_ledger', gfUpdateSql, [usedInc, failInc, gfWindowKey])
          ).catch(() => {});
        }
        if (!options?.skipGuardUpdate) {
          this.recordGeminiQuotaGuardExecution({
            success,
            model: options?.model || 'gemini-3.8-flash',
            error: success
              ? null
              : (options?.error || (options?.isAuthError ? 'API_KEY_INVALID' : (isRateLimit ? 'QUOTA_EXHAUSTED' : 'GEMINI_REQUEST_FAILED'))),
            isAuthError: Boolean(options?.isAuthError),
            isUnavailable: !success && isRateLimit,
            isQuotaExhausted: !success && isRateLimit,
            statusCode: options?.statusCode,
            failureFingerprint: options?.failureFingerprint || null,
            checkedAt: now
          }).catch(() => {});
        }
      } catch {}
    } else if (provider === 'TAVILY') {
      const credits = (row.credits_consumed_month || 0) + creditsConsumed;
      const appLimit = row.application_limit || 800;
      const remaining = Math.max(0, appLimit - credits);
      const successful = (row.successful_requests || 0) + (success ? 1 : 0);
      const failed = (row.failed_requests || 0) + (success ? 0 : 1);
      const rateLimits = (row.rate_limit_responses || 0) + (isRateLimit ? 1 : 0);

      db.prepare(`
        UPDATE provider_quota_state
        SET credits_consumed_month = ?, credits_estimated_remaining = ?,
            successful_requests = ?, failed_requests = ?, rate_limit_responses = ?,
            last_successful_request = IIF(?, ?, last_successful_request),
            last_rate_limit = IIF(?, ?, last_rate_limit), updated_at = ?
        WHERE provider = ?
      `).run(
        credits, remaining, successful, failed, rateLimits,
        success ? 1 : 0, now,
        isRateLimit ? 1 : 0, now,
        now, provider
      );

      if (isProduction()) {
        this.d1Repo.executeWrite(
          'provider_quota_state',
          `UPDATE provider_quota_state
           SET credits_consumed_month = credits_consumed_month + ?,
               credits_estimated_remaining = MAX(0, application_limit - (credits_consumed_month + ?)),
               successful_requests = successful_requests + ?,
               failed_requests = failed_requests + ?,
               rate_limit_responses = rate_limit_responses + ?,
               last_successful_request = IIF(?, ?, last_successful_request),
               last_rate_limit = IIF(?, ?, last_rate_limit),
               updated_at = ?
           WHERE provider = 'TAVILY'`,
          [
            creditsConsumed, creditsConsumed,
            success ? 1 : 0, success ? 0 : 1, isRateLimit ? 1 : 0,
            success ? 1 : 0, now,
            isRateLimit ? 1 : 0, now,
            now
          ]
        ).catch(() => {});
      }
    }

    if (!options?.skipLog) {
      this.logCall(
        provider,
        options?.actionType || 'api_request',
        options?.priority || 'P3',
        creditsConsumed,
        success,
        isRateLimit,
        options?.error,
        options?.query,
        options?.url
      );
    }
  }

  public recordProviderMetadata(provider: ProviderName, verifiedLimit: number, resetWindowMs?: number): void {
    this.ensureInitialized();
    const db = getDb();
    const nextReset = resetWindowMs ? new Date(Date.now() + resetWindowMs).toISOString() : undefined;

    db.prepare(`
      UPDATE provider_quota_state
      SET provider_limit = ?, next_reset = COALESCE(?, next_reset), updated_at = datetime('now')
      WHERE provider = ?
    `).run(verifiedLimit, nextReset || null, provider);
  }

  public lockProvider(provider: ProviderName, reason: string): void {
    this.ensureInitialized();
    const db = getDb();
    const now = new Date().toISOString();
    db.prepare(`
      UPDATE provider_quota_state
      SET is_locked = 1, lock_reason = ?, updated_at = ?
      WHERE provider = ?
    `).run(reason, now, provider);

    if (isProduction()) {
      this.d1Repo.executeWrite(
        'provider_quota_state',
        `UPDATE provider_quota_state SET is_locked = 1, lock_reason = ?, updated_at = ? WHERE provider = ?`,
        [reason, now, provider]
      ).catch(() => {});
    }
  }

  public unlockProvider(provider: ProviderName): void {
    this.ensureInitialized();
    const db = getDb();
    const now = new Date().toISOString();
    db.prepare(`
      UPDATE provider_quota_state
      SET is_locked = 0, lock_reason = NULL, updated_at = ?
      WHERE provider = ?
    `).run(now, provider);

    if (isProduction()) {
      this.d1Repo.executeWrite(
        'provider_quota_state',
        `UPDATE provider_quota_state SET is_locked = 0, lock_reason = NULL, updated_at = ? WHERE provider = ?`,
        [now, provider]
      ).catch(() => {});
    }
  }

  public getStatus(): Record<ProviderName, ProviderQuotaStatus> {
    this.ensureInitialized();
    const db = getDb();
    const rows = db.prepare(`SELECT * FROM provider_quota_state`).all() as any[];

    const result: any = {};
    for (const r of rows) {
      const checked = this.checkAndPerformReset(r);
      const provider = checked.provider as ProviderName;
      const used = provider === 'GEMINI' ? checked.requests_today : checked.credits_consumed_month;
      const appLimit = checked.application_limit;
      const remaining = Math.max(0, appLimit - used);
      const isConservative = provider === 'TAVILY' && used >= appLimit * 0.8;
      const limitStatus = checked.provider_limit ? 'PROVIDER_LIMIT_VERIFIED' : 'PROVIDER_LIMIT_UNKNOWN';

      result[provider] = {
        provider,
        providerLimit: checked.provider_limit,
        providerLimitStatus: limitStatus,
        applicationLimit: appLimit,
        used,
        remainingAllowance: remaining,
        safetyReserve: (checked.provider_limit || appLimit) - appLimit,
        isLocked: checked.is_locked === 1,
        lockReason: checked.lock_reason || undefined,
        calendarMonth: provider === 'TAVILY' ? UnifiedQuotaService.getCurrentCalendarMonth() : undefined,
        lastReset: checked.last_reset,
        nextReset: checked.next_reset,
        mode: checked.is_locked ? 'LOCKED' : isConservative ? 'CONSERVATIVE' : 'NORMAL'
      };
    }
    return result;
  }

  // ────────────────────────────────────────────────────────────────────────────
  // AUTOMATION HEALTH (Spec § 21 & § 32)
  // ────────────────────────────────────────────────────────────────────────────

  public recordWake(orgId: string, success: boolean, err?: string): void {
    const db = getDb();
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO automation_health (
        organization_id, last_successful_wake, consecutive_wake_failures, total_wakes, updated_at
      ) VALUES (?, IIF(?, ?, NULL), IIF(?, 0, 1), 1, ?)
      ON CONFLICT(organization_id) DO UPDATE SET
        total_wakes = total_wakes + 1,
        last_successful_wake = IIF(?, ?, last_successful_wake),
        consecutive_wake_failures = IIF(?, 0, consecutive_wake_failures + 1),
        updated_at = ?
    `).run(orgId, success ? 1 : 0, now, success ? 1 : 0, now, success ? 1 : 0, now, success ? 1 : 0, now);
  }

  public recordExternalAction(orgId: string, success: boolean, isRevenueAction = false, err?: string): void {
    const db = getDb();
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO automation_health (
        organization_id, last_successful_external_action, last_successful_revenue_action,
        consecutive_action_failures, total_external_actions, updated_at
      ) VALUES (?, IIF(?, ?, NULL), IIF(?, ?, NULL), IIF(?, 0, 1), 1, ?)
      ON CONFLICT(organization_id) DO UPDATE SET
        total_external_actions = total_external_actions + 1,
        last_successful_external_action = IIF(?, ?, last_successful_external_action),
        last_successful_revenue_action = IIF(?, ?, last_successful_revenue_action),
        consecutive_action_failures = IIF(?, 0, consecutive_action_failures + 1),
        updated_at = ?
    `).run(
      orgId,
      success ? 1 : 0, now,
      success && isRevenueAction ? 1 : 0, now,
      success ? 1 : 0, now,
      success ? 1 : 0, now,
      success && isRevenueAction ? 1 : 0, now,
      success ? 1 : 0, now
    );
  }

  public recordAttemptedAction(orgId: string, classification: 'SANDBOX_ACTION' | 'BLOCKED_AUTHORIZATION' | 'FAILED_EXTERNAL'): void {
    const db = getDb();
    const now = new Date().toISOString();

    if (classification === 'BLOCKED_AUTHORIZATION') {
      db.prepare(`
        INSERT INTO automation_health (organization_id, authorization_blocks, updated_at)
        VALUES (?, 1, ?)
        ON CONFLICT(organization_id) DO UPDATE SET
          authorization_blocks = authorization_blocks + 1,
          updated_at = ?
      `).run(orgId, now, now);
    }
  }

  public getHealthSummary(orgId: string): AutomationHealthSummary {
    const db = getDb();
    const row = db.prepare(`SELECT * FROM automation_health WHERE organization_id = ?`).get(orgId) as any;

    const lockedProviders = (db.prepare(`
      SELECT provider FROM provider_quota_state WHERE is_locked = 1
    `).all() as any[]).map(p => p.provider);

    const hasExecutedExternal = Boolean(row?.last_successful_external_action);
    const hasWake = Boolean(row?.last_successful_wake);

    let status: 'AUTONOMY_ONLINE' | 'NO_EXTERNAL_ACTION_YET' | 'AUTONOMY_BLOCKED' | 'AUTONOMY_PAUSED' = 'AUTONOMY_ONLINE';
    if (!hasExecutedExternal && hasWake) {
      status = 'NO_EXTERNAL_ACTION_YET';
    } else if (lockedProviders.length >= 2 || (row?.consecutive_wake_failures || 0) >= 5) {
      status = 'AUTONOMY_BLOCKED';
    }

    return {
      organizationId: orgId,
      status,
      lastSuccessfulWake: row?.last_successful_wake || undefined,
      lastSuccessfulExternalAction: row?.last_successful_external_action || undefined,
      lastSuccessfulRevenueAction: row?.last_successful_revenue_action || undefined,
      consecutiveWakeFailures: row?.consecutive_wake_failures || 0,
      consecutiveActionFailures: row?.consecutive_action_failures || 0,
      providerFailures: JSON.parse(row?.provider_failures_json || '{}'),
      quotaLocks: lockedProviders,
      authorizationBlocks: row?.authorization_blocks || 0,
      totalWakes: row?.total_wakes || 0,
      totalExternalActions: row?.total_external_actions || 0
    };
  }

  /**
   * Automatic provider usage sync (Daily Cron / On-Demand).
   * Calls GET https://api.tavily.com/usage (Doc: https://docs.tavily.com/documentation/api-reference/endpoint/usage)
   * If FIRECRAWL_API_KEY is configured: calls GET https://api.firecrawl.dev/v2/team/credit-usage (Doc: https://docs.firecrawl.dev/api-reference/endpoint/credit-usage)
   * Writes result to provider_quota_state with source 'PROVIDER_API'.
   * If difference > 10%, records a DRIFT row in provider_drift_records.
   * If free plan returns 403, records NO_USAGE_API_FREE_PLAN.
   */
  public async syncProviderUsage(): Promise<{
    tavily: { status: string; usage?: number; limit?: number; driftPercent?: number; driftDetected?: boolean; error?: string };
    firecrawl?: { status: string; usage?: number; error?: string };
  }> {
    const db = getDb();
    const result: any = {
      tavily: { status: 'UNKNOWN' }
    };

    // 1. TAVILY USAGE CHECK
    // Doc: https://docs.tavily.com/documentation/api-reference/endpoint/usage
    const tavilyKey = process.env.TAVILY_API_KEY;
    if (!tavilyKey || isPlaceholderCredential(tavilyKey)) {
      result.tavily = { status: 'SKIPPED_NO_KEY' };
    } else {
      try {
        const res = await fetch('https://api.tavily.com/usage', {
          method: 'GET',
          headers: {
            'Authorization': `Bearer ${tavilyKey}`,
            'Accept': 'application/json'
          },
          signal: AbortSignal.timeout(30000)
        });

        if (res.status === 403) {
          const bodyText = await res.text().catch(() => '');
          db.prepare(`
            UPDATE provider_quota_state
            SET source = 'PROVIDER_API', unlogged_reason = 'NO_USAGE_API_FREE_PLAN', updated_at = datetime('now')
            WHERE provider = 'TAVILY'
          `).run();
          if (isProduction()) {
            await this.d1Repo.executeWrite(
              'provider_quota_state',
              `UPDATE provider_quota_state SET source = 'PROVIDER_API', unlogged_reason = 'NO_USAGE_API_FREE_PLAN', updated_at = datetime('now') WHERE provider = 'TAVILY'`,
              []
            ).catch(() => {});
          }
          result.tavily = { status: 'NO_USAGE_API_FREE_PLAN', error: bodyText };
        } else if (!res.ok) {
          result.tavily = { status: `HTTP_${res.status}`, error: await res.text().catch(() => '') };
        } else {
          const data = (await res.json()) as any;
          const usage = typeof data?.key?.usage === 'number'
            ? data.key.usage
            : (typeof data?.account?.plan_usage === 'number' ? data.account.plan_usage : (typeof data?.usage === 'number' ? data.usage : 0));
          const limit = typeof data?.key?.limit === 'number'
            ? data.key.limit
            : (typeof data?.account?.plan_limit === 'number' ? data.account.plan_limit : 1000);

          const current = db.prepare(`SELECT * FROM provider_quota_state WHERE provider = 'TAVILY'`).get() as any;
          const localCount = current?.credits_consumed_month || 0;
          const drift = Math.abs(usage - localCount);
          const driftPercent = localCount > 0 ? (drift / localCount) * 100 : (usage > 0 ? 100 : 0);
          const driftDetected = driftPercent > 10;

          if (driftDetected) {
            const driftId = `drift_tavily_${Date.now()}`;
            const details = JSON.stringify({
              docUrl: 'https://docs.tavily.com/documentation/api-reference/endpoint/usage',
              localCount,
              providerUsage: usage,
              limit,
              driftPercent: Number(driftPercent.toFixed(2))
            });
            const driftSql = `
              INSERT INTO provider_drift_records (id, provider, local_count, provider_count, drift_percentage, status, details_json, created_at)
              VALUES (?, 'TAVILY', ?, ?, ?, 'DRIFT_DETECTED', ?, datetime('now'))
            `;
            db.prepare(driftSql).run(driftId, localCount, usage, driftPercent, details);
            if (isProduction()) {
              await this.d1Repo.executeWrite('provider_drift_records', driftSql, [driftId, localCount, usage, driftPercent, details]).catch(() => {});
            }
          }

          const appLimit = Math.floor(limit * 0.7); // 70% free allowance cap rule
          const unlogged = Math.max(0, usage - localCount);
          const remainingCredits = Math.max(0, appLimit - usage);
          const updateSql = `
            UPDATE provider_quota_state
            SET credits_consumed_month = ?,
                credits_estimated_remaining = ?,
                provider_limit = ?,
                application_limit = ?,
                source = 'PROVIDER_API',
                limit_source = 'PROVIDER_API',
                unlogged_credits = ?,
                unlogged_reason = ?,
                updated_at = datetime('now')
            WHERE provider = 'TAVILY'
          `;
          const updateParams = [usage, remainingCredits, limit, appLimit, unlogged, driftDetected ? 'PROVIDER_API_DRIFT_SYNC' : 'PROVIDER_API_SYNC'];
          db.prepare(updateSql).run(...updateParams);
          if (isProduction()) {
            await this.d1Repo.executeWrite('provider_quota_state', updateSql, updateParams).catch(() => {});
          }

          result.tavily = {
            status: 'SUCCESS',
            usage,
            limit,
            driftPercent: Number(driftPercent.toFixed(2)),
            driftDetected
          };
        }
      } catch (err: any) {
        result.tavily = { status: 'ERROR', error: err.message };
      }
    }

    // 2. FIRECRAWL USAGE CHECK
    // Doc: https://docs.firecrawl.dev/api-reference/endpoint/credit-usage
    const firecrawlKey = process.env.FIRECRAWL_API_KEY;
    if (firecrawlKey && !isPlaceholderCredential(firecrawlKey)) {
      try {
        const fcRes = await fetch('https://api.firecrawl.dev/v2/team/credit-usage', {
          method: 'GET',
          headers: {
            'Authorization': `Bearer ${firecrawlKey}`,
            'Accept': 'application/json'
          },
          signal: AbortSignal.timeout(30000)
        });

        if (fcRes.status === 403) {
          const bodyText = await fcRes.text().catch(() => '');
          const fc403Sql = `
            INSERT INTO provider_quota_state (
              id, provider, source, limit_source, unlogged_reason, updated_at
            ) VALUES ('firecrawl', 'FIRECRAWL', 'PROVIDER_API', 'ASSUMPTION', 'NO_USAGE_API_FREE_PLAN', datetime('now'))
            ON CONFLICT(id) DO UPDATE SET
              source = 'PROVIDER_API',
              unlogged_reason = 'NO_USAGE_API_FREE_PLAN',
              updated_at = datetime('now')
          `;
          db.prepare(fc403Sql).run();
          if (isProduction()) {
            await this.d1Repo.executeWrite('provider_quota_state', fc403Sql).catch(() => {});
          }
          result.firecrawl = { status: 'NO_USAGE_API_FREE_PLAN', error: bodyText };
        } else if (!fcRes.ok) {
          result.firecrawl = { status: `HTTP_${fcRes.status}`, error: await fcRes.text().catch(() => '') };
        } else {
          const fcData = (await fcRes.json()) as any;
          const totalCredits = fcData?.data?.total_credits_allocated ?? fcData?.total_credits_allocated ?? fcData?.data?.totalCredits ?? fcData?.totalCredits ?? null;
          const remainingCredits = fcData?.data?.remaining_credits ?? fcData?.remaining_credits ?? fcData?.data?.remainingCredits ?? fcData?.remainingCredits ?? null;
          const appLimit = typeof totalCredits === 'number' ? Math.floor(totalCredits * 0.7) : null;
          const usedCredits = (typeof totalCredits === 'number' && typeof remainingCredits === 'number') ? Math.max(0, totalCredits - remainingCredits) : 0;

          if (typeof totalCredits === 'number') {
            const fcSql = `
              INSERT INTO provider_quota_state (
                id, provider, provider_limit, application_limit, credits_consumed_month,
                credits_estimated_remaining, source, limit_source, updated_at
              ) VALUES ('firecrawl', 'FIRECRAWL', ?, ?, ?, ?, 'PROVIDER_API', 'PROVIDER_API', datetime('now'))
              ON CONFLICT(id) DO UPDATE SET
                provider_limit = excluded.provider_limit,
                application_limit = excluded.application_limit,
                credits_consumed_month = excluded.credits_consumed_month,
                credits_estimated_remaining = excluded.credits_estimated_remaining,
                source = 'PROVIDER_API',
                limit_source = 'PROVIDER_API',
                unlogged_reason = NULL,
                updated_at = datetime('now')
            `;
            const fcParams = [totalCredits, appLimit, usedCredits, remainingCredits];
            db.prepare(fcSql).run(...fcParams);
            if (isProduction()) {
              await this.d1Repo.executeWrite('provider_quota_state', fcSql, fcParams).catch(() => {});
            }
          }
          result.firecrawl = { status: 'SUCCESS', data: fcData, allowance: totalCredits, remaining: remainingCredits };
        }
      } catch (err: any) {
        result.firecrawl = { status: 'ERROR', error: err.message };
      }
    }

    return result;
  }

  /**
   * V5.4 Centralized Atomic D1/SQLite Quota Ledger Reservation
   * Follows EVALUATE -> RESERVE -> EXECUTE -> RECONCILE.
   * On any D1 or SQLite ledger error, fails closed (allowed: false).
   */
  public async reserveProviderQuota(
    provider: AutonomousProvider,
    units: number = 1
  ): Promise<ProviderQuotaReservationResult> {
    const spec = AUTONOMOUS_PROVIDER_SPECS[provider];
    if (!spec) {
      return {
        allowed: false,
        provider,
        windowKey: 'UNKNOWN',
        reservedUnits: 0,
        remaining: 0,
        reason: `UNKNOWN_PROVIDER: '${provider}' has no defined quota specification`
      };
    }

    const windowKey = UnifiedQuotaService.computeWindowKey(spec.windowType);
    const db = getDb();

    try {
      this.ensureInitialized();

      // 1. Ensure row exists in SQLite and D1
      const windowType = spec.windowType || 'UTC_DAY';
      const insertSql = `
        INSERT INTO provider_quota_ledger (
          provider, window_key, window_type, configured_status, cap_limit, safety_reserve,
          used_count, reserved_count, failed_count, last_reset_at, next_reset_at, circuit_breaker_state
        ) VALUES (?, ?, ?, 'CONFIGURED', ?, ?, 0, 0, 0, datetime('now'), datetime('now', '+1 day'), 'CLOSED')
        ON CONFLICT(provider, window_key) DO NOTHING;
      `;

      if (isProduction() || this.d1Repo.isRemoteD1Configured()) {
        await this.d1Repo.executeWrite('provider_quota_ledger', insertSql, [
          provider,
          windowKey,
          windowType,
          spec.capLimit,
          spec.safetyReserve
        ]);
      }
      db.prepare(insertSql).run(provider, windowKey, windowType, spec.capLimit, spec.safetyReserve);

      // Special check: Tavily has a strict daily cap (RESTRICTIONS.md: 2/day default)
      if (provider === 'tavily_search') {
        const dailyKey = UnifiedQuotaService.getUtcDateKey();
        const { tavilyDailyCap } = getSharedDailyQuotaCaps();
        const dailyInsertSql = `
          INSERT INTO provider_quota_ledger (
            provider, window_key, window_type, configured_status, cap_limit, safety_reserve,
            used_count, reserved_count, failed_count, last_reset_at, next_reset_at, circuit_breaker_state
          ) VALUES ('tavily_search_daily', ?, 'UTC_DAY', 'CONFIGURED', ?, 0, 0, 0, 0, datetime('now'), datetime('now', '+1 day'), 'CLOSED')
          ON CONFLICT(provider, window_key) DO NOTHING;
        `;
        if (isProduction() || this.d1Repo.isRemoteD1Configured()) {
          await this.d1Repo.executeWrite('provider_quota_ledger', dailyInsertSql, [dailyKey, tavilyDailyCap]);
        }
        db.prepare(dailyInsertSql).run(dailyKey, tavilyDailyCap);

        const dailyReserveSql = `
          UPDATE provider_quota_ledger
          SET reserved_count = reserved_count + ?, updated_at = datetime('now')
          WHERE provider = 'tavily_search_daily' AND window_key = ?
            AND circuit_breaker_state = 'CLOSED'
            AND (used_count + reserved_count + ?) <= cap_limit;
        `;
        let dailyUpdated = false;
        if (isProduction() || this.d1Repo.isRemoteD1Configured()) {
          const res = await this.d1Repo.executeWrite('provider_quota_ledger', dailyReserveSql, [units, dailyKey, units]);
          dailyUpdated = ((res as any)?.rowsAffected ?? (res as any)?.meta?.changes ?? 0) > 0;
          if (dailyUpdated) {
            db.prepare(`
              UPDATE provider_quota_ledger
              SET reserved_count = reserved_count + ?, updated_at = datetime('now')
              WHERE provider = 'tavily_search_daily' AND window_key = ?
            `).run(units, dailyKey);
          }
        } else {
          const res = db.prepare(dailyReserveSql).run(units, dailyKey, units);
          dailyUpdated = res.changes > 0;
        }
        if (!dailyUpdated) {
          return {
            allowed: false,
            provider,
            windowKey: dailyKey,
            reservedUnits: 0,
            remaining: 0,
            reason: 'TAVILY_DAILY_LIMIT_EXHAUSTED: Daily 20 credit limit reached'
          };
        }
      }

      // 2. Atomic reservation update
      const updateSql = `
        UPDATE provider_quota_ledger
        SET reserved_count = reserved_count + ?, updated_at = datetime('now')
        WHERE provider = ? AND window_key = ?
          AND circuit_breaker_state = 'CLOSED'
          AND (used_count + reserved_count + ?) <= cap_limit;
      `;

      let updated = false;
      if (isProduction() || this.d1Repo.isRemoteD1Configured()) {
        const res = await this.d1Repo.executeWrite('provider_quota_ledger', updateSql, [units, provider, windowKey, units]);
        updated = ((res as any)?.rowsAffected ?? (res as any)?.meta?.changes ?? 0) > 0;
      } else {
        const res = db.prepare(updateSql).run(units, provider, windowKey, units);
        updated = res.changes > 0;
      }

      if (!updated) {
        if (provider === 'tavily_search') {
          const dailyKey = UnifiedQuotaService.getUtcDateKey();
          const rollbackDaily = `UPDATE provider_quota_ledger SET reserved_count = MAX(0, reserved_count - ?) WHERE provider = 'tavily_search_daily' AND window_key = ?`;
          if (isProduction() || this.d1Repo.isRemoteD1Configured()) {
            await this.d1Repo.executeWrite('provider_quota_ledger', rollbackDaily, [units, dailyKey]);
          }
          db.prepare(rollbackDaily).run(units, dailyKey);
        }
        return {
          allowed: false,
          provider,
          windowKey,
          reservedUnits: 0,
          remaining: 0,
          reason: `QUOTA_EXHAUSTED: Cap ${spec.capLimit} reached for window ${windowKey}`
        };
      }

      // 3. Compute remaining
      const row = db.prepare(`SELECT used_count, reserved_count, cap_limit FROM provider_quota_ledger WHERE provider = ? AND window_key = ?`).get(provider, windowKey) as any;
      const remaining = row ? Math.max(0, row.cap_limit - (row.used_count + row.reserved_count)) : 0;

      const reservationId = `res_${provider}_${Date.now()}_${Math.random().toString(36).substring(2, 9)}`;
      this.activeProviderReservations.set(reservationId, { provider, windowKey, units });

      return {
        allowed: true,
        reservationId,
        provider,
        windowKey,
        reservedUnits: units,
        remaining
      };
    } catch (err: any) {
      console.error(`[UnifiedQuotaService] Quota reservation error for ${provider} (${err.message}). Failing closed.`);
      return {
        allowed: false,
        provider,
        windowKey,
        reservedUnits: 0,
        remaining: 0,
        reason: 'QUOTA_LEDGER_UNAVAILABLE'
      };
    }
  }

  /**
   * Reconciles atomic quota reservation after execution.
   */
  public async reconcileProviderQuota(
    provider: AutonomousProvider,
    reservationId?: string,
    outcome: 'SUCCESS' | 'RELEASE' | 'CONSUME' = 'SUCCESS'
  ): Promise<void> {
    if (!reservationId) return;
    const active = this.activeProviderReservations.get(reservationId);
    const spec = AUTONOMOUS_PROVIDER_SPECS[provider];
    const windowKey = active?.windowKey || (spec ? UnifiedQuotaService.computeWindowKey(spec.windowType) : 'UNKNOWN');
    const units = active?.units || 1;
    this.activeProviderReservations.delete(reservationId);

    const db = getDb();
    try {
      if (outcome === 'RELEASE') {
        const releaseSql = `
          UPDATE provider_quota_ledger
          SET reserved_count = MAX(0, reserved_count - ?), updated_at = datetime('now')
          WHERE provider = ? AND window_key = ?;
        `;
        if (isProduction() || this.d1Repo.isRemoteD1Configured()) {
          await this.d1Repo.executeWrite('provider_quota_ledger', releaseSql, [units, provider, windowKey]);
        }
        db.prepare(releaseSql).run(units, provider, windowKey);

        if (provider === 'tavily_search') {
          const dailyKey = UnifiedQuotaService.getUtcDateKey();
          const releaseDailySql = `UPDATE provider_quota_ledger SET reserved_count = MAX(0, reserved_count - ?) WHERE provider = 'tavily_search_daily' AND window_key = ?`;
          if (isProduction() || this.d1Repo.isRemoteD1Configured()) {
            await this.d1Repo.executeWrite('provider_quota_ledger', releaseDailySql, [units, dailyKey]);
          }
          db.prepare(releaseDailySql).run(units, dailyKey);
        }
      } else {
        const consumeSql = `
          UPDATE provider_quota_ledger
          SET reserved_count = MAX(0, reserved_count - ?),
              used_count = used_count + ?,
              updated_at = datetime('now')
          WHERE provider = ? AND window_key = ?;
        `;
        if (isProduction() || this.d1Repo.isRemoteD1Configured()) {
          await this.d1Repo.executeWrite('provider_quota_ledger', consumeSql, [units, units, provider, windowKey]);
        }
        db.prepare(consumeSql).run(units, units, provider, windowKey);

        if (provider === 'gemini_flash') {
          await this.recordGeminiQuotaGuardExecution({
            success: true,
            model: 'gemini_flash',
            checkedAt: new Date().toISOString()
          }).catch(() => {});
        }

        if (provider === 'tavily_search') {
          const dailyKey = UnifiedQuotaService.getUtcDateKey();
          const consumeDailySql = `UPDATE provider_quota_ledger SET reserved_count = MAX(0, reserved_count - ?), used_count = used_count + ? WHERE provider = 'tavily_search_daily' AND window_key = ?`;
          if (isProduction() || this.d1Repo.isRemoteD1Configured()) {
            await this.d1Repo.executeWrite('provider_quota_ledger', consumeDailySql, [units, units, dailyKey]);
          }
          db.prepare(consumeDailySql).run(units, units, dailyKey);
        }
      }
    } catch (err: any) {
      console.error(`[UnifiedQuotaService] Quota reconciliation error for ${provider}: ${err.message}`);
    }
  }

  /**
   * Retrieves aggregated live status for all autonomous providers.
   */
  public async getAllProviderQuotaStatus(): Promise<Record<string, any>> {
    const db = getDb();
    const result: Record<string, any> = {};
    const entries = Object.entries(AUTONOMOUS_PROVIDER_SPECS).map(([provider, spec]) => ({
      provider,
      spec,
      windowKey: UnifiedQuotaService.computeWindowKey(spec.windowType)
    }));
    const providers = entries.map(entry => entry.provider);
    const windowKeys = Array.from(new Set(entries.map(entry => entry.windowKey)));
    const providerPlaceholders = providers.map(() => '?').join(', ');
    const windowPlaceholders = windowKeys.map(() => '?').join(', ');
    const selectSql = `
      SELECT provider, window_key, configured_status, window_type, cap_limit, safety_reserve,
             used_count, reserved_count, failed_count, circuit_breaker_state, last_error,
             last_reset_at, next_reset_at
      FROM provider_quota_ledger
      WHERE provider IN (${providerPlaceholders}) AND window_key IN (${windowPlaceholders})
    `;
    let rows: any[] = [];
    if (isProduction() || this.d1Repo.isRemoteD1Configured()) {
      try {
        rows = await this.d1Repo.query<any>('provider_quota_ledger', selectSql, [...providers, ...windowKeys]);
      } catch {
        rows = [];
      }
    }
    const activeKeys = new Set(entries.map(entry => `${entry.provider}\0${entry.windowKey}`));
    const rowByKey = new Map<string, any>();
    for (const row of rows) {
      const key = `${row.provider}\0${row.window_key}`;
      if (!activeKeys.has(key)) continue;
      rowByKey.set(key, row);
      db.prepare(`
        INSERT INTO provider_quota_ledger (
          provider, window_key, window_type, configured_status, cap_limit, safety_reserve,
          used_count, reserved_count, failed_count, circuit_breaker_state, last_error, last_reset_at, next_reset_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(provider, window_key) DO UPDATE SET
          window_type = excluded.window_type,
          configured_status = excluded.configured_status,
          cap_limit = excluded.cap_limit,
          safety_reserve = excluded.safety_reserve,
          used_count = excluded.used_count,
          reserved_count = excluded.reserved_count,
          failed_count = excluded.failed_count,
          circuit_breaker_state = excluded.circuit_breaker_state,
          last_error = excluded.last_error,
          last_reset_at = excluded.last_reset_at,
          next_reset_at = excluded.next_reset_at,
          updated_at = datetime('now')
      `).run(
        row.provider, row.window_key, row.window_type || 'UTC_DAY', row.configured_status || 'CONFIGURED',
        row.cap_limit, row.safety_reserve || 0, row.used_count || 0, row.reserved_count || 0,
        row.failed_count || 0, row.circuit_breaker_state || 'CLOSED', row.last_error || null,
        row.last_reset_at || null, row.next_reset_at || null
      );
    }
    const localRows = db.prepare(selectSql).all([...providers, ...windowKeys]) as any[];
    for (const row of localRows) {
      const key = `${row.provider}\0${row.window_key}`;
      if (activeKeys.has(key) && !rowByKey.has(key)) rowByKey.set(key, row);
    }

    for (const { provider: providerName, spec, windowKey } of entries) {
      try {
        const row = rowByKey.get(`${providerName}\0${windowKey}`);

        if (row) {
          result[providerName] = {
            windowKey: row.window_key,
            windowType: spec.windowType,
            cap: row.cap_limit,
            safetyReserve: row.safety_reserve,
            used: row.used_count,
            reserved: row.reserved_count,
            remaining: Math.max(0, row.cap_limit - (row.used_count + row.reserved_count)),
            circuitBreaker: row.circuit_breaker_state,
            configuredStatus: providerName === 'google_pagespeed'
              ? (Boolean(process.env.GOOGLE_PAGESPEED_API_KEY?.trim()) ? 'CONFIGURED_API_KEY' : 'UNCONFIGURED_KEYLESS_MODE')
              : (row.configured_status || 'CONFIGURED')
          };
        } else {
          result[providerName] = {
            windowKey,
            windowType: spec.windowType,
            cap: spec.capLimit,
            safetyReserve: spec.safetyReserve,
            used: 0,
            reserved: 0,
            remaining: spec.capLimit,
            circuitBreaker: 'CLOSED',
            configuredStatus: providerName === 'google_pagespeed'
              ? (Boolean(process.env.GOOGLE_PAGESPEED_API_KEY?.trim()) ? 'CONFIGURED_API_KEY' : 'UNCONFIGURED_KEYLESS_MODE')
              : 'CONFIGURED'
          };
        }
      } catch {
        result[providerName] = {
          windowKey,
          windowType: spec.windowType,
          cap: spec.capLimit,
          safetyReserve: spec.safetyReserve,
          used: 0,
          reserved: 0,
          remaining: 0,
          circuitBreaker: 'UNKNOWN',
          configuredStatus: 'UNAVAILABLE'
        };
      }
    }
    return result;
  }

  /**
   * Persists real Gemini / gemini-embedding-2 execution state (checkedAt, lastExecutedAt, used / dailyCap)
   * into existing `durable_events` (PK: `gemini_quota_guard_latest`, zero new D1 migrations) so the
   * Gemini Quota Guard advances from CONFIGURED -> AUTHENTICATED -> EXECUTED across restarts
   * without wasting quota on idle health polls.
   */
  public async recordGeminiQuotaGuardExecution(input: {
    success: boolean;
    model?: string;
    error?: string | null;
    isAuthError?: boolean;
    isQuotaExhausted?: boolean;
    isUnavailable?: boolean;
    statusCode?: number;
    failureFingerprint?: string | null;
    checkedAt?: string;
  }): Promise<{
    status: 'CONFIGURED' | 'AUTHENTICATED' | 'EXECUTED' | 'BLOCKED_KEY_INVALID' | 'BLOCKED_QUOTA' | 'UNAVAILABLE' | 'BLOCKED_NO_KEY';
    state: 'OK' | 'BLOCKED_KEY_INVALID' | 'BLOCKED_NO_KEY' | 'UNAVAILABLE' | 'CONFIGURED';
    usedToday: number;
    dailyCap: number;
    windowKey: string;
    checkedAt: string;
    lastExecutedAt: string | null;
    lastModel: string | null;
    lastError: string | null;
    failureFingerprint: string | null;
  }> {
    const nowIso = input.checkedAt || new Date().toISOString();
    const caps = getSharedDailyQuotaCaps();
    const dailyCap = caps.geminiDailyCap;
    const spec = AUTONOMOUS_PROVIDER_SPECS.gemini_flash;
    const windowKey = UnifiedQuotaService.computeWindowKey(spec.windowType);

    let usedToday = 0;
    try {
      const ledgerRow = await this.d1Repo
        .queryOne<{ used_count?: number }>(
          'provider_quota_ledger',
          `SELECT used_count FROM provider_quota_ledger WHERE provider = 'gemini_flash' AND window_key = ? LIMIT 1`,
          [windowKey]
        )
        .catch(() => null);
      if (ledgerRow && typeof ledgerRow.used_count === 'number') {
        usedToday = Math.max(0, Number(ledgerRow.used_count));
      } else {
        const localRow = getDb()
          .prepare(`SELECT used_count FROM provider_quota_ledger WHERE provider = 'gemini_flash' AND window_key = ? LIMIT 1`)
          .get(windowKey) as { used_count?: number } | undefined;
        usedToday = Math.max(0, Number(localRow?.used_count || 0));
      }
    } catch {}

    let priorLastExecutedAt: string | null = null;
    let priorModel: string | null = null;
    try {
      const prev = await this.d1Repo
        .queryOne<{ payload_json?: string }>(
          'durable_events',
          `SELECT payload_json FROM durable_events WHERE id = ? LIMIT 1`,
          ['gemini_quota_guard_latest']
        )
        .catch(() => null);
      if (prev?.payload_json) {
        const parsed = JSON.parse(prev.payload_json);
        if (parsed?.windowKey === windowKey && typeof parsed?.lastExecutedAt === 'string') {
          priorLastExecutedAt = parsed.lastExecutedAt;
        }
        if (typeof parsed?.lastModel === 'string') {
          priorModel = parsed.lastModel;
        }
      }
    } catch {}

    const effectiveUsed = input.success ? Math.max(1, usedToday) : usedToday;
    const lastExecutedAt = input.success ? nowIso : priorLastExecutedAt;
    const cleanErr = input.error ? String(input.error).trim().slice(0, 240) : null;
    const isUpstream402Or429 =
      Boolean(input.isUnavailable) ||
      input.statusCode === 402 ||
      input.statusCode === 429 ||
      Boolean(cleanErr && /\b402\b|\b429\b|RESOURCE_EXHAUSTED|PAYMENT_REQUIRED|BILLING_NOT_ACTIVE/i.test(cleanErr));
    const failureFingerprint = input.success
      ? null
      : (input.failureFingerprint
          ? String(input.failureFingerprint).slice(0, 120)
          : (isUpstream402Or429
              ? `GEMINI_HTTP_${input.statusCode || (/402|PAYMENT_REQUIRED|BILLING/i.test(cleanErr || '') ? 402 : 429)}:RESOURCE_EXHAUSTED:${input.model || priorModel || 'gemini'}`
              : (input.isAuthError ? `GEMINI_HTTP_401:API_KEY_INVALID:${input.model || priorModel || 'gemini'}` : null)));

    let status: 'CONFIGURED' | 'AUTHENTICATED' | 'EXECUTED' | 'BLOCKED_KEY_INVALID' | 'BLOCKED_QUOTA' | 'UNAVAILABLE' | 'BLOCKED_NO_KEY';
    let state: 'OK' | 'BLOCKED_KEY_INVALID' | 'BLOCKED_NO_KEY' | 'UNAVAILABLE' | 'CONFIGURED';

    if (input.isAuthError) {
      status = 'BLOCKED_KEY_INVALID';
      state = 'BLOCKED_KEY_INVALID';
    } else if (!input.success && isUpstream402Or429) {
      status = 'UNAVAILABLE';
      state = 'UNAVAILABLE';
    } else if (input.isQuotaExhausted || effectiveUsed >= dailyCap) {
      status = 'BLOCKED_QUOTA';
      state = 'OK';
    } else if (input.success || lastExecutedAt) {
      status = 'EXECUTED';
      state = 'OK';
    } else {
      status = 'CONFIGURED';
      state = 'CONFIGURED';
    }

    const payload = {
      status,
      state,
      usedToday: effectiveUsed,
      dailyCap,
      windowKey,
      checkedAt: nowIso,
      lastExecutedAt,
      lastModel: input.model || priorModel || null,
      lastError: input.success ? null : cleanErr,
      failureFingerprint
    };

    try {
      await this.d1Repo.executeWrite(
        'durable_events',
        `INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
         VALUES (?, 'GEMINI_QUOTA_GUARD_STATUS', 'org_owner_primary', ?, datetime('now'))
         ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json, created_at = datetime('now')`,
        ['gemini_quota_guard_latest', JSON.stringify(payload)]
      );
    } catch {}

    return payload;
  }

  /**
   * Reads live Gemini Quota Guard status from durable_events + provider_quota_ledger without
   * making any outbound Gemini API call (zero idle quota consumption).
   */
  public async getGeminiQuotaGuardStatus(): Promise<{
    status: 'CONFIGURED' | 'AUTHENTICATED' | 'EXECUTED' | 'BLOCKED_KEY_INVALID' | 'BLOCKED_QUOTA' | 'UNAVAILABLE' | 'BLOCKED_NO_KEY';
    state: 'OK' | 'BLOCKED_KEY_INVALID' | 'BLOCKED_NO_KEY' | 'UNAVAILABLE' | 'CONFIGURED';
    environmentMode: 'DEV_PREVIEW' | 'PRODUCTION';
    deterministicFallbackActive: boolean;
    usedToday: number;
    dailyCap: number;
    windowKey: string;
    checkedAt: string | null;
    lastExecutedAt: string | null;
    lastModel: string | null;
    lastError: string | null;
    failureFingerprint: string | null;
  }> {
    const environmentMode: 'DEV_PREVIEW' | 'PRODUCTION' = isProduction() ? 'PRODUCTION' : 'DEV_PREVIEW';
    const caps = getSharedDailyQuotaCaps();
    const dailyCap = caps.geminiDailyCap;
    const spec = AUTONOMOUS_PROVIDER_SPECS.gemini_flash;
    const windowKey = UnifiedQuotaService.computeWindowKey(spec.windowType);

    const { GeminiProvider } = await import('../ai/gemini-provider.js');
    const liveHealth = GeminiProvider.getHealthStatus();

    let ledgerUsed = 0;
    try {
      const ledgerRow = await this.d1Repo
        .queryOne<{ used_count?: number }>(
          'provider_quota_ledger',
          `SELECT used_count FROM provider_quota_ledger WHERE provider = 'gemini_flash' AND window_key = ? LIMIT 1`,
          [windowKey]
        )
        .catch(() => null);
      if (ledgerRow && typeof ledgerRow.used_count === 'number') {
        ledgerUsed = Math.max(0, Number(ledgerRow.used_count));
      } else {
        const localRow = getDb()
          .prepare(`SELECT used_count FROM provider_quota_ledger WHERE provider = 'gemini_flash' AND window_key = ? LIMIT 1`)
          .get(windowKey) as { used_count?: number } | undefined;
        ledgerUsed = Math.max(0, Number(localRow?.used_count || 0));
      }
    } catch {}

    let persisted: any = null;
    try {
      const row = await this.d1Repo
        .queryOne<{ payload_json?: string }>(
          'durable_events',
          `SELECT payload_json FROM durable_events WHERE id = ? LIMIT 1`,
          ['gemini_quota_guard_latest']
        )
        .catch(() => null);
      if (row?.payload_json) {
        persisted = JSON.parse(row.payload_json);
      }
    } catch {}

    const sameWindow = persisted?.windowKey === windowKey;
    const persistedUsedToday = sameWindow ? Math.max(0, Number(persisted?.usedToday || 0)) : 0;
    const usedToday = Math.max(ledgerUsed, persistedUsedToday);
    const lastExecutedAt: string | null =
      (sameWindow && typeof persisted?.lastExecutedAt === 'string' ? persisted.lastExecutedAt : null) || null;
    const checkedAt: string | null =
      liveHealth.checkedAt ||
      (typeof persisted?.checkedAt === 'string' ? persisted.checkedAt : null) ||
      null;
    const lastModel: string | null = typeof persisted?.lastModel === 'string' ? persisted.lastModel : null;
    const lastError: string | null =
      liveHealth.reason ||
      (typeof persisted?.lastError === 'string' ? persisted.lastError : null) ||
      null;
    const failureFingerprint: string | null =
      liveHealth.failureFingerprint ||
      (typeof persisted?.failureFingerprint === 'string' ? persisted.failureFingerprint : null) ||
      null;

    if (liveHealth.state === 'BLOCKED_NO_KEY' || liveHealth.configuredKeysCount === 0) {
      return {
        status: 'BLOCKED_NO_KEY',
        state: 'BLOCKED_NO_KEY',
        environmentMode,
        deterministicFallbackActive: true,
        usedToday,
        dailyCap,
        windowKey,
        checkedAt,
        lastExecutedAt,
        lastModel,
        lastError:
          environmentMode === 'DEV_PREVIEW'
            ? 'Dev Preview: No GEMINI_API_KEY set locally — deterministic template engine active (100% operational).'
            : (liveHealth.reason || 'Production: No valid GEMINI_API_KEY configured — deterministic template engine active.'),
        failureFingerprint: null
      };
    }

    if (liveHealth.state === 'BLOCKED_KEY_INVALID' || persisted?.status === 'BLOCKED_KEY_INVALID') {
      return {
        status: 'BLOCKED_KEY_INVALID',
        state: 'BLOCKED_KEY_INVALID',
        environmentMode,
        deterministicFallbackActive: true,
        usedToday,
        dailyCap,
        windowKey,
        checkedAt,
        lastExecutedAt,
        lastModel,
        lastError,
        failureFingerprint
      };
    }

    if (
      liveHealth.state === 'UNAVAILABLE' ||
      (sameWindow && (persisted?.status === 'UNAVAILABLE' || persisted?.state === 'UNAVAILABLE'))
    ) {
      return {
        status: 'UNAVAILABLE',
        state: 'UNAVAILABLE',
        environmentMode,
        deterministicFallbackActive: true,
        usedToday,
        dailyCap,
        windowKey,
        checkedAt,
        lastExecutedAt,
        lastModel,
        lastError,
        failureFingerprint
      };
    }

    if (usedToday >= dailyCap) {
      return {
        status: 'BLOCKED_QUOTA',
        state: 'OK',
        environmentMode,
        deterministicFallbackActive: true,
        usedToday,
        dailyCap,
        windowKey,
        checkedAt,
        lastExecutedAt,
        lastModel,
        lastError: `Daily Gemini cap reached (${usedToday}/${dailyCap})`,
        failureFingerprint
      };
    }

    if (usedToday > 0 || Boolean(lastExecutedAt)) {
      return {
        status: 'EXECUTED',
        state: 'OK',
        environmentMode,
        deterministicFallbackActive: false,
        usedToday,
        dailyCap,
        windowKey,
        checkedAt: checkedAt || lastExecutedAt,
        lastExecutedAt,
        lastModel,
        lastError: null,
        failureFingerprint: null
      };
    }

    if (liveHealth.state === 'OK' || persisted?.state === 'OK') {
      return {
        status: 'AUTHENTICATED',
        state: 'OK',
        environmentMode,
        deterministicFallbackActive: false,
        usedToday,
        dailyCap,
        windowKey,
        checkedAt,
        lastExecutedAt: null,
        lastModel,
        lastError: null,
        failureFingerprint: null
      };
    }

    return {
      status: 'CONFIGURED',
      state: 'CONFIGURED',
      environmentMode,
      deterministicFallbackActive: false,
      usedToday,
      dailyCap,
      windowKey,
      checkedAt,
      lastExecutedAt: null,
      lastModel,
      lastError,
      failureFingerprint
    };
  }
}
