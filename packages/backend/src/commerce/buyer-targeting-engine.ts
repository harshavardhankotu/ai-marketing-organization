import { createHash, createHmac, timingSafeEqual } from 'crypto';
import { D1RevenueRepository } from '../db/d1-revenue-repository.js';

export type WatchlistChannel = 'telegram' | 'email';
export type WatchlistStatus = 'PENDING_CONFIRMATION' | 'ACTIVE' | 'PAUSED' | 'UNSUBSCRIBED';
export type AlertFeedbackVote = 'more_like_this' | 'not_relevant';

export interface BuyerWatchlistPreference {
  id: string;
  channel: WatchlistChannel;
  contact: string;
  status: WatchlistStatus;
  category?: string;
  concern?: string;
  maxBudgetINR?: number;
  consentAt: string;
  confirmedAt?: string | null;
  pausedAt?: string | null;
  unsubscribedAt: string | null;
  mutedDealIds?: string[];
  boostedCategories?: string[];
  sectorSlug?: string;
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
}

export interface WatchlistTokenPayload {
  action: 'confirm' | 'unsubscribe';
  channel: WatchlistChannel;
  contact: string;
  exp: number;
}

export interface TriggerEvaluation {
  triggerEventKey: string;
  triggerReason: string;
  pctBelow30dMedian: number | null;
  median30dPriceINR: number | null;
  isRestock: boolean;
}

export interface RankedBuyerDeal {
  deal: any;
  score: number;
  reasons: string[];
  priceVsHistoryLabel: string;
  matchSummary: string;
  triggerEventKey: string;
  triggerReason: string;
  pctBelow30dMedian: number | null;
}

export interface BuyerFatigueCheckResult {
  allowed: boolean;
  reason?: 'QUIET_HOURS_IST' | 'DAILY_FATIGUE_CAP' | 'WEEKLY_FATIGUE_CAP';
  sentLast24h: number;
  sentLast7d: number;
  istHour: number;
}

export class BuyerTargetingEngine {
  private static instance: BuyerTargetingEngine | null = null;
  private d1Repo = D1RevenueRepository.getInstance();
  public static readonly DAILY_BREVO_WATCHLIST_CAP = 200;
  public static readonly MAX_ALERTS_PER_BUYER_PER_DAY = 1;
  public static readonly MAX_ALERTS_PER_BUYER_PER_WEEK = 2;
  public static readonly QUIET_HOURS_IST_START = 22; // 22:00 IST
  public static readonly QUIET_HOURS_IST_END = 8; // 08:00 IST
  public static readonly MIN_PRICE_DROP_RE_ALERT_PCT = 8;

  public static getInstance(): BuyerTargetingEngine {
    if (!BuyerTargetingEngine.instance) {
      BuyerTargetingEngine.instance = new BuyerTargetingEngine();
    }
    return BuyerTargetingEngine.instance;
  }

  public static resetInstance(): void {
    BuyerTargetingEngine.instance = null;
  }

  public static buildPreferenceId(channel: WatchlistChannel, contact: string): string {
    const norm = `${channel}:${String(contact || '').trim().toLowerCase()}`;
    const hash = createHash('sha256').update(norm).digest('hex').slice(0, 28);
    return `buyer_pref_${channel}_${hash}`;
  }

  /**
   * Event-based alert deduplication key: preferenceId + dealId + triggerEventKey.
   * Allows re-alerting on genuine >=8% price drops below 30d median or OOS -> IN_STOCK restocks
   * while suppressing duplicate alerts for the same trigger event.
   */
  public static buildAlertDedupId(
    prefId: string,
    dealId: string,
    triggerEventKey: string = 'initial_match'
  ): string {
    const cleanKey = String(triggerEventKey || 'initial_match').trim().toLowerCase().slice(0, 64) || 'initial_match';
    const hash = createHash('sha256').update(`${prefId}:${dealId}:${cleanKey}`).digest('hex').slice(0, 28);
    return `buyer_alert_${hash}`;
  }

  /**
   * Canonical placement_id passed to /redirect (and forwarded as Cuelinks subid5).
   */
  public static getAlertPlacementId(channel: WatchlistChannel): 'watchlist_email_alert' | 'watchlist_telegram_alert' {
    return channel === 'telegram' ? 'watchlist_telegram_alert' : 'watchlist_email_alert';
  }

  /**
   * Evaluates IST quiet hours (22:00–08:00 IST).
   */
  public static getIstHour(now: Date = new Date()): number {
    const istMs = now.getTime() + 330 * 60_000;
    return new Date(istMs).getUTCHours();
  }

  public static isWithinIstQuietHours(now: Date = new Date()): boolean {
    const istHour = BuyerTargetingEngine.getIstHour(now);
    return istHour >= BuyerTargetingEngine.QUIET_HOURS_IST_START || istHour < BuyerTargetingEngine.QUIET_HOURS_IST_END;
  }

  /**
   * Computes median of a non-empty positive numeric array.
   */
  private static computeMedian(values: number[]): number | null {
    const valid = values.filter((v) => Number.isFinite(v) && v > 0).sort((a, b) => a - b);
    if (valid.length === 0) return null;
    const mid = Math.floor(valid.length / 2);
    if (valid.length % 2 === 1) return valid[mid];
    return (valid[mid - 1] + valid[mid]) / 2;
  }

  /**
   * Evaluates whether a deal qualifies for an event-based trigger:
   *  1) Verified restock transition (OUT_OF_STOCK -> IN_STOCK)
   *  2) Verified price drop >= 8% below observed 30-day median
   *  3) Initial verified match
   */
  public static evaluateTriggerEvent(deal: any, nowMs: number = Date.now()): TriggerEvaluation {
    const currentPrice = Number(deal?.currentPriceINR || 0);
    const rawHistory = Array.isArray(deal?.evidenceJson?.priceHistory)
      ? deal.evidenceJson.priceHistory
      : (Array.isArray(deal?.priceHistory) ? deal.priceHistory : []);

    const thirtyDaysAgoMs = nowMs - 30 * 86400_000;
    const recent30dPrices: number[] = [];
    for (const entry of rawHistory) {
      const p = Number(entry?.currentPriceINR ?? entry?.priceINR ?? 0);
      if (!Number.isFinite(p) || p <= 0) continue;
      const obsMs = entry?.observedAt ? Date.parse(String(entry.observedAt)) : NaN;
      if (!Number.isFinite(obsMs) || obsMs >= thirtyDaysAgoMs) {
        recent30dPrices.push(p);
      }
    }

    const median30dPriceINR = BuyerTargetingEngine.computeMedian(recent30dPrices);
    const pctBelow30dMedian =
      median30dPriceINR && median30dPriceINR > 0 && currentPrice > 0 && currentPrice < median30dPriceINR
        ? Math.round(((median30dPriceINR - currentPrice) / median30dPriceINR) * 100)
        : null;

    // Detect OUT_OF_STOCK -> IN_STOCK restock transition
    const isNowInStock = String(deal?.availability || '').toUpperCase() === 'IN_STOCK';
    const prevAvail = String(
      deal?.previousAvailability || deal?.evidenceJson?.previousAvailability || ''
    ).toUpperCase();
    const restockedAtRaw = deal?.restockedAt || deal?.evidenceJson?.restockedAt;
    const restockedAtMs = restockedAtRaw ? Date.parse(String(restockedAtRaw)) : NaN;
    const recentRestockFlag = Number.isFinite(restockedAtMs) && nowMs - restockedAtMs <= 7 * 86400_000;
    const lastHistBeforeNow =
      rawHistory.length >= 2 ? rawHistory[rawHistory.length - 2] : rawHistory[0];
    const histWasOos =
      String(lastHistBeforeNow?.availability || '').toUpperCase() === 'OUT_OF_STOCK';

    const isRestock = isNowInStock && (prevAvail === 'OUT_OF_STOCK' || recentRestockFlag || histWasOos);

    if (isRestock) {
      const restockDate = String(
        restockedAtRaw || deal?.priceVerifiedAt || deal?.updatedAt || new Date(nowMs).toISOString()
      ).slice(0, 10);
      return {
        triggerEventKey: `restock_${restockDate}`,
        triggerReason: 'Back in stock',
        pctBelow30dMedian,
        median30dPriceINR,
        isRestock: true
      };
    }

    if (pctBelow30dMedian !== null && pctBelow30dMedian >= BuyerTargetingEngine.MIN_PRICE_DROP_RE_ALERT_PCT) {
      return {
        triggerEventKey: `price_drop_${pctBelow30dMedian}pct_${Math.round(currentPrice)}`,
        triggerReason: `${pctBelow30dMedian}% below 30d median`,
        pctBelow30dMedian,
        median30dPriceINR,
        isRestock: false
      };
    }

    return {
      triggerEventKey: 'initial_match',
      triggerReason: 'Initial verified match',
      pctBelow30dMedian,
      median30dPriceINR,
      isRestock: false
    };
  }

  /**
   * Deterministic eligibility gate: verified deal, fresh price, in stock,
   * valid affiliate link, and channel-permitted (Dot & Key excluded on social).
   */
  public isEligibleForChannel(deal: any, channel: 'telegram' | 'facebook' | 'instagram' | 'email' | 'web'): boolean {
    if (!deal || !deal.id) return false;
    if (deal.affiliateVerified !== true) return false;
    if (Number(deal.currentPriceINR || 0) <= 0) return false;
    if (String(deal.availability || '').toUpperCase() !== 'IN_STOCK') return false;
    if (!deal.trackingUrl && !deal.affiliateUrl) return false;

    const observedAt = deal.priceVerifiedAt || deal.lastVerifiedAt || deal.observedAt || deal.updatedAt;
    if (!observedAt) return false;
    const ageMs = Date.now() - Date.parse(String(observedAt));
    if (!Number.isFinite(ageMs) || ageMs > 7 * 86400_000) return false;

    if (channel === 'telegram' || channel === 'facebook' || channel === 'instagram') {
      if (deal.socialMediaPublishersAllowed !== true) return false;
      if (/dot\s*&\s*key/i.test(String(deal.merchant || deal.brand || ''))) return false;
    }
    return true;
  }

  /**
   * Evidence-based ranking: need/attribute match, budget fit, unit-cost efficiency (₹/ml),
   * buyer feedback (muted deals / liked categories), closed-loop affinity boost,
   * and comparison vs. the deal's own observed 30d/90d price history.
   */
  public rankDealsForPreference(
    deals: any[],
    pref: {
      category?: string;
      concern?: string;
      maxBudgetINR?: number;
      mutedDealIds?: string[];
      boostedCategories?: string[];
    },
    suppressedDealIds?: Set<string>,
    affinityBoosts?: Record<string, number>
  ): RankedBuyerDeal[] {
    const needleCategory = String(pref.category || '').trim().toLowerCase();
    const needleConcern = String(pref.concern || '').trim().toLowerCase();
    const maxBudget = Number(pref.maxBudgetINR || 0);
    const mutedSet = new Set<string>([
      ...(suppressedDealIds ? Array.from(suppressedDealIds) : []),
      ...(Array.isArray(pref.mutedDealIds) ? pref.mutedDealIds.map(String) : [])
    ]);
    const likedCategories = new Set<string>(
      Array.isArray(pref.boostedCategories)
        ? pref.boostedCategories.map((c) => String(c || '').trim().toLowerCase()).filter(Boolean)
        : []
    );

    const scored: RankedBuyerDeal[] = [];
    for (const deal of deals) {
      if (!deal || !deal.id) continue;
      if (mutedSet.has(String(deal.id))) continue;

      const price = Number(deal.currentPriceINR || 0);
      if (maxBudget > 0 && price > maxBudget) continue;

      let score = 50;
      const reasons: string[] = [];
      const summaryParts: string[] = [];
      const haystack = `${deal.title || ''} ${deal.category || ''} ${deal.subCategory || ''} ${deal.buyerFitSummary || ''} ${deal.targetBuyerSegment || ''}`.toLowerCase();

      if (needleCategory && haystack.includes(needleCategory)) {
        score += 25;
        const label = `Matches ${pref.category}`;
        reasons.push(label);
        summaryParts.push(label);
      }
      if (needleConcern && haystack.includes(needleConcern)) {
        score += 25;
        const label = `Fits ${pref.concern}`;
        reasons.push(label);
        summaryParts.push(label);
      }
      if (maxBudget > 0 && price <= maxBudget) {
        score += 15;
        reasons.push(`Within ₹${maxBudget} budget`);
        summaryParts.push(`Under ₹${maxBudget.toLocaleString('en-IN')}`);
      }
      if (Number(deal.pricePerMlINR || 0) > 0) {
        const effBonus = Math.max(0, Math.min(15, Math.round(30 / Number(deal.pricePerMlINR))));
        score += effBonus;
        reasons.push(`₹${Number(deal.pricePerMlINR).toFixed(2)}/ml`);
      }

      const dealCatKey = String(deal.category || '').trim().toLowerCase();
      if (dealCatKey && likedCategories.has(dealCatKey)) {
        score += 10;
        reasons.push('Liked category feedback');
      }

      if (affinityBoosts) {
        const boost = Math.max(
          0,
          Math.min(15, Number(affinityBoosts[dealCatKey] ?? affinityBoosts[needleCategory] ?? 0))
        );
        if (boost > 0) {
          score += boost;
          reasons.push(`+${boost} observed CTR/conv affinity`);
        }
      }

      const triggerEval = BuyerTargetingEngine.evaluateTriggerEvent(deal);
      const history = Array.isArray(deal?.evidenceJson?.priceHistory)
        ? deal.evidenceJson.priceHistory
        : (Array.isArray(deal?.priceHistory) ? deal.priceHistory : []);

      let priceVsHistoryLabel = 'History building';
      if (triggerEval.isRestock) {
        score += 18;
        priceVsHistoryLabel = 'Back in stock';
        reasons.push('Back in stock');
        summaryParts.push('Back in stock');
      } else if (
        triggerEval.pctBelow30dMedian !== null &&
        triggerEval.pctBelow30dMedian >= BuyerTargetingEngine.MIN_PRICE_DROP_RE_ALERT_PCT
      ) {
        score += 22;
        priceVsHistoryLabel = `${triggerEval.pctBelow30dMedian}% below 30d median`;
        reasons.push(priceVsHistoryLabel);
        summaryParts.push(priceVsHistoryLabel);
      } else if (history.length >= 2) {
        const prices = history
          .map((h: any) => Number(h?.currentPriceINR ?? h?.priceINR ?? 0))
          .filter((n: number) => n > 0);
        const maxHist = prices.length > 0 ? Math.max(...prices) : price;
        const firstDate = String(history[0]?.observedAt || '').slice(0, 10) || 'start';
        if (price < maxHist) {
          score += 20;
          priceVsHistoryLabel =
            history.length >= 7
              ? `Below 90d high (₹${maxHist}) since ${firstDate}`
              : `Below observed high (${history.length} checks)`;
          reasons.push(priceVsHistoryLabel);
          summaryParts.push(priceVsHistoryLabel);
        } else {
          priceVsHistoryLabel = `${history.length}d tracked since ${firstDate}`;
        }
      } else if (history.length === 1) {
        const firstDate = String(history[0]?.observedAt || '').slice(0, 10) || 'today';
        priceVsHistoryLabel = `History building since ${firstDate}`;
      }

      if (summaryParts.length === 0) {
        summaryParts.push(`Verified ${deal.category || 'deal'} price`);
      }
      const matchSummary = summaryParts.slice(0, 3).join(' • ');

      scored.push({
        deal,
        score,
        reasons,
        priceVsHistoryLabel,
        matchSummary,
        triggerEventKey: triggerEval.triggerEventKey,
        triggerReason: triggerEval.triggerReason,
        pctBelow30dMedian: triggerEval.pctBelow30dMedian
      });
    }

    return scored.sort((a, b) => b.score - a.score);
  }

  private static getTokenSecret(): string {
    const secret = (
      process.env.OWNER_SESSION_SECRET ||
      process.env.AUTH_SECRET ||
      process.env.OWNER_API_KEY ||
      ''
    ).trim();
    if (secret) return secret;
    if (process.env.NODE_ENV === 'production') {
      throw new Error('WATCHLIST_SIGNING_SECRET_MISSING');
    }
    return 'aros_watchlist_dev_secret';
  }

  public static signWatchlistToken(input: {
    action: 'confirm' | 'unsubscribe';
    channel: WatchlistChannel;
    contact: string;
    ttlSeconds?: number;
  }): string {
    const payload: WatchlistTokenPayload = {
      action: input.action,
      channel: input.channel,
      contact: String(input.contact || '').trim().toLowerCase(),
      exp: Date.now() + (input.ttlSeconds ?? 30 * 86400) * 1000
    };
    const encoded = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
    const sig = createHmac('sha256', BuyerTargetingEngine.getTokenSecret())
      .update(encoded)
      .digest('base64url');
    return `${encoded}.${sig}`;
  }

  public static verifyWatchlistToken(
    token: string,
    expectedAction: 'confirm' | 'unsubscribe'
  ): { valid: boolean; payload?: WatchlistTokenPayload; reason?: string } {
    const raw = String(token || '').trim();
    const parts = raw.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      return { valid: false, reason: 'MALFORMED_TOKEN' };
    }
    const [encoded, providedSig] = parts;
    let secret: string;
    try {
      secret = BuyerTargetingEngine.getTokenSecret();
    } catch {
      return { valid: false, reason: 'WATCHLIST_SIGNING_SECRET_MISSING' };
    }
    const expectedSig = createHmac('sha256', secret)
      .update(encoded)
      .digest('base64url');
    const providedBuf = Buffer.from(providedSig, 'utf8');
    const expectedBuf = Buffer.from(expectedSig, 'utf8');
    if (providedBuf.length !== expectedBuf.length || !timingSafeEqual(providedBuf, expectedBuf)) {
      return { valid: false, reason: 'INVALID_SIGNATURE' };
    }
    try {
      const payload = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as WatchlistTokenPayload;
      if (payload.action !== expectedAction) {
        return { valid: false, reason: 'ACTION_MISMATCH' };
      }
      if (!payload.contact || !payload.channel) {
        return { valid: false, reason: 'INVALID_PAYLOAD' };
      }
      if (!Number.isFinite(payload.exp) || Date.now() > payload.exp) {
        return { valid: false, reason: 'TOKEN_EXPIRED' };
      }
      return { valid: true, payload };
    } catch {
      return { valid: false, reason: 'INVALID_JSON' };
    }
  }

  public async subscribe(input: {
    channel: WatchlistChannel;
    contact: string;
    category?: string;
    concern?: string;
    maxBudgetINR?: number;
    sectorSlug?: string;
    utmSource?: string;
    utmMedium?: string;
    utmCampaign?: string;
  }): Promise<BuyerWatchlistPreference> {
    const cleanContact = String(input.contact || '').trim();
    if (!cleanContact) {
      throw new Error('Contact (chatId or email) is required for watchlist subscription.');
    }
    const id = BuyerTargetingEngine.buildPreferenceId(input.channel, cleanContact);
    const existing = await this.getPreferenceById(id);
    const nowIso = new Date().toISOString();
    const isDirectActive = input.channel === 'telegram';
    const pref: BuyerWatchlistPreference = {
      id,
      channel: input.channel,
      contact: cleanContact,
      status: isDirectActive ? 'ACTIVE' : 'PENDING_CONFIRMATION',
      ...(input.category ? { category: String(input.category).trim().slice(0, 80) } : {}),
      ...(input.concern ? { concern: String(input.concern).trim().slice(0, 120) } : {}),
      ...(input.maxBudgetINR && Number(input.maxBudgetINR) > 0 ? { maxBudgetINR: Math.round(Number(input.maxBudgetINR)) } : {}),
      ...(input.sectorSlug ? { sectorSlug: String(input.sectorSlug).trim().slice(0, 64) } : {}),
      ...(input.utmSource ? { utmSource: String(input.utmSource).trim().slice(0, 64) } : {}),
      ...(input.utmMedium ? { utmMedium: String(input.utmMedium).trim().slice(0, 64) } : {}),
      ...(input.utmCampaign ? { utmCampaign: String(input.utmCampaign).trim().slice(0, 64) } : {}),
      consentAt: nowIso,
      confirmedAt: isDirectActive ? nowIso : null,
      pausedAt: null,
      unsubscribedAt: null,
      ...(existing?.mutedDealIds?.length ? { mutedDealIds: existing.mutedDealIds } : {}),
      ...(existing?.boostedCategories?.length ? { boostedCategories: existing.boostedCategories } : {})
    };

    await this.d1Repo.executeWrite(
      'durable_events',
      `INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
       VALUES (?, 'BUYER_WATCHLIST_SUBSCRIPTION', 'org_owner_primary', ?, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json, created_at = datetime('now')`,
      [id, JSON.stringify(pref)]
    );
    return pref;
  }

  public async subscribeWithTokens(input: {
    channel: WatchlistChannel;
    contact: string;
    category?: string;
    concern?: string;
    maxBudgetINR?: number;
    sectorSlug?: string;
    utmSource?: string;
    utmMedium?: string;
    utmCampaign?: string;
  }): Promise<{ pref: BuyerWatchlistPreference; confirmToken: string; unsubscribeToken: string }> {
    const pref = await this.subscribe(input);
    const confirmToken = BuyerTargetingEngine.signWatchlistToken({
      action: 'confirm',
      channel: pref.channel,
      contact: pref.contact,
      ttlSeconds: 7 * 86400
    });
    const unsubscribeToken = BuyerTargetingEngine.signWatchlistToken({
      action: 'unsubscribe',
      channel: pref.channel,
      contact: pref.contact,
      ttlSeconds: 180 * 86400
    });
    return { pref, confirmToken, unsubscribeToken };
  }

  public async confirmSubscription(
    token: string
  ): Promise<{ confirmed: boolean; pref?: BuyerWatchlistPreference; error?: string }> {
    const verified = BuyerTargetingEngine.verifyWatchlistToken(token, 'confirm');
    if (!verified.valid || !verified.payload) {
      return { confirmed: false, error: verified.reason || 'INVALID_TOKEN' };
    }
    const id = BuyerTargetingEngine.buildPreferenceId(verified.payload.channel, verified.payload.contact);
    const existing = await this.getPreferenceById(id);
    if (!existing) {
      return { confirmed: false, error: 'SUBSCRIPTION_NOT_FOUND' };
    }
    if (existing.status === 'UNSUBSCRIBED' || existing.unsubscribedAt) {
      return { confirmed: false, error: 'ALREADY_UNSUBSCRIBED' };
    }
    const nowIso = new Date().toISOString();
    const updated: BuyerWatchlistPreference = {
      ...existing,
      status: 'ACTIVE',
      confirmedAt: existing.confirmedAt || nowIso,
      pausedAt: null,
      unsubscribedAt: null
    };
    await this.d1Repo.executeWrite(
      'durable_events',
      `UPDATE durable_events SET payload_json = ? WHERE id = ?`,
      [JSON.stringify(updated), id]
    );
    return { confirmed: true, pref: updated };
  }

  public async pauseSubscription(
    channel: WatchlistChannel,
    contact: string
  ): Promise<{ paused: boolean; pref?: BuyerWatchlistPreference; reason?: string }> {
    const id = BuyerTargetingEngine.buildPreferenceId(channel, contact);
    const existing = await this.getPreferenceById(id);
    if (!existing || existing.status === 'UNSUBSCRIBED' || existing.unsubscribedAt) {
      return { paused: false, reason: 'NO_ACTIVE_WATCHLIST' };
    }
    const nowIso = new Date().toISOString();
    const updated: BuyerWatchlistPreference = {
      ...existing,
      status: 'PAUSED',
      pausedAt: nowIso
    };
    await this.d1Repo.executeWrite(
      'durable_events',
      `UPDATE durable_events SET payload_json = ? WHERE id = ?`,
      [JSON.stringify(updated), id]
    );
    return { paused: true, pref: updated };
  }

  public async unsubscribe(channel: WatchlistChannel, contact: string): Promise<{ unsubscribed: boolean; id: string }> {
    const id = BuyerTargetingEngine.buildPreferenceId(channel, contact);
    const existing = await this.getPreferenceById(id);
    const nowIso = new Date().toISOString();
    const updated: BuyerWatchlistPreference = existing
      ? { ...existing, status: 'UNSUBSCRIBED', unsubscribedAt: nowIso }
      : { id, channel, contact: String(contact || '').trim(), status: 'UNSUBSCRIBED', consentAt: nowIso, confirmedAt: null, pausedAt: null, unsubscribedAt: nowIso };

    await this.d1Repo.executeWrite(
      'durable_events',
      `INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
       VALUES (?, 'BUYER_WATCHLIST_SUBSCRIPTION', 'org_owner_primary', ?, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json`,
      [id, JSON.stringify(updated)]
    );
    return { unsubscribed: true, id };
  }

  public async unsubscribeWithToken(
    token: string
  ): Promise<{ unsubscribed: boolean; id?: string; error?: string }> {
    const verified = BuyerTargetingEngine.verifyWatchlistToken(token, 'unsubscribe');
    if (!verified.valid || !verified.payload) {
      return { unsubscribed: false, error: verified.reason || 'INVALID_TOKEN' };
    }
    const res = await this.unsubscribe(verified.payload.channel, verified.payload.contact);
    return { unsubscribed: res.unsubscribed, id: res.id };
  }

  /**
   * Records explicit buyer feedback on a dispatched alert ("More like this" / "Not relevant")
   * into durable_events (indexed PK) and updates the buyer's preference muted/liked lists.
   */
  public async recordAlertFeedback(input: {
    channel: WatchlistChannel;
    contact: string;
    dealId: string;
    category?: string;
    vote: AlertFeedbackVote;
  }): Promise<{ recorded: boolean; prefId: string }> {
    const prefId = BuyerTargetingEngine.buildPreferenceId(input.channel, input.contact);
    const cleanDealId = String(input.dealId || '').trim().slice(0, 80);
    const cleanCat = String(input.category || '').trim().slice(0, 60);
    const fbHash = createHash('sha256').update(`${prefId}:${cleanDealId}`).digest('hex').slice(0, 28);
    const fbId = `buyer_fb_${fbHash}`;

    await this.d1Repo.executeWrite(
      'durable_events',
      `INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
       VALUES (?, 'BUYER_ALERT_FEEDBACK', 'org_owner_primary', ?, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json, created_at = datetime('now')`,
      [
        fbId,
        JSON.stringify({
          prefId,
          channel: input.channel,
          dealId: cleanDealId,
          ...(cleanCat ? { category: cleanCat } : {}),
          vote: input.vote,
          recordedAt: new Date().toISOString()
        })
      ]
    );

    const existing = await this.getPreferenceById(prefId);
    if (existing && existing.status !== 'UNSUBSCRIBED') {
      const muted = new Set<string>(existing.mutedDealIds || []);
      const boosted = new Set<string>(existing.boostedCategories || []);
      if (input.vote === 'not_relevant' && cleanDealId) {
        muted.add(cleanDealId);
      } else if (input.vote === 'more_like_this' && cleanCat) {
        boosted.add(cleanCat.toLowerCase());
      }
      const updated: BuyerWatchlistPreference = {
        ...existing,
        mutedDealIds: Array.from(muted).slice(-50),
        boostedCategories: Array.from(boosted).slice(-10)
      };
      await this.d1Repo.executeWrite(
        'durable_events',
        `UPDATE durable_events SET payload_json = ? WHERE id = ?`,
        [JSON.stringify(updated), prefId]
      );
    }

    return { recorded: true, prefId };
  }

  public async listActivePreferences(limit: number = 25): Promise<BuyerWatchlistPreference[]> {
    const rows = await this.d1Repo.query<{ payload_json?: string }>(
      'durable_events',
      `SELECT payload_json
       FROM durable_events
       WHERE event_type = 'BUYER_WATCHLIST_SUBSCRIPTION'
         AND json_extract(payload_json, '$.status') = 'ACTIVE'
         AND json_extract(payload_json, '$.unsubscribedAt') IS NULL
       ORDER BY COALESCE(json_extract(payload_json, '$.lastEvaluatedAt'), '1970-01-01T00:00:00.000Z') ASC, created_at ASC
       LIMIT ?`,
      [Math.max(1, limit)]
    );
    const active: BuyerWatchlistPreference[] = [];
    for (const row of rows) {
      if (!row?.payload_json) continue;
      try {
        const pref = JSON.parse(row.payload_json) as BuyerWatchlistPreference;
        if (pref && pref.status === 'ACTIVE' && !pref.unsubscribedAt) {
          active.push(pref);
        }
      } catch {}
    }
    return active;
  }

  public async markPreferenceEvaluated(id: string, evaluatedAt: string = new Date().toISOString()): Promise<void> {
    await this.d1Repo.executeWrite(
      'durable_events',
      `UPDATE durable_events
       SET payload_json = json_set(payload_json, '$.lastEvaluatedAt', ?)
       WHERE id = ? AND event_type = 'BUYER_WATCHLIST_SUBSCRIPTION'`,
      [evaluatedAt, id]
    );
  }

  public async getPreferenceById(id: string): Promise<BuyerWatchlistPreference | null> {
    const row = await this.d1Repo.queryOne<{ payload_json?: string }>(
      'durable_events',
      `SELECT payload_json FROM durable_events WHERE id = ? LIMIT 1`,
      [id]
    );
    if (!row?.payload_json) return null;
    try {
      return JSON.parse(row.payload_json) as BuyerWatchlistPreference;
    } catch {
      return null;
    }
  }

  /**
   * Enforces per-buyer fatigue limits (max 1/day, max 2/week) and IST quiet hours (22:00–08:00 IST),
   * independent of the global 5-alert cron cycle cap.
   */
  public async canDispatchAlertToBuyer(
    prefId: string,
    options?: { now?: Date }
  ): Promise<BuyerFatigueCheckResult> {
    const now = options?.now || new Date();
    const istHour = BuyerTargetingEngine.getIstHour(now);
    if (BuyerTargetingEngine.isWithinIstQuietHours(now)) {
      return {
        allowed: false,
        reason: 'QUIET_HOURS_IST',
        sentLast24h: 0,
        sentLast7d: 0,
        istHour
      };
    }

    const rows = await this.d1Repo
      .query<{ payload_json?: string; created_at?: string }>(
        'durable_events',
        `SELECT payload_json, created_at
         FROM durable_events
         WHERE event_type = 'BUYER_WATCHLIST_ALERT_SENT'
           AND json_extract(payload_json, '$.prefId') = ?
         ORDER BY created_at DESC
         LIMIT 20`,
        [prefId]
      )
      .catch(() => []);

    const nowMs = now.getTime();
    const dayAgoMs = nowMs - 24 * 3600_000;
    const weekAgoMs = nowMs - 7 * 86400_000;

    let sentLast24h = 0;
    let sentLast7d = 0;
    for (const r of rows) {
      if (!r?.payload_json) continue;
      try {
        const parsed = JSON.parse(r.payload_json);
        const tsStr = parsed?.sentAt || r.created_at;
        const tsMs = tsStr ? Date.parse(String(tsStr)) : NaN;
        if (!Number.isFinite(tsMs)) continue;
        if (tsMs >= weekAgoMs && tsMs <= nowMs + 60_000) {
          sentLast7d += 1;
          if (tsMs >= dayAgoMs) {
            sentLast24h += 1;
          }
        }
      } catch {}
    }

    if (sentLast24h >= BuyerTargetingEngine.MAX_ALERTS_PER_BUYER_PER_DAY) {
      return { allowed: false, reason: 'DAILY_FATIGUE_CAP', sentLast24h, sentLast7d, istHour };
    }
    if (sentLast7d >= BuyerTargetingEngine.MAX_ALERTS_PER_BUYER_PER_WEEK) {
      return { allowed: false, reason: 'WEEKLY_FATIGUE_CAP', sentLast24h, sentLast7d, istHour };
    }
    return { allowed: true, sentLast24h, sentLast7d, istHour };
  }

  public async hasAlertBeenSent(
    prefId: string,
    dealId: string,
    triggerEventKey: string = 'initial_match'
  ): Promise<boolean> {
    const dedupId = BuyerTargetingEngine.buildAlertDedupId(prefId, dealId, triggerEventKey);
    const row = await this.d1Repo.queryOne<{ id: string }>(
      'durable_events',
      `SELECT id FROM durable_events WHERE id = ? LIMIT 1`,
      [dedupId]
    );
    return Boolean(row?.id);
  }

  public async recordAlertSent(
    prefId: string,
    dealId: string,
    channel: WatchlistChannel,
    meta?: {
      clickId?: string;
      placementId?: string;
      category?: string;
      concern?: string;
      maxBudgetINR?: number;
      matchScore?: number;
      priceINR?: number;
      triggerEventKey?: string;
      triggerReason?: string;
      matchSummary?: string;
      sentAt?: string;
    }
  ): Promise<void> {
    const triggerEventKey = String(meta?.triggerEventKey || 'initial_match').trim() || 'initial_match';
    const placementId = meta?.placementId || BuyerTargetingEngine.getAlertPlacementId(channel);
    const dedupId = BuyerTargetingEngine.buildAlertDedupId(prefId, dealId, triggerEventKey);
    const sentAt = meta?.sentAt || new Date().toISOString();
    await this.d1Repo.executeWrite(
      'durable_events',
      `INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
       VALUES (?, 'BUYER_WATCHLIST_ALERT_SENT', 'org_owner_primary', ?, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json`,
      [
        dedupId,
        JSON.stringify({
          prefId,
          dealId,
          channel,
          placementId,
          triggerEventKey,
          ...(meta?.triggerReason ? { triggerReason: meta.triggerReason } : {}),
          ...(meta?.matchSummary ? { matchSummary: meta.matchSummary } : {}),
          ...(meta?.clickId ? { clickId: meta.clickId } : {}),
          ...(meta?.category ? { category: meta.category } : {}),
          ...(meta?.concern ? { concern: meta.concern } : {}),
          ...(typeof meta?.maxBudgetINR === 'number' ? { maxBudgetINR: meta.maxBudgetINR } : {}),
          ...(typeof meta?.matchScore === 'number' ? { matchScore: meta.matchScore } : {}),
          ...(typeof meta?.priceINR === 'number' ? { priceINR: meta.priceINR } : {}),
          sentAt
        })
      ]
    );
  }

  public async canSendBrevoWatchlistAlert(utcDate: string = new Date().toISOString().split('T')[0]): Promise<boolean> {
    const key = `d1_daily_brevo_watchlist_${utcDate}`;
    const row = await this.d1Repo.queryOne<{ payload_json?: string }>(
      'durable_events',
      `SELECT payload_json FROM durable_events WHERE id = ? LIMIT 1`,
      [key]
    );
    if (!row?.payload_json) return true;
    try {
      const count = Number(JSON.parse(row.payload_json)?.count || 0);
      return count < BuyerTargetingEngine.DAILY_BREVO_WATCHLIST_CAP;
    } catch {
      return true;
    }
  }

  public async incrementBrevoWatchlistCount(utcDate: string = new Date().toISOString().split('T')[0]): Promise<number> {
    const key = `d1_daily_brevo_watchlist_${utcDate}`;
    const row = await this.d1Repo.queryOne<{ payload_json?: string }>(
      'durable_events',
      `SELECT payload_json FROM durable_events WHERE id = ? LIMIT 1`,
      [key]
    );
    let current = 0;
    if (row?.payload_json) {
      try {
        current = Number(JSON.parse(row.payload_json)?.count || 0);
      } catch {}
    }
    const next = current + 1;
    await this.d1Repo.executeWrite(
      'durable_events',
      `INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
       VALUES (?, 'BREVO_WATCHLIST_DAILY_COUNT', 'org_owner_primary', ?, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json`,
      [key, JSON.stringify({ utcDate, count: next })]
    );
    return next;
  }
}
