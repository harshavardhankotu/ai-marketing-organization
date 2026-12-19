import React, { useMemo, useState, useEffect } from 'react';
import {
  Settings as SettingsIcon,
  Cpu,
  ShieldCheck,
  Link,
  AlertTriangle,
  AlertCircle,
  CheckCircle2,
  RefreshCw,
  Copy,
  Check,
  Search,
  SlidersHorizontal
} from 'lucide-react';
import { api } from '../services/api.js';

interface SettingsProps {
  business: any;
  quota: any;
  integrations: any[];
  onRefresh?: () => Promise<void> | void;
}

type IntegrationFilter = 'ALL' | 'NEEDS_ACTION' | 'CONNECTED' | 'UNAVAILABLE';
type IntegrationSort = 'PRIORITY' | 'NAME_AZ' | 'STATUS';

interface BlockerItem {
  id: string;
  severity: 'HIGH' | 'MEDIUM' | 'INFO';
  title: string;
  nextStep: string;
  envVars: string[];
}

function getStatusRank(status: string): number {
  const s = String(status || '').toUpperCase();
  if (s === 'AUTH_FAILED' || s === 'ERROR' || s === 'DISCONNECTED') return 0;
  if (s === 'NOT_CONFIGURED' || s === 'NEEDS_VERIFICATION' || s === 'CONFIGURED') return 1;
  if (s === 'UNAVAILABLE') return 2;
  if (s === 'CONNECTED') return 3;
  return 4;
}

export const Settings: React.FC<SettingsProps> = ({ business, quota, integrations, onRefresh }) => {
  const [autonomyMode, setAutonomyMode] = useState<string>(business?.autonomy_mode || 'ASSISTED');
  const [savingMode, setSavingMode] = useState<boolean>(false);
  const [modeFeedback, setModeFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [razorpayHealth, setRazorpayHealth] = useState<any>(null);
  const [telegramHealth, setTelegramHealth] = useState<any>(null);
  const [autonomyStatus, setAutonomyStatus] = useState<any>(null);
  const [loadingIntegrations, setLoadingIntegrations] = useState<boolean>(true);
  const [integrationErrors, setIntegrationErrors] = useState<string[]>([]);
  const [lastSyncedAt, setLastSyncedAt] = useState<string | null>(null);

  // Filters, sorting, copy feedback
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [statusFilter, setStatusFilter] = useState<IntegrationFilter>('ALL');
  const [sortBy, setSortBy] = useState<IntegrationSort>('PRIORITY');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  useEffect(() => {
    if (business?.autonomy_mode) {
      setAutonomyMode(String(business.autonomy_mode).toUpperCase());
    }
  }, [business?.autonomy_mode]);

  const loadLiveSystemStates = async () => {
    setLoadingIntegrations(true);
    const errors: string[] = [];
    try {
      const [rzpRes, tgRes, autoRes] = await Promise.allSettled([
        api.getRazorpayHealth(),
        api.getTelegramStatus(),
        api.getPublicAutonomyStatus()
      ]);
      if (rzpRes.status === 'fulfilled') setRazorpayHealth(rzpRes.value);
      else errors.push(`Razorpay health: ${(rzpRes.reason as any)?.message || 'failed'}`);

      if (tgRes.status === 'fulfilled') setTelegramHealth(tgRes.value);
      else errors.push(`Telegram status: ${(tgRes.reason as any)?.message || 'failed'}`);

      if (autoRes.status === 'fulfilled') setAutonomyStatus(autoRes.value);
      else errors.push(`Autonomy status: ${(autoRes.reason as any)?.message || 'failed'}`);

      setIntegrationErrors(errors);
      setLastSyncedAt(new Date().toISOString());
    } finally {
      setLoadingIntegrations(false);
    }
  };

  useEffect(() => {
    void loadLiveSystemStates();
  }, []);

  const handleCopy = async (key: string, text: string) => {
    try {
      if (!navigator?.clipboard?.writeText) return;
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 2000);
    } catch {}
  };

  const handleSelectAutonomyMode = async (mode: 'SAFE' | 'ASSISTED' | 'AUTONOMOUS') => {
    if (savingMode) return;
    const previousMode = autonomyMode;
    setAutonomyMode(mode);
    setSavingMode(true);
    setModeFeedback(null);
    try {
      const res = await api.setAutonomyMode(mode);
      const persisted = String(res?.data?.autonomyMode || res?.data?.mode || mode).toUpperCase();
      setAutonomyMode(persisted);
      setModeFeedback({ ok: true, text: `Autonomy mode persisted as ${persisted}.` });
      await onRefresh?.();
    } catch (err: any) {
      setAutonomyMode(previousMode);
      setModeFeedback({ ok: false, text: err?.message || 'Failed to persist autonomy mode.' });
    } finally {
      setSavingMode(false);
    }
  };

  const rzpData = razorpayHealth?.data ?? razorpayHealth;
  const tgData = telegramHealth?.data ?? telegramHealth;
  const autoData = autonomyStatus?.data ?? autonomyStatus;

  // Razorpay exact contract fields
  const rzpConfigured = Boolean(rzpData?.configured);
  const rzpKeyMode = rzpData?.keyMode || (rzpData?.live_mode ? 'LIVE' : (rzpConfigured ? 'DEV_PREVIEW' : 'UNAVAILABLE'));
  const rzpKeyIdPresent = rzpData?.key_id_present ? 'PRESENT' : 'MISSING';
  const rzpSecretPresent = rzpData?.secret_present ? 'PRESENT' : 'MISSING';
  const rzpAccepted = Boolean(rzpData?.providerAcceptedAuth);
  const rzpDiag = rzpData?.authDiagnosticCode || (rzpAccepted ? 'AUTHENTICATED' : (rzpConfigured ? 'CONFIGURED' : 'UNAVAILABLE'));
  const rzpHttpStatus = rzpData?.httpStatus ?? (rzpData?.provider_status_code ?? null);

  const rzpStatus = rzpAccepted
    ? 'CONNECTED'
    : (rzpConfigured
        ? (rzpHttpStatus === 401 || rzpDiag === 'RAZORPAY_401_REJECTED_SECRET'
            ? 'AUTH_FAILED'
            : (rzpHttpStatus === null || rzpDiag === 'NETWORK_ERROR' ? 'UNAVAILABLE' : 'CONFIGURED'))
        : (rzpData ? 'NOT_CONFIGURED' : 'UNAVAILABLE'));

  // Telegram exact status
  const tgConnected = Boolean(tgData?.connected || tgData?.active);
  const tgStatus = tgData
    ? (tgConnected ? 'CONNECTED' : (tgData.status || 'DISCONNECTED'))
    : 'UNAVAILABLE';
  const tgDetails = tgData
    ? `@${tgData.botUsername || 'ai_marketing_bot'} (Mode: ${tgData.mode || 'POLLING'} | Chat: ${tgData.chatIdConfigured ? 'CONFIGURED' : 'UNSET'})`
    : 'Telegram Bot API (Status: UNAVAILABLE)';

  // Brevo status (never default to CONNECTED without verified status)
  const brevoState = autoData?.systemDoctor?.brevo?.status || autoData?.capabilities?.brevo?.status || autoData?.brevoStatus;
  const brevoStatus = brevoState
    ? (brevoState === 'LIVE_VERIFIED' || brevoState === 'OPERATIONAL' || brevoState === 'CONFIGURED' ? 'CONNECTED' : brevoState)
    : 'UNAVAILABLE';
  const brevoDetails = brevoState
    ? `Brevo API v3 (Deliverability: ${brevoState})`
    : 'Brevo Transactional Email (Status: UNAVAILABLE)';

  // Cuelinks status (never default to CONNECTED without verified status)
  const cuelinksState = autoData?.capabilities?.cuelinks?.status || autoData?.cuelinksStatus || autoData?.systemDoctor?.cuelinks?.status;
  const cuelinksStatus = cuelinksState
    ? (cuelinksState === 'LIVE_VERIFIED' || cuelinksState === 'CONNECTED' ? 'CONNECTED' : cuelinksState)
    : 'UNAVAILABLE';
  const cuelinksDetails = cuelinksState
    ? `Cuelinks V3 & Dual-Rail Pipeline (${cuelinksState} | ${autoData?.youtubeDiscovery?.cachedReviewsCount ?? 0} cached YouTube reviews)`
    : 'Cuelinks & Dual-Rail Engine (Status: UNAVAILABLE)';

  const liveIntegrations = useMemo(() => [
    {
      provider: 'RAZORPAY STANDARD GATEWAY',
      status: rzpStatus,
      mode: rzpKeyMode,
      details: rzpData
        ? `Mode: ${rzpKeyMode} | KeyId: ${rzpKeyIdPresent} | Secret: ${rzpSecretPresent} | Auth: ${rzpAccepted ? 'ACCEPTED' : (rzpHttpStatus === 401 || rzpDiag === 'RAZORPAY_401_REJECTED_SECRET' ? 'REJECTED' : 'UNVERIFIED')} (HTTP ${rzpHttpStatus ?? 'N/A'}) | Diag: ${rzpDiag}`
        : 'Razorpay Orders API & Standard Checkout (Status: UNAVAILABLE)'
    },
    {
      provider: 'TELEGRAM NOTIFICATION BOT',
      status: tgStatus,
      mode: (tgData?.mode || 'POLLING').toUpperCase(),
      details: tgDetails
    },
    {
      provider: 'BREVO TRANSACTIONAL EMAIL',
      status: brevoStatus,
      mode: brevoStatus === 'CONNECTED' ? 'LIVE' : (brevoState ? 'CONFIGURED' : 'UNAVAILABLE'),
      details: brevoDetails
    },
    {
      provider: 'CUELINKS & AFFILIATE ENGINE',
      status: cuelinksStatus,
      mode: cuelinksStatus === 'CONNECTED' ? 'LIVE' : (cuelinksState ? 'CONFIGURED' : 'UNAVAILABLE'),
      details: cuelinksDetails
    },
    {
      provider: 'RESEARCH & YOUTUBE DISCOVERY ENGINE',
      status: autoData?.youtubeDiscovery?.executionStatus === 'LIVE_PROVIDER_VERIFIED' || (autoData?.youtubeDiscovery?.cachedReviewsCount ?? 0) > 0
        ? 'CONNECTED'
        : 'CONFIGURED',
      mode: 'LIVE',
      details: `YouTube Review Engine (${autoData?.youtubeDiscovery?.cachedReviewsCount ?? 0} cached reviews) + IST Trend Radar + Tavily Search`
    },
    ...(integrations || []).map((item: any) => ({
      ...item,
      mode:
        item?.status === 'RETIRED_OR_DISABLED'
          ? 'RETIRED'
          : item?.mode && String(item.mode).toUpperCase() !== 'UNAVAILABLE'
          ? String(item.mode).toUpperCase()
          : item?.status === 'CONNECTED'
          ? 'LIVE'
          : item?.status === 'CONFIGURED'
          ? 'CONFIGURED'
          : 'UNAVAILABLE'
    }))
  ], [rzpStatus, rzpKeyMode, rzpData, rzpKeyIdPresent, rzpSecretPresent, rzpAccepted, rzpHttpStatus, rzpDiag, tgStatus, tgData, tgDetails, brevoStatus, brevoState, brevoDetails, cuelinksStatus, cuelinksState, cuelinksDetails, autoData, integrations]);

  // Compute live blockers with exact next steps (env var names only — never secret values)
  const liveBlockers = useMemo<BlockerItem[]>(() => {
    const items: BlockerItem[] = [];
    if (
      quota?.geminiAuthError ||
      quota?.geminiHealthState === 'BLOCKED_KEY_INVALID' ||
      quota?.geminiHealthState === 'BLOCKED_NO_KEY' ||
      quota?.circuitBreakerTripped
    ) {
      items.push({
        id: 'gemini',
        severity: 'HIGH',
        title: quota?.geminiHealthState === 'BLOCKED_KEY_INVALID'
          ? 'Gemini API key format rejected'
          : quota?.circuitBreakerTripped
          ? 'Model quota circuit breaker tripped'
          : 'Gemini API key not configured',
        nextStep: 'Update GEMINI_API_KEY in Settings -> Secrets (or configure GROQ_API_KEY free fallback on Render).',
        envVars: ['GEMINI_API_KEY', 'GROQ_API_KEY']
      });
    }
    if (rzpStatus === 'AUTH_FAILED' || rzpStatus === 'NOT_CONFIGURED') {
      items.push({
        id: 'razorpay',
        severity: 'HIGH',
        title: rzpStatus === 'AUTH_FAILED'
          ? 'Razorpay authentication failed (HTTP 401)'
          : 'Razorpay checkout keys not configured',
        nextStep: 'Set matching RAZORPAY_KEY_ID and RAZORPAY_KEY_SECRET in Settings -> Secrets / Render Environment.',
        envVars: ['RAZORPAY_KEY_ID', 'RAZORPAY_KEY_SECRET']
      });
    }
    if (!loadingIntegrations && tgStatus !== 'CONNECTED') {
      items.push({
        id: 'telegram',
        severity: 'MEDIUM',
        title: `Telegram alerts ${String(tgStatus).toLowerCase()}`,
        nextStep: 'Add TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID to receive instant owner digest and payment alerts.',
        envVars: ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID']
      });
    }
    if (!loadingIntegrations && cuelinksStatus !== 'CONNECTED') {
      items.push({
        id: 'cuelinks',
        severity: 'MEDIUM',
        title: 'Cuelinks live affiliate feed unavailable',
        nextStep: 'Verify CUELINKS_API_KEY and CUELINKS_CHANNEL_ID in deployment secrets before refreshing deals.',
        envVars: ['CUELINKS_API_KEY', 'CUELINKS_CHANNEL_ID']
      });
    }
    items.push({
      id: 'github',
      severity: 'INFO',
      title: 'GitHub PR deploy bridge token checklist',
      nextStep: 'Set GITHUB_TOKEN (fine-grained PAT: Contents & Pull requests Read and write) in Settings -> Secrets for persistent PR sync.',
      envVars: ['GITHUB_TOKEN']
    });
    return items;
  }, [quota, rzpStatus, tgStatus, cuelinksStatus, loadingIntegrations]);

  const checklistText = useMemo(
    () =>
      [
        'Live Integration & Secret Checklist (names only — never paste secrets in chat):',
        ...liveBlockers.map((b) => `- [${b.severity}] ${b.title} | Vars: ${b.envVars.join(', ')} | Next: ${b.nextStep}`)
      ].join('\n'),
    [liveBlockers]
  );

  const filteredIntegrations = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const list = liveIntegrations.filter((item: any) => {
      const statusUpper = String(item?.status || '').toUpperCase();
      if (statusFilter === 'CONNECTED' && statusUpper !== 'CONNECTED') return false;
      if (statusFilter === 'UNAVAILABLE' && statusUpper !== 'UNAVAILABLE') return false;
      if (statusFilter === 'NEEDS_ACTION' && (statusUpper === 'CONNECTED' || statusUpper === 'RETIRED_OR_DISABLED')) return false;
      if (q) {
        const hay = `${item?.provider || ''} ${item?.details || ''} ${statusUpper} ${item?.mode || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    return [...list].sort((a: any, b: any) => {
      if (sortBy === 'NAME_AZ') return String(a?.provider || '').localeCompare(String(b?.provider || ''));
      if (sortBy === 'STATUS') return String(a?.status || '').localeCompare(String(b?.status || ''));
      return getStatusRank(a?.status) - getStatusRank(b?.status);
    });
  }, [liveIntegrations, searchQuery, statusFilter, sortBy]);

  const activeFilterCount =
    (searchQuery.trim() ? 1 : 0) + (statusFilter !== 'ALL' ? 1 : 0) + (sortBy !== 'PRIORITY' ? 1 : 0);

  const connectedCount = liveIntegrations.filter((i: any) => i.status === 'CONNECTED').length;

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="space-y-1">
          <h2 className="text-xl font-extrabold text-white flex items-center gap-2 tracking-tight">
            <SettingsIcon className="w-5 h-5 text-cyan-400 shrink-0" />
            <span>Settings &amp; Infrastructure Governance</span>
          </h2>
          <p className="text-slate-400 text-xs">
            Live blockers, verified integration status, autonomy guardrails, and free-tier quota capacity.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void loadLiveSystemStates()}
          disabled={loadingIntegrations}
          className="px-3.5 py-2.5 rounded-xl bg-slate-900 hover:bg-slate-800 border border-slate-700 text-slate-100 text-xs font-semibold inline-flex items-center justify-center gap-1.5 disabled:opacity-50 self-start sm:self-auto min-h-[44px]"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${loadingIntegrations ? 'animate-spin' : ''}`} />
          <span>{loadingIntegrations ? 'Checking...' : 'Re-check All'}</span>
        </button>
      </div>

      {/* Live Blockers & Secret Checklist (Names Only) */}
      <div className="p-5 rounded-xl bg-slate-900 border border-slate-800 space-y-4" data-testid="settings-live-blockers">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-slate-800 pb-3">
          <div className="space-y-0.5">
            <h3 className="font-bold text-sm text-white flex items-center gap-2">
              <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0" />
              <span>Live Blockers &amp; Exact Next Steps</span>
            </h3>
            <p className="text-[11px] text-slate-400">
              {connectedCount} of {liveIntegrations.length} adapters verified connected · Secret values are never shown or copied.
            </p>
          </div>
          <button
            type="button"
            onClick={() => void handleCopy('full-checklist', checklistText)}
            className="px-3.5 py-2 rounded-lg border border-slate-700 hover:border-slate-600 text-xs font-semibold text-slate-200 inline-flex items-center justify-center gap-1.5 self-start sm:self-auto min-h-[44px] sm:min-h-[36px]"
          >
            {copiedKey === 'full-checklist' ? (
              <Check className="w-3.5 h-3.5 text-emerald-400" />
            ) : (
              <Copy className="w-3.5 h-3.5" />
            )}
            <span>{copiedKey === 'full-checklist' ? 'Checklist Copied' : 'Copy Checklist'}</span>
          </button>
        </div>

        <div className="divide-y divide-slate-800/80">
          {liveBlockers.map((b) => (
            <div key={b.id} className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 text-xs">
              <div className="flex items-start gap-2.5 min-w-0">
                {b.severity === 'HIGH' ? (
                  <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                ) : b.severity === 'MEDIUM' ? (
                  <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
                ) : (
                  <CheckCircle2 className="w-4 h-4 text-cyan-400 shrink-0 mt-0.5" />
                )}
                <div className="space-y-0.5 min-w-0">
                  <div className="font-semibold text-white">{b.title}</div>
                  <div className="text-[11px] text-slate-400">{b.nextStep}</div>
                </div>
              </div>
              <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                {b.envVars.map((envName) => (
                  <button
                    type="button"
                    key={envName}
                    onClick={() => void handleCopy(`env-${envName}`, envName)}
                    className="px-2.5 py-1.5 rounded-lg bg-slate-950 border border-slate-800 hover:border-slate-700 font-mono text-[11px] text-slate-200 inline-flex items-center gap-1 min-h-[40px] sm:min-h-[32px]"
                  >
                    {copiedKey === `env-${envName}` ? (
                      <Check className="w-3 h-3 text-emerald-400" />
                    ) : (
                      <Copy className="w-3 h-3 text-slate-500" />
                    )}
                    <span>{envName}</span>
                  </button>
                ))}
              </div>
            </div>
          ))}
        </div>
      </div>

      {/* Free-Tier Quota Health */}
      <div className="p-5 rounded-xl bg-slate-900 border border-slate-800 space-y-4">
        <h3 className="font-bold text-sm text-white flex items-center gap-2">
          <Cpu className="w-4 h-4 text-cyan-400" />
          <span>Google Gemini Free-Tier Quota Observability</span>
        </h3>

        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4 text-xs">
          <div className="p-4 rounded-lg bg-slate-950/60 border border-slate-800">
            <span className="text-slate-400 text-xs block mb-1">Daily Model Requests</span>
            <div className="text-xl font-bold font-mono tabular-nums text-white">
              {quota?.geminiRequestsToday ?? 0} / {quota?.geminiMaxDailyRequests ?? 1500}
            </div>
            <div className="w-full bg-slate-800 h-1.5 rounded-full mt-2 overflow-hidden">
              <div
                className="bg-emerald-400 h-1.5 rounded-full"
                style={{ width: `${Math.min(100, (((quota?.geminiRequestsToday ?? 0) / (quota?.geminiMaxDailyRequests || 1500)) * 100))}%` }}
              ></div>
            </div>
          </div>

          <div className="p-4 rounded-lg bg-slate-950/60 border border-slate-800">
            <span className="text-slate-400 text-xs block mb-1">Tokens Consumed</span>
            <div className="text-xl font-bold font-mono tabular-nums text-white">
              {(quota?.geminiTokensToday ?? 0).toLocaleString()} / 1,000,000
            </div>
            <span className="text-[11px] text-emerald-400 mt-2 block font-medium">Zero-spend operating band</span>
          </div>

          <div className="p-4 rounded-lg bg-slate-950/60 border border-slate-800">
            <span className="text-slate-400 text-xs block mb-1">Circuit Breaker &amp; Concurrency</span>
            <div className={`text-lg font-bold font-mono ${
              !quota
                ? 'text-amber-300'
                : (quota?.geminiAuthError || quota?.geminiHealthState === 'BLOCKED_KEY_INVALID' || quota?.geminiHealthState === 'BLOCKED_NO_KEY' || quota?.circuitBreakerTripped)
                ? 'text-rose-400'
                : quota?.statusLabel === 'UNVERIFIED'
                ? 'text-amber-300'
                : 'text-emerald-400'
            }`}>
              {!quota
                ? 'UNAVAILABLE'
                : quota?.geminiHealthState === 'BLOCKED_KEY_INVALID'
                ? 'AUTH_ERROR / INVALID_KEY'
                : quota?.geminiHealthState === 'BLOCKED_NO_KEY'
                ? 'AUTH_ERROR / NO_KEY'
                : (quota?.statusLabel ?? (quota?.circuitBreakerTripped ? 'TRIPPED' : 'UNVERIFIED'))}
            </div>
            <span className="text-[11px] text-slate-400 mt-2 block">
              Max Concurrent: {quota?.maxConcurrentCalls ?? 3} calls
            </span>
          </div>
        </div>
      </div>

      {/* Autonomy Mode Settings */}
      <div className="p-5 rounded-xl bg-slate-900 border border-slate-800 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <h3 className="font-bold text-sm text-white flex items-center gap-2">
            <ShieldCheck className="w-4 h-4 text-cyan-400" />
            <span>Organizational Autonomy Governance</span>
          </h3>
          <span className="text-[11px] font-mono text-slate-400">
            Persisted Mode: <strong className="text-cyan-300">{autonomyMode}</strong>
            {savingMode ? ' (Saving...)' : ''}
          </span>
        </div>

        {modeFeedback && (
          <div className={`p-3 rounded-lg border text-xs ${
            modeFeedback.ok
              ? 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
              : 'bg-rose-500/10 border-rose-500/30 text-rose-300'
          }`}>
            {modeFeedback.text}
          </div>
        )}

        <div className="grid grid-cols-1 md:grid-cols-3 gap-3">
          {([
            {
              id: 'SAFE' as const,
              title: 'Safe Mode',
              desc: 'AI recommends. Human signs off on every campaign launch, ad creative, and budget movement.'
            },
            {
              id: 'ASSISTED' as const,
              title: 'Assisted Mode (Recommended)',
              desc: 'AI autonomously plans, drafts, and optimizes. High-risk compliance actions and spend require review.'
            },
            {
              id: 'AUTONOMOUS' as const,
              title: 'Autonomous Mode',
              desc: 'AI executes inbound commerce, research, and hub refresh end-to-end inside strict zero-spend guardrails.'
            }
          ]).map((m) => (
            <button
              type="button"
              key={m.id}
              disabled={savingMode}
              onClick={() => void handleSelectAutonomyMode(m.id)}
              className={`text-left p-4 rounded-xl border cursor-pointer transition-all disabled:opacity-60 min-h-[44px] ${
                autonomyMode === m.id
                  ? 'bg-cyan-950/30 border-cyan-500 text-slate-100'
                  : 'bg-slate-950/60 border-slate-800 text-slate-400 hover:border-slate-700'
              }`}
            >
              <div className="flex items-center justify-between mb-1.5">
                <span className="font-bold text-sm text-white">{m.title}</span>
                {autonomyMode === m.id && (
                  <CheckCircle2 className="w-4 h-4 text-cyan-400 shrink-0" />
                )}
              </div>
              <p className="text-xs leading-relaxed">{m.desc}</p>
            </button>
          ))}
        </div>
      </div>

      {/* Integrations Health */}
      <div className="p-5 rounded-xl bg-slate-900 border border-slate-800 space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <h3 className="font-bold text-sm text-white flex items-center gap-2">
            <Link className="w-4 h-4 text-cyan-400" />
            <span>Channel Integrations &amp; Adapters</span>
          </h3>
          <div className="flex items-center gap-2">
            {lastSyncedAt && (
              <span className="text-[11px] font-mono text-slate-500">
                Checked {new Date(lastSyncedAt).toLocaleTimeString()}
              </span>
            )}
            <button
              type="button"
              onClick={() => void loadLiveSystemStates()}
              disabled={loadingIntegrations}
              className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold inline-flex items-center gap-1 disabled:opacity-50 min-h-[40px] sm:min-h-[32px]"
            >
              <RefreshCw className={`w-3 h-3 ${loadingIntegrations ? 'animate-spin' : ''}`} />
              <span>Retry</span>
            </button>
          </div>
        </div>

        {integrationErrors.length > 0 && (
          <div className="p-3 rounded-lg bg-amber-500/10 border border-amber-500/30 text-amber-200 text-xs flex items-start gap-2">
            <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
            <div className="min-w-0">
              <div className="font-bold">Some integration checks failed (shown as UNAVAILABLE):</div>
              <div className="text-[11px] font-mono mt-0.5 break-words">{integrationErrors.join(' | ')}</div>
            </div>
          </div>
        )}

        {/* Search / Status Filter / Sort Controls */}
        <div className="flex flex-col md:flex-row gap-2.5 text-xs">
          <div className="relative flex-1">
            <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="search"
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              placeholder="Filter integrations or diagnostics..."
              aria-label="Filter integrations"
              className="w-full pl-9 pr-3 py-2.5 rounded-lg bg-slate-950 border border-slate-800 text-slate-100 placeholder-slate-500 focus:outline-none focus:border-cyan-500 min-h-[44px]"
            />
          </div>
          <div className="flex flex-wrap sm:flex-nowrap items-center gap-2">
            <select
              value={statusFilter}
              onChange={(e) => setStatusFilter(e.target.value as IntegrationFilter)}
              aria-label="Filter integrations by status"
              className="flex-1 sm:flex-initial px-3 py-2.5 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 focus:outline-none focus:border-cyan-500 min-h-[44px]"
            >
              <option value="ALL">All ({liveIntegrations.length})</option>
              <option value="NEEDS_ACTION">Needs action</option>
              <option value="CONNECTED">Connected ({connectedCount})</option>
              <option value="UNAVAILABLE">Unavailable</option>
            </select>
            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as IntegrationSort)}
              aria-label="Sort integrations"
              className="flex-1 sm:flex-initial px-3 py-2.5 rounded-lg bg-slate-950 border border-slate-800 text-slate-200 focus:outline-none focus:border-cyan-500 min-h-[44px]"
            >
              <option value="PRIORITY">Blockers first</option>
              <option value="NAME_AZ">Name A–Z</option>
              <option value="STATUS">Status</option>
            </select>
            {activeFilterCount > 0 && (
              <button
                type="button"
                onClick={() => {
                  setSearchQuery('');
                  setStatusFilter('ALL');
                  setSortBy('PRIORITY');
                }}
                className="px-3 py-2.5 rounded-lg border border-slate-800 text-slate-300 hover:text-white whitespace-nowrap min-h-[44px]"
              >
                Reset ({activeFilterCount})
              </button>
            )}
          </div>
        </div>

        {loadingIntegrations && !lastSyncedAt ? (
          <div className="space-y-2.5" aria-label="Loading live integration checks">
            {[0, 1, 2, 3].map((i) => (
              <div key={i} className="h-16 rounded-lg bg-slate-950/60 border border-slate-800 animate-pulse" />
            ))}
          </div>
        ) : filteredIntegrations.length === 0 ? (
          <div className="p-8 text-center rounded-xl bg-slate-950/60 border border-slate-800 space-y-2">
            <SlidersHorizontal className="w-7 h-7 text-slate-500 mx-auto" />
            <p className="text-xs text-slate-300 font-semibold">No integrations match your current filters.</p>
            <button
              type="button"
              onClick={() => {
                setSearchQuery('');
                setStatusFilter('ALL');
                setSortBy('PRIORITY');
              }}
              className="px-3.5 py-2 rounded-lg border border-slate-700 text-xs text-cyan-300 hover:text-cyan-200 min-h-[44px]"
            >
              Clear filters
            </button>
          </div>
        ) : (
          <div className="divide-y divide-slate-800/80 border-t border-slate-800">
            {filteredIntegrations.map((int: any) => (
              <div key={int.provider} className="py-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                <div className="space-y-1 min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-bold text-slate-100">{int.provider}</span>
                    <span className={`font-mono text-[10px] ${
                      int.mode === 'LIVE'
                        ? 'text-emerald-400'
                        : int.mode === 'UNAVAILABLE'
                        ? 'text-slate-500'
                        : 'text-cyan-400'
                    }`}>
                      {int.mode === 'UNAVAILABLE' ? 'UNAVAILABLE' : `${int.mode} MODE`}
                    </span>
                  </div>
                  <p className="text-slate-400 text-[11px] break-words">{int.details || 'Status: UNAVAILABLE'}</p>
                </div>

                <span className={`font-mono text-xs font-bold shrink-0 self-start sm:self-auto ${
                  int.status === 'CONNECTED'
                    ? 'text-emerald-400'
                    : int.status === 'AUTH_FAILED'
                    ? 'text-rose-400'
                    : int.status === 'NEEDS_VERIFICATION' || int.status === 'NOT_CONFIGURED'
                    ? 'text-amber-400'
                    : 'text-slate-400'
                }`}>
                  {int.status}
                </span>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};