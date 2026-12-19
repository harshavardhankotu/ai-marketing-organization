import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  CheckSquare,
  CheckCircle2,
  AlertTriangle,
  Sparkles,
  AlertCircle,
  ShieldCheck,
  Copy,
  Check,
  Search,
  RefreshCw,
  ExternalLink,
  RotateCcw,
  FileText,
  SlidersHorizontal
} from 'lucide-react';
import { api } from '../services/api.js';

interface ApprovalsProps {
  approvals: any[];
  onResolve: (data: {
    requestId: string;
    action: 'APPROVE' | 'REJECT' | 'REQUEST_CHANGES';
    feedbackNotes?: string;
  }) => Promise<void>;
  onRefresh?: () => Promise<void> | void;
}

interface ReviewDraft {
  id: string;
  prospectName: string;
  channel: string;
  segment: string | null;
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

interface ReadyAuditRef {
  domain: string;
  businessName: string;
  targetUrl: string;
  defectCount: number;
  previewUrl: string;
}

type QueueTab = 'drafts' | 'policies';
type DraftFilter = 'ALL' | 'NEEDS_REVIEW' | 'HUMAN_APPROVED' | 'EMAIL' | 'WHATSAPP';
type DraftSort = 'NEWEST' | 'OLDEST' | 'PROSPECT_AZ';
type PolicyFilter = 'ALL' | 'PENDING' | 'APPROVED' | 'REJECTED';
type PolicySort = 'RISK_HIGH' | 'RISK_LOW' | 'TITLE_AZ';

function isSafeExternalHref(raw?: string | null): string | null {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (/^https?:\/\//i.test(trimmed) || /^mailto:/i.test(trimmed)) {
    return trimmed;
  }
  return null;
}

export const Approvals: React.FC<ApprovalsProps> = ({ approvals, onResolve, onRefresh }) => {
  const [activeTab, setActiveTab] = useState<QueueTab>('drafts');

  // Policy approvals state
  const [feedbackNotes, setFeedbackNotes] = useState<Record<string, string>>({});
  const [loadingId, setLoadingId] = useState<string | null>(null);
  const [policySearch, setPolicySearch] = useState<string>('');
  const [policyFilter, setPolicyFilter] = useState<PolicyFilter>('ALL');
  const [policySort, setPolicySort] = useState<PolicySort>('RISK_HIGH');
  const [expandedPolicyId, setExpandedPolicyId] = useState<string | null>(null);

  // Outreach drafts (strictly preview, local edit & manual copy — never auto-sent)
  const [drafts, setDrafts] = useState<ReviewDraft[]>([]);
  const [readyAudits, setReadyAudits] = useState<ReadyAuditRef[]>([]);
  const [draftsLoading, setDraftsLoading] = useState<boolean>(true);
  const [draftsError, setDraftsError] = useState<string | null>(null);
  const [selectedDraftId, setSelectedDraftId] = useState<string | null>(null);
  const [editedDrafts, setEditedDrafts] = useState<Record<string, string>>({});
  const [draftSearch, setDraftSearch] = useState<string>('');
  const [draftFilter, setDraftFilter] = useState<DraftFilter>('ALL');
  const [draftSort, setDraftSort] = useState<DraftSort>('NEWEST');

  // Shared UI state
  const [isHarvesting, setIsHarvesting] = useState<boolean>(false);
  const [harvestMsg, setHarvestMsg] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);
  const [copyFailedKey, setCopyFailedKey] = useState<string | null>(null);

  const isBusy = Boolean(loadingId) || isHarvesting;

  const loadDraftQueue = useCallback(async () => {
    setDraftsLoading(true);
    setDraftsError(null);
    try {
      const res = await api.getFirstSaleReadyActions();
      const fetchedDrafts: ReviewDraft[] = Array.isArray(res?.data?.pendingDrafts)
        ? res.data.pendingDrafts
        : [];
      const fetchedAudits: ReadyAuditRef[] = Array.isArray(res?.data?.readyAudits)
        ? res.data.readyAudits
        : [];
      setDrafts(fetchedDrafts);
      setReadyAudits(fetchedAudits);
      setSelectedDraftId((prev) =>
        prev && fetchedDrafts.some((d) => d.id === prev) ? prev : fetchedDrafts[0]?.id || null
      );
      if (fetchedDrafts.length === 0 && approvals.some((a) => a?.status === 'PENDING')) {
        setActiveTab('policies');
      }
    } catch (err: any) {
      setDraftsError(err?.data?.message || err?.message || 'Could not load outreach draft queue.');
    } finally {
      setDraftsLoading(false);
    }
  }, [approvals]);

  useEffect(() => {
    void loadDraftQueue();
  }, [loadDraftQueue]);

  const handleCopy = async (key: string, text: string) => {
    try {
      if (!navigator?.clipboard?.writeText) throw new Error('Clipboard unavailable');
      await navigator.clipboard.writeText(text);
      setCopyFailedKey(null);
      setCopiedKey(key);
      setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 2000);
    } catch {
      setCopyFailedKey(key);
      setTimeout(() => setCopyFailedKey((prev) => (prev === key ? null : prev)), 2500);
    }
  };

  const handleAction = async (requestId: string, action: 'APPROVE' | 'REJECT' | 'REQUEST_CHANGES') => {
    setLoadingId(requestId);
    setActionError(null);
    try {
      await onResolve({
        requestId,
        action,
        feedbackNotes: feedbackNotes[requestId]
      });
    } catch (err: any) {
      setActionError(`Policy decision failed: ${err?.data?.error || err?.message || 'Unknown error'}`);
    } finally {
      setLoadingId(null);
    }
  };

  const handleRunFullCycle = async () => {
    setIsHarvesting(true);
    setHarvestMsg(null);
    setActionError(null);
    try {
      await api.triggerFirstSaleLiveHarvest();
      setHarvestMsg('Full autonomous cycle executed. Campaigns, hubs, and draft queue refreshed.');
      await Promise.all([onRefresh?.(), loadDraftQueue()]);
    } catch (err: any) {
      setActionError(`Cycle trigger failed: ${err?.data?.error || err?.message || 'Unknown error'}`);
    } finally {
      setIsHarvesting(false);
    }
  };

  const filteredDrafts = useMemo(() => {
    const q = draftSearch.trim().toLowerCase();
    const list = drafts.filter((d) => {
      if (draftFilter === 'NEEDS_REVIEW' && d.humanApproved) return false;
      if (draftFilter === 'HUMAN_APPROVED' && !d.humanApproved) return false;
      if (draftFilter === 'EMAIL' && !String(d.channel || '').toLowerCase().includes('email')) return false;
      if (draftFilter === 'WHATSAPP' && !String(d.channel || '').toLowerCase().includes('whatsapp')) return false;
      if (q) {
        const hay = `${d.prospectName} ${d.channel} ${d.segment || ''} ${d.websiteUrl || ''} ${d.email || ''} ${d.messageDraft}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    return [...list].sort((a, b) => {
      if (draftSort === 'PROSPECT_AZ') return a.prospectName.localeCompare(b.prospectName);
      const tA = new Date(a.createdAt || 0).getTime();
      const tB = new Date(b.createdAt || 0).getTime();
      return draftSort === 'OLDEST' ? tA - tB : tB - tA;
    });
  }, [drafts, draftSearch, draftFilter, draftSort]);

  const selectedDraft = useMemo(
    () =>
      filteredDrafts.find((d) => d.id === selectedDraftId) ||
      filteredDrafts[0] ||
      null,
    [filteredDrafts, selectedDraftId]
  );

  const selectedDraftAudit = useMemo(() => {
    if (!selectedDraft?.websiteUrl) return null;
    const norm = selectedDraft.websiteUrl.toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0];
    return readyAudits.find((a) => a.domain.toLowerCase().replace(/^www\./, '') === norm) || null;
  }, [selectedDraft, readyAudits]);

  const filteredPolicies = useMemo(() => {
    const q = policySearch.trim().toLowerCase();
    const list = (approvals || []).filter((req: any) => {
      const status = String(req?.status || '').toUpperCase();
      if (policyFilter !== 'ALL' && status !== policyFilter) return false;
      if (q) {
        const factors = Array.isArray(req?.risk_factors) ? req.risk_factors.join(' ') : '';
        const hay = `${req?.title || ''} ${req?.description || ''} ${status} ${factors}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    return [...list].sort((a: any, b: any) => {
      if (policySort === 'TITLE_AZ') return String(a?.title || '').localeCompare(String(b?.title || ''));
      const rA = Number(a?.risk_score || 0);
      const rB = Number(b?.risk_score || 0);
      return policySort === 'RISK_LOW' ? rA - rB : rB - rA;
    });
  }, [approvals, policySearch, policyFilter, policySort]);

  const pendingPolicyCount = useMemo(
    () => (approvals || []).filter((a: any) => String(a?.status || '').toUpperCase() === 'PENDING').length,
    [approvals]
  );
  const highRiskPendingCount = useMemo(
    () =>
      (approvals || []).filter(
        (a: any) => String(a?.status || '').toUpperCase() === 'PENDING' && Number(a?.risk_score || 0) >= 60
      ).length,
    [approvals]
  );
  const undispatchedDraftCount = useMemo(
    () => drafts.filter((d) => !d.dispatched).length,
    [drafts]
  );

  // Live blockers strip sorted by urgency
  const liveBlockers = useMemo(() => {
    const items: Array<{ id: string; title: string; nextStep: string; actionLabel: string; onAction: () => void; tone: 'rose' | 'amber' | 'cyan' }> = [];
    if (draftsError) {
      items.push({
        id: 'drafts-error',
        title: 'Outreach draft queue unavailable',
        nextStep: draftsError,
        actionLabel: 'Retry queue',
        onAction: () => void loadDraftQueue(),
        tone: 'rose'
      });
    }
    if (highRiskPendingCount > 0) {
      items.push({
        id: 'high-risk-policy',
        title: `${highRiskPendingCount} high-risk policy gate${highRiskPendingCount === 1 ? '' : 's'} waiting`,
        nextStep: 'Review triggered risk factors before approving catalog or experiment state changes.',
        actionLabel: 'Review policies',
        onAction: () => {
          setActiveTab('policies');
          setPolicyFilter('PENDING');
          setPolicySort('RISK_HIGH');
        },
        tone: 'rose'
      });
    }
    if (undispatchedDraftCount > 0) {
      items.push({
        id: 'pending-drafts',
        title: `${undispatchedDraftCount} draft${undispatchedDraftCount === 1 ? '' : 's'} awaiting manual review`,
        nextStep: 'Preview, adjust locally, copy, and share manually. Nothing sends automatically.',
        actionLabel: 'Open drafts',
        onAction: () => setActiveTab('drafts'),
        tone: 'amber'
      });
    }
    if (items.length === 0 && pendingPolicyCount === 0 && !draftsLoading) {
      items.push({
        id: 'clear',
        title: 'Queue clear — ready for next inbound cycle',
        nextStep: 'Refresh verified campaigns or open the free SiteFix scanner to capture a live lead.',
        actionLabel: 'Run cycle',
        onAction: () => void handleRunFullCycle(),
        tone: 'cyan'
      });
    }
    return items;
  }, [draftsError, highRiskPendingCount, undispatchedDraftCount, pendingPolicyCount, draftsLoading, loadDraftQueue]);

  const currentDraftText = selectedDraft
    ? (editedDrafts[selectedDraft.id] ?? selectedDraft.messageDraft)
    : '';
  const isDraftModified = selectedDraft
    ? editedDrafts[selectedDraft.id] !== undefined && editedDrafts[selectedDraft.id] !== selectedDraft.messageDraft
    : false;

  const activeDraftFilterCount =
    (draftSearch.trim() ? 1 : 0) + (draftFilter !== 'ALL' ? 1 : 0) + (draftSort !== 'NEWEST' ? 1 : 0);
  const activePolicyFilterCount =
    (policySearch.trim() ? 1 : 0) + (policyFilter !== 'ALL' ? 1 : 0) + (policySort !== 'RISK_HIGH' ? 1 : 0);

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="space-y-1">
          <h2 className="text-xl font-extrabold text-white flex items-center gap-2 tracking-tight">
            <CheckSquare className="w-5 h-5 text-cyan-400 shrink-0" />
            <span>Policy Governance &amp; Approval Queue</span>
          </h2>
          <p className="text-slate-400 text-xs max-w-2xl">
            Guided queue for previewing, editing locally, and copying human-review drafts alongside internal policy decisions. Zero automated email or WhatsApp sending.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <button
            type="button"
            onClick={() => void Promise.all([onRefresh?.(), loadDraftQueue()])}
            disabled={draftsLoading || isHarvesting}
            className="px-3.5 py-2.5 rounded-xl text-xs font-semibold text-slate-200 bg-slate-900 hover:bg-slate-800 border border-slate-700 disabled:opacity-50 inline-flex items-center justify-center gap-1.5 min-h-[44px]"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${draftsLoading ? 'animate-spin' : ''}`} />
            <span>Refresh</span>
          </button>
          <button
            type="button"
            onClick={() => void handleRunFullCycle()}
            disabled={isHarvesting}
            className="px-4 py-2.5 rounded-xl text-xs font-bold text-white bg-gradient-to-r from-cyan-600 via-indigo-600 to-purple-600 hover:from-cyan-500 hover:to-purple-500 shadow-md shadow-cyan-600/20 disabled:opacity-50 transition-all inline-flex items-center justify-center gap-2 min-h-[44px]"
          >
            <Sparkles className="w-4 h-4 text-amber-300 shrink-0" />
            <span>{isHarvesting ? 'Running Cycle...' : 'Run Full Autonomous Cycle Now'}</span>
          </button>
        </div>
      </div>

      {/* Zero-Outreach Guardrail Notice */}
      <div className="p-4 rounded-xl bg-emerald-950/20 border border-emerald-500/30 text-xs text-emerald-200 flex items-start gap-2.5">
        <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
        <div>
          <span className="font-bold text-emerald-300">Zero Cold Outreach Policy Active:</span>{' '}
          Outbound cold email dispatch has been permanently removed from the Owner Console. Approvals strictly control safe internal policy state transitions (e.g., compliance gates, experiments, and catalog rules). Drafts below are strictly preview, local edit, and manual copy.
        </div>
      </div>

      {/* Live Blockers & Next Steps Strip */}
      <div className="border-y border-slate-800 divide-y divide-slate-800/80" data-testid="approvals-live-blockers">
        {liveBlockers.map((b) => (
          <div key={b.id} className="py-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 text-xs">
            <div className="flex items-start gap-2.5 min-w-0">
              {b.tone === 'rose' ? (
                <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
              ) : b.tone === 'amber' ? (
                <AlertTriangle className="w-4 h-4 text-amber-400 shrink-0 mt-0.5" />
              ) : (
                <CheckCircle2 className="w-4 h-4 text-cyan-400 shrink-0 mt-0.5" />
              )}
              <div className="min-w-0">
                <div className="font-semibold text-white">{b.title}</div>
                <div className="text-slate-400 text-[11px]">{b.nextStep}</div>
              </div>
            </div>
            <button
              type="button"
              onClick={b.onAction}
              disabled={isHarvesting && b.id === 'clear'}
              className="px-3 py-2 rounded-lg border border-slate-700 hover:border-slate-600 text-slate-200 hover:text-white font-semibold whitespace-nowrap self-start sm:self-auto min-h-[44px] sm:min-h-[36px] inline-flex items-center"
            >
              {b.actionLabel}
            </button>
          </div>
        ))}
      </div>

      {harvestMsg && (
        <div className="p-3.5 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 text-xs flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          <span>{harvestMsg}</span>
        </div>
      )}

      {actionError && (
        <div className="p-3.5 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
            <span>{actionError}</span>
          </div>
          <button
            type="button"
            onClick={() => setActionError(null)}
            className="text-rose-200 underline underline-offset-4 shrink-0 min-h-[36px] px-1"
          >
            Dismiss
          </button>
        </div>
      )}

      {/* Queue Mode Tabs */}
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 pb-3">
        <div className="flex items-center gap-1 p-1 rounded-xl bg-slate-900 border border-slate-800 w-full sm:w-fit">
          <button
            type="button"
            onClick={() => setActiveTab('drafts')}
            className={`flex-1 sm:flex-initial px-4 py-2 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap min-h-[44px] sm:min-h-[36px] ${
              activeTab === 'drafts'
                ? 'bg-slate-800 text-white border border-slate-700'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            Outreach Drafts ({drafts.length})
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('policies')}
            className={`flex-1 sm:flex-initial px-4 py-2 rounded-lg text-xs font-semibold transition-colors whitespace-nowrap min-h-[44px] sm:min-h-[36px] ${
              activeTab === 'policies'
                ? 'bg-slate-800 text-white border border-slate-700'
                : 'text-slate-400 hover:text-slate-200'
            }`}
          >
            Policy Approvals ({pendingPolicyCount} pending)
          </button>
        </div>
        <span className="text-[11px] font-mono text-slate-500">
          Verified DB records only · Human copy required
        </span>
      </div>

      {/* TAB 1: GUIDED OUTREACH DRAFTS (PREVIEW, EDIT, COPY) */}
      {activeTab === 'drafts' && (
        <div className="space-y-4">
          {/* Search / Filter / Sort Bar */}
          <div className="flex flex-col md:flex-row gap-2.5 text-xs">
            <div className="relative flex-1">
              <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                value={draftSearch}
                onChange={(e) => setDraftSearch(e.target.value)}
                placeholder="Search prospect, channel, website, or draft text..."
                aria-label="Search outreach drafts"
                className="w-full pl-9 pr-3 py-2.5 rounded-lg bg-slate-900 border border-slate-800 text-slate-100 placeholder-slate-500 focus:outline-none focus:border-cyan-500 min-h-[44px]"
              />
            </div>
            <div className="flex flex-wrap sm:flex-nowrap items-center gap-2">
              <select
                value={draftFilter}
                onChange={(e) => setDraftFilter(e.target.value as DraftFilter)}
                aria-label="Filter outreach drafts by status or channel"
                className="flex-1 sm:flex-initial px-3 py-2.5 rounded-lg bg-slate-900 border border-slate-800 text-slate-200 focus:outline-none focus:border-cyan-500 min-h-[44px]"
              >
                <option value="ALL">All statuses &amp; channels</option>
                <option value="NEEDS_REVIEW">Needs review</option>
                <option value="HUMAN_APPROVED">Human approved</option>
                <option value="EMAIL">Email drafts</option>
                <option value="WHATSAPP">WhatsApp drafts</option>
              </select>
              <select
                value={draftSort}
                onChange={(e) => setDraftSort(e.target.value as DraftSort)}
                aria-label="Sort outreach drafts"
                className="flex-1 sm:flex-initial px-3 py-2.5 rounded-lg bg-slate-900 border border-slate-800 text-slate-200 focus:outline-none focus:border-cyan-500 min-h-[44px]"
              >
                <option value="NEWEST">Newest first</option>
                <option value="OLDEST">Oldest first</option>
                <option value="PROSPECT_AZ">Prospect A–Z</option>
              </select>
              {activeDraftFilterCount > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setDraftSearch('');
                    setDraftFilter('ALL');
                    setDraftSort('NEWEST');
                  }}
                  className="px-3 py-2.5 rounded-lg border border-slate-800 text-slate-300 hover:text-white whitespace-nowrap min-h-[44px]"
                >
                  Reset ({activeDraftFilterCount})
                </button>
              )}
            </div>
          </div>

          {draftsLoading && drafts.length === 0 ? (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-4" aria-label="Loading outreach drafts">
              <div className="lg:col-span-5 space-y-2.5">
                {[0, 1, 2].map((i) => (
                  <div key={i} className="h-20 rounded-xl bg-slate-900 border border-slate-800 animate-pulse" />
                ))}
              </div>
              <div className="lg:col-span-7 h-72 rounded-xl bg-slate-900 border border-slate-800 animate-pulse" />
            </div>
          ) : draftsError && drafts.length === 0 ? (
            <div className="p-8 rounded-xl bg-rose-950/20 border border-rose-500/30 text-center space-y-3">
              <AlertCircle className="w-8 h-8 text-rose-400 mx-auto" />
              <h3 className="text-sm font-bold text-white">Could Not Load Outreach Drafts</h3>
              <p className="text-xs text-rose-200 max-w-md mx-auto">{draftsError}</p>
              <button
                type="button"
                onClick={() => void loadDraftQueue()}
                className="px-4 py-2.5 rounded-lg bg-slate-900 hover:bg-slate-800 border border-slate-700 text-xs font-semibold text-white min-h-[44px]"
              >
                Retry Loading Drafts
              </button>
            </div>
          ) : drafts.length === 0 ? (
            <div className="p-10 text-center rounded-2xl bg-slate-900/60 border border-slate-800 space-y-3">
              <FileText className="w-9 h-9 text-slate-500 mx-auto" />
              <h3 className="text-sm font-bold text-white">No Outreach Drafts Waiting</h3>
              <p className="text-slate-400 text-xs max-w-md mx-auto">
                There are zero pending human-review drafts right now. Run a harvest cycle or scan a public site with SiteFix to generate an inbound summary you can preview and copy.
              </p>
              <div className="flex flex-wrap items-center justify-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={() => void handleRunFullCycle()}
                  disabled={isHarvesting}
                  className="px-4 py-2.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-semibold min-h-[44px] disabled:opacity-50"
                >
                  {isHarvesting ? 'Running...' : 'Refresh Queue'}
                </button>
                <a
                  href="/tools/site-audit"
                  target="_blank"
                  rel="noopener noreferrer"
                  className="px-4 py-2.5 rounded-lg border border-slate-700 hover:border-slate-600 text-slate-200 text-xs font-semibold inline-flex items-center gap-1.5 min-h-[44px]"
                >
                  <span>Open SiteFix Scanner</span>
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
              </div>
            </div>
          ) : filteredDrafts.length === 0 ? (
            <div className="p-8 text-center rounded-xl bg-slate-900/60 border border-slate-800 space-y-2.5">
              <SlidersHorizontal className="w-7 h-7 text-slate-500 mx-auto" />
              <p className="text-xs text-slate-300 font-semibold">No drafts match your current filters.</p>
              <button
                type="button"
                onClick={() => {
                  setDraftSearch('');
                  setDraftFilter('ALL');
                  setDraftSort('NEWEST');
                }}
                className="px-3.5 py-2 rounded-lg border border-slate-700 text-xs text-cyan-300 hover:text-cyan-200 min-h-[44px]"
              >
                Clear filters
              </button>
            </div>
          ) : (
            <div className="grid grid-cols-1 lg:grid-cols-12 gap-4">
              {/* Left Queue List */}
              <div className="lg:col-span-5 space-y-2 max-h-[540px] overflow-y-auto pr-0.5">
                {filteredDrafts.map((d) => {
                  const isSelected = selectedDraft?.id === d.id;
                  const isEdited = editedDrafts[d.id] !== undefined && editedDrafts[d.id] !== d.messageDraft;
                  return (
                    <button
                      type="button"
                      key={d.id}
                      onClick={() => setSelectedDraftId(d.id)}
                      className={`w-full text-left p-4 rounded-xl border transition-colors min-h-[44px] space-y-1.5 ${
                        isSelected
                          ? 'bg-slate-900 border-cyan-500/70'
                          : 'bg-slate-900/60 border-slate-800 hover:border-slate-700'
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <span className="text-xs font-bold text-white truncate">{d.prospectName}</span>
                        <span className="text-[10px] font-mono uppercase text-slate-400 shrink-0">{d.channel}</span>
                      </div>
                      <div className="flex flex-wrap items-center gap-2 text-[11px] font-mono">
                        <span className={d.humanApproved ? 'text-emerald-400' : 'text-amber-300'}>
                          {d.humanApproved ? 'Human Approved' : 'Needs Review'}
                        </span>
                        <span className="text-slate-600">·</span>
                        <span className="text-slate-400">{d.dispatched ? 'Dispatched' : 'Not Dispatched'}</span>
                        {isEdited && (
                          <>
                            <span className="text-slate-600">·</span>
                            <span className="text-cyan-300">Edited locally</span>
                          </>
                        )}
                      </div>
                      <p className="text-[11px] text-slate-400 line-clamp-2">{d.messageDraft}</p>
                    </button>
                  );
                })}
              </div>

              {/* Right Preview, Local Edit & Copy Inspector */}
              {selectedDraft && (
                <div className="lg:col-span-7 p-5 rounded-xl bg-slate-900 border border-slate-800 space-y-4">
                  <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-3 border-b border-slate-800 pb-3">
                    <div className="space-y-1 min-w-0">
                      <h3 className="text-base font-bold text-white truncate">{selectedDraft.prospectName}</h3>
                      <div className="flex flex-wrap items-center gap-2 text-[11px] text-slate-400 font-mono">
                        <span>Channel: {selectedDraft.channel}</span>
                        {selectedDraft.segment && <span>· {selectedDraft.segment}</span>}
                        <span>· Created {new Date(selectedDraft.createdAt).toLocaleDateString()}</span>
                      </div>
                      <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-400 pt-0.5">
                        {selectedDraft.email && <span className="font-mono">{selectedDraft.email}</span>}
                        {selectedDraft.phone && <span className="font-mono">{selectedDraft.phone}</span>}
                        {isSafeExternalHref(selectedDraft.websiteUrl) && (
                          <a
                            href={isSafeExternalHref(selectedDraft.websiteUrl)!}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="text-cyan-300 hover:text-cyan-200 underline underline-offset-4 inline-flex items-center gap-1"
                          >
                            <span>Website</span>
                            <ExternalLink className="w-3 h-3" />
                          </a>
                        )}
                      </div>
                    </div>
                    <span className="text-[11px] font-mono text-emerald-300 shrink-0">
                      Verified Human-Only · Not Auto-Sent
                    </span>
                  </div>

                  {/* Preview + Editable Draft */}
                  <div className="space-y-2">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <label htmlFor="draft-editor" className="font-semibold text-slate-200">
                        Draft Preview &amp; Local Editor
                      </label>
                      <div className="flex items-center gap-3 text-[11px]">
                        <span className="font-mono tabular-nums text-slate-500">
                          {currentDraftText.length} chars
                        </span>
                        {isDraftModified && (
                          <button
                            type="button"
                            onClick={() =>
                              setEditedDrafts((prev) => {
                                const next = { ...prev };
                                delete next[selectedDraft.id];
                                return next;
                              })
                            }
                            className="text-slate-300 hover:text-white inline-flex items-center gap-1 underline underline-offset-4"
                          >
                            <RotateCcw className="w-3 h-3" />
                            <span>Reset</span>
                          </button>
                        )}
                      </div>
                    </div>
                    <textarea
                      id="draft-editor"
                      rows={7}
                      value={currentDraftText}
                      onChange={(e) =>
                        setEditedDrafts((prev) => ({
                          ...prev,
                          [selectedDraft.id]: e.target.value
                        }))
                      }
                      className="w-full rounded-lg bg-slate-950 border border-slate-700 focus:border-cyan-500 focus:outline-none p-3 text-xs text-slate-100 leading-relaxed font-sans"
                    />
                    <p className="text-[11px] text-slate-500">
                      Edits stay strictly in browser memory so you can personalize before copying. No message is ever sent automatically.
                    </p>
                  </div>

                  {/* Copy & Safe Manual Handoff Actions */}
                  <div className="flex flex-wrap items-center gap-2 pt-2 border-t border-slate-800">
                    <button
                      type="button"
                      onClick={() => void handleCopy(`draft-${selectedDraft.id}`, currentDraftText)}
                      className="px-4 py-2.5 rounded-lg bg-cyan-600 hover:bg-cyan-500 text-white text-xs font-semibold inline-flex items-center gap-1.5 min-h-[44px]"
                    >
                      {copiedKey === `draft-${selectedDraft.id}` ? (
                        <Check className="w-3.5 h-3.5" />
                      ) : (
                        <Copy className="w-3.5 h-3.5" />
                      )}
                      <span>
                        {copiedKey === `draft-${selectedDraft.id}`
                          ? 'Draft Copied'
                          : copyFailedKey === `draft-${selectedDraft.id}`
                          ? 'Copy Failed'
                          : 'Copy Draft'}
                      </span>
                    </button>

                    {selectedDraftAudit?.previewUrl && (
                      <button
                        type="button"
                        onClick={() =>
                          void handleCopy(
                            `audit-${selectedDraft.id}`,
                            selectedDraftAudit.previewUrl
                          )
                        }
                        className="px-3.5 py-2.5 rounded-lg border border-slate-700 hover:border-slate-600 text-slate-200 text-xs font-semibold inline-flex items-center gap-1.5 min-h-[44px]"
                      >
                        {copiedKey === `audit-${selectedDraft.id}` ? (
                          <Check className="w-3.5 h-3.5 text-emerald-400" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                        <span>
                          {copiedKey === `audit-${selectedDraft.id}`
                            ? 'Audit Link Copied'
                            : `Copy Audit Link (${selectedDraftAudit.defectCount} issues)`}
                        </span>
                      </button>
                    )}

                    {isSafeExternalHref(selectedDraft.mailtoUrl) && (
                      <a
                        href={isSafeExternalHref(selectedDraft.mailtoUrl)!}
                        className="px-3.5 py-2.5 rounded-lg border border-slate-700 hover:border-slate-600 text-slate-200 text-xs font-semibold inline-flex items-center gap-1.5 min-h-[44px]"
                      >
                        <span>Open Mail Client</span>
                        <ExternalLink className="w-3.5 h-3.5" />
                      </a>
                    )}

                    {isSafeExternalHref(selectedDraft.whatsappShareUrl) && (
                      <a
                        href={isSafeExternalHref(selectedDraft.whatsappShareUrl)!}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="px-3.5 py-2.5 rounded-lg border border-slate-700 hover:border-slate-600 text-emerald-300 text-xs font-semibold inline-flex items-center gap-1.5 min-h-[44px]"
                      >
                        <span>Open WhatsApp Share</span>
                        <ExternalLink className="w-3.5 h-3.5" />
                      </a>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </div>
      )}

      {/* TAB 2: INTERNAL POLICY APPROVALS */}
      {activeTab === 'policies' && (
        <div className="space-y-4">
          {/* Search / Filter / Sort Bar */}
          <div className="flex flex-col md:flex-row gap-2.5 text-xs">
            <div className="relative flex-1">
              <Search className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="search"
                value={policySearch}
                onChange={(e) => setPolicySearch(e.target.value)}
                placeholder="Search policy title, description, or risk factor..."
                aria-label="Search policy approvals"
                className="w-full pl-9 pr-3 py-2.5 rounded-lg bg-slate-900 border border-slate-800 text-slate-100 placeholder-slate-500 focus:outline-none focus:border-cyan-500 min-h-[44px]"
              />
            </div>
            <div className="flex flex-wrap sm:flex-nowrap items-center gap-2">
              <select
                value={policyFilter}
                onChange={(e) => setPolicyFilter(e.target.value as PolicyFilter)}
                aria-label="Filter policies by status"
                className="flex-1 sm:flex-initial px-3 py-2.5 rounded-lg bg-slate-900 border border-slate-800 text-slate-200 focus:outline-none focus:border-cyan-500 min-h-[44px]"
              >
                <option value="ALL">All statuses</option>
                <option value="PENDING">Pending</option>
                <option value="APPROVED">Approved</option>
                <option value="REJECTED">Rejected</option>
              </select>
              <select
                value={policySort}
                onChange={(e) => setPolicySort(e.target.value as PolicySort)}
                aria-label="Sort policy approvals"
                className="flex-1 sm:flex-initial px-3 py-2.5 rounded-lg bg-slate-900 border border-slate-800 text-slate-200 focus:outline-none focus:border-cyan-500 min-h-[44px]"
              >
                <option value="RISK_HIGH">Highest risk first</option>
                <option value="RISK_LOW">Lowest risk first</option>
                <option value="TITLE_AZ">Title A–Z</option>
              </select>
              {activePolicyFilterCount > 0 && (
                <button
                  type="button"
                  onClick={() => {
                    setPolicySearch('');
                    setPolicyFilter('ALL');
                    setPolicySort('RISK_HIGH');
                  }}
                  className="px-3 py-2.5 rounded-lg border border-slate-800 text-slate-300 hover:text-white whitespace-nowrap min-h-[44px]"
                >
                  Reset ({activePolicyFilterCount})
                </button>
              )}
            </div>
          </div>

          {approvals.length === 0 ? (
            <div className="p-12 text-center rounded-2xl bg-slate-900/60 border border-slate-800 space-y-3">
              <CheckCircle2 className="w-10 h-10 text-emerald-400 mx-auto" />
              <h3 className="text-sm font-bold text-white">No Pending Policy Approvals</h3>
              <p className="text-slate-400 text-xs max-w-sm mx-auto">
                All autonomous inbound commerce, Cuelinks sync, and sector hub workflows are operating inside safe policy boundaries.
              </p>
            </div>
          ) : filteredPolicies.length === 0 ? (
            <div className="p-8 text-center rounded-xl bg-slate-900/60 border border-slate-800 space-y-2.5">
              <SlidersHorizontal className="w-7 h-7 text-slate-500 mx-auto" />
              <p className="text-xs text-slate-300 font-semibold">No policy requests match your current filters.</p>
              <button
                type="button"
                onClick={() => {
                  setPolicySearch('');
                  setPolicyFilter('ALL');
                  setPolicySort('RISK_HIGH');
                }}
                className="px-3.5 py-2 rounded-lg border border-slate-700 text-xs text-cyan-300 hover:text-cyan-200 min-h-[44px]"
              >
                Clear filters
              </button>
            </div>
          ) : (
            filteredPolicies.map((req: any) => {
              const summaryText = `${req.title}\nStatus: ${req.status}\nRisk: ${req.risk_score}/100\n${req.description || ''}`;
              const isExpanded = expandedPolicyId === req.id;
              return (
                <div key={req.id} className="p-5 rounded-xl bg-slate-900 border border-slate-800 space-y-4">
                  <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                    <div className="flex flex-wrap items-center gap-2 min-w-0">
                      <span className="font-bold text-sm text-white">{req.title}</span>
                      <span
                        className={`text-[11px] font-mono font-bold ${
                          req.status === 'PENDING'
                            ? 'text-amber-400'
                            : req.status === 'APPROVED'
                            ? 'text-emerald-400'
                            : 'text-rose-400'
                        }`}
                      >
                        {req.status}
                      </span>
                    </div>

                    <div className="flex items-center gap-3 shrink-0">
                      <span className="text-xs text-slate-400">
                        Risk:{' '}
                        <strong
                          className={`font-mono tabular-nums ${
                            req.risk_score >= 60 ? 'text-rose-300' : 'text-slate-200'
                          }`}
                        >
                          {req.risk_score} / 100
                        </strong>
                      </span>
                      <button
                        type="button"
                        onClick={() => void handleCopy(`pol-${req.id}`, summaryText)}
                        className="text-xs text-slate-300 hover:text-white inline-flex items-center gap-1 min-h-[36px] px-2 rounded-lg border border-slate-800 hover:border-slate-700"
                      >
                        {copiedKey === `pol-${req.id}` ? (
                          <Check className="w-3.5 h-3.5 text-emerald-400" />
                        ) : (
                          <Copy className="w-3.5 h-3.5" />
                        )}
                        <span>{copiedKey === `pol-${req.id}` ? 'Copied' : 'Copy'}</span>
                      </button>
                    </div>
                  </div>

                  <p className="text-xs text-slate-300 leading-relaxed">{req.description}</p>

                  {req.risk_factors && req.risk_factors.length > 0 && (
                    <div className="p-3.5 rounded-lg bg-slate-950/60 border border-slate-800 text-xs space-y-1.5">
                      <span className="text-slate-400 font-semibold text-[11px] flex items-center gap-1.5">
                        <AlertTriangle className="w-3.5 h-3.5 text-amber-400" />
                        <span>Triggered Risk Factors:</span>
                      </span>
                      <ul className="list-disc list-inside space-y-0.5 text-slate-300 text-[11px]">
                        {req.risk_factors.map((factor: string, idx: number) => (
                          <li key={idx}>{factor}</li>
                        ))}
                      </ul>
                    </div>
                  )}

                  {req.payload && (
                    <div>
                      <button
                        type="button"
                        onClick={() => setExpandedPolicyId(isExpanded ? null : req.id)}
                        className="text-[11px] text-cyan-300 hover:text-cyan-200 underline underline-offset-4"
                      >
                        {isExpanded ? 'Hide policy payload preview' : 'Preview policy payload'}
                      </button>
                      {isExpanded && (
                        <pre className="mt-2 p-3 rounded-lg bg-slate-950 border border-slate-800 text-[11px] font-mono text-slate-300 overflow-x-auto max-h-48">
                          {typeof req.payload === 'string'
                            ? req.payload
                            : JSON.stringify(req.payload, null, 2)}
                        </pre>
                      )}
                    </div>
                  )}

                  {req.status === 'PENDING' && (
                    <div className="pt-3 flex flex-col sm:flex-row sm:items-center justify-between gap-2.5 border-t border-slate-800">
                      <input
                        type="text"
                        placeholder="Optional policy review note..."
                        value={feedbackNotes[req.id] || ''}
                        onChange={(e) => setFeedbackNotes({ ...feedbackNotes, [req.id]: e.target.value })}
                        className="bg-slate-950 border border-slate-700 rounded-lg px-3 py-2.5 text-xs text-white placeholder-slate-500 flex-1 min-h-[44px]"
                      />

                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          onClick={() => void handleAction(req.id, 'REJECT')}
                          disabled={isBusy}
                          className="flex-1 sm:flex-initial px-3.5 py-2.5 rounded-lg bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/30 text-rose-300 font-bold text-xs transition-colors disabled:opacity-50 min-h-[44px]"
                        >
                          Reject Policy
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleAction(req.id, 'APPROVE')}
                          disabled={isBusy}
                          className="flex-1 sm:flex-initial px-4 py-2.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs inline-flex items-center justify-center gap-1.5 transition-all disabled:opacity-50 min-h-[44px]"
                        >
                          <CheckCircle2 className="w-3.5 h-3.5" />
                          <span>{loadingId === req.id ? 'Saving...' : 'Approve Policy State'}</span>
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })
          )}
        </div>
      )}
    </div>
  );
};