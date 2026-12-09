import { createHash } from 'crypto';
import {
  evaluateSocialDealEligibility,
  validateOutboxTransition,
  OutboxTransitionError,
  type SocialDealEligibilityResult,
  type OutboxLifecycleState
} from '@ai-marketing/shared';
import { D1RevenueRepository } from '../db/d1-revenue-repository.js';

export { evaluateSocialDealEligibility, OutboxTransitionError, type SocialDealEligibilityResult };

export type OutboxChannel = 'telegram' | 'facebook' | 'instagram' | 'brevo';
export type OutboxState = OutboxLifecycleState;

export type OutboxOperationType = 'channel_deal_card' | 'direct_shopper_alert';

function resolveOutboxOperationType(
  operationType?: OutboxOperationType | null,
  payload?: OutboxPayload | null
): OutboxOperationType | null {
  return operationType ?? payload?.operationType ?? null;
}

function requiresDealPayloadCompliance(
  channel: OutboxChannel,
  operationType?: OutboxOperationType | null,
  payload?: OutboxPayload | null
): boolean {
  const opType = resolveOutboxOperationType(operationType, payload);
  if (channel === 'telegram' && opType === 'channel_deal_card') {
    return true;
  }
  if (
    (channel === 'telegram' || channel === 'facebook' || channel === 'instagram') &&
    payload &&
    Object.prototype.hasOwnProperty.call(payload, 'deal')
  ) {
    return true;
  }
  return false;
}

export interface OutboxPayload {
  operationType?: OutboxOperationType;
  subject?: string;
  text?: string;
  html?: string;
  title?: string;
  hookText?: string;
  siteUrl?: string;
  cardOptions?: { siteUrl?: string; hookText?: string };
  inlineKeyboard?: Array<Array<{ text: string; url?: string; callback_data?: string }>>;
  deal?: Record<string, any>;
}

export interface OutboxEntry {
  id: string;
  dealId: string;
  contentId: string;
  channel: OutboxChannel;
  clickId: string;
  operationType?: OutboxOperationType | null;
  recipient?: string | null;
  payload?: OutboxPayload | null;
  state: OutboxState;
  deliveryId?: string | null;
  lastError?: string | null;
  nextRetryAt?: string | null;
  reservedAt?: string | null;
  updatedAt: string;
}

export class MultiChannelOutbox {
  private static instance: MultiChannelOutbox | null = null;
  private d1Repo = D1RevenueRepository.getInstance();
  private nowFn: () => number;

  constructor(options?: { nowFn?: () => number }) {
    this.nowFn = options?.nowFn ?? (() => Date.now());
  }

  public static getInstance(): MultiChannelOutbox {
    if (!MultiChannelOutbox.instance) {
      MultiChannelOutbox.instance = new MultiChannelOutbox();
    }
    return MultiChannelOutbox.instance;
  }

  public static resetInstance(): void {
    MultiChannelOutbox.instance = null;
  }

  public setClockForTesting(nowFn: (() => number) | null): void {
    this.nowFn = nowFn ?? (() => Date.now());
  }

  private nowIso(): string {
    return new Date(this.nowFn()).toISOString();
  }

  public static buildOutboxId(channel: OutboxChannel, dealId: string, contentId: string, utcDate: string = new Date().toISOString().split('T')[0]): string {
    const hash = createHash('sha256').update(`${utcDate}:${channel}:${dealId}:${contentId}`).digest('hex').slice(0, 24);
    return `outbox_${channel}_${hash}`;
  }

  public async enqueue(input: {
    dealId: string;
    contentId: string;
    channel: OutboxChannel;
    clickId: string;
    operationType?: OutboxOperationType | null;
    recipient?: string | null;
    payload?: OutboxPayload | null;
    utcDate?: string;
  }): Promise<OutboxEntry> {
    const id = MultiChannelOutbox.buildOutboxId(input.channel, input.dealId, input.contentId, input.utcDate);
    const entry: OutboxEntry = {
      id,
      dealId: input.dealId,
      contentId: input.contentId,
      channel: input.channel,
      clickId: input.clickId,
      operationType: input.operationType ?? input.payload?.operationType ?? null,
      recipient: input.recipient ?? null,
      payload: input.payload ?? null,
      state: 'PENDING',
      deliveryId: null,
      lastError: null,
      reservedAt: null,
      updatedAt: this.nowIso()
    };
    const writeRes = await this.d1Repo.executeWrite(
      'durable_events',
      `INSERT OR IGNORE INTO durable_events (id, event_type, organization_id, payload_json, created_at)
       VALUES (?, 'MULTI_CHANNEL_OUTBOX_ITEM', 'org_owner_primary', ?, datetime('now'))`,
      [id, JSON.stringify(entry)]
    );
    if (writeRes.rowsAffected === 0) {
      const existingRow = await this.d1Repo.queryOne<{ payload_json?: string }>(
        'durable_events',
        `SELECT payload_json FROM durable_events WHERE id = ? LIMIT 1`,
        [id]
      );
      if (existingRow?.payload_json) {
        try {
          return JSON.parse(existingRow.payload_json) as OutboxEntry;
        } catch {}
      }
    }
    return entry;
  }

  /**
   * Atomically reserves an outbox item only if it is currently PENDING or FAILED_RETRYABLE.
   * Returns true if this caller won the reservation, false if already RESERVED, SENT, or DEAD_LETTER.
   */
  public async reserve(id: string): Promise<boolean> {
    const nowIso = this.nowIso();
    const res = await this.d1Repo.executeWrite(
      'durable_events',
      `UPDATE durable_events
       SET payload_json = json_set(payload_json, '$.state', 'RESERVED', '$.reservedAt', ?, '$.updatedAt', ?)
       WHERE id = ?
         AND event_type = 'MULTI_CHANNEL_OUTBOX_ITEM'
         AND json_extract(payload_json, '$.state') IN ('PENDING', 'FAILED_RETRYABLE')`,
      [nowIso, nowIso, id]
    );
    return res.rowsAffected > 0;
  }

  /**
   * Race-free stale RESERVED lease recovery using an atomic conditional UPDATE
   * matching BOTH state='RESERVED' AND stale reservedAt <= cutoffIso.
   */
  public async recoverStaleReserved(maxAgeMs: number = 10 * 60 * 1000): Promise<number> {
    const cutoffIso = new Date(this.nowFn() - Math.max(1000, maxAgeMs)).toISOString();
    const nowIso = this.nowIso();
    const res = await this.d1Repo.executeWrite(
      'durable_events',
      `UPDATE durable_events
       SET payload_json = json_set(
         payload_json,
         '$.state', 'FAILED_RETRYABLE',
         '$.lastError', 'STALE_RESERVATION_RECOVERED',
         '$.updatedAt', ?
       )
       WHERE event_type = 'MULTI_CHANNEL_OUTBOX_ITEM'
         AND json_extract(payload_json, '$.state') = 'RESERVED'
         AND COALESCE(
           json_extract(payload_json, '$.reservedAt'),
           json_extract(payload_json, '$.updatedAt'),
           created_at
         ) <= ?`,
      [nowIso, cutoffIso]
    );
    return res.rowsAffected;
  }

  public async transition(id: string, state: OutboxState, extra?: { deliveryId?: string; lastError?: string; nextRetryAt?: string | null }): Promise<void> {
    const row = await this.d1Repo.queryOne<{ payload_json?: string }>(
      'durable_events',
      `SELECT payload_json FROM durable_events WHERE id = ? LIMIT 1`,
      [id]
    );
    let current: Record<string, any> = { id };
    if (row?.payload_json) {
      try {
        current = JSON.parse(row.payload_json);
      } catch {}
    }
    const currentState = typeof current.state === 'string' ? (current.state as OutboxState) : null;
    const opType = resolveOutboxOperationType(current.operationType ?? null, current.payload ?? null);
    const validated = validateOutboxTransition({
      fromState: currentState,
      toState: state,
      operationType: opType,
      deliveryId: extra?.deliveryId ?? current.deliveryId ?? null,
      lastError: extra?.lastError,
      nextRetryAt: extra?.nextRetryAt
    });
    const next: Record<string, any> = {
      ...current,
      ...validated,
      updatedAt: this.nowIso()
    };
    await this.d1Repo.executeWrite(
      'durable_events',
      `UPDATE durable_events SET payload_json = ? WHERE id = ?`,
      [JSON.stringify(next), id]
    );
  }

  /**
   * Executes channel dispatches in full isolation so a failure on one channel
   * never blocks or aborts any sibling channel.
   */
  public async dispatchIsolated(
    items: Array<{
      dealId: string;
      contentId: string;
      channel: OutboxChannel;
      clickId: string;
      operationType?: OutboxOperationType | null;
      recipient?: string | null;
      payload?: OutboxPayload | null;
      utcDate?: string;
      send: () => Promise<{ ok: boolean; deliveryId?: string; error?: string }>;
    }>
  ): Promise<Array<{ channel: OutboxChannel; outboxId: string; state: OutboxState; deliveryId?: string; error?: string }>> {
    const results: Array<{ channel: OutboxChannel; outboxId: string; state: OutboxState; deliveryId?: string; error?: string }> = [];
    for (const item of items) {
      const entry = await this.enqueue({
        dealId: item.dealId,
        contentId: item.contentId,
        channel: item.channel,
        clickId: item.clickId,
        operationType: item.operationType,
        recipient: item.recipient,
        payload: item.payload,
        utcDate: item.utcDate
      });
      if (entry.state === 'SENT') {
        results.push({
          channel: item.channel,
          outboxId: entry.id,
          state: 'SENT',
          deliveryId: entry.deliveryId ?? undefined
        });
        continue;
      }
      if (entry.state === 'DEAD_LETTER') {
        results.push({
          channel: item.channel,
          outboxId: entry.id,
          state: 'DEAD_LETTER',
          error: entry.lastError || 'POLICY_BLOCKED:DEAD_LETTER'
        });
        continue;
      }
      const reserved = await this.reserve(entry.id);
      if (!reserved) {
        results.push({
          channel: item.channel,
          outboxId: entry.id,
          state: entry.state,
          deliveryId: entry.deliveryId ?? undefined,
          error: 'ALREADY_RESERVED_OR_SENT'
        });
        continue;
      }

      if (requiresDealPayloadCompliance(item.channel, item.operationType ?? entry.operationType, item.payload ?? entry.payload)) {
        const compliance = evaluateSocialDealEligibility((item.payload ?? entry.payload)?.deal);
        if (!compliance.allowed) {
          const reason = compliance.reason || 'POLICY_BLOCKED:MISSING_DEAL_PAYLOAD';
          await this.transition(entry.id, 'DEAD_LETTER', { lastError: reason, nextRetryAt: null });
          results.push({ channel: item.channel, outboxId: entry.id, state: 'DEAD_LETTER', error: reason });
          continue;
        }
      }

      try {
        const res = await item.send();
        const opType = resolveOutboxOperationType(item.operationType ?? entry.operationType, item.payload ?? entry.payload);
        const verifiedDeliveryId = typeof res.deliveryId === 'string' ? res.deliveryId.trim() : '';
        if (res.ok && opType === 'channel_deal_card' && !verifiedDeliveryId) {
          await this.transition(entry.id, 'FAILED_RETRYABLE', { lastError: 'UNVERIFIED_DELIVERY_MISSING_ID' });
          results.push({ channel: item.channel, outboxId: entry.id, state: 'FAILED_RETRYABLE', error: 'UNVERIFIED_DELIVERY_MISSING_ID' });
        } else if (res.ok) {
          await this.transition(entry.id, 'SENT', { deliveryId: verifiedDeliveryId || undefined, lastError: undefined });
          results.push({ channel: item.channel, outboxId: entry.id, state: 'SENT', deliveryId: verifiedDeliveryId || undefined });
        } else {
          await this.transition(entry.id, 'FAILED_RETRYABLE', { lastError: res.error || 'SEND_FAILED' });
          results.push({ channel: item.channel, outboxId: entry.id, state: 'FAILED_RETRYABLE', error: res.error });
        }
      } catch (err: any) {
        const msg = String(err?.message || 'OUTBOX_CHANNEL_EXCEPTION');
        await this.transition(entry.id, 'FAILED_RETRYABLE', { lastError: msg });
        results.push({ channel: item.channel, outboxId: entry.id, state: 'FAILED_RETRYABLE', error: msg });
      }
    }
    return results;
  }

  /**
   * Bounded retry worker for FAILED_RETRYABLE outbox entries.
   */
  public async processRetryableOutbox(
    senders: Partial<Record<OutboxChannel, (entry: OutboxEntry) => Promise<{ ok: boolean; deliveryId?: string; error?: string }>>>,
    limit: number = 10
  ): Promise<{ attempted: number; sent: number; failed: number; recoveredStale: number }> {
    const recoveredStale = await this.recoverStaleReserved();
    const supportedChannels = Object.keys(senders).filter((ch) => typeof (senders as any)[ch] === 'function') as OutboxChannel[];
    if (supportedChannels.length === 0) {
      return { attempted: 0, sent: 0, failed: 0, recoveredStale };
    }
    const placeholders = supportedChannels.map(() => '?').join(', ');
    const nowIso = this.nowIso();
    const rows = await this.d1Repo.query<{ id: string; payload_json?: string }>(
      'durable_events',
      `SELECT id, payload_json
       FROM durable_events
       WHERE event_type = 'MULTI_CHANNEL_OUTBOX_ITEM'
         AND json_extract(payload_json, '$.state') = 'FAILED_RETRYABLE'
         AND json_extract(payload_json, '$.channel') IN (${placeholders})
         AND (json_extract(payload_json, '$.nextRetryAt') IS NULL OR json_extract(payload_json, '$.nextRetryAt') <= ?)
       ORDER BY created_at ASC
       LIMIT ?`,
      [...supportedChannels, nowIso, Math.max(1, limit)]
    );

    let attempted = 0;
    let sent = 0;
    let failed = 0;
    for (const row of rows) {
      if (!row?.payload_json) continue;
      let entry: OutboxEntry;
      try {
        entry = JSON.parse(row.payload_json) as OutboxEntry;
      } catch {
        continue;
      }
      const sender = senders[entry.channel];
      if (!sender) continue;
      const reserved = await this.reserve(entry.id);
      if (!reserved) continue;

      attempted += 1;

      if (requiresDealPayloadCompliance(entry.channel, entry.operationType, entry.payload)) {
        const compliance = evaluateSocialDealEligibility(entry.payload?.deal);
        if (!compliance.allowed) {
          const reason = compliance.reason || 'POLICY_BLOCKED:MISSING_DEAL_PAYLOAD';
          await this.transition(entry.id, 'DEAD_LETTER', { lastError: reason, nextRetryAt: null });
          failed += 1;
          continue;
        }
      }

      try {
        const res = await sender(entry);
        const opType = resolveOutboxOperationType(entry.operationType, entry.payload);
        const verifiedDeliveryId = typeof res.deliveryId === 'string' ? res.deliveryId.trim() : '';
        if (res.ok && opType === 'channel_deal_card' && !verifiedDeliveryId) {
          await this.transition(entry.id, 'FAILED_RETRYABLE', { lastError: 'UNVERIFIED_DELIVERY_MISSING_ID' });
          failed += 1;
        } else if (res.ok) {
          await this.transition(entry.id, 'SENT', { deliveryId: verifiedDeliveryId || undefined, lastError: undefined });
          sent += 1;
        } else {
          await this.transition(entry.id, 'FAILED_RETRYABLE', { lastError: res.error || 'RETRY_SEND_FAILED' });
          failed += 1;
        }
      } catch (err: any) {
        await this.transition(entry.id, 'FAILED_RETRYABLE', { lastError: String(err?.message || 'RETRY_EXCEPTION') });
        failed += 1;
      }
    }
    return { attempted, sent, failed, recoveredStale };
  }
}
