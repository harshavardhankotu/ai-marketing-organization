import React, { useCallback, useEffect, useState } from 'react';
import {
  AlertTriangle,
  Brain,
  CheckCircle2,
  ClipboardCheck,
  FileUp,
  RefreshCw,
  Search,
  ShieldAlert,
  Sparkles,
  XCircle
} from 'lucide-react';
import { formatINR } from '@ai-marketing/shared';
import { fetchApi } from '../../services/api.js';

const LADDER_STAGES = [
  'CONFIGURED',
  'AUTHENTICATED',
  'READY',
  'EXECUTED',
  'DELIVERED',
  'ATTRIBUTED',
  'PAID'
] as const;

type AuditLadderStage = (typeof LADDER_STAGES)[number];
type DecisionVerdict = 'PENDING' | 'REPEAT' | 'MODIFY' | 'RETIRE';
type ImprovementStatus = 'OPEN' | 'APPROVED' | 'IMPLEMENTED' | 'VERIFIED' | 'REJECTED';

interface SubsystemAuditRow {
  subsystem: string;
  label: string;
  stages: Record<AuditLadderStage, boolean>;
  lastProvenStage: string;
  evidenceSource: string;
  observedAt: string;
  window: string;
  sampleSize: number;
  sampleStatus: 'OBSERVED' | 'INSUFFICIENT_DATA';
  misleadingGreenWarnings: string[];
}

interface FailureMemoryRecord {
  failureId: string;
  workflow: string;
  subsystem: string;
  errorFingerprint: string;
  errorClass: string;
  rootCause: string;
  latestMessage: string;
  severity: 'LOW' | 'MEDIUM' | 'HIGH' | 'CRITICAL';
  recurrenceCount: number;
  firstSeenAt: string;
  lastSeenAt: string;
  fixApplied: string | null;
  regressionTestRef: string | null;
  verificationStatus: 'OPEN' | 'FIXED' | 'VERIFIED' | 'REGRESSION_DETECTED';
  recurredAfterFix: boolean;
}

interface SuccessMemoryRecord {
  successId: string;
  domain: string;
  workflowOrCampaign: string;
  segment: string;
  delivered: number;
  attributedClicks: number;
  conversions: number;
  approvedRevenueINR: number;
  sampleSize: number;
  confidence: 'INSUFFICIENT_DATA' | 'LOW' | 'MEDIUM' | 'HIGH';
  recordedAt: string;
}

interface DecisionLedgerRecord {
  decisionId: string;
  decision: string;
  evidenceUsed: string;
  alternativesConsidered: string[];
  expectedOutcome: string;
  actualOutcome: string | null;
  verdict: DecisionVerdict;
  createdAt: string;
  evaluatedAt: string | null;
}

interface ImprovementBacklogItem {
  id: string;
  domain: string;
  problem: string;
  evidence: string;
  source: string;
  sampleSize: number;
  businessImpact: 'HIGH' | 'MEDIUM' | 'LOW';
  confidence: 'HIGH' | 'MEDIUM' | 'LOW' | 'INSUFFICIENT_DATA';
  effort: 'LOW' | 'MEDIUM' | 'HIGH';
  priority: 'P0' | 'P1' | 'P2';
  acceptanceCriteria: string;
  status: ImprovementStatus;
  updatedAt?: string;
  ownerNote?: string;
}

interface AutonomousLearningOverview {
  generatedAt: string;
  windowDays: number;
  window: string;
  source: string;
  auditLadder: SubsystemAuditRow[];
  misleadingGreenCount: number;
  failureMemory: {
    sampleSize: number;
    sampleStatus: 'OBSERVED' | 'INSUFFICIENT_DATA';
    totalTracked: number;
    activeRegressions: number;
    unresolvedRecurring: number;
    fixedCount: number;
    items: FailureMemoryRecord[];
  };
  successMemory: {
    sampleSize: number;
    sampleStatus: 'OBSERVED' | 'INSUFFICIENT_DATA';
    items: SuccessMemoryRecord[];
  };
  decisionLedger: {
    sampleSize: number;
    sampleStatus: 'OBSERVED' | 'INSUFFICIENT_DATA';
    retiredCount: number;
    repeatCount: number;
    items: DecisionLedgerRecord[];
  };
  improvementBacklog: {
    sampleSize: number;
    openCount: number;
    approvedCount: number;
    verifiedCount: number;
    items: ImprovementBacklogItem[];
  };
  truthNote: string;
}

interface SemanticMatchItem {
  id: string;
  kind: 'failure' | 'success' | 'decision' | 'improvement';
  title: string;
  text: string;
  similarity: number;
}

const VERDICT_CLASS: Record<DecisionVerdict, string> = {
  PENDING: 'text-slate-400',
  REPEAT: 'text-emerald-400 font-semibold',
  MODIFY: 'text-amber-400 font-semibold',
  RETIRE: 'text-rose-400 font-semibold'
};

const PRIORITY_CLASS: Record<'P0' | 'P1' | 'P2', string> = {
  P0: 'text-rose-400 font-bold',
  P1: 'text-amber-400 font-semibold',
  P2: 'text-cyan-400 font-semibold'
};

export const AutonomousLearningPanel: React.FC = () => {
  const [windowDays, setWindowDays] = useState<7 | 30 | 90>(30);
  const [data, setData] = useState<AutonomousLearningOverview | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [mutatingId, setMutatingId] = useState<string | null>(null);

  // Decision form state
  const [showDecisionForm, setShowDecisionForm] = useState(false);
  const [decisionText, setDecisionText] = useState('');
  const [evidenceText, setEvidenceText] = useState('');
  const [expectedOutcome, setExpectedOutcome] = useState('');
  const [actualOutcome, setActualOutcome] = useState('');
  const [verdict, setVerdict] = useState<DecisionVerdict>('PENDING');
  const [savingDecision, setSavingDecision] = useState(false);

  // Semantic search (`gemini-embedding-2`) state
  const [searchQuery, setSearchQuery] = useState('');
  const [mediaAttachment, setMediaAttachment] = useState<{
    name: string;
    mimeType: string;
    data: string;
  } | null>(null);
  const [searching, setSearching] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [searchResults, setSearchResults] = useState<{
    model: string;
    totalCandidates: number;
    matches: SemanticMatchItem[];
    quotaRemaining?: number;
  } | null>(null);

  const loadOverview = useCallback(async (days: number) => {
    setLoading(true);
    setError(null);
    try {
      const json = await fetchApi<{ success?: boolean; overview?: AutonomousLearningOverview }>(
        `/owner/learning/overview?windowDays=${days}`
      );
      if (json?.overview) {
        setData(json.overview);
      } else {
        throw new Error('Unexpected response payload from self-audit overview');
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to load self-audit overview');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    loadOverview(windowDays);
  }, [windowDays, loadOverview]);

  const handleImprovementAction = async (id: string, status: ImprovementStatus) => {
    setMutatingId(id);
    setError(null);
    try {
      await fetchApi(`/owner/learning/improvements/${encodeURIComponent(id)}/status`, {
        method: 'POST',
        body: JSON.stringify({ status })
      });
      await loadOverview(windowDays);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to update improvement status');
    } finally {
      setMutatingId(null);
    }
  };

  const handleSaveDecision = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!decisionText.trim()) return;
    setSavingDecision(true);
    setError(null);
    try {
      await fetchApi('/owner/learning/decisions', {
        method: 'POST',
        body: JSON.stringify({
          decision: decisionText.trim(),
          evidenceUsed: evidenceText.trim() || 'Observed system telemetry',
          expectedOutcome: expectedOutcome.trim(),
          actualOutcome: actualOutcome.trim() || undefined,
          verdict
        })
      });
      setDecisionText('');
      setEvidenceText('');
      setExpectedOutcome('');
      setActualOutcome('');
      setVerdict('PENDING');
      setShowDecisionForm(false);
      await loadOverview(windowDays);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : 'Failed to save decision');
    } finally {
      setSavingDecision(false);
    }
  };

  const handleMediaFileChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) {
      setMediaAttachment(null);
      return;
    }
    if (!file.type.startsWith('image/') && !file.type.startsWith('audio/')) {
      setSearchError('Only image or audio attachments are supported for multimodal semantic search.');
      return;
    }
    if (file.size > 3_500_000) {
      setSearchError('Attachment exceeds 3.5 MB limit.');
      return;
    }
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result || '');
      const commaIdx = result.indexOf(',');
      const base64Data = commaIdx >= 0 ? result.slice(commaIdx + 1) : result;
      setMediaAttachment({ name: file.name, mimeType: file.type, data: base64Data });
      setSearchError(null);
    };
    reader.readAsDataURL(file);
  };

  const handleSemanticSearch = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!searchQuery.trim() && !mediaAttachment) return;
    setSearching(true);
    setSearchError(null);
    try {
      const json = await fetchApi<{
        success?: boolean;
        search?: { model: string; totalCandidates: number; matches: SemanticMatchItem[] };
        quotaRemaining?: number;
        error?: string;
      }>('/owner/learning/semantic-search', {
        method: 'POST',
        body: JSON.stringify({
          query: searchQuery.trim(),
          inlineMedia: mediaAttachment
            ? { data: mediaAttachment.data, mimeType: mediaAttachment.mimeType }
            : undefined,
          windowDays,
          topK: 6
        })
      });
      if (json?.search) {
        setSearchResults({
          ...json.search,
          quotaRemaining: json.quotaRemaining
        });
      }
    } catch (err: unknown) {
      setSearchResults(null);
      setSearchError(err instanceof Error ? err.message : 'Semantic search failed');
    } finally {
      setSearching(false);
    }
  };

  const allMisleadingWarnings = (data?.auditLadder || []).flatMap((row) =>
    row.misleadingGreenWarnings.map((warning) => ({ subsystem: row.label, warning }))
  );

  return (
    <section
      aria-labelledby="autonomous-learning-heading"
      className="rounded-xl bg-slate-900 border border-slate-800 overflow-hidden"
    >
      {/* Header Bar */}
      <div className="px-6 py-4 border-b border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <h3
            id="autonomous-learning-heading"
            className="text-sm font-bold text-white flex items-center gap-2"
          >
            <Brain className="w-4 h-4 text-cyan-400" aria-hidden="true" />
            Autonomous Self-Audit &amp; Continuous Learning Engine
          </h3>
          <p className="text-xs text-slate-400 mt-0.5">
            Evidence-backed 7-stage subsystem audit ladder, recurring failure &amp; regression
            memory, decision ledger, and owner-governed improvement backlog.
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
            onClick={() => loadOverview(windowDays)}
            disabled={loading}
            className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-slate-700 hover:border-slate-500 text-xs font-medium text-slate-200 disabled:opacity-50 whitespace-nowrap"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} aria-hidden="true" />
            Refresh
          </button>
        </div>
      </div>

      {error && (
        <div className="px-6 py-3 bg-rose-950/20 border-b border-rose-900/40 text-xs text-rose-300">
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
          {/* 1. Primary 4-KPI Summary Strip */}
          <div className="grid grid-cols-2 lg:grid-cols-4 divide-y sm:divide-y-0 sm:divide-x divide-slate-800">
            <div className="p-5 space-y-1">
              <div className="text-[11px] uppercase tracking-wider text-slate-400">
                Misleading-Green Alerts
              </div>
              <div
                className={`text-2xl font-bold font-mono tabular-nums ${
                  data.misleadingGreenCount > 0 ? 'text-amber-400' : 'text-emerald-400'
                }`}
              >
                {data.misleadingGreenCount}
              </div>
              <div className="text-xs text-slate-400 font-mono tabular-nums">
                {data.auditLadder.length} subsystems audited ({data.window})
              </div>
            </div>

            <div className="p-5 space-y-1">
              <div className="text-[11px] uppercase tracking-wider text-slate-400">
                Tracked Failures &amp; Regressions
              </div>
              <div className="text-2xl font-bold font-mono tabular-nums text-white">
                {data.failureMemory.totalTracked}
              </div>
              <div className="text-xs text-slate-400 font-mono tabular-nums">
                {data.failureMemory.activeRegressions > 0 ? (
                  <span className="text-rose-400 font-semibold">
                    {data.failureMemory.activeRegressions} regression(s)
                  </span>
                ) : (
                  '0 regressions'
                )}
                {' · '}
                {data.failureMemory.unresolvedRecurring} recurring · {data.failureMemory.fixedCount} fixed
              </div>
            </div>

            <div className="p-5 space-y-1">
              <div className="text-[11px] uppercase tracking-wider text-slate-400">
                Success &amp; Decision Ledger
              </div>
              <div className="text-2xl font-bold font-mono tabular-nums text-white">
                {data.successMemory.sampleSize} / {data.decisionLedger.sampleSize}
              </div>
              <div className="text-xs text-slate-400 font-mono tabular-nums">
                {data.decisionLedger.repeatCount} REPEAT · {data.decisionLedger.retiredCount} RETIRE
              </div>
            </div>

            <div className="p-5 space-y-1">
              <div className="text-[11px] uppercase tracking-wider text-slate-400">
                Improvement Backlog
              </div>
              <div className="text-2xl font-bold font-mono tabular-nums text-cyan-400">
                {data.improvementBacklog.openCount} open
              </div>
              <div className="text-xs text-slate-400 font-mono tabular-nums">
                {data.improvementBacklog.approvedCount} approved · {data.improvementBacklog.verifiedCount} verified
              </div>
            </div>
          </div>

          {/* 2. Smart Semantic Memory Search (gemini-embedding-2, server-side quota governed) */}
          <div className="p-6 bg-slate-950/50 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
                <Sparkles className="w-3.5 h-3.5 text-cyan-400" aria-hidden="true" />
                Semantic Memory Search &amp; Match (gemini-embedding-2)
              </h4>
              <span className="text-[11px] font-mono text-slate-500">
                Cosine similarity across failures, successes, decisions &amp; backlog · respects 5/day Gemini cap
              </span>
            </div>

            <form onSubmit={handleSemanticSearch} className="flex flex-col sm:flex-row gap-2">
              <div className="relative flex-1">
                <Search
                  className="w-3.5 h-3.5 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2"
                  aria-hidden="true"
                />
                <input
                  type="text"
                  value={searchQuery}
                  onChange={(e) => setSearchQuery(e.target.value)}
                  placeholder="Search failure patterns, decisions, or demand gaps by meaning..."
                  className="w-full pl-9 pr-3 py-2 rounded-lg bg-slate-900 border border-slate-800 text-xs text-slate-100 placeholder:text-slate-500 focus:outline-none focus:border-cyan-500"
                />
              </div>

              <label className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg border border-slate-800 bg-slate-900 hover:border-slate-600 text-xs text-slate-300 cursor-pointer whitespace-nowrap">
                <FileUp className="w-3.5 h-3.5 text-slate-400" aria-hidden="true" />
                {mediaAttachment ? mediaAttachment.name.slice(0, 18) : 'Attach Image/Audio'}
                <input
                  type="file"
                  accept="image/*,audio/*"
                  onChange={handleMediaFileChange}
                  className="sr-only"
                />
              </label>

              {mediaAttachment && (
                <button
                  type="button"
                  onClick={() => setMediaAttachment(null)}
                  className="px-2.5 py-2 rounded-lg border border-slate-800 text-xs text-slate-400 hover:text-slate-200 whitespace-nowrap"
                >
                  Clear File
                </button>
              )}

              <button
                type="submit"
                disabled={searching || (!searchQuery.trim() && !mediaAttachment)}
                className="px-4 py-2 rounded-lg bg-cyan-500 hover:bg-cyan-400 text-slate-950 text-xs font-bold disabled:opacity-50 whitespace-nowrap"
              >
                {searching ? 'Matching...' : 'Match Memory'}
              </button>
            </form>

            {searchError && (
              <div className="p-3 rounded-lg bg-rose-950/30 border border-rose-900/50 text-xs text-rose-300 font-mono">
                {searchError}
              </div>
            )}

            {searchResults && (
              <div className="rounded-lg border border-slate-800 bg-slate-900 divide-y divide-slate-800">
                <div className="px-4 py-2 flex items-center justify-between text-[11px] font-mono text-slate-400 bg-slate-950">
                  <span>
                    Model: {searchResults.model} · Ranked {searchResults.matches.length} of{' '}
                    {searchResults.totalCandidates} memory item(s)
                  </span>
                  {searchResults.quotaRemaining !== undefined && (
                    <span>Gemini quota left today: {searchResults.quotaRemaining}</span>
                  )}
                </div>
                {searchResults.matches.length === 0 ? (
                  <div className="px-4 py-3 text-xs text-slate-400">
                    INSUFFICIENT_DATA — no persisted memory records exist yet to rank.
                  </div>
                ) : (
                  searchResults.matches.map((m) => (
                    <div
                      key={`${m.kind}-${m.id}`}
                      className="px-4 py-2.5 flex flex-col sm:flex-row sm:items-center justify-between gap-2 text-xs"
                    >
                      <div className="space-y-0.5 min-w-0">
                        <div className="text-white font-semibold truncate">
                          <span className="text-cyan-400 uppercase font-mono text-[10px] mr-2">
                            {m.kind}
                          </span>
                          {m.title}
                        </div>
                        <div className="text-slate-400 truncate">{m.text}</div>
                      </div>
                      <div className="font-mono tabular-nums text-emerald-400 shrink-0">
                        {(m.similarity * 100).toFixed(1)}% match
                      </div>
                    </div>
                  ))
                )}
              </div>
            )}
          </div>

          {/* 3. Misleading-Green Warnings */}
          {allMisleadingWarnings.length > 0 && (
            <div className="px-6 py-4 bg-amber-950/15 space-y-2">
              <h4 className="text-xs font-bold uppercase tracking-wider text-amber-300 flex items-center gap-1.5">
                <AlertTriangle className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />
                Misleading-Green Audit Warnings ({allMisleadingWarnings.length})
              </h4>
              <ul className="space-y-1 text-xs text-amber-200/90">
                {allMisleadingWarnings.map((item, idx) => (
                  <li key={`${item.subsystem}-${idx}`} className="font-mono text-[11px]">
                    • {item.warning}
                  </li>
                ))}
              </ul>
            </div>
          )}

          {/* 4. 7-Stage Subsystem Audit Ladder */}
          <div className="p-6 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-xs font-bold uppercase tracking-wider text-slate-300">
                7-Stage Subsystem Audit Ladder (Zero False Greens)
              </h4>
              <span className="text-[11px] font-mono text-slate-400">
                CONFIGURED → AUTHENTICATED → READY → EXECUTED → DELIVERED → ATTRIBUTED → PAID
              </span>
            </div>

            <div className="overflow-x-auto border border-slate-800 rounded-lg">
              <table className="w-full text-xs text-left">
                <thead className="bg-slate-950 text-slate-400 uppercase text-[10px] tracking-wider border-b border-slate-800">
                  <tr>
                    <th className="py-2.5 px-3">Subsystem</th>
                    {LADDER_STAGES.map((stage) => (
                      <th key={stage} className="py-2.5 px-2 text-center">
                        {stage.slice(0, 4)}
                      </th>
                    ))}
                    <th className="py-2.5 px-3">Last Proven</th>
                    <th className="py-2.5 px-3 text-right">Sample</th>
                    <th className="py-2.5 px-3">Evidence Source</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-slate-800/80">
                  {data.auditLadder.map((row) => (
                    <tr key={row.subsystem} className="hover:bg-slate-800/30">
                      <td className="py-2.5 px-3 font-medium text-white whitespace-nowrap">
                        {row.label}
                      </td>
                      {LADDER_STAGES.map((stage) => (
                        <td key={stage} className="py-2.5 px-2 text-center font-mono">
                          {row.stages[stage] ? (
                            <span className="text-emerald-400 font-bold" title={`${stage}: PROVEN`}>
                              ●
                            </span>
                          ) : (
                            <span className="text-slate-700" title={`${stage}: NOT PROVEN`}>
                              ○
                            </span>
                          )}
                        </td>
                      ))}
                      <td
                        className={`py-2.5 px-3 font-mono text-[11px] whitespace-nowrap ${
                          row.misleadingGreenWarnings.length > 0
                            ? 'text-amber-400 font-semibold'
                            : row.lastProvenStage === 'PAID' || row.lastProvenStage === 'ATTRIBUTED'
                              ? 'text-emerald-400 font-semibold'
                              : 'text-slate-300'
                        }`}
                      >
                        {row.lastProvenStage}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono tabular-nums text-slate-300 whitespace-nowrap">
                        {row.sampleStatus === 'OBSERVED'
                          ? `n=${row.sampleSize}`
                          : 'INSUFFICIENT_DATA'}
                      </td>
                      <td className="py-2.5 px-3 text-slate-400 font-mono text-[11px] max-w-[240px] truncate">
                        {row.evidenceSource}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>

          {/* 5. Prioritized Improvement Backlog (Owner Governed) */}
          <div className="p-6 space-y-3">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <h4 className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
                <ClipboardCheck className="w-3.5 h-3.5 text-cyan-400" aria-hidden="true" />
                Actionable Improvement Backlog ({data.improvementBacklog.items.length})
              </h4>
              <span className="text-[11px] text-slate-400">
                Owner approval required — zero autonomous unreviewed mutations
              </span>
            </div>

            {data.improvementBacklog.items.length === 0 ? (
              <div className="p-5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-400">
                INSUFFICIENT_DATA — no recurring failures, stalled subsystems, or unmet demand gaps detected yet.
              </div>
            ) : (
              <div className="divide-y divide-slate-800 border border-slate-800 rounded-lg bg-slate-950/60">
                {data.improvementBacklog.items.map((item) => (
                  <div
                    key={item.id}
                    className="p-4 flex flex-col lg:flex-row lg:items-center justify-between gap-3 text-xs"
                  >
                    <div className="space-y-1 min-w-0">
                      <div className="flex flex-wrap items-center gap-2 font-mono text-[11px]">
                        <span className={PRIORITY_CLASS[item.priority]}>{item.priority}</span>
                        <span className="text-slate-500">·</span>
                        <span className="text-slate-300">{item.domain}</span>
                        <span className="text-slate-500">·</span>
                        <span className="text-slate-400">
                          Impact {item.businessImpact} / Effort {item.effort} / Status{' '}
                          <strong className="text-white">{item.status}</strong>
                        </span>
                      </div>
                      <div className="text-white font-semibold">{item.problem}</div>
                      <div className="text-slate-400">
                        <span className="text-slate-500">Evidence:</span> {item.evidence} ·{' '}
                        <span className="text-slate-500">Acceptance:</span> {item.acceptanceCriteria}
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      {item.status !== 'APPROVED' && item.status !== 'VERIFIED' && (
                        <button
                          type="button"
                          disabled={mutatingId === item.id}
                          onClick={() => handleImprovementAction(item.id, 'APPROVED')}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-emerald-700/60 hover:border-emerald-500 text-emerald-300 text-xs font-medium disabled:opacity-50 whitespace-nowrap"
                        >
                          <CheckCircle2 className="w-3.5 h-3.5" aria-hidden="true" />
                          Approve
                        </button>
                      )}
                      {item.status !== 'VERIFIED' && (
                        <button
                          type="button"
                          disabled={mutatingId === item.id}
                          onClick={() => handleImprovementAction(item.id, 'VERIFIED')}
                          className="px-2.5 py-1.5 rounded border border-cyan-700/60 hover:border-cyan-500 text-cyan-300 text-xs font-medium disabled:opacity-50 whitespace-nowrap"
                        >
                          Verify
                        </button>
                      )}
                      {item.status !== 'REJECTED' && (
                        <button
                          type="button"
                          disabled={mutatingId === item.id}
                          onClick={() => handleImprovementAction(item.id, 'REJECTED')}
                          className="inline-flex items-center gap-1 px-2.5 py-1.5 rounded border border-slate-700 hover:border-rose-500 text-slate-300 hover:text-rose-300 text-xs font-medium disabled:opacity-50 whitespace-nowrap"
                        >
                          <XCircle className="w-3.5 h-3.5" aria-hidden="true" />
                          Reject
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>

          {/* 6. Failure Memory & Recurring Root-Cause Grouping */}
          <div className="p-6 space-y-3">
            <h4 className="text-xs font-bold uppercase tracking-wider text-slate-300 flex items-center gap-1.5">
              <ShieldAlert className="w-3.5 h-3.5 text-rose-400" aria-hidden="true" />
              Failure Memory &amp; Regression Guard ({data.failureMemory.totalTracked})
            </h4>

            {data.failureMemory.items.length === 0 ? (
              <div className="p-5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-400">
                INSUFFICIENT_DATA (n=0) — no workflow or integration failures recorded yet.
              </div>
            ) : (
              <div className="overflow-x-auto border border-slate-800 rounded-lg">
                <table className="w-full text-xs text-left">
                  <thead className="bg-slate-950 text-slate-400 uppercase text-[10px] tracking-wider border-b border-slate-800">
                    <tr>
                      <th className="py-2.5 px-3">Subsystem / Workflow</th>
                      <th className="py-2.5 px-3">Root Cause</th>
                      <th className="py-2.5 px-3 text-right">Count</th>
                      <th className="py-2.5 px-3">Severity</th>
                      <th className="py-2.5 px-3">Verification</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-slate-800/80">
                    {data.failureMemory.items.map((f) => (
                      <tr key={f.failureId} className="hover:bg-slate-800/30">
                        <td className="py-2.5 px-3 font-mono text-white whitespace-nowrap">
                          {f.subsystem} / {f.workflow}
                        </td>
                        <td className="py-2.5 px-3 text-slate-300 max-w-md truncate">
                          {f.rootCause}
                        </td>
                        <td className="py-2.5 px-3 text-right font-mono tabular-nums text-white">
                          {f.recurrenceCount}×
                        </td>
                        <td
                          className={`py-2.5 px-3 font-mono text-[11px] ${
                            f.severity === 'CRITICAL'
                              ? 'text-rose-400 font-bold'
                              : f.severity === 'HIGH'
                                ? 'text-amber-400'
                                : 'text-slate-300'
                          }`}
                        >
                          {f.severity}
                        </td>
                        <td
                          className={`py-2.5 px-3 font-mono text-[11px] whitespace-nowrap ${
                            f.verificationStatus === 'REGRESSION_DETECTED'
                              ? 'text-rose-400 font-bold'
                              : f.verificationStatus === 'VERIFIED' || f.verificationStatus === 'FIXED'
                                ? 'text-emerald-400'
                                : 'text-amber-300'
                          }`}
                        >
                          {f.verificationStatus}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </div>

          {/* 7. Success Memory & Decision Ledger */}
          <div className="p-6 grid grid-cols-1 lg:grid-cols-2 gap-6">
            {/* Success Memory */}
            <div className="space-y-3">
              <h4 className="text-xs font-bold uppercase tracking-wider text-slate-300">
                Proven Success Memory ({data.successMemory.sampleSize})
              </h4>
              {data.successMemory.items.length === 0 ? (
                <div className="p-5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-400">
                  INSUFFICIENT_DATA (n=0) — completed commercial runs will appear here automatically.
                </div>
              ) : (
                <div className="overflow-x-auto border border-slate-800 rounded-lg">
                  <table className="w-full text-xs text-left">
                    <thead className="bg-slate-950 text-slate-400 uppercase text-[10px] tracking-wider border-b border-slate-800">
                      <tr>
                        <th className="py-2 px-3">Workflow / Domain</th>
                        <th className="py-2 px-3 text-right">Delivered</th>
                        <th className="py-2 px-3 text-right">Rev ₹</th>
                        <th className="py-2 px-3">Confidence</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-slate-800/80 font-mono tabular-nums">
                      {data.successMemory.items.slice(0, 8).map((s) => (
                        <tr key={s.successId} className="hover:bg-slate-800/30">
                          <td className="py-2 px-3 font-sans text-white truncate max-w-[180px]">
                            {s.workflowOrCampaign}
                            <div className="text-[10px] font-mono text-slate-500">
                              {s.domain} · {s.segment}
                            </div>
                          </td>
                          <td className="py-2 px-3 text-right text-slate-200">{s.delivered}</td>
                          <td className="py-2 px-3 text-right text-emerald-400">
                            {formatINR(s.approvedRevenueINR)}
                          </td>
                          <td className="py-2 px-3 text-[11px] text-slate-300">
                            {s.confidence} (n={s.sampleSize})
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>

            {/* Decision Ledger */}
            <div className="space-y-3">
              <div className="flex items-center justify-between gap-2">
                <h4 className="text-xs font-bold uppercase tracking-wider text-slate-300">
                  Decision Ledger ({data.decisionLedger.sampleSize})
                </h4>
                <button
                  type="button"
                  onClick={() => setShowDecisionForm((prev) => !prev)}
                  className="px-2.5 py-1 rounded border border-slate-700 hover:border-slate-500 text-xs text-slate-200 whitespace-nowrap"
                >
                  {showDecisionForm ? 'Cancel' : 'Log Decision'}
                </button>
              </div>

              {showDecisionForm && (
                <form
                  onSubmit={handleSaveDecision}
                  className="p-4 rounded-lg bg-slate-950 border border-slate-800 space-y-2.5 text-xs"
                >
                  <input
                    type="text"
                    required
                    value={decisionText}
                    onChange={(e) => setDecisionText(e.target.value)}
                    placeholder="Decision taken (e.g., Tighten skincare alert budget filter to ₹599)"
                    className="w-full px-3 py-1.5 rounded bg-slate-900 border border-slate-800 text-white placeholder:text-slate-500"
                  />
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
                    <input
                      type="text"
                      value={evidenceText}
                      onChange={(e) => setEvidenceText(e.target.value)}
                      placeholder="Evidence used (table / metric)"
                      className="px-3 py-1.5 rounded bg-slate-900 border border-slate-800 text-white placeholder:text-slate-500"
                    />
                    <input
                      type="text"
                      value={expectedOutcome}
                      onChange={(e) => setExpectedOutcome(e.target.value)}
                      placeholder="Expected outcome"
                      className="px-3 py-1.5 rounded bg-slate-900 border border-slate-800 text-white placeholder:text-slate-500"
                    />
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-2">
                    <input
                      type="text"
                      value={actualOutcome}
                      onChange={(e) => setActualOutcome(e.target.value)}
                      placeholder="Actual outcome (optional)"
                      className="sm:col-span-2 px-3 py-1.5 rounded bg-slate-900 border border-slate-800 text-white placeholder:text-slate-500"
                    />
                    <select
                      value={verdict}
                      onChange={(e) => setVerdict(e.target.value as DecisionVerdict)}
                      className="px-3 py-1.5 rounded bg-slate-900 border border-slate-800 text-white font-mono"
                    >
                      <option value="PENDING">PENDING</option>
                      <option value="REPEAT">REPEAT</option>
                      <option value="MODIFY">MODIFY</option>
                      <option value="RETIRE">RETIRE</option>
                    </select>
                  </div>
                  <div className="flex justify-end">
                    <button
                      type="submit"
                      disabled={savingDecision}
                      className="px-3 py-1.5 rounded bg-cyan-500 hover:bg-cyan-400 text-slate-950 font-bold disabled:opacity-50"
                    >
                      {savingDecision ? 'Saving...' : 'Save Decision'}
                    </button>
                  </div>
                </form>
              )}

              {data.decisionLedger.items.length === 0 ? (
                <div className="p-5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-400">
                  INSUFFICIENT_DATA (n=0) — log owner or experiment decisions here so RETIRE verdicts are never re-proposed.
                </div>
              ) : (
                <div className="divide-y divide-slate-800 border border-slate-800 rounded-lg bg-slate-950/60">
                  {data.decisionLedger.items.slice(0, 8).map((d) => (
                    <div key={d.decisionId} className="px-4 py-3 space-y-1 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <span className="font-semibold text-white">{d.decision}</span>
                        <span className={`font-mono text-[11px] shrink-0 ${VERDICT_CLASS[d.verdict]}`}>
                          {d.verdict}
                        </span>
                      </div>
                      <div className="text-slate-400">
                        Evidence: {d.evidenceUsed}
                        {d.actualOutcome ? ` · Outcome: ${d.actualOutcome}` : ''}
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </div>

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
