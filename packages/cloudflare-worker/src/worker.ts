export interface Env {
  BACKEND_URL: string;              // set in [vars] inside wrangler.toml
  CRON_PING_SECRET: string;         // set via `wrangler secret put CRON_PING_SECRET`
  TELEGRAM_WEBHOOK_SECRET?: string; // set via `wrangler secret put TELEGRAM_WEBHOOK_SECRET`
  TELEGRAM_BOT_TOKEN?: string;      // set via `wrangler secret put TELEGRAM_BOT_TOKEN`
  TELEGRAM_BOT_HTTP_API?: string;   // optional fallback alias for TELEGRAM_BOT_TOKEN
  EDGE_PUBLIC_DOMAIN?: string;      // optional custom domain route; workers.dev alone is REQUIRES_CUSTOM_DOMAIN_ROUTE
}

const NEVER_CACHE_PREFIXES = [
  '/api/v1/owner/',
  '/api/v1/auth/',
  '/api/v1/payments/',
  '/api/v1/webhooks/',
  '/webhooks/'
];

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
  if (!providedSecret || providedSecret !== expectedSecret) {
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

export default {
  // HTTP handler — for health-checks, Telegram edge webhook ingress & public SEO edge cache
  async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
    return handleWorkerFetch(request, env, ctx);
  },

  // Scheduled handler — fires twice daily at 03:30 & 15:30 UTC (09:00 & 21:00 IST) via `30 3,15 * * *`
  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(runCycle(env));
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
