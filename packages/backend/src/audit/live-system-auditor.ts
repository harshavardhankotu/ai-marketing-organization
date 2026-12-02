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
    telegramDispatches7d: number;
    outboxSentCount: number;
    verifiedHumanOutboundClicks: number;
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

    let telegramDispatches7d = 0;
    let outboxSentCount = 0;
    let verifiedHumanOutboundClicks = 0;
    let paidOrdersCount = 0;
    let paidRevenueINR = 0;

    try {
      const tgRow = await this.d1Repo.queryOne<{ cnt: number }>(
        'durable_events',
        `SELECT COUNT(*) as cnt FROM durable_events WHERE event_type = 'TELEGRAM_AUTOPILOT_DISPATCHED' AND created_at >= datetime('now', '-7 days')`,
        []
      );
      telegramDispatches7d = Number(tgRow?.cnt || 0);
    } catch {}

    try {
      const obRow = await this.d1Repo.queryOne<{ cnt: number }>(
        'durable_events',
        `SELECT COUNT(*) as cnt FROM durable_events WHERE event_type = 'MULTI_CHANNEL_OUTBOX_ITEM' AND json_extract(payload_json, '$.state') = 'SENT'`,
        []
      );
      outboxSentCount = Number(obRow?.cnt || 0);
    } catch {}

    try {
      const clkRow = await this.d1Repo.queryOne<{ cnt: number }>(
        'click_events',
        `SELECT COUNT(*) as cnt FROM click_events WHERE is_human = 1`,
        []
      );
      verifiedHumanOutboundClicks = Number(clkRow?.cnt || 0);
    } catch {}

    try {
      const ordRow = await this.d1Repo.queryOne<{ cnt: number; total_inr: number }>(
        'universal_orders',
        `SELECT COUNT(*) as cnt, COALESCE(SUM(amount_inr), 0) as total_inr FROM universal_orders WHERE status IN ('CAPTURED', 'DELIVERED', 'HUMAN_VERIFIED_PAYMENT')`,
        []
      );
      paidOrdersCount = Number(ordRow?.cnt || 0);
      paidRevenueINR = Number(ordRow?.total_inr || 0);
    } catch {}

    const drain = options?.lastDrainSummary || null;
    const cronExecuted = Boolean(drain && ((drain.completedWorkflowIds?.length || 0) > 0 || (drain.partialWorkflowIds?.length || 0) > 0));
    const tgDelivered = telegramDispatches7d > 0 || Boolean(drain?.telegramDispatched);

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
            authenticated: Boolean(process.env.CRON_PING_SECRET),
            ready: Boolean(process.env.CRON_PING_SECRET),
            executed: cronExecuted,
            delivered: Boolean(drain && !drain.budgetStopped),
            attributed: verifiedHumanOutboundClicks > 0,
            paid: paidOrdersCount > 0
          },
          { lastDrainSummary: drain }
        ),
        d1: makeEntry(
          {
            configured: true,
            authenticated: true,
            ready: !dailyUsage.dailyBudgetExceeded,
            executed: dailyUsage.dailyRowsRead > 0 || dailyUsage.dailyRowsWritten > 0,
            delivered: dailyUsage.dailyRowsWritten > 0,
            attributed: false,
            paid: false
          },
          dailyUsage
        ),
        gemini: makeEntry(
          {
            configured: geminiHealth.configuredKeysCount > 0,
            authenticated: geminiHealth.state === 'OK',
            ready: geminiHealth.state === 'OK' || geminiHealth.state === 'CONFIGURED',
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
            authenticated: cuelinksConfigured,
            ready: cuelinksConfigured,
            executed: Boolean(drain?.stageCheckpoints?.cuelinks && drain.stageCheckpoints.cuelinks !== 'PENDING'),
            delivered: Boolean(drain?.stageCheckpoints?.cuelinks === 'COMPLETED'),
            attributed: verifiedHumanOutboundClicks > 0,
            paid: paidOrdersCount > 0
          },
          { checkpointState: drain?.stageCheckpoints?.cuelinks || 'UNKNOWN' }
        ),
        telegram: makeEntry(
          {
            configured: tg.isEnabled(),
            authenticated: Boolean(tgStatus.connected && tgStatus.botUsername),
            ready: Boolean(tgStatus.connected && tgStatus.chatIdConfigured),
            executed: tgDelivered,
            delivered: tgDelivered,
            attributed: verifiedHumanOutboundClicks > 0,
            paid: false
          },
          { ...tgStatus, dispatches7d: telegramDispatches7d }
        ),
        facebook: makeEntry(
          {
            configured: fb.isConfigured(),
            authenticated: false,
            ready: fb.isConfigured(),
            executed: drain?.stageCheckpoints?.facebook === 'DISPATCHED',
            delivered: drain?.stageCheckpoints?.facebook === 'DISPATCHED',
            attributed: false,
            paid: false
          },
          { configured: fb.isConfigured(), pageIdConfigured: Boolean(fb.getPageId()) }
        ),
        instagram: makeEntry(
          {
            configured: igConfigured,
            authenticated: igConfigured,
            ready: igConfigured,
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
            authenticated: brevoConfigured,
            ready: brevoConfigured,
            executed: false,
            delivered: false,
            attributed: false,
            paid: false
          },
          { configured: brevoConfigured }
        ),
        websiteSeo: makeEntry(
          {
            configured: Boolean(siteUrl),
            authenticated: Boolean(siteUrl),
            ready: Boolean(siteUrl),
            executed: Boolean(siteUrl),
            delivered: Boolean(siteUrl),
            attributed: verifiedHumanOutboundClicks > 0,
            paid: paidOrdersCount > 0
          },
          { siteUrlConfigured: Boolean(siteUrl), indexNowConfigured: Boolean(indexNowKey) }
        ),
        revenue: makeEntry(
          {
            configured: true,
            authenticated: true,
            ready: true,
            executed: verifiedHumanOutboundClicks > 0,
            delivered: paidOrdersCount > 0,
            attributed: verifiedHumanOutboundClicks > 0,
            paid: paidOrdersCount > 0
          },
          { verifiedHumanOutboundClicks, paidOrdersCount, paidRevenueINR }
        ),
        amazonPaApi: {
          status: 'RETIRED',
          reason: 'CREATORS_API_GATED_10_SALES'
        }
      },
      realCommercialProof: {
        telegramDispatches7d,
        outboxSentCount,
        verifiedHumanOutboundClicks,
        paidOrdersCount,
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
    channel: 'TELEGRAM_OWNER' | 'NONE';
    reason?: string;
  }> {
    const ownerChatId = (process.env.TELEGRAM_OWNER_CHAT_ID || '').trim();
    const tg = TelegramBotAdapter.getInstance();
    if (!ownerChatId || !tg.getToken()) {
      return { sent: false, channel: 'NONE', reason: 'MISSING_TELEGRAM_OWNER_CHAT_ID_OR_TOKEN' };
    }
    const report = await this.runAudit({ lastDrainSummary: options?.lastDrainSummary });
    const summaryText = [
      `📊 <b>Daily AROS Live System Audit</b>`,
      `• D1 Daily Reads: ${report.d1Budget.dailyRowsRead}/${report.d1Budget.dailyCap}`,
      `• Telegram: ${report.subsystems.telegram.stage} (${report.realCommercialProof.telegramDispatches7d} posts/7d)`,
      `• Human Clicks: ${report.realCommercialProof.verifiedHumanOutboundClicks} | Paid Orders: ${report.realCommercialProof.paidOrdersCount} (₹${report.realCommercialProof.paidRevenueINR})`
    ].join('\n');
    const sent = await tg.sendOwnerAlert(summaryText);
    return { sent, channel: sent ? 'TELEGRAM_OWNER' : 'NONE', ...(sent ? {} : { reason: 'OWNER_ALERT_SEND_FAILED' }) };
  }
}
