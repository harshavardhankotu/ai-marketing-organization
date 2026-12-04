import { D1RevenueRepository } from '../db/d1-revenue-repository.js';
import type { BuyerWatchlistPreference, WatchlistChannel } from './buyer-targeting-engine.js';

export type SampleStatus = 'OBSERVED' | 'INSUFFICIENT_SAMPLE';

export interface TargetingFunnelSummary {
  totalSubscriptions: number;
  pendingConfirmation: number;
  activeSubscriptions: number;
  pausedSubscriptions: number;
  unsubscribedCount: number;
  confirmationRatePct: number;
  confirmationSampleSize: number;
  unsubscribeRatePct: number;
  unsubscribeSampleSize: number;
  byChannel: Record<
    WatchlistChannel,
    {
      total: number;
      active: number;
      pending: number;
      paused: number;
      unsubscribed: number;
      alertsSent: number;
      verifiedClicks: number;
      ctrPct: number;
      ctrStatus: SampleStatus;
    }
  >;
  alertsDispatched: number;
  verifiedAlertClicks: number;
  alertCtrPct: number;
  alertCtrStatus: SampleStatus;
  attributedConversions: number;
  approvedCommissionINR: number;
  epcINR: number;
  epcStatus: SampleStatus;
  feedback: {
    moreLikeThis: number;
    notRelevant: number;
  };
}

export interface SegmentTargetingRow {
  segmentKey: string;
  label: string;
  activeWatchlists: number;
  telegramQuizJoins: number;
  alertsSent: number;
  verifiedClicks: number;
  ctrPct: number;
  ctrStatus: SampleStatus;
  matchingLiveDeals: number;
  coverageStatus: 'HEALTHY' | 'LOW_SUPPLY' | 'UNDERSERVED_DEMAND' | 'NO_DEMAND_YET';
  affinityBoostPoints: number;
}

export interface BudgetBandRow {
  bandKey: string;
  label: string;
  activeWatchlists: number;
  matchingLiveDeals: number;
  avgBudgetINR: number | null;
  supplyRatio: number;
}

export interface UnmetDemandSignal {
  category: string;
  concern: string | null;
  activeBuyers: number;
  avgMaxBudgetINR: number | null;
  matchingLiveDeals: number;
  recommendedAction: string;
}

export interface TargetingVsBroadcastLift {
  targetedAlerts: {
    clicks: number;
    conversions: number;
    commissionINR: number;
    epcINR: number;
    epcStatus: SampleStatus;
  };
  broadcastChannels: {
    clicks: number;
    conversions: number;
    commissionINR: number;
    epcINR: number;
    epcStatus: SampleStatus;
  };
  clickShareTargetedPct: number;
  totalHumanClicks: number;
  epcLiftMultiple: number | null;
  liftStatus: SampleStatus;
}

export interface TargetingAnalyticsSnapshot {
  generatedAt: string;
  windowDays: number;
  funnel: TargetingFunnelSummary;
  lift: TargetingVsBroadcastLift;
  segments: SegmentTargetingRow[];
  budgetBands: BudgetBandRow[];
  unmetDemand: UnmetDemandSignal[];
  affinityBoostsByCategory: Record<string, number>;
  truthNote: string;
}

interface AlertSentRecord {
  prefId: string;
  dealId: string;
  channel: WatchlistChannel;
  sentAt?: string;
  clickId?: string;
  placementId?: string;
  category?: string;
  concern?: string;
  maxBudgetINR?: number;
  matchScore?: number;
  priceINR?: number;
  triggerEventKey?: string;
  triggerReason?: string;
}

const BUDGET_BANDS: Array<{ key: string; label: string; min: number; max: number }> = [
  { key: 'under_500', label: 'Under ₹500', min: 1, max: 499 },
  { key: '500_to_1500', label: '₹500 – ₹1,500', min: 500, max: 1500 },
  { key: '1500_to_5000', label: '₹1,500 – ₹5,000', min: 1501, max: 5000 },
  { key: 'over_5000', label: 'Over ₹5,000', min: 5001, max: Number.MAX_SAFE_INTEGER }
];

function normalizeKey(raw?: string | null): string {
  const clean = String(raw || '').trim().toLowerCase();
  return clean || 'general';
}

function formatSegmentLabel(key: string): string {
  if (!key || key === 'general') return 'General / All Deals';
  return key
    .replace(/[_-]+/g, ' ')
    .replace(/\b\w/g, (m) => m.toUpperCase());
}

function round2(val: number): number {
  return Math.round(val * 100) / 100;
}

/**
 * TargetingAnalyticsEngine — Reconciles 1-to-1 buyer watchlists, Telegram quiz segments,
 * dispatched personalized alerts, explicit buyer feedback, verified human clicks, Cuelinks
 * commissions, and live catalog inventory using existing D1/SQLite tables (zero migrations beyond 0050).
 */
export class TargetingAnalyticsEngine {
  private static instance: TargetingAnalyticsEngine | null = null;
  private d1Repo = D1RevenueRepository.getInstance();

  public static getInstance(): TargetingAnalyticsEngine {
    if (!TargetingAnalyticsEngine.instance) {
      TargetingAnalyticsEngine.instance = new TargetingAnalyticsEngine();
    }
    return TargetingAnalyticsEngine.instance;
  }

  public static resetInstance(): void {
    TargetingAnalyticsEngine.instance = null;
  }

  /**
   * Computes bounded closed-loop affinity boost points (0..15) per category from real
   * observed alert CTR and approved conversions. Returns empty map when no clicks exist.
   */
  public async computeCategoryAffinityBoosts(windowDays = 30): Promise<Record<string, number>> {
    try {
      const snap = await this.getSnapshot({ windowDays });
      return snap.affinityBoostsByCategory;
    } catch {
      return {};
    }
  }

  public async getSnapshot(options?: { windowDays?: number }): Promise<TargetingAnalyticsSnapshot> {
    const windowDays = Math.min(90, Math.max(1, Math.round(Number(options?.windowDays || 30))));
    const cutoffIso = new Date(Date.now() - windowDays * 86400_000).toISOString();
    const sqlCutoff = `-${windowDays} days`;

    // 1. Load watchlist subscriptions, sent alerts, feedback, Telegram quiz aggregates, clicks, commissions, and live deals
    const [prefRows, alertRows, feedbackRows, tgSegRows, clickRows, convRows, dealRows] = await Promise.all([
      this.d1Repo
        .query<{ payload_json?: string; created_at?: string }>(
          'durable_events',
          `SELECT payload_json, created_at FROM durable_events WHERE event_type = 'BUYER_WATCHLIST_SUBSCRIPTION' ORDER BY created_at DESC LIMIT 500`,
          []
        )
        .catch(() => []),
      this.d1Repo
        .query<{ payload_json?: string; created_at?: string }>(
          'durable_events',
          `SELECT payload_json, created_at FROM durable_events WHERE event_type = 'BUYER_WATCHLIST_ALERT_SENT' AND created_at >= datetime('now', ?) ORDER BY created_at DESC LIMIT 1000`,
          [sqlCutoff]
        )
        .catch(() => []),
      this.d1Repo
        .query<{ payload_json?: string }>(
          'durable_events',
          `SELECT payload_json FROM durable_events WHERE event_type = 'BUYER_ALERT_FEEDBACK' AND created_at >= datetime('now', ?) LIMIT 500`,
          [sqlCutoff]
        )
        .catch(() => []),
      this.d1Repo
        .query<{ payload_json?: string }>(
          'durable_events',
          `SELECT payload_json FROM durable_events WHERE event_type = 'TELEGRAM_JOIN_SEGMENT_AGGREGATE' LIMIT 100`,
          []
        )
        .catch(() => []),
      this.d1Repo
        .query<{
          referral_id?: string;
          click_id?: string;
          source?: string;
          placement?: string;
          offer_id?: string;
          device_class?: string;
          created_at?: string;
        }>(
          'referral_click_events',
          `SELECT referral_id, click_id, source, placement, offer_id, device_class, created_at
           FROM referral_click_events
           WHERE created_at >= datetime('now', ?)
           LIMIT 2000`,
          [sqlCutoff]
        )
        .catch(() => []),
      this.d1Repo
        .query<{
          referral_id?: string;
          status?: string;
          external_status?: string;
          verified_commission_inr?: number;
          received_commission_inr?: number;
          evidence_json?: string;
        }>(
          'commission_records',
          `SELECT referral_id, status, external_status, verified_commission_inr, received_commission_inr, evidence_json
           FROM commission_records
           WHERE created_at >= datetime('now', ?)
           LIMIT 1000`,
          [sqlCutoff]
        )
        .catch(() => []),
      this.d1Repo
        .query<{
          id?: string;
          title?: string;
          category?: string;
          current_price_inr?: number;
          availability?: string;
          verification_status?: string;
        }>(
          'public_deals',
          `SELECT id, title, category, current_price_inr, availability, verification_status
           FROM public_deals
           WHERE COALESCE(availability, 'IN_STOCK') = 'IN_STOCK'
             AND COALESCE(verification_status, 'VERIFIED') = 'VERIFIED'
           LIMIT 250`,
          []
        )
        .catch(() => [])
    ]);

    // Parse preferences
    const preferences: BuyerWatchlistPreference[] = [];
    const prefById = new Map<string, BuyerWatchlistPreference>();
    for (const r of prefRows) {
      if (!r?.payload_json) continue;
      try {
        const p = JSON.parse(r.payload_json) as BuyerWatchlistPreference;
        if (p?.id && p?.channel) {
          preferences.push(p);
          prefById.set(p.id, p);
        }
      } catch {}
    }

    // Parse alerts within window
    const alerts: AlertSentRecord[] = [];
    const alertByClickId = new Map<string, AlertSentRecord>();
    for (const r of alertRows) {
      if (!r?.payload_json) continue;
      try {
        const a = JSON.parse(r.payload_json) as AlertSentRecord;
        if (a?.prefId && a?.dealId) {
          const ts = a.sentAt || r.created_at || '';
          if (ts && ts < cutoffIso) continue;
          alerts.push(a);
          if (a.clickId) {
            alertByClickId.set(String(a.clickId), a);
          }
        }
      } catch {}
    }

    // Parse explicit alert feedback
    let feedbackMoreLikeThis = 0;
    let feedbackNotRelevant = 0;
    for (const r of feedbackRows) {
      if (!r?.payload_json) continue;
      try {
        const fb = JSON.parse(r.payload_json);
        if (fb?.vote === 'more_like_this') feedbackMoreLikeThis += 1;
        else if (fb?.vote === 'not_relevant') feedbackNotRelevant += 1;
      } catch {}
    }

    // Parse Telegram quiz segments
    const tgSegmentCounts = new Map<string, number>();
    for (const r of tgSegRows) {
      if (!r?.payload_json) continue;
      try {
        const parsed = JSON.parse(r.payload_json);
        const seg = normalizeKey(parsed?.segment);
        if (seg === 'skip') continue;
        tgSegmentCounts.set(seg, (tgSegmentCounts.get(seg) || 0) + Number(parsed?.count || 0));
      } catch {}
    }

    // Index approved commission_records by referral_id and subid (click_id)
    const approvedConvByKey = new Map<string, { count: number; commissionINR: number }>();
    for (const conv of convRows) {
      const status = String(conv?.status || '').toUpperCase();
      const extStatus = String(conv?.external_status || '').toLowerCase();
      const isApproved =
        status === 'COMMISSION_APPROVED' ||
        status === 'COMMISSION_PAID' ||
        status === 'APPROVED' ||
        status === 'PAYABLE' ||
        status === 'PAID' ||
        ['validated', 'approved', 'payable', 'invoice_raised', 'paid'].includes(extStatus);
      if (!isApproved) continue;

      const commInr = Math.max(
        Number(conv?.verified_commission_inr || 0),
        Number(conv?.received_commission_inr || 0)
      );

      const keys = new Set<string>();
      const refId = String(conv?.referral_id || '').trim();
      if (refId) keys.add(refId);
      if (conv?.evidence_json) {
        try {
          const ev = JSON.parse(conv.evidence_json);
          const subids = Array.isArray(ev?.subids) ? ev.subids : [ev?.subid, ev?.sub_id, ev?.clickId];
          for (const s of subids) {
            const clean = String(s || '').trim();
            if (clean) keys.add(clean);
          }
        } catch {}
      }

      for (const k of keys) {
        const prev = approvedConvByKey.get(k) || { count: 0, commissionINR: 0 };
        prev.count += 1;
        prev.commissionINR += commInr;
        approvedConvByKey.set(k, prev);
      }
    }

    // Classify verified human / telegram in-app clicks into targeted watchlist vs broadcast
    const isHumanClick = (dc?: string) => {
      const v = String(dc || '').toLowerCase();
      return v === 'human' || v === 'verified_human' || v === 'browser_candidate' || v === 'telegram_in_app_candidate' || v === '';
    };

    const isTargetedPlacementOrSource = (val: string) =>
      val === 'watchlist_email_alert' ||
      val === 'watchlist_telegram_alert' ||
      val === 'watchlist_confirm' ||
      val.startsWith('buyer_watchlist_') ||
      val.startsWith('watchlist_');

    let targetedClicks = 0;
    let targetedEmailClicks = 0;
    let targetedTelegramClicks = 0;
    let targetedConversions = 0;
    let targetedCommissionINR = 0;

    let broadcastClicks = 0;
    let broadcastConversions = 0;
    let broadcastCommissionINR = 0;

    const clicksBySegment = new Map<string, number>();
    const conversionsBySegment = new Map<string, number>();

    for (const clk of clickRows) {
      if (!isHumanClick(clk?.device_class)) continue;
      const clickId = String(clk?.click_id || '').trim();
      const referralId = String(clk?.referral_id || '').trim();
      const source = String(clk?.source || '').toLowerCase();
      const placement = String(clk?.placement || '').toLowerCase();
      const matchedAlert = clickId ? alertByClickId.get(clickId) : undefined;
      const isTargeted =
        Boolean(matchedAlert) ||
        isTargetedPlacementOrSource(source) ||
        isTargetedPlacementOrSource(placement);

      const conv =
        (referralId ? approvedConvByKey.get(referralId) : undefined) ||
        (clickId ? approvedConvByKey.get(clickId) : undefined);

      if (isTargeted) {
        targetedClicks += 1;
        if (
          matchedAlert?.channel === 'telegram' ||
          placement === 'watchlist_telegram_alert' ||
          source.includes('telegram') ||
          placement.includes('telegram')
        ) {
          targetedTelegramClicks += 1;
        } else {
          targetedEmailClicks += 1;
        }
        if (conv) {
          targetedConversions += conv.count;
          targetedCommissionINR += conv.commissionINR;
        }
        const pref = matchedAlert ? prefById.get(matchedAlert.prefId) : undefined;
        const segKey = normalizeKey(matchedAlert?.category || pref?.category || pref?.concern);
        clicksBySegment.set(segKey, (clicksBySegment.get(segKey) || 0) + 1);
        if (conv) {
          conversionsBySegment.set(segKey, (conversionsBySegment.get(segKey) || 0) + conv.count);
        }
      } else {
        broadcastClicks += 1;
        if (conv) {
          broadcastConversions += conv.count;
          broadcastCommissionINR += conv.commissionINR;
        }
      }
    }

    // Aggregate funnel metrics
    const byChannel: TargetingFunnelSummary['byChannel'] = {
      email: {
        total: 0,
        active: 0,
        pending: 0,
        paused: 0,
        unsubscribed: 0,
        alertsSent: 0,
        verifiedClicks: targetedEmailClicks,
        ctrPct: 0,
        ctrStatus: 'INSUFFICIENT_SAMPLE'
      },
      telegram: {
        total: 0,
        active: 0,
        pending: 0,
        paused: 0,
        unsubscribed: 0,
        alertsSent: 0,
        verifiedClicks: targetedTelegramClicks,
        ctrPct: 0,
        ctrStatus: 'INSUFFICIENT_SAMPLE'
      }
    };

    const activePrefs: BuyerWatchlistPreference[] = [];
    for (const pref of preferences) {
      const ch: WatchlistChannel = pref.channel === 'telegram' ? 'telegram' : 'email';
      byChannel[ch].total += 1;
      if (pref.status === 'ACTIVE' && !pref.unsubscribedAt) {
        byChannel[ch].active += 1;
        activePrefs.push(pref);
      } else if (pref.status === 'PAUSED' && !pref.unsubscribedAt) {
        byChannel[ch].paused += 1;
      } else if (pref.status === 'PENDING_CONFIRMATION') {
        byChannel[ch].pending += 1;
      } else {
        byChannel[ch].unsubscribed += 1;
      }
    }

    const alertsBySegment = new Map<string, number>();
    for (const a of alerts) {
      const ch: WatchlistChannel = a.channel === 'telegram' ? 'telegram' : 'email';
      byChannel[ch].alertsSent += 1;
      const pref = prefById.get(a.prefId);
      const segKey = normalizeKey(a.category || pref?.category || pref?.concern);
      alertsBySegment.set(segKey, (alertsBySegment.get(segKey) || 0) + 1);
    }

    byChannel.email.ctrPct =
      byChannel.email.alertsSent > 0 ? round2((byChannel.email.verifiedClicks / byChannel.email.alertsSent) * 100) : 0;
    byChannel.email.ctrStatus = byChannel.email.alertsSent > 0 ? 'OBSERVED' : 'INSUFFICIENT_SAMPLE';

    byChannel.telegram.ctrPct =
      byChannel.telegram.alertsSent > 0
        ? round2((byChannel.telegram.verifiedClicks / byChannel.telegram.alertsSent) * 100)
        : 0;
    byChannel.telegram.ctrStatus = byChannel.telegram.alertsSent > 0 ? 'OBSERVED' : 'INSUFFICIENT_SAMPLE';

    const totalSubscriptions = preferences.length;
    const pendingConfirmation = byChannel.email.pending + byChannel.telegram.pending;
    const activeSubscriptions = byChannel.email.active + byChannel.telegram.active;
    const pausedSubscriptions = byChannel.email.paused + byChannel.telegram.paused;
    const unsubscribedCount = byChannel.email.unsubscribed + byChannel.telegram.unsubscribed;
    const confirmedEver = activeSubscriptions + pausedSubscriptions + unsubscribedCount;
    const confirmationRatePct = totalSubscriptions > 0 ? round2((confirmedEver / totalSubscriptions) * 100) : 0;
    const unsubscribeRatePct = confirmedEver > 0 ? round2((unsubscribedCount / confirmedEver) * 100) : 0;
    const alertsDispatched = alerts.length;
    const alertCtrPct = alertsDispatched > 0 ? round2((targetedClicks / alertsDispatched) * 100) : 0;
    const alertCtrStatus: SampleStatus = alertsDispatched > 0 ? 'OBSERVED' : 'INSUFFICIENT_SAMPLE';
    const targetedEpc = targetedClicks > 0 ? round2(targetedCommissionINR / targetedClicks) : 0;
    const targetedEpcStatus: SampleStatus = targetedClicks > 0 ? 'OBSERVED' : 'INSUFFICIENT_SAMPLE';
    const broadcastEpc = broadcastClicks > 0 ? round2(broadcastCommissionINR / broadcastClicks) : 0;
    const broadcastEpcStatus: SampleStatus = broadcastClicks > 0 ? 'OBSERVED' : 'INSUFFICIENT_SAMPLE';

    // Build segment & supply-demand coverage matrix
    const liveDeals = dealRows.map((d) => ({
      id: String(d.id || ''),
      title: String(d.title || ''),
      category: String(d.category || ''),
      price: Number(d.current_price_inr || 0),
      haystack: `${d.title || ''} ${d.category || ''}`.toLowerCase()
    }));

    const segmentKeys = new Set<string>();
    const activeBySegment = new Map<string, number>();
    for (const p of activePrefs) {
      const key = normalizeKey(p.category || p.concern);
      segmentKeys.add(key);
      activeBySegment.set(key, (activeBySegment.get(key) || 0) + 1);
    }
    for (const k of tgSegmentCounts.keys()) segmentKeys.add(k);
    for (const k of alertsBySegment.keys()) segmentKeys.add(k);
    for (const k of clicksBySegment.keys()) segmentKeys.add(k);
    for (const d of liveDeals) {
      if (d.category) segmentKeys.add(normalizeKey(d.category));
    }

    const affinityBoostsByCategory: Record<string, number> = {};
    const segments: SegmentTargetingRow[] = [];
    for (const key of segmentKeys) {
      const activeWatchlists = activeBySegment.get(key) || 0;
      const telegramQuizJoins = tgSegmentCounts.get(key) || 0;
      const alertsSent = alertsBySegment.get(key) || 0;
      const verifiedClicks = clicksBySegment.get(key) || 0;
      const segConversions = conversionsBySegment.get(key) || 0;
      const ctrPct = alertsSent > 0 ? round2((verifiedClicks / alertsSent) * 100) : 0;
      const ctrStatus: SampleStatus = alertsSent > 0 ? 'OBSERVED' : 'INSUFFICIENT_SAMPLE';
      const matchingLiveDeals =
        key === 'general'
          ? liveDeals.length
          : liveDeals.filter((d) => d.haystack.includes(key)).length;

      const totalDemand = activeWatchlists + telegramQuizJoins;
      let coverageStatus: SegmentTargetingRow['coverageStatus'] = 'NO_DEMAND_YET';
      if (totalDemand > 0 && matchingLiveDeals === 0) {
        coverageStatus = 'UNDERSERVED_DEMAND';
      } else if (totalDemand > 0 && matchingLiveDeals < 2) {
        coverageStatus = 'LOW_SUPPLY';
      } else if (totalDemand > 0) {
        coverageStatus = 'HEALTHY';
      }

      // Closed-loop deterministic affinity boost (0..15 points) strictly from real clicks & conversions
      let affinityBoostPoints = 0;
      if (verifiedClicks > 0) {
        affinityBoostPoints += Math.min(8, Math.round(ctrPct / 5));
      }
      if (segConversions > 0) {
        affinityBoostPoints += Math.min(7, segConversions * 3);
      }
      affinityBoostPoints = Math.min(15, affinityBoostPoints);
      if (affinityBoostPoints > 0 && key !== 'general') {
        affinityBoostsByCategory[key] = affinityBoostPoints;
      }

      segments.push({
        segmentKey: key,
        label: formatSegmentLabel(key),
        activeWatchlists,
        telegramQuizJoins,
        alertsSent,
        verifiedClicks,
        ctrPct,
        ctrStatus,
        matchingLiveDeals,
        coverageStatus,
        affinityBoostPoints
      });
    }

    segments.sort((a, b) => {
      const demandB = b.activeWatchlists + b.telegramQuizJoins + b.verifiedClicks;
      const demandA = a.activeWatchlists + a.telegramQuizJoins + a.verifiedClicks;
      if (demandB !== demandA) return demandB - demandA;
      return b.matchingLiveDeals - a.matchingLiveDeals;
    });

    // Budget band supply-demand coverage
    const budgetBands: BudgetBandRow[] = BUDGET_BANDS.map((band) => {
      const matchedPrefs = activePrefs.filter(
        (p) => typeof p.maxBudgetINR === 'number' && p.maxBudgetINR >= band.min && p.maxBudgetINR <= band.max
      );
      const matchingLiveDeals = liveDeals.filter(
        (d) => d.price >= band.min && d.price <= band.max
      ).length;
      const avgBudgetINR =
        matchedPrefs.length > 0
          ? Math.round(
              matchedPrefs.reduce((acc, p) => acc + Number(p.maxBudgetINR || 0), 0) / matchedPrefs.length
            )
          : null;
      return {
        bandKey: band.key,
        label: band.label,
        activeWatchlists: matchedPrefs.length,
        matchingLiveDeals,
        avgBudgetINR,
        supplyRatio: matchedPrefs.length > 0 ? round2(matchingLiveDeals / matchedPrefs.length) : matchingLiveDeals
      };
    });

    const anyBudgetPrefs = activePrefs.filter((p) => !p.maxBudgetINR || p.maxBudgetINR <= 0);
    budgetBands.push({
      bandKey: 'any_budget',
      label: 'Any Budget',
      activeWatchlists: anyBudgetPrefs.length,
      matchingLiveDeals: liveDeals.length,
      avgBudgetINR: null,
      supplyRatio: anyBudgetPrefs.length > 0 ? round2(liveDeals.length / anyBudgetPrefs.length) : liveDeals.length
    });

    // Unmet Buyer Demand Signals (specific category + concern clusters with < 2 live matching deals)
    const demandClusters = new Map<
      string,
      { category: string; concern: string | null; buyers: number; budgets: number[] }
    >();
    for (const p of activePrefs) {
      const cat = String(p.category || 'General').trim();
      const con = p.concern ? String(p.concern).trim() : null;
      const clusterKey = `${cat.toLowerCase()}::${(con || '').toLowerCase()}`;
      const existing = demandClusters.get(clusterKey) || {
        category: cat,
        concern: con,
        buyers: 0,
        budgets: []
      };
      existing.buyers += 1;
      if (typeof p.maxBudgetINR === 'number' && p.maxBudgetINR > 0) {
        existing.budgets.push(p.maxBudgetINR);
      }
      demandClusters.set(clusterKey, existing);
    }

    const unmetDemand: UnmetDemandSignal[] = [];
    for (const cluster of demandClusters.values()) {
      const catNeedle = cluster.category.toLowerCase();
      const conNeedle = (cluster.concern || '').toLowerCase();
      const avgBudget =
        cluster.budgets.length > 0
          ? Math.round(cluster.budgets.reduce((a, b) => a + b, 0) / cluster.budgets.length)
          : null;

      const matching = liveDeals.filter((d) => {
        const catOk = catNeedle === 'general' || d.haystack.includes(catNeedle);
        const conOk = !conNeedle || d.haystack.includes(conNeedle);
        const budgetOk = !avgBudget || d.price <= avgBudget;
        return catOk && conOk && budgetOk;
      }).length;

      if (matching < 2) {
        unmetDemand.push({
          category: cluster.category,
          concern: cluster.concern,
          activeBuyers: cluster.buyers,
          avgMaxBudgetINR: avgBudget,
          matchingLiveDeals: matching,
          recommendedAction:
            matching === 0
              ? `Source verified Cuelinks offers for "${cluster.concern || cluster.category}"${avgBudget ? ` under ₹${avgBudget.toLocaleString('en-IN')}` : ''}`
              : `Add 1–2 more in-stock alternatives for "${cluster.concern || cluster.category}" to avoid OOS dead-ends`
        });
      }
    }
    unmetDemand.sort((a, b) => b.activeBuyers - a.activeBuyers);

    const totalHumanClicks = targetedClicks + broadcastClicks;
    const clickShareTargetedPct = totalHumanClicks > 0 ? round2((targetedClicks / totalHumanClicks) * 100) : 0;
    const epcLiftMultiple =
      broadcastEpc > 0 && targetedEpc > 0 ? round2(targetedEpc / broadcastEpc) : null;
    const liftStatus: SampleStatus =
      targetedClicks > 0 && broadcastClicks > 0 && epcLiftMultiple !== null
        ? 'OBSERVED'
        : 'INSUFFICIENT_SAMPLE';

    return {
      generatedAt: new Date().toISOString(),
      windowDays,
      funnel: {
        totalSubscriptions,
        pendingConfirmation,
        activeSubscriptions,
        pausedSubscriptions,
        unsubscribedCount,
        confirmationRatePct,
        confirmationSampleSize: totalSubscriptions,
        unsubscribeRatePct,
        unsubscribeSampleSize: confirmedEver,
        byChannel,
        alertsDispatched,
        verifiedAlertClicks: targetedClicks,
        alertCtrPct,
        alertCtrStatus,
        attributedConversions: targetedConversions,
        approvedCommissionINR: round2(targetedCommissionINR),
        epcINR: targetedEpc,
        epcStatus: targetedEpcStatus,
        feedback: {
          moreLikeThis: feedbackMoreLikeThis,
          notRelevant: feedbackNotRelevant
        }
      },
      lift: {
        targetedAlerts: {
          clicks: targetedClicks,
          conversions: targetedConversions,
          commissionINR: round2(targetedCommissionINR),
          epcINR: targetedEpc,
          epcStatus: targetedEpcStatus
        },
        broadcastChannels: {
          clicks: broadcastClicks,
          conversions: broadcastConversions,
          commissionINR: round2(broadcastCommissionINR),
          epcINR: broadcastEpc,
          epcStatus: broadcastEpcStatus
        },
        clickShareTargetedPct,
        totalHumanClicks,
        epcLiftMultiple,
        liftStatus
      },
      segments: segments.slice(0, 20),
      budgetBands,
      unmetDemand: unmetDemand.slice(0, 10),
      affinityBoostsByCategory,
      truthNote:
        'All counts are computed strictly from persisted durable_events, referral_click_events, commission_records, and public_deals rows. Zero synthetic projections; metrics with n=0 report INSUFFICIENT_SAMPLE.'
    };
  }
}
