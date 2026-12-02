import { createHash } from 'crypto';
import { D1RevenueRepository } from '../db/d1-revenue-repository.js';

export type OutboxChannel = 'telegram' | 'facebook' | 'instagram' | 'brevo';
export type OutboxState = 'PENDING' | 'RESERVED' | 'SENT' | 'FAILED_RETRYABLE';

export interface OutboxEntry {
  id: string;
  dealId: string;
  contentId: string;
  channel: OutboxChannel;
  clickId: string;
  state: OutboxState;
  deliveryId?: string | null;
  lastError?: string | null;
  updatedAt: string;
}

export class MultiChannelOutbox {
  private static instance: MultiChannelOutbox | null = null;
  private d1Repo = D1RevenueRepository.getInstance();

  public static getInstance(): MultiChannelOutbox {
    if (!MultiChannelOutbox.instance) {
      MultiChannelOutbox.instance = new MultiChannelOutbox();
    }
    return MultiChannelOutbox.instance;
  }

  public static resetInstance(): void {
    MultiChannelOutbox.instance = null;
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
    utcDate?: string;
  }): Promise<OutboxEntry> {
    const id = MultiChannelOutbox.buildOutboxId(input.channel, input.dealId, input.contentId, input.utcDate);
    const entry: OutboxEntry = {
      id,
      dealId: input.dealId,
      contentId: input.contentId,
      channel: input.channel,
      clickId: input.clickId,
      state: 'PENDING',
      deliveryId: null,
      lastError: null,
      updatedAt: new Date().toISOString()
    };
    await this.d1Repo.executeWrite(
      'durable_events',
      `INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
       VALUES (?, 'MULTI_CHANNEL_OUTBOX_ITEM', 'org_owner_primary', ?, datetime('now'))
       ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json`,
      [id, JSON.stringify(entry)]
    );
    return entry;
  }

  public async transition(id: string, state: OutboxState, extra?: { deliveryId?: string; lastError?: string }): Promise<void> {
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
    const next: Record<string, any> = {
      ...current,
      state,
      ...(extra?.deliveryId !== undefined ? { deliveryId: extra.deliveryId } : {}),
      ...(extra?.lastError !== undefined ? { lastError: extra.lastError } : {}),
      updatedAt: new Date().toISOString()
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
      send: () => Promise<{ ok: boolean; deliveryId?: string; error?: string }>;
    }>
  ): Promise<Array<{ channel: OutboxChannel; outboxId: string; state: OutboxState; deliveryId?: string; error?: string }>> {
    const results: Array<{ channel: OutboxChannel; outboxId: string; state: OutboxState; deliveryId?: string; error?: string }> = [];
    for (const item of items) {
      const entry = await this.enqueue({
        dealId: item.dealId,
        contentId: item.contentId,
        channel: item.channel,
        clickId: item.clickId
      });
      await this.transition(entry.id, 'RESERVED');
      try {
        const res = await item.send();
        if (res.ok) {
          await this.transition(entry.id, 'SENT', { deliveryId: res.deliveryId });
          results.push({ channel: item.channel, outboxId: entry.id, state: 'SENT', deliveryId: res.deliveryId });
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
}
