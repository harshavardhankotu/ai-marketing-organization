import { D1Client } from '../db/d1-client.js';
import { D1RevenueRepository } from '../db/d1-revenue-repository.js';
import { GeminiProvider } from '../ai/gemini-provider.js';
import { TelegramBotAdapter } from '../integrations/telegram-adapter.js';
import { FacebookPageAdapter } from '../integrations/facebook-page-adapter.js';
import { InstagramBusinessAdapter } from '../integrations/instagram-business-adapter.js';
import { CuelinksV3Client } from '../commission/cuelinks-v3-client.js';
import { isPlaceholderCredential } from '../config/env.js';

export type TruthStage =
  | 'UNCONFIGURED'
  | 'CONFIGURED'
  | 'AUTHENTICATED'
  | 'READY'
  | 'EXECUTED'
  | 'DELIVERED'
  | 'ATTRIBUTED'
  | 'PAID'
  | 'RETIRED';

export interface ChannelAuditEntry {
  stage: TruthStage;
  configured: boolean;
  authenticated: boolean;
  ready: boolean;
  executed: boolean;
  delivered: boolean;
  attributed: boolean;
  paid: boolean;
  details: Record<string, any>;
}

export interface LiveSystemAuditReport {
  generatedAt: string;
  probeMode: 'PASSIVE_TELEMETRY' | 'READ_ONLY_PROBE';
  syntheticTrafficGenerated: false;
  d1Budget: {
    cycleCap: number;
    dailyCap: number;
    dailyRowsRead: number;
    dailyRowsWritten: number;
    dailyBudgetExceeded: boolean;
  };
  subsystems: {
    cron: ChannelAuditEntry;
    d1: ChannelAuditEntry;
    gemini: ChannelAuditEntry;
    cuelinks: ChannelAuditEntry;
    telegram: ChannelAuditEntry;
    facebook: ChannelAuditEntry;
    instagram: ChannelAuditEntry;
    brevo: ChannelAuditEntry;
    websiteSeo: ChannelAuditEntry;
    revenue: ChannelAuditEntry;
    amazonPaApi: { status: 'RETIRED'; reason: 'CREATORS_API_GATED_10_SALES' };
  };
  realCommercialProof: {
    telegramDispatches24h: number;
    telegramDispatches7d: number;
    outboxSentCount24h: number;
    outboxSentCount7d: number;
    verifiedHumanClicks24h: number;
    verifiedHumanClicks7d: number;
    verifiedHumanOutboundClicks: number;
    seoVisits7d: number;
    affiliateConversions7d: number | null;
    affiliateConversionsStatus: 'KNOWN' | 'UNKNOWN';
    attributedConversions7d: number | null;
    directServiceOrders24h: number;
    directServiceOrders7d: number;
    paidOrders24h: number;
    paidOrders7d: number;
    paidOrdersCount: number;
    grossOrderValueINR: number;
    approvedCommissionINR: number | null;
    payableCommissionINR: number | null;
    bankCashReceivedINR: number | null;
    paidRevenueINR: number;
  };
  autonomousModeGates: {
    affiliateDiscoveryAndTelegram: 'AUTONOMOUS';
    coldB2bOutreach: 'HUMAN_GATE_REQUIRED';
    paidAdSpend: 'DISABLED_ZERO_BUDGET';
    manualUpiVerification: 'HUMAN_GATE_REQUIRED';
  };
}

export class LiveSystemAuditor {
  private static instance: LiveSystemAuditor | null = null;
  private d1Repo = D1RevenueRepository.getInstance();
  private passiveAuditCache: { report: LiveSystemAuditReport; expiresAt: number } | null = null;

  public static getInstance(): LiveSystemAuditor {
    if (!LiveSystemAuditor.instance) {
      LiveSystemAuditor.instance = new LiveSystemAuditor();
    }
    return LiveSystemAuditor.instance;
  }

  public static resetInstance(): void {
    LiveSystemAuditor.instance = null;
  }

  public async runAudit(options?: {
    readOnlyProbe?: boolean;
    seoRouteVerified?: boolean;
    lastDrainSummary?: any;
    boundedCronMode?: boolean;
  }): Promise<LiveSystemAuditReport> {
    if (
      !process.env.VITEST &&
      !options?.readOnlyProbe &&
      !options?.lastDrainSummary &&
      !options?.boundedCronMode &&
      this.passiveAuditCache &&
      Date.now() < this.passiveAuditCache.expiresAt
    ) {
      return this.passiveAuditCache.report;
    }
    const d1Client = D1Client.getInstance();
    const boundedCronMode = Boolean(options?.boundedCronMode || (d1Client.isCycleActive() && !options?.readOnlyProbe));
    const dailyUsage = d1Client.getDailyBackgroundUsage();
    const geminiHealth = GeminiProvider.getHealthStatus();
    const cuelinksConfigured = CuelinksV3Client.getInstance().isConfigured();
    const tg = TelegramBotAdapter.getInstance();
    const tgStatus = boundedCronMode
      ? {
          enabled: Boolean(tg.getToken()),
          mode: tg.getToken() ? 'CONFIGURED' : 'UNCONFIGURED',
          connected: false,
          botUsername: null,
          chatIdConfigured: Boolean(
            (process.env.TELEGRAM_CHAT_ID || process.env.TELEGRAM_CHANNEL_ID || process.env.TELEGRAM_OWNER_CHAT_ID || '').trim()
          )
        }
      : await tg.getStatus();
    const fb = FacebookPageAdapter.getInstance();
    const ig = InstagramBusinessAdapter.getInstance();
    const igConfigured = boundedCronMode ? false : await ig.hasConfiguredToken();

    const brevoKey = (process.env.BREVO_API_KEY || process.env.BREVO_MCP_SERVER_API || '').trim();
    const brevoConfigured = Boolean(brevoKey && !isPlaceholderCredential(brevoKey));
    const siteUrl = (process.env.PUBLIC_SITE_URL || '').trim();
    const indexNowKey = (process.env.INDEXNOW_KEY || '').trim();

    let d1Healthy = false;
    try {
      const probe = await this.d1Repo.queryOne<{ ok: number }>('durable_events', `SELECT 1 as ok`, []);
      d1Healthy = Number(probe?.ok) === 1;
    } catch {}

    let telegramDispatches24h = 0;
    let telegramDispatches7d = 0;
    let outboxSentCount24h = 0;
    let outboxSentCount7d = 0;
    let verifiedHumanClicks24h = 0;
    let verifiedHumanClicks7d = 0;
    let seoVisits7d = 0;
    let directServiceOrders24h = 0;
    let directServiceOrders7d = 0;
    let grossOrderValueINR = 0;
    let approvedCommissionINR: number | null = 0;
    let payableCommissionINR: number | null = 0;
    let affiliateConversions7d: number | null = 0;
    let bankCashReceivedINR: number | null = 0;
    let brevoSent24h = 0;
    let igPersistedPosts7d = 0;

    if (!boundedCronMode) {
      try {
        const combinedEventsRow = await this.d1Repo.queryOne<{
          tg24: number;
          tg7: number;
          ob24: number;
          ob7: number;
          ig7: number;
          br24: number;
        }>(
          'durable_events',
          `SELECT
             COALESCE(SUM(CASE WHEN event_type = 'TELEGRAM_AUTOPILOT_DISPATCHED' AND created_at >= datetime('now', '-1 day') THEN 1 ELSE 0 END), 0) as tg24,
             COALESCE(SUM(CASE WHEN event_type = 'TELEGRAM_AUTOPILOT_DISPATCHED' THEN 1 ELSE 0 END), 0) as tg7,
             COALESCE(SUM(CASE WHEN event_type = 'MULTI_CHANNEL_OUTBOX_ITEM' AND json_extract(payload_json, '$.state') = 'SENT' AND created_at >= datetime('now', '-1 day') THEN 1 ELSE 0 END), 0) as ob24,
             COALESCE(SUM(CASE WHEN event_type = 'MULTI_CHANNEL_OUTBOX_ITEM' AND json_extract(payload_json, '$.state') = 'SENT' THEN 1 ELSE 0 END), 0) as ob7,
             COALESCE(SUM(CASE WHEN (
               (event_type = 'MULTI_CHANNEL_OUTBOX_ITEM' AND json_extract(payload_json, '$.channel') = 'instagram' AND json_extract(payload_json, '$.state') = 'SENT' AND json_extract(payload_json, '$.deliveryId') IS NOT NULL)
               OR (event_type = 'INSTAGRAM_POST_PUBLISHED' AND json_extract(payload_json, '$.postId') IS NOT NULL)
             ) THEN 1 ELSE 0 END), 0) as ig7,
             COALESCE(SUM(CASE WHEN event_type = 'MULTI_CHANNEL_OUTBOX_ITEM' AND json_extract(payload_json, '$.channel') = 'brevo' AND json_extract(payload_json, '$.state') = 'SENT' AND created_at >= datetime('now', '-1 day') THEN 1 ELSE 0 END), 0) as br24
           FROM durable_events
           WHERE event_type IN ('TELEGRAM_AUTOPILOT_DISPATCHED', 'MULTI_CHANNEL_OUTBOX_ITEM', 'INSTAGRAM_POST_PUBLISHED')
             AND created_at >= datetime('now', '-7 days')`,
          []
        );
        telegramDispatches24h = Number(combinedEventsRow?.tg24 || 0);
        telegramDispatches7d = Number(combinedEventsRow?.tg7 || 0);
        outboxSentCount24h = Number(combinedEventsRow?.ob24 || 0);
        outboxSentCount7d = Number(combinedEventsRow?.ob7 || 0);
        igPersistedPosts7d = Number(combinedEventsRow?.ig7 || 0);
        brevoSent24h = Number(combinedEventsRow?.br24 || 0);
      } catch {}

      try {
        const clkRow = await this.d1Repo.queryOne<{ c24: number; c7: number; seo7: number }>(
          'referral_click_events',
          `SELECT
             COALESCE(SUM(CASE WHEN created_at >= datetime('now', '-1 day') THEN 1 ELSE 0 END), 0) as c24,
             COUNT(*) as c7,
             COALESCE(SUM(CASE WHEN LOWER(COALESCE(source, '')) = 'seo' THEN 1 ELSE 0 END), 0) as seo7
           FROM referral_click_events
           WHERE device_class IS NOT NULL
             AND TRIM(device_class) != ''
             AND LOWER(device_class) != 'bot'
             AND created_at >= datetime('now', '-7 days')`,
          []
        );
        verifiedHumanClicks24h = Number(clkRow?.c24 || 0);
        verifiedHumanClicks7d = Number(clkRow?.c7 || 0);
        seoVisits7d = Number(clkRow?.seo7 || 0);
      } catch {}
    } else {
      // Bounded cron mode: cap reads strictly to <= 100 recent rows to avoid D1 row-read spikes
      try {
        const recentClkRows = await this.d1Repo.query<{ created_at?: string; source?: string }>(
          'referral_click_events',
          `SELECT created_at, source
           FROM referral_click_events
           WHERE device_class IS NOT NULL
             AND TRIM(device_class) != ''
             AND LOWER(device_class) != 'bot'
           ORDER BY rowid DESC
           LIMIT 100`,
          []
        );
        const dayCutoffMs = Date.now() - 24 * 3600 * 1000;
        const weekCutoffMs = Date.now() - 7 * 24 * 3600 * 1000;
        for (const r of recentClkRows || []) {
          const ts = Date.parse(String(r.created_at || ''));
          if (!Number.isFinite(ts) || ts < weekCutoffMs) continue;
          verifiedHumanClicks7d++;
          if (ts >= dayCutoffMs) verifiedHumanClicks24h++;
          if (String(r.source || '').toLowerCase() === 'seo') seoVisits7d++;
        }
      } catch {}
    }

    try {
      const ordSql = boundedCronMode
        ? `SELECT COUNT(*) as c7,
                  COALESCE(SUM(CASE WHEN created_at >= datetime('now', '-1 day') THEN 1 ELSE 0 END), 0) as c24,
                  COALESCE(SUM(amount_minor), 0) / 100.0 as total_inr
           FROM (
             SELECT created_at, amount_minor
             FROM universal_orders
             WHERE status IN ('PAID', 'FULFILLMENT', 'COMPLETED', 'CAPTURED', 'DELIVERED', 'HUMAN_VERIFIED_PAYMENT')
               AND COALESCE(is_test, 0) = 0
               AND created_at >= datetime('now', '-7 days')
             ORDER BY created_at DESC
             LIMIT 100
           )`
        : `SELECT
             COALESCE(SUM(CASE WHEN created_at >= datetime('now', '-1 day') THEN 1 ELSE 0 END), 0) as c24,
             COUNT(*) as c7,
             COALESCE(SUM(amount_minor), 0) / 100.0 as total_inr
           FROM universal_orders
           WHERE status IN ('PAID', 'FULFILLMENT', 'COMPLETED', 'CAPTURED', 'DELIVERED', 'HUMAN_VERIFIED_PAYMENT')
             AND COALESCE(is_test, 0) = 0
             AND created_at >= datetime('now', '-7 days')`;
      const ordRow = await this.d1Repo.queryOne<{ c24: number; c7: number; total_inr: number }>(
        'universal_orders',
        ordSql,
        []
      );
      directServiceOrders24h = Number(ordRow?.c24 || 0);
      directServiceOrders7d = Number(ordRow?.c7 || 0);
      grossOrderValueINR = Number(ordRow?.total_inr || 0);
    } catch {}

    try {
      const convSql = boundedCronMode
        ? `SELECT COUNT(*) as cnt,
                  COALESCE(SUM(CASE WHEN UPPER(COALESCE(status, '')) IN ('APPROVED', 'COMMISSION_APPROVED', 'VALIDATED', 'CONFIRMED') OR UPPER(COALESCE(external_status, '')) = 'APPROVED' THEN COALESCE(NULLIF(verified_commission_inr, 0), expected_commission_inr, 0) ELSE 0 END), 0) as approved_inr,
                  COALESCE(SUM(CASE WHEN UPPER(COALESCE(status, '')) IN ('APPROVED', 'PAYABLE', 'PAID', 'COMMISSION_APPROVED', 'COMMISSION_PAID', 'VALIDATED', 'CONFIRMED') OR UPPER(COALESCE(external_status, '')) IN ('APPROVED', 'PAYABLE', 'PAID') THEN COALESCE(NULLIF(received_commission_inr, 0), NULLIF(verified_commission_inr, 0), expected_commission_inr, 0) ELSE 0 END), 0) as payable_inr
           FROM (
             SELECT status, external_status, expected_commission_inr, verified_commission_inr, received_commission_inr
             FROM commission_records
             WHERE (
               UPPER(COALESCE(status, '')) IN ('APPROVED', 'PAYABLE', 'PAID', 'COMMISSION_APPROVED', 'COMMISSION_PAID', 'VALIDATED', 'CONFIRMED')
               OR UPPER(COALESCE(external_status, '')) IN ('APPROVED', 'PAYABLE', 'PAID')
             )
               AND created_at >= datetime('now', '-7 days')
             ORDER BY created_at DESC
             LIMIT 100
           )`
        : `SELECT
             COUNT(*) as cnt,
             COALESCE(SUM(CASE WHEN UPPER(COALESCE(status, '')) IN ('APPROVED', 'COMMISSION_APPROVED', 'VALIDATED', 'CONFIRMED') OR UPPER(COALESCE(external_status, '')) = 'APPROVED' THEN COALESCE(NULLIF(verified_commission_inr, 0), expected_commission_inr, 0) ELSE 0 END), 0) as approved_inr,
             COALESCE(SUM(CASE WHEN UPPER(COALESCE(status, '')) IN ('APPROVED', 'PAYABLE', 'PAID', 'COMMISSION_APPROVED', 'COMMISSION_PAID', 'VALIDATED', 'CONFIRMED') OR UPPER(COALESCE(external_status, '')) IN ('APPROVED', 'PAYABLE', 'PAID') THEN COALESCE(NULLIF(received_commission_inr, 0), NULLIF(verified_commission_inr, 0), expected_commission_inr, 0) ELSE 0 END), 0) as payable_inr
           FROM commission_records
           WHERE (
             UPPER(COALESCE(status, '')) IN ('APPROVED', 'PAYABLE', 'PAID', 'COMMISSION_APPROVED', 'COMMISSION_PAID', 'VALIDATED', 'CONFIRMED')
             OR UPPER(COALESCE(external_status, '')) IN ('APPROVED', 'PAYABLE', 'PAID')
           )
             AND created_at >= datetime('now', '-7 days')`;
      const convRow = await this.d1Repo.queryOne<{ cnt: number; approved_inr: number; payable_inr: number }>(
        'commission_records',
        convSql,
        []
      );
      affiliateConversions7d = Number(convRow?.cnt || 0);
      approvedCommissionINR = Number(convRow?.approved_inr || 0);
      payableCommissionINR = Number(convRow?.payable_inr || 0);
    } catch {
      affiliateConversions7d = null;
      approvedCommissionINR = null;
      payableCommissionINR = null;
    }

    try {
      const txSql = boundedCronMode
        ? `SELECT COALESCE(SUM(amount_inr), 0) as total
           FROM (
             SELECT amount_inr
             FROM transactions
             WHERE classification = 'REAL' AND status = 'SUCCESS'
             LIMIT 100
           )`
        : `SELECT COALESCE(SUM(amount_inr), 0) as total
           FROM transactions
           WHERE classification = 'REAL' AND status = 'SUCCESS'`;
      const txRow = await this.d1Repo.queryOne<{ total: number }>(
        'transactions',
        txSql,
        []
      );
      bankCashReceivedINR = Number(txRow?.total || 0);
    } catch {
      bankCashReceivedINR = null;
    }

    let fbValidation: { authenticated: boolean; canPublish: boolean; reason?: string } | null = null;
    if (fb.isConfigured() && options?.readOnlyProbe) {
      try {
        fbValidation = await fb.validatePageTokenAndPermissions();
      } catch {
        fbValidation = { authenticated: false, canPublish: false, reason: 'PROBE_FAILED' };
      }
    }

    const hasAffiliateConv = (affiliateConversions7d ?? 0) > 0;
    const hasBankCash = (bankCashReceivedINR ?? 0) > 0;
    const hasDirectPaidOrder = directServiceOrders7d > 0;
    const drain = options?.lastDrainSummary || null;
    const cronExecuted = Boolean(drain && ((drain.completedWorkflowIds?.length || 0) > 0 || (drain.partialWorkflowIds?.length || 0) > 0));
    const tgDelivered = telegramDispatches7d > 0 || Boolean(drain?.telegramDispatched);
    const cuelinksExecuted = Boolean(drain?.stageCheckpoints?.cuelinks && drain.stageCheckpoints.cuelinks !== 'PENDING');
    const cuelinksDelivered = Boolean(drain?.stageCheckpoints?.cuelinks === 'COMPLETED');

    const resolveStage = (flags: {
      configured: boolean;
      authenticated: boolean;
      ready: boolean;
      executed: boolean;
      delivered: boolean;
      attributed: boolean;
      paid: boolean;
    }): TruthStage => {
      if (!flags.configured) return 'UNCONFIGURED';
      if (flags.paid) return 'PAID';
      if (flags.attributed) return 'ATTRIBUTED';
      if (flags.delivered) return 'DELIVERED';
      if (flags.executed) return 'EXECUTED';
      if (flags.ready) return 'READY';
      if (flags.authenticated) return 'AUTHENTICATED';
      return 'CONFIGURED';
    };

    const makeEntry = (
      flags: {
        configured: boolean;
        authenticated: boolean;
        ready: boolean;
        executed: boolean;
        delivered: boolean;
        attributed: boolean;
        paid: boolean;
      },
      details: Record<string, any>
    ): ChannelAuditEntry => ({
      stage: resolveStage(flags),
      ...flags,
      details
    });

    const report: LiveSystemAuditReport = {
      generatedAt: new Date().toISOString(),
      probeMode: options?.readOnlyProbe ? 'READ_ONLY_PROBE' : 'PASSIVE_TELEMETRY',
      syntheticTrafficGenerated: false,
      d1Budget: {
        cycleCap: D1Client.PER_CYCLE_READ_BUDGET_CAP,
        dailyCap: dailyUsage.dailyBudgetCap,
        dailyRowsRead: dailyUsage.dailyRowsRead,
        dailyRowsWritten: dailyUsage.dailyRowsWritten,
        dailyBudgetExceeded: dailyUsage.dailyBudgetExceeded
      },
      subsystems: {
        cron: makeEntry(
          {
            configured: Boolean(process.env.CRON_PING_SECRET),
            authenticated: cronExecuted,
            ready: Boolean(process.env.CRON_PING_SECRET) && d1Healthy,
            executed: cronExecuted,
            delivered: Boolean(drain && !drain.budgetStopped),
            attributed: verifiedHumanClicks7d > 0,
            paid: hasBankCash || hasDirectPaidOrder
          },
          { lastDrainSummary: drain }
        ),
        d1: makeEntry(
          {
            configured: d1Client.isRemoteD1Configured() || d1Healthy,
            authenticated: d1Healthy,
            ready: d1Healthy && !dailyUsage.dailyBudgetExceeded,
            executed: dailyUsage.dailyRowsRead > 0 || dailyUsage.dailyRowsWritten > 0,
            delivered: dailyUsage.dailyRowsWritten > 0,
            attributed: false,
            paid: false
          },
          { ...dailyUsage, d1Healthy, remoteD1Configured: d1Client.isRemoteD1Configured() }
        ),
        gemini: makeEntry(
          {
            configured: geminiHealth.configuredKeysCount > 0,
            authenticated: geminiHealth.state === 'OK',
            ready: geminiHealth.state === 'OK',
            executed: geminiHealth.state === 'OK',
            delivered: false,
            attributed: false,
            paid: false
          },
          geminiHealth
        ),
        cuelinks: makeEntry(
          {
            configured: cuelinksConfigured,
            authenticated: cuelinksExecuted,
            ready: cuelinksConfigured && cuelinksDelivered,
            executed: cuelinksExecuted,
            delivered: cuelinksDelivered,
            attributed: hasAffiliateConv,
            paid: hasBankCash
          },
          {
            checkpointState: drain?.stageCheckpoints?.cuelinks || 'UNKNOWN',
            intelligenceSummary: cuelinksConfigured && !boundedCronMode
              ? await CuelinksV3Client.getInstance().getUnmonetizedTrafficAndTransactionSummary({
                  channel_id: process.env.CUELINKS_CHANNEL_ID
                }).catch(() => ({ status: 'UNAVAILABLE' }))
              : { status: boundedCronMode ? 'SKIPPED_BOUNDED_CRON' : 'UNAVAILABLE' }
          }
        ),
        telegram: makeEntry(
          {
            configured: tg.isEnabled(),
            authenticated: Boolean(tgStatus.connected && tgStatus.botUsername),
            ready: Boolean(tgStatus.connected && tgStatus.chatIdConfigured && tg.isEnabled()),
            executed: tgDelivered,
            delivered: tgDelivered,
            attributed: verifiedHumanClicks7d > 0,
            paid: false
          },
          { ...tgStatus, dispatches24h: telegramDispatches24h, dispatches7d: telegramDispatches7d }
        ),
        facebook: makeEntry(
          {
            configured: fb.isConfigured(),
            authenticated: Boolean(fbValidation?.authenticated),
            ready: Boolean(fbValidation?.canPublish),
            executed: drain?.stageCheckpoints?.facebook === 'DISPATCHED',
            delivered: drain?.stageCheckpoints?.facebook === 'DISPATCHED',
            attributed: false,
            paid: false
          },
          {
            configured: fb.isConfigured(),
            pageIdConfigured: Boolean(fb.getPageId()),
            validation: fbValidation
          }
        ),
        instagram: makeEntry(
          {
            configured: igConfigured,
            authenticated: igConfigured && igPersistedPosts7d > 0,
            ready: igConfigured && igPersistedPosts7d > 0,
            executed: igPersistedPosts7d > 0,
            delivered: igPersistedPosts7d > 0,
            attributed: false,
            paid: false
          },
          { configured: igConfigured, persistedPosts7d: igPersistedPosts7d }
        ),
        brevo: makeEntry(
          {
            configured: brevoConfigured,
            authenticated: brevoSent24h > 0,
            ready: brevoConfigured && brevoSent24h > 0,
            executed: brevoSent24h > 0,
            delivered: brevoSent24h > 0,
            attributed: false,
            paid: false
          },
          { configured: brevoConfigured, brevoSent24h }
        ),
        websiteSeo: makeEntry(
          {
            configured: Boolean(siteUrl),
            authenticated: Boolean(siteUrl && (options?.seoRouteVerified === true || seoVisits7d > 0)),
            ready: Boolean(siteUrl && (options?.seoRouteVerified === true || seoVisits7d > 0)),
            executed: Boolean(siteUrl && seoVisits7d > 0),
            delivered: Boolean(siteUrl && seoVisits7d > 0),
            attributed: hasAffiliateConv && seoVisits7d > 0,
            paid: hasBankCash && seoVisits7d > 0
          },
          { siteUrlConfigured: Boolean(siteUrl), indexNowConfigured: Boolean(indexNowKey), seoVisits7d }
        ),
        revenue: makeEntry(
          {
            configured: d1Healthy,
            authenticated: d1Healthy && (hasAffiliateConv || hasBankCash || hasDirectPaidOrder),
            ready: d1Healthy && (hasAffiliateConv || hasBankCash || hasDirectPaidOrder),
            executed: hasAffiliateConv || hasBankCash || hasDirectPaidOrder,
            delivered: hasBankCash || hasDirectPaidOrder,
            attributed: hasAffiliateConv,
            paid: hasBankCash
          },
          {
            verifiedHumanClicks24h,
            verifiedHumanClicks7d,
            affiliateConversions7d,
            affiliateConversionsStatus: affiliateConversions7d === null ? 'UNKNOWN' : 'KNOWN',
            directServiceOrders24h,
            directServiceOrders7d,
            grossOrderValueINR,
            approvedCommissionINR,
            payableCommissionINR,
            bankCashReceivedINR
          }
        ),
        amazonPaApi: {
          status: 'RETIRED',
          reason: 'CREATORS_API_GATED_10_SALES'
        }
      },
      realCommercialProof: {
        telegramDispatches24h,
        telegramDispatches7d,
        outboxSentCount24h,
        outboxSentCount7d,
        verifiedHumanClicks24h,
        verifiedHumanClicks7d,
        verifiedHumanOutboundClicks: verifiedHumanClicks7d,
        seoVisits7d,
        affiliateConversions7d,
        affiliateConversionsStatus: affiliateConversions7d === null ? 'UNKNOWN' : 'KNOWN',
        attributedConversions7d: affiliateConversions7d,
        directServiceOrders24h,
        directServiceOrders7d,
        paidOrders24h: directServiceOrders24h,
        paidOrders7d: directServiceOrders7d,
        paidOrdersCount: directServiceOrders7d,
        grossOrderValueINR,
        approvedCommissionINR,
        payableCommissionINR,
        bankCashReceivedINR,
        paidRevenueINR: bankCashReceivedINR ?? 0
      },
      autonomousModeGates: {
        affiliateDiscoveryAndTelegram: 'AUTONOMOUS',
        coldB2bOutreach: 'HUMAN_GATE_REQUIRED',
        paidAdSpend: 'DISABLED_ZERO_BUDGET',
        manualUpiVerification: 'HUMAN_GATE_REQUIRED'
      }
    };
    if (!process.env.VITEST && !options?.readOnlyProbe && !options?.lastDrainSummary) {
      this.passiveAuditCache = { report, expiresAt: Date.now() + 60_000 };
    }
    return report;
  }

  public async sendDailyOwnerAuditDigest(options?: { lastDrainSummary?: any; boundedCronMode?: boolean }): Promise<{
    sent: boolean;
    channel: 'BREVO_OWNER_EMAIL' | 'TELEGRAM_OWNER' | 'BREVO_AND_TELEGRAM_OWNER' | 'NONE';
    reason?: string;
  }> {
    const report = await this.runAudit({
      lastDrainSummary: options?.lastDrainSummary,
      boundedCronMode: options?.boundedCronMode
    });
    const summaryLines = [
      `Daily AROS Live System Audit (${report.generatedAt.slice(0, 10)})`,
      `• D1 Daily Reads: ${report.d1Budget.dailyRowsRead}/${report.d1Budget.dailyCap}`,
      `• Telegram: ${report.subsystems.telegram.stage} (${report.realCommercialProof.telegramDispatches24h} posts/24h, ${report.realCommercialProof.telegramDispatches7d} posts/7d)`,
      `• Human Clicks: ${report.realCommercialProof.verifiedHumanClicks24h}/24h, ${report.realCommercialProof.verifiedHumanClicks7d}/7d`,
      `• Paid Orders: ${report.realCommercialProof.paidOrders7d}/7d (₹${report.realCommercialProof.paidRevenueINR})`
    ];

    let tgSent = false;
    const ownerChatId = (process.env.TELEGRAM_OWNER_CHAT_ID || '').trim();
    const tg = TelegramBotAdapter.getInstance();
    if (ownerChatId && tg.getToken()) {
      const htmlText = [
        `📊 <b>Daily AROS Live System Audit</b>`,
        ...summaryLines.slice(1)
      ].join('\n');
      tgSent = await tg.sendOwnerAlert(htmlText);
    }

    let brevoSent = false;
    const brevoKey = (process.env.BREVO_API_KEY || process.env.BREVO_MCP_SERVER_API || '').trim();
    const ownerEmail = (process.env.OWNER_CONTACT_EMAIL || process.env.PUBLIC_CONTACT_EMAIL || '').trim();
    if (brevoKey && !isPlaceholderCredential(brevoKey) && ownerEmail && ownerEmail.includes('@')) {
      try {
        const { BrevoMcpClient } = await import('../integrations/brevo-mcp-client.js');
        const brevoRes = await BrevoMcpClient.getInstance().sendTransactionalEmail({
          to: [{ email: ownerEmail }],
          subject: `Daily AROS Live System Audit (${report.generatedAt.slice(0, 10)})`,
          textContent: summaryLines.join('\n'),
          htmlContent: `<pre>${summaryLines.join('\n')}</pre>`
        });
        brevoSent = Boolean(brevoRes.success);
      } catch {}
    }

    if (brevoSent && tgSent) {
      return { sent: true, channel: 'BREVO_AND_TELEGRAM_OWNER' };
    }
    if (brevoSent) {
      return { sent: true, channel: 'BREVO_OWNER_EMAIL' };
    }
    if (tgSent) {
      return { sent: true, channel: 'TELEGRAM_OWNER' };
    }
    return { sent: false, channel: 'NONE', reason: 'NO_CONFIGURED_OWNER_DIGEST_CHANNEL' };
  }
}
