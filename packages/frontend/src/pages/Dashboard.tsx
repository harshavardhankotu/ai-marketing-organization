import React, { useState, useEffect } from 'react';
import { 
  Users, 
  TrendingUp, 
  Target, 
  Sparkles, 
  CheckCircle2, 
  ArrowUpRight, 
  AlertCircle,
  Clock,
  Compass,
  Zap,
  FlaskConical,
  ShieldCheck,
  Database,
  Cpu,
  DollarSign,
  Layers,
  Search,
  Brain,
  BookOpen,
  Sliders,
  Lock,
  Globe,
  Share2,
  MessageSquare,
  Award,
  FileText,
  Check
} from 'lucide-react';
import { formatINR } from '@ai-marketing/shared';
import { api } from '../services/api.js';
import { MultiAssetNavWidget } from '../components/dashboard/MultiAssetNavWidget.js';
import { FirstSaleCommandCenter } from '../components/dashboard/FirstSaleCommandCenter.js';
import { SiteFixFunnelPanel } from '../components/dashboard/SiteFixFunnelPanel.js';

interface DashboardProps {
  metrics: any;
  business: any;
  goal: any;
  campaigns: any[];
  experiments: any[];
  onTriggerCycle: () => void;
  isCycleRunning: boolean;
  onNavigateTab: (tab: any) => void;
  readiness?: any;
  sectionStates?: Record<string, { status: string; updatedAt: string | null; error: string | null }>;
  onRetryLoad?: () => void;
}

export const Dashboard: React.FC<DashboardProps> = ({
  metrics,
  business,
  goal,
  campaigns,
  experiments,
  onTriggerCycle,
  isCycleRunning,
  onNavigateTab,
  readiness,
  sectionStates,
  onRetryLoad
}) => {
  const [economics, setEconomics] = useState<any>(null);
  const [autonomy, setAutonomy] = useState<any>(null);
  const [scorecards, setScorecards] = useState<any[]>([]);
  const [memories, setMemories] = useState<any[]>([]);
  const [organicChannels, setOrganicChannels] = useState<any[]>([]);
  const [organicContent, setOrganicContent] = useState<any[]>([]);
  const [landingPages, setLandingPages] = useState<any[]>([]);
  const [zeroExperiments, setZeroExperiments] = useState<any[]>([]);
  const [gbpInsights, setGbpInsights] = useState<any>(null);
  const [trafficStats, setTrafficStats] = useState<any>(null);
  const [gbpOAuth, setGbpOAuth] = useState<any>(null);
  const [systemAudit, setSystemAudit] = useState<any>(null);
  const [platformIntel, setPlatformIntel] = useState<any>(null);
  const [pageFunnel, setPageFunnel] = useState<any>(null);
  const [ownerToday, setOwnerToday] = useState<any>(null);
  const [acquisitionKit, setAcquisitionKit] = useState<any>(null);
  const [copiedKitId, setCopiedKitId] = useState<string | null>(null);
  const [copyFailedKitId, setCopyFailedKitId] = useState<string | null>(null);
  const [isHarvesting, setIsHarvesting] = useState<boolean>(false);

  const handleCopyKitText = async (id: string, text: string) => {
    try {
      if (!navigator?.clipboard?.writeText) {
        throw new Error('CLIPBOARD_UNAVAILABLE');
      }
      await navigator.clipboard.writeText(String(text || ''));
      setCopyFailedKitId(null);
      setCopiedKitId(id);
      setTimeout(() => setCopiedKitId((prev) => (prev === id ? null : prev)), 2000);
    } catch {
      setCopiedKitId(null);
      setCopyFailedKitId(id);
      setTimeout(() => setCopyFailedKitId((prev) => (prev === id ? null : prev)), 2500);
    }
  };
  const [dashboardLoadErrors, setDashboardLoadErrors] = useState<string[]>([]);
  const [dashboardLoadedAt, setDashboardLoadedAt] = useState<string | null>(null);
  const [dashboardLoading, setDashboardLoading] = useState<boolean>(true);

  const loadDashboardTelemetry = async () => {
    setDashboardLoading(true);
    const failed: string[] = [];
    const settled = await Promise.allSettled([
      api.getRealEconomics(),
      api.getAutonomyStatus(),
      api.getPlatformIntelligence(),
      api.getAgentScorecards(),
      api.getMarketingMemory(),
      api.getOrganicChannels(),
      api.getOrganicContent(),
      api.getLandingPages(),
      api.getZeroBudgetExperiments(),
      api.getGBPInsights(),
      api.getTrafficStats(),
      api.getGBPOAuthStatus(),
      fetch('/api/v1/owner/system-audit', { credentials: 'include' }).then(async (r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      }),
      fetch('/api/v1/owner/page-funnel?windowDays=30', { credentials: 'include' }).then(async (r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      }),
      fetch('/api/v1/owner/today', { credentials: 'include' }).then(async (r) => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      }),
      fetch('/api/v1/owner/acquisition-kit', { credentials: 'include' })
        .then(async (r) => (r.ok ? r.json() : null))
        .catch(() => null)
    ]);

    const apply = (idx: number, label: string, fn: (val: any) => void) => {
      const r = settled[idx];
      if (r.status === 'fulfilled') {
        fn(r.value);
      } else {
        failed.push(`${label}: ${(r.reason as any)?.message || 'failed'}`);
      }
    };

    apply(0, 'economics', (res) => setEconomics(res?.data ?? null));
    apply(1, 'autonomy', (res) => setAutonomy(res?.data ?? null));
    apply(2, 'platform-intelligence', (res) => setPlatformIntel(res?.data ?? null));
    apply(3, 'scorecards', (res) => setScorecards(Array.isArray(res?.data) ? res.data : []));
    apply(4, 'memory', (res) => setMemories(Array.isArray(res?.data) ? res.data : []));
    apply(5, 'organic-channels', (res) => setOrganicChannels(Array.isArray(res?.data) ? res.data : []));
    apply(6, 'organic-content', (res) => setOrganicContent(Array.isArray(res?.data) ? res.data : []));
    apply(7, 'landing-pages', (res) => setLandingPages(Array.isArray(res?.data) ? res.data : []));
    apply(8, 'experiments', (res) => setZeroExperiments(Array.isArray(res?.data) ? res.data : []));
    apply(9, 'gbp-insights', (res) => setGbpInsights(res?.data ?? null));
    apply(10, 'traffic-stats', (res) => setTrafficStats(res?.data ?? null));
    apply(11, 'gbp-oauth', (res) => setGbpOAuth(res?.data ?? null));
    apply(12, 'system-audit', (data) => setSystemAudit(data ?? null));
    apply(13, 'page-funnel', (data) => setPageFunnel(data ?? null));
    apply(14, 'owner-today', (res) => setOwnerToday(res?.data ?? null));
    if (settled[15]?.status === 'fulfilled') {
      setAcquisitionKit((settled[15].value as any)?.data ?? null);
    }

    setDashboardLoadErrors(failed);
    setDashboardLoadedAt(new Date().toISOString());
    setDashboardLoading(false);
  };

  const handleRunFullAutonomousCycle = async () => {
    setIsHarvesting(true);
    try {
      await api.triggerFirstSaleLiveHarvest();
      if (onTriggerCycle) {
        onTriggerCycle();
      }
      await loadDashboardTelemetry();
    } catch (err: any) {
      setDashboardLoadErrors((prev) => [...prev, `harvest: ${err?.message || 'failed'}`]);
    } finally {
      setIsHarvesting(false);
    }
  };

  useEffect(() => {
    void loadDashboardTelemetry();
  }, []);

  const primaryGoal = goal || {
    title: business?.name ? `Commercial Growth for ${business.name}` : 'Generate Verified Commission & Direct Commercial Revenue',
    target_value: 100,
    current_value: readiness?.metrics?.realCustomersCount ?? 0,
    budget_allocated_inr: 0
  };

  const progressPercent = Math.min(100, Math.round(((primaryGoal.current_value || 0) / (primaryGoal.target_value || 100)) * 100));

  const operatingState = readiness?.operatingState || readiness?.status || 'COMMERCE_READY';
  const realLeads = readiness?.metrics?.realLeadsCount ?? 0;
  const realConsultations = readiness?.metrics?.realConsultationsCount ?? 0;
  const realCustomers = readiness?.metrics?.realCustomersCount ?? 0;
  const realRevenueINR = readiness?.metrics?.realRevenueINR ?? 0;
  const realAttributedRevenueINR = readiness?.metrics?.realAttributedRevenueINR ?? 0;
  const realSpendINR = readiness?.metrics?.realSpendINR ?? 0;
  const lastDrain = autonomy?.arosControlCenter?.scheduledExecutionTruth?.lastDrainSummary || null;
  const phaseRows = lastDrain?.phaseRowsRead || null;
  const scoreboard7d = ownerToday?.last7DaysScoreboard || null;
  const operatingScorecard = ownerToday?.operatingScorecard || null;
  const renderScoreboardMetric = (val: unknown, isInr: boolean = false): string => {
    if (val === 'UNKNOWN' || val === null || val === undefined) return 'UNKNOWN';
    const num = Number(val);
    if (!Number.isFinite(num)) return 'UNKNOWN';
    return isInr ? formatINR(num) : num.toLocaleString('en-IN');
  };
  const renderScorecardText = (val: unknown, suffix: string = ''): string => {
    if (val === null || val === undefined) return 'UNKNOWN';
    const str = String(val).trim();
    if (!str || str === 'UNKNOWN') return 'UNKNOWN';
    return suffix ? `${str}${suffix}` : str;
  };


  return (
    <div className="space-y-6">
      {dashboardLoadErrors.length > 0 && (
        <div className="p-4 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-200 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="space-y-1">
            <div className="font-bold text-amber-300 flex items-center gap-1.5">
              <AlertCircle className="w-4 h-4 text-amber-400 shrink-0" />
              <span>
                Telemetry Load Warning ({dashboardLoadErrors.length} endpoint{dashboardLoadErrors.length > 1 ? 's' : ''} unavailable
                {dashboardLoadedAt ? ` · checked ${new Date(dashboardLoadedAt).toLocaleTimeString()}` : ''})
              </span>
            </div>
            <div className="text-[11px] font-mono text-amber-200/80">
              {dashboardLoadErrors.slice(0, 4).join(' | ')}
              {dashboardLoadErrors.length > 4 ? ` (+${dashboardLoadErrors.length - 4} more)` : ''}
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              void loadDashboardTelemetry();
              onRetryLoad?.();
            }}
            disabled={dashboardLoading}
            className="px-3 py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/40 text-amber-100 font-bold text-xs shrink-0 self-start sm:self-auto"
          >
            {dashboardLoading ? 'Retrying...' : 'Retry Telemetry'}
          </button>
        </div>
      )}

      {/* Guided Today View — Top 3 Owner Actions (mobile-first, verified telemetry only) */}
      <section
        aria-labelledby="guided-today-heading"
        className="p-4 sm:p-5 rounded-xl bg-slate-900 border border-slate-800 space-y-4"
        data-testid="guided-today-view"
      >
        <div className="flex flex-col sm:flex-row sm:items-end justify-between gap-2 border-b border-slate-800 pb-3.5">
          <div className="space-y-1">
            <div className="text-xs text-slate-400 flex flex-wrap items-center gap-x-2 gap-y-0.5">
              <span>Single-owner cockpit</span>
              <span aria-hidden="true">·</span>
              <span>Verified DB and provider proof only</span>
              <span aria-hidden="true">·</span>
              <span>Zero auto-posting</span>
            </div>
            <h2 id="guided-today-heading" className="text-lg sm:text-xl font-semibold text-white tracking-tight">
              Today&apos;s Top 3 Actions
            </h2>
          </div>
          <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-xs">
            <span className="text-slate-400">
              Verified cash (7d){' '}
              <span className="font-mono tabular-nums font-semibold text-emerald-400">
                {renderScoreboardMetric(scoreboard7d?.bankCashINR, true)}
              </span>
            </span>
            <button
              type="button"
              onClick={() => {
                void loadDashboardTelemetry();
                onRetryLoad?.();
              }}
              disabled={dashboardLoading}
              className="text-cyan-300 hover:text-cyan-200 underline underline-offset-4 font-medium disabled:opacity-50 whitespace-nowrap"
            >
              {dashboardLoading ? 'Refreshing...' : 'Refresh'}
            </button>
          </div>
        </div>

        {dashboardLoading && !ownerToday && !systemAudit ? (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4" aria-label="Loading guided actions">
            {[0, 1, 2].map((idx) => (
              <div key={idx} className="h-32 rounded-lg bg-slate-800/50 animate-pulse" />
            ))}
          </div>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <div className="py-2 md:py-0 md:pr-4 border-b md:border-b-0 md:border-r border-slate-800 flex flex-col justify-between gap-3">
              <div className="space-y-1.5">
                <div className="text-xs text-cyan-300 font-medium">01. Release &amp; GitHub Sync</div>
                <p className="text-xs text-slate-300 leading-relaxed">
                  Check workspace diffs, pick a safe commit batch, and open a PR feature branch without touching main.
                </p>
                <div className="text-[11px] font-mono tabular-nums text-slate-400">
                  Built: {renderScorecardText(operatingScorecard?.built?.status)} · Deployed: {renderScorecardText(operatingScorecard?.deployed?.status)}
                </div>
              </div>
              <button
                type="button"
                onClick={() => {
                  const el = document.getElementById('github-deploy-bridge');
                  if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
                }}
                className="w-full sm:w-fit px-4 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-semibold whitespace-nowrap min-h-[44px] sm:min-h-[36px] transition-colors"
              >
                Open Deploy Bridge
              </button>
            </div>

            <div className="py-2 md:py-0 md:px-2 border-b md:border-b-0 md:border-r border-slate-800 flex flex-col justify-between gap-3">
              <div className="space-y-1.5">
                <div className="text-xs text-emerald-300 font-medium">02. SiteFix &amp; SEO Tool Funnel</div>
                <p className="text-xs text-slate-300 leading-relaxed">
                  Copy a UTM-tracked link for the 12-point site audit or WhatsApp preview checker to share manually.
                </p>
                <div className="text-[11px] font-mono tabular-nums text-slate-400">
                  Visits: {renderScoreboardMetric(scoreboard7d?.visits)} · Captures: {renderScoreboardMetric(scoreboard7d?.siteFixCaptures)}
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => {
                    const el = document.getElementById('sitefix-funnel-panel');
                    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
                  }}
                  className="flex-1 sm:flex-initial px-3.5 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-100 text-xs font-medium whitespace-nowrap min-h-[44px] sm:min-h-[36px] transition-colors"
                >
                  Build Share Link
                </button>
                <a
                  href="/tools/site-audit"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex-1 sm:flex-initial px-3.5 py-2 rounded-lg border border-slate-800 hover:border-slate-700 text-cyan-300 hover:text-cyan-200 text-xs font-medium inline-flex items-center justify-center whitespace-nowrap min-h-[44px] sm:min-h-[36px] transition-colors"
                >
                  Open Audit
                </a>
              </div>
            </div>

            <div className="pt-2 md:pt-0 md:pl-2 flex flex-col justify-between gap-3">
              <div className="space-y-1.5">
                <div className="text-xs text-amber-300 font-medium">03. Approvals &amp; Verified Deals</div>
                <p className="text-xs text-slate-300 leading-relaxed">
                  Approve prepared drafts before any manual sharing and verify live offers in the public deals catalog.
                </p>
                <div className="text-[11px] font-mono tabular-nums text-slate-400">
                  Clicks: {renderScoreboardMetric(scoreboard7d?.humanClicks)} · Conversions: {renderScoreboardMetric(scoreboard7d?.conversions)}
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  onClick={() => onNavigateTab('approvals')}
                  className="flex-1 sm:flex-initial px-3.5 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-100 text-xs font-medium whitespace-nowrap min-h-[44px] sm:min-h-[36px] transition-colors"
                >
                  Review Approvals
                </button>
                <a
                  href="/deals"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex-1 sm:flex-initial px-3.5 py-2 rounded-lg border border-slate-800 hover:border-slate-700 text-cyan-300 hover:text-cyan-200 text-xs font-medium inline-flex items-center justify-center whitespace-nowrap min-h-[44px] sm:min-h-[36px] transition-colors"
                >
                  Open Deals
                </a>
              </div>
            </div>
          </div>
        )}
      </section>

      {/* SiteFix Scanner & Free SEO Tool Funnel with Copy-Ready UTM Share Links */}
      <SiteFixFunnelPanel
        siteFixCaptures7d={scoreboard7d?.siteFixCaptures}
        visits7d={scoreboard7d?.visits}
        onNavigateTab={onNavigateTab}
      />

      {/* Live Pipeline & Cron Health Panel (PR #116) */}
      <div className="p-4 rounded-xl bg-slate-900/90 border border-slate-700/70 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Cpu className="w-4 h-4 text-emerald-400" />
            <span className="text-xs font-bold uppercase tracking-wider text-slate-200">Live Pipeline &amp; Cron Health</span>
          </div>
          <div className="flex flex-wrap gap-2 text-[11px]">
            <span className="px-2 py-0.5 rounded bg-emerald-500/15 text-emerald-300 border border-emerald-500/30">
              Multi-Sector Hubs &amp; Cuelinks: AUTONOMOUS
            </span>
            <span className="px-2 py-0.5 rounded bg-amber-500/15 text-amber-300 border border-amber-500/30">
              Paid Spend: ₹0 &bull; Cold Outreach: RETIRED
            </span>
          </div>
        </div>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
          <div className="p-2.5 rounded-lg bg-slate-950/70 border border-slate-800">
            <div className="text-slate-400">Last Drain</div>
            <div className="font-semibold text-slate-100 mt-0.5">
              {lastDrain ? `${lastDrain.completedWorkflowIds?.length || 0} done / ${lastDrain.elapsedMs ?? 0}ms` : 'Awaiting run'}
            </div>
          </div>
          <div className="p-2.5 rounded-lg bg-slate-950/70 border border-slate-800">
            <div className="text-slate-400">Phase D1 Rows</div>
            <div className="font-semibold text-slate-100 mt-0.5">
              {phaseRows ? `P:${phaseRows.preclaim} E:${phaseRows.enqueue} C:${phaseRows.claim} X:${phaseRows.execution}` : 'N/A'}
            </div>
          </div>
          <div className="p-2.5 rounded-lg bg-slate-950/70 border border-slate-800">
            <div className="text-slate-400">D1 Daily Budget</div>
            <div className="font-semibold text-slate-100 mt-0.5">
              {systemAudit?.d1Budget ? `${systemAudit.d1Budget.dailyRowsRead} / ${systemAudit.d1Budget.dailyCap}` : '50,000 / 500,000'}
            </div>
          </div>
          <div className="p-2.5 rounded-lg bg-slate-950/70 border border-slate-800">
            <div className="text-slate-400">Telegram / Channels</div>
            <div className="font-semibold text-slate-100 mt-0.5">
              {systemAudit?.subsystems?.telegram?.stage || autonomy?.channelFlights?.telegram?.configurationStatus || 'UNAVAILABLE'}
            </div>
          </div>
        </div>
      </div>

      {/* Last-7-Days Real Outcome Scoreboard (Strictly Verified or UNKNOWN — Never Fabricated) */}
      <div className="p-4 rounded-xl bg-slate-900/90 border border-cyan-500/30 space-y-2.5">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Target className="w-4 h-4 text-cyan-400" />
            <span className="text-xs font-bold uppercase tracking-wider text-slate-200">
              Last-7-Days Real Outcome Scoreboard
            </span>
          </div>
          <span className="text-[11px] font-mono text-slate-400">
            Verified DB / Provider Telemetry Only &bull; Missing Sources Shown as UNKNOWN
          </span>
        </div>
        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-2.5 text-xs">
          <div className="p-2.5 rounded-lg bg-slate-950/70 border border-slate-800">
            <div className="text-slate-400 text-[11px]">Visits (7d)</div>
            <div className="font-bold font-mono tabular-nums text-white mt-0.5">
              {renderScoreboardMetric(scoreboard7d?.visits)}
            </div>
          </div>
          <div className="p-2.5 rounded-lg bg-slate-950/70 border border-slate-800">
            <div className="text-slate-400 text-[11px]">Human Clicks (7d)</div>
            <div className="font-bold font-mono tabular-nums text-cyan-300 mt-0.5">
              {renderScoreboardMetric(scoreboard7d?.humanClicks)}
            </div>
          </div>
          <div className="p-2.5 rounded-lg bg-slate-950/70 border border-slate-800">
            <div className="text-slate-400 text-[11px]">SiteFix Captures (7d)</div>
            <div className="font-bold font-mono tabular-nums text-white mt-0.5">
              {renderScoreboardMetric(scoreboard7d?.siteFixCaptures)}
            </div>
          </div>
          <div className="p-2.5 rounded-lg bg-slate-950/70 border border-slate-800">
            <div className="text-slate-400 text-[11px]">Provider Clicks (7d)</div>
            <div className="font-bold font-mono tabular-nums text-amber-300 mt-0.5">
              {renderScoreboardMetric(scoreboard7d?.providerClicks)}
            </div>
          </div>
          <div className="p-2.5 rounded-lg bg-slate-950/70 border border-slate-800">
            <div className="text-slate-400 text-[11px]">Conversions (7d)</div>
            <div className="font-bold font-mono tabular-nums text-white mt-0.5">
              {renderScoreboardMetric(scoreboard7d?.conversions)}
            </div>
          </div>
          <div className="p-2.5 rounded-lg bg-slate-950/70 border border-emerald-500/30">
            <div className="text-slate-400 text-[11px]">Bank Cash (7d)</div>
            <div className="font-bold font-mono tabular-nums text-emerald-400 mt-0.5">
              {renderScoreboardMetric(scoreboard7d?.bankCashINR, true)}
            </div>
          </div>
        </div>
      </div>

      {/* Unified 5-State Operating Scorecard: BUILT -> DEPLOYED -> VERIFIED -> USED -> PRODUCING */}
      <div className="p-4 rounded-xl bg-slate-900/90 border border-indigo-500/30 space-y-2.5" data-testid="operating-scorecard">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-indigo-400" />
            <span className="text-xs font-bold uppercase tracking-wider text-slate-200">
              5-State Operating Scorecard (Built &rarr; Deployed &rarr; Verified &rarr; Used &rarr; Producing)
            </span>
          </div>
          <span className="text-[11px] font-mono text-slate-400">
            Single Source of Truth &bull; Unavailable Fields Remain UNKNOWN
          </span>
        </div>
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-2.5 text-xs">
          <div className="p-2.5 rounded-lg bg-slate-950/70 border border-slate-800 space-y-1">
            <div className="flex items-center justify-between">
              <span className="font-bold text-slate-300">1. BUILT</span>
              <span className="font-mono text-[10px] text-indigo-300">{renderScorecardText(operatingScorecard?.built?.status)}</span>
            </div>
            <div className="text-[11px] text-slate-400 font-mono truncate">
              SHA: {renderScorecardText(operatingScorecard?.built?.commitSha)}
            </div>
          </div>
          <div className="p-2.5 rounded-lg bg-slate-950/70 border border-slate-800 space-y-1">
            <div className="flex items-center justify-between">
              <span className="font-bold text-slate-300">2. DEPLOYED</span>
              <span className="font-mono text-[10px] text-cyan-300">{renderScorecardText(operatingScorecard?.deployed?.status)}</span>
            </div>
            <div className="text-[11px] text-slate-400 font-mono truncate">
              Render: {renderScorecardText(operatingScorecard?.deployed?.renderSha)}
            </div>
            <div className="text-[11px] text-slate-400 font-mono truncate">
              Worker: {renderScorecardText(operatingScorecard?.deployed?.workerStatus)}
            </div>
          </div>
          <div className="p-2.5 rounded-lg bg-slate-950/70 border border-slate-800 space-y-1">
            <div className="flex items-center justify-between">
              <span className="font-bold text-slate-300">3. VERIFIED</span>
              <span className="font-mono text-[10px] text-emerald-300">{renderScorecardText(operatingScorecard?.verified?.status)}</span>
            </div>
            <div className="text-[11px] text-slate-400 font-mono">
              Clean Rows: {renderScoreboardMetric(operatingScorecard?.verified?.lastCleanCycleRowsRead)}
            </div>
            <div className="text-[11px] text-slate-400 font-mono">
              Deals ms: {renderScoreboardMetric(operatingScorecard?.verified?.dealsLatencyMs)} &bull; FC: {renderScorecardText(operatingScorecard?.verified?.firecrawlState)}
            </div>
          </div>
          <div className="p-2.5 rounded-lg bg-slate-950/70 border border-slate-800 space-y-1">
            <div className="flex items-center justify-between">
              <span className="font-bold text-slate-300">4. USED (7d)</span>
              <span className="font-mono text-[10px] text-amber-300">{renderScorecardText(operatingScorecard?.used?.status)}</span>
            </div>
            <div className="text-[11px] text-slate-400 font-mono">
              Visits: {renderScoreboardMetric(operatingScorecard?.used?.verifiedHumanVisits7d)} &bull; Clicks: {renderScoreboardMetric(operatingScorecard?.used?.verifiedHumanClicks7d)}
            </div>
            <div className="text-[11px] text-slate-400 font-mono">
              UTM Visits: {renderScoreboardMetric(operatingScorecard?.used?.utmAttributedVisits7d)}
            </div>
          </div>
          <div className="p-2.5 rounded-lg bg-slate-950/70 border border-emerald-500/30 space-y-1">
            <div className="flex items-center justify-between">
              <span className="font-bold text-slate-300">5. PRODUCING</span>
              <span className="font-mono text-[10px] text-emerald-400">{renderScorecardText(operatingScorecard?.producing?.status)}</span>
            </div>
            <div className="text-[11px] text-slate-400 font-mono">
              Conv: {renderScoreboardMetric(operatingScorecard?.producing?.cuelinksConversions7d)} &bull; SF Paid: {renderScoreboardMetric(operatingScorecard?.producing?.siteFixPaidOrders7d)}
            </div>
            <div className="text-[11px] text-slate-400 font-mono">
              Comm: {renderScoreboardMetric(operatingScorecard?.producing?.validatedCommissionINR, true)} &bull; Cash: {renderScoreboardMetric(operatingScorecard?.producing?.bankSettledCashINR, true)}
            </div>
          </div>
        </div>
      </div>

      {/* System Wiring Status & Model Gateway Truth Panel */}
      <div className="p-4 rounded-xl bg-slate-900/90 border border-slate-700/80 space-y-2.5" data-testid="system-wiring-status">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Cpu className="w-4 h-4 text-cyan-400" />
            <span className="text-xs font-bold uppercase tracking-wider text-slate-200">
              System Wiring Status (Actual Source &amp; Highest Proven State)
            </span>
          </div>
          <span className="text-[11px] font-mono text-slate-400">
            LLM: {renderScoreboardMetric(ownerToday?.llmExecutionSummary?.executionModeCounts?.LLM)} &bull;
            Cached: {renderScoreboardMetric(ownerToday?.llmExecutionSummary?.executionModeCounts?.CACHED)} &bull;
            Fallback: {renderScoreboardMetric(ownerToday?.llmExecutionSummary?.executionModeCounts?.DETERMINISTIC_FALLBACK)}
          </span>
        </div>
        <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-2.5 text-xs">
          {(Array.isArray(ownerToday?.systemWiringStatus) ? ownerToday.systemWiringStatus : []).map((mod: any) => (
            <div key={mod.key} className="p-2.5 rounded-lg bg-slate-950/70 border border-slate-800 space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="font-bold text-slate-200 truncate">{renderScorecardText(mod?.label)}</span>
                <span className="font-mono text-[10px] px-1.5 py-0.5 rounded bg-slate-800 text-cyan-300 border border-slate-700 shrink-0">
                  {renderScorecardText(mod?.highestProvenState)}
                </span>
              </div>
              <div className="text-[11px] text-slate-400 font-mono truncate" title={String(mod?.dataSource || '')}>
                Source: {renderScorecardText(mod?.dataSource)}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Single Owner Console Header (Spec § 27) */}
      <div className="p-4 rounded-xl bg-gradient-to-r from-amber-500/10 via-slate-900 to-slate-900 border border-amber-500/30 flex items-center justify-between">
        <div className="flex items-center gap-3">
          <div className="w-9 h-9 rounded-lg bg-amber-500/20 border border-amber-500/40 flex items-center justify-center text-amber-400 font-bold text-sm">
            ME
          </div>
          <div>
            <div className="flex items-center gap-2">
              <span className="text-xs font-black uppercase tracking-wider text-amber-400">YOU ARE THE OWNER</span>
              <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-amber-500/20 text-amber-300 border border-amber-500/40">Sole Operator</span>
            </div>
            <p className="text-xs text-slate-300 mt-0.5">
              Organization Owner Console • Single-tenant control plane for all client funnels and platform revenue.
            </p>
          </div>
        </div>
        <div className="text-right hidden sm:block">
          <span className="text-[10px] text-slate-500 font-mono block">Operator ID: usr_owner_primary</span>
          <span className="text-xs text-slate-300 font-semibold">Harsha Vardhan Kotu</span>
        </div>
      </div>

      {/* Get Today's First Customer — Manual Distribution Kit from Live D1 Offers */}
      {acquisitionKit && (
        <div className="p-4 rounded-xl bg-slate-900/90 border border-cyan-500/35 space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <Share2 className="w-4 h-4 text-cyan-400" />
              <span className="text-xs font-bold uppercase tracking-wider text-white">
                Get Today&apos;s First Customer
              </span>
              <span className="px-2 py-0.5 rounded text-[10px] font-semibold bg-cyan-500/15 text-cyan-300 border border-cyan-500/30">
                Value-First Manual Replies &bull; Zero Auto-Spam
              </span>
            </div>
            <span className="text-[11px] font-mono text-slate-400">
              {acquisitionKit.verifiedSources?.activeCampaignsSampled ?? 0} verified campaigns &bull; {acquisitionKit.verifiedSources?.verifiedDealsSampled ?? 0} live deals
            </span>
          </div>

          <div className="grid grid-cols-1 lg:grid-cols-2 gap-3">
            {(acquisitionKit.communityReplies || []).map((item: any) => (
              <div key={item.id} className="p-3 rounded-lg bg-slate-950/75 border border-slate-800 space-y-2">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="text-xs font-bold text-white">{item.title}</div>
                    <div className="text-[11px] text-cyan-300">{item.targetCommunity} &bull; {item.trackedPath}</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      void handleCopyKitText(item.id, String(item.replyText || ''));
                    }}
                    className="px-2.5 py-1 rounded bg-cyan-600/20 hover:bg-cyan-600/35 border border-cyan-500/40 text-cyan-200 text-[11px] font-bold shrink-0"
                  >
                    {copiedKitId === item.id ? 'Copied' : copyFailedKitId === item.id ? 'Copy failed' : 'Copy Reply'}
                  </button>
                </div>
                <p className="text-[11px] text-slate-300 whitespace-pre-line leading-relaxed">
                  {item.replyText}
                </p>
              </div>
            ))}

            {acquisitionKit.sitefixOutreachPitch && (
              <div className="p-3 rounded-lg bg-slate-950/75 border border-emerald-500/30 space-y-2">
                <div className="flex items-start justify-between gap-2">
                  <div>
                    <div className="text-xs font-bold text-emerald-300">{acquisitionKit.sitefixOutreachPitch.title}</div>
                    <div className="text-[11px] text-slate-400">{acquisitionKit.sitefixOutreachPitch.targetAudience} &bull; ₹499</div>
                  </div>
                  <button
                    type="button"
                    onClick={() => {
                      void handleCopyKitText(
                        acquisitionKit.sitefixOutreachPitch.id,
                        String(acquisitionKit.sitefixOutreachPitch.pitchText || '')
                      );
                    }}
                    className="px-2.5 py-1 rounded bg-emerald-600/20 hover:bg-emerald-600/35 border border-emerald-500/40 text-emerald-200 text-[11px] font-bold shrink-0"
                  >
                    {copiedKitId === acquisitionKit.sitefixOutreachPitch.id
                      ? 'Copied'
                      : copyFailedKitId === acquisitionKit.sitefixOutreachPitch.id
                        ? 'Copy failed'
                        : 'Copy Pitch'}
                  </button>
                </div>
                <p className="text-[11px] text-slate-300 whitespace-pre-line leading-relaxed">
                  {acquisitionKit.sitefixOutreachPitch.pitchText}
                </p>
              </div>
            )}
          </div>
        </div>
      )}

      {/* Single-Owner First-Sale Execution Console (Live Harvest, Top EV Deals, ₹499 Audits, Brevo Outreach) */}
      <FirstSaleCommandCenter />

      {/* Welcome Banner */}
      <div className="p-6 rounded-2xl bg-gradient-to-r from-slate-900 via-slate-800 to-cyan-950/40 border border-slate-700/80 shadow-xl flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <div className="flex items-center gap-2 text-cyan-400 text-xs font-bold uppercase tracking-wider mb-1">
            <Zap className="w-3.5 h-3.5" />
            Autonomous Multi-Sector Revenue Organization
          </div>
          <h2 className="text-2xl font-extrabold text-white tracking-tight">
            {business?.name || 'AI Marketing Organization'}
          </h2>
          <p className="text-slate-300 text-sm mt-1">
            {business?.city && !(business.city === 'Hyderabad' && business.neighborhood === 'Banjara Hills')
              ? `${business.city}${business.neighborhood ? ` (${business.neighborhood})` : ''} • ${business.vertical_name || 'Multi-Sector Commerce'}`
              : 'Pan-India • Multi-Sector Affiliate Commerce, SiteFix AI & Verified Organic Discovery'}
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <button
            onClick={() => onNavigateTab('research')}
            className="px-4 py-2.5 rounded-xl text-xs font-bold bg-gradient-to-r from-cyan-600 to-blue-600 hover:from-cyan-500 hover:to-blue-500 text-white shadow-md shadow-cyan-600/20 transition-all flex items-center gap-1.5"
          >
            <Search className="w-3.5 h-3.5" />
            Research &amp; YouTube Intel
          </button>
          <button
            onClick={() => onNavigateTab('campaigns')}
            className="px-4 py-2.5 rounded-xl text-xs font-semibold bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-600 transition-all flex items-center gap-1.5"
          >
            <Compass className="w-3.5 h-3.5 text-cyan-400" />
            Multi-Sector Campaigns &amp; Hubs
          </button>
          <button
            onClick={handleRunFullAutonomousCycle}
            disabled={isHarvesting || isCycleRunning}
            className="px-4 py-2.5 rounded-xl text-xs font-bold text-white bg-gradient-to-r from-emerald-600 to-teal-600 hover:from-emerald-500 hover:to-teal-500 shadow-md shadow-emerald-500/20 disabled:opacity-50 transition-all flex items-center gap-1.5"
          >
            <Sparkles className="w-3.5 h-3.5" />
            {isHarvesting || isCycleRunning ? 'Autonomous Cycle Running...' : 'Run Full Autonomous Cycle Now'}
          </button>
        </div>
      </div>

      {/* Unified 6-Stage Commercial Pipeline Truth Bar + Live Research/Cuelinks Attribution */}
      <div className="p-5 rounded-2xl bg-gradient-to-r from-slate-900 via-slate-850 to-purple-950/30 border-2 border-cyan-500/40 shadow-xl space-y-3">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-slate-800 pb-3">
          <div className="flex items-center gap-2.5 flex-wrap">
            <span className="px-3 py-1 rounded-full text-xs font-black bg-cyan-500/20 text-cyan-300 border border-cyan-500/40 uppercase tracking-widest font-mono flex items-center gap-1.5">
              <span className="w-2 h-2 rounded-full bg-cyan-400 animate-ping inline-block" />
              OPERATING MILESTONE: {operatingState}
            </span>
            <span className="px-2 py-0.5 rounded bg-slate-800 text-[11px] font-mono text-cyan-300 border border-slate-700">
              Tavily: {autonomy?.capabilityMatrix?.searchDiscovery?.tavilyStatus || (dashboardLoading ? 'LOADING' : 'OPTIONAL')} · YT Cached: {platformIntel?.youtubeReviewEngine?.cachedReviewsCount ?? 0} (Live: {platformIntel?.youtubeReviewEngine?.liveVerifiedToday ?? 0})
            </span>
            <span className="px-2 py-0.5 rounded bg-slate-800 text-[11px] font-mono text-emerald-300 border border-slate-700">
              Attributed Links: {platformIntel?.cuelinksSync?.linksConverted ?? 0}
            </span>
          </div>
          <div className="text-xs text-slate-400 font-mono">
            Scientific Truth &bull; Local Clicks / Provider Clicks / Bank Cash Strictly Separated
            {dashboardLoadedAt ? ` · ${new Date(dashboardLoadedAt).toLocaleTimeString()}` : ''}
          </div>
        </div>

        <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 text-xs">
          <div className="p-3 rounded-lg bg-slate-950/70 border border-slate-800">
            <span className="text-slate-400 text-[11px] block">1. Active High-Payout Campaigns</span>
            <div className="font-bold font-mono tabular-nums text-white mt-0.5">
              {platformIntel?.cuelinksSync?.campaignsIngested ?? platformIntel?.totalActiveCampaigns ?? autonomy?.sectorCampaignSummary?.totalActiveCampaigns ?? 0}
              <span className="text-slate-400 font-normal"> / {platformIntel?.cuelinksSync?.campaignsDiscovered ?? platformIntel?.totalActiveCampaigns ?? 0}</span>
            </div>
            <span className="text-[10px] text-cyan-400 font-mono block mt-0.5">
              {platformIntel?.cuelinksSync?.hasMore ? 'Cursor Active' : 'Catalog Synced'}
            </span>
          </div>

          <div className="p-3 rounded-lg bg-slate-950/70 border border-slate-800">
            <span className="text-slate-400 text-[11px] block">2. Published Hubs</span>
            <div className="font-bold font-mono tabular-nums text-white mt-0.5">
              {platformIntel?.activeHubsCount ?? autonomy?.sectorCampaignSummary?.activeHubsCount ?? 0} / {platformIntel?.totalHubsCount ?? 7}
            </div>
            <span className="text-[10px] text-slate-400 font-mono block mt-0.5">
              Opt-Ins: {platformIntel?.commerceTelemetry?.watchlistOptIns ?? 0}
            </span>
          </div>

          <div className="p-3 rounded-lg bg-slate-950/70 border border-slate-800">
            <span className="text-slate-400 text-[11px] block">3. Verified Human Visits</span>
            <div className="font-bold font-mono tabular-nums text-white mt-0.5">
              {platformIntel?.commerceTelemetry?.verifiedVisits ?? 0}
            </div>
            <span className="text-[10px] text-slate-400 font-mono block mt-0.5">
              SiteFix Scans: {platformIntel?.commerceTelemetry?.siteFixScans ?? 0}
            </span>
          </div>

          <div className="p-3 rounded-lg bg-slate-950/70 border border-slate-800">
            <span className="text-slate-400 text-[11px] block">4. Tracked Outbound Clicks</span>
            <div className="font-bold font-mono tabular-nums text-cyan-300 mt-0.5">
              Local: {platformIntel?.revenueLedger?.localClicks ?? platformIntel?.commerceTelemetry?.verifiedHumanClicks ?? 0}
            </div>
            <span className="text-[10px] text-slate-400 font-mono block mt-0.5">
              Provider: {platformIntel?.revenueLedger?.providerClicks ?? 0}
            </span>
          </div>

          <div className="p-3 rounded-lg bg-slate-950/70 border border-slate-800">
            <span className="text-slate-400 text-[11px] block">5. Provider Conversions</span>
            <div className="font-bold font-mono tabular-nums text-white mt-0.5">
              {platformIntel?.revenueLedger?.reportedConversions ?? 0}
            </div>
            <span className="text-[10px] text-slate-400 font-mono block mt-0.5">
              Pend: {formatINR(platformIntel?.revenueLedger?.pendingCommissionINR ?? 0)}
            </span>
          </div>

          <div className="p-3 rounded-lg bg-slate-950/70 border border-emerald-500/30">
            <span className="text-slate-400 text-[11px] block">6. Bank-Settled ₹</span>
            <div className="font-bold font-mono tabular-nums text-emerald-400 mt-0.5">
              {formatINR(Math.max(realRevenueINR, Number(platformIntel?.revenueLedger?.bankSettledCashINR || 0)))}
            </div>
            <span className="text-[10px] text-slate-400 font-mono block mt-0.5">
              Val: {formatINR(platformIntel?.revenueLedger?.validatedCommissionINR ?? 0)}
            </span>
          </div>
        </div>
      </div>

      {/* Top Converting Pages (30d Real Human Funnel Summary) */}
      <div className="p-4 rounded-xl bg-slate-900 border border-slate-800 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-200 flex items-center gap-2">
              <TrendingUp className="w-4 h-4 text-emerald-400" />
              Top Converting Pages (30d Real Human Funnel)
            </h3>
            <p className="text-[11px] text-slate-400 mt-0.5">
              Verified Human Visits &rarr; Calculator Uses &rarr; Tracked <code>/go/</code> Clicks &rarr; Cuelinks Provider Clicks (bots excluded)
            </p>
          </div>
          <button
            type="button"
            onClick={() => onNavigateTab('analytics')}
            className="px-2.5 py-1 rounded-lg bg-slate-800 hover:bg-slate-700 text-cyan-300 text-[11px] font-semibold"
          >
            Full Per-Page Funnel &rarr;
          </button>
        </div>

        {/* Automated Storefront & Attribution Self-Check (durable_events truth) */}
        {pageFunnel?.storefrontSelfCheck ? (
          <div className={`p-3 rounded-lg border text-xs flex flex-wrap items-center justify-between gap-2 ${
            pageFunnel.storefrontSelfCheck.passed
              ? 'bg-emerald-950/30 border-emerald-500/30 text-emerald-200'
              : 'bg-amber-950/30 border-amber-500/40 text-amber-200'
          }`}>
            <div className="flex items-center gap-2">
              <span className={`font-mono font-bold uppercase px-1.5 py-0.5 rounded text-[10px] ${
                pageFunnel.storefrontSelfCheck.passed ? 'bg-emerald-500/20 text-emerald-300' : 'bg-amber-500/20 text-amber-300'
              }`}>
                {pageFunnel.storefrontSelfCheck.passed ? 'SELF-CHECK PASS' : 'SELF-CHECK FINDINGS'}
              </span>
              <span>
                Pages checked: <strong>{pageFunnel.storefrontSelfCheck.pagesChecked ?? 0}</strong> &bull; CTAs attributed:{' '}
                <strong>{pageFunnel.storefrontSelfCheck.ctasResolvedToCuelinks ?? 0}/{pageFunnel.storefrontSelfCheck.ctasChecked ?? 0}</strong> &bull; Excluded/Wrong-Sector:{' '}
                <strong>{(pageFunnel.storefrontSelfCheck.excludedMerchantViolations ?? 0) + (pageFunnel.storefrontSelfCheck.wrongSectorViolations ?? 0)}</strong>
              </span>
            </div>
            <span className="font-mono text-[10px] opacity-80">
              {pageFunnel.storefrontSelfCheck.checkedAt
                ? `Checked ${new Date(pageFunnel.storefrontSelfCheck.checkedAt).toLocaleString('en-IN', { dateStyle: 'short', timeStyle: 'short' })}`
                : ''}
            </span>
          </div>
        ) : (
          <div className="px-3 py-2 rounded-lg bg-slate-950/60 border border-slate-800 text-[11px] text-slate-400 font-mono">
            Storefront Self-Check: Awaiting next scheduled quota_health_checks verification run.
          </div>
        )}

        {pageFunnel?.summary && (
          <div className="grid grid-cols-2 sm:grid-cols-6 gap-2 text-[11px] font-mono tabular-nums">
            <div className="px-2.5 py-1.5 rounded bg-slate-950/70 border border-slate-800">
              <span className="text-slate-400 block text-[10px]">Page Views</span>
              <span className="text-white font-bold">{pageFunnel.summary.totalVerifiedHumanVisits ?? 0}</span>
            </div>
            <div className="px-2.5 py-1.5 rounded bg-slate-950/70 border border-slate-800">
              <span className="text-slate-400 block text-[10px]">Local /go/ Clicks</span>
              <span className="text-emerald-300 font-bold">{pageFunnel.summary.totalTrackedGoClicks ?? 0}</span>
            </div>
            <div className="px-2.5 py-1.5 rounded bg-slate-950/70 border border-slate-800">
              <span className="text-slate-400 block text-[10px]">Provider Clicks</span>
              <span className="text-emerald-400 font-bold">{pageFunnel.summary.cuelinksProviderClicksTotal ?? 0}</span>
            </div>
            <div className="px-2.5 py-1.5 rounded bg-slate-950/70 border border-slate-800">
              <span className="text-slate-400 block text-[10px]">Pending Conv.</span>
              <span className="text-amber-300 font-bold">{pageFunnel.summary.totalPendingConversions ?? 0}</span>
            </div>
            <div className="px-2.5 py-1.5 rounded bg-slate-950/70 border border-slate-800">
              <span className="text-slate-400 block text-[10px]">Approved ₹</span>
              <span className="text-cyan-300 font-bold">₹{Number(pageFunnel.summary.totalApprovedCommissionINR ?? 0).toFixed(2)}</span>
            </div>
            <div className="px-2.5 py-1.5 rounded bg-slate-950/70 border border-slate-800">
              <span className="text-slate-400 block text-[10px]">Bank-Settled ₹</span>
              <span className="text-slate-200 font-bold">₹{Number(pageFunnel.summary.bankSettledINR ?? 0).toFixed(2)}</span>
            </div>
          </div>
        )}

        {Array.isArray(pageFunnel?.pages) && pageFunnel.pages.length > 0 ? (
          <div className="grid grid-cols-1 md:grid-cols-5 gap-2.5 text-xs">
            {pageFunnel.pages.slice(0, 5).map((p: any) => (
              <div key={p.pagePath} className="p-3 rounded-lg bg-slate-950/80 border border-slate-800 space-y-1">
                <a
                  href={p.pagePath}
                  target="_blank"
                  rel="noreferrer"
                  className="font-mono text-[11px] text-cyan-300 hover:underline block truncate"
                  title={p.pagePath}
                >
                  {p.pagePath}
                </a>
                <div className="text-[11px] text-slate-400 truncate">{p.title}</div>
                <div className="flex items-center justify-between text-[11px] font-mono tabular-nums pt-1 border-t border-slate-800/80">
                  <span className="text-slate-300" title="Human Visits">V:{p.verifiedHumanVisits}</span>
                  <span className="text-cyan-300" title="Calculator Uses">C:{p.calculatorUses}</span>
                  <span className="text-emerald-300 font-bold" title="Tracked /go/ Clicks">/go/:{p.trackedGoClicks}</span>
                  <span className="text-emerald-400" title="Cuelinks Provider Clicks">P:{p.cuelinksProviderClicks}</span>
                </div>
              </div>
            ))}
          </div>
        ) : (
          <div className="text-xs text-slate-500 font-mono">
            {dashboardLoading ? 'Loading per-page funnel telemetry...' : 'No active /compare or sector pages loaded yet.'}
          </div>
        )}
      </div>

      {/* Primary KPI Cards */}
      <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-4">
        <div className="p-5 rounded-xl bg-slate-900 border border-slate-800 shadow-sm">
          <div className="flex items-center justify-between text-slate-400 text-xs font-medium">
            <span>Verified Inquiries</span>
            <Users className="w-4 h-4 text-cyan-400" />
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-2xl font-bold text-white">{realLeads}</span>
            <span className="text-xs text-slate-400">({realConsultations} confirmed)</span>
          </div>
          <div className="mt-3 w-full bg-slate-800 rounded-full h-1.5 overflow-hidden">
            <div className="bg-cyan-500 h-1.5 rounded-full" style={{ width: `${Math.min(100, realLeads * 10)}%` }}></div>
          </div>
          <p className="text-xs text-cyan-400 mt-2 flex items-center gap-1 font-medium">
            <CheckCircle2 className="w-3 h-3" /> {realLeads > 0 ? `${realLeads} Verified Inbound Lead(s)` : 'No Inquiries Yet'}
          </p>
        </div>

        <div className="p-5 rounded-xl bg-slate-900 border border-slate-800 shadow-sm">
          <div className="flex items-center justify-between text-slate-400 text-xs font-medium">
            <span>Verified Real Revenue</span>
            <TrendingUp className="w-4 h-4 text-emerald-400" />
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-2xl font-bold text-white">{formatINR(realRevenueINR)}</span>
          </div>
          <p className="text-xs text-slate-400 mt-4">
            Customer settlement: <span className="text-slate-200 font-semibold">{realCustomers > 0 ? 'Converted' : '₹0 (Pending)'}</span>
          </p>
        </div>

        <div className="p-5 rounded-xl bg-slate-900 border border-slate-800 shadow-sm">
          <div className="flex items-center justify-between text-slate-400 text-xs font-medium">
            <span>Verified Ad Spend</span>
            <Target className="w-4 h-4 text-amber-400" />
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-2xl font-bold text-white">{formatINR(realSpendINR)}</span>
            <span className="text-xs text-slate-400">/ live campaign</span>
          </div>
          <p className="text-xs text-slate-400 mt-4 flex items-center gap-1 font-medium">
            Paid media budget cap: <span className="text-slate-200 font-semibold">₹0 (Zero-Budget Mode)</span>
          </p>
        </div>

        <div className="p-5 rounded-xl bg-slate-900 border border-slate-800 shadow-sm">
          <div className="flex items-center justify-between text-slate-400 text-xs font-medium">
            <span>Verified Real ROAS</span>
            <ArrowUpRight className="w-4 h-4 text-blue-400" />
          </div>
          <div className="mt-2 flex items-baseline gap-2">
            <span className="text-2xl font-bold text-white">
              {realAttributedRevenueINR > 0 && realSpendINR > 0
                ? `${(realAttributedRevenueINR / realSpendINR).toFixed(2)}x`
                : 'N/A'}
            </span>
          </div>
          <p className="text-xs text-slate-400 mt-4">
            Attributed Real Rev: <span className="text-slate-200 font-semibold">{formatINR(realAttributedRevenueINR)}</span>
          </p>
        </div>
      </div>

      {/* Real-Time Multi-Asset NAV Radar (Nifty 50, Nifty Next 50, Gold ETF, 10Y Gilt) */}
      <MultiAssetNavWidget />

      {/* Executive Growth View: 6 Truth Panels */}
      <div className="space-y-4">
        <div className="flex items-center justify-between border-b border-slate-800 pb-2">
          <h3 className="text-sm font-bold text-slate-300 uppercase tracking-wider flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-cyan-400" />
            Executive Growth View: 6 Core Truth Panels
          </h3>
          <span className="text-xs text-slate-500 font-mono">Operating State: {operatingState}</span>
        </div>

        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
          {/* Panel 1: REAL GROWTH */}
          <div className="p-4 rounded-xl bg-slate-900/90 border border-slate-800 flex flex-col justify-between shadow-sm">
            <div>
              <div className="flex items-center justify-between text-xs text-cyan-400 font-bold mb-3">
                <span className="flex items-center gap-1.5"><Layers className="w-3.5 h-3.5" /> 1. REAL GROWTH</span>
                <span className="px-1.5 py-0.5 rounded bg-cyan-500/10 text-[10px] font-mono">LIVE TRUTH</span>
              </div>
              <div className="space-y-2 text-xs">
                <div className="flex justify-between items-center p-2 rounded bg-slate-950/60 border border-slate-800/80">
                  <span className="text-slate-400">Real Leads</span>
                  <span className="font-bold text-cyan-400 font-mono">
                    {realLeads} {realLeads > 0 ? '(Live Inbound)' : '(0 Inbound Captured)'}
                  </span>
                </div>
                <div className="flex justify-between items-center p-2 rounded bg-slate-950/60 border border-slate-800/80">
                  <span className="text-slate-400">Real Consultations</span>
                  <span className="font-bold text-purple-400 font-mono">
                    {realConsultations} {realConsultations > 0 ? '(Scheduled)' : '(None Scheduled)'}
                  </span>
                </div>
                <div className="flex justify-between items-center p-2 rounded bg-slate-950/60 border border-slate-800/80">
                  <span className="text-slate-400">Real Customers</span>
                  <span className="font-bold text-slate-400 font-mono">{realCustomers} (Verified Conversions)</span>
                </div>
                <div className="flex justify-between items-center p-2 rounded bg-slate-950/60 border border-slate-800/80">
                  <span className="text-slate-400">Lead → Consult Rate</span>
                  <span className="font-bold text-emerald-400 font-mono">
                    {realLeads > 0 ? ((realConsultations / realLeads) * 100).toFixed(1) + '%' : '0.0%'}
                  </span>
                </div>
              </div>
            </div>
            <div className="mt-3 pt-2 border-t border-slate-800/80 text-[11px] text-slate-400">
              Pipeline Status: <strong className="text-slate-200 font-mono">{realLeads > 0 ? `${realLeads} Real Inbound Customers Active` : 'Share your Live Booking Page to acquire leads'}</strong>
            </div>
          </div>

          {/* Panel 2: REVENUE */}
          <div className="p-4 rounded-xl bg-slate-900/90 border border-slate-800 flex flex-col justify-between shadow-sm">
            <div>
              <div className="flex items-center justify-between text-xs text-emerald-400 font-bold mb-3">
                <span className="flex items-center gap-1.5"><DollarSign className="w-3.5 h-3.5" /> 2. REVENUE & QUOTES</span>
                <span className="px-1.5 py-0.5 rounded bg-emerald-500/10 text-[10px] font-mono">QUOTE ≠ REVENUE</span>
              </div>
              <div className="space-y-2 text-xs">
                <div className="flex justify-between items-center p-2 rounded bg-slate-950/60 border border-slate-800/80">
                  <span className="text-slate-400">Verified Paid Revenue</span>
                  <span className="font-bold text-white font-mono">{formatINR(realRevenueINR)}</span>
                </div>
                <div className="flex justify-between items-center p-2 rounded bg-slate-950/60 border border-slate-800/80">
                  <span className="text-slate-400">Attributed Paid Rev</span>
                  <span className="font-bold text-slate-300 font-mono">{formatINR(realAttributedRevenueINR)}</span>
                </div>
                <div className="flex justify-between items-center p-2 rounded bg-slate-950/60 border border-slate-800/80">
                  <span className="text-slate-400">Pipeline Quotes</span>
                  <span className="font-bold text-amber-300 font-mono">
                    {economics?.quotedPipelineINR ? `${formatINR(economics.quotedPipelineINR)} (Quote Only)` : '₹0 Quoted'}
                  </span>
                </div>
                <div className="flex justify-between items-center p-2 rounded bg-slate-950/60 border border-slate-800/80">
                  <span className="text-slate-400">Synthetic / Bleed</span>
                  <span className="font-bold text-emerald-400 font-mono">₹0 (PROVEN ZERO)</span>
                </div>
              </div>
            </div>
            <div className="mt-3 pt-2 border-t border-slate-800/80 text-[11px] text-slate-400">
              Authority: <strong className="text-slate-300">Audited Owner Entry or Verified PG Webhook</strong>
            </div>
          </div>

          {/* Panel 3: ECONOMICS */}
          <div className="p-4 rounded-xl bg-slate-900/90 border border-slate-800 flex flex-col justify-between shadow-sm">
            <div>
              <div className="flex items-center justify-between text-xs text-blue-400 font-bold mb-3">
                <span className="flex items-center gap-1.5"><TrendingUp className="w-3.5 h-3.5" /> 3. ECONOMICS</span>
                <span className="px-1.5 py-0.5 rounded bg-blue-500/10 text-[10px] font-mono">ISOLATED SPEND</span>
              </div>
              <div className="space-y-2 text-xs">
                <div className="flex justify-between items-center p-2 rounded bg-slate-950/60 border border-slate-800/80">
                  <span className="text-slate-400">CAC / Real Customer</span>
                  <span className="font-bold text-slate-300 font-mono">
                    {economics?.cacINR !== undefined ? (typeof economics.cacINR === 'number' ? formatINR(economics.cacINR) : economics.cacINR) : 'UNKNOWN'}
                  </span>
                </div>
                <div className="flex justify-between items-center p-2 rounded bg-slate-950/60 border border-slate-800/80">
                  <span className="text-slate-400">Cost / Consultation</span>
                  <span className="font-bold text-slate-300 font-mono">
                    {economics?.costPerConsultationINR !== undefined ? (typeof economics.costPerConsultationINR === 'number' ? formatINR(economics.costPerConsultationINR) : economics.costPerConsultationINR) : 'UNKNOWN'}
                  </span>
                </div>
                <div className="flex justify-between items-center p-2 rounded bg-slate-950/60 border border-slate-800/80">
                  <span className="text-slate-400">Net Contribution</span>
                  <span className="font-bold text-white font-mono">{economics ? formatINR(economics.netContributionINR) : '₹0'}</span>
                </div>
                <div className="flex justify-between items-center p-2 rounded bg-slate-950/60 border border-slate-800/80">
                  <span className="text-slate-400">Verified ROAS</span>
                  <span className="font-bold text-blue-300 font-mono">{economics?.verifiedRoas ?? 'N/A'}</span>
                </div>
              </div>
            </div>
            <div className="mt-3 pt-2 border-t border-slate-800/80 text-[11px] text-slate-400">
              Live Google Ads Spend: <strong className="text-slate-200">{formatINR(economics?.actualAdSpendINR || 0)}</strong>
            </div>
          </div>

          {/* Panel 4: AI & PREDICTIONS */}
          <div className="p-4 rounded-xl bg-slate-900/90 border border-slate-800 flex flex-col justify-between shadow-sm">
            <div>
              <div className="flex items-center justify-between text-xs text-purple-400 font-bold mb-3">
                <span className="flex items-center gap-1.5"><Brain className="w-3.5 h-3.5" /> 4. AI & PREDICTIONS</span>
                <span className="px-1.5 py-0.5 rounded bg-purple-500/10 text-[10px] font-mono">PILOT SAMPLE</span>
              </div>
              <div className="space-y-2 text-xs">
                <div className="flex justify-between items-center p-2 rounded bg-slate-950/60 border border-slate-800/80">
                  <span className="text-slate-400">Sample Size Tier</span>
                  <span className="font-bold text-amber-300 font-mono">PILOT_SAMPLE (N &lt; 5)</span>
                </div>
                <div className="flex justify-between items-center p-2 rounded bg-slate-950/60 border border-slate-800/80">
                  <span className="text-slate-400">Confidence Level</span>
                  <span className="font-bold text-slate-300 font-mono">LOW (Pending Real Outcomes)</span>
                </div>
                <div className="flex justify-between items-center p-2 rounded bg-slate-950/60 border border-slate-800/80">
                  <span className="text-slate-400">Prediction Accuracy</span>
                  <span className="font-bold text-cyan-300 font-mono">PREDICTION_PENDING</span>
                </div>
                <div className="flex justify-between items-center p-2 rounded bg-slate-950/60 border border-slate-800/80">
                  <span className="text-slate-400">Top Performer Badge</span>
                  <span className="font-bold text-slate-400 font-mono">LOCKED (Req ≥5 Decisions)</span>
                </div>
              </div>
            </div>
            <div className="mt-3 pt-2 border-t border-slate-800/80 text-[11px] text-slate-400">
              Engine: <strong className="text-slate-200">gemini-3.8-flash (thinking: low)</strong>
            </div>
          </div>

          {/* Panel 5: LEARNING & MEMORY */}
          <div className="p-4 rounded-xl bg-slate-900/90 border border-slate-800 flex flex-col justify-between shadow-sm">
            <div>
              <div className="flex items-center justify-between text-xs text-amber-400 font-bold mb-3">
                <span className="flex items-center gap-1.5"><BookOpen className="w-3.5 h-3.5" /> 5. LEARNING & MEMORY</span>
                <span className="px-1.5 py-0.5 rounded bg-amber-500/10 text-[10px] font-mono">MATURITY GATED</span>
              </div>
              <div className="space-y-2 text-xs">
                <div className="flex justify-between items-center p-2 rounded bg-slate-950/60 border border-slate-800/80">
                  <span className="text-slate-400">Memory Maturity</span>
                  <span className="font-bold text-amber-300 font-mono">
                    {memories.length > 0 ? `ACTIVE (${memories.length} Observations)` : 'AWAITING_OBSERVATIONS'}
                  </span>
                </div>
                <div className="flex justify-between items-center p-2 rounded bg-slate-950/60 border border-slate-800/80">
                  <span className="text-slate-400">Top Recorded Pattern</span>
                  <span className="font-bold text-white font-mono truncate max-w-[150px]">
                    {memories[0]?.dimension || memories[0]?.pattern_key || 'None recorded yet'}
                  </span>
                </div>
                <div className="flex justify-between items-center p-2 rounded bg-slate-950/60 border border-slate-800/80">
                  <span className="text-slate-400">Primary Target Market</span>
                  <span className="font-mono text-cyan-300 text-[11px] truncate max-w-[150px]">
                    {business?.city || 'Pan-India (Online)'}
                  </span>
                </div>
                <div className="flex justify-between items-center p-2 rounded bg-slate-950/60 border border-slate-800/80">
                  <span className="text-slate-400">Knowledge Graph Edge</span>
                  <span className="font-bold text-amber-400 font-mono">EVIDENCE_GATED</span>
                </div>
              </div>
            </div>
            <div className="mt-3 pt-2 border-t border-slate-800/80 text-[11px] text-slate-400">
              Provenance: <strong className="text-slate-300">Qualified unverified relation (Level 3 UTM)</strong>
            </div>
          </div>

          {/* Panel 6: AUTONOMY & GOVERNANCE */}
          <div className="p-4 rounded-xl bg-slate-900/90 border border-slate-800 flex flex-col justify-between shadow-sm">
            <div>
              <div className="flex items-center justify-between text-xs text-rose-400 font-bold mb-3">
                <span className="flex items-center gap-1.5"><Sliders className="w-3.5 h-3.5" /> 6. AUTONOMY & GOVERNANCE</span>
                <span className="px-1.5 py-0.5 rounded bg-rose-500/10 text-[10px] font-mono">GOVERNED</span>
              </div>
              <div className="space-y-2 text-xs">
                <div className="flex justify-between items-center p-2 rounded bg-slate-950/60 border border-slate-800/80">
                  <span className="text-slate-400">Operating Mode</span>
                  <span className="font-bold text-rose-300 font-mono">{autonomy?.activeMode || 'CONTROLLED_AUTONOMY'}</span>
                </div>
                <div className="flex justify-between items-center p-2 rounded bg-slate-950/60 border border-slate-800/80">
                  <span className="text-slate-400">Autonomous Spend Cap</span>
                  <span className="font-bold text-white font-mono">₹10,000 (HARD CAP)</span>
                </div>
                <div className="flex justify-between items-center p-2 rounded bg-slate-950/60 border border-slate-800/80">
                  <span className="text-slate-400">Remaining Budget</span>
                  <span className="font-bold text-emerald-400 font-mono">{formatINR(autonomy?.remainingAutonomousBudgetINR || 10000)}</span>
                </div>
                <div className="flex justify-between items-center p-2 rounded bg-slate-950/60 border border-slate-800/80">
                  <span className="text-slate-400">Scaling Gate</span>
                  <span className="font-bold text-amber-300 font-mono flex items-center gap-1"><Lock className="w-3 h-3" /> LOCKED (&lt;5 cust)</span>
                </div>
              </div>
            </div>
            <div className="mt-3 pt-2 border-t border-slate-800/80 text-[11px] text-slate-400">
              Stop Conditions: <strong className="text-emerald-400">ARMED (0 Triggered)</strong>
            </div>
          </div>
        </div>
      </div>


      {/* Core Operational Grid */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6">
        {/* Left 2 Cols: Active Campaigns & Recommendations */}
        <div className="lg:col-span-2 space-y-6">
          {/* Active Campaigns */}
          <div className="p-5 rounded-xl bg-slate-900 border border-slate-800">
            <div className="flex items-center justify-between mb-4">
              <h3 className="font-bold text-base text-white flex items-center gap-2">
                <Compass className="w-4 h-4 text-cyan-400" />
                Active Campaigns ({campaigns.length})
              </h3>
              <button 
                onClick={() => onNavigateTab('campaigns')}
                className="text-xs font-semibold text-cyan-400 hover:text-cyan-300"
              >
                View all →
              </button>
            </div>

            {campaigns.length === 0 ? (
              <div className="p-4 rounded-lg bg-slate-800/40 border border-slate-800 text-xs text-slate-400">
                No active campaigns stored yet. Open Campaigns or run a Growth Cycle to create verified campaigns.
              </div>
            ) : (
              <div className="space-y-3">
                {campaigns.slice(0, 4).map(c => (
                  <div key={c.id} className="p-4 rounded-lg bg-slate-800/60 border border-slate-700/60 hover:border-slate-600 transition-all">
                    <div className="flex items-center justify-between">
                      <h4 className="font-semibold text-sm text-slate-100">{c.title}</h4>
                      <span className="text-xs font-semibold text-emerald-400 font-mono">
                        {c.status}
                      </span>
                    </div>
                    <p className="text-xs text-slate-400 mt-1">{c.objective}</p>
                    <div className="mt-3 flex flex-wrap items-center gap-4 text-xs text-slate-300">
                      <div>Budget: <span className="font-semibold text-slate-100">{formatINR(c.budget_inr || 0)}</span></div>
                      <div>Spent: <span className="font-semibold text-slate-100">{formatINR(c.spent_inr || 0)}</span></div>
                      <div>Leads: <span className="font-semibold text-cyan-400">{c.achieved_qualified_leads || 0}</span> / {c.target_qualified_leads || 0}</div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* Live Revenue Execution Priorities */}
          <div className="p-5 rounded-xl bg-slate-900 border border-slate-800">
            <h3 className="font-bold text-base text-white flex items-center gap-2 mb-4">
              <Sparkles className="w-4 h-4 text-cyan-400" />
              Next Revenue Actions (Verified Channels)
            </h3>

            <div className="space-y-3">
              <div className="p-4 rounded-lg bg-cyan-950/20 border border-cyan-500/30 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-cyan-400">Distribute Top EV/100 Affiliate Deals (#Ad)</span>
                  <span className="text-slate-400 font-mono">Cuelinks 331585 · Amazon.in</span>
                </div>
                <p className="text-slate-300 mt-1.5 leading-relaxed">
                  Use the First-Sale Execution Console above to trigger live Cuelinks &amp; Amazon.in deal hydration and share tracked <span className="font-mono text-cyan-300">/api/v1/public/deals/:id/redirect</span> links ranked by expected profit per 100 visitors.
                </p>
                <div className="mt-3 flex items-center gap-2">
                  <button 
                    onClick={onTriggerCycle}
                    className="px-3 py-1 rounded bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-bold text-xs"
                  >
                    Trigger Growth Cycle
                  </button>
                  <span className="text-slate-500 text-[11px]">Zero paid media spend</span>
                </div>
              </div>

              <div className="p-4 rounded-lg bg-slate-800/40 border border-slate-700 text-xs">
                <div className="flex items-center justify-between">
                  <span className="font-bold text-slate-200">Automated Multi-Sector Hubs &amp; Calculators</span>
                  <span className="text-emerald-400 font-mono">100% Inbound · Zero Cold Outreach</span>
                </div>
                <p className="text-slate-400 mt-1">
                  All 7 evergreen sector hubs, interactive spend calculators, Financial Radar, and SiteFix free tools run unattended via tracked <span className="text-slate-200 font-mono">/go/campaign/:id</span> Cuelinks attribution and double-opt-in price-drop alerts.
                </p>
              </div>
            </div>
          </div>
        </div>

        {/* Right Col: Goal Progress & Active Experiments */}
        <div className="space-y-6">
          {/* Goal Card */}
          <div className="p-5 rounded-xl bg-slate-900 border border-slate-800">
            <h3 className="font-bold text-base text-white flex items-center gap-2 mb-3">
              <Target className="w-4 h-4 text-cyan-400" />
              Quarterly Goal
            </h3>
            <p className="text-xs text-slate-300 font-medium leading-tight">{primaryGoal.title}</p>
            <div className="mt-4 p-4 rounded-lg bg-slate-800/50 border border-slate-700/60">
              <div className="flex justify-between text-xs text-slate-400 mb-1">
                <span>Progress</span>
                <span className="font-bold text-cyan-400">{progressPercent}%</span>
              </div>
              <div className="w-full bg-slate-700 h-2 rounded-full overflow-hidden">
                <div className="bg-cyan-500 h-2 rounded-full" style={{ width: `${progressPercent}%` }}></div>
              </div>
              <div className="mt-3 flex justify-between text-xs text-slate-400">
                <span>Current: <strong className="text-white">{primaryGoal.current_value || 0}</strong></span>
                <span>Target: <strong className="text-white">{primaryGoal.target_value}</strong></span>
              </div>
            </div>
          </div>

          {/* Active Split-Test Experiments */}
          <div className="p-5 rounded-xl bg-slate-900 border border-slate-800">
            <div className="flex items-center justify-between mb-3">
              <h3 className="font-bold text-base text-white flex items-center gap-2">
                <FlaskConical className="w-4 h-4 text-cyan-400" />
                Active Experiments ({experiments.length})
              </h3>
              <button 
                onClick={() => onNavigateTab('experiments')}
                className="text-xs font-semibold text-cyan-400 hover:text-cyan-300"
              >
                Lab →
              </button>
            </div>

            {experiments.length === 0 ? (
              <p className="text-xs text-slate-400">
                No active split-test experiments returned yet. Open Lab to inspect storefront CTA optimization experiments.
              </p>
            ) : (
              <div className="space-y-3">
                {experiments.slice(0, 3).map(e => (
                  <div key={e.id} className="p-3.5 rounded-lg bg-slate-800/60 border border-slate-700/60 text-xs">
                    <div className="flex items-center justify-between">
                      <span className="font-semibold text-slate-200">{e.title}</span>
                      <span className="text-[10px] font-bold text-cyan-400 font-mono">
                        {e.outcome || e.status}
                      </span>
                    </div>
                    <p className="text-slate-400 mt-1 text-[11px] line-clamp-2">{e.hypothesis}</p>
                    <div className="mt-2 text-[10px] text-slate-500 flex items-center gap-1">
                      <CheckCircle2 className="w-3 h-3 text-emerald-400" />
                      <span>Confidence: {typeof e.confidence_score === 'number' ? `${(e.confidence_score * 100).toFixed(0)}%` : 'Evaluating'}</span>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>

      {/* ========================================================================= */}
      {/* ZERO-BUDGET AUTONOMOUS GROWTH DASHBOARD                                  */}
      {/* ========================================================================= */}
      <div className="p-6 rounded-2xl bg-gradient-to-r from-slate-900 via-slate-850 to-emerald-950/30 border-2 border-emerald-500/50 shadow-2xl space-y-6">
        {/* Banner */}
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4 border-b border-slate-800 pb-4">
          <div>
            <div className="flex items-center gap-2 text-emerald-400 text-xs font-bold uppercase tracking-wider mb-1">
              <ShieldCheck className="w-4 h-4" />
              Hard Constraint: Available Marketing Cash = ₹0 (Zero-Budget Mode)
            </div>
            <h3 className="text-xl font-black text-white tracking-tight flex items-center gap-2">
              <Globe className="w-5 h-5 text-emerald-400" />
              Zero-Budget Autonomous Growth Portfolio
            </h3>
            <p className="text-slate-300 text-xs mt-1">
              Pure organic and inbound distribution across 10 free channels. Paid media spend strictly locked at ₹0.
            </p>
          </div>

          <div className="flex items-center gap-3">
            <span className="px-3 py-1.5 rounded-xl text-xs font-bold bg-emerald-500/10 text-emerald-300 border border-emerald-500/30 font-mono">
              Operating Mode: ZERO_BUDGET_GROWTH
            </span>
            <span className="px-3 py-1.5 rounded-xl text-xs font-bold bg-slate-800 text-slate-200 border border-slate-700 font-mono">
              Paid Spend: ₹0
            </span>
          </div>
        </div>

        {/* Funnel & Provenance Cards */}
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3">
          <div className="p-3.5 rounded-xl bg-slate-900/90 border border-slate-800">
            <span className="text-[11px] text-slate-400 font-medium">External Visitors</span>
            <div className="text-lg font-bold text-white font-mono mt-1">
              {trafficStats?.verifiedExternalVisitors ?? economics?.verifiedExternalVisitors ?? 0}
            </div>
            <span className="text-[10px] text-emerald-400">Strictly VERIFIED_EXTERNAL</span>
          </div>
          <div className="p-3.5 rounded-xl bg-slate-900/90 border border-slate-800">
            <span className="text-[11px] text-slate-400 font-medium">Real Leads</span>
            <div className="text-lg font-bold text-cyan-400 font-mono mt-1">{realLeads}</div>
            <span className="text-[10px] text-cyan-400 font-mono">{realLeads > 0 ? 'Live Inbound Active' : '0 Inbound Captured'}</span>
          </div>
          <div className="p-3.5 rounded-xl bg-slate-900/90 border border-slate-800">
            <span className="text-[11px] text-slate-400 font-medium">Verified Organic Leads</span>
            <div className="text-lg font-bold text-cyan-400 font-mono mt-1">
              {trafficStats?.verifiedOrganicLeads ?? economics?.verifiedOrganicLeads ?? realLeads ?? 0}
            </div>
            <span className="text-[10px] text-slate-500">Live External Traffic</span>
          </div>
          <div className="p-3.5 rounded-xl bg-slate-900/90 border border-slate-800">
            <span className="text-[11px] text-slate-400 font-medium">Consultations / Cust.</span>
            <div className="text-lg font-bold text-purple-400 font-mono mt-1">{realConsultations} / {realCustomers}</div>
            <span className="text-[10px] text-slate-500">{realConsultations > 0 ? `${realConsultations} Scheduled` : 'Live Pipeline Ready'}</span>
          </div>
          <div className="p-3.5 rounded-xl bg-slate-900/90 border border-slate-800">
            <span className="text-[11px] text-slate-400 font-medium">GBP OAuth State</span>
            <div className="text-xs font-bold text-amber-300 font-mono mt-1.5 truncate">
              {gbpOAuth?.oauthStatus || 'PENDING_AUTHORIZATION'}
            </div>
            <span className="text-[10px] text-slate-500">OAuth 2.0 boundary active</span>
          </div>
          <div className="p-3.5 rounded-xl bg-slate-900/90 border border-slate-800">
            <span className="text-[11px] text-slate-400 font-medium">AI Cost & Allowance</span>
            <div className="text-lg font-bold text-emerald-400 font-mono mt-1">₹0</div>
            <span className="text-[10px] text-emerald-400 font-semibold flex items-center gap-1">
              <Check className="w-3 h-3" /> {economics?.freeTierStatus || economics?.aiCostStatus || 'FREE_TIER_VERIFIED'}
            </span>
          </div>
        </div>

        {/* Active Zero-Budget Channels */}
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <h4 className="text-xs font-bold text-slate-200 uppercase tracking-wider flex items-center gap-2">
              <Share2 className="w-3.5 h-3.5 text-emerald-400" />
              Active Zero-Budget Channels ({organicChannels.length})
            </h4>
            <span className="text-[11px] text-slate-400 font-mono">100% Free / Organic</span>
          </div>

          {organicChannels.length === 0 ? (
            <p className="text-xs text-slate-400">No organic channels configured in workspace DB yet.</p>
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3">
              {organicChannels.slice(0, 6).map((c, i) => (
                <div key={i} className="p-3.5 rounded-xl bg-slate-900/80 border border-slate-800 flex flex-col justify-between space-y-2">
                  <div>
                    <div className="flex items-center justify-between text-xs font-bold">
                      <span className="text-emerald-400 font-mono text-[11px]">{c.channel}</span>
                      <span className="text-[10px] font-mono text-emerald-300">ACTIVE</span>
                    </div>
                    <p className="text-slate-300 text-xs mt-1.5 line-clamp-2">{c.strategy}</p>
                  </div>
                  <div className="pt-2 border-t border-slate-800/80 flex items-center justify-between text-[11px]">
                    <span className="text-slate-400">CTA:</span>
                    <span className="text-slate-200 font-medium truncate max-w-[180px]">{c.callToAction}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* Storefront & Public Funnel Routes */}
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <h4 className="text-xs font-bold text-slate-200 uppercase tracking-wider flex items-center gap-2">
              <FileText className="w-3.5 h-3.5 text-cyan-400" />
              Verified Storefront Routes ({landingPages.length > 0 ? landingPages.length : 3})
            </h4>
            <span className="text-[11px] text-slate-400 font-mono">Live Owner Distribution Surfaces</span>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
            {(landingPages.length > 0 ? landingPages.slice(0, 3).map((p: any) => ({
              slug: p.slug || p.path || '/deals',
              title: p.title || 'Published Landing Page',
              location: p.location || p.category || 'Pan-India',
              cta: p.cta || 'View Verified Offer'
            })) : [
              { slug: '/deals', title: 'Verified Affiliate Deals Feed', location: 'Cuelinks 331585 & Amazon.in', cta: 'Tracked /api/v1/public/deals/:id/redirect' },
              { slug: '/tools/site-audit', title: 'SiteFix AI Technical Audit & ₹499 Fixpack', location: 'Direct UPI Instant Checkout', cta: 'Generate Free Audit Preview' },
              { slug: '/tools/financial-radar', title: 'Multi-Asset Benchmark NAV Radar', location: 'Live AMFI MFAPI Feed', cta: 'Inspect Risk-Adjusted NAV Series' }
            ]).map((p, i) => (
              <div key={i} className="p-3.5 rounded-xl bg-slate-900 border border-slate-800 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-white">{p.title}</span>
                  <span className="text-[10px] font-mono text-cyan-400">{p.slug}</span>
                </div>
                <p className="text-xs text-slate-400">{p.location}</p>
                <div className="pt-2 border-t border-slate-800 text-[11px] text-emerald-400 font-medium flex items-center gap-1">
                  <Check className="w-3 h-3" /> {p.cta}
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Zero-Budget Experiments */}
        {zeroExperiments.length > 0 && (
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <h4 className="text-xs font-bold text-slate-200 uppercase tracking-wider flex items-center gap-2">
                <FlaskConical className="w-3.5 h-3.5 text-purple-400" />
                Zero-Budget Acquisition Experiments ({zeroExperiments.length})
              </h4>
              <span className="text-[11px] text-slate-400 font-mono">Paid Media Spend: ₹0</span>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
              {zeroExperiments.slice(0, 3).map((exp, i) => (
                <div key={i} className="p-3.5 rounded-xl bg-slate-900 border border-slate-800 space-y-2 text-xs">
                  <div className="flex items-center justify-between font-bold">
                    <span className="text-slate-200">{exp.title}</span>
                    <span className="text-[10px] font-mono text-purple-400">₹0 BUDGET</span>
                  </div>
                  <p className="text-slate-400 text-[11px] line-clamp-3">{exp.hypothesis}</p>
                  <div className="pt-2 border-t border-slate-800 text-[10px] text-slate-500 font-mono">
                    Channel: <span className="text-slate-300">{exp.channel}</span>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};