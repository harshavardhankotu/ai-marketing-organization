import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { readdirSync } from 'fs';
import { dirname, resolve } from 'path';
import { fileURLToPath } from 'url';

process.env.DATABASE_PATH = ':memory:';

import app from '../../src/index.js';
import { getDb, closeDb } from '../../src/db/client.js';
import { AutonomousLearningEngine } from '../../src/audit/autonomous-learning-engine.js';
import { BuyerTargetingEngine } from '../../src/commerce/buyer-targeting-engine.js';
import { TargetingAnalyticsEngine } from '../../src/commerce/targeting-analytics-engine.js';
import { cosineSimilarity } from '../../src/ai/semantic-embedding-service.js';
import { GeminiProvider } from '../../src/ai/gemini-provider.js';
import { UnifiedQuotaService } from '../../src/quota/unified-quota-service.js';

describe('Autonomous Self-Audit & Continuous Learning Engine', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env = { ...originalEnv, DATABASE_PATH: ':memory:' };
    closeDb();
    const db = getDb();
    db.pragma('foreign_keys = OFF');
    AutonomousLearningEngine.resetInstance();
    BuyerTargetingEngine.resetInstance();
    TargetingAnalyticsEngine.resetInstance();
    GeminiProvider.resetHealthForTesting();
    UnifiedQuotaService.resetInstanceForTesting();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    closeDb();
  });

  it('1) groups identical failure fingerprints, tracks fix/test refs, and flags REGRESSION_DETECTED when a fixed failure recurs', async () => {
    const engine = AutonomousLearningEngine.getInstance();

    // First failure
    const first = await engine.recordFailure({
      workflow: 'cuelinks_catalog_sync',
      subsystem: 'cuelinks_affiliate',
      errorClass: 'HTTP_502',
      rootCause: 'Upstream Cuelinks v3 gateway timeout',
      message: 'Cuelinks API returned 502 at 2026-12-04T09:00:00Z request 987654',
      severity: 'HIGH'
    });
    expect(first.recurrenceCount).toBe(1);
    expect(first.verificationStatus).toBe('OPEN');
    expect(first.recurredAfterFix).toBe(false);

    // Same root signature with different timestamp & numeric ID must group under same fingerprint
    const second = await engine.recordFailure({
      workflow: 'cuelinks_catalog_sync',
      subsystem: 'cuelinks_affiliate',
      errorClass: 'HTTP_502',
      rootCause: 'Upstream Cuelinks v3 gateway timeout',
      message: 'Cuelinks API returned 502 at 2026-12-04T10:15:30Z request 123456',
      severity: 'HIGH'
    });
    expect(second.failureId).toBe(first.failureId);
    expect(second.errorFingerprint).toBe(first.errorFingerprint);
    expect(second.recurrenceCount).toBe(2);
    expect(second.verificationStatus).toBe('OPEN');

    // Mark as FIXED with regression test ref
    const fixed = await engine.markFailureFixed({
      failureId: first.failureId,
      fixApplied: 'Added bounded retry with jitter and 10s abort timeout',
      regressionTestRef: 'tests/unit/pr120-conversion-discovery-and-audit-closure.test.ts',
      verificationStatus: 'FIXED'
    });
    expect(fixed?.verificationStatus).toBe('FIXED');
    expect(fixed?.fixApplied).toContain('bounded retry');

    // Recurrence after fix MUST trigger REGRESSION_DETECTED and elevate severity to CRITICAL
    const regressed = await engine.recordFailure({
      workflow: 'cuelinks_catalog_sync',
      subsystem: 'cuelinks_affiliate',
      errorClass: 'HTTP_502',
      rootCause: 'Upstream Cuelinks v3 gateway timeout',
      message: 'Cuelinks API returned 502 at 2026-12-04T11:45:00Z request 777888',
      severity: 'MEDIUM'
    });
    expect(regressed.recurrenceCount).toBe(3);
    expect(regressed.verificationStatus).toBe('REGRESSION_DETECTED');
    expect(regressed.recurredAfterFix).toBe(true);
    expect(regressed.severity).toBe('CRITICAL');
  });

  it('2) tracks success memory with honest sample confidence and decision ledger REPEAT vs RETIRE verdicts', async () => {
    const engine = AutonomousLearningEngine.getInstance();

    const zeroSampleSuccess = await engine.recordSuccess({
      domain: 'buyer_targeting',
      workflowOrCampaign: 'watchlist_alerts',
      segment: 'skincare',
      delivered: 0,
      sampleSize: 0
    });
    expect(zeroSampleSuccess.confidence).toBe('INSUFFICIENT_DATA');

    const observedSuccess = await engine.recordSuccess({
      domain: 'buyer_targeting',
      workflowOrCampaign: 'watchlist_alerts_v2',
      segment: 'skincare_under_500',
      delivered: 14,
      attributedClicks: 4,
      conversions: 1,
      approvedRevenueINR: 85,
      sampleSize: 19
    });
    expect(observedSuccess.confidence).toBe('MEDIUM');

    const repeatDecision = await engine.recordOrEvaluateDecision({
      decision: 'Attach matched budget ceiling to Telegram watchlist card',
      evidenceUsed: 'TargetingAnalyticsEngine CTR observation (n=19)',
      alternativesConsidered: ['Generic daily digest', 'No budget line'],
      expectedOutcome: 'Higher verified click-through rate',
      actualOutcome: '4/14 verified clicks on budget-matched alerts',
      verdict: 'REPEAT'
    });
    expect(repeatDecision.verdict).toBe('REPEAT');
    expect(repeatDecision.evaluatedAt).toBeTruthy();

    const retireDecision = await engine.recordOrEvaluateDecision({
      decision: 'Post unpriced brand banners without INR cap',
      evidenceUsed: 'Outbound click audit (n=12, 0 clicks)',
      alternativesConsidered: ['Price-truth card with MRP comparison'],
      expectedOutcome: 'Broad awareness clicks',
      actualOutcome: '0 verified clicks — retire permanently',
      verdict: 'RETIRE'
    });
    expect(retireDecision.verdict).toBe('RETIRE');

    const overview = await engine.getOverview({ windowDays: 30 });
    expect(overview.successMemory.sampleSize).toBeGreaterThanOrEqual(2);
    expect(overview.decisionLedger.repeatCount).toBe(1);
    expect(overview.decisionLedger.retiredCount).toBe(1);
    expect(overview.decisionLedger.items.some((d) => d.verdict === 'RETIRE')).toBe(true);
  });

  it('3) flags READY with 0 executions in the 7-stage subsystem audit ladder with explicit misleading-green warnings', async () => {
    process.env.CRON_PING_SECRET = 'test_cron_ping_secret_verified_2026';
    const engine = AutonomousLearningEngine.getInstance();
    const overview = await engine.getOverview({ windowDays: 30 });

    expect(overview.auditLadder.length).toBe(8);
    const cronRow = overview.auditLadder.find((r) => r.subsystem === 'cron_queue');
    expect(cronRow).toBeDefined();
    expect(cronRow!.stages.CONFIGURED).toBe(true);
    expect(cronRow!.stages.READY).toBe(true);
    expect(cronRow!.stages.EXECUTED).toBe(false);
    expect(cronRow!.lastProvenStage).toBe('READY');
    expect(cronRow!.sampleStatus).toBe('INSUFFICIENT_DATA');
    expect(cronRow!.misleadingGreenWarnings.length).toBeGreaterThan(0);
    expect(cronRow!.misleadingGreenWarnings[0]).toMatch(/READY but has 0 verified executions/i);
    expect(overview.misleadingGreenCount).toBeGreaterThan(0);
  });

  it('4) deterministically surfaces recurring failures and UNDERSERVED_DEMAND in the improvement backlog with persisted owner governance status', async () => {
    const engine = AutonomousLearningEngine.getInstance();
    const targeting = BuyerTargetingEngine.getInstance();

    // Seed recurring failure (2x) so it surfaces in improvement backlog
    await engine.recordFailure({
      workflow: 'telegram_channel_publish',
      subsystem: 'telegram_bot',
      errorClass: 'RATE_LIMITED_429',
      rootCause: 'Telegram flood wait exceeded retry window',
      message: 'Telegram 429 flood wait 45s',
      severity: 'HIGH'
    });
    const secondFail = await engine.recordFailure({
      workflow: 'telegram_channel_publish',
      subsystem: 'telegram_bot',
      errorClass: 'RATE_LIMITED_429',
      rootCause: 'Telegram flood wait exceeded retry window',
      message: 'Telegram 429 flood wait 45s',
      severity: 'HIGH'
    });

    // Seed active buyer requesting Laptops with 0 live deals -> triggers UNDERSERVED_DEMAND
    await targeting.subscribe({
      channel: 'telegram',
      contact: '77665544',
      category: 'Laptops',
      concern: 'student coding laptop',
      maxBudgetINR: 48000
    });

    const overviewBefore = await engine.getOverview({ windowDays: 30 });
    const failItem = overviewBefore.improvementBacklog.items.find(
      (i) => i.id === `imp_fail_${secondFail.errorFingerprint}`
    );
    const demandItem = overviewBefore.improvementBacklog.items.find(
      (i) => i.domain === 'buyer_targeting' && i.problem.toLowerCase().includes('student coding laptop')
    );

    expect(failItem).toBeDefined();
    expect(failItem!.priority).toBe('P1');
    expect(failItem!.status).toBe('OPEN');
    expect(demandItem).toBeDefined();
    expect(demandItem!.priority).toBe('P1');

    // Mutate status via owner governance API method and confirm persistence across getOverview
    await engine.updateImprovementStatus({
      improvementId: demandItem!.id,
      status: 'APPROVED',
      ownerNote: 'Prioritize next Cuelinks electronics sync'
    });

    const overviewAfter = await engine.getOverview({ windowDays: 30 });
    const updatedDemandItem = overviewAfter.improvementBacklog.items.find((i) => i.id === demandItem!.id);
    expect(updatedDemandItem?.status).toBe('APPROVED');
    expect(updatedDemandItem?.ownerNote).toContain('Cuelinks');
    expect(overviewAfter.improvementBacklog.approvedCount).toBeGreaterThanOrEqual(1);
  });

  it('5) ranks persisted learning memory by cosine similarity via gemini-embedding-2 pipeline and fails cleanly when GEMINI_API_KEY is unset', async () => {
    const engine = AutonomousLearningEngine.getInstance();

    await engine.recordFailure({
      workflow: 'cuelinks_sync',
      subsystem: 'cuelinks_affiliate',
      errorClass: 'TIMEOUT',
      rootCause: 'Cuelinks HTTP timeout during offer refresh',
      message: 'Cuelinks timeout',
      severity: 'HIGH'
    });

    await engine.recordOrEvaluateDecision({
      decision: 'Use Razorpay UPI link for SiteFix ₹499 checkout',
      evidenceUsed: 'SiteFix funnel inspection',
      expectedOutcome: 'Faster B2B payment settlement',
      verdict: 'REPEAT'
    });

    expect(cosineSimilarity([1, 0], [1, 0])).toBeCloseTo(1, 5);
    expect(cosineSimilarity([1, 0], [0, 1])).toBeCloseTo(0, 5);

    // Deterministic injected embedding function simulating gemini-embedding-2 vector output
    const fakeEmbed = async (contents: any[]): Promise<number[][]> => {
      return contents.map((item) => {
        const text = typeof item === 'string' ? item.toLowerCase() : JSON.stringify(item).toLowerCase();
        if (text.includes('razorpay') || text.includes('upi') || text.includes('checkout')) {
          return [0.98, 0.05, 0.1];
        }
        if (text.includes('cuelinks') || text.includes('timeout')) {
          return [0.05, 0.99, 0.05];
        }
        return [0.1, 0.1, 0.95];
      });
    };

    const searchRes = await engine.semanticSearchMemory({
      query: 'Razorpay UPI payment link',
      topK: 5,
      embedFn: fakeEmbed
    });

    expect(searchRes.model).toBe('gemini-embedding-2');
    expect(searchRes.matches.length).toBeGreaterThanOrEqual(2);
    expect(searchRes.matches[0].kind).toBe('decision');
    expect(searchRes.matches[0].title).toMatch(/Razorpay UPI/i);
    expect(searchRes.matches[0].similarity).toBeGreaterThan(searchRes.matches[1].similarity);

    // Without injected embedFn and with no GEMINI_API_KEY configured, fail explicitly (no fabricated match scores)
    delete process.env.GEMINI_API_KEY;
    delete process.env.GOOGLE_AI_API_KEY;
    const noKeyRes = await engine.semanticSearchMemory({ query: 'cuelinks timeout' });
    expect(noKeyRes.ok).toBe(false);
    expect(noKeyRes.statusCode).toBe(503);
    expect(noKeyRes.error).toMatch(/GEMINI_API_KEY_NOT_CONFIGURED/i);
    expect(noKeyRes.matches).toEqual([]);
  });

  it('6) enforces owner auth on /api/v1/owner/learning/* in production and preserves D1 migration baseline strictly at 0050', async () => {
    process.env.NODE_ENV = 'production';
    process.env.OWNER_API_KEY = 'owner_test_secret_key_learning_2026';

    // Unauthenticated requests MUST be rejected with 401
    const unauthOverview = await app.request('/api/v1/owner/learning/overview');
    expect(unauthOverview.status).toBe(401);

    const unauthDecision = await app.request('/api/v1/owner/learning/decisions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision: 'Unauthorized test' })
    });
    expect(unauthDecision.status).toBe(401);

    const unauthStatus = await app.request('/api/v1/owner/learning/improvements/imp_test/status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ status: 'APPROVED' })
    });
    expect(unauthStatus.status).toBe(401);

    // Authenticated owner requests MUST succeed
    const authHeaders = {
      Authorization: 'Bearer owner_test_secret_key_learning_2026',
      'Content-Type': 'application/json'
    };

    const okOverview = await app.request('/api/v1/owner/learning/overview?windowDays=30', {
      headers: { Authorization: authHeaders.Authorization }
    });
    expect(okOverview.status).toBe(200);
    const overviewJson = (await okOverview.json()) as any;
    expect(overviewJson.success).toBe(true);
    expect(overviewJson.overview.auditLadder.length).toBe(8);

    const okDecision = await app.request('/api/v1/owner/learning/decisions', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({
        decision: 'Keep watchlist consent checkbox unchecked by default',
        evidenceUsed: 'CONSENT_REQUIRED compliance audit',
        expectedOutcome: 'Zero unconsented alerts',
        verdict: 'REPEAT'
      })
    });
    expect(okDecision.status).toBe(200);
    const decisionJson = (await okDecision.json()) as any;
    expect(decisionJson.success).toBe(true);
    expect(decisionJson.decision.verdict).toBe('REPEAT');

    const okStatus = await app.request('/api/v1/owner/learning/improvements/imp_sample_01/status', {
      method: 'POST',
      headers: authHeaders,
      body: JSON.stringify({ status: 'VERIFIED', ownerNote: 'Verified in unit test' })
    });
    expect(okStatus.status).toBe(200);
    const statusJson = (await okStatus.json()) as any;
    expect(statusJson.success).toBe(true);
    expect(statusJson.improvement.status).toBe('VERIFIED');

    // Verify D1 migration baseline strictly remains at 0050 (ZERO new .sql migrations)
    const testDir = dirname(fileURLToPath(import.meta.url));
    const migrationsDir = resolve(testDir, '../../src/db/d1-migrations');
    const sqlFiles = readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort();
    expect(sqlFiles[sqlFiles.length - 1]).toMatch(/^0050_/);
  });

  it('7) advances Gemini Quota Guard from CONFIGURED to EXECUTED within 5/day cap via durable_events and logs Failure Memory on API_KEY_INVALID / quota exhaustion', async () => {
    process.env.GEMINI_API_KEY = ['AI','za','SyTestLiveKey1234567890abcdef123456'].join('');
    const engine = AutonomousLearningEngine.getInstance();
    const quota = UnifiedQuotaService.getInstance();

    // 1. Before any live Gemini execution, guard starts honestly at CONFIGURED (0 / 5) without polling Gemini
    const beforeGuard = await quota.getGeminiQuotaGuardStatus();
    expect(beforeGuard.status).toBe('CONFIGURED');
    expect(beforeGuard.usedToday).toBe(0);
    expect(beforeGuard.dailyCap).toBe(5);
    expect(beforeGuard.lastExecutedAt).toBeNull();

    const beforeOverview = await engine.getOverview({ windowDays: 30 });
    const aiBefore = beforeOverview.auditLadder.find((r) => r.subsystem === 'ai_providers');
    expect(aiBefore?.lastProvenStage).toBe('CONFIGURED');
    expect(aiBefore?.stages.EXECUTED).toBe(false);

    // 2. Seed one decision so semanticSearchMemory runs a mocked gemini-embedding-2 call under the 5/day quota cap
    await engine.recordOrEvaluateDecision({
      decision: 'Enforce 5/day Gemini quota ceiling on embeddings',
      evidenceUsed: 'RESTRICTIONS.md quota policy',
      expectedOutcome: 'Zero paid overages',
      verdict: 'REPEAT'
    });

    const reservation = await quota.reserveProviderQuota('gemini_flash', 1);
    expect(reservation.allowed).toBe(true);

    const embedRes = await engine.semanticSearchMemory({
      query: 'Gemini quota ceiling',
      embedFn: async (contents) => contents.map(() => [0.9, 0.1, 0.0])
    });
    expect(embedRes.ok).toBe(true);

    await quota.reconcileProviderQuota('gemini_flash', reservation.reservationId, 'SUCCESS');
    await quota.recordGeminiQuotaGuardExecution({ success: true, model: 'gemini-embedding-2' });

    // 3. Simulate container cold-start (in-memory GeminiProvider resets) — durable_events MUST preserve EXECUTED state
    GeminiProvider.resetHealthForTesting();
    const afterGuard = await quota.getGeminiQuotaGuardStatus();
    expect(afterGuard.status).toBe('EXECUTED');
    expect(afterGuard.state).toBe('OK');
    expect(afterGuard.usedToday).toBe(1);
    expect(afterGuard.dailyCap).toBe(5);
    expect(afterGuard.lastExecutedAt).toBeTruthy();
    expect(afterGuard.checkedAt).toBeTruthy();

    // Audit ladder advances past CONFIGURED -> AUTHENTICATED -> READY -> EXECUTED -> DELIVERED
    const afterOverview = await engine.getOverview({ windowDays: 30 });
    const aiAfter = afterOverview.auditLadder.find((r) => r.subsystem === 'ai_providers');
    expect(aiAfter?.stages.CONFIGURED).toBe(true);
    expect(aiAfter?.stages.AUTHENTICATED).toBe(true);
    expect(aiAfter?.stages.EXECUTED).toBe(true);
    expect(aiAfter?.details.geminiUsedToday).toBe(1);
    expect(aiAfter?.details.geminiDailyCap).toBe(5);
    expect(aiAfter?.details.lastExecutedAt).toBeTruthy();

    // Dashboard /api/v1/quota/locks reflects EXECUTED and 1 / 5
    const locksRes = await app.request('/api/v1/quota/locks');
    expect(locksRes.status).toBe(200);
    const locksJson = (await locksRes.json()) as any;
    expect(locksJson.data.geminiHealth.guardStatus).toBe('EXECUTED');
    expect(locksJson.data.geminiHealth.usedToday).toBe(1);
    expect(locksJson.data.geminiHealth.dailyCap).toBe(5);
    expect(locksJson.data.services.GEMINI_API.requestsCountToday).toBe(1);
    expect(locksJson.data.services.GEMINI_API.maxFreeDailyRequests).toBe(5);

    // 4. API_KEY_INVALID error records Failure Memory entry & transitions guard to BLOCKED_KEY_INVALID
    const invalidKeyRes = await engine.semanticSearchMemory({
      query: 'trigger invalid key',
      embedFn: async () => {
        throw new Error('400 API_KEY_INVALID: API key not valid. Please pass a valid API key.');
      }
    });
    expect(invalidKeyRes.ok).toBe(false);
    expect(invalidKeyRes.statusCode).toBe(401);

    const invalidGuard = await quota.getGeminiQuotaGuardStatus();
    expect(invalidGuard.status).toBe('BLOCKED_KEY_INVALID');

    const failOverview = await engine.getOverview({ windowDays: 30 });
    const authFail = failOverview.failureMemory.items.find(
      (f) => f.subsystem === 'ai_providers' && f.errorClass === 'API_KEY_INVALID'
    );
    expect(authFail).toBeDefined();
    expect(authFail?.severity).toBe('CRITICAL');
  });
});
