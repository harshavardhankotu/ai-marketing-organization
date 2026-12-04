import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Code2,
  FileCheck2,
  Lock,
  ShieldCheck,
  Sparkles,
  XCircle
} from 'lucide-react';

/**
 * Structurally compatible with packages/sitefix-core/src/types.ts
 * so this component mounts in Vite SPA or standalone previews with zero extra package coupling.
 */
export type SiteFixFindingCategory =
  | 'HTML_METADATA'
  | 'STRUCTURED_DATA'
  | 'SEARCH_ACCESSIBILITY'
  | 'PERFORMANCE_INDICATORS'
  | 'CONVERSION_PATH';

export type SiteFixFindingStatus =
  | 'PASS'
  | 'WARNING'
  | 'ISSUE'
  | 'NOT_CHECKED'
  | 'NOT_APPLICABLE'
  | 'NEEDS_USER_CONFIRMATION';

export type SiteFixFindingSeverity = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW' | 'INFO';

export interface SiteFixAuditFinding {
  id: string;
  category: SiteFixFindingCategory;
  title: string;
  status: SiteFixFindingStatus;
  severity: SiteFixFindingSeverity;
  location: string;
  evidence: string;
  explanation: string;
  recommendation: string;
  confidence: number;
  canAutoGenerate: boolean;
  needsUserConfirmation: boolean;
}

export interface SiteFixAuditMetrics {
  httpStatus: number;
  responseTimeMs: number;
  htmlSizeBytes: number;
  contentType: string;
  redirectChain: string[];
  hasRobotsTxt: boolean;
  hasSitemap: boolean;
  jsonLdTypesFound: string[];
  contactChannelsFound: string[];
}

export interface SiteFixAuditPreview {
  title: string;
  metaDescription: string;
  canonicalUrl: string;
  ogTitle: string;
  ogDescription?: string;
  ogImage: string;
  ogUrl?: string;
  ogType?: string;
  twitterCard?: string;
  fixPackSnippetPreview: string;
}

export interface SiteFixScanResult {
  auditId: string;
  url: string;
  domain?: string;
  scannedAt: string;
  overallStatus: 'OPTIMIZED' | 'NEEDS_IMPROVEMENT' | 'ACTION_REQUIRED';
  score: number;
  scoreExplanation: string;
  findings: SiteFixAuditFinding[];
  metrics: SiteFixAuditMetrics;
  preview: SiteFixAuditPreview;
  disclosures?: {
    notFullCrawl: boolean;
    noRankGuarantee: boolean;
    noWebVitalsClaim: boolean;
  };
}

export type SiteFixPaymentMode = 'LIVE' | 'SANDBOX' | 'UNCONFIGURED';

export interface BeforeAfterDeliverableRow {
  id: string;
  deliverableName: string;
  fileOrTarget: string;
  beforeObserved: string;
  afterIncluded: string;
  fixesDetectedGap: boolean;
}

export interface FixPackCheckoutRequest {
  auditId: string;
  sku: 'SITEFIX_AI_PACK_V1';
  amountINR: 499;
  domainOrUrl: string;
  buyerEmail: string;
  source: string;
}

export interface FixPackPreviewCardProps {
  result: SiteFixScanResult;
  paymentMode?: SiteFixPaymentMode;
  source?: string;
  defaultBuyerEmail?: string;
  isSubmittingCheckout?: boolean;
  checkoutError?: string | null;
  /**
   * Optional override for firing the `preview_displayed` funnel telemetry event.
   * Defaults to POST /api/v1/referrals/beacon with keepalive: true.
   */
  onPreviewDisplayed?: (payload: {
    auditId: string;
    url: string;
    source: string;
    topIssueIds: string[];
  }) => void | Promise<void>;
  /**
   * Invoked when the user submits valid email + clicks the Razorpay/UPI CTA.
   * If omitted, falls back to calling POST /api/v1/payments/razorpay/create-order.
   */
  onCheckoutStart?: (request: FixPackCheckoutRequest) => void | Promise<void>;
}

export const SITEFIX_PREVIEW_COPY = {
  sku: 'SITEFIX_AI_PACK_V1' as const,
  priceINR: 499 as const,
  eyebrow: 'SITEFIX AI · READY-TO-PASTE FIX-PACK',
  headline: 'Fix the exact technical gaps detected on your live URL',
  subheadline:
    'Built deterministically from your HTML scan evidence. Copy-paste ready metadata, WhatsApp/Open Graph cards, JSON-LD schema, and crawler directives.',
  guaranteeTitle: 'Instant Download + 24-Hour Delivery Guarantee',
  guaranteeDetail:
    'Automated browser download and email receipt immediately after Razorpay/UPI payment capture, backed by a 24-hour delivery guarantee and 1 free 7-day verification recheck (full refund if technical fixes fail recheck validation).',
  ctaLabelLive: 'Get Fix-Pack via Razorpay / UPI — ₹499',
  ctaLabelSandbox: 'Test Fix-Pack Checkout (Sandbox) — ₹499',
  ctaLabelUnconfigured: 'Checkout Temporarily Unavailable',
  honestyDisclosure:
    'Factual single-URL technical inspection. No search-engine ranking or Core Web Vitals guarantees are claimed.'
} as const;

const SEVERITY_RANK: Record<SiteFixFindingSeverity, number> = {
  CRITICAL: 0,
  HIGH: 1,
  MEDIUM: 2,
  LOW: 3,
  INFO: 4
};

const STATUS_RANK: Record<SiteFixFindingStatus, number> = {
  ISSUE: 0,
  WARNING: 1,
  NEEDS_USER_CONFIRMATION: 2,
  NOT_CHECKED: 3,
  NOT_APPLICABLE: 4,
  PASS: 5
};

const CATEGORY_LABELS: Record<SiteFixFindingCategory, string> = {
  HTML_METADATA: 'HTML & Metadata',
  STRUCTURED_DATA: 'Schema.org JSON-LD',
  SEARCH_ACCESSIBILITY: 'Crawler & Indexing',
  PERFORMANCE_INDICATORS: 'Page Payload & Speed',
  CONVERSION_PATH: 'Lead & Contact Path'
};

export function extractDomainLabel(result: Pick<SiteFixScanResult, 'domain' | 'url'>): string {
  if (result.domain && result.domain.trim()) return result.domain.trim();
  try {
    return new URL(result.url).hostname;
  } catch {
    return result.url.replace(/^https?:\/\//i, '').split('/')[0] || 'your website';
  }
}

/**
 * Deterministically picks the top 3 actionable defects from a SiteAuditResult
 * so the user immediately sees their highest-impact real gaps.
 */
export function selectTopThreeFindings(findings: SiteFixAuditFinding[]): SiteFixAuditFinding[] {
  const actionable = (findings || []).filter(
    (f) => f.status === 'ISSUE' || f.status === 'WARNING' || f.status === 'NEEDS_USER_CONFIRMATION'
  );
  const sorted = [...actionable].sort((a, b) => {
    const statusDelta = (STATUS_RANK[a.status] ?? 9) - (STATUS_RANK[b.status] ?? 9);
    if (statusDelta !== 0) return statusDelta;
    const sevDelta = (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9);
    if (sevDelta !== 0) return sevDelta;
    if (a.canAutoGenerate !== b.canAutoGenerate) return a.canAutoGenerate ? -1 : 1;
    return (b.confidence || 0) - (a.confidence || 0);
  });
  return sorted.slice(0, 3);
}

/**
 * Builds concrete Before -> After rows directly from scanner metrics & preview evidence.
 */
export function buildBeforeAfterDeliverables(result: SiteFixScanResult): BeforeAfterDeliverableRow[] {
  const domain = extractDomainLabel(result);
  const hasMissingTitle = result.preview.title.startsWith('(No ');
  const hasMissingDesc = result.preview.metaDescription.startsWith('(No ');
  const hasMissingOg =
    result.preview.ogTitle.startsWith('(No ') || result.preview.ogImage.startsWith('(No ');
  const jsonLdTypes = result.metrics.jsonLdTypesFound || [];
  const hasSchema = jsonLdTypes.length > 0;
  const hasRobotsAndSitemap = Boolean(result.metrics.hasRobotsTxt && result.metrics.hasSitemap);

  return [
    {
      id: 'head_metadata',
      deliverableName: 'Clean <head> Title, Description & Canonical',
      fileOrTarget: 'index.html / layout <head>',
      beforeObserved:
        hasMissingTitle || hasMissingDesc
          ? `Title: ${result.preview.title} · Description: ${result.preview.metaDescription}`
          : `Observed title (${result.preview.title.length} chars) & canonical: ${result.preview.canonicalUrl}`,
      afterIncluded: `Validated <title>, 140–155 char meta description, and self-referencing canonical URL for https://${domain}`,
      fixesDetectedGap: hasMissingTitle || hasMissingDesc || result.preview.canonicalUrl.startsWith('(No ')
    },
    {
      id: 'social_cards',
      deliverableName: 'WhatsApp, Open Graph & X Share Cards',
      fileOrTarget: 'og:* & twitter:* meta tags',
      beforeObserved: hasMissingOg
        ? `og:title: ${result.preview.ogTitle} · og:image: ${result.preview.ogImage}`
        : `Partial Open Graph tags detected (Twitter card: ${result.preview.twitterCard || 'missing'})`,
      afterIncluded:
        'Complete HTTPS og:title, og:description, og:image (1200×630 spec), og:url, and summary_large_image Twitter tags',
      fixesDetectedGap: hasMissingOg || !result.preview.twitterCard
    },
    {
      id: 'schema_jsonld',
      deliverableName: 'Syntax-Validated Schema.org JSON-LD',
      fileOrTarget: '<script type="application/ld+json">',
      beforeObserved: hasSchema
        ? `Detected types: ${jsonLdTypes.join(', ')} (checked for missing recommended fields)`
        : 'No valid JSON-LD structured data blocks detected on inspected URL',
      afterIncluded:
        'Copy-paste Organization / WebSite / LocalBusiness JSON-LD pre-filled from your scanned URL with zero syntax errors',
      fixesDetectedGap: !hasSchema
    },
    {
      id: 'crawler_directives',
      deliverableName: 'Search Crawler Directives & Verification Checklist',
      fileOrTarget: 'robots.txt + sitemap.xml + checklist.md',
      beforeObserved: `robots.txt: ${result.metrics.hasRobotsTxt ? 'reachable' : 'missing/unreachable'} · sitemap.xml: ${result.metrics.hasSitemap ? 'reachable' : 'missing/unreachable'}`,
      afterIncluded:
        'Deploy-ready robots.txt, starter sitemap.xml, step-by-step paste checklist, and 1 automated 7-day verification recheck token',
      fixesDetectedGap: !hasRobotsAndSitemap
    }
  ];
}

function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email.trim());
}

export const FixPackPreviewCard: React.FC<FixPackPreviewCardProps> = ({
  result,
  paymentMode = 'LIVE',
  source = 'web',
  defaultBuyerEmail = '',
  isSubmittingCheckout = false,
  checkoutError = null,
  onPreviewDisplayed,
  onCheckoutStart
}) => {
  const [buyerEmail, setBuyerEmail] = useState(defaultBuyerEmail);
  const [localError, setLocalError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);
  const [showSnippetPreview, setShowSnippetPreview] = useState(false);

  // Deduplicates preview_displayed beacon to fire exactly once per auditId render
  const reportedAuditIdsRef = useRef<Set<string>>(new Set());

  const domain = useMemo(() => extractDomainLabel(result), [result]);
  const topThreeFindings = useMemo(() => selectTopThreeFindings(result.findings), [result.findings]);
  const deliverables = useMemo(() => buildBeforeAfterDeliverables(result), [result]);

  const defectCounts = useMemo(() => {
    let criticalOrHigh = 0;
    let warnings = 0;
    for (const f of result.findings || []) {
      if (f.status === 'ISSUE' || f.severity === 'CRITICAL' || f.severity === 'HIGH') {
        criticalOrHigh += 1;
      } else if (f.status === 'WARNING' || f.severity === 'MEDIUM') {
        warnings += 1;
      }
    }
    return { criticalOrHigh, warnings };
  }, [result.findings]);

  // Reliably fire `preview_displayed` once this Fix-Pack preview mounts for a completed auditId
  useEffect(() => {
    const auditId = String(result?.auditId || '').trim();
    if (!auditId || reportedAuditIdsRef.current.has(auditId)) return;
    reportedAuditIdsRef.current.add(auditId);

    const payload = {
      auditId,
      url: result.url,
      source,
      topIssueIds: topThreeFindings.map((f) => f.id)
    };

    if (onPreviewDisplayed) {
      Promise.resolve(onPreviewDisplayed(payload)).catch(() => {});
      return;
    }

    try {
      fetch('/api/v1/referrals/beacon', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          stage: 'preview_displayed',
          event: 'preview_displayed',
          source,
          auditId,
          url: result.url
        }),
        keepalive: true
      }).catch(() => {});
    } catch {
      // Non-blocking telemetry
    }
  }, [result.auditId, result.url, source, topThreeFindings, onPreviewDisplayed]);

  const isBusy = isSubmittingCheckout || submitting;
  const isCheckoutDisabled = paymentMode === 'UNCONFIGURED' || isBusy;

  const ctaLabel =
    paymentMode === 'UNCONFIGURED'
      ? SITEFIX_PREVIEW_COPY.ctaLabelUnconfigured
      : paymentMode === 'SANDBOX'
        ? SITEFIX_PREVIEW_COPY.ctaLabelSandbox
        : SITEFIX_PREVIEW_COPY.ctaLabelLive;

  const handleCheckoutSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setLocalError(null);

    const cleanEmail = buyerEmail.trim();
    if (!isValidEmail(cleanEmail)) {
      setLocalError('Enter a valid delivery email address so we can send your receipt and download link.');
      return;
    }

    const request: FixPackCheckoutRequest = {
      auditId: result.auditId,
      sku: SITEFIX_PREVIEW_COPY.sku,
      amountINR: SITEFIX_PREVIEW_COPY.priceINR,
      domainOrUrl: domain,
      buyerEmail: cleanEmail,
      source
    };

    try {
      setSubmitting(true);
      if (onCheckoutStart) {
        await onCheckoutStart(request);
      } else {
        const res = await fetch('/api/v1/payments/razorpay/create-order', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(request)
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok || !data?.success) {
          setLocalError(data?.error || 'Could not start Razorpay checkout. Please try again.');
        }
      }
    } catch (err: unknown) {
      setLocalError(err instanceof Error ? err.message : 'Checkout request failed. Please retry.');
    } finally {
      setSubmitting(false);
    }
  };

  const activeError = localError || checkoutError;

  return (
    <section
      aria-labelledby="sitefix-fixpack-heading"
      data-audit-id={result.auditId}
      data-funnel-stage="preview_displayed"
      className="w-full max-w-4xl mx-auto rounded-2xl bg-slate-950 text-slate-100 border border-slate-800 overflow-hidden"
    >
      {/* Top Diagnostic Header */}
      <div className="px-6 py-6 sm:px-8 border-b border-slate-800 bg-slate-900/60">
        <div className="flex flex-col sm:flex-row sm:items-start sm:justify-between gap-4">
          <div className="space-y-2">
            <p className="text-xs font-semibold uppercase tracking-widest text-emerald-400">
              {SITEFIX_PREVIEW_COPY.eyebrow}
            </p>
            <h2
              id="sitefix-fixpack-heading"
              className="text-2xl sm:text-3xl font-bold tracking-tight text-white [text-wrap:balance]"
            >
              {SITEFIX_PREVIEW_COPY.headline}
            </h2>
            <p className="text-sm text-slate-300 max-w-2xl leading-relaxed">
              Inspected <span className="font-mono text-slate-100">{domain}</span>
              {' · '}
              <span className="tabular-nums text-rose-400 font-semibold">
                {defectCounts.criticalOrHigh} priority issue{defectCounts.criticalOrHigh === 1 ? '' : 's'}
              </span>
              {' · '}
              <span className="tabular-nums text-amber-300 font-semibold">
                {defectCounts.warnings} warning{defectCounts.warnings === 1 ? '' : 's'}
              </span>
              {' · '}
              <span className="tabular-nums text-slate-400">HTTP {result.metrics.httpStatus}</span>
            </p>
          </div>

          <div className="flex sm:flex-col items-baseline sm:items-end justify-between sm:justify-start shrink-0 pt-1">
            <span className="text-xs uppercase tracking-wider text-slate-400">Scan Score</span>
            <div className="flex items-baseline gap-1 font-mono tabular-nums">
              <span className="text-3xl font-extrabold text-white">{result.score}</span>
              <span className="text-sm text-slate-400">/ 100</span>
            </div>
          </div>
        </div>
      </div>

      {/* Section 1: Top 3 Concrete Issues Detected on User's Real URL */}
      <div className="px-6 py-6 sm:px-8 border-b border-slate-800">
        <div className="flex items-center justify-between gap-2 mb-4">
          <h3 className="text-base font-semibold text-white">
            Top {topThreeFindings.length || 0} Concrete Issues Found on {domain}
          </h3>
          <span className="text-xs text-slate-400 font-mono">Audit #{result.auditId.slice(0, 12)}</span>
        </div>

        {topThreeFindings.length === 0 ? (
          <div className="rounded-xl border border-slate-800 bg-slate-900/40 p-4 flex items-start gap-3">
            <CheckCircle2 className="w-5 h-5 text-emerald-400 shrink-0 mt-0.5" />
            <div className="text-sm text-slate-300">
              No critical HTML metadata or crawler defects were detected on the inspected URL. You can still
              export the clean reference Fix-Pack templates and 7-day recheck bundle below.
            </div>
          </div>
        ) : (
          <ol className="space-y-3">
            {topThreeFindings.map((finding, idx) => {
              const isSevere = finding.severity === 'CRITICAL' || finding.severity === 'HIGH';
              return (
                <li
                  key={finding.id}
                  className="rounded-xl border border-slate-800 bg-slate-900/50 p-4 sm:p-5"
                >
                  <div className="flex items-start gap-3.5">
                    <div className="mt-0.5 shrink-0">
                      {isSevere ? (
                        <XCircle className="w-5 h-5 text-rose-400" aria-hidden="true" />
                      ) : (
                        <AlertTriangle className="w-5 h-5 text-amber-400" aria-hidden="true" />
                      )}
                    </div>
                    <div className="min-w-0 flex-1 space-y-1.5">
                      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs">
                        <span className="font-mono text-slate-400 tabular-nums">0{idx + 1}.</span>
                        <span className={isSevere ? 'font-semibold text-rose-400' : 'font-semibold text-amber-300'}>
                          {finding.severity}
                        </span>
                        <span className="text-slate-600" aria-hidden="true">·</span>
                        <span className="text-slate-400">{CATEGORY_LABELS[finding.category]}</span>
                        <span className="text-slate-600" aria-hidden="true">·</span>
                        <span className="font-mono text-slate-400">{finding.location}</span>
                      </div>

                      <h4 className="text-sm sm:text-base font-semibold text-white">{finding.title}</h4>

                      <p className="text-xs sm:text-sm text-slate-300 leading-relaxed">
                        <span className="text-slate-400 font-medium">Observed: </span>
                        {finding.evidence}
                      </p>

                      <p className="text-xs text-slate-400 leading-relaxed">
                        <span className="text-emerald-400 font-medium">Fix included: </span>
                        {finding.recommendation}
                      </p>
                    </div>
                  </div>
                </li>
              );
            })}
          </ol>
        )}
      </div>

      {/* Section 2: Exact Before / After Deliverables Included in the ₹499 Fix-Pack */}
      <div className="px-6 py-6 sm:px-8 border-b border-slate-800">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-2 mb-4">
          <h3 className="text-base font-semibold text-white flex items-center gap-2">
            <FileCheck2 className="w-4 h-4 text-emerald-400" aria-hidden="true" />
            Exact Before &amp; After Deliverables in Your ₹499 Fix-Pack
          </h3>
          <button
            type="button"
            onClick={() => setShowSnippetPreview((prev) => !prev)}
            className="inline-flex items-center gap-1.5 text-xs font-medium text-sky-400 hover:text-sky-300 self-start sm:self-auto min-h-[36px]"
          >
            <Code2 className="w-3.5 h-3.5" aria-hidden="true" />
            {showSnippetPreview ? 'Hide Sample Code Preview' : 'Preview Generated Code Snippet'}
          </button>
        </div>

        <div className="divide-y divide-slate-800 rounded-xl border border-slate-800 overflow-hidden bg-slate-900/30">
          {deliverables.map((row) => (
            <div key={row.id} className="p-4 sm:p-5 grid grid-cols-1 md:grid-cols-12 gap-3 md:gap-4">
              <div className="md:col-span-4 space-y-1">
                <div className="text-sm font-semibold text-white">{row.deliverableName}</div>
                <div className="text-xs font-mono text-slate-400">{row.fileOrTarget}</div>
              </div>
              <div className="md:col-span-4 space-y-1">
                <div className="text-[11px] uppercase tracking-wider font-semibold text-slate-500">
                  Before (Live Scan)
                </div>
                <p className="text-xs text-slate-300 leading-relaxed break-words">{row.beforeObserved}</p>
              </div>
              <div className="md:col-span-4 space-y-1">
                <div className="text-[11px] uppercase tracking-wider font-semibold text-emerald-400">
                  After (In ₹499 Fix-Pack)
                </div>
                <p className="text-xs text-slate-100 leading-relaxed">{row.afterIncluded}</p>
              </div>
            </div>
          ))}
        </div>

        {showSnippetPreview && result.preview.fixPackSnippetPreview && (
          <div className="mt-4 rounded-xl border border-slate-800 bg-slate-950 p-4 overflow-x-auto">
            <div className="flex items-center justify-between text-xs text-slate-400 mb-2">
              <span className="font-mono">snippet-preview.html · tailored for {domain}</span>
              <span>Full bundle unlocked after payment</span>
            </div>
            <pre className="text-xs font-mono text-emerald-300 whitespace-pre-wrap leading-relaxed">
              {result.preview.fixPackSnippetPreview}
            </pre>
          </div>
        )}
      </div>

      {/* Section 3: Guarantee & Single Frictionless Razorpay/UPI Checkout CTA */}
      <div className="px-6 py-6 sm:px-8 bg-slate-900/50 space-y-5">
        <div className="flex items-start gap-3 rounded-xl border border-emerald-500/25 bg-emerald-950/20 p-4">
          <ShieldCheck className="w-5 h-5 text-emerald-400 shrink-0 mt-0.5" aria-hidden="true" />
          <div className="space-y-1">
            <div className="text-sm font-semibold text-emerald-300">
              {SITEFIX_PREVIEW_COPY.guaranteeTitle}
            </div>
            <p className="text-xs text-slate-300 leading-relaxed">
              {SITEFIX_PREVIEW_COPY.guaranteeDetail}
            </p>
          </div>
        </div>

        <form onSubmit={handleCheckoutSubmit} noValidate className="space-y-4">
          <div className="grid grid-cols-1 sm:grid-cols-12 gap-3 items-end">
            <div className="sm:col-span-7 space-y-1.5">
              <label
                htmlFor={`sitefix-email-${result.auditId}`}
                className="block text-xs font-medium text-slate-300"
              >
                Delivery Email (for instant download token &amp; receipt)
              </label>
              <input
                id={`sitefix-email-${result.auditId}`}
                type="email"
                required
                autoComplete="email"
                value={buyerEmail}
                onChange={(e) => {
                  setBuyerEmail(e.target.value);
                  if (localError) setLocalError(null);
                }}
                placeholder="founder@yourbusiness.in"
                className="w-full min-h-[46px] px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-700 text-sm text-white placeholder:text-slate-500 focus:outline-none focus:border-emerald-400 focus:ring-1 focus:ring-emerald-400"
              />
            </div>

            <div className="sm:col-span-5">
              <button
                type="submit"
                disabled={isCheckoutDisabled}
                className="w-full min-h-[46px] px-5 py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 disabled:bg-slate-700 disabled:text-slate-400 text-slate-950 font-semibold text-sm inline-flex items-center justify-center gap-2 transition-colors cursor-pointer disabled:cursor-not-allowed"
              >
                {isBusy ? (
                  <>
                    <Sparkles className="w-4 h-4 animate-spin" aria-hidden="true" />
                    Creating Razorpay Order...
                  </>
                ) : (
                  <>
                    <span>{ctaLabel}</span>
                    <ArrowRight className="w-4 h-4" aria-hidden="true" />
                  </>
                )}
              </button>
            </div>
          </div>

          {activeError && (
            <p role="alert" className="text-xs text-rose-400 font-medium">
              {activeError}
            </p>
          )}

          <div className="flex flex-wrap items-center justify-between gap-2 pt-1 text-xs text-slate-400">
            <span className="inline-flex items-center gap-1.5">
              <Lock className="w-3.5 h-3.5 text-slate-500" aria-hidden="true" />
              One-time ₹499 · UPI, Cards &amp; NetBanking via Razorpay
              {paymentMode === 'SANDBOX' ? ' (Test Sandbox — No Real Charge)' : ''}
            </span>
            <span className="text-slate-500">{SITEFIX_PREVIEW_COPY.honestyDisclosure}</span>
          </div>
        </form>
      </div>
    </section>
  );
};

export default FixPackPreviewCard;
