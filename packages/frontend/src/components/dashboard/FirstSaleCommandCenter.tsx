import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  Copy,
  ExternalLink,
  Play,
  RefreshCw,
  AlertCircle,
  GitBranch,
  UploadCloud,
  Globe,
  Search,
  Share2,
  MessageSquare
} from 'lucide-react';
import { api, getApiBaseUrl } from '../../services/api.js';

interface DistributionKitDeal {
  dealId: string;
  title: string;
  merchant: string;
  category: string;
  priceINR: number;
  referencePriceINR: number;
  verifiedDiscountPercent: number;
  couponCode: string | null;
  dealDetailUrl: string;
  officialRedirectUrl: string;
  amazonUrl: string;
  comparisonUrl: string | null;
  buyerGuideUrl: string;
  targetSubreddit: string;
  youtubeReview: {
    title: string;
    videoId: string;
    videoUrl: string;
    channelTitle?: string;
  } | null;
  snippets: {
    youtubeCommentReply: string;
    redditReply: string;
    igTelegramCaption: string;
  };
}

interface DistributionKitData {
  siteUrl: string;
  diagnostic?: string | null;
  topImpulseDeals: DistributionKitDeal[];
  searchEngineChecklist: {
    sitemapUrl: string;
    sitemapStatus?: string;
    sitemapUrlCount?: number;
    robotsUrl: string;
    indexNowKeyUrl: string | null;
    indexNowStatus: string;
    searchEngineIndexing?: string;
    googleSearchConsoleInstructions: string;
    bingWebmasterInstructions: string;
  };
  generatedAt: string;
}

interface ReadyAuditItem {
  domain: string;
  businessName: string;
  targetUrl: string;
  defectCount: number;
  prospectTriggerScore?: number;
  triggerTags?: string[];
  performanceScore: number | null;
  seoScore: number | null;
  previewUrl: string;
  checkoutUrl: string;
  priceINR: number;
  matchedDraftId: string | null;
  matchedContactEmail: string | null;
  matchedContactPhone: string | null;
  mailtoUrl?: string | null;
  whatsappShareUrl?: string | null;
  updatedAt: string;
}

interface InstagramStatusSummary {
  configured: boolean;
  status: 'READY_LIVE_TOKEN' | 'READY_OAUTH_CONNECT_URL' | 'NOT_CONFIGURED';
  handle: string;
  igUserIdPresent: boolean;
  appConfigured: boolean;
  hasLiveToken: boolean;
  authorizeEndpoint: string;
  tokenAgeDays: number | null;
  lastPublishedMediaId: string | null;
  lastPublishedAt: string | null;
  lastPollAt: string | null;
  repliesSentCount: number;
  missingEnv: string[];
}

interface PendingDraftItem {
  id: string;
  businessId: string | null;
  segment: string | null;
  prospectName: string;
  channel: string;
  email: string | null;
  phone: string | null;
  websiteUrl: string | null;
  messageDraft: string;
  responseStatus: string | null;
  humanApproved: boolean;
  dispatched: boolean;
  mailtoUrl?: string | null;
  whatsappShareUrl?: string | null;
  createdAt: string;
}

interface TopDealItem {
  id: string;
  title: string;
  merchant: string;
  category: string;
  affiliateNetwork: string;
  currentPriceINR: number;
  referencePriceINR: number | null;
  verifiedDiscountPercent: number;
  expectedProfitPer100VisitorsINR: number;
  modelledIllustrativeEvPer100VisitorsINR?: number;
  providerEpc7dINR?: number | null;
  measuredClicks?: number;
  measuredApprovedOrders?: number;
  measuredCommissionINR?: number;
  verifiedCommissionRatePercent: number | null;
  grossCommissionPerApprovedOrderINR: number | null;
  evolutionStatus: string;
  trackedShareUrl: string;
  shareText: string;
  youtubeReview?: {
    videoUrl: string;
    title: string;
    channelTitle?: string;
    source: string;
  } | null;
}

interface ApiUtilizationItem {
  id: string;
  name: string;
  configured: boolean;
  used: number;
  cap: number | null;
  window: string;
  channelId?: string;
}

interface FunnelLeakDiagnosis {
  funnelMatrix: {
    catalogActiveDeals: number;
    comparisonPages: number;
    viewsAndSignals: number;
    redirectClicks: number;
    customerDeskInquiries: number;
    checkoutOrders: number;
    verifiedCashINR: number;
  };
  bottleneckStage: string;
  recommendedAction: string;
  autoAppliedFix: string;
  diagnosisSource: string;
  evaluatedAt: string;
}

interface ReadyActionsPayload {
  generatedAt: string;
  storageTarget: string;
  remoteD1Configured: boolean;
  withVerifiedCommissionRateCount: number;
  instagramIntegration?: InstagramStatusSummary | null;
  readyAudits: ReadyAuditItem[];
  pendingDrafts: PendingDraftItem[];
  topDeals: TopDealItem[];
  apiUtilization: ApiUtilizationItem[];
  systemDoctor?: {
    lastReport: any | null;
    funnelDiagnosis: FunnelLeakDiagnosis;
  };
}

interface LiveHarvestResult {
  executedAt: string;
  durationMs: number;
  storageTarget: string;
  remoteD1Synced: boolean;
  apiCallsMade: number;
  cuelinks: {
    configured: boolean;
    syncSuccess: boolean;
    reason: string | null;
    campaignsDiscovered: number;
    offersRetrieved: number;
    liveOffersFetched: number;
    liveOffersIngested: number;
    payoutsHydrated: {
      inspected: number;
      updatedCampaigns: number;
      syncedPublicDeals: number;
    };
  };
  marketResearch: {
    workflowStatus: string;
    tavilyDiscovery?: {
      executed: boolean;
      query?: string;
      resultsCount?: number;
      suggestionsCount?: number;
    };
  };
  reconciliation: {
    processed: number;
    reconciled: number;
    failed: number;
  };
  amazonDiscovery?: {
    discovered: number;
    skippedReason?: string | null;
  };
  geminiAnalysis?: {
    executed: boolean;
    priorityCategories?: string[];
  };
  withVerifiedCommissionRateCount: number;
}

interface DeployManifestPayload {
  repo: string;
  repoSource?: 'env' | 'default';
  branch: string;
  tokenConfigured: boolean;
  tokenSource?: 'request' | 'env:GITHUB_TOKEN' | 'env:GH_TOKEN' | 'env:GITHUB_PAT' | 'none';
  tokenFormatValid?: boolean;
  tokenType?: 'fine-grained' | 'classic' | 'unknown' | 'none';
  authStatus?: string;
  truncated?: boolean;
  totalScanned: number;
  changedCount: number;
  modifiedFiles: Array<{ path: string; size: number }>;
  addedFiles: Array<{ path: string; size: number }>;
}

const MAX_FILES_PER_GITHUB_COMMIT = 200;

function validateClientBranchName(raw: string): { ok: boolean; branch?: string; message?: string } {
  const candidate = raw.trim().replace(/^refs\/heads\//i, '');
  if (!candidate) {
    return { ok: false, message: 'Enter a feature branch name (for example: feat/sitefix-ux-pass).' };
  }
  const lower = candidate.toLowerCase();
  if (lower === 'main' || lower === 'master' || lower === 'head') {
    return { ok: false, message: 'Direct push to main, master, or HEAD is disabled. Use a PR feature branch.' };
  }
  if (/[^A-Za-z0-9._/-]/.test(candidate)) {
    return { ok: false, message: 'Branch names may only use letters, numbers, dots, underscores, hyphens, and slashes.' };
  }
  if (
    candidate.startsWith('/') ||
    candidate.endsWith('/') ||
    candidate.includes('//') ||
    candidate.includes('..') ||
    candidate.includes('@{') ||
    candidate.startsWith('.') ||
    candidate.endsWith('.') ||
    candidate.endsWith('.lock') ||
    candidate.split('/').some((seg) => !seg || seg.startsWith('.') || seg.endsWith('.lock'))
  ) {
    return { ok: false, message: `Invalid Git branch reference '${candidate}'.` };
  }
  return { ok: true, branch: candidate };
}

export const FirstSaleCommandCenter: React.FC = () => {
  const [data, setData] = useState<ReadyActionsPayload | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [harvesting, setHarvesting] = useState<boolean>(false);
  const [harvestResult, setHarvestResult] = useState<LiveHarvestResult | null>(null);
  const [harvestError, setHarvestError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  // 1-Click GitHub PR Sync Bridge state (token stays strictly transient in memory)
  const [manifestLoading, setManifestLoading] = useState<boolean>(false);
  const [manifest, setManifest] = useState<DeployManifestPayload | null>(null);
  const [deployError, setDeployError] = useState<string | null>(null);
  const [githubTokenInput, setGithubTokenInput] = useState<string>('');
  const [targetBranch, setTargetBranch] = useState<string>('feat/stage-k-safe-profit-engine');
  const [commitMessage, setCommitMessage] = useState<string>('feat: Stage K Safe Profit Engine, Dual-Rail & /vs/ Comparisons');
  const [pushingDeploy, setPushingDeploy] = useState<boolean>(false);
  const [manifestFilter, setManifestFilter] = useState<'all' | 'modified' | 'added'>('all');
  const [manifestQuery, setManifestQuery] = useState<string>('');
  const [selectedDeployPaths, setSelectedDeployPaths] = useState<string[]>([]);
  const [deployCopyState, setDeployCopyState] = useState<'pr' | 'git' | null>(null);
  const [deploySuccess, setDeploySuccess] = useState<{
    branch?: string;
    baseBranch?: string;
    commitSha: string;
    commitUrl: string;
    prUrl?: string | null;
    prNumber?: number | null;
    prWarning?: string;
    filesPushedCount: number;
    noChanges?: boolean;
  } | null>(null);
  const [healingDoctor, setHealingDoctor] = useState<boolean>(false);
  const [doctorReport, setDoctorReport] = useState<any | null>(null);
  const [doctorError, setDoctorError] = useState<string | null>(null);
  const [igPublishing, setIgPublishing] = useState<boolean>(false);
  const [igPolling, setIgPolling] = useState<boolean>(false);
  const [igAuthUrl, setIgAuthUrl] = useState<string | null>(null);
  const oauthPopupRef = useRef<Window | null>(null);
  const [igMessage, setIgMessage] = useState<string | null>(null);
  const [igError, setIgError] = useState<string | null>(null);
  const [distKit, setDistKit] = useState<DistributionKitData | null>(null);
  const [distKitLoading, setDistKitLoading] = useState<boolean>(false);
  const [distKitError, setDistKitError] = useState<string | null>(null);

  const loadDistributionKit = useCallback(async () => {
    setDistKitLoading(true);
    setDistKitError(null);
    try {
      const res = await api.getIntentDistributionKit();
      if (res?.success) {
        setDistKit(res);
      }
    } catch (err: any) {
      setDistKitError(err?.data?.message || err?.message || 'Failed to load distribution kit.');
    } finally {
      setDistKitLoading(false);
    }
  }, []);

  const loadReadyActions = useCallback(async () => {
    setError(null);
    try {
      const res = await api.getFirstSaleReadyActions();
      if (res?.data) {
        setData(res.data);
      }
    } catch (err: any) {
      setError(err?.message || 'Could not load ready first-sale actions.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadReadyActions();
    loadDistributionKit();
  }, [loadReadyActions, loadDistributionKit]);

  useEffect(() => {
    const handleOAuthMessage = (event: MessageEvent) => {
      if (!oauthPopupRef.current || event.source !== oauthPopupRef.current) {
        return;
      }
      const allowedOrigins = new Set<string>([window.location.origin]);
      try {
        allowedOrigins.add(new URL(getApiBaseUrl(), window.location.origin).origin);
      } catch {}
      if (!allowedOrigins.has(event.origin)) {
        return;
      }
      if (event.data?.type === 'INSTAGRAM_OAUTH_SUCCESS') {
        setIgError(null);
        setIgMessage(
          `Connected ${event.data.handle || '@bestdeals0162'} via Meta OAuth (60-day token stored).`
        );
        loadReadyActions();
      } else if (event.data?.type === 'INSTAGRAM_OAUTH_ERROR') {
        setIgError(
          event.data.errorDescription || event.data.error || 'Instagram OAuth authorization failed.'
        );
      }
    };
    window.addEventListener('message', handleOAuthMessage);
    return () => window.removeEventListener('message', handleOAuthMessage);
  }, [loadReadyActions]);

  const handleCopy = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      setTimeout(() => {
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 2000);
    } catch {
      setCopiedKey(null);
    }
  };

  const handleTriggerLiveHarvest = async () => {
    setHarvesting(true);
    setHarvestError(null);
    try {
      const res = await api.triggerFirstSaleLiveHarvest();
      if (res?.data) {
        setHarvestResult(res.data);
        if (res.data.systemDoctor) {
          setDoctorReport(res.data.systemDoctor);
        }
      }
      await loadReadyActions();
    } catch (err: any) {
      setHarvestError(err?.message || 'Live harvest failed.');
    } finally {
      setHarvesting(false);
    }
  };

  const handleRunSystemDoctorHeal = async () => {
    setHealingDoctor(true);
    setDoctorError(null);
    try {
      const res = await api.runSystemDoctorHeal();
      if (res?.data) {
        setDoctorReport(res.data);
      }
      await loadReadyActions();
    } catch (err: any) {
      setDoctorError(err?.message || 'Self-healing run failed.');
    } finally {
      setHealingDoctor(false);
    }
  };

  const handlePublishTopDealToIg = async (dealId?: string) => {
    setIgPublishing(true);
    setIgError(null);
    setIgMessage(null);
    try {
      const res = await api.publishDealToInstagram(dealId ? { dealId } : {});
      if (res?.data?.ok) {
        setIgMessage(`Published to ${res.data.handle || '@bestdeals0162'} (Media ID: ${res.data.mediaId})`);
        await loadReadyActions();
      } else {
        setIgError(res?.data?.reason || 'Instagram publish could not complete.');
      }
    } catch (err: any) {
      setIgError(err?.data?.reason || err?.data?.message || err?.message || 'Instagram publish failed.');
    } finally {
      setIgPublishing(false);
    }
  };

  const handleConnectInstagramOAuth = async () => {
    setIgError(null);
    setIgMessage(null);
    try {
      const redirectUri = `${window.location.origin}/api/v1/integrations/instagram/oauth/callback`;
      const res = await api.getInstagramOAuthUrl(redirectUri);
      const authUrl = res?.data?.url || res?.data?.authorizeUrl;
      if (!authUrl) {
        setIgError('Instagram OAuth URL is unavailable. Verify INSTAGRAM_APP_ID.');
        return;
      }
      setIgAuthUrl(authUrl);
      setIgMessage('Instagram OAuth authorization link generated. Click Open Meta Authorization below to complete connection.');
    } catch (err: any) {
      setIgError(err?.data?.message || err?.message || 'Failed to initiate Instagram OAuth.');
    }
  };

  const handlePollIgEngagement = async () => {
    setIgPolling(true);
    setIgError(null);
    setIgMessage(null);
    try {
      const res = await api.pollInstagramEngagement();
      const d = res?.data;
      if (d) {
        setIgMessage(`Synced IG engagement: checked ${d.commentsChecked ?? 0} comments, ${d.dmsChecked ?? 0} DMs, sent ${d.repliesSent ?? 0} Dual-Rail replies.`);
        await loadReadyActions();
      }
    } catch (err: any) {
      setIgError(err?.data?.message || err?.message || 'Instagram poll failed.');
    } finally {
      setIgPolling(false);
    }
  };

  const buildInstagramCaption = (deal: TopDealItem) => {
    const price = Math.round(Number(deal.currentPriceINR || 0));
    const mrp = Math.round(Number(deal.referencePriceINR || 0));
    const mrpPart = mrp > price ? ` (${deal.verifiedDiscountPercent || Math.round(((mrp - price) / mrp) * 100)}% off MRP ₹${mrp.toLocaleString('en-IN')})` : '';
    return `#Ad Verified Fair-Price Drop: ${deal.title}\nLive Price: ₹${price.toLocaleString('en-IN')}${mrpPart} on ${deal.merchant}\n\nComment "DEAL" below or DM "DEAL" for instant Store + Amazon.in check links.\nBio Hub: ${window.location.origin}/ig`;
  };

  const branchValidation = validateClientBranchName(targetBranch);

  const handleLoadManifest = async () => {
    setManifestLoading(true);
    setDeployError(null);
    try {
      const res = await api.getDeployManifest('main', githubTokenInput.trim() || undefined);
      if (res?.data) {
        setManifest(res.data);
        const allPaths = [
          ...(res.data.modifiedFiles || []).map((f: any) => String(f.path)),
          ...(res.data.addedFiles || []).map((f: any) => String(f.path))
        ];
        setSelectedDeployPaths(allPaths.slice(0, MAX_FILES_PER_GITHUB_COMMIT));
      }
    } catch (err: any) {
      const msg = err?.data?.message || err?.message || 'Could not inspect GitHub main tree.';
      const remediation = err?.data?.remediation ? ` ${err.data.remediation}` : '';
      setDeployError(`${msg}${remediation}`);
    } finally {
      setManifestLoading(false);
    }
  };

  const handleCopyDeployHelper = async (kind: 'pr' | 'git', text: string) => {
    try {
      if (!navigator?.clipboard?.writeText) return;
      await navigator.clipboard.writeText(text);
      setDeployCopyState(kind);
      setTimeout(() => setDeployCopyState((prev) => (prev === kind ? null : prev)), 2000);
    } catch {}
  };

  const toggleDeployPath = (filePath: string) => {
    setSelectedDeployPaths((prev) =>
      prev.includes(filePath) ? prev.filter((p) => p !== filePath) : [...prev, filePath]
    );
  };

  const handlePushToGithub = async () => {
    const check = validateClientBranchName(targetBranch);
    if (!check.ok || !check.branch) {
      setDeployError(check.message || 'Invalid Git branch name.');
      return;
    }
    if (manifest?.truncated && selectedDeployPaths.length === 0) {
      setDeployError('Remote Git tree was truncated. Select explicit files below before pushing.');
      return;
    }
    if (selectedDeployPaths.length > MAX_FILES_PER_GITHUB_COMMIT) {
      setDeployError(`Select at most ${MAX_FILES_PER_GITHUB_COMMIT} files per commit batch.`);
      return;
    }
    setPushingDeploy(true);
    setDeployError(null);
    setDeploySuccess(null);
    try {
      const filesPayload =
        manifest && manifest.changedCount > 0 && selectedDeployPaths.length > 0 && selectedDeployPaths.length <= MAX_FILES_PER_GITHUB_COMMIT
          ? selectedDeployPaths
          : undefined;
      const res = await api.pushDeployToGithub({
        branch: check.branch,
        baseBranch: 'main',
        commitMessage: commitMessage.trim() || 'feat: Stage K Safe Profit Engine update',
        ...(filesPayload ? { files: filesPayload } : {}),
        ...(githubTokenInput.trim() ? { githubToken: githubTokenInput.trim() } : {})
      });
      setGithubTokenInput('');
      if (res?.data) {
        setDeploySuccess(res.data);
        await handleLoadManifest();
      }
    } catch (err: any) {
      const msg = err?.data?.message || err?.message || 'Push to PR feature branch failed.';
      const remediation = err?.data?.remediation ? ` ${err.data.remediation}` : '';
      setDeployError(`${msg}${remediation}`);
    } finally {
      setPushingDeploy(false);
    }
  };

  return (
    <section
      aria-labelledby="first-sale-console-heading"
      className="p-5 rounded-xl bg-slate-900 border border-slate-800 space-y-6"
    >
      {/* Header & Primary Action */}
      <div className="flex flex-col lg:flex-row lg:items-center justify-between gap-4 border-b border-slate-800 pb-4">
        <div className="space-y-1">
          <h3 id="first-sale-console-heading" className="text-base font-bold text-white tracking-tight">
            First-Sale Execution Console
          </h3>
          <div className="flex flex-wrap items-center gap-2 text-xs text-slate-400">
            <span>Cuelinks Channel 331585 &amp; Multi-Sector Hubs</span>
            <span aria-hidden="true">·</span>
            <span>Interactive Calculators &amp; SiteFix Inbound Tools</span>
            {data && (
              <>
                <span aria-hidden="true">·</span>
                <span className="font-mono text-slate-300">{data.storageTarget}</span>
                <span aria-hidden="true">·</span>
                <span className="font-mono tabular-nums text-emerald-400">
                  {data.withVerifiedCommissionRateCount} deals with verified payout rate
                </span>
              </>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2.5">
          <button
            type="button"
            onClick={loadReadyActions}
            disabled={loading || harvesting}
            className="px-3.5 py-2 text-xs font-semibold rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>

          <button
            type="button"
            onClick={handleTriggerLiveHarvest}
            disabled={harvesting}
            className="px-4 py-2 text-xs font-bold rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white transition-colors flex items-center gap-1.5 whitespace-nowrap shrink-0 disabled:opacity-50"
          >
            <Play className="w-3.5 h-3.5" />
            <span>{harvesting ? 'Running Live Harvest...' : 'Trigger 1 Live Harvest Cycle'}</span>
          </button>
        </div>
      </div>

      {/* Error / Harvest Feedback */}
      {error && (
        <div className="py-3 px-4 rounded-lg bg-rose-950/30 border border-rose-500/30 text-xs text-rose-200 flex items-center gap-2">
          <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {harvestError && (
        <div className="py-3 px-4 rounded-lg bg-rose-950/30 border border-rose-500/30 text-xs text-rose-200 flex items-center gap-2">
          <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
          <span>{harvestError}</span>
        </div>
      )}

      {harvestResult && (
        <div className="py-3 px-4 rounded-lg bg-emerald-950/20 border border-emerald-500/30 text-xs text-slate-200 flex flex-wrap items-center justify-between gap-2">
          <div>
            <span className="font-semibold text-emerald-300">Live harvest completed</span>
            <span className="text-slate-400 mx-2">·</span>
            <span className="font-mono tabular-nums">
              Cuelinks: {harvestResult.cuelinks.campaignsDiscovered} campaigns, {harvestResult.cuelinks.liveOffersIngested}/{harvestResult.cuelinks.liveOffersFetched} offers, {harvestResult.cuelinks.payoutsHydrated.updatedCampaigns} payouts
            </span>
            <span className="text-slate-400 mx-2">·</span>
            <span className="font-mono tabular-nums">
              Amazon.in: {harvestResult.amazonDiscovery?.discovered ?? 0}
            </span>
            <span className="text-slate-400 mx-2">·</span>
            <span className="font-mono tabular-nums">
              Reconciled: {harvestResult.reconciliation.reconciled}/{harvestResult.reconciliation.processed}
            </span>
            <span className="text-slate-400 mx-2">·</span>
            <span className="font-mono tabular-nums">
              Tavily: {harvestResult.marketResearch?.tavilyDiscovery?.resultsCount ?? 0} · Gemini: {harvestResult.geminiAnalysis?.executed ? '1' : '0'}
            </span>
          </div>
          <span className="text-[11px] font-mono tabular-nums text-slate-400">
            {harvestResult.durationMs} ms · {harvestResult.storageTarget}
          </span>
        </div>
      )}

      {/* 1. Live API Utilization Meter (7 Providers) */}
      {data?.apiUtilization && (
        <div className="space-y-2.5 border-b border-slate-800 pb-5">
          <div className="flex items-center justify-between text-xs">
            <span className="font-semibold text-slate-200">Live API Utilization</span>
            <span className="text-slate-400 font-mono tabular-nums">
              {data.apiUtilization.filter((a) => a.configured).length}/{data.apiUtilization.length} providers configured
            </span>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 divide-y sm:divide-y-0 sm:divide-x divide-slate-800 border-t border-slate-800 pt-3">
            {data.apiUtilization.map((item) => (
              <div key={item.id} className="py-2 sm:py-0 sm:px-3 first:sm:pl-0 last:sm:pr-0 space-y-1">
                <div className="text-xs font-medium text-slate-200 truncate">{item.name}</div>
                <div className="text-sm font-bold font-mono tabular-nums text-white">
                  {item.cap !== null ? `${item.used} / ${item.cap}` : `${item.used}`}
                </div>
                <div className="text-[11px] text-slate-400 flex items-center gap-1.5">
                  <span className={item.configured ? 'text-emerald-400' : 'text-amber-400'}>
                    {item.configured ? 'Ready' : 'Key Missing'}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>{item.window}</span>
                </div>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* 2. Top 5 Highest-EV Deals for 1-Click Share */}
      <div className="space-y-3 border-b border-slate-800 pb-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <h4 className="text-sm font-bold text-white">Top Deals Ranked by Modelled Illustrative EV</h4>
            <p className="text-xs text-slate-400">
              Tracked links resolve through /api/v1/public/deals/:id/redirect with #Ad disclosure and subid attribution. Real provider 7d EPC and measured orders shown separately from modelled projections.
            </p>
          </div>
          <span className="text-xs font-mono tabular-nums text-slate-400">
            Showing {data?.topDeals?.length ?? 0} top deals
          </span>
        </div>

        {loading && !data ? (
          <div className="py-4 text-xs text-slate-400">Loading ranked deals...</div>
        ) : (data?.topDeals?.length || 0) === 0 ? (
          <div className="py-4 text-xs text-slate-400">
            No active monetizable deals ranked yet. Run Trigger 1 Live Harvest Cycle above to ingest live Cuelinks and Amazon.in offers.
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left border-collapse text-xs">
              <thead>
                <tr className="border-b border-slate-800 text-slate-400 font-medium">
                  <th className="py-2 pr-4 font-medium">Deal &amp; Merchant</th>
                  <th className="py-2 px-3 text-right font-medium">Price</th>
                  <th className="py-2 px-3 text-right font-medium">Rate</th>
                  <th className="py-2 px-3 text-right font-medium">Provider 7d EPC</th>
                  <th className="py-2 px-3 text-right font-medium">Measured</th>
                  <th className="py-2 px-3 text-right font-medium">Modelled Illustrative EV / 100 Visits</th>
                  <th className="py-2 pl-3 text-right font-medium">Share Action</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-800/70">
                {data?.topDeals.map((deal) => {
                  const shareCopied = copiedKey === `share_${deal.id}`;
                  const linkCopied = copiedKey === `link_${deal.id}`;
                  return (
                    <tr key={deal.id} className="hover:bg-slate-800/30 transition-colors">
                      <td className="py-2.5 pr-4 max-w-md">
                        <div className="font-semibold text-slate-100 truncate" title={deal.title}>
                          {deal.title}
                        </div>
                        <div className="text-[11px] text-slate-400 mt-0.5 flex flex-wrap items-center gap-1.5">
                          <span>{deal.merchant}</span>
                          <span aria-hidden="true"> · </span>
                          <span className="font-mono">{deal.affiliateNetwork}</span>
                          <span aria-hidden="true"> · </span>
                          <span>{deal.category}</span>
                          {deal.youtubeReview?.videoUrl && (
                            <>
                              <span aria-hidden="true"> · </span>
                              <a
                                href={deal.youtubeReview.videoUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="text-cyan-400 hover:underline font-medium"
                              >
                                YouTube Review
                              </a>
                            </>
                          )}
                        </div>
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-white whitespace-nowrap">
                        <div>₹{Number(deal.currentPriceINR || 0).toLocaleString('en-IN')}</div>
                        {deal.verifiedDiscountPercent > 0 && (
                          <div className="text-[11px] text-emerald-400">-{deal.verifiedDiscountPercent}%</div>
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-200 whitespace-nowrap">
                        {deal.verifiedCommissionRatePercent !== null
                          ? `${Number(deal.verifiedCommissionRatePercent).toFixed(1)}%`
                          : deal.grossCommissionPerApprovedOrderINR !== null
                            ? `₹${Number(deal.grossCommissionPerApprovedOrderINR).toLocaleString('en-IN')}`
                            : '—'}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-300 whitespace-nowrap">
                        {deal.providerEpc7dINR !== null && deal.providerEpc7dINR !== undefined
                          ? `₹${Number(deal.providerEpc7dINR).toFixed(2)}`
                          : '—'}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-300 whitespace-nowrap">
                        <div>{(deal.measuredClicks || 0)}c / {(deal.measuredApprovedOrders || 0)}o</div>
                        {(deal.measuredCommissionINR || 0) > 0 && (
                          <div className="text-[10px] text-emerald-400">₹{Number(deal.measuredCommissionINR).toLocaleString('en-IN')}</div>
                        )}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums font-bold text-emerald-400 whitespace-nowrap">
                        <div>₹{Number(deal.modelledIllustrativeEvPer100VisitorsINR ?? deal.expectedProfitPer100VisitorsINR ?? 0).toLocaleString('en-IN')}</div>
                        <div className="text-[9px] uppercase tracking-wider text-slate-500 font-sans font-normal">Illustrative Only</div>
                      </td>
                      <td className="py-2.5 pl-3 text-right whitespace-nowrap">
                        <div className="inline-flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => handleCopy(`ig_${deal.id}`, buildInstagramCaption(deal))}
                            className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-amber-300 border border-slate-700 text-[11px] font-semibold inline-flex items-center gap-1"
                            title="Copy Instagram Caption + Comment-to-DM Hook"
                          >
                            {copiedKey === `ig_${deal.id}` ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                            <span>{copiedKey === `ig_${deal.id}` ? 'Copied IG' : 'IG Caption'}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => handleCopy(`share_${deal.id}`, deal.shareText)}
                            className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-700 text-[11px] font-semibold inline-flex items-center gap-1"
                          >
                            {shareCopied ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                            <span>{shareCopied ? 'Copied Post' : 'Copy Post'}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => handleCopy(`link_${deal.id}`, deal.trackedShareUrl)}
                            className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-300 border border-slate-700 text-[11px] font-medium inline-flex items-center gap-1"
                          >
                            {linkCopied ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                            <span>{linkCopied ? 'Copied' : 'URL'}</span>
                          </button>
                          <a
                            href={deal.trackedShareUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="p-1 rounded text-cyan-400 hover:text-cyan-300"
                            title="Open tracked affiliate redirect"
                          >
                            <ExternalLink className="w-3.5 h-3.5" />
                          </a>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* 2b. @bestdeals0162 Instagram Business Distribution & Comment-to-DM Engine */}
      {(() => {
        const ig = data?.instagramIntegration;
        const igStatusLabel = ig?.status === 'READY_LIVE_TOKEN'
          ? 'Live Token Active'
          : ig?.status === 'READY_OAUTH_CONNECT_URL'
            ? 'OAuth App Ready — Connect Account'
            : 'Awaiting Meta App Credentials';
        return (
          <div className="border-b border-slate-800 pb-5 space-y-3">
            <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
              <div>
                <h4 className="text-sm font-bold text-white">
                  Instagram Business Distribution ({ig?.handle || '@bestdeals0162'})
                </h4>
                <div className="text-xs text-slate-400 mt-0.5 flex flex-wrap items-center gap-2 font-mono tabular-nums">
                  <span className={ig?.hasLiveToken ? 'text-emerald-400' : ig?.appConfigured ? 'text-cyan-300' : 'text-amber-300'}>
                    {igStatusLabel}
                  </span>
                  <span aria-hidden="true">·</span>
                  <span>Auto-DMs sent: {ig?.repliesSentCount ?? 0}</span>
                  {ig?.tokenAgeDays !== null && ig?.tokenAgeDays !== undefined && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>Token age: {ig.tokenAgeDays}d / 60d</span>
                    </>
                  )}
                  {ig?.lastPublishedMediaId && (
                    <>
                      <span aria-hidden="true">·</span>
                      <span>Last Media: {ig.lastPublishedMediaId}</span>
                    </>
                  )}
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {ig && !ig.hasLiveToken && ig.appConfigured && !igAuthUrl && (
                  <button
                    type="button"
                    onClick={handleConnectInstagramOAuth}
                    className="px-3 py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-semibold inline-flex items-center gap-1.5"
                  >
                    <span>Generate {ig.handle} OAuth Link</span>
                  </button>
                )}
                {igAuthUrl && (
                  <button
                    type="button"
                    onClick={() => {
                      const popup = window.open(
                        igAuthUrl,
                        'instagram_oauth_popup',
                        'width=600,height=720'
                      );
                      oauthPopupRef.current = popup;
                    }}
                    className="px-3 py-1.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-semibold inline-flex items-center gap-1.5"
                  >
                    <span>Open Meta Authorization</span>
                    <ExternalLink className="w-3 h-3" />
                  </button>
                )}
                <button
                  type="button"
                  onClick={() => handlePublishTopDealToIg()}
                  disabled={igPublishing || (data?.topDeals?.length || 0) === 0}
                  className="px-3 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:bg-slate-800 disabled:text-slate-500 text-white text-xs font-semibold inline-flex items-center gap-1.5"
                >
                  <Play className="w-3 h-3" />
                  <span>{igPublishing ? 'Publishing...' : `Publish Top Deal to ${ig?.handle || '@bestdeals0162'}`}</span>
                </button>
                <button
                  type="button"
                  onClick={handlePollIgEngagement}
                  disabled={igPolling}
                  className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 text-xs font-medium inline-flex items-center gap-1.5 disabled:opacity-50"
                >
                  <RefreshCw className={`w-3 h-3 ${igPolling ? 'animate-spin' : ''}`} />
                  <span>{igPolling ? 'Syncing...' : 'Sync Comments & DMs'}</span>
                </button>
                <a
                  href="/ig"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-cyan-300 border border-slate-700 text-xs font-medium inline-flex items-center gap-1"
                >
                  <span>/ig Bio Storefront</span>
                  <ExternalLink className="w-3 h-3" />
                </a>
              </div>
            </div>

            {igError && (
              <div className="py-2 px-3 rounded-lg bg-rose-950/30 border border-rose-500/30 text-xs text-rose-200">
                {igError}
              </div>
            )}
            {igMessage && (
              <div className="py-2 px-3 rounded-lg bg-emerald-950/20 border border-emerald-500/30 text-xs text-emerald-200">
                {igMessage}
              </div>
            )}
          </div>
        );
      })()}

      {/* 2c. Zero-Cost Buyer-Intent Distribution Kit */}
      <div className="rounded-xl border border-slate-700/80 bg-slate-900/60 p-4 space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
          <div>
            <div className="flex items-center gap-2">
              <Share2 className="w-4 h-4 text-cyan-400" />
              <h3 className="text-sm font-bold text-white">
                Zero-Cost Buyer-Intent Distribution Kit
              </h3>
              <span className="text-xs px-2 py-0.5 rounded-full bg-cyan-950/40 text-cyan-300 border border-cyan-800 font-semibold">
                Organic Traffic Accelerator
              </span>
            </div>
            <p className="text-xs text-slate-400 mt-1">
              Copy-paste value-first buyer-help snippets with mandatory #Ad disclosures and verified real prices (₹299–₹1,499).
            </p>
          </div>
          <button
            type="button"
            onClick={loadDistributionKit}
            disabled={distKitLoading}
            className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition-colors flex items-center gap-1.5"
          >
            <RefreshCw className={`w-3 h-3 ${distKitLoading ? 'animate-spin' : ''}`} />
            <span>Refresh Kit</span>
          </button>
        </div>

        {distKitError && (
          <div className="py-2.5 px-3.5 rounded-lg bg-rose-950/40 border border-rose-500/40 text-xs text-rose-200 flex items-center justify-between gap-2">
            <span>{distKitError}</span>
            <button
              type="button"
              onClick={loadDistributionKit}
              className="px-2.5 py-1 text-[11px] font-semibold rounded bg-rose-900/60 hover:bg-rose-800 text-white border border-rose-700 transition-colors"
            >
              Retry
            </button>
          </div>
        )}

        {distKitLoading && !distKit && (
          <div className="py-8 text-center text-xs text-slate-400 space-y-2">
            <RefreshCw className="w-5 h-5 mx-auto animate-spin text-cyan-400" />
            <p>Loading buyer-intent distribution kit and verified impulse deals...</p>
          </div>
        )}

        {!distKitLoading && !distKit && !distKitError && (
          <div className="py-6 text-center text-xs text-slate-400 space-y-2">
            <p>No distribution kit loaded yet.</p>
            <button
              type="button"
              onClick={loadDistributionKit}
              className="px-3 py-1.5 text-xs font-semibold rounded-lg bg-cyan-900/40 hover:bg-cyan-800/60 text-cyan-200 border border-cyan-700 transition-colors"
            >
              Load Distribution Kit
            </button>
          </div>
        )}

        {/* Top 5 Live Verified Impulse Deals Snippets */}
        {distKit && (
          <div className="space-y-3">
            <div className="flex items-center justify-between">
              <h4 className="text-xs font-bold uppercase tracking-wider text-slate-300">
                Top Verified Impulse Deals (₹299–₹1,499) &amp; Grounded Snippets
              </h4>
              <span className="text-xs font-mono text-slate-400">
                {distKit.topImpulseDeals?.length ?? 0} active
              </span>
            </div>

            {(!distKit.topImpulseDeals || distKit.topImpulseDeals.length === 0) ? (
              <div className="py-3 px-3 rounded border border-amber-900/60 bg-amber-950/20 text-xs text-amber-300">
                <p className="font-semibold">
                  {distKit.diagnostic === 'NO_QUALIFIED_IMPULSE_DEALS'
                    ? 'No verified impulse deals (₹299–₹1,499) qualified yet'
                    : 'No impulse deals available yet'}
                </p>
                <p className="text-[11px] text-slate-400 mt-1">
                  Requires ₹299–₹1,499 price, verified stock, active tracked affiliate link, and confirmed commission payout. Run a live harvest cycle to sync and hydrate catalog.
                </p>
              </div>
            ) : (
              <div className="space-y-3">
                {distKit.topImpulseDeals.map((deal) => (
                  <div key={deal.dealId} className="rounded-lg border border-slate-800 bg-slate-950/60 p-3 space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="flex items-center gap-2">
                          <span className="text-xs font-bold text-white truncate max-w-md">{deal.title}</span>
                          <span className="text-[11px] font-semibold text-emerald-400">₹{deal.priceINR}</span>
                          {deal.referencePriceINR > deal.priceINR && (
                            <span className="text-[10px] text-slate-500 line-through">MRP ₹{deal.referencePriceINR}</span>
                          )}
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-emerald-950/60 text-emerald-300 border border-emerald-800">
                            {deal.verifiedDiscountPercent}% OFF
                          </span>
                        </div>
                        <div className="text-[11px] text-slate-400 mt-0.5">
                          <span>{deal.merchant}</span> &bull; <span>{deal.category}</span> &bull; Target: <span className="font-mono text-cyan-300">{deal.targetSubreddit}</span>
                        </div>
                      </div>
                      {deal.youtubeReview && (
                        <div className="text-[11px] text-slate-400 flex items-center gap-1.5">
                          <span className="text-red-400 font-bold">▶</span>
                          <span className="truncate max-w-[200px]" title={deal.youtubeReview.title}>
                            {deal.youtubeReview.title}
                          </span>
                        </div>
                      )}
                    </div>

                    {/* 3 Copy Action Buttons */}
                    <div className="flex flex-wrap gap-2 pt-1 border-t border-slate-800/60">
                      <button
                        type="button"
                        onClick={() => handleCopy(`yt_${deal.dealId}`, deal.snippets.youtubeCommentReply)}
                        className="px-2.5 py-1 text-[11px] font-semibold rounded bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition-colors flex items-center gap-1.5"
                      >
                        {copiedKey === `yt_${deal.dealId}` ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3 text-red-400" />}
                        <span>Copy YouTube Reply</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleCopy(`rd_${deal.dealId}`, deal.snippets.redditReply)}
                        className="px-2.5 py-1 text-[11px] font-semibold rounded bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition-colors flex items-center gap-1.5"
                      >
                        {copiedKey === `rd_${deal.dealId}` ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3 text-orange-400" />}
                        <span>Copy Reddit Reply ({deal.targetSubreddit})</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleCopy(`ig_${deal.dealId}`, deal.snippets.igTelegramCaption)}
                        className="px-2.5 py-1 text-[11px] font-semibold rounded bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 transition-colors flex items-center gap-1.5"
                      >
                        {copiedKey === `ig_${deal.dealId}` ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3 text-pink-400" />}
                        <span>Copy IG/Telegram Caption</span>
                      </button>
                      <a
                        href={deal.dealDetailUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="px-2 py-1 text-[11px] font-semibold rounded bg-slate-800/40 hover:bg-slate-800 text-slate-400 hover:text-slate-200 transition-colors flex items-center gap-1 ml-auto"
                      >
                        <ExternalLink className="w-3 h-3" />
                        <span>View Deal</span>
                      </a>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {/* Search Engine Free Indexing Checklist */}
        {distKit && (
          <div className="rounded-lg border border-slate-800 bg-slate-950/40 p-3 space-y-2">
            <div className="flex items-center justify-between">
              <div className="flex items-center gap-2">
                <Globe className="w-4 h-4 text-emerald-400" />
                <h4 className="text-xs font-bold uppercase tracking-wider text-slate-300">
                  Free Search Engine Indexing Checklist
                </h4>
              </div>
              <div className="flex items-center gap-2">
                <span className="text-[10px] px-2 py-0.5 rounded-full font-mono bg-slate-800 text-slate-300 border border-slate-700">
                  {distKit.searchEngineChecklist.searchEngineIndexing || 'EXTERNAL_CONSOLE_CHECK_REQUIRED'}
                </span>
                <span className={`text-[11px] px-2 py-0.5 rounded-full font-semibold font-mono ${
                  distKit.searchEngineChecklist.indexNowStatus === 'SUBMITTED'
                    ? 'bg-emerald-950/50 text-emerald-400 border border-emerald-800'
                    : distKit.searchEngineChecklist.indexNowStatus === 'CONFIGURED_READY'
                    ? 'bg-cyan-950/50 text-cyan-300 border border-cyan-800'
                    : 'bg-slate-900 text-slate-400 border border-slate-700'
                }`}>
                  IndexNow: {distKit.searchEngineChecklist.indexNowStatus}
                </span>
              </div>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-2 gap-3 text-xs text-slate-400 pt-1">
              <div className="rounded bg-slate-900/60 p-2 border border-slate-800 space-y-1">
                <div className="flex items-center justify-between">
                  <div className="flex items-center gap-1.5">
                    <span className="font-semibold text-slate-200">Sitemap URL:</span>
                    <span className="text-[10px] px-1.5 py-0.2 rounded bg-cyan-950/60 text-cyan-300 border border-cyan-800 font-mono">
                      {distKit.searchEngineChecklist.sitemapStatus || 'GENERATED_DYNAMIC'} ({distKit.searchEngineChecklist.sitemapUrlCount ?? 0} URLs)
                    </span>
                  </div>
                  <button
                    type="button"
                    onClick={() => handleCopy('sitemap', distKit.searchEngineChecklist.sitemapUrl)}
                    className="text-[11px] text-cyan-400 hover:underline flex items-center gap-1"
                  >
                    {copiedKey === 'sitemap' ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                    <span>Copy</span>
                  </button>
                </div>
                <div className="font-mono text-[11px] text-slate-300 truncate">
                  {distKit.searchEngineChecklist.sitemapUrl}
                </div>
                <p className="text-[11px] text-slate-500 pt-1">
                  {distKit.searchEngineChecklist.googleSearchConsoleInstructions}
                </p>
              </div>

              <div className="rounded bg-slate-900/60 p-2 border border-slate-800 space-y-1">
                <div className="flex items-center justify-between">
                  <span className="font-semibold text-slate-200">IndexNow Live Key:</span>
                  <span className="text-[10px] text-emerald-400 font-mono">Auto-pings Bing &amp; Yandex</span>
                </div>
                <div className="font-mono text-[11px] text-slate-300 truncate">
                  {distKit.searchEngineChecklist.indexNowKeyUrl || 'Not configured (Set INDEXNOW_KEY env)'}
                </div>
                <p className="text-[11px] text-slate-500 pt-1">
                  {distKit.searchEngineChecklist.bingWebmasterInstructions}
                </p>
              </div>
            </div>
          </div>
        )}
      </div>

      {/* 3. Ready ₹499 SiteFix Audits & Pending Brevo Outreach */}
      <div className="grid grid-cols-1 lg:grid-cols-2 gap-6">
        {/* Ready-to-Send ₹499 SiteFix Audits */}
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <h4 className="text-sm font-bold text-white">Ready ₹499 SiteFix Audits</h4>
            <span className="text-xs font-mono tabular-nums text-slate-400">
              {data?.readyAudits?.length ?? 0} completed
            </span>
          </div>

          {(data?.readyAudits?.length || 0) === 0 ? (
            <p className="text-xs text-slate-400 py-2">
              No completed site audits found yet. Run a technical audit from Site Audit to generate a ₹499 preview &amp; checkout link.
            </p>
          ) : (
            <div className="divide-y divide-slate-800 border-t border-slate-800">
              {data?.readyAudits.slice(0, 5).map((audit) => {
                const previewCopied = copiedKey === `preview_${audit.domain}`;
                const checkoutCopied = copiedKey === `checkout_${audit.domain}`;
                return (
                  <div key={audit.domain} className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs">
                    <div className="min-w-0">
                      <div className="font-semibold text-slate-100 truncate">
                        {audit.businessName} ({audit.domain})
                      </div>
                      <div className="text-[11px] text-slate-400 mt-0.5 font-mono tabular-nums">
                        <span className="text-emerald-400 font-semibold">Trigger Score {audit.prospectTriggerScore ?? 0}</span>
                        <span aria-hidden="true"> · </span>
                        <span>{audit.defectCount} issues found</span>
                        {audit.performanceScore !== null && (
                          <>
                            <span aria-hidden="true"> · </span>
                            <span>Perf {audit.performanceScore}</span>
                          </>
                        )}
                        {audit.seoScore !== null && (
                          <>
                            <span aria-hidden="true"> · </span>
                            <span>SEO {audit.seoScore}</span>
                          </>
                        )}
                        {audit.matchedContactEmail && (
                          <>
                            <span aria-hidden="true"> · </span>
                            <span className="text-cyan-400">{audit.matchedContactEmail}</span>
                          </>
                        )}
                      </div>
                      {Array.isArray(audit.triggerTags) && audit.triggerTags.length > 0 && (
                        <div className="text-[10px] font-mono text-slate-400 mt-0.5 truncate">
                          Signals: {audit.triggerTags.join(' · ')}
                        </div>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-1.5 shrink-0">
                      <button
                        type="button"
                        onClick={() => handleCopy(`preview_${audit.domain}`, audit.previewUrl)}
                        className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 text-[11px] font-medium inline-flex items-center gap-1"
                      >
                        {previewCopied ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                        <span>{previewCopied ? 'Copied' : 'Preview'}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => handleCopy(`checkout_${audit.domain}`, audit.checkoutUrl)}
                        className="px-2.5 py-1 rounded bg-slate-800 hover:bg-slate-700 text-emerald-300 border border-slate-700 text-[11px] font-medium inline-flex items-center gap-1"
                      >
                        {checkoutCopied ? <Check className="w-3 h-3 text-emerald-400" /> : <Copy className="w-3 h-3" />}
                        <span>{checkoutCopied ? 'Copied' : '₹499 Link'}</span>
                      </button>
                      {audit.mailtoUrl && (
                        <a
                          href={audit.mailtoUrl}
                          className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-cyan-300 border border-slate-700 text-[11px] font-medium"
                        >
                          Email
                        </a>
                      )}
                      {audit.whatsappShareUrl && (
                        <a
                          href={audit.whatsappShareUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-emerald-300 border border-slate-700 text-[11px] font-medium"
                        >
                          WhatsApp
                        </a>
                      )}
                      <a
                        href={audit.previewUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="p-1 text-cyan-400 hover:text-cyan-300"
                        title="Open HMAC-signed audit preview"
                      >
                        <ExternalLink className="w-3.5 h-3.5" />
                      </a>
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>

        {/* Active Multi-Sector Hubs & Zero-Outreach Policy */}
        <div className="space-y-3">
          <div className="flex items-center justify-between">
            <h4 className="text-sm font-bold text-white">Active Multi-Sector Hubs &amp; Inbound Tools</h4>
            <span className="text-xs font-mono text-emerald-400">Zero Cold Outreach</span>
          </div>
          <p className="text-xs text-slate-400">
            Outbound cold email dispatch is permanently retired from the Owner Console. All traffic is acquired organically via indexed sector hubs, interactive calculators, and opt-in price-drop alerts.
          </p>
          <div className="grid grid-cols-2 gap-2 text-xs pt-1">
            {[
              { href: '/deals/sector/entertainment-cards', label: 'Cards & Dining Estimator' },
              { href: '/deals/sector/travel', label: 'Travel & Flights Estimator' },
              { href: '/deals/sector/electronics', label: 'Electronics & Appliances' },
              { href: '/deals/sector/home-furniture', label: 'Home & Furniture' },
              { href: '/deals/sector/gifting', label: 'Gifting & Celebrations' },
              { href: '/deals/sector/fashion', label: 'Fashion & Footwear' },
              { href: '/deals/sector/saas-tools', label: 'Creator SaaS & Hosting' },
              { href: '/tools/financial-radar', label: 'India Financial Radar' }
            ].map((link) => (
              <a
                key={link.href}
                href={link.href}
                target="_blank"
                rel="noopener noreferrer"
                className="px-3 py-2 rounded-lg bg-slate-950/70 hover:bg-slate-800 border border-slate-800 text-cyan-300 font-medium flex items-center justify-between gap-1.5"
              >
                <span className="truncate">{link.label}</span>
                <ExternalLink className="w-3 h-3 shrink-0" />
              </a>
            ))}
          </div>
        </div>
      </div>

      {/* 3b. System Doctor & Funnel Leak Debugger */}
      {(() => {
        const activeReport = doctorReport || data?.systemDoctor?.lastReport;
        const diagnosis: FunnelLeakDiagnosis | undefined = activeReport?.funnelDiagnosis || data?.systemDoctor?.funnelDiagnosis;
        const m = diagnosis?.funnelMatrix;
        return (
          <div className="border-t border-slate-800 pt-5 space-y-3">
            <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
              <div>
                <h4 className="text-sm font-bold text-white">System Doctor &amp; Funnel Leak Debugger</h4>
                <p className="text-xs text-slate-400">
                  Auto-repairs swapped Deal/MRP prices, reroutes unconfigured outreach channels to Brevo Email, disqualifies non-SMB portals, and diagnoses revenue funnel drop-offs.
                </p>
              </div>
              <button
                type="button"
                onClick={handleRunSystemDoctorHeal}
                disabled={healingDoctor}
                className="px-3.5 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-emerald-300 border border-slate-700 text-xs font-semibold inline-flex items-center gap-1.5 shrink-0 disabled:opacity-50"
              >
                <RefreshCw className={`w-3.5 h-3.5 ${healingDoctor ? 'animate-spin' : ''}`} />
                <span>{healingDoctor ? 'Healing & Diagnosing...' : 'Run Self-Heal & Repair Now'}</span>
              </button>
            </div>

            {doctorError && (
              <div className="py-2 px-3 rounded-lg bg-rose-950/30 border border-rose-500/30 text-xs text-rose-200">
                {doctorError}
              </div>
            )}

            {m && (
              <div className="grid grid-cols-2 sm:grid-cols-4 lg:grid-cols-7 divide-y sm:divide-y-0 sm:divide-x divide-slate-800 bg-slate-950/60 border border-slate-800 rounded-lg p-3 text-xs">
                <div className="py-1.5 sm:py-0 sm:px-3 first:sm:pl-0">
                  <div className="text-slate-400 text-[11px]">Active Deals</div>
                  <div className="font-mono tabular-nums font-bold text-white text-sm">{m.catalogActiveDeals}</div>
                </div>
                <div className="py-1.5 sm:py-0 sm:px-3">
                  <div className="text-slate-400 text-[11px]">/vs/ Pairs</div>
                  <div className="font-mono tabular-nums font-bold text-cyan-300 text-sm">{m.comparisonPages}</div>
                </div>
                <div className="py-1.5 sm:py-0 sm:px-3">
                  <div className="text-slate-400 text-[11px]">Views &amp; Signals</div>
                  <div className="font-mono tabular-nums font-bold text-white text-sm">{m.viewsAndSignals}</div>
                </div>
                <div className="py-1.5 sm:py-0 sm:px-3">
                  <div className="text-slate-400 text-[11px]">Redirect Clicks</div>
                  <div className="font-mono tabular-nums font-bold text-white text-sm">{m.redirectClicks}</div>
                </div>
                <div className="py-1.5 sm:py-0 sm:px-3">
                  <div className="text-slate-400 text-[11px]">Desk Inquiries</div>
                  <div className="font-mono tabular-nums font-bold text-white text-sm">{m.customerDeskInquiries}</div>
                </div>
                <div className="py-1.5 sm:py-0 sm:px-3">
                  <div className="text-slate-400 text-[11px]">Checkouts</div>
                  <div className="font-mono tabular-nums font-bold text-white text-sm">{m.checkoutOrders}</div>
                </div>
                <div className="py-1.5 sm:py-0 sm:px-3 last:sm:pr-0">
                  <div className="text-slate-400 text-[11px]">Verified Cash</div>
                  <div className="font-mono tabular-nums font-bold text-emerald-400 text-sm">₹{Number(m.verifiedCashINR || 0).toFixed(2)}</div>
                </div>
              </div>
            )}

            {diagnosis && (
              <div className="p-3.5 rounded-lg bg-slate-950/60 border border-slate-800 text-xs space-y-1.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <span className="text-slate-400">Bottleneck:</span>{' '}
                    <span className="font-mono font-semibold text-amber-300">{diagnosis.bottleneckStage}</span>
                  </div>
                  <div className="font-mono tabular-nums text-[11px] text-slate-400">
                    {activeReport
                      ? `Repaired ${activeReport.priceRepair?.repairedCount ?? 0} prices · Rerouted ${activeReport.outreachRepair?.reroutedToEmailCount ?? 0} drafts · Disqualified ${activeReport.outreachRepair?.disqualifiedEnterpriseCount ?? 0} enterprise · ${activeReport.openAnomaliesCount ?? 0} open`
                      : `Source: ${diagnosis.diagnosisSource}`}
                  </div>
                </div>
                <div className="text-slate-200">
                  <span className="text-slate-400">Next Action:</span> {diagnosis.recommendedAction}
                </div>
                <div className="text-slate-400">
                  <span>Auto-Applied:</span> {diagnosis.autoAppliedFix}
                </div>
              </div>
            )}
          </div>
        );
      })()}

      {/* 4. Release Readiness & GitHub PR Sync Bridge (feature branch -> PR to main) */}
      {(() => {
        const allManifestRows = manifest
          ? [
              ...manifest.modifiedFiles.map((f) => ({ ...f, kind: 'modified' as const })),
              ...manifest.addedFiles.map((f) => ({ ...f, kind: 'added' as const }))
            ]
          : [];
        const q = manifestQuery.trim().toLowerCase();
        const visibleRows = allManifestRows.filter((row) => {
          if (manifestFilter !== 'all' && row.kind !== manifestFilter) return false;
          if (q && !row.path.toLowerCase().includes(q)) return false;
          return true;
        });
        const localGitFallback = `git checkout -b ${branchValidation.ok ? branchValidation.branch : 'feat/release-sync'}\ngit add .\ngit commit -m "${(commitMessage.trim() || 'chore: sync release').replace(/"/g, "'")}"\ngit push -u origin ${branchValidation.ok ? branchValidation.branch : 'feat/release-sync'}`;
        const pushDisabled =
          pushingDeploy ||
          !branchValidation.ok ||
          (!manifest?.tokenConfigured && !githubTokenInput.trim()) ||
          selectedDeployPaths.length > MAX_FILES_PER_GITHUB_COMMIT ||
          Boolean(manifest?.truncated && selectedDeployPaths.length === 0) ||
          Boolean(manifest && manifest.changedCount > 0 && selectedDeployPaths.length === 0);

        return (
          <div id="github-deploy-bridge" className="border-t border-slate-800 pt-5 space-y-4 scroll-mt-6">
            <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3">
              <div className="space-y-1">
                <h4 className="text-sm font-semibold text-white flex items-center gap-2">
                  <GitBranch className="w-4 h-4 text-cyan-400 shrink-0" />
                  <span>Release Readiness &amp; GitHub PR Sync Bridge</span>
                </h4>
                <p className="text-xs text-slate-400">
                  Compare local workspace files against <span className="font-mono text-slate-300">harshavardhankotu/ai-marketing-organization</span> (main), pick a safe batch, and open a Pull Request. Direct pushes to main/master are blocked.
                </p>
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => void handleCopyDeployHelper('git', localGitFallback)}
                  className="px-3 py-2 rounded-lg border border-slate-800 hover:border-slate-700 text-slate-300 hover:text-white text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap min-h-[44px] sm:min-h-[36px]"
                >
                  {deployCopyState === 'git' ? <Check className="w-3.5 h-3.5 text-emerald-400" /> : <Copy className="w-3.5 h-3.5" />}
                  <span>{deployCopyState === 'git' ? 'Copied Git' : 'Copy Git Commands'}</span>
                </button>
                <button
                  type="button"
                  onClick={handleLoadManifest}
                  disabled={manifestLoading || pushingDeploy}
                  className="px-3.5 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-100 border border-slate-700 text-xs font-medium inline-flex items-center gap-1.5 whitespace-nowrap shrink-0 disabled:opacity-50 min-h-[44px] sm:min-h-[36px]"
                >
                  <RefreshCw className={`w-3.5 h-3.5 ${manifestLoading ? 'animate-spin' : ''}`} />
                  <span>{manifestLoading ? 'Checking Tree...' : 'Check Changed Files'}</span>
                </button>
              </div>
            </div>

            {/* Pre-flight release readiness summary */}
            <div className="grid grid-cols-2 lg:grid-cols-4 gap-3 text-xs border-y border-slate-800 py-3">
              <div className="space-y-0.5 min-w-0">
                <div className="text-slate-500">Branch Check</div>
                <div className={`font-medium truncate ${branchValidation.ok ? 'text-emerald-300' : 'text-amber-300'}`}>
                  {branchValidation.ok ? `Ready · ${branchValidation.branch}` : 'Blocked · Fix branch'}
                </div>
              </div>
              <div className="space-y-0.5">
                <div className="text-slate-500">Workspace Diff</div>
                <div className="font-mono tabular-nums text-slate-200">
                  {manifestLoading
                    ? 'Scanning...'
                    : !manifest
                      ? 'Not checked'
                      : manifest.changedCount === 0
                        ? 'Up to date'
                        : `${manifest.changedCount} changed (${selectedDeployPaths.length} selected)`}
                </div>
              </div>
              <div className="space-y-0.5">
                <div className="text-slate-500">Token Mode</div>
                <div className={`text-slate-200 ${manifest?.tokenConfigured && manifest?.tokenFormatValid === false ? 'text-amber-300' : ''}`}>
                  {manifest?.tokenConfigured
                    ? `Server env${manifest.tokenSource && manifest.tokenSource.startsWith('env:') ? ` (${manifest.tokenSource.slice(4)})` : ''}${manifest.tokenFormatValid === false ? ' · Check format' : ''}`
                    : githubTokenInput.trim()
                      ? 'One-time PAT ready'
                      : 'Set GITHUB_TOKEN in Secrets'}
                </div>
              </div>
              <div className="space-y-0.5">
                <div className="text-slate-500">Safety Gate</div>
                <div className="text-slate-200 tabular-nums">PR only · Max {MAX_FILES_PER_GITHUB_COMMIT}/commit</div>
              </div>
            </div>

            {!branchValidation.ok && (
              <div className="py-2.5 px-3 rounded-lg bg-amber-950/30 border border-amber-500/30 text-xs text-amber-200 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 text-amber-400 shrink-0" />
                  <span>{branchValidation.message}</span>
                </div>
                <button
                  type="button"
                  onClick={() => setTargetBranch('feat/stage-k-safe-profit-engine')}
                  className="text-amber-100 underline underline-offset-4 font-medium whitespace-nowrap"
                >
                  Use valid branch
                </button>
              </div>
            )}

            {manifest?.truncated && (
              <div className="py-2.5 px-3 rounded-lg bg-amber-950/30 border border-amber-500/30 text-xs text-amber-200 flex items-center gap-2">
                <AlertCircle className="w-4 h-4 text-amber-400 shrink-0" />
                <span>GitHub truncated the remote tree response. Select only the specific files you want to push in this commit.</span>
              </div>
            )}

            {selectedDeployPaths.length > MAX_FILES_PER_GITHUB_COMMIT && (
              <div className="py-2.5 px-3 rounded-lg bg-amber-950/30 border border-amber-500/30 text-xs text-amber-200 flex flex-wrap items-center justify-between gap-2">
                <span>{selectedDeployPaths.length} files selected exceeds the {MAX_FILES_PER_GITHUB_COMMIT}-file single-commit safety limit.</span>
                <button
                  type="button"
                  onClick={() => setSelectedDeployPaths((prev) => prev.slice(0, 50))}
                  className="text-amber-100 underline underline-offset-4 font-medium whitespace-nowrap"
                >
                  Keep first 50
                </button>
              </div>
            )}

            {deployError && (
              <div className="py-3 px-3.5 rounded-lg bg-rose-950/30 border border-rose-500/30 text-xs text-rose-200 flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div className="flex items-start gap-2">
                  <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
                  <span>{deployError}</span>
                </div>
                <button
                  type="button"
                  onClick={handleLoadManifest}
                  disabled={manifestLoading}
                  className="text-rose-100 underline underline-offset-4 font-medium whitespace-nowrap self-start sm:self-auto"
                >
                  Retry check
                </button>
              </div>
            )}

            {deploySuccess && (
              <div className="py-3 px-3.5 rounded-lg bg-emerald-950/20 border border-emerald-500/30 text-xs text-emerald-200 flex flex-wrap items-center justify-between gap-2">
                <span>
                  {deploySuccess.noChanges
                    ? 'Remote main branch is already up to date.'
                    : `Committed ${deploySuccess.filesPushedCount} file(s) to ${deploySuccess.branch || targetBranch} (${deploySuccess.commitSha.slice(0, 7)}).`}
                </span>
                <div className="flex flex-wrap items-center gap-3">
                  {deploySuccess.prUrl && (
                    <>
                      <a
                        href={deploySuccess.prUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="text-emerald-300 hover:text-emerald-200 underline underline-offset-4 font-semibold inline-flex items-center gap-1 whitespace-nowrap"
                      >
                        <span>View PR{deploySuccess.prNumber ? ` #${deploySuccess.prNumber}` : ''}</span>
                        <ExternalLink className="w-3 h-3" />
                      </a>
                      <button
                        type="button"
                        onClick={() => void handleCopyDeployHelper('pr', deploySuccess.prUrl!)}
                        className="text-emerald-200 hover:text-white inline-flex items-center gap-1 whitespace-nowrap"
                      >
                        {deployCopyState === 'pr' ? <Check className="w-3 h-3" /> : <Copy className="w-3 h-3" />}
                        <span>{deployCopyState === 'pr' ? 'Copied' : 'Copy PR URL'}</span>
                      </button>
                    </>
                  )}
                  <a
                    href={deploySuccess.commitUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-cyan-300 hover:text-cyan-200 underline underline-offset-4 inline-flex items-center gap-1 whitespace-nowrap"
                  >
                    <span>View Commit</span>
                    <ExternalLink className="w-3 h-3" />
                  </a>
                </div>
                {deploySuccess.prWarning && (
                  <div className="w-full pt-2 mt-1 border-t border-emerald-500/20 text-[11px] text-amber-200">
                    {deploySuccess.prWarning}
                  </div>
                )}
              </div>
            )}

            {/* Manifest loading skeleton */}
            {manifestLoading && !manifest && (
              <div className="space-y-2 py-2" aria-label="Loading changed files manifest">
                {[0, 1, 2].map((i) => (
                  <div key={i} className="h-8 rounded-md bg-slate-800/60 animate-pulse" />
                ))}
              </div>
            )}

            {/* Interactive manifest with search, filter tabs & batch checkboxes */}
            {manifest && (
              <div className="text-xs space-y-3 bg-slate-950/60 border border-slate-800 rounded-lg p-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2 text-slate-300 font-mono tabular-nums">
                  <span>{manifest.repo} ({manifest.branch})</span>
                  <span>
                    {manifest.totalScanned} scanned · {manifest.modifiedFiles.length} modified · {manifest.addedFiles.length} added
                  </span>
                </div>

                {manifest.changedCount === 0 ? (
                  <div className="py-4 text-center text-slate-400">
                    Workspace source files match <span className="font-mono text-slate-300">{manifest.branch}</span>. No commit needed right now.
                  </div>
                ) : (
                  <>
                    <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                      <div className="flex items-center gap-1 p-1 bg-slate-900 rounded-lg border border-slate-800 w-fit">
                        {(['all', 'modified', 'added'] as const).map((tab) => (
                          <button
                            key={tab}
                            type="button"
                            onClick={() => setManifestFilter(tab)}
                            className={`px-2.5 py-1 text-[11px] font-medium rounded-md whitespace-nowrap transition-colors ${
                              manifestFilter === tab
                                ? 'bg-slate-800 text-white'
                                : 'text-slate-400 hover:text-slate-200'
                            }`}
                          >
                            {tab === 'all'
                              ? `All (${allManifestRows.length})`
                              : tab === 'modified'
                                ? `Modified (${manifest.modifiedFiles.length})`
                                : `Added (${manifest.addedFiles.length})`}
                          </button>
                        ))}
                      </div>
                      <input
                        type="search"
                        value={manifestQuery}
                        onChange={(e) => setManifestQuery(e.target.value)}
                        placeholder="Filter paths..."
                        aria-label="Filter changed file paths"
                        className="sm:w-56 px-2.5 py-1.5 rounded-md bg-slate-900 border border-slate-800 text-xs text-slate-200 placeholder-slate-500 focus:outline-none focus:border-cyan-500"
                      />
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-400">
                      <span className="font-mono tabular-nums">{selectedDeployPaths.length} selected for this commit</span>
                      <div className="flex items-center gap-3">
                        <button
                          type="button"
                          onClick={() => {
                            const ids = new Set(selectedDeployPaths);
                            for (const r of visibleRows) ids.add(r.path);
                            setSelectedDeployPaths(Array.from(ids));
                          }}
                          className="text-cyan-300 hover:text-cyan-200 underline underline-offset-4"
                        >
                          Select visible
                        </button>
                        <button
                          type="button"
                          onClick={() => setSelectedDeployPaths(allManifestRows.slice(0, 50).map((r) => r.path))}
                          className="text-slate-300 hover:text-white underline underline-offset-4"
                        >
                          First 50
                        </button>
                        <button
                          type="button"
                          onClick={() => setSelectedDeployPaths([])}
                          className="text-slate-400 hover:text-slate-200 underline underline-offset-4"
                        >
                          Clear
                        </button>
                      </div>
                    </div>

                    <div className="max-h-48 overflow-y-auto divide-y divide-slate-800/80 border-t border-slate-800">
                      {visibleRows.length === 0 ? (
                        <div className="py-4 text-center text-slate-500">No changed files match "{manifestQuery}".</div>
                      ) : (
                        visibleRows.map((row) => {
                          const checked = selectedDeployPaths.includes(row.path);
                          return (
                            <label
                              key={row.path}
                              className="flex items-center justify-between gap-3 py-2 px-1 cursor-pointer hover:bg-slate-900/70 transition-colors"
                            >
                              <span className="flex items-center gap-2 min-w-0">
                                <input
                                  type="checkbox"
                                  checked={checked}
                                  onChange={() => toggleDeployPath(row.path)}
                                  className="w-4 h-4 rounded bg-slate-900 border-slate-700 text-cyan-500 shrink-0"
                                />
                                <span className={`font-mono text-[10px] shrink-0 ${row.kind === 'added' ? 'text-emerald-400' : 'text-amber-300'}`}>
                                  {row.kind === 'added' ? 'ADD' : 'MOD'}
                                </span>
                                <span className="font-mono text-[11px] text-slate-300 truncate">{row.path}</span>
                              </span>
                              <span className="font-mono tabular-nums text-[10px] text-slate-500 shrink-0">
                                {(row.size / 1024).toFixed(1)} KB
                              </span>
                            </label>
                          );
                        })
                      )}
                    </div>
                  </>
                )}
              </div>
            )}

            <div className="flex flex-col md:flex-row gap-2.5 text-xs">
              {!manifest?.tokenConfigured && (
                <input
                  type="password"
                  value={githubTokenInput}
                  onChange={(e) => setGithubTokenInput(e.target.value)}
                  placeholder="One-time GitHub PAT (Contents + PR Write)"
                  autoComplete="off"
                  className="md:w-60 px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white placeholder-slate-500 min-h-[44px] sm:min-h-[38px]"
                />
              )}
              <input
                type="text"
                value={targetBranch}
                onChange={(e) => setTargetBranch(e.target.value)}
                placeholder="PR branch (never main)"
                aria-label="Target feature branch"
                className={`md:w-56 px-3 py-2 rounded-lg bg-slate-950 border text-slate-200 placeholder-slate-500 font-mono min-h-[44px] sm:min-h-[38px] ${
                  branchValidation.ok ? 'border-slate-700' : 'border-amber-500/60'
                }`}
              />
              <input
                type="text"
                value={commitMessage}
                onChange={(e) => setCommitMessage(e.target.value)}
                placeholder="Commit message"
                aria-label="Commit message"
                className="flex-1 px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-white placeholder-slate-500 min-h-[44px] sm:min-h-[38px]"
              />
              <button
                type="button"
                onClick={handlePushToGithub}
                disabled={pushDisabled}
                className="px-4 py-2 rounded-lg bg-cyan-600 hover:bg-cyan-500 disabled:bg-slate-800 disabled:text-slate-500 text-white font-semibold inline-flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0 min-h-[44px] sm:min-h-[38px] transition-colors"
              >
                <UploadCloud className="w-3.5 h-3.5" />
                <span>{pushingDeploy ? 'Opening PR...' : 'Push Branch & Open PR'}</span>
              </button>
            </div>
            <p className="text-[11px] text-slate-500">
              For persistent auth, set <span className="font-mono text-slate-400">GITHUB_TOKEN</span> in Settings &rarr; Secrets (fine-grained PAT: Contents &amp; Pull requests Write). Any one-time PAT entered here stays strictly in browser memory and clears immediately after pushing.
            </p>
          </div>
        );
      })()}
    </section>
  );
};
