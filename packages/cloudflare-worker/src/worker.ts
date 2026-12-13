import { evaluateDealEligibility } from '../../shared/src/deal-eligibility.js';

export interface WorkerD1PreparedStatement {
  bind(...values: unknown[]): {
    first<T = Record<string, unknown>>(): Promise<T | null>;
    run(): Promise<unknown>;
  };
}

export interface WorkerD1Database {
  prepare(query: string): WorkerD1PreparedStatement;
}

export interface Env {
  BACKEND_URL: string;              // set in [vars] inside wrangler.toml
  CRON_PING_SECRET: string;         // set via `wrangler secret put CRON_PING_SECRET`
  TELEGRAM_WEBHOOK_SECRET?: string; // set via `wrangler secret put TELEGRAM_WEBHOOK_SECRET`
  TELEGRAM_BOT_TOKEN?: string;      // set via `wrangler secret put TELEGRAM_BOT_TOKEN`
  TELEGRAM_BOT_HTTP_API?: string;   // optional fallback alias for TELEGRAM_BOT_TOKEN
  EDGE_PUBLIC_DOMAIN?: string;      // optional custom domain route; workers.dev alone is REQUIRES_CUSTOM_DOMAIN_ROUTE
  DB?: WorkerD1Database;            // optional Cloudflare D1 binding for <50ms /go/:dealId edge redirect
  CLOUDFLARE_ACCOUNT_ID?: string;   // optional D1 REST fallback for /go/:dealId
  CLOUDFLARE_API_TOKEN?: string;    // optional D1 REST fallback for /go/:dealId
  CLOUDFLARE_D1_DATABASE_ID?: string; // optional D1 REST fallback for /go/:dealId
}

const NEVER_CACHE_PREFIXES = [
  '/go/',
  '/api/v1/owner/',
  '/api/v1/auth/',
  '/api/v1/payments/',
  '/api/v1/webhooks/',
  '/webhooks/'
];

export function isAllowedCuelinksTrackingUrl(rawUrl: string): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();
    return (
      host === 'clnk.in' ||
      host.endsWith('.clnk.in') ||
      host === 'linksredirect.com' ||
      host.endsWith('.linksredirect.com')
    );
  } catch {
    return false;
  }
}

function isNeverCachePath(pathname: string): boolean {
  if (NEVER_CACHE_PREFIXES.some((p) => pathname.startsWith(p))) return true;
  if (pathname.includes('/redirect')) return true;
  if (pathname === '/api/v1/public/amazon-redirect') return true;
  return false;
}

function isPublicSeoCachePath(pathname: string): boolean {
  if (isNeverCachePath(pathname)) return false;
  return (
    pathname === '/deals' ||
    pathname.startsWith('/deals/') ||
    pathname.startsWith('/vs/') ||
    pathname.startsWith('/best/') ||
    pathname === '/sitemap.xml'
  );
}

function timingSafeEqualString(a: string, b: string): boolean {
  const enc = new TextEncoder();
  const aBytes = enc.encode(a);
  const bBytes = enc.encode(b);
  if (aBytes.length !== bBytes.length) return false;
  let diff = 0;
  for (let i = 0; i < aBytes.length; i++) {
    diff |= aBytes[i] ^ bBytes[i];
  }
  return diff === 0;
}

async function handleTelegramEdgeWebhook(
  request: Request,
  env: Env,
  ctx?: Pick<ExecutionContext, 'waitUntil'>
): Promise<Response> {
  const expectedSecret = String(env.TELEGRAM_WEBHOOK_SECRET || '').trim();
  if (!expectedSecret) {
    return new Response(JSON.stringify({ ok: false, error: 'TELEGRAM_WEBHOOK_SECRET_MISSING' }), {
      status: 503,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }
    });
  }
  const providedSecret = String(request.headers.get('x-telegram-bot-api-secret-token') || '').trim();
  if (!providedSecret || !timingSafeEqualString(providedSecret, expectedSecret)) {
    return new Response(JSON.stringify({ ok: false, error: 'UNAUTHORIZED_TELEGRAM_WEBHOOK' }), {
      status: 401,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }
    });
  }

  const rawBody = await request.text();
  let update: Record<string, any> = {};
  try {
    update = rawBody ? JSON.parse(rawBody) : {};
  } catch {
    return new Response(JSON.stringify({ ok: false, error: 'INVALID_JSON' }), {
      status: 400,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }
    });
  }

  const backendBase = String(env.BACKEND_URL || '').replace(/\/$/, '');
  const forwardToBackend = async (edgeJoinApproved = false): Promise<{ ok: boolean; status: number }> => {
    if (!backendBase) return { ok: false, status: 503 };
    try {
      const headers: Record<string, string> = {
        'Content-Type': 'application/json',
        'X-Telegram-Bot-Api-Secret-Token': expectedSecret,
        'User-Agent': 'ai-marketing-edge-worker/1.0'
      };
      if (edgeJoinApproved) {
        headers['X-Edge-Join-Approved'] = '1';
      }
      const res = await fetch(`${backendBase}/api/v1/webhooks/telegram`, {
        method: 'POST',
        headers,
        body: rawBody || '{}',
        signal: AbortSignal.timeout(15000)
      });
      return { ok: res.ok, status: res.ok ? 200 : 502 };
    } catch {
      return { ok: false, status: 502 };
    }
  };

  // Fail-closed pre_checkout_query until real order/amount/currency/fulfillment validation exists
  if (update.pre_checkout_query?.id) {
    const botToken = String(env.TELEGRAM_BOT_TOKEN || env.TELEGRAM_BOT_HTTP_API || '').trim();
    if (botToken) {
      try {
        await fetch(`https://api.telegram.org/bot${botToken}/answerPreCheckoutQuery`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            pre_checkout_query_id: update.pre_checkout_query.id,
            ok: false,
            error_message: 'Checkout validation not enabled'
          }),
          signal: AbortSignal.timeout(4000)
        });
      } catch {}
    }
    const fwd = await forwardToBackend();
    if (!fwd.ok) {
      return new Response(JSON.stringify({ ok: false, error: 'BACKEND_FORWARD_FAILED' }), {
        status: fwd.status,
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }
      });
    }
    return new Response(JSON.stringify({ ok: true, fastAck: 'pre_checkout_query', checkoutEnabled: false }), {
      status: 200,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }
    });
  }

  // chat_join_request: send 3-button interest quiz to user_chat_id (fallback to from.id only if absent), check sendMessage ok before approving, and await backend forward
  if ((update.chat_join_request?.user_chat_id || update.chat_join_request?.from?.id) && update.chat_join_request?.chat?.id) {
    const botToken = String(env.TELEGRAM_BOT_TOKEN || env.TELEGRAM_BOT_HTTP_API || '').trim();
    const targetDmChatId = update.chat_join_request.user_chat_id ?? update.chat_join_request.from.id;
    const approveUserId = update.chat_join_request.from?.id ?? targetDmChatId;
    const chatId = update.chat_join_request.chat.id;
    let edgeApproved = false;
    if (botToken && targetDmChatId) {
      let quizSent = false;
      try {
        const sendQuizRes = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            chat_id: targetDmChatId,
            text: "Welcome! You're approved to join — what deals are you most interested in?",
            reply_markup: {
              inline_keyboard: [
                [{ text: '✨ Skincare & Serums', callback_data: `quiz_join:skincare:${chatId}` }],
                [{ text: '💻 Tech & Laptops', callback_data: `quiz_join:tech:${chatId}` }],
                [{ text: '⚡ Skip & Join Now', callback_data: `quiz_join:skip:${chatId}` }]
              ]
            }
          }),
          signal: AbortSignal.timeout(4000)
        });
        const qJson: any = await sendQuizRes.json().catch(() => ({}));
        quizSent = Boolean(sendQuizRes.ok && qJson?.ok !== false);
      } catch {}
      if (quizSent && approveUserId) {
        try {
          const approveRes = await fetch(`https://api.telegram.org/bot${botToken}/approveChatJoinRequest`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chat_id: chatId, user_id: approveUserId }),
            signal: AbortSignal.timeout(4000)
          });
          const aJson: any = await approveRes.json().catch(() => ({}));
          edgeApproved = Boolean(approveRes.ok && aJson?.ok !== false);
        } catch {}
      }
    }
    const fwd = await forwardToBackend(edgeApproved);
    if (!fwd.ok) {
      return new Response(JSON.stringify({ ok: false, error: 'BACKEND_FORWARD_FAILED' }), {
        status: fwd.status,
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }
      });
    }
    return new Response(JSON.stringify({ ok: true, fastAck: 'chat_join_request', edgeApproved }), {
      status: 200,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }
    });
  }

  // Standard updates: await backend forwarding so Telegram retries reliably on 502/503
  const fwd = await forwardToBackend();
  if (!fwd.ok) {
    return new Response(JSON.stringify({ ok: false, error: 'BACKEND_FORWARD_FAILED' }), {
      status: fwd.status,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }
    });
  }
  return new Response(JSON.stringify({ ok: true, forwarded: true }), {
    status: 200,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }
  });
}

async function queryD1RestFirst(
  env: Env,
  sql: string,
  params: unknown[]
): Promise<Record<string, unknown> | null> {
  const accountId = String(env.CLOUDFLARE_ACCOUNT_ID || '').trim();
  const apiToken = String(env.CLOUDFLARE_API_TOKEN || '').trim();
  const databaseId = String(env.CLOUDFLARE_D1_DATABASE_ID || '').trim();
  if (!accountId || !apiToken || !databaseId) return null;
  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/d1/database/${encodeURIComponent(databaseId)}/query`;
  const res = await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    body: JSON.stringify({ sql, params }),
    signal: AbortSignal.timeout(3000)
  });
  if (!res.ok) return null;
  const payload = (await res.json()) as {
    success?: boolean;
    result?: Array<{ results?: Array<Record<string, unknown>> }>;
  };
  if (payload?.success === false) return null;
  const rows = payload?.result?.[0]?.results;
  return Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
}

async function executeD1RestWrite(env: Env, sql: string, params: unknown[]): Promise<void> {
  const accountId = String(env.CLOUDFLARE_ACCOUNT_ID || '').trim();
  const apiToken = String(env.CLOUDFLARE_API_TOKEN || '').trim();
  const databaseId = String(env.CLOUDFLARE_D1_DATABASE_ID || '').trim();
  if (!accountId || !apiToken || !databaseId) return;
  const endpoint = `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/d1/database/${encodeURIComponent(databaseId)}/query`;
  await fetch(endpoint, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${apiToken}`,
      'Content-Type': 'application/json',
      Accept: 'application/json'
    },
    body: JSON.stringify({ sql, params }),
    signal: AbortSignal.timeout(4000)
  });
}

async function logEdgeClickAsync(
  env: Env,
  record: {
    clickId: string;
    dealId: string;
    placementId: string;
    destinationUrl: string;
    referrer: string;
    userAgent: string;
    merchant: string;
    category: string;
  }
): Promise<void> {
  const referralId = `ref_edge_${record.clickId}`;
  const eventId = `evt_${record.clickId}`;
  const deviceClass = /mobile|android|iphone|ipad/i.test(record.userAgent) ? 'MOBILE' : 'DESKTOP';

  const insertReferralSql = `
    INSERT OR IGNORE INTO referrals (
      id, click_id, destination_url, organization_id, offer_id, partner_id,
      ip, user_agent, referer, placement, device_class, created_at
    ) VALUES (?, ?, ?, 'org_owner_primary', ?, 'partner_cuelinks', 'edge', ?, ?, ?, ?, datetime('now'))
  `;
  const referralParams = [
    referralId,
    record.clickId,
    record.destinationUrl,
    record.dealId,
    record.userAgent.slice(0, 200),
    record.referrer.slice(0, 200),
    record.placementId,
    deviceClass
  ];

  const insertClickSql = `
    INSERT INTO referral_click_events (
      id, referral_id, click_id, organization_id, offer_id, partner_id,
      placement, source, medium, campaign, keyword, referrer, device_class, destination_url, created_at
    ) VALUES (?, ?, ?, 'org_owner_primary', ?, 'partner_cuelinks', ?, 'cloudflare_edge', 'edge_redirect', ?, ?, ?, ?, ?, datetime('now'))
  `;
  const clickParams = [
    eventId,
    referralId,
    record.clickId,
    record.dealId,
    record.placementId,
    record.category.slice(0, 64),
    record.merchant.slice(0, 64),
    record.referrer.slice(0, 200),
    deviceClass,
    record.destinationUrl
  ];

  try {
    if (env.DB) {
      await env.DB.prepare(insertReferralSql).bind(...referralParams).run().catch(() => {});
      await env.DB.prepare(insertClickSql).bind(...clickParams).run();
      return;
    }
    await executeD1RestWrite(env, insertReferralSql, referralParams).catch(() => {});
    await executeD1RestWrite(env, insertClickSql, clickParams);
  } catch {
    // Fallback to durable_events if referrals FK constraints prevent direct click insert
    try {
      const durableSql = `
        INSERT OR IGNORE INTO durable_events (id, event_type, entity_id, payload_json, created_at)
        VALUES (?, 'EDGE_AFFILIATE_CLICK', ?, ?, datetime('now'))
      `;
      const durableParams = [
        eventId,
        record.dealId,
        JSON.stringify({
          clickId: record.clickId,
          placementId: record.placementId,
          destinationUrl: record.destinationUrl,
          merchant: record.merchant,
          category: record.category
        })
      ];
      if (env.DB) {
        await env.DB.prepare(durableSql).bind(...durableParams).run();
      } else {
        await executeD1RestWrite(env, durableSql, durableParams);
      }
    } catch {}
  }
}

async function handleEdgeDealRedirect(
  request: Request,
  env: Env,
  ctx: Pick<ExecutionContext, 'waitUntil'> | undefined,
  rawDealId: string
): Promise<Response> {
  const url = new URL(request.url);
  const dealId = decodeURIComponent(rawDealId || '').trim();
  const backendBase = String(env.BACKEND_URL || '').replace(/\/$/, '');

  const buildFallbackResponse = (reason: string): Response => {
    if (!backendBase) {
      return new Response(JSON.stringify({ ok: false, error: reason }), {
        status: 503,
        headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }
      });
    }
    const fallbackUrl = `${backendBase}/api/v1/public/deals/${encodeURIComponent(dealId)}/redirect${url.search}`;
    return new Response(null, {
      status: 302,
      headers: {
        Location: fallbackUrl,
        'Cache-Control': 'no-store',
        'X-Edge-Redirect': `fallback:${reason}`
      }
    });
  };

  if (!dealId || !/^[a-zA-Z0-9._-]{1,120}$/.test(dealId)) {
    return new Response(JSON.stringify({ ok: false, error: 'INVALID_DEAL_ID' }), {
      status: 400,
      headers: { 'content-type': 'application/json', 'cache-control': 'no-store' }
    });
  }

  const hasD1Binding = Boolean(env.DB);
  const hasD1Rest = Boolean(
    String(env.CLOUDFLARE_ACCOUNT_ID || '').trim() &&
      String(env.CLOUDFLARE_API_TOKEN || '').trim() &&
      String(env.CLOUDFLARE_D1_DATABASE_ID || '').trim()
  );
  if (!hasD1Binding && !hasD1Rest) {
    return buildFallbackResponse('d1_unconfigured');
  }

  let dealRow: Record<string, unknown> | null = null;
  const lookupSql = `
    SELECT id, affiliate_url, product_url, merchant, category, availability, product_verified, affiliate_verified,
           current_price_inr, is_monetizable, verification_status, last_verified_at, expiry_date
    FROM public_deals
    WHERE id = ? OR slug = ?
    LIMIT 1
  `;
  try {
    if (env.DB) {
      dealRow = await env.DB.prepare(lookupSql).bind(dealId, dealId).first();
    } else {
      dealRow = await queryD1RestFirst(env, lookupSql, [dealId, dealId]);
    }
  } catch {
    return buildFallbackResponse('d1_lookup_error');
  }

  const storedAffiliateUrl = String(dealRow?.affiliate_url || '').trim();
  if (!dealRow || !storedAffiliateUrl || !isAllowedCuelinksTrackingUrl(storedAffiliateUrl)) {
    return buildFallbackResponse('deal_or_tracking_unavailable');
  }

  // Fail-closed publication & 7-day freshness gates at the edge via shared eligibility helper
  const eligibility = evaluateDealEligibility(dealRow, { requireProdFlags: true });
  if (!eligibility.eligible) {
    if (eligibility.reason === 'DEAL_EXPIRED') {
      return buildFallbackResponse('deal_expired');
    }
    if (eligibility.reason === 'DEAL_STALE_UNVERIFIED' || eligibility.reason === 'DEAL_LAST_VERIFIED_MISSING') {
      return buildFallbackResponse('deal_stale_unverified');
    }
    return buildFallbackResponse('deal_not_publishable');
  }

  const rawPlacement =
    url.searchParams.get('placement_id') ||
    url.searchParams.get('placement') ||
    'edge_go';
  const placementId =
    String(rawPlacement || 'edge_go')
      .replace(/[^a-zA-Z0-9_-]/g, '_')
      .slice(0, 50) || 'edge_go';
  const randHex =
    typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
      ? crypto.randomUUID().replace(/-/g, '').slice(0, 14)
      : Math.random().toString(36).slice(2, 14);
  const clickId = `clk_edge_${randHex}`.slice(0, 50);

  let finalTargetUrl: URL;
  try {
    finalTargetUrl = new URL(storedAffiliateUrl);
    finalTargetUrl.searchParams.set('subid', clickId);
    finalTargetUrl.searchParams.set('subid5', placementId);
  } catch {
    return buildFallbackResponse('invalid_tracking_url');
  }

  const finalHref = finalTargetUrl.toString();
  if (!isAllowedCuelinksTrackingUrl(finalHref)) {
    return buildFallbackResponse('disallowed_tracking_domain');
  }

  const logPromise = logEdgeClickAsync(env, {
    clickId,
    dealId: String(dealRow.id || dealId),
    placementId,
    destinationUrl: finalHref,
    referrer: request.headers.get('referer') || '',
    userAgent: request.headers.get('user-agent') || '',
    merchant: String(dealRow.merchant || 'Merchant'),
    category: String(dealRow.category || 'Deals')
  });
  if (ctx?.waitUntil) {
    ctx.waitUntil(logPromise);
  } else {
    void logPromise;
  }

  return new Response(null, {
    status: 302,
    headers: {
      Location: finalHref,
      'Cache-Control': 'no-store',
      'X-Edge-Redirect': 'hit',
      'X-Click-Id': clickId
    }
  });
}

export async function handleWorkerFetch(
  request: Request,
  env: Env,
  ctx?: Pick<ExecutionContext, 'waitUntil'>
): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === '/health') {
    const edgeSeoProxyingStatus = String(env.EDGE_PUBLIC_DOMAIN || '').trim()
      ? 'ACTIVE_CUSTOM_DOMAIN'
      : 'REQUIRES_CUSTOM_DOMAIN_ROUTE';
    return new Response(
      JSON.stringify({ status: 'ok', worker: 'ai-marketing-cron-worker', edgeSeoProxyingStatus }),
      { headers: { 'content-type': 'application/json' } }
    );
  }

  // 0. <50ms Edge Affiliate Redirect (GET /go/:dealId) — serves pre-converted Cuelinks URL directly from D1 without waking Render
  const edgeGoMatch = url.pathname.match(/^\/go\/([^/]+)\/?$/);
  if (edgeGoMatch && (request.method === 'GET' || request.method === 'HEAD')) {
    return handleEdgeDealRedirect(request, env, ctx, edgeGoMatch[1]);
  }

  // 1. Edge Telegram webhook ingress
  if ((url.pathname === '/webhooks/telegram' || url.pathname === '/api/v1/webhooks/telegram') && request.method === 'POST') {
    return handleTelegramEdgeWebhook(request, env, ctx);
  }

  // 2. Robots.txt at edge so Googlebot never hits sleeping Render Disallow: /
  if (url.pathname === '/robots.txt' && request.method === 'GET') {
    const robotsBody = [
      'User-agent: *',
      'Allow: /',
      'Disallow: /api/v1/owner/',
      'Disallow: /api/v1/auth/',
      `Sitemap: ${url.origin}/sitemap.xml`
    ].join('\n');
    return new Response(robotsBody, {
      status: 200,
      headers: {
        'content-type': 'text/plain; charset=utf-8',
        'cache-control': 'public, max-age=300, stale-while-revalidate=900'
      }
    });
  }

  const backendBase = String(env.BACKEND_URL || '').replace(/\/$/, '');

  // 3. Never cache owner, auth, payment, or redirect routes
  if (isNeverCachePath(url.pathname)) {
    if (!backendBase) {
      return new Response('BACKEND_URL_NOT_CONFIGURED', { status: 503 });
    }
    const upstreamRes = await fetch(`${backendBase}${url.pathname}${url.search}`, {
      method: request.method,
      headers: request.headers,
      body: request.method !== 'GET' && request.method !== 'HEAD' ? request.body : undefined,
      redirect: 'manual'
    });
    const resHeaders = new Headers(upstreamRes.headers);
    resHeaders.set('cache-control', 'no-store');
    return new Response(upstreamRes.body, {
      status: upstreamRes.status,
      headers: resHeaders
    });
  }

  // 4. Public read-only SEO edge cache (/deals, /vs/*, /best/*, /sitemap.xml)
  if (request.method === 'GET' && isPublicSeoCachePath(url.pathname)) {
    const edgeCache = typeof caches !== 'undefined' ? (caches as any).default : null;
    const cacheKey = new Request(url.toString(), { method: 'GET' });
    if (edgeCache) {
      const cached = await edgeCache.match(cacheKey);
      if (cached) return cached;
    }
    if (!backendBase) {
      return new Response('BACKEND_URL_NOT_CONFIGURED', { status: 503 });
    }
    const upstreamRes = await fetch(`${backendBase}${url.pathname}${url.search}`, {
      method: 'GET',
      headers: {
        Accept: request.headers.get('accept') || 'text/html,application/xml',
        'User-Agent': request.headers.get('user-agent') || 'ai-marketing-edge-worker/1.0'
      }
    });
    const headers = new Headers(upstreamRes.headers);
    if (upstreamRes.status === 200) {
      headers.set('cache-control', 'public, max-age=120, stale-while-revalidate=600');
    } else {
      headers.set('cache-control', 'no-store');
    }
    const responseToReturn = new Response(upstreamRes.body, {
      status: upstreamRes.status,
      headers
    });
    if (edgeCache && upstreamRes.status === 200) {
      const clone = responseToReturn.clone();
      if (ctx?.waitUntil) ctx.waitUntil(edgeCache.put(cacheKey, clone));
      else await edgeCache.put(cacheKey, clone);
    }
    return responseToReturn;
  }

  return new Response('Not found', { status: 404 });
}

export const DUE_DISPATCH_CRON = '*/30 * * * *';
export const TWICE_DAILY_CRON = '30 3,15 * * *';

export interface ScheduledDispatchResult {
  mode: 'DUE_DISPATCH' | 'TWICE_DAILY_CYCLE';
  ok: boolean;
  status?: number;
  dispatched?: boolean;
  reason?: string;
}

export async function runDueDispatchTick(env: Env): Promise<ScheduledDispatchResult> {
  if (!env.CRON_PING_SECRET) {
    console.error('[CRON WORKER] CRON_PING_SECRET not set — aborting due-dispatch tick');
    return { mode: 'DUE_DISPATCH', ok: false, reason: 'CRON_PING_SECRET_MISSING' };
  }
  if (!env.BACKEND_URL) {
    console.error('[CRON WORKER] BACKEND_URL not set — aborting due-dispatch tick');
    return { mode: 'DUE_DISPATCH', ok: false, reason: 'BACKEND_URL_MISSING' };
  }

  const startMs = Date.now();
  const dueUrl = `${env.BACKEND_URL.replace(/\/$/, '')}/api/v1/cron/worker/due-dispatch?budgetMs=20000&maxJobs=2`;
  try {
    const res = await fetch(dueUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Cron-Secret': env.CRON_PING_SECRET,
        'User-Agent': 'ai-marketing-cron-worker/1.0',
        'X-Worker-Scheduled': 'true'
      },
      body: JSON.stringify({
        triggerSource: 'CLOUDFLARE_CRON',
        scheduledAt: new Date().toISOString(),
        cronExpression: DUE_DISPATCH_CRON
      }),
      signal: AbortSignal.timeout(25000)
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      console.warn(
        `[CRON WORKER] Due-dispatch tick returned ${res.status} in ${Date.now() - startMs}ms: ${errText.substring(0, 200)}`
      );
      return { mode: 'DUE_DISPATCH', ok: false, status: res.status, reason: `HTTP_${res.status}` };
    }

    const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const dispatched = Boolean(body?.dispatched);
    const reason = typeof body?.reason === 'string' ? body.reason : (dispatched ? 'DUE_WORK_DISPATCHED' : 'NO_WORK_DUE');
    if (dispatched) {
      console.log(
        `[CRON WORKER] Due-dispatch executed work in ${Date.now() - startMs}ms: jobs=${body?.jobsExecutedCount ?? 0}, completed=${JSON.stringify(body?.completedWorkflowIds ?? [])}, partial=${JSON.stringify(body?.partialWorkflowIds ?? [])}`
      );
    }
    return { mode: 'DUE_DISPATCH', ok: true, status: res.status, dispatched, reason };
  } catch (err: unknown) {
    const error = err as { name?: string; message?: string };
    console.warn(`[CRON WORKER] Due-dispatch tick exception: ${error?.name || 'Error'}: ${error?.message || 'unknown'}`);
    return { mode: 'DUE_DISPATCH', ok: false, reason: error?.message || 'FETCH_ERROR' };
  }
}

export async function handleWorkerScheduled(
  event: Pick<ScheduledEvent, 'cron'> & { scheduledTime?: number },
  env: Env
): Promise<ScheduledDispatchResult> {
  if (event?.cron === DUE_DISPATCH_CRON) {
    return runDueDispatchTick(env);
  }
  await runCycle(env);
  return { mode: 'TWICE_DAILY_CYCLE', ok: true, dispatched: true, reason: 'TWICE_DAILY_CYCLE_COMPLETE' };
}

export default {
  // HTTP handler — for health-checks, Telegram edge webhook ingress & public SEO edge cache
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handleWorkerFetch(request, env, ctx);
  },

  // Scheduled handler — routes `*/30 * * * *` to lightweight due-dispatch and `30 3,15 * * *` to twice-daily warmup + drain
  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(handleWorkerScheduled(event, env).then(() => undefined));
  }
};

async function runCycle(env: Env): Promise<void> {
  const startMs = Date.now();
  console.log(`[CRON WORKER] Wake triggered at ${new Date().toISOString()}`);

  if (!env.CRON_PING_SECRET) {
    console.error('[CRON WORKER] CRON_PING_SECRET not set — aborting to prevent unauthorized calls');
    return;
  }

  if (!env.BACKEND_URL) {
    console.error('[CRON WORKER] BACKEND_URL not set — aborting');
    return;
  }

  const pingUrl = `${env.BACKEND_URL.replace(/\/$/, '')}/api/v1/cron/ping`;
  const claimUrl = `${env.BACKEND_URL.replace(/\/$/, '')}/api/v1/cron/worker/claim-and-run`;

  // Step 1: Cold-start resilient warmup & heartbeat ping (100s timeout >= 90s + 1 automatic retry after 2s on 502/503/504/timeout)
  let response: Response | null = null;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      response = await fetch(pingUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Cron-Secret': env.CRON_PING_SECRET,
          'User-Agent': 'ai-marketing-cron-worker/1.0'
        },
        body: JSON.stringify({
          triggerSource: 'CLOUDFLARE_CRON',
          scheduledAt: new Date().toISOString(),
          cronExpression: '30 3,15 * * *',
          attempt
        }),
        signal: AbortSignal.timeout(100000)
      });

      if (response.ok || (response.status !== 502 && response.status !== 503 && response.status !== 504)) {
        break;
      }
      console.warn(`[CRON WORKER] Warmup ping attempt ${attempt} returned ${response.status}; retrying in 2s...`);
    } catch (err: unknown) {
      const error = err as { name?: string; message?: string };
      console.warn(`[CRON WORKER] Warmup ping attempt ${attempt} failed (${error?.name || 'Error'}: ${error?.message || 'unknown'})`);
      if (attempt === 2) {
        console.error(`[CRON WORKER] Backend warmup failed after ${Date.now() - startMs}ms — next scheduled wake will retry.`);
        return;
      }
    }
    if (attempt === 1) {
      await new Promise(resolve => setTimeout(resolve, 2000));
    }
  }

  const elapsed = Date.now() - startMs;
  if (!response) return;

  if (response.ok) {
    const body = await response.json() as Record<string, unknown>;
    console.log(
      `[CRON WORKER] Fast ping accepted in ${elapsed}ms:`,
      JSON.stringify(body).substring(0, 500)
    );

    // Step 2: Bounded Queue Drain (container is now warm)
    try {
      const drainUrl = `${claimUrl}?budgetMs=25000&maxJobs=8`;
      const claimStart = Date.now();
      const claimRes = await fetch(drainUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Cron-Secret': env.CRON_PING_SECRET,
          'User-Agent': 'ai-marketing-cron-worker/1.0'
        },
        signal: AbortSignal.timeout(50000)
      });
      const elapsedClaim = Date.now() - claimStart;
      if (claimRes.ok) {
        const claimBody = await claimRes.json() as Record<string, unknown>;
        const jobsExecuted = typeof claimBody.jobsExecutedCount === 'number'
          ? claimBody.jobsExecutedCount
          : (Array.isArray(claimBody.executedJobs) ? claimBody.executedJobs.length : 0);
        console.log(`[CRON WORKER] Drain completed: status=${claimRes.status}, claimed=${claimBody.claimed}, jobsExecuted=${jobsExecuted}, elapsed=${claimBody.elapsedMs ?? elapsedClaim}ms`);

        // Step 3: Separate non-fatal bounded System Doctor maintenance only when idle & stale
        if (claimBody.doctorMaintenanceDue === true) {
          try {
            const recoverUrl = `${env.BACKEND_URL.replace(/\/$/, '')}/api/v1/cron/recover`;
            const recoverRes = await fetch(recoverUrl, {
              method: 'POST',
              headers: {
                'Content-Type': 'application/json',
                'X-Cron-Secret': env.CRON_PING_SECRET,
                'User-Agent': 'ai-marketing-cron-worker/1.0'
              },
              body: JSON.stringify({ systemDoctorOnly: true }),
              signal: AbortSignal.timeout(12000)
            });
            console.log(`[CRON WORKER] Bounded maintenance completed: status=${recoverRes.status}`);
          } catch (recoverErr: any) {
            console.warn(`[CRON WORKER] Bounded maintenance non-fatal error: ${recoverErr?.message || 'unknown'}`);
          }
        }
      } else {
        const errTxt = await claimRes.text();
        console.error(`[CRON WORKER] Drain failed: status=${claimRes.status}, in ${elapsedClaim}ms: ${errTxt.substring(0, 300)}`);
      }
    } catch (claimErr: any) {
      console.warn(`[CRON WORKER] Drain loop exception: ${claimErr?.message}`);
    }
  } else {
    const text = await response.text();
    console.error(
      `[CRON WORKER] Backend returned ${response.status} in ${elapsed}ms:`,
      text.substring(0, 200)
    );
  }
}
