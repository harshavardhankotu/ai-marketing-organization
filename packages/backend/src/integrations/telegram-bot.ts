import { createHash } from 'crypto';
import { isPlaceholderCredential } from '../config/env.js';
import { getDb } from '../db/client.js';
import { D1RevenueRepository } from '../db/d1-revenue-repository.js';

export interface ScheduledDealUpdate {
  dealId: string;
  title: string;
  merchant: string;
  currentPriceINR: number;
  referencePriceINR?: number | null;
  unitVolumeMl?: number | null;
  pricePerMlINR?: number | null;
  dealUrl: string;
  affiliateNetwork?: string;
  availability?: string;
  productVerified?: boolean;
  socialMediaPublishersAllowed?: boolean;
  evidence?: {
    socialMediaPublishersAllowed?: boolean;
    social_media_publishers_allowed?: boolean;
  };
  disclosureText?: string;
}

export interface TelegramBotConfig {
  botToken?: string;
  channelId?: string;
  dailyPostLimit?: number;
  dealCooldownDays?: number;
  maxRetries?: number;
  maxRetryAfterSeconds?: number;
  minIntervalMs?: number;
  requestTimeoutMs?: number;
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
  nowFn?: () => number;
}

export type TelegramSendStatus =
  | 'SENT'
  | 'SKIPPED_UNCONFIGURED'
  | 'SKIPPED_INELIGIBLE'
  | 'SKIPPED_DUPLICATE'
  | 'SKIPPED_DAILY_LIMIT'
  | 'RATE_LIMITED'
  | 'AUTH_ERROR'
  | 'FAILED';

export interface TelegramDealSendResult {
  dealId: string;
  status: TelegramSendStatus;
  posted: boolean;
  messageId?: number;
  attempts: number;
  retryAfterSeconds?: number;
  reason?: string;
}

export interface ScheduledBatchDispatchResult {
  sent: number;
  skipped: number;
  rateLimited: number;
  failed: number;
  retryAfterSeconds?: number;
  abortedReason?: string;
  results: TelegramDealSendResult[];
}

interface TelegramApiErrorPayload {
  ok?: boolean;
  error_code?: number;
  description?: string;
  parameters?: {
    retry_after?: number;
    migrate_to_chat_id?: number;
  };
}

const DEFAULT_DAILY_POST_LIMIT = 3;
const DEFAULT_DEAL_COOLDOWN_DAYS = 7;
const DEFAULT_MAX_RETRIES = 2;
const DEFAULT_MAX_RETRY_AFTER_SECONDS = 30;
const DEFAULT_MIN_INTERVAL_MS = 3500; // <= ~17 msgs/min to respect Telegram per-channel burst limits
const DEFAULT_REQUEST_TIMEOUT_MS = 10000;
const TELEGRAM_EVENT_CLAIM = 'TELEGRAM_BOT_DEAL_CLAIMED';
const TELEGRAM_EVENT_SENT = 'TELEGRAM_BOT_DEAL_SENT';

export function escapeTelegramHtml(input: string): string {
  return String(input || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function isSocialPublisherEligible(deal: ScheduledDealUpdate): boolean {
  if (!deal) return false;
  if (deal.evidence?.socialMediaPublishersAllowed === false) return false;
  if (deal.evidence?.social_media_publishers_allowed === false) return false;
  return deal.socialMediaPublishersAllowed === true;
}

export class TelegramBotService {
  private static instance: TelegramBotService | null = null;
  private readonly config: TelegramBotConfig;
  private readonly d1Repo = D1RevenueRepository.getInstance();
  private rateLimitedUntilMs = 0;
  private scheduleTimer: ReturnType<typeof setInterval> | null = null;
  private isDispatchRunning = false;

  constructor(config: TelegramBotConfig = {}) {
    this.config = config;
  }

  public static getInstance(): TelegramBotService {
    if (!TelegramBotService.instance) {
      TelegramBotService.instance = new TelegramBotService();
    }
    return TelegramBotService.instance;
  }

  public static resetInstance(): void {
    if (TelegramBotService.instance) {
      TelegramBotService.instance.stopSchedule();
    }
    TelegramBotService.instance = null;
  }

  private now(): number {
    return this.config.nowFn ? this.config.nowFn() : Date.now();
  }

  private sleep(ms: number): Promise<void> {
    if (this.config.sleepFn) return this.config.sleepFn(ms);
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  public getBotToken(): string {
    const raw = (
      this.config.botToken ??
      process.env.TELEGRAM_BOT_TOKEN ??
      process.env.TELEGRAM_TOKEN ??
      process.env.TG_BOT_TOKEN ??
      process.env.TELEGRAM_API_TOKEN ??
      ''
    ).trim();
    if (!raw || isPlaceholderCredential(raw)) return '';
    return raw;
  }

  public getChannelId(): string {
    const raw = (
      this.config.channelId ??
      process.env.TELEGRAM_CHANNEL_ID ??
      process.env.TELEGRAM_CHAT_ID ??
      process.env.TG_CHANNEL_ID ??
      ''
    ).trim();
    if (!raw) return '';
    if (/^-?\d{5,20}$/.test(raw)) return raw;
    if (raw.startsWith('@') && raw.length >= 5) return raw;
    return isPlaceholderCredential(raw) ? '' : raw;
  }

  public isConfigured(): boolean {
    if (process.env.TELEGRAM_ENABLED === 'false') return false;
    return Boolean(this.getBotToken() && this.getChannelId());
  }

  public getRateLimitRemainingSeconds(): number {
    const remainingMs = this.rateLimitedUntilMs - this.now();
    return remainingMs > 0 ? Math.ceil(remainingMs / 1000) : 0;
  }

  public clearRateLimitForTesting(): void {
    this.rateLimitedUntilMs = 0;
  }

  private redactToken(message: string, token: string): string {
    let safe = String(message || '');
    if (token) {
      safe = safe.split(token).join('[REDACTED_BOT_TOKEN]');
    }
    return safe.replace(/bot\d+:[A-Za-z0-9_-]+/g, 'bot[REDACTED_BOT_TOKEN]');
  }

  private validateDeal(deal: ScheduledDealUpdate): string | null {
    if (!deal || !String(deal.dealId || '').trim()) return 'MISSING_DEAL_ID';
    if (!String(deal.title || '').trim()) return 'MISSING_TITLE';
    if (!String(deal.merchant || '').trim()) return 'MISSING_MERCHANT';
    if (!Number.isFinite(deal.currentPriceINR) || deal.currentPriceINR <= 0) {
      return 'INVALID_PRICE_INR';
    }
    if (deal.availability === 'OUT_OF_STOCK') return 'OUT_OF_STOCK';
    if (deal.productVerified === false) return 'PRODUCT_NOT_VERIFIED';
    if (!isSocialPublisherEligible(deal)) {
      return 'SOCIAL_PUBLISHER_NOT_ALLOWED';
    }
    const url = String(deal.dealUrl || '').trim();
    if (!/^https:\/\/[^\s]+$/i.test(url)) return 'INVALID_DEAL_URL';
    return null;
  }

  public formatDealUpdateHtml(deal: ScheduledDealUpdate): string {
    const price = Math.round(deal.currentPriceINR);
    const mrp = deal.referencePriceINR ? Math.round(deal.referencePriceINR) : 0;
    const discountLine =
      mrp > price
        ? ` (MRP ₹${mrp.toLocaleString('en-IN')} · ${Math.round(((mrp - price) / mrp) * 100)}% off)`
        : '';
    const unitCostLine =
      deal.pricePerMlINR && deal.pricePerMlINR > 0
        ? `\n💧 Unit cost: ₹${deal.pricePerMlINR.toFixed(2)}/ml${deal.unitVolumeMl ? ` (${deal.unitVolumeMl} ml)` : ''}`
        : '';

    const defaultDisclosure =
      deal.affiliateNetwork === 'AMAZON_IN'
        ? '#Ad Disclosure: As an Amazon Associate we earn from qualifying purchases. Confirm live price on Amazon.in.'
        : '#Ad Affiliate Disclosure: Tracked Cuelinks partner link (Channel 331585). We may earn a commission at zero extra cost to you. Confirm live price & stock on the merchant store.';

    const disclosure = deal.disclosureText?.trim() || defaultDisclosure;

    return [
      `<b>${escapeTelegramHtml(deal.title)}</b>`,
      `💰 Observed Price: <b>₹${price.toLocaleString('en-IN')}</b>${escapeTelegramHtml(discountLine)} on ${escapeTelegramHtml(deal.merchant)}${escapeTelegramHtml(unitCostLine)}`,
      `🔗 <a href="${escapeTelegramHtml(deal.dealUrl)}">View Verified Deal &amp; Live Price</a>`,
      `<i>${escapeTelegramHtml(disclosure)}</i>`
    ].join('\n\n');
  }

  private async getTodayPostCount(): Promise<number> {
    let durableCount = 0;
    try {
      const row = await this.d1Repo.queryOne<{ cnt: number }>(
        'durable_events',
        `SELECT COUNT(*) as cnt
         FROM durable_events
         WHERE event_type IN (?, ?, 'TELEGRAM_POST_CLAIMED', 'TELEGRAM_GUIDE_POSTED')
           AND created_at >= date('now')`,
        [TELEGRAM_EVENT_CLAIM, TELEGRAM_EVENT_SENT]
      );
      durableCount = Number(row?.cnt || 0);
    } catch {}

    let localCount = 0;
    try {
      const row = getDb()
        .prepare(
          `SELECT COUNT(*) as cnt
           FROM durable_events
           WHERE event_type IN (?, ?, 'TELEGRAM_POST_CLAIMED', 'TELEGRAM_GUIDE_POSTED')
             AND created_at >= date('now')`
        )
        .get(TELEGRAM_EVENT_CLAIM, TELEGRAM_EVENT_SENT) as { cnt?: number } | undefined;
      localCount = Number(row?.cnt || 0);
    } catch {}

    return Math.max(durableCount, localCount);
  }

  private async hasRecentDealPost(dealId: string, cooldownDays: number): Promise<boolean> {
    const windowModifier = `-${Math.max(1, Math.floor(cooldownDays))} days`;
    const dealHash = createHash('sha256').update(dealId).digest('hex').slice(0, 24);
    const idPrefix = `tg_bot_deal_${dealHash}_%`;

    try {
      const row = await this.d1Repo.queryOne<{ id: string }>(
        'durable_events',
        `SELECT id FROM durable_events
         WHERE event_type IN (?, ?)
           AND id LIKE ?
           AND created_at >= datetime('now', ?)
         LIMIT 1`,
        [TELEGRAM_EVENT_CLAIM, TELEGRAM_EVENT_SENT, idPrefix, windowModifier]
      );
      if (row?.id) return true;
    } catch {}

    try {
      const localRow = getDb()
        .prepare(
          `SELECT id FROM durable_events
           WHERE event_type IN (?, ?)
             AND id LIKE ?
             AND created_at >= datetime('now', ?)
           LIMIT 1`
        )
        .get(TELEGRAM_EVENT_CLAIM, TELEGRAM_EVENT_SENT, idPrefix, windowModifier) as { id?: string } | undefined;
      if (localRow?.id) return true;
    } catch {}

    return false;
  }

  private async claimDealPost(dealId: string, channelId: string, dealUrl: string): Promise<{ claimed: boolean; claimId?: string; reason?: string }> {
    const utcDate = new Date(this.now()).toISOString().slice(0, 10);
    const dealHash = createHash('sha256').update(dealId).digest('hex').slice(0, 24);
    const claimId = `tg_bot_deal_${dealHash}_${utcDate}`;
    const payload = JSON.stringify({
      dealId,
      channelId,
      dealUrl,
      claimedAt: new Date(this.now()).toISOString()
    });

    try {
      const existing = await this.d1Repo.queryOne<{ id: string }>(
        'durable_events',
        `SELECT id FROM durable_events WHERE id = ? LIMIT 1`,
        [claimId]
      );
      if (existing?.id) {
        return { claimed: false, reason: `DUPLICATE_DEAL_POST_BLOCKED:${dealId}:${utcDate}` };
      }
      await this.d1Repo.executeWrite(
        'durable_events',
        `INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
         VALUES (?, ?, 'org_owner_primary', ?, datetime('now'))`,
        [claimId, TELEGRAM_EVENT_CLAIM, payload]
      );
      return { claimed: true, claimId };
    } catch (err: any) {
      const msg = String(err?.message || '');
      if (msg.toLowerCase().includes('unique')) {
        return { claimed: false, reason: `DUPLICATE_DEAL_POST_BLOCKED:${dealId}:${utcDate}` };
      }
      return { claimed: false, reason: `CLAIM_WRITE_FAILED:${msg.slice(0, 140)}` };
    }
  }

  private async releaseClaim(claimId: string): Promise<void> {
    try {
      await this.d1Repo.executeWrite(
        'durable_events',
        `DELETE FROM durable_events WHERE id = ? AND event_type = ?`,
        [claimId, TELEGRAM_EVENT_CLAIM]
      );
    } catch {}
  }

  private async markClaimSent(claimId: string, dealId: string, channelId: string, messageId: number): Promise<void> {
    try {
      await this.d1Repo.executeWrite(
        'durable_events',
        `UPDATE durable_events
         SET event_type = ?, payload_json = ?
         WHERE id = ?`,
        [
          TELEGRAM_EVENT_SENT,
          JSON.stringify({
            dealId,
            channelId,
            messageId,
            sentAt: new Date(this.now()).toISOString()
          }),
          claimId
        ]
      );
    } catch {}
  }

  private parseRetryAfterSeconds(res: Response, parsedBody: TelegramApiErrorPayload | null): number {
    const bodyRetry = Number(parsedBody?.parameters?.retry_after);
    if (Number.isFinite(bodyRetry) && bodyRetry > 0) {
      return Math.ceil(bodyRetry);
    }
    const headerVal = res.headers?.get?.('retry-after');
    if (headerVal) {
      const numeric = Number(headerVal);
      if (Number.isFinite(numeric) && numeric > 0) {
        return Math.ceil(numeric);
      }
      const parsedDate = Date.parse(headerVal);
      if (Number.isFinite(parsedDate)) {
        const diffSec = Math.ceil((parsedDate - this.now()) / 1000);
        if (diffSec > 0) return diffSec;
      }
    }
    return 5;
  }

  /**
   * Sends a single deal update to the configured Telegram channel with:
   * - Social-publisher & deal validation
   * - Daily quota & multi-day duplicate protection via durable_events
   * - Telegram HTTP 429 retry_after handling, flood cooldown, and bounded retry
   */
  public async sendDealUpdate(deal: ScheduledDealUpdate): Promise<TelegramDealSendResult> {
    const dealId = String(deal?.dealId || 'unknown');

    if (!this.isConfigured()) {
      return {
        dealId,
        status: 'SKIPPED_UNCONFIGURED',
        posted: false,
        attempts: 0,
        reason: 'TELEGRAM_NOT_CONFIGURED: Set TELEGRAM_BOT_TOKEN and TELEGRAM_CHANNEL_ID.'
      };
    }

    const validationError = this.validateDeal(deal);
    if (validationError) {
      return {
        dealId,
        status: 'SKIPPED_INELIGIBLE',
        posted: false,
        attempts: 0,
        reason: validationError
      };
    }

    const activeCooldownSec = this.getRateLimitRemainingSeconds();
    if (activeCooldownSec > 0) {
      return {
        dealId,
        status: 'RATE_LIMITED',
        posted: false,
        attempts: 0,
        retryAfterSeconds: activeCooldownSec,
        reason: `TELEGRAM_COOLDOWN_ACTIVE: Retry after ${activeCooldownSec}s.`
      };
    }

    const dailyLimit = this.config.dailyPostLimit ?? DEFAULT_DAILY_POST_LIMIT;
    const todayCount = await this.getTodayPostCount();
    if (todayCount >= dailyLimit) {
      return {
        dealId,
        status: 'SKIPPED_DAILY_LIMIT',
        posted: false,
        attempts: 0,
        reason: `DAILY_LIMIT_EXCEEDED: ${todayCount}/${dailyLimit} posts sent today.`
      };
    }

    const cooldownDays = this.config.dealCooldownDays ?? DEFAULT_DEAL_COOLDOWN_DAYS;
    if (await this.hasRecentDealPost(dealId, cooldownDays)) {
      return {
        dealId,
        status: 'SKIPPED_DUPLICATE',
        posted: false,
        attempts: 0,
        reason: `DUPLICATE_COOLDOWN_ACTIVE: Deal '${dealId}' already posted within ${cooldownDays}d.`
      };
    }

    const token = this.getBotToken();
    const channelId = this.getChannelId();
    const claim = await this.claimDealPost(dealId, channelId, deal.dealUrl);
    if (!claim.claimed || !claim.claimId) {
      return {
        dealId,
        status: claim.reason?.startsWith('DUPLICATE_') ? 'SKIPPED_DUPLICATE' : 'FAILED',
        posted: false,
        attempts: 0,
        reason: claim.reason || 'CLAIM_REJECTED'
      };
    }

    const fetchFn = this.config.fetchFn || fetch;
    const maxRetries = Math.max(0, this.config.maxRetries ?? DEFAULT_MAX_RETRIES);
    const maxRetryAfterSec = Math.max(1, this.config.maxRetryAfterSeconds ?? DEFAULT_MAX_RETRY_AFTER_SECONDS);
    const timeoutMs = Math.max(1000, this.config.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS);
    const endpoint = `https://api.telegram.org/bot${token}/sendMessage`;
    const htmlText = this.formatDealUpdateHtml(deal);

    let attempts = 0;
    let lastErrorReason = 'UNKNOWN_TELEGRAM_ERROR';
    let lastRetryAfterSec: number | undefined;

    for (let attempt = 0; attempt <= maxRetries; attempt++) {
      attempts = attempt + 1;
      try {
        const res = await fetchFn(endpoint, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: channelId,
            text: htmlText,
            parse_mode: 'HTML',
            disable_web_page_preview: false
          }),
          signal: AbortSignal.timeout(timeoutMs)
        });

        const rawBody = await res.text().catch(() => '');
        let parsedBody: TelegramApiErrorPayload & { result?: { message_id?: number } } | null = null;
        try {
          parsedBody = rawBody ? JSON.parse(rawBody) : null;
        } catch {}

        if (res.ok && parsedBody?.ok !== false) {
          const messageId = Number(parsedBody?.result?.message_id || 0) || 1;
          await this.markClaimSent(claim.claimId, dealId, channelId, messageId);
          return {
            dealId,
            status: 'SENT',
            posted: true,
            messageId,
            attempts
          };
        }

        // HTTP 429: Telegram Flood Control / Rate Limit
        if (res.status === 429) {
          const retryAfterSeconds = this.parseRetryAfterSeconds(res, parsedBody);
          lastRetryAfterSec = retryAfterSeconds;
          lastErrorReason = this.redactToken(
            `TELEGRAM_RATE_LIMITED: HTTP 429 (retry_after=${retryAfterSeconds}s) ${parsedBody?.description || ''}`.trim(),
            token
          );

          // If retry_after exceeds safe inline wait or retries are exhausted, record cooldown and release claim
          // (HTTP 429 from Telegram guarantees the message was NOT delivered).
          if (retryAfterSeconds > maxRetryAfterSec || attempt >= maxRetries) {
            this.rateLimitedUntilMs = this.now() + retryAfterSeconds * 1000;
            await this.releaseClaim(claim.claimId);
            return {
              dealId,
              status: 'RATE_LIMITED',
              posted: false,
              attempts,
              retryAfterSeconds,
              reason: lastErrorReason
            };
          }

          await this.sleep(retryAfterSeconds * 1000);
          continue;
        }

        // Deterministic 4xx client/auth errors (message definitely not delivered -> release claim)
        if (res.status >= 400 && res.status < 500) {
          await this.releaseClaim(claim.claimId);
          const safeDesc = this.redactToken(parsedBody?.description || rawBody.slice(0, 180), token);
          const isAuthErr = res.status === 401 || res.status === 403;
          return {
            dealId,
            status: isAuthErr ? 'AUTH_ERROR' : 'FAILED',
            posted: false,
            attempts,
            reason: `TELEGRAM_HTTP_${res.status}: ${safeDesc || 'Request rejected'}`
          };
        }

        // 5xx transient server error: retry with exponential backoff; preserve claim if all retries fail
        lastErrorReason = this.redactToken(
          `TELEGRAM_HTTP_${res.status}: ${parsedBody?.description || rawBody.slice(0, 160)}`,
          token
        );
        if (attempt < maxRetries) {
          const backoffMs = Math.min(maxRetryAfterSec * 1000, 1000 * Math.pow(2, attempt));
          await this.sleep(backoffMs);
          continue;
        }
      } catch (err: any) {
        lastErrorReason = this.redactToken(`TELEGRAM_NETWORK_ERROR: ${err?.message || 'Request failed'}`, token);
        // On network/timeout error after request dispatch, Telegram delivery is uncertain:
        // preserve claim and do NOT blindly re-send if we already attempted delivery.
        return {
          dealId,
          status: 'FAILED',
          posted: false,
          attempts,
          reason: lastErrorReason
        };
      }
    }

    return {
      dealId,
      status: lastRetryAfterSec ? 'RATE_LIMITED' : 'FAILED',
      posted: false,
      attempts,
      retryAfterSeconds: lastRetryAfterSec,
      reason: lastErrorReason
    };
  }

  /**
   * Dispatches a scheduled batch of deal updates to the configured Telegram channel,
   * spacing messages to stay inside Telegram flood limits and halting early on 429/auth errors.
   */
  public async sendScheduledDealUpdates(
    deals: ScheduledDealUpdate[],
    options?: { maxPostsPerRun?: number }
  ): Promise<ScheduledBatchDispatchResult> {
    const results: TelegramDealSendResult[] = [];
    const maxPostsPerRun = Math.max(1, options?.maxPostsPerRun ?? (this.config.dailyPostLimit ?? DEFAULT_DAILY_POST_LIMIT));
    const minIntervalMs = Math.max(0, this.config.minIntervalMs ?? DEFAULT_MIN_INTERVAL_MS);

    let sent = 0;
    let skipped = 0;
    let rateLimited = 0;
    let failed = 0;
    let retryAfterSeconds: number | undefined;
    let abortedReason: string | undefined;

    for (const deal of deals || []) {
      if (sent >= maxPostsPerRun) {
        break;
      }

      if (sent > 0 && minIntervalMs > 0) {
        await this.sleep(minIntervalMs);
      }

      const res = await this.sendDealUpdate(deal);
      results.push(res);

      if (res.status === 'SENT') {
        sent++;
      } else if (res.status === 'RATE_LIMITED') {
        rateLimited++;
        retryAfterSeconds = res.retryAfterSeconds;
        abortedReason = res.reason;
        break;
      } else if (res.status === 'AUTH_ERROR' || res.status === 'SKIPPED_UNCONFIGURED' || res.status === 'SKIPPED_DAILY_LIMIT') {
        if (res.status === 'AUTH_ERROR') failed++;
        else skipped++;
        abortedReason = res.reason;
        break;
      } else if (res.status === 'SKIPPED_INELIGIBLE' || res.status === 'SKIPPED_DUPLICATE') {
        skipped++;
      } else {
        failed++;
      }
    }

    return {
      sent,
      skipped,
      rateLimited,
      failed,
      retryAfterSeconds,
      abortedReason,
      results
    };
  }

  /**
   * Starts a recurring interval schedule to fetch and dispatch deal updates with overlap protection.
   */
  public startSchedule(
    fetchDeals: () => Promise<ScheduledDealUpdate[]>,
    intervalMs: number = 6 * 60 * 60 * 1000,
    options?: { maxPostsPerRun?: number; onResult?: (result: ScheduledBatchDispatchResult) => void }
  ): { started: boolean; intervalMs: number } {
    this.stopSchedule();
    const safeIntervalMs = Math.max(60_000, Math.floor(intervalMs));

    const runTick = async () => {
      if (this.isDispatchRunning) return;
      this.isDispatchRunning = true;
      try {
        const deals = await fetchDeals();
        const summary = await this.sendScheduledDealUpdates(deals, {
          maxPostsPerRun: options?.maxPostsPerRun
        });
        options?.onResult?.(summary);
      } catch (err: any) {
        const token = this.getBotToken();
        console.warn(`[TelegramBotService] Scheduled tick failed: ${this.redactToken(err?.message || 'unknown error', token)}`);
      } finally {
        this.isDispatchRunning = false;
      }
    };

    this.scheduleTimer = setInterval(() => {
      void runTick();
    }, safeIntervalMs);
    if (typeof (this.scheduleTimer as any).unref === 'function') {
      (this.scheduleTimer as any).unref();
    }

    return { started: true, intervalMs: safeIntervalMs };
  }

  public stopSchedule(): void {
    if (this.scheduleTimer) {
      clearInterval(this.scheduleTimer);
      this.scheduleTimer = null;
    }
  }
}
