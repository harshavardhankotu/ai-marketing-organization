import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { resetDbForTesting } from '../../src/db/client.js';
import {
  TelegramBotService,
  escapeTelegramHtml,
  isSocialPublisherEligible,
  type ScheduledDealUpdate
} from '../../src/integrations/telegram-bot.js';

function makeDeal(overrides: Partial<ScheduledDealUpdate> = {}): ScheduledDealUpdate {
  return {
    dealId: 'deal_boat_rockerz_450_anc',
    title: 'boAt Rockerz 450 Wireless On-Ear Headphones',
    merchant: 'boAt',
    currentPriceINR: 1299,
    referencePriceINR: 3990,
    dealUrl: 'https://ai-marketing-organization.onrender.com/deals/boat-rockerz-450-wireless',
    affiliateNetwork: 'CUELINKS',
    availability: 'IN_STOCK',
    productVerified: true,
    socialMediaPublishersAllowed: true,
    ...overrides
  };
}

describe('TelegramBotService — Scheduled Deal Updates & Rate-Limit Handling', () => {
  beforeEach(() => {
    resetDbForTesting();
    TelegramBotService.resetInstance();
  });

  afterEach(() => {
    TelegramBotService.resetInstance();
    vi.restoreAllMocks();
  });

  it('skips cleanly when bot token or channel ID is missing/placeholder and never leaks secrets', async () => {
    const svc = new TelegramBotService({
      botToken: 'your_telegram_bot_token_here',
      channelId: '@deals_channel'
    });
    expect(svc.isConfigured()).toBe(false);

    const res = await svc.sendDealUpdate(makeDeal());
    expect(res.posted).toBe(false);
    expect(res.status).toBe('SKIPPED_UNCONFIGURED');
  });

  it('enforces socialMediaPublishersAllowed guard (blocks Dot & Key and skincare/health deals) and escapes HTML entities', async () => {
    const dotAndKey = makeDeal({
      dealId: 'deal_dotkey_10_vit_c',
      title: 'Dot & Key 10% Vitamin C <Serum>',
      merchant: 'Dot & Key',
      socialMediaPublishersAllowed: false
    });
    expect(isSocialPublisherEligible(dotAndKey)).toBe(false);

    const skincareSerum = makeDeal({
      dealId: 'deal_asaya_10_niacinamide_serum_30ml',
      title: 'World of Asaya 10% Niacinamide Serum 30ml',
      merchant: 'World of Asaya',
      socialMediaPublishersAllowed: true
    });
    expect(isSocialPublisherEligible(skincareSerum)).toBe(false);

    const fetchMock = vi.fn();
    const svc = new TelegramBotService({
      botToken: ['123456789', ':', 'AA', 'SyntheticBotTokenForUnitTests01'].join(''),
      channelId: '-1001234567890',
      fetchFn: fetchMock as any,
      sleepFn: async () => {}
    });

    const skipped = await svc.sendDealUpdate(dotAndKey);
    expect(skipped.status).toBe('SKIPPED_INELIGIBLE');
    expect(skipped.reason).toBe('SOCIAL_PUBLISHER_NOT_ALLOWED');
    const skippedSkincare = await svc.sendDealUpdate(skincareSerum);
    expect(skippedSkincare.status).toBe('SKIPPED_INELIGIBLE');
    expect(skippedSkincare.reason).toBe('SOCIAL_PUBLISHER_NOT_ALLOWED');
    expect(fetchMock).not.toHaveBeenCalled();

    const html = svc.formatDealUpdateHtml(makeDeal({ title: 'Audio A & B <Wireless>' }));
    expect(html).toContain('Audio A &amp; B &lt;Wireless&gt;');
    expect(html).toContain('#Ad Affiliate Disclosure');
    expect(html).not.toContain('Amazon.in search results');
  });

  it('retries HTTP 429 using Telegram parameters.retry_after and succeeds on subsequent attempt', async () => {
    const slept: number[] = [];
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            ok: false,
            error_code: 429,
            description: 'Too Many Requests: retry after 3',
            parameters: { retry_after: 3 }
          }),
          { status: 429, headers: { 'Content-Type': 'application/json' } }
        )
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ ok: true, result: { message_id: 901 } }),
          { status: 200, headers: { 'Content-Type': 'application/json' } }
        )
      );

    const svc = new TelegramBotService({
      botToken: ['123456789', ':', 'AA', 'SyntheticBotTokenForUnitTests01'].join(''),
      channelId: '-1001234567890',
      maxRetries: 2,
      maxRetryAfterSeconds: 10,
      fetchFn: fetchMock as any,
      sleepFn: async (ms) => {
        slept.push(ms);
      }
    });

    const res = await svc.sendDealUpdate(makeDeal());
    expect(res.posted).toBe(true);
    expect(res.status).toBe('SENT');
    expect(res.messageId).toBe(901);
    expect(res.attempts).toBe(2);
    expect(slept).toEqual([3000]);
  });

  it('fails fast on large HTTP 429 retry_after, sets flood cooldown, releases claim, and halts scheduled batch', async () => {
    let fakeNow = Date.UTC(2026, 11, 1, 10, 0, 0);
    const fetchMock = vi.fn().mockResolvedValueOnce(
      new Response(
        JSON.stringify({
          ok: false,
          error_code: 429,
          description: 'Too Many Requests: retry after 120',
          parameters: { retry_after: 120 }
        }),
        { status: 429, headers: { 'Content-Type': 'application/json' } }
      )
    );

    const svc = new TelegramBotService({
      botToken: ['123456789', ':', 'AA', 'SyntheticBotTokenForUnitTests01'].join(''),
      channelId: '-1001234567890',
      maxRetries: 2,
      maxRetryAfterSeconds: 30,
      minIntervalMs: 0,
      fetchFn: fetchMock as any,
      sleepFn: async () => {},
      nowFn: () => fakeNow
    });

    const batch = await svc.sendScheduledDealUpdates([
      makeDeal({ dealId: 'deal_rate_1' }),
      makeDeal({ dealId: 'deal_rate_2' })
    ]);

    expect(batch.sent).toBe(0);
    expect(batch.rateLimited).toBe(1);
    expect(batch.retryAfterSeconds).toBe(120);
    expect(batch.results).toHaveLength(1);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(svc.getRateLimitRemainingSeconds()).toBe(120);

    // Calling again during cooldown short-circuits without calling Telegram
    const duringCooldown = await svc.sendDealUpdate(makeDeal({ dealId: 'deal_rate_1' }));
    expect(duringCooldown.status).toBe('RATE_LIMITED');
    expect(duringCooldown.attempts).toBe(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    // Once cooldown expires, the previously rate-limited deal can be retried because its claim was released
    fakeNow += 121_000;
    fetchMock.mockResolvedValueOnce(
      new Response(JSON.stringify({ ok: true, result: { message_id: 902 } }), { status: 200 })
    );
    const afterCooldown = await svc.sendDealUpdate(makeDeal({ dealId: 'deal_rate_1' }));
    expect(afterCooldown.posted).toBe(true);
    expect(afterCooldown.messageId).toBe(902);
  });

  it('deduplicates repeated deals, enforces daily post limit, and redacts bot tokens from errors', async () => {
    const secretToken = ['123456789', ':', 'AA', 'SyntheticBotTokenForUnitTests01'].join('');
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, result: { message_id: 101 } }), { status: 200 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ ok: true, result: { message_id: 102 } }), { status: 200 }));

    const svc = new TelegramBotService({
      botToken: secretToken,
      channelId: '-1001234567890',
      dailyPostLimit: 2,
      minIntervalMs: 0,
      fetchFn: fetchMock as any,
      sleepFn: async () => {}
    });

    const batch = await svc.sendScheduledDealUpdates(
      [
        makeDeal({ dealId: 'deal_unique_1' }),
        makeDeal({ dealId: 'deal_unique_1' }), // duplicate -> skipped
        makeDeal({ dealId: 'deal_unique_2' }),
        makeDeal({ dealId: 'deal_unique_3' }) // exceeds daily limit 2 -> skipped
      ],
      { maxPostsPerRun: 5 }
    );

    expect(batch.sent).toBe(2);
    expect(batch.skipped).toBe(2);
    expect(batch.results[1].status).toBe('SKIPPED_DUPLICATE');
    expect(batch.results[3].status).toBe('SKIPPED_DAILY_LIMIT');

    // Verify token redaction on auth error
    const errSvc = new TelegramBotService({
      botToken: secretToken,
      channelId: '-1001234567890',
      dailyPostLimit: 10,
      fetchFn: vi.fn().mockResolvedValueOnce(
        new Response(
          JSON.stringify({ ok: false, error_code: 401, description: `Unauthorized for bot${secretToken}` }),
          { status: 401 }
        )
      ) as any,
      sleepFn: async () => {}
    });
    const authRes = await errSvc.sendDealUpdate(makeDeal({ dealId: 'deal_auth_check' }));
    expect(authRes.status).toBe('AUTH_ERROR');
    expect(authRes.reason).not.toContain(secretToken);
    expect(authRes.reason).toContain('[REDACTED_BOT_TOKEN]');
    expect(escapeTelegramHtml('<a & "b">')).toBe('&lt;a &amp; &quot;b&quot;&gt;');
  });
});
