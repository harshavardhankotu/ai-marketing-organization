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
    paidOrders24h: number;
    paidOrders7d: number;
    paidOrdersCount: number;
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
    lastDrainSummary?: any;
  }): Promise<LiveSystemAuditReport> {
    const d1Client = D1Client.getInstance();
    const dailyUsage = d1Client.getDailyBackgroundUsage();
    const geminiHealth = GeminiProvider.getHealthStatus();
    const cuelinksConfigured = CuelinksV3Client.getInstance().isConfigured();
    const tg = TelegramBotAdapter.getInstance();
    const tgStatus = await tg.getStatus();
    const fb = FacebookPageAdapter.getInstance();
    const ig = InstagramBusinessAdapter.getInstance();
    const igConfigured = await ig.hasConfiguredToken();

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
    let paidOrders24h = 0;
    let paidOrders7d = 0;
    let paidRevenueINR = 0;
    let brevoSent24h = 0;

    try {
      const tgRow = await this.d1Repo.queryOne<{ c24: number; c7: number }>(
        'durable_events',
        `SELECT
           COALESCE(SUM(CASE WHEN created_at >= datetime('now', '-1 day') THEN 1 ELSE 0 END), 0) as c24,
           COUNT(*) as c7
         FROM durable_events
         WHERE event_type = 'TELEGRAM_AUTOPILOT_DISPATCHED'
           AND created_at >= datetime('now', '-7 days')`,
        []
      );
      telegramDispatches24h = Number(tgRow?.c24 || 0);
      telegramDispatches7d = Number(tgRow?.c7 || 0);
    } catch {}

    try {
      const obRow = await this.d1Repo.queryOne<{ c24: number; c7: number }>(
        'durable_events',
        `SELECT
           COALESCE(SUM(CASE WHEN created_at >= datetime('now', '-1 day') THEN 1 ELSE 0 END), 0) as c24,
           COUNT(*) as c7
         FROM durable_events
         WHERE event_type = 'MULTI_CHANNEL_OUTBOX_ITEM'
           AND json_extract(payload_json, '$.state') = 'SENT'
           AND created_at >= datetime('now', '-7 days')`,
        []
      );
      outboxSentCount24h = Number(obRow?.c24 || 0);
      outboxSentCount7d = Number(obRow?.c7 || 0);
    } catch {}

    try {
      const clkRow = await this.d1Repo.queryOne<{ c24: number; c7: number }>(
        'click_events',
        `SELECT
           COALESCE(SUM(CASE WHEN created_at >= datetime('now', '-1 day') THEN 1 ELSE 0 END), 0) as c24,
           COUNT(*) as c7
         FROM click_events
         WHERE is_human = 1
           AND created_at >= datetime('now', '-7 days')`,
        []
      );
      verifiedHumanClicks24h = Number(clkRow?.c24 || 0);
      verifiedHumanClicks7d = Number(clkRow?.c7 || 0);
    } catch {}

    try {
      const ordRow = await this.d1Repo.queryOne<{ c24: number; c7: number; total_inr: number }>(
        'universal_orders',
        `SELECT
           COALESCE(SUM(CASE WHEN created_at >= datetime('now', '-1 day') THEN 1 ELSE 0 END), 0) as c24,
           COUNT(*) as c7,
           COALESCE(SUM(amount_inr), 0) as total_inr
         FROM universal_orders
         WHERE status IN ('CAPTURED', 'DELIVERED', 'HUMAN_VERIFIED_PAYMENT')
           AND created_at >= datetime('now', '-7 days')`,
        []
      );
      paidOrders24h = Number(ordRow?.c24 || 0);
      paidOrders7d = Number(ordRow?.c7 || 0);
      paidRevenueINR = Number(ordRow?.total_inr || 0);
    } catch {}

    try {
      const brRow = await this.d1Repo.queryOne<{ cnt: number }>(
        'durable_events',
        `SELECT COUNT(*) as cnt
         FROM durable_events
         WHERE event_type = 'MULTI_CHANNEL_OUTBOX_ITEM'
           AND json_extract(payload_json, '$.channel') = 'brevo'
           AND json_extract(payload_json, '$.state') = 'SENT'
           AND created_at >= datetime('now', '-1 day')`,
        []
      );
      brevoSent24h = Number(brRow?.cnt || 0);
    } catch {}

    let fbValidation: { authenticated: boolean; canPublish: boolean; reason?: string } | null = null;
    if (fb.isConfigured() && options?.readOnlyProbe) {
      try {
        fbValidation = await fb.validatePageTokenAndPermissions();
      } catch {
        fbValidation = { authenticated: false, canPublish: false, reason: 'PROBE_FAILED' };
      }
    }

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

    return {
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
            paid: paidOrders7d > 0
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
            attributed: verifiedHumanClicks7d > 0,
            paid: paidOrders7d > 0
          },
          { checkpointState: drain?.stageCheckpoints?.cuelinks || 'UNKNOWN' }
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
            authenticated: Boolean(drain?.stageCheckpoints?.instagram && drain.stageCheckpoints.instagram !== 'SKIPPED_DISABLED'),
            ready: igConfigured && drain?.stageCheckpoints?.instagram === 'COMPLETED',
            executed: drain?.stageCheckpoints?.instagram === 'COMPLETED',
            delivered: drain?.stageCheckpoints?.instagram === 'COMPLETED',
            attributed: false,
            paid: false
          },
          { configured: igConfigured }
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
            authenticated: Boolean(siteUrl && d1Healthy),
            ready: Boolean(siteUrl && d1Healthy),
            executed: Boolean(siteUrl && verifiedHumanClicks7d > 0),
            delivered: Boolean(siteUrl && verifiedHumanClicks7d > 0),
            attributed: verifiedHumanClicks7d > 0,
            paid: paidOrders7d > 0
          },
          { siteUrlConfigured: Boolean(siteUrl), indexNowConfigured: Boolean(indexNowKey) }
        ),
        revenue: makeEntry(
          {
            configured: d1Healthy,
            authenticated: d1Healthy && (verifiedHumanClicks7d > 0 || paidOrders7d > 0),
            ready: d1Healthy && verifiedHumanClicks7d > 0,
            executed: verifiedHumanClicks7d > 0,
            delivered: paidOrders7d > 0,
            attributed: verifiedHumanClicks7d > 0,
            paid: paidOrders7d > 0
          },
          {
            verifiedHumanClicks24h,
            verifiedHumanClicks7d,
            paidOrders24h,
            paidOrders7d,
            paidRevenueINR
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
        paidOrders24h,
        paidOrders7d,
        paidOrdersCount: paidOrders7d,
        paidRevenueINR
      },
      autonomousModeGates: {
        affiliateDiscoveryAndTelegram: 'AUTONOMOUS',
        coldB2bOutreach: 'HUMAN_GATE_REQUIRED',
        paidAdSpend: 'DISABLED_ZERO_BUDGET',
        manualUpiVerification: 'HUMAN_GATE_REQUIRED'
      }
    };
  }

  public async sendDailyOwnerAuditDigest(options?: { lastDrainSummary?: any }): Promise<{
    sent: boolean;
    channel: 'BREVO_OWNER_EMAIL' | 'TELEGRAM_OWNER' | 'BREVO_AND_TELEGRAM_OWNER' | 'NONE';
    reason?: string;
  }> {
    const report = await this.runAudit({ lastDrainSummary: options?.lastDrainSummary });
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
