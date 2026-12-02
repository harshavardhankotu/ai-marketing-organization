import { createHash } from 'crypto';
import { D1RevenueRepository } from '../db/d1-revenue-repository.js';

export type WatchlistChannel = 'telegram' | 'email';

export interface BuyerWatchlistPreference {
  id: string;
  channel: WatchlistChannel;
  contact: string;
  category?: string;
  concern?: string;
  maxBudgetINR?: number;
  consentAt: string;
  unsubscribedAt: string | null;
}

export interface RankedBuyerDeal {
  deal: any;
  score: number;
  reasons: string[];
  priceVsHistoryLabel: string;
}

export class BuyerTargetingEngine {
  private static instance: BuyerTargetingEngine | null = null;
  private d1Repo = D1RevenueRepository.getInstance();
  public static readonly DAILY_BREVO_WATCHLIST_CAP = 200;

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

  public static buildAlertDedupId(prefId: string, dealId: string): string {
    const hash = createHash('sha256').update(`${prefId}:${dealId}`).digest('hex').slice(0, 28);
    return `buyer_alert_${hash}`;
  }

  /**
   * Deterministic eligibility gate: verified deal, fresh price, in stock,
   * valid affiliate link, and channel-permitted (Dot & Key excluded on social).
   */
  public isEligibleForChannel(deal: any, channel: 'telegram' | 'facebook' | 'instagram' | 'email' | 'web'): boolean {
    if (!deal || !deal.id) return false;
    if (deal.affiliateVerified !== true) return false;
    if (Number(deal.currentPriceINR || 0) <= 0) return false;
    if (deal.availability && String(deal.availability).toUpperCase() !== 'IN_STOCK') return false;
    if (!deal.trackingUrl && !deal.affiliateUrl) return false;

    const observedAt = deal.lastVerifiedAt || deal.observedAt || deal.updatedAt;
    if (observedAt) {
      const ageMs = Date.now() - Date.parse(String(observedAt));
      if (Number.isFinite(ageMs) && ageMs > 7 * 86400_000) return false;
    }

    if (channel === 'telegram' || channel === 'facebook' || channel === 'instagram') {
      if (deal.socialMediaPublishersAllowed !== true) return false;
      if (/dot\s*&\s*key/i.test(String(deal.merchant || deal.brand || ''))) return false;
    }
    return true;
  }

  /**
   * Evidence-based ranking: need/attribute match, budget fit, unit-cost efficiency (₹/ml),
   * and comparison vs. the deal's own 90-day price history.
   */
  public rankDealsForPreference(
    deals: any[],
    pref: { category?: string; concern?: string; maxBudgetINR?: number },
    suppressedDealIds?: Set<string>
  ): RankedBuyerDeal[] {
    const needleCategory = String(pref.category || '').trim().toLowerCase();
    const needleConcern = String(pref.concern || '').trim().toLowerCase();
    const maxBudget = Number(pref.maxBudgetINR || 0);

    const scored: RankedBuyerDeal[] = [];
    for (const deal of deals) {
      if (!deal || !deal.id) continue;
      if (suppressedDealIds?.has(String(deal.id))) continue;

      const price = Number(deal.currentPriceINR || 0);
      if (maxBudget > 0 && price > maxBudget) continue;

      let score = 50;
      const reasons: string[] = [];
      const haystack = `${deal.title || ''} ${deal.category || ''} ${deal.subCategory || ''} ${deal.buyerFitSummary || ''} ${deal.targetBuyerSegment || ''}`.toLowerCase();

      if (needleCategory && haystack.includes(needleCategory)) {
        score += 25;
        reasons.push(`Matches ${pref.category}`);
      }
      if (needleConcern && haystack.includes(needleConcern)) {
        score += 25;
        reasons.push(`Fits ${pref.concern}`);
      }
      if (maxBudget > 0 && price <= maxBudget) {
        score += 15;
        reasons.push(`Within ₹${maxBudget} budget`);
      }
      if (Number(deal.pricePerMlINR || 0) > 0) {
        const effBonus = Math.max(0, Math.min(15, Math.round(30 / Number(deal.pricePerMlINR))));
        score += effBonus;
        reasons.push(`₹${Number(deal.pricePerMlINR).toFixed(2)}/ml`);
      }

      const history = Array.isArray(deal?.evidenceJson?.priceHistory) ? deal.evidenceJson.priceHistory : [];
      let priceVsHistoryLabel = 'History building';
      if (history.length >= 2) {
        const prices = history.map((h: any) => Number(h?.currentPriceINR ?? h?.priceINR ?? 0)).filter((n: number) => n > 0);
        const maxHist = prices.length > 0 ? Math.max(...prices) : price;
        const firstDate = String(history[0]?.observedAt || '').slice(0, 10) || 'start';
        if (price < maxHist) {
          score += 20;
          priceVsHistoryLabel = `Below 90d high (₹${maxHist}) since ${firstDate}`;
          reasons.push(priceVsHistoryLabel);
        } else {
          priceVsHistoryLabel = `${history.length}d tracked since ${firstDate}`;
        }
      } else if (history.length === 1) {
        const firstDate = String(history[0]?.observedAt || '').slice(0, 10) || 'today';
        priceVsHistoryLabel = `History building since ${firstDate}`;
      }

      scored.push({ deal, score, reasons, priceVsHistoryLabel });
    }

    return scored.sort((a, b) => b.score - a.score);
  }

  public async subscribe(input: {
    channel: WatchlistChannel;
    contact: string;
    category?: string;
    concern?: string;
    maxBudgetINR?: number;
  }): Promise<BuyerWatchlistPreference> {
    const cleanContact = String(input.contact || '').trim();
    if (!cleanContact) {
      throw new Error('Contact (chatId or email) is required for watchlist subscription.');
    }
    const id = BuyerTargetingEngine.buildPreferenceId(input.channel, cleanContact);
    const nowIso = new Date().toISOString();
    const pref: BuyerWatchlistPreference = {
      id,
      channel: input.channel,
      contact: cleanContact,
      ...(input.category ? { category: String(input.category).trim().slice(0, 80) } : {}),
      ...(input.concern ? { concern: String(input.concern).trim().slice(0, 120) } : {}),
      ...(input.maxBudgetINR && Number(input.maxBudgetINR) > 0 ? { maxBudgetINR: Math.round(Number(input.maxBudgetINR)) } : {}),
      consentAt: nowIso,
      unsubscribedAt: null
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

  public async unsubscribe(channel: WatchlistChannel, contact: string): Promise<{ unsubscribed: boolean; id: string }> {
    const id = BuyerTargetingEngine.buildPreferenceId(channel, contact);
    const existing = await this.getPreferenceById(id);
    const nowIso = new Date().toISOString();
    const updated: BuyerWatchlistPreference = existing
      ? { ...existing, unsubscribedAt: nowIso }
      : { id, channel, contact: String(contact || '').trim(), consentAt: nowIso, unsubscribedAt: nowIso };

    await this.d1Repo.executeWrite(
      'durable_events',
      `INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
       VALUES (?, 'BUYER_WATCHLIST_SUBSCRIPTION', 'org_owner_primary', ?, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json`,
      [id, JSON.stringify(updated)]
    );
    return { unsubscribed: true, id };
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

  public async hasAlertBeenSent(prefId: string, dealId: string): Promise<boolean> {
    const dedupId = BuyerTargetingEngine.buildAlertDedupId(prefId, dealId);
    const row = await this.d1Repo.queryOne<{ id: string }>(
      'durable_events',
      `SELECT id FROM durable_events WHERE id = ? LIMIT 1`,
      [dedupId]
    );
    return Boolean(row?.id);
  }

  public async recordAlertSent(prefId: string, dealId: string, channel: WatchlistChannel): Promise<void> {
    const dedupId = BuyerTargetingEngine.buildAlertDedupId(prefId, dealId);
    await this.d1Repo.executeWrite(
      'durable_events',
      `INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
       VALUES (?, 'BUYER_WATCHLIST_ALERT_SENT', 'org_owner_primary', ?, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json`,
      [dedupId, JSON.stringify({ prefId, dealId, channel, sentAt: new Date().toISOString() })]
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
