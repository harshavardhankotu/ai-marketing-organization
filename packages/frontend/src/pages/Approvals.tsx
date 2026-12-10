import React, { useState } from 'react';
import {
  CheckSquare,
  CheckCircle2,
  AlertTriangle,
  Sparkles,
  AlertCircle,
  ShieldCheck
} from 'lucide-react';
import { api } from '../services/api.js';

interface ApprovalsProps {
  approvals: any[];
  onResolve: (data: { requestId: string; action: 'APPROVE' | 'REJECT' | 'REQUEST_CHANGES'; feedbackNotes?: string }) => Promise<void>;
  onRefresh?: () => Promise<void> | void;
}

export const Approvals: React.FC<ApprovalsProps> = ({ approvals, onResolve, onRefresh }) => {
  const [feedbackNotes, setFeedbackNotes] = useState<Record<string, string>>({});
  const [loadingId, setLoadingId] = useState<string | null>(null);
  const [isHarvesting, setIsHarvesting] = useState<boolean>(false);
  const [harvestMsg, setHarvestMsg] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  const isBusy = Boolean(loadingId) || isHarvesting;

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
      setHarvestMsg('Full autonomous cycle executed! Multi-sector Cuelinks campaigns and hubs refreshed.');
      await onRefresh?.();
    } catch (err: any) {
      setActionError(`Cycle trigger failed: ${err?.data?.error || err?.message || 'Unknown error'}`);
    } finally {
      setIsHarvesting(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-extrabold text-white flex items-center gap-2">
            <CheckSquare className="w-5 h-5 text-cyan-400" />
            Policy Governance &amp; Approval Queue
          </h2>
          <p className="text-slate-400 text-xs mt-1">
            Internal policy state transitions only. Outbound cold email and WhatsApp sends are permanently retired — no approval button can trigger an automated outbound email.
          </p>
        </div>

        <button
          onClick={handleRunFullCycle}
          disabled={isHarvesting}
          className="px-4 py-2.5 rounded-xl text-xs font-bold text-white bg-gradient-to-r from-cyan-600 via-indigo-600 to-purple-600 hover:from-cyan-500 hover:to-purple-500 shadow-md shadow-cyan-600/25 disabled:opacity-50 transition-all flex items-center gap-2 shrink-0 self-start sm:self-auto"
        >
          <Sparkles className="w-4 h-4 text-amber-300" />
          <span>{isHarvesting ? 'Running Full Autonomous Cycle...' : 'Run Full Autonomous Cycle Now'}</span>
        </button>
      </div>

      {/* Zero-Outreach Guardrail Notice */}
      <div className="p-4 rounded-xl bg-emerald-950/20 border border-emerald-500/30 text-xs text-emerald-200 flex items-start gap-2.5">
        <ShieldCheck className="w-4 h-4 text-emerald-400 shrink-0 mt-0.5" />
        <div>
          <span className="font-bold text-emerald-300">Zero Cold Outreach Policy Active:</span>{' '}
          Outbound cold email dispatch has been permanently removed from the Owner Console. Approvals strictly control safe internal policy state transitions (e.g., compliance gates, experiments, and catalog rules).
        </div>
      </div>

      {harvestMsg && (
        <div className="p-3.5 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 text-xs flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 text-emerald-400 shrink-0" />
          <span>{harvestMsg}</span>
        </div>
      )}

      {actionError && (
        <div className="p-3.5 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs flex items-center gap-2">
          <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
          <span>{actionError}</span>
        </div>
      )}

      {/* System Policy Approvals List */}
      <div className="space-y-4">
        {approvals.length === 0 ? (
          <div className="p-12 text-center rounded-2xl bg-slate-900/60 border border-slate-800 space-y-3">
            <CheckCircle2 className="w-10 h-10 text-emerald-400 mx-auto" />
            <h3 className="text-sm font-bold text-white">No Pending Policy Approvals</h3>
            <p className="text-slate-400 text-xs max-w-sm mx-auto">
              All autonomous inbound commerce, Cuelinks sync, and sector hub workflows are operating inside safe policy boundaries.
            </p>
          </div>
        ) : (
          approvals.map((req: any) => (
            <div key={req.id} className="p-6 rounded-xl bg-slate-900 border border-slate-800 space-y-4 shadow-sm">
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="font-bold text-sm text-white">{req.title}</span>
                  <span className="px-2 py-0.5 rounded text-[11px] font-bold bg-amber-500/10 text-amber-400 border border-amber-500/30">
                    {req.status}
                  </span>
                </div>

                <div className="flex items-center gap-2">
                  <span className="text-xs text-slate-400 font-semibold">Risk Score:</span>
                  <span className={`px-2 py-0.5 rounded text-xs font-extrabold ${
                    req.risk_score >= 60 ? 'bg-rose-500/20 text-rose-300 border border-rose-500/40' : 'bg-slate-800 text-slate-300'
                  }`}>
                    {req.risk_score} / 100
                  </span>
                </div>
              </div>

              <p className="text-xs text-slate-300 leading-relaxed">{req.description}</p>

              {/* Risk Factors */}
              {req.risk_factors && req.risk_factors.length > 0 && (
                <div className="p-3.5 rounded-lg bg-slate-850 border border-slate-800 text-xs space-y-1.5">
                  <span className="text-slate-400 font-semibold block text-[11px] flex items-center gap-1.5">
                    <AlertTriangle className="w-3.5 h-3.5 text-amber-400" />
                    Triggered Risk Factors:
                  </span>
                  <ul className="list-disc list-inside space-y-0.5 text-slate-300 text-[11px]">
                    {req.risk_factors.map((factor: string, idx: number) => (
                      <li key={idx}>{factor}</li>
                    ))}
                  </ul>
                </div>
              )}

              {/* Guard resolution controls to PENDING only */}
              {req.status === 'PENDING' && (
                <div className="pt-2 flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-t border-slate-800">
                  <input
                    type="text"
                    placeholder="Optional policy review note..."
                    value={feedbackNotes[req.id] || ''}
                    onChange={(e) => setFeedbackNotes({ ...feedbackNotes, [req.id]: e.target.value })}
                    className="bg-slate-950 border border-slate-700 rounded-lg px-3 py-1.5 text-xs text-white placeholder-slate-500 flex-1"
                  />

                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      onClick={() => handleAction(req.id, 'REJECT')}
                      disabled={isBusy}
                      className="px-3.5 py-1.5 rounded-lg bg-rose-500/10 hover:bg-rose-500/20 border border-rose-500/30 text-rose-400 font-bold text-xs transition-colors disabled:opacity-50"
                    >
                      Reject Policy
                    </button>
                    <button
                      type="button"
                      onClick={() => handleAction(req.id, 'APPROVE')}
                      disabled={isBusy}
                      className="px-4 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-bold text-xs flex items-center gap-1.5 shadow-sm transition-all disabled:opacity-50"
                    >
                      <CheckCircle2 className="w-3.5 h-3.5" />
                      Approve Policy State
                    </button>
                  </div>
                </div>
              )}
            </div>
          ))
        )}
      </div>
    </div>
  );
};