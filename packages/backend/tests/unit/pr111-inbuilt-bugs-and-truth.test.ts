import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_PATH = ':memory:';
});

import { Hono } from 'hono';
import { getDb, closeDb } from '../../src/db/client.js';
import { apiRouter } from '../../src/routes/api.js';
import { TelegramBotAdapter } from '../../src/integrations/telegram-adapter.js';
import { YouTubeShortsUploader, YOUTUBE_UPLOAD_UNITS, YOUTUBE_DAILY_UPLOAD_CAP } from '../../src/integrations/youtube-shorts-uploader.js';
import { UnifiedQuotaService } from '../../src/quota/unified-quota-service.js';

describe('PR #111 — Inbuilt Bugs, Truthful Telemetry & Flood-Control Hardening', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    closeDb();
    getDb();
    TelegramBotAdapter.resetInstance();
    YouTubeShortsUploader.resetInstance();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it('1. Allows public POST /api/v1/public/storefront-experiments/event in production without auth while keeping owner routes 401', async () => {
    process.env.NODE_ENV = 'production';
    process.env.RENDER = 'true';
    process.env.OWNER_API_KEY = 'owner_secret_key_for_pr111_test_only';

    const app = new Hono();
    app.route('/api/v1', apiRouter);

    const telemetryRes = await app.request('/api/v1/public/storefront-experiments/event', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'User-Agent': 'Mozilla/5.0' },
      body: JSON.stringify({
        experimentId: 'sitefix_checkout_cta_v1',
        variant: 'treatment',
        eventType: 'click',
        targetId: 'checkoutBtn'
      })
    });
    expect(telemetryRes.status).toBe(200);
    const telemetryJson = (await telemetryRes.json()) as any;
    expect(telemetryJson.success).toBe(true);

    const ownerRes = await app.request('/api/v1/owner/direct-outreach');
    expect(ownerRes.status).toBe(401);
  });

  it('2. Handles Telegram 429 retry_after (short retry vs long cooldown halt), preserves PR #82 claims, redacts tokens, and avoids false Amazon disclosure', async () => {
    process.env.TELEGRAM_BOT_TOKEN = ['123456789', ':', 'AA', 'SyntheticBotTokenForUnitTests01'].join('');
    process.env.TELEGRAM_CHAT_ID = '-1001234567890';
    process.env.TELEGRAM_ENABLED = 'true';

    const adapter = TelegramBotAdapter.getInstance();

    // (a) Short 429 wait (retry_after: 1s) retries once and succeeds with accurate non-Amazon #Ad disclosure
    let shortCalls = 0;
    let sentBody = '';
    const shortFetch = vi.fn(async (_url: RequestInfo | URL, init?: RequestInit) => {
      shortCalls++;
      sentBody = String(init?.body || '');
      if (shortCalls === 1) {
        return new Response(
          JSON.stringify({ ok: false, error_code: 429, parameters: { retry_after: 1 } }),
          { status: 429 }
        );
      }
      return new Response(JSON.stringify({ ok: true, result: { message_id: 701 } }), { status: 200 });
    }) as unknown as typeof fetch;

    const okAfterShortWait = await adapter.postPublishedGuide({
      guideTitle: 'Cuelinks Skincare Deal',
      guideUrl: 'https://ai-marketing-organization.onrender.com/deals/asaya',
      dealId: 'deal_tg_short_429',
      fetchFn: shortFetch,
      sleepFn: async () => {}
    });
    expect(okAfterShortWait.reason).toBeUndefined();
    expect(okAfterShortWait.posted).toBe(true);
    expect(okAfterShortWait.messageId).toBe(701);
    expect(shortCalls).toBe(2);
    expect(sentBody).toContain('#Ad Disclosure:');
    expect(sentBody).not.toContain('Amazon Associate');

    // (b) Long 429 cooldown (retry_after: 30s) halts batch, preserves PR #82 claim, and redacts token
    const longFetch = vi.fn(async () => {
      return new Response(
        JSON.stringify({
          ok: false,
          error_code: 429,
          description: 'Too Many Requests for bot999888777:AAValidTokenSecretForPr111Only98765',
          parameters: { retry_after: 30 }
        }),
        { status: 429 }
      );
    }) as unknown as typeof fetch;

    const halted = await adapter.postPublishedGuide({
      guideTitle: 'Second Deal',
      guideUrl: 'https://ai-marketing-organization.onrender.com/deals/kama',
      dealId: 'deal_tg_long_429',
      fetchFn: longFetch,
      sleepFn: async () => {}
    });
    expect(halted.posted).toBe(false);
    expect(halted.retryAfterSeconds).toBe(30);
    expect(halted.reason).not.toContain('AAValidTokenSecretForPr111Only98765');

    // Claim must be preserved for deal_tg_long_429
    const claims = getDb()
      .prepare(`SELECT id FROM durable_events WHERE event_type = 'TELEGRAM_POST_CLAIMED'`)
      .all() as any[];
    expect(claims.length).toBe(2);

    // Subsequent call during cooldown halts without calling fetch
    const secondCall = await adapter.postPublishedGuide({
      guideTitle: 'Third Deal',
      guideUrl: 'https://ai-marketing-organization.onrender.com/deals/other',
      dealId: 'deal_tg_cooldown_skip',
      fetchFn: longFetch
    });
    expect(secondCall.posted).toBe(false);
    expect(secondCall.reason).toContain('TELEGRAM_FLOOD_COOLDOWN_ACTIVE');
    expect(longFetch).toHaveBeenCalledTimes(1);

    // (c) Dot & Key blocked on rich deal card
    const dotKeyRes = await adapter.postRichDealCard({
      id: 'deal_dot_key_1',
      title: 'Dot & Key Barrier Repair',
      merchant: 'Dot & Key',
      currentPriceINR: 395,
      socialMediaPublishersAllowed: true
    });
    expect(dotKeyRes.posted).toBe(false);
    expect(dotKeyRes.reason).toBe('SOCIAL_MEDIA_PUBLISHER_NOT_ALLOWED');
  });

  it('3. Reports truthful YouTube NOT_WIRED status and 100/day (1 unit/call) quota accounting', async () => {
    process.env.YOUTUBE_CLIENT_ID = 'yt_client_id_live_111';
    process.env.YOUTUBE_CLIENT_SECRET = 'yt_client_secret_live_111';
    process.env.YOUTUBE_REFRESH_TOKEN = 'yt_refresh_token_live_111';

    const status = YouTubeShortsUploader.getInstance().getStatus();
    expect(status.configured).toBe(false);
    expect(status.operational).toBe(false);
    expect(status.status).toBe('NOT_WIRED_NO_RENDERER_OR_ROUTE');
    expect(status.oauthCredentialsPresent).toBe(true);
    expect(status.dailyUploadCap).toBe(YOUTUBE_DAILY_UPLOAD_CAP);
    expect(status.unitsPerUpload).toBe(YOUTUBE_UPLOAD_UNITS);
    expect(YOUTUBE_DAILY_UPLOAD_CAP).toBe(100);
    expect(YOUTUBE_UPLOAD_UNITS).toBe(1);

    const ledger = await UnifiedQuotaService.getInstance().getAllProviderQuotaStatus();
    expect(ledger.youtube_upload.cap).toBe(100);
    expect(ledger.youtube_upload.safetyReserve).toBe(10);
  });

  it('4. Prevents maxJobs=0 cron smoke check from enqueueing jobs and counts ISO-8601 workflow executions in 24h window', async () => {
    const app = new Hono();
    app.route('/api/v1', apiRouter);

    const claimSmoke = await app.request('/api/v1/cron/worker/claim-and-run?budgetMs=5000&maxJobs=0', {
      method: 'POST',
      headers: { 'X-Cron-Secret': 'cron_ping_default_dev' }
    });
    expect(claimSmoke.status).toBe(200);
    const queuedCount = (getDb().prepare(`SELECT COUNT(*) as cnt FROM automation_jobs WHERE status = 'QUEUED'`).get() as any).cnt;
    expect(queuedCount).toBe(0);

    // Insert ISO-8601 execution record from 1 hour ago and verify recentWorkflowExecutions24h counts it
    const oneHourAgoIso = new Date(Date.now() - 60 * 60 * 1000).toISOString();
    getDb().pragma('foreign_keys = OFF');
    getDb()
      .prepare(
        `INSERT INTO automation_execution_log (id, workflow_id, trigger_source, started_at, completed_at, duration_ms, status, created_at)
         VALUES ('exec_pr111_1', 'daily_market_demand_research', 'CLOUDFLARE_CRON', ?, ?, 250, 'COMPLETED', ?)`
      )
      .run(oneHourAgoIso, oneHourAgoIso, oneHourAgoIso);

    const { OwnerAuthService } = await import('../../src/auth/owner-auth.js');
    const ownerSession = OwnerAuthService.getInstance().createSession('127.0.0.1');
    const statusRes = await app.request('/api/v1/public/autonomy-status', {
      headers: { Authorization: `Bearer ${ownerSession.token}` }
    });
    expect(statusRes.status).toBe(200);
    const statusJson = (await statusRes.json()) as any;
    expect(statusJson.recentWorkflowExecutions24h.totalExecutions).toBe(1);
    expect(statusJson.recentWorkflowExecutions24h.completed).toBe(1);
  });
});
