/**
 * Commercial Opportunity Selector (V5.0 Spec § 5)
 *
 * Deterministically evaluates commercial candidates against genuine buyer demand,
 * price competitiveness, merchant reliability, campaign approval, and organic viability.
 *
 * Guarantees:
 * 1. Zero LLM token consumption (pure deterministic scoring).
 * 2. Fail closed: Returns NO_QUALIFIED_COMMERCIAL_OPPORTUNITY when no candidate meets
 *    the minimum commercial threshold (70/100).
 * 3. Never selects unmonetizable products, 404 links, unapproved campaigns, or negative margin items.
 */

import { DiscoveredDealInput } from './deal-types.js';
import { CuelinksCampaign } from './cuelinks-v3-types.js';

export interface CommercialScoringFactors {
  demandScore: number;          // 0 - 25: Evidence of buyer searches / seasonal relevance
  priceScore: number;           // 0 - 25: Impulse sweet spot (< ₹2,000) & verified discount
  merchantScore: number;        // 0 - 20: Official brand domain, high fulfillment trust
  campaignScore: number;        // 0 - 20: Approved Cuelinks campaign, CPS >= 5%, deeplink allowed
  organicViabilityScore: number;// 0 - 10: Organic distribution viability & search volume
}

export interface QualifiedCommercialOpportunity {
  dealId: string;
  sku: string;
  title: string;
  merchant: string;
  productUrl: string;
  currentPriceINR: number;
  referencePriceINR: number;
  discountPercent: number;
  affiliateNetwork: 'CUELINKS' | 'DIRECT';
  affiliateCampaignId: string;
  payoutModel: string;
  commissionRatePercent: number;
  projectedCommissionINR: number;
  score: number; // total 0 - 100 (must be >= 70 to qualify)
  scoringFactors: CommercialScoringFactors;
  status: 'QUALIFIED' | 'REJECTED';
  rejectionReason?: string;
  evaluationTimestamp: string;
}

export interface OpportunitySelectionResult {
  status: 'QUALIFIED' | 'NO_QUALIFIED_COMMERCIAL_OPPORTUNITY';
  selectedOpportunity: QualifiedCommercialOpportunity | null;
  candidatesEvaluatedCount: number;
  qualifiedCount: number;
  disqualifiedCandidates: Array<{ title: string; productUrl: string; reason: string }>;
  selectionNotes: string;
}

import {
  validateAllowedMerchantUrl,
  fetchApprovedMerchantWithRedirects
} from './merchant-url-guard.js';

export interface MerchantProductProbeStages {
  probeStarted: boolean;
  responseHeadersReceived: boolean;
  bodyReadCompleted: boolean;
  failedStage?: string;
  elapsedMs: number;
}

export interface MerchantProductProbeResult {
  probed: boolean;
  status: 'IN_STOCK' | 'DEAD_OR_OUT_OF_STOCK' | 'UNPROBED' | 'UNVERIFIED';
  httpStatus?: number;
  title?: string;
  sku?: string;
  priceINR?: number;
  referencePriceINR?: number;
  available?: boolean;
  variantId?: string | number;
  variantTitle?: string;
  variantUrl?: string;
  rawJson?: any;
  error?: string;
  stages?: MerchantProductProbeStages;
}

export class CommercialOpportunitySelector {
  private static instance: CommercialOpportunitySelector | null = null;
  public static readonly MIN_QUALIFICATION_SCORE = 70;

  // Known 404 dead handles discovered during forensic validation
  private static readonly KNOWN_DEAD_PATTERNS = [
    '/products/airdopes-141-anc' // Official boAt store returns 404 on this handle
  ];

  public static getInstance(): CommercialOpportunitySelector {
    if (!CommercialOpportunitySelector.instance) {
      CommercialOpportunitySelector.instance = new CommercialOpportunitySelector();
    }
    return CommercialOpportunitySelector.instance;
  }

  public static resetInstance(): void {
    CommercialOpportunitySelector.instance = null;
  }

  /**
   * Performs live merchant probe for Shopify / D2C brand stores (boAt lifestyle etc).
   * Probes <product_url>.js endpoint first, then falls back to HTML structured data application/ld+json.
   * Disqualifies candidate if HTTP 404 or available === false.
   */
  public async probeMerchantProduct(
    productUrl: string,
    fetchFn: typeof fetch = fetch,
    options?: { timeoutMs?: number; deadlineMs?: number; signal?: AbortSignal }
  ): Promise<MerchantProductProbeResult> {
    const probeStartMs = Date.now();
    let responseHeadersReceived = false;
    let bodyReadCompleted = false;
    let currentStage = 'probe_started';

    const buildStages = (failedStage?: string): MerchantProductProbeStages => ({
      probeStarted: true,
      responseHeadersReceived,
      bodyReadCompleted,
      ...(failedStage ? { failedStage } : {}),
      elapsedMs: Math.max(0, Date.now() - probeStartMs)
    });

    if (!productUrl || typeof productUrl !== 'string' || !productUrl.startsWith('http')) {
      return {
        probed: false,
        status: 'UNPROBED',
        error: 'Invalid product URL',
        stages: buildStages('invalid_url')
      };
    }

    const initialUrlCheck = validateAllowedMerchantUrl(productUrl, { allowAmazon: false });
    if (!initialUrlCheck.allowed) {
      return {
        probed: false,
        status: 'UNPROBED',
        error: initialUrlCheck.reason || 'UNALLOWLISTED_MERCHANT_DOMAIN',
        stages: buildStages('url_allowlist')
      };
    }

    // Single end-to-end deadline across ALL fetch() + response.text() body reads (both .js and variant HTML).
    // Capped at <= 3500ms total per product probe and bounded by any caller deadlineMs.
    const requestedTimeoutMs = options?.timeoutMs !== undefined && Number.isFinite(options.timeoutMs)
      ? Math.max(50, Math.min(3500, Math.floor(options.timeoutMs)))
      : 3500;
    const effectiveDeadlineMs = options?.deadlineMs !== undefined && Number.isFinite(options.deadlineMs)
      ? Math.min(probeStartMs + requestedTimeoutMs, Math.floor(options.deadlineMs))
      : probeStartMs + requestedTimeoutMs;
    const totalBudgetMs = effectiveDeadlineMs - probeStartMs;
    if (totalBudgetMs <= 20) {
      return {
        probed: false,
        status: 'UNPROBED',
        error: 'PROBE_DEADLINE_EXCEEDED_BEFORE_START',
        stages: buildStages('deadline_exceeded')
      };
    }

    const controller = new AbortController();
    let timedOut = false;
    const abortErr = () => new Error(`PROBE_TIMEOUT_${totalBudgetMs}ms_AT_${currentStage}`);
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        controller.abort(abortErr());
      } catch {
        controller.abort();
      }
    }, totalBudgetMs);

    const externalSignal = options?.signal;
    const onExternalAbort = () => {
      try {
        controller.abort(externalSignal?.reason || new Error('PROBE_EXTERNAL_ABORT'));
      } catch {
        controller.abort();
      }
    };
    if (externalSignal) {
      if (externalSignal.aborted) {
        clearTimeout(timer);
        return {
          probed: false,
          status: 'UNPROBED',
          error: 'PROBE_EXTERNAL_ABORT',
          stages: buildStages('external_abort')
        };
      }
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }

    const raceWithAbort = async <T>(promise: Promise<T>, onAbortCleanup?: () => void): Promise<T> => {
      if (controller.signal.aborted) {
        onAbortCleanup?.();
        throw (controller.signal.reason instanceof Error ? controller.signal.reason : abortErr());
      }
      return await new Promise<T>((resolve, reject) => {
        const handleAbort = () => {
          onAbortCleanup?.();
          reject(controller.signal.reason instanceof Error ? controller.signal.reason : abortErr());
        };
        controller.signal.addEventListener('abort', handleAbort, { once: true });
        promise.then(
          (val) => {
            controller.signal.removeEventListener('abort', handleAbort);
            resolve(val);
          },
          (err) => {
            controller.signal.removeEventListener('abort', handleAbort);
            reject(err);
          }
        );
      });
    };

    const readBodyWithDeadline = async (res: Response, stageLabel: string): Promise<string> => {
      currentStage = stageLabel;
      const text = await raceWithAbort(res.text(), () => {
        try {
          res.body?.cancel?.().catch(() => {});
        } catch {}
      });
      bodyReadCompleted = true;
      return text;
    };

    try {
      const cleanUrl = productUrl.replace(/\?.*$/, '').replace(/\/$/, '');
      const jsUrl = `${cleanUrl}.js`;

      if (!cleanUrl.endsWith('.html')) {
        currentStage = 'fetch_headers';
        const { response: jsRes } = await raceWithAbort(
          fetchApprovedMerchantWithRedirects(jsUrl, {
            fetchFn,
            allowAmazon: false,
            init: {
              signal: controller.signal,
              headers: {
                'Accept': 'application/json',
                'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
              }
            }
          })
        );
        responseHeadersReceived = true;

        if (jsRes.ok) {
          const text = await readBodyWithDeadline(jsRes, 'body_read');
          let data: any;
          try {
            data = JSON.parse(text);
          } catch (jsonErr: any) {
            return {
              probed: true,
              status: 'UNVERIFIED',
              httpStatus: jsRes.status,
              available: false,
              error: `Malformed JSON received from merchant: ${jsonErr.message}`,
              stages: buildStages('json_parse')
            };
          }

          const variants: any[] = Array.isArray(data.variants) ? data.variants : [];
          let selectedVariant: any = null;
          let reqVariantId: string | null = null;

          try {
            const urlObj = new URL(productUrl);
            reqVariantId = urlObj.searchParams.get('variant');
          } catch {}

          if (reqVariantId) {
            // Exact Variant Requested: locate that exact variant ID
            selectedVariant = variants.find(v => String(v.id) === String(reqVariantId));
            if (!selectedVariant) {
              // NEVER fall back to another variant when a specific variant ID was requested
              return {
                probed: true,
                status: 'DEAD_OR_OUT_OF_STOCK',
                httpStatus: jsRes.status,
                available: false,
                error: `Requested variant ID ${reqVariantId} not found in merchant catalog; fallback rejected`,
                stages: buildStages('stock_check')
              };
            }
            if (!selectedVariant.available) {
              return {
                probed: true,
                status: 'DEAD_OR_OUT_OF_STOCK',
                httpStatus: jsRes.status,
                available: false,
                variantId: selectedVariant.id,
                variantTitle: selectedVariant.title,
                error: `Requested variant ${reqVariantId} is sold out or unavailable`,
                stages: buildStages('stock_check')
              };
            }
          } else {
            // No Variant Requested: select only a variant where variant.available === true
            selectedVariant = variants.find(v => v.available === true);
            if (!selectedVariant) {
              return {
                probed: true,
                status: 'DEAD_OR_OUT_OF_STOCK',
                httpStatus: jsRes.status,
                available: false,
                error: 'All variants sold out or unavailable; product-level availability discarded',
                stages: buildStages('stock_check')
              };
            }
          }

          const rawPrice = selectedVariant.price !== undefined ? Number(selectedVariant.price) / 100 : NaN;
          const rawRefPrice = selectedVariant.compare_at_price !== undefined && selectedVariant.compare_at_price !== null
            ? Number(selectedVariant.compare_at_price) / 100
            : rawPrice;

          // Price validation: require finite positive numeric price and refPrice >= price
          if (!Number.isFinite(rawPrice) || rawPrice <= 0) {
            return {
              probed: true,
              status: 'DEAD_OR_OUT_OF_STOCK',
              httpStatus: jsRes.status,
              available: false,
              variantId: selectedVariant.id,
              error: `Invalid or non-positive price (${rawPrice}) for variant ${selectedVariant.id}`,
              stages: buildStages('price_validation')
            };
          }
          if (!Number.isFinite(rawRefPrice) || rawRefPrice < rawPrice) {
            return {
              probed: true,
              status: 'DEAD_OR_OUT_OF_STOCK',
              httpStatus: jsRes.status,
              available: false,
              variantId: selectedVariant.id,
              error: `Reference price (${rawRefPrice}) is less than current price (${rawPrice}) for variant ${selectedVariant.id}`,
              stages: buildStages('price_validation')
            };
          }

          const sku = selectedVariant.sku || data.handle || cleanUrl.split('/').pop() || 'UNKNOWN_SKU';
          const variantUrl = `${cleanUrl}?variant=${selectedVariant.id}`;

          // Secondary HTML restocking/availability check shares the EXACT same end-to-end deadline controller
          try {
            currentStage = 'variant_html_headers';
            const { response: variantHtmlRes } = await raceWithAbort(
              fetchApprovedMerchantWithRedirects(variantUrl, {
                fetchFn,
                allowAmazon: false,
                init: {
                  signal: controller.signal,
                  headers: {
                    'Accept': 'text/html,application/xhtml+xml',
                    'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36'
                  }
                }
              })
            );
            responseHeadersReceived = true;
            if (!variantHtmlRes.ok) {
              try {
                variantHtmlRes.body?.cancel?.().catch(() => {});
              } catch {}
              return {
                probed: true,
                status: 'UNVERIFIED',
                httpStatus: variantHtmlRes.status,
                available: false,
                variantId: selectedVariant.id,
                variantTitle: selectedVariant.title,
                variantUrl,
                error: `Secondary HTML availability check returned HTTP ${variantHtmlRes.status}; recheck required`,
                stages: buildStages('variant_html_headers')
              };
            }
            const htmlText = await readBodyWithDeadline(variantHtmlRes, 'variant_html_body_read');
            if (
              /<button[^>]*class="[^"]*restocking-cta[^"]*"[^>]*>\s*Restocking\s*soon!?\s*<\/button>/i.test(htmlText) ||
              /class="[^"]*restocking[^"]*"[^>]*>[\s\S]*?restocking/i.test(htmlText)
            ) {
              return {
                probed: true,
                status: 'DEAD_OR_OUT_OF_STOCK',
                httpStatus: variantHtmlRes.status,
                available: false,
                variantId: selectedVariant.id,
                variantTitle: selectedVariant.title,
                variantUrl,
                error: `Variant ${selectedVariant.id} has Restocking soon badge on merchant site`,
                stages: buildStages('stock_check')
              };
            }
          } catch (htmlErr: any) {
            // If secondary HTML check fails, errors, or times out, return UNVERIFIED / RECHECK_REQUIRED
            return {
              probed: true,
              status: 'UNVERIFIED',
              available: false,
              variantId: selectedVariant.id,
              variantTitle: selectedVariant.title,
              variantUrl,
              error: `Secondary HTML availability check failed: ${htmlErr?.message || 'network timeout'}; recheck required`,
              stages: buildStages(currentStage)
            };
          }

          return {
            probed: true,
            status: 'IN_STOCK',
            httpStatus: jsRes.status,
            title: data.title,
            sku,
            priceINR: rawPrice,
            referencePriceINR: rawRefPrice,
            available: true,
            variantId: selectedVariant.id,
            variantTitle: selectedVariant.title,
            variantUrl,
            rawJson: data,
            stages: buildStages()
          };
        } else {
          try {
            jsRes.body?.cancel?.().catch(() => {});
          } catch {}
        }
      }

      // Fallback: Fetch product HTML and inspect all application/ld+json blocks under the same end-to-end deadline
      currentStage = 'html_fallback_headers';
      const { response: htmlRes } = await raceWithAbort(
        fetchApprovedMerchantWithRedirects(productUrl, {
          fetchFn,
          allowAmazon: false,
          init: {
            signal: controller.signal,
            headers: {
              'Accept': 'text/html,application/xhtml+xml',
              'User-Agent': 'ai-marketing-product-probe/1.0'
            }
          }
        })
      );
      responseHeadersReceived = true;

      if (htmlRes.status === 404) {
        try {
          htmlRes.body?.cancel?.().catch(() => {});
        } catch {}
        return {
          probed: true,
          status: 'DEAD_OR_OUT_OF_STOCK',
          httpStatus: 404,
          available: false,
          error: `Product page returned HTTP 404: ${productUrl}`,
          stages: buildStages('http_404')
        };
      }

      if (htmlRes.ok) {
        const html = await readBodyWithDeadline(htmlRes, 'html_fallback_body_read');
        for (const jsonLdMatch of html.matchAll(/<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
          if (!jsonLdMatch[1]) continue;
          try {
            const parsed = JSON.parse(jsonLdMatch[1]);
            const candidates = Array.isArray(parsed)
              ? parsed
              : Array.isArray(parsed?.['@graph'])
                ? parsed['@graph']
                : [parsed];
            const product = candidates.find((p: any) => p && (p['@type'] === 'Product' || (Array.isArray(p['@type']) && p['@type'].includes('Product'))));
            if (product) {
              const offers = Array.isArray(product.offers) ? product.offers[0] : (product.offers || {});
              const isAvailable = offers.availability
                ? !String(offers.availability).toLowerCase().includes('outofstock')
                : true;
              const price = offers.price ? Number(offers.price) : 0;
              const sku = product.sku || product.model || cleanUrl.split('/').pop() || 'UNKNOWN_SKU';

              return {
                probed: true,
                status: isAvailable ? 'IN_STOCK' : 'DEAD_OR_OUT_OF_STOCK',
                httpStatus: htmlRes.status,
                title: product.name,
                sku,
                priceINR: price,
                referencePriceINR: price,
                available: isAvailable,
                rawJson: product,
                stages: buildStages(isAvailable ? undefined : 'stock_check')
              };
            }
          } catch {}
        }
      } else {
        try {
          htmlRes.body?.cancel?.().catch(() => {});
        } catch {}
      }

      return {
        probed: false,
        status: 'UNPROBED',
        httpStatus: htmlRes.status,
        stages: buildStages(htmlRes.ok ? 'no_product_schema' : `http_${htmlRes.status}`)
      };
    } catch (err: any) {
      return {
        probed: false,
        status: 'UNPROBED',
        error: timedOut ? `PROBE_TIMEOUT_${totalBudgetMs}ms_AT_${currentStage}` : (err?.message || 'PROBE_ERROR'),
        stages: buildStages(currentStage)
      };
    } finally {
      clearTimeout(timer);
      if (externalSignal) {
        externalSignal.removeEventListener('abort', onExternalAbort);
      }
    }
  }

  /**
   * Executes up to `concurrency` (default 3, hard-capped <= 3) live merchant probes concurrently
   * under a single outer `deadlineMs` while preserving each individual probe's <= 3500ms
   * end-to-end AbortController deadline (headers + full body read).
   * Calls `onSettled` per item as probes finish; callers serialize D1 commits safely.
   */
  public async probeMerchantProductsBounded<TItem extends { productUrl: string }>(
    items: TItem[],
    options: {
      concurrency?: number;
      perProbeTimeoutMs?: number;
      deadlineMs: number;
      fetchFn?: typeof fetch;
      shouldStopLaunching?: () => boolean;
      onProbeOutcome: (
        item: TItem,
        index: number,
        outcome: { probe?: MerchantProductProbeResult; error?: Error; startedAtIso: string }
      ) => Promise<void> | void;
    }
  ): Promise<{ launched: number; stoppedByDeadline: boolean }> {
    const maxConcurrency = Math.max(1, Math.min(3, Math.floor(options.concurrency ?? 3)));
    const maxProbeCapMs = Math.max(50, Math.min(3500, Math.floor(options.perProbeTimeoutMs ?? 3500)));
    const fetchFn = options.fetchFn || fetch;
    const deadlineMs = Math.floor(options.deadlineMs);

    if (!Array.isArray(items) || items.length === 0) {
      return { launched: 0, stoppedByDeadline: false };
    }

    const batchController = new AbortController();
    const initialRemainingMs = deadlineMs - Date.now();
    if (initialRemainingMs <= 50) {
      return { launched: 0, stoppedByDeadline: true };
    }

    const batchTimer = setTimeout(() => {
      try {
        batchController.abort(new Error('BATCH_PROBE_DEADLINE_EXCEEDED'));
      } catch {
        batchController.abort();
      }
    }, Math.max(50, initialRemainingMs));

    let launched = 0;
    let stoppedByDeadline = false;

    try {
      for (let startIdx = 0; startIdx < items.length; startIdx += maxConcurrency) {
        if (batchController.signal.aborted || options.shouldStopLaunching?.()) {
          stoppedByDeadline = true;
          break;
        }
        const wave = items.slice(startIdx, startIdx + maxConcurrency);
        const waveTasks = wave.map(async (item, offset) => {
          const idx = startIdx + offset;
          const remainingMs = deadlineMs - Date.now();
          if (batchController.signal.aborted || remainingMs <= 50) {
            stoppedByDeadline = true;
            return;
          }
          launched++;
          const startedAtIso = new Date().toISOString();
          const probeTimeoutMs = Math.max(50, Math.min(maxProbeCapMs, remainingMs));
          try {
            const probe = await this.probeMerchantProduct(item.productUrl, fetchFn, {
              timeoutMs: probeTimeoutMs,
              deadlineMs,
              signal: batchController.signal
            });
            await options.onProbeOutcome(item, idx, { probe, startedAtIso });
          } catch (err: any) {
            const errObj = err instanceof Error ? err : new Error(String(err || 'PROBE_EXCEPTION'));
            await options.onProbeOutcome(item, idx, { error: errObj, startedAtIso });
          }
        });
        await Promise.all(waveTasks);
      }
    } finally {
      clearTimeout(batchTimer);
    }

    return { launched, stoppedByDeadline };
  }

  /**
   * Deterministically scores a single deal candidate.
   */
  public scoreCandidate(
    deal: DiscoveredDealInput,
    campaign?: CuelinksCampaign
  ): QualifiedCommercialOpportunity {
    const timestamp = new Date().toISOString();
    const title = deal.title || '';
    const url = deal.productUrl || '';
    const price = deal.currentPriceINR || 0;
    const merchant = deal.merchant || '';
    const sku = deal.modelOrSku || deal.slug;

    // 1. Mandatory Filter Gates (Pass/Fail)
    if (!url || !url.startsWith('http')) {
      return this.buildRejectedOpportunity(deal, 'Invalid or missing productUrl', timestamp);
    }

    if (CommercialOpportunitySelector.KNOWN_DEAD_PATTERNS.some(dead => url.includes(dead))) {
      return this.buildRejectedOpportunity(deal, `Product URL matches known dead handle: ${url}`, timestamp);
    }

    if (!sku || sku === 'UNKNOWN_SKU' || sku.trim() === '') {
      return this.buildRejectedOpportunity(deal, 'Missing or unverified model SKU identifier', timestamp);
    }

    if (!title || title.trim() === '') {
      return this.buildRejectedOpportunity(deal, 'Missing product title', timestamp);
    }

    if (price <= 0) {
      return this.buildRejectedOpportunity(deal, `Invalid price: ₹${price}`, timestamp);
    }

    if (price > 100000) {
      return this.buildRejectedOpportunity(deal, `Price ₹${price} exceeds affiliate conversion threshold`, timestamp);
    }

    // Availability Gate: Must be explicitly confirmed IN_STOCK
    if (deal.availability !== 'IN_STOCK' || (deal as any).probeStatus === 'DEAD_OR_OUT_OF_STOCK') {
      return this.buildRejectedOpportunity(deal, `Product is not confirmed IN_STOCK (status: ${(deal as any).probeStatus || deal.availability || 'UNKNOWN'})`, timestamp);
    }

    // Affiliate Campaign & Monetization Gate:
    // Must match a valid Cuelinks campaign (via domain or explicit campaign ID) with active status.
    // Never infer 4232 or 6% from URL substring 'boat'.
    let matchedCampaign = campaign;
    let campaignId = deal.affiliateCampaignId || (matchedCampaign ? String(matchedCampaign.id) : undefined);
    let commissionRate = 0;

    if (matchedCampaign) {
      if (matchedCampaign.status !== 'active') {
        return this.buildRejectedOpportunity(deal, `Matched affiliate campaign ${matchedCampaign.id} is not active`, timestamp);
      }
      if (matchedCampaign.access_status !== 'open' && matchedCampaign.access_status !== 'approved') {
        return this.buildRejectedOpportunity(deal, `Affiliate campaign ${matchedCampaign.id} access status is ${matchedCampaign.access_status}`, timestamp);
      }
      if (matchedCampaign.deeplink_allowed === false) {
        return this.buildRejectedOpportunity(deal, `Affiliate campaign ${matchedCampaign.id} does not allow deeplinks`, timestamp);
      }
      campaignId = String(matchedCampaign.id);
      const rawRate = matchedCampaign.commission_rate ?? matchedCampaign.payout;
      if (typeof rawRate === 'number') {
        commissionRate = rawRate;
      } else if (typeof rawRate === 'string') {
        commissionRate = parseFloat(rawRate) || 0;
      }
    } else {
      return this.buildRejectedOpportunity(deal, 'No active, verified affiliate campaign with verified commission rate matched to merchant domain', timestamp);
    }

    if (commissionRate <= 0) {
      return this.buildRejectedOpportunity(deal, 'Affiliate campaign offers 0% commission rate', timestamp);
    }

    // Reference price & genuine discount calculation
    // If referencePriceINR is missing, unverified, or <= currentPriceINR, refPrice is currentPrice and discount is 0%
    const refPrice = (deal.referencePriceINR && deal.referencePriceINR > price) ? deal.referencePriceINR : price;
    const hasVerifiedDiscount = refPrice > price;
    const discount = hasVerifiedDiscount ? Math.round(((refPrice - price) / refPrice) * 100) : 0;

    // 2. Score Demand (0 - 25)
    // Audio, earbuds, smartwatches, and festive gift electronics in India enjoy the highest organic search volume
    let demandScore = 5;
    const titleLower = title.toLowerCase();
    const categoryLower = (deal.category || '').toLowerCase();
    if (titleLower.includes('airdopes') || titleLower.includes('earbuds') || titleLower.includes('tws')) {
      demandScore = 25;
    } else if (titleLower.includes('smartwatch') || titleLower.includes('headphones') || categoryLower.includes('audio')) {
      demandScore = 20;
    } else if (titleLower.includes('laptop') || titleLower.includes('phone') || categoryLower.includes('electronics')) {
      demandScore = 15;
    } else if (categoryLower.includes('lifestyle') || categoryLower.includes('fashion')) {
      demandScore = 10;
    }

    // 3. Score Price (0 - 25)
    // ₹500 - ₹1,999 is the impulsive sweet spot for Indian e-commerce buyers (zero hesitation)
    let priceScore = 5;
    if (price >= 500 && price <= 1999) {
      priceScore = 25;
    } else if (price >= 2000 && price <= 4999) {
      priceScore = 20;
    } else if (price < 500) {
      priceScore = 15; // low ticket yields low commission
    } else if (price <= 15000) {
      priceScore = 12;
    } else {
      priceScore = 8;
    }

    // Bonus for authentic discounts (only when verified)
    if (hasVerifiedDiscount && discount >= 30 && discount <= 80) {
      priceScore = Math.min(25, priceScore + 2);
    }

    // 4. Score Merchant (0 - 20)
    // Official brand D2C websites and top platforms have highest fulfillment and tracking reliability
    let merchantScore = 5;
    const urlLower = url.toLowerCase();
    if (urlLower.includes('boat-lifestyle.com') || urlLower.includes('gonoise.com') || urlLower.includes('apple.com')) {
      merchantScore = 20; // Official brand stores
    } else if (urlLower.includes('amazon.in') || urlLower.includes('flipkart.com') || urlLower.includes('croma.com')) {
      merchantScore = 18;
    } else if (urlLower.includes('myntra.com') || urlLower.includes('ajio.com') || urlLower.includes('nykaa.com')) {
      merchantScore = 16;
    } else if (merchant) {
      merchantScore = 10;
    }

    // 5. Score Campaign & Monetization (0 - 20)
    let campaignScore = 10;
    if (commissionRate >= 5.0) {
      campaignScore = 20;
    } else if (commissionRate >= 3.0) {
      campaignScore = 15;
    } else {
      campaignScore = 10;
    }

    // 6. Score Organic Viability (0 - 10)
    // High-intent search terms, clear model identifiers, review traffic viability
    let organicScore = 4;
    if (sku && deal.brand) {
      organicScore = 10;
    } else if (deal.brand) {
      organicScore = 7;
    }

    const totalScore = demandScore + priceScore + merchantScore + campaignScore + organicScore;
    const projectedCommission = Math.round((price * (commissionRate / 100)) * 100) / 100;

    const isQualified = totalScore >= CommercialOpportunitySelector.MIN_QUALIFICATION_SCORE;

    return {
      dealId: (deal as any).id || `deal_${sku.toLowerCase().replace(/[^a-z0-9]/g, '_')}`,
      sku,
      title,
      merchant,
      productUrl: url,
      currentPriceINR: price,
      referencePriceINR: refPrice,
      discountPercent: discount,
      affiliateNetwork: 'CUELINKS',
      affiliateCampaignId: campaignId || '',
      payoutModel: 'CPS',
      commissionRatePercent: commissionRate,
      projectedCommissionINR: projectedCommission,
      score: totalScore,
      scoringFactors: {
        demandScore,
        priceScore,
        merchantScore,
        campaignScore,
        organicViabilityScore: organicScore
      },
      status: isQualified ? 'QUALIFIED' : 'REJECTED',
      rejectionReason: isQualified ? undefined : `Total score ${totalScore} below qualification threshold (${CommercialOpportunitySelector.MIN_QUALIFICATION_SCORE})`,
      evaluationTimestamp: timestamp
    };
  }

  /**
   * Evaluates a collection of candidate deals and selects the best qualified commercial opportunity.
   */
  public selectBestOpportunity(
    candidates: DiscoveredDealInput[],
    campaigns?: CuelinksCampaign[]
  ): OpportunitySelectionResult {
    if (!candidates || candidates.length === 0) {
      return {
        status: 'NO_QUALIFIED_COMMERCIAL_OPPORTUNITY',
        selectedOpportunity: null,
        candidatesEvaluatedCount: 0,
        qualifiedCount: 0,
        disqualifiedCandidates: [],
        selectionNotes: 'No candidate deals provided for evaluation.'
      };
    }

    const evaluated: QualifiedCommercialOpportunity[] = [];
    const disqualified: Array<{ title: string; productUrl: string; reason: string }> = [];

    const campaignMap = new Map<string, CuelinksCampaign>();
    if (campaigns) {
      for (const camp of campaigns) {
        campaignMap.set(String(camp.id), camp);
      }
    }

    for (const cand of candidates) {
      let camp = cand.affiliateCampaignId ? campaignMap.get(cand.affiliateCampaignId) : undefined;
      if (!camp && campaigns && cand.productUrl) {
        try {
          const candHost = new URL(cand.productUrl).hostname.toLowerCase().replace(/^www\./, '');
          camp = campaigns.find(c => {
            const cDomain = (c.domain || c.url || '').toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0];
            return cDomain && (candHost === cDomain || candHost.endsWith('.' + cDomain) || cDomain.endsWith('.' + candHost));
          });
        } catch {}
      }
      const scored = this.scoreCandidate(cand, camp);
      if (scored.status === 'QUALIFIED') {
        evaluated.push(scored);
      } else {
        disqualified.push({
          title: scored.title,
          productUrl: scored.productUrl,
          reason: scored.rejectionReason || 'Failed qualification threshold'
        });
      }
    }

    if (evaluated.length === 0) {
      return {
        status: 'NO_QUALIFIED_COMMERCIAL_OPPORTUNITY',
        selectedOpportunity: null,
        candidatesEvaluatedCount: candidates.length,
        qualifiedCount: 0,
        disqualifiedCandidates: disqualified,
        selectionNotes: `Evaluated ${candidates.length} candidates. None achieved qualification threshold >= ${CommercialOpportunitySelector.MIN_QUALIFICATION_SCORE}.`
      };
    }

    // Sort descending by score, then by projected commission
    evaluated.sort((a, b) => {
      if (b.score !== a.score) {
        return b.score - a.score;
      }
      return b.projectedCommissionINR - a.projectedCommissionINR;
    });

    const topOpportunity = evaluated[0];

    return {
      status: 'QUALIFIED',
      selectedOpportunity: topOpportunity,
      candidatesEvaluatedCount: candidates.length,
      qualifiedCount: evaluated.length,
      disqualifiedCandidates: disqualified,
      selectionNotes: `Selected '${topOpportunity.title}' (SKU: ${topOpportunity.sku}) with commercial score ${topOpportunity.score}/100 and projected commission ₹${topOpportunity.projectedCommissionINR} at ${topOpportunity.commissionRatePercent}% CPS.`
    };
  }

  private buildRejectedOpportunity(
    deal: DiscoveredDealInput,
    reason: string,
    timestamp: string
  ): QualifiedCommercialOpportunity {
    return {
      dealId: (deal as any).id || 'deal_unidentified',
      sku: deal.modelOrSku || deal.slug || 'UNKNOWN_SKU',
      title: deal.title || 'Untitled Candidate',
      merchant: deal.merchant || 'Unknown Merchant',
      productUrl: deal.productUrl || '',
      currentPriceINR: deal.currentPriceINR || 0,
      referencePriceINR: deal.referencePriceINR || 0,
      discountPercent: 0,
      affiliateNetwork: 'CUELINKS',
      affiliateCampaignId: deal.affiliateCampaignId || '',
      payoutModel: 'NONE',
      commissionRatePercent: 0,
      projectedCommissionINR: 0,
      score: 0,
      scoringFactors: {
        demandScore: 0,
        priceScore: 0,
        merchantScore: 0,
        campaignScore: 0,
        organicViabilityScore: 0
      },
      status: 'REJECTED',
      rejectionReason: reason,
      evaluationTimestamp: timestamp
    };
  }
}
