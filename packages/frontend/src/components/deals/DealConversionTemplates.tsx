import React, { useMemo, useState } from 'react';
import { AlertTriangle, Check, Copy, Download, ExternalLink, Share2 } from 'lucide-react';

export type SocialShareFormat = 'whatsapp' | 'telegram' | 'instagram_story';

export interface StorefrontDealSummary {
  id: string;
  slug?: string;
  title: string;
  brand?: string;
  merchant: string;
  category: string;
  currentPriceINR?: number | null;
  pricePerMlINR?: number | null;
  unitLabel?: string | null;
  specPerRupeeLabel?: string | null;
  observedPoints?: Array<{ priceINR: number; observedAt: string }>;
  priceHistoryLabel?: string | null;
  lastCheckedAt?: string | null;
  redirectUrl?: string;
}

export interface PriceTruthShareCardProps {
  mode: 'deal' | 'comparison';
  primaryDeal: StorefrontDealSummary;
  comparedDeal?: StorefrontDealSummary;
  canonicalPath: string;
  siteName?: string;
  siteDomain?: string;
}

export interface OutOfStockRecoveryCardProps {
  reason: 'OUT_OF_STOCK' | 'EXPIRED';
  unavailableDeal: {
    id: string;
    title: string;
    merchant?: string;
    category: string;
    lastObservedPriceINR?: number | null;
    unitLabel?: string | null;
    lastCheckedAt?: string | null;
  };
  alternatives: StorefrontDealSummary[];
  allDealsHref?: string;
}

function formatInr(val?: number | null): string {
  if (typeof val !== 'number' || !Number.isFinite(val) || val <= 0) return 'Check merchant';
  return `₹${Math.round(val).toLocaleString('en-IN')}`;
}

function resolveUnitMetric(deal: StorefrontDealSummary): string {
  if (deal.unitLabel && deal.unitLabel.trim()) return deal.unitLabel.trim();
  if (typeof deal.pricePerMlINR === 'number' && deal.pricePerMlINR > 0) {
    return `₹${deal.pricePerMlINR.toFixed(2)} / ml`;
  }
  if (deal.specPerRupeeLabel && deal.specPerRupeeLabel.trim()) return deal.specPerRupeeLabel.trim();
  return 'Verified live merchant price';
}

function summarizeHistory(deal: StorefrontDealSummary): string {
  if (deal.priceHistoryLabel && deal.priceHistoryLabel.trim()) return deal.priceHistoryLabel.trim();
  const pts = (deal.observedPoints || []).filter((p) => Number.isFinite(p.priceINR) && p.priceINR > 0);
  if (pts.length >= 2) {
    const prices = pts.map((p) => p.priceINR);
    const since = String(pts[0]?.observedAt || '').slice(0, 10) || 'start';
    return `Observed ${formatInr(Math.min(...prices))}–${formatInr(Math.max(...prices))} across ${pts.length} checks since ${since}`;
  }
  if (pts.length === 1) {
    return `Observed ${formatInr(pts[0].priceINR)} · History building since ${String(pts[0].observedAt || '').slice(0, 10)}`;
  }
  return 'Observed live price · History building';
}

function escapeXml(raw: string): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function buildSparklinePoints(
  points: Array<{ priceINR: number; observedAt: string }>,
  width: number,
  height: number
): string | null {
  const valid = (points || []).filter((p) => Number.isFinite(p.priceINR) && p.priceINR > 0);
  if (valid.length < 2) return null;
  const prices = valid.map((p) => p.priceINR);
  const minP = Math.min(...prices);
  const maxP = Math.max(...prices);
  const range = Math.max(1, maxP - minP);
  return valid
    .map((pt, i) => {
      const x = (i / (valid.length - 1)) * width;
      const y = height - ((pt.priceINR - minP) / range) * height;
      return `${x.toFixed(1)},${y.toFixed(1)}`;
    })
    .join(' ');
}

/**
 * Interactive Price Truth / Real ₹-per-ml & Spec-per-₹ Share Card for /deals/:slug and /vs/:slug.
 * Supports WhatsApp (1200×630), Telegram (1200×630), and Instagram Story (1080×1920).
 */
export const PriceTruthShareCard: React.FC<PriceTruthShareCardProps> = ({
  mode,
  primaryDeal,
  comparedDeal,
  canonicalPath,
  siteName = 'Price Drop Deals',
  siteDomain = 'pricedropdeals.in'
}) => {
  const [format, setFormat] = useState<SocialShareFormat>('whatsapp');
  const [copied, setCopied] = useState(false);

  const isComparison = mode === 'comparison' && Boolean(comparedDeal);
  const isStory = format === 'instagram_story';
  const primaryHistory = useMemo(() => summarizeHistory(primaryDeal), [primaryDeal]);
  const comparedHistory = useMemo(() => (comparedDeal ? summarizeHistory(comparedDeal) : ''), [comparedDeal]);
  const sparkline1 = useMemo(
    () => buildSparklinePoints(primaryDeal.observedPoints || [], 260, 48),
    [primaryDeal.observedPoints]
  );

  const shareCaption = useMemo(() => {
    if (isComparison && comparedDeal) {
      return `#Ad Price Truth Comparison: ${primaryDeal.title} (${formatInr(primaryDeal.currentPriceINR)} · ${resolveUnitMetric(primaryDeal)}) vs ${comparedDeal.title} (${formatInr(comparedDeal.currentPriceINR)} · ${resolveUnitMetric(comparedDeal)}). Observed prices only: https://${siteDomain}${canonicalPath}`;
    }
    return `#Ad Price Truth: ${primaryDeal.title} at ${formatInr(primaryDeal.currentPriceINR)} (${resolveUnitMetric(primaryDeal)}). ${primaryHistory}. https://${siteDomain}${canonicalPath}`;
  }, [isComparison, comparedDeal, primaryDeal, primaryHistory, siteDomain, canonicalPath]);

  const handleCopyCaption = async () => {
    try {
      await navigator.clipboard.writeText(shareCaption);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard unavailable
    }
  };

  const handleDownloadSvg = () => {
    const w = isStory ? 1080 : 1200;
    const h = isStory ? 1920 : 630;
    const title = escapeXml(primaryDeal.title.slice(0, 64));
    const unit = escapeXml(resolveUnitMetric(primaryDeal));
    const price = escapeXml(formatInr(primaryDeal.currentPriceINR));
    const hist = escapeXml(primaryHistory.slice(0, 72));
    const svgText = `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}">
  <rect width="${w}" height="${h}" fill="#090d16" />
  <rect x="32" y="32" width="${w - 64}" height="${h - 64}" rx="24" fill="#0f172a" stroke="#1e293b" stroke-width="2" />
  <text x="72" y="96" fill="#10b981" font-family="system-ui, sans-serif" font-size="20" font-weight="700">PRICE TRUTH · ${escapeXml(primaryDeal.category.toUpperCase())}</text>
  <text x="${w - 72}" y="96" text-anchor="end" fill="#94a3b8" font-family="system-ui, sans-serif" font-size="18">#Ad</text>
  <text x="72" y="${isStory ? 220 : 172}" fill="#f8fafc" font-family="system-ui, sans-serif" font-size="${isStory ? 44 : 34}" font-weight="800">${title}</text>
  <text x="72" y="${isStory ? 360 : 284}" fill="#f8fafc" font-family="monospace" font-size="${isStory ? 84 : 64}" font-weight="800">${price}</text>
  <text x="72" y="${isStory ? 440 : 344}" fill="#10b981" font-family="monospace" font-size="${isStory ? 36 : 26}" font-weight="700">${unit}</text>
  <text x="72" y="${isStory ? 540 : 420}" fill="#cbd5e1" font-family="system-ui, sans-serif" font-size="${isStory ? 26 : 18}">${hist}</text>
  <text x="72" y="${h - 72}" fill="#94a3b8" font-family="monospace" font-size="18">${escapeXml(siteName)} · ${escapeXml(siteDomain)}${escapeXml(canonicalPath)}</text>
</svg>`;
    const blob = new Blob([svgText], { type: 'image/svg+xml;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `price-truth-${primaryDeal.slug || primaryDeal.id}-${format}.svg`;
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <section
      aria-label="Price Truth Share Card"
      className="rounded-2xl bg-slate-950 border border-slate-800 p-5 sm:p-6 space-y-5 text-slate-100"
    >
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div>
          <p className="text-xs font-semibold uppercase tracking-widest text-emerald-400">
            Price Truth Share Card
          </p>
          <h3 className="text-base font-semibold text-white">
            Honest ₹-per-ml &amp; Spec-per-₹ Card for WhatsApp, Telegram &amp; Stories
          </h3>
        </div>

        <div className="inline-flex rounded-xl border border-slate-800 bg-slate-900 p-1 self-start">
          {(
            [
              { id: 'whatsapp', label: 'WhatsApp 1200×630' },
              { id: 'telegram', label: 'Telegram 1200×630' },
              { id: 'instagram_story', label: 'IG Story 9:16' }
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => setFormat(tab.id)}
              className={`px-3 py-1.5 rounded-lg text-xs font-medium min-h-[36px] transition-colors ${
                format === tab.id
                  ? 'bg-slate-800 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {tab.label}
            </button>
          ))}
        </div>
      </div>

      {/* Rendered Card Surface */}
      <div
        className={`mx-auto rounded-2xl border border-slate-800 bg-slate-900 p-5 sm:p-6 flex flex-col justify-between gap-5 ${
          isStory ? 'max-w-sm aspect-[9/16]' : 'w-full'
        }`}
      >
        <div className="flex items-center justify-between text-xs">
          <span className="font-semibold uppercase tracking-wider text-emerald-400">
            Price Truth · {primaryDeal.category}
          </span>
          <span className="text-slate-400">#Ad · Observed Prices Only</span>
        </div>

        <div className={isComparison && !isStory ? 'grid grid-cols-1 md:grid-cols-2 gap-4' : 'space-y-4'}>
          <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-4 space-y-2.5">
            <div className="text-xs text-slate-400 uppercase tracking-wide">
              {primaryDeal.brand || primaryDeal.merchant} · {primaryDeal.merchant}
            </div>
            <h4 className="text-base sm:text-lg font-bold text-white leading-snug">
              {primaryDeal.title}
            </h4>
            <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 font-mono tabular-nums">
              <span className="text-2xl sm:text-3xl font-extrabold text-white">
                {formatInr(primaryDeal.currentPriceINR)}
              </span>
              <span className="text-sm font-semibold text-emerald-400">
                {resolveUnitMetric(primaryDeal)}
              </span>
            </div>
            {sparkline1 && (
              <svg viewBox="0 0 260 54" className="w-full h-12 overflow-visible" aria-hidden="true">
                <polyline
                  fill="none"
                  stroke="#10b981"
                  strokeWidth="2.5"
                  strokeLinecap="round"
                  strokeLinejoin="round"
                  points={sparkline1}
                />
              </svg>
            )}
            <p className="text-xs text-slate-400">{primaryHistory}</p>
          </div>

          {isComparison && comparedDeal && (
            <div className="rounded-xl border border-slate-800 bg-slate-950/70 p-4 space-y-2.5">
              <div className="text-xs text-slate-400 uppercase tracking-wide">
                {comparedDeal.brand || comparedDeal.merchant} · {comparedDeal.merchant}
              </div>
              <h4 className="text-base sm:text-lg font-bold text-white leading-snug">
                {comparedDeal.title}
              </h4>
              <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 font-mono tabular-nums">
                <span className="text-2xl sm:text-3xl font-extrabold text-white">
                  {formatInr(comparedDeal.currentPriceINR)}
                </span>
                <span className="text-sm font-semibold text-sky-400">
                  {resolveUnitMetric(comparedDeal)}
                </span>
              </div>
              <p className="text-xs text-slate-400">{comparedHistory}</p>
            </div>
          )}
        </div>

        <div className="flex items-center justify-between pt-3 border-t border-slate-800 text-xs text-slate-400">
          <span className="font-semibold text-slate-200">{siteName}</span>
          <span className="font-mono truncate max-w-[65%]">
            {siteDomain}
            {canonicalPath}
          </span>
        </div>
      </div>

      {/* Share Actions */}
      <div className="flex flex-wrap items-center gap-3">
        <button
          type="button"
          onClick={handleCopyCaption}
          className="inline-flex items-center gap-2 min-h-[44px] px-4 py-2 rounded-xl bg-slate-800 hover:bg-slate-700 text-sm font-medium text-white transition-colors"
        >
          {copied ? <Check className="w-4 h-4 text-emerald-400" /> : <Copy className="w-4 h-4" />}
          {copied ? 'Copied Honest Share Caption' : 'Copy Caption for WhatsApp / Telegram'}
        </button>

        <button
          type="button"
          onClick={handleDownloadSvg}
          className="inline-flex items-center gap-2 min-h-[44px] px-4 py-2 rounded-xl border border-slate-700 hover:border-slate-500 text-sm font-medium text-slate-200 transition-colors"
        >
          <Download className="w-4 h-4" />
          Download SVG ({format.replace('_', ' ')})
        </button>

        <a
          href={`https://wa.me/?text=${encodeURIComponent(shareCaption)}`}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center gap-2 min-h-[44px] px-4 py-2 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 text-sm font-semibold transition-colors"
        >
          <Share2 className="w-4 h-4" />
          Share on WhatsApp
        </a>
      </div>
    </section>
  );
};

/**
 * Out-of-Stock / Expired Deal Redirect Recovery Card (SPA React Component).
 * Immediately presents top 2 verified IN_STOCK alternatives in the same category.
 */
export const OutOfStockRecoveryCard: React.FC<OutOfStockRecoveryCardProps> = ({
  reason,
  unavailableDeal,
  alternatives,
  allDealsHref = '/deals'
}) => {
  const isExpired = reason === 'EXPIRED';
  const topTwo = (alternatives || []).slice(0, 2);

  return (
    <section
      aria-live="polite"
      className="w-full max-w-2xl mx-auto rounded-2xl bg-slate-950 border border-slate-800 overflow-hidden text-slate-100"
    >
      <div className="p-6 border-b border-slate-800 bg-amber-950/15 space-y-2">
        <div className="flex items-center gap-2 text-xs font-semibold uppercase tracking-wider text-amber-400">
          <AlertTriangle className="w-4 h-4 shrink-0" aria-hidden="true" />
          <span>
            {isExpired ? 'Offer Expired' : 'Out of Stock'} · {unavailableDeal.category}
          </span>
        </div>
        <h2 className="text-xl font-bold text-white tracking-tight">
          {isExpired ? 'This offer has expired' : 'This item is currently out of stock'}
        </h2>
        <p className="text-sm text-slate-300 leading-relaxed">
          We paused your merchant redirect for <strong className="text-white">{unavailableDeal.title}</strong>
          {unavailableDeal.lastObservedPriceINR
            ? ` (last observed ${formatInr(unavailableDeal.lastObservedPriceINR)})`
            : ''}{' '}
          so you do not land on an unavailable product page.
        </p>
      </div>

      <div className="p-6 space-y-4">
        <div className="flex items-baseline justify-between gap-2">
          <h3 className="text-base font-semibold text-white">
            Top {topTwo.length} Verified In-Stock Alternatives in {unavailableDeal.category}
          </h3>
          <span className="text-xs text-slate-400">#Ad · Affiliate links</span>
        </div>

        {topTwo.length === 0 ? (
          <div className="rounded-xl border border-slate-800 bg-slate-900/50 p-4 text-sm text-slate-300 space-y-3">
            <p>No verified in-stock alternatives are currently listed in this category.</p>
            <a
              href={allDealsHref}
              className="inline-flex items-center justify-center min-h-[44px] px-4 py-2 rounded-xl bg-slate-800 text-white text-sm font-medium"
            >
              Browse All Live Deals
            </a>
          </div>
        ) : (
          <div className="space-y-3">
            {topTwo.map((alt, idx) => {
              const redirectHref =
                alt.redirectUrl ||
                `/api/v1/public/deals/${encodeURIComponent(alt.id)}/redirect?placement_id=oos_recovery&utm_source=oos_interstitial&utm_medium=recovery`;
              const delta =
                typeof unavailableDeal.lastObservedPriceINR === 'number' &&
                unavailableDeal.lastObservedPriceINR > 0 &&
                typeof alt.currentPriceINR === 'number' &&
                alt.currentPriceINR > 0
                  ? Math.round(alt.currentPriceINR - unavailableDeal.lastObservedPriceINR)
                  : null;

              return (
                <article
                  key={alt.id}
                  className="rounded-xl border border-slate-800 bg-slate-900/60 p-4 space-y-2.5"
                >
                  <div className="flex flex-wrap items-center gap-x-2 text-xs text-slate-400 uppercase tracking-wide">
                    <span className="font-mono text-emerald-400 font-semibold">0{idx + 1}. IN STOCK</span>
                    <span>·</span>
                    <span>{alt.brand || alt.merchant}</span>
                    <span>·</span>
                    <span>{alt.merchant}</span>
                  </div>

                  <h4 className="text-base font-semibold text-white leading-snug">{alt.title}</h4>

                  <div className="flex flex-wrap items-baseline gap-x-3 gap-y-1 font-mono tabular-nums">
                    <span className="text-lg font-extrabold text-white">
                      {formatInr(alt.currentPriceINR)}
                    </span>
                    <span className="text-sm font-semibold text-emerald-400">
                      {resolveUnitMetric(alt)}
                    </span>
                  </div>

                  {delta !== null && (
                    <p className="text-xs text-slate-300">
                      {delta < 0
                        ? `${formatInr(Math.abs(delta))} lower than unavailable item's last observed price`
                        : delta > 0
                          ? `${formatInr(delta)} higher than unavailable item's last observed price`
                          : 'Matches unavailable item last observed price'}
                    </p>
                  )}

                  <p className="text-xs text-slate-400">{summarizeHistory(alt)}</p>

                  <a
                    href={redirectHref}
                    rel="noopener noreferrer sponsored"
                    className="w-full min-h-[44px] px-4 py-2.5 rounded-xl bg-emerald-500 hover:bg-emerald-400 text-slate-950 font-semibold text-sm inline-flex items-center justify-center gap-2 transition-colors"
                  >
                    <span>Shop Verified Alternative on {alt.merchant}</span>
                    <ExternalLink className="w-4 h-4" aria-hidden="true" />
                  </a>
                </article>
              );
            })}
          </div>
        )}
      </div>
    </section>
  );
};
