import { getDb } from '../db/client.js';
import { TaskPriority, QuotaStatus } from '@ai-marketing/shared';
import { isProduction } from '../config/env.js';
import { GeminiProvider } from './gemini-provider.js';

export function isGeminiAuthFailure(error: unknown): boolean {
  const err = error as { status?: number; message?: string; isAuthError?: boolean } | null;
  const text = String(err?.message || '');
  const isInvalidKey = /API_KEY_INVALID|API key not valid|INVALID_API_KEY/i.test(text);
  return isInvalidKey &&
    (err?.status === 400 || err?.status === 401 || err?.status === 403 || err?.isAuthError === true);
}

export interface QueuedTask<T> {
  id: string;
  priority: TaskPriority;
  execute: () => Promise<T>;
  resolve: (value: T) => void;
  reject: (reason: any) => void;
  createdAt: number;
}

export class QuotaManager {
  private static instance: QuotaManager;

  private activeConcurrent = 0;
  private readonly maxConcurrent = 3; // Free-tier safe concurrency limit
  private readonly priorityWeights: Record<TaskPriority, number> = {
    CRITICAL: 100,
    HIGH: 50,
    NORMAL: 20,
    LOW: 5,
    BACKGROUND: 1
  };

  private queue: QueuedTask<any>[] = [];
  private consecutiveFailures = 0;
  private circuitBreakerTrippedUntil = 0;

  private constructor() {}

  public static getInstance(): QuotaManager {
    if (!QuotaManager.instance) {
      QuotaManager.instance = new QuotaManager();
    }
    return QuotaManager.instance;
  }

  public async schedule<T>(
    taskId: string,
    priority: TaskPriority,
    fn: () => Promise<T>
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        id: taskId,
        priority,
        execute: fn,
        resolve,
        reject,
        createdAt: Date.now()
      });

      // Sort queue by priority weight (descending) then creation time (ascending)
      this.queue.sort((a, b) => {
        const weightDiff = this.priorityWeights[b.priority] - this.priorityWeights[a.priority];
        if (weightDiff !== 0) return weightDiff;
        return a.createdAt - b.createdAt;
      });

      this.processQueue();
    });
  }

  private async processQueue(): Promise<void> {
    if (this.activeConcurrent >= this.maxConcurrent || this.queue.length === 0) {
      return;
    }

    if (Date.now() < this.circuitBreakerTrippedUntil) {
      // Circuit breaker is active, delay processing
      setTimeout(() => this.processQueue(), 1000);
      return;
    }

    const task = this.queue.shift();
    if (!task) return;

    this.activeConcurrent++;
    try {
      const result = await this.executeWithRetry(task.execute);
      const reportedTokens =
        (result as any)?.telemetry?.totalTokens ||
        (result as any)?.usageMetadata?.totalTokenCount ||
        150;
      this.recordSuccess(reportedTokens);
      task.resolve(result);
    } catch (error) {
      this.recordFailure(error);
      task.reject(error);
    } finally {
      this.activeConcurrent--;
      this.processQueue();
    }
  }

  private async executeWithRetry<T>(fn: () => Promise<T>, maxRetries = 3): Promise<T> {
    let attempts = 0;
    let delay = 1000;

    while (attempts < maxRetries) {
      try {
        return await fn();
      } catch (err: any) {
        attempts++;
        const status = Number(err?.status || 0);
        const msg = String(err?.message || '');
        const isQuotaOrBillingUnavailable =
          err?.isUnavailable === true ||
          status === 402 ||
          status === 429 ||
          /RESOURCE_EXHAUSTED|PAYMENT_REQUIRED|BILLING_NOT_ACTIVE|\b402\b/i.test(msg);
        // Never blindly retry HTTP 402 / 429 / RESOURCE_EXHAUSTED or 4xx client errors
        if (isQuotaOrBillingUnavailable || attempts >= maxRetries || (status >= 400 && status < 500 && status !== 408)) {
          throw err;
        }
        // Exponential backoff with jitter for transient 5xx / 408 / network errors only
        const jitter = Math.random() * 500;
        const waitMs = delay + jitter;
        await new Promise(r => setTimeout(r, waitMs));
        delay *= 2;
      }
    }
    throw new Error('Max retries exceeded in QuotaManager');
  }

  private recordSuccess(tokens = 150): void {
    this.consecutiveFailures = 0;
    this.incrementQuotaRecord(1, tokens);
  }

  private recordFailure(error: any): void {
    const status = Number(error?.status || 0);
    if (isGeminiAuthFailure(error) || (status >= 400 && status < 500 && status !== 429 && status !== 408)) {
      return;
    }
    this.consecutiveFailures++;
    if (this.consecutiveFailures >= 5) {
      // Trip circuit breaker for 30 seconds
      this.circuitBreakerTrippedUntil = Date.now() + 30000;
      this.tripCircuitBreakerRecord();
    }
  }

  public getStatus(): QuotaStatus {
    const db = getDb();
    const todayKey = new Date().toISOString().split('T')[0];
    const record = db.prepare('SELECT * FROM quota_records WHERE date_key = ?').get(todayKey) as any;

    const geminiRequestsToday = record?.gemini_requests || 0;
    const geminiTokensToday = record?.gemini_tokens || 0;
    const isTripped = Date.now() < this.circuitBreakerTrippedUntil;
    const health = GeminiProvider.getHealthStatus();
    const geminiAuthError = health.state === 'BLOCKED_KEY_INVALID' || health.state === 'BLOCKED_NO_KEY';
    const statusLabel =
      health.state === 'BLOCKED_KEY_INVALID'
        ? 'AUTH_ERROR / INVALID_KEY'
        : health.state === 'BLOCKED_NO_KEY'
        ? 'AUTH_ERROR / NO_KEY'
        : health.state === 'UNAVAILABLE'
        ? 'UNAVAILABLE'
        : isTripped
        ? 'TRIPPED'
        : health.state === 'CONFIGURED'
        ? 'UNVERIFIED'
        : 'HEALTHY';

    const storageEngine: 'LOCAL_SQLITE' | 'CLOUDFLARE_D1' = 'LOCAL_SQLITE';
    const runtimeEnvironment = isProduction()
      ? 'LOCAL_SQLITE (PRODUCTION)'
      : 'LOCAL_SQLITE (DEV PREVIEW)';

    const overrideSigned = String(process.env.OWNER_QUOTA_OVERRIDE_SIGNED || '').trim() === 'true';
    const rawGemini = Number(process.env.GEMINI_DAILY_CAP || process.env.GEMINI_APPLICATION_LIMIT || 5);
    const geminiDailyCap = overrideSigned
      ? Math.max(1, Number.isFinite(rawGemini) ? rawGemini : 5)
      : Math.max(1, Math.min(5, Number.isFinite(rawGemini) ? rawGemini : 5));
    return {
      freeTierActive: true,
      geminiRequestsToday,
      geminiMaxDailyRequests: geminiDailyCap,
      geminiTokensToday,
      geminiMaxDailyTokens: 1000000,
      activeConcurrentCalls: this.activeConcurrent,
      maxConcurrentCalls: this.maxConcurrent,
      circuitBreakerTripped: isTripped,
      geminiHealthState: health.state,
      geminiAuthError,
      geminiHealthReason: health.reason,
      statusLabel,
      storageEngine,
      runtimeEnvironment,
      queueDepth: this.queue.length,
      quotaWarning: geminiRequestsToday > Math.floor(geminiDailyCap * 0.8),
      throttledMode: isTripped || geminiAuthError || this.queue.length > 5
    };
  }

  private incrementQuotaRecord(requests: number, tokens: number): void {
    try {
      const db = getDb();
      const todayKey = new Date().toISOString().split('T')[0];
      db.prepare(`
        INSERT INTO quota_records (date_key, gemini_requests, gemini_tokens, cloudflare_worker_requests, throttled_events, circuit_breaker_tripped)
        VALUES (?, ?, ?, 1, 0, 0)
        ON CONFLICT(date_key) DO UPDATE SET
          gemini_requests = gemini_requests + ?,
          gemini_tokens = gemini_tokens + ?,
          cloudflare_worker_requests = cloudflare_worker_requests + 1,
          updated_at = datetime('now')
      `).run(todayKey, requests, tokens, requests, tokens);
    } catch {
      // Non-blocking telemetry
    }
  }

  private tripCircuitBreakerRecord(): void {
    try {
      const db = getDb();
      const todayKey = new Date().toISOString().split('T')[0];
      db.prepare(`
        UPDATE quota_records
        SET circuit_breaker_tripped = circuit_breaker_tripped + 1,
            throttled_events = throttled_events + 1,
            updated_at = datetime('now')
        WHERE date_key = ?
      `).run(todayKey);
    } catch {}
  }
}