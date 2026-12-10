import React, { useState, useEffect, useCallback } from 'react';
import { Activity as ActivityIcon, Bot, User, Clock, AlertCircle, RefreshCw } from 'lucide-react';
import { api } from '../services/api.js';

interface ActivityProps {
  logs: any[];
  sectionState?: { status: string; updatedAt: string | null; error: string | null };
  onRetryLoad?: () => void;
}

export const Activity: React.FC<ActivityProps> = ({ logs: propLogs, sectionState, onRetryLoad }) => {
  const [liveLogs, setLiveLogs] = useState<any[]>(propLogs || []);
  const [automationLogs, setAutomationLogs] = useState<any[]>([]);
  const [loading, setLoading] = useState<boolean>(true);
  const [loadErrors, setLoadErrors] = useState<string[]>([]);
  const [updatedAt, setUpdatedAt] = useState<string | null>(sectionState?.updatedAt || null);

  const loadActivityTrail = useCallback(async () => {
    setLoading(true);
    const errors: string[] = [];
    const tasks: Array<Promise<any>> = [api.getOwnerAutomation()];
    const fetchActivity = !propLogs || propLogs.length === 0;
    if (fetchActivity) {
      tasks.unshift(api.getActivity());
    }

    const settled = await Promise.allSettled(tasks);
    if (fetchActivity) {
      const actRes = settled[0];
      if (actRes.status === 'fulfilled') {
        setLiveLogs(Array.isArray(actRes.value?.data) ? actRes.value.data : []);
      } else {
        errors.push(`Activity log: ${(actRes.reason as any)?.message || 'request failed'}`);
      }
      const autoRes = settled[1];
      if (autoRes.status === 'fulfilled') {
        setAutomationLogs(Array.isArray(autoRes.value?.data?.recentLogs) ? autoRes.value.data.recentLogs : []);
      } else {
        errors.push(`Automation log: ${(autoRes.reason as any)?.message || 'request failed'}`);
      }
    } else {
      setLiveLogs(propLogs);
      const autoRes = settled[0];
      if (autoRes.status === 'fulfilled') {
        setAutomationLogs(Array.isArray(autoRes.value?.data?.recentLogs) ? autoRes.value.data.recentLogs : []);
      } else {
        errors.push(`Automation log: ${(autoRes.reason as any)?.message || 'request failed'}`);
      }
    }

    setLoadErrors(errors);
    setUpdatedAt(new Date().toISOString());
    setLoading(false);
  }, [propLogs]);

  useEffect(() => {
    void loadActivityTrail();
  }, [loadActivityTrail]);

  const combinedErrors = [
    ...(sectionState?.error ? [`Activity feed: ${sectionState.error}`] : []),
    ...loadErrors
  ];
  const displayLogs = liveLogs.length > 0 ? liveLogs : automationLogs;

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h2 className="text-xl font-extrabold text-white flex items-center gap-2">
            <ActivityIcon className="w-5 h-5 text-cyan-400" />
            Autonomous Organization Activity Trail
          </h2>
          <p className="text-slate-400 text-xs mt-1">
            Every meaningful agent action, supervisor check, and workflow transition is audited and persisted.
          </p>
        </div>
        <div className="flex items-center gap-2">
          {updatedAt && (
            <span className="text-[11px] font-mono text-slate-500">
              Updated {new Date(updatedAt).toLocaleTimeString()}
            </span>
          )}
          <button
            type="button"
            onClick={() => {
              void loadActivityTrail();
              onRetryLoad?.();
            }}
            disabled={loading}
            className="px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-slate-200 border border-slate-700 text-xs font-semibold flex items-center gap-1.5 disabled:opacity-50"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${loading ? 'animate-spin' : ''}`} />
            Refresh
          </button>
        </div>
      </div>

      {combinedErrors.length > 0 && (
        <div className="p-4 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-200 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-start gap-2">
            <AlertCircle className="w-4 h-4 text-rose-400 shrink-0 mt-0.5" />
            <div>
              <div className="font-bold text-rose-300">Activity API error — unable to verify full activity history</div>
              <div className="text-[11px] font-mono mt-0.5">{combinedErrors.join(' | ')}</div>
            </div>
          </div>
          <button
            type="button"
            onClick={() => {
              void loadActivityTrail();
              onRetryLoad?.();
            }}
            className="px-3 py-1.5 rounded-lg bg-rose-500/20 hover:bg-rose-500/30 border border-rose-400/40 text-rose-100 font-bold text-xs shrink-0 self-start sm:self-auto"
          >
            Retry
          </button>
        </div>
      )}

      <div className="p-6 rounded-xl bg-slate-900 border border-slate-800 shadow-sm space-y-4">
        {loading && displayLogs.length === 0 ? (
          <div className="p-10 text-center text-slate-400 text-xs">Loading live activity trail...</div>
        ) : displayLogs.length === 0 && combinedErrors.length > 0 ? (
          <div className="p-10 text-center rounded-2xl bg-slate-900/60 border border-rose-500/20 space-y-2">
            <AlertCircle className="w-8 h-8 text-rose-400 mx-auto" />
            <h3 className="text-sm font-bold text-white">Activity Unavailable Due to API Error</h3>
            <p className="text-slate-400 text-xs max-w-sm mx-auto">
              Use Retry above once the backend connection is restored.
            </p>
          </div>
        ) : displayLogs.length === 0 ? (
          <div className="p-12 text-center rounded-2xl bg-slate-900/60 border border-slate-800 space-y-3">
            <Clock className="w-10 h-10 text-slate-600 mx-auto" />
            <h3 className="text-sm font-bold text-white">No Recent Activity Recorded</h3>
            <p className="text-slate-400 text-xs max-w-sm mx-auto">
              Workflow executions and agent decisions will appear here in real-time as autonomous cycles run.
            </p>
          </div>
        ) : (
          <div className="space-y-3">
            {displayLogs.map((log: any, idx: number) => (
              <div key={log.id || `act_${idx}`} className="p-3.5 rounded-lg bg-slate-850 border border-slate-800 flex items-start gap-3 text-xs">
                <div className="p-2 rounded-lg bg-slate-800 text-cyan-400 shrink-0 mt-0.5">
                  {log.actor_type === 'USER' ? <User className="w-4 h-4" /> : <Bot className="w-4 h-4" />}
                </div>

                <div className="flex-1 space-y-1">
                  <div className="flex items-center justify-between">
                    <div className="flex items-center gap-2">
                      <span className="font-bold text-slate-100">
                        {String(log.action || log.workflow_id || 'EXECUTE_WORKFLOW').replace(/_/g, ' ')}
                      </span>
                      <span className="px-1.5 py-0.5 rounded text-[10px] font-mono bg-slate-800 text-slate-400">
                        {log.actor_id || log.status || 'SYSTEM'}
                      </span>
                    </div>
                    <span className="text-[11px] text-slate-500 font-mono">
                      {new Date(log.created_at || log.started_at || Date.now()).toLocaleTimeString()}
                    </span>
                  </div>

                  <div className="text-slate-400 text-[11px]">
                    Target: <span className="text-slate-300 font-mono">{log.entity_type || 'WORKFLOW'} ({log.entity_id || log.workflow_id || 'cron'})</span>
                  </div>

                  {(log.details || log.findings_summary) && (
                    <div className="p-2 rounded bg-slate-900/60 font-mono text-[10px] text-slate-400">
                      {typeof (log.details || log.findings_summary) === 'object' ? JSON.stringify(log.details || log.findings_summary) : String(log.findings_summary || log.details)}
                    </div>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};