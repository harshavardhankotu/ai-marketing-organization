import React, { useState, useEffect } from 'react';
import {
  Search,
  ExternalLink,
  MapPin,
  AlertCircle,
  Sparkles,
  CheckCircle2,
  Clock,
  Shield,
  Lock,
  RefreshCw,
  Globe,
  Database
} from 'lucide-react';
import { api } from '../services/api.js';

interface ResearchProps {
  findings: any[];
  businessId?: string;
  onRefresh?: () => void;
  sectionState?: { status: string; updatedAt: string | null; error: string | null };
}

export const Research: React.FC<ResearchProps> = ({ findings, businessId, onRefresh, sectionState }) => {
  const [isRunning, setIsRunning] = useState<boolean>(false);
  const [runError, setRunError] = useState<string | null>(null);
  const [runSuccess, setRunSuccess] = useState<string | null>(null);
  const [lockReport, setLockReport] = useState<any>(null);
  const [auditLogs, setAuditLogs] = useState<any[]>([]);
  const [autonomyStatus, setAutonomyStatus] = useState<any>(null);
  const [liveDeals, setLiveDeals] = useState<any[]>([]);
  const [readyAudits, setReadyAudits] = useState<any[]>([]);
  const [radarBenchmarks, setRadarBenchmarks] = useState<any[]>([]);
  const [platformIntel, setPlatformIntel] = useState<any>(null);
  const [isRefreshingYouTube, setIsRefreshingYouTube] = useState<boolean>(false);
  const [loadErrors, setLoadErrors] = useState<string[]>([]);
  const [isLoadingFeed, setIsLoadingFeed] = useState<boolean>(true);
  const [lastLoadedAt, setLastLoadedAt] = useState<string | null>(sectionState?.updatedAt || null);

  const loadLocksAndLogs = async () => {
    setIsLoadingFeed(true);
    const errors: string[] = [];
    const settled = await Promise.allSettled([
      api.getUniversalLocks(),
      api.getPublicAutonomyStatus(),
      api.getPublicDeals(8),
      api.getFirstSaleReadyActions(),
      api.getFinancialRadar(false),
      api.getPlatformIntelligence()
    ]);

    if (settled[0].status === 'fulfilled') {
      if (settled[0].value?.data) setLockReport(settled[0].value.data);
    } else {
      errors.push(`quota locks: ${(settled[0].reason as any)?.message || 'failed'}`);
    }

    if (settled[1].status === 'fulfilled') {
      const s = settled[1].value;
      setAutonomyStatus(s?.data || s || null);
    } else {
      errors.push(`autonomy status: ${(settled[1].reason as any)?.message || 'failed'}`);
    }

    if (settled[2].status === 'fulfilled') {
      const dealsRes = settled[2].value;
      const dealsList = dealsRes?.data?.deals ?? dealsRes?.deals ?? (Array.isArray(dealsRes?.data) ? dealsRes.data : []);
      setLiveDeals(Array.isArray(dealsList) ? dealsList : []);
    } else {
      errors.push(`public deals: ${(settled[2].reason as any)?.message || 'failed'}`);
    }

    if (settled[3].status === 'fulfilled') {
      const readyRes = settled[3].value;
      const auditsList = readyRes?.readyAudits || readyRes?.data?.readyAudits || [];
      setReadyAudits(Array.isArray(auditsList) ? auditsList : []);
    } else {
      errors.push(`ready audits: ${(settled[3].reason as any)?.message || 'failed'}`);
    }

    if (settled[4].status === 'fulfilled') {
      const radarRes = settled[4].value;
      const series = radarRes?.benchmarks || radarRes?.data?.benchmarks || [];
      setRadarBenchmarks(Array.isArray(series) ? series : []);
    } else {
      errors.push(`financial radar: ${(settled[4].reason as any)?.message || 'failed'}`);
    }

    if (settled[5].status === 'fulfilled') {
      setPlatformIntel(settled[5].value?.data || null);
    } else {
      errors.push(`platform intelligence: ${(settled[5].reason as any)?.message || 'failed'}`);
    }

    if (businessId) {
      try {
        const logsRes = await api.getResearchLogs(businessId);
        if (logsRes?.data) setAuditLogs(logsRes.data);
      } catch (err: any) {
        errors.push(`search audit logs: ${err?.message || 'failed'}`);
      }
    }

    setLoadErrors(errors);
    setLastLoadedAt(new Date().toISOString());
    setIsLoadingFeed(false);
  };

  useEffect(() => {
    void loadLocksAndLogs();
  }, [businessId]);

  const handleRefreshYouTubeReviews = async () => {
    setIsRefreshingYouTube(true);
    setRunError(null);
    setRunSuccess(null);
    try {
      const res = await api.refreshPlatformIntelligence({ includeYouTube: true, includeContentTemplates: false });
      const yt = res?.data?.youtubeRefresh;
      setRunSuccess(
        `YouTube Review Engine refreshed: ${yt?.reviewsAttached ?? 0} review(s) attached (${yt?.cachedHits ?? 0} cached, ${yt?.liveLookups ?? 0} live lookup(s)).`
      );
      await loadLocksAndLogs();
    } catch (err: any) {
      setRunError(err?.message || 'Failed to refresh YouTube Review Engine.');
    } finally {
      setIsRefreshingYouTube(false);
    }
  };

  const handleRunPipeline = async () => {
    if (!businessId) {
      setRunError('No active business selected. Onboard or select a business profile first to store research logs.');
      return;
    }
    setIsRunning(true);
    setRunError(null);
    setRunSuccess(null);

    try {
      const res = await api.runResearchPipeline(businessId);
      if (res.data?.status === 'PAUSED_QUOTA_REACHED') {
        setRunError(res.data.error || 'Research paused: daily search quota reached.');
      } else if (res.data?.status === 'PAUSED_UNCONFIGURED') {
        setRunError(res.data.error || 'Search credentials not configured in environment.');
      } else {
        const providers = (res.data?.providersUsed || []).join(' & ');
        setRunSuccess(`Market research completed via ${providers || 'live search'}. ${res.data?.totalFindingsSaved || 0} real findings verified and logged.`);
        if (onRefresh) onRefresh();
      }
      await loadLocksAndLogs();
    } catch (err: any) {
      setRunError(err.message || 'Failed to execute research pipeline.');
    } finally {
      setIsRunning(false);
    }
  };

  const customSearchStatus = lockReport?.services?.GOOGLE_CUSTOM_SEARCH;
  const tavilyStatus = lockReport?.services?.TAVILY_SEARCH;
  const tavilyMonthly = lockReport?.tavilyMonthly;
  const tavilyMonthlyAvailable =
    tavilyMonthly?.available === true && typeof tavilyMonthly?.used === 'number';
  const geminiStatus = lockReport?.services?.GEMINI_API;
  const geminiHealth = lockReport?.geminiHealth;
  const isDevPreviewNoKey =
    geminiHealth?.environmentMode === 'DEV_PREVIEW' &&
    (geminiHealth?.state === 'BLOCKED_NO_KEY' || geminiHealth?.guardStatus === 'BLOCKED_NO_KEY');
  const geminiStatusLabel = !lockReport || !geminiHealth
    ? 'UNAVAILABLE'
    : isDevPreviewNoKey
    ? 'DEV_PREVIEW (DETERMINISTIC)'
    : geminiHealth?.state === 'BLOCKED_KEY_INVALID' || geminiHealth?.guardStatus === 'BLOCKED_KEY_INVALID'
    ? 'PROD: INVALID_KEY'
    : geminiHealth?.state === 'BLOCKED_NO_KEY' || geminiHealth?.guardStatus === 'BLOCKED_NO_KEY'
    ? 'PROD: NO_KEY (FALLBACK)'
    : geminiStatus?.isLocked || geminiHealth?.guardStatus === 'BLOCKED_QUOTA'
    ? 'DAILY_CAP_REACHED'
    : geminiHealth?.guardStatus === 'EXECUTED' || (geminiHealth?.state === 'OK' && (geminiHealth?.usedToday ?? geminiStatus?.requestsCountToday ?? 0) > 0)
    ? 'EXECUTED'
    : geminiHealth?.guardStatus === 'AUTHENTICATED' || geminiHealth?.state === 'OK'
    ? 'AUTHENTICATED'
    : 'CONFIGURED';
  const ytStatus = autonomyStatus?.youtubeDiscovery || platformIntel?.youtubeReviewEngine;
  const ytBadgeLabel = !autonomyStatus && !platformIntel
    ? 'UNAVAILABLE'
    : ytStatus?.executionStatus || ytStatus?.configurationStatus || ytStatus?.status || 'UNAVAILABLE';
  const googleVerification = lockReport?.googleSearchVerification || platformIntel?.googleSearchVerification;
  const googleVerifyLabel = googleVerification?.status || (!lockReport ? 'UNAVAILABLE' : 'CONFIGURED_NOT_YET_CALLED');
  const sectorHubs: any[] = platformIntel?.sectorHubs || [];

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-extrabold text-white flex items-center gap-2">
            <Search className="w-5 h-5 text-cyan-400" />
            Research, Deal Intel &amp; YouTube Discovery Hub
          </h2>
          <p className="text-slate-400 text-xs mt-1">
            Live Tavily discovery, YouTube Review Engine, IST Trend Calendar Radar, high-payout Cuelinks multi-sector campaigns, and SiteFix audits.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 self-start sm:self-auto">
          <button
            type="button"
            onClick={loadLocksAndLogs}
            className="p-2.5 rounded-xl text-xs font-medium text-slate-400 bg-slate-800 hover:text-white transition-colors"
            title="Refresh Intelligence Feed"
          >
            <RefreshCw className="w-4 h-4" />
          </button>
          <button
            type="button"
            onClick={handleRefreshYouTubeReviews}
            disabled={isRefreshingYouTube}
            className="px-3.5 py-2.5 rounded-xl text-xs font-semibold text-cyan-300 bg-slate-800 hover:bg-slate-700 border border-cyan-500/30 disabled:opacity-50 transition-all flex items-center gap-1.5"
          >
            <Globe className="w-3.5 h-3.5" />
            {isRefreshingYouTube ? 'Refreshing YouTube...' : 'Refresh YouTube Reviews'}
          </button>
          <button
            type="button"
            onClick={handleRunPipeline}
            disabled={isRunning || !businessId}
            className="px-4 py-2.5 rounded-xl text-xs font-bold text-white bg-cyan-600 hover:bg-cyan-500 disabled:opacity-50 transition-all flex items-center gap-1.5"
          >
            <Sparkles className="w-3.5 h-3.5" />
            {isRunning ? 'Querying Live Search...' : 'Run Live Market Research'}
          </button>
        </div>
      </div>

      {(loadErrors.length > 0 || sectionState?.error) && (
        <div className="p-4 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-200 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-2">
            <AlertCircle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
            <div>
              <div className="font-bold text-amber-300">
                Research feed partially unavailable
                {lastLoadedAt ? ` · checked ${new Date(lastLoadedAt).toLocaleTimeString()}` : ''}
              </div>
              <div className="text-[11px] font-mono mt-0.5">
                {[...(sectionState?.error ? [`findings: ${sectionState.error}`] : []), ...loadErrors].join(' | ')}
              </div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              void loadLocksAndLogs();
              onRefresh?.();
            }}
            disabled={isLoadingFeed}
            className="px-3 py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/40 text-amber-100 font-bold text-xs shrink-0 self-start sm:self-auto"
          >
            {isLoadingFeed ? 'Retrying...' : 'Retry'}
          </button>
        </div>
      )}

      {/* Live YouTube Discovery, Quota Locks & Gemini Guard */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4 text-xs">
        <div className="p-4 rounded-xl bg-slate-900 border border-slate-800 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="font-bold text-slate-200 flex items-center gap-1.5">
              <Globe className="w-3.5 h-3.5 text-cyan-400" />
              YouTube Review Engine
            </span>
            <span className={`font-mono text-[11px] ${
              ytBadgeLabel === 'LIVE_PROVIDER_VERIFIED'
                ? 'text-emerald-400'
                : ytBadgeLabel === 'CACHE_AVAILABLE' || ytBadgeLabel === 'DAILY_CAP_REACHED'
                ? 'text-cyan-300'
                : ytBadgeLabel === 'UNAVAILABLE'
                ? 'text-rose-400'
                : 'text-amber-300'
            }`}>
              {ytBadgeLabel}
            </span>
          </div>
          <div className="text-slate-400 font-mono tabular-nums space-y-0.5">
            <div>
              Cached Reviews: <strong className="text-white">{ytStatus?.cachedReviewsCount ?? 0}</strong>
            </div>
            <div>
              Live Verified Today: <strong className="text-white">{ytStatus?.liveVerifiedCount ?? ytStatus?.liveVerifiedToday ?? ytStatus?.liveSearchesCount ?? ytStatus?.liveSearchesToday ?? 0}</strong> / {ytStatus?.dailyCap ?? 15}
            </div>
            <div className="text-[11px] text-slate-500">
              Last Run: {ytStatus?.lastRunAt ? new Date(ytStatus.lastRunAt).toLocaleString() : 'Ready (Click Refresh or Run Cycle)'}
            </div>
          </div>
          <p className="text-[11px] text-slate-500">
            Attaches verified Indian review videos to /deals/sector/*, /vs/, and /best/ pages within strict daily quota caps.
          </p>
        </div>

        <div className="p-4 rounded-xl bg-slate-900 border border-slate-800 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="font-bold text-slate-200 flex items-center gap-1.5">
              <Shield className="w-3.5 h-3.5 text-blue-400" />
              Search Free-Tier Cap
            </span>
            <span className={`font-mono text-[11px] ${
              googleVerifyLabel === 'LIVE_PROVIDER_VERIFIED'
                ? 'text-emerald-400'
                : googleVerifyLabel === 'RETIRED_OR_DISABLED'
                ? 'text-slate-400'
                : googleVerifyLabel === 'QUOTA_EXHAUSTED' || googleVerifyLabel === 'UNAVAILABLE'
                ? 'text-rose-400'
                : 'text-cyan-300'
            }`}>
              {googleVerifyLabel}
            </span>
          </div>
          <div className="text-slate-400 font-mono tabular-nums space-y-0.5">
            <div>
              Google Custom Search:{' '}
              {googleVerifyLabel === 'RETIRED_OR_DISABLED' ? (
                <span className="text-slate-400">Retired / Disabled (Tavily + YouTube active)</span>
              ) : (
                <>
                  <strong className="text-white">{customSearchStatus?.requestsCountToday ?? 0}</strong> / {customSearchStatus?.maxFreeDailyRequests ?? 60}
                  {googleVerification?.lastHttpStatus ? (
                    <span className="text-[10px] text-slate-500 ml-1.5">
                      (HTTP {googleVerification.lastHttpStatus}, {googleVerification.lastResultsCount ?? 0} results)
                    </span>
                  ) : null}
                </>
              )}
            </div>
            <div>
              Tavily Search (Monthly):{' '}
              {tavilyMonthlyAvailable ? (
                <>
                  <strong className="text-white">{tavilyMonthly.used}</strong> / {tavilyMonthly.monthlyCap ?? 750}
                </>
              ) : (
                <strong className="text-slate-400">Optional (YouTube + Trend Radar active)</strong>
              )}
            </div>
          </div>
          <p className="text-[11px] text-slate-500">24h query cache + strict zero-overage circuit breaker.</p>
        </div>

        <div className="p-4 rounded-xl bg-slate-900 border border-slate-800 space-y-1.5">
          <div className="flex items-center justify-between gap-2">
            <span className="font-bold text-slate-200 flex items-center gap-1.5">
              <Database className="w-3.5 h-3.5 text-purple-400" />
              Gemini Quota Guard
            </span>
            <span className={`font-mono text-[11px] ${
              isDevPreviewNoKey
                ? 'text-cyan-300'
                : geminiStatusLabel.startsWith('PROD:') || geminiStatusLabel === 'DAILY_CAP_REACHED'
                ? 'text-amber-300'
                : geminiStatusLabel === 'UNAVAILABLE'
                ? 'text-slate-400'
                : 'text-emerald-400'
            }`}>
              {geminiStatusLabel}
            </span>
          </div>
          <div className="text-slate-400 font-mono tabular-nums">
            Today: <strong className="text-white">{geminiHealth?.usedToday ?? geminiStatus?.requestsCountToday ?? 0}</strong> / {geminiHealth?.dailyCap ?? geminiStatus?.maxFreeDailyRequests ?? 5}
          </div>
          <p className="text-[11px] text-slate-500">
            {geminiHealth?.reason
              ? geminiHealth.reason
              : geminiHealth?.lastExecutedAt
              ? `Last executed ${new Date(geminiHealth.lastExecutedAt).toLocaleTimeString()} · zero paid-tier fallback.`
              : 'Deterministic templates active whenever Gemini is unavailable.'}
          </p>
        </div>
      </div>

      {/* Active High-Payout Cuelinks Campaigns by Sector */}
      <div className="p-5 rounded-xl bg-slate-900 border border-slate-800 space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h3 className="text-sm font-bold text-white">
              Active High-Payout Cuelinks Campaigns by Sector ({platformIntel?.totalActiveCampaigns ?? 0} active)
            </h3>
            <p className="text-[11px] text-slate-400 mt-0.5">
              Captures approved + open Channel 331585 campaigns (BFSI Credit Cards CPL, Travel, Quick-Commerce, Electronics, Home, Fashion &amp; SaaS).
            </p>
          </div>
          <span className="text-[11px] font-mono text-cyan-300">
            {platformIntel?.activeHubsCount ?? 0} / {platformIntel?.totalHubsCount ?? 7} Hubs Populated
          </span>
        </div>
        {sectorHubs.length === 0 ? (
          <p className="text-xs text-slate-400">Loading active multi-sector campaign distribution...</p>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-3 text-xs">
            {sectorHubs.map((hub: any) => (
              <div key={hub.slug} className="p-3.5 rounded-lg bg-slate-950 border border-slate-800 space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-white truncate">{hub.shortLabel}</span>
                  <span className={`font-mono tabular-nums text-[11px] shrink-0 ${hub.activeCampaignCount > 0 ? 'text-emerald-400' : 'text-slate-500'}`}>
                    {hub.activeCampaignCount} active
                  </span>
                </div>
                <div className="text-[11px] text-slate-400 truncate">
                  {hub.topPayoutCampaign
                    ? `Top: ${hub.topPayoutCampaign.name}${hub.topPayoutCampaign.payoutRate ? ` (${hub.topPayoutCampaign.payoutRate} ${hub.topPayoutCampaign.payoutModel})` : ''}`
                    : 'Awaiting next Cuelinks approved/open sync'}
                </div>
                <div className="flex items-center justify-between pt-1">
                  <a
                    href={hub.hubUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-cyan-400 hover:underline inline-flex items-center gap-1 text-[11px]"
                  >
                    <span>Open {hub.hubUrl}</span>
                    <ExternalLink className="w-3 h-3" />
                  </a>
                  {hub.activeTrendWaves?.length > 0 && (
                    <span className="text-[10px] font-mono text-amber-300 truncate max-w-[120px]">
                      {hub.activeTrendWaves[0].badge}
                    </span>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Notifications */}
      {runError && (
        <div className="p-4 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs flex items-center gap-2">
          <AlertCircle className="w-4 h-4 shrink-0 text-rose-400" />
          <span>{runError}</span>
        </div>
      )}

      {runSuccess && (
        <div className="p-4 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 text-xs flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400" />
          <span>{runSuccess}</span>
        </div>
      )}

      {/* Live Monetized Deal & YouTube Review Enrichment Feed */}
      <div className="p-5 rounded-xl bg-slate-900 border border-slate-800 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-bold text-white">
            Live Verified Deals &amp; YouTube Review Attachments ({liveDeals.length})
          </h3>
          <a href="/deals" target="_blank" rel="noopener noreferrer" className="text-xs text-cyan-400 hover:underline inline-flex items-center gap-1">
            <span>Open Public /deals</span>
            <ExternalLink className="w-3 h-3" />
          </a>
        </div>
        {liveDeals.length === 0 ? (
          <p className="text-xs text-slate-400">No verified deals currently indexed. Trigger Live Harvest on Overview.</p>
        ) : (
          <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs">
            {liveDeals.map((deal: any) => (
              <div key={deal.id} className="p-3.5 rounded-lg bg-slate-950 border border-slate-800 space-y-1.5">
                <div className="flex items-start justify-between gap-2">
                  <span className="font-semibold text-white line-clamp-1">{deal.title}</span>
                  <span className="font-mono tabular-nums text-emerald-400 shrink-0">
                    ₹{Number(deal.dealPriceINR || deal.currentPriceINR || 0).toLocaleString('en-IN')}
                  </span>
                </div>
                <div className="text-[11px] text-slate-400">
                  <span>{deal.merchant}</span>
                  <span aria-hidden="true"> · </span>
                  <span className="font-mono">{deal.affiliateNetwork}</span>
                  {deal.youtubeReview?.videoUrl ? (
                    <>
                      <span aria-hidden="true"> · </span>
                      <a href={deal.youtubeReview.videoUrl} target="_blank" rel="noopener noreferrer" className="text-cyan-400 hover:underline">
                        YouTube Review Attached
                      </a>
                    </>
                  ) : (
                    <>
                      <span aria-hidden="true"> · </span>
                      <span className="text-slate-500">Pending Video Match</span>
                    </>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* Live Ready SMB Audits (HTML Defects Verified) */}
      <div className="p-5 rounded-xl bg-slate-900 border border-slate-800 space-y-3">
        <div className="flex items-center justify-between">
          <h3 className="text-sm font-bold text-white">
            Live SMB Website Defect Research ({readyAudits.length})
          </h3>
          <span className="text-[11px] font-mono text-slate-400">
            Standing Order #8: Healthcare Excluded · Email Required
          </span>
        </div>
        {readyAudits.length === 0 ? (
          <p className="text-xs text-slate-400">
            No reachable non-healthcare SMB audits queued yet. Run a scan in Onboard Business or Trigger 1 Live Harvest Cycle.
          </p>
        ) : (
          <div className="divide-y divide-slate-800 border-t border-slate-800 text-xs">
            {readyAudits.slice(0, 6).map((a: any) => (
              <div key={a.domain} className="py-2.5 flex flex-wrap items-center justify-between gap-2">
                <div>
                  <span className="font-semibold text-white">{a.businessName}</span>
                  <span className="text-slate-400 font-mono ml-2">({a.domain})</span>
                  <div className="text-[11px] text-slate-400">
                    Defects: {a.defectCount} · Perf: {a.performanceScore ?? '—'} · SEO: {a.seoScore ?? '—'} · Contact: {a.matchedContactEmail || '—'}
                  </div>
                </div>
                <a href={a.previewUrl} target="_blank" rel="noopener noreferrer" className="text-cyan-400 hover:underline font-medium inline-flex items-center gap-1">
                  <span>Inspect Report</span>
                  <ExternalLink className="w-3 h-3" />
                </a>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* AMFI Mutual Fund Benchmark Summary */}
      {radarBenchmarks.length > 0 && (
        <div className="p-5 rounded-xl bg-slate-900 border border-slate-800 space-y-3">
          <h3 className="text-sm font-bold text-white">Live AMFI Financial Radar Benchmarks</h3>
          <div className="grid grid-cols-1 md:grid-cols-4 gap-3 text-xs">
            {radarBenchmarks.slice(0, 4).map((b: any, i: number) => (
              <div key={i} className="p-3 rounded-lg bg-slate-950 border border-slate-800">
                <div className="text-slate-400 truncate">{b.name || b.schemeName}</div>
                <div className="font-mono tabular-nums font-bold text-white mt-1">
                  NAV ₹{Number(b.latestNav ?? b.nav ?? 0).toFixed(2)}
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* Business Research Findings */}
      {findings.length > 0 && (
        <div className="space-y-4">
          <div className="flex items-center justify-between text-xs text-slate-400 px-1">
            <span>Business Search Findings ({findings.length})</span>
            <span className="text-[11px] font-mono text-emerald-400 flex items-center gap-1">
              <CheckCircle2 className="w-3 h-3" /> External Search Evidence
            </span>
          </div>

          {findings.map((f: any) => (
            <div key={f.id} className="p-5 rounded-xl bg-slate-900 border border-slate-800 space-y-2.5 text-xs">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <h3 className="font-bold text-sm text-white">{f.topic}</h3>
                  <span className="flex items-center gap-1 text-slate-400">
                    <MapPin className="w-3 h-3 text-cyan-400" />
                    {f.market || 'Pan-India'}
                  </span>
                </div>
                <span className="font-mono text-[11px] text-cyan-300">
                  {f.source_type || 'SEARCH_API'} · {f.certainty || 'OBSERVED'}
                </span>
              </div>
              <p className="text-slate-200 leading-relaxed">{f.finding}</p>
              {f.source_url && (
                <a
                  href={f.source_url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="text-cyan-400 hover:underline inline-flex items-center gap-1"
                >
                  <ExternalLink className="w-3 h-3" />
                  <span>Verify Source</span>
                </a>
              )}
            </div>
          ))}
        </div>
      )}

      {/* Outbound Search Audit Log */}
      {auditLogs.length > 0 && (
        <div className="p-5 rounded-xl bg-slate-900 border border-slate-800 space-y-3">
          <h3 className="text-xs font-bold text-white uppercase tracking-wider">
            Outbound Search Audit Trail ({auditLogs.length})
          </h3>
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-slate-800 text-slate-400">
                <tr>
                  <th className="py-2 px-3">Timestamp</th>
                  <th className="py-2 px-3">Provider</th>
                  <th className="py-2 px-3">Query</th>
                  <th className="py-2 px-3">Status</th>
                  <th className="py-2 px-3">Results</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/60 text-slate-300">
                {auditLogs.map((log) => (
                  <tr key={log.id}>
                    <td className="py-2 px-3 text-slate-500 font-mono text-[11px] whitespace-nowrap">
                      {new Date(log.created_at).toLocaleTimeString()}
                    </td>
                    <td className="py-2 px-3 font-mono text-[11px] text-cyan-400">{log.provider}</td>
                    <td className="py-2 px-3 text-white max-w-xs truncate">{log.query_text}</td>
                    <td className="py-2 px-3 font-mono text-[11px]">{log.status_code}</td>
                    <td className="py-2 px-3 font-mono tabular-nums">{log.results_count}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </div>
  );
};