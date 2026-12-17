/**
 * IndexNow Client (Free Zero-Signup Instant Search Indexing)
 *
 * Submits deduplicated active `/c/:slug` and `/compare/:slug` URLs to
 * `https://api.indexnow.org/indexnow` (max 1 batch per UTC day) and serves the
 * static `/<INDEXNOW_KEY>.txt` verification token cleanly.
 */

import { isExcludedHealthSkincareMerchant } from '@ai-marketing/shared';
import { getCanonicalBaseUrl, isProduction } from '../config/env.js';
import { D1RevenueRepository } from '../db/d1-revenue-repository.js';
import { getDb } from '../db/client.js';

const VALID_INDEXNOW_KEY_REGEX = /^[a-zA-Z0-9-]{8,128}$/;

export interface IndexNowSubmitResult {
  status: string;
  submitted: boolean;
  submittedCount: number;
  urls: string[];
  batchId?: string;
}

export class IndexNowClient {
  private static instance: IndexNowClient;
  private d1Repo = D1RevenueRepository.getInstance();
  private lastDailyBatchDate: string | null = null;

  public static getInstance(): IndexNowClient {
    if (!IndexNowClient.instance) {
      IndexNowClient.instance = new IndexNowClient();
    }
    return IndexNowClient.instance;
  }

  public static resetInstance(): void {
    (IndexNowClient as any).instance = undefined;
  }

  public getConfiguredKey(): string | null {
    const rawKey = String(process.env.INDEXNOW_KEY || '').trim();
    if (!rawKey || !VALID_INDEXNOW_KEY_REGEX.test(rawKey)) {
      return null;
    }
    return rawKey;
  }

  public resolveVerificationFile(requestedFilename: string): {
    matched: boolean;
    key?: string;
    isTxtRequest: boolean;
  } {
    const cleanFile = String(requestedFilename || '').trim();
    const key = this.getConfiguredKey();
    const isTxtRequest = cleanFile.endsWith('.txt');
    if (key && cleanFile === `${key}.txt`) {
      return { matched: true, key, isTxtRequest };
    }
    return { matched: false, isTxtRequest };
  }

  public filterEligibleUrls(urls: string[], canonicalSiteUrl?: string): string[] {
    const baseUrl = String(canonicalSiteUrl || getCanonicalBaseUrl()).replace(/\/+$/, '');
    let expectedHost = '';
    try {
      expectedHost = new URL(baseUrl).host.toLowerCase();
    } catch {}

    const eligible: string[] = [];
    const seen = new Set<string>();

    for (const raw of urls || []) {
      const candidate = String(raw || '').trim();
      if (!candidate || !/^https?:\/\//i.test(candidate)) continue;
      let parsed: URL;
      try {
        parsed = new URL(candidate);
      } catch {
        continue;
      }
      if (expectedHost && parsed.host.toLowerCase() !== expectedHost) continue;
      const pathname = parsed.pathname.toLowerCase();
      if (
        pathname.startsWith('/api/') ||
        pathname.startsWith('/owner/') ||
        pathname.startsWith('/webhooks/') ||
        pathname.startsWith('/go/')
      ) {
        continue;
      }
      if (isExcludedHealthSkincareMerchant({ name: pathname.replace(/[/-]/g, ' '), merchant_domain: pathname })) {
        continue;
      }
      const normalized = `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
      if (seen.has(normalized)) continue;
      seen.add(normalized);
      eligible.push(normalized);
      if (eligible.length >= 100) break;
    }

    return eligible;
  }

  /**
   * Submits newly published or updated indexable URLs to IndexNow at most once
   * per UTC day (enforced in memory + D1 durable_events).
   */
  public async submitDailyBatch(
    urls: string[],
    options?: {
      siteUrl?: string;
      fetchFn?: typeof fetch;
      allowOutsideRender?: boolean;
      bypassDailyCap?: boolean;
      timeoutMs?: number;
      signal?: AbortSignal;
    }
  ): Promise<IndexNowSubmitResult> {
    const key = this.getConfiguredKey();
    if (!key) {
      return {
        status: 'SKIPPED_NO_INDEXNOW_KEY',
        submitted: false,
        submittedCount: 0,
        urls: []
      };
    }

    const baseUrl = String(options?.siteUrl || getCanonicalBaseUrl()).replace(/\/+$/, '');
    const eligibleUrls = this.filterEligibleUrls(urls, baseUrl);
    if (eligibleUrls.length === 0) {
      return {
        status: 'NO_ELIGIBLE_URLS',
        submitted: false,
        submittedCount: 0,
        urls: []
      };
    }

    const utcDate = new Date().toISOString().slice(0, 10);
    const batchId = `indexnow_daily_batch_${utcDate.replace(/-/g, '')}`;

    if (!options?.bypassDailyCap) {
      if (this.lastDailyBatchDate === utcDate) {
        return {
          status: 'SKIPPED_DAILY_BATCH_ALREADY_SUBMITTED',
          submitted: false,
          submittedCount: 0,
          urls: [],
          batchId
        };
      }
      try {
        const useRemote = this.d1Repo.isRemoteD1Configured() || (isProduction() && !process.env.VITEST);
        const existing = useRemote
          ? await this.d1Repo.queryOne<{ id: string }>(
              'durable_events',
              `SELECT id FROM durable_events WHERE id = ? AND event_type = 'INDEXNOW_BATCH_SUBMITTED' LIMIT 1`,
              [batchId]
            )
          : (getDb()
              .prepare(`SELECT id FROM durable_events WHERE id = ? AND event_type = 'INDEXNOW_BATCH_SUBMITTED' LIMIT 1`)
              .get(batchId) as any);
        if (existing?.id) {
          this.lastDailyBatchDate = utcDate;
          return {
            status: 'SKIPPED_DAILY_BATCH_ALREADY_SUBMITTED',
            submitted: false,
            submittedCount: 0,
            urls: [],
            batchId
          };
        }
      } catch {}
    }

    const canSendOverNetwork = Boolean(
      options?.allowOutsideRender || process.env.RENDER === 'true'
    );
    if (!canSendOverNetwork) {
      return {
        status: 'SKIPPED_NON_RENDER_ENV',
        submitted: false,
        submittedCount: 0,
        urls: eligibleUrls,
        batchId
      };
    }

    let host = '';
    try {
      host = new URL(eligibleUrls[0]).host;
    } catch {}
    if (!host) {
      return {
        status: 'NO_ELIGIBLE_URLS',
        submitted: false,
        submittedCount: 0,
        urls: []
      };
    }

    const payload = {
      host,
      key,
      keyLocation: `https://${host}/${key}.txt`,
      urlList: eligibleUrls
    };

    const fetchFn = options?.fetchFn || fetch;
    const timeoutMs = Math.max(250, Math.min(4500, Number(options?.timeoutMs ?? 4500)));
    const controller = new AbortController();
    const onParentAbort = () => controller.abort();
    if (options?.signal) {
      if (options.signal.aborted) {
        return {
          status: 'ABORTED',
          submitted: false,
          submittedCount: 0,
          urls: eligibleUrls,
          batchId
        };
      }
      options.signal.addEventListener('abort', onParentAbort, { once: true });
    }
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const res = await fetchFn('https://api.indexnow.org/indexnow', {
        method: 'POST',
        signal: controller.signal,
        headers: { 'Content-Type': 'application/json; charset=utf-8' },
        body: JSON.stringify(payload)
      });

      if (!res.ok) {
        return {
          status: `HTTP_${res.status}`,
          submitted: false,
          submittedCount: 0,
          urls: eligibleUrls,
          batchId
        };
      }

      if (!options?.bypassDailyCap) {
        this.lastDailyBatchDate = utcDate;
        const recordPayload = JSON.stringify({
          utcDate,
          submittedCount: eligibleUrls.length,
          urls: eligibleUrls,
          submittedAt: new Date().toISOString()
        });
        const sql = `INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
                     VALUES (?, 'INDEXNOW_BATCH_SUBMITTED', 'org_owner_primary', ?, datetime('now'))
                     ON CONFLICT(id) DO UPDATE SET event_type = excluded.event_type, payload_json = excluded.payload_json, created_at = datetime('now')`;
        try {
          if (this.d1Repo.isRemoteD1Configured() || (isProduction() && !process.env.VITEST)) {
            await this.d1Repo.executeWrite('durable_events', sql, [batchId, recordPayload]);
          } else {
            getDb().prepare(sql).run(batchId, recordPayload);
          }
        } catch {}
      }

      return {
        status: 'SUBMITTED',
        submitted: true,
        submittedCount: eligibleUrls.length,
        urls: eligibleUrls,
        batchId
      };
    } catch {
      return {
        status: 'FAILED_NON_BLOCKING',
        submitted: false,
        submittedCount: 0,
        urls: eligibleUrls,
        batchId
      };
    } finally {
      clearTimeout(timer);
      options?.signal?.removeEventListener('abort', onParentAbort);
    }
  }
}
