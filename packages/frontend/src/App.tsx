import React, { useState, useEffect, useRef, useCallback } from 'react';
import { Sidebar, NavTab } from './components/layout/Sidebar.js';
import { Navbar } from './components/layout/Navbar.js';
import { KillSwitchModal } from './components/layout/KillSwitchModal.js';
import { Dashboard } from './pages/Dashboard.js';
import { Revenue } from './pages/Revenue.js';
import { CustomerJourney } from './pages/CustomerJourney.js';
import { PublicBookingPage } from './pages/PublicBookingPage.js';
import { UniversalFunnelPage } from './pages/UniversalFunnelPage.js';
import { Agents } from './pages/Agents.js';
import { Campaigns } from './pages/Campaigns.js';
import { ContentStudio } from './pages/ContentStudio.js';
import { Research } from './pages/Research.js';
import { Analytics } from './pages/Analytics.js';
import { Experiments } from './pages/Experiments.js';
import { Evolution } from './pages/Evolution.js';
import { Approvals } from './pages/Approvals.js';
import { Activity } from './pages/Activity.js';
import { Simulation } from './pages/Simulation.js';
import { Settings } from './pages/Settings.js';
import { HealthStatusCard } from './components/common/HealthStatusCard.js';
import { BusinessOnboarding } from './components/onboarding/BusinessOnboarding.js';
import { OwnerLogin } from './components/auth/OwnerLogin.js';
import { PublicCompliancePage } from './pages/PublicCompliancePage.js';
import { PublicOfferPage } from './pages/PublicOfferPage.js';
import { PublicDemoPage } from './pages/PublicDemoPage.js';
import { PublicDealsPage } from './pages/PublicDealsPage.js';
import { PublicComparisonPage } from './pages/PublicComparisonPage.js';
import { api, onUnauthorized } from './services/api.js';
import { AGENT_REGISTRY } from './services/seed-defaults.js';

export type AuthState = 'BOOTING' | 'AUTHENTICATED' | 'UNAUTHENTICATED';

export interface SectionLoadState {
  status: 'loading' | 'ok' | 'error' | 'stale';
  updatedAt: string | null;
  error: string | null;
}

export const App: React.FC = () => {
  const [authState, setAuthState] = useState<AuthState>('BOOTING');
  const [currentTab, setCurrentTab] = useState<NavTab>('dashboard');
  const [loading, setLoading] = useState<boolean>(true);
  const [isCycleRunning, setIsCycleRunning] = useState<boolean>(false);
  const [isKillModalOpen, setIsKillModalOpen] = useState<boolean>(false);
  const [cycleError, setCycleError] = useState<string | null>(null);

  // Core domain states populated strictly from the authenticated backend
  const [business, setBusiness] = useState<any>(null);
  const [goals, setGoals] = useState<any[]>([]);
  const [agents, setAgents] = useState<any[]>(AGENT_REGISTRY);
  const [campaigns, setCampaigns] = useState<any[]>([]);
  const [contentAssets, setContentAssets] = useState<any[]>([]);
  const [researchFindings, setResearchFindings] = useState<any[]>([]);
  const [analyticsData, setAnalyticsData] = useState<any>({ metrics: null, events: [], attributions: [] });
  const [experiments, setExperiments] = useState<any[]>([]);
  const [evolutionData, setEvolutionData] = useState<any>(null);
  const [approvals, setApprovals] = useState<any[]>([]);
  const [quota, setQuota] = useState<any>(null);
  const [integrations, setIntegrations] = useState<any[]>([]);
  const [activityLogs, setActivityLogs] = useState<any[]>([]);
  const [readiness, setReadiness] = useState<any>(null);
  const [sectionStates, setSectionStates] = useState<Record<string, SectionLoadState>>({});

  // Track active bootstrap cycle to ignore stale async responses after unmount or public-route navigation
  const bootstrapGenerationRef = useRef<number>(0);

  const clearOwnerState = useCallback(() => {
    setBusiness(null);
    setGoals([]);
    setAgents(AGENT_REGISTRY);
    setCampaigns([]);
    setContentAssets([]);
    setResearchFindings([]);
    setAnalyticsData({ metrics: null, events: [], attributions: [] });
    setExperiments([]);
    setEvolutionData(null);
    setApprovals([]);
    setQuota(null);
    setIntegrations([]);
    setActivityLogs([]);
    setReadiness(null);
    setCycleError(null);
    setSectionStates({});
  }, []);

  const loadAllData = async (generationId?: unknown) => {
    const cycleGen = typeof generationId === 'number' ? generationId : bootstrapGenerationRef.current;
    const isStaleCycle = () => cycleGen !== bootstrapGenerationRef.current;

    const sectionKeys = [
      'business',
      'goals',
      'agents',
      'campaigns',
      'content',
      'research',
      'analytics',
      'experiments',
      'evolution',
      'approvals',
      'quota',
      'integrations',
      'activity',
      'readiness'
    ] as const;

    setSectionStates(prev => {
      const next = { ...prev };
      for (const k of sectionKeys) {
        next[k] = {
          status: prev[k]?.updatedAt ? 'stale' : 'loading',
          updatedAt: prev[k]?.updatedAt || null,
          error: null
        };
      }
      return next;
    });

    try {
      const settled = await Promise.allSettled([
        api.getBusiness(),
        api.getGoals(),
        api.getAgents(),
        api.getCampaigns(),
        api.getContent(),
        api.getResearch(),
        api.getDashboardAnalytics(),
        api.getExperiments(),
        api.getEvolution(),
        api.getApprovals(),
        api.getQuota(),
        api.getIntegrations(),
        api.getActivity(),
        api.getSystemReadiness()
      ]);

      if (isStaleCycle()) return;

      const nowIso = new Date().toISOString();
      const applyResult = <T,>(
        idx: number,
        onOk: (val: T) => void
      ): SectionLoadState => {
        const res = settled[idx];
        if (res.status === 'fulfilled') {
          onOk(res.value as T);
          return { status: 'ok', updatedAt: nowIso, error: null };
        }
        const errMsg = (res.reason as any)?.message || 'Request failed';
        return { status: 'error', updatedAt: null, error: errMsg };
      };

      const nextStates: Record<string, SectionLoadState> = {};
      const record = (key: string, idx: number, onOk: (val: any) => void) => {
        const st = applyResult(idx, onOk);
        nextStates[key] = st;
      };

      record('business', 0, (r) => setBusiness(r?.data || null));
      record('goals', 1, (r) => setGoals(Array.isArray(r?.data) ? r.data : []));
      record('agents', 2, (r) => setAgents(r?.data && r.data.length > 0 ? r.data : AGENT_REGISTRY));
      record('campaigns', 3, (r) => setCampaigns(Array.isArray(r?.data) ? r.data : []));
      record('content', 4, (r) => setContentAssets(Array.isArray(r?.data) ? r.data : []));
      record('research', 5, (r) => setResearchFindings(Array.isArray(r?.data) ? r.data : []));
      record('analytics', 6, (r) => setAnalyticsData(r?.data || { metrics: null, events: [], attributions: [] }));
      record('experiments', 7, (r) => setExperiments(Array.isArray(r?.data) ? r.data : []));
      record('evolution', 8, (r) => setEvolutionData(r?.data || null));
      record('approvals', 9, (r) => setApprovals(Array.isArray(r?.data) ? r.data : []));
      record('quota', 10, (r) => setQuota(r?.data || null));
      record('integrations', 11, (r) => setIntegrations(Array.isArray(r?.data) ? r.data : []));
      record('activity', 12, (r) => setActivityLogs(Array.isArray(r?.data) ? r.data : []));
      record('readiness', 13, (r) => setReadiness(r?.data || null));

      setSectionStates(prev => {
        const merged: Record<string, SectionLoadState> = { ...prev };
        for (const k of sectionKeys) {
          const cur = nextStates[k];
          if (cur.status === 'error' && prev[k]?.updatedAt) {
            merged[k] = { status: 'stale', updatedAt: prev[k].updatedAt, error: cur.error };
          } else {
            merged[k] = cur;
          }
        }
        return merged;
      });
    } finally {
      if (!isStaleCycle()) {
        setLoading(false);
      }
    }
  };

  // Universal public demand funnels & compliance routes
  const [currentPathname, setCurrentPathname] = useState<string>(
    typeof window !== 'undefined' ? window.location.pathname : '/'
  );

  useEffect(() => {
    const handlePopState = () => {
      setCurrentPathname(window.location.pathname);
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  const isPublicFunnelRoute =
    currentPathname === '/book' ||
    currentPathname.startsWith('/book/') ||
    currentPathname.startsWith('/f/');

  const isOfferRoute =
    currentPathname === '/offer' ||
    currentPathname.startsWith('/offer/');

  const isDemoRoute =
    currentPathname === '/demo' ||
    currentPathname.startsWith('/demo/');

  const isDealsRoute =
    currentPathname === '/deals' ||
    currentPathname.startsWith('/deals/');

  const isBestRoute =
    currentPathname === '/best' ||
    currentPathname.startsWith('/best/');

  const isGuidesRoute =
    currentPathname === '/guides' ||
    currentPathname.startsWith('/guides/');

  const isComparisonRoute =
    currentPathname.startsWith('/vs/');

  const compliancePaths = ['/privacy', '/terms', '/refund', '/about', '/contact', '/affiliate-disclosure'];
  const isComplianceRoute = compliancePaths.some(
    p => currentPathname === p || currentPathname.startsWith(p + '/')
  );

  const bootstrapOwnerSession = async (generationId: number, isCancelled: () => boolean) => {
    if (isCancelled() || generationId !== bootstrapGenerationRef.current) return;
    setAuthState('BOOTING');
    setLoading(true);
    try {
      const sessionRes = await api.getOwnerSession().catch(() => null);
      if (isCancelled() || generationId !== bootstrapGenerationRef.current) return;
      if (sessionRes?.data?.principal_type === 'OWNER' || sessionRes?.data?.user_id || sessionRes?.authenticated) {
        setAuthState('AUTHENTICATED');
        await loadAllData(generationId);
        return;
      }

      // Single-owner AI Studio / Local preview workspace bootstrap
      const autoLoginRes = await api.loginOwner('').catch(() => null);
      if (isCancelled() || generationId !== bootstrapGenerationRef.current) return;
      if (autoLoginRes?.authenticated || autoLoginRes?.sessionToken || autoLoginRes?.token) {
        setAuthState('AUTHENTICATED');
        await loadAllData(generationId);
        return;
      }

      if (isCancelled() || generationId !== bootstrapGenerationRef.current) return;
      setAuthState('UNAUTHENTICATED');
      clearOwnerState();
      setLoading(false);
    } catch {
      if (isCancelled() || generationId !== bootstrapGenerationRef.current) return;
      setAuthState('UNAUTHENTICATED');
      clearOwnerState();
      setLoading(false);
    }
  };

  useEffect(() => {
    const isPublicRoute =
      isPublicFunnelRoute ||
      isComplianceRoute ||
      isOfferRoute ||
      isDemoRoute ||
      isDealsRoute ||
      isBestRoute ||
      isGuidesRoute ||
      isComparisonRoute;

    // Public demand funnels, offer/demo pages, comparisons, guides, best hubs, and compliance routes must not retain or bootstrap owner state
    if (isPublicRoute) {
      bootstrapGenerationRef.current += 1;
      onUnauthorized(null);
      clearOwnerState();
      setAuthState('UNAUTHENTICATED');
      setLoading(false);
      return;
    }

    let cancelled = false;
    const generationId = ++bootstrapGenerationRef.current;

    onUnauthorized(() => {
      if (!cancelled && generationId === bootstrapGenerationRef.current) {
        clearOwnerState();
        setAuthState('UNAUTHENTICATED');
      }
    });

    void bootstrapOwnerSession(generationId, () => cancelled);

    return () => {
      cancelled = true;
      bootstrapGenerationRef.current += 1;
      onUnauthorized(null);
    };
  }, [isPublicFunnelRoute, isComplianceRoute, isOfferRoute, isDemoRoute, isDealsRoute, isBestRoute, isGuidesRoute, isComparisonRoute, clearOwnerState]);

  const handleLoginSuccess = async () => {
    const generationId = ++bootstrapGenerationRef.current;
    setAuthState('AUTHENTICATED');
    setLoading(true);
    await loadAllData(generationId);
  };

  const handleLogout = async () => {
    bootstrapGenerationRef.current += 1;
    try {
      await api.logoutOwner();
    } catch {}
    setAuthState('UNAUTHENTICATED');
    clearOwnerState();
  };

  const handleTriggerCycle = async () => {
    setIsCycleRunning(true);
    setCycleError(null);
    try {
      await api.triggerCycle(business?.id, goals[0]?.id);
      await loadAllData();
    } catch (err: any) {
      setCycleError(err.message);
    } finally {
      setIsCycleRunning(false);
    }
  };

  const handleToggleKillSwitch = async (reason: string) => {
    if (!business?.id) return;
    const newActive = !business.kill_switch_active;
    await api.toggleKillSwitch(business.id, newActive, reason);
    await loadAllData();
  };

  const handleResolveApproval = async (data: any) => {
    await api.resolveApproval(data);
    await loadAllData();
  };

  const pendingApprovalsCount = approvals.filter(a => a.status === 'PENDING').length;

  if (isComplianceRoute) {
    return (
      <PublicCompliancePage
        path={currentPathname}
        onNavigate={(newPath) => {
          if (typeof window !== 'undefined') {
            window.history.pushState({}, '', newPath);
          }
          setCurrentPathname(newPath);
        }}
      />
    );
  }

  if (isPublicFunnelRoute) {
    return <UniversalFunnelPage />;
  }

  if (isOfferRoute) {
    return <PublicOfferPage />;
  }

  if (isDemoRoute) {
    return <PublicDemoPage />;
  }

  if (isDealsRoute || isBestRoute || isGuidesRoute) {
    return <PublicDealsPage />;
  }

  if (isComparisonRoute) {
    return <PublicComparisonPage />;
  }

  if (authState === 'BOOTING') {
    return (
      <div className="min-h-screen bg-slate-950 flex flex-col items-center justify-center text-slate-400 font-sans">
        <div className="w-10 h-10 border-2 border-cyan-500/20 border-t-cyan-400 rounded-full animate-spin mb-4" />
        <p className="text-sm font-medium text-slate-300">Verifying Owner Session...</p>
        <p className="text-xs text-slate-500 mt-1">Connecting to Secure Boundary</p>
      </div>
    );
  }

  if (authState === 'UNAUTHENTICATED') {
    return <OwnerLogin onLoginSuccess={handleLoginSuccess} />;
  }

  return (
    <div className="flex h-screen bg-slate-950 text-slate-100 overflow-hidden font-sans">
      {/* Sidebar */}
      <Sidebar
        currentTab={currentTab}
        onSelectTab={setCurrentTab}
        pendingApprovalsCount={pendingApprovalsCount}
      />

      {/* Main Content Area */}
      <div className="flex-1 flex flex-col min-w-0 overflow-hidden">
        <Navbar
          businessName={business?.name || 'Onboard a Business'}
          autonomyMode={business?.autonomy_mode || 'ASSISTED'}
          killSwitchActive={business?.kill_switch_active === 1}
          onOpenKillSwitchModal={() => setIsKillModalOpen(true)}
          onTriggerCycle={handleTriggerCycle}
          isCycleRunning={isCycleRunning}
          onLogout={handleLogout}
          quotaInfo={{
            requestsToday: quota?.geminiRequestsToday || 0,
            maxRequests: quota?.geminiMaxDailyRequests || 1500,
            isTripped: quota?.circuitBreakerTripped || false
          }}
          operatingMilestone={readiness?.operatingState || readiness?.status}
          runtimeEnvironment={quota?.runtimeEnvironment}
        />

        {/* Scrollable Page Canvas */}
        <main className="flex-1 overflow-y-auto p-6 lg:p-8">
          {cycleError && (
            <div className="mb-6 p-4 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs flex items-start justify-between gap-3 shadow-lg">
              <div className="flex items-start gap-2">
                <span className="font-bold text-rose-200 shrink-0">System Alert:</span>
                <span className="leading-relaxed">{cycleError}</span>
              </div>
              <button
                onClick={() => setCycleError(null)}
                className="text-rose-400 hover:text-white font-bold px-2 py-0.5 rounded hover:bg-rose-500/20"
              >
                ✕
              </button>
            </div>
          )}

          {(() => {
            const failedSections = Object.entries(sectionStates).filter(
              ([, st]) => st.status === 'error' || (st.status === 'stale' && st.error)
            );
            if (failedSections.length === 0) return null;
            return (
              <div className="mb-6 p-4 rounded-xl bg-amber-500/10 border border-amber-500/30 text-amber-200 text-xs flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                <div className="space-y-1">
                  <div className="font-bold text-amber-300">
                    Partial Data Unavailable ({failedSections.length} endpoint{failedSections.length > 1 ? 's' : ''} failed — zero counts below may reflect API errors, not zero demand)
                  </div>
                  <div className="text-[11px] text-amber-200/80 font-mono">
                    {failedSections.map(([key, st]) => `${key}: ${st.error}`).join(' | ')}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => loadAllData()}
                  className="px-3 py-1.5 rounded-lg bg-amber-500/20 hover:bg-amber-500/30 border border-amber-400/40 text-amber-100 font-bold text-xs shrink-0 self-start sm:self-auto"
                >
                  Retry Load
                </button>
              </div>
            );
          })()}

          <HealthStatusCard />

          {currentTab === 'onboarding' && (
            <BusinessOnboarding
              onCompleted={(newBiz) => {
                setBusiness(newBiz);
                loadAllData();
                setCurrentTab('dashboard');
              }}
            />
          )}

          {currentTab === 'dashboard' && (
            <Dashboard
              metrics={analyticsData.metrics}
              business={business}
              goal={goals[0]}
              campaigns={campaigns}
              experiments={experiments}
              onTriggerCycle={handleTriggerCycle}
              isCycleRunning={isCycleRunning}
              onNavigateTab={setCurrentTab}
              readiness={readiness}
              sectionStates={sectionStates}
              onRetryLoad={() => loadAllData()}
            />
          )}

          {currentTab === 'public_landing' && (
            <PublicBookingPage onBackToAdmin={() => setCurrentTab('dashboard')} />
          )}

          {currentTab === 'revenue' && (
            <Revenue />
          )}

          {currentTab === 'journey' && (
            <CustomerJourney />
          )}

          {currentTab === 'agents' && (
            <Agents agents={agents} />
          )}

          {currentTab === 'campaigns' && (
            <Campaigns
              campaigns={campaigns}
              experiments={experiments}
              onTriggerCycle={handleTriggerCycle}
              isCycleRunning={isCycleRunning}
              onRefresh={loadAllData}
              onNavigateTab={setCurrentTab}
            />
          )}

          {currentTab === 'content' && (
            <ContentStudio contentAssets={contentAssets} business={business} />
          )}

          {currentTab === 'research' && (
            <Research
              findings={researchFindings}
              businessId={business?.id}
              onRefresh={loadAllData}
              sectionState={sectionStates.research}
            />
          )}

          {currentTab === 'analytics' && (
            <Analytics
              metrics={analyticsData.metrics}
              events={analyticsData.events}
              attributions={analyticsData.attributions}
              sectionState={sectionStates.analytics}
              onRetryLoad={() => loadAllData()}
            />
          )}

          {currentTab === 'experiments' && (
            <Experiments experiments={experiments} />
          )}

          {currentTab === 'evolution' && (
            <Evolution evolutionData={evolutionData} />
          )}

          {currentTab === 'approvals' && (
            <Approvals
              approvals={approvals}
              onResolve={handleResolveApproval}
              onRefresh={loadAllData}
            />
          )}

          {currentTab === 'activity' && (
            <Activity
              logs={activityLogs}
              sectionState={sectionStates.activity}
              onRetryLoad={() => loadAllData()}
            />
          )}

          {currentTab === 'simulation' && (
            <Simulation />
          )}

          {currentTab === 'settings' && (
            <Settings
              business={business}
              quota={quota}
              integrations={integrations}
              onRefresh={loadAllData}
            />
          )}

          {/* Compliance & Legal Footer */}
          <footer className="mt-12 pt-6 border-t border-slate-800 text-center text-xs text-slate-500">
            <div className="flex flex-wrap justify-center gap-4 text-xs font-medium text-slate-400 mb-2">
              <a href="/privacy" className="hover:text-cyan-400">Privacy Policy</a>
              <span>•</span>
              <a href="/terms" className="hover:text-cyan-400">Terms of Service</a>
              <span>•</span>
              <a href="/affiliate-disclosure" className="hover:text-cyan-400">Affiliate Disclosure</a>
              <span>•</span>
              <a href="/about" className="hover:text-cyan-400">About Us</a>
              <span>•</span>
              <a href="/contact" className="hover:text-cyan-400">Contact &amp; Grievance</a>
            </div>
            <p className="text-[11px] text-slate-600">
              DPDP Act 2023 &amp; IT Act 2000 Registered. Preliminary drafts subject to legal review.
            </p>
          </footer>
        </main>
      </div>

      {/* Global Kill Switch Modal */}
      <KillSwitchModal
        isOpen={isKillModalOpen}
        onClose={() => setIsKillModalOpen(false)}
        killSwitchActive={business?.kill_switch_active === 1}
        onConfirm={handleToggleKillSwitch}
      />
    </div>
  );
};