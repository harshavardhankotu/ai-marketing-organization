import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { serve } from '@hono/node-server';
import { serveStatic } from '@hono/node-server/serve-static';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';
import { apiRouter } from './routes/api.js';
import { seedDatabase } from './db/seed.js';
import {
  validateProductionSecrets,
  loadLocalEnvFile,
  sanitizeProcessEnvSecrets,
  isProduction,
  getTrustedPublicSiteUrl,
  getCanonicalBaseUrl,
  getConsumerSiteName,
  isExcludedPreviewOrCrawlerSignal
} from './config/env.js';
import { resolveShortAttributionCode, type ShortAttributionCode } from '@ai-marketing/shared';
import { initOwnerEnvIntake } from './config/owner-env-intake.js';
import { DailyMarketResearchScheduler } from './scheduler/daily-research-scheduler.js';
import { UnifiedQuotaService } from './quota/unified-quota-service.js';
import { getTrustedClientIp } from './security/client-ip.js';
import { D1Client } from './db/d1-client.js';

// Safely load local .env or .env.local if present and strip accidental surrounding quotes/whitespace
loadLocalEnvFile();
sanitizeProcessEnvSecrets();

// Initialize owner intake from environment variables if present (Step 5)
try {
  const envIntakeRes = initOwnerEnvIntake();
  if (envIntakeRes.initialized) {
    console.log('✅ Owner intake successfully validated and initialized from environment variables.');
  } else if (envIntakeRes.validation.missingFields.length > 0) {
    console.log(`ℹ️ Owner intake not initialized (missing env vars: ${envIntakeRes.validation.missingFields.join(', ')})`);
  }
} catch (err: any) {
  console.warn('⚠️ Could not initialize owner intake at boot:', err.message);
}

// Enforce production secret validation
try {
  validateProductionSecrets();
} catch (err: any) {
  console.warn(`\n⚠️ CONFIGURATION WARNING: ${err.message}\nAI generation and autonomous research will be inactive until valid credentials are added.\n`);
  if (process.env.STRICT_SECRET_EXIT === 'true') {
    process.exit(1);
  }
}

const app = new Hono();

// Enable credentialed CORS with strict exact-match allowlisted origins (no wildcard, no loose substring matching)
app.use('*', cors({
  origin: (requestOrigin, c) => {
    if (!requestOrigin) return null;

    // 1. Explicitly configured frontend origins via FRONTEND_ORIGIN (evaluated dynamically)
    const allowedFrontendOrigins = (process.env.FRONTEND_ORIGIN || '')
      .split(',')
      .map(s => s.trim())
      .filter(Boolean);

    if (allowedFrontendOrigins.includes(requestOrigin)) {
      return requestOrigin;
    }

    // 2. Exact known production Render & Firebase Hosting frontend origins
    if (
      requestOrigin === 'https://ai-marketing-organization.onrender.com' ||
      requestOrigin === 'https://gen-lang-client-0916255372.web.app' ||
      requestOrigin === 'https://gen-lang-client-0916255372.firebaseapp.com'
    ) {
      return requestOrigin;
    }

    // 3. Local development & AI Studio preview origins strictly allowed only in non-production
    if (process.env.NODE_ENV !== 'production') {
      try {
        const parsed = new URL(requestOrigin);
        if (
          (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
          (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname.endsWith('.run.app'))
        ) {
          return requestOrigin;
        }
      } catch {}
    }

    // Strictly reject all other origins — never dynamically trust substring matches or host headers
    return null;
  },
  credentials: true,
  allowMethods: ['GET', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
  allowHeaders: [
    'Content-Type',
    'Authorization',
    'x-api-key',
    'x-owner-api-key',
    'x-owner-session',
    'x-organization-id',
    'x-business-id',
    'x-user-id',
    'x-test-mode',
    'bypass-tunnel-reminder'
  ],
  exposeHeaders: ['Set-Cookie']
}));

// Pre-launch security headers middleware (HSTS, nosniff, Referrer-Policy, CSP, COEP)
app.use('*', async (c, next) => {
  const csp = [
    "default-src 'self'",
    "script-src 'self' 'unsafe-inline' https://checkout.razorpay.com https://*.razorpay.com",
    "frame-src 'self' https://api.razorpay.com https://checkout.razorpay.com https://*.razorpay.com https://www.youtube.com https://www.youtube-nocookie.com",
    "child-src 'self' https://api.razorpay.com https://checkout.razorpay.com https://*.razorpay.com https://www.youtube.com https://www.youtube-nocookie.com",
    "connect-src 'self' https://api.razorpay.com https://checkout.razorpay.com https://lumberjack.razorpay.com https://*.razorpay.com",
    "img-src 'self' data: https: https://*.razorpay.com",
    "style-src 'self' 'unsafe-inline' https:",
    "font-src 'self' data: https:",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'self'"
  ].join('; ');

  const cspReportOnly = [
    "default-src 'self'",
    "script-src 'self' https://checkout.razorpay.com https://*.razorpay.com",
    "frame-src 'self' https://api.razorpay.com https://checkout.razorpay.com https://*.razorpay.com https://www.youtube.com https://www.youtube-nocookie.com",
    "child-src 'self' https://api.razorpay.com https://checkout.razorpay.com https://*.razorpay.com https://www.youtube.com https://www.youtube-nocookie.com",
    "connect-src 'self' https://api.razorpay.com https://checkout.razorpay.com https://lumberjack.razorpay.com https://*.razorpay.com",
    "img-src 'self' data: https: https://*.razorpay.com",
    "style-src 'self' 'unsafe-inline' https:",
    "font-src 'self' data: https:",
    "object-src 'none'",
    "base-uri 'self'",
    "frame-ancestors 'self'"
  ].join('; ');

  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
  c.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  c.header('Cross-Origin-Embedder-Policy', 'unsafe-none');
  c.header('Content-Security-Policy', csp);
  c.header('Content-Security-Policy-Report-Only', cspReportOnly);

  await next();

  c.header('X-Content-Type-Options', 'nosniff');
  c.header('Referrer-Policy', 'strict-origin-when-cross-origin');
  c.header('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  c.header('Cross-Origin-Embedder-Policy', 'unsafe-none');
  const effectiveCsp = c.req.path.startsWith('/og/')
    ? "default-src 'none'; style-src 'unsafe-inline'"
    : csp;
  c.header('Content-Security-Policy', effectiveCsp);
  c.header('Content-Security-Policy-Report-Only', cspReportOnly);
});

// Request Logger
app.use('*', async (c, next) => {
  const start = Date.now();
  await next();
  const ms = Date.now() - start;
  console.log(`[HTTP] ${c.req.method} ${c.req.path} - ${c.res.status} (${ms}ms)`);
});

// Health endpoint for stability verification (Zero D1 reads, < 10ms)
app.get('/api/health', (c) => {
  return c.json({
    status: 'ok',
    service: 'ai-marketing-organization'
  });
});

// Decouple all foreground public storefront SSR, /go/* money-path, SiteFix, and owner routes
// from background cron D1 read caps (only background cron worker/trigger/recover routes consume background budget)
app.use('*', async (c, next) => {
  const reqPath = c.req.path || '';
  const isBackgroundCronPath =
    reqPath.includes('/cron/worker/') ||
    reqPath.endsWith('/cron/trigger') ||
    reqPath.endsWith('/cron/recover');
  if (isBackgroundCronPath) {
    return await next();
  }
  return await D1Client.getInstance().runAsForegroundRequest(() => next());
});

// Mount domain routes under /api/v1
app.route('/api/v1', apiRouter);

// Top-level /owner/* routing: forwarded to /api/v1/owner/* so owner authentication is strictly enforced
app.all('/owner/*', async (c) => {
  const targetPath = '/api/v1' + c.req.path;
  const newReq = new Request(new URL(targetPath, c.req.url).toString(), {
    method: c.req.method,
    headers: c.req.raw.headers,
    body: ['GET', 'HEAD'].includes(c.req.method) ? undefined : await c.req.raw.clone().blob()
  });
  return app.fetch(newReq);
});
app.all('/owner', (c) => c.redirect('/owner/status', 302));

// Top-level /workflows/first-customer route forwarding strictly to FirstCustomerStateMachine endpoint
app.all('/workflows/first-customer', async (c) => {
  const targetUrl = new URL('/api/v1/workflows/first-customer', c.req.url);
  return app.fetch(new Request(targetUrl.toString(), {
    method: c.req.method,
    headers: c.req.raw.headers,
    body: ['GET', 'HEAD'].includes(c.req.method) ? undefined : await c.req.raw.clone().blob()
  }));
});

// Top-level /webhooks/* forwarding to /api/v1/webhooks/* (e.g. Razorpay webhook endpoint)
app.all('/webhooks/*', async (c) => {
  const targetPath = '/api/v1' + c.req.path;
  const newReq = new Request(new URL(targetPath, c.req.url).toString(), {
    method: c.req.method,
    headers: c.req.raw.headers,
    body: ['GET', 'HEAD'].includes(c.req.method) ? undefined : await c.req.raw.clone().blob()
  });
  return app.fetch(newReq);
});

// Top-level public calculator, site audit tool and capabilities routing
app.get('/tools/site-audit', async (c) => {
  const { renderSiteAuditPage } = await import('./tools/site-audit/site-audit-page.js');
  const { ExperimentEngine, STOREFRONT_SITEFIX_CTA_EXP_ID } = await import('./experiments/experiment-engine.js');
  const { OwnerAuthService } = await import('./auth/owner-auth.js');
  const {
    extractSiteFixAttribution,
    classifySiteFixProbe,
    recordToolVisitSession
  } = await import('./tools/site-audit/sitefix-funnel-attribution.js');
  const visitorKey = c.req.header('x-forwarded-for') || c.req.header('user-agent') || 'site-audit';
  const assignment = ExperimentEngine.assignStorefrontVariant(STOREFRONT_SITEFIX_CTA_EXP_ID, visitorKey);
  const attr = extractSiteFixAttribution({
    query: (name) => c.req.query(name),
    header: (name) => c.req.header(name),
    fallbackSource: 'web'
  });
  const ownerToken = OwnerAuthService.extractTokenFromHeaders((name) => c.req.header(name));
  const isOwnerSession = Boolean(ownerToken && (await OwnerAuthService.getInstance().validateTokenAsync(ownerToken)));
  const allowSandbox = c.req.query('sandbox') === '1' || isOwnerSession;
  const probe = classifySiteFixProbe(c);
  await recordToolVisitSession({
    source: attr.source,
    utmSource: attr.utmSource,
    utmMedium: attr.utmMedium,
    utmCampaign: attr.utmCampaign,
    utmContent: attr.utmContent,
    prospectId: attr.prospectId,
    landingPage: c.req.query('url') || '/tools/site-audit',
    referrer: c.req.header('referer') || '',
    userAgent: probe.userAgent,
    clientIp: c.req.header('x-forwarded-for') || null,
    isProbe: probe.isProbe,
    probeReason: probe.probeReason,
    visitorHash: probe.visitorHash
  });
  return c.html(renderSiteAuditPage(assignment, { allowSandbox, isOwnerSession }));
});
app.get('/tools/whatsapp-link-preview-checker', async (c) => {
  const { renderOwnerToolPage, OWNER_TOOL_DEFINITIONS } = await import('./tools/site-audit/owner-tool-pages.js');
  const { extractSiteFixAttribution, classifySiteFixProbe, recordToolVisitSession } = await import('./tools/site-audit/sitefix-funnel-attribution.js');
  const def = OWNER_TOOL_DEFINITIONS['whatsapp-link-preview-checker'];
  const attr = extractSiteFixAttribution({
    query: (name) => c.req.query(name),
    header: (name) => c.req.header(name),
    fallbackSource: def.source
  });
  const probe = classifySiteFixProbe(c);
  await recordToolVisitSession({
    source: attr.source || def.source,
    utmSource: attr.utmSource || (attr.refToken ? `ref_${attr.refToken}` : null),
    utmMedium: attr.utmMedium,
    utmCampaign: attr.utmCampaign,
    utmContent: attr.utmContent,
    prospectId: attr.prospectId,
    landingPage: c.req.query('url') || `/tools/${def.slug}`,
    referrer: c.req.header('referer') || '',
    userAgent: probe.userAgent,
    clientIp: c.req.header('x-forwarded-for') || null,
    isProbe: probe.isProbe,
    probeReason: probe.probeReason,
    visitorHash: probe.visitorHash
  });
  return c.html(renderOwnerToolPage(def.slug, { apiBaseUrl: '', canonicalOrigin: getTrustedPublicSiteUrl() }));
});
app.get('/tools/open-graph-checker', async (c) => {
  const { renderOwnerToolPage, OWNER_TOOL_DEFINITIONS } = await import('./tools/site-audit/owner-tool-pages.js');
  const { extractSiteFixAttribution, classifySiteFixProbe, recordToolVisitSession } = await import('./tools/site-audit/sitefix-funnel-attribution.js');
  const def = OWNER_TOOL_DEFINITIONS['open-graph-checker'];
  const attr = extractSiteFixAttribution({
    query: (name) => c.req.query(name),
    header: (name) => c.req.header(name),
    fallbackSource: def.source
  });
  const probe = classifySiteFixProbe(c);
  await recordToolVisitSession({
    source: def.source,
    utmSource: attr.utmSource,
    utmMedium: attr.utmMedium,
    utmCampaign: attr.utmCampaign,
    utmContent: attr.utmContent,
    prospectId: attr.prospectId,
    landingPage: c.req.query('url') || `/tools/${def.slug}`,
    referrer: c.req.header('referer') || '',
    userAgent: probe.userAgent,
    clientIp: c.req.header('x-forwarded-for') || null,
    isProbe: probe.isProbe,
    probeReason: probe.probeReason,
    visitorHash: probe.visitorHash
  });
  return c.html(renderOwnerToolPage(def.slug, { apiBaseUrl: '', canonicalOrigin: getTrustedPublicSiteUrl() }));
});
app.get('/tools/robots-and-sitemap-validator', async (c) => {
  const { renderOwnerToolPage, OWNER_TOOL_DEFINITIONS } = await import('./tools/site-audit/owner-tool-pages.js');
  const { extractSiteFixAttribution, classifySiteFixProbe, recordToolVisitSession } = await import('./tools/site-audit/sitefix-funnel-attribution.js');
  const def = OWNER_TOOL_DEFINITIONS['robots-and-sitemap-validator'];
  const attr = extractSiteFixAttribution({
    query: (name) => c.req.query(name),
    header: (name) => c.req.header(name),
    fallbackSource: def.source
  });
  const probe = classifySiteFixProbe(c);
  await recordToolVisitSession({
    source: def.source,
    utmSource: attr.utmSource,
    utmMedium: attr.utmMedium,
    utmCampaign: attr.utmCampaign,
    utmContent: attr.utmContent,
    prospectId: attr.prospectId,
    landingPage: c.req.query('url') || `/tools/${def.slug}`,
    referrer: c.req.header('referer') || '',
    userAgent: probe.userAgent,
    clientIp: c.req.header('x-forwarded-for') || null,
    isProbe: probe.isProbe,
    probeReason: probe.probeReason,
    visitorHash: probe.visitorHash
  });
  return c.html(renderOwnerToolPage(def.slug, { apiBaseUrl: '', canonicalOrigin: getTrustedPublicSiteUrl() }));
});
app.get('/tools/json-ld-tester', async (c) => {
  const { renderOwnerToolPage, OWNER_TOOL_DEFINITIONS } = await import('./tools/site-audit/owner-tool-pages.js');
  const { extractSiteFixAttribution, classifySiteFixProbe, recordToolVisitSession } = await import('./tools/site-audit/sitefix-funnel-attribution.js');
  const def = OWNER_TOOL_DEFINITIONS['json-ld-tester'];
  const attr = extractSiteFixAttribution({
    query: (name) => c.req.query(name),
    header: (name) => c.req.header(name),
    fallbackSource: def.source
  });
  const probe = classifySiteFixProbe(c);
  await recordToolVisitSession({
    source: def.source,
    utmSource: attr.utmSource,
    utmMedium: attr.utmMedium,
    utmCampaign: attr.utmCampaign,
    utmContent: attr.utmContent,
    prospectId: attr.prospectId,
    landingPage: c.req.query('url') || `/tools/${def.slug}`,
    referrer: c.req.header('referer') || '',
    userAgent: probe.userAgent,
    clientIp: c.req.header('x-forwarded-for') || null,
    isProbe: probe.isProbe,
    probeReason: probe.probeReason,
    visitorHash: probe.visitorHash
  });
  return c.html(renderOwnerToolPage(def.slug, { apiBaseUrl: '', canonicalOrigin: getTrustedPublicSiteUrl() }));
});
app.get('/tools/financial-radar', async (c) => {
  const { MultiAssetOpportunityRadar } = await import('./intelligence/multi-asset-opportunity-radar.js');
  const radar = MultiAssetOpportunityRadar.getInstance();
  const summary = await radar.getRadarSummary({ skipLiveNetwork: Boolean(process.env.VITEST) });
  return c.html(radar.renderFinancialRadarHtml(summary, { siteUrl: getTrustedPublicSiteUrl() }));
});
app.get('/tools/lead-leakage-calculator', async (c) => {
  const { LeadLeakageCalculator } = await import('./revenue/lead-leakage-calculator.js');
  const siteName = getConsumerSiteName();
  const siteUrl = getTrustedPublicSiteUrl();
  const contactEmail = process.env.PUBLIC_CONTACT_EMAIL ? process.env.PUBLIC_CONTACT_EMAIL.trim() : undefined;
  const html = LeadLeakageCalculator.getInstance().renderCalculatorHtml({ siteName, siteUrl, contactEmail });
  return c.html(html);
});
app.all('/tools/*', async (c) => {
  const targetUrl = new URL('/api/v1' + c.req.path, c.req.url);
  return app.fetch(new Request(targetUrl.toString(), {
    method: c.req.method,
    headers: c.req.raw.headers,
    body: ['GET', 'HEAD'].includes(c.req.method) ? undefined : await c.req.raw.clone().blob()
  }));
});
app.get('/capabilities', async (c) => {
  const targetUrl = new URL('/api/v1/capabilities', c.req.url);
  return app.fetch(new Request(targetUrl.toString(), {
    method: 'GET',
    headers: c.req.raw.headers
  }));
});

// Top-level B2B Service Pilot Proposal routes (PR #93)
app.get('/b2b/pilot-proposal', async (c) => {
  const query = c.req.url.includes('?') ? c.req.url.slice(c.req.url.indexOf('?')) : '';
  return app.request(`/api/v1/b2b/pilot-proposal${query}`, {
    headers: c.req.raw.headers
  });
});
app.post('/b2b/pilot-proposal', async (c) => {
  return app.request('/api/v1/b2b/pilot-proposal', {
    method: 'POST',
    headers: c.req.raw.headers,
    body: await c.req.raw.arrayBuffer()
  });
});
app.get('/b2b/checkout/:proposalId', async (c) => {
  const proposalId = encodeURIComponent(c.req.param('proposalId'));
  return app.request(`/api/v1/b2b/checkout/${proposalId}`, {
    method: 'GET',
    headers: c.req.raw.headers
  });
});
app.get('/b2b/readiness', async (c) => {
  return app.request('/api/v1/b2b/readiness', {
    method: 'GET',
    headers: c.req.raw.headers
  });
});

// Official Public MCP Discovery Manifest (strictly isolated to SiteFix Launch Gate tools; off by default unless PUBLIC_MCP_ENABLED=true)
app.get('/.well-known/mcp.json', (c) => {
  const siteUrl = getTrustedPublicSiteUrl();
  const publicMcpEnabled = process.env.PUBLIC_MCP_ENABLED === 'true';

  if (!publicMcpEnabled) {
    return c.json({
      schemaVersion: '1.0',
      name: 'io.github.harshavardhankotu/sitefix-launch-gate',
      title: 'SiteFix Launch Gate — Pre-Deployment Website QA MCP',
      version: '1.0.0',
      enabled: false,
      status: 'DISABLED',
      description: 'Public unauthenticated MCP execution is disabled by default (PUBLIC_MCP_ENABLED=false).',
      notice: 'Set PUBLIC_MCP_ENABLED=true on the server to enable unauthenticated Streamable HTTP MCP execution.',
      remotes: [],
      transport: null,
      authentication: {
        required: false,
        type: 'disabled'
      },
      tools: []
    });
  }

  return c.json({
    schemaVersion: '1.0',
    name: 'io.github.harshavardhankotu/sitefix-launch-gate',
    title: 'SiteFix Launch Gate — Pre-Deployment Website QA MCP',
    version: '1.0.0',
    enabled: true,
    status: 'ENABLED',
    description: 'Strictly isolated, unauthenticated Streamable HTTP MCP server for deterministic website launch QA (HTML metadata, Open Graph, Schema.org JSON-LD, robots.txt, sitemap.xml). Requires explicit confirmAuthorized: true on URL scans. Returns zero PII.',
    remotes: [
      {
        type: 'streamable-http',
        url: `${siteUrl}/api/v1/public/mcp`
      }
    ],
    transport: {
      type: 'streamable-http',
      url: `${siteUrl}/api/v1/public/mcp`,
      method: 'POST',
      protocolVersion: '2025-03-26'
    },
    authentication: {
      required: false,
      type: 'none'
    },
    tools: [
      {
        name: 'sitefix_check_url',
        description: 'Run a deterministic website QA audit on an authorized public URL (requires confirmAuthorized: true).'
      },
      {
        name: 'sitefix_get_findings',
        description: 'Retrieve deterministic findings and per-check IDs for an existing audit ID.'
      },
      {
        name: 'sitefix_generate_fix_preview',
        description: 'Preview copy-paste Fix-Pack deliverables and verification recheck coverage for an authorized public URL (requires confirmAuthorized: true).'
      }
    ]
  });
});

// Top-level public homepage route (AI Shopping Assistant Storefront)
let homepageDataCache: {
  featuredDeals: any[];
  sectorClickCounts: Record<string, number>;
  activeSectorSlugs: string[];
  comparisonLinks: Array<{ slug: string; shortTitle: string; sectorLabel: string; urlPath: string }>;
  expiresAt: number;
} | null = null;

export function resetHomepageDataCacheForTesting(): void {
  homepageDataCache = null;
}

app.get('/', async (c) => {
  const { DirectCommercialOfferPage } = await import('./revenue/direct-offer-page.js');
  const { ExperimentEngine, STOREFRONT_DEAL_CTA_EXP_ID } = await import('./experiments/experiment-engine.js');
  const { recordShoppingFunnelEvent } = await import('./commission/shopping-funnel-tracker.js');
  const siteName = getConsumerSiteName();
  const siteUrl = getCanonicalBaseUrl();
  const contactEmail = process.env.PUBLIC_CONTACT_EMAIL ? process.env.PUBLIC_CONTACT_EMAIL.trim() : undefined;
  const visitorKey = c.req.header('x-forwarded-for') || c.req.header('user-agent') || 'homepage';
  const dealCtaAssignment = ExperimentEngine.assignStorefrontVariant(STOREFRONT_DEAL_CTA_EXP_ID, visitorKey);

  void recordShoppingFunnelEvent({
    event: 'shopping_page_view',
    path: '/',
    userAgent: c.req.header('user-agent') || '',
    clientIp: c.req.header('x-forwarded-for') || '',
    headers: {
      'x-diagnostic': c.req.header('x-diagnostic'),
      'x-diagnostic-probe': c.req.header('x-diagnostic-probe'),
      'x-test-traffic': c.req.header('x-test-traffic'),
      'x-owner-preview': c.req.header('x-owner-preview')
    }
  });

  const allowHomeCache = !process.env.VITEST || process.env.ALLOW_D1_CACHE_IN_TEST === 'true';
  let featuredDeals: any[] = [];
  let sectorClickCounts: Record<string, number> = {};
  let activeSectorSlugs: string[] = [];
  let comparisonLinks: Array<{ slug: string; shortTitle: string; sectorLabel: string; urlPath: string }> = [];

  if (allowHomeCache && homepageDataCache && Date.now() < homepageDataCache.expiresAt) {
    featuredDeals = homepageDataCache.featuredDeals;
    sectorClickCounts = homepageDataCache.sectorClickCounts;
    activeSectorSlugs = homepageDataCache.activeSectorSlugs;
    comparisonLinks = homepageDataCache.comparisonLinks;
  } else {
    try {
      const { AutonomousDealDiscoveryEngine } = await import('./commission/autonomous-deal-discovery-engine.js');
      const { D1RevenueRepository } = await import('./db/d1-revenue-repository.js');
      const { isExcludedHealthSkincareMerchant } = await import('@ai-marketing/shared');
      const { getComparisonSummariesForSector } = await import('./commission/campaign-comparison-page.js');
      const { getPopulatedSectorHubSlugs } = await import('./commission/sector-hub-page.js');
      const [eligible, clickRows, comparisons, populatedSlugs] = await Promise.all([
        AutonomousDealDiscoveryEngine.getInstance().getEligiblePublicDeals({ limit: 24 }),
        D1RevenueRepository.getInstance()
          .query<{ payload_json?: string }>(
            'durable_events',
            `SELECT payload_json FROM durable_events WHERE event_type = 'CAMPAIGN_OUTBOUND_CLICK' ORDER BY created_at DESC LIMIT 100`,
            []
          )
          .catch(() => []),
        getComparisonSummariesForSector(undefined, 6, { useCache: allowHomeCache }).catch(() => []),
        getPopulatedSectorHubSlugs({ useCache: allowHomeCache }).catch(() => new Set<string>())
      ]);
      activeSectorSlugs = Array.from(populatedSlugs);
      for (const r of clickRows || []) {
        try {
          const p = JSON.parse(r.payload_json || '{}');
          const slug = String(p.sectorSlug || '').trim().toLowerCase();
          if (slug) sectorClickCounts[slug] = (sectorClickCounts[slug] || 0) + 1;
        } catch {}
      }
      const freshDeals = (eligible.deals || [])
        .filter((d: any) => d.catalogSlot !== 'ROTATED_OUT_STALE' && d.evidenceJson?.catalogSlot !== 'ROTATED_OUT_STALE');
      const nonExcluded = freshDeals.filter((d: any) => !isExcludedHealthSkincareMerchant(d));
      nonExcluded.sort((a: any, b: any) => {
        const aClicks = Number(a.localClicks || a.clickCount || a.evidenceJson?.measuredClicks || 0);
        const bClicks = Number(b.localClicks || b.clickCount || b.evidenceJson?.measuredClicks || 0);
        if (bClicks !== aClicks) return bClicks - aClicks;
        return Number(b.verifiedDiscountPercent || 0) - Number(a.verifiedDiscountPercent || 0);
      });
      featuredDeals = nonExcluded.slice(0, 4);
      comparisonLinks = (comparisons || []).map((cmp) => ({
        slug: cmp.slug,
        shortTitle: cmp.shortTitle,
        sectorLabel: cmp.sectorLabel,
        urlPath: cmp.urlPath
      }));
      if (allowHomeCache) {
        homepageDataCache = {
          featuredDeals,
          sectorClickCounts,
          activeSectorSlugs,
          comparisonLinks,
          expiresAt: Date.now() + 120_000
        };
      }
    } catch {}
  }

  const html = DirectCommercialOfferPage.getInstance().renderHomepageHtml({
    siteName,
    siteUrl,
    contactEmail,
    featuredDeals,
    dealCtaAssignment,
    sectorClickCounts,
    activeSectorSlugs,
    comparisonLinks
  });
  return c.html(html);
});

// Indexable SiteFix AI product landing page (organic discovery front door)
app.get('/sitefix', async (c) => {
  const { renderSiteFixLandingPage } = await import('./tools/site-audit/sitefix-landing-page.js');
  const siteUrl = getTrustedPublicSiteUrl();
  const contactEmail = process.env.PUBLIC_CONTACT_EMAIL ? process.env.PUBLIC_CONTACT_EMAIL.trim() : undefined;
  const attribution = {
    utm_source: c.req.query('utm_source') || undefined,
    utm_medium: c.req.query('utm_medium') || undefined,
    utm_campaign: c.req.query('utm_campaign') || undefined,
    utm_content: c.req.query('utm_content') || undefined,
    prospect_id: c.req.query('prospect_id') || undefined
  };
  return c.html(renderSiteFixLandingPage({ siteUrl, contactEmail, attribution }));
});

// Top-level public verified deals directory route
app.get('/deals', async (c) => {
  const { StaticSiteGenerator } = await import('./commission/static-site-generator.js');
  const { AutonomousDealDiscoveryEngine } = await import('./commission/autonomous-deal-discovery-engine.js');
  const { ExperimentEngine, STOREFRONT_DEAL_CTA_EXP_ID } = await import('./experiments/experiment-engine.js');
  const { recordShoppingFunnelEvent } = await import('./commission/shopping-funnel-tracker.js');
  void recordShoppingFunnelEvent({
    event: 'shopping_page_view',
    path: '/deals',
    userAgent: c.req.header('user-agent') || '',
    clientIp: c.req.header('x-forwarded-for') || '',
    headers: {
      'x-diagnostic': c.req.header('x-diagnostic'),
      'x-diagnostic-probe': c.req.header('x-diagnostic-probe'),
      'x-test-traffic': c.req.header('x-test-traffic'),
      'x-owner-preview': c.req.header('x-owner-preview')
    }
  });
  const siteUrl = getTrustedPublicSiteUrl();
  const trustedHost = new URL(siteUrl).host;
  const siteName = getConsumerSiteName();
  const visitorKey = c.req.header('x-forwarded-for') || c.req.header('user-agent') || 'deals';
  const dealCtaAssignment = ExperimentEngine.assignStorefrontVariant(STOREFRONT_DEAL_CTA_EXP_ID, visitorKey);
  const config = {
    siteName,
    authorName: (process.env.PUBLIC_AUTHOR_NAME || 'Editorial Desk').trim(),
    contactEmail: (process.env.PUBLIC_CONTACT_EMAIL || `editorial@${trustedHost}`).trim(),
    siteUrl
  };
  try {
    const { isExcludedHealthSkincareMerchant } = await import('@ai-marketing/shared');
    const dealEngine = AutonomousDealDiscoveryEngine.getInstance();
    const eligible = await dealEngine.getEligiblePublicDeals({ limit: 50 });
    const deals = (eligible.deals || []).filter((d: any) => !isExcludedHealthSkincareMerchant(d));
    const html = StaticSiteGenerator.getInstance().renderDealsHtml(deals, config, { dealCtaAssignment });
    return c.html(html);
  } catch (err: any) {
    if (err?.code === 'GUIDE_DATA_UNAVAILABLE' || err?.statusCode === 503) {
      return c.json({ error: 'GUIDE_DATA_UNAVAILABLE', message: err.message }, 503);
    }
    throw err;
  }
});

// Evergreen Dynamic Multi-Sector Deal Hubs (/deals/sector/:slug)
app.get('/deals/sector/:slug', async (c) => {
  const slug = String(c.req.param('slug') || '').trim().toLowerCase();
  const siteUrl = getCanonicalBaseUrl();
  const siteName = getConsumerSiteName();
  const utm = {
    utmSource: c.req.query('utm_source') || undefined,
    utmMedium: c.req.query('utm_medium') || undefined,
    utmCampaign: c.req.query('utm_campaign') || undefined
  };

  const { loadSectorHubData, renderSectorHubHtml } = await import('./commission/sector-hub-page.js');
  const hubData = await loadSectorHubData(slug, { utm });
  if (!hubData) {
    return c.html(
      `<!DOCTYPE html><html lang="en"><head><meta charset="UTF-8"><title>Sector Not Found | ${siteName}</title><meta name="robots" content="noindex, nofollow"></head><body style="font-family:sans-serif;background:#070b14;color:#e2e8f0;padding:3rem;text-align:center;"><h1>Sector Hub Not Found</h1><p><a href="/deals" style="color:#38bdf8;">Browse All Verified Deals</a></p></body></html>`,
      404
    );
  }

  const { recordShoppingFunnelEvent } = await import('./commission/shopping-funnel-tracker.js');
  const pagePath = `/deals/sector/${hubData.hub.slug}`;
  void recordShoppingFunnelEvent({
    event: 'shopping_page_view',
    path: pagePath,
    userAgent: c.req.header('user-agent') || '',
    clientIp: c.req.header('x-forwarded-for') || '',
    headers: {
      'x-diagnostic': c.req.header('x-diagnostic'),
      'x-diagnostic-probe': c.req.header('x-diagnostic-probe'),
      'x-test-traffic': c.req.header('x-test-traffic'),
      'x-owner-preview': c.req.header('x-owner-preview')
    }
  });
  void recordVerifiedHumanPageVisit(c, pagePath);

  const html = renderSectorHubHtml(hubData, { siteUrl, siteName, utm });
  return c.html(html, 200);
});

async function recordVerifiedHumanPageVisit(c: any, pagePath: string): Promise<void> {
  try {
    const ua = String(c.req.header('user-agent') || '');
    if (!ua.trim()) return;
    const { classifyTraffic } = await import('./commission/referral-tracking.js');
    const clientIp = c.req.header('x-forwarded-for') || c.req.header('cf-connecting-ip') || '';
    const hasHumanInteractionProof = Boolean(c.req.header('x-human-interaction') === 'true');
    const trafficClass = classifyTraffic(
      ua,
      clientIp,
      {
        'x-diagnostic': c.req.header('x-diagnostic') || '',
        'x-diagnostic-probe': c.req.header('x-diagnostic-probe') || '',
        'x-test-traffic': c.req.header('x-test-traffic') || '',
        'x-test-mode': c.req.header('x-test-mode') || '',
        'x-owner-preview': c.req.header('x-owner-preview') || '',
        'x-internal-admin': c.req.header('x-internal-admin') || ''
      },
      hasHumanInteractionProof
    );
    if (trafficClass !== 'human' && trafficClass !== 'browser_candidate' && trafficClass !== 'telegram_in_app_candidate') {
      return;
    }
    const { D1RevenueRepository } = await import('./db/d1-revenue-repository.js');
    const { hashTrafficClientIp } = await import('./organic/traffic-provenance.js');
    const { isProduction } = await import('./config/env.js');
    const { randomUUID } = await import('crypto');
    const ipHash = hashTrafficClientIp(clientIp);
    const evtId = `evt_pfv_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const rawSource = String(c.req.query('source') || '').slice(0, 64) || undefined;
    const rawUtmSource = String(c.req.query('utm_source') || '').slice(0, 64) || undefined;
    const rawUtmMedium = String(c.req.query('utm_medium') || '').slice(0, 64) || undefined;
    const rawUtmCampaign = String(c.req.query('utm_campaign') || '').slice(0, 64) || undefined;
    if (
      isExcludedPreviewOrCrawlerSignal({
        source: rawSource,
        utmSource: rawUtmSource,
        utmMedium: rawUtmMedium,
        utmCampaign: rawUtmCampaign
      })
    ) {
      return;
    }
    const shortCodeParam = String(c.req.query('r') || '').trim().toLowerCase() || null;
    const mappedAttr = resolveShortAttributionCode(shortCodeParam, {
      utmSource: rawUtmSource,
      utmMedium: rawUtmMedium,
      utmCampaign: rawUtmCampaign
    });
    const hasExplicitCampaignSignal = Boolean(mappedAttr.code || rawUtmSource || rawUtmMedium || rawUtmCampaign);
    const payload = JSON.stringify({
      pagePath,
      ipHash,
      trafficClass,
      shortCode: mappedAttr.code,
      utmSource: hasExplicitCampaignSignal ? mappedAttr.utmSource : null,
      utmMedium: hasExplicitCampaignSignal ? mappedAttr.utmMedium : null,
      utmCampaign: hasExplicitCampaignSignal ? mappedAttr.utmCampaign : null
    });
    const sql = `INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
       VALUES (?, 'PAGE_FUNNEL_VISIT', 'org_owner_primary', ?, datetime('now'))`;
    if (isProduction()) {
      await D1RevenueRepository.getInstance().executeWrite('durable_events', sql, [evtId, payload]).catch(() => {});
    } else {
      await D1RevenueRepository.getInstance().executeWrite('durable_events', sql, [evtId, payload]).catch(() => {});
      try {
        const { getDb } = await import('./db/client.js');
        getDb().prepare(sql).run(evtId, payload);
      } catch {}
    }

    if (hasExplicitCampaignSignal && !process.env.VITEST) {
      const { TelegramBotAdapter } = await import('./integrations/telegram-adapter.js');
      void TelegramBotAdapter.getInstance().sendOwnerRealEventAlert(
        'first_verified_utm_human_visit',
        `👤 <b>First Verified Attributed Human Visit</b>\nPage: <code>${pagePath}</code>\nSource: <code>${mappedAttr.utmSource}</code> (${mappedAttr.utmMedium})`
      ).catch(() => {});
    }
  } catch {}
}

// Tracked Affiliate Redirect Routes (/go/campaign/:campaignId, /go/offer/:offerSlug, /go/:dealId)
app.get('/go/campaign/:campaignId', async (c) => {
  const campaignId = String(c.req.param('campaignId') || '').trim();
  if (!campaignId) return c.text('Campaign not found', 404);
  const { D1RevenueRepository } = await import('./db/d1-revenue-repository.js');
  const { CuelinksSyncManager } = await import('./commission/cuelinks-sync-manager.js');
  const { CuelinksV3Client } = await import('./commission/cuelinks-v3-client.js');
  const { isExcludedHealthSkincareMerchant, normalizeMerchantDomain } = await import('@ai-marketing/shared');
  const { recordShoppingFunnelEvent } = await import('./commission/shopping-funnel-tracker.js');
  const { hashTrafficClientIp } = await import('./organic/traffic-provenance.js');
  const { randomUUID } = await import('crypto');

  const d1Repo = D1RevenueRepository.getInstance();
  const row = await d1Repo.queryOne<any>(
    'cuelinks_campaigns',
    `SELECT campaign_id, name, merchant_domain, status, category
     FROM cuelinks_campaigns
     WHERE campaign_id = ?
     LIMIT 1`,
    [campaignId]
  );
  if (!row) {
    return c.text('Verified partner campaign is not currently active', 404);
  }
  if (isExcludedHealthSkincareMerchant(row)) {
    return c.json(
      {
        error: 'EXCLUDED_HEALTH_SKINCARE_MERCHANT',
        message: 'This merchant/category is excluded under storefront compliance policy.'
      },
      404
    );
  }
  if (String(row.status || '').toUpperCase() !== 'ACTIVE') {
    return c.text('Verified partner campaign is not currently active', 404);
  }

  const domain = normalizeMerchantDomain(row.merchant_domain);
  if (!domain) {
    return c.text('Partner destination unavailable', 503);
  }
  const merchantUrl = `https://${domain}/`;
  const shortCodeParam = String(c.req.query('r') || '').trim().toLowerCase() || null;
  const cidParam = String(c.req.query('cid') || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  const mappedShort = shortCodeParam
    ? resolveShortAttributionCode(shortCodeParam, {
        utmSource: c.req.query('utm_source') || undefined,
        utmMedium: c.req.query('utm_medium') || undefined,
        utmCampaign: c.req.query('utm_campaign') || (cidParam ? `c_${cidParam}` : undefined)
      })
    : null;
  const utmSource = String(c.req.query('utm_source') || mappedShort?.utmSource || 'sector_hub').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  const utmMedium = String(c.req.query('utm_medium') || mappedShort?.utmMedium || 'organic').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  const utmCampaign = String(c.req.query('utm_campaign') || mappedShort?.utmCampaign || (cidParam ? `c_${cidParam}` : '')).replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  const explicitSubId = String(c.req.query('subid') || cidParam || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
  const sectorMatch = utmCampaign.match(/^sector_([a-z0-9-]+?)(?:_estimator)?$/i);
  const sectorSlug = String(c.req.query('sector') || (sectorMatch ? sectorMatch[1] : '') || '')
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '')
    .slice(0, 48);
  const subId = (explicitSubId || utmCampaign || utmSource || 'sector_hub').slice(0, 64);

  const syncMgr = CuelinksSyncManager.getInstance();
  const resolved = await syncMgr.resolveCampaignTrackingUrl({
    campaignId,
    merchantUrl,
    subId,
    allowLiveConvert: true,
    timeoutMs: 2500
  });

  if (!resolved.trackingUrl || !CuelinksV3Client.isAllowedTrackingUrl(resolved.trackingUrl)) {
    return c.json(
      {
        error: 'CUELINKS_ATTRIBUTION_UNAVAILABLE',
        message: 'Unable to resolve Cuelinks affiliate attribution URL for this campaign.'
      },
      503
    );
  }

  const finalDestination = resolved.trackingUrl;

  // Classify & record genuine human outbound clicks (excluding bots & diagnostic/test traffic)
  const ua = c.req.header('user-agent') || '';
  const isBotUa = /bot|crawl|spider|slurp|curl|wget|python-requests|go-http-client|headless|playwright|lighthouse|uptimerobot|pingdom|gtmetrix|ahrefs|semrush/i.test(ua);
  const isDiagnosticOrTest = Boolean(
    c.req.header('x-diagnostic') === 'true' ||
    c.req.header('x-diagnostic-probe') === 'true' ||
    c.req.header('x-test-traffic') === 'true' ||
    c.req.header('x-test-mode') === 'true' ||
    c.req.header('x-owner-preview') === 'true'
  );

  if (!isBotUa && !isDiagnosticOrTest) {
    const ipHash = hashTrafficClientIp(c.req.header('x-forwarded-for') || c.req.header('cf-connecting-ip') || '');
    void recordShoppingFunnelEvent({
      event: 'affiliate_redirect',
      path: `/go/campaign/${encodeURIComponent(campaignId)}`,
      dealId: `camp_${campaignId}`,
      slot: sectorSlug || 'campaign_redirect',
      metadata: {
        campaignId,
        merchant: String(row.name || domain),
        sectorSlug: sectorSlug || null,
        trackingSource: resolved.source
      },
      userAgent: ua,
      clientIp: ipHash || '',
      headers: {
        'x-diagnostic': c.req.header('x-diagnostic'),
        'x-diagnostic-probe': c.req.header('x-diagnostic-probe'),
        'x-test-traffic': c.req.header('x-test-traffic'),
        'x-owner-preview': c.req.header('x-owner-preview')
      }
    });
    let sourcePagePath: string | null = null;
    const rawReferer = String(c.req.header('referer') || '').trim();
    if (rawReferer) {
      try {
        const refPath = new URL(rawReferer).pathname.toLowerCase();
        if (/^\/(c|compare|deals\/sector)\/[a-z0-9-]{2,100}$/.test(refPath)) {
          sourcePagePath = refPath;
        }
      } catch {}
    }
    if (!sourcePagePath && utmCampaign) {
      const cMatch = utmCampaign.match(/^c_([a-z0-9-]+)$/i);
      const cmpMatch = utmCampaign.match(/^compare_([a-z0-9-]+)$/i);
      const secMatch = utmCampaign.match(/^sector_([a-z0-9-]+?)(?:_estimator)?$/i);
      if (cMatch) sourcePagePath = `/c/${cMatch[1].toLowerCase().replace(/_/g, '-')}`;
      else if (cmpMatch) sourcePagePath = `/compare/${cmpMatch[1].toLowerCase().replace(/_/g, '-')}`;
      else if (secMatch) sourcePagePath = `/deals/sector/${secMatch[1].toLowerCase().replace(/_/g, '-')}`;
    }
    if (!sourcePagePath && sectorSlug) {
      sourcePagePath = `/deals/sector/${sectorSlug}`;
    }

    const clickEvtId = `evt_cclk_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const clickPayload = JSON.stringify({
      campaignId,
      merchantName: String(row.name || domain),
      merchantDomain: domain,
      sectorSlug: sectorSlug || null,
      sourcePagePath,
      utmSource,
      utmMedium,
      utmCampaign: utmCampaign || null,
      subId,
      trackingSource: resolved.source,
      ipHash
    });
    const clickInsertSql = `INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
       VALUES (?, 'CAMPAIGN_OUTBOUND_CLICK', 'org_owner_primary', ?, datetime('now'))`;
    if (isProduction()) {
      try {
        await d1Repo.executeWrite('durable_events', clickInsertSql, [clickEvtId, clickPayload]);
        syncMgr.recordLocalClick();
      } catch (d1ClickErr: any) {
        console.error(
          `[CampaignRedirect] Authoritative production D1 CAMPAIGN_OUTBOUND_CLICK write failed for ${campaignId}:`,
          d1ClickErr?.message || d1ClickErr
        );
      }
    } else {
      syncMgr.recordLocalClick();
      await d1Repo.executeWrite('durable_events', clickInsertSql, [clickEvtId, clickPayload]).catch((err: any) => {
        console.warn(`[CampaignRedirect] Non-prod D1 CAMPAIGN_OUTBOUND_CLICK write notice for ${campaignId}:`, err?.message || err);
      });
      try {
        const { getDb } = await import('./db/client.js');
        getDb().prepare(clickInsertSql).run(clickEvtId, clickPayload);
      } catch {}
    }
  }

  return c.redirect(finalDestination, 302);
});

app.get('/go/offer/:offerSlug', async (c) => {
  const offerSlug = String(c.req.param('offerSlug') || '').trim();
  if (!offerSlug) return c.text('Offer not found', 404);
  const { D1RevenueRepository } = await import('./db/d1-revenue-repository.js');
  const { isExcludedHealthSkincareMerchant } = await import('@ai-marketing/shared');
  const row = await D1RevenueRepository.getInstance().queryOne<any>(
    'partner_offers',
    `SELECT id, title, offer_slug, category, destination_url, authorized_tracking_url, status, active
     FROM partner_offers
     WHERE (offer_slug = ? OR id = ?) AND active = 1 AND UPPER(status) = 'ACTIVE'
     LIMIT 1`,
    [offerSlug, offerSlug]
  );
  if (!row || isExcludedHealthSkincareMerchant(row)) {
    return c.text('Verified partner offer not found or inactive', 404);
  }
  const dest = String(row.authorized_tracking_url || row.destination_url || '').trim();
  if (!/^https?:\/\//i.test(dest)) {
    return c.text('Offer tracking URL unavailable', 503);
  }
  return c.redirect(dest, 302);
});

app.get('/go/:dealId', async (c) => {
  const dealId = String(c.req.param('dealId') || '').trim();
  if (!dealId) return c.text('Deal not found', 404);
  try {
    const { AutonomousDealDiscoveryEngine } = await import('./commission/autonomous-deal-discovery-engine.js');
    const { isExcludedHealthSkincareMerchant } = await import('@ai-marketing/shared');
    const resolved = await AutonomousDealDiscoveryEngine.getInstance().resolveDeal(dealId);
    if (resolved && isExcludedHealthSkincareMerchant(resolved)) {
      return c.json(
        {
          error: 'EXCLUDED_HEALTH_SKINCARE_MERCHANT',
          message: 'This merchant/category is excluded under storefront compliance policy.'
        },
        410
      );
    }
  } catch {}
  const url = new URL(c.req.url);
  const qs = url.search || '';
  return c.redirect(`/api/v1/public/deals/${encodeURIComponent(dealId)}/redirect${qs}`, 302);
});

// Top-level SSR product deal detail route (/deals/:slug) with Schema.org/Product JSON-LD
app.get('/deals/:slug', async (c) => {
  let slug = c.req.param('slug') || '';
  if (slug.endsWith('.html')) {
    slug = slug.substring(0, slug.length - 5);
  }
  const cleanSlug = decodeURIComponent(slug).trim().toLowerCase();
  const { StaticSiteGenerator } = await import('./commission/static-site-generator.js');
  const { AutonomousDealDiscoveryEngine } = await import('./commission/autonomous-deal-discovery-engine.js');
  const siteUrl = getTrustedPublicSiteUrl();
  const trustedHost = new URL(siteUrl).host;
  const siteName = getConsumerSiteName();
  const config = {
    siteName,
    authorName: (process.env.PUBLIC_AUTHOR_NAME || 'Editorial Desk').trim(),
    contactEmail: (process.env.PUBLIC_CONTACT_EMAIL || `editorial@${trustedHost}`).trim(),
    siteUrl
  };

  try {
    const dealEngine = AutonomousDealDiscoveryEngine.getInstance();
    const eligibleRes = await dealEngine.getEligiblePublicDeals({ limit: 1000 });
    const allDeals = eligibleRes.deals || [];
    const targetDeal = allDeals.find((d: any) =>
      String(d.slug || '').toLowerCase() === cleanSlug ||
      String(d.canonicalSlug || '').toLowerCase() === cleanSlug ||
      String(d.id || '').toLowerCase() === cleanSlug
    );

    if (!targetDeal) {
      return c.html(`<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <title>Deal Not Found | ${siteName}</title>
  <meta name="robots" content="noindex, nofollow">
</head>
<body style="font-family:sans-serif;background:#090d16;color:#e2e8f0;padding:3rem;text-align:center;">
  <h1>Verified Deal Unavailable or Expired</h1>
  <p>This product deal is either out of stock or has ended. Browse currently active verified Indian deals below.</p>
  <p><a href="/deals" style="color:#38bdf8;">Return to Verified Deals Directory &rarr;</a></p>
</body>
</html>`, 404);
    }

    const sameSegment = allDeals.filter((d: any) =>
      d.id !== targetDeal.id && d.targetBuyerSegment && d.targetBuyerSegment === targetDeal.targetBuyerSegment
    );
    const sameCategory = allDeals.filter((d: any) =>
      d.id !== targetDeal.id && d.targetBuyerSegment !== targetDeal.targetBuyerSegment &&
      (d.sectorCode === targetDeal.sectorCode || d.category === targetDeal.category)
    );
    const relatedDeals = [...sameSegment, ...sameCategory].slice(0, 4);

    let enrichedTargetDeal = targetDeal;
    try {
      const { YouTubeReviewEnricher } = await import('./integrations/youtube-review-enricher.js');
      enrichedTargetDeal = await YouTubeReviewEnricher.getInstance().enrichDeal(targetDeal, { cacheOnly: true });
    } catch {
      enrichedTargetDeal = targetDeal;
    }

    const html = StaticSiteGenerator.getInstance().renderDealDetailHtml(enrichedTargetDeal, relatedDeals, config);
    return c.html(html, 200);
  } catch (err: any) {
    if (err?.code === 'GUIDE_DATA_UNAVAILABLE' || err?.statusCode === 503) {
      return c.json({ error: 'GUIDE_DATA_UNAVAILABLE', message: err.message }, 503);
    }
    throw err;
  }
});

// Top-level public direct commercial offer routes (Part E)
app.get('/offer', async (c) => {
  const { DirectCommercialOfferPage } = await import('./revenue/direct-offer-page.js');
  const siteName = getConsumerSiteName();
  const siteUrl = getCanonicalBaseUrl();
  const contactEmail = process.env.PUBLIC_CONTACT_EMAIL ? process.env.PUBLIC_CONTACT_EMAIL.trim() : undefined;
  const html = DirectCommercialOfferPage.getInstance().renderOfferHtml({ siteName, siteUrl, contactEmail });
  return c.html(html);
});
app.get('/offers/lead-conversion-system', (c) => c.redirect('/offer', 301));

// Static QR asset serving (supports runtime DIRECT_UPI_QR_URL redirect)
app.get('/images/razorpay-upi-qr.jpg', async (c) => {
  if (process.env.DIRECT_UPI_QR_URL) {
    return c.redirect(process.env.DIRECT_UPI_QR_URL, 302);
  }
  const candidatePaths = [
    path.resolve(process.cwd(), 'packages/backend/public/images/razorpay-upi-qr.jpg'),
    path.resolve(process.cwd(), 'public/images/razorpay-upi-qr.jpg'),
    path.resolve(__dirname, '../public/images/razorpay-upi-qr.jpg'),
    path.resolve(__dirname, '../../frontend/public/images/razorpay-upi-qr.jpg'),
    path.resolve(process.cwd(), 'packages/frontend/public/images/razorpay-upi-qr.jpg'),
    path.resolve(process.cwd(), 'packages/frontend/dist/images/razorpay-upi-qr.jpg'),
    path.resolve(__dirname, '../../frontend/dist/images/razorpay-upi-qr.jpg')
  ];
  const found = candidatePaths.find(p => fs.existsSync(p));
  if (found) {
    const data = fs.readFileSync(found);
    return new Response(data, {
      status: 200,
      headers: {
        'Content-Type': 'image/jpeg',
        'Cache-Control': 'public, max-age=86400'
      }
    });
  }
  // Minimal valid 1x1 JPEG fallback when no personal QR is stored on disk
  const placeholderJpg = Buffer.from(
    '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP//////////////////////////////////////////////////////////////////////////////////////wgALCAABAAEBAREA/8QAFBABAAAAAAAAAAAAAAAAAAAAAP/aAAgBAQABPxA=',
    'base64'
  );
  return new Response(placeholderJpg, {
    status: 200,
    headers: {
      'Content-Type': 'image/jpeg',
      'Cache-Control': 'public, max-age=86400'
    }
  });
});
app.get('/assets/razorpay-upi-qr.jpg', (c) => c.redirect('/images/razorpay-upi-qr.jpg', 301));

// Static Open Graph card image for / and /sitefix
const serveOgSitefixImage = async () => {
  const candidatePaths = [
    path.resolve(process.cwd(), 'packages/backend/public/images/og-sitefix.jpg'),
    path.resolve(process.cwd(), 'public/images/og-sitefix.jpg'),
    path.resolve(__dirname, '../public/images/og-sitefix.jpg'),
    path.resolve(__dirname, '../../../public/images/og-sitefix.jpg')
  ];
  const found = candidatePaths.find(p => fs.existsSync(p));
  if (found) {
    const data = fs.readFileSync(found);
    return new Response(data, {
      status: 200,
      headers: {
        'Content-Type': 'image/jpeg',
        'Cache-Control': 'public, max-age=86400'
      }
    });
  }
  return new Response('Not Found', { status: 404 });
};
app.get('/og-sitefix.jpg', serveOgSitefixImage);
app.get('/images/og-sitefix.jpg', serveOgSitefixImage);

// Deterministic zero-external-dependency Open Graph SVG preview cards (/og/compare/:slug.svg & /og/sector/:slug.svg)
app.get('/og/compare/:slugWithExt', async (c) => {
  const rawParam = String(c.req.param('slugWithExt') || '').trim().toLowerCase();
  const slug = rawParam.replace(/\.svg$/i, '');
  if (!/^[a-z0-9-]{2,80}$/.test(slug)) {
    return c.text('Comparison OG card not found', 404);
  }
  const { loadComparisonPageBySlug } = await import('./commission/campaign-comparison-page.js');
  const { renderComparisonOgSvg } = await import('./commission/seo-share-assets.js');
  const resolved = await loadComparisonPageBySlug(slug);
  if (resolved.excluded) {
    return c.json(
      {
        error: 'EXCLUDED_HEALTH_SKINCARE_MERCHANT',
        message: 'This merchant/category preview card is excluded under storefront compliance policy.'
      },
      410
    );
  }
  if (!resolved.page) {
    return c.text('Comparison OG card not found', 404);
  }
  const siteName = getConsumerSiteName();
  const siteUrl = getCanonicalBaseUrl();
  const svg = renderComparisonOgSvg(resolved.page, { siteName, siteUrl });
  return new Response(svg, {
    status: 200,
    headers: {
      'Content-Type': 'image/svg+xml; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
      'Cache-Control': 'public, max-age=3600'
    }
  });
});

app.get('/og/sector/:slugWithExt', async (c) => {
  const rawParam = String(c.req.param('slugWithExt') || '').trim().toLowerCase();
  const slug = rawParam.replace(/\.svg$/i, '');
  if (!/^[a-z0-9-]{2,80}$/.test(slug)) {
    return c.text('Sector OG card not found', 404);
  }
  const { isExcludedHealthSkincareMerchant } = await import('@ai-marketing/shared');
  if (isExcludedHealthSkincareMerchant({ name: slug, category: slug })) {
    return c.json(
      {
        error: 'EXCLUDED_HEALTH_SKINCARE_MERCHANT',
        message: 'This sector preview card is excluded under storefront compliance policy.'
      },
      410
    );
  }
  const { loadSectorHubData } = await import('./commission/sector-hub-page.js');
  const { renderSectorHubOgSvg } = await import('./commission/seo-share-assets.js');
  const hubData = await loadSectorHubData(slug);
  if (!hubData) {
    return c.text('Sector OG card not found', 404);
  }
  const siteName = getConsumerSiteName();
  const siteUrl = getCanonicalBaseUrl();
  const svg = renderSectorHubOgSvg(hubData, { siteName, siteUrl });
  return new Response(svg, {
    status: 200,
    headers: {
      'Content-Type': 'image/svg+xml; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
      'Cache-Control': 'public, max-age=3600'
    }
  });
});

// Automatic RSS 2.0 XML feed for active /compare/:slug & /deals/sector/:slug updates
app.get('/feeds/comparisons.xml', async (c) => {
  const { loadAllActiveComparisonPages } = await import('./commission/campaign-comparison-page.js');
  const { renderComparisonsRssXml } = await import('./commission/seo-share-assets.js');
  const siteUrl = getCanonicalBaseUrl();
  const siteName = getConsumerSiteName();
  const comparisons = await loadAllActiveComparisonPages().catch(() => []);
  const xml = renderComparisonsRssXml(comparisons, new Map(), { siteUrl, siteName });
  return new Response(xml, {
    status: 200,
    headers: {
      'Content-Type': 'application/rss+xml; charset=utf-8',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'public, max-age=600'
    }
  });
});

// Checkout Redirect (Directs to attested ₹499 SiteFix checkout)
app.get('/checkout', (c) => {
  const url = new URL(c.req.url);
  const target = url.search ? `/tools/site-audit${url.search}` : '/tools/site-audit';
  return c.redirect(target, 302);
});

// Proposal Checkout Page (Method A Razorpay Link + Method B UPI QR)
app.get('/proposals/:id/checkout', async (c) => {
  const proposalId = c.req.param('id');
  const { ProposalEngine } = await import('./revenue/proposal-engine.js');
  const { isProduction } = await import('./config/env.js');
  const pe = ProposalEngine.getInstance();
  const proposal = isProduction()
    ? await pe.getProposalAsync(proposalId)
    : pe.getProposal(proposalId);

  if (!proposal) {
    return c.html('<!DOCTYPE html><html><body style="background:#090d16;color:#fff;padding:2rem;"><h1>Proposal Not Found</h1><p>No commercial proposal matches the specified ID.</p></body></html>', 404);
  }

  const { OwnerAuthService } = await import('./auth/owner-auth.js');
  const siteName = getConsumerSiteName();
  const upiVpa = OwnerAuthService.PLATFORM_UPI_VPA;
  const merchantName = OwnerAuthService.PLATFORM_MERCHANT_NAME;
  const qrAssetPath = OwnerAuthService.PLATFORM_QR_ASSET_PATH;

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Proposal Checkout | ${proposal.title}</title>
  <style>
    :root { color-scheme: dark; --bg: #090d16; --card-bg: #111827; --card-border: #1e293b; --text: #f8fafc; --muted: #94a3b8; --accent: #06b6d4; }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; background: var(--bg); color: var(--text); padding: 2rem 1rem; line-height: 1.6; }
    .container { max-width: 840px; margin: 0 auto; }
    .card { background: var(--card-bg); border: 1px solid var(--card-border); border-radius: 14px; padding: 1.75rem; margin-bottom: 1.5rem; }
    h1 { font-size: 2rem; margin-bottom: 0.5rem; }
    .badge { display: inline-block; background: rgba(6, 182, 212, 0.15); color: #67e8f9; padding: 0.3rem 0.8rem; border-radius: 999px; font-size: 0.8rem; font-weight: 700; margin-bottom: 1rem; }
    .grid-2 { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 1.5rem; }
    .btn { display: inline-block; width: 100%; text-align: center; background: var(--accent); color: #090d16; font-weight: 700; padding: 0.8rem 1.2rem; border-radius: 8px; border: none; cursor: pointer; text-decoration: none; font-size: 1rem; }
    .btn:hover { background: #22d3ee; }
    .btn-secondary { background: #1e293b; color: #fff; border: 1px solid #334155; margin-top: 0.5rem; }
    .qr-box { text-align: center; padding: 1rem; background: #0b1120; border-radius: 10px; border: 1px solid #1e293b; }
    .qr-img { max-width: 220px; width: 100%; border-radius: 8px; border: 2px solid #334155; cursor: pointer; }
    input, select, textarea { width: 100%; padding: 0.65rem; border-radius: 8px; border: 1px solid #334155; background: #0b1120; color: #fff; font-size: 0.9rem; margin-top: 0.25rem; }
    .notice { font-size: 0.85rem; color: var(--muted); margin-top: 0.5rem; }
  </style>
</head>
<body>
  <div class="container">
    <div class="badge">Approved Proposal Checkout</div>
    <h1>${proposal.title}</h1>
    <p style="color: var(--muted); margin-bottom: 1.5rem;">Proposal ID: <code>${proposal.id}</code> • Status: <strong>${proposal.status}</strong></p>

    <div class="card">
      <h2 style="font-size: 1.25rem; margin-bottom: 1rem;">Deliverables & Commercial Scope</h2>
      <ul style="margin-left: 1.25rem; margin-bottom: 1rem; color: #cbd5e1;">
        ${proposal.deliverables.map(d => `<li>${d}</li>`).join('')}
      </ul>
      <div style="display: flex; gap: 2rem; flex-wrap: wrap; border-top: 1px solid var(--card-border); padding-top: 1rem;">
        <div><span style="color: var(--muted); font-size: 0.85rem;">Setup Investment</span><p style="font-size: 1.5rem; font-weight: 800;">₹${proposal.setupPriceINR.toLocaleString('en-IN')}</p></div>
        <div><span style="color: var(--muted); font-size: 0.85rem;">Monthly Retainer</span><p style="font-size: 1.5rem; font-weight: 800;">₹${proposal.monthlyPriceINR.toLocaleString('en-IN')}/mo</p></div>
        <div><span style="color: var(--muted); font-size: 0.85rem;">Delivery Timeline</span><p style="font-size: 1.5rem; font-weight: 800;">${proposal.timelineDays} Days</p></div>
      </div>
    </div>

    <div class="grid-2">
      <!-- Method A -->
      <div class="card">
        <h3 style="color: #38bdf8; margin-bottom: 0.75rem;">Method A — Razorpay Payment Link</h3>
        <p style="color: var(--muted); font-size: 0.9rem; margin-bottom: 1rem;">Generate an authenticated Razorpay checkout link created for the exact invoice amount (₹${proposal.setupPriceINR.toLocaleString('en-IN')}). Supports UPI, Cards, and Netbanking.</p>
        <button id="gen-link-btn" class="btn" onclick="generateLink()">Generate ₹${proposal.setupPriceINR.toLocaleString('en-IN')} Payment Link</button>
        <div id="link-result" style="display: none; margin-top: 1rem;">
          <a id="pay-link-anchor" href="#" target="_blank" rel="noopener" class="btn">Proceed to Razorpay Checkout</a>
          <p class="notice" id="link-url-text"></p>
        </div>
      </div>

      <!-- Method B -->
      <div class="card">
        <h3 style="color: #34d399; margin-bottom: 0.75rem;">Method B — Scan &amp; Pay via UPI QR</h3>
        ${upiVpa ? `
        <p style="color: var(--muted); font-size: 0.9rem; margin-bottom: 1rem;">Scan using Google Pay, PhonePe, Paytm, or BHIM. Enter invoice amount ₹${proposal.setupPriceINR.toLocaleString('en-IN')}.</p>
        <div class="qr-box">
          <img src="${qrAssetPath}" alt="Razorpay UPI QR" class="qr-img" onclick="window.open(this.src, '_blank')">
          <p style="font-size: 0.85rem; color: #fff; font-weight: 600; margin-top: 0.5rem;">${merchantName}</p>
          <p style="font-size: 0.8rem; color: var(--muted); margin-top: 0.2rem;"><code>${upiVpa}</code></p>
          <button class="btn btn-secondary" onclick="navigator.clipboard.writeText('${upiVpa}'); alert('UPI ID copied!')">Copy UPI ID</button>
        </div>` : `
        <p style="color: #fcd34d; font-size: 0.9rem; margin-bottom: 0.5rem;">Direct UPI VPA is not configured in this environment. Use Method A (Razorpay Payment Link) for instant checkout.</p>
        `}
      </div>
    </div>

    <!-- UTR Claim Submission -->
    <div class="card" id="claim-section">
      <h3 style="font-size: 1.25rem; margin-bottom: 0.5rem;">Report Paid UPI Transaction (UTR)</h3>
      <p style="color: var(--muted); font-size: 0.9rem; margin-bottom: 1rem;">If you paid via UPI QR, submit the 12-digit Bank Transaction ID (UTR) from your payment confirmation. Our team will verify against the merchant account.</p>
      <form id="utr-form" onsubmit="submitUtr(event)">
        <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 1rem; margin-bottom: 1rem;">
          <div>
            <label style="font-size: 0.85rem; color: var(--muted);">Payer / Business Name *</label>
            <input type="text" id="payer-name" required placeholder="Dr. Rajesh Sharma">
          </div>
          <div>
            <label style="font-size: 0.85rem; color: var(--muted);">Mobile / WhatsApp *</label>
            <input type="tel" id="payer-phone" required placeholder="9876543210">
          </div>
        </div>
        <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 1rem; margin-bottom: 1rem;">
          <div>
            <label style="font-size: 0.85rem; color: var(--muted);">12-Digit Bank UTR / Reference *</label>
            <input type="text" id="payer-utr" required placeholder="e.g. 428901234567" minlength="6">
          </div>
          <div>
            <label style="font-size: 0.85rem; color: var(--muted);">Amount Paid (INR) *</label>
            <input type="number" id="payer-amount" readonly value="${proposal.setupPriceINR}">
          </div>
        </div>
        <button type="submit" id="claim-btn" class="btn">Submit UPI Payment Claim</button>
        <div id="claim-msg" style="display: none; margin-top: 1rem; padding: 0.8rem; border-radius: 8px; text-align: center;"></div>
      </form>
    </div>

    <footer style="text-align: center; color: var(--muted); font-size: 0.85rem; margin-top: 2rem;">
      <p>&copy; ${new Date().getFullYear()} ${siteName}. Statutory Revenue Truth Active • Fixed ₹100 legacy checkout links disabled.</p>
    </footer>
  </div>

  <script>
    async function generateLink() {
      var btn = document.getElementById('gen-link-btn');
      btn.disabled = true;
      btn.innerText = 'Creating Secure Payment Link...';
      try {
        var res = await fetch('/api/v1/payments/public/create-link', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            offerId: '${proposal.offerId || 'PLATFORM_SETUP'}',
            proposalId: '${proposal.id}',
            customerName: '${proposal.title.replace(/'/g, "\\'")}'
          })
        });
        var data = await res.json();
        if (data.success && data.data && data.data.paymentLinkUrl) {
          btn.style.display = 'none';
          var container = document.getElementById('link-result');
          container.style.display = 'block';
          var a = document.getElementById('pay-link-anchor');
          a.href = data.data.paymentLinkUrl;
          document.getElementById('link-url-text').innerText = 'Link ID: ' + data.data.providerLinkId + ' • Amount: ₹' + data.data.amountINR.toLocaleString('en-IN');
        } else {
          throw new Error(data.error || 'Failed to create payment link');
        }
      } catch (err) {
        alert('Payment link generation error: ' + err.message);
        btn.disabled = false;
        btn.innerText = 'Retry Payment Link Generation';
      }
    }

    async function submitUtr(e) {
      e.preventDefault();
      var btn = document.getElementById('claim-btn');
      var msg = document.getElementById('claim-msg');
      btn.disabled = true;
      btn.innerText = 'Registering Payment Claim...';
      try {
        var res = await fetch('/api/v1/payments/manual-upi/claim', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            businessId: '${proposal.businessId}',
            proposalId: '${proposal.id}',
            invoiceRef: '${proposal.id}',
            payerName: document.getElementById('payer-name').value.trim(),
            payerPhone: document.getElementById('payer-phone').value.trim(),
            amountINR: ${proposal.setupPriceINR},
            utr: document.getElementById('payer-utr').value.trim(),
            serviceRendered: 'Proposal Setup: ' + '${proposal.title.replace(/'/g, "\\'")}'
          })
        });
        var data = await res.json();
        if (data.success) {
          msg.style.display = 'block';
          msg.style.background = 'rgba(16, 185, 129, 0.15)';
          msg.style.color = '#34d399';
          msg.style.border = '1px solid rgba(16, 185, 129, 0.3)';
          msg.innerHTML = '<strong>✓ Payment Claim Registered!</strong><br>Status: <code>PAYMENT_CLAIMED</code><br>Your bank UTR has been submitted for owner verification. Note: In accordance with statutory revenue integrity rules, verified revenue is recognized only after bank statement reconciliation.';
          btn.style.display = 'none';
        } else {
          throw new Error(data.error || 'Submission failed');
        }
      } catch (err) {
        msg.style.display = 'block';
        msg.style.background = 'rgba(239, 68, 68, 0.15)';
        msg.style.color = '#f87171';
        msg.style.border = '1px solid rgba(239, 68, 68, 0.3)';
        msg.innerText = 'Error: ' + err.message;
        btn.disabled = false;
        btn.innerText = 'Submit UPI Payment Claim';
      }
    }
  </script>
</body>
</html>`;

  return c.html(html);
});

app.post('/offer/inquiry', async (c) => {
  const targetUrl = new URL('/api/v1/offer/inquiry', c.req.url);
  return app.fetch(new Request(targetUrl.toString(), {
    method: 'POST',
    headers: c.req.raw.headers,
    body: await c.req.raw.clone().blob()
  }));
});

// Top-level Owner Digest (Part C)
app.get('/owner/today', async (c) => {
  const { OwnerDigestService } = await import('./revenue/owner-digest.js');
  const digest = await OwnerDigestService.getInstance().generateDigestAsync();
  if (c.req.header('accept')?.includes('text/html') || c.req.query('format') === 'html') {
    return c.html(OwnerDigestService.getInstance().renderHtml(digest));
  }
  return c.json({ success: true, data: digest });
});

// Top-level Owner Automation Dashboard (V3.3 SPRINT § 10)
app.get('/owner/automation', async (c) => {
  const { AutomationRegistryEngine } = await import('./automation/automation-registry-engine.js');
  const engine = AutomationRegistryEngine.getInstance();
  await engine.ensureInitialized();
  const workflows = await engine.listWorkflows();
  const recentLogs = await engine.getRecentLogs(20);
  const isGlobalPaused = await engine.isGloballyPaused();
  if (c.req.header('accept')?.includes('text/html') || c.req.query('format') === 'html') {
    return c.html(engine.renderDashboardHtml(workflows, recentLogs, isGlobalPaused));
  }
  return c.json({ success: true, data: { isGlobalPaused, workflows, recentLogs } });
});

// Top-level Owner Sector Control Centre (V4.2 SPRINT)
app.get('/owner/deals', async (c) => {
  const reqUrl = new URL(c.req.url);
  return app.request(`/api/v1/owner/deals${reqUrl.search}`, {
    method: 'GET',
    headers: c.req.raw.headers
  });
});

app.get('/owner/deals/summary', async (c) => {
  return app.request('/api/v1/owner/deals/summary', {
    method: 'GET',
    headers: c.req.raw.headers
  });
});

// Top-level Owner Proposal Generator (Part D.4)
app.all('/owner/proposal', async (c) => {
  const path = await import('path');
  let bioPath = path.resolve(process.cwd(), 'owner', 'BIO.md');
  if (!fs.existsSync(bioPath)) {
    const rootCandidate = path.resolve(process.cwd(), '..', '..', 'owner', 'BIO.md');
    if (fs.existsSync(rootCandidate)) {
      bioPath = rootCandidate;
    }
  }
  if (!fs.existsSync(bioPath)) {
    return c.json({
      success: false,
      error: 'OWNER_BIO_MISSING',
      message: 'owner/BIO.md is missing. Proposal generation refused without verified owner background. Never invent clients or experience.'
    }, 422);
  }

  const bioContent = fs.readFileSync(bioPath, 'utf8');
  const { DirectCommercialOfferPage, readVerifiedDirectOfferSnapshot } = await import('./revenue/direct-offer-page.js');
  const isAttested = DirectCommercialOfferPage.isDirectOfferAttested();
  const snapshot = readVerifiedDirectOfferSnapshot();
  const offerTitle = snapshot?.productName || 'SiteFix AI — Website Audit & Optimization Fix-Pack';
  const offerSku = snapshot?.sku || 'SITEFIX_AI_PACK_V1';

  if (isAttested) {
    return c.json({
      success: true,
      isAttested: true,
      isPayable: true,
      message: 'Authoritative proposal generated from attested owner commercial terms (owner/OWN_OFFER.md).',
      ownerBioPreview: bioContent.slice(0, 300),
      data: {
        sku: offerSku,
        title: offerTitle,
        priceINR: snapshot?.priceINR ?? null,
        setupPriceINR: snapshot?.priceINR ?? null,
        monthlyPriceINR: snapshot?.monthlyPriceINR ?? null,
        currency: snapshot?.currency || 'INR',
        source: 'owner/OWN_OFFER.md'
      }
    });
  }

  return c.json({
    success: true,
    isAttested: false,
    isPayable: false,
    message: 'Informational proposal draft. Commercial terms not yet attested via owner/OWN_OFFER.md; payable payment links are suppressed.',
    ownerBioPreview: bioContent.slice(0, 300),
    data: {
      sku: offerSku,
      title: offerTitle,
      priceINR: null,
      setupPriceINR: null,
      monthlyPriceINR: null,
      currency: snapshot?.currency || 'INR',
      source: 'PROVISIONAL_ESTIMATE (Awaiting owner/OWN_OFFER.md attestation)'
    }
  });
});

// Top-level public referral redirect route: /r/:offerSlug/:referralId (Spec § 5 & § 18)
app.get('/r/:offerSlug/:referralId', async (c) => {
  const offerSlug = c.req.param('offerSlug');
  const referralId = c.req.param('referralId');
  try {
    const { ReferralTrackingEngine } = await import('./commission/referral-tracking.js');
    const trackingEngine = ReferralTrackingEngine.getInstance();
    const isTestMode = c.req.header('x-test-mode') === 'true' || c.req.header('x-test-traffic') === 'true' || c.req.query('test_traffic') === 'true';
    const clickData = {
      ip: getTrustedClientIp(c).ip,
      userAgent: c.req.header('user-agent'),
      referer: c.req.header('referer'),
      source: c.req.query('utm_source') || c.req.query('source'),
      medium: c.req.query('utm_medium') || c.req.query('medium'),
      campaign: c.req.query('utm_campaign') || c.req.query('campaign'),
      isTestTraffic: isTestMode
    };
    const result = await trackingEngine.resolveReferralClick(offerSlug, referralId, clickData);
    return c.redirect(result.destinationUrl, 302);
  } catch (err: any) {
    const sanitizedMsg = (err.message || '').replace(/([?&]tag=)[^&]+/gi, '$1[REDACTED]');
    if (err.message?.includes('CLICK_ATTRIBUTION_PERSISTENCE_FAILED') || err.message?.includes('database error') || err.message?.includes('database write')) {
      return c.text('Attribution persistence failed; redirect suppressed to protect monetization', 503);
    }
    return c.json({ error: 'REFERRAL_NOT_FOUND', message: sanitizedMsg }, 404);
  }
});

// Search Engine Discoverability (Spec § 12)
app.get('/robots.txt', async (c) => {
  const baseUrl = getTrustedPublicSiteUrl();
  const robotsTxt = [
    'User-agent: *',
    'Allow: /',
    'Disallow: /api/v1/auth/',
    'Disallow: /admin',
    `Sitemap: ${baseUrl}/sitemap.xml`
  ].join('\n');
  return c.text(robotsTxt, 200, { 'Content-Type': 'text/plain; charset=utf-8' });
});

// Bing Webmaster Tools Ownership Verification XML
app.get('/BingSiteAuth.xml', (c) => {
  const defaultXml = '<?xml version="1.0"?>\n<users>\n\t<user>33999DDBB036203517D34C320C79792D</user>\n</users>\n';
  const candidatePaths = [
    path.resolve(process.cwd(), 'public', 'BingSiteAuth.xml'),
    path.resolve(process.cwd(), 'packages', 'frontend', 'dist', 'BingSiteAuth.xml'),
    path.resolve(process.cwd(), 'packages', 'frontend', 'public', 'BingSiteAuth.xml'),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../public/BingSiteAuth.xml'),
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../frontend/dist/BingSiteAuth.xml')
  ];
  let xml = defaultXml;
  for (const p of candidatePaths) {
    try {
      if (fs.existsSync(p)) {
        xml = fs.readFileSync(p, 'utf-8');
        break;
      }
    } catch {}
  }
  return c.text(xml, 200, {
    'Content-Type': 'application/xml; charset=utf-8',
    'Cache-Control': 'public, max-age=86400'
  });
});

// IndexNow Protocol Ownership Verification Key Route (Stage C Task H.3)
app.get('/:txtFile', async (c, next) => {
  const file = c.req.param('txtFile');
  const { IndexNowClient } = await import('./integrations/indexnow-client.js');
  const check = IndexNowClient.getInstance().resolveVerificationFile(file);

  if (check.matched && check.key) {
    return c.text(check.key, 200, {
      'Content-Type': 'text/plain; charset=utf-8',
      'Cache-Control': 'public, max-age=86400'
    });
  }
  if (check.isTxtRequest && !IndexNowClient.getInstance().getConfiguredKey()) {
    return c.json({ status: 'UNCONFIGURED', error: 'INDEXNOW_KEY_NOT_CONFIGURED' }, 404);
  }
  return next();
});

// Dedicated server-rendered HTML route for published buyer guides & acquisition content
app.get('/guides/:slug', async (c) => {
  let slug = c.req.param('slug');
  if (slug.endsWith('.html')) {
    slug = slug.substring(0, slug.length - 5);
  }
  try {
    const { ContentAssetEngine } = await import('./commission/content-asset-engine.js');
    const { StaticSiteGenerator } = await import('./commission/static-site-generator.js');
    const { AutonomousDealDiscoveryEngine } = await import('./commission/autonomous-deal-discovery-engine.js');

    const asset = await ContentAssetEngine.getInstance().getAssetBySlug(slug, true);
    if (!asset) {
      return c.text('Guide not found', 404);
    }

    let config: any;
    try {
      config = await StaticSiteGenerator.getInstance().resolveConfig();
    } catch {
      const trustedSiteUrl = getTrustedPublicSiteUrl();
      const trustedHost = new URL(trustedSiteUrl).host;
      config = {
        siteName: 'India Deals & Buying Guides',
        authorName: 'Editorial Desk',
        contactEmail: `editorial@${trustedHost}`,
        siteUrl: trustedSiteUrl
      };
    }

    // Fail closed: Never swallow D1/DB failures into empty deals (200) or 404
    const eligibleRes = await AutonomousDealDiscoveryEngine.getInstance().getEligiblePublicDeals({ limit: 1000 });
    const eligibleDeals = eligibleRes.deals || [];
    const html = StaticSiteGenerator.getInstance().renderGuideHtml(asset, config, eligibleDeals);
    return c.html(html);
  } catch (err: any) {
    console.error(`[GuideRoute] Failed rendering guide '${slug}': ${err.message}`);
    return c.json(
      {
        error: err?.code === 'GUIDE_DATA_UNAVAILABLE' ? 'GUIDE_DATA_UNAVAILABLE' : 'GUIDE_DATA_UNAVAILABLE',
        message: err?.message || 'Guide or offer data is temporarily unavailable.'
      },
      503
    );
  }
});

// Top-level public /audit/:domain scorecard route
app.get('/audit/:domain', async (c) => {
  const search = new URL(c.req.url).search || '';
  return app.request(`/api/v1/audit/${c.req.param('domain')}${search}`, {
    method: 'GET',
    headers: c.req.raw.headers
  });
});

// Consumer-first short comparison & calculator routes (/c/:slug)
app.get('/c/:slug', async (c) => {
  const rawSlug = String(c.req.param('slug') || '').trim().toLowerCase();
  const { loadComparisonPageBySlug, renderCampaignComparisonHtml } = await import('./commission/campaign-comparison-page.js');
  const shortCodeRaw = String(c.req.query('r') || '').trim().toLowerCase();
  const resolvedAttr = resolveShortAttributionCode(shortCodeRaw || null, {
    utmSource: c.req.query('utm_source') || undefined,
    utmMedium: c.req.query('utm_medium') || undefined,
    utmCampaign: c.req.query('utm_campaign') || undefined
  });
  const shortCode = (resolvedAttr.code || (shortCodeRaw ? null : 's')) as ShortAttributionCode | null;

  const resolved = await loadComparisonPageBySlug(rawSlug, {
    shortCode,
    utm: {
      utmSource: resolvedAttr.utmSource,
      utmMedium: resolvedAttr.utmMedium,
      utmCampaign: resolvedAttr.utmCampaign
    }
  });
  if (resolved.excluded) {
    return c.json(
      {
        error: 'EXCLUDED_HEALTH_SKINCARE_MERCHANT',
        message: 'This merchant/category comparison is excluded under storefront compliance policy.'
      },
      410
    );
  }
  if (!resolved.page) {
    return c.text('Comparison or calculator page not found', 404);
  }
  if (resolved.isAliasRoute && resolved.canonicalShortSlug) {
    const reqUrl = new URL(c.req.url);
    return c.redirect(`/c/${encodeURIComponent(resolved.canonicalShortSlug)}${reqUrl.search}`, 301);
  }

  const siteUrl = getCanonicalBaseUrl();
  const siteName = getConsumerSiteName();
  const pagePath = `/c/${resolved.canonicalShortSlug || resolved.page.slug}`;
  const { recordShoppingFunnelEvent } = await import('./commission/shopping-funnel-tracker.js');
  void recordShoppingFunnelEvent({
    event: 'shopping_page_view',
    path: pagePath,
    userAgent: c.req.header('user-agent') || '',
    clientIp: c.req.header('x-forwarded-for') || '',
    headers: {
      'x-diagnostic': c.req.header('x-diagnostic'),
      'x-diagnostic-probe': c.req.header('x-diagnostic-probe'),
      'x-test-traffic': c.req.header('x-test-traffic'),
      'x-owner-preview': c.req.header('x-owner-preview')
    }
  });
  void recordVerifiedHumanPageVisit(c, pagePath);

  const html = renderCampaignComparisonHtml(resolved.page, {
    siteUrl,
    siteName,
    canonicalBasePath: '/c',
    shortCode,
    utm: {
      utmSource: resolvedAttr.utmSource,
      utmMedium: resolvedAttr.utmMedium,
      utmCampaign: resolvedAttr.utmCampaign
    }
  });
  return c.html(html, 200);
});

// Public /compare and /compare/ index listing active /c/* calculators & comparisons
const compareIndexHandler = async (c: any) => {
  const { loadAllActiveComparisonPages } = await import('./commission/campaign-comparison-page.js');
  const { EVERGREEN_SECTOR_HUBS } = await import('@ai-marketing/shared');
  const baseUrl = getCanonicalBaseUrl().replace(/\/+$/, '');
  const siteName = 'India Editorial Calculators & Comparison Guides';
  const escapeHtml = (s: string) =>
    String(s || '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');

  const pages = await loadAllActiveComparisonPages({ useCache: !process.env.VITEST }).catch(() => []);
  const canonicalUrl = `${baseUrl}/compare`;
  const cardsHtml =
    pages.length > 0
      ? pages
          .map(
            (p) => `<article class="cmp-card">
          <div class="cmp-meta">${escapeHtml(p.sectorLabel)} &bull; ${p.hasEstimator ? 'Interactive Calculator' : 'Comparison Guide'}</div>
          <h2><a href="${escapeHtml(p.urlPath)}">${escapeHtml(p.title)}</a></h2>
          <p>${escapeHtml(p.description)}</p>
          <a href="${escapeHtml(p.urlPath)}" class="cmp-link">Open Guide &rarr;</a>
        </article>`
          )
          .join('\n')
      : '<p class="cmp-empty">Explore category guides and interactive calculators below.</p>';

  const hubLinksHtml = EVERGREEN_SECTOR_HUBS.map(
    (hub) => `<a href="/compare/${escapeHtml(hub.slug)}" class="pill">${escapeHtml(hub.shortLabel)}</a>`
  ).join('\n');

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Calculators &amp; Comparison Guides | ${escapeHtml(siteName)}</title>
  <meta name="description" content="Independent fee-breakeven calculators and verified partner comparisons across Indian credit cards, travel booking, laptops, electronics, and tools.">
  <meta name="robots" content="index, follow">
  <link rel="canonical" href="${escapeHtml(canonicalUrl)}">
  <meta property="og:title" content="Calculators &amp; Comparison Guides">
  <meta property="og:description" content="Independent Indian fee-breakeven calculators and side-by-side partner comparison guides.">
  <meta property="og:type" content="website">
  <meta property="og:url" content="${escapeHtml(canonicalUrl)}">
  <style>
    :root { color-scheme: dark; --bg: #070b14; --card: #111827; --border: #1e293b; --text: #f8fafc; --muted: #94a3b8; --accent: #06b6d4; }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: var(--bg); color: var(--text); line-height: 1.6; }
    header.top-nav { background: #0b1120; border-bottom: 1px solid var(--border); padding: 0.85rem 1.25rem; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 0.75rem; }
    header a { color: var(--muted); text-decoration: none; font-size: 0.88rem; font-weight: 600; margin-left: 1rem; }
    header a.brand { color: #fff; font-weight: 800; font-size: 0.96rem; margin-left: 0; }
    main { max-width: 1020px; margin: 0 auto; padding: 2rem 1.1rem 3rem; }
    h1 { font-size: clamp(1.4rem, 3vw, 2rem); margin-bottom: 0.5rem; }
    .lead { color: var(--muted); margin-bottom: 1.35rem; font-size: 0.95rem; }
    .pills { display: flex; flex-wrap: wrap; gap: 0.5rem; margin-bottom: 1.5rem; }
    .pill { display: inline-block; padding: 0.35rem 0.75rem; border-radius: 6px; border: 1px solid var(--border); background: #0f172a; color: #cbd5e1; text-decoration: none; font-size: 0.82rem; font-weight: 600; }
    .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(290px, 1fr)); gap: 1rem; }
    .cmp-card { background: var(--card); border: 1px solid var(--border); border-radius: 10px; padding: 1.15rem; display: flex; flex-direction: column; gap: 0.55rem; }
    .cmp-meta { font-size: 0.74rem; color: var(--accent); font-weight: 700; text-transform: uppercase; }
    .cmp-card h2 { font-size: 1rem; line-height: 1.35; }
    .cmp-card h2 a { color: #fff; text-decoration: none; }
    .cmp-card p { font-size: 0.85rem; color: var(--muted); flex: 1; }
    .cmp-link { color: #38bdf8; font-size: 0.85rem; font-weight: 700; text-decoration: none; }
    footer { border-top: 1px solid var(--border); padding: 1.5rem 1rem; text-align: center; font-size: 0.82rem; color: var(--muted); }
    footer a { color: #38bdf8; text-decoration: none; }
  </style>
</head>
<body>
  <header class="top-nav">
    <a href="/" class="brand">${escapeHtml(siteName)}</a>
    <nav>
      <a href="/">Home</a>
      <a href="/compare">Calculators</a>
      <a href="/disclosure">Disclosure</a>
      <a href="/privacy">Privacy</a>
    </nav>
  </header>
  <main>
    <h1>Interactive Calculators &amp; Partner Comparisons</h1>
    <p class="lead">Independent editorial calculators and side-by-side comparison guides verified against official partner terms (#Affiliate).</p>
    <div class="pills" aria-label="Category Comparisons">${hubLinksHtml}</div>
    <section class="grid" aria-label="Active Calculators and Guides">${cardsHtml}</section>
  </main>
  <footer>
    <p>&copy; ${new Date().getFullYear()} ${escapeHtml(siteName)} &bull; <a href="/disclosure">Affiliate Disclosure</a> &bull; <a href="/privacy">Privacy Policy</a> &bull; <a href="/terms">Terms</a></p>
  </footer>
</body>
</html>`;
  return c.html(html, 200);
};
app.get('/compare', compareIndexHandler);
app.get('/compare/', compareIndexHandler);

// Top-level public /compare/:sectorSlug programmatic partner comparison & legacy sector comparison guide route
app.get('/compare/:sectorSlug', async (c) => {
  const rawSlug = String(c.req.param('sectorSlug') || '').trim().toLowerCase();
  const { loadComparisonPageBySlug, renderCampaignComparisonHtml } = await import('./commission/campaign-comparison-page.js');
  const shortCodeRaw = String(c.req.query('r') || '').trim().toLowerCase();
  const utm = {
    utmSource: c.req.query('utm_source') || undefined,
    utmMedium: c.req.query('utm_medium') || undefined,
    utmCampaign: c.req.query('utm_campaign') || undefined
  };
  const resolvedAttr = resolveShortAttributionCode(shortCodeRaw || null, utm);
  const resolved = await loadComparisonPageBySlug(rawSlug, { shortCode: resolvedAttr.code, utm });
  if (resolved.excluded) {
    return c.json(
      {
        error: 'EXCLUDED_HEALTH_SKINCARE_MERCHANT',
        message: 'This merchant/category comparison is excluded under storefront compliance policy.'
      },
      410
    );
  }
  if (resolved.page) {
    const siteUrl = getCanonicalBaseUrl();
    const siteName = getConsumerSiteName();
    const { recordShoppingFunnelEvent } = await import('./commission/shopping-funnel-tracker.js');
    const pagePath = `/compare/${resolved.page.slug}`;
    void recordShoppingFunnelEvent({
      event: 'shopping_page_view',
      path: pagePath,
      userAgent: c.req.header('user-agent') || '',
      clientIp: c.req.header('x-forwarded-for') || '',
      headers: {
        'x-diagnostic': c.req.header('x-diagnostic'),
        'x-diagnostic-probe': c.req.header('x-diagnostic-probe'),
        'x-test-traffic': c.req.header('x-test-traffic'),
        'x-owner-preview': c.req.header('x-owner-preview')
      }
    });
    void recordVerifiedHumanPageVisit(c, pagePath);
    const html = renderCampaignComparisonHtml(resolved.page, {
      siteUrl,
      siteName,
      canonicalBasePath: resolved.page.urlPath?.startsWith('/c/') ? '/c' : '/compare',
      shortCode: resolvedAttr.code,
      utm
    });
    return c.html(html, 200);
  }
  const reqUrl = new URL(c.req.url);
  return app.request(`/api/v1/compare/${encodeURIComponent(rawSlug)}${reqUrl.search}`, {
    method: 'GET',
    headers: c.req.raw.headers
  });
});

// Top-level public /vs/:comparisonSlug Head-to-Head Comparison Engine
app.get('/vs/:comparisonSlug', async (c) => {
  const reqUrl = new URL(c.req.url);
  return app.request(`/api/v1/vs/${encodeURIComponent(c.req.param('comparisonSlug'))}${reqUrl.search}`, {
    method: 'GET',
    headers: c.req.raw.headers
  });
});

// Top-level public /best/:intentSlug Programmatic Fair-Price Buyer Hub
app.get('/best/:intentSlug', async (c) => {
  const reqUrl = new URL(c.req.url);
  return app.request(`/api/v1/best/${encodeURIComponent(c.req.param('intentSlug'))}${reqUrl.search}`, {
    method: 'GET',
    headers: c.req.raw.headers
  });
});

// Top-level public /ig and /bestdeals Instagram Bio Link Storefront (@bestdeals0162)
app.get('/ig', async (c) => {
  return app.request('/api/v1/ig', {
    method: 'GET',
    headers: c.req.raw.headers
  });
});

app.get('/bestdeals', async (c) => {
  return app.request('/api/v1/bestdeals', {
    method: 'GET',
    headers: c.req.raw.headers
  });
});

// Dedicated server-rendered HTML route for transparent public revenue funnel
app.get('/revenue', async (c) => {
  const siteUrl = getTrustedPublicSiteUrl();
  const siteName = getConsumerSiteName();

  // Call the public revenue funnel endpoint internally
  const funnelReq = new Request(`${siteUrl}/api/v1/public/revenue-funnel`, {
    method: 'GET',
    headers: c.req.raw.headers
  });
  const res = await app.fetch(funnelReq);
  const data = await res.json().catch(() => ({ success: false, data: {} }));
  const f = data.data?.funnel || {
    verifiedExternalVisits: 0,
    internalTestSessions: 0,
    externalOutboundClicks: 0,
    internalDiagnosticClicks: 0,
    clickThroughRate: '0.00%',
    conversions: 0,
    estimatedPendingCommissionINR: 0,
    approvedCommissionINR: 0,
    bankCashReceivedINR: 0
  };
  const b2b = data.data?.b2bFunnel || {
    prospectsResearched: 0,
    inquiriesReceived: 0,
    outreachDraftsPrepared: 0,
    proposalsSent: 0,
    proposalsAccepted: 0,
    verifiedClientPaymentsINR: 0.00
  };
  const opCosts = data.data?.operatingCosts || {
    hostingCostINR: 0.00,
    databaseCostINR: 0.00,
    aiModelCostINR: 0.00,
    paidToolCostINR: 0.00,
    totalOperatingCostINR: 0.00
  };
  const profit = data.data?.profitability || {
    grossRevenueCollectedINR: 0.00,
    netOperatingContributionINR: 0.00,
    laborExclusionNote: 'Owner engineering and commercial operations labor is excluded from cash operating costs.'
  };

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Transparent Public Revenue Funnel | ${siteName}</title>
  <meta name="description" content="Live, empirical affiliate revenue transparency summary for ${siteName}. Strict distinction between test clicks, external visitors, conversions, and bank cash.">
  <link rel="canonical" href="${siteUrl}/revenue">
  <meta name="robots" content="noindex, nofollow">
  <style>
    :root { color-scheme: dark; --bg: #090d16; --card: #111827; --card-border: #1e293b; --text: #e2e8f0; --accent: #06b6d4; --accent-orange: #f97316; --green: #10b981; }
    * { box-sizing: border-box; }
    body { font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; background: var(--bg); color: var(--text); margin: 0; line-height: 1.6; }
    header { border-bottom: 1px solid var(--card-border); padding: 1.25rem 2rem; display: flex; justify-content: space-between; align-items: center; max-width: 1000px; margin: 0 auto; }
    header a.brand { font-weight: 700; color: #fff; text-decoration: none; font-size: 1.2rem; }
    header nav a { color: #94a3b8; text-decoration: none; font-size: 0.9rem; margin-left: 1.25rem; }
    header nav a:hover, header nav a.active { color: var(--accent); font-weight: 600; }
    main { max-width: 1000px; margin: 2.5rem auto; padding: 0 1.5rem; }
    .hero { text-align: center; max-width: 760px; margin: 0 auto 2.5rem auto; }
    .hero h1 { font-size: 2.2rem; color: #fff; margin-bottom: 0.5rem; }
    .hero p { color: #94a3b8; font-size: 1.05rem; }
    .badge { display: inline-block; background: rgba(6, 182, 212, 0.1); border: 1px solid rgba(6, 182, 212, 0.3); color: #38bdf8; padding: 0.3rem 0.8rem; border-radius: 9999px; font-size: 0.78rem; font-weight: 700; margin-bottom: 1rem; }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 1.25rem; margin-bottom: 2.5rem; }
    .metric-card { background: var(--card); border: 1px solid var(--card-border); border-radius: 12px; padding: 1.5rem; }
    .metric-label { font-size: 0.82rem; color: #94a3b8; text-transform: uppercase; letter-spacing: 0.05em; font-weight: 600; margin-bottom: 0.5rem; }
    .metric-value { font-size: 2rem; font-weight: 800; color: #fff; line-height: 1.2; }
    .metric-sub { font-size: 0.78rem; color: #64748b; margin-top: 0.5rem; }
    .section-title { font-size: 1.35rem; color: #fff; margin: 2rem 0 1rem 0; }
    .partners-table { width: 100%; border-collapse: collapse; background: var(--card); border: 1px solid var(--card-border); border-radius: 12px; overflow: hidden; margin-bottom: 2.5rem; }
    .partners-table th, .partners-table td { padding: 0.9rem 1.2rem; text-align: left; border-bottom: 1px solid var(--card-border); font-size: 0.9rem; }
    .partners-table th { background: #0f172a; color: #cbd5e1; font-weight: 600; font-size: 0.82rem; text-transform: uppercase; }
    .notice-card { background: rgba(245, 158, 11, 0.08); border: 1px solid rgba(245, 158, 11, 0.25); border-radius: 12px; padding: 1.25rem 1.5rem; margin-bottom: 2.5rem; font-size: 0.9rem; color: #fde68a; }
    footer { border-top: 1px solid var(--card-border); padding: 3rem 1.5rem; margin-top: 4rem; text-align: center; font-size: 0.88rem; color: #64748b; }
    footer nav { display: flex; justify-content: center; flex-wrap: wrap; gap: 1.25rem; margin-bottom: 1rem; }
    footer a { color: #94a3b8; text-decoration: none; }
    footer a:hover { color: var(--accent); }
  </style>
</head>
<body>
  <header>
    <a href="/" class="brand">${siteName}</a>
    <nav>
      <a href="/">Home</a>
      <a href="/offer">B2B Services</a>
      <a href="/deals">Verified Deals</a>
      <a href="/guides/student-flight-discounts-india">Student Travel Guide</a>
      <a href="/revenue" class="active">Revenue Funnel</a>
      <a href="/public/disclosure">Disclosure</a>
    </nav>
  </header>
  <main>
    <div class="hero">
      <span class="badge">EMPIRICAL REVENUE TRANSPARENCY</span>
      <h1>Public Commercial Funnel</h1>
      <p>Real-time metrics separating external visitor demand from test runs. We never report test clicks as real visitors, nor pending commissions as cash.</p>
    </div>

    <!-- Direct Commercial & SiteFix Launch Gate Funnel Section -->
    <h2 class="section-title">Direct Commercial &amp; SiteFix Launch Gate Funnel</h2>
    <div class="grid">
      <div class="metric-card">
        <div class="metric-label">Researched Prospects</div>
        <div class="metric-value">${b2b.prospectsResearched}</div>
        <div class="metric-sub">Verified business &amp; web launch records</div>
      </div>
      <div class="metric-card">
        <div class="metric-label">Inbound Inquiries</div>
        <div class="metric-value">${b2b.inquiriesReceived}</div>
        <div class="metric-sub">Direct inbound requests received</div>
      </div>
      <div class="metric-card">
        <div class="metric-label">Outreach Drafts Prepared</div>
        <div class="metric-value">${b2b.outreachDraftsPrepared}</div>
        <div class="metric-sub">Strict owner gate: human_approved = 0</div>
      </div>
      <div class="metric-card">
        <div class="metric-label">Proposals Generated</div>
        <div class="metric-value">${b2b.proposalsSent}</div>
        <div class="metric-sub">Formally issued commercial proposals</div>
      </div>
      <div class="metric-card">
        <div class="metric-label">Proposals Accepted</div>
        <div class="metric-value">${b2b.proposalsAccepted}</div>
        <div class="metric-sub">Approved client engagements</div>
      </div>
      <div class="metric-card">
        <div class="metric-label">Verified Client Payments</div>
        <div class="metric-value" style="color: var(--green);">₹${Number(b2b.verifiedClientPaymentsINR).toFixed(2)}</div>
        <div class="metric-sub">Bank-reconciled client payments</div>
      </div>
    </div>

    <!-- Operating Costs & Cash Profitability Section -->
    <h2 class="section-title">Operating Costs &amp; Cash Profitability (₹0 Outflow Invariant)</h2>
    <div class="grid">
      <div class="metric-card">
        <div class="metric-label">Hosting (Render)</div>
        <div class="metric-value">₹${Number(opCosts.hostingCostINR).toFixed(2)}</div>
        <div class="metric-sub">Free web service tier</div>
      </div>
      <div class="metric-card">
        <div class="metric-label">Database (Cloudflare D1)</div>
        <div class="metric-value">₹${Number(opCosts.databaseCostINR).toFixed(2)}</div>
        <div class="metric-sub">Free tier allocation</div>
      </div>
      <div class="metric-card">
        <div class="metric-label">AI Inference (Gemini)</div>
        <div class="metric-value">₹${Number(opCosts.aiModelCostINR).toFixed(2)}</div>
        <div class="metric-sub">Bounded free tier quota</div>
      </div>
      <div class="metric-card">
        <div class="metric-label">Software Licenses</div>
        <div class="metric-value">₹${Number(opCosts.paidToolCostINR).toFixed(2)}</div>
        <div class="metric-sub">100% client-owned tools</div>
      </div>
      <div class="metric-card">
        <div class="metric-label">Total Cash Operating Cost</div>
        <div class="metric-value" style="color: #38bdf8;">₹${Number(opCosts.totalOperatingCostINR).toFixed(2)}</div>
        <div class="metric-sub">Total measured cash expense</div>
      </div>
      <div class="metric-card">
        <div class="metric-label">Net Operating Contribution</div>
        <div class="metric-value" style="color: var(--green);">₹${Number(profit.netOperatingContributionINR).toFixed(2)}</div>
        <div class="metric-sub">Gross revenue minus cash costs</div>
      </div>
    </div>
    <p style="color: #64748b; font-size: 0.82rem; margin-top: -1.5rem; margin-bottom: 2rem;">
      * Accounting Policy: ${profit.laborExclusionNote}
    </p>

    <!-- Consumer Affiliate Funnel Section -->
    <h2 class="section-title">Consumer Travel &amp; Retail Affiliate Funnel (Offline Mode)</h2>
    <div class="grid">
      <div class="metric-card">
        <div class="metric-label">Verified External Visits</div>
        <div class="metric-value">${f.verifiedExternalVisits}</div>
        <div class="metric-sub">${f.internalTestSessions} internal test sessions separated</div>
      </div>
      <div class="metric-card">
        <div class="metric-label">Outbound Partner Clicks</div>
        <div class="metric-value">${f.externalOutboundClicks}</div>
        <div class="metric-sub">${f.internalDiagnosticClicks} diagnostic pings separated</div>
      </div>
      <div class="metric-card">
        <div class="metric-label">Click-Through Rate (CTR)</div>
        <div class="metric-value" style="color: var(--accent);">${f.clickThroughRate}</div>
        <div class="metric-sub">Outbound clicks / External visits</div>
      </div>
      <div class="metric-card">
        <div class="metric-label">Reported Conversions</div>
        <div class="metric-value">${f.conversions}</div>
        <div class="metric-sub">Cuelinks qualifying transactions</div>
      </div>
      <div class="metric-card">
        <div class="metric-label">Pending Commission</div>
        <div class="metric-value" style="color: var(--accent-orange);">₹${Number(f.estimatedPendingCommissionINR).toFixed(2)}</div>
        <div class="metric-sub">Subject to 45–60 day merchant audit</div>
      </div>
      <div class="metric-card">
        <div class="metric-label">Cash Received in Bank</div>
        <div class="metric-value" style="color: var(--green);">₹${Number(f.bankCashReceivedINR).toFixed(2)}</div>
        <div class="metric-sub">Strict proof: zero unverified cash claims</div>
      </div>
    </div>

    <div class="notice-card">
      <strong>Accounting &amp; Attribution Disclosures:</strong>
      <ul style="margin: 0.5rem 0 0 1.25rem; padding: 0;">
        <li><strong>Offline Attribution Delay:</strong> Indian airline affiliate campaigns (Air India Express, Akasa Air, Air India, Cleartrip) operate in offline tracking mode. Flight ticket bookings report with a 48–72 hour delay from the carrier.</li>
        <li><strong>Travel Validation Period:</strong> Commissions remain pending until 45–60 days after travel completion to account for ticket cancellations, date shifts, and refunds.</li>
        <li><strong>Zero Speculative Cash:</strong> Cash received is recognized strictly when transferred to our verified business bank account. Internal events or estimated figures are never treated as revenue.</li>
      </ul>
    </div>

    <h2 class="section-title">Active Monetized Commercial Campaigns (India)</h2>
    <table class="partners-table">
      <thead>
        <tr>
          <th>Partner</th>
          <th>Model</th>
          <th>Commercial Payout</th>
          <th>Cookie Window</th>
          <th>Tracking Mode</th>
          <th>Live Status</th>
        </tr>
      </thead>
      <tbody>
        <tr>
          <td><strong>Akasa Air</strong></td>
          <td>Cost Per Sale (CPS)</td>
          <td>₹225.00 per domestic sale</td>
          <td>30 Days</td>
          <td>Offline (48h delay)</td>
          <td><span style="color: #10b981; font-weight: 600;">ACTIVE (Campaign 57507)</span></td>
        </tr>
        <tr>
          <td><strong>Air India Express</strong></td>
          <td>Cost Per Sale (CPS)</td>
          <td>₹101.25 domestic / ₹168.75 intl</td>
          <td>30 Days</td>
          <td>Offline (48h delay)</td>
          <td><span style="color: #10b981; font-weight: 600;">ACTIVE (Campaign 5195)</span></td>
        </tr>
        <tr>
          <td><strong>Air India</strong></td>
          <td>Cost Per Sale (CPS)</td>
          <td>₹112.50 domestic / ₹375.00 intl</td>
          <td>30 Days</td>
          <td>Offline (48h delay)</td>
          <td><span style="color: #10b981; font-weight: 600;">ACTIVE (Campaign 5622)</span></td>
        </tr>
        <tr>
          <td><strong>Cleartrip Flights</strong></td>
          <td>Cost Per Sale (CPS)</td>
          <td>₹67.50 per flight booking</td>
          <td>1 Day</td>
          <td>Offline (48h delay)</td>
          <td><span style="color: #10b981; font-weight: 600;">ACTIVE (Campaign 29)</span></td>
        </tr>
      </tbody>
    </table>
  </main>
  <footer>
    <nav>
      <a href="/deals">Verified Deals</a>
      <a href="/guides/student-flight-discounts-india">Student Travel Guide</a>
      <a href="/revenue">Revenue Funnel</a>
      <a href="/about">About</a>
      <a href="/contact">Contact</a>
      <a href="/privacy">Privacy Policy</a>
      <a href="/terms">Terms of Service</a>
      <a href="/public/disclosure">Affiliate Disclosure</a>
    </nav>
    <p>&copy; ${new Date().getFullYear()} ${siteName}. All rights reserved.</p>
  </footer>
</body>
</html>`;

  return c.html(html);
});

app.get('/public/financial-truth', async (c) => {
  const { FinancialTruthLedger } = await import('./revenue/financial-truth-ledger.js');
  const snapshot = FinancialTruthLedger.getInstance().getFinancialTruthSnapshot();
  return c.json({ success: true, data: snapshot });
});

function renderComplianceDocumentHtml(title: string, canonicalPath: string, contentHtml: string): string {
  const siteUrl = getTrustedPublicSiteUrl();
  const brandName = getConsumerSiteName();
  const safeTitle = title.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  const safeBrand = brandName.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>${safeTitle} | ${safeBrand}</title>
  <link rel="canonical" href="${siteUrl}${canonicalPath}">
  <style>
    :root {
      --bg: #090d16;
      --card-bg: #111827;
      --border: #1f2937;
      --text: #f9fafb;
      --muted: #9ca3af;
      --accent: #38bdf8;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      background: var(--bg);
      color: var(--text);
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
      line-height: 1.6;
      padding: 0;
      margin: 0;
    }
    header {
      background: var(--card-bg);
      border-bottom: 1px solid var(--border);
      padding: 1rem 1.5rem;
      display: flex;
      justify-content: space-between;
      align-items: center;
    }
    header a.brand {
      color: var(--text);
      font-weight: 700;
      text-decoration: none;
      font-size: 1.1rem;
    }
    header nav a {
      color: var(--muted);
      text-decoration: none;
      margin-left: 1.25rem;
      font-size: 0.9rem;
    }
    header nav a:hover { color: var(--accent); }
    main {
      max-width: 800px;
      margin: 2.5rem auto;
      padding: 0 1.25rem;
    }
    .card {
      background: var(--card-bg);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 2.5rem;
    }
    h1 { font-size: 1.85rem; margin-bottom: 0.75rem; color: #fff; }
    .updated { color: var(--muted); font-size: 0.85rem; margin-bottom: 2rem; border-bottom: 1px solid var(--border); padding-bottom: 1rem; }
    h2 { font-size: 1.25rem; margin: 1.75rem 0 0.75rem; color: var(--accent); }
    p { margin-bottom: 1rem; color: #d1d5db; }
    ul { margin: 0 0 1rem 1.5rem; color: #d1d5db; }
    li { margin-bottom: 0.4rem; }
    .notice {
      background: rgba(56, 189, 248, 0.08);
      border: 1px solid rgba(56, 189, 248, 0.25);
      border-radius: 8px;
      padding: 1rem 1.25rem;
      margin: 1.5rem 0;
      color: #bae6fd;
    }
    footer {
      border-top: 1px solid var(--border);
      padding: 2rem 1rem;
      text-align: center;
      color: var(--muted);
      font-size: 0.85rem;
      margin-top: 4rem;
    }
    footer nav {
      display: flex;
      flex-wrap: wrap;
      justify-content: center;
      gap: 1.25rem;
      margin-bottom: 0.75rem;
    }
    footer a { color: var(--muted); text-decoration: none; }
    footer a:hover { color: var(--accent); }
  </style>
</head>
<body>
  <header>
    <a href="/" class="brand">${safeBrand}</a>
    <nav>
      <a href="/deals">Deals</a>
      <a href="/tools/site-audit">SiteFix AI</a>
      <a href="/contact">Contact</a>
    </nav>
  </header>
  <main>
    <div class="card">
      ${contentHtml}
    </div>
  </main>
  <footer>
    <nav>
      <a href="/">Home</a>
      <a href="/deals">Verified Deals</a>
      <a href="/tools/site-audit">Full Site Audit</a>
      <a href="/privacy">Privacy Policy</a>
      <a href="/terms">Terms of Service</a>
      <a href="/refund">7-Day Refund Policy</a>
      <a href="/contact">Contact &amp; Grievance</a>
      <a href="/disclosure">Affiliate Disclosure</a>
    </nav>
    <p style="margin-bottom: 0.4rem;"><strong>7-Day 100% Refund Policy:</strong> Full refund if Fix-Pack deliverables fail verification recheck. Support: <a href="mailto:support@pricedropdeals.in" style="color: var(--accent);">support@pricedropdeals.in</a></p>
    <p>&copy; ${new Date().getFullYear()} ${safeBrand}. Hyderabad, Telangana, India.</p>
  </footer>
</body>
</html>`;
}

const termsHandler = (c: any) => {
  const brand = getConsumerSiteName();
  const content = `
    <h1>Terms of Service &amp; Operating Agreement</h1>
    <div class="updated">Last Updated: November 2026 &bull; Jurisdiction: Hyderabad, Telangana, India</div>
    <p>Welcome to <strong>${brand}</strong>. By accessing our website, comparison calculators, diagnostic tools (including SiteFix AI), or digital services, you agree to these Terms of Service.</p>
    <h2>1. Digital Products &amp; Services</h2>
    <p>${brand} provides automated website audit software, interactive comparison calculators, and the <strong>SiteFix AI Core Fix-Pack</strong> (SKU: <code>SITEFIX_AI_PACK_V1</code>, authoritative price: ₹499 inclusive of taxes). Deliverables are provided electronically with a 7-day (168-hour) cryptographic download token and include one automated post-fix verification recheck.</p>
    <h2>2. Payment &amp; Gateway Security</h2>
    <p>All commercial transactions are securely processed through Reserve Bank of India (RBI) authorized payment aggregators, specifically <strong>Razorpay</strong>. We accept UPI, RuPay, Visa, Mastercard, and NetBanking. We do not store full credit card numbers, debit card numbers, or UPI MPINs on our servers.</p>
    <h2>3. 7-Day Refund Policy &amp; Verification Recheck</h2>
    <p>We stand behind our technical diagnostics with an explicit <strong>7-Day 100% Money-Back Guarantee</strong>. If your SiteFix AI Fix-Pack deliverables fail to resolve the identified technical diagnostic defects upon running the included verification recheck within 7 days of purchase, email us at <a href="mailto:support@ai-marketing-organization.com" style="color:var(--accent);">support@ai-marketing-organization.com</a> with your Order ID for a full refund.</p>
    <h2>4. Digital Personal Data Protection (DPDP) Act Compliance</h2>
    <p>Customer contact details collected during checkout or lead intake are handled strictly in compliance with the Digital Personal Data Protection (DPDP) Act, 2023. Personal data is never sold, rented, or traded.</p>
    <h2>5. Governing Law &amp; Dispute Resolution</h2>
    <p>These terms and any transactions conducted on this platform are governed by the laws of India. Any legal disputes shall be subject to the exclusive jurisdiction of the competent courts in Hyderabad, Telangana, India.</p>
  `;
  return c.html(renderComplianceDocumentHtml('Terms of Service & Operating Agreement', '/terms', content), 200);
};

const privacyHandler = (c: any) => {
  const brand = getConsumerSiteName();
  const content = `
    <h1>Privacy Policy &amp; Statutory DPDP Act Notice</h1>
    <div class="updated">Effective: November 2026 &bull; Compliant with DPDP Act 2023 &amp; IT Act 2000</div>
    <p><strong>${brand}</strong> acts as a Data Fiduciary under the Digital Personal Data Protection (DPDP) Act, 2023. This policy explains our data collection and protection practices.</p>
    <h2>1. Data We Collect</h2>
    <p>We collect only the minimum personal data strictly necessary to fulfill your requested digital services:</p>
    <ul>
      <li><strong>Buyer Email Address:</strong> Used solely to deliver order receipts, cryptographic download tokens, and customer support communications.</li>
      <li><strong>Target Website Domain:</strong> Inspected public URL used solely to run automated technical diagnostics.</li>
      <li><strong>Pseudonymized Telemetry:</strong> Salted cryptographic SHA-256 hashes of client IP addresses for brute-force rate-limiting and fraud prevention. Raw IP addresses are not stored permanently.</li>
    </ul>
    <h2>2. Payment Data</h2>
    <p>Payment information is processed directly by Razorpay in accordance with PCI-DSS standards. We never receive or store card details, CVVs, or bank credentials.</p>
    <h2>3. Affiliate Programs, Cuelinks &amp; Attribution Cookies</h2>
    <p>${brand} participates in verified affiliate marketing programs, including <strong>Cuelinks</strong> and the Amazon Associates India Program. When you click an outbound referral or partner link, Cuelinks and the destination merchant may set attribution and tracking cookies in your browser (or use a pseudonymous click identifier) solely to credit qualifying referrals in accordance with their privacy policies, at zero additional cost to you.</p>
    <h2>4. Rights of Data Principals</h2>
    <p>Under the DPDP Act 2023, you have the right to request a summary of personal data processed, correction of inaccurate data, and complete erasure of your data. To exercise these rights, email our Grievance Officer at <a href="mailto:privacy@ai-marketing-organization.com" style="color:var(--accent);">privacy@ai-marketing-organization.com</a>.</p>
    <h2>5. Grievance Redressal</h2>
    <p>Data Protection &amp; Grievance Redressal Officer:<br>
    <strong>Email:</strong> <a href="mailto:privacy@ai-marketing-organization.com" style="color:var(--accent);">privacy@ai-marketing-organization.com</a><br>
    <strong>Location:</strong> Hyderabad, Telangana, India<br>
    Statutory response time: within 48 hours of receipt.</p>
  `;
  return c.html(renderComplianceDocumentHtml('Privacy Policy & DPDP Act Notice', '/privacy', content), 200);
};

const refundHandler = (c: any) => {
  const content = `
    <h1>Cancellation &amp; Refund Policy</h1>
    <div class="updated">Last Updated: November 2026 &bull; Explicit 7-Day Customer Protection</div>
    <div class="notice">
      <strong>100% Satisfaction Guarantee:</strong> Every purchase of the SiteFix AI Technical Fix-Pack (₹499) includes an automated verification recheck. If the Fix-Pack fails to resolve reported technical diagnostic defects, you are entitled to a full refund within 7 days.
    </div>
    <h2>1. 7-Day Money-Back Guarantee</h2>
    <p>We provide a clear 7-day refund window on the SiteFix AI Fix-Pack. If after applying the supplied technical fixes to your website and running the included verification recheck the reported technical defects persist, you may request a 100% refund.</p>
    <h2>2. How to Request a Refund</h2>
    <p>Send an email to <a href="mailto:support@ai-marketing-organization.com" style="color:var(--accent);">support@ai-marketing-organization.com</a> with:</p>
    <ul>
      <li>Your Order ID (e.g. <code>ord_rzp_...</code>) or Payment ID</li>
      <li>Your target website domain</li>
      <li>A brief note regarding the recheck result</li>
    </ul>
    <p>Our team will process the refund request within 24 to 48 business hours. Refunds are credited back to the original payment source (UPI account, credit/debit card, or bank account) via our payment gateway Razorpay within 5–7 business days according to standard banking settlement schedules.</p>
    <h2>3. Cancellation of Digital Services</h2>
    <p>Because technical Fix-Packs are generated dynamically and delivered immediately upon payment verification, pre-delivery cancellation is not available. However, our 7-day money-back guarantee applies fully after delivery.</p>
  `;
  return c.html(renderComplianceDocumentHtml('Cancellation & Refund Policy', '/refund', content), 200);
};

const contactHandler = (c: any) => {
  const content = `
    <h1>Contact &amp; Customer Support</h1>
    <div class="updated">Customer Support &bull; Grievance Redressal &bull; Business Information</div>
    <p>We are committed to providing reliable automated diagnostic software and prompt customer support.</p>
    <h2>Official Communication Channels</h2>
    <div class="notice" style="background:var(--card-bg); border-color:var(--border);">
      <p><strong>Customer Support:</strong> <a href="mailto:support@ai-marketing-organization.com" style="color:var(--accent);">support@ai-marketing-organization.com</a><br><span style="font-size:0.85rem;color:var(--muted);">For order queries, Fix-Pack delivery, refunds, or invoice assistance.</span></p>
      <p style="margin-top:1rem;"><strong>Grievance &amp; Privacy Officer:</strong> <a href="mailto:privacy@ai-marketing-organization.com" style="color:var(--accent);">privacy@ai-marketing-organization.com</a><br><span style="font-size:0.85rem;color:var(--muted);">For DPDP Act 2023 statutory requests, data correction, or erasure requests.</span></p>
      <p style="margin-top:1rem;"><strong>Registered Location:</strong> Hyderabad, Telangana, India</p>
      <p style="margin-top:1rem;"><strong>Business Hours:</strong> Monday – Friday, 09:00 – 18:00 IST (Automated scan, order creation, and Fix-Pack delivery operate 24x7)</p>
    </div>
  `;
  return c.html(renderComplianceDocumentHtml('Contact & Customer Support', '/contact', content), 200);
};

const disclosureHandler = (c: any) => {
  const brand = getConsumerSiteName();
  const content = `
    <h1>Affiliate &amp; Commercial Referral Disclosure</h1>
    <div class="updated">Last Updated: November 2026 &bull; Statutory Commercial Transparency</div>
    <div class="notice">
      <strong>Transparency Notice:</strong> ${brand} participates in verified affiliate and commercial referral programs, including <strong>Cuelinks</strong> and the Amazon Associates India Program (&ldquo;As an Amazon Associate I earn from qualifying purchases.&rdquo;).
    </div>
    <h2>1. Affiliate Programs, Cuelinks &amp; Attribution Cookies</h2>
    <p>The ${brand} website, comparison calculators, diagnostic tools, and recommendation guides contain verified affiliate and referral links tracked through authorized affiliate networks including <strong>Cuelinks</strong> and partner merchant programs. When you click through one of these links, Cuelinks or the partner website may place attribution/tracking cookies in your browser to record qualifying applications or purchases so we may earn a referral commission.</p>
    <h2>2. Zero Extra Cost to Consumers</h2>
    <p>Any affiliate commission earned comes at <strong>absolutely zero additional cost to you</strong>. The price, fees, and terms on the merchant or bank platform remain identical whether you visit directly or via our tracked recommendation links.</p>
    <h2>3. Editorial &amp; Attribution Integrity</h2>
    <p>We maintain strict separation between editorial diagnostic accuracy and affiliate relationships. We do not accept payment to write positive reviews, nor do we fabricate ratings or testimonials. Referral links support continuous research, infrastructure upkeep, and autonomous market analysis.</p>
  `;
  return c.html(renderComplianceDocumentHtml('Affiliate & Commercial Referral Disclosure', '/disclosure', content), 200);
};

app.get('/terms', termsHandler);
app.get('/terms-and-conditions', termsHandler);
app.get('/privacy', privacyHandler);
app.get('/privacy-policy', privacyHandler);
app.get('/refund', refundHandler);
app.get('/refund-policy', refundHandler);
app.get('/cancellation-and-refund', refundHandler);
app.get('/contact', contactHandler);
app.get('/contact-us', contactHandler);
app.get('/affiliate-disclosure', disclosureHandler);
app.get('/disclosure', disclosureHandler);
app.get('/public/disclosure', disclosureHandler);

let sitemapCache: { xml: string; expiresAt: number; generation: number } | null = null;

export function resetSitemapCacheForTesting(): void {
  sitemapCache = null;
}

app.get('/sitemap.xml', async (c) => {
  const { AutonomousDealDiscoveryEngine } = await import('./commission/autonomous-deal-discovery-engine.js');
  const currentDealCacheGen = AutonomousDealDiscoveryEngine.getEligibleDealsCacheGeneration();
  const shouldCache = !process.env.VITEST || process.env.ALLOW_D1_CACHE_IN_TEST === 'true';
  if (shouldCache && sitemapCache && sitemapCache.generation === currentDealCacheGen && Date.now() < sitemapCache.expiresAt) {
    return c.text(sitemapCache.xml, 200, { 'Content-Type': 'application/xml; charset=utf-8' });
  }

  const baseUrl = getCanonicalBaseUrl();

  const fetchPublishedSlugs = async (): Promise<{
    rows: { slug: string; updated_at?: string }[];
    succeeded: boolean;
  }> => {
    let rows: { slug: string; updated_at?: string }[] = [];
    let succeeded = true;
    try {
      const { D1RevenueRepository } = await import('./db/d1-revenue-repository.js');
      const d1Repo = D1RevenueRepository.getInstance();
      if (d1Repo.isRemoteD1Configured() || (isProduction() && !process.env.VITEST)) {
        rows = await d1Repo.query<any>(
          'commission_content_assets',
          `SELECT slug, updated_at FROM commission_content_assets WHERE status = 'PUBLISHED' ORDER BY updated_at DESC LIMIT 500`,
          []
        );
      }
    } catch {
      succeeded = false;
    }

    if (rows.length === 0 && succeeded) {
      try {
        const { getDb } = await import('./db/client.js');
        rows = getDb().prepare(
          "SELECT slug, updated_at FROM commission_content_assets WHERE status = 'PUBLISHED' ORDER BY updated_at DESC LIMIT 500"
        ).all() as any[];
      } catch {
        succeeded = false;
      }
    }
    return { rows, succeeded };
  };

  type SitemapEntry = { loc: string; lastmod?: string };
  const toIsoDate = (raw?: string | null): string | undefined => {
    if (!raw) return undefined;
    const ms = Date.parse(String(raw));
    if (!Number.isFinite(ms)) return undefined;
    return new Date(ms).toISOString().slice(0, 10);
  };
  const maxIsoDate = (dates: Array<string | undefined>): string | undefined => {
    const valid = dates.filter((d): d is string => Boolean(d)).sort();
    return valid.length > 0 ? valid[valid.length - 1] : undefined;
  };

  const fetchDealUrls = async (): Promise<{
    compareUrls: SitemapEntry[];
    dealUrls: SitemapEntry[];
    vsUrls: SitemapEntry[];
    bestUrls: SitemapEntry[];
    succeeded: boolean;
  }> => {
    try {
      const { COMMERCIAL_SECTORS_LIST, isExcludedHealthSkincareMerchant } = await import('@ai-marketing/shared');
      const { AutonomousDealDiscoveryEngine } = await import('./commission/autonomous-deal-discovery-engine.js');
      const { passesEditorialQualityGate, generateComparisonPairs, generateBuyerIntentHubs, findComparisonPairBySlug, isSeedFallbackDeal } = await import('./commission/static-site-generator.js');
      const engine = AutonomousDealDiscoveryEngine.getInstance();
      const eligibleRes = await engine.getEligiblePublicDeals({ limit: 1000 });
      const activeDeals = (eligibleRes.deals || []).filter((d: any) => !isExcludedHealthSkincareMerchant(d));
      const nonSeedDeals = activeDeals.filter((d: any) => !isSeedFallbackDeal(d));
      const activeSectorCodes = new Set(nonSeedDeals.map((d: any) => d.sectorCode).filter(Boolean));
      const latestDealDate = maxIsoDate(nonSeedDeals.map((d: any) => toIsoDate(d.lastVerifiedAt || d.updatedAt || d.observedAt)));
      const verifiedPairs = generateComparisonPairs(nonSeedDeals, 15).filter((p: any) =>
        Boolean(findComparisonPairBySlug(nonSeedDeals, p.comparisonSlug, 100).matched)
      );
      const verifiedHubs = generateBuyerIntentHubs(nonSeedDeals, baseUrl, 10);
      return {
        compareUrls: COMMERCIAL_SECTORS_LIST
          .filter(sec => activeSectorCodes.has(sec.code))
          .map(sec => ({ loc: `${baseUrl}/compare/${sec.id}`, lastmod: latestDealDate })),
        dealUrls: nonSeedDeals
          .filter((d: any) => d && (d.slug || d.canonicalSlug || d.id) && passesEditorialQualityGate(d))
          .map((d: any) => ({
            loc: `${baseUrl}/deals/${encodeURIComponent(d.slug || d.canonicalSlug || d.id)}`,
            lastmod: toIsoDate(d.lastVerifiedAt || d.updatedAt || d.observedAt)
          })),
        vsUrls: verifiedPairs.map((p: any) => ({
          loc: `${baseUrl}/vs/${encodeURIComponent(p.comparisonSlug)}`,
          lastmod: maxIsoDate([
            toIsoDate(p.dealA?.lastVerifiedAt || p.dealA?.updatedAt || p.dealA?.observedAt),
            toIsoDate(p.dealB?.lastVerifiedAt || p.dealB?.updatedAt || p.dealB?.observedAt)
          ])
        })),
        bestUrls: verifiedHubs.map((h: any) => ({
          loc: `${baseUrl}/best/${encodeURIComponent(h.intentSlug)}`,
          lastmod: maxIsoDate(
            (Array.isArray(h.deals) ? h.deals : []).map((d: any) => toIsoDate(d.lastVerifiedAt || d.updatedAt || d.observedAt))
          ) || latestDealDate
        })),
        succeeded: true
      };
    } catch {
      return { compareUrls: [], dealUrls: [], vsUrls: [], bestUrls: [], succeeded: false };
    }
  };

  const { loadAllActiveComparisonPages, isExcludedComparisonSlug } = await import('./commission/campaign-comparison-page.js');
  const { getPopulatedSectorHubSlugs } = await import('./commission/sector-hub-page.js');
  const [publishedResult, dealResult, activeComparisons, populatedSectorSlugs] = await Promise.all([
    fetchPublishedSlugs(),
    fetchDealUrls(),
    loadAllActiveComparisonPages({ useCache: shouldCache }).catch(() => []),
    getPopulatedSectorHubSlugs({ useCache: shouldCache }).catch(() => new Set<string>())
  ]);
  const publishedSlugs = publishedResult.rows;
  const { compareUrls, dealUrls, vsUrls, bestUrls } = dealResult;

  // Public sitemap: homepage, SiteFix AI landing page, free tools, financial radar, shopping deals, populated evergreen sector hubs, programmatic /compare/:slug pages, legal & disclosure routes
  const { EVERGREEN_SECTOR_HUBS } = await import('@ai-marketing/shared');
  const { getIstDateParts } = await import('./discovery/trend-calendar-radar.js');
  const todayIstDate = getIstDateParts(new Date()).isoDate;

  // Deterministic PK lookup for sector hub refresh rows (zero full-table durable_events scan)
  const sectorLastmodMap = new Map<string, string>();
  try {
    const { D1RevenueRepository } = await import('./db/d1-revenue-repository.js');
    const d1Repo = D1RevenueRepository.getInstance();
    const hubRefreshIds = EVERGREEN_SECTOR_HUBS.map((h) => `hub_refresh_${h.slug}`);
    const placeholders = hubRefreshIds.map(() => '?').join(', ');
    const [hubRefreshRows, latestCampRow] = await Promise.all([
      d1Repo.query<{ id: string; updated_at?: string }>(
        'durable_events',
        `SELECT id, created_at as updated_at FROM durable_events WHERE id IN (${placeholders})`,
        hubRefreshIds
      ).catch(() => []),
      d1Repo.queryOne<{ max_ts?: string }>(
        'cuelinks_campaigns',
        `SELECT MAX(updated_at) as max_ts FROM cuelinks_campaigns WHERE status IN ('ACTIVE', 'active')`,
        []
      ).catch(() => null)
    ]);
    const latestCampDate = toIsoDate(latestCampRow?.max_ts) || todayIstDate;
    for (const r of hubRefreshRows || []) {
      const m = String(r.id || '').match(/^hub_refresh_([a-z0-9-]+)$/i);
      if (m) {
        const dt = toIsoDate(r.updated_at);
        if (dt) sectorLastmodMap.set(m[1], dt);
      }
    }
    for (const hub of EVERGREEN_SECTOR_HUBS) {
      if (!sectorLastmodMap.has(hub.slug)) {
        sectorLastmodMap.set(hub.slug, latestCampDate);
      }
    }
  } catch {}

  // Strictly suppress thin/empty hubs (< 3 verified fresh offers) from /sitemap.xml
  const sectorHubUrls: SitemapEntry[] = EVERGREEN_SECTOR_HUBS
    .filter((hub) => populatedSectorSlugs.has(hub.slug))
    .map((hub) => ({
      loc: `${baseUrl}/deals/sector/${hub.slug}`,
      lastmod: sectorLastmodMap.get(hub.slug) || todayIstDate
    }));
  if (populatedSectorSlugs.has('electronics')) {
    sectorHubUrls.push({
      loc: `${baseUrl}/deals/sector/laptops`,
      lastmod: sectorLastmodMap.get('electronics') || todayIstDate
    });
  }
  if (populatedSectorSlugs.has('entertainment-cards')) {
    sectorHubUrls.push({
      loc: `${baseUrl}/deals/sector/finance-cards`,
      lastmod: sectorLastmodMap.get('entertainment-cards') || todayIstDate
    });
  }

  const seenCompareLocs = new Set(compareUrls.map((e) => e.loc));
  const programmaticCompareUrls: SitemapEntry[] = [];
  for (const cmp of activeComparisons || []) {
    if (!cmp?.slug || isExcludedComparisonSlug(cmp.slug)) continue;
    const cmpLastmod = toIsoDate(cmp.lastmod) || todayIstDate;
    const shortSlug = cmp.shortSlug || cmp.slug;
    const shortLoc = `${baseUrl}/c/${encodeURIComponent(shortSlug)}`;
    if (!seenCompareLocs.has(shortLoc)) {
      seenCompareLocs.add(shortLoc);
      programmaticCompareUrls.push({ loc: shortLoc, lastmod: cmpLastmod });
    }
    if (!cmp.urlPath?.startsWith('/c/')) {
      const legacyLoc = `${baseUrl}/compare/${encodeURIComponent(cmp.slug)}`;
      if (!seenCompareLocs.has(legacyLoc)) {
        seenCompareLocs.add(legacyLoc);
        programmaticCompareUrls.push({ loc: legacyLoc, lastmod: cmpLastmod });
      }
    }
  }

  const staticUrls: SitemapEntry[] = [
    { loc: `${baseUrl}/`, lastmod: todayIstDate },
    { loc: `${baseUrl}/compare`, lastmod: todayIstDate },
    { loc: `${baseUrl}/sitefix`, lastmod: todayIstDate },
    { loc: `${baseUrl}/deals`, lastmod: todayIstDate },
    ...sectorHubUrls,
    { loc: `${baseUrl}/disclosure` },
    { loc: `${baseUrl}/public/disclosure` },
    { loc: `${baseUrl}/privacy` },
    { loc: `${baseUrl}/terms` },
    { loc: `${baseUrl}/refund` },
    { loc: `${baseUrl}/contact` }
  ];

  const contentUrls: SitemapEntry[] = publishedSlugs.map(a => ({
    loc: `${baseUrl}/guides/${a.slug}`,
    lastmod: toIsoDate(a.updated_at)
  }));
  const allUrls: SitemapEntry[] = [
    ...staticUrls,
    ...programmaticCompareUrls,
    ...bestUrls,
    ...compareUrls,
    ...vsUrls,
    ...contentUrls,
    ...dealUrls
  ];

  const xmlEntries = allUrls
    .map(entry => {
      const lastmodLine = entry.lastmod ? `\n    <lastmod>${entry.lastmod}</lastmod>` : '';
      return `  <url>\n    <loc>${entry.loc}</loc>${lastmodLine}\n    <changefreq>daily</changefreq>\n    <priority>0.8</priority>\n  </url>`;
    })
    .join('\n');

  const sitemapXml = `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${xmlEntries}\n</urlset>`;

  const sitemapIncomplete = !dealResult.succeeded || !publishedResult.succeeded;
  const sitemapSucceeded = !sitemapIncomplete;
  if (shouldCache && !sitemapIncomplete) {
    sitemapCache = {
      xml: sitemapXml,
      expiresAt: Date.now() + 15 * 60 * 1000, // 15-minute in-memory cache
      generation: currentDealCacheGen
    };
  }

  return c.text(sitemapXml, 200, { 'Content-Type': 'application/xml; charset=utf-8' });
});

app.get('/rss.xml', async (c) => {
  const baseUrl = getTrustedPublicSiteUrl();

  let publicDeals: any[] = [];
  try {
    const { AutonomousDealDiscoveryEngine } = await import('./commission/autonomous-deal-discovery-engine.js');
    const dealEngine = AutonomousDealDiscoveryEngine.getInstance();
    const eligible = await dealEngine.getEligiblePublicDeals({ limit: 50 });
    publicDeals = eligible.deals;
  } catch {}

  const rssItems = publicDeals.map(d => `    <item>
      <title><![CDATA[${d.title} - ₹${d.currentPriceINR} on ${d.merchant}]]></title>
      <link>${baseUrl}/deals</link>
      <guid isPermaLink="false">${d.id}</guid>
      <description><![CDATA[Verified deal: ${d.title} at ₹${d.currentPriceINR}${d.referencePriceINR && d.referencePriceINR > d.currentPriceINR ? ` (MRP ₹${d.referencePriceINR}, ${d.verifiedDiscountPercent || d.claimedDiscountPercent}% off)` : ''} on ${d.merchant}. Direct merchant fulfillment. #Ad - Commission earned on qualifying purchases.]]></description>
      <pubDate>${new Date(d.lastCheckedAt || d.observedAt || Date.now()).toUTCString()}</pubDate>
    </item>`).join('\n');

  const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>${getConsumerSiteName()} — Verified Indian Deals &amp; Buying Guides</title>
    <link>${baseUrl}/deals</link>
    <description>Genuine, provider-attributed Indian deals, card comparisons, and buying guides.</description>
    <language>en-in</language>
    <atom:link href="${baseUrl}/rss.xml" rel="self" type="application/rss+xml"/>
${rssItems}
  </channel>
</rss>`;

  return c.text(rssXml, 200, { 'Content-Type': 'application/rss+xml; charset=utf-8' });
});

// Syndicated JSON & RSS 2.0 deals feeds (Engine 4)
app.get('/feeds/deals.json', (c) => c.redirect('/api/v1/public/feeds/deals.json', 301));
app.get('/feeds/deals.xml', async (c) => {
  const { AutonomousDealDiscoveryEngine } = await import('./commission/autonomous-deal-discovery-engine.js');
  const dealEngine = AutonomousDealDiscoveryEngine.getInstance();
  let eligible: any;
  try {
    eligible = await dealEngine.getEligiblePublicDeals({ limit: 50 });
  } catch (err: any) {
    if (err?.code === 'GUIDE_DATA_UNAVAILABLE' || err?.statusCode === 503) {
      return c.json({ error: 'GUIDE_DATA_UNAVAILABLE', message: err.message }, 503);
    }
    throw err;
  }
  const baseUrl = getTrustedPublicSiteUrl().replace(/\/$/, '');
  const topDeals = (eligible.deals || [])
    .filter((d: any) => d.evolutionStatus !== 'STALE_ROTATED_OUT' && d.catalogSlot !== 'ROTATED_OUT_STALE')
    .slice(0, 25);
  const escXml = (v: unknown): string =>
    String(v ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&apos;');

  const rssItems = topDeals
    .map((d: any) => {
      const redirectUrl = `${baseUrl}/api/v1/public/deals/${encodeURIComponent(d.id)}/redirect`;
      const mrpNote = d.referencePriceINR && d.referencePriceINR > d.currentPriceINR
        ? ` (MRP ₹${Number(d.referencePriceINR).toLocaleString('en-IN')})`
        : '';
      return `    <item>
      <title>${escXml(`${d.title} — ₹${Number(d.currentPriceINR || 0).toLocaleString('en-IN')}${mrpNote} at ${d.merchant}`)}</title>
      <link>${escXml(redirectUrl)}</link>
      <guid isPermaLink="false">${escXml(d.id)}</guid>
      <category>${escXml(d.category || 'Verified Deals')}</category>
      <description><![CDATA[Verified deal: ${d.title} at ₹${d.currentPriceINR}${mrpNote} on ${d.merchant}. Direct merchant fulfillment. #Ad - Commission earned on qualifying purchases.]]></description>
      <pubDate>${new Date(d.lastVerifiedAt || d.lastCheckedAt || d.observedAt || Date.now()).toUTCString()}</pubDate>
    </item>`;
    })
    .join('\n');

  const rssXml = `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>${escXml(getConsumerSiteName())} — Verified Indian Deals Feed</title>
    <link>${escXml(baseUrl)}/deals</link>
    <description>Top 25 live, verified Indian merchant deals and buying guides.</description>
    <language>en-in</language>
    <atom:link href="${escXml(baseUrl)}/feeds/deals.xml" rel="self" type="application/rss+xml"/>
${rssItems}
  </channel>
</rss>`;

  return c.text(rssXml, 200, {
    'Content-Type': 'application/rss+xml; charset=utf-8',
    'Cache-Control': 'public, max-age=300'
  });
});

// Static frontend assets and public landing page routing
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const candidateDistDirs = [
  path.resolve(process.cwd(), 'packages/frontend/dist'),
  path.resolve(process.cwd(), '../frontend/dist'),
  path.resolve(__dirname, '../../frontend/dist'),
  path.resolve(__dirname, '../packages/frontend/dist')
];
const distDir = candidateDistDirs.find(d => fs.existsSync(d));

if (distDir) {
  const htmlCache = new Map<string, string>();
  const cacheHtmlFiles = (directory: string): void => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const absolutePath = path.join(directory, entry.name);
      if (entry.isDirectory()) {
        cacheHtmlFiles(absolutePath);
      } else if (entry.isFile() && entry.name.endsWith('.html')) {
        const cacheKey = path.relative(distDir, absolutePath).split(path.sep).join('/');
        htmlCache.set(cacheKey, fs.readFileSync(absolutePath, 'utf-8'));
      }
    }
  };
  cacheHtmlFiles(distDir);
  const indexHtml = htmlCache.get('index.html') || null;
  const relRoot = path.relative(process.cwd(), distDir);

  // Serve compiled frontend assets
  app.use('/assets/*', serveStatic({ root: relRoot }));

  // SPA and static pre-rendered file fallback for all non-API web traffic
  app.get('*', (c, next) => {
    if (c.req.path.startsWith('/api')) {
      return next();
    }
    const cleanPath = c.req.path.replace(/^\//, '').replace(/\/$/, '');
    if (cleanPath) {
      const directStaticHtml = htmlCache.get(`${cleanPath}/index.html`);
      if (directStaticHtml) return c.html(directStaticHtml);
      const directFile = htmlCache.get(`${cleanPath}.html`);
      if (directFile) return c.html(directFile);
    }
    if (indexHtml) {
      return c.html(indexHtml);
    }
    return next();
  });
}

const PORT = Number(process.env.PORT) || 3001;

export async function startServer(): Promise<any> {
  // 1. Auto-seed SQLite if running local fresh
  seedDatabase();

  // 2. D1 Migrations Gate: Must complete and verify schema before accepting traffic in production
  const { D1Client } = await import('./db/d1-client.js');
  const d1 = D1Client.getInstance();
  const isProd = process.env.NODE_ENV === 'production';

  const runD1MigrationGate = async () => {
    try {
      console.log('[D1 Migration Gate] Verifying and applying remote D1 migrations before opening traffic...');
      const { applyD1Migrations } = await import('./db/d1-migrations/index.js');
      const res = await applyD1Migrations();
      if (res.applied.length > 0) {
        console.log(`[D1 Migration Gate] Applied migrations: ${res.applied.join(', ')}`);
      }
      console.log(`[D1 Migration Gate] Schema verified with ${res.tables.length} tables in Cloudflare D1.`);
    } catch (err: any) {
      const isQuotaErr = D1Client.isDailyQuotaError(err?.status || 0, err?.message || '');
      if (isQuotaErr) {
        d1.tripQuotaCircuitBreakerPublic(err.message || 'D1 migration quota reached');
        console.warn(`[D1 Migration Gate WARNING] Remote D1 daily quota exhausted (${err.message}). Tripping circuit breaker and falling back to local SQLite mirror.`);
      } else {
        console.error('[D1 Migration Gate FATAL] Error during D1 migration:', err.message);
        if (isProd) {
          console.error('[D1 Migration Gate FATAL] Production database migration failed. Halting process before listening for traffic.');
          process.exit(1);
        }
        if (process.env.STRICT_D1_DEV_MIGRATION === 'true') {
          throw err;
        }
        console.warn('[D1 Migration Gate DEV NOTICE] Continuing dev server startup with local SQLite mirror.');
      }
    }
  };

  if (isProd) {
    await runD1MigrationGate();
  }

  const server = serve({
    fetch: app.fetch,
    port: PORT,
    hostname: '0.0.0.0'
  });

  if (!isProd && (d1.isRemoteD1ReadAllowed() || d1.isRemoteD1WriteAllowed())) {
    void runD1MigrationGate();
  }

  console.log(`\n======================================================`);
  console.log(`🚀 AI Marketing Organization Backend Service Running`);
  console.log(`📡 URL: http://localhost:${PORT}`);
  console.log(`📊 API Health: http://localhost:${PORT}/api/v1/health`);
  console.log(`🏢 Commercial Engine: Universal Multi-Tenant Ready`);
  console.log(`🤖 Agents Active: 80 Specialized Autonomous Agents`);
  console.log(`⏱️ Durable Queue: ACTIVE (09:00 & 21:00 IST CAMPAIGN WINDOWS)`);
  console.log(`======================================================\n`);

  // PR #96: Zero-Scan Cold Boot — ONLY local SQLite storefront A/B initialization runs at startup.
  // All background D1 sync hydrations, merchant catalog harvesting, Google Suggest queries,
  // and auto-audit sweeps are strictly removed from boot so Render Free cold starts
  // perform zero background D1 scans. Maintenance runs exclusively inside bounded cron cycles.
  try {
    const { ExperimentEngine } = await import('./experiments/experiment-engine.js');
    ExperimentEngine.seedDefaultStorefrontExperiments('org_owner_primary', 'biz_platform_aro');
    console.log('[Experiment Gate] Ensured default non-test Storefront A/B experiments initialized locally.');
  } catch (err: any) {
    console.warn('[Experiment Gate] Default storefront experiment seed notice:', err.message);
  }

  console.log('[Prospect Gate] Healthcare/dental seeding disabled per Standing Order 8; cold-start background D1 scans sealed.');
  console.log('[Durable Queue] Background operations scheduled via Cloudflare D1 queue (Two daily IST commercial runs: 09:00 & 21:00 IST / 30 3,15 * * *).');

  // Non-blocking warm-up of Razorpay auth probe so cold-start checkout does not race
  import('./payments/razorpay-adapter.js')
    .then(({ RazorpayStandardAdapter }) => RazorpayStandardAdapter.getInstance().probeRazorpayAuth().catch(() => {}))
    .catch(() => {});

  return server;
}

if (process.env.NODE_ENV !== 'test') {
  startServer().catch(err => {
    console.error('[SERVER BOOT ERROR]', err);
    if (process.env.NODE_ENV === 'production') {
      process.exit(1);
    }
  });
}

export { app };
export default app;