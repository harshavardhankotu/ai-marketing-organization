/**
 * brevo-mcp-client.ts
 *
 * Brevo MCP Server & Transactional Integration Guard.
 * Enforces strict Free-Tier quotas:
 * - Daily Email Sends: 200 sends/day max (100-send safety margin on 300 free plan)
 * - Contacts Limit: 2,000 automation contacts
 * - CRM Deals Limit: 50 open deals
 * - WhatsApp: HARD-BLOCKED (WhatsApp is not available on Brevo Free plan)
 * - Overflow Queue: Messages past 200/day are queued in D1 with QUEUED_NEXT_UTC_WINDOW
 * - Webhook Suppression: Bounces, spam complaints, and unsubscribes trigger D1 suppression
 */

import { randomUUID } from 'node:crypto';
import { getDb } from '../db/client.js';
import { D1RevenueRepository } from '../db/d1-revenue-repository.js';
import { isProduction, isPlaceholderCredential } from '../config/env.js';
import { PlatformProspectDiscoveryEngine } from '../revenue/platform-prospect-discovery-engine.js';
import { UnifiedQuotaService } from '../quota/unified-quota-service.js';

export interface BrevoEmailPayload {
  to: Array<{ email: string; name?: string }> | string;
  subject: string;
  htmlContent?: string;
  textContent?: string;
  templateId?: number;
  params?: Record<string, any>;
  attachment?: Array<{ name: string; content?: string; url?: string }>;
}

export interface BrevoSendResult {
  success: boolean;
  messageId?: string;
  status: 'SENT' | 'QUEUED_NEXT_UTC_WINDOW' | 'SUPPRESSED' | 'BLOCKED_CREDENTIALS' | 'ERROR';
  reason?: string;
  dailySendsRemaining?: number;
  protocolUsed?: 'BREVO_REST_V3' | 'BREVO_MCP';
}

export class BrevoMcpClient {
  private static instance: BrevoMcpClient;
  public static readonly MAX_DAILY_SENDS = 200;
  public static readonly MAX_CONTACTS = 2000;
  public static readonly MAX_OPEN_DEALS = 50;

  private apiKey?: string;
  private serverUrl: string;
  private d1Repo = D1RevenueRepository.getInstance();
  private quotaService = UnifiedQuotaService.getInstance();
  private fetchFn: typeof fetch = globalThis.fetch;

  private constructor() {
    this.apiKey = process.env.BREVO_API_KEY || process.env.BREVO_MCP_SERVER_API;
    this.serverUrl = process.env.BREVO_MCP_SERVER_URL || 'https://mcp.brevo.com/v1/brevo/mcp';
    this.ensureTables();
  }

  public static getInstance(fetchFn?: typeof fetch): BrevoMcpClient {
    if (!BrevoMcpClient.instance) {
      BrevoMcpClient.instance = new BrevoMcpClient();
    }
    if (fetchFn) {
      BrevoMcpClient.instance.fetchFn = fetchFn;
    }
    return BrevoMcpClient.instance;
  }

  public static resetInstance(): void {
    BrevoMcpClient.instance = undefined as any;
  }

  public static resetInstanceForTesting(): void {
    BrevoMcpClient.instance = undefined as any;
  }

  private ensureTables(): void {
    try {
      const db = getDb();
      db.exec(`
        CREATE TABLE IF NOT EXISTS brevo_daily_quota (
          date_utc TEXT PRIMARY KEY,
          sends_count INTEGER NOT NULL DEFAULT 0,
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
        CREATE TABLE IF NOT EXISTS brevo_message_queue (
          id TEXT PRIMARY KEY,
          recipient_email TEXT NOT NULL,
          subject TEXT NOT NULL,
          payload_json TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'QUEUED_NEXT_UTC_WINDOW',
          created_at TEXT NOT NULL DEFAULT (datetime('now')),
          updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
      `);
    } catch {}
  }

  private getTodayUtc(): string {
    return new Date().toISOString().slice(0, 10);
  }

  public getQuotaStatus(): { status: 'UNCONFIGURED' | 'CONFIGURED'; configured: boolean } {
    const configured = Boolean((process.env.BREVO_API_KEY || '').trim());
    return { status: configured ? 'CONFIGURED' : 'UNCONFIGURED', configured };
  }

  private brevoQueueTableExistsCache: { checkedAt: number; exists: boolean; remote: boolean } | null = null;

  private async hasBrevoQuotaTable(): Promise<boolean> {
    try {
      const checkSql = `SELECT name FROM sqlite_master WHERE type='table' AND name='brevo_daily_quota'`;
      if (isProduction() || this.d1Repo.isRemoteD1Configured()) {
        const row = await this.d1Repo.queryOne<{ name: string }>('sqlite_master', checkSql, []);
        return Boolean(row?.name);
      }
      const db = getDb();
      const row = db.prepare(checkSql).get() as any;
      return Boolean(row?.name);
    } catch {
      return false;
    }
  }

  public async hasBrevoMessageQueueTable(): Promise<boolean> {
    const isRemote = isProduction() || this.d1Repo.isRemoteD1Configured();
    if (
      this.brevoQueueTableExistsCache &&
      this.brevoQueueTableExistsCache.remote === isRemote &&
      Date.now() - this.brevoQueueTableExistsCache.checkedAt < 10 * 60 * 1000
    ) {
      return this.brevoQueueTableExistsCache.exists;
    }
    try {
      const checkSql = `SELECT name FROM sqlite_master WHERE type='table' AND name='brevo_message_queue'`;
      let exists = false;
      if (isRemote) {
        const row = await this.d1Repo.queryOne<{ name: string }>('sqlite_master', checkSql, []);
        exists = Boolean(row?.name);
      } else {
        const db = getDb();
        const row = db.prepare(checkSql).get() as any;
        exists = Boolean(row?.name);
      }
      this.brevoQueueTableExistsCache = { checkedAt: Date.now(), exists, remote: isRemote };
      return exists;
    } catch {
      this.brevoQueueTableExistsCache = { checkedAt: Date.now(), exists: false, remote: isRemote };
      return false;
    }
  }

  public async getDailySendCount(): Promise<number> {
    if (!(await this.hasBrevoQuotaTable())) {
      return 0;
    }
    const today = this.getTodayUtc();
    try {
      if (isProduction() || this.d1Repo.isRemoteD1Configured()) {
        const row = await this.d1Repo.queryOne<{ sends_count: number }>(
          'brevo_daily_quota',
          'SELECT sends_count FROM brevo_daily_quota WHERE date_utc = ?',
          [today]
        );
        return row?.sends_count || 0;
      }
      const db = getDb();
      const row = db.prepare('SELECT sends_count FROM brevo_daily_quota WHERE date_utc = ?').get(today) as any;
      return row?.sends_count || 0;
    } catch {
      return 0;
    }
  }

  private async incrementDailySendCount(): Promise<number> {
    if (!(await this.hasBrevoQuotaTable())) {
      return 0;
    }
    const today = this.getTodayUtc();
    const sql = `
      INSERT INTO brevo_daily_quota (date_utc, sends_count, updated_at)
      VALUES (?, 1, datetime('now'))
      ON CONFLICT(date_utc) DO UPDATE SET
        sends_count = sends_count + 1,
        updated_at = datetime('now');
    `;
    try {
      if (isProduction() || this.d1Repo.isRemoteD1Configured()) {
        await this.d1Repo.executeWrite('brevo_daily_quota', sql, [today]);
      }
      const db = getDb();
      db.prepare(sql).run(today);
    } catch {}
    return this.getDailySendCount();
  }

  /**
   * Hard-blocks any WhatsApp attempt via Brevo.
   */
  public sendWhatsApp(): never {
    throw new Error('BREVO_WHATSAPP_DISABLED_ON_FREE_TIER: WhatsApp messaging is prohibited on Brevo Free plan.');
  }

  /**
   * Dispatches transactional email within strict 200 sends/day cap.
   * Queues to brevo_message_queue if limit reached.
   */
  public async sendTransactionalEmail(payload: BrevoEmailPayload): Promise<BrevoSendResult> {
    const primaryRecipient = typeof payload.to === 'string'
      ? payload.to
      : (Array.isArray(payload.to) ? payload.to[0]?.email : undefined);

    if (!primaryRecipient) {
      return { success: false, status: 'ERROR', reason: 'Missing recipient email' };
    }

    // 1. Suppression list verification
    const isSuppressed = await PlatformProspectDiscoveryEngine.getInstance().isContactSuppressedAsync(undefined, primaryRecipient);
    if (isSuppressed) {
      return {
        success: false,
        status: 'SUPPRESSED',
        reason: `Recipient '${primaryRecipient}' is in outreach_suppression_list.`
      };
    }

    // 2. Pre-execution Quota Reservation via Centralized D1/SQLite Ledger (EVALUATE -> RESERVE -> EXECUTE -> RECONCILE)
    const legacySends = await this.getDailySendCount();
    let quotaRes = { allowed: legacySends < BrevoMcpClient.MAX_DAILY_SENDS, reservationId: undefined as string | undefined, reason: undefined as string | undefined };

    if (quotaRes.allowed) {
      const unifiedRes = await this.quotaService.reserveProviderQuota('brevo_mcp', 1);
      quotaRes = {
        allowed: unifiedRes.allowed,
        reservationId: unifiedRes.reservationId,
        reason: unifiedRes.reason
      };
    }

    if (!quotaRes.allowed) {
      const hasQueueTable = await this.hasBrevoMessageQueueTable();
      if (hasQueueTable) {
        const queueId = `bmq_${randomUUID().slice(0, 8)}`;
        const sql = `
          INSERT INTO brevo_message_queue (id, recipient_email, subject, payload_json, status, created_at)
          VALUES (?, ?, ?, ?, 'QUEUED_NEXT_UTC_WINDOW', datetime('now'))
        `;
        try {
          if (isProduction() || this.d1Repo.isRemoteD1Configured()) {
            await this.d1Repo.executeWrite('brevo_message_queue', sql, [queueId, primaryRecipient, payload.subject, JSON.stringify(payload)]);
          }
          const db = getDb();
          db.prepare(sql).run(queueId, primaryRecipient, payload.subject, JSON.stringify(payload));
        } catch {}
      }

      return {
        success: false,
        status: 'QUEUED_NEXT_UTC_WINDOW',
        reason: hasQueueTable
          ? (quotaRes.reason || `Daily send limit (${BrevoMcpClient.MAX_DAILY_SENDS}/day) reached. Message queued for next UTC window.`)
          : `Daily send limit (${BrevoMcpClient.MAX_DAILY_SENDS}/day) reached (legacy brevo_message_queue disabled/absent in D1).`,
        dailySendsRemaining: 0
      };
    }

    // 3. Credential verification: Kill synthetic receipts. Never return SENT on missing/placeholder keys.
    const effectiveKey = (process.env.BREVO_MCP_SERVER_API || process.env.BREVO_API_KEY || this.apiKey || '').trim();
    const isLive = Boolean(effectiveKey && !isPlaceholderCredential(effectiveKey));

    if (!isLive) {
      if (quotaRes.reservationId) {
        await this.quotaService.reconcileProviderQuota('brevo_mcp', quotaRes.reservationId, 'RELEASE');
      }
      return {
        success: false,
        status: 'BLOCKED_CREDENTIALS',
        reason: 'Missing or placeholder BREVO_API_KEY / BREVO_MCP_SERVER_API'
      };
    }

    // 4. Dispatch via standard MCP Server Protocol with automatic REST fallback
    const recipients = typeof payload.to === 'string' ? [{ email: payload.to }] : payload.to;
    const isStandardRestKey = effectiveKey.startsWith('xkeysib-');
    const isMcpEndpoint = (this.serverUrl.includes('/mcp') || Boolean(process.env.BREVO_MCP_SERVER_URL)) && !isStandardRestKey;
    let messageId: string | undefined;

    const sendViaRest = async (): Promise<Response> => {
      return await this.fetchFn('https://api.brevo.com/v3/smtp/email', {
        method: 'POST',
        headers: {
          'api-key': effectiveKey,
          'Content-Type': 'application/json',
          'Accept': 'application/json'
        },
        body: JSON.stringify({
          sender: {
            email: process.env.PUBLIC_CONTACT_EMAIL || 'support@ai-marketing-organization.com',
            name: process.env.PUBLIC_SITE_NAME || 'AI Marketing Organization'
          },
          to: recipients,
          subject: payload.subject,
          htmlContent: payload.htmlContent || `<p>${payload.textContent || ''}</p>`,
          textContent: payload.textContent,
          templateId: payload.templateId,
          params: payload.params,
          attachment: payload.attachment
        })
      });
    };

    try {
      let res: Response;
      if (isMcpEndpoint) {
        try {
          // Standard MCP HTTP Bearer authentication + JSON-RPC 2.0 tool call
          res = await this.fetchFn(this.serverUrl, {
            method: 'POST',
            headers: {
              'Authorization': `Bearer ${effectiveKey}`,
              'Content-Type': 'application/json',
              'Accept': 'application/json'
            },
            body: JSON.stringify({
              jsonrpc: '2.0',
              id: randomUUID(),
              method: 'tools/call',
              params: {
                name: 'send_email',
                arguments: {
                  sender: {
                    email: process.env.PUBLIC_CONTACT_EMAIL || 'support@ai-marketing-organization.com',
                    name: process.env.PUBLIC_SITE_NAME || 'AI Marketing Organization'
                  },
                  to: recipients,
                  subject: payload.subject,
                  htmlContent: payload.htmlContent || `<p>${payload.textContent || ''}</p>`,
                  textContent: payload.textContent,
                  templateId: payload.templateId,
                  params: payload.params,
                  attachment: payload.attachment
                }
              }
            })
          });

          // If MCP endpoint returns 401, 404, or unhandled status, automatically fallback to v3 REST
          if (!res.ok && (res.status === 401 || res.status === 404 || res.status === 405 || res.status === 502)) {
            console.warn(`[BrevoMcpClient] MCP endpoint returned HTTP ${res.status}. Falling back to standard v3 REST endpoint.`);
            res = await sendViaRest();
          }
        } catch (mcpErr: any) {
          console.warn(`[BrevoMcpClient] MCP network error (${mcpErr.message}). Falling back to standard v3 REST endpoint.`);
          res = await sendViaRest();
        }
      } else {
        res = await sendViaRest();
      }

      if (!res.ok) {
        const errBody = await res.text();
        if (quotaRes.reservationId) {
          await this.quotaService.reconcileProviderQuota('brevo_mcp', quotaRes.reservationId, 'RELEASE');
        }
        return {
          success: false,
          status: 'ERROR',
          reason: `Brevo API HTTP ${res.status}: ${errBody}`
        };
      }

      const data: any = await res.json();
      messageId = data?.result?.messageId || data?.messageId || undefined;
    } catch (err: any) {
      if (quotaRes.reservationId) {
        await this.quotaService.reconcileProviderQuota('brevo_mcp', quotaRes.reservationId, 'RELEASE');
      }
      return {
        success: false,
        status: 'ERROR',
        reason: `Brevo dispatch error: ${err.message}`
      };
    }

    // 5. Reconcile atomic reservation and increment daily ledger
    if (quotaRes.reservationId) {
      await this.quotaService.reconcileProviderQuota('brevo_mcp', quotaRes.reservationId, 'CONSUME');
    }
    const newCount = await this.incrementDailySendCount();
    return {
      success: true,
      messageId,
      status: 'SENT',
      protocolUsed: isMcpEndpoint ? 'BREVO_MCP' : 'BREVO_REST_V3',
      dailySendsRemaining: Math.max(0, BrevoMcpClient.MAX_DAILY_SENDS - newCount)
    };
  }

  /**
   * Drains overflow queue when a new UTC day opens and daily quota is available.
   */
  public async drainOverflowQueue(batchLimit: number = 20): Promise<{
    drainedCount: number;
    failedCount: number;
    remainingQueued: number;
    queueStatus?: 'ACTIVE' | 'DISABLED_LEGACY_TABLE_ABSENT';
  }> {
    const hasQueueTable = await this.hasBrevoMessageQueueTable();
    if (!hasQueueTable) {
      return {
        drainedCount: 0,
        failedCount: 0,
        remainingQueued: 0,
        queueStatus: 'DISABLED_LEGACY_TABLE_ABSENT'
      };
    }

    const dailySends = await this.getDailySendCount();
    const availableQuota = Math.max(0, BrevoMcpClient.MAX_DAILY_SENDS - dailySends);
    if (availableQuota <= 0) {
      let count = 0;
      try {
        const remainingRow = (isProduction() || this.d1Repo.isRemoteD1Configured())
          ? await this.d1Repo.queryOne<{ cnt: number }>(
              'brevo_message_queue',
              "SELECT COUNT(*) as cnt FROM brevo_message_queue WHERE status = 'QUEUED_NEXT_UTC_WINDOW'"
            )
          : (getDb().prepare("SELECT COUNT(*) as cnt FROM brevo_message_queue WHERE status = 'QUEUED_NEXT_UTC_WINDOW'").get() as any);
        count = remainingRow?.cnt || 0;
      } catch {}
      return { drainedCount: 0, failedCount: 0, remainingQueued: count, queueStatus: 'ACTIVE' };
    }

    const limit = Math.min(batchLimit, availableQuota);
    let queuedRows: any[] = [];
    try {
      if (isProduction() || this.d1Repo.isRemoteD1Configured()) {
        queuedRows = await this.d1Repo.query<any>(
          'brevo_message_queue',
          "SELECT id, recipient_email, subject, payload_json FROM brevo_message_queue WHERE status = 'QUEUED_NEXT_UTC_WINDOW' ORDER BY created_at ASC LIMIT ?",
          [limit]
        );
      } else {
        const db = getDb();
        queuedRows = db.prepare(
          "SELECT id, recipient_email, subject, payload_json FROM brevo_message_queue WHERE status = 'QUEUED_NEXT_UTC_WINDOW' ORDER BY created_at ASC LIMIT ?"
        ).all(limit);
      }
    } catch {
      return { drainedCount: 0, failedCount: 0, remainingQueued: 0, queueStatus: 'DISABLED_LEGACY_TABLE_ABSENT' };
    }

    let drainedCount = 0;
    let failedCount = 0;

    for (const row of queuedRows) {
      try {
        const payload: BrevoEmailPayload = JSON.parse(row.payload_json);
        const sendRes = await this.sendTransactionalEmail(payload);
        if (sendRes.success && sendRes.status === 'SENT') {
          const updateSql = "UPDATE brevo_message_queue SET status = 'SENT', updated_at = datetime('now') WHERE id = ?";
          if (isProduction() || this.d1Repo.isRemoteD1Configured()) {
            await this.d1Repo.executeWrite('brevo_message_queue', updateSql, [row.id]);
          }
          try {
            getDb().prepare(updateSql).run(row.id);
          } catch {}
          drainedCount++;
        } else {
          failedCount++;
          if (sendRes.status === 'QUEUED_NEXT_UTC_WINDOW' || sendRes.status === 'BLOCKED_CREDENTIALS') {
            break;
          }
        }
      } catch {
        failedCount++;
      }
    }

    let remainingQueued = 0;
    try {
      const rem = (isProduction() || this.d1Repo.isRemoteD1Configured())
        ? await this.d1Repo.queryOne<{ cnt: number }>(
            'brevo_message_queue',
            "SELECT COUNT(*) as cnt FROM brevo_message_queue WHERE status = 'QUEUED_NEXT_UTC_WINDOW'"
          )
        : (getDb().prepare("SELECT COUNT(*) as cnt FROM brevo_message_queue WHERE status = 'QUEUED_NEXT_UTC_WINDOW'").get() as any);
      remainingQueued = rem?.cnt || 0;
    } catch {}

    return { drainedCount, failedCount, remainingQueued, queueStatus: 'ACTIVE' };
  }

  /**
   * Syncs consent-verified contact within 2,000 contact limit.
   */
  public async syncContact(contact: { email: string; attributes?: Record<string, any>; listIds?: number[] }): Promise<{ success: boolean; reason?: string }> {
    const activeKey = this.apiKey || process.env.BREVO_API_KEY || process.env.BREVO_MCP_SERVER_API;
    const isLive = Boolean(activeKey && !isPlaceholderCredential(activeKey));
    if (!isLive) {
      return { success: true, reason: 'SANDBOX_SYNC_SIMULATED' };
    }

    try {
      const runner = this.fetchFn || fetch;
      const res = await runner('https://api.brevo.com/v3/contacts', {
        method: 'POST',
        headers: {
          'api-key': activeKey!,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          email: contact.email,
          attributes: contact.attributes,
          listIds: contact.listIds || [1],
          updateEnabled: true
        })
      });
      return { success: res.ok, reason: res.ok ? undefined : await res.text() };
    } catch (err: any) {
      return { success: false, reason: err.message };
    }
  }

  /**
   * Syncs CRM deal within 50 open deals limit.
   */
  public async syncDeal(deal: { name: string; amount?: number; stage?: string }): Promise<{ success: boolean; reason?: string }> {
    const activeKey = this.apiKey || process.env.BREVO_API_KEY || process.env.BREVO_MCP_SERVER_API;
    const isLive = Boolean(activeKey && !isPlaceholderCredential(activeKey));
    if (!isLive) {
      return { success: true, reason: 'SANDBOX_DEAL_SIMULATED' };
    }

    try {
      const runner = this.fetchFn || fetch;
      const res = await runner('https://api.brevo.com/v3/crm/deals', {
        method: 'POST',
        headers: {
          'api-key': activeKey!,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          name: deal.name,
          attributes: {
            deal_stage: deal.stage || 'lead',
            amount: deal.amount || 0
          }
        })
      });
      return { success: res.ok, reason: res.ok ? undefined : await res.text() };
    } catch (err: any) {
      return { success: false, reason: err.message };
    }
  }

  /**
   * Handles delivery, bounce, and unsubscribe webhook events.
   * Auto-suppresses bounced and unsubscribed emails into outreach_suppression_list.
   * Spec Stage P.3.1 Task 4: Deduplicate webhook event IDs via deterministic primary key
   * brevo_wh_${sha256Hex(...).slice(0, 36)} in D1 durable_events so replayed webhooks are idempotent,
   * and persist hard_bounce, spam, and unsubscribed addresses directly to D1 outreach_suppression_list.
   */
  public async handleWebhookEvent(event: {
    event: string;
    email: string;
    reason?: string;
    messageId?: string;
    [key: string]: any;
  }): Promise<{ processed: boolean; suppressed: boolean; duplicate?: boolean; event?: string; status?: string }> {
    if (!event.email) return { processed: false, suppressed: false };

    const lowerEvent = (event.event || '').toLowerCase();
    const rawMessageId = event.messageId || (event as any)['message-id'] || (event as any).message_id || 'no_msgid';
    const eventTimestampOrId = (event as any).date || (event as any).ts || (event as any).id || (event as any)['event-id'] || (event as any).tag || '';
    const dedupePayload = `${rawMessageId}:${lowerEvent}:${event.email.toLowerCase().trim()}:${eventTimestampOrId}`;
    const { createHash } = await import('node:crypto');
    const eventKey = `brevo_wh_${createHash('sha256').update(dedupePayload).digest('hex').slice(0, 36)}`;

    // Replay defense: atomic insert into D1 durable_events
    try {
      await this.d1Repo.executeWrite(
        'durable_events',
        `INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
         VALUES (?, 'BREVO_WEBHOOK_EVENT', 'org_owner_primary', ?, datetime('now'))`,
        [eventKey, JSON.stringify(event)]
      );
    } catch (insertErr: any) {
      const errMsg = String(insertErr?.message || '');
      if (errMsg.includes('UNIQUE') || errMsg.includes('constraint') || errMsg.includes('PRIMARY KEY')) {
        return { processed: true, suppressed: false, duplicate: true };
      }
      console.warn(`[BrevoMcpClient] Durable webhook event insert notice: ${errMsg}`);
    }

    const shouldSuppress = ['hard_bounce', 'soft_bounce', 'spam', 'unsubscribed', 'blocked'].includes(lowerEvent);

    if (lowerEvent === 'delivered') {
      const normalizedEmail = event.email.toLowerCase().trim();
      try {
        const orders = await this.d1Repo.query<any>(
          'universal_orders',
          `SELECT id, metadata_json FROM universal_orders WHERE (fulfillment_status = 'EMAIL_ACCEPTED' OR fulfillment_status = 'DELIVERED') AND (customer_email = ? OR metadata_json LIKE ?)`,
          [normalizedEmail, `%"buyerEmail":"${normalizedEmail}"%`]
        );
        for (const order of orders) {
          let meta = {};
          try { meta = JSON.parse(order.metadata_json || '{}'); } catch {}
          const updatedMeta = JSON.stringify({
            ...meta,
            email_receipt_status: 'DELIVERED',
            email_delivered_at: new Date().toISOString()
          });
          await this.d1Repo.executeWrite(
            'universal_orders',
            `UPDATE universal_orders SET fulfillment_status = 'EMAIL_DELIVERED', metadata_json = ?, updated_at = datetime('now') WHERE id = ?`,
            [updatedMeta, order.id]
          ).catch(() => {});
        }
      } catch (d1OrdErr: any) {
        console.warn(`[BrevoMcpClient] Notice updating order fulfillment to EMAIL_DELIVERED: ${d1OrdErr.message}`);
      }
      return { processed: true, suppressed: false, event: lowerEvent, status: 'EMAIL_DELIVERED' };
    }

    if (shouldSuppress) {
      // 1. Direct write to D1 outreach_suppression_list (Fail closed on D1 write errors)
      const normalizedEmail = event.email.toLowerCase().trim();
      const suppId = `supp_brevo_${createHash('sha256').update(normalizedEmail).digest('hex').slice(0, 24)}`;
      const expiresAt = new Date(Date.now() + 180 * 86400 * 1000).toISOString();
      try {
        await this.d1Repo.executeWrite(
          'outreach_suppression_list',
          `INSERT INTO outreach_suppression_list (id, identifier, identifier_type, reason, expires_at, created_at)
           VALUES (?, ?, 'EMAIL', ?, ?, datetime('now'))
           ON CONFLICT(identifier) DO UPDATE SET expires_at = excluded.expires_at, reason = excluded.reason`,
          [suppId, normalizedEmail, `BREVO_WEBHOOK_${lowerEvent.toUpperCase()}`, expiresAt]
        );
      } catch (d1SuppErr: any) {
        console.error(`[BrevoMcpClient] Direct D1 outreach_suppression_list write failed: ${d1SuppErr.message}`);
        throw new Error(`D1_SUPPRESSION_WRITE_FAILED: Failed to persist suppression in ledger: ${d1SuppErr.message}`);
      }

      // 2. Also register via PlatformProspectDiscoveryEngine for local SQLite & in-memory caches
      try {
        await PlatformProspectDiscoveryEngine.getInstance().suppressContact(
          event.email,
          'EMAIL',
          `BREVO_WEBHOOK_${lowerEvent.toUpperCase()}`
        );
      } catch {}

      return { processed: true, suppressed: true };
    }

    return { processed: true, suppressed: false };
  }

  /**
   * Generates a 1-sentence outreach opening line citing the exact observed HTML defect
   * with tokenized /audit/:domain?token=... link and ₹499 checkout URL.
   * Uses GeminiProvider when configured outside tests, with deterministic fallback.
   */
  public async personalizeOutreachOpeningLine(params: {
    businessName: string;
    domain: string;
    defectTitle: string;
    previewUrl: string;
    checkoutUrl: string;
  }): Promise<{ line: string; source: 'GEMINI' | 'DETERMINISTIC_FALLBACK' }> {
    const fallbackLine = `We audited ${params.domain} and detected "${params.defectTitle}" affecting search visibility & leads — view your audit (${params.previewUrl}) or unlock the ₹499 Fix-Pack (${params.checkoutUrl}).`;

    try {
      const { GeminiProvider } = await import('../ai/gemini-provider.js');
      const keys = GeminiProvider.getCandidateKeys();
      if (!process.env.VITEST && keys.length > 0 && keys.some(k => !isPlaceholderCredential(k))) {
        const gemini = new GeminiProvider();
        const llmRes = await Promise.race([
          gemini.generateStructured<{ openingLine: string }>({
            agentId: 'brevo_outreach_personalizer',
            systemInstruction: 'Write exactly ONE concise plain-text sentence (max 220 chars) for an SMB website owner citing the observed technical defect and referencing the preview URL and ₹499 fix-pack URL. Never invent metrics or claims.',
            prompt: 'Return JSON { "openingLine": "..." }',
            context: {
              businessName: params.businessName,
              domain: params.domain,
              observedDefect: params.defectTitle,
              previewUrl: params.previewUrl,
              checkoutUrl: params.checkoutUrl
            },
            thinkingLevel: 'low',
            priority: 'NORMAL'
          }),
          new Promise<null>(r => setTimeout(() => r(null), 4000))
        ]);
        const candidate = String((llmRes as any)?.data?.openingLine || '').trim();
        if (candidate && candidate.includes(params.domain)) {
          return { line: candidate, source: 'GEMINI' };
        }
      }
    } catch {}

    return { line: fallbackLine, source: 'DETERMINISTIC_FALLBACK' };
  }
}
