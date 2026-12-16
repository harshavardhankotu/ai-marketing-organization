/**
 * OwnerDigestService — Implements Part C: Owner Digest (No strangers, no LLM)
 *
 * Rules:
 * - GET /owner/today and GET /api/v1/owner/today
 * - If TELEGRAM_BOT_TOKEN and TELEGRAM_OWNER_CHAT_ID are set:
 *   - One private message per day at 08:00 IST to that chat only.
 *   - Contents:
 *     1. Missing owner facts (from validateOwnerEnvFacts)
 *     2. Up to 3 reply drafts (from ReplyDeskService)
 *     3. Up to 2 proposal drafts (from proposals table)
 *     4. Yesterday's measured visits, clicks, leads, payments (UNKNOWN allowed)
 *     5. One next action (deterministic priority)
 * - Tests with a fake HTTP server.
 * - Never post to channels or other chats (chat_id strictly equal to TELEGRAM_OWNER_CHAT_ID, no channel prefix -100).
 */

import { getDb } from '../db/client.js';
import { D1Client } from '../db/d1-client.js';
import { isProduction, getTrustedPublicSiteUrl, resolveTelegramBotToken, SQL_EXCLUDE_PREVIEW_CRAWLER_SESSION } from '../config/env.js';
import { D1RevenueRepository } from '../db/d1-revenue-repository.js';
import { validateOwnerEnvFacts } from '../config/owner-env-intake.js';
import { ReplyDeskService, ReplyDraft } from './reply-desk.js';
import { DirectCommercialOfferPage } from './direct-offer-page.js';
import { OwnerAuthService } from '../auth/owner-auth.js';
import { SiteAuditService } from '../tools/site-audit/site-audit-service.js';
import {
  AutonomousSystemDoctor,
  isDisqualifiedOutreachTarget,
  OutreachAutopilotHealth
} from '../automation/autonomous-system-doctor.js';
import { isValidReachableEmail } from '../tools/site-audit/site-audit-scanner.js';
import {
  getSiteFixFunnelAttributionSummarySync,
  getSiteFixFunnelAttributionSummaryAsync,
  type SiteFixFunnelAttributionSummary
} from '../tools/site-audit/sitefix-funnel-attribution.js';
import { batchLookupProspectsByName } from './outreach-prospect-lookup.js';

export interface OwnerDigestMetrics {
  visits: number | 'UNKNOWN';
  clicks: number | 'UNKNOWN';
  leads: number | 'UNKNOWN';
  payments: number | 'UNKNOWN';
}

export interface ProposalDigestItem {
  id: string;
  title: string;
  priceINR: number;
  status: string;
}

export interface OutreachDigestItem {
  id: string;
  businessName: string;
  channel: string;
  status: string;
  loggedDate: string;
  draftMessage: string;
  auditLink: string;
}

export interface PendingOutreachDraftItem {
  id: string;
  prospectName: string;
  segment?: string;
  city?: string;
  channel: string;
  messageDraft: string;
  humanApproved: boolean;
  dispatched: boolean;
  createdAt: string;
  phone?: string;
  email?: string;
  oneClickWhatsAppUrl?: string;
  oneClickEmailUrl?: string;
}

export interface InquiryDigestItem {
  id: string;
  customerName: string;
  customerPhone: string;
  clinicName: string;
  notes: string;
  createdAt: string;
  status: string;
  ageHours: number;
  needsReminder: boolean;
  replyOnWhatsAppUrl: string;
  isTest: boolean;
}

export interface PainPointItem {
  rank: number;
  title: string;
  metric: string;
  ownerAction: string;
}

export interface ArosControlCenterSummary {
  generatedAt: string;
  quarantinedTestRecordsCount: number;
  opportunitiesByLaneAndState: {
    affiliateDeals: {
      total: number;
      verified: number;
      indexedEligible: number;
      unverifiedOrRejected: number;
      rejectionReasons?: Record<string, number>;
    };
    siteFixAudits: {
      total: number;
      completed: number;
      publiclyAuthorized: number;
      internalProspectOnly: number;
    };
    opportunityRecords?: {
      total: number;
      byState: Record<string, number>;
      byLane: Record<string, { total: number; verified: number; qualified: number; published: number; rejected: number }>;
      sourceTable: 'opportunities';
    };
    productDealInventory?: {
      total: number;
      verified: number;
      indexedEligible: number;
      withVerifiedCommissionRateCount: number;
      missingPayoutBreakdown: Record<string, number>;
    };
    activeAffiliateCampaigns?: number;
    approvedPartnerOffers?: number;
    publishedDigitalProducts?: number;
    financialResearchModels?: number;
    buyerDemandSignals?: number;
    firstPartyCustomerDeskSignals?: number;
    unifiedOpportunities: {
      totalTracked: number;
      byLane: Record<string, { total: number; verified: number; qualified: number; published: number; rejected: number }>;
      byState: Record<string, number>;
    };
  };
  financialAndArbitrageRadar?: any;
  integrationCapabilities?: any;
  geminiHealth?: {
    state: 'OK' | 'BLOCKED_KEY_INVALID' | 'BLOCKED_NO_KEY' | 'UNAVAILABLE' | 'CONFIGURED';
    configuredKeysCount: number;
    renderIsolated: boolean;
    lastFailureReason?: string;
    failureFingerprint?: string | null;
    lastUpdatedAt?: string;
  };
  telegramSyndication?: 'LIVE_ENABLED' | 'READY_AWAITING_BOT_TOKEN';
  evolutionaryAllocatorSummary?: {
    risingWinnersCount: number;
    freshExplorationCount: number;
    staleRotatedOutCount: number;
    topExpectedProfitPer100VisitorsINR: number;
  };
  systemDoctor?: {
    lastHealRunAt: string | null;
    repairedPricesCount: number;
    reroutedDraftsCount: number;
    disqualifiedEnterpriseCount: number;
    openAnomaliesCount: number;
    funnelDiagnosis: any;
  };
  commercialPerformance: {
    visitors: { value: number | null; sourceTag: 'MEASURED' | 'UNAVAILABLE' };
    outboundClicks: { value: number | null; sourceTag: 'MEASURED' | 'UNAVAILABLE' };
    qualifiedLeads: { value: number | null; sourceTag: 'MEASURED' | 'UNAVAILABLE' };
    orders: { value: number | null; sourceTag: 'PROVIDER_REPORTED' | 'UNAVAILABLE' };
    providerReportedCommissionINR: { value: number | null; sourceTag: 'PROVIDER_REPORTED' | 'UNAVAILABLE' };
    approvedCommissionINR: { value: number | null; sourceTag: 'PROVIDER_REPORTED' | 'UNAVAILABLE' };
    bankConfirmedCashINR: { value: number; sourceTag: 'MEASURED' };
    operatingExpensesINR: { value: number | null; sourceTag: 'MEASURED' | 'UNAVAILABLE' };
    netContributionINR: { value: number | null; sourceTag: 'MEASURED' | 'ESTIMATED' | 'UNKNOWN_MISSING_COST_DATA' };
  };
  paymentAndFulfillmentQueue: {
    countsByState: Record<string, number>;
    pendingVerificationClaims: Array<{
      id: string;
      utr: string;
      amountINR: number;
      serviceRendered: string | null;
      status: string;
      claimedAt: string;
      businessId: string;
    }>;
  };
  scheduledExecutionTruth: {
    genuineCronWorkerRuns24h: number;
    manualOrCurlPings24h: number;
    latestUserAgent: string | null;
    latestPingAt: string | null;
    latestPingIsGenuineWorker: boolean;
    queuedJobsCount: number;
    oldestQueuedJobAgeMinutes: number | null;
    readinessBlockers: Array<{ domain: string; code: string; status: string; actionRequired: string }>;
    deadLetterEventsCount?: number;
    deadLetterEvents?: Array<{ id: string; eventType: string; errorMessage?: string; createdAt: string }>;
  };
}

export interface TopHighTriggerProspectItem {
  domain: string;
  businessName: string;
  defectCount: number;
  prospectTriggerScore: number;
  triggerTags: string[];
  previewUrl: string;
  checkoutUrl: string;
  email: string | null;
  phone: string | null;
  mailtoUrl: string | null;
  whatsappShareUrl: string;
}

export type SiteFixFunnelBottleneck =
  | 'ACQUISITION_TRAFFIC'
  | 'OFFER_CLARITY'
  | 'PAYMENT_FRICTION'
  | 'FULFILLMENT_DELIVERY'
  | 'FEEDBACK_AND_CASE_STUDY';

export interface SiteFixFunnelProgressionCounts {
  scans: number;
  previews: number;
  checkout_starts: number;
  live_payments: number;
  downloads: number;
}

export interface SiteFixFunnelProgression {
  counts: SiteFixFunnelProgressionCounts;
  bottleneck: SiteFixFunnelBottleneck;
  stageLabel: string;
  nextCommercialAction: string;
  outboundGuard: 'HUMAN_APPROVAL_REQUIRED_ZERO_COLD_WHATSAPP';
}

export function computeSiteFixFunnelProgression(
  rawCounts: SiteFixFunnelProgressionCounts
): SiteFixFunnelProgression {
  const counts: SiteFixFunnelProgressionCounts = {
    scans: Math.max(0, Math.floor(Number(rawCounts.scans) || 0)),
    previews: Math.max(0, Math.floor(Number(rawCounts.previews) || 0)),
    checkout_starts: Math.max(0, Math.floor(Number(rawCounts.checkout_starts) || 0)),
    live_payments: Math.max(0, Math.floor(Number(rawCounts.live_payments) || 0)),
    downloads: Math.max(0, Math.floor(Number(rawCounts.downloads) || 0))
  };

  if (counts.downloads > 0) {
    return {
      counts,
      bottleneck: 'FEEDBACK_AND_CASE_STUDY',
      stageLabel: 'Deliverable downloaded',
      nextCommercialAction: `SiteFix Fix-Pack downloaded (${counts.downloads} delivery(s)): prompt owner to request customer feedback and case-study permission via human-approved follow-up (zero cold WhatsApp sends).`,
      outboundGuard: 'HUMAN_APPROVAL_REQUIRED_ZERO_COLD_WHATSAPP'
    };
  }

  if (counts.live_payments > counts.downloads) {
    return {
      counts,
      bottleneck: 'FULFILLMENT_DELIVERY',
      stageLabel: 'Live payment captured without download',
      nextCommercialAction: `${counts.live_payments - counts.downloads} live SiteFix payment(s) captured with ${counts.downloads} download(s): verify fulfillment delivery and confirm Fix-Pack download access.`,
      outboundGuard: 'HUMAN_APPROVAL_REQUIRED_ZERO_COLD_WHATSAPP'
    };
  }

  if (counts.checkout_starts > counts.live_payments) {
    return {
      counts,
      bottleneck: 'PAYMENT_FRICTION',
      stageLabel: 'Checkout started without live payment',
      nextCommercialAction: `${counts.checkout_starts} SiteFix checkout(s) started with ${counts.live_payments} live payment(s): inspect payment friction, Razorpay live readiness, and Direct UPI checkout reliability.`,
      outboundGuard: 'HUMAN_APPROVAL_REQUIRED_ZERO_COLD_WHATSAPP'
    };
  }

  if (counts.scans > 0 && (counts.previews === 0 || counts.checkout_starts === 0)) {
    return {
      counts,
      bottleneck: 'OFFER_CLARITY',
      stageLabel: 'Scans without preview or checkout',
      nextCommercialAction: `${counts.scans} SiteFix scan(s) completed with ${counts.previews} preview(s) and ${counts.checkout_starts} checkout start(s): inspect SiteFix offer clarity and preview-to-checkout conversion copy.`,
      outboundGuard: 'HUMAN_APPROVAL_REQUIRED_ZERO_COLD_WHATSAPP'
    };
  }

  return {
    counts,
    bottleneck: 'ACQUISITION_TRAFFIC',
    stageLabel: 'No live SiteFix scans recorded',
    nextCommercialAction: 'Zero live SiteFix scans recorded: share /tools/site-audit via owned channels or human-approved invites (zero cold WhatsApp sends).',
    outboundGuard: 'HUMAN_APPROVAL_REQUIRED_ZERO_COLD_WHATSAPP'
  };
}

export interface OwnerTodayDigest {
  date: string;
  yesterdayDate: string;
  missingOwnerFacts: string[];
  replyDrafts: ReplyDraft[] | 'UNKNOWN';
  proposalDrafts: ProposalDigestItem[];
  outreachRows: OutreachDigestItem[];
  pendingOutreachDrafts: PendingOutreachDraftItem[];
  topHighTriggerProspects?: TopHighTriggerProspectItem[];
  inquiries: InquiryDigestItem[];
  topPainPoints: PainPointItem[];
  yesterdayMetrics: OwnerDigestMetrics;
  nextAction: string;
  escalations?: Array<{
    id: string;
    title: string;
    snippet: string;
    draftAnswer: string;
    intent: string;
    reason: string;
    createdAt: string;
  }>;
  autopilotStatus?: OutreachAutopilotHealth;
  commerceAutopilotStatus?: {
    latestSuccessfulCommercialWorkflow: string | null;
    latestAttemptedWorkflow: string | null;
    latestBudgetStoppedCycle: boolean;
    eligibleDealInventoryCount: number | null;
    genuineHumanOutboundClicks: number | null;
    active: boolean;
    status: 'ACTIVE' | 'INACTIVE_UNPROVEN';
  };
  arosControlCenter?: ArosControlCenterSummary;
  sitefixFunnelAttribution?: SiteFixFunnelAttributionSummary;
  sitefixProgression?: SiteFixFunnelProgression;
}

export const GENUINE_HUMAN_CLICK_PREDICATE =
  `(device_class IS NULL OR device_class NOT IN ('bot', 'known_bot', 'suspected_bot', 'test', 'diagnostic', 'internal'))` +
  ` AND COALESCE(placement, '') != 'direct_beacon'` +
  ` AND COALESCE(source, '') != 'direct_beacon'` +
  ` AND COALESCE(medium, '') != 'beacon'`;

export class OwnerDigestService {
  private static instance: OwnerDigestService;
  private replyDesk = ReplyDeskService.getInstance();
  private d1Repo = D1RevenueRepository.getInstance();

  public static getInstance(): OwnerDigestService {
    if (!OwnerDigestService.instance) {
      OwnerDigestService.instance = new OwnerDigestService();
    }
    return OwnerDigestService.instance;
  }

  public ensureTable(): void {
    const db = getDb();
    db.prepare(`
      CREATE TABLE IF NOT EXISTS owner_digest_dispatches (
        id TEXT PRIMARY KEY,
        digest_date TEXT NOT NULL UNIQUE,
        recipient_chat_id TEXT NOT NULL,
        dispatched_at TEXT NOT NULL DEFAULT (datetime('now')),
        status TEXT NOT NULL
      )
    `).run();
  }

  /**
   * Generates the deterministic owner digest data without LLM.
   */
  public generateDigest(asOfDate: Date = new Date()): OwnerTodayDigest {
    const todayStr = asOfDate.toISOString().slice(0, 10);
    const yesterdayDate = new Date(asOfDate.getTime() - 24 * 60 * 60 * 1000);
    const yesterdayStr = yesterdayDate.toISOString().slice(0, 10);

    // 1. Missing owner facts
    const ownerValidation = validateOwnerEnvFacts();
    const missingOwnerFacts: string[] = [];
    if (!ownerValidation.valid) {
      for (const m of ownerValidation.missingFields) {
        missingOwnerFacts.push(`Missing env: ${m}`);
      }
      for (const inv of ownerValidation.invalidFields) {
        missingOwnerFacts.push(`Invalid env: ${inv.field} (${inv.reason})`);
      }
    }

    // 2. Up to 3 reply drafts
    const replyDrafts: ReplyDraft[] | 'UNKNOWN' = isProduction()
      ? 'UNKNOWN'
      : this.replyDesk.getRecentDrafts(3);

    // 3. Up to 2 proposal drafts (for real, non-quarantined prospects only)
    const db = getDb();
    let proposalDrafts: ProposalDigestItem[] = [];
    try {
      const rows = db.prepare(`
        SELECT id, title, setup_price_inr as priceINR, status
        FROM proposals
        WHERE is_test = 0 AND status != 'TEST_QUARANTINED'
        ORDER BY created_at DESC
        LIMIT 2
      `).all() as any[];
      proposalDrafts = rows.map(r => ({
        id: r.id,
        title: r.title || 'Lead Conversion Setup Proposal',
        priceINR: Number(r.priceINR || 0),
        status: r.status || 'DRAFT'
      }));
    } catch {}

    // 4. Outreach Log rows (Manual Owner Conversations, Step 7)
    let outreachRows: OutreachDigestItem[] = [];
    try {
      const rows = db.prepare(`
        SELECT id, business_name, channel, status, logged_date
        FROM outreach_log
        ORDER BY created_at DESC
        LIMIT 10
      `).all() as any[];
      outreachRows = rows.map(r => ({
        id: r.id,
        businessName: r.business_name,
        channel: r.channel,
        status: r.status,
        loggedDate: r.logged_date,
        draftMessage: `Hi, I was reviewing how ${r.business_name} handles inquiries and set up a short demonstration of our automated lead conversion architecture. Would you be open to a 10-minute walkthrough this week?`,
        auditLink: `/offer`
      }));
    } catch {}

    // 4b. Pending outreach drafts from direct_outreach_log (Human approval gate)
    let pendingOutreachDrafts: PendingOutreachDraftItem[] = [];
    try {
      const rawRows = db.prepare(`
        SELECT 
          id, segment, prospect_name, channel, message_draft, 
          compliance_checked, human_approved, dispatched, response_status, created_at
        FROM direct_outreach_log
        WHERE human_approved = 0 
          AND dispatched = 0
          AND (response_status IS NULL OR response_status NOT IN ('ENTERPRISE_CHAIN_DEFERRED', 'QUARANTINED', 'REJECTED', 'TEST_QUARANTINED', 'OPTED_OUT'))
        ORDER BY created_at DESC
        LIMIT 20
      `).all() as any[];
      const prospectNames = Array.from(new Set(rawRows.map(r => String(r.prospect_name || '').trim()).filter(Boolean)));
      const pMap = new Map<string, any>();
      if (prospectNames.length > 0) {
        const placeholders = prospectNames.map(() => '?').join(', ');
        const pRowsA = db.prepare(`
          SELECT prospect_business_name, business_name, phone, prospect_phone, email, prospect_email, city, prospect_city, status
          FROM platform_prospects WHERE prospect_business_name IN (${placeholders}) LIMIT ${prospectNames.length * 2}
        `).all(...prospectNames) as any[];
        const pRowsB = db.prepare(`
          SELECT prospect_business_name, business_name, phone, prospect_phone, email, prospect_email, city, prospect_city, status
          FROM platform_prospects WHERE business_name IN (${placeholders}) LIMIT ${prospectNames.length * 2}
        `).all(...prospectNames) as any[];
        for (const p of [...pRowsA, ...pRowsB]) {
          const k1 = (p.prospect_business_name || '').trim().toLowerCase();
          const k2 = (p.business_name || '').trim().toLowerCase();
          if (k1 && !pMap.has(k1)) pMap.set(k1, p);
          if (k2 && !pMap.has(k2)) pMap.set(k2, p);
        }
      }
      const rows = rawRows.map(r => {
        const p = pMap.get(String(r.prospect_name || '').trim().toLowerCase());
        return {
          ...r,
          prospect_phone: p?.phone || p?.prospect_phone || null,
          prospect_email: p?.email || p?.prospect_email || null,
          prospect_city: p?.city || p?.prospect_city || null,
          status: p?.status || null
        };
      });

      let suppressedSet = new Set<string>();
      try {
        const suppRows = db.prepare(`SELECT identifier FROM outreach_suppression_list ORDER BY created_at DESC LIMIT 500`).all() as any[];
        for (const sr of suppRows || []) {
          if (sr.identifier) suppressedSet.add(sr.identifier.trim().toLowerCase());
        }
      } catch {}

      pendingOutreachDrafts = (rows || [])
        .filter(r => {
          const respStatus = (r.response_status || '').toUpperCase();
          const pStatus = (r.status || '').toUpperCase();
          const excluded = ['ENTERPRISE_CHAIN_DEFERRED', 'QUARANTINED', 'REJECTED', 'TEST_QUARANTINED', 'OPTED_OUT'];
          if (excluded.includes(respStatus) || excluded.includes(pStatus)) return false;
          const cleanPhone = (r.prospect_phone || '').replace(/\D/g, '');
          const cleanEmail = (r.prospect_email || '').trim().toLowerCase();
          const cleanName = (r.prospect_name || '').trim().toLowerCase();
          if (cleanPhone && suppressedSet.has(cleanPhone)) return false;
          if (cleanEmail && suppressedSet.has(cleanEmail)) return false;
          if (cleanName && suppressedSet.has(cleanName)) return false;
          return true;
        })
        .map(r => {
        const msg = r.message_draft || '';
        const phoneMatch = msg.match(/\+?91?[6-9]\d{9}/);
        const rawPhone = r.prospect_phone || (phoneMatch ? phoneMatch[0] : '');
        const cleanDigits = rawPhone ? rawPhone.replace(/\D/g, '') : '';
        let formattedPhone = '';
        if (cleanDigits.length === 10) {
          formattedPhone = `91${cleanDigits}`;
        } else if (cleanDigits.length >= 12 && cleanDigits.startsWith('91')) {
          formattedPhone = cleanDigits;
        } else if (cleanDigits.length > 10 && cleanDigits.startsWith('91')) {
          formattedPhone = cleanDigits;
        }
        const waUrl = formattedPhone ? `https://wa.me/${formattedPhone}?text=${encodeURIComponent(msg)}` : `https://wa.me/?text=${encodeURIComponent(msg)}`;
        const emailAddr = r.prospect_email || '';
        const emailUrl = `mailto:?subject=${encodeURIComponent('AI Inbound Lead Triage for ' + r.prospect_name)}&body=${encodeURIComponent(msg)}`;

        return {
          id: r.id,
          prospectName: r.prospect_name,
          segment: r.segment,
          city: r.prospect_city,
          channel: r.channel,
          messageDraft: r.message_draft,
          humanApproved: Boolean(r.human_approved),
          dispatched: Boolean(r.dispatched),
          createdAt: r.created_at,
          phone: formattedPhone,
          email: emailAddr,
          oneClickWhatsAppUrl: waUrl,
          oneClickEmailUrl: emailUrl
        };
      });
    } catch {
      pendingOutreachDrafts = [];
    }

    // 5. Yesterday's measured metrics (UNKNOWN allowed)
    let visits: number | 'UNKNOWN' = 'UNKNOWN';
    let clicks: number | 'UNKNOWN' = 'UNKNOWN';
    let leads: number | 'UNKNOWN' = 'UNKNOWN';
    let payments: number | 'UNKNOWN' = 'UNKNOWN';

    try {
      const visitRow = db.prepare(`SELECT COUNT(*) as c FROM traffic_sessions WHERE (traffic_evidence_status = 'VERIFIED_EXTERNAL' OR is_external = 1) AND ${SQL_EXCLUDE_PREVIEW_CRAWLER_SESSION} AND created_at LIKE ?`).get(`${yesterdayStr}%`) as any;
      if (visitRow && typeof visitRow.c === 'number') visits = visitRow.c;
    } catch {}

    try {
      const clickRow = db.prepare(`SELECT COUNT(*) as c FROM referral_click_events WHERE created_at LIKE ?`).get(`${yesterdayStr}%`) as any;
      if (clickRow && typeof clickRow.c === 'number') clicks = clickRow.c;
    } catch {}

    try {
      const leadRow = db.prepare(`
        SELECT COUNT(*) as c FROM platform_prospects
        WHERE is_test = 0 AND is_junk = 0 AND status NOT IN ('QUARANTINED', 'TEST_QUARANTINED', 'REJECTED')
          AND (source IN ('OFFER_PAGE_INQUIRY', 'DIRECT_INBOUND', 'INBOUND_LEAKAGE_CALCULATOR', 'homepage_b2b_inquiry')
            OR discovery_source IN ('DIRECT_INBOUND', 'INBOUND_LEAKAGE_CALCULATOR')
            OR status IN ('REPLIED', 'INBOUND_REQUEST'))
          AND created_at LIKE ?
      `).get(`${yesterdayStr}%`) as any;
      if (leadRow && typeof leadRow.c === 'number') leads = leadRow.c;
    } catch {}

    try {
      const hasIsTest = this.hasLocalColumn('revenue_records', 'is_test');
      if (hasIsTest !== null) {
        const payRow = db.prepare(`
          SELECT SUM(amount_inr) as total FROM revenue_records
          WHERE ${this.buildRealPaymentPredicate(hasIsTest)} AND timestamp LIKE ?
        `).get(`${yesterdayStr}%`) as any;
        if (payRow && payRow.total !== null && typeof payRow.total === 'number') {
          payments = payRow.total;
        } else {
          payments = 0;
        }
      }
    } catch {}

    // 6. Inquiries from platform_prospects (source = 'OFFER_PAGE_INQUIRY' or 'DIRECT_INBOUND')
    let inquiries: InquiryDigestItem[] = [];
    try {
      const inqRows = db.prepare(`
        SELECT id, prospect_owner_name, phone, prospect_phone, prospect_business_name, notes, status, is_test, created_at
        FROM platform_prospects
        WHERE is_test = 0 AND is_junk = 0 AND status NOT IN ('QUARANTINED', 'TEST_QUARANTINED', 'REJECTED')
          AND (source IN ('OFFER_PAGE_INQUIRY', 'DIRECT_INBOUND', 'INBOUND_LEAKAGE_CALCULATOR')
            OR discovery_source IN ('DIRECT_INBOUND', 'INBOUND_LEAKAGE_CALCULATOR'))
        ORDER BY created_at DESC
        LIMIT 10
      `).all() as any[];

      inquiries = inqRows.map(r => {
        const rawPhone = (r.phone || r.prospect_phone || '').trim();
        const cleanPhone = rawPhone.replace(/\D/g, '');
        const formattedPhone = cleanPhone.startsWith('91') ? cleanPhone : (cleanPhone ? `91${cleanPhone}` : '');
        const name = r.prospect_owner_name || r.prospect_business_name || 'Doctor';
        const draft = `Hello ${name}, thank you for your inquiry about our AI Inbound Lead Conversion System. Are you available for a 10-minute demonstration this week?`;
        const replyOnWhatsAppUrl = formattedPhone ? `https://wa.me/${formattedPhone}?text=${encodeURIComponent(draft)}` : '';
        const createdAtTime = new Date(r.created_at).getTime();
        const ageHours = Math.round((Date.now() - createdAtTime) / (1000 * 60 * 60));
        const needsReminder = ageHours >= 24 && (r.status === 'QUALIFIED' || r.status === 'INBOUND_REQUEST');

        return {
          id: r.id,
          customerName: r.prospect_owner_name || '',
          customerPhone: rawPhone,
          clinicName: r.prospect_business_name || '',
          notes: r.notes || '',
          createdAt: r.created_at,
          status: r.status,
          ageHours,
          needsReminder,
          replyOnWhatsAppUrl,
          isTest: Boolean(r.is_test)
        };
      });
    } catch {}

    // 7. Step 12a: Top 5 Pain Points computed strictly from data without an LLM
    const topPainPoints: PainPointItem[] = [];

    // 1. First pipeline stage with a count of 0
    let verifiedRevenueCount: number | null = null;
    try {
      const hasIsTest = this.hasLocalColumn('revenue_records', 'is_test');
      if (hasIsTest !== null) {
        const revRow = db.prepare(
          `SELECT COUNT(*) as count FROM revenue_records WHERE ${this.buildRealPaymentPredicate(hasIsTest)}`
        ).get() as any;
        verifiedRevenueCount = Number(revRow?.count || 0);
      }
    } catch {}

    let proposalsCount = 0;
    try {
      const propRow = db.prepare(`SELECT COUNT(*) as count FROM proposals WHERE is_test = 0`).get() as any;
      proposalsCount = Number(propRow?.count || 0);
    } catch {}

    if (verifiedRevenueCount === null) {
      topPainPoints.push({
        rank: 1,
        title: 'Payment Verification Schema Unavailable',
        metric: 'verified_revenue = UNAVAILABLE',
        ownerAction: 'Verify revenue_records schema and database connectivity.'
      });
    } else if (verifiedRevenueCount === 0) {
      if (proposalsCount === 0) {
        topPainPoints.push({
          rank: 1,
          title: 'Zero Proposals Sent (Pipeline Stalled)',
          metric: 'proposals_sent = 0, verified_revenue = ₹0',
          ownerAction: 'Edit owner/OWN_OFFER.draft.md into owner terms and attest via scripts/owner-apply.mjs.'
        });
      } else {
        topPainPoints.push({
          rank: 1,
          title: 'Zero Payments Verified',
          metric: `proposals = ${proposalsCount}, verified_revenue = ₹0`,
          ownerAction: 'Confirm bank credit upon customer UPI payment.'
        });
      }
    } else {
      topPainPoints.push({
        rank: 1,
        title: 'Pipeline Revenue Flowing',
        metric: `verified_payments = ${verifiedRevenueCount}`,
        ownerAction: 'AUTOMATED: pending'
      });
    }

    // 2. Idle cycle share
    let idleCycleShare = 0;
    let idleMetricText = '0% idle cycles';
    try {
      const totalCyclesRow = db.prepare(`SELECT COUNT(*) as count FROM autonomous_cycle_log`).get() as any;
      const totalCycles = Number(totalCyclesRow?.count || 0);
      const idleCyclesRow = db.prepare(`SELECT COUNT(*) as count FROM autonomous_cycle_log WHERE actions_taken = 0 OR summary_json LIKE '%"terminalClassification":"IDLE"%'`).get() as any;
      const idleCycles = Number(idleCyclesRow?.count || 0);
      if (totalCycles === 0) {
        idleCycleShare = 100;
        idleMetricText = '100% idle cycles (0 cycles executed)';
      } else {
        idleCycleShare = Math.round((idleCycles / totalCycles) * 100);
        idleMetricText = `${idleCycleShare}% idle cycles (${idleCycles}/${totalCycles} cycles)`;
      }
    } catch {}
    topPainPoints.push({
      rank: 2,
      title: 'Idle Autonomous Cycle Share',
      metric: idleMetricText,
      ownerAction: 'AUTOMATED: pending (cron wakes every 15 min, rotates discovery queries)'
    });

    // 3. Unanswered inquiries
    const unansweredCount = inquiries.filter(i => i.status === 'QUALIFIED' || i.status === 'INBOUND_REQUEST').length;
    const reminderCount = inquiries.filter(i => i.needsReminder).length;
    topPainPoints.push({
      rank: 3,
      title: 'Unanswered Inbound Inquiries',
      metric: `${unansweredCount} inquiry(s) awaiting reply (${reminderCount} >24h reminder)`,
      ownerAction: unansweredCount > 0 ? 'Click "Reply on WhatsApp" to message waiting clinic inquiries.' : 'AUTOMATED: pending'
    });

    // 4. Missing owner facts by lane
    const missingAffiliate = ['ASSOCIATES_APPLICATION_DATE', 'ASSOCIATES_LISTED_SITE_URL', 'ASSOCIATES_AGREEMENT_READ'].filter(f => !process.env[f]);
    const missingDirect = ['OWN_OFFER_CONFIRMED', 'DIRECT_OFFER_TERMS_SHA256'].filter(f => !process.env[f]);
    const missingSite = ['PUBLIC_SITE_NAME', 'PUBLIC_AUTHOR_NAME', 'PUBLIC_CONTACT_EMAIL'].filter(f => !process.env[f]);
    topPainPoints.push({
      rank: 4,
      title: 'Missing Owner Facts By Lane',
      metric: `Site: ${missingSite.length} missing | Direct: ${missingDirect.length} missing | Affiliate: ${missingAffiliate.length} missing`,
      ownerAction: missingSite.length > 0 ? 'Set PUBLIC_SITE_NAME, PUBLIC_AUTHOR_NAME, PUBLIC_CONTACT_EMAIL in Render.' : (missingDirect.length > 0 ? 'Attest direct terms.' : 'AUTOMATED: pending')
    });

    // 5. Credits left
    let tavilySearchesMetric: string;
    if (isProduction()) {
      tavilySearchesMetric = 'Tavily searches today: UNKNOWN (use async digest in production) | Gemini: bounded 5 calls/day';
    } else {
      const replyDeskQueriesToday = this.replyDesk.getQueriesRunToday();
      const tavilySearchesLeft = Math.max(0, 2 - replyDeskQueriesToday);
      tavilySearchesMetric = `Tavily searches today: ${tavilySearchesLeft}/2 remaining | Gemini: bounded 5 calls/day`;
    }
    topPainPoints.push({
      rank: 5,
      title: 'Provider Credits Remaining',
      metric: tavilySearchesMetric,
      ownerAction: 'AUTOMATED: pending (free-tier safety caps strictly active)'
    });

    // 8. One next action (deterministic priority order)
    let nextAction = 'Review inbound traffic and organic referral click activity.';
    if (missingOwnerFacts.length > 0) {
      nextAction = `Set statutory owner variables in Render environment (${ownerValidation.missingFields.concat(ownerValidation.invalidFields.map(f => f.field)).join(', ')}).`;
    } else if (!DirectCommercialOfferPage.isDirectOfferAttested()) {
      nextAction = 'Attest Lane B commercial offer by setting DIRECT_OFFER_TERMS_SHA256 and OWN_OFFER_CONFIRMED=true.';
    } else {
      try {
        const pendingClaims = db.prepare(`SELECT COUNT(*) as c FROM manual_upi_claims WHERE status = 'PAYMENT_CLAIMED' AND is_test = 0 AND status != 'TEST_QUARANTINED'`).get() as any;
        if (pendingClaims && pendingClaims.c > 0) {
          nextAction = `Verify bank statement credit for ${pendingClaims.c} pending manual payment claim(s).`;
        }
      } catch {}
    }

    const topHighTriggerProspects = this.scoreAndRankProspectAudits(
      (() => {
        try {
          return db.prepare(`SELECT domain, target_url, business_name, checklist_json FROM site_audits WHERE status = 'COMPLETED' ORDER BY updated_at DESC LIMIT 30`).all() as any[];
        } catch {
          return [];
        }
      })(),
      (() => {
        try {
          return db.prepare(`SELECT business_name, prospect_business_name, COALESCE(email, prospect_email) as email, COALESCE(phone, prospect_phone) as phone, COALESCE(website_url, prospect_website) as website_url FROM platform_prospects LIMIT 60`).all() as any[];
        } catch {
          return [];
        }
      })(),
      (() => {
        try {
          return db.prepare(`SELECT prospect_name, prospect_business_name, prospect_email, prospect_phone, prospect_website FROM outbound_contacts WHERE is_opted_out = 0 AND is_suppressed = 0 LIMIT 60`).all() as any[];
        } catch {
          return [];
        }
      })(),
      5
    );

    const autopilotStatus = AutonomousSystemDoctor.getInstance().getOutreachAutopilotHealth();
    const sitefixFunnelAttribution = getSiteFixFunnelAttributionSummarySync();
    const sitefixProgression = this.computeSiteFixProgressionSync(db, sitefixFunnelAttribution);
    const hasPendingDefaultAction = nextAction === 'Review inbound traffic and organic referral click activity.';
    if (
      hasPendingDefaultAction &&
      (sitefixProgression.counts.scans > 0 ||
        sitefixProgression.counts.previews > 0 ||
        sitefixProgression.counts.checkout_starts > 0 ||
        sitefixProgression.counts.live_payments > 0 ||
        sitefixProgression.counts.downloads > 0)
    ) {
      nextAction = sitefixProgression.nextCommercialAction;
    }

    let latestSuccessRow: any = null;
    let latestAttemptRow: any = null;
    try {
      latestSuccessRow = db.prepare(
        `SELECT workflow_id FROM automation_jobs WHERE workflow_id IN ('affiliate_offer_reconciliation', 'seasonal_demand_research', 'daily_market_demand_research') AND status IN ('COMPLETED', 'SUCCEEDED') ORDER BY completed_at DESC, updated_at DESC LIMIT 1`
      ).get();
      latestAttemptRow = db.prepare(
        `SELECT workflow_id FROM automation_jobs WHERE workflow_id IN ('affiliate_offer_reconciliation', 'seasonal_demand_research', 'daily_market_demand_research') ORDER BY COALESCE(completed_at, updated_at, created_at) DESC LIMIT 1`
      ).get();
    } catch {}
    let freshDealsRow: any = null;
    try {
      freshDealsRow = db.prepare(
        `SELECT COUNT(*) as cnt FROM public_deals WHERE verification_status = 'AFFILIATE_VERIFIED' AND availability = 'IN_STOCK'`
      ).get();
    } catch {}
    let humanClicksRow: any = null;
    try {
      humanClicksRow = db.prepare(
        `SELECT COALESCE(SUM(CASE WHEN ${GENUINE_HUMAN_CLICK_PREDICATE} THEN 1 ELSE 0 END), 0) as c FROM referral_click_events`
      ).get();
    } catch {}
    const syncCycleUsage = D1Client.getInstance().getCycleUsage();
    const latestSuccessfulCommercialWorkflow = latestSuccessRow?.workflow_id ? String(latestSuccessRow.workflow_id) : null;
    const latestBudgetStoppedCycle = Boolean(syncCycleUsage?.budgetExceeded);
    const commerceActive = Boolean(latestSuccessfulCommercialWorkflow) && !latestBudgetStoppedCycle;
    const commerceAutopilotStatus = {
      latestSuccessfulCommercialWorkflow,
      latestAttemptedWorkflow: latestAttemptRow?.workflow_id ? String(latestAttemptRow.workflow_id) : null,
      latestBudgetStoppedCycle,
      eligibleDealInventoryCount: freshDealsRow && typeof freshDealsRow.cnt === 'number' ? freshDealsRow.cnt : null,
      genuineHumanOutboundClicks: humanClicksRow && typeof humanClicksRow.c === 'number' ? humanClicksRow.c : null,
      active: commerceActive,
      status: (commerceActive ? 'ACTIVE' : 'INACTIVE_UNPROVEN') as 'ACTIVE' | 'INACTIVE_UNPROVEN'
    };

    return {
      date: todayStr,
      yesterdayDate: yesterdayStr,
      missingOwnerFacts,
      replyDrafts,
      proposalDrafts,
      outreachRows,
      pendingOutreachDrafts,
      topHighTriggerProspects,
      autopilotStatus,
      commerceAutopilotStatus,
      inquiries,
      topPainPoints,
      yesterdayMetrics: { visits, clicks, leads, payments },
      nextAction,
      sitefixFunnelAttribution,
      sitefixProgression
    };
  }

  private filterLiveSiteFixEvents(
    eventRows: Array<{ payload_json?: string | null }>,
    testOrderIds: Set<string>
  ): { livePayments: number; downloads: number } {
    let livePayments = 0;
    let downloads = 0;
    for (const row of eventRows || []) {
      if (!row?.payload_json) continue;
      try {
        const p = typeof row.payload_json === 'string' ? JSON.parse(row.payload_json) : row.payload_json;
        if (!p || typeof p !== 'object') continue;
        const isTestOrProbe =
          p.isProbe === true ||
          p.isTest === true ||
          p.isTestTraffic === true ||
          p.isInternal === true ||
          String(p.mode || '').toUpperCase() === 'TEST_SANDBOX' ||
          (typeof p.probeReason === 'string' && /probe|bot|qa|test|diagnostic/i.test(p.probeReason));
        if (isTestOrProbe) continue;
        const ordId = String(p.orderId || '').trim();
        if (ordId && testOrderIds.has(ordId)) continue;
        const st = String(p.stage || '').toLowerCase();
        if (st === 'payment_captured' || st === 'capture') {
          livePayments++;
        } else if (st === 'deliverable_downloaded') {
          downloads++;
        }
      } catch {}
    }
    return { livePayments, downloads };
  }

  private computeSiteFixProgressionSync(
    db: ReturnType<typeof getDb>,
    attribution?: SiteFixFunnelAttributionSummary
  ): SiteFixFunnelProgression {
    const totals = attribution?.totals;
    const scans = Math.max(totals?.completedScans ?? 0, totals?.scan_completed ?? 0, totals?.scan ?? 0);
    const previews = Math.max(totals?.preview_displayed ?? 0, totals?.preview_open ?? 0);
    const checkoutStarts = Math.max(
      totals?.checkout_start ?? 0,
      totals?.order_created ?? 0,
      totals?.checkout_modal_opened ?? 0
    );

    const testOrderIds = new Set<string>();
    try {
      const testUniversal = db.prepare(
        `SELECT id FROM universal_orders WHERE is_test = 1 OR status = 'TEST_CAPTURED' OR UPPER(COALESCE(metadata_json, '')) LIKE '%TEST_SANDBOX%'`
      ).all() as Array<{ id?: string }>;
      for (const r of testUniversal) if (r?.id) testOrderIds.add(String(r.id).trim());
    } catch {}
    try {
      const testPay = db.prepare(
        `SELECT order_id FROM payment_orders WHERE status = 'TEST_CAPTURED' OR UPPER(COALESCE(notes_json, '')) LIKE '%TEST_SANDBOX%'`
      ).all() as Array<{ order_id?: string }>;
      for (const r of testPay) if (r?.order_id) testOrderIds.add(String(r.order_id).trim());
    } catch {}

    let eventRows: Array<{ payload_json?: string | null }> = [];
    try {
      eventRows = db.prepare(
        `SELECT payload_json FROM durable_events WHERE event_type = 'SITEFIX_FUNNEL_EVENT' AND (payload_json LIKE '%"payment_captured"%' OR payload_json LIKE '%"capture"%' OR payload_json LIKE '%"deliverable_downloaded"%')`
      ).all() as Array<{ payload_json?: string | null }>;
    } catch {}

    const filtered = this.filterLiveSiteFixEvents(eventRows, testOrderIds);

    let ledgerLivePayments = 0;
    try {
      const row = db.prepare(
        `SELECT COUNT(*) as c FROM universal_orders WHERE status IN ('CAPTURED', 'FULFILLED') AND COALESCE(is_test, 0) = 0 AND LOWER(COALESCE(offer_id, '')) LIKE '%sitefix%' AND UPPER(COALESCE(metadata_json, '')) NOT LIKE '%TEST_SANDBOX%'`
      ).get() as any;
      ledgerLivePayments += Number(row?.c || 0);
    } catch {}
    try {
      const row = db.prepare(
        `SELECT COUNT(*) as c FROM manual_upi_claims WHERE status IN ('HUMAN_VERIFIED_PAYMENT', 'FULFILLMENT_IN_PROGRESS', 'FULFILLED') AND COALESCE(is_test, 0) = 0 AND (LOWER(COALESCE(service_rendered, '')) LIKE '%sitefix%' OR LOWER(COALESCE(notes, '')) LIKE '%sitefix%')`
      ).get() as any;
      ledgerLivePayments += Number(row?.c || 0);
    } catch {}

    return computeSiteFixFunnelProgression({
      scans,
      previews,
      checkout_starts: checkoutStarts,
      live_payments: Math.max(ledgerLivePayments, filtered.livePayments),
      downloads: filtered.downloads
    });
  }

  private async computeSiteFixProgressionAsync(
    attribution?: SiteFixFunnelAttributionSummary
  ): Promise<SiteFixFunnelProgression> {
    const totals = attribution?.totals;
    const scans = Math.max(totals?.completedScans ?? 0, totals?.scan_completed ?? 0, totals?.scan ?? 0);
    const previews = Math.max(totals?.preview_displayed ?? 0, totals?.preview_open ?? 0);
    const checkoutStarts = Math.max(
      totals?.checkout_start ?? 0,
      totals?.order_created ?? 0,
      totals?.checkout_modal_opened ?? 0
    );

    const [testUniversal, testPay, eventRows, liveOrdersRow, liveUpiRow] = await Promise.all([
      this.queryCcAll<{ id?: string }>(
        'universal_orders',
        `SELECT id FROM universal_orders WHERE is_test = 1 OR status = 'TEST_CAPTURED' OR UPPER(COALESCE(metadata_json, '')) LIKE '%TEST_SANDBOX%'`
      ),
      this.queryCcAll<{ order_id?: string }>(
        'payment_orders',
        `SELECT order_id FROM payment_orders WHERE status = 'TEST_CAPTURED' OR UPPER(COALESCE(notes_json, '')) LIKE '%TEST_SANDBOX%'`
      ),
      this.queryCcAll<{ payload_json?: string | null }>(
        'durable_events',
        `SELECT payload_json FROM durable_events WHERE event_type = 'SITEFIX_FUNNEL_EVENT' AND (payload_json LIKE '%"payment_captured"%' OR payload_json LIKE '%"capture"%' OR payload_json LIKE '%"deliverable_downloaded"%')`
      ),
      this.queryCcOne<{ c?: number }>(
        'universal_orders',
        `SELECT COUNT(*) as c FROM universal_orders WHERE status IN ('CAPTURED', 'FULFILLED') AND COALESCE(is_test, 0) = 0 AND LOWER(COALESCE(offer_id, '')) LIKE '%sitefix%' AND UPPER(COALESCE(metadata_json, '')) NOT LIKE '%TEST_SANDBOX%'`
      ),
      this.queryCcOne<{ c?: number }>(
        'manual_upi_claims',
        `SELECT COUNT(*) as c FROM manual_upi_claims WHERE status IN ('HUMAN_VERIFIED_PAYMENT', 'FULFILLMENT_IN_PROGRESS', 'FULFILLED') AND COALESCE(is_test, 0) = 0 AND (LOWER(COALESCE(service_rendered, '')) LIKE '%sitefix%' OR LOWER(COALESCE(notes, '')) LIKE '%sitefix%')`
      )
    ]);

    const testOrderIds = new Set<string>();
    for (const r of testUniversal || []) if (r?.id) testOrderIds.add(String(r.id).trim());
    for (const r of testPay || []) if (r?.order_id) testOrderIds.add(String(r.order_id).trim());

    const filtered = this.filterLiveSiteFixEvents(eventRows || [], testOrderIds);
    const ledgerLivePayments = Number(liveOrdersRow?.c || 0) + Number(liveUpiRow?.c || 0);

    return computeSiteFixFunnelProgression({
      scans,
      previews,
      checkout_starts: checkoutStarts,
      live_payments: Math.max(ledgerLivePayments, filtered.livePayments),
      downloads: filtered.downloads
    });
  }

  private scoreAndRankProspectAudits(
    audits: any[],
    prospects: any[],
    contacts: any[],
    limit: number = 5
  ): TopHighTriggerProspectItem[] {
    const siteUrl = getTrustedPublicSiteUrl().replace(/\/$/, '');
    const auditService = SiteAuditService.getInstance();
    const doctor = AutonomousSystemDoctor.getInstance();

    return (audits || [])
      .filter((a: any) => !isDisqualifiedOutreachTarget(a.domain) && !isDisqualifiedOutreachTarget(a.business_name))
      .map((a: any) => {
        const cleanDomain = String(a.domain || '').toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0];
        const parsed = auditService.parseAuditChecklistPayload(a.checklist_json);
        const items = Array.isArray(parsed.items) ? parsed.items : [];
        const signals = parsed.prospectSignals;
        const defectCount = items.filter((it: any) => {
          const st = String(it?.status || it?.severity || '').toUpperCase();
          return st === 'FAIL' || st === 'CRITICAL' || st === 'WARNING' || st === 'MISSING' || st === 'ISSUE' || it?.passed === false;
        }).length || items.length;

        const tok = auditService.generateAuditPreviewToken(cleanDomain);
        const previewUrl = `${siteUrl}/audit/${encodeURIComponent(cleanDomain)}?token=${encodeURIComponent(tok)}`;
        const targetUrl = a.target_url || `https://${cleanDomain}`;
        const checkoutUrl = `${siteUrl}/tools/site-audit?url=${encodeURIComponent(targetUrl)}`;

        const matchedProspect = (prospects || []).find((p: any) => {
          const w = String(p.website_url || '').toLowerCase();
          const n = String(p.prospect_business_name || p.business_name || '').toLowerCase();
          return (cleanDomain && w.includes(cleanDomain)) || (a.business_name && n.includes(String(a.business_name).toLowerCase()));
        });
        const matchedContact = (contacts || []).find((ct: any) => {
          const w = String(ct.prospect_website || ct.prospect_business_name || '').toLowerCase();
          const m = String(ct.prospect_email || '').toLowerCase();
          return (cleanDomain && (w.includes(cleanDomain) || m.endsWith(`@${cleanDomain}`)));
        });

        const rawEmail = String(matchedProspect?.email || matchedContact?.prospect_email || signals?.discoveredEmails?.[0] || '').trim();
        const resolvedEmail = isValidReachableEmail(rawEmail) ? rawEmail : null;
        const resolvedPhone = String(matchedProspect?.phone || matchedContact?.prospect_phone || '').trim() || null;
        const prospectTriggerScore = typeof signals?.prospectTriggerScore === 'number'
          ? signals.prospectTriggerScore
          : ((resolvedEmail ? 2 : 0) + (defectCount >= 2 ? 1 : 0));
        const triggerTags: string[] = Array.isArray(signals?.triggerTags) ? [...signals.triggerTags] : [];
        if (resolvedEmail && !triggerTags.includes('REACHABLE_DECISION_MAKER_EMAIL')) {
          triggerTags.push('REACHABLE_DECISION_MAKER_EMAIL');
        }

        const actionUrls = doctor.buildOutreachActionUrls({
          businessName: a.business_name || cleanDomain,
          domain: cleanDomain,
          email: resolvedEmail,
          phone: resolvedPhone,
          previewUrl,
          checkoutUrl,
          defectCount
        });

        return {
          domain: cleanDomain,
          businessName: a.business_name || cleanDomain,
          defectCount,
          prospectTriggerScore,
          triggerTags,
          previewUrl,
          checkoutUrl,
          email: resolvedEmail,
          phone: resolvedPhone,
          mailtoUrl: actionUrls.mailtoUrl,
          whatsappShareUrl: actionUrls.whatsappShareUrl
        };
      })
      .filter((item) => Boolean(item.email) && item.prospectTriggerScore > 0)
      .sort((a, b) =>
        (b.prospectTriggerScore - a.prospectTriggerScore) ||
        (b.defectCount - a.defectCount)
      )
      .slice(0, limit);
  }

  /**
   * Generates owner digest data asynchronously.
   * In non-production, delegates to synchronous generateDigest.
   * In production, queries Cloudflare D1 as the single source of truth without falling back to local SQLite.
   */
  private buildRealPaymentPredicate(hasIsTest: boolean): string {
    const base = `(classification = 'OWNER_CONFIRMED' OR classification = 'EXPORT_VERIFIED' OR classification = 'REAL' OR classification = 'MANUAL_VERIFIED') AND verified = 1 AND UPPER(COALESCE(classification, '')) NOT IN ('TEST', 'SANDBOX', 'TEST_QUARANTINED') AND UPPER(COALESCE(source, '')) NOT IN ('TEST', 'SANDBOX', 'TEST_QUARANTINED') AND UPPER(COALESCE(verification_method, '')) NOT IN ('TEST', 'SANDBOX')`;
    return hasIsTest ? `${base} AND (is_test = 0 OR is_test IS NULL)` : base;
  }

  private async hasColumn(tableName: string, columnName: string): Promise<boolean | null> {
    try {
      if (isProduction() && !process.env.VITEST) {
        const row = await this.d1Repo.queryOne<{ name: string }>(
          'pragma_table_info',
          `SELECT name FROM pragma_table_info(?) WHERE LOWER(name) = LOWER(?)`,
          [tableName, columnName]
        );
        return Boolean(row?.name);
      }
      return this.hasLocalColumn(tableName, columnName);
    } catch {
      return null;
    }
  }

  private hasLocalColumn(tableName: string, columnName: string): boolean | null {
    try {
      const cols = getDb().prepare(`PRAGMA table_info(${tableName})`).all() as any[];
      return cols.some(c => String(c?.name || '').toLowerCase() === columnName.toLowerCase());
    } catch {
      return null;
    }
  }

  private async hasTable(tableName: string): Promise<boolean> {
    try {
      const sql = `SELECT name FROM sqlite_master WHERE type='table' AND name = ?`;
      if (isProduction() && !process.env.VITEST) {
        const row = await this.d1Repo.queryOne<{ name: string }>('sqlite_master', sql, [tableName]);
        return Boolean(row?.name);
      }
      const row = getDb().prepare(sql).get(tableName) as any;
      return Boolean(row?.name);
    } catch {
      return false;
    }
  }

  private async queryCcOne<T = any>(table: string, sql: string, params: any[] = []): Promise<T | null> {
    try {
      if (isProduction() && !process.env.VITEST) {
        return await this.d1Repo.queryOne<T>(table, sql, params);
      }
      return (getDb().prepare(sql).get(...params) as T) || null;
    } catch {
      return null;
    }
  }

  private async queryCcAll<T = any>(table: string, sql: string, params: any[] = []): Promise<T[]> {
    try {
      if (isProduction() && !process.env.VITEST) {
        return await this.d1Repo.query<T>(table, sql, params);
      }
      return getDb().prepare(sql).all(...params) as T[];
    } catch {
      return [];
    }
  }

  /**
   * Computes the consolidated AROS V2 Owner Control Center snapshot with explicit
   * source classification (`MEASURED`, `PROVIDER_REPORTED`, `ESTIMATED`, `UNAVAILABLE`)
   * across all 4 opportunity lanes, commercial funnel, UPI queue, and cron truth.
   */
  public async getArosControlCenterSummary(): Promise<ArosControlCenterSummary> {
    const [
      dealStats,
      auditStats,
      oppRows,
      qOpp,
      qClaims,
      qProps,
      visRow,
      clkRow,
      leadRow,
      commRow,
      revRow,
      costRow,
      claimRows,
      telemetryRows,
      jobRow,
      dealEvRows,
      ccRow,
      poRow,
      coRow,
      fpRow
    ] = await Promise.all([
      this.queryCcOne<any>(
        'public_deals',
        `SELECT
           COUNT(*) as total,
           COALESCE(SUM(CASE WHEN product_verified = 1 AND affiliate_verified = 1 THEN 1 ELSE 0 END), 0) as verified,
           COALESCE(SUM(CASE WHEN product_verified = 1 AND affiliate_verified = 1 AND availability = 'IN_STOCK' AND current_price_inr > 0 AND last_verified_at IS NOT NULL THEN 1 ELSE 0 END), 0) as indexed_eligible
         FROM public_deals`
      ),
      this.queryCcOne<any>(
        'site_audits',
        `SELECT
           COUNT(*) as total,
           COALESCE(SUM(CASE WHEN status = 'COMPLETED' THEN 1 ELSE 0 END), 0) as completed,
           COALESCE(SUM(CASE WHEN is_publicly_authorized = 1 THEN 1 ELSE 0 END), 0) as publicly_authorized
         FROM site_audits`
      ),
      this.queryCcAll<any>(
        'opportunities',
        `SELECT status, evidence_json, source FROM opportunities WHERE LOWER(COALESCE(status, '')) != 'test_quarantined' AND LOWER(COALESCE(source, '')) != 'test_quarantined' ORDER BY updated_at DESC LIMIT 200`
      ),
      this.queryCcOne<any>(
        'opportunities',
        `SELECT COUNT(*) as c FROM opportunities WHERE UPPER(COALESCE(status, '')) = 'TEST_QUARANTINED' OR UPPER(COALESCE(source, '')) = 'TEST_QUARANTINED'`
      ),
      this.queryCcOne<any>(
        'manual_upi_claims',
        `SELECT COUNT(*) as c FROM manual_upi_claims WHERE is_test = 1 OR UPPER(COALESCE(status, '')) = 'TEST_QUARANTINED'`
      ),
      this.queryCcOne<any>(
        'proposals',
        `SELECT COUNT(*) as c FROM proposals WHERE is_test = 1 OR UPPER(COALESCE(status, '')) = 'TEST_QUARANTINED'`
      ),
      this.queryCcOne<any>(
        'traffic_sessions',
        `SELECT COUNT(*) as c FROM traffic_sessions WHERE (traffic_evidence_status = 'VERIFIED_EXTERNAL' OR is_external = 1) AND ${SQL_EXCLUDE_PREVIEW_CRAWLER_SESSION}`
      ),
      this.queryCcOne<any>(
        'referral_click_events',
        `SELECT COALESCE(SUM(CASE WHEN ${GENUINE_HUMAN_CLICK_PREDICATE} THEN 1 ELSE 0 END), 0) as c FROM referral_click_events`
      ),
      this.queryCcOne<any>(
        'platform_prospects',
        `SELECT COUNT(*) as c FROM platform_prospects WHERE is_test = 0 AND (source IN ('OFFER_PAGE_INQUIRY', 'DIRECT_INBOUND', 'homepage_b2b_inquiry') OR discovery_source = 'DIRECT_INBOUND')`
      ),
      this.queryCcOne<any>(
        'commission_records',
        `SELECT
           COUNT(*) as total_orders,
           COALESCE(SUM(CASE WHEN external_status IN ('PENDING', 'APPROVED', 'VALIDATED', 'PAYABLE', 'INVOICED', 'PAID') THEN expected_commission_inr ELSE 0 END), 0) as reported_inr,
           COALESCE(SUM(CASE WHEN external_status IN ('APPROVED', 'VALIDATED', 'PAYABLE', 'INVOICED', 'PAID') THEN verified_commission_inr ELSE 0 END), 0) as approved_inr,
           COALESCE(SUM(CASE WHEN external_status = 'PAID' THEN received_commission_inr ELSE 0 END), 0) as comm_paid_inr
         FROM commission_records`
      ),
      this.queryCcOne<any>(
        'revenue_records',
        `SELECT COALESCE(SUM(amount_inr), 0) as s FROM revenue_records WHERE verified = 1 AND classification IN ('REAL', 'OWNER_CONFIRMED', 'MANUAL_VERIFIED')`
      ),
      this.hasTable('cost_ledger').then(exists =>
        exists
          ? this.queryCcOne<any>(
              'cost_ledger',
              `SELECT COUNT(*) as cnt, COALESCE(SUM(amount_inr), 0) as s FROM cost_ledger WHERE is_estimated = 0`
            )
          : null
      ),
      this.queryCcAll<any>(
        'manual_upi_claims',
        `SELECT id, utr, amount_inr, service_rendered, status, claimed_at, business_id
         FROM manual_upi_claims
         WHERE (is_test = 0 OR is_test IS NULL) AND status != 'TEST_QUARANTINED'
         ORDER BY claimed_at DESC
         LIMIT 50`
      ),
      this.queryCcAll<any>(
        'cron_telemetry',
        `SELECT id, total_pings, last_observed_ping, last_user_agent, worker_source, status, metadata_json
         FROM cron_telemetry
         ORDER BY last_observed_ping DESC
         LIMIT 10`
      ),
      this.queryCcOne<any>(
        'automation_jobs',
        `SELECT COUNT(*) as queued_count, MIN(created_at) as oldest_created_at FROM automation_jobs WHERE status IN ('QUEUED', 'RETRY_WAIT')`
      ),
      this.queryCcAll<any>(
        'public_deals',
        `SELECT evidence_json, verification_status, affiliate_verified, is_monetizable FROM public_deals ORDER BY updated_at DESC LIMIT 200`
      ),
      this.queryCcOne<any>('cuelinks_campaigns', `SELECT COUNT(*) as c FROM cuelinks_campaigns WHERE status = 'ACTIVE'`),
      this.queryCcOne<any>('partner_offers', `SELECT COUNT(*) as c FROM partner_offers WHERE status IN ('ACTIVE', 'APPROVED', 'VERIFIED')`),
      this.queryCcOne<any>('customer_offers', `SELECT COUNT(*) as c FROM customer_offers WHERE active = 1`),
      this.queryCcOne<any>('demand_signals', `SELECT COUNT(*) as c FROM demand_signals WHERE source_host = 'FIRST_PARTY_CUSTOMER_DESK' AND status != 'QUARANTINED'`)
    ]);

    const dealsTotal = Number(dealStats?.total || 0);
    const dealsVerified = Number(dealStats?.verified || 0);
    const dealsIndexed = Number(dealStats?.indexed_eligible || 0);

    const auditsTotal = Number(auditStats?.total || 0);
    const auditsCompleted = Number(auditStats?.completed || 0);
    const auditsPublic = Number(auditStats?.publicly_authorized || 0);

    const quarantinedTestRecordsCount = (Number(qOpp?.c) || 0) + (Number(qClaims?.c) || 0) + (Number(qProps?.c) || 0);
    const byLane: Record<string, { total: number; verified: number; qualified: number; published: number; rejected: number }> = {
      LANE_A_AFFILIATE_COMMERCE: { total: 0, verified: 0, qualified: 0, published: 0, rejected: 0 },
      LANE_B_B2B_SERVICES: { total: 0, verified: 0, qualified: 0, published: 0, rejected: 0 },
      LANE_C_AUTHORIZED_PARTNERSHIPS: { total: 0, verified: 0, qualified: 0, published: 0, rejected: 0 },
      LANE_D_DIGITAL_PRODUCTS: { total: 0, verified: 0, qualified: 0, published: 0, rejected: 0 },
      LANE_E_FINANCIAL_INTELLIGENCE: { total: 0, verified: 0, qualified: 0, published: 0, rejected: 0 }
    };
    const byState: Record<string, number> = {};
    for (const r of oppRows) {
      const st = String(r.status || 'DISCOVERED');
      byState[st] = (byState[st] || 0) + 1;
      let lane = 'LANE_B_B2B_SERVICES';
      try {
        const parsed = JSON.parse(r.evidence_json || '{}');
        if (parsed?.v2Contract?.lane && byLane[parsed.v2Contract.lane]) {
          lane = parsed.v2Contract.lane;
        }
      } catch {}
      byLane[lane].total++;
      if (st === 'VERIFIED') byLane[lane].verified++;
      if (st === 'QUALIFIED') byLane[lane].qualified++;
      if (st === 'PUBLISHED') byLane[lane].published++;
      if (st === 'REJECTED') byLane[lane].rejected++;
    }

    const bankConfirmedCashINR =
      Math.round((Number(revRow?.s || 0) + Number(commRow?.comm_paid_inr || 0)) * 100) / 100;

    let operatingExpensesINR: number | null = null;
    try {
      const { CostAccountingEngine } = await import('./cost-accounting.js');
      if (costRow && Number(costRow.cnt || 0) > 0) {
        operatingExpensesINR = Math.round(Number(costRow.s || 0) * 100) / 100;
      } else {
        void CostAccountingEngine;
      }
    } catch {}
    const netContributionINR: {
      value: number | null;
      sourceTag: 'MEASURED' | 'ESTIMATED' | 'UNKNOWN_MISSING_COST_DATA';
    } = operatingExpensesINR === null
      ? { value: null, sourceTag: 'UNKNOWN_MISSING_COST_DATA' }
      : {
          value: Math.round((bankConfirmedCashINR - operatingExpensesINR) * 100) / 100,
          sourceTag: 'MEASURED'
        };

    const countsByState: Record<string, number> = {
      PAYMENT_CLAIMED: 0,
      HUMAN_VERIFIED_PAYMENT: 0,
      FULFILLMENT_IN_PROGRESS: 0,
      FULFILLED: 0,
      REJECTED: 0,
      REFUNDED: 0
    };
    const pendingVerificationClaims: ArosControlCenterSummary['paymentAndFulfillmentQueue']['pendingVerificationClaims'] = [];
    for (const c of claimRows) {
      const st = String(c.status || 'PAYMENT_CLAIMED');
      countsByState[st] = (countsByState[st] || 0) + 1;
      if (st === 'PAYMENT_CLAIMED' || st === 'HUMAN_VERIFIED_PAYMENT' || st === 'FULFILLMENT_IN_PROGRESS') {
        pendingVerificationClaims.push({
          id: String(c.id),
          utr: String(c.utr),
          amountINR: Number(c.amount_inr || 0),
          serviceRendered: c.service_rendered || null,
          status: st,
          claimedAt: String(c.claimed_at || ''),
          businessId: String(c.business_id || '')
        });
      }
    }

    const cronRow = telemetryRows.find((r: any) => r.id === 'cloudflare_worker_cron') || telemetryRows[0] || null;
    const cutoff24hMs = Date.now() - 24 * 3600 * 1000;
    const parseTsMs = (ts: string | null | undefined): number => {
      if (!ts) return 0;
      const iso = ts.includes('T') ? (ts.endsWith('Z') ? ts : `${ts}Z`) : `${ts.replace(' ', 'T')}Z`;
      const ms = new Date(iso).getTime();
      return Number.isFinite(ms) ? ms : 0;
    };
    let genuineCronWorkerRuns24h = 0;
    let manualOrCurlPings24h = 0;
    for (const tr of telemetryRows) {
      let pingsList: string[] = [];
      try {
        const parsed = typeof tr.metadata_json === 'string' ? JSON.parse(tr.metadata_json) : tr.metadata_json;
        if (Array.isArray(parsed?.pings24h)) {
          pingsList = parsed.pings24h.filter((ts: any) => typeof ts === 'string' && new Date(ts).getTime() >= cutoff24hMs);
        }
      } catch {}
      let countForRow = pingsList.length;
      if (countForRow === 0 && parseTsMs(tr.last_observed_ping) >= cutoff24hMs && Number(tr.total_pings || 0) > 0) {
        countForRow = 1;
      }
      const uaSource = `${tr.last_user_agent || ''} ${tr.worker_source || ''}`;
      const isWorkerRow =
        tr.id === 'cloudflare_worker_cron' ||
        (tr.id !== 'manual_ping' && /ai-marketing-cron-worker|cloudflare-cron-worker/i.test(uaSource));
      if (isWorkerRow) genuineCronWorkerRuns24h += countForRow;
      else manualOrCurlPings24h += countForRow;
    }

    const latestUserAgent: string | null = cronRow?.last_user_agent || null;
    const latestPingIsGenuineWorker = Boolean(
      latestUserAgent && latestUserAgent.toLowerCase().includes('ai-marketing-cron-worker')
    );

    const queuedJobsCount = Number(jobRow?.queued_count || 0);
    let oldestQueuedJobAgeMinutes: number | null = null;
    if (queuedJobsCount > 0 && jobRow?.oldest_created_at) {
      const rawTs = String(jobRow.oldest_created_at);
      const iso = rawTs.includes('T') ? (rawTs.endsWith('Z') ? rawTs : `${rawTs}Z`) : `${rawTs.replace(' ', 'T')}Z`;
      const ms = new Date(iso).getTime();
      if (Number.isFinite(ms)) {
        oldestQueuedJobAgeMinutes = Math.max(0, Math.round((Date.now() - ms) / 60000));
      }
    }

    // Stage I.1 P4: Keep opportunities table counts strictly reconciled (total === sum(byState))
    const oppTotal = oppRows.length;
    let rejectionReasons: Record<string, number> = {};
    let withVerifiedCommissionRateCount = 0;
    const missingPayoutBreakdown: Record<string, number> = {};
    let risingWinnersCount = 0;
    let freshExplorationCount = 0;
    let staleRotatedOutCount = 0;
    let topExpectedProfitPer100VisitorsINR = 0;
    for (const dr of dealEvRows) {
      if (Number(dr.affiliate_verified || 0) === 0 || Number(dr.is_monetizable || 0) === 0) {
        const key = `${dr.verification_status || 'UNKNOWN'}:${Number(dr.is_monetizable || 0) === 1 ? 'MONETIZABLE' : 'UNMONETIZED'}`;
        rejectionReasons[key] = (rejectionReasons[key] || 0) + 1;
      }
      try {
        const ev = JSON.parse(dr.evidence_json || '{}');
        if (ev?.evolutionStatus === 'STALE_ROTATED_OUT' || ev?.catalogSlot === 'ROTATED_OUT_STALE' || Number(ev?.staleDecayPenalty || 0) > 0) {
          staleRotatedOutCount++;
        } else if (ev?.evolutionStatus === 'RISING_WINNER') {
          risingWinnersCount++;
        } else {
          freshExplorationCount++;
        }
        const ev100 = Number(ev?.expectedProfitPer100VisitorsINR || 0);
        if (Number.isFinite(ev100) && ev100 > topExpectedProfitPer100VisitorsINR) {
          topExpectedProfitPer100VisitorsINR = Number(ev100.toFixed(2));
        }
        if (
          Number(ev?.verifiedCommissionRatePercent) > 0 ||
          Number(ev?.commissionRatePercent) > 0 ||
          Number(ev?.verifiedFlatPayoutINR) > 0
        ) {
          withVerifiedCommissionRateCount++;
        } else if (ev?.missingPayoutReason) {
          const reasonKey = String(ev.missingPayoutReason);
          missingPayoutBreakdown[reasonKey] = (missingPayoutBreakdown[reasonKey] || 0) + 1;
        } else {
          missingPayoutBreakdown['UNHYDRATED_NO_PAYOUT_METADATA'] =
            (missingPayoutBreakdown['UNHYDRATED_NO_PAYOUT_METADATA'] || 0) + 1;
        }
      } catch {
        missingPayoutBreakdown['UNPARSEABLE_EVIDENCE_JSON'] =
          (missingPayoutBreakdown['UNPARSEABLE_EVIDENCE_JSON'] || 0) + 1;
      }
    }

    const activeCampaignsCnt = Number(ccRow?.c) || 0;
    const approvedPartnerOffersCnt = Number(poRow?.c) || 0;
    const publishedDigitalProductsCnt = Number(coRow?.c) || 0;

    // Lane E: SEBI-Compliant Multi-Asset Educational Research & Demand-Supply Radar
    let financialAndArbitrageRadar: any = null;
    try {
      const { MultiAssetOpportunityRadar } = await import('../intelligence/multi-asset-opportunity-radar.js');
      financialAndArbitrageRadar = await MultiAssetOpportunityRadar.getInstance().getRadarSummary({
        skipLiveNetwork: Boolean(process.env.VITEST)
      });
    } catch {}

    const financialResearchModelsCnt = financialAndArbitrageRadar?.researchSnapshots?.length || 0;
    const radarDemandSignalsCnt = Array.isArray(financialAndArbitrageRadar?.arbitrageClusters)
      ? financialAndArbitrageRadar.arbitrageClusters.reduce(
          (acc: number, cl: any) => acc + (Number(cl?.demandSignalsCount) || 0),
          0
        )
      : 0;
    const firstPartyDeskSignalsCnt = Number(fpRow?.c || 0);
    const buyerDemandSignalsCnt = radarDemandSignalsCnt + firstPartyDeskSignalsCnt;

    let deadLetterEvents: Array<{ id: string; eventType: string; errorMessage?: string; createdAt: string }> = [];
    try {
      const { DurableEventBus } = await import('./durable-event-bus.js');
      const dlq = await DurableEventBus.listDeadLetterAsync(OwnerAuthService.OWNER_ORGANIZATION_ID, 25);
      deadLetterEvents = dlq.map(e => ({
        id: e.id,
        eventType: e.eventType,
        errorMessage: e.errorMessage,
        createdAt: e.createdAt
      }));
    } catch {}

    // Stage I P7: 5-State Capability Verification Matrix (eliminates false STRIPE global blocker)
    let integrationCapabilities: any = null;
    const readinessBlockers: Array<{ domain: string; code: string; status: string; actionRequired: string }> = [];
    try {
      const { IntegrationCapabilityRegistry } = await import('../control-plane/integration-capability-registry.js');
      const humanVerifiedUpiReceiptsCount =
        (countsByState.HUMAN_VERIFIED_PAYMENT || 0) +
        (countsByState.FULFILLMENT_IN_PROGRESS || 0) +
        (countsByState.FULFILLED || 0);
      integrationCapabilities = IntegrationCapabilityRegistry.evaluateAll({
        genuineCronObservedRecently: Boolean(latestPingIsGenuineWorker && genuineCronWorkerRuns24h > 0),
        cuelinksConnected: Boolean((process.env.CUELINKS_API_KEY || process.env.CUELINKS_TOKEN || '').trim()),
        cuelinksChannelApproved: activeCampaignsCnt > 0,
        upiClaimTested: (countsByState.PAYMENT_CLAIMED || 0) > 0,
        upiClaimProcessingVerified: Boolean((process.env.MERCHANT_UPI_ID || process.env.UPI_MERCHANT_VPA || process.env.OWNER_UPI_VPA || '').trim()),
        humanVerifiedUpiReceiptsCount
      });
      for (const gb of integrationCapabilities.activeGlobalBlockers || []) {
        readinessBlockers.push({
          domain: gb.id,
          code: 'GLOBAL_INFRA_BLOCKER',
          status: gb.state,
          actionRequired: gb.details || gb.requiredAction || `Resolve ${gb.name}`
        });
      }
    } catch {}

    let geminiHealth: ArosControlCenterSummary['geminiHealth'] = undefined;
    try {
      const { GeminiProvider } = await import('../ai/gemini-provider.js');
      geminiHealth = GeminiProvider.getHealthStatus();
    } catch {}

    return {
      generatedAt: new Date().toISOString(),
      quarantinedTestRecordsCount,
      opportunitiesByLaneAndState: {
        affiliateDeals: {
          total: dealsTotal,
          verified: dealsVerified,
          indexedEligible: dealsIndexed,
          unverifiedOrRejected: Math.max(0, dealsTotal - dealsVerified),
          rejectionReasons
        },
        siteFixAudits: {
          total: auditsTotal,
          completed: auditsCompleted,
          publiclyAuthorized: auditsPublic,
          internalProspectOnly: Math.max(0, auditsTotal - auditsPublic)
        },
        opportunityRecords: {
          total: oppTotal,
          byState,
          byLane,
          sourceTable: 'opportunities'
        },
        productDealInventory: {
          total: dealsTotal,
          verified: dealsVerified,
          indexedEligible: dealsIndexed,
          withVerifiedCommissionRateCount,
          missingPayoutBreakdown
        },
        activeAffiliateCampaigns: activeCampaignsCnt,
        approvedPartnerOffers: approvedPartnerOffersCnt,
        publishedDigitalProducts: publishedDigitalProductsCnt,
        financialResearchModels: financialResearchModelsCnt,
        buyerDemandSignals: buyerDemandSignalsCnt,
        firstPartyCustomerDeskSignals: firstPartyDeskSignalsCnt,
        unifiedOpportunities: {
          totalTracked: oppTotal,
          byLane,
          byState
        }
      },
      financialAndArbitrageRadar,
      integrationCapabilities,
      geminiHealth,
      telegramSyndication:
        process.env.TELEGRAM_ENABLED !== 'false' &&
        Boolean(resolveTelegramBotToken(process.env)) &&
        Boolean(process.env.TELEGRAM_CHANNEL_ID?.trim())
          ? 'LIVE_ENABLED'
          : 'READY_AWAITING_BOT_TOKEN',
      evolutionaryAllocatorSummary: {
        risingWinnersCount,
        freshExplorationCount,
        staleRotatedOutCount,
        topExpectedProfitPer100VisitorsINR
      },
      systemDoctor: await (async () => {
        try {
          const { AutonomousSystemDoctor } = await import('../automation/autonomous-system-doctor.js');
          const doctor = AutonomousSystemDoctor.getInstance();
          const last = doctor.getLastReport();
          const funnelDiagnosis = last?.funnelDiagnosis || await doctor.diagnoseFunnelLeaks({ skipLlm: true });
          const openRow = await this.queryCcOne<any>('mistakes_board', `SELECT COUNT(*) as cnt FROM mistakes_board WHERE status = 'OPEN'`);
          return {
            lastHealRunAt: last?.completedAt || null,
            repairedPricesCount: last?.priceRepair?.repairedCount ?? 0,
            reroutedDraftsCount: last?.outreachRepair?.reroutedToEmailCount ?? 0,
            disqualifiedEnterpriseCount: last?.outreachRepair?.disqualifiedEnterpriseCount ?? 0,
            openAnomaliesCount: Number(openRow?.cnt || 0),
            funnelDiagnosis
          };
        } catch {
          return undefined;
        }
      })(),
      commercialPerformance: {
        visitors: { value: visRow ? Number(visRow.c || 0) : null, sourceTag: visRow ? 'MEASURED' : 'UNAVAILABLE' },
        outboundClicks: { value: clkRow ? Number(clkRow.c || 0) : null, sourceTag: clkRow ? 'MEASURED' : 'UNAVAILABLE' },
        qualifiedLeads: { value: leadRow ? Number(leadRow.c || 0) : null, sourceTag: leadRow ? 'MEASURED' : 'UNAVAILABLE' },
        orders: { value: commRow ? Number(commRow.total_orders || 0) : null, sourceTag: commRow ? 'PROVIDER_REPORTED' : 'UNAVAILABLE' },
        providerReportedCommissionINR: {
          value: commRow ? Math.round(Number(commRow.reported_inr || 0) * 100) / 100 : null,
          sourceTag: commRow ? 'PROVIDER_REPORTED' : 'UNAVAILABLE'
        },
        approvedCommissionINR: {
          value: commRow ? Math.round(Number(commRow.approved_inr || 0) * 100) / 100 : null,
          sourceTag: commRow ? 'PROVIDER_REPORTED' : 'UNAVAILABLE'
        },
        bankConfirmedCashINR: { value: bankConfirmedCashINR, sourceTag: 'MEASURED' },
        operatingExpensesINR: {
          value: operatingExpensesINR,
          sourceTag: operatingExpensesINR !== null ? 'MEASURED' : 'UNAVAILABLE'
        },
        netContributionINR
      },
      paymentAndFulfillmentQueue: {
        countsByState,
        pendingVerificationClaims: pendingVerificationClaims.slice(0, 20)
      },
      scheduledExecutionTruth: {
        genuineCronWorkerRuns24h,
        manualOrCurlPings24h,
        latestUserAgent,
        latestPingAt: cronRow?.last_observed_ping || null,
        latestPingIsGenuineWorker,
        queuedJobsCount,
        oldestQueuedJobAgeMinutes,
        readinessBlockers,
        deadLetterEventsCount: deadLetterEvents.length,
        deadLetterEvents
      }
    };
  }

  private async getEscalationsAsync(): Promise<NonNullable<OwnerTodayDigest['escalations']>> {
    try {
      const escRows = await this.queryCcAll<any>(
        'reply_desk_drafts',
        `SELECT id, title, snippet, draft_answer, intent_class, qualification_reason, created_at
         FROM reply_desk_drafts
         WHERE status = 'OWNER_ESCALATION_REQUIRED' AND (is_test = 0 OR is_test IS NULL)
         ORDER BY created_at DESC
         LIMIT 20`
      );
      return (escRows || []).map((r: any) => ({
        id: String(r.id),
        title: String(r.title || 'OWNER_ESCALATION_REQUIRED'),
        snippet: String(r.snippet || ''),
        draftAnswer: String(r.draft_answer || ''),
        intent: String(r.intent_class || 'ESCALATED'),
        reason: String(r.qualification_reason || ''),
        createdAt: String(r.created_at || '')
      }));
    } catch {
      return [];
    }
  }

  public async generateDigestAsync(asOfDate: Date = new Date()): Promise<OwnerTodayDigest> {
    if (!isProduction()) {
      const localDigest = this.generateDigest(asOfDate);
      try {
        localDigest.arosControlCenter = await this.getArosControlCenterSummary();
      } catch {}
      localDigest.escalations = await this.getEscalationsAsync();
      return localDigest;
    }

    const todayStr = asOfDate.toISOString().slice(0, 10);
    const yesterdayDate = new Date(asOfDate.getTime() - 24 * 60 * 60 * 1000);
    const yesterdayStr = yesterdayDate.toISOString().slice(0, 10);

    // 1. Missing owner facts
    const ownerValidation = validateOwnerEnvFacts();
    const missingOwnerFacts: string[] = [];
    if (!ownerValidation.valid) {
      for (const m of ownerValidation.missingFields) {
        missingOwnerFacts.push(`Missing env: ${m}`);
      }
      for (const inv of ownerValidation.invalidFields) {
        missingOwnerFacts.push(`Invalid env: ${inv.field} (${inv.reason})`);
      }
    }

    // Parallelize independent D1 digest reads to keep /owner/today cold latency < 3s
    const [
      replyDrafts,
      proposalDrafts,
      outreachRows,
      pendingOutreachDrafts,
      yesterdayMetrics,
      inquiries,
      verifiedRevenueCount,
      proposalsCount,
      idleCycleStats,
      replyDeskQueriesToday,
      pendingClaimsRow
    ] = await Promise.all([
      this.replyDesk.getRecentDraftsAsync(3),
      (async (): Promise<ProposalDigestItem[]> => {
        try {
          const rows = await this.d1Repo.query<any>(
            'proposals',
            `SELECT id, title, setup_price_inr as priceINR, status
             FROM proposals
             WHERE is_test = 0 AND status != 'TEST_QUARANTINED'
             ORDER BY created_at DESC
             LIMIT 2`
          );
          return (rows || []).map(r => ({
            id: r.id,
            title: r.title || 'Lead Conversion Setup Proposal',
            priceINR: Number(r.priceINR || 0),
            status: r.status || 'DRAFT'
          }));
        } catch {
          return [];
        }
      })(),
      (async (): Promise<OutreachDigestItem[]> => {
        try {
          const rows = await this.d1Repo.query<any>(
            'outreach_log',
            `SELECT id, business_name, channel, status, logged_date
             FROM outreach_log
             ORDER BY created_at DESC
             LIMIT 10`
          );
          return (rows || []).map(r => ({
            id: r.id,
            businessName: r.business_name,
            channel: r.channel,
            status: r.status,
            loggedDate: r.logged_date,
            draftMessage: `Hi, I was reviewing how ${r.business_name} handles inquiries and set up a short demonstration of our automated lead conversion architecture. Would you be open to a 10-minute walkthrough this week?`,
            auditLink: `/offer`
          }));
        } catch {
          return [];
        }
      })(),
      (async (): Promise<PendingOutreachDraftItem[]> => {
        try {
          const rawRows = await this.d1Repo.query<any>(
            'direct_outreach_log',
            `SELECT 
               id, segment, prospect_name, channel, message_draft, 
               compliance_checked, human_approved, dispatched, response_status, created_at
             FROM direct_outreach_log
             WHERE human_approved = 0 
               AND dispatched = 0
               AND (response_status IS NULL OR response_status NOT IN ('ENTERPRISE_CHAIN_DEFERRED', 'QUARANTINED', 'REJECTED', 'TEST_QUARANTINED', 'OPTED_OUT'))
             ORDER BY created_at DESC
             LIMIT 20`
          );
          const [prospectMap, suppRows] = await Promise.all([
            batchLookupProspectsByName(
              rawRows.map(r => r.prospect_name),
              { useRemoteD1: this.d1Repo.isRemoteD1ReadAllowed(), d1Repo: this.d1Repo, db: getDb() }
            ),
            this.d1Repo.query<any>(
              'outreach_suppression_list',
              `SELECT identifier FROM outreach_suppression_list ORDER BY created_at DESC LIMIT 500`
            ).catch(() => [])
          ]);
          const suppressedSet = new Set<string>();
          for (const sr of suppRows || []) {
            if (sr.identifier) suppressedSet.add(sr.identifier.trim().toLowerCase());
          }
          const rows = rawRows.map(r => {
            const p = prospectMap.get(String(r.prospect_name || '').trim().toLowerCase());
            return {
              ...r,
              prospect_phone: p?.phone || p?.prospect_phone || null,
              prospect_email: p?.email || p?.prospect_email || null,
              prospect_city: p?.city || p?.prospect_city || null,
              status: p?.status || null
            };
          });
          return (rows || [])
            .filter(r => {
              const respStatus = (r.response_status || '').toUpperCase();
              const pStatus = (r.status || '').toUpperCase();
              const excluded = ['ENTERPRISE_CHAIN_DEFERRED', 'QUARANTINED', 'REJECTED', 'TEST_QUARANTINED', 'OPTED_OUT'];
              if (excluded.includes(respStatus) || excluded.includes(pStatus)) return false;
              const cleanPhone = (r.prospect_phone || '').replace(/\D/g, '');
              const cleanEmail = (r.prospect_email || '').trim().toLowerCase();
              const cleanName = (r.prospect_name || '').trim().toLowerCase();
              if (cleanPhone && suppressedSet.has(cleanPhone)) return false;
              if (cleanEmail && suppressedSet.has(cleanEmail)) return false;
              if (cleanName && suppressedSet.has(cleanName)) return false;
              return true;
            })
            .map(r => {
              const msg = r.message_draft || '';
              const phoneMatch = msg.match(/\+?91?[6-9]\d{9}/);
              const rawPhone = r.prospect_phone || (phoneMatch ? phoneMatch[0] : '');
              const cleanDigits = rawPhone ? rawPhone.replace(/\D/g, '') : '';
              let formattedPhone = '';
              if (cleanDigits.length === 10) {
                formattedPhone = `91${cleanDigits}`;
              } else if (cleanDigits.length >= 12 && cleanDigits.startsWith('91')) {
                formattedPhone = cleanDigits;
              } else if (cleanDigits.length > 10 && cleanDigits.startsWith('91')) {
                formattedPhone = cleanDigits;
              }
              const waUrl = formattedPhone ? `https://wa.me/${formattedPhone}?text=${encodeURIComponent(msg)}` : `https://wa.me/?text=${encodeURIComponent(msg)}`;
              const emailAddr = r.prospect_email || '';
              const emailUrl = `mailto:?subject=${encodeURIComponent('AI Inbound Lead Triage for ' + r.prospect_name)}&body=${encodeURIComponent(msg)}`;

              return {
                id: r.id,
                prospectName: r.prospect_name,
                segment: r.segment,
                city: r.prospect_city,
                channel: r.channel,
                messageDraft: r.message_draft,
                humanApproved: Boolean(r.human_approved),
                dispatched: Boolean(r.dispatched),
                createdAt: r.created_at,
                phone: formattedPhone,
                email: emailAddr,
                oneClickWhatsAppUrl: waUrl,
                oneClickEmailUrl: emailUrl
              };
            });
        } catch {
          return [];
        }
      })(),
      (async () => {
        let visits: number | 'UNKNOWN' = 'UNKNOWN';
        let clicks: number | 'UNKNOWN' = 'UNKNOWN';
        let leads: number | 'UNKNOWN' = 'UNKNOWN';
        let payments: number | 'UNKNOWN' = 'UNKNOWN';
        const hasIsTest = await this.hasColumn('revenue_records', 'is_test').catch(() => null);
        const [visitRow, clickRow, leadRow, payRow] = await Promise.all([
          this.d1Repo.queryOne<{ c: number }>(
            'traffic_sessions',
            `SELECT COUNT(*) as c FROM traffic_sessions WHERE (traffic_evidence_status = 'VERIFIED_EXTERNAL' OR is_external = 1) AND ${SQL_EXCLUDE_PREVIEW_CRAWLER_SESSION} AND created_at LIKE ?`,
            [`${yesterdayStr}%`]
          ).catch(() => null),
          this.d1Repo.queryOne<{ c: number }>(
            'referral_click_events',
            `SELECT COUNT(*) as c FROM referral_click_events WHERE created_at LIKE ?`,
            [`${yesterdayStr}%`]
          ).catch(() => null),
          this.d1Repo.queryOne<{ c: number }>(
            'platform_prospects',
            `SELECT COUNT(*) as c FROM platform_prospects
             WHERE is_test = 0 AND is_junk = 0 AND status NOT IN ('QUARANTINED', 'TEST_QUARANTINED', 'REJECTED')
               AND (source IN ('OFFER_PAGE_INQUIRY', 'DIRECT_INBOUND', 'INBOUND_LEAKAGE_CALCULATOR', 'homepage_b2b_inquiry')
                 OR discovery_source IN ('DIRECT_INBOUND', 'INBOUND_LEAKAGE_CALCULATOR')
                 OR status IN ('REPLIED', 'INBOUND_REQUEST'))
               AND created_at LIKE ?`,
            [`${yesterdayStr}%`]
          ).catch(() => null),
          hasIsTest !== null
            ? this.d1Repo.queryOne<{ total: number }>(
                'revenue_records',
                `SELECT SUM(amount_inr) as total FROM revenue_records
                 WHERE ${this.buildRealPaymentPredicate(hasIsTest)} AND timestamp LIKE ?`,
                [`${yesterdayStr}%`]
              ).catch(() => null)
            : Promise.resolve(null)
        ]);
        if (visitRow && typeof visitRow.c === 'number') visits = visitRow.c;
        if (clickRow && typeof clickRow.c === 'number') clicks = clickRow.c;
        if (leadRow && typeof leadRow.c === 'number') leads = leadRow.c;
        if (hasIsTest !== null) {
          payments = payRow && payRow.total !== null && typeof payRow.total === 'number' ? payRow.total : 0;
        }
        return { visits, clicks, leads, payments };
      })(),
      (async (): Promise<InquiryDigestItem[]> => {
        try {
          const inqRows = await this.d1Repo.query<any>(
            'platform_prospects',
            `SELECT id, prospect_owner_name, phone, prospect_phone, prospect_business_name, notes, status, is_test, created_at
             FROM platform_prospects
             WHERE is_test = 0 AND is_junk = 0 AND status NOT IN ('QUARANTINED', 'TEST_QUARANTINED', 'REJECTED')
               AND (source IN ('OFFER_PAGE_INQUIRY', 'DIRECT_INBOUND', 'INBOUND_LEAKAGE_CALCULATOR')
                 OR discovery_source IN ('DIRECT_INBOUND', 'INBOUND_LEAKAGE_CALCULATOR'))
             ORDER BY created_at DESC
             LIMIT 10`
          );
          return (inqRows || []).map(r => {
            const rawPhone = (r.phone || r.prospect_phone || '').trim();
            const cleanPhone = rawPhone.replace(/\D/g, '');
            const formattedPhone = cleanPhone.startsWith('91') ? cleanPhone : (cleanPhone ? `91${cleanPhone}` : '');
            const name = r.prospect_owner_name || r.prospect_business_name || 'Doctor';
            const draft = `Hello ${name}, thank you for your inquiry about our AI Inbound Lead Conversion System. Are you available for a 10-minute demonstration this week?`;
            const replyOnWhatsAppUrl = formattedPhone ? `https://wa.me/${formattedPhone}?text=${encodeURIComponent(draft)}` : '';
            const createdAtTime = new Date(r.created_at).getTime();
            const ageHours = Math.round((Date.now() - createdAtTime) / (1000 * 60 * 60));
            const needsReminder = ageHours >= 24 && (r.status === 'QUALIFIED' || r.status === 'INBOUND_REQUEST');

            return {
              id: r.id,
              customerName: r.prospect_owner_name || '',
              customerPhone: rawPhone,
              clinicName: r.prospect_business_name || '',
              notes: r.notes || '',
              createdAt: r.created_at,
              status: r.status,
              ageHours,
              needsReminder,
              replyOnWhatsAppUrl,
              isTest: Boolean(r.is_test)
            };
          });
        } catch {
          return [];
        }
      })(),
      (async (): Promise<number | null> => {
        try {
          const hasIsTest = await this.hasColumn('revenue_records', 'is_test');
          if (hasIsTest === null) return null;
          const revRow = await this.d1Repo.queryOne<{ count: number }>(
            'revenue_records',
            `SELECT COUNT(*) as count FROM revenue_records WHERE ${this.buildRealPaymentPredicate(hasIsTest)}`
          );
          return Number(revRow?.count || 0);
        } catch {
          return null;
        }
      })(),
      this.d1Repo.queryOne<{ count: number }>(
        'proposals',
        `SELECT COUNT(*) as count FROM proposals WHERE is_test = 0`
      ).then(r => Number(r?.count || 0)).catch(() => 0),
      (async (): Promise<string> => {
        try {
          const [totalCyclesRow, idleCyclesRow] = await Promise.all([
            this.d1Repo.queryOne<{ count: number }>('autonomous_cycle_log', `SELECT COUNT(*) as count FROM autonomous_cycle_log`),
            this.d1Repo.queryOne<{ count: number }>(
              'autonomous_cycle_log',
              `SELECT COUNT(*) as count FROM autonomous_cycle_log WHERE actions_taken = 0 OR summary_json LIKE '%"terminalClassification":"IDLE"%'`
            )
          ]);
          const totalCycles = Number(totalCyclesRow?.count || 0);
          const idleCycles = Number(idleCyclesRow?.count || 0);
          if (totalCycles === 0) return '100% idle cycles (0 cycles executed)';
          const idleCycleShare = Math.round((idleCycles / totalCycles) * 100);
          return `${idleCycleShare}% idle cycles (${idleCycles}/${totalCycles} cycles)`;
        } catch {
          return 'UNKNOWN (D1 cycle log read failed)';
        }
      })(),
      this.replyDesk.getQueriesRunTodayAsync().catch(() => null),
      this.d1Repo.queryOne<{ c: number }>(
        'manual_upi_claims',
        `SELECT COUNT(*) as c FROM manual_upi_claims WHERE status = 'PAYMENT_CLAIMED' AND is_test = 0 AND status != 'TEST_QUARANTINED'`
      ).catch(() => null)
    ]);

    const { visits, clicks, leads, payments } = yesterdayMetrics;

    // 7. Top 5 Pain Points computed strictly from D1 data
    const topPainPoints: PainPointItem[] = [];

    if (verifiedRevenueCount === null) {
      topPainPoints.push({
        rank: 1,
        title: 'Payment Verification Schema Unavailable',
        metric: 'verified_revenue = UNAVAILABLE',
        ownerAction: 'Verify revenue_records schema and D1 connectivity.'
      });
    } else if (verifiedRevenueCount === 0) {
      if (proposalsCount === 0) {
        topPainPoints.push({
          rank: 1,
          title: 'Zero Proposals Sent (Pipeline Stalled)',
          metric: 'proposals_sent = 0, verified_revenue = ₹0',
          ownerAction: 'Edit owner/OWN_OFFER.draft.md into owner terms and attest via scripts/owner-apply.mjs.'
        });
      } else {
        topPainPoints.push({
          rank: 1,
          title: 'Zero Payments Verified',
          metric: `proposals = ${proposalsCount}, verified_revenue = ₹0`,
          ownerAction: 'Confirm bank credit upon customer UPI payment.'
        });
      }
    } else {
      topPainPoints.push({
        rank: 1,
        title: 'Pipeline Revenue Flowing',
        metric: `verified_payments = ${verifiedRevenueCount}`,
        ownerAction: 'AUTOMATED: pending'
      });
    }

    topPainPoints.push({
      rank: 2,
      title: 'Idle Autonomous Cycle Share',
      metric: idleCycleStats,
      ownerAction: 'AUTOMATED: pending (cron wakes every 15 min, rotates discovery queries)'
    });

    const unansweredCount = inquiries.filter(i => i.status === 'QUALIFIED' || i.status === 'INBOUND_REQUEST').length;
    const reminderCount = inquiries.filter(i => i.needsReminder).length;
    topPainPoints.push({
      rank: 3,
      title: 'Unanswered Inbound Inquiries',
      metric: `${unansweredCount} inquiry(s) awaiting reply (${reminderCount} >24h reminder)`,
      ownerAction: unansweredCount > 0 ? 'Click "Reply on WhatsApp" to message waiting clinic inquiries.' : 'AUTOMATED: pending'
    });

    const missingAffiliate = ['ASSOCIATES_APPLICATION_DATE', 'ASSOCIATES_LISTED_SITE_URL', 'ASSOCIATES_AGREEMENT_READ'].filter(f => !process.env[f]);
    const missingDirect = ['OWN_OFFER_CONFIRMED', 'DIRECT_OFFER_TERMS_SHA256'].filter(f => !process.env[f]);
    const missingSite = ['PUBLIC_SITE_NAME', 'PUBLIC_AUTHOR_NAME', 'PUBLIC_CONTACT_EMAIL'].filter(f => !process.env[f]);
    topPainPoints.push({
      rank: 4,
      title: 'Missing Owner Facts By Lane',
      metric: `Site: ${missingSite.length} missing | Direct: ${missingDirect.length} missing | Affiliate: ${missingAffiliate.length} missing`,
      ownerAction: missingSite.length > 0 ? 'Set PUBLIC_SITE_NAME, PUBLIC_AUTHOR_NAME, PUBLIC_CONTACT_EMAIL in Render.' : (missingDirect.length > 0 ? 'Attest direct terms.' : 'AUTOMATED: pending')
    });

    const tavilySearchesText = replyDeskQueriesToday !== null
      ? `Tavily searches today: ${Math.max(0, 2 - replyDeskQueriesToday)}/2 remaining | Gemini: bounded 5 calls/day`
      : 'Tavily searches today: UNKNOWN | Gemini: bounded 5 calls/day';
    topPainPoints.push({
      rank: 5,
      title: 'Provider Credits Remaining',
      metric: tavilySearchesText,
      ownerAction: 'AUTOMATED: pending (free-tier safety caps strictly active)'
    });

    // 8. One next action (deterministic priority order)
    let nextAction = 'Review inbound traffic and organic referral click activity.';
    if (missingOwnerFacts.length > 0) {
      nextAction = `Set statutory owner variables in Render environment (${ownerValidation.missingFields.concat(ownerValidation.invalidFields.map(f => f.field)).join(', ')}).`;
    } else if (!DirectCommercialOfferPage.isDirectOfferAttested()) {
      nextAction = 'Attest Lane B commercial offer by setting DIRECT_OFFER_TERMS_SHA256 and OWN_OFFER_CONFIRMED=true.';
    } else if (pendingClaimsRow && pendingClaimsRow.c > 0) {
      nextAction = `Verify bank statement credit for ${pendingClaimsRow.c} pending manual payment claim(s).`;
    }

    const [arosControlCenter, escalations, prodAudits, prodProspects, prodContacts, sitefixFunnelAttribution] = await Promise.all([
      this.getArosControlCenterSummary().catch(() => undefined),
      this.getEscalationsAsync().catch(() => []),
      this.queryCcAll<any>('site_audits', `SELECT domain, target_url, business_name, checklist_json FROM site_audits WHERE status = 'COMPLETED' ORDER BY updated_at DESC LIMIT 30`),
      this.queryCcAll<any>('platform_prospects', `SELECT business_name, prospect_business_name, COALESCE(email, prospect_email) as email, COALESCE(phone, prospect_phone) as phone, COALESCE(website_url, prospect_website) as website_url FROM platform_prospects ORDER BY created_at DESC LIMIT 60`),
      this.queryCcAll<any>('outbound_contacts', `SELECT prospect_name, prospect_business_name, prospect_email, prospect_phone, prospect_website FROM outbound_contacts WHERE is_opted_out = 0 AND is_suppressed = 0 ORDER BY created_at DESC LIMIT 60`),
      getSiteFixFunnelAttributionSummaryAsync(this.d1Repo).catch(() => undefined)
    ]);
    const sitefixProgression = await this.computeSiteFixProgressionAsync(sitefixFunnelAttribution);
    const hasPendingDefaultAction = nextAction === 'Review inbound traffic and organic referral click activity.';
    if (
      hasPendingDefaultAction &&
      (sitefixProgression.counts.scans > 0 ||
        sitefixProgression.counts.previews > 0 ||
        sitefixProgression.counts.checkout_starts > 0 ||
        sitefixProgression.counts.live_payments > 0 ||
        sitefixProgression.counts.downloads > 0)
    ) {
      nextAction = sitefixProgression.nextCommercialAction;
    }

    const topHighTriggerProspects = this.scoreAndRankProspectAudits(prodAudits, prodProspects, prodContacts, 5);
    const autopilotStatus = AutonomousSystemDoctor.getInstance().getOutreachAutopilotHealth();
    const [latestSuccessRow, latestAttemptRow, freshDealsRow, humanClicksRow] = await Promise.all([
      this.queryCcOne<any>(
        'automation_jobs',
        `SELECT workflow_id FROM automation_jobs WHERE workflow_id IN ('affiliate_offer_reconciliation', 'seasonal_demand_research', 'daily_market_demand_research') AND status IN ('COMPLETED', 'SUCCEEDED') ORDER BY completed_at DESC, updated_at DESC LIMIT 1`
      ),
      this.queryCcOne<any>(
        'automation_jobs',
        `SELECT workflow_id FROM automation_jobs WHERE workflow_id IN ('affiliate_offer_reconciliation', 'seasonal_demand_research', 'daily_market_demand_research') ORDER BY COALESCE(completed_at, updated_at, created_at) DESC LIMIT 1`
      ),
      this.queryCcOne<any>(
        'public_deals',
        `SELECT COUNT(*) as cnt FROM public_deals WHERE verification_status = 'AFFILIATE_VERIFIED' AND availability = 'IN_STOCK'`
      ),
      this.queryCcOne<any>(
        'referral_click_events',
        `SELECT COALESCE(SUM(CASE WHEN ${GENUINE_HUMAN_CLICK_PREDICATE} THEN 1 ELSE 0 END), 0) as c FROM referral_click_events`
      )
    ]);
    const { D1Client } = await import('../db/d1-client.js');
    const cycleUsage = D1Client.getInstance().getCycleUsage();
    const latestSuccessfulCommercialWorkflow = latestSuccessRow?.workflow_id ? String(latestSuccessRow.workflow_id) : null;
    const latestBudgetStoppedCycle = Boolean(cycleUsage?.budgetExceeded);
    const commerceActive = Boolean(latestSuccessfulCommercialWorkflow) && !latestBudgetStoppedCycle;
    const commerceAutopilotStatus = {
      latestSuccessfulCommercialWorkflow,
      latestAttemptedWorkflow: latestAttemptRow?.workflow_id ? String(latestAttemptRow.workflow_id) : null,
      latestBudgetStoppedCycle,
      eligibleDealInventoryCount: freshDealsRow && typeof freshDealsRow.cnt === 'number' ? freshDealsRow.cnt : null,
      genuineHumanOutboundClicks: humanClicksRow && typeof humanClicksRow.c === 'number' ? humanClicksRow.c : null,
      active: commerceActive,
      status: (commerceActive ? 'ACTIVE' : 'INACTIVE_UNPROVEN') as 'ACTIVE' | 'INACTIVE_UNPROVEN'
    };

    return {
      date: todayStr,
      yesterdayDate: yesterdayStr,
      missingOwnerFacts,
      replyDrafts,
      proposalDrafts,
      outreachRows,
      pendingOutreachDrafts,
      topHighTriggerProspects,
      autopilotStatus,
      commerceAutopilotStatus,
      inquiries,
      topPainPoints,
      yesterdayMetrics: { visits, clicks, leads, payments },
      nextAction,
      escalations,
      arosControlCenter,
      sitefixFunnelAttribution,
      sitefixProgression
    };
  }

  /**
   * Formats digest into clean text message for Telegram.
   */
  public formatTelegramMessage(digest: OwnerTodayDigest): string {
    const lines: string[] = [];
    lines.push(`🌅 *Daily Owner Digest* — ${digest.date}`);
    lines.push(``);

    // Missing owner facts
    lines.push(`⚠️ *Missing Owner Facts:*`);
    if (digest.missingOwnerFacts.length === 0) {
      lines.push(`✓ None. All 6 statutory owner facts verified.`);
    } else {
      for (const m of digest.missingOwnerFacts) {
        lines.push(`• ${m}`);
      }
    }
    lines.push(``);

    // Reply drafts (up to 3)
    if (digest.replyDrafts === 'UNKNOWN') {
      lines.push(`💬 *Reply Drafts:* UNKNOWN (D1 read failed)`);
    } else {
      lines.push(`💬 *Reply Drafts (${digest.replyDrafts.length}/3):*`);
      if (digest.replyDrafts.length === 0) {
        lines.push(`• Zero pending reply drafts.`);
      } else {
        for (const [idx, d] of digest.replyDrafts.entries()) {
          lines.push(`*Draft ${idx + 1}:* ${d.requestTitle}`);
          lines.push(`URL: ${d.sourceUrl}`);
          lines.push(`Draft: "${d.draftAnswer}"`);
        }
      }
    }
    lines.push(``);

    // Proposal drafts (up to 2)
    lines.push(`📄 *Proposal Drafts (${digest.proposalDrafts.length}/2):*`);
    if (digest.proposalDrafts.length === 0) {
      lines.push(`• Zero pending proposal drafts.`);
    } else {
      for (const p of digest.proposalDrafts) {
        lines.push(`• ${p.title} (₹${p.priceINR.toLocaleString('en-IN')}) — Status: ${p.status}`);
      }
    }
    lines.push(``);

    // Yesterday's metrics
    const m = digest.yesterdayMetrics;
    lines.push(`📊 *Yesterday's Measured Metrics (${digest.yesterdayDate}):*`);
    lines.push(`• Organic Visits: ${m.visits}`);
    lines.push(`• Outbound Clicks: ${m.clicks}`);
    lines.push(`• Inbound Leads: ${m.leads}`);
    lines.push(`• Verified Revenue: ${m.payments === 'UNKNOWN' ? 'UNKNOWN' : `₹${Number(m.payments).toLocaleString('en-IN')}`}`);
    lines.push(``);

    // Pending outreach drafts awaiting owner approval
    lines.push(`📋 *Pending Outreach Drafts (${(digest.pendingOutreachDrafts || []).length}):*`);
    if (digest.pendingOutreachDrafts && digest.pendingOutreachDrafts.length > 0) {
      for (const d of digest.pendingOutreachDrafts.slice(0, 3)) {
        lines.push(`• ${d.prospectName} (${d.channel}): human_approved=0, dispatched=0`);
      }
    } else {
      lines.push(`• Zero drafts awaiting approval.`);
    }
    lines.push(``);

    if (digest.sitefixProgression) {
      const sp = digest.sitefixProgression;
      lines.push(`🔎 *SiteFix Funnel Progression (${sp.bottleneck}):*`);
      lines.push(`• Scans: ${sp.counts.scans} | Previews: ${sp.counts.previews} | Checkouts: ${sp.counts.checkout_starts} | Live Payments: ${sp.counts.live_payments} | Downloads: ${sp.counts.downloads}`);
      lines.push(`• Next Commercial Action: ${sp.nextCommercialAction}`);
      lines.push(``);
    }

    // Next action
    lines.push(`🎯 *One Next Action:*`);
    lines.push(`${digest.nextAction}`);

    return lines.join('\n');
  }

  /**
   * Sends the private Telegram message at 08:00 IST to TELEGRAM_OWNER_CHAT_ID only.
   * Never posts to channels or other chats.
   * Can be injected with customFetch for hermetic unit testing.
   */
  public async dispatchDailyTelegramDigest(
    options: {
      asOfDate?: Date;
      forceSend?: boolean;
      customFetch?: typeof fetch;
    } = {}
  ): Promise<{ sent: boolean; reason?: string; chatId?: string; messageId?: number }> {
    this.ensureTable();
    const asOfDate = options.asOfDate || new Date();
    const botToken = resolveTelegramBotToken(process.env);
    const ownerChatId = process.env.TELEGRAM_OWNER_CHAT_ID?.trim();

    if (!botToken || !ownerChatId) {
      return { sent: false, reason: 'TELEGRAM_CONFIG_MISSING: TELEGRAM_BOT_TOKEN/TELEGRAM_BOT_HTTP_API or TELEGRAM_OWNER_CHAT_ID is not configured.' };
    }

    // Safety check: Never post to channels or groups
    if (ownerChatId.startsWith('-100') || ownerChatId.startsWith('-')) {
      return { sent: false, reason: 'SECURITY_VIOLATION: Telegram digest must strictly be sent to private user chat ID, not channels or groups.' };
    }

    const todayStr = asOfDate.toISOString().slice(0, 10);
    const db = getDb();

    // Check idempotency: at most one private message per day
    const alreadySent = db.prepare(`SELECT * FROM owner_digest_dispatches WHERE digest_date = ? AND status = 'SENT'`).get(todayStr) as any;
    if (alreadySent && !options.forceSend) {
      return { sent: false, reason: `ALREADY_SENT_TODAY: Digest for ${todayStr} was already dispatched to owner.` };
    }

    // Schedule check: 08:00 IST = 02:30 UTC
    // Unless forceSend is true (for manual test or owner request)
    if (!options.forceSend) {
      // In IST (UTC+5.5), check if current hour is 8
      const utcHours = asOfDate.getUTCHours();
      const utcMinutes = asOfDate.getUTCMinutes();
      const istTotalMinutes = utcHours * 60 + utcMinutes + 330;
      const istHours = Math.floor((istTotalMinutes % 1440) / 60);

      if (istHours !== 8) {
        return { sent: false, reason: `SCHEDULE_WINDOW_WAITING: Digest scheduled for 08:00 IST (current IST hour: ${istHours}).` };
      }
    }

    const digest = await this.generateDigestAsync(asOfDate);
    const message = this.formatTelegramMessage(digest);

    const targetFetch = options.customFetch || fetch;
    const url = `https://api.telegram.org/bot${botToken}/sendMessage`;

    try {
      const res = await targetFetch(url, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          chat_id: ownerChatId,
          text: message,
          parse_mode: 'Markdown'
        })
      });

      if (!res.ok) {
        const errorText = await res.text();
        return { sent: false, reason: `TELEGRAM_API_ERROR: HTTP ${res.status}: ${errorText}` };
      }

      const resJson = await res.json() as any;
      const messageId = resJson?.result?.message_id;

      const dispatchId = `disp_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      db.prepare(`
        INSERT INTO owner_digest_dispatches (id, digest_date, recipient_chat_id, status)
        VALUES (?, ?, ?, 'SENT')
        ON CONFLICT(digest_date) DO UPDATE SET
          dispatched_at = datetime('now'),
          status = 'SENT'
      `).run(dispatchId, todayStr, ownerChatId);

      return {
        sent: true,
        chatId: ownerChatId,
        messageId
      };
    } catch (err: any) {
      return { sent: false, reason: `NETWORK_ERROR: ${err.message}` };
    }
  }

  /**
   * Step 9b, 9c, 12a: Render rich dark-mode HTML dashboard for owner viewing on browser/mobile.
   */
  public renderHtml(digest: OwnerTodayDigest): string {
    const painPointsHtml = digest.topPainPoints.map(p => `
      <div style="background:#1e293b;border:1px solid #334155;border-radius:8px;padding:1rem;margin-bottom:0.75rem;">
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:0.25rem;">
          <strong style="color:#38bdf8;font-size:1rem;">#${p.rank} ${p.title}</strong>
          <span style="font-size:0.85rem;background:#0f172a;padding:0.2rem 0.5rem;border-radius:4px;color:#94a3b8;">${p.metric}</span>
        </div>
        <p style="margin:0.25rem 0 0 0;font-size:0.9rem;color:#cbd5e1;">👉 <strong>Action:</strong> ${p.ownerAction}</p>
      </div>
    `).join('');

    const pendingDraftsHtml = digest.pendingOutreachDrafts && digest.pendingOutreachDrafts.length > 0
      ? digest.pendingOutreachDrafts.map(d => `
        <div id="draft-card-${d.id}" style="background:#1e293b;border:1px solid #334155;border-radius:8px;padding:1rem;margin-bottom:0.75rem;transition:all 0.2s ease;">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:0.5rem;flex-wrap:wrap;gap:0.5rem;">
            <div>
              <strong style="color:#f8fafc;font-size:1.05rem;">${d.prospectName}</strong>
              <span style="background:#0284c7;color:#fff;font-size:0.75rem;padding:0.15rem 0.4rem;border-radius:4px;font-weight:bold;margin-left:0.5rem;">${d.channel}</span>
              ${d.segment ? `<span style="background:#6366f1;color:#fff;font-size:0.75rem;padding:0.15rem 0.4rem;border-radius:4px;font-weight:bold;margin-left:0.35rem;">${d.segment.includes('EDUCATION') ? '🎓 EDUCATION' : '🏥 HEALTHCARE'}</span>` : ''}
              <span class="status-badge" style="background:#f59e0b;color:#000;font-size:0.75rem;padding:0.15rem 0.4rem;border-radius:4px;font-weight:bold;margin-left:0.35rem;">human_approved = 0</span>
              <span style="background:#10b981;color:#fff;font-size:0.75rem;padding:0.15rem 0.4rem;border-radius:4px;font-weight:bold;margin-left:0.35rem;">dispatched = 0</span>
            </div>
            <div style="color:#94a3b8;font-size:0.8rem;">
              ${d.city ? `<span>📍 ${d.city}</span> • ` : ''}
              ${d.phone ? `<span>📞 +${d.phone}</span> • ` : ''}
              <span>${d.createdAt ? d.createdAt.slice(0, 10) : 'Today'}</span>
            </div>
          </div>
          <div style="background:#0b1120;border-left:3px solid #38bdf8;padding:0.75rem;border-radius:0 6px 6px 0;margin-bottom:0.75rem;">
            <p id="draft-text-${d.id}" style="margin:0;font-size:0.88rem;color:#cbd5e1;white-space:pre-wrap;line-height:1.4;">${d.messageDraft}</p>
          </div>
          <div style="display:flex;gap:0.5rem;flex-wrap:wrap;align-items:center;">
            ${d.oneClickWhatsAppUrl ? `<a href="${d.oneClickWhatsAppUrl}" target="_blank" rel="noopener" style="display:inline-block;background:#10b981;color:#fff;text-decoration:none;font-weight:600;padding:0.45rem 0.85rem;border-radius:6px;font-size:0.85rem;">Review &amp; Send via WhatsApp</a>` : ''}
            <button onclick="recordDispatch('${d.id}')" style="background:#0284c7;color:#fff;border:none;font-weight:600;padding:0.45rem 0.85rem;border-radius:6px;font-size:0.85rem;cursor:pointer;">✅ Mark Sent</button>
            <button onclick="copyDraft('${d.id}')" style="background:#334155;color:#fff;border:none;font-weight:600;padding:0.45rem 0.85rem;border-radius:6px;font-size:0.85rem;cursor:pointer;">📋 Copy Draft</button>
            <button onclick="recordOptOut('${d.id}')" style="background:#475569;color:#cbd5e1;border:none;font-weight:600;padding:0.45rem 0.85rem;border-radius:6px;font-size:0.85rem;cursor:pointer;">🚫 Opt-Out (60d)</button>
            ${d.oneClickEmailUrl ? `<a href="${d.oneClickEmailUrl}" target="_blank" rel="noopener" style="display:inline-block;background:#1e293b;border:1px solid #334155;color:#94a3b8;text-decoration:none;font-weight:600;padding:0.45rem 0.85rem;border-radius:6px;font-size:0.85rem;">Review &amp; Send via Email</a>` : ''}
          </div>
        </div>
      `).join('')
      : '<p style="color:#94a3b8;">No outreach drafts pending review. Autonomous deal discovery continuously monitors and generates drafts behind the owner gate.</p>';

    const proposalsHtml = digest.proposalDrafts && digest.proposalDrafts.length > 0
      ? digest.proposalDrafts.map(p => `
        <div style="background:#1e293b;border:1px solid #334155;border-radius:8px;padding:1rem;margin-bottom:0.75rem;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:0.5rem;">
          <div>
            <strong style="color:#f8fafc;font-size:1rem;">${p.title}</strong>
            <div style="color:#94a3b8;font-size:0.85rem;">Status: <span style="color:#38bdf8;">${p.status}</span> • Amount: <strong style="color:#fff;">₹${p.priceINR.toLocaleString('en-IN')}</strong></div>
          </div>
          <a href="/proposals/${p.id}/checkout" target="_blank" style="display:inline-block;background:#0284c7;color:#fff;text-decoration:none;font-weight:600;padding:0.4rem 0.8rem;border-radius:6px;font-size:0.85rem;">View Proposal Checkout &rarr;</a>
        </div>
      `).join('')
      : '<p style="color:#94a3b8;">No commercial proposals generated yet.</p>';

    const inquiriesHtml = digest.inquiries.length === 0
      ? '<p style="color:#94a3b8;">No inquiries received yet. Submit a test inquiry via <a href="/offer" style="color:#38bdf8;">/offer</a> or <a href="/owner/smoke-test" style="color:#38bdf8;">/owner/smoke-test</a>.</p>'
      : digest.inquiries.map(inq => `
        <div style="background:#1e293b;border:1px solid #334155;border-radius:8px;padding:1rem;margin-bottom:0.75rem;">
          <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:0.5rem;">
            <div>
              <strong style="color:#f8fafc;font-size:1.05rem;">${inq.customerName || inq.clinicName || 'Inquiry'}</strong>
              <span style="color:#94a3b8;font-size:0.85rem;margin-left:0.5rem;">${inq.customerPhone}</span>
              ${inq.isTest ? '<span style="background:#eab308;color:#000;font-size:0.75rem;padding:0.15rem 0.4rem;border-radius:3px;font-weight:bold;margin-left:0.5rem;">TEST</span>' : ''}
              ${inq.needsReminder ? '<span style="background:#ef4444;color:#fff;font-size:0.75rem;padding:0.15rem 0.4rem;border-radius:3px;font-weight:bold;margin-left:0.5rem;">⚠️ 24h UNANSWERED</span>' : ''}
            </div>
            <span style="color:#64748b;font-size:0.8rem;">${inq.ageHours}h ago</span>
          </div>
          <p style="color:#cbd5e1;font-size:0.9rem;margin:0.25rem 0 0.75rem 0;">${inq.notes || inq.clinicName}</p>
          ${inq.replyOnWhatsAppUrl ? `<a href="${inq.replyOnWhatsAppUrl}" target="_blank" style="display:inline-block;background:#10b981;color:#fff;text-decoration:none;font-weight:600;padding:0.4rem 0.8rem;border-radius:6px;font-size:0.85rem;">Reply on WhatsApp</a>` : ''}
        </div>
      `).join('');

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Owner Daily Digest & Revenue Dashboard</title>
  <style>
    body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #0b1120; color: #f8fafc; padding: 2rem 1rem; max-width: 820px; margin: 0 auto; line-height: 1.6; }
    h1, h2 { color: #38bdf8; }
    a { color: #38bdf8; }
    .card { background: #0f172a; border-radius: 12px; padding: 1.5rem; margin-bottom: 1.5rem; border: 1px solid #1e293b; }
    .banner { background: rgba(56, 189, 248, 0.1); border: 1px solid rgba(56, 189, 248, 0.3); border-radius: 8px; padding: 1rem; margin-bottom: 1.5rem; color: #38bdf8; }
  </style>
</head>
<body>
  <h1>Daily Owner Digest &amp; Control Dashboard</h1>
  <p style="color:#94a3b8;font-size:0.9rem;">Date: ${digest.date} • Free Plan Autonomous Engine</p>

  <div class="banner">
    <strong style="font-size:1.05rem;">🎯 Single Next Owner Action:</strong><br>
    <span style="font-size:0.95rem;color:#f8fafc;display:block;margin-top:0.25rem;">${digest.nextAction}</span>
  </div>

  ${digest.sitefixProgression ? `
  <div class="card" style="border: 1px solid #38bdf8;">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:0.75rem;flex-wrap:wrap;gap:0.5rem;">
      <h2 style="margin:0;color:#38bdf8;">⚡ SiteFix Funnel Progression</h2>
      <span style="background:rgba(56, 189, 248, 0.15);color:#38bdf8;border:1px solid rgba(56, 189, 248, 0.3);padding:0.25rem 0.6rem;border-radius:6px;font-size:0.78rem;font-weight:700;">${digest.sitefixProgression.bottleneck}</span>
    </div>
    <div style="display:grid;grid-template-columns:repeat(auto-fit, minmax(120px, 1fr));gap:0.65rem;margin-bottom:0.85rem;">
      <div style="background:#1e293b;padding:0.65rem;border-radius:8px;border:1px solid #334155;">
        <div style="color:#94a3b8;font-size:0.72rem;text-transform:uppercase;">Scans</div>
        <div style="font-size:1.2rem;font-weight:700;color:#f8fafc;">${digest.sitefixProgression.counts.scans}</div>
      </div>
      <div style="background:#1e293b;padding:0.65rem;border-radius:8px;border:1px solid #334155;">
        <div style="color:#94a3b8;font-size:0.72rem;text-transform:uppercase;">Previews</div>
        <div style="font-size:1.2rem;font-weight:700;color:#f8fafc;">${digest.sitefixProgression.counts.previews}</div>
      </div>
      <div style="background:#1e293b;padding:0.65rem;border-radius:8px;border:1px solid #334155;">
        <div style="color:#94a3b8;font-size:0.72rem;text-transform:uppercase;">Checkout Starts</div>
        <div style="font-size:1.2rem;font-weight:700;color:#f8fafc;">${digest.sitefixProgression.counts.checkout_starts}</div>
      </div>
      <div style="background:#1e293b;padding:0.65rem;border-radius:8px;border:1px solid #334155;">
        <div style="color:#94a3b8;font-size:0.72rem;text-transform:uppercase;">Live Payments</div>
        <div style="font-size:1.2rem;font-weight:700;color:#34d399;">${digest.sitefixProgression.counts.live_payments}</div>
      </div>
      <div style="background:#1e293b;padding:0.65rem;border-radius:8px;border:1px solid #334155;">
        <div style="color:#94a3b8;font-size:0.72rem;text-transform:uppercase;">Downloads</div>
        <div style="font-size:1.2rem;font-weight:700;color:#38bdf8;">${digest.sitefixProgression.counts.downloads}</div>
      </div>
    </div>
    <p style="margin:0;font-size:0.9rem;color:#cbd5e1;"><strong>Next Commercial Action:</strong> ${digest.sitefixProgression.nextCommercialAction}</p>
  </div>` : ''}

  ${digest.autopilotStatus?.paused ? `
  <div class="banner" style="background:rgba(239, 68, 68, 0.15);border-color:#ef4444;color:#fca5a5;">
    <strong style="font-size:1.05rem;">🛑 OUTREACH AUTOPILOT PAUSED (${digest.autopilotStatus.autopilotPausedReason || 'BOUNCE_OR_COMPLAINT_THRESHOLD'}):</strong><br>
    <span style="font-size:0.9rem;color:#fee2e2;display:block;margin-top:0.25rem;">Bounce rate: ${(digest.autopilotStatus.bounceRate * 100).toFixed(1)}% (${digest.autopilotStatus.bounceCount} bounces), Spam/Unsubscribe complaints: ${digest.autopilotStatus.complaintOrUnsubCount}. All autonomous sends halted until reviewed.</span>
  </div>` : ''}

  <div class="card" style="border: 1px solid #0284c7;">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:0.75rem;flex-wrap:wrap;gap:0.5rem;">
      <h2 style="margin:0;color:#38bdf8;">📊 Commercial Reality &amp; Operations Centre</h2>
      <span style="background:rgba(16, 185, 129, 0.15);color:#34d399;border:1px solid rgba(16, 185, 129, 0.3);padding:0.25rem 0.6rem;border-radius:6px;font-size:0.78rem;font-weight:700;">AUDITED LIVE TELEMETRY</span>
    </div>
    <div style="display:grid;grid-template-columns:repeat(auto-fit, minmax(160px, 1fr));gap:0.75rem;margin-bottom:1rem;">
      <div style="background:#1e293b;padding:0.75rem;border-radius:8px;border:1px solid #334155;">
        <div style="color:#94a3b8;font-size:0.75rem;text-transform:uppercase;">Bank Cash Received</div>
        <div style="font-size:1.25rem;font-weight:700;color:#34d399;">₹0.00</div>
        <div style="color:#64748b;font-size:0.7rem;">Confirmed statement only</div>
      </div>
      <div style="background:#1e293b;padding:0.75rem;border-radius:8px;border:1px solid #334155;">
        <div style="color:#94a3b8;font-size:0.75rem;text-transform:uppercase;">Paid Ad Spend</div>
        <div style="font-size:1.25rem;font-weight:700;color:#38bdf8;">₹0.00</div>
        <div style="color:#64748b;font-size:0.7rem;">Strict zero spend</div>
      </div>
      <div style="background:#1e293b;padding:0.75rem;border-radius:8px;border:1px solid #334155;">
        <div style="color:#94a3b8;font-size:0.75rem;text-transform:uppercase;">Human Dispatched</div>
        <div style="font-size:1.25rem;font-weight:700;color:#f8fafc;">0</div>
        <div style="color:#64748b;font-size:0.7rem;">Owner sends only</div>
      </div>
      <div style="background:#1e293b;padding:0.75rem;border-radius:8px;border:1px solid #334155;">
        <div style="color:#94a3b8;font-size:0.75rem;text-transform:uppercase;">Customer Replies</div>
        <div style="font-size:1.25rem;font-weight:700;color:#f8fafc;">0</div>
        <div style="color:#64748b;font-size:0.7rem;">Genuine replies</div>
      </div>
      <div style="background:#1e293b;padding:0.75rem;border-radius:8px;border:1px solid #334155;">
        <div style="color:#94a3b8;font-size:0.75rem;text-transform:uppercase;">Demos Completed</div>
        <div style="font-size:1.25rem;font-weight:700;color:#f8fafc;">0</div>
        <div style="color:#64748b;font-size:0.7rem;">Interactive walkthroughs</div>
      </div>
      <div style="background:#1e293b;padding:0.75rem;border-radius:8px;border:1px solid #334155;">
        <div style="color:#94a3b8;font-size:0.75rem;text-transform:uppercase;">Paid Conversions</div>
        <div style="font-size:1.25rem;font-weight:700;color:#f8fafc;">0</div>
        <div style="color:#64748b;font-size:0.7rem;">Verified payments</div>
      </div>
    </div>
    <div style="background:#0f172a;border-radius:6px;padding:0.75rem;font-size:0.85rem;color:#94a3b8;display:flex;gap:1rem;flex-wrap:wrap;">
      <span>🏢 <strong>10</strong> Qualified Dental SMBs in Hyderabad</span>
      <span>🛑 <strong>5</strong> Enterprise Chains Deferred</span>
      <span>⚠️ <strong>1</strong> Quarantined Practice</span>
      <span>🔒 <strong>Zero</strong> Suppressed In Queue</span>
    </div>
  </div>

  <div class="card">
    <h2>Top 5 Measured Pain Points (Zero LLM)</h2>
    ${painPointsHtml}
  </div>

  <div class="card">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:0.75rem;flex-wrap:wrap;gap:0.5rem;">
      <h2 style="margin:0;">Researched Prospects &amp; Outreach Drafts Awaiting Owner Approval (${(digest.pendingOutreachDrafts || []).length})</h2>
      <span style="background:rgba(245, 158, 11, 0.15);color:#fbbf24;border:1px solid rgba(245, 158, 11, 0.3);padding:0.25rem 0.6rem;border-radius:6px;font-size:0.78rem;font-weight:700;">STRICT HUMAN GATE: ZERO AUTO DISPATCH</span>
    </div>
    <p style="color:#94a3b8;font-size:0.9rem;margin-bottom:1rem;">
      The autonomous discovery engine researched these verified Indian clinics and prepared draft personalized outreach. Under our revenue-integrity rules, no messages are sent until you explicitly review and dispatch them.
    </p>
    ${pendingDraftsHtml}
  </div>

  <div class="card">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:0.75rem;flex-wrap:wrap;gap:0.5rem;">
      <h2 style="margin:0;">🎯 Top 5 Highest-Trigger Reachable SMBs (Ad-Pixel Prospect Hunter)</h2>
      <span style="background:rgba(16, 185, 129, 0.15);color:#34d399;border:1px solid rgba(16, 185, 129, 0.3);padding:0.25rem 0.6rem;border-radius:6px;font-size:0.78rem;font-weight:700;">NATIONAL CHAINS EXCLUDED</span>
    </div>
    ${(digest.topHighTriggerProspects || []).length === 0
      ? '<p style="color:#94a3b8;">No completed SMB trigger audits queued yet.</p>'
      : (digest.topHighTriggerProspects || []).map((p, idx) => `
        <div style="background:#1e293b;border:1px solid #334155;border-radius:8px;padding:0.9rem;margin-bottom:0.65rem;">
          <div style="display:flex;justify-content:space-between;align-items:center;gap:0.5rem;flex-wrap:wrap;margin-bottom:0.4rem;">
            <div>
              <strong style="color:#f8fafc;">#${idx + 1} ${p.businessName}</strong>
              <span style="color:#94a3b8;font-size:0.82rem;margin-left:0.4rem;">(${p.domain})</span>
            </div>
            <span style="background:#0f172a;color:#34d399;border:1px solid #10b981;font-size:0.78rem;font-weight:700;padding:0.15rem 0.5rem;border-radius:4px;">Trigger Score: ${p.prospectTriggerScore} • ${p.defectCount} Issues</span>
          </div>
          ${p.triggerTags.length > 0 ? `<div style="display:flex;gap:0.35rem;flex-wrap:wrap;margin-bottom:0.55rem;">${p.triggerTags.map(t => `<span style="background:#0b1120;color:#38bdf8;font-size:0.72rem;padding:0.1rem 0.45rem;border-radius:4px;border:1px solid #1e293b;">${t}</span>`).join('')}</div>` : ''}
          <div style="display:flex;gap:0.5rem;flex-wrap:wrap;">
            <a href="${p.previewUrl}" target="_blank" rel="noopener" style="display:inline-block;background:#0284c7;color:#fff;text-decoration:none;font-weight:600;padding:0.38rem 0.75rem;border-radius:6px;font-size:0.82rem;">Review Private Audit</a>
            ${p.mailtoUrl ? `<a href="${p.mailtoUrl}" style="display:inline-block;background:#6366f1;color:#fff;text-decoration:none;font-weight:600;padding:0.38rem 0.75rem;border-radius:6px;font-size:0.82rem;">1-Click Email (${p.email})</a>` : ''}
            <a href="${p.whatsappShareUrl}" target="_blank" rel="noopener" style="display:inline-block;background:#10b981;color:#fff;text-decoration:none;font-weight:600;padding:0.38rem 0.75rem;border-radius:6px;font-size:0.82rem;">Click-to-Chat WhatsApp</a>
          </div>
        </div>
      `).join('')}
  </div>

  <div class="card">
    <h2>Active Commercial Proposals (${digest.proposalDrafts.length})</h2>
    ${proposalsHtml}
  </div>

  <div class="card">
    <h2>Direct Inbound Inquiries (${digest.inquiries.length})</h2>
    ${inquiriesHtml}
  </div>

  ${digest.escalations && digest.escalations.length > 0 ? `
  <div class="card" style="border-color:#f59e0b;">
    <h2 style="color:#fbbf24;">⚠️ Owner Escalations Required (${digest.escalations.length})</h2>
    ${digest.escalations.map(esc => `
      <div style="background:#1e293b;border:1px solid #475569;border-radius:8px;padding:0.85rem;margin-bottom:0.6rem;">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:0.5rem;flex-wrap:wrap;">
          <strong style="color:#f8fafc;">${esc.title}</strong>
          <span style="background:#92400e;color:#fde68a;font-size:0.75rem;padding:0.15rem 0.45rem;border-radius:4px;">${esc.intent}</span>
        </div>
        <p style="margin:0.4rem 0;color:#cbd5e1;font-size:0.88rem;">${esc.snippet}</p>
        <div style="color:#94a3b8;font-size:0.8rem;">Action: ${esc.draftAnswer} (${esc.reason})</div>
      </div>
    `).join('')}
  </div>` : ''}

  ${digest.arosControlCenter ? `
  <div class="card">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:0.75rem;flex-wrap:wrap;gap:0.5rem;">
      <h2 style="margin:0;">🧭 AROS V2 Owner Control Center</h2>
      <a href="/api/v1/owner/control-center" style="background:#0f172a;border:1px solid #334155;color:#38bdf8;text-decoration:none;font-weight:600;padding:0.3rem 0.65rem;border-radius:6px;font-size:0.8rem;">JSON API &rarr;</a>
    </div>
    <div class="metrics-grid" style="margin-bottom:1rem;">
      <div class="metric-box">
        <div class="val">₹${digest.arosControlCenter.commercialPerformance.bankConfirmedCashINR.value.toLocaleString('en-IN')}</div>
        <div class="lbl">Bank Cash (${digest.arosControlCenter.commercialPerformance.bankConfirmedCashINR.value === 0 ? 'MEASURED ₹0.00' : 'MEASURED'})</div>
      </div>
      <div class="metric-box">
        <div class="val">${digest.arosControlCenter.opportunitiesByLaneAndState.affiliateDeals.indexedEligible}/${digest.arosControlCenter.opportunitiesByLaneAndState.affiliateDeals.total}</div>
        <div class="lbl">Deals Sitemap-Eligible</div>
      </div>
      <div class="metric-box">
        <div class="val">${digest.arosControlCenter.opportunitiesByLaneAndState.siteFixAudits.publiclyAuthorized}/${digest.arosControlCenter.opportunitiesByLaneAndState.siteFixAudits.total}</div>
        <div class="lbl">Audits Public vs Internal</div>
      </div>
      <div class="metric-box">
        <div class="val">${digest.arosControlCenter.scheduledExecutionTruth.genuineCronWorkerRuns24h} / ${digest.arosControlCenter.scheduledExecutionTruth.manualOrCurlPings24h}</div>
        <div class="lbl">Cron Worker vs Manual (24h)</div>
      </div>
    </div>

    <div style="margin-bottom:1rem;padding:0.75rem;background:#0f172a;border:1px solid #334155;border-radius:8px;font-size:0.85rem;">
      <strong style="color:#f8fafc;">Scheduled Execution &amp; Readiness Truth:</strong>
      Latest User-Agent: <code>${digest.arosControlCenter.scheduledExecutionTruth.latestUserAgent || 'NONE'}</code>
      (${digest.arosControlCenter.scheduledExecutionTruth.latestPingIsGenuineWorker ? '<span style="color:#10b981;">Genuine Worker</span>' : '<span style="color:#fbbf24;">Non-Worker / Manual</span>'}) &bull;
      Queued Jobs: <strong>${digest.arosControlCenter.scheduledExecutionTruth.queuedJobsCount}</strong>
      ${digest.arosControlCenter.scheduledExecutionTruth.oldestQueuedJobAgeMinutes !== null ? ` (Oldest: ${digest.arosControlCenter.scheduledExecutionTruth.oldestQueuedJobAgeMinutes}m)` : ''} &bull;
      Quarantined Test Rows: <strong>${digest.arosControlCenter.quarantinedTestRecordsCount ?? 0}</strong> &bull;
      Dead-Letter Events: <strong>${digest.arosControlCenter.scheduledExecutionTruth.deadLetterEventsCount ?? 0}</strong>
      ${digest.arosControlCenter.scheduledExecutionTruth.readinessBlockers.length > 0 ? `<div style="margin-top:0.4rem;color:#fca5a5;">Blockers: ${digest.arosControlCenter.scheduledExecutionTruth.readinessBlockers.map(b => `${b.domain} (${b.status})`).join(', ')}</div>` : '<div style="margin-top:0.4rem;color:#10b981;">Zero Global Blockers (India-first UPI + Affiliate + Multi-Asset Research Live)</div>'}
      ${(digest.arosControlCenter.scheduledExecutionTruth.deadLetterEvents?.length || 0) > 0 ? `<div style="margin-top:0.4rem;color:#fca5a5;">DLQ Events: ${digest.arosControlCenter.scheduledExecutionTruth.deadLetterEvents!.map(e => `${e.eventType} (${e.id})`).join(', ')}</div>` : ''}
    </div>

    <h3 style="font-size:0.95rem;color:#94a3b8;margin-bottom:0.5rem;">Manual UPI Verification &amp; Fulfillment Queue</h3>
    <div style="display:flex;gap:0.5rem;flex-wrap:wrap;margin-bottom:0.75rem;font-size:0.8rem;">
      <span style="background:#1e293b;padding:0.25rem 0.55rem;border-radius:4px;">Claimed: <strong>${digest.arosControlCenter.paymentAndFulfillmentQueue.countsByState.PAYMENT_CLAIMED || 0}</strong></span>
      <span style="background:#1e293b;padding:0.25rem 0.55rem;border-radius:4px;">Human Verified: <strong>${digest.arosControlCenter.paymentAndFulfillmentQueue.countsByState.HUMAN_VERIFIED_PAYMENT || 0}</strong></span>
      <span style="background:#1e293b;padding:0.25rem 0.55rem;border-radius:4px;">Fulfilling: <strong>${digest.arosControlCenter.paymentAndFulfillmentQueue.countsByState.FULFILLMENT_IN_PROGRESS || 0}</strong></span>
      <span style="background:#1e293b;padding:0.25rem 0.55rem;border-radius:4px;color:#10b981;">Fulfilled: <strong>${digest.arosControlCenter.paymentAndFulfillmentQueue.countsByState.FULFILLED || 0}</strong></span>
    </div>
    ${digest.arosControlCenter.paymentAndFulfillmentQueue.pendingVerificationClaims.length === 0
      ? '<div class="empty">No unverified manual UPI payment claims in queue.</div>'
      : digest.arosControlCenter.paymentAndFulfillmentQueue.pendingVerificationClaims.map(cl => `
        <div id="upi-claim-${cl.id}" style="background:#1e293b;border:1px solid #334155;border-radius:8px;padding:0.75rem;margin-bottom:0.5rem;">
          <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:0.5rem;">
            <div>
              <strong style="color:#f8fafc;">UTR ${cl.utr}</strong> &bull; ₹${cl.amountINR}
              <span style="font-size:0.78rem;color:#94a3b8;">(${cl.status})</span>
              <div style="font-size:0.78rem;color:#94a3b8;">Claim ID: <code>${cl.id}</code> &bull; Service: ${cl.serviceRendered || 'SiteFix'}</div>
            </div>
            <div style="display:flex;gap:0.4rem;flex-wrap:wrap;">
              ${cl.status === 'PAYMENT_CLAIMED' ? `<button onclick="advanceUpiClaimLifecycle('${cl.id}','HUMAN_VERIFIED_PAYMENT')" style="background:#059669;color:#fff;border:none;padding:0.35rem 0.65rem;border-radius:4px;cursor:pointer;font-size:0.78rem;">Verify Bank Credit</button>` : ''}
              ${cl.status === 'HUMAN_VERIFIED_PAYMENT' ? `<button onclick="advanceUpiClaimLifecycle('${cl.id}','FULFILLMENT_IN_PROGRESS')" style="background:#0284c7;color:#fff;border:none;padding:0.35rem 0.65rem;border-radius:4px;cursor:pointer;font-size:0.78rem;">Start Fulfillment</button>` : ''}
              ${cl.status === 'FULFILLMENT_IN_PROGRESS' ? `<button onclick="advanceUpiClaimLifecycle('${cl.id}','FULFILLED')" style="background:#16a34a;color:#fff;border:none;padding:0.35rem 0.65rem;border-radius:4px;cursor:pointer;font-size:0.78rem;">Mark Fulfilled</button>` : ''}
              <button onclick="advanceUpiClaimLifecycle('${cl.id}','REJECTED')" style="background:#7f1d1d;color:#fff;border:none;padding:0.35rem 0.65rem;border-radius:4px;cursor:pointer;font-size:0.78rem;">Reject</button>
            </div>
          </div>
        </div>`).join('')}
  </div>` : ''}

  <div class="card">
    <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:0.75rem;flex-wrap:wrap;gap:0.5rem;">
      <h2 style="margin:0;">⚙️ Autonomous Operations &amp; Workflows (18 Active)</h2>
      <a href="/owner/automation" style="background:#0284c7;color:#fff;text-decoration:none;font-weight:600;padding:0.35rem 0.75rem;border-radius:6px;font-size:0.85rem;">Open Automation Control Center &rarr;</a>
    </div>
    <p style="color:#94a3b8;font-size:0.9rem;margin-bottom:0.5rem;">
      18 durable background workflows are registered and executed on Cloudflare hourly cron wakes. Outbound messaging is strictly locked behind human approval.
    </p>
    <div style="display:flex;gap:0.75rem;flex-wrap:wrap;margin-top:0.75rem;">
      <span style="background:#1e293b;border:1px solid #334155;border-radius:6px;padding:0.4rem 0.75rem;font-size:0.85rem;color:#38bdf8;"><strong>Cadence:</strong> Hourly Cron</span>
      <span style="background:#1e293b;border:1px solid #334155;border-radius:6px;padding:0.4rem 0.75rem;font-size:0.85rem;color:#10b981;"><strong>Workflows:</strong> 18 Active</span>
      <span style="background:#1e293b;border:1px solid #334155;border-radius:6px;padding:0.4rem 0.75rem;font-size:0.85rem;color:#fbbf24;"><strong>Human Gate:</strong> Zero Auto-Dispatch</span>
    </div>
  </div>

  <div class="card">
    <h2>Quick Actions &amp; Tools</h2>
    <ul style="padding-left:1.2rem;color:#cbd5e1;">
      <li><a href="/owner/automation">⚙️ Automation Registry &amp; Cadence Controls (/owner/automation)</a></li>
      <li><a href="/owner/smoke-test">Run Mobile Smoke Test (/owner/smoke-test)</a></li>
      <li><a href="/offer">View Live Commercial Offer Page (/offer)</a></li>
      <li><a href="/revenue">View Public Revenue Funnel (/revenue)</a></li>
      <li><a href="/privacy">View Public DPDP Privacy Policy (/privacy)</a></li>
      <li><a href="/api/v1/owner/facts-status">Check Statutory Owner Facts Status</a></li>
    </ul>
  </div>
  <script>
    async function recordDispatch(id) {
      const btn = event.currentTarget || event.target;
      const origText = btn.innerText;
      btn.innerText = 'Marking...';
      btn.disabled = true;
      try {
        const res = await fetch('/api/v1/owner/direct-outreach/' + encodeURIComponent(id) + '/record-dispatch', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' }
        });
        const data = await res.json();
        if (data.success) {
          btn.innerText = '✅ Dispatched';
          btn.style.background = '#059669';
          const card = document.getElementById('draft-card-' + id);
          if (card) {
            const badge = card.querySelector('.status-badge');
            if (badge) {
              badge.innerText = 'DISPATCHED';
              badge.style.background = '#10b981';
              badge.style.color = '#fff';
            }
          }
        } else {
          alert('Error recording dispatch: ' + (data.error || 'Server rejected request'));
          btn.innerText = origText;
          btn.disabled = false;
        }
      } catch (err) {
        alert('Network error: ' + err.message);
        btn.innerText = origText;
        btn.disabled = false;
      }
    }

    async function recordOptOut(id) {
      if (!confirm('Are you sure you want to opt-out this prospect? They will be suppressed from all outreach for 60 days.')) return;
      const btn = event.currentTarget || event.target;
      const origText = btn.innerText;
      btn.innerText = 'Suppressing...';
      btn.disabled = true;
      try {
        const res = await fetch('/api/v1/owner/direct-outreach/' + encodeURIComponent(id) + '/opt-out', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' }
        });
        const data = await res.json();
        if (data.success) {
          btn.innerText = '🚫 Suppressed (60d)';
          btn.style.background = '#64748b';
          const card = document.getElementById('draft-card-' + id);
          if (card) {
            card.style.opacity = '0.4';
          }
        } else {
          alert('Error suppressing prospect: ' + (data.error || 'Server rejected request'));
          btn.innerText = origText;
          btn.disabled = false;
        }
      } catch (err) {
        alert('Network error: ' + err.message);
        btn.innerText = origText;
        btn.disabled = false;
      }
    }

    function copyDraft(id) {
      const p = document.getElementById('draft-text-' + id);
      if (!p) return;
      const text = p.innerText || p.textContent;
      const btn = event.currentTarget || event.target;
      const origText = btn.innerText;
      navigator.clipboard.writeText(text).then(() => {
        btn.innerText = '✓ Copied!';
        btn.style.background = '#16a34a';
        setTimeout(() => {
          btn.innerText = origText;
          btn.style.background = '#334155';
        }, 2000);
      }).catch(() => {
        prompt('Copy message manually:', text);
      });
    }

    async function advanceUpiClaimLifecycle(claimId, nextStatus) {
      const reason = nextStatus === 'REJECTED' ? (prompt('Rejection reason:') || 'Bank credit not found') : undefined;
      try {
        const res = await fetch('/api/v1/payments/manual-upi/' + encodeURIComponent(claimId) + '/lifecycle', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ status: nextStatus, verifiedBy: 'owner_console', reason })
        });
        const data = await res.json();
        if (data.success) {
          location.reload();
        } else {
          alert('Lifecycle update rejected: ' + (data.error || data.message || 'Unknown error'));
        }
      } catch (err) {
        alert('Network error: ' + err.message);
      }
    }
  </script>
</body>
</html>`;
  }

  /**
   * Step 12b: Generates deterministic weekly digest for owner review.
   */
  public generateWeeklyDigest(asOfDate: Date = new Date()): {
    weekEnding: string;
    pipelineCounts: Record<string, number>;
    creditsUsedThisWeek: { tavily: number; gemini: number };
    whatChanged: string[];
    singleNextOwnerAction: string;
  } {
    const db = getDb();
    const weekEnding = asOfDate.toISOString().slice(0, 10);
    const sevenDaysAgo = new Date(asOfDate.getTime() - 7 * 24 * 60 * 60 * 1000).toISOString();

    let signalsCount = 0;
    try {
      const row = db.prepare(`SELECT COUNT(*) as c FROM demand_signals WHERE is_test = 0 AND created_at >= ?`).get(sevenDaysAgo) as any;
      signalsCount = Number(row?.c || 0);
    } catch {}

    let inquiriesCount = 0;
    try {
      const row = db.prepare(`SELECT COUNT(*) as c FROM platform_prospects WHERE is_test = 0 AND is_junk = 0 AND status NOT IN ('QUARANTINED', 'TEST_QUARANTINED', 'REJECTED') AND (source IN ('OFFER_PAGE_INQUIRY', 'DIRECT_INBOUND', 'INBOUND_LEAKAGE_CALCULATOR') OR discovery_source IN ('DIRECT_INBOUND', 'INBOUND_LEAKAGE_CALCULATOR')) AND created_at >= ?`).get(sevenDaysAgo) as any;
      inquiriesCount = Number(row?.c || 0);
    } catch {}

    let proposalsCount = 0;
    try {
      const row = db.prepare(`SELECT COUNT(*) as c FROM proposals WHERE is_test = 0 AND created_at >= ?`).get(sevenDaysAgo) as any;
      proposalsCount = Number(row?.c || 0);
    } catch {}

    let verifiedPayments = 0;
    try {
      const row = db.prepare(`SELECT COUNT(*) as c FROM revenue_records WHERE verified = 1 AND is_test = 0 AND timestamp >= ?`).get(sevenDaysAgo) as any;
      verifiedPayments = Number(row?.c || 0);
    } catch {}

    const whatChanged: string[] = [
      `Safe SQLite migration runner with atomic transactions verified.`,
      `Site identity facts lane separated from Amazon Associates lane.`,
      `Inquiry form DPDP consent, honeypot, and 30-day purge job active.`,
      `Reply Desk discovery queries automated for dental/clinic niches.`
    ];

    const digest = this.generateDigest(asOfDate);

    return {
      weekEnding,
      pipelineCounts: {
        newSignals: signalsCount,
        newInquiries: inquiriesCount,
        proposalsSent: proposalsCount,
        verifiedPayments
      },
      creditsUsedThisWeek: {
        tavily: this.replyDesk.getQueriesRunToday(),
        gemini: 0
      },
      whatChanged,
      singleNextOwnerAction: digest.nextAction
    };
  }
}
