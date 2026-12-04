import React, { useEffect, useState } from 'react';
import {
  BarChart3,
  Brain,
  Crosshair,
  Layers,
  ShieldCheck
} from 'lucide-react';
import { formatINR } from '@ai-marketing/shared';
import { fetchApi } from '../services/api.js';
import { TargetingAnalyticsPanel } from '../components/analytics/TargetingAnalyticsPanel.js';
import { AutonomousLearningPanel } from '../components/analytics/AutonomousLearningPanel.js';

interface AnalyticsProps {
  metrics: any;
  events: any[];
  attributions: any[];
}

type AnalyticsTab = 'aggregate' | 'targeting' | 'learning';

export const Analytics: React.FC<AnalyticsProps> = ({ events, attributions }) => {
  const [activeTab, setActiveTab] = useState<AnalyticsTab>('aggregate');
  const [activeModel, setActiveModel] = useState<'FIRST_TOUCH' | 'LAST_TOUCH' | 'LINEAR' | 'ASSISTED_CONVERSION'>('ASSISTED_CONVERSION');
  const [mediaKit, setMediaKit] = useState<any>(null);

  useEffect(() => {
    if (activeTab !== 'aggregate' || mediaKit !== null) return;
    let cancelled = false;
    fetchApi<{ mediaKit?: any }>('/owner/media-kit')
      .then((j) => {
        if (!cancelled && j?.mediaKit) setMediaKit(j.mediaKit);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [activeTab, mediaKit]);

  // Compute live channel attribution breakdown dynamically based strictly on selected activeModel
  const normalizeModel = (val?: string) => String(val || '').toUpperCase().trim();
  const activeNormalized = normalizeModel(activeModel);

  const effectiveAttributions = (attributions || []).filter((a) => {
    const rowModel = normalizeModel(a.model_type || a.attribution_model || a.model);
    return rowModel === activeNormalized;
  });

  const totalAttributedRevenueINR = effectiveAttributions.reduce(
    (acc, curr) => acc + (Number(curr.revenue_inr) || 0),
    0
  );

  const channelMap: Record<string, { count: number; revenueINR: number }> = {};
  for (const a of effectiveAttributions) {
    const ch = (a.channel || 'DIRECT').toUpperCase();
    if (!channelMap[ch]) channelMap[ch] = { count: 0, revenueINR: 0 };
    channelMap[ch].count += 1;
    channelMap[ch].revenueINR += Number(a.revenue_inr) || 0;
  }

  const channels = ['TELEGRAM', 'FACEBOOK', 'INSTAGRAM', 'YOUTUBE', 'WEB', 'DIRECT'];
  const channelAttributionBreakdown = channels.map((channel) => {
    const data = channelMap[channel] || { count: 0, revenueINR: 0 };
    const share =
      totalAttributedRevenueINR > 0
        ? Math.round((data.revenueINR / totalAttributedRevenueINR) * 100)
        : 0;
    return {
      channel,
      share,
      revenueINR: data.revenueINR
    };
  });

  const tabs: Array<{ id: AnalyticsTab; label: string; icon: React.ReactNode }> = [
    {
      id: 'aggregate',
      label: 'Aggregate Performance',
      icon: <BarChart3 className="w-3.5 h-3.5" aria-hidden="true" />
    },
    {
      id: 'targeting',
      label: 'Individual Targeting',
      icon: <Crosshair className="w-3.5 h-3.5" aria-hidden="true" />
    },
    {
      id: 'learning',
      label: 'Self-Audit & Learning',
      icon: <Brain className="w-3.5 h-3.5" aria-hidden="true" />
    }
  ];

  return (
    <div className="space-y-6">
      {/* Header + 3-Tab Segmented Toggle */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-extrabold text-white flex items-center gap-2">
            <BarChart3 className="w-5 h-5 text-cyan-400" />
            Unified Analytics &amp; Continuous Learning
          </h2>
          <p className="text-slate-400 text-xs mt-1">
            Evidence-only performance attribution, 1-to-1 buyer targeting telemetry, and 7-stage
            autonomous self-audit.
          </p>
        </div>

        <div
          role="tablist"
          aria-label="Analytics views"
          className="inline-flex flex-wrap gap-1 p-1 rounded-lg bg-slate-900 border border-slate-800 shrink-0"
        >
          {tabs.map((tab) => {
            const isActive = activeTab === tab.id;
            return (
              <button
                key={tab.id}
                role="tab"
                type="button"
                aria-selected={isActive}
                onClick={() => setActiveTab(tab.id)}
                className={`inline-flex items-center gap-1.5 px-3 py-1.5 rounded-md text-xs font-semibold transition-colors whitespace-nowrap ${
                  isActive
                    ? 'bg-cyan-500 text-slate-950 font-bold'
                    : 'text-slate-400 hover:text-slate-100'
                }`}
              >
                {tab.icon}
                {tab.label}
              </button>
            );
          })}
        </div>
      </div>

      {/* Tab 1: Aggregate Performance */}
      {activeTab === 'aggregate' && (
        <div className="space-y-6">
          {/* Attribution Model Selector */}
          <div className="p-6 rounded-xl bg-slate-900 border border-slate-800 space-y-4">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div>
                <h3 className="font-bold text-sm text-white flex items-center gap-2">
                  <Layers className="w-4 h-4 text-cyan-400" />
                  Attribution Model Comparison
                </h3>
                <p className="text-xs text-slate-400">
                  Evaluates channel contribution across multi-day customer consideration journeys. Zero synthetic numbers.
                </p>
              </div>

              <div className="flex flex-wrap gap-1 p-1 bg-slate-950 border border-slate-800 rounded-lg">
                {(['FIRST_TOUCH', 'LAST_TOUCH', 'LINEAR', 'ASSISTED_CONVERSION'] as const).map((model) => (
                  <button
                    key={model}
                    type="button"
                    onClick={() => setActiveModel(model)}
                    className={`px-3 py-1 rounded text-xs font-semibold transition-all whitespace-nowrap ${
                      activeModel === model
                        ? 'bg-cyan-500 text-slate-950 font-bold'
                        : 'text-slate-400 hover:text-slate-200'
                    }`}
                  >
                    {model.replace('_', ' ')}
                  </button>
                ))}
              </div>
            </div>

            {/* Channel Contribution Visualizer */}
            <div className="grid grid-cols-1 md:grid-cols-3 lg:grid-cols-6 gap-3 pt-2">
              {channelAttributionBreakdown.map((item) => (
                <div
                  key={item.channel}
                  className="p-4 rounded-lg bg-slate-950 border border-slate-800 space-y-2"
                >
                  <div className="flex items-center justify-between text-xs">
                    <span className="font-bold text-slate-200 text-[11px] truncate">{item.channel}</span>
                    <span className="font-mono tabular-nums font-bold text-cyan-400 text-[11px]">
                      {item.share}%
                    </span>
                  </div>
                  <div className="w-full bg-slate-800 h-1.5 rounded-full overflow-hidden">
                    <div className="bg-cyan-500 h-1.5 rounded-full" style={{ width: `${item.share}%` }} />
                  </div>
                  <div className="flex items-center justify-between text-[11px] text-slate-400 pt-1 font-mono tabular-nums">
                    <span>Attributed:</span>
                    <strong className="text-slate-100">{formatINR(item.revenueINR)}</strong>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Real Ingested Telemetry Event Stream */}
          <div className="p-6 rounded-xl bg-slate-900 border border-slate-800 space-y-4">
            <h3 className="font-bold text-sm text-white">
              Recent Telemetry Ingestions ({events?.length || 0})
            </h3>

            {!events || events.length === 0 ? (
              <div className="p-6 text-center text-slate-500 text-xs bg-slate-950 rounded-lg border border-slate-800">
                INSUFFICIENT_DATA (n=0) — no telemetry events ingested yet. Waiting for live user traffic and inquiries.
              </div>
            ) : (
              <div className="overflow-x-auto border border-slate-800 rounded-lg">
                <table className="w-full text-left text-xs text-slate-300">
                  <thead className="bg-slate-950 text-slate-400 uppercase font-semibold text-[10px] tracking-wider border-b border-slate-800">
                    <tr>
                      <th className="py-2.5 px-4">Event Type</th>
                      <th className="py-2.5 px-4">Channel</th>
                      <th className="py-2.5 px-4 text-right">Value (INR)</th>
                      <th className="py-2.5 px-4">Timestamp</th>
                      <th className="py-2.5 px-4">Status</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/60">
                    {events.map((e: any) => (
                      <tr key={e.id} className="hover:bg-slate-800/30">
                        <td className="py-2.5 px-4 font-semibold text-slate-100">{e.event_type}</td>
                        <td className="py-2.5 px-4">{e.channel}</td>
                        <td className="py-2.5 px-4 text-right font-mono tabular-nums font-bold text-emerald-400">
                          {formatINR(e.revenue_inr || 0)}
                        </td>
                        <td className="py-2.5 px-4 text-slate-500 font-mono text-[11px]">
                          {new Date(e.created_at).toLocaleTimeString()}
                        </td>
                        <td className="py-2.5 px-4 font-mono text-[11px] text-emerald-400">
                          INGESTED
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* Fact-Only Owner Media Kit */}
          <div className="p-6 rounded-xl bg-slate-900 border border-slate-800 space-y-3">
            <div className="flex items-center justify-between flex-wrap gap-2">
              <h3 className="font-bold text-sm text-white flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-emerald-400" />
                Fact-Only Owner Media Kit
              </h3>
              <span className="text-[11px] font-mono text-slate-400">
                {mediaKit?.baselineSince
                  ? `Baseline since ${mediaKit.baselineSince}`
                  : 'Baseline pending first snapshot'}
              </span>
            </div>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-3 text-xs">
              <div className="p-3 rounded-lg bg-slate-950 border border-slate-800">
                <div className="text-slate-400">Official Telegram Members</div>
                <div className="text-lg font-bold font-mono tabular-nums text-white mt-0.5">
                  {mediaKit?.telegramMembers !== null && mediaKit?.telegramMembers !== undefined
                    ? mediaKit.telegramMembers
                    : 'UNKNOWN'}
                </div>
              </div>
              <div className="p-3 rounded-lg bg-slate-950 border border-slate-800">
                <div className="text-slate-400">Verified Human Clicks (7d)</div>
                <div className="text-lg font-bold font-mono tabular-nums text-cyan-300 mt-0.5">
                  {mediaKit?.verifiedHumanClicks7d ?? 0}
                </div>
              </div>
              <div className="p-3 rounded-lg bg-slate-950 border border-slate-800">
                <div className="text-slate-400">Preview Views (UNOFFICIAL)</div>
                <div className="text-lg font-bold font-mono tabular-nums text-slate-300 mt-0.5">
                  {mediaKit?.telegramPreviewViewsUnofficial !== null &&
                  mediaKit?.telegramPreviewViewsUnofficial !== undefined
                    ? mediaKit.telegramPreviewViewsUnofficial
                    : 'UNKNOWN'}
                </div>
              </div>
            </div>
            <p className="text-[11px] text-slate-400">
              {mediaKit?.disclosurePolicy ||
                'Upfront #Ad / #Sponsored disclosure mandatory. Zero fabricated projections.'}
            </p>
          </div>
        </div>
      )}

      {/* Tab 2: Individual Targeting */}
      {activeTab === 'targeting' && <TargetingAnalyticsPanel />}

      {/* Tab 3: Self-Audit & Learning */}
      {activeTab === 'learning' && <AutonomousLearningPanel />}
    </div>
  );
};

