import React, { useCallback, useEffect, useMemo, useState } from 'react';
import { AlertTriangle, Crosshair, RefreshCw, Search, TrendingUp, Users } from 'lucide-react';
import { formatINR } from '@ai-marketing/shared';
import { fetchApi } from '../../services/api.js';

type SampleStatus = 'OBSERVED' | 'INSUFFICIENT_SAMPLE';

interface ChannelFunnelStats {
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

interface SegmentTargetingRow {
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

interface BudgetBandRow {
  bandKey: string;
  label: string;
  activeWatchlists: number;
  matchingLiveDeals: number;
  avgBudgetINR: number | null;
  supplyRatio: number;
}

interface UnmetDemandSignal {
  category: string;
  concern: string | null;
  activeBuyers: number;
  avgMaxBudgetINR: number | null;
  matchingLiveDeals: number;
  recommendedAction: string;
}

export interface TargetingAnalyticsData {
  generatedAt: string;
  windowDays: number;
  funnel: {
    totalSubscriptions: number;
    pendingConfirmation: number;
    activeSubscriptions: number;
    pausedSubscriptions: number;
    unsubscribedCount: number;
    confirmationRatePct: number;
    confirmationSampleSize: number;
    unsubscribeRatePct: number;
    unsubscribeSampleSize: number;
    byChannel: {
      email: ChannelFunnelStats;
      telegram: ChannelFunnelStats;
    };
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
  };
  lift: {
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
  };
  segments: SegmentTargetingRow[];
  budgetBands: BudgetBandRow[];
  unmetDemand: UnmetDemandSignal[];
  affinityBoostsByCategory: Record<string, number>;
  truthNote: string;
}

const COVERAGE_STATUS_TEXT: Record<
  SegmentTargetingRow['coverageStatus'],
  { label: string; className: string }
> = {
  HEALTHY: { label: 'Healthy Supply', className: 'text-emerald-400' },
  LOW_SUPPLY: { label: 'Low Supply', className: 'text-amber-400' },
  UNDERSERVED_DEMAND: { label: 'UNDERSERVED_DEMAND', className: 'text-rose-400 font-semibold' },
  NO_DEMAND_YET: { label: 'No Demand Yet', className: 'text-slate-500' }
};

export const TargetingAnalyticsPanel: React.FC = () => {
  const [windowDays, setWindowDays] = useState<7 | 30 | 90>(30);
  const [data, setData] = useState<TargetingAnalyticsData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [segmentFilter, setSegmentFilter] = useState('');
  const [onlyDemandGaps, setOnlyDemandGaps] = useState(false);

  const loadAnalytics = useCallback(async (days: number) => {
    setLoading(true);
    setError(null);
    try {
      const json = await fetchApi<{ success?: boolean; analytics?: TargetingAnalyticsData }>(
        `/owner/targeting/analytics?windowDays=${days}`
      );
      if (json?.analytics) {
        setData(json.analytics);
      } else {
        throw new Error('Unexpected response payload from targeting analytics');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to load targeting analytics');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadAnalytics(windowDays);
  }, [windowDays, loadAnalytics]);

  const filteredSegments = useMemo(() => {
    const rows = data?.segments || [];
    const q = segmentFilter.trim().toLowerCase();
    return rows.filter((row) => {
      if (onlyDemandGaps && row.coverageStatus !== 'UNDERSERVED_DEMAND' && row.coverageStatus !== 'LOW_SUPPLY') {
        return false;
      }
      if (!q) return true;
      return row.label.toLowerCase().includes(q) || row.segmentKey.toLowerCase().includes(q);
    });
  }, [data, segmentFilter, onlyDemandGaps]);

  return (
    <section
      aria-labelledby="targeting-analytics-heading"
      className="rounded-xl bg-slate-900 border border-slate-800 overflow-hidden"
    >
      {/* Top Bar */}
      <div className="px-6 py-4 border-b border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h3
            id="targeting-analytics-heading"
            className="text-sm font-bold text-white flex items-center gap-2"
          >
            <Crosshair className="w-4 h-4 text-emerald-400" aria-hidden="true" />
            Individual Buyer Targeting &amp; Demand-Gap Analytics
          </h3>
          <p className="text-xs text-slate-400 mt-0.5">
            Closed-loop telemetry across 1-to-1 watchlists, Telegram join-quiz segments, targeted alerts,
            and observed Cuelinks clicks.
          </p>
        </div>

        <div className="flex items-center gap-2 shrink-0">
          <div className="inline-flex rounded-lg border border-slate-800 bg-slate-950 p-0.5">
            {([7, 30, 90] as const).map((days) => (
              <button
                key={days}
                type="button"
                onClick={() => setWindowDays(days)}
                className={`px-2.5 py-1 rounded-md text-xs font-mono font-semibold transition-colors whitespace-nowrap ${
                  windowDays === days
                    ? 'bg-slate-800 text-white'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {days}d
              </button>
            ))}
          </div>
          <button
            type="button"
            onClick={() => loadAnalytics(windowDays)}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-700 hover:border-slate-500 text-xs font-medium text-slate-200 disabled:opacity-50 whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            Refresh
          </button>
        </div>
      </div>

      {error && (
        <div className="px-6 py-4 bg-rose-950/20 border-b border-rose-900/40 text-xs text-rose-300">
          {error}
        </div>
      )}

      {loading && !data ? (
        <div className="p-6 grid grid-cols-2 lg:grid-cols-4 gap-4 animate-pulse">
          {[0, 1, 2, 3].map((k) => (
            <div key={k} className="h-20 rounded-lg bg-slate-950 border border-slate-800" />
          ))}
        </div>
      ) : data ? (
        <div className="divide-y divide-slate-800">
          {/* 1. Primary 4-Metric Individual Funnel Strip */}
          <div className="grid grid-cols-2 lg:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-slate-800">
            <div className="p-5 space-y-1">
              <div className="text-[11px] uppercase tracking-wider text-slate-400">Active Watchlists</div>
              <div className="text-2xl font-bold font-mono tabular-nums text-white">
                {data.funnel.activeSubscriptions}
              </div>
              <div className="text-xs text-slate-400 font-mono tabular-nums">
                {data.funnel.pendingConfirmation} pending · {data.funnel.pausedSubscriptions} paused ·{' '}
                {data.funnel.confirmationSampleSize > 0
                  ? `${data.funnel.confirmationRatePct}% confirmed (n=${data.funnel.confirmationSampleSize})`
                  : 'INSUFFICIENT_SAMPLE (n=0)'}
              </div>
            </div>

            <div className="p-5 space-y-1">
              <div className="text-[11px] uppercase tracking-wider text-slate-400">
                Targeted Alerts ({data.windowDays}d)
              </div>
              <div className="text-2xl font-bold font-mono tabular-nums text-white">
                {data.funnel.alertsDispatched}
              </div>
              <div className="text-xs text-slate-400 font-mono tabular-nums">
                Email {data.funnel.byChannel.email.alertsSent} · TG {data.funnel.byChannel.telegram.alertsSent} ·
                Feedback +{data.funnel.feedback?.moreLikeThis ?? 0}/-{data.funnel.feedback?.notRelevant ?? 0}
              </div>
            </div>

            <div className="p-5 space-y-1">
              <div className="text-[11px] uppercase tracking-wider text-slate-400">
                Verified Alert Clicks
              </div>
              <div className="text-2xl font-bold font-mono tabular-nums text-emerald-400">
                {data.funnel.verifiedAlertClicks}
              </div>
              <div className="text-xs text-slate-400 font-mono tabular-nums">
                {data.funnel.alertsDispatched > 0
                  ? `${data.funnel.alertCtrPct}% CTR (n=${data.funnel.alertsDispatched})`
                  : 'INSUFFICIENT_SAMPLE (n=0)'}
                {' · '}
                {data.lift.totalHumanClicks > 0
                  ? `${data.lift.clickShareTargetedPct}% share (n=${data.lift.totalHumanClicks})`
                  : '0 clicks'}
              </div>
            </div>

            <div className="p-5 space-y-1">
              <div className="text-[11px] uppercase tracking-wider text-slate-400">
                Targeted Commission &amp; EPC
              </div>
              <div className="text-2xl font-bold font-mono tabular-nums text-white">
                {formatINR(data.funnel.approvedCommissionINR)}
              </div>
              <div className="text-xs text-slate-400 font-mono tabular-nums">
                {data.funnel.attributedConversions} conv ·{' '}
                {data.funnel.epcStatus === 'OBSERVED'
                  ? `${formatINR(data.funnel.epcINR)} / click (n=${data.funnel.verifiedAlertClicks})`
                  : 'INSUFFICIENT_SAMPLE (n=0)'}
              </div>
            </div>
          </div>

          {/* 1b. Pure-CSS/SVG Targeting Attribution Flow Bar (zero chart/D3 dependencies) */}
          <div className="p-6 space-y-3 bg-slate-950/40">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-xs font-bold uppercase tracking-wider text-slate-300">
                Targeting Attribution Flow ({data.windowDays}d)
              </h4>
              <span className="text-[11px] font-mono tabular-nums text-slate-400">
                Opt-Ins → Alerts → Clicks → Conversions → Approved ₹
              </span>
            </div>
            {(() => {
              const optIns = data.funnel.activeSubscriptions;
              const alerts = data.funnel.alertsDispatched;
              const clicks = data.funnel.verifiedAlertClicks;
              const convs = data.funnel.attributedConversions;
              const approvedINR = data.funnel.approvedCommissionINR;
              const maxCount = Math.max(1, optIns, alerts, clicks, convs);

              const stages = [
                {
                  key: 'optins',
                  label: 'Active Opt-Ins',
                  displayValue: String(optIns),
                  countLabel: `n=${optIns}`,
                  widthPct: optIns > 0 ? Math.max(8, Math.round((optIns / maxCount) * 100)) : 0,
                  stepRate:
                    data.funnel.confirmationSampleSize > 0
                      ? `${data.funnel.confirmationRatePct}% confirmed`
                      : 'INSUFFICIENT_DATA',
                  barClass: 'bg-cyan-500'
                },
                {
                  key: 'alerts',
                  label: 'Alerts Dispatched',
                  displayValue: String(alerts),
                  countLabel: `n=${alerts}`,
                  widthPct: alerts > 0 ? Math.max(8, Math.round((alerts / maxCount) * 100)) : 0,
                  stepRate: optIns > 0 ? `${(alerts / optIns).toFixed(1)}/sub` : 'INSUFFICIENT_DATA',
                  barClass: 'bg-sky-500'
                },
                {
                  key: 'clicks',
                  label: 'Attributed Clicks',
                  displayValue: String(clicks),
                  countLabel: `n=${clicks}`,
                  widthPct: clicks > 0 ? Math.max(8, Math.round((clicks / maxCount) * 100)) : 0,
                  stepRate: alerts > 0 ? `${data.funnel.alertCtrPct}% CTR` : 'INSUFFICIENT_DATA',
                  barClass: 'bg-emerald-500'
                },
                {
                  key: 'conversions',
                  label: 'Cuelinks Conversions',
                  displayValue: String(convs),
                  countLabel: `n=${convs}`,
                  widthPct: convs > 0 ? Math.max(8, Math.round((convs / maxCount) * 100)) : 0,
                  stepRate:
                    clicks > 0
                      ? `${Math.round((convs / clicks) * 1000) / 10}% CVR`
                      : 'INSUFFICIENT_DATA',
                  barClass: 'bg-emerald-400'
                },
                {
                  key: 'revenue',
                  label: 'Approved INR',
                  displayValue: formatINR(approvedINR),
                  countLabel: convs > 0 ? `n=${convs}` : 'n=0',
                  widthPct: approvedINR > 0 ? 100 : 0,
                  stepRate:
                    clicks > 0
                      ? `${formatINR(data.funnel.epcINR)} EPC`
                      : 'INSUFFICIENT_DATA',
                  barClass: 'bg-amber-400'
                }
              ];

              return (
                <div className="grid grid-cols-1 md:grid-cols-5 gap-3">
                  {stages.map((stage, idx) => (
                    <div
                      key={stage.key}
                      className="relative p-3 rounded-lg bg-slate-900 border border-slate-800 space-y-2"
                    >
                      <div className="flex items-center justify-between gap-1 text-[11px]">
                        <span className="text-slate-400 font-medium truncate">{stage.label}</span>
                        {idx < stages.length - 1 && (
                          <svg
                            className="hidden md:block w-3.5 h-3.5 text-slate-600 shrink-0"
                            viewBox="0 0 16 16"
                            fill="none"
                            aria-hidden="true"
                          >
                            <path
                              d="M3 8h10M9.5 4.5L13 8l-3.5 3.5"
                              stroke="currentColor"
                              strokeWidth="1.5"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            />
                          </svg>
                        )}
                      </div>
                      <div className="flex items-baseline justify-between gap-2 font-mono tabular-nums">
                        <span className="text-base font-bold text-white">{stage.displayValue}</span>
                        <span className="text-[10px] text-slate-500">{stage.countLabel}</span>
                      </div>
                      <div className="w-full h-1.5 rounded-full bg-slate-800 overflow-hidden">
                        <div
                          className={`h-full rounded-full ${stage.barClass} transition-all`}
                          style={{ width: `${stage.widthPct}%` }}
                        />
                      </div>
                      <div className="text-[10px] font-mono tabular-nums text-slate-400 truncate">
                        {stage.stepRate}
                      </div>
                    </div>
                  ))}
                </div>
              );
            })()}
          </div>

          {/* 2. Targeted 1-to-1 vs Broadcast Lift & Channel Split */}
          <div className="p-6 grid grid-cols-1 lg:grid-cols-2 gap-6">
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h4 className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
                  <TrendingUp className="w-3.5 h-3.5 text-emerald-400" aria-hidden="true" />
                  1-to-1 Targeted Alerts vs Broadcast Channels
                </h4>
                <span className="text-xs font-mono tabular-nums text-slate-400">
                  {data.lift.liftStatus === 'OBSERVED' && data.lift.epcLiftMultiple !== null
                    ? `${data.lift.epcLiftMultiple}× EPC lift (n=${data.lift.totalHumanClicks})`
                    : `INSUFFICIENT_SAMPLE (n=${data.lift.totalHumanClicks})`}
                </span>
              </div>

              <div className="overflow-x-auto border border-slate-800 rounded-lg">
                <table className="w-full text-xs text-left">
                  <thead className="bg-slate-950 text-slate-400 uppercase text-[10px] tracking-wider border-b border-slate-800">
                    <tr>
                      <th className="py-2.5 px-3">Surface</th>
                      <th className="py-2.5 px-3 text-right">Clicks</th>
                      <th className="py-2.5 px-3 text-right">Conv.</th>
                      <th className="py-2.5 px-3 text-right">Approved ₹</th>
                      <th className="py-2.5 px-3 text-right">EPC</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/80 font-mono tabular-nums">
                    <tr className="hover:bg-slate-800/30">
                      <td className="py-2.5 px-3 font-sans font-semibold text-emerald-300">
                        1-to-1 Watchlist Alerts
                      </td>
                      <td className="py-2.5 px-3 text-right text-white">
                        {data.lift.targetedAlerts.clicks}
                      </td>
                      <td className="py-2.5 px-3 text-right text-slate-200">
                        {data.lift.targetedAlerts.conversions}
                      </td>
                      <td className="py-2.5 px-3 text-right text-slate-200">
                        {formatINR(data.lift.targetedAlerts.commissionINR)}
                      </td>
                      <td className="py-2.5 px-3 text-right text-emerald-400">
                        {data.lift.targetedAlerts.epcStatus === 'OBSERVED'
                          ? formatINR(data.lift.targetedAlerts.epcINR)
                          : 'INSUFFICIENT_SAMPLE'}
                      </td>
                    </tr>
                    <tr className="hover:bg-slate-800/30">
                      <td className="py-2.5 px-3 font-sans text-slate-300">
                        Broadcast (Channel / Web)
                      </td>
                      <td className="py-2.5 px-3 text-right text-white">
                        {data.lift.broadcastChannels.clicks}
                      </td>
                      <td className="py-2.5 px-3 text-right text-slate-200">
                        {data.lift.broadcastChannels.conversions}
                      </td>
                      <td className="py-2.5 px-3 text-right text-slate-200">
                        {formatINR(data.lift.broadcastChannels.commissionINR)}
                      </td>
                      <td className="py-2.5 px-3 text-right text-slate-300">
                        {data.lift.broadcastChannels.epcStatus === 'OBSERVED'
                          ? formatINR(data.lift.broadcastChannels.epcINR)
                          : 'INSUFFICIENT_SAMPLE'}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </div>

            {/* Budget Band Coverage */}
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h4 className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
                  <Users className="w-3.5 h-3.5 text-cyan-400" aria-hidden="true" />
                  Buyer Budget Bands vs Live Inventory
                </h4>
                <span className="text-xs font-mono tabular-nums text-slate-400">
                  {data.funnel.unsubscribeSampleSize > 0
                    ? `Unsub rate: ${data.funnel.unsubscribeRatePct}% (n=${data.funnel.unsubscribeSampleSize})`
                    : 'Unsub rate: INSUFFICIENT_SAMPLE (n=0)'}
                </span>
              </div>

              <div className="overflow-x-auto border border-slate-800 rounded-lg">
                <table className="w-full text-xs text-left">
                  <thead className="bg-slate-950 text-slate-400 uppercase text-[10px] tracking-wider border-b border-slate-800">
                    <tr>
                      <th className="py-2.5 px-3">Budget Band</th>
                      <th className="py-2.5 px-3 text-right">Active Buyers</th>
                      <th className="py-2.5 px-3 text-right">Avg Cap</th>
                      <th className="py-2.5 px-3 text-right">Live Deals</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/80 font-mono tabular-nums">
                    {data.budgetBands.map((band) => (
                      <tr key={band.bandKey} className="hover:bg-slate-800/30">
                        <td className="py-2.5 px-3 font-sans text-slate-200">{band.label}</td>
                        <td className="py-2.5 px-3 text-right text-white">{band.activeWatchlists}</td>
                        <td className="py-2.5 px-3 text-right text-slate-400">
                          {band.avgBudgetINR ? formatINR(band.avgBudgetINR) : '—'}
                        </td>
                        <td
                          className={`py-2.5 px-3 text-right ${
                            band.activeWatchlists > 0 && band.matchingLiveDeals === 0
                              ? 'text-rose-400 font-semibold'
                              : 'text-emerald-400'
                          }`}
                        >
                          {band.matchingLiveDeals}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>

          {/* 3. Segment & Category Performance Matrix */}
          <div className="p-6 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h4 className="text-xs font-bold uppercase tracking-wider text-slate-300">
                  Segment Performance, Supply Coverage &amp; Closed-Loop Affinity Boost
                </h4>
                <p className="text-xs text-slate-400 mt-0.5">
                  Observed CTR and conversions feed bounded (+0..15) affinity weights into
                  BuyerTargetingEngine ranking. Segments with 0 alerts display INSUFFICIENT_SAMPLE.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <div className="relative">
                  <Search
                    className="w-3.5 h-3.5 text-slate-500 absolute left-2.5 top-1/2 -translate-y-1/2"
                    aria-hidden="true"
                  />
                  <input
                    type="text"
                    value={segmentFilter}
                    onChange={(e) => setSegmentFilter(e.target.value)}
                    placeholder="Filter segment..."
                    className="pl-8 pr-3 py-1.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-200 placeholder:text-slate-500 focus:outline-none focus:border-slate-600"
                  />
                </div>
                <label className="inline-flex items-center gap-1.5 text-xs text-slate-300 cursor-pointer select-none">
                  <input
                    type="checkbox"
                    checked={onlyDemandGaps}
                    onChange={(e) => setOnlyDemandGaps(e.target.checked)}
                    className="rounded border-slate-700 bg-slate-950 text-emerald-500"
                  />
                  Supply gaps only
                </label>
              </div>
            </div>

            {filteredSegments.length === 0 ? (
              <div className="p-6 rounded-lg bg-slate-950 border border-slate-800 text-center text-xs text-slate-400">
                No segments match the current filter. Subscribers from storefront watchlists and
                Telegram join quizzes appear here automatically.
              </div>
            ) : (
              <div className="overflow-x-auto border border-slate-800 rounded-lg">
                <table className="w-full text-xs text-left">
                  <thead className="bg-slate-950 text-slate-400 uppercase text-[10px] tracking-wider border-b border-slate-800">
                    <tr>
                      <th className="py-2.5 px-3">Segment / Category</th>
                      <th className="py-2.5 px-3 text-right">Watchlists</th>
                      <th className="py-2.5 px-3 text-right">TG Quiz</th>
                      <th className="py-2.5 px-3 text-right">Alerts (n)</th>
                      <th className="py-2.5 px-3 text-right">Clicks</th>
                      <th className="py-2.5 px-3 text-right">CTR</th>
                      <th className="py-2.5 px-3 text-right">Live Deals</th>
                      <th className="py-2.5 px-3 text-right">Affinity</th>
                      <th className="py-2.5 px-3">Supply Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/80">
                    {filteredSegments.map((seg) => {
                      const statusMeta = COVERAGE_STATUS_TEXT[seg.coverageStatus];
                      return (
                        <tr key={seg.segmentKey} className="hover:bg-slate-800/30">
                          <td className="py-2.5 px-3 font-medium text-white">{seg.label}</td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-200">
                            {seg.activeWatchlists}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-300">
                            {seg.telegramQuizJoins}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-300">
                            {seg.alertsSent}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums text-emerald-400">
                            {seg.verifiedClicks}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-200">
                            {seg.ctrStatus === 'OBSERVED'
                              ? `${seg.ctrPct}% (n=${seg.alertsSent})`
                              : 'INSUFFICIENT_SAMPLE'}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-200">
                            {seg.matchingLiveDeals}
                          </td>
                          <td className="py-2.5 px-3 text-right font-mono tabular-nums text-cyan-300">
                            {seg.affinityBoostPoints > 0 ? `+${seg.affinityBoostPoints}` : '0'}
                          </td>
                          <td className={`py-2.5 px-3 text-xs ${statusMeta.className}`}>
                            {statusMeta.label}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* 4. Actionable Unmet Buyer Demand Signals */}
          {data.unmetDemand.length > 0 && (
            <div className="p-6 space-y-3 bg-amber-950/10">
              <h4 className="text-xs font-bold uppercase tracking-wider text-amber-300 flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                Unmet Buyer Demand ({data.unmetDemand.length} Underserved Request
                {data.unmetDemand.length === 1 ? '' : 's'})
              </h4>
              <div className="divide-y divide-slate-800 border border-slate-800 rounded-lg bg-slate-950/80">
                {data.unmetDemand.map((item, idx) => (
                  <div
                    key={`${item.category}-${item.concern || idx}`}
                    className="px-4 py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                  >
                    <div className="space-y-0.5">
                      <div className="text-white font-semibold">
                        {item.category}
                        {item.concern ? ` · "${item.concern}"` : ''}
                      </div>
                      <div className="text-slate-400">{item.recommendedAction}</div>
                    </div>
                    <div className="font-mono tabular-nums text-slate-300 shrink-0">
                      {item.activeBuyers} buyer{item.activeBuyers === 1 ? '' : 's'}
                      {item.avgMaxBudgetINR ? ` · avg cap ${formatINR(item.avgMaxBudgetINR)}` : ''}
                      {' · '}
                      <span className="text-rose-400">{item.matchingLiveDeals} live deals</span>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Truth Footnote */}
          <div className="px-6 py-3 bg-slate-950/60 text-[11px] text-slate-500 flex flex-wrap items-center justify-between gap-2">
            <span>{data.truthNote}</span>
            <span className="font-mono">Updated {new Date(data.generatedAt).toLocaleTimeString()}</span>
          </div>
        </div>
      ) : null}
    </section>
  );
};
