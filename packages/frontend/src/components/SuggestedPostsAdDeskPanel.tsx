import React, { useEffect, useState } from 'react';
import { Check, ShieldAlert, X } from 'lucide-react';

interface SuggestedPostItem {
  id: string;
  suggestedPostId: string;
  chatId: string;
  text: string;
  currency: 'XTR' | 'TON' | 'INR';
  amount: number;
  status: string;
  policyReasons: string[];
}

interface AdDeskProgress {
  verifiedMemberCount: number;
  minMembers: number;
  snapshotDays: number;
  minSnapshotDays: number;
  attributableClicks: number;
  minClicks: number;
}

export const SuggestedPostsAdDeskPanel: React.FC = () => {
  const [featureFlagActive, setFeatureFlagActive] = useState(false);
  const [adDeskStatus, setAdDeskStatus] = useState<'ELIGIBLE' | 'BASELINE_BUILDING'>('BASELINE_BUILDING');
  const [adDeskProgress, setAdDeskProgress] = useState<AdDeskProgress | null>(null);
  const [capabilities, setCapabilities] = useState<{ ready: boolean; status: string; missingRights: string[] } | null>(null);
  const [items, setItems] = useState<SuggestedPostItem[]>([]);
  const [busyId, setBusyId] = useState<string | null>(null);

  const loadQueue = () => {
    fetch('/api/v1/owner/suggested-posts', { credentials: 'include' })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        if (j?.success) {
          setFeatureFlagActive(Boolean(j.featureFlagActive));
          setAdDeskStatus(j.adDeskStatus === 'ELIGIBLE' ? 'ELIGIBLE' : 'BASELINE_BUILDING');
          setAdDeskProgress(j.adDeskProgress || null);
          setCapabilities(j.capabilities || null);
          setItems(Array.isArray(j.items) ? j.items : []);
        }
      })
      .catch(() => {});
  };

  useEffect(() => {
    loadQueue();
  }, []);

  if (!featureFlagActive && items.length === 0 && !adDeskProgress) {
    return null;
  }

  const handleAction = async (item: SuggestedPostItem, action: 'approve' | 'decline') => {
    setBusyId(item.suggestedPostId);
    try {
      await fetch(`/api/v1/owner/suggested-posts/${encodeURIComponent(item.suggestedPostId)}/${action}`, {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chatId: item.chatId })
      });
      loadQueue();
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="p-6 rounded-xl bg-slate-900 border border-slate-800 space-y-4 shadow-sm">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        <div>
          <h3 className="font-bold text-sm text-white">Telegram Suggested Posts Ad Desk (Feature-Flagged L0/L1)</h3>
          <p className="text-xs text-slate-400">
            Policy violations (missing #Ad/#Sponsored, blocked domains, crypto/medical claims) auto-decline; clean offers queue here.
          </p>
        </div>
        {capabilities && (
          <span
            className={`px-2.5 py-1 rounded text-[11px] font-bold border ${
              capabilities.ready
                ? 'bg-emerald-500/10 text-emerald-300 border-emerald-500/30'
                : 'bg-amber-500/10 text-amber-300 border-amber-500/30'
            }`}
          >
            {capabilities.status}
          </span>
        )}
      </div>

      {!featureFlagActive && adDeskProgress && (
        <div className="p-3 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-300 flex flex-wrap items-center justify-between gap-2">
          <span className="font-semibold text-amber-300">{adDeskStatus}: Sponsorship Ad Desk Locked Until Baseline Threshold Met</span>
          <span className="text-slate-400">
            Members: {adDeskProgress.verifiedMemberCount}/{adDeskProgress.minMembers} · Snapshot Days: {adDeskProgress.snapshotDays}/{adDeskProgress.minSnapshotDays} · Clicks: {adDeskProgress.attributableClicks}/{adDeskProgress.minClicks}
          </span>
        </div>
      )}

      {capabilities && !capabilities.ready && (
        <div className="p-3 rounded-lg bg-amber-950/30 border border-amber-500/30 text-xs text-amber-200 flex items-center gap-2">
          <ShieldAlert className="w-4 h-4 shrink-0 text-amber-400" />
          <span>
            Missing admin rights: {capabilities.missingRights.join(', ')}. Grant rights in Telegram channel settings before approving.
          </span>
        </div>
      )}

      {items.length === 0 ? (
        <div className="text-xs text-slate-400 py-2">No suggested posts queued yet.</div>
      ) : (
        <div className="space-y-2.5">
          {items.map((item) => (
            <div key={item.id} className="p-3.5 rounded-lg bg-slate-950 border border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="space-y-1">
                <div className="flex items-center gap-2 text-xs">
                  <span className="font-bold text-cyan-300">
                    {item.amount} {item.currency}
                  </span>
                  <span className="px-2 py-0.5 rounded bg-slate-800 text-slate-300 text-[10px] font-semibold">
                    {item.status}
                  </span>
                </div>
                <p className="text-xs text-slate-200 line-clamp-2">{item.text}</p>
                {item.policyReasons?.length > 0 && (
                  <p className="text-[11px] text-rose-300">Policy: {item.policyReasons.join(', ')}</p>
                )}
              </div>
              {item.status === 'PENDING_OWNER_APPROVAL' && (
                <div className="flex items-center gap-2 shrink-0">
                  <button
                    type="button"
                    disabled={busyId === item.suggestedPostId}
                    onClick={() => handleAction(item, 'approve')}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded bg-emerald-600 hover:bg-emerald-500 text-white text-xs font-bold disabled:opacity-50"
                  >
                    <Check className="w-3.5 h-3.5" />
                    <span>Approve</span>
                  </button>
                  <button
                    type="button"
                    disabled={busyId === item.suggestedPostId}
                    onClick={() => handleAction(item, 'decline')}
                    className="inline-flex items-center gap-1 px-3 py-1.5 rounded bg-rose-600 hover:bg-rose-500 text-white text-xs font-bold disabled:opacity-50"
                  >
                    <X className="w-3.5 h-3.5" />
                    <span>Decline</span>
                  </button>
                </div>
              )}
            </div>
          ))}
        </div>
      )}
    </div>
  );
};
