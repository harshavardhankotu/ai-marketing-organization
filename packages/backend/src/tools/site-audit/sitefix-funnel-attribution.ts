import { createHash, randomUUID } from 'node:crypto';
import { getDb } from '../../db/client.js';
import { isProduction } from '../../config/env.js';
import { D1RevenueRepository } from '../../db/d1-revenue-repository.js';
import { getTrustedClientIp, isPrivateOrCloudflareIp } from '../../security/client-ip.js';
import { hashTrafficClientIp } from '../../organic/traffic-provenance.js';

export type SiteFixBuiltinSource =
  | 'cli'
  | 'action'
  | 'web'
  | 'mcp'
  | 'web_whatsapp_preview'
  | 'web_open_graph'
  | 'web_robots_sitemap'
  | 'web_json_ld';

export type SiteFixLaunchSource = SiteFixBuiltinSource | (string & {});

export type SiteFixFunnelStage =
  | 'page_view'
  | 'scan_started'
  | 'scan_completed'
  | 'preview_displayed'
  | 'order_created'
  | 'checkout_open_invoked'
  | 'checkout_modal_opened'
  | 'payment_captured'
  | 'deliverable_ready'
  | 'deliverable_downloaded'
  | 'email_accepted'
  | 'email_delivered'
  | 'scan_attempt'
  | 'scan'
  | 'preview_open'
  | 'checkout_start'
  | 'capture'
  | 'delivery';

export type SiteFixFunnelStorageStatus =
  | 'PERSISTED_D1'
  | 'PERSISTED_LOCAL'
  | 'FALLBACK_LOCAL_ONLY'
  | 'WRITE_FAILED';

export interface SiteFixFunnelRecordResult {
  persisted: boolean;
  storageStatus: SiteFixFunnelStorageStatus;
  recorded?: boolean;
  d1Persisted?: boolean;
  error?: string;
}

export interface SiteFixAttributionFields {
  source: SiteFixLaunchSource;
  utmSource?: string | null;
  utmMedium?: string | null;
  utmCampaign?: string | null;
  utmContent?: string | null;
  refToken?: string | null;
  prospectId?: string | null;
  auditId?: string | null;
  orderId?: string | null;
  paymentId?: string | null;
  deliveryId?: string | null;
}

export const ALLOWED_SITEFIX_SOURCES: readonly SiteFixBuiltinSource[] = [
  'cli',
  'action',
  'web',
  'mcp',
  'web_whatsapp_preview',
  'web_open_graph',
  'web_robots_sitemap',
  'web_json_ld'
] as const;

export const SITEFIX_FUNNEL_EVENT_TYPE = 'SITEFIX_FUNNEL_EVENT';
export const SITEFIX_FUNNEL_WINDOW_LIMIT = 5000;
export const SITEFIX_FUNNEL_REPORTING_WINDOW = 'LATEST_5000_EVENTS' as const;

const REPO_CI_AND_PROBE_UA_REGEX =
  /github-actions|ai-marketing-organization-ci|sitefix-ci-probe|sitefix-diagnostic|diagnostic-probe|curl\/|wget\/|httpie\/|vitest|node-fetch|undici/i;

// In-process write-failure observability counters surfaced on /api/v1/owner/today
let funnelWriteFailureCount = 0;
let lastFunnelWriteFailureError: string | null = null;
let lastFunnelWriteFailureAt: string | null = null;

export function resetSiteFixFunnelWriteMetricsForTesting(): void {
  funnelWriteFailureCount = 0;
  lastFunnelWriteFailureError = null;
  lastFunnelWriteFailureAt = null;
}

export function getSiteFixFunnelWriteMetrics(): {
  funnelWriteFailureCount: number;
  lastError: string | null;
  lastFailureAt: string | null;
} {
  return {
    funnelWriteFailureCount,
    lastError: lastFunnelWriteFailureError,
    lastFailureAt: lastFunnelWriteFailureAt
  };
}

function recordFunnelWriteFailure(target: 'D1' | 'LOCAL_SQLITE', stage: string, source: string, errorMessage: string): void {
  funnelWriteFailureCount += 1;
  lastFunnelWriteFailureError = errorMessage;
  lastFunnelWriteFailureAt = new Date().toISOString();
  console.warn(
    '[SiteFixFunnelAttribution] WRITE_FAILED',
    JSON.stringify({
      target,
      stage,
      source,
      funnelWriteFailureCount,
      error: errorMessage,
      timestamp: lastFunnelWriteFailureAt
    })
  );
}

export function sanitizeAttributionToken(raw: unknown, maxLen = 64): string | null {
  const cleaned = String(raw ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s/]+/g, '_')
    .replace(/[^a-z0-9._-]/g, '')
    .slice(0, maxLen);
  if (!cleaned || !/^[a-z0-9]/.test(cleaned)) {
    return null;
  }
  return cleaned;
}

export function sanitizeIdentityId(raw: unknown, maxLen = 120): string | null {
  const cleaned = String(raw ?? '')
    .trim()
    .replace(/[^a-zA-Z0-9._:-]/g, '')
    .slice(0, maxLen);
  return cleaned || null;
}

export function normalizeSiteFixSource(
  raw: unknown,
  fallback: SiteFixLaunchSource = 'web',
  utmSource?: unknown
): SiteFixLaunchSource {
  const cleanRaw = sanitizeAttributionToken(raw, 48);
  const cleanUtm = sanitizeAttributionToken(utmSource, 48);

  if (cleanRaw && (ALLOWED_SITEFIX_SOURCES as readonly string[]).includes(cleanRaw)) {
    // If raw is generic 'web' but an explicit external utm_source is present, preserve the external UTM channel.
    if (cleanRaw === 'web' && cleanUtm && cleanUtm !== 'web' && cleanUtm !== 'site-audit') {
      return cleanUtm;
    }
    return cleanRaw;
  }

  // Prefer explicit external utm_source over generic page alias 'site-audit'
  if (cleanUtm && cleanUtm !== 'site-audit') {
    return cleanUtm;
  }

  // Preserve external acquisition channels passed via ?source= (e.g. linkedin, reddit, hn, google, direct_invite)
  if (cleanRaw && cleanRaw !== 'site-audit') {
    return cleanRaw;
  }

  return fallback;
}

export function extractSiteFixAttribution(input: {
  body?: Record<string, any> | null;
  query?: (name: string) => string | undefined;
  header?: (name: string) => string | undefined;
  fallbackSource?: SiteFixLaunchSource;
}): SiteFixAttributionFields {
  const body = input.body && typeof input.body === 'object' ? input.body : {};
  const notes = body.notes && typeof body.notes === 'object' ? body.notes : {};
  const q = input.query || (() => undefined);
  const h = input.header || (() => undefined);

  const utmSource = sanitizeAttributionToken(
    body.utmSource ?? body.utm_source ?? notes.utmSource ?? notes.utm_source ?? q('utm_source') ?? h('x-utm-source'),
    64
  );
  const utmMedium = sanitizeAttributionToken(
    body.utmMedium ?? body.utm_medium ?? notes.utmMedium ?? notes.utm_medium ?? q('utm_medium') ?? h('x-utm-medium'),
    64
  );
  const utmCampaign = sanitizeAttributionToken(
    body.utmCampaign ?? body.utm_campaign ?? notes.utmCampaign ?? notes.utm_campaign ?? q('utm_campaign') ?? h('x-utm-campaign'),
    96
  );
  const utmContent = sanitizeAttributionToken(
    body.utmContent ?? body.utm_content ?? notes.utmContent ?? notes.utm_content ?? q('utm_content') ?? h('x-utm-content'),
    96
  );
  const refToken = sanitizeAttributionToken(
    body.r ?? body.ref ?? body.refToken ?? notes.r ?? q('r') ?? q('ref') ?? h('x-ref-token'),
    48
  );
  const prospectId = sanitizeIdentityId(
    body.prospectId ?? body.prospect_id ?? notes.prospectId ?? notes.prospect_id ?? q('prospect_id') ?? q('prospectId') ?? h('x-prospect-id'),
    120
  );
  const auditId = sanitizeIdentityId(
    body.auditId ?? body.audit_id ?? notes.auditId ?? notes.audit_id ?? q('auditId') ?? q('audit_id'),
    120
  );
  const orderId = sanitizeIdentityId(
    body.orderId ?? body.order_id ?? notes.orderId ?? notes.order_id ?? q('orderId') ?? q('order_id'),
    120
  );
  const paymentId = sanitizeIdentityId(
    body.paymentId ?? body.payment_id ?? notes.paymentId ?? notes.payment_id ?? q('paymentId') ?? q('payment_id'),
    120
  );
  const deliveryId = sanitizeIdentityId(
    body.deliveryId ?? body.delivery_id ?? notes.deliveryId ?? notes.delivery_id ?? q('deliveryId') ?? q('delivery_id'),
    120
  );

  const rawSource =
    body.source ??
    notes.source ??
    q('source') ??
    h('x-sitefix-source');

  const source = normalizeSiteFixSource(rawSource, input.fallbackSource || 'web', utmSource || (refToken ? `ref_${refToken}` : undefined));

  return {
    source,
    utmSource,
    utmMedium,
    utmCampaign,
    utmContent,
    refToken,
    prospectId,
    auditId,
    orderId,
    paymentId,
    deliveryId
  };
}

/**
 * Returns a daily rotating secret salt (secret + UTC YYYY-MM-DD) so visitor
 * fingerprints are never unsalted IP+UA hashes and rotate cleanly every UTC day.
 */
export function getFunnelDailySalt(dateKey?: string): string {
  const utcDay =
    dateKey && /^\d{4}-\d{2}-\d{2}$/.test(dateKey)
      ? dateKey
      : new Date().toISOString().slice(0, 10);
  const secret = (
    process.env.AUTH_SECRET ||
    process.env.SITE_AUDIT_SIGNING_SECRET ||
    process.env.IP_HASH_SALT ||
    'sitefix_funnel_daily_fallback_salt'
  ).trim();
  return `${secret}:${utcDay}`;
}

export function hashFunnelVisitorKey(
  rawVisitorKey: string | null | undefined,
  dateKey?: string
): string | null {
  const clean = String(rawVisitorKey || '').trim();
  if (!clean) return null;
  const dailySalt = getFunnelDailySalt(dateKey);
  return createHash('sha256')
    .update(`${dailySalt}:${clean}`)
    .digest('hex')
    .slice(0, 16);
}

function readHeader(reqLike: any, name: string): string {
  if (!reqLike) return '';
  try {
    if (typeof reqLike.req?.header === 'function') {
      return String(reqLike.req.header(name) || '').trim();
    }
    if (typeof reqLike.header === 'function') {
      return String(reqLike.header(name) || '').trim();
    }
    if (typeof reqLike.get === 'function') {
      return String(reqLike.get(name) || '').trim();
    }
    if (typeof reqLike.headers === 'object' && reqLike.headers !== null) {
      const lower = name.toLowerCase();
      for (const [k, v] of Object.entries(reqLike.headers)) {
        if (k.toLowerCase() === lower && v != null) {
          return String(v).trim();
        }
      }
    }
    if (typeof reqLike === 'object') {
      const lower = name.toLowerCase();
      for (const [k, v] of Object.entries(reqLike)) {
        if (k.toLowerCase() === lower && v != null && typeof v !== 'object') {
          return String(v).trim();
        }
      }
    }
  } catch {}
  return '';
}

function normalizeRemoteAddr(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  let trimmed = raw.trim();
  if (trimmed.startsWith('::ffff:')) {
    trimmed = trimmed.slice(7);
  }
  return trimmed;
}

/**
 * Extracts a trusted client IP without trusting raw spoofable leftmost X-Forwarded-For headers.
 * Priority:
 * 1. Express-style trusted `req.ip` (set by framework trust-proxy configuration).
 * 2. Direct Node socket `remoteAddress` when it is a public non-proxy IP.
 * 3. Hono `getTrustedClientIp(c)` trailing-proxy-stripping resolution (drops Cloudflare/private
 *    proxy hops from the right and takes the rightmost remaining entry; ignores `cf-connecting-ip`
 *    unless `TRUST_CF_HEADER === 'true'`).
 * 4. Same rightmost non-proxy extraction for plain header maps in unit tests.
 */
export function extractTrustedVisitorIp(reqLike: any): string {
  if (!reqLike || typeof reqLike !== 'object') return 'unknown';

  // 1. Prefer framework-trusted req.ip (e.g. Express req.ip) over raw X-Forwarded-For headers
  const expressIp = normalizeRemoteAddr(reqLike.ip ?? reqLike.req?.ip);
  if (expressIp) {
    return expressIp;
  }

  // 2. Direct public socket peer address (not behind a private/Cloudflare reverse proxy)
  const socketIp = normalizeRemoteAddr(
    reqLike.env?.incoming?.socket?.remoteAddress ??
      reqLike.socket?.remoteAddress ??
      reqLike.req?.raw?.socket?.remoteAddress
  );
  if (socketIp && !isPrivateOrCloudflareIp(socketIp)) {
    return socketIp;
  }

  // 3. Hono Context behind Render/Cloudflare proxy: use trailing-proxy-dropping trusted IP resolver
  if (typeof reqLike.req?.header === 'function') {
    const trusted = getTrustedClientIp(reqLike);
    if (trusted.ip && trusted.ip !== 'unknown') {
      return trusted.ip;
    }
  }

  // 4. Generic header-map fallback using identical trailing-proxy-dropping semantics
  const trustCf = process.env.TRUST_CF_HEADER === 'true';
  const cfIp = readHeader(reqLike, 'cf-connecting-ip');
  if (trustCf && cfIp && !isPrivateOrCloudflareIp(cfIp)) {
    return cfIp;
  }

  const xff = readHeader(reqLike, 'x-forwarded-for');
  if (xff) {
    const parts = xff.split(',').map((p) => p.trim()).filter(Boolean);
    while (parts.length > 0 && isPrivateOrCloudflareIp(parts[parts.length - 1])) {
      parts.pop();
    }
    if (parts.length > 0) {
      return parts[parts.length - 1];
    }
  }

  return socketIp || 'unknown';
}

/**
 * Classifies whether a request is an internal diagnostic probe or repository CI run
 * that must be excluded from external funnel metrics on /api/v1/owner/today.
 */
export function classifySiteFixProbe(
  reqLike: any,
  dateKey?: string
): {
  isProbe: boolean;
  probeReason: string | null;
  userAgent: string;
  visitorHash: string | null;
} {
  const probeHeader = readHeader(reqLike, 'x-diagnostic-probe');
  const userAgent = readHeader(reqLike, 'user-agent');
  const trustedIp = extractTrustedVisitorIp(reqLike);
  const visitorHash = hashFunnelVisitorKey(`${trustedIp}|${userAgent || 'ua'}`, dateKey);

  if (
    probeHeader &&
    probeHeader.toLowerCase() !== 'false' &&
    probeHeader !== '0'
  ) {
    return {
      isProbe: true,
      probeReason: `X-Diagnostic-Probe:${probeHeader.slice(0, 64)}`,
      userAgent,
      visitorHash
    };
  }

  if (userAgent && REPO_CI_AND_PROBE_UA_REGEX.test(userAgent)) {
    return {
      isProbe: true,
      probeReason: `CI_OR_PROBE_UA:${userAgent.slice(0, 80)}`,
      userAgent,
      visitorHash
    };
  }

  return {
    isProbe: false,
    probeReason: null,
    userAgent,
    visitorHash
  };
}

export interface SiteFixFunnelStageCounts {
  /** Distinct daily-salted SHA-256 IP+UA fingerprints observed in the reporting window (not verified unique people). */
  distinctVisitorFingerprints: number;
  distinctSessionFingerprints: number;
  distinctBrowserSessions: number;
  externalPageViews: number;

  // Clean Funnel Stages (Stage U.1.1)
  page_view: number;
  scan_started: number;
  scan_completed: number;
  preview_displayed: number;
  order_created: number;
  checkout_open_invoked: number;
  checkout_modal_opened: number;
  payment_captured: number;
  deliverable_ready: number;
  deliverable_downloaded: number;
  email_accepted: number;
  email_delivered: number;

  // Backward-compatibility counters
  scanAttempts: number;
  completedScans: number;
  scan: number;
  preview_open: number;
  checkout_start: number;
  capture: number;
  delivery: number;
  delivered: number;
}

export interface SiteFixFunnelAttributionSummary {
  reportingWindow: typeof SITEFIX_FUNNEL_REPORTING_WINDOW;
  eventLimitReached: boolean;
  eventsSampled: number;
  funnelWriteFailureCount: number;
  persistenceWarning: string | null;
  totals: SiteFixFunnelStageCounts;
  bySource: Record<string, SiteFixFunnelStageCounts>;
  excludedProbesCount: number;
  excludedBySource: Record<string, number>;
}

export interface SiteFixBuyerJourney {
  prospectId: string | null;
  auditId: string | null;
  orderId: string | null;
  paymentId: string | null;
  deliveryId: string | null;
  source: SiteFixLaunchSource;
  utmSource: string | null;
  utmMedium: string | null;
  utmCampaign: string | null;
  utmContent: string | null;
  stages: string[];
  events: Array<{
    stage: string;
    source: string;
    recordedAt: string | null;
    prospectId: string | null;
    auditId: string | null;
    orderId: string | null;
    paymentId: string | null;
    deliveryId: string | null;
  }>;
}

function emptyStageCounts(): SiteFixFunnelStageCounts {
  return {
    distinctVisitorFingerprints: 0,
    distinctSessionFingerprints: 0,
    distinctBrowserSessions: 0,
    externalPageViews: 0,
    page_view: 0,
    scan_started: 0,
    scan_completed: 0,
    preview_displayed: 0,
    order_created: 0,
    checkout_open_invoked: 0,
    checkout_modal_opened: 0,
    payment_captured: 0,
    deliverable_ready: 0,
    deliverable_downloaded: 0,
    email_accepted: 0,
    email_delivered: 0,
    scanAttempts: 0,
    completedScans: 0,
    scan: 0,
    preview_open: 0,
    checkout_start: 0,
    capture: 0,
    delivery: 0,
    delivered: 0
  };
}

function mergeAttributionFields(
  base: Partial<SiteFixAttributionFields>,
  incoming: Partial<SiteFixAttributionFields>
): Partial<SiteFixAttributionFields> {
  const incomingSource = incoming.source ? normalizeSiteFixSource(incoming.source, 'web', incoming.utmSource) : undefined;
  const baseSource = base.source ? normalizeSiteFixSource(base.source, 'web', base.utmSource) : undefined;
  const resolvedSource =
    baseSource && baseSource !== 'web'
      ? baseSource
      : incomingSource && incomingSource !== 'web'
        ? incomingSource
        : baseSource || incomingSource;

  return {
    source: resolvedSource,
    utmSource: base.utmSource || incoming.utmSource || null,
    utmMedium: base.utmMedium || incoming.utmMedium || null,
    utmCampaign: base.utmCampaign || incoming.utmCampaign || null,
    utmContent: base.utmContent || incoming.utmContent || null,
    prospectId: base.prospectId || incoming.prospectId || null,
    auditId: base.auditId || incoming.auditId || null,
    orderId: base.orderId || incoming.orderId || null,
    paymentId: base.paymentId || incoming.paymentId || null,
    deliveryId: base.deliveryId || incoming.deliveryId || null
  };
}

function parseMetaAttribution(rawJson: string | null | undefined): Partial<SiteFixAttributionFields> {
  if (!rawJson) return {};
  try {
    const parsed = JSON.parse(rawJson);
    const notes = parsed?.notes && typeof parsed.notes === 'object' ? parsed.notes : {};
    const utmSource = sanitizeAttributionToken(parsed?.utmSource ?? parsed?.utm_source ?? notes?.utmSource ?? notes?.utm_source, 64);
    const utmMedium = sanitizeAttributionToken(parsed?.utmMedium ?? parsed?.utm_medium ?? notes?.utmMedium ?? notes?.utm_medium, 64);
    const utmCampaign = sanitizeAttributionToken(parsed?.utmCampaign ?? parsed?.utm_campaign ?? notes?.utmCampaign ?? notes?.utm_campaign, 96);
    const utmContent = sanitizeAttributionToken(parsed?.utmContent ?? parsed?.utm_content ?? notes?.utmContent ?? notes?.utm_content, 96);
    const rawSource = parsed?.source ?? notes?.source;
    const source = rawSource || utmSource ? normalizeSiteFixSource(rawSource, 'web', utmSource) : undefined;
    return {
      ...(source ? { source } : {}),
      utmSource,
      utmMedium,
      utmCampaign,
      utmContent,
      prospectId: sanitizeIdentityId(parsed?.prospectId ?? parsed?.prospect_id ?? notes?.prospectId ?? notes?.prospect_id, 120),
      auditId: sanitizeIdentityId(parsed?.auditId ?? parsed?.audit_id ?? notes?.auditId ?? notes?.audit_id, 120),
      orderId: sanitizeIdentityId(parsed?.orderId ?? parsed?.order_id ?? notes?.orderId ?? notes?.order_id, 120),
      paymentId: sanitizeIdentityId(parsed?.paymentId ?? parsed?.payment_id ?? notes?.paymentId ?? notes?.payment_id, 120),
      deliveryId: sanitizeIdentityId(parsed?.deliveryId ?? parsed?.delivery_id ?? parsed?.deliveryTaskId ?? notes?.deliveryId ?? notes?.delivery_id, 120)
    };
  } catch {
    return {};
  }
}

/**
 * Resolves full attribution + customer identity chain stored across universal_orders.metadata_json,
 * payment_orders.notes_json, and prior SITEFIX_FUNNEL_EVENT rows so checkout -> payment -> download
 * always preserve source/UTM parameters and prospectId -> auditId -> orderId -> paymentId -> deliveryId.
 */
export async function resolveStoredOrderAttribution(params: {
  orderId?: string | null;
  providerOrderId?: string | null;
  auditId?: string | null;
  paymentId?: string | null;
}): Promise<Partial<SiteFixAttributionFields>> {
  const cleanOrderId = sanitizeIdentityId(params.orderId, 120);
  const cleanProviderOrderId = sanitizeIdentityId(params.providerOrderId, 120);
  const cleanAuditId = sanitizeIdentityId(params.auditId, 120);
  const cleanPaymentId = sanitizeIdentityId(params.paymentId, 120);

  if (!cleanOrderId && !cleanProviderOrderId && !cleanAuditId && !cleanPaymentId) {
    return {};
  }

  let resolved: Partial<SiteFixAttributionFields> = {
    ...(cleanAuditId ? { auditId: cleanAuditId } : {}),
    ...(cleanOrderId ? { orderId: cleanOrderId } : {}),
    ...(cleanPaymentId ? { paymentId: cleanPaymentId } : {})
  };

  try {
    const d1Repo = D1RevenueRepository.getInstance();
    const useRemoteD1 = d1Repo.isRemoteD1Configured() && isProduction() && !process.env.VITEST;

    const queryOneRow = async <T = any>(table: string, sql: string, sqlParams: any[]): Promise<T | null> => {
      if (useRemoteD1) {
        return d1Repo.queryOne<T>(table, sql, sqlParams);
      }
      return (getDb().prepare(sql).get(...sqlParams) as T | undefined) || null;
    };

    const queryAllRows = async <T = any>(table: string, sql: string, sqlParams: any[]): Promise<T[]> => {
      if (useRemoteD1) {
        return d1Repo.query<T>(table, sql, sqlParams);
      }
      return (getDb().prepare(sql).all(...sqlParams) as T[]) || [];
    };

    // 1. universal_orders.metadata_json
    if (cleanOrderId || cleanProviderOrderId || cleanPaymentId) {
      const uoRow = await queryOneRow<{ id?: string; provider_payment_id?: string | null; metadata_json?: string | null }>(
        'universal_orders',
        `SELECT id, provider_payment_id, metadata_json FROM universal_orders
         WHERE id = ? OR provider_order_id = ? OR provider_payment_id = ?
         ORDER BY created_at DESC LIMIT 1`,
        [cleanOrderId || '', cleanProviderOrderId || cleanOrderId || '', cleanPaymentId || '']
      ).catch(() => null);
      if (uoRow) {
        resolved = mergeAttributionFields(resolved, {
          ...parseMetaAttribution(uoRow.metadata_json),
          orderId: sanitizeIdentityId(uoRow.id, 120),
          paymentId: sanitizeIdentityId(uoRow.provider_payment_id, 120)
        });
      }
    }

    // 2. payment_orders.notes_json
    const poOrderLookup = resolved.orderId || cleanOrderId || cleanProviderOrderId;
    const poAuditLookup = resolved.auditId || cleanAuditId;
    if (poOrderLookup || poAuditLookup) {
      const poRow = poOrderLookup
        ? await queryOneRow<{ order_id?: string; payment_id?: string | null; receipt?: string | null; notes_json?: string | null }>(
            'payment_orders',
            `SELECT order_id, payment_id, receipt, notes_json FROM payment_orders
             WHERE order_id = ? OR id = ?
             ORDER BY created_at DESC LIMIT 1`,
            [poOrderLookup, poOrderLookup]
          ).catch(() => null)
        : await queryOneRow<{ order_id?: string; payment_id?: string | null; receipt?: string | null; notes_json?: string | null }>(
            'payment_orders',
            `SELECT order_id, payment_id, receipt, notes_json FROM payment_orders
             WHERE receipt = ?
             ORDER BY created_at DESC LIMIT 1`,
            [poAuditLookup]
          ).catch(() => null);
      if (poRow) {
        resolved = mergeAttributionFields(resolved, {
          ...parseMetaAttribution(poRow.notes_json),
          orderId: sanitizeIdentityId(poRow.order_id, 120),
          paymentId: sanitizeIdentityId(poRow.payment_id, 120),
          auditId: sanitizeIdentityId(poRow.receipt, 120)
        });
      }
    }

    // 3. Prior SITEFIX_FUNNEL_EVENT rows matching auditId, orderId, or paymentId
    const lookupIds = new Set(
      [cleanOrderId, cleanProviderOrderId, cleanAuditId, cleanPaymentId, resolved.orderId, resolved.auditId, resolved.paymentId].filter(
        (v): v is string => Boolean(v)
      )
    );
    if (lookupIds.size > 0) {
      const recentEvents = await queryAllRows<{ payload_json?: string | null }>(
        'durable_events',
        `SELECT payload_json FROM durable_events
         WHERE event_type = ?
         ORDER BY created_at DESC LIMIT 250`,
        [SITEFIX_FUNNEL_EVENT_TYPE]
      ).catch(() => []);

      for (const evt of recentEvents) {
        if (!evt?.payload_json) continue;
        try {
          const parsed = JSON.parse(evt.payload_json);
          const evIds = [parsed?.auditId, parsed?.orderId, parsed?.paymentId, parsed?.deliveryId].filter(Boolean);
          if (evIds.some((id) => lookupIds.has(String(id)))) {
            resolved = mergeAttributionFields(resolved, parseMetaAttribution(evt.payload_json));
            if (parsed?.prospectId) lookupIds.add(String(parsed.prospectId));
            if (parsed?.auditId) lookupIds.add(String(parsed.auditId));
            if (parsed?.orderId) lookupIds.add(String(parsed.orderId));
            if (parsed?.paymentId) lookupIds.add(String(parsed.paymentId));
          }
        } catch {}
      }
    }
  } catch (err: any) {
    console.warn('[SiteFixFunnelAttribution] Failed to resolve stored order attribution:', err?.message || err);
  }

  return resolved;
}

/**
 * Resolves the originating attribution source stored on payment_orders.notes_json,
 * universal_orders.metadata_json, or prior funnel events so capture and delivery stages
 * preserve the exact source from page_view -> scan -> preview_displayed -> checkout_start.
 */
export async function resolveStoredOrderSource(
  orderId?: string | null,
  auditId?: string | null
): Promise<SiteFixLaunchSource | null> {
  const attr = await resolveStoredOrderAttribution({ orderId, auditId });
  return attr.source || null;
}

export async function recordSiteFixFunnelEvent(params: {
  stage: SiteFixFunnelStage;
  source: SiteFixLaunchSource;
  isProbe: boolean;
  probeReason?: string | null;
  prospectId?: string | null;
  auditId?: string | null;
  orderId?: string | null;
  paymentId?: string | null;
  deliveryId?: string | null;
  utmSource?: string | null;
  utmMedium?: string | null;
  utmCampaign?: string | null;
  utmContent?: string | null;
  url?: string | null;
  userAgent?: string | null;
  visitorHash?: string | null;
  authorizationMode?: 'SELF_DECLARED_AUTHORIZATION' | null;
}): Promise<SiteFixFunnelRecordResult> {
  const id = `sfx_evt_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  const utmSource = sanitizeAttributionToken(params.utmSource, 64);
  const utmMedium = sanitizeAttributionToken(params.utmMedium, 64);
  const utmCampaign = sanitizeAttributionToken(params.utmCampaign, 96);
  const utmContent = sanitizeAttributionToken(params.utmContent, 96);
  const normalizedSource = normalizeSiteFixSource(params.source, 'web', utmSource);
  const prospectId = sanitizeIdentityId(params.prospectId, 120);
  const auditId = sanitizeIdentityId(params.auditId, 120);
  const orderId = sanitizeIdentityId(params.orderId, 120);
  const paymentId = sanitizeIdentityId(params.paymentId, 120);
  const deliveryId = sanitizeIdentityId(params.deliveryId, 120);

  const payload = {
    stage: params.stage,
    source: normalizedSource,
    utmSource: utmSource || null,
    utmMedium: utmMedium || null,
    utmCampaign: utmCampaign || null,
    utmContent: utmContent || null,
    isProbe: Boolean(params.isProbe),
    probeReason: params.probeReason || null,
    prospectId: prospectId || null,
    auditId: auditId || null,
    orderId: orderId || null,
    paymentId: paymentId || null,
    deliveryId: deliveryId || null,
    url: params.url || null,
    userAgent: params.userAgent ? String(params.userAgent).slice(0, 120) : null,
    visitorHash: params.visitorHash || hashFunnelVisitorKey(params.userAgent || orderId || auditId || id),
    authorizationMode: params.authorizationMode || null,
    recordedAt: new Date().toISOString()
  };

  const sql = `
    INSERT OR IGNORE INTO durable_events (id, event_type, organization_id, payload_json, created_at)
    VALUES (?, ?, 'org_owner_primary', ?, datetime('now'))
  `;
  const sqlParams = [id, SITEFIX_FUNNEL_EVENT_TYPE, JSON.stringify(payload)];

  const d1Repo = D1RevenueRepository.getInstance();
  const useRemoteD1 = d1Repo.isRemoteD1Configured() && isProduction() && !process.env.VITEST;

  if (useRemoteD1) {
    try {
      await d1Repo.executeWrite('durable_events', sql, sqlParams);
    } catch (err: any) {
      const errorMessage = err?.message || String(err);
      recordFunnelWriteFailure('D1', params.stage, normalizedSource, errorMessage);
      return {
        persisted: false,
        storageStatus: 'WRITE_FAILED',
        error: errorMessage
      };
    }

    // Best-effort local SQLite cache mirror when D1 succeeded
    try {
      getDb().prepare(sql).run(...sqlParams);
    } catch (localErr: any) {
      console.warn(
        '[SiteFixFunnelAttribution] Local SQLite mirror write warning after D1 success:',
        localErr?.message || String(localErr)
      );
    }

    invalidateFunnelAttributionCache();
    return {
      persisted: true,
      storageStatus: 'PERSISTED_D1'
    };
  }

  try {
    getDb().prepare(sql).run(...sqlParams);
    invalidateFunnelAttributionCache();
    return {
      persisted: true,
      storageStatus: 'PERSISTED_LOCAL'
    };
  } catch (err: any) {
    const errorMessage = err?.message || String(err);
    recordFunnelWriteFailure('LOCAL_SQLITE', params.stage, normalizedSource, errorMessage);
    return {
      persisted: false,
      storageStatus: 'WRITE_FAILED',
      error: errorMessage
    };
  }
}

export async function recordToolVisitSession(params: {
  source: SiteFixLaunchSource;
  landingPage: string;
  referrer?: string | null;
  userAgent?: string | null;
  clientIp?: string | null;
  isProbe: boolean;
  probeReason?: string | null;
  visitorHash?: string | null;
  sessionId?: string | null;
  prospectId?: string | null;
  utmSource?: string | null;
  utmMedium?: string | null;
  utmCampaign?: string | null;
  utmContent?: string | null;
}): Promise<{
  recorded: boolean;
  isExternal: boolean;
  sessionId: string;
  d1Persisted: boolean;
  storageStatus: 'PERSISTED_D1' | 'FALLBACK_LOCAL_ONLY' | 'WRITE_FAILED';
}> {
  const isExternal = !params.isProbe;
  const trafficEvidenceStatus = isExternal ? 'VERIFIED_EXTERNAL' : 'TEST';
  const verificationReason = isExternal ? 'GENUINE_BROWSER_VISIT' : (params.probeReason || 'DIAGNOSTIC_OR_BOT_TRAFFIC');

  const id = `sess_${randomUUID().replace(/-/g, '').slice(0, 24)}`;
  const sessionId = params.sessionId || id;
  const visitorId = params.visitorHash || hashFunnelVisitorKey(params.clientIp || params.userAgent || id);
  const utmSource = sanitizeAttributionToken(params.utmSource, 64);
  const utmMedium = sanitizeAttributionToken(params.utmMedium, 64);
  const utmCampaign = sanitizeAttributionToken(params.utmCampaign, 96);
  const utmContent = sanitizeAttributionToken(params.utmContent, 96);
  const prospectId = sanitizeIdentityId(params.prospectId, 120);
  const normalizedSource = normalizeSiteFixSource(params.source, 'web', utmSource);

  const sql = `
    INSERT INTO traffic_sessions (
      id, business_id, visitor_id, session_id, source, referrer, landing_page,
      timestamp, utm_source, utm_medium, utm_campaign, utm_content,
      traffic_evidence_status, ip_address, user_agent, is_external,
      verification_reason, created_at
    ) VALUES (?, 'biz_platform_aro', ?, ?, ?, ?, ?, datetime('now'), ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
  `;
  const ipHash = hashTrafficClientIp(params.clientIp);
  const sqlParams = [
    id,
    visitorId,
    sessionId,
    normalizedSource,
    params.referrer || '',
    params.landingPage,
    utmSource || null,
    utmMedium || null,
    utmCampaign || null,
    utmContent || null,
    trafficEvidenceStatus,
    ipHash,
    params.userAgent ? String(params.userAgent).slice(0, 255) : null,
    isExternal ? 1 : 0,
    verificationReason
  ];

  const d1Repo = D1RevenueRepository.getInstance();
  const useRemoteD1 = d1Repo.isRemoteD1Configured() && isProduction() && !process.env.VITEST;

  let d1Persisted = false;
  let storageStatus: 'PERSISTED_D1' | 'FALLBACK_LOCAL_ONLY' | 'WRITE_FAILED' = 'FALLBACK_LOCAL_ONLY';
  let recorded = false;

  if (useRemoteD1) {
    try {
      await d1Repo.executeWrite('traffic_sessions', sql, sqlParams);
      d1Persisted = true;
      storageStatus = 'PERSISTED_D1';
      recorded = true;
    } catch (err: any) {
      console.warn('[SiteFixFunnelAttribution] D1 traffic_sessions write error:', err.message);
      storageStatus = 'WRITE_FAILED';
    }
    try {
      getDb().prepare(sql).run(...sqlParams);
      if (!d1Persisted) {
        storageStatus = 'FALLBACK_LOCAL_ONLY';
        recorded = true;
      }
    } catch {}
  } else {
    try {
      getDb().prepare(sql).run(...sqlParams);
      storageStatus = 'FALLBACK_LOCAL_ONLY';
      recorded = true;
    } catch (err: any) {
      console.warn('[SiteFixFunnelAttribution] Local traffic_sessions write error:', err.message);
      storageStatus = 'WRITE_FAILED';
    }
  }

  // Record ONLY page_view event in durable_events (Stage U.1: stop logging preview_open on page load)
  await recordSiteFixFunnelEvent({
    stage: 'page_view',
    source: normalizedSource,
    utmSource,
    utmMedium,
    utmCampaign,
    utmContent,
    prospectId,
    isProbe: params.isProbe,
    probeReason: params.probeReason,
    url: params.landingPage,
    userAgent: params.userAgent,
    visitorHash: visitorId
  });

  invalidateFunnelAttributionCache();

  return {
    recorded,
    isExternal,
    sessionId,
    d1Persisted,
    storageStatus
  };
}

/**
 * Reconstructs one end-to-end SiteFix buyer journey across durable_events, universal_orders,
 * and payment_orders using any anchor identifier (prospectId, auditId, orderId, paymentId, deliveryId).
 */
export async function reconstructSiteFixBuyerJourney(filter: {
  prospectId?: string | null;
  auditId?: string | null;
  orderId?: string | null;
  paymentId?: string | null;
  deliveryId?: string | null;
}): Promise<SiteFixBuyerJourney | null> {
  const seedIds = new Set(
    [
      sanitizeIdentityId(filter.prospectId, 120),
      sanitizeIdentityId(filter.auditId, 120),
      sanitizeIdentityId(filter.orderId, 120),
      sanitizeIdentityId(filter.paymentId, 120),
      sanitizeIdentityId(filter.deliveryId, 120)
    ].filter((v): v is string => Boolean(v))
  );
  if (seedIds.size === 0) return null;

  const d1Repo = D1RevenueRepository.getInstance();
  const useRemoteD1 = d1Repo.isRemoteD1Configured() && isProduction() && !process.env.VITEST;

  let rawRows: Array<{ payload_json?: string | null }> = [];
  try {
    if (useRemoteD1) {
      rawRows = await d1Repo.query<{ payload_json?: string | null }>(
        'durable_events',
        `SELECT payload_json FROM durable_events WHERE event_type = ? ORDER BY created_at ASC LIMIT 1000`,
        [SITEFIX_FUNNEL_EVENT_TYPE]
      );
    } else {
      rawRows = getDb()
        .prepare(`SELECT payload_json FROM durable_events WHERE event_type = ? ORDER BY created_at ASC LIMIT 1000`)
        .all(SITEFIX_FUNNEL_EVENT_TYPE) as Array<{ payload_json?: string | null }>;
    }
  } catch {
    return null;
  }

  const parsedEvents: any[] = [];
  for (const row of rawRows || []) {
    if (!row?.payload_json) continue;
    try {
      const parsed = JSON.parse(row.payload_json);
      if (parsed && typeof parsed === 'object') parsedEvents.push(parsed);
    } catch {}
  }

  // Transitive closure over prospectId <-> auditId <-> orderId <-> paymentId <-> deliveryId
  let expanded = true;
  while (expanded) {
    expanded = false;
    for (const ev of parsedEvents) {
      const ids = [ev.prospectId, ev.auditId, ev.orderId, ev.paymentId, ev.deliveryId].filter(
        (v): v is string => typeof v === 'string' && v.trim().length > 0
      );
      if (ids.some((id) => seedIds.has(id))) {
        for (const id of ids) {
          if (!seedIds.has(id)) {
            seedIds.add(id);
            expanded = true;
          }
        }
      }
    }
  }

  const matched = parsedEvents.filter((ev) => {
    const ids = [ev.prospectId, ev.auditId, ev.orderId, ev.paymentId, ev.deliveryId].filter(Boolean);
    return ids.some((id) => seedIds.has(String(id)));
  });

  if (matched.length === 0) return null;

  let merged: Partial<SiteFixAttributionFields> = {};
  const stages: string[] = [];
  const events: SiteFixBuyerJourney['events'] = [];

  for (const ev of matched) {
    const evSource = normalizeSiteFixSource(ev.source, 'web', ev.utmSource);
    merged = mergeAttributionFields(merged, {
      source: evSource,
      utmSource: sanitizeAttributionToken(ev.utmSource, 64),
      utmMedium: sanitizeAttributionToken(ev.utmMedium, 64),
      utmCampaign: sanitizeAttributionToken(ev.utmCampaign, 96),
      utmContent: sanitizeAttributionToken(ev.utmContent, 96),
      prospectId: sanitizeIdentityId(ev.prospectId, 120),
      auditId: sanitizeIdentityId(ev.auditId, 120),
      orderId: sanitizeIdentityId(ev.orderId, 120),
      paymentId: sanitizeIdentityId(ev.paymentId, 120),
      deliveryId: sanitizeIdentityId(ev.deliveryId, 120)
    });
    if (typeof ev.stage === 'string' && ev.stage) {
      stages.push(ev.stage);
    }
    events.push({
      stage: String(ev.stage || ''),
      source: evSource,
      recordedAt: typeof ev.recordedAt === 'string' ? ev.recordedAt : null,
      prospectId: sanitizeIdentityId(ev.prospectId, 120),
      auditId: sanitizeIdentityId(ev.auditId, 120),
      orderId: sanitizeIdentityId(ev.orderId, 120),
      paymentId: sanitizeIdentityId(ev.paymentId, 120),
      deliveryId: sanitizeIdentityId(ev.deliveryId, 120)
    });
  }

  // Enrich with order metadata if available
  if (merged.orderId || merged.auditId || merged.paymentId) {
    const stored = await resolveStoredOrderAttribution({
      orderId: merged.orderId,
      auditId: merged.auditId,
      paymentId: merged.paymentId
    });
    merged = mergeAttributionFields(merged, stored);
  }

  return {
    prospectId: merged.prospectId || null,
    auditId: merged.auditId || null,
    orderId: merged.orderId || null,
    paymentId: merged.paymentId || null,
    deliveryId: merged.deliveryId || null,
    source: merged.source || 'web',
    utmSource: merged.utmSource || null,
    utmMedium: merged.utmMedium || null,
    utmCampaign: merged.utmCampaign || null,
    utmContent: merged.utmContent || null,
    stages,
    events
  };
}

function buildPersistenceWarning(readError: string | null = null): string | null {
  const parts: string[] = [];
  if (funnelWriteFailureCount > 0) {
    parts.push(
      `${funnelWriteFailureCount} funnel event write failure(s) detected in current runtime` +
        (lastFunnelWriteFailureError ? ` (latest: ${lastFunnelWriteFailureError})` : '')
    );
  }
  if (readError) {
    parts.push(`Funnel attribution read failed: ${readError}`);
  }
  return parts.length > 0 ? parts.join('; ') : null;
}

function aggregateFunnelRows(
  rows: Array<{ payload_json?: string | null }>,
  eventLimitReached: boolean,
  readError: string | null = null,
  testOrderIds?: Set<string>
): SiteFixFunnelAttributionSummary {
  const totals = emptyStageCounts();
  const bySource: Record<string, SiteFixFunnelStageCounts> = {
    cli: emptyStageCounts(),
    action: emptyStageCounts(),
    web: emptyStageCounts(),
    mcp: emptyStageCounts(),
    web_whatsapp_preview: emptyStageCounts(),
    web_open_graph: emptyStageCounts(),
    web_robots_sitemap: emptyStageCounts(),
    web_json_ld: emptyStageCounts()
  };
  const excludedBySource: Record<string, number> = {
    cli: 0,
    action: 0,
    web: 0,
    mcp: 0,
    web_whatsapp_preview: 0,
    web_open_graph: 0,
    web_robots_sitemap: 0,
    web_json_ld: 0
  };
  const totalFingerprints = new Set<string>();
  const fingerprintsBySource: Record<string, Set<string>> = {
    cli: new Set<string>(),
    action: new Set<string>(),
    web: new Set<string>(),
    mcp: new Set<string>(),
    web_whatsapp_preview: new Set<string>(),
    web_open_graph: new Set<string>(),
    web_robots_sitemap: new Set<string>(),
    web_json_ld: new Set<string>()
  };
  const ensureSourceBucket = (src: string): SiteFixFunnelStageCounts => {
    if (!bySource[src]) {
      bySource[src] = emptyStageCounts();
    }
    if (excludedBySource[src] === undefined) {
      excludedBySource[src] = 0;
    }
    if (!fingerprintsBySource[src]) {
      fingerprintsBySource[src] = new Set<string>();
    }
    return bySource[src];
  };
  let excludedProbesCount = 0;

  for (const row of rows || []) {
    if (!row?.payload_json) continue;
    try {
      const parsed = JSON.parse(row.payload_json);
      const source = normalizeSiteFixSource(parsed?.source, 'web', parsed?.utmSource ?? parsed?.utm_source);
      const bucket = ensureSourceBucket(source);
      const stage = parsed?.stage as SiteFixFunnelStage;
      const orderStatusStr = String(parsed?.orderStatus || parsed?.status || parsed?.mode || '');
      const paymentIdStr = String(parsed?.paymentId || '');
      const orderIdStr = String(parsed?.orderId || parsed?.providerOrderId || '');
      const isCaptureOrDeliveryStage =
        stage === 'payment_captured' ||
        stage === 'capture' ||
        stage === 'deliverable_downloaded' ||
        stage === 'deliverable_ready' ||
        stage === 'delivery';
      const isTestOrSandboxOrder =
        isCaptureOrDeliveryStage &&
        (Boolean(parsed?.isSandbox) ||
          /TEST_CAPTURED|TEST_PAYMENT_CAPTURED|TEST_SANDBOX|SANDBOX/i.test(orderStatusStr) ||
          /^(?:pay_mock_|order_mock_|order_test_)/i.test(paymentIdStr) ||
          /^(?:order_mock_|order_test_)/i.test(orderIdStr) ||
          (orderIdStr && Boolean(testOrderIds?.has(orderIdStr.trim()))));
      const isTestOrProbe =
        Boolean(parsed?.isProbe) ||
        Boolean(parsed?.isTest) ||
        Boolean(parsed?.isTestTraffic) ||
        Boolean(parsed?.isInternal) ||
        isTestOrSandboxOrder ||
        (typeof parsed?.probeReason === 'string' &&
          /probe|bot|qa|test|diagnostic/i.test(parsed.probeReason));

      if (isTestOrProbe) {
        excludedProbesCount++;
        excludedBySource[source] = (excludedBySource[source] || 0) + 1;
        continue;
      }

      const vHash =
        typeof parsed?.visitorHash === 'string' && parsed.visitorHash.trim()
          ? parsed.visitorHash.trim()
          : null;
      if (vHash) {
        totalFingerprints.add(vHash);
        fingerprintsBySource[source].add(vHash);
      }

      if (stage === 'page_view') {
        totals.page_view++;
        totals.externalPageViews++;
        bucket.page_view++;
        bucket.externalPageViews++;
      } else if (stage === 'scan_started' || stage === 'scan_attempt') {
        totals.scan_started++;
        totals.scanAttempts++;
        bucket.scan_started++;
        bucket.scanAttempts++;
      } else if (stage === 'scan_completed' || stage === 'scan') {
        totals.scan_completed++;
        totals.completedScans++;
        totals.scan++;
        bucket.scan_completed++;
        bucket.completedScans++;
        bucket.scan++;
      } else if (stage === 'preview_displayed') {
        totals.preview_displayed++;
        bucket.preview_displayed++;
      } else if (stage === 'preview_open') {
        totals.preview_open++;
        bucket.preview_open++;
      } else if (stage === 'order_created' || stage === 'checkout_start') {
        totals.order_created++;
        totals.checkout_start++;
        bucket.order_created++;
        bucket.checkout_start++;
      } else if (stage === 'checkout_open_invoked' || stage === 'checkout_modal_opened') {
        if (stage === 'checkout_open_invoked') {
          totals.checkout_open_invoked = (totals.checkout_open_invoked || 0) + 1;
          bucket.checkout_open_invoked = (bucket.checkout_open_invoked || 0) + 1;
        }
        totals.checkout_modal_opened++;
        totals.checkout_start = Math.max(totals.checkout_start, totals.checkout_modal_opened);
        bucket.checkout_modal_opened++;
        bucket.checkout_start = Math.max(bucket.checkout_start, bucket.checkout_modal_opened);
      } else if (stage === 'payment_captured' || stage === 'capture') {
        totals.payment_captured++;
        totals.capture++;
        bucket.payment_captured++;
        bucket.capture++;
      } else if (stage === 'deliverable_downloaded') {
        totals.deliverable_downloaded++;
        totals.deliverable_ready++;
        totals.delivery++;
        totals.delivered++;
        bucket.deliverable_downloaded++;
        bucket.deliverable_ready++;
        bucket.delivery++;
        bucket.delivered++;
      } else if (stage === 'deliverable_ready' || stage === 'delivery') {
        totals.deliverable_ready++;
        totals.delivery++;
        totals.delivered++;
        bucket.deliverable_ready++;
        bucket.delivery++;
        bucket.delivered++;
      } else if (stage === 'email_accepted') {
        totals.email_accepted++;
        bucket.email_accepted++;
      } else if (stage === 'email_delivered') {
        totals.email_delivered++;
        bucket.email_delivered++;
      }
    } catch {}
  }

  totals.distinctVisitorFingerprints = totalFingerprints.size;
  totals.distinctSessionFingerprints = totalFingerprints.size;
  totals.distinctBrowserSessions = totalFingerprints.size;
  for (const src of Object.keys(bySource)) {
    bySource[src].distinctVisitorFingerprints = fingerprintsBySource[src].size;
    bySource[src].distinctSessionFingerprints = fingerprintsBySource[src].size;
    bySource[src].distinctBrowserSessions = fingerprintsBySource[src].size;
    // If historical scan rows exist without separate scan_started events, ensure scanAttempts >= completedScans
    if (bySource[src].scanAttempts < bySource[src].completedScans) {
      bySource[src].scanAttempts = bySource[src].completedScans;
      if (bySource[src].scan_started < bySource[src].scan_completed) {
        bySource[src].scan_started = bySource[src].scan_completed;
      }
    }
  }
  if (totals.scanAttempts < totals.completedScans) {
    totals.scanAttempts = totals.completedScans;
  }
  if (totals.scan_started < totals.scan_completed) {
    totals.scan_started = totals.scan_completed;
  }

  return {
    reportingWindow: SITEFIX_FUNNEL_REPORTING_WINDOW,
    eventLimitReached,
    eventsSampled: (rows || []).length,
    funnelWriteFailureCount,
    persistenceWarning: buildPersistenceWarning(readError),
    totals,
    bySource,
    excludedProbesCount,
    excludedBySource
  };
}

let funnelAttributionGeneration = 0;
let funnelAttributionCache: { data: SiteFixFunnelAttributionSummary; expiresAt: number } | null = null;
let inFlightSummaryPromise: Promise<SiteFixFunnelAttributionSummary> | null = null;

export function invalidateFunnelAttributionCache(): void {
  funnelAttributionCache = null;
  inFlightSummaryPromise = null;
  funnelAttributionGeneration++;
}

export function resetSiteFixFunnelAttributionCacheForTesting(): void {
  funnelAttributionCache = null;
  inFlightSummaryPromise = null;
  funnelAttributionGeneration++;
}

export function getSiteFixFunnelAttributionSummarySync(): SiteFixFunnelAttributionSummary {
  try {
    const db = getDb();
    const testOrderIds = new Set<string>();
    try {
      const testUni = db.prepare(
        `SELECT id FROM universal_orders WHERE is_test = 1 OR status IN ('TEST_CAPTURED', 'TEST_PAYMENT_CAPTURED') OR UPPER(COALESCE(metadata_json, '')) LIKE '%TEST_SANDBOX%'`
      ).all() as Array<{ id?: string }>;
      for (const r of testUni) if (r?.id) testOrderIds.add(String(r.id).trim());
    } catch {}
    try {
      const testPay = db.prepare(
        `SELECT order_id FROM payment_orders WHERE status IN ('TEST_CAPTURED', 'TEST_PAYMENT_CAPTURED') OR UPPER(COALESCE(notes_json, '')) LIKE '%TEST_SANDBOX%'`
      ).all() as Array<{ order_id?: string }>;
      for (const r of testPay) if (r?.order_id) testOrderIds.add(String(r.order_id).trim());
    } catch {}
    const rawRows = db
      .prepare(
        `SELECT payload_json FROM durable_events WHERE event_type = ? AND created_at >= datetime('now', '-90 days') ORDER BY created_at DESC LIMIT ${SITEFIX_FUNNEL_WINDOW_LIMIT + 1}`
      )
      .all(SITEFIX_FUNNEL_EVENT_TYPE) as Array<{ payload_json?: string | null }>;
    const eventLimitReached = rawRows.length > SITEFIX_FUNNEL_WINDOW_LIMIT;
    const rows = eventLimitReached ? rawRows.slice(0, SITEFIX_FUNNEL_WINDOW_LIMIT) : rawRows;
    return aggregateFunnelRows(rows, eventLimitReached, null, testOrderIds);
  } catch (err: any) {
    const errorMessage = err?.message || String(err);
    console.warn('[SiteFixFunnelAttribution] Sync summary read failed:', errorMessage);
    return aggregateFunnelRows([], false, errorMessage);
  }
}

export async function getSiteFixFunnelAttributionSummaryAsync(
  d1Repo: D1RevenueRepository = D1RevenueRepository.getInstance()
): Promise<SiteFixFunnelAttributionSummary> {
  const shouldCache = !process.env.VITEST || process.env.ALLOW_D1_CACHE_IN_TEST === 'true';
  if (shouldCache && funnelAttributionCache && Date.now() < funnelAttributionCache.expiresAt) {
    return funnelAttributionCache.data;
  }

  if (inFlightSummaryPromise) {
    return inFlightSummaryPromise;
  }

  const generationAtStart = funnelAttributionGeneration;
  const executeSummary = async (): Promise<SiteFixFunnelAttributionSummary> => {
    if (d1Repo.isRemoteD1Configured() && isProduction() && !process.env.VITEST) {
      try {
        const [rawRows, testUni, testPay] = await Promise.all([
          d1Repo.query<{ payload_json?: string | null }>(
            'durable_events',
            `SELECT payload_json FROM durable_events WHERE event_type = ? AND created_at >= datetime('now', '-90 days') ORDER BY created_at DESC LIMIT ${SITEFIX_FUNNEL_WINDOW_LIMIT + 1}`,
            [SITEFIX_FUNNEL_EVENT_TYPE]
          ),
          d1Repo.query<{ id?: string }>(
            'universal_orders',
            `SELECT id FROM universal_orders WHERE is_test = 1 OR status IN ('TEST_CAPTURED', 'TEST_PAYMENT_CAPTURED') OR UPPER(COALESCE(metadata_json, '')) LIKE '%TEST_SANDBOX%'`,
            []
          ).catch(() => []),
          d1Repo.query<{ order_id?: string }>(
            'payment_orders',
            `SELECT order_id FROM payment_orders WHERE status IN ('TEST_CAPTURED', 'TEST_PAYMENT_CAPTURED') OR UPPER(COALESCE(notes_json, '')) LIKE '%TEST_SANDBOX%'`,
            []
          ).catch(() => [])
        ]);
        const testOrderIds = new Set<string>();
        for (const r of testUni) if (r?.id) testOrderIds.add(String(r.id).trim());
        for (const r of testPay) if (r?.order_id) testOrderIds.add(String(r.order_id).trim());
        const eventLimitReached = rawRows.length > SITEFIX_FUNNEL_WINDOW_LIMIT;
        const rows = eventLimitReached ? rawRows.slice(0, SITEFIX_FUNNEL_WINDOW_LIMIT) : rawRows;
        const result = aggregateFunnelRows(rows, eventLimitReached, null, testOrderIds);
        if (shouldCache && generationAtStart === funnelAttributionGeneration) {
          funnelAttributionCache = {
            data: result,
            expiresAt: Date.now() + 10 * 60 * 1000 // 10-minute cache
          };
        }
        return result;
      } catch (err: any) {
        const errorMessage = err?.message || String(err);
        console.warn('[SiteFixFunnelAttribution] Remote D1 summary read failed, falling back to local SQLite:', errorMessage);
        const fallback = getSiteFixFunnelAttributionSummarySync();
        return {
          ...fallback,
          persistenceWarning: buildPersistenceWarning(`D1 read failed (${errorMessage}); showing local fallback`)
        };
      }
    }
    const syncResult = getSiteFixFunnelAttributionSummarySync();
    if (shouldCache && !syncResult.persistenceWarning && generationAtStart === funnelAttributionGeneration) {
      funnelAttributionCache = {
        data: syncResult,
        expiresAt: Date.now() + 10 * 60 * 1000 // 10-minute cache
      };
    }
    return syncResult;
  };

  const currentPromise = executeSummary();
  inFlightSummaryPromise = currentPromise;
  try {
    return await currentPromise;
  } finally {
    if (inFlightSummaryPromise === currentPromise) {
      inFlightSummaryPromise = null;
    }
  }
}

export type CanonicalToolAnalyticsEventType =
  | 'calculator_used'
  | 'tool_scan_completed'
  | 'outbound_click';

export async function recordCanonicalToolAnalyticsEvent(params: {
  eventType: CanonicalToolAnalyticsEventType;
  channel: string;
  campaignId?: string | null;
  contentAssetId?: string | null;
  userIdentifier?: string | null;
  source?: string | null;
  refToken?: string | null;
  utmSource?: string | null;
  utmMedium?: string | null;
  utmCampaign?: string | null;
  utmContent?: string | null;
  url?: string | null;
  auditId?: string | null;
  isProbe?: boolean;
  metadata?: Record<string, any>;
}): Promise<{ recorded: boolean; eventId: string; storageStatus: 'PERSISTED_D1' | 'FALLBACK_LOCAL_ONLY' | 'WRITE_FAILED' }> {
  const eventId = `aevt_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
  const metadata = {
    source: sanitizeAttributionToken(params.source, 64) || 'web',
    r: sanitizeAttributionToken(params.refToken, 48) || null,
    utm_source: sanitizeAttributionToken(params.utmSource, 64) || null,
    utm_medium: sanitizeAttributionToken(params.utmMedium, 64) || null,
    utm_campaign: sanitizeAttributionToken(params.utmCampaign, 96) || null,
    utm_content: sanitizeAttributionToken(params.utmContent, 96) || null,
    url: params.url ? String(params.url).slice(0, 300) : null,
    auditId: sanitizeIdentityId(params.auditId, 120) || null,
    isProbe: Boolean(params.isProbe),
    ...(params.metadata && typeof params.metadata === 'object' ? params.metadata : {})
  };

  const sql = `
    INSERT INTO analytics_events (
      id, organization_id, business_id, campaign_id, content_asset_id,
      channel, event_type, user_identifier, revenue_inr, metadata_json, created_at
    ) VALUES (?, 'org_owner_primary', 'biz_platform_aro', ?, ?, ?, ?, ?, 0, ?, datetime('now'))
  `;
  const sqlParams = [
    eventId,
    params.campaignId || null,
    params.contentAssetId || null,
    String(params.channel || 'WEB_TOOL').slice(0, 64),
    params.eventType,
    params.userIdentifier ? String(params.userIdentifier).slice(0, 120) : null,
    JSON.stringify(metadata)
  ];

  const d1Repo = D1RevenueRepository.getInstance();
  const useRemoteD1 = d1Repo.isRemoteD1Configured() && isProduction() && !process.env.VITEST;

  if (useRemoteD1) {
    try {
      await d1Repo.executeWrite('analytics_events', sql, sqlParams);
      try {
        getDb().prepare(sql).run(...sqlParams);
      } catch {}
      return { recorded: true, eventId, storageStatus: 'PERSISTED_D1' };
    } catch {
      try {
        getDb().prepare(sql).run(...sqlParams);
        return { recorded: true, eventId, storageStatus: 'FALLBACK_LOCAL_ONLY' };
      } catch {
        return { recorded: false, eventId, storageStatus: 'WRITE_FAILED' };
      }
    }
  }

  try {
    getDb().prepare(sql).run(...sqlParams);
    return { recorded: true, eventId, storageStatus: 'FALLBACK_LOCAL_ONLY' };
  } catch {
    return { recorded: false, eventId, storageStatus: 'WRITE_FAILED' };
  }
}
