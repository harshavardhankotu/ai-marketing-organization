import React, { useEffect, useMemo, useState } from 'react';
import {
  X,
  ExternalLink,
  Copy,
  Check,
  Play,
  ArrowLeftRight,
  Info,
  Trash2
} from 'lucide-react';
import type { DealItem } from '../../pages/PublicDealsPage.js';
import { formatTimeAgo, isAmazonDeal, isCouponDeal } from '../../pages/PublicDealsPage.js';

interface DealComparisonModalProps {
  deals: DealItem[];
  isOpen: boolean;
  onClose: () => void;
  onRemoveDeal: (dealId: string) => void;
  onClearAll: () => void;
  onInspectDeal: (deal: DealItem) => void;
  onCopyCode: (code: string) => void;
  copiedCode: string | null;
}

function getEffectiveDiscount(deal: DealItem): number {
  return Number(deal.verifiedDiscountPercent || deal.claimedDiscountPercent || 0);
}

function getRupeeSavings(deal: DealItem): number {
  if (isCouponDeal(deal)) return 0;
  if (
    typeof deal.referencePriceINR === 'number' &&
    typeof deal.currentPriceINR === 'number' &&
    deal.referencePriceINR > deal.currentPriceINR
  ) {
    return deal.referencePriceINR - deal.currentPriceINR;
  }
  return 0;
}

function formatVerificationLabel(type?: string): string {
  switch (type) {
    case 'INDEPENDENT_CORROBORATED':
      return 'Independently corroborated MRP';
    case 'MERCHANT_LISTED_MRP':
      return 'Merchant listed MRP';
    case 'MERCHANT_CLAIMED':
      return 'Merchant claimed discount';
    default:
      return 'Unconfirmed baseline';
  }
}

function getReviewList(deal: DealItem) {
  if (Array.isArray(deal.youtubeReviews) && deal.youtubeReviews.length > 0) {
    return deal.youtubeReviews.filter((r) => Boolean(r?.videoUrl));
  }
  if (deal.youtubeReview?.videoUrl) {
    return [deal.youtubeReview];
  }
  return [];
}

export const DealComparisonModal: React.FC<DealComparisonModalProps> = ({
  deals,
  isOpen,
  onClose,
  onRemoveDeal,
  onClearAll,
  onInspectDeal,
  onCopyCode,
  copiedCode
}) => {
  const [showDifferencesOnly, setShowDifferencesOnly] = useState(false);
  const [failedThumbIds, setFailedThumbIds] = useState<Record<string, boolean>>({});

  useEffect(() => {
    if (!isOpen) return;
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose();
    };
    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [isOpen, onClose]);

  const metrics = useMemo(() => {
    const priced = deals.filter(
      (d) => !isCouponDeal(d) && typeof d.currentPriceINR === 'number' && d.currentPriceINR > 0
    );
    const minPrice = priced.length > 1
      ? Math.min(...priced.map((d) => Number(d.currentPriceINR)))
      : null;

    const discounts = deals.map(getEffectiveDiscount).filter((v) => v > 0);
    const maxDiscount = discounts.length > 1 ? Math.max(...discounts) : null;

    const scores = deals.map((d) => Number(d.buyerValueScore || 0)).filter((v) => v > 0);
    const maxScore = scores.length > 1 ? Math.max(...scores) : null;

    return { minPrice, maxDiscount, maxScore };
  }, [deals]);

  const rawSpecKeys = useMemo(() => {
    const keys = new Set<string>();
    deals.forEach((d) => {
      const specs = d.evidenceJson?.rawSpecs;
      if (specs && typeof specs === 'object') {
        Object.keys(specs).forEach((k) => {
          if (specs[k]) keys.add(k);
        });
      }
    });
    return Array.from(keys);
  }, [deals]);

  if (!isOpen || deals.length === 0) return null;

  const allSame = (values: string[]) => {
    if (values.length <= 1) return false;
    const normalized = values.map((v) => v.trim().toLowerCase());
    return normalized.every((v) => v === normalized[0]);
  };

  const shouldRenderRow = (comparisonValues: string[]) => {
    if (!showDifferencesOnly) return true;
    return !allSame(comparisonValues);
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-2 sm:p-4 bg-slate-950/85 backdrop-blur-sm"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="compare-deals-modal-title"
        className="w-full max-w-6xl max-h-[92vh] bg-slate-900 border border-slate-800 rounded-2xl shadow-2xl flex flex-col overflow-hidden"
      >
        {/* Header */}
        <div className="px-5 py-4 border-b border-slate-800 flex flex-wrap items-center justify-between gap-3 bg-slate-900 shrink-0">
          <div className="min-w-0">
            <h2
              id="compare-deals-modal-title"
              className="text-lg font-bold text-white flex items-center gap-2"
            >
              <ArrowLeftRight className="w-4 h-4 text-cyan-400 shrink-0" />
              <span>Side-by-Side Deal Comparison</span>
            </h2>
            <p className="text-xs text-slate-400 mt-0.5">
              Comparing {deals.length} selected {deals.length === 1 ? 'offer' : 'offers'} with verified pricing, buyer-fit insights, and Tavily-discovered video reviews.
            </p>
          </div>

          <div className="flex items-center gap-3 shrink-0">
            <label className="inline-flex items-center gap-2 text-xs text-slate-300 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={showDifferencesOnly}
                onChange={(e) => setShowDifferencesOnly(e.target.checked)}
                className="w-4 h-4 rounded bg-slate-950 border-slate-700 text-cyan-500 focus:ring-0 focus:ring-offset-0"
              />
              <span className="whitespace-nowrap">Differences only</span>
            </label>

            <button
              type="button"
              onClick={onClearAll}
              className="px-3 py-1.5 rounded-lg text-xs font-medium text-slate-300 hover:text-white border border-slate-700 hover:bg-slate-800 transition-colors whitespace-nowrap shrink-0"
            >
              Clear all
            </button>

            <button
              type="button"
              onClick={onClose}
              aria-label="Close comparison view"
              className="p-2 rounded-lg text-slate-400 hover:text-white bg-slate-800/70 hover:bg-slate-800 transition-colors shrink-0"
            >
              <X className="w-4 h-4" />
            </button>
          </div>
        </div>

        {/* Comparison Table Body */}
        <div className="flex-1 overflow-auto">
          <table className="w-full border-collapse text-left text-xs min-w-[680px]">
            <thead>
              <tr className="border-b border-slate-800 bg-slate-950/70">
                <th className="sticky left-0 z-20 bg-slate-950 w-44 min-w-[160px] p-4 align-top border-r border-slate-800">
                  <span className="text-xs font-semibold text-slate-400">Attribute</span>
                </th>
                {deals.map((deal) => (
                  <th
                    key={deal.id}
                    className="p-4 align-top min-w-[230px] border-r last:border-r-0 border-slate-800/70"
                  >
                    <div className="flex items-start justify-between gap-2 mb-1.5">
                      <div className="text-[11px] text-slate-400 truncate">
                        <span className="font-semibold text-cyan-400">{deal.brand}</span>
                        <span aria-hidden="true"> · </span>
                        <span>{deal.merchant}</span>
                      </div>
                      <button
                        type="button"
                        onClick={() => onRemoveDeal(deal.id)}
                        aria-label={`Remove ${deal.title} from comparison`}
                        title="Remove from comparison"
                        className="p-1 rounded text-slate-500 hover:text-rose-400 hover:bg-slate-800 transition-colors shrink-0"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                    <div className="text-sm font-semibold text-white leading-snug line-clamp-3">
                      {deal.title}
                    </div>
                  </th>
                ))}
              </tr>
            </thead>

            <tbody className="divide-y divide-slate-800/80">
              {/* Row 1: Price & MRP Savings */}
              {shouldRenderRow(deals.map((d) => String(d.currentPriceINR ?? d.discountBadge ?? 'coupon'))) && (
                <tr className="bg-slate-900/40">
                  <td className="sticky left-0 z-10 bg-slate-900 p-4 font-semibold text-slate-300 border-r border-slate-800 align-top">
                    Price &amp; Savings
                  </td>
                  {deals.map((deal) => {
                    const coupon = isCouponDeal(deal);
                    const savings = getRupeeSavings(deal);
                    const isLowest =
                      !coupon &&
                      metrics.minPrice !== null &&
                      Number(deal.currentPriceINR) === metrics.minPrice;

                    return (
                      <td key={deal.id} className="p-4 align-top border-r last:border-r-0 border-slate-800/60">
                        {coupon ? (
                          <div>
                            <div className="text-sm font-bold text-purple-300">
                              {deal.discountBadge || 'Coupon / Voucher'}
                            </div>
                            <div className="text-[11px] text-slate-400 mt-0.5">
                              No fixed cart price
                            </div>
                          </div>
                        ) : isAmazonDeal(deal) && (!deal.currentPriceINR || deal.currentPriceINR <= 0) ? (
                          <div className="text-sm font-bold text-amber-300">Live price on Amazon.in</div>
                        ) : (
                          <div className="space-y-1">
                            <div className="flex items-baseline gap-2 flex-wrap">
                              <span className="text-lg font-extrabold text-white font-mono tabular-nums">
                                ₹{Number(deal.currentPriceINR).toLocaleString('en-IN')}
                              </span>
                              {deal.referencePriceINR && deal.referencePriceINR > Number(deal.currentPriceINR) && (
                                <span className="text-xs text-slate-500 line-through font-mono tabular-nums">
                                  ₹{deal.referencePriceINR.toLocaleString('en-IN')}
                                </span>
                              )}
                            </div>
                            <div className="text-[11px] text-slate-400 font-mono tabular-nums">
                              {savings > 0 ? (
                                <span className="text-emerald-400 font-semibold">
                                  Save ₹{savings.toLocaleString('en-IN')}
                                </span>
                              ) : (
                                <span>No MRP gap listed</span>
                              )}
                              {isLowest && (
                                <>
                                  <span aria-hidden="true"> · </span>
                                  <span className="text-emerald-300 font-semibold font-sans">
                                    Lowest price
                                  </span>
                                </>
                              )}
                            </div>
                          </div>
                        )}
                      </td>
                    );
                  })}
                </tr>
              )}

              {/* Row 2: Discount & Baseline Verification */}
              {shouldRenderRow(deals.map((d) => `${getEffectiveDiscount(d)}-${d.discountVerificationType}`)) && (
                <tr>
                  <td className="sticky left-0 z-10 bg-slate-900 p-4 font-semibold text-slate-300 border-r border-slate-800 align-top">
                    Discount Accuracy
                  </td>
                  {deals.map((deal) => {
                    const discount = getEffectiveDiscount(deal);
                    const isBestDiscount = metrics.maxDiscount !== null && discount === metrics.maxDiscount;
                    return (
                      <td key={deal.id} className="p-4 align-top border-r last:border-r-0 border-slate-800/60">
                        <div className="font-mono tabular-nums text-sm font-bold text-white">
                          {discount > 0 ? `${discount}% OFF` : '—'}
                          {isBestDiscount && (
                            <span className="ml-2 text-[11px] font-sans font-semibold text-emerald-400">
                              Biggest discount
                            </span>
                          )}
                        </div>
                        <div className="text-[11px] text-slate-400 mt-1">
                          {formatVerificationLabel(deal.discountVerificationType)}
                        </div>
                      </td>
                    );
                  })}
                </tr>
              )}

              {/* Row 3: Buyer Value Score */}
              {shouldRenderRow(deals.map((d) => String(d.buyerValueScore ?? 0))) && (
                <tr className="bg-slate-900/40">
                  <td className="sticky left-0 z-10 bg-slate-900 p-4 font-semibold text-slate-300 border-r border-slate-800 align-top">
                    Buyer Value Score
                  </td>
                  {deals.map((deal) => {
                    const score = Number(deal.buyerValueScore || 0);
                    const isTopScore = metrics.maxScore !== null && score === metrics.maxScore;
                    return (
                      <td key={deal.id} className="p-4 align-top border-r last:border-r-0 border-slate-800/60">
                        <div className="flex items-baseline gap-2">
                          <span className="text-sm font-bold font-mono tabular-nums text-white">
                            {score}/100
                          </span>
                          {isTopScore && (
                            <span className="text-[11px] font-semibold text-cyan-400">
                              Top buyer score
                            </span>
                          )}
                        </div>
                        <div className="mt-1.5 w-full max-w-[160px] h-1.5 bg-slate-800 rounded-full overflow-hidden">
                          <div
                            className="h-full bg-cyan-500 rounded-full"
                            style={{ width: `${Math.max(0, Math.min(100, score))}%` }}
                          />
                        </div>
                      </td>
                    );
                  })}
                </tr>
              )}

              {/* Row 4: Category, Availability & Freshness */}
              {shouldRenderRow(deals.map((d) => `${d.category}|${d.availability}|${d.evidenceJson?.variantTitle || ''}`)) && (
                <tr>
                  <td className="sticky left-0 z-10 bg-slate-900 p-4 font-semibold text-slate-300 border-r border-slate-800 align-top">
                    Category &amp; Stock
                  </td>
                  {deals.map((deal) => (
                    <td key={deal.id} className="p-4 align-top border-r last:border-r-0 border-slate-800/60 space-y-1">
                      <div className="text-slate-200 font-medium">
                        {deal.category}
                        {deal.evidenceJson?.variantTitle ? ` · ${deal.evidenceJson.variantTitle}` : ''}
                      </div>
                      <div className="text-[11px] text-slate-400">
                        <span className={deal.availability === 'IN_STOCK' ? 'text-emerald-400 font-medium' : 'text-amber-300 font-medium'}>
                          {deal.availability.replace(/_/g, ' ')}
                        </span>
                        <span aria-hidden="true"> · </span>
                        <span>Verified {formatTimeAgo(deal.lastCheckedAt)}</span>
                      </div>
                    </td>
                  ))}
                </tr>
              )}

              {/* Row 5: Tavily-Discovered Independent Video Reviews */}
              {shouldRenderRow(deals.map((d) => getReviewList(d).map((r) => r.videoId || r.videoUrl).join(','))) && (
                <tr className="bg-slate-900/40">
                  <td className="sticky left-0 z-10 bg-slate-900 p-4 font-semibold text-slate-300 border-r border-slate-800 align-top">
                    <div>Video Reviews</div>
                    <div className="text-[11px] font-normal text-slate-500 mt-0.5">
                      Via Tavily search discovery
                    </div>
                  </td>
                  {deals.map((deal) => {
                    const reviews = getReviewList(deal);
                    if (reviews.length === 0) {
                      return (
                        <td key={deal.id} className="p-4 align-top border-r last:border-r-0 border-slate-800/60 text-slate-500">
                          No independent review matched yet
                        </td>
                      );
                    }
                    const primary = reviews[0];
                    const thumbKey = `${deal.id}_${primary.videoId || '0'}`;
                    const showFallback = !primary.thumbnailUrl || failedThumbIds[thumbKey];

                    return (
                      <td key={deal.id} className="p-4 align-top border-r last:border-r-0 border-slate-800/60 space-y-2.5">
                        <a
                          href={primary.videoUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="block group"
                        >
                          <div className="relative aspect-video w-full max-w-[220px] rounded-lg overflow-hidden bg-slate-950 border border-slate-800 mb-2">
                            {showFallback ? (
                              <div className="w-full h-full flex flex-col items-center justify-center bg-slate-900 text-slate-400 p-3 text-center">
                                <Play className="w-6 h-6 text-cyan-400 mb-1" />
                                <span className="text-[11px] line-clamp-2">{primary.title || 'Watch independent review'}</span>
                              </div>
                            ) : (
                              <img
                                src={primary.thumbnailUrl}
                                alt={primary.title || `${deal.title} video review`}
                                referrerPolicy="no-referrer"
                                onError={() => setFailedThumbIds((prev) => ({ ...prev, [thumbKey]: true }))}
                                className="w-full h-full object-cover group-hover:scale-[1.02] transition-transform duration-200"
                              />
                            )}
                            <div className="absolute inset-0 bg-gradient-to-t from-black/75 via-black/15 to-transparent flex items-end p-2">
                              <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-white">
                                <Play className="w-3 h-3 fill-current" />
                                <span>Watch review</span>
                              </span>
                            </div>
                          </div>
                          <div className="text-xs font-medium text-cyan-300 group-hover:underline line-clamp-2 leading-snug">
                            {primary.title || 'Independent YouTube Review'}
                          </div>
                        </a>
                        {reviews.length > 1 && (
                          <div className="pt-1 border-t border-slate-800/60 space-y-1">
                            {reviews.slice(1, 3).map((extra, idx) => (
                              <a
                                key={extra.videoId || idx}
                                href={extra.videoUrl}
                                target="_blank"
                                rel="noopener noreferrer"
                                className="block text-[11px] text-slate-400 hover:text-cyan-300 truncate"
                              >
                                + {extra.title || 'More review coverage'}
                              </a>
                            ))}
                          </div>
                        )}
                      </td>
                    );
                  })}
                </tr>
              )}

              {/* Row 6: Best Fit & Search Intent Signals */}
              {deals.some((d) => d.targetBuyerSegment || d.buyerIntentHook || (d.buyerIntentKeywords && d.buyerIntentKeywords.length > 0)) &&
                shouldRenderRow(deals.map((d) => `${d.targetBuyerSegment || ''}|${d.buyerIntentHook || ''}`)) && (
                  <tr>
                    <td className="sticky left-0 z-10 bg-slate-900 p-4 font-semibold text-slate-300 border-r border-slate-800 align-top">
                      Best For &amp; Fit
                    </td>
                    {deals.map((deal) => (
                      <td key={deal.id} className="p-4 align-top border-r last:border-r-0 border-slate-800/60 space-y-1.5">
                        {deal.targetBuyerSegment ? (
                          <div className="text-slate-200 font-medium">{deal.targetBuyerSegment}</div>
                        ) : (
                          <div className="text-slate-500">General shoppers</div>
                        )}
                        {deal.buyerIntentHook && (
                          <p className="text-[11px] text-slate-400 leading-relaxed">
                            {deal.buyerIntentHook}
                          </p>
                        )}
                        {Array.isArray(deal.buyerIntentKeywords) && deal.buyerIntentKeywords.length > 0 && (
                          <div className="text-[11px] text-slate-500">
                            {deal.buyerIntentKeywords.slice(0, 3).join(' · ')}
                          </div>
                        )}
                      </td>
                    ))}
                  </tr>
                )}

              {/* Row 7: Coupon & Conditions */}
              {shouldRenderRow(deals.map((d) => `${d.couponCode || ''}|${d.couponConditions || ''}|${d.paymentRestrictions || ''}`)) && (
                <tr className="bg-slate-900/40">
                  <td className="sticky left-0 z-10 bg-slate-900 p-4 font-semibold text-slate-300 border-r border-slate-800 align-top">
                    Coupon &amp; Terms
                  </td>
                  {deals.map((deal) => (
                    <td key={deal.id} className="p-4 align-top border-r last:border-r-0 border-slate-800/60 space-y-1.5">
                      {deal.couponCode ? (
                        <div className="flex items-center gap-2">
                          <code className="font-mono font-bold text-purple-200 text-xs select-all">
                            {deal.couponCode}
                          </code>
                          <button
                            type="button"
                            onClick={() => onCopyCode(deal.couponCode!)}
                            className="inline-flex items-center gap-1 px-2 py-1 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 text-[11px] font-medium transition-colors"
                          >
                            {copiedCode === deal.couponCode ? (
                              <>
                                <Check className="w-3 h-3 text-emerald-400" />
                                <span>Copied</span>
                              </>
                            ) : (
                              <>
                                <Copy className="w-3 h-3" />
                                <span>Copy</span>
                              </>
                            )}
                          </button>
                        </div>
                      ) : (
                        <div className="text-slate-400">Direct store discount (no code)</div>
                      )}
                      {deal.couponConditions && (
                        <div className="text-[11px] text-slate-400 leading-snug">{deal.couponConditions}</div>
                      )}
                      {deal.paymentRestrictions && (
                        <div className="text-[11px] text-amber-300 leading-snug">
                          Restriction: {deal.paymentRestrictions}
                        </div>
                      )}
                    </td>
                  ))}
                </tr>
              )}

              {/* Dynamic Raw Specs Rows (only rendered when specs exist on compared deals) */}
              {rawSpecKeys.map((specKey) => {
                const values = deals.map((d) => d.evidenceJson?.rawSpecs?.[specKey] || '—');
                if (!shouldRenderRow(values)) return null;
                return (
                  <tr key={specKey}>
                    <td className="sticky left-0 z-10 bg-slate-900 p-4 font-semibold text-slate-300 border-r border-slate-800 align-top">
                      {specKey}
                    </td>
                    {deals.map((deal) => (
                      <td key={deal.id} className="p-4 align-top border-r last:border-r-0 border-slate-800/60 text-slate-300">
                        {deal.evidenceJson?.rawSpecs?.[specKey] || <span className="text-slate-600">—</span>}
                      </td>
                    ))}
                  </tr>
                );
              })}

              {/* Row 8: Merchant Source & Commercial Link Disclosure */}
              {shouldRenderRow(deals.map((d) => `${d.sourceDomain}|${d.affiliateVerified ? 'aff' : 'dir'}`)) && (
                <tr>
                  <td className="sticky left-0 z-10 bg-slate-900 p-4 font-semibold text-slate-300 border-r border-slate-800 align-top">
                    Store &amp; Link Type
                  </td>
                  {deals.map((deal) => (
                    <td key={deal.id} className="p-4 align-top border-r last:border-r-0 border-slate-800/60 space-y-1">
                      <div className="font-mono text-slate-300">{deal.sourceDomain}</div>
                      <div className="text-[11px] text-slate-400">
                        {deal.affiliateVerified || deal.verificationStatus === 'AFFILIATE_VERIFIED'
                          ? 'Authorized affiliate partner link (#Ad)'
                          : 'Direct official merchant link'}
                      </div>
                    </td>
                  ))}
                </tr>
              )}

              {/* Row 9: Actions */}
              <tr className="bg-slate-950/60">
                <td className="sticky left-0 z-10 bg-slate-950 p-4 font-semibold text-slate-300 border-r border-slate-800 align-middle">
                  Actions
                </td>
                {deals.map((deal) => {
                  const coupon = isCouponDeal(deal);
                  const targetUrl = deal.id
                    ? `/api/v1/public/deals/${encodeURIComponent(deal.id)}/redirect`
                    : (deal.trackingUrl || deal.productUrl);

                  return (
                    <td key={deal.id} className="p-4 align-top border-r last:border-r-0 border-slate-800/60 space-y-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <a
                          href={targetUrl}
                          target="_blank"
                          rel="sponsored nofollow noopener"
                          className="inline-flex items-center gap-1.5 px-3.5 py-2 rounded-lg font-bold text-xs bg-cyan-500 hover:bg-cyan-400 text-slate-950 transition-colors whitespace-nowrap"
                        >
                          <span>{coupon ? 'Redeem Coupon' : 'View Deal'}</span>
                          <ExternalLink className="w-3.5 h-3.5" />
                        </a>
                        <button
                          type="button"
                          onClick={() => {
                            onClose();
                            onInspectDeal(deal);
                          }}
                          className="inline-flex items-center gap-1 px-2.5 py-2 rounded-lg text-xs font-medium text-slate-300 hover:text-white border border-slate-700 hover:bg-slate-800 transition-colors whitespace-nowrap"
                        >
                          <Info className="w-3.5 h-3.5" />
                          <span>Evidence</span>
                        </button>
                      </div>
                      {!coupon && !isAmazonDeal(deal) && (
                        <div>
                          <a
                            href={`/api/v1/public/amazon-redirect?q=${encodeURIComponent(deal.title)}&dealId=${encodeURIComponent(deal.id)}`}
                            target="_blank"
                            rel="sponsored nofollow noopener"
                            className="text-[11px] font-medium text-amber-300 hover:text-amber-200 underline decoration-dotted"
                          >
                            Check live price on Amazon.in (#Ad)
                          </a>
                        </div>
                      )}
                    </td>
                  );
                })}
              </tr>
            </tbody>
          </table>
        </div>
      </div>
    </div>
  );
};
