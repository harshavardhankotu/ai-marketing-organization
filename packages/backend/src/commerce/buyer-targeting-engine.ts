import { createHash, createHmac, timingSafeEqual } from 'crypto';
import { D1RevenueRepository } from '../db/d1-revenue-repository.js';

export type WatchlistChannel = 'telegram' | 'email';
export type WatchlistStatus = 'PENDING_CONFIRMATION' | 'ACTIVE' | 'UNSUBSCRIBED';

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
  unsubscribedAt: string | null;
}

export interface WatchlistTokenPayload {
  action: 'confirm' | 'unsubscribe';
  channel: WatchlistChannel;
  contact: string;
  exp: number;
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
          priceVsHistoryLabel = history.length >= 7
            ? `Below 90d high (₹${maxHist}) since ${firstDate}`
            : `Below observed high (${history.length} checks)`;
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
  }): Promise<BuyerWatchlistPreference> {
    const cleanContact = String(input.contact || '').trim();
    if (!cleanContact) {
      throw new Error('Contact (chatId or email) is required for watchlist subscription.');
    }
    const id = BuyerTargetingEngine.buildPreferenceId(input.channel, cleanContact);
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
      consentAt: nowIso,
      confirmedAt: isDirectActive ? nowIso : null,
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

  public async subscribeWithTokens(input: {
    channel: WatchlistChannel;
    contact: string;
    category?: string;
    concern?: string;
    maxBudgetINR?: number;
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
      unsubscribedAt: null
    };
    await this.d1Repo.executeWrite(
      'durable_events',
      `UPDATE durable_events SET payload_json = ? WHERE id = ?`,
      [JSON.stringify(updated), id]
    );
    return { confirmed: true, pref: updated };
  }

  public async unsubscribe(channel: WatchlistChannel, contact: string): Promise<{ unsubscribed: boolean; id: string }> {
    const id = BuyerTargetingEngine.buildPreferenceId(channel, contact);
    const existing = await this.getPreferenceById(id);
    const nowIso = new Date().toISOString();
    const updated: BuyerWatchlistPreference = existing
      ? { ...existing, status: 'UNSUBSCRIBED', unsubscribedAt: nowIso }
      : { id, channel, contact: String(contact || '').trim(), status: 'UNSUBSCRIBED', consentAt: nowIso, confirmedAt: null, unsubscribedAt: nowIso };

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
