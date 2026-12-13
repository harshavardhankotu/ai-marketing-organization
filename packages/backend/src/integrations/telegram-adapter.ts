import { createHash } from 'crypto';
import { evaluateSocialDealEligibility } from '@ai-marketing/shared';
import { getDb } from '../db/client.js';
import { getTrustedPublicSiteUrl, isPlaceholderCredential } from '../config/env.js';
import { D1RevenueRepository } from '../db/d1-revenue-repository.js';

export interface TelegramInlineButton {
  text: string;
  url?: string;
  callback_data?: string;
}

export interface TelegramPostOptions {
  guideTitle: string;
  guideUrl: string;
  dealId?: string;
  disclosureText?: string;
  messageHtmlOverride?: string;
  inlineKeyboard?: TelegramInlineButton[][];
  fetchFn?: typeof fetch;
  sleepFn?: (ms: number) => Promise<void>;
}

export interface TelegramPostResult {
  posted: boolean;
  messageId?: number;
  retryAfterSeconds?: number;
  reason?: string;
}

export interface TelegramBotStatus {
  connected: boolean;
  configured?: boolean;
  botUsername: string | null;
  chatIdConfigured: boolean;
  channelConfigured?: boolean;
  botId?: number;
  status: 'LIVE_ENABLED' | 'READY_AWAITING_BOT_TOKEN';
  syndicationStatus?: 'LIVE_ENABLED' | 'READY_AWAITING_BOT_TOKEN';
  telegramEnabled?: boolean;
  telegramEnabledEnv?: string;
  dailyPostLimit?: number;
  missingRequirement: 'MISSING_BOT_TOKEN' | 'MISSING_CHAT_ID' | 'MISSING_TELEGRAM_ENABLED' | null;
}

export class TelegramBotAdapter {
  private static instance: TelegramBotAdapter | null = null;
  private readonly defaultDisclosure = '#Ad Disclosure: Verified partner affiliate link. We may earn a commission on qualifying purchases at no extra cost to you.';
  private d1Repo = D1RevenueRepository.getInstance();

  private cachedGetMe: { data: any; expiresAt: number } | null = null;
  private floodCooldownUntilMs = 0;
  private static telegramPostCountCache: { count: number; expiresAt: number } | null = null;

  public static getInstance(): TelegramBotAdapter {
    if (!TelegramBotAdapter.instance) {
      TelegramBotAdapter.instance = new TelegramBotAdapter();
    }
    return TelegramBotAdapter.instance;
  }

  public static resetInstance(): void {
    TelegramBotAdapter.instance = null;
    TelegramBotAdapter.telegramPostCountCache = null;
  }

  public static resetTelegramPostCountCacheForTesting(): void {
    TelegramBotAdapter.telegramPostCountCache = null;
  }

  /**
   * Resolves bot token from all known environment variable aliases.
   */
  public getToken(): string {
    const raw = (
      process.env.TELEGRAM_BOT_TOKEN ||
      process.env.TELEGRAM_TOKEN ||
      process.env.TG_BOT_TOKEN ||
      process.env.TELEGRAM_API_TOKEN ||
      process.env.TELEGRAM_BOT_HTTP_API ||
      ''
    ).trim();
    if (!raw || isPlaceholderCredential(raw)) return '';
    return raw;
  }

  public getBotToken(): string {
    return this.getToken();
  }

  public getWebhookSecret(): string {
    const explicit = (process.env.TELEGRAM_WEBHOOK_SECRET || '').trim();
    if (explicit && !isPlaceholderCredential(explicit)) return explicit;
    return '';
  }

  private isValidChatId(raw: string): boolean {
    const val = raw.trim();
    if (!val) return false;
    if (/^-?\d{5,20}$/.test(val)) return true;
    return val.startsWith('@') ? val.length >= 5 : !isPlaceholderCredential(val);
  }

  /**
   * Resolves target channel/chat ID from environment or auto-discovers via getUpdates.
   */
  public async getChatId(): Promise<string> {
    const envChatId = (
      process.env.TELEGRAM_CHAT_ID ||
      process.env.TELEGRAM_CHANNEL_ID ||
      process.env.TG_CHANNEL_ID ||
      ''
    ).trim();
    if (this.isValidChatId(envChatId)) return envChatId;

    // Check cached chat ID in D1 durable_events
    try {
      const db = getDb();
      const cached = db.prepare(
        `SELECT payload_json FROM durable_events WHERE id = 'tg_chat_discovered' AND event_type = 'TELEGRAM_CHAT_DISCOVERED' LIMIT 1`
      ).get() as any;
      if (cached?.payload_json) {
        const parsed = JSON.parse(cached.payload_json);
        if (parsed?.chatId) return String(parsed.chatId).trim();
      }
    } catch {}

    // Auto-discover via getUpdates if token is set
    const token = this.getToken();
    if (!token || process.env.VITEST) return '';

    try {
      const res = await fetch(`https://api.telegram.org/bot${token}/getUpdates?limit=5`, {
        signal: AbortSignal.timeout(8000)
      });
      if (res.ok) {
        const data = (await res.json()) as any;
        const updates = Array.isArray(data?.result) ? data.result : [];
        for (const u of updates.reverse()) {
          const chatId = u.channel_post?.chat?.id || u.message?.chat?.id || u.my_chat_member?.chat?.id;
          if (chatId) {
            const discovered = String(chatId).trim();
            try {
              await this.d1Repo.executeWrite(
                'durable_events',
                `INSERT OR REPLACE INTO durable_events (id, event_type, payload_json, created_at)
                 VALUES ('tg_chat_discovered', 'TELEGRAM_CHAT_DISCOVERED', ?, datetime('now'))`,
                [JSON.stringify({ chatId: discovered, discoveredAt: new Date().toISOString() })]
              );
            } catch {}
            return discovered;
          }
        }
      }
    } catch {}

    return '';
  }

  /**
   * Resolves private owner chat ID before public broadcast channel ID
   * so sensitive order/payment alerts are never posted to public deal channels.
   */
  public async getOwnerChatId(): Promise<string> {
    const ownerChatId = (
      process.env.TELEGRAM_OWNER_CHAT_ID ||
      process.env.TELEGRAM_ADMIN_CHAT_ID ||
      process.env.TELEGRAM_CHAT_ID ||
      ''
    ).trim();
    if (this.isValidChatId(ownerChatId)) return ownerChatId;
    return this.getChatId();
  }

  private isEnabledFlag(): boolean {
    return process.env.TELEGRAM_ENABLED?.trim().toLowerCase() === 'true';
  }

  public getSyndicationStatus(): 'LIVE_ENABLED' | 'READY_AWAITING_BOT_TOKEN' {
    const token = this.getToken();
    return this.isEnabledFlag() && Boolean(token)
      ? 'LIVE_ENABLED'
      : 'READY_AWAITING_BOT_TOKEN';
  }

  public isEnabled(): boolean {
    const token = this.getToken();
    return this.isEnabledFlag() && Boolean(token);
  }

  /**
   * Checks live Telegram bot status via getMe (cached for 10 minutes)
   */
  public async getStatus(): Promise<TelegramBotStatus> {
    const token = this.getToken();
    const telegramEnabled = this.isEnabledFlag();
    const telegramEnabledEnv = process.env.TELEGRAM_ENABLED?.trim() || 'MISSING';
    if (!token) {
      return {
        connected: false,
        botUsername: null,
        chatIdConfigured: false,
        status: 'READY_AWAITING_BOT_TOKEN',
        telegramEnabled,
        telegramEnabledEnv,
        missingRequirement: 'MISSING_BOT_TOKEN'
      };
    }

    const chatId = await this.getChatId();
    const chatIdConfigured = Boolean(chatId);
    if (!telegramEnabled) {
      return {
        connected: false,
        configured: true,
        botUsername: null,
        chatIdConfigured,
        channelConfigured: chatIdConfigured,
        status: 'READY_AWAITING_BOT_TOKEN',
        syndicationStatus: 'READY_AWAITING_BOT_TOKEN',
        telegramEnabled: false,
        telegramEnabledEnv,
        dailyPostLimit: 3,
        missingRequirement: 'MISSING_TELEGRAM_ENABLED'
      };
    }

    const resolvedStatus: 'LIVE_ENABLED' | 'READY_AWAITING_BOT_TOKEN' = chatIdConfigured
      ? 'LIVE_ENABLED'
      : 'READY_AWAITING_BOT_TOKEN';
    const missingRequirement: 'MISSING_BOT_TOKEN' | 'MISSING_CHAT_ID' | 'MISSING_TELEGRAM_ENABLED' | null = chatIdConfigured
      ? null
      : 'MISSING_CHAT_ID';

    // Return cached getMe if within 10 minutes
    const now = Date.now();
    if (this.cachedGetMe && this.cachedGetMe.expiresAt > now) {
      return {
        connected: chatIdConfigured,
        configured: true,
        botUsername: this.cachedGetMe.data?.username || null,
        botId: this.cachedGetMe.data?.id,
        chatIdConfigured,
        channelConfigured: chatIdConfigured,
        status: resolvedStatus,
        syndicationStatus: resolvedStatus,
        telegramEnabled,
        telegramEnabledEnv,
        dailyPostLimit: 3,
        missingRequirement
      };
    }

    if (process.env.VITEST) {
      return {
        connected: chatIdConfigured,
        configured: true,
        botUsername: 'MockTestBot',
        chatIdConfigured,
        channelConfigured: chatIdConfigured,
        status: resolvedStatus,
        syndicationStatus: resolvedStatus,
        telegramEnabled,
        telegramEnabledEnv,
        dailyPostLimit: 3,
        missingRequirement
      };
    }

    try {
      const res = await fetch(`https://api.telegram.org/bot${token}/getMe`, {
        signal: AbortSignal.timeout(8000)
      });
      if (res.ok) {
        const json = (await res.json()) as any;
        if (json?.ok && json.result?.username) {
          this.cachedGetMe = {
            data: json.result,
            expiresAt: now + 10 * 60 * 1000 // 10 minutes
          };
          return {
            connected: chatIdConfigured,
            configured: true,
            botUsername: json.result.username,
            botId: json.result.id,
            chatIdConfigured,
            channelConfigured: chatIdConfigured,
            status: resolvedStatus,
            syndicationStatus: resolvedStatus,
            telegramEnabled,
            telegramEnabledEnv,
            dailyPostLimit: 3,
            missingRequirement
          };
        }
      }
    } catch {}

    return {
      connected: false,
      configured: true,
      botUsername: null,
      chatIdConfigured,
      channelConfigured: chatIdConfigured,
      status: 'READY_AWAITING_BOT_TOKEN',
      syndicationStatus: this.getSyndicationStatus(),
      dailyPostLimit: 3,
      missingRequirement
    };
  }

  /**
   * Sends an instant Telegram notification to the private owner chat (falls back to channel only if unset)
   */
  public async sendOwnerAlert(htmlText: string): Promise<boolean> {
    const token = this.getToken();
    if (!token || process.env.VITEST) return false;
    const chatId = await this.getOwnerChatId();
    if (!chatId) return false;

    try {
      const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: htmlText,
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: true }
        }),
        signal: AbortSignal.timeout(10000)
      });
      return res.ok;
    } catch {
      return false;
    }
  }

  public static parseWatchlistDeepLink(
    argText: string
  ): { valid: boolean; category?: string; maxBudgetINR?: number; rawPayload?: string } {
    const raw = String(argText || '').trim();
    if (!raw || raw.length > 64 || !/^[A-Za-z0-9_-]{1,64}$/.test(raw) || !raw.startsWith('w_')) {
      return { valid: false };
    }
    const body = raw.slice(2);
    if (!body) return { valid: false };
    const parts = body.split('_').filter(Boolean);
    if (parts.length === 0) return { valid: false };

    let maxBudgetINR: number | undefined;
    let catParts = [...parts];
    const last = catParts[catParts.length - 1];
    if (last && /^\d{2,6}$/.test(last)) {
      const parsed = Number(last);
      if (Number.isFinite(parsed) && parsed >= 50 && parsed <= 500000) {
        maxBudgetINR = parsed;
        catParts.pop();
      }
    }
    const rawCat = catParts.join(' ').trim();
    const category =
      rawCat && rawCat.toLowerCase() !== 'all' && rawCat.toLowerCase() !== 'any'
        ? rawCat.slice(0, 40)
        : undefined;
    if (!category && !maxBudgetINR) {
      return { valid: false };
    }
    return { valid: true, category, maxBudgetINR, rawPayload: raw };
  }

  public async sendDirectMessage(
    chatId: string,
    htmlText: string,
    fetchImpl?: typeof fetch,
    inlineKeyboard?: TelegramInlineButton[][]
  ): Promise<{ ok: boolean; messageId?: string; error?: string }> {
    const token = this.getToken();
    if (!token) return { ok: false, error: 'MISSING_BOT_TOKEN' };
    if (!this.isEnabled()) return { ok: false, error: 'MISSING_TELEGRAM_ENABLED' };
    const cleanChatId = String(chatId || '').trim();
    if (!cleanChatId) return { ok: false, error: 'MISSING_CHAT_ID' };
    const fetchFn = fetchImpl || fetch;
    try {
      const bodyPayload: Record<string, any> = {
        chat_id: cleanChatId,
        text: htmlText,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true }
      };
      if (inlineKeyboard && inlineKeyboard.length > 0) {
        bodyPayload.reply_markup = { inline_keyboard: inlineKeyboard };
      }
      const res = await fetchFn(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(bodyPayload),
        signal: AbortSignal.timeout(10000)
      });
      if (!res.ok) {
        return { ok: false, error: `HTTP_${res.status}` };
      }
      const data: any = await res.json().catch(() => null);
      const rawMessageId = data?.result?.message_id;
      const numericMessageId = typeof rawMessageId === 'number' ? rawMessageId : Number(rawMessageId);
      if (data?.ok !== true || !Number.isFinite(numericMessageId) || numericMessageId <= 0) {
        const desc = typeof data?.description === 'string' && data.description.trim()
          ? `: ${data.description.trim()}`
          : '';
        return {
          ok: false,
          error: this.redactToken(`TELEGRAM_UNVERIFIED_DELIVERY${desc}`, token)
        };
      }
      return {
        ok: true,
        messageId: String(Math.trunc(numericMessageId))
      };
    } catch (err: any) {
      return { ok: false, error: String(err?.message || 'TELEGRAM_DM_FAILED') };
    }
  }

  /**
   * Posts a newly verified price drop deal with tracked /redirect URL to Telegram when configured.
   * Enforces D1 durable_events deduplication (up to 3 posts per day).
   */
  public async postVerifiedPriceDrop(options: {
    dealId: string;
    title: string;
    currentPriceINR: number;
    referencePriceINR?: number;
    merchant: string;
    trackedRedirectUrl: string;
    fetchFn?: typeof fetch;
  }): Promise<TelegramPostResult & { status: 'LIVE_ENABLED' | 'READY_AWAITING_BOT_TOKEN' }> {
    const status = this.getSyndicationStatus();
    if (status !== 'LIVE_ENABLED' || process.env.VITEST) {
      return {
        posted: false,
        status,
        reason: status === 'READY_AWAITING_BOT_TOKEN'
          ? 'READY_AWAITING_BOT_TOKEN'
          : 'TELEGRAM_POST_SKIPPED_TEST_ENV'
      };
    }
    const savingsText = options.referencePriceINR && options.referencePriceINR > options.currentPriceINR
      ? ` (MRP ₹${options.referencePriceINR.toLocaleString('en-IN')})`
      : '';
    const postRes = await this.postPublishedGuide({
      guideTitle: `Verified Price Drop: ${options.title} at ₹${options.currentPriceINR.toLocaleString('en-IN')}${savingsText} (${options.merchant})`,
      guideUrl: options.trackedRedirectUrl,
      dealId: options.dealId,
      disclosureText: '#Ad Statutory Disclosure: Affiliate link tracked on merchant purchase.',
      fetchFn: options.fetchFn
    });
    return { ...postRes, status };
  }

  /**
   * Posts a published buyer guide URL with mandatory statutory disclosure to the owner-owned channel.
   * Uses official Telegram Bot API (sendMessage).
   * Strict rate limit: At most 3 posts per day.
   */
  public async postPublishedGuide(options: TelegramPostOptions): Promise<TelegramPostResult> {
    if (!this.isEnabled()) {
      return {
        posted: false,
        reason: 'TELEGRAM_DISABLED: Telegram integration is off. Configure TELEGRAM_BOT_TOKEN and TELEGRAM_CHANNEL_ID.'
      };
    }

    const token = this.getToken();
    const channelId = await this.getChatId();
    if (!channelId) {
      return {
        posted: false,
        reason: 'TELEGRAM_CHAT_ID_MISSING: Configure TELEGRAM_CHANNEL_ID or message the bot to auto-discover.'
      };
    }

    const fetchFn = options.fetchFn || fetch;
    const db = getDb();

    // Ensure telemetry/rate-limit table exists
    try {
      db.exec(`
        CREATE TABLE IF NOT EXISTS telegram_posts_log (
          id TEXT PRIMARY KEY,
          channel_id TEXT NOT NULL,
          guide_url TEXT NOT NULL,
          message_id INTEGER,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
      `);
    } catch {}

    // Enforce durable rate limit: max 3 posts per calendar day via D1 durable_events + local fallback
    const shouldCache = !process.env.VITEST || process.env.ALLOW_D1_CACHE_IN_TEST === 'true';
    let maxTodayCount = 0;
    if (shouldCache && TelegramBotAdapter.telegramPostCountCache && Date.now() < TelegramBotAdapter.telegramPostCountCache.expiresAt) {
      maxTodayCount = TelegramBotAdapter.telegramPostCountCache.count;
    } else {
      const now = new Date();
      const nextUtcMidnight = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() + 1, 0, 0, 0);
      let durableTodayCount = 0;
      try {
        const durableRow = await this.d1Repo.queryOne<{ cnt: number }>(
          'durable_events',
          `SELECT COUNT(*) as cnt
           FROM durable_events
           WHERE event_type IN ('TELEGRAM_POST_CLAIMED', 'TELEGRAM_GUIDE_POSTED')
             AND created_at >= date('now')`
        );
        durableTodayCount = Number(durableRow?.cnt || 0);
      } catch {}

      const localTodayCount = Number(
        (db.prepare(`
          SELECT count(*) as cnt
          FROM telegram_posts_log
          WHERE created_at >= date('now')
        `).get() as any)?.cnt || 0
      );

      maxTodayCount = Math.max(durableTodayCount, localTodayCount);
      if (shouldCache) {
        TelegramBotAdapter.telegramPostCountCache = {
          count: maxTodayCount,
          expiresAt: Math.min(Date.now() + 5 * 60 * 1000, nextUtcMidnight) // earlier of 5-min cache or UTC midnight
        };
      }
    }

    if (maxTodayCount >= 3) {
      return {
        posted: false,
        reason: 'DAILY_LIMIT_EXCEEDED: Telegram owned channel allows at most 3 posts per day.'
      };
    }

    // Atomic per-deal/per-day durable claim to prevent duplicate concurrent syndication
    if (this.floodCooldownUntilMs > Date.now()) {
      const retryAfterSeconds = Math.max(1, Math.ceil((this.floodCooldownUntilMs - Date.now()) / 1000));
      return {
        posted: false,
        retryAfterSeconds,
        reason: `TELEGRAM_FLOOD_COOLDOWN_ACTIVE: retry after ${retryAfterSeconds}s`
      };
    }

    let claimId: string | null = null;
    let claimAcquired = false;
    if (options.dealId) {
      const utcDate = new Date().toISOString().split('T')[0];
      const claimHash = createHash('sha256').update(`${utcDate}:${options.dealId}`).digest('hex').slice(0, 36);
      claimId = `tg_post_claim_${claimHash}`;
      try {
        const existingClaim = await this.d1Repo.queryOne<{ id: string }>(
          'durable_events',
          `SELECT id FROM durable_events WHERE id = ? LIMIT 1`,
          [claimId]
        );
        if (existingClaim?.id) {
          return {
            posted: false,
            reason: `DUPLICATE_DEAL_POST_BLOCKED: Deal '${options.dealId}' already claimed for ${utcDate}.`
          };
        }
        await this.d1Repo.executeWrite(
          'durable_events',
          `INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
           VALUES (?, 'TELEGRAM_POST_CLAIMED', 'org_owner_primary', ?, datetime('now'))`,
          [claimId, JSON.stringify({ dealId: options.dealId, guideUrl: options.guideUrl, channelId, claimedAt: new Date().toISOString() })]
        );
        claimAcquired = true;
        TelegramBotAdapter.telegramPostCountCache = null;
      } catch (claimErr: any) {
        if (String(claimErr?.message || '').toLowerCase().includes('unique')) {
          return {
            posted: false,
            reason: `DUPLICATE_DEAL_POST_BLOCKED: Deal '${options.dealId}' already claimed.`
          };
        }
        return {
          posted: false,
          reason: `TELEGRAM_CLAIM_FAILED: ${claimErr?.message || 'Failed to acquire deal claim'}`
        };
      }
    }

    const disclosure = options.disclosureText || this.defaultDisclosure;
    const messageText = options.messageHtmlOverride || `🔥 <b>${this.escapeHtml(options.guideTitle)}</b>\n\n🔗 ${options.guideUrl}\n\n${disclosure}`;

    const endpoint = `https://api.telegram.org/bot${token}/sendMessage`;

    const sleepFn = options.sleepFn || ((ms: number) => new Promise((resolve) => setTimeout(resolve, ms)));

    const sendWithFloodControl = async (requestPayload: Record<string, any>): Promise<Response> => {
      const doPost = () =>
        fetchFn(endpoint, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(requestPayload)
        });

      const firstRes = await doPost();
      if (firstRes.status !== 429) return firstRes;

      const bodyCloneText = await firstRes.clone().text().catch(() => '');
      let retryAfter = Number(firstRes.headers.get('retry-after') || 0);
      try {
        const parsed = JSON.parse(bodyCloneText);
        if (typeof parsed?.parameters?.retry_after === 'number') {
          retryAfter = parsed.parameters.retry_after;
        }
      } catch {}
      if (!Number.isFinite(retryAfter) || retryAfter <= 0) retryAfter = 5;

      if (retryAfter <= 5) {
        await sleepFn(retryAfter * 1000);
        return doPost();
      }

      this.floodCooldownUntilMs = Date.now() + retryAfter * 1000;
      return firstRes;
    };

    try {
      const payload: Record<string, any> = {
        chat_id: channelId,
        text: messageText,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: false }
      };
      if (options.inlineKeyboard && options.inlineKeyboard.length > 0) {
        payload.reply_markup = { inline_keyboard: options.inlineKeyboard };
      }

      const res = await sendWithFloodControl(payload);

      if (!res.ok) {
        // PR #82: Release claim ONLY on deterministic rejections (e.g. HTTP 400, 401, 403, 404).
        // Release BEFORE reading error body so body-read failures cannot leave the rejected post's claim held.
        // For uncertain outcomes (HTTP 429 rate limit or 5xx server errors), PRESERVE the claim to prevent duplicate syndication.
        const isDeterministicRejection = res.status >= 400 && res.status < 500 && res.status !== 429;
        if (claimId && claimAcquired && isDeterministicRejection) {
          try {
            await this.d1Repo.executeWrite(
              'durable_events',
              `DELETE FROM durable_events WHERE id = ? AND event_type = 'TELEGRAM_POST_CLAIMED'`,
              [claimId]
            );
          } catch {}
          TelegramBotAdapter.telegramPostCountCache = null;
        }

        let errorBody = '';
        try {
          errorBody = await res.text();
        } catch {
          errorBody = '<failed to read error response body>';
        }

        let retryAfterSeconds: number | undefined;
        if (res.status === 429) {
          let parsedRetry = Number(res.headers.get('retry-after') || 0);
          try {
            const parsed = JSON.parse(errorBody);
            if (typeof parsed?.parameters?.retry_after === 'number') {
              parsedRetry = parsed.parameters.retry_after;
            }
          } catch {}
          if (Number.isFinite(parsedRetry) && parsedRetry > 0) {
            retryAfterSeconds = parsedRetry;
            this.floodCooldownUntilMs = Math.max(this.floodCooldownUntilMs, Date.now() + parsedRetry * 1000);
          }
        }

        return {
          posted: false,
          ...(retryAfterSeconds !== undefined ? { retryAfterSeconds } : {}),
          reason: this.redactToken(`TELEGRAM_API_ERROR: HTTP ${res.status}: ${errorBody}`, token)
        };
      }

      const data = (await res.json().catch(() => null)) as any;
      const rawMessageId = data?.result?.message_id;
      const numericMessageId = typeof rawMessageId === 'number' ? rawMessageId : Number(rawMessageId);
      if (data?.ok !== true || !Number.isFinite(numericMessageId) || numericMessageId <= 0) {
        const desc = typeof data?.description === 'string' && data.description.trim()
          ? `: ${data.description.trim()}`
          : '';
        return {
          posted: false,
          reason: this.redactToken(`TELEGRAM_UNVERIFIED_DELIVERY: Missing valid ok=true/message_id${desc}`, token)
        };
      }
      const messageId = Math.trunc(numericMessageId);

      // Log successful post
      const postId = `tg_${Date.now()}`;
      try {
        db.prepare(`
          INSERT INTO telegram_posts_log (id, channel_id, guide_url, message_id, created_at)
          VALUES (?, ?, ?, ?, datetime('now'))
        `).run(postId, channelId, options.guideUrl, messageId);
      } catch {}

      if (!claimId) {
        try {
          await this.d1Repo.executeWrite(
            'durable_events',
            `INSERT OR IGNORE INTO durable_events (id, event_type, organization_id, payload_json, created_at)
             VALUES (?, 'TELEGRAM_GUIDE_POSTED', 'org_owner_primary', ?, datetime('now'))`,
            [postId, JSON.stringify({ guideUrl: options.guideUrl, channelId, messageId })]
          );
        } catch {}
      }

      TelegramBotAdapter.telegramPostCountCache = null;
      return {
        posted: true,
        messageId
      };
    } catch (err: any) {
      // PR #82: On network errors, timeouts, or aborts, outcome is uncertain — Telegram may have broadcast.
      // Do NOT delete the claim; preserving it prevents duplicate posting.
      return {
        posted: false,
        reason: this.redactToken(`NETWORK_ERROR: ${err?.message || 'unknown'}`, token)
      };
    }
  }

  private redactToken(text: string, token: string): string {
    let out = String(text || '');
    if (token) {
      out = out.split(token).join('[REDACTED]');
    }
    return out.replace(/bot\d{6,}:[A-Za-z0-9_-]{10,}/g, 'bot[REDACTED]');
  }

  private escapeHtml(text: string): string {
    return String(text || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;');
  }

  private isSocialPermittedDeal(deal: any): boolean {
    return evaluateSocialDealEligibility(deal).allowed;
  }

  public buildDealInlineKeyboard(deal: any, siteUrl: string, comparisonSlug?: string): TelegramInlineButton[][] {
    const cleanBase = String(siteUrl || getTrustedPublicSiteUrl()).replace(/\/$/, '');
    const trackedRedirectUrl = `${cleanBase}/api/v1/public/deals/${encodeURIComponent(String(deal.id))}/redirect?utm_source=telegram&placement=telegram_card`;
    const compareUrl = comparisonSlug
      ? `${cleanBase}/vs/${encodeURIComponent(comparisonSlug)}`
      : `${cleanBase}/deals/${encodeURIComponent(String(deal.slug || deal.canonicalSlug || deal.id))}`;

    const rows: TelegramInlineButton[][] = [
      [
        { text: '🔥 Check Live Price', url: trackedRedirectUrl },
        { text: '⚖️ Compare Specs', url: compareUrl }
      ]
    ];

    const ytUrl = deal.youtubeReview?.videoUrl;
    if (typeof ytUrl === 'string' && /^https?:\/\//i.test(ytUrl)) {
      rows.push([{ text: '🎥 Watch Review', url: ytUrl }]);
    }
    return rows;
  }

  public async postRichDealCard(
    deal: any,
    options?: { siteUrl?: string; comparisonSlug?: string; hookText?: string; fetchFn?: typeof fetch }
  ): Promise<TelegramPostResult> {
    const socialPolicy = evaluateSocialDealEligibility(deal);
    if (!socialPolicy.allowed) {
      const reason =
        socialPolicy.reason === 'POLICY_BLOCKED:LRN_BLOCK_HEALTH_SKINCARE_SUPPLEMENTS'
          ? socialPolicy.reason
          : 'SOCIAL_MEDIA_PUBLISHER_NOT_ALLOWED';
      return { posted: false, reason };
    }
    const cleanBase = String(options?.siteUrl || getTrustedPublicSiteUrl()).replace(/\/$/, '');
    const price = Math.round(Number(deal.currentPriceINR || 0));
    const mrp = Math.round(Number(deal.referencePriceINR || 0));
    const discountStr = mrp > price && price > 0 ? ` (${Math.round(((mrp - price) / mrp) * 100)}% OFF, MRP ₹${mrp.toLocaleString('en-IN')})` : '';
    const trackedRedirectUrl = `${cleanBase}/api/v1/public/deals/${encodeURIComponent(String(deal.id))}/redirect?utm_source=telegram&placement=telegram_card`;
    const inlineKeyboard = this.buildDealInlineKeyboard(deal, cleanBase, options?.comparisonSlug);
    const hook = (options?.hookText || deal.buyerFitSummary || '').trim();
    const messageHtmlOverride = [
      `🔥 <b>${this.escapeHtml(deal.title)}</b>`,
      `💰 <b>₹${price.toLocaleString('en-IN')}</b>${this.escapeHtml(discountStr)} on <b>${this.escapeHtml(deal.merchant || 'Official Store')}</b>`,
      hook ? `✅ ${this.escapeHtml(hook)}` : '',
      `#Ad Statutory Disclosure: Affiliate link tracked on merchant purchase.`
    ].filter(Boolean).join('\n\n');

    return this.postPublishedGuide({
      guideTitle: `${deal.title} at ₹${price.toLocaleString('en-IN')}`,
      guideUrl: trackedRedirectUrl,
      dealId: String(deal.id),
      messageHtmlOverride,
      inlineKeyboard,
      fetchFn: options?.fetchFn
    });
  }

  public async postComparisonCard(
    pair: { comparisonSlug: string; title: string; dealA: any; dealB: any },
    options?: { siteUrl?: string; fetchFn?: typeof fetch }
  ): Promise<TelegramPostResult> {
    const policyA = evaluateSocialDealEligibility(pair.dealA);
    const policyB = evaluateSocialDealEligibility(pair.dealB);
    if (!policyA.allowed || !policyB.allowed) {
      const blockedReason = !policyA.allowed ? policyA.reason : policyB.reason;
      const reason =
        blockedReason === 'POLICY_BLOCKED:LRN_BLOCK_HEALTH_SKINCARE_SUPPLEMENTS'
          ? blockedReason
          : 'SOCIAL_MEDIA_PUBLISHER_NOT_ALLOWED';
      return { posted: false, reason };
    }
    const cleanBase = String(options?.siteUrl || getTrustedPublicSiteUrl()).replace(/\/$/, '');
    const vsUrl = `${cleanBase}/vs/${encodeURIComponent(pair.comparisonSlug)}`;
    const urlA = `${cleanBase}/api/v1/public/deals/${encodeURIComponent(String(pair.dealA.id))}/redirect?utm_source=telegram&placement=telegram_vs`;
    const urlB = `${cleanBase}/api/v1/public/deals/${encodeURIComponent(String(pair.dealB.id))}/redirect?utm_source=telegram&placement=telegram_vs`;

    const messageHtmlOverride = [
      `⚖️ <b>${this.escapeHtml(pair.title)}</b>`,
      `• ${this.escapeHtml(pair.dealA.merchant || 'Store A')}: <b>₹${Math.round(Number(pair.dealA.currentPriceINR || 0)).toLocaleString('en-IN')}</b>`,
      `• ${this.escapeHtml(pair.dealB.merchant || 'Store B')}: <b>₹${Math.round(Number(pair.dealB.currentPriceINR || 0)).toLocaleString('en-IN')}</b>`,
      `#Ad Statutory Disclosure: Affiliate links tracked on qualifying merchant purchases.`
    ].join('\n\n');

    return this.postPublishedGuide({
      guideTitle: pair.title,
      guideUrl: vsUrl,
      dealId: `vs_${pair.comparisonSlug}`,
      messageHtmlOverride,
      inlineKeyboard: [
        [{ text: '⚖️ Compare Specs', url: vsUrl }],
        [
          { text: `🔥 ${String(pair.dealA.merchant || 'Offer A').slice(0, 18)}`, url: urlA },
          { text: `🔥 ${String(pair.dealB.merchant || 'Offer B').slice(0, 18)}`, url: urlB }
        ]
      ],
      fetchFn: options?.fetchFn
    });
  }

  public async handleWebhookUpdate(
    update: any,
    options?: { fetchFn?: typeof fetch; siteUrl?: string; edgeJoinApproved?: boolean }
  ): Promise<{ handled: boolean; command?: string; sent?: boolean; dealsReturned: number; reason?: string; duplicate?: boolean }> {
    const token = this.getToken();
    const fetchFn = options?.fetchFn || fetch;

    if (update?.update_id !== undefined && update?.update_id !== null) {
      const { AttentionLedgerAndAdDesk } = await import('../commerce/attention-ledger-and-ad-desk.js');
      const claimed = await AttentionLedgerAndAdDesk.getInstance().claimWebhookUpdateId(update.update_id);
      if (!claimed) {
        return { handled: true, command: 'duplicate_update_id', dealsReturned: 0, duplicate: true };
      }
    }

    // 1. Attention Ledger: campaign invite-link joins via chat_member (non-member -> member only) & pending chat_join_request
    if (update?.chat_member) {
      const oldMember = update.chat_member?.old_chat_member;
      const newMember = update.chat_member?.new_chat_member;
      const oldStatus = String(oldMember?.status || '');
      const newStatus = String(newMember?.status || '');
      const wasNonMember =
        !oldStatus ||
        oldStatus === 'left' ||
        oldStatus === 'kicked' ||
        (oldStatus === 'restricted' && oldMember?.is_member === false);
      const isNowMember =
        newStatus === 'member' ||
        newStatus === 'administrator' ||
        newStatus === 'creator' ||
        (newStatus === 'restricted' && newMember?.is_member === true);

      const inviteLink = update.chat_member?.invite_link?.invite_link;
      if (wasNonMember && isNowMember && inviteLink) {
        const { AttentionLedgerAndAdDesk } = await import('../commerce/attention-ledger-and-ad-desk.js');
        await AttentionLedgerAndAdDesk.getInstance().recordCampaignConfirmedJoin(String(inviteLink));
      }
      return { handled: true, command: 'chat_member', dealsReturned: 0 };
    }

    if (update?.chat_join_request) {
      const inviteLink = update.chat_join_request?.invite_link?.invite_link;
      const chatId = update.chat_join_request?.chat?.id;
      const userId = update.chat_join_request?.from?.id;
      const { AttentionLedgerAndAdDesk } = await import('../commerce/attention-ledger-and-ad-desk.js');
      const desk = AttentionLedgerAndAdDesk.getInstance();
      if (inviteLink) {
        await desk.recordCampaignJoinRequest(String(inviteLink));
      }
      // Reconcile edge-approved join requests cleanly as APPROVED_AFTER_QUIZ; otherwise persist PENDING (+4.5 min expiry)
      if (chatId && userId) {
        await desk.recordPendingJoinRequest({
          chatId,
          userId,
          inviteLink: inviteLink ? String(inviteLink) : undefined,
          status: options?.edgeJoinApproved ? 'APPROVED_AFTER_QUIZ' : 'PENDING'
        });
      }
      return { handled: true, command: 'chat_join_request', dealsReturned: 0 };
    }

    if (update?.callback_query?.data) {
      const cbData = String(update.callback_query.data);

      // 1a. Join-quiz segment vote: strictly anonymous aggregate + approve join + voluntary 1-tap opt-in button (NEVER auto-opt-in or store user_chat_id)
      if (cbData.startsWith('quiz_join:')) {
        const parts = cbData.split(':');
        const segment = parts[1] || 'skip';
        const targetChatId = parts[2];
        const userId = update.callback_query?.from?.id;
        const quizMsgChatId = update.callback_query?.message?.chat?.id;
        if (targetChatId && userId) {
          const { AttentionLedgerAndAdDesk } = await import('../commerce/attention-ledger-and-ad-desk.js');
          await AttentionLedgerAndAdDesk.getInstance().completePendingJoinRequestWithSegment({
            chatId: targetChatId,
            userId,
            segment
          });
        }
        if (token && update.callback_query?.id) {
          const cleanSeg = segment && segment !== 'skip' ? segment.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 20) : '';
          const callbackText = cleanSeg
            ? `Welcome! Approving your join request for ${cleanSeg}.`
            : 'Welcome! Approving your join request.';
          try {
            await fetchFn(`https://api.telegram.org/bot${token}/answerCallbackQuery`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ callback_query_id: update.callback_query.id, text: callbackText })
            });
            if (targetChatId && userId) {
              await fetchFn(`https://api.telegram.org/bot${token}/approveChatJoinRequest`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ chat_id: targetChatId, user_id: userId })
              });
            }
            // Offer a voluntary 1-tap opt-in prompt inside the active quiz DM without storing user_chat_id
            if (cleanSeg && quizMsgChatId) {
              await fetchFn(`https://api.telegram.org/bot${token}/sendMessage`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({
                  chat_id: String(quizMsgChatId),
                  text: `🎯 Want optional 1-to-1 price-drop alerts for <b>${this.escapeHtml(cleanSeg)}</b>? (Max 1/day, 2/week; /pause or /unwatch anytime. Nothing is saved unless you tap Confirm.)`,
                  parse_mode: 'HTML',
                  link_preview_options: { is_disabled: true },
                  reply_markup: {
                    inline_keyboard: [
                      [
                        { text: `✅ Confirm Personal Alerts (${cleanSeg})`, callback_data: `confirm_watch:${cleanSeg.toLowerCase()}:0` }
                      ],
                      [{ text: 'No thanks, channel only', callback_data: 'dismiss_watch' }]
                    ]
                  }
                })
              });
            }
          } catch {}
        }
        return { handled: true, command: 'quiz_join', dealsReturned: 0 };
      }

      // 1b. Explicit 1-tap watchlist confirmation button (only subscribes after user clicks Confirm)
      if (cbData.startsWith('confirm_watch:')) {
        const parts = cbData.split(':');
        const rawCat = String(parts[1] || '').replace(/[^a-zA-Z0-9 _-]/g, '').trim().slice(0, 32);
        const rawBudget = Number(parts[2] || 0);
        const category = rawCat && rawCat.toLowerCase() !== 'all' ? rawCat : undefined;
        const maxBudgetINR = Number.isFinite(rawBudget) && rawBudget >= 50 && rawBudget <= 500000 ? Math.round(rawBudget) : undefined;
        const chatTarget = String(update.callback_query?.message?.chat?.id || update.callback_query?.from?.id || '').trim();
        if (!chatTarget) {
          return { handled: true, command: 'confirm_watch', sent: false, dealsReturned: 0, reason: 'MISSING_CHAT_ID' };
        }
        const { BuyerTargetingEngine } = await import('../commerce/buyer-targeting-engine.js');
        const pref = await BuyerTargetingEngine.getInstance().subscribe({
          channel: 'telegram',
          contact: chatTarget,
          category,
          maxBudgetINR
        });
        let sent = false;
        if (token) {
          try {
            if (update.callback_query?.id) {
              await fetchFn(`https://api.telegram.org/bot${token}/answerCallbackQuery`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ callback_query_id: update.callback_query.id, text: 'Personal alerts confirmed!' })
              });
            }
            const res = await fetchFn(`https://api.telegram.org/bot${token}/sendMessage`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                chat_id: chatTarget,
                text: `🔔 <b>Personal Watchlist Confirmed</b>\nTracking: <b>${this.escapeHtml(pref.category || 'All verified deals')}</b>${pref.maxBudgetINR ? ` under ₹${pref.maxBudgetINR.toLocaleString('en-IN')}` : ''}\nLimits: max 1 alert/day, 2/week (quiet hours 10 PM–8 AM IST).\nManage anytime: /mywatchlist • /pause • /unwatch`,
                parse_mode: 'HTML',
                link_preview_options: { is_disabled: true }
              })
            });
            sent = res.ok;
          } catch {}
        }
        return { handled: true, command: 'confirm_watch', sent, dealsReturned: 0 };
      }

      if (cbData === 'dismiss_watch') {
        if (token && update.callback_query?.id) {
          try {
            await fetchFn(`https://api.telegram.org/bot${token}/answerCallbackQuery`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                callback_query_id: update.callback_query.id,
                text: 'No alerts saved. Send /watch anytime if you change your mind.'
              })
            });
          } catch {}
        }
        return { handled: true, command: 'dismiss_watch', sent: Boolean(token), dealsReturned: 0 };
      }

      // 1c. Explicit alert relevance feedback buttons ("More like this" / "Not relevant")
      if (cbData.startsWith('alert_fb:')) {
        const parts = cbData.split(':');
        const voteFlag = parts[1];
        const dealId = String(parts[2] || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48);
        const category = String(parts[3] || '').replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 32);
        const chatTarget = String(update.callback_query?.message?.chat?.id || update.callback_query?.from?.id || '').trim();
        const vote = voteFlag === 'm' ? 'more_like_this' : 'not_relevant';
        if (chatTarget && dealId) {
          const { BuyerTargetingEngine } = await import('../commerce/buyer-targeting-engine.js');
          await BuyerTargetingEngine.getInstance().recordAlertFeedback({
            channel: 'telegram',
            contact: chatTarget,
            dealId,
            category: category || undefined,
            vote
          });
        }
        if (token && update.callback_query?.id) {
          try {
            await fetchFn(`https://api.telegram.org/bot${token}/answerCallbackQuery`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({
                callback_query_id: update.callback_query.id,
                text: vote === 'more_like_this'
                  ? 'Saved! We will prioritize similar verified deals.'
                  : 'Got it! Muted this deal from future alerts.'
              })
            });
          } catch {}
        }
        return { handled: true, command: 'alert_feedback', sent: Boolean(token), dealsReturned: 0 };
      }
    }

    // 2. Suggested Posts Ad Desk updates (Telegram Bot API service messages on update.message / update.channel_post)
    const serviceMsg = update?.message || update?.channel_post;
    if (serviceMsg?.suggested_post_info) {
      const sp = serviceMsg.suggested_post_info;
      const spId = String(serviceMsg.message_id || sp.suggested_post_id || `sp_${Date.now()}`);
      const spChatId = String(serviceMsg?.chat?.id || (await this.getChatId()) || '');
      const spText = String(serviceMsg?.text || serviceMsg?.caption || '');
      const currency = sp?.price?.currency === 'TON' ? 'TON' : (sp?.price?.currency === 'XTR' ? 'XTR' : 'INR');
      const amount = Number(sp?.price?.amount || 0);
      const { AttentionLedgerAndAdDesk } = await import('../commerce/attention-ledger-and-ad-desk.js');
      const queued = await AttentionLedgerAndAdDesk.getInstance().enqueueSuggestedPost({
        suggestedPostId: spId,
        chatId: spChatId,
        text: spText,
        currency,
        amount
      });
      if (queued.status === 'AUTO_DECLINED' && token && spChatId) {
        await this.declineSuggestedPost(spChatId, spId, queued.policyReasons.join(', '), fetchFn);
      }
      return { handled: true, command: 'suggested_post_info', dealsReturned: 0 };
    }

    if (serviceMsg?.suggested_post_paid) {
      const paid = serviceMsg.suggested_post_paid;
      const spId = String(paid?.suggested_post_message?.message_id || '');
      if (spId) {
        const confirmedCurrency: 'XTR' | 'TON' = paid.currency === 'TON' ? 'TON' : 'XTR';
        const confirmedAmount =
          confirmedCurrency === 'TON'
            ? Number(paid.amount || 0)
            : Number(paid.star_amount?.star_count ?? paid.amount ?? 0);
        const { AttentionLedgerAndAdDesk } = await import('../commerce/attention-ledger-and-ad-desk.js');
        await AttentionLedgerAndAdDesk.getInstance().markSuggestedPostPaid({
          suggestedPostId: spId,
          currency: confirmedCurrency,
          amount: confirmedAmount,
          chatId: String(serviceMsg?.chat?.id || '')
        });
      }
      return { handled: true, command: 'suggested_post_paid', dealsReturned: 0 };
    }

    if (serviceMsg?.suggested_post_refunded?.suggested_post_message?.message_id) {
      const { AttentionLedgerAndAdDesk } = await import('../commerce/attention-ledger-and-ad-desk.js');
      await AttentionLedgerAndAdDesk.getInstance().updateSuggestedPostStatus(
        String(serviceMsg.suggested_post_refunded.suggested_post_message.message_id),
        'REFUNDED'
      );
      return { handled: true, command: 'suggested_post_refunded', dealsReturned: 0 };
    }

    if (serviceMsg?.suggested_post_approval_failed?.suggested_post_message?.message_id) {
      const { AttentionLedgerAndAdDesk } = await import('../commerce/attention-ledger-and-ad-desk.js');
      await AttentionLedgerAndAdDesk.getInstance().updateSuggestedPostStatus(
        String(serviceMsg.suggested_post_approval_failed.suggested_post_message.message_id),
        'FAILED'
      );
      return { handled: true, command: 'suggested_post_approval_failed', dealsReturned: 0 };
    }

    const msg = update?.message || update?.channel_post;
    const chatId = msg?.chat?.id ? String(msg.chat.id) : '';
    const rawText = String(msg?.text || '').trim();
    if (!chatId || !rawText.startsWith('/')) {
      return { handled: false, dealsReturned: 0, reason: 'NOT_A_BOT_COMMAND' };
    }

    const command = rawText.split(/\s+/)[0].split('@')[0].toLowerCase();
    const argText = rawText.slice(rawText.split(/\s+/)[0].length).trim();
    const supported = new Set([
      '/start',
      '/deals',
      '/laptops',
      '/skincare',
      '/best',
      '/match',
      '/watch',
      '/mywatchlist',
      '/pause',
      '/unwatch',
      '/stop'
    ]);
    if (!supported.has(command)) {
      return { handled: false, command, dealsReturned: 0, reason: 'UNSUPPORTED_COMMAND' };
    }

    const { BuyerTargetingEngine } = await import('../commerce/buyer-targeting-engine.js');
    const targeting = BuyerTargetingEngine.getInstance();

    if (command === '/stop' || command === '/unwatch') {
      await targeting.unsubscribe('telegram', chatId);
      if (!token) return { handled: true, command, sent: false, dealsReturned: 0, reason: 'MISSING_BOT_TOKEN' };
      const res = await fetchFn(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: '✅ Unsubscribed from Telegram deal watchlist alerts. Send /watch anytime to opt back in.',
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: true }
        })
      });
      return { handled: true, command, sent: res.ok, dealsReturned: 0 };
    }

    if (command === '/pause') {
      const pauseRes = await targeting.pauseSubscription('telegram', chatId);
      if (!token) return { handled: true, command, sent: false, dealsReturned: 0, reason: 'MISSING_BOT_TOKEN' };
      const msgText = pauseRes.paused
        ? '⏸️ <b>Personal Alerts Paused</b>\nYou will not receive 1-to-1 price alerts while paused. Send /watch anytime to resume or /unwatch to remove.'
        : 'ℹ️ You do not have an active personal watchlist right now. Send /watch <category> <budget> to start one.';
      const res = await fetchFn(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: msgText,
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: true }
        })
      });
      return { handled: true, command, sent: res.ok, dealsReturned: 0 };
    }

    if (command === '/mywatchlist') {
      const prefId = BuyerTargetingEngine.buildPreferenceId('telegram', chatId);
      const savedPref = await targeting.getPreferenceById(prefId);
      if (!token) return { handled: true, command, sent: false, dealsReturned: 0, reason: 'MISSING_BOT_TOKEN' };
      let msgText: string;
      if (!savedPref || savedPref.status === 'UNSUBSCRIBED') {
        msgText = '📋 <b>No Active Watchlist</b>\nSend <code>/watch skincare 500</code> to track verified price drops, or browse /deals.';
      } else {
        const statusLabel = savedPref.status === 'PAUSED' ? '⏸️ PAUSED' : '🔔 ACTIVE';
        const targetLabel = [savedPref.category, savedPref.concern].filter(Boolean).join(' • ') || 'All verified deals';
        const budgetLabel = savedPref.maxBudgetINR ? `Under ₹${savedPref.maxBudgetINR.toLocaleString('en-IN')}` : 'Any budget';
        msgText = [
          `📋 <b>Your Watchlist (${statusLabel})</b>`,
          `Focus: ${this.escapeHtml(targetLabel)}`,
          `Budget: ${budgetLabel}`,
          `Frequency cap: max 1/day, 2/week (quiet hours 10 PM–8 AM IST)`,
          `Commands: /match • /pause • /unwatch`
        ].join('\n');
      }
      const res = await fetchFn(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: msgText,
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: true }
        })
      });
      return { handled: true, command, sent: res.ok, dealsReturned: 0 };
    }

    if (command === '/watch') {
      const budgetMatch = argText.match(/(?:under|below|max|₹|rs\.?)\s*(\d{2,6})|\b(\d{3,6})\b/i);
      const maxBudgetINR = budgetMatch ? Number(budgetMatch[1] || budgetMatch[2]) : undefined;
      const concern = argText.replace(/(?:under|below|max|₹|rs\.?)\s*\d{2,6}|\b\d{3,6}\b/gi, '').trim() || undefined;
      const pref = await targeting.subscribe({
        channel: 'telegram',
        contact: chatId,
        concern,
        maxBudgetINR
      });
      if (!token) return { handled: true, command, sent: false, dealsReturned: 0, reason: 'MISSING_BOT_TOKEN' };
      const res = await fetchFn(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: chatId,
          text: `🔔 <b>Watchlist Active</b>\nPreference: ${this.escapeHtml(pref.concern || 'All verified deals')}${pref.maxBudgetINR ? ` under ₹${pref.maxBudgetINR.toLocaleString('en-IN')}` : ''}\nSend /match to see top matches, /mywatchlist to review, /pause, or /unwatch.`,
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: true }
        })
      });
      return { handled: true, command, sent: res.ok, dealsReturned: 0 };
    }

    const { AutonomousDealDiscoveryEngine } = await import('../commission/autonomous-deal-discovery-engine.js');
    const eligible = await AutonomousDealDiscoveryEngine.getInstance().getEligiblePublicDeals({ limit: 50 });
    let deals = (eligible.deals || []).filter((d: any) => targeting.isEligibleForChannel(d, 'telegram'));

    // 1-tap deep-link preview flow: /start w_<category>_<budget>
    // NEVER silently subscribes on /start alone; requires user to click "Confirm Personal Alerts".
    if (command === '/start' && argText.startsWith('w_')) {
      const parsedLink = TelegramBotAdapter.parseWatchlistDeepLink(argText);
      if (parsedLink.valid) {
        const rankedPreview = targeting.rankDealsForPreference(deals, {
          category: parsedLink.category,
          maxBudgetINR: parsedLink.maxBudgetINR
        });
        const previewDeals = rankedPreview.slice(0, 2);
        const targetSummary = [
          parsedLink.category ? parsedLink.category : 'All verified deals',
          parsedLink.maxBudgetINR ? `under ₹${parsedLink.maxBudgetINR.toLocaleString('en-IN')}` : null
        ]
          .filter(Boolean)
          .join(' • ');
        const previewLines =
          previewDeals.length > 0
            ? previewDeals.map(
                (r, idx) =>
                  `${idx + 1}. <b>${this.escapeHtml(r.deal.title)}</b> — ₹${Math.round(Number(r.deal.currentPriceINR || 0)).toLocaleString('en-IN')}\n   <i>${this.escapeHtml(r.matchSummary)}</i>`
              )
            : ['No live deals currently match that filter — we will alert you as soon as a verified price drop lands.'];
        const cbCat = (parsedLink.category || 'all').replace(/[^a-zA-Z0-9_-]/g, '').toLowerCase().slice(0, 20) || 'all';
        const cbBudget = parsedLink.maxBudgetINR || 0;
        const text = [
          `🎯 <b>Preview Personal Watchlist</b>`,
          `Filter: <b>${this.escapeHtml(targetSummary)}</b>`,
          '',
          ...previewLines,
          '',
          'Tap below to explicitly confirm personal alerts (max 1/day, 2/week; /pause or /unwatch anytime). Nothing is saved until you confirm.'
        ].join('\n');

        if (!token) {
          return { handled: true, command: '/start_deeplink_preview', sent: false, dealsReturned: previewDeals.length, reason: 'MISSING_BOT_TOKEN' };
        }
        const res = await fetchFn(`https://api.telegram.org/bot${token}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: chatId,
            text,
            parse_mode: 'HTML',
            link_preview_options: { is_disabled: true },
            reply_markup: {
              inline_keyboard: [
                [
                  {
                    text: '✅ Confirm Personal Alerts',
                    callback_data: `confirm_watch:${cbCat}:${cbBudget}`
                  }
                ],
                [{ text: '❌ No thanks', callback_data: 'dismiss_watch' }]
              ]
            }
          })
        });
        return { handled: true, command: '/start_deeplink_preview', sent: res.ok, dealsReturned: previewDeals.length };
      }
    }

    if (command === '/match') {
      const budgetMatch = argText.match(/(?:under|below|max|₹|rs\.?)\s*(\d{2,6})|\b(\d{3,6})\b/i);
      const maxBudgetINR = budgetMatch ? Number(budgetMatch[1] || budgetMatch[2]) : undefined;
      const concern = argText.replace(/(?:under|below|max|₹|rs\.?)\s*\d{2,6}|\b\d{3,6}\b/gi, '').trim() || undefined;
      const savedPref = await targeting.getPreferenceById(BuyerTargetingEngine.buildPreferenceId('telegram', chatId));
      const ranked = targeting.rankDealsForPreference(deals, {
        category: savedPref?.category,
        concern: concern || savedPref?.concern,
        maxBudgetINR: maxBudgetINR || savedPref?.maxBudgetINR,
        mutedDealIds: savedPref?.mutedDealIds,
        boostedCategories: savedPref?.boostedCategories
      });
      deals = ranked.map((r) => r.deal);
    } else if (command === '/laptops') {
      deals = deals.filter((d: any) => /laptop|notebook|macbook|acer|aspire|swift/i.test(`${d.title} ${d.category}`));
    } else if (command === '/skincare') {
      deals = deals.filter((d: any) => /skincare|serum|sunscreen|moisturizer|cleanser/i.test(`${d.title} ${d.category}`));
    }

    const topDeals = deals.slice(0, 3);
    const cleanBase = String(options?.siteUrl || getTrustedPublicSiteUrl()).replace(/\/$/, '');
    const header =
      command === '/start'
        ? '👋 <b>Welcome to Verified Indian Fair-Price Drops!</b>\nUse /deals, /laptops, /skincare, /match, /watch, /mywatchlist, /pause, or /unwatch.'
        : command === '/match'
        ? '🎯 <b>Matched Verified Deals for You</b>'
        : command === '/laptops'
        ? '💻 <b>Top Verified Laptops</b>'
        : command === '/skincare'
        ? '✨ <b>Top Verified Skincare Deals</b>'
        : command === '/best'
        ? '🏆 <b>Best Verified Deals &amp; Hubs</b>'
        : '🔥 <b>Top Verified Live Deals</b>';

    const lines = topDeals.length > 0
      ? topDeals.map((d: any, idx: number) =>
          `${idx + 1}. <b>${this.escapeHtml(d.title)}</b> — ₹${Math.round(Number(d.currentPriceINR || 0)).toLocaleString('en-IN')} (${this.escapeHtml(d.merchant || 'Store')})`
        )
      : ['No verified social-permitted deals currently in this category. Browse all deals on our site.'];

    const text = `${header}\n\n${lines.join('\n')}\n\n#Ad Statutory Disclosure: Affiliate links tracked on qualifying purchases.`;
    const inline_keyboard: TelegramInlineButton[][] = topDeals.map((d: any) => [
      {
        text: `🔥 ${String(d.merchant || 'Deal').slice(0, 16)} (₹${Math.round(Number(d.currentPriceINR || 0)).toLocaleString('en-IN')})`,
        url: `${cleanBase}/api/v1/public/deals/${encodeURIComponent(String(d.id))}/redirect?utm_source=telegram_bot&placement=${command.slice(1)}`
      },
      {
        text: '⚖️ Compare Specs',
        url: `${cleanBase}/deals/${encodeURIComponent(String(d.slug || d.canonicalSlug || d.id))}`
      }
    ]);
    if (command === '/best' || topDeals.length === 0) {
      inline_keyboard.push([{ text: '🏆 Browse All /best/ Guides', url: `${cleanBase}/deals` }]);
    }

    if (!token) {
      return { handled: true, command, sent: false, dealsReturned: topDeals.length, reason: 'MISSING_BOT_TOKEN' };
    }

    const res = await fetchFn(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        parse_mode: 'HTML',
        link_preview_options: { is_disabled: true },
        reply_markup: { inline_keyboard }
      })
    });

    return { handled: true, command, sent: res.ok, dealsReturned: topDeals.length };
  }

  /**
   * Verifies bot token (getMe), target chat (getChat), binds webhook (setWebhook),
   * and reads back getWebhookInfo — redacting any bot token from errors/responses.
   */
  public async verifyAndBindWebhook(options?: {
    webhookUrl?: string;
    secretToken?: string;
    fetchFn?: typeof fetch;
  }): Promise<{
    ok: boolean;
    botVerified: boolean;
    botUsername: string | null;
    botId: number | null;
    chatIdConfigured: boolean;
    chatVerified: boolean;
    canPost: boolean;
    chatTitle: string | null;
    webhookBound: boolean;
    publishingReady: boolean;
    webhookUrl: string;
    pendingUpdateCount: number | null;
    lastErrorMessage: string | null;
    error?: string;
  }> {
    const token = this.getToken();
    const cleanBase = String(getTrustedPublicSiteUrl()).replace(/\/$/, '');
    const workerBase = (process.env.TELEGRAM_WEBHOOK_BASE_URL || '').trim().replace(/\/$/, '');
    const defaultWebhookUrl = workerBase
      ? `${workerBase}/webhooks/telegram`
      : `${cleanBase}/api/v1/webhooks/telegram`;
    const webhookUrl = String(options?.webhookUrl || defaultWebhookUrl).trim();
    const fetchFn = options?.fetchFn || fetch;

    if (!token) {
      return {
        ok: false,
        botVerified: false,
        botUsername: null,
        botId: null,
        chatIdConfigured: false,
        chatVerified: false,
        canPost: false,
        chatTitle: null,
        webhookBound: false,
        publishingReady: false,
        webhookUrl,
        pendingUpdateCount: null,
        lastErrorMessage: null,
        error: 'MISSING_BOT_TOKEN'
      };
    }

    const secretToken = (options?.secretToken || this.getWebhookSecret()).trim();
    if (!secretToken) {
      return {
        ok: false,
        botVerified: false,
        botUsername: null,
        botId: null,
        chatIdConfigured: false,
        chatVerified: false,
        canPost: false,
        chatTitle: null,
        webhookBound: false,
        publishingReady: false,
        webhookUrl,
        pendingUpdateCount: null,
        lastErrorMessage: null,
        error: 'MISSING_TELEGRAM_WEBHOOK_SECRET'
      };
    }

    let botVerified = false;
    let botUsername: string | null = null;
    let botId: number | null = null;
    let chatVerified = false;
    let canPost = false;
    let chatTitle: string | null = null;
    let webhookBound = false;
    let pendingUpdateCount: number | null = null;
    let lastErrorMessage: string | null = null;

    const chatId = await this.getChatId();
    const chatIdConfigured = Boolean(chatId);

    try {
      const meRes = await fetchFn(`https://api.telegram.org/bot${token}/getMe`, { method: 'GET' });
      const meData: any = await meRes.json().catch(() => ({}));
      if (!meRes.ok || !meData?.ok) {
        return {
          ok: false,
          botVerified: false,
          botUsername: null,
          botId: null,
          chatIdConfigured,
          chatVerified: false,
          canPost: false,
          chatTitle: null,
          webhookBound: false,
          publishingReady: false,
          webhookUrl,
          pendingUpdateCount: null,
          lastErrorMessage: null,
          error: this.redactToken(`getMe failed (HTTP ${meRes.status}): ${meData?.description || 'unknown'}`, token)
        };
      }
      botVerified = true;
      botUsername = meData?.result?.username || null;
      botId = typeof meData?.result?.id === 'number' ? meData.result.id : null;

      if (chatId) {
        const chatRes = await fetchFn(`https://api.telegram.org/bot${token}/getChat`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ chat_id: chatId })
        });
        const chatData: any = await chatRes.json().catch(() => ({}));
        if (chatRes.ok && chatData?.ok) {
          chatVerified = true;
          chatTitle = chatData?.result?.title || chatData?.result?.username || null;
          const chatType = String(chatData?.result?.type || '').toLowerCase();

          if (chatType === 'private') {
            canPost = true;
          } else if (botId) {
            const memberRes = await fetchFn(`https://api.telegram.org/bot${token}/getChatMember`, {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ chat_id: chatId, user_id: botId })
            });
            const memberData: any = await memberRes.json().catch(() => ({}));
            if (memberRes.ok && memberData?.ok) {
              const memberStatus = String(memberData?.result?.status || '').toLowerCase();
              if (memberStatus === 'creator') {
                canPost = true;
              } else if (memberStatus === 'administrator') {
                canPost = chatType === 'channel'
                  ? memberData?.result?.can_post_messages !== false
                  : memberData?.result?.can_send_messages !== false;
              } else if (memberStatus === 'member') {
                canPost = chatType !== 'channel' && memberData?.result?.can_send_messages !== false;
              } else if (memberStatus === 'restricted') {
                canPost = memberData?.result?.can_send_messages === true;
              }
            }
          }
        }
      }

      const setRes = await fetchFn(`https://api.telegram.org/bot${token}/setWebhook`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: webhookUrl,
          secret_token: secretToken,
          allowed_updates: ['message', 'callback_query', 'chat_join_request', 'chat_member']
        })
      });
      const setData: any = await setRes.json().catch(() => ({}));
      webhookBound = Boolean(setRes.ok && setData?.ok);

      const infoRes = await fetchFn(`https://api.telegram.org/bot${token}/getWebhookInfo`, { method: 'GET' });
      const infoData: any = await infoRes.json().catch(() => ({}));
      if (infoRes.ok && infoData?.ok) {
        pendingUpdateCount = typeof infoData?.result?.pending_update_count === 'number'
          ? infoData.result.pending_update_count
          : null;
        lastErrorMessage = infoData?.result?.last_error_message
          ? this.redactToken(String(infoData.result.last_error_message), token)
          : null;
      }

      const telegramEnabled = this.isEnabledFlag();
      const publishingReady = Boolean(telegramEnabled && botVerified && chatVerified && canPost);
      return {
        ok: Boolean(publishingReady && webhookBound),
        botVerified,
        botUsername,
        botId,
        chatIdConfigured,
        chatVerified,
        canPost,
        chatTitle,
        webhookBound,
        publishingReady,
        webhookUrl,
        pendingUpdateCount,
        lastErrorMessage,
        ...(!telegramEnabled ? { error: 'MISSING_TELEGRAM_ENABLED' } : {})
      };
    } catch (err: any) {
      return {
        ok: false,
        botVerified,
        botUsername,
        botId,
        chatIdConfigured,
        chatVerified,
        canPost,
        chatTitle,
        webhookBound,
        publishingReady: Boolean(botVerified && chatVerified && canPost),
        webhookUrl,
        pendingUpdateCount,
        lastErrorMessage,
        error: this.redactToken(err?.message || 'verifyAndBindWebhook failed', token)
      };
    }
  }

  public async createCampaignInviteLink(options: {
    campaignName: string;
    campaignId?: string;
    variant?: 'instant_join' | 'join_request';
    createsJoinRequest?: boolean;
    fetchFn?: typeof fetch;
  }): Promise<{ ok: boolean; inviteLink?: string; campaignId?: string; variant?: 'instant_join' | 'join_request'; error?: string }> {
    const token = this.getToken();
    const chatId = await this.getChatId();
    if (!token || !chatId) return { ok: false, error: 'MISSING_BOT_TOKEN_OR_CHAT_ID' };
    const fetchFn = options.fetchFn || fetch;
    const createsJoinRequest =
      typeof options.createsJoinRequest === 'boolean'
        ? options.createsJoinRequest
        : options.variant === 'join_request';
    const variant: 'instant_join' | 'join_request' = createsJoinRequest ? 'join_request' : 'instant_join';
    const campaignId = String(options.campaignId || options.campaignName || '').trim();
    const res = await fetchFn(`https://api.telegram.org/bot${token}/createChatInviteLink`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        name: campaignId.slice(0, 32),
        creates_join_request: createsJoinRequest
      })
    });
    const data: any = await res.json().catch(() => ({}));
    const inviteLink = data?.result?.invite_link;
    if (!res.ok || !data?.ok || !inviteLink) {
      return { ok: false, error: data?.description || `HTTP_${res.status}` };
    }
    const { AttentionLedgerAndAdDesk } = await import('../commerce/attention-ledger-and-ad-desk.js');
    await AttentionLedgerAndAdDesk.getInstance().recordCampaignInviteLink({
      campaignName: campaignId,
      inviteLink,
      variant
    });
    return { ok: true, inviteLink, campaignId, variant };
  }

  public async approveExpiredPendingJoinRequests(options?: {
    nowIso?: string;
    fetchFn?: typeof fetch;
  }): Promise<{ checked: number; approved: number }> {
    const token = this.getToken();
    const fetchFn = options?.fetchFn || fetch;
    const { AttentionLedgerAndAdDesk } = await import('../commerce/attention-ledger-and-ad-desk.js');
    const desk = AttentionLedgerAndAdDesk.getInstance();
    const expired = await desk.listExpiredPendingJoinRequests(options?.nowIso);
    let approved = 0;
    for (const req of expired) {
      if (token && req.chatId && req.userId) {
        try {
          const res = await fetchFn(`https://api.telegram.org/bot${token}/approveChatJoinRequest`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: req.chatId, user_id: req.userId })
          });
          const bodyData: any = await res.json().catch(() => ({}));
          const desc = String(bodyData?.description || '');
          if (res.ok || desc.includes('HIDE_REQUESTER_MISSING') || desc.includes('USER_ALREADY_PARTICIPANT')) {
            await desk.markPendingJoinRequestTimedOutApproved(req.id);
            approved++;
          }
        } catch {}
      }
    }
    return { checked: expired.length, approved };
  }

  public async captureMemberSnapshot(options?: {
    fetchFn?: typeof fetch;
    publicPreviewViews?: number | null;
  }): Promise<{ ok: boolean; memberCount: number | null; error?: string }> {
    const token = this.getToken();
    const chatId = await this.getChatId();
    if (!token || !chatId) return { ok: false, memberCount: null, error: 'MISSING_BOT_TOKEN_OR_CHAT_ID' };
    const fetchFn = options?.fetchFn || fetch;
    const res = await fetchFn(`https://api.telegram.org/bot${token}/getChatMemberCount`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId })
    });
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok || !data?.ok || typeof data?.result !== 'number') {
      return { ok: false, memberCount: null, error: data?.description || `HTTP_${res.status}` };
    }
    const { AttentionLedgerAndAdDesk } = await import('../commerce/attention-ledger-and-ad-desk.js');
    await AttentionLedgerAndAdDesk.getInstance().recordMemberSnapshot({
      memberCount: data.result,
      publicPreviewViews: options?.publicPreviewViews ?? null
    });
    return { ok: true, memberCount: data.result };
  }

  public async probeSuggestedPostCapabilities(fetchFn?: typeof fetch): Promise<{
    ready: boolean;
    status: 'READY' | 'BLOCKED_MISSING_ADMIN_RIGHTS' | 'UNCONFIGURED';
    missingRights: string[];
  }> {
    const token = this.getToken();
    const chatId = await this.getChatId();
    if (!token || !chatId) {
      return { ready: false, status: 'UNCONFIGURED', missingRights: ['bot_token_or_chat_id'] };
    }
    const fn = fetchFn || fetch;
    try {
      const meRes = await fn(`https://api.telegram.org/bot${token}/getMe`, { method: 'GET' });
      const meData: any = await meRes.json().catch(() => ({}));
      const botId = meData?.result?.id;
      if (!botId) return { ready: false, status: 'BLOCKED_MISSING_ADMIN_RIGHTS', missingRights: ['bot_id'] };

      const memberRes = await fn(`https://api.telegram.org/bot${token}/getChatMember`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, user_id: botId })
      });
      const memberData: any = await memberRes.json().catch(() => ({}));
      const r = memberData?.result || {};
      const missingRights: string[] = [];
      if (r.status !== 'creator') {
        if (r.can_post_messages !== true) missingRights.push('can_post_messages');
        if (r.can_manage_direct_messages !== true) missingRights.push('can_manage_direct_messages');
        if (r.can_invite_users !== true) missingRights.push('can_invite_users');
      }
      return {
        ready: missingRights.length === 0,
        status: missingRights.length === 0 ? 'READY' : 'BLOCKED_MISSING_ADMIN_RIGHTS',
        missingRights
      };
    } catch {
      return { ready: false, status: 'BLOCKED_MISSING_ADMIN_RIGHTS', missingRights: ['probe_failed'] };
    }
  }

  public async approveSuggestedPost(
    chatId: string,
    suggestedPostId: string,
    fetchFn?: typeof fetch
  ): Promise<{ ok: boolean; error?: string }> {
    const token = this.getToken();
    if (!token) return { ok: false, error: 'MISSING_BOT_TOKEN' };
    const fn = fetchFn || fetch;
    const res = await fn(`https://api.telegram.org/bot${token}/approveSuggestedPost`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ chat_id: chatId, message_id: Number(suggestedPostId) || suggestedPostId })
    });
    const data: any = await res.json().catch(() => ({}));
    return { ok: Boolean(res.ok && data?.ok), ...(res.ok && data?.ok ? {} : { error: data?.description || `HTTP_${res.status}` }) };
  }

  public async declineSuggestedPost(
    chatId: string,
    suggestedPostId: string,
    comment?: string,
    fetchFn?: typeof fetch
  ): Promise<{ ok: boolean; error?: string }> {
    const token = this.getToken();
    if (!token) return { ok: false, error: 'MISSING_BOT_TOKEN' };
    const fn = fetchFn || fetch;
    const res = await fn(`https://api.telegram.org/bot${token}/declineSuggestedPost`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        chat_id: chatId,
        message_id: Number(suggestedPostId) || suggestedPostId,
        ...(comment ? { comment: comment.slice(0, 128) } : {})
      })
    });
    const data: any = await res.json().catch(() => ({}));
    return { ok: Boolean(res.ok && data?.ok), ...(res.ok && data?.ok ? {} : { error: data?.description || `HTTP_${res.status}` }) };
  }

  /**
   * Bounded Automated UTM Distribution Hook (Zero Spam, Strictly Atomic / Idempotent):
   * 4-step D1 state machine using existing `durable_events` (zero new migrations):
   *   1) Atomically reserve the UTC daily slot + check 7-day slug dedup in D1 (`status: 'RESERVED'`)
   *      BEFORE calling Telegram; abort with `409 Conflict` if already reserved/published or if D1 reservation fails.
   *   2) Call Telegram `sendMessage` ONLY after D1 reservation succeeds.
   *   3) Persist `status: 'PUBLISHED'` + `telegramMessageId` on confirmed HTTP 200 delivery.
   *   4) On timeout, network/5xx/429 error, unverified delivery, or final D1 confirmation failure,
   *      mark `status: 'NEEDS_RECONCILIATION'` and NEVER auto-retry so duplicate posts are impossible.
   */
  public async publishComparisonWithUtm(options?: {
    slug?: string;
    triggeredBy?: 'OWNER_MANUAL' | 'SCHEDULED';
    dryRun?: boolean;
    siteUrl?: string;
    fetchFn?: typeof fetch;
  }): Promise<{
    posted: boolean;
    dryRun: boolean;
    status: 'DRY_RUN' | 'RESERVED' | 'PUBLISHED' | 'NEEDS_RECONCILIATION' | 'CONFLICT' | 'BLOCKED' | 'SKIPPED';
    conflict: boolean;
    needsReconciliation: boolean;
    httpStatus: 200 | 400 | 409 | 502;
    reservationId: string | null;
    skippedReason: string | null;
    slug: string | null;
    title: string | null;
    sectorSlug: string | null;
    utmUrl: string | null;
    channelId: string | null;
    telegramMessageId: number | null;
    postedAt: string | null;
    dailyCap: number;
    postedTodayCount: number;
  }> {
    const triggeredBy = options?.triggeredBy || 'OWNER_MANUAL';
    const dryRun = Boolean(options?.dryRun);
    const dailyCap = 1;
    const baseUrl = String(options?.siteUrl || getTrustedPublicSiteUrl()).trim().replace(/\/+$/, '');
    const utcDate = new Date().toISOString().slice(0, 10);
    const dailySlotId = `tg_utm_cmp_day_${utcDate.replace(/-/g, '')}`;

    const buildResult = (
      overrides: Partial<{
        posted: boolean;
        status: 'DRY_RUN' | 'RESERVED' | 'PUBLISHED' | 'NEEDS_RECONCILIATION' | 'CONFLICT' | 'BLOCKED' | 'SKIPPED';
        conflict: boolean;
        needsReconciliation: boolean;
        httpStatus: 200 | 400 | 409 | 502;
        reservationId: string | null;
        skippedReason: string | null;
        slug: string | null;
        title: string | null;
        sectorSlug: string | null;
        utmUrl: string | null;
        channelId: string | null;
        telegramMessageId: number | null;
        postedAt: string | null;
        postedTodayCount: number;
      }>
    ) => ({
      posted: false,
      dryRun,
      status: 'SKIPPED' as const,
      conflict: false,
      needsReconciliation: false,
      httpStatus: 200 as const,
      reservationId: null,
      skippedReason: null,
      slug: null,
      title: null,
      sectorSlug: null,
      utmUrl: null,
      channelId: null,
      telegramMessageId: null,
      postedAt: null,
      dailyCap,
      postedTodayCount: 0,
      ...overrides
    });

    const { isExcludedHealthSkincareMerchant } = await import('@ai-marketing/shared');
    const {
      loadAllActiveComparisonPages,
      isExcludedComparisonSlug
    } = await import('../commission/campaign-comparison-page.js');

    const requestedSlug = options?.slug ? String(options.slug).trim().toLowerCase() : '';
    if (requestedSlug && isExcludedComparisonSlug(requestedSlug)) {
      return buildResult({
        status: 'BLOCKED',
        httpStatus: 400,
        skippedReason: 'POLICY_BLOCKED:LRN_BLOCK_HEALTH_SKINCARE_SUPPLEMENTS',
        slug: requestedSlug
      });
    }

    // 1. Inspect D1 durable_events for active daily slot reservations/posts & 7-day slug dedup (fail-closed on D1 read error)
    let postedTodayCount = 0;
    let existingTodayStatus: string | null = null;
    const recentPostedSlugs = new Set<string>();
    try {
      const recentRows = await this.d1Repo.query<{ id: string; payload_json?: string; created_at?: string }>(
        'durable_events',
        `SELECT id, payload_json, created_at
         FROM durable_events
         WHERE event_type = 'TELEGRAM_UTM_COMPARISON_POST'
           AND created_at >= datetime('now', '-7 days')
         ORDER BY created_at DESC
         LIMIT 30`,
        []
      );
      for (const row of recentRows || []) {
        const createdDate = String(row.created_at || '').slice(0, 10);
        let parsed: any = null;
        try {
          parsed = row.payload_json ? JSON.parse(row.payload_json) : null;
        } catch {}
        const rowStatus = String(parsed?.status || (parsed?.telegramMessageId ? 'PUBLISHED' : 'RESERVED')).toUpperCase();
        if (rowStatus === 'RELEASED_DETERMINISTIC_ERROR') {
          continue;
        }
        const rowUtcDate = String(parsed?.utcDate || parsed?.postedAt || createdDate || '').slice(0, 10);
        if (row.id === dailySlotId || rowUtcDate === utcDate || createdDate === utcDate) {
          postedTodayCount += 1;
          existingTodayStatus = rowStatus;
        }
        if (parsed?.slug) {
          recentPostedSlugs.add(String(parsed.slug).trim().toLowerCase());
        }
      }
    } catch (readErr: any) {
      if (!dryRun) {
        return buildResult({
          status: 'CONFLICT',
          conflict: true,
          httpStatus: 409,
          skippedReason: `D1_RESERVATION_CHECK_FAILED:${String(readErr?.message || 'unknown').slice(0, 120)}`,
          slug: requestedSlug || null
        });
      }
    }

    if (!dryRun && postedTodayCount >= dailyCap) {
      return buildResult({
        status: 'CONFLICT',
        conflict: true,
        httpStatus: 409,
        reservationId: dailySlotId,
        skippedReason:
          existingTodayStatus === 'NEEDS_RECONCILIATION'
            ? 'DAILY_CAP_REACHED:SLOT_NEEDS_RECONCILIATION_NO_AUTO_RETRY'
            : existingTodayStatus === 'RESERVED'
              ? 'DAILY_CAP_REACHED:SLOT_ALREADY_RESERVED'
              : 'DAILY_CAP_REACHED:MAX_1_COMPARISON_POST_PER_DAY',
        slug: requestedSlug || null,
        postedTodayCount
      });
    }

    // 2. Resolve active, non-excluded comparison pages
    const allActivePages = await loadAllActiveComparisonPages({ useCache: false });
    const compliantPages = (allActivePages || []).filter((page) => {
      if (!page || !page.slug || isExcludedComparisonSlug(page.slug)) return false;
      if (!Array.isArray(page.campaigns) || page.campaigns.length === 0) return false;
      return page.campaigns.every(
        (camp) =>
          !isExcludedHealthSkincareMerchant({
            campaign_id: camp.campaignId,
            name: camp.name,
            merchant_domain: camp.merchantDomain
          })
      );
    });

    if (compliantPages.length === 0) {
      return buildResult({
        status: 'SKIPPED',
        skippedReason: 'NO_ACTIVE_COMPLIANT_COMPARISON_PAGES',
        slug: requestedSlug || null,
        postedTodayCount
      });
    }

    const selectedPage = requestedSlug
      ? compliantPages.find((p) => p.slug.toLowerCase() === requestedSlug) || null
      : compliantPages.find((p) => !recentPostedSlugs.has(p.slug.toLowerCase())) || null;

    if (requestedSlug && !selectedPage) {
      return buildResult({
        status: 'SKIPPED',
        skippedReason: 'COMPARISON_SLUG_NOT_ACTIVE_OR_EXCLUDED',
        slug: requestedSlug,
        postedTodayCount
      });
    }

    if (!selectedPage) {
      return buildResult({
        status: 'CONFLICT',
        conflict: true,
        httpStatus: 409,
        skippedReason: 'ALL_ACTIVE_SLUGS_POSTED_IN_LAST_7_DAYS',
        postedTodayCount
      });
    }

    if (!dryRun && recentPostedSlugs.has(selectedPage.slug.toLowerCase())) {
      return buildResult({
        status: 'CONFLICT',
        conflict: true,
        httpStatus: 409,
        skippedReason: 'DUPLICATE_SLUG_WITHIN_7_DAYS',
        slug: selectedPage.slug,
        title: selectedPage.shortTitle,
        sectorSlug: selectedPage.sectorSlug,
        postedTodayCount
      });
    }

    const targetShortSlug = String(selectedPage.shortSlug || selectedPage.slug);
    const utmUrl = `${baseUrl}/c/${encodeURIComponent(targetShortSlug)}?r=tg`;

    const topPartners = selectedPage.campaigns
      .slice(0, 3)
      .map((c) => c.name)
      .filter(Boolean);

    const channelId = (await this.getChatId()) || null;
    if (dryRun) {
      return buildResult({
        status: 'DRY_RUN',
        httpStatus: 200,
        slug: selectedPage.slug,
        title: selectedPage.shortTitle,
        sectorSlug: selectedPage.sectorSlug,
        utmUrl,
        channelId,
        postedTodayCount
      });
    }

    if (!this.isEnabled()) {
      return buildResult({
        status: 'SKIPPED',
        skippedReason: 'TELEGRAM_DISABLED_OR_TOKEN_MISSING',
        slug: selectedPage.slug,
        title: selectedPage.shortTitle,
        sectorSlug: selectedPage.sectorSlug,
        utmUrl,
        channelId,
        postedTodayCount
      });
    }

    if (!channelId) {
      return buildResult({
        status: 'SKIPPED',
        skippedReason: 'TELEGRAM_CHAT_ID_MISSING',
        slug: selectedPage.slug,
        title: selectedPage.shortTitle,
        sectorSlug: selectedPage.sectorSlug,
        utmUrl,
        channelId: null,
        postedTodayCount
      });
    }

    // STEP 1 (STRICT ATOMIC D1 RESERVATION BEFORE CALLING TELEGRAM):
    // Insert deterministic daily slot ID (`tg_utm_cmp_day_YYYYMMDD`) with NO `ON CONFLICT DO UPDATE`
    // so concurrent or repeat attempts fail atomically with UNIQUE/PRIMARY KEY constraint and abort with 409 Conflict.
    const reservedAt = new Date().toISOString();
    const slugWeekBucket = Math.floor(Date.now() / (7 * 24 * 3600 * 1000));
    const slugDedupKey = `tg_utm_cmp_slug_${createHash('sha256').update(`${selectedPage.slug.toLowerCase()}:${slugWeekBucket}`).digest('hex').slice(0, 16)}`;
    const reservedPayload = {
      status: 'RESERVED',
      slug: selectedPage.slug,
      title: selectedPage.shortTitle,
      sectorSlug: selectedPage.sectorSlug,
      utmUrl,
      channelId,
      utcDate,
      slugDedupKey,
      reservedAt,
      telegramMessageId: null as number | null,
      postedAt: null as string | null,
      triggeredBy
    };

    try {
      await this.d1Repo.executeWrite(
        'durable_events',
        `INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
         VALUES (?, 'TELEGRAM_UTM_COMPARISON_POST', 'org_owner_primary', ?, datetime('now'))`,
        [dailySlotId, JSON.stringify(reservedPayload)]
      );
    } catch (reserveErr: any) {
      const msg = String(reserveErr?.message || '');
      const isUnique = /UNIQUE|PRIMARY KEY|constraint/i.test(msg);
      return buildResult({
        status: 'CONFLICT',
        conflict: true,
        httpStatus: 409,
        reservationId: dailySlotId,
        skippedReason: isUnique
          ? 'DAILY_CAP_REACHED:ATOMIC_SLOT_ALREADY_RESERVED'
          : `D1_RESERVATION_FAILED:${msg.slice(0, 120)}`,
        slug: selectedPage.slug,
        title: selectedPage.shortTitle,
        sectorSlug: selectedPage.sectorSlug,
        utmUrl,
        channelId,
        postedTodayCount: isUnique ? Math.max(1, postedTodayCount) : postedTodayCount
      });
    }

    const markNeedsReconciliation = async (
      reasonCode: string,
      telegramMessageId: number | null = null,
      postedAt: string | null = null
    ) => {
      const reconPayload = {
        ...reservedPayload,
        status: 'NEEDS_RECONCILIATION',
        reconciliationReason: reasonCode,
        telegramMessageId,
        postedAt,
        reconciliationFlaggedAt: new Date().toISOString()
      };
      try {
        await this.d1Repo.executeWrite(
          'durable_events',
          `UPDATE durable_events SET payload_json = ? WHERE id = ? AND event_type = 'TELEGRAM_UTM_COMPARISON_POST'`,
          [JSON.stringify(reconPayload), dailySlotId]
        );
      } catch {
        // Daily slot row remains in D1 as 'RESERVED', still blocking any duplicate retry.
      }
    };

    // STEP 2: Call Telegram `sendMessage` ONLY AFTER D1 reservation succeeded
    const token = this.getToken();
    const fetchFn = options?.fetchFn || fetch;
    const messageHtml = [
      `📊 <b>${this.escapeHtml(selectedPage.shortTitle || selectedPage.title)}</b>`,
      topPartners.length > 0
        ? `Verified Official Partners: ${this.escapeHtml(topPartners.join(' • '))}`
        : '',
      `Compare live partner fees, calculate annual savings, and check official terms on our calculator page.`,
      `#Affiliate #Ad Disclosure: Verified partner links may earn a commission at zero extra cost.`
    ]
      .filter(Boolean)
      .join('\n\n');

    try {
      const res = await fetchFn(`https://api.telegram.org/bot${token}/sendMessage`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: channelId,
          text: messageHtml,
          parse_mode: 'HTML',
          link_preview_options: { is_disabled: false },
          reply_markup: {
            inline_keyboard: [[{ text: 'Compare & Calculate Savings →', url: utmUrl }]]
          }
        }),
        signal: AbortSignal.timeout(10000)
      });

      if (!res.ok) {
        const errBody = await res.text().catch(() => '');
        const redactedReason = this.redactToken(`TELEGRAM_API_ERROR:HTTP_${res.status}:${errBody.slice(0, 120)}`, token);
        const isDeterministicClientError = res.status >= 400 && res.status < 500 && res.status !== 429;
        if (isDeterministicClientError) {
          // Telegram deterministically rejected the request before publishing — release the slot cleanly.
          try {
            await this.d1Repo.executeWrite(
              'durable_events',
              `DELETE FROM durable_events WHERE id = ? AND event_type = 'TELEGRAM_UTM_COMPARISON_POST'`,
              [dailySlotId]
            );
          } catch {}
          return buildResult({
            status: 'SKIPPED',
            httpStatus: 502,
            reservationId: dailySlotId,
            skippedReason: redactedReason,
            slug: selectedPage.slug,
            title: selectedPage.shortTitle,
            sectorSlug: selectedPage.sectorSlug,
            utmUrl,
            channelId,
            postedTodayCount
          });
        }
        // Ambiguous outcome (429 or 5xx): mark NEEDS_RECONCILIATION and NEVER auto-retry.
        await markNeedsReconciliation(redactedReason, null, null);
        return buildResult({
          status: 'NEEDS_RECONCILIATION',
          needsReconciliation: true,
          httpStatus: 502,
          reservationId: dailySlotId,
          skippedReason: `NEEDS_RECONCILIATION:${redactedReason}`,
          slug: selectedPage.slug,
          title: selectedPage.shortTitle,
          sectorSlug: selectedPage.sectorSlug,
          utmUrl,
          channelId,
          postedTodayCount: postedTodayCount + 1
        });
      }

      const data = (await res.json().catch(() => null)) as any;
      const rawMessageId = data?.result?.message_id;
      const numericMessageId = typeof rawMessageId === 'number' ? rawMessageId : Number(rawMessageId);
      if (data?.ok !== true || !Number.isFinite(numericMessageId) || numericMessageId <= 0) {
        const unverifiedReason = this.redactToken('TELEGRAM_UNVERIFIED_DELIVERY', token);
        await markNeedsReconciliation(unverifiedReason, null, null);
        return buildResult({
          status: 'NEEDS_RECONCILIATION',
          needsReconciliation: true,
          httpStatus: 502,
          reservationId: dailySlotId,
          skippedReason: `NEEDS_RECONCILIATION:${unverifiedReason}`,
          slug: selectedPage.slug,
          title: selectedPage.shortTitle,
          sectorSlug: selectedPage.sectorSlug,
          utmUrl,
          channelId,
          postedTodayCount: postedTodayCount + 1
        });
      }

      // STEP 3: Persist `status: 'PUBLISHED'` + `telegramMessageId` on confirmed HTTP 200 delivery
      const telegramMessageId = Math.trunc(numericMessageId);
      const postedAt = new Date().toISOString();
      const publishedPayload = {
        ...reservedPayload,
        status: 'PUBLISHED',
        telegramMessageId,
        postedAt
      };

      try {
        await this.d1Repo.executeWrite(
          'durable_events',
          `UPDATE durable_events SET payload_json = ? WHERE id = ? AND event_type = 'TELEGRAM_UTM_COMPARISON_POST'`,
          [JSON.stringify(publishedPayload), dailySlotId]
        );
      } catch (confirmErr: any) {
        // STEP 4: Final D1 confirmation write failed after Telegram 200 — mark NEEDS_RECONCILIATION and NEVER auto-retry
        const confirmErrMsg = `D1_CONFIRM_WRITE_FAILED:${String(confirmErr?.message || 'unknown').slice(0, 120)}`;
        await markNeedsReconciliation(confirmErrMsg, telegramMessageId, postedAt);
        return buildResult({
          posted: false,
          status: 'NEEDS_RECONCILIATION',
          needsReconciliation: true,
          httpStatus: 502,
          reservationId: dailySlotId,
          skippedReason: `NEEDS_RECONCILIATION:${confirmErrMsg}`,
          slug: selectedPage.slug,
          title: selectedPage.shortTitle,
          sectorSlug: selectedPage.sectorSlug,
          utmUrl,
          channelId,
          telegramMessageId,
          postedAt,
          postedTodayCount: postedTodayCount + 1
        });
      }

      return buildResult({
        posted: true,
        status: 'PUBLISHED',
        httpStatus: 200,
        reservationId: dailySlotId,
        slug: selectedPage.slug,
        title: selectedPage.shortTitle,
        sectorSlug: selectedPage.sectorSlug,
        utmUrl,
        channelId,
        telegramMessageId,
        postedAt,
        postedTodayCount: postedTodayCount + 1
      });
    } catch (err: any) {
      // STEP 4: Timeout / abort / network error -> ambiguous delivery! Mark NEEDS_RECONCILIATION and NEVER auto-retry.
      const netReason = this.redactToken(`NETWORK_OR_TIMEOUT:${String(err?.message || 'unknown')}`, token);
      await markNeedsReconciliation(netReason, null, null);
      return buildResult({
        posted: false,
        status: 'NEEDS_RECONCILIATION',
        needsReconciliation: true,
        httpStatus: 502,
        reservationId: dailySlotId,
        skippedReason: `NEEDS_RECONCILIATION:${netReason}`,
        slug: selectedPage.slug,
        title: selectedPage.shortTitle,
        sectorSlug: selectedPage.sectorSlug,
        utmUrl,
        channelId,
        postedTodayCount: postedTodayCount + 1
      });
    }
  }

  public async getRecentUtmComparisonPosts(limit: number = 10): Promise<any[]> {
    const safeLimit = Math.min(25, Math.max(1, Number(limit || 10)));
    try {
      const rows = await this.d1Repo.query<{ id: string; payload_json?: string; created_at?: string }>(
        'durable_events',
        `SELECT id, payload_json, created_at
         FROM durable_events
         WHERE event_type = 'TELEGRAM_UTM_COMPARISON_POST'
         ORDER BY created_at DESC
         LIMIT ?`,
        [safeLimit]
      );
      return (rows || []).map((row) => {
        try {
          return { id: row.id, createdAt: row.created_at, ...(row.payload_json ? JSON.parse(row.payload_json) : {}) };
        } catch {
          return { id: row.id, createdAt: row.created_at };
        }
      });
    } catch {
      return [];
    }
  }

  /**
   * Sends a one-time or per-bucket owner Telegram alert ONLY for real events
   * (first verified UTM/?r= human visit, first Cuelinks conversion, or D1/CI budget failure).
   */
  public async sendOwnerRealEventAlert(
    dedupKey: string,
    htmlMessage: string
  ): Promise<{ sent: boolean; skipped?: boolean }> {
    const cleanKey = String(dedupKey || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
    if (!cleanKey) return { sent: false, skipped: true };
    const eventId = `owner_alert_${cleanKey}`;
    try {
      const existing = await this.d1Repo.queryOne<{ id: string }>(
        'durable_events',
        `SELECT id FROM durable_events WHERE id = ? AND event_type = 'OWNER_REAL_EVENT_ALERT' LIMIT 1`,
        [eventId]
      );
      if (existing?.id) {
        return { sent: false, skipped: true };
      }
      const sent = await this.sendOwnerAlert(htmlMessage);
      if (!sent) {
        return { sent: false };
      }
      await this.d1Repo.executeWrite(
        'durable_events',
        `INSERT OR IGNORE INTO durable_events (id, event_type, organization_id, payload_json, created_at)
         VALUES (?, 'OWNER_REAL_EVENT_ALERT', 'org_owner_primary', ?, datetime('now'))`,
        [eventId, JSON.stringify({ dedupKey: cleanKey, sentAt: new Date().toISOString() })]
      );
      return { sent: true };
    } catch {
      return { sent: false };
    }
  }
}
