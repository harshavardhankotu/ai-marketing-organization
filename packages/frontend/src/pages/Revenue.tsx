import React, { useState, useEffect } from 'react';
import { 
  IndianRupee, 
  ArrowUpRight, 
  CreditCard, 
  CheckCircle2, 
  Zap, 
  Filter, 
  Plus, 
  ShieldCheck,
  TrendingUp,
  Clock,
  Sparkles,
  AlertCircle,
  Lock,
  Layers,
  Check,
  RefreshCw,
  Loader2
} from 'lucide-react';
import { api } from '../services/api.js';
import { formatINR, RevenueTruthSummary } from '@ai-marketing/shared';

export const Revenue: React.FC = () => {
  const [summary, setSummary] = useState<RevenueTruthSummary | null>(null);
  const [fiveLineLedger, setFiveLineLedger] = useState<{
    affiliateInr: number;
    directSponsorshipInr: number;
    siteFixInr: number;
    telegramStarsXtr: number;
    telegramTon: number;
    bankSettledInr: number;
    note: string;
  } | null>(null);

  useEffect(() => {
    fetch('/api/v1/owner/revenue/five-line-ledger', { credentials: 'include' })
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => { if (j?.ledger) setFiveLineLedger(j.ledger); })
      .catch(() => {});
  }, []);
  const [transactions, setTransactions] = useState<any[]>([]);
  const [aiCostSummary, setAICostSummary] = useState<any>(null);
  const [readiness, setReadiness] = useState<any>(null);
  const [analyticsData, setAnalyticsData] = useState<any>(null);
  const [filterMode, setFilterMode] = useState<'ALL' | 'REAL' | 'TEST' | 'SIMULATED'>('ALL');
  const [isIngesting, setIsIngesting] = useState(false);
  const [showModal, setShowModal] = useState(false);

  // Live UPI & Financial Truth states
  const [pendingClaims, setPendingClaims] = useState<any[]>([]);
  const [financialTruth, setFinancialTruth] = useState<any>(null);
  const [verifyingClaimId, setVerifyingClaimId] = useState<string | null>(null);
  const [retryingFulfillmentId, setRetryingFulfillmentId] = useState<string | null>(null);
  const [loadingClaims, setLoadingClaims] = useState<boolean>(true);
  const [claimsError, setClaimsError] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);
  const [formError, setFormError] = useState<string | null>(null);
  const [verificationFeedback, setVerificationFeedback] = useState<{ message: string; downloadUrl?: string } | null>(null);

  // Form states for transaction entry
  const [amount, setAmount] = useState('');
  const [method, setMethod] = useState('UPI');
  const [service, setService] = useState('Platform Setup / Commercial Service');
  const [classification, setClassification] = useState<'TEST' | 'REAL'>('TEST');
  const [verificationSource, setVerificationSource] = useState('BANK_STATEMENT');
  const [transactionRef, setTransactionRef] = useState('');

  const loadData = async () => {
    setLoadingClaims(true);
    setClaimsError(null);
    try {
      const [sumRes, txRes, costRes, readyRes, dashRes, truthRes] = await Promise.allSettled([
        api.getRevenueSummary(),
        api.getTransactions(filterMode === 'ALL' ? undefined : filterMode),
        api.getAICosts(),
        api.getSystemReadiness(),
        api.getDashboardAnalytics(),
        api.getPublicFinancialTruth()
      ]);
      if (sumRes.status === 'fulfilled') setSummary(sumRes.value.data);
      if (txRes.status === 'fulfilled') setTransactions(txRes.value.data || []);
      if (costRes.status === 'fulfilled') setAICostSummary(costRes.value.data?.summary || null);
      if (readyRes.status === 'fulfilled') setReadiness(readyRes.value.data || null);
      if (dashRes.status === 'fulfilled') setAnalyticsData(dashRes.value.data || null);
      if (truthRes.status === 'fulfilled') setFinancialTruth(truthRes.value?.data || null);
      if (sumRes.status === 'rejected' && txRes.status === 'rejected') {
        setActionError(sumRes.reason?.message || 'Unable to load revenue summary right now. Please refresh shortly.');
      }
    } catch (e: any) {
      setActionError(e?.message || 'Unable to load revenue data right now.');
    }

    try {
      const claimsRes = await api.getPendingUpiClaims();
      setPendingClaims(claimsRes?.data || []);
    } catch (err: any) {
      setClaimsError(err?.message || 'Failed to fetch pending UPI claims.');
      setPendingClaims([]);
    } finally {
      setLoadingClaims(false);
    }
  };

  const handleVerifyBankCredit = async (claim: any) => {
    if (verifyingClaimId || retryingFulfillmentId) return;
    setVerifyingClaimId(claim.id);
    setVerificationFeedback(null);
    setActionError(null);
    try {
      const res = await api.verifyOwnerUpiClaim({
        claimId: claim.id,
        utr: claim.utr,
        amountINR: claim.amount_inr || claim.amountINR || 499,
        businessId: claim.business_id || claim.businessId
      });
      const isComplete = res?.status === 'FULFILLED' || res?.data?.status === 'FULFILLED';
      setVerificationFeedback({
        message: isComplete
          ? `Verified ₹${claim.amount_inr || 499} UTR ${claim.utr}. Fix-Pack generated & delivered via email!`
          : `Bank credit confirmed for UTR ${claim.utr}. Deliverable generated (email receipt delivery pending/retryable).`,
        downloadUrl: res?.downloadUrl || res?.data?.downloadUrl
      });
      await loadData();
    } catch (err: any) {
      setActionError(`Verification failed: ${err?.message || err?.error || 'Unknown error'}`);
    } finally {
      setVerifyingClaimId(null);
    }
  };

  const handleRetryFulfillment = async (claim: any) => {
    if (retryingFulfillmentId || verifyingClaimId) return;
    setRetryingFulfillmentId(claim.id);
    setVerificationFeedback(null);
    setActionError(null);
    try {
      const res = await api.retryOwnerFulfillment({
        claimId: claim.id,
        utr: claim.utr
      });
      const isComplete = res?.status === 'FULFILLED' || res?.data?.status === 'FULFILLED';
      setVerificationFeedback({
        message: isComplete
          ? `Fulfilment completed! Deliverable & Brevo receipt sent for UTR ${claim.utr}.`
          : `Fulfilment in progress: Deliverable generated; Brevo receipt pending retry.`,
        downloadUrl: res?.downloadUrl || res?.data?.downloadUrl
      });
      await loadData();
    } catch (err: any) {
      setActionError(`Fulfilment retry failed: ${err?.message || err?.error || 'Unknown error'}`);
    } finally {
      setRetryingFulfillmentId(null);
    }
  };

  useEffect(() => {
    loadData();
  }, [filterMode]);

  const handleCreateTransaction = async (e: React.FormEvent) => {
    e.preventDefault();
    setFormError(null);
    setIsIngesting(true);
    try {
      const invoiceNumber = `INV-SK-${Date.now().toString().slice(-4)}`;
      if (classification === 'REAL') {
        if (!transactionRef.trim()) {
          setFormError('External Transaction Reference (Bank UTR / Invoice Ref) is mandatory for REAL revenue.');
          setIsIngesting(false);
          return;
        }
        await api.post('/revenue/verified-entry', {
          invoiceNumber,
          amountINR: parseFloat(amount),
          paymentMethod: method,
          transactionRef: transactionRef.trim(),
          verificationSource,
          serviceRendered: service,
          campaignId: undefined
        });
      } else {
        await api.recordTransaction({
          invoiceNumber,
          amountINR: parseFloat(amount),
          paymentMethod: method,
          paymentGateway: method === 'UPI' ? 'RAZORPAY' : 'RAZORPAY',
          classification,
          serviceRendered: service,
          campaignId: undefined
        });
      }
      setShowModal(false);
      setFormError(null);
      setTransactionRef('');
      await loadData();
    } catch (err: any) {
      setFormError(`Transaction creation failed: ${err?.message || err?.error || 'Unknown error'}`);
    } finally {
      setIsIngesting(false);
    }
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
        <div>
          <h2 className="text-2xl font-bold text-white tracking-tight flex items-center gap-2">
            <IndianRupee className="w-6 h-6 text-emerald-400" />
            Revenue & Financial Truth Reconciliation
          </h2>
          <p className="text-sm text-slate-400">
            Scientifically verified clinic ledger: Real collections strictly separated from Sandbox tests and Simulated models.
          </p>
        </div>

        <div className="flex items-center gap-3">
          {/* Classification Filters */}
          <div className="flex items-center bg-slate-900 border border-slate-800 rounded-lg p-1 text-xs">
            {(['ALL', 'REAL', 'TEST', 'SIMULATED'] as const).map(mode => (
              <button
                key={mode}
                onClick={() => setFilterMode(mode)}
                className={`px-3 py-1.5 rounded-md font-medium transition-all ${
                  filterMode === mode
                    ? 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/40'
                    : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                {mode}
              </button>
            ))}
          </div>

          <button
            onClick={() => { setFormError(null); setShowModal(true); }}
            className="flex items-center gap-2 px-3.5 py-1.5 text-xs font-semibold rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white transition-all shadow-md shadow-emerald-600/20"
          >
            <Plus className="w-4 h-4" />
            Ingest Transaction
          </button>
        </div>
      </div>

      {actionError && (
        <div role="alert" className="p-3.5 rounded-xl bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs flex items-center justify-between gap-3">
          <span>{actionError}</span>
          <button
            type="button"
            onClick={() => setActionError(null)}
            className="px-2 py-0.5 rounded hover:bg-rose-500/20 text-rose-200 font-bold"
          >
            ✕
          </button>
        </div>
      )}

      {/* ========================================================================= */}
      {/* REVENUE TRUTH AUDIT PANEL */}
      {/* ========================================================================= */}
      <div className="p-6 rounded-2xl bg-gradient-to-br from-slate-900 via-slate-900/90 to-slate-950 border border-emerald-500/30 shadow-2xl relative overflow-hidden">
        <div className="absolute top-0 right-0 w-96 h-96 bg-emerald-500/5 rounded-full blur-3xl pointer-events-none" />
        <div className="flex items-center justify-between pb-4 mb-5 border-b border-slate-800">
          <div className="flex items-center gap-2.5">
            <ShieldCheck className="w-6 h-6 text-emerald-400" />
            <div>
              <h3 className="text-base font-bold text-white tracking-wide uppercase flex items-center gap-2">
                Revenue Truth & Attribution Audit
                <span className="px-2 py-0.5 rounded text-[10px] font-mono bg-emerald-500/10 text-emerald-400 border border-emerald-500/30">
                  VERIFIED BY CLINIC OWNER
                </span>
              </h3>
              <p className="text-xs text-slate-400">
                Independent verification against bank statements & payment gateways with strict attribution tracing.
              </p>
            </div>
          </div>
          <div className="text-right hidden sm:block">
            <span className="text-[11px] text-slate-400 block">AI Cost Accounting</span>
            <span className="px-2 py-0.5 rounded text-[10px] font-bold bg-purple-500/10 text-purple-300 border border-purple-500/30">
              STATUS: {summary?.aiCostStatus || 'ESTIMATED'}
            </span>
          </div>
        </div>

        {/* Operational State & Experiment Metadata Bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 p-3.5 mb-5 bg-slate-950/80 rounded-xl border border-slate-800">
          <div className="flex items-center gap-2">
            <span className="text-xs text-slate-400 font-semibold uppercase tracking-wider">Current State:</span>
            <span className={`px-2.5 py-1 rounded-md text-xs font-bold font-mono ${
              readiness?.operatingState === 'LIVE_EXPERIMENT' || readiness?.operatingState === 'PROFITABLE' || readiness?.operatingState === 'AUTONOMOUS_SCALING'
                ? 'bg-emerald-500/20 text-emerald-300 border border-emerald-500/40'
                : 'bg-cyan-500/20 text-cyan-300 border border-cyan-500/40'
            }`}>
              {readiness?.operatingState || readiness?.status || 'READY_FOR_REAL_EXPERIMENT'}
            </span>
          </div>

          <div className="flex flex-wrap items-center gap-4 text-xs">
            <div>
              <span className="text-slate-500 mr-1">Model:</span>
              <span className="font-mono text-slate-200">gemini-3.8-flash</span>
            </div>
            <div>
              <span className="text-slate-500 mr-1">Actual LLM Calls:</span>
              <span className="font-mono text-slate-200">{aiCostSummary?.total_calls ?? 0}</span>
            </div>
            <div>
              <span className="text-slate-500 mr-1">Latest Campaign:</span>
              <span className="font-mono text-slate-200">Gachibowli Aligners (camp_seed_aligners_01)</span>
            </div>
          </div>
        </div>

        {/* Spec § 23, § 24, § 42: Strict Separation of Platform Revenue vs Client Revenue */}
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4 mb-5">
          <div className="p-4 rounded-xl bg-gradient-to-r from-purple-950/40 via-slate-900 to-slate-950 border border-purple-500/30">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold uppercase tracking-wider text-purple-400">Platform Commercial Revenue</span>
              <span className="px-2 py-0.5 rounded text-[10px] font-mono bg-purple-500/20 text-purple-300 border border-purple-500/40">AI Marketing Org</span>
            </div>
            <div className="text-2xl font-black text-white mt-1">{formatINR((summary as any)?.platformRevenueINR ?? 0)}</div>
            <p className="text-[11px] text-slate-400 mt-1">
              Software setup (₹15,000) &amp; retainers (₹8,000/mo) paid to our organization.
            </p>
          </div>

          <div className="p-4 rounded-xl bg-gradient-to-r from-cyan-950/40 via-slate-900 to-slate-950 border border-cyan-500/30">
            <div className="flex items-center justify-between">
              <span className="text-xs font-bold uppercase tracking-wider text-cyan-400">Client Business Revenue</span>
              <span className="px-2 py-0.5 rounded text-[10px] font-mono bg-cyan-500/20 text-cyan-300 border border-cyan-500/40">Client Ledgers</span>
            </div>
            <div className="text-2xl font-black text-white mt-1">{formatINR(summary?.realRevenueIndependentlyVerifiedINR ?? 0)}</div>
            <p className="text-[11px] text-slate-400 mt-1">
              Direct patient deposits &amp; treatments collected into client merchant accounts.
            </p>
          </div>
        </div>

        {/* 6-Column Truth Matrix */}
        <div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-6 gap-3 mb-5">
          {/* 1. Real Revenue Recorded */}
          <div className="p-3.5 bg-slate-950/70 rounded-xl border border-slate-800/80">
            <span className="text-[10px] uppercase font-semibold tracking-wider text-slate-400 block mb-1">
              Real Recorded
            </span>
            <div className="text-lg font-bold text-white">
              {formatINR(summary?.realRevenueRecordedINR ?? 0)}
            </div>
            <span className="text-[10px] text-slate-500 mt-1 block">
              Clinic financial ledger
            </span>
          </div>

          {/* 2. Independently Verified */}
          <div className="p-3.5 bg-slate-950/70 rounded-xl border border-emerald-500/20">
            <span className="text-[10px] uppercase font-semibold tracking-wider text-emerald-400 block mb-1">
              Indep. Verified
            </span>
            <div className="text-lg font-bold text-emerald-400">
              {formatINR(summary?.realRevenueIndependentlyVerifiedINR ?? 0)}
            </div>
            <span className="text-[10px] text-emerald-500/70 mt-1 block">
              Bank / Gateway audit
            </span>
          </div>

          {/* 3. Marketing-Attributed Real Revenue */}
          <div className="p-3.5 bg-slate-950/70 rounded-xl border border-cyan-500/30">
            <span className="text-[10px] uppercase font-semibold tracking-wider text-cyan-300 block mb-1">
              Attributed Real Rev
            </span>
            <div className="text-lg font-bold text-cyan-400">
              {formatINR(summary?.realMarketingAttributedRevenueINR ?? 0)}
            </div>
            <span className="text-[10px] text-cyan-500/70 mt-1 block">
              Tied to ad campaigns
            </span>
          </div>

          {/* 4. Unattributed Real Revenue */}
          <div className="p-3.5 bg-slate-950/70 rounded-xl border border-slate-800/80">
            <span className="text-[10px] uppercase font-semibold tracking-wider text-slate-400 block mb-1">
              Unattributed Rev
            </span>
            <div className="text-lg font-bold text-slate-300">
              {formatINR(summary?.unattributedRealRevenueINR ?? 0)}
            </div>
            <span className="text-[10px] text-slate-500 mt-1 block">
              Direct walk-in / referral
            </span>
          </div>

          {/* 5. Sandbox / Test Revenue */}
          <div className="p-3.5 bg-slate-950/70 rounded-xl border border-amber-500/20">
            <span className="text-[10px] uppercase font-semibold tracking-wider text-amber-400 block mb-1">
              Test / Sandbox
            </span>
            <div className="text-lg font-bold text-amber-300">
              {formatINR(summary?.testRevenueINR ?? 0)}
            </div>
            <span className="text-[10px] text-amber-500/70 mt-1 block">
              Zero real impact
            </span>
          </div>

          {/* 6. Simulated Value */}
          <div className="p-3.5 bg-slate-950/70 rounded-xl border border-blue-500/20">
            <span className="text-[10px] uppercase font-semibold tracking-wider text-blue-400 block mb-1">
              Simulated Value
            </span>
            <div className="text-lg font-bold text-blue-300">
              {formatINR(summary?.simulatedRevenueINR ?? 0)}
            </div>
            <span className="text-[10px] text-blue-500/70 mt-1 block">
              Modeled projection
            </span>
          </div>
        </div>

        {/* Real Funnel & Patient Journey Funnel */}
        <div className="grid grid-cols-2 sm:grid-cols-5 gap-3 mb-5">
          <div className="p-3 bg-slate-950/60 rounded-xl border border-slate-800/60">
            <span className="text-[10px] uppercase font-semibold text-slate-400 block mb-0.5">Visitors</span>
            <span className="text-base font-bold text-white font-mono">{analyticsData?.metrics?.totalVisitors ?? readiness?.metrics?.realLeadsCount ?? 0}</span>
            <span className="text-[9px] text-slate-500 block mt-0.5">Tracked sessions</span>
          </div>
          <div className="p-3 bg-slate-950/60 rounded-xl border border-slate-800/60">
            <span className="text-[10px] uppercase font-semibold text-slate-400 block mb-0.5">Real Leads</span>
            <span className="text-base font-bold text-white font-mono">{readiness?.metrics?.realLeadsCount ?? 0}</span>
            <span className="text-[9px] text-slate-500 block mt-0.5">Verified inbound</span>
          </div>
          <div className="p-3 bg-slate-950/60 rounded-xl border border-slate-800/60">
            <span className="text-[10px] uppercase font-semibold text-slate-400 block mb-0.5">Qualified Leads</span>
            <span className="text-base font-bold text-cyan-400 font-mono">{readiness?.metrics?.realConsultationsCount ?? 0}</span>
            <span className="text-[9px] text-slate-500 block mt-0.5">Criteria verified</span>
          </div>
          <div className="p-3 bg-slate-950/60 rounded-xl border border-slate-800/60">
            <span className="text-[10px] uppercase font-semibold text-slate-400 block mb-0.5">Consultations</span>
            <span className="text-base font-bold text-white font-mono">{readiness?.metrics?.realConsultationsCount ?? 0}</span>
            <span className="text-[9px] text-slate-500 block mt-0.5">Attended / booked</span>
          </div>
          <div className="p-3 bg-slate-950/60 rounded-xl border border-emerald-500/30">
            <span className="text-[10px] uppercase font-semibold text-emerald-400 block mb-0.5">Real Customers</span>
            <span className="text-base font-bold text-emerald-400 font-mono">{readiness?.metrics?.realCustomersCount ?? 0}</span>
            <span className="text-[9px] text-emerald-500/70 block mt-0.5">Treatment started</span>
          </div>
        </div>

        {/* Verified ROAS & Unit Economics Bar */}
        <div className="grid grid-cols-1 md:grid-cols-4 gap-4 pt-3 border-t border-slate-800 text-xs">
          <div className="flex items-center justify-between p-3 bg-slate-950/50 rounded-lg border border-slate-800">
            <span className="text-slate-400 font-medium">Marketing Ad Spend</span>
            <span className="font-bold text-white font-mono">{formatINR(summary?.marketingSpendINR ?? 0)}</span>
          </div>
          <div className="flex items-center justify-between p-3 bg-cyan-950/20 rounded-lg border border-cyan-500/30">
            <span className="text-cyan-300 font-medium flex items-center gap-1">
              <TrendingUp className="w-3.5 h-3.5" />
              Verified ROAS
            </span>
            <div className="text-right">
              <span className="font-bold text-cyan-400 text-base font-mono block">
                {summary?.verifiedRoas && summary.verifiedRoas > 0 ? `${summary.verifiedRoas.toFixed(2)}x` : '0.00x'}
              </span>
              <span className={`text-[9px] font-mono px-1.5 py-0.5 rounded ${
                summary?.verifiedRoas && summary.verifiedRoas > 0
                  ? 'bg-cyan-500/20 text-cyan-300'
                  : 'bg-slate-800 text-slate-400'
              }`}>
                {summary?.verifiedRoas && summary.verifiedRoas > 0 ? 'AUDITED ATTRIBUTION' : 'INSUFFICIENT VERIFIED DATA'}
              </span>
            </div>
          </div>
          <div className="flex items-center justify-between p-3 bg-emerald-950/20 rounded-lg border border-emerald-500/30">
            <span className="text-emerald-300 font-medium">Verified Marketing ROI</span>
            <span className="font-bold text-emerald-400 text-base font-mono">
              {summary?.verifiedRoi !== undefined ? `${(summary.verifiedRoi * 100).toFixed(1)}%` : '0.0%'}
            </span>
          </div>
          <div className="flex items-center justify-between p-3 bg-purple-950/20 rounded-lg border border-purple-500/30">
            <span className="text-purple-300 font-medium flex items-center gap-1">
              <Sparkles className="w-3.5 h-3.5" />
              Total AI Cost
            </span>
            <span className="font-bold text-purple-300 font-mono">
              {formatINR(summary?.totalAICostINR ?? 0)}
            </span>
          </div>
        </div>
      </div>

      {/* AI Token & Unit Economics Breakdown */}
      <div className="p-5 rounded-xl bg-slate-900/70 border border-slate-800">
        <h3 className="text-sm font-semibold text-white mb-3 flex items-center gap-2">
          <Zap className="w-4 h-4 text-amber-400" />
          AI Unit Economics & Token Allocation (Gemini 3.8 Flash)
        </h3>
        <div className="grid grid-cols-2 md:grid-cols-4 gap-4 text-xs">
          <div className="p-3 bg-slate-950/60 rounded-lg border border-slate-800">
            <div className="text-slate-400">Total Tokens Consumed</div>
            <div className="text-lg font-bold text-white mt-1">
              {aiCostSummary?.totalTokens ? aiCostSummary.totalTokens.toLocaleString() : '0'}
            </div>
          </div>
          <div className="p-3 bg-slate-950/60 rounded-lg border border-slate-800">
            <div className="text-slate-400">AI Cost / Qualified Lead</div>
            <div className="text-lg font-bold text-cyan-400 mt-1">
              {summary?.aiCostPerQualifiedLeadINR ? formatINR(summary.aiCostPerQualifiedLeadINR) : '₹0.00'}
            </div>
          </div>
          <div className="p-3 bg-slate-950/60 rounded-lg border border-slate-800">
            <div className="text-slate-400">AI Cost / Paying Patient</div>
            <div className="text-lg font-bold text-purple-300 mt-1">
              {summary?.aiCostPerCustomerINR ? formatINR(summary.aiCostPerCustomerINR) : '₹0.00'}
            </div>
          </div>
          <div className="p-3 bg-slate-950/60 rounded-lg border border-slate-800">
            <div className="text-slate-400">Average Agent Latency</div>
            <div className="text-lg font-bold text-slate-200 mt-1">
              {aiCostSummary?.averageLatencyMs ? `${aiCostSummary.averageLatencyMs} ms` : 'N/A'}
            </div>
          </div>
        </div>
      </div>

      {/* Real Financial Truth Live Invariant Banner */}
      {financialTruth && (
        <div className="p-4 rounded-xl bg-slate-900/90 border border-emerald-500/30 flex flex-col md:flex-row items-start md:items-center justify-between gap-3 shadow-md">
          <div className="flex items-center gap-3">
            <div className="p-2.5 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-emerald-400">
              <ShieldCheck className="w-5 h-5" />
            </div>
            <div>
              <div className="text-xs font-bold text-white flex items-center gap-2">
                <span>D1 Financial Truth Attestation</span>
                <span className="px-2 py-0.5 rounded text-[10px] font-mono bg-emerald-500/20 text-emerald-300 font-semibold">100% Margin Baseline</span>
              </div>
              <p className="text-[11px] text-slate-400 mt-0.5">{financialTruth.cashIntegrityAttestation}</p>
            </div>
          </div>
          <div className="flex items-center gap-4 text-xs font-mono self-end md:self-auto">
            <div className="text-right">
              <span className="text-[10px] text-slate-500 uppercase block">Bank Cash</span>
              <strong className="text-emerald-400 text-sm">₹{(financialTruth.bankConfirmedCashINR ?? 0).toFixed(2)}</strong>
            </div>
            <div className="text-right border-l border-slate-800 pl-4">
              <span className="text-[10px] text-slate-500 uppercase block">Paid Ads Spend</span>
              <strong className="text-slate-300 text-sm">₹{(financialTruth.paidAdsSpendINR ?? 0).toFixed(2)}</strong>
            </div>
          </div>
        </div>
      )}

      {/* Pending UPI Claims & 1-Click Bank Verification Queue (Task 1) */}
      <div className="rounded-xl bg-slate-900/80 border border-slate-800 overflow-hidden shadow-sm">
        <div className="p-4 border-b border-slate-800 flex items-center justify-between bg-slate-950/40">
          <div className="flex items-center gap-2">
            <IndianRupee className="w-4 h-4 text-amber-400" />
            <h3 className="text-sm font-semibold text-white">Pending UPI Inbound Claims &amp; Bank Settlement Queue</h3>
            <span className="px-2 py-0.5 rounded-full text-[10px] font-mono font-bold bg-amber-500/20 text-amber-300 border border-amber-500/30">
              {pendingClaims.length} Claim(s)
            </span>
          </div>
          <button
            onClick={() => loadData()}
            className="text-xs text-slate-400 hover:text-cyan-400 flex items-center gap-1 font-medium transition-colors"
          >
            <RefreshCw className="w-3 h-3" />
            Refresh
          </button>
        </div>

        {verificationFeedback && (
          <div className="m-4 p-3.5 rounded-lg bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 text-xs flex items-center justify-between gap-3">
            <span>{verificationFeedback.message}</span>
            {verificationFeedback.downloadUrl && (
              <a
                href={verificationFeedback.downloadUrl}
                target="_blank"
                rel="noopener noreferrer"
                className="px-2.5 py-1 rounded bg-emerald-600 text-white font-bold hover:bg-emerald-500 text-[11px] inline-flex items-center gap-1"
              >
                Download Fix-Pack &rarr;
              </a>
            )}
          </div>
        )}

        <div className="p-4">
          {loadingClaims ? (
            <div className="py-8 text-center space-y-2">
              <Loader2 className="w-5 h-5 text-cyan-400 animate-spin mx-auto" />
              <p className="text-xs text-slate-400">Loading pending UPI claims...</p>
            </div>
          ) : claimsError ? (
            <div className="py-6 px-4 rounded-lg bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs flex items-center justify-between gap-3">
              <div className="flex items-center gap-2">
                <AlertCircle className="w-4 h-4 text-rose-400 shrink-0" />
                <span>{claimsError}</span>
              </div>
              <button
                onClick={() => loadData()}
                className="px-3 py-1 bg-slate-800 hover:bg-slate-700 text-slate-200 rounded text-xs font-semibold flex items-center gap-1 shrink-0"
              >
                <RefreshCw className="w-3 h-3" />
                Retry
              </button>
            </div>
          ) : pendingClaims.length === 0 ? (
            <div className="py-6 text-center text-slate-500 text-xs">
              No pending UPI claims awaiting verification. All buyer payments are settled or ready.
            </div>
          ) : (
            <div className="space-y-3">
              {pendingClaims.map((claim: any) => {
                const isClaimed = claim.status === 'PAYMENT_CLAIMED';
                const isBankVerified = claim.status === 'HUMAN_VERIFIED_PAYMENT';
                const isInProgress = claim.status === 'FULFILLMENT_IN_PROGRESS';
                const isFulfilled = claim.status === 'FULFILLED';
                const isBusy = verifyingClaimId === claim.id || retryingFulfillmentId === claim.id;

                return (
                  <div
                    key={claim.id}
                    className="p-3.5 rounded-lg bg-slate-950/70 border border-slate-800 flex flex-col sm:flex-row sm:items-center justify-between gap-3 text-xs"
                  >
                    <div className="space-y-1">
                      <div className="flex items-center gap-2">
                        <span className="font-bold text-white font-mono text-sm">
                          ₹{claim.amount_inr || claim.amountINR || 499}
                        </span>
                        <span className="px-2 py-0.5 rounded text-[10px] font-mono font-semibold bg-cyan-500/10 text-cyan-400 border border-cyan-500/30">
                          UTR: {claim.utr}
                        </span>
                        <span className={`px-1.5 py-0.5 rounded text-[9px] uppercase font-bold ${
                          isFulfilled
                            ? 'bg-emerald-500/10 text-emerald-400 border border-emerald-500/30'
                            : isInProgress
                            ? 'bg-purple-500/10 text-purple-400 border border-purple-500/30'
                            : isBankVerified
                            ? 'bg-cyan-500/10 text-cyan-400 border border-cyan-500/30'
                            : 'bg-amber-500/10 text-amber-400 border border-amber-500/30'
                        }`}>
                          {isFulfilled ? 'FULFILLED' : isInProgress ? 'FULFILLMENT IN PROGRESS' : isBankVerified ? 'BANK VERIFIED (DELIVERY PENDING)' : 'PAYMENT_CLAIMED'}
                        </span>
                      </div>
                      <div className="text-[11px] text-slate-400 flex flex-wrap items-center gap-3">
                        <span>Payer: <strong className="text-slate-300">{claim.payer_name || claim.payerVpa || 'UPI Buyer'}</strong></span>
                        {claim.service_rendered && <span>Service: {claim.service_rendered}</span>}
                        <span>Claimed: {new Date(claim.claimed_at || claim.created_at || Date.now()).toLocaleTimeString()}</span>
                      </div>
                    </div>

                    <div className="flex items-center gap-2 shrink-0">
                      {isFulfilled ? (
                        <div className="flex items-center gap-2">
                          <span className="px-3 py-1.5 rounded-lg bg-emerald-500/20 text-emerald-300 border border-emerald-500/40 text-xs font-bold inline-flex items-center gap-1.5">
                            <Check className="w-3.5 h-3.5" />
                            Verified &amp; Delivered
                          </span>
                          {(claim.download_url || claim.downloadUrl || verificationFeedback?.downloadUrl) && (
                            <a
                              href={claim.download_url || claim.downloadUrl || verificationFeedback?.downloadUrl}
                              target="_blank"
                              rel="noopener noreferrer"
                              className="px-2.5 py-1.5 rounded-lg bg-emerald-600 text-white font-bold hover:bg-emerald-500 text-xs inline-flex items-center gap-1"
                            >
                              Download Fix-Pack &rarr;
                            </a>
                          )}
                        </div>
                      ) : (isBankVerified || isInProgress) ? (
                        <button
                          onClick={() => handleRetryFulfillment(claim)}
                          disabled={isBusy}
                          className="px-3.5 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-500 disabled:opacity-50 text-white font-bold text-xs flex items-center gap-1.5 shadow-sm transition-all"
                        >
                          <RefreshCw className={`w-3.5 h-3.5 ${retryingFulfillmentId === claim.id ? 'animate-spin' : ''}`} />
                          {retryingFulfillmentId === claim.id ? 'Retrying Delivery...' : 'Retry Fulfilment & Receipt'}
                        </button>
                      ) : (
                        <button
                          onClick={() => handleVerifyBankCredit(claim)}
                          disabled={isBusy}
                          className="px-3.5 py-1.5 rounded-lg bg-emerald-600 hover:bg-emerald-500 disabled:opacity-50 text-white font-bold text-xs flex items-center gap-1.5 shadow-sm transition-all"
                        >
                          <ShieldCheck className="w-3.5 h-3.5" />
                          {verifyingClaimId === claim.id ? 'Verifying & Generating...' : 'Verify Bank Credit & Deliver Fix-Pack'}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      {/* Transactions Audit Table */}
      <div className="rounded-xl bg-slate-900/70 border border-slate-800 overflow-hidden">
        <div className="p-4 border-b border-slate-800 flex items-center justify-between">
          <h3 className="text-sm font-semibold text-white flex items-center gap-2">
            <CreditCard className="w-4 h-4 text-cyan-400" />
            Verified Transaction Feed ({transactions.length})
          </h3>
          <span className="text-xs text-slate-400">
            Showing filter: <strong className="text-slate-200">{filterMode}</strong>
          </span>
        </div>

        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs text-slate-300">
            <thead className="bg-slate-950/70 text-slate-400 uppercase tracking-wider text-[11px] border-b border-slate-800">
              <tr>
                <th className="px-4 py-3">Invoice #</th>
                <th className="px-4 py-3">Amount (INR)</th>
                <th className="px-4 py-3">Payment Mode</th>
                <th className="px-4 py-3">Service Rendered</th>
                <th className="px-4 py-3">Attribution</th>
                <th className="px-4 py-3">Classification</th>
                <th className="px-4 py-3">Status</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-slate-800/60">
              {transactions.length === 0 ? (
                <tr>
                  <td colSpan={7} className="px-4 py-8 text-center text-slate-500">
                    No transactions found for filter mode {filterMode}.
                  </td>
                </tr>
              ) : (
                transactions.map((tx) => (
                  <tr key={tx.id} className="hover:bg-slate-800/40 transition-colors">
                    <td className="px-4 py-3 font-mono font-medium text-slate-200">
                      {tx.invoiceNumber}
                    </td>
                    <td className="px-4 py-3 font-semibold text-white">
                      {formatINR(tx.amountINR)}
                    </td>
                    <td className="px-4 py-3">
                      <span className="px-2 py-0.5 rounded bg-slate-800 text-slate-300 border border-slate-700">
                        {tx.paymentMethod}
                      </span>
                    </td>
                    <td className="px-4 py-3 text-slate-400 max-w-xs truncate">
                      {tx.serviceRendered || 'General Dental Treatment'}
                    </td>
                    <td className="px-4 py-3">
                      <span className={tx.campaignId ? 'text-cyan-400 font-medium' : 'text-slate-500'}>
                        {tx.campaignId ? 'Campaign Attributed' : 'Direct Walk-in'}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      <span
                        className={`px-2 py-0.5 rounded text-[10px] font-semibold border ${
                          tx.classification === 'REAL'
                            ? 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30'
                            : tx.classification === 'TEST'
                            ? 'bg-amber-500/10 text-amber-400 border-amber-500/30'
                            : 'bg-blue-500/10 text-blue-400 border-blue-500/30'
                        }`}
                      >
                        {tx.classification}
                      </span>
                    </td>
                    <td className="px-4 py-3">
                      <span className="flex items-center gap-1 text-emerald-400 font-medium">
                        <CheckCircle2 className="w-3.5 h-3.5" />
                        {tx.status}
                      </span>
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </div>

      {/* Ingest Modal */}
      {showModal && (
        <div className="fixed inset-0 z-50 bg-black/70 backdrop-blur-sm flex items-center justify-center p-4">
          <div className="bg-slate-900 border border-slate-800 rounded-xl max-w-md w-full p-6 space-y-4 shadow-2xl">
            <div className="flex items-center justify-between pb-3 border-b border-slate-800">
              <h3 className="font-bold text-white text-base flex items-center gap-2">
                <Plus className="w-5 h-5 text-emerald-400" />
                Ingest New Transaction
              </h3>
              <button
                onClick={() => setShowModal(false)}
                className="text-slate-400 hover:text-white text-sm"
              >
                ✕
              </button>
            </div>

            <form onSubmit={handleCreateTransaction} className="space-y-4 text-xs">
              <div>
                <label className="block text-slate-300 font-medium mb-1">
                  Amount in Indian Rupees (INR)
                </label>
                <input
                  type="number"
                  value={amount}
                  onChange={(e) => setAmount(e.target.value)}
                  required
                  className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-white font-mono"
                />
              </div>

              <div>
                <label className="block text-slate-300 font-medium mb-1">
                  Payment Method
                </label>
                <select
                  value={method}
                  onChange={(e) => setMethod(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-white"
                >
                  <option value="UPI">UPI (PhonePe, GPay, Paytm)</option>
                  <option value="NO_COST_EMI">0% No-Cost EMI (Bajaj Finserv, Pine Labs)</option>
                  <option value="CREDIT_CARD">Credit Card</option>
                  <option value="NETBANKING">Netbanking</option>
                  <option value="CASH">In-Clinic Cash</option>
                </select>
              </div>

              <div>
                <label className="block text-slate-300 font-medium mb-1">
                  Service Rendered
                </label>
                <input
                  type="text"
                  value={service}
                  onChange={(e) => setService(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-white"
                />
              </div>

              <div>
                <label className="block text-slate-300 font-medium mb-1">
                  Data Classification
                </label>
                <select
                  value={classification}
                  onChange={(e: any) => setClassification(e.target.value)}
                  className="w-full bg-slate-950 border border-slate-700 rounded-lg px-3 py-2 text-white"
                >
                  <option value="TEST">TEST (Sandbox Verification)</option>
                  <option value="REAL">REAL (Production Clinic Ledger - Owner Sign-off Required)</option>
                </select>
              </div>

              {classification === 'REAL' && (
                <div className="p-3 bg-emerald-950/30 border border-emerald-500/40 rounded-lg space-y-3">
                  <div className="flex items-center gap-1.5 text-emerald-400 font-semibold text-[11px]">
                    <Lock className="w-3.5 h-3.5" />
                    Clinic Owner Audit Verification
                  </div>
                  <div>
                    <label className="block text-slate-300 font-medium mb-1">
                      Verification Source
                    </label>
                    <select
                      value={verificationSource}
                      onChange={(e) => setVerificationSource(e.target.value)}
                      className="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-white"
                    >
                      <option value="BANK_STATEMENT">Clinic Bank Account Statement (HDFC/ICICI)</option>
                      <option value="RAZORPAY_PORTAL">Razorpay Settlement Dashboard</option>
                      <option value="CLINIC_POS_RECEIPT">In-Clinic EDC / POS Printed Slip</option>
                      <option value="PHONEPE_PG">PhonePe PG Settlement</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-slate-300 font-medium mb-1">
                      External Transaction Reference / UTR
                    </label>
                    <input
                      type="text"
                      placeholder="e.g. UTR-HDFC-98472917"
                      value={transactionRef}
                      onChange={(e) => setTransactionRef(e.target.value)}
                      required={classification === 'REAL'}
                      className="w-full bg-slate-950 border border-slate-700 rounded-lg px-2.5 py-1.5 text-white font-mono text-[11px]"
                    />
                  </div>
                </div>
              )}

              {formError && (
                <div role="alert" className="p-2.5 rounded-lg bg-rose-500/10 border border-rose-500/30 text-rose-300 text-xs">
                  {formError}
                </div>
              )}

              <div className="pt-2 flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => { setFormError(null); setShowModal(false); }}
                  className="px-4 py-2 rounded-lg bg-slate-800 text-slate-300 hover:bg-slate-700 font-medium"
                >
                  Cancel
                </button>
                <button
                  type="submit"
                  disabled={isIngesting}
                  className="px-4 py-2 rounded-lg bg-emerald-600 hover:bg-emerald-500 text-white font-semibold flex items-center gap-1"
                >
                  {isIngesting ? 'Recording...' : 'Record Transaction'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {fiveLineLedger && (
        <div className="p-6 rounded-xl bg-slate-900 border border-slate-800 space-y-3 shadow-sm">
          <div className="flex items-center justify-between flex-wrap gap-2">
            <h3 className="text-sm font-bold text-white">5-Line Separated Revenue Ledger</h3>
            <span className="text-[11px] text-slate-400">{fiveLineLedger.note}</span>
          </div>
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-6 gap-3 text-xs">
            <div className="p-3 rounded-lg bg-slate-950 border border-slate-800">
              <div className="text-slate-400">Affiliate INR</div>
              <div className="text-base font-bold text-cyan-300 mt-0.5">{formatINR(fiveLineLedger.affiliateInr)}</div>
            </div>
            <div className="p-3 rounded-lg bg-slate-950 border border-slate-800">
              <div className="text-slate-400">Direct Sponsorship INR</div>
              <div className="text-base font-bold text-indigo-300 mt-0.5">{formatINR(fiveLineLedger.directSponsorshipInr)}</div>
            </div>
            <div className="p-3 rounded-lg bg-slate-950 border border-slate-800">
              <div className="text-slate-400">SiteFix INR</div>
              <div className="text-base font-bold text-emerald-300 mt-0.5">{formatINR(fiveLineLedger.siteFixInr)}</div>
            </div>
            <div className="p-3 rounded-lg bg-slate-950 border border-slate-800">
              <div className="text-slate-400">Telegram Stars (XTR)</div>
              <div className="text-base font-bold text-amber-300 mt-0.5">{fiveLineLedger.telegramStarsXtr} XTR</div>
            </div>
            <div className="p-3 rounded-lg bg-slate-950 border border-slate-800">
              <div className="text-slate-400">Telegram TON</div>
              <div className="text-base font-bold text-sky-300 mt-0.5">{fiveLineLedger.telegramTon} TON</div>
            </div>
            <div className="p-3 rounded-lg bg-slate-950 border border-emerald-500/30">
              <div className="text-slate-400">Bank Settled INR (Proof-Verified)</div>
              <div className="text-base font-bold text-emerald-400 mt-0.5">{formatINR(fiveLineLedger.bankSettledInr)}</div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
