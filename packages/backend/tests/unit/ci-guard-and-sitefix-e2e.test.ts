import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import vm from 'vm';

vi.hoisted(() => {
  process.env.DATABASE_PATH = ':memory:';
});

import { getDb, closeDb } from '../../src/db/client.js';
import { RazorpayStandardAdapter } from '../../src/payments/razorpay-adapter.js';
import { renderSiteAuditPage } from '../../src/tools/site-audit/site-audit-page.js';
import { renderOwnerToolPage } from '../../src/tools/site-audit/owner-tool-pages.js';
import { scanBuildDirectory } from '@ai-marketing/sitefix-core';
import { checkNoScratchWrites, scanDir } from '../../../../scripts/check-no-scratch-writes.mjs';
import { queryCloudflareD1, runAutonomousCatalogWorker } from '../../../../scripts/autonomous-catalog-worker.mjs';

function extractSiteAuditInlineScript(html: string): string {
  const matches = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  const bodyScript = matches.map((m) => m[1]).find((s) => s.includes('function renderResults('));
  if (!bodyScript) {
    throw new Error('Could not locate inline SiteAudit script containing renderResults()');
  }
  return bodyScript;
}

function createSiteAuditSandbox(fetchImpl: (url: string, init?: any) => Promise<any>) {
  const elements = new Map<string, any>();
  const makeEl = (id: string, extra: Record<string, any> = {}) => {
    const el: any = {
      id,
      value: '',
      innerText: '',
      textContent: '',
      innerHTML: '',
      disabled: false,
      style: { display: 'none' },
      children: [] as any[],
      attributes: {} as Record<string, string>,
      appendChild(child: any) {
        this.children.push(child);
        return child;
      },
      scrollIntoView() {},
      focus() {},
      getAttribute(k: string) {
        return this.attributes[k] ?? null;
      },
      ...extra
    };
    elements.set(id, el);
    return el;
  };

  makeEl('targetUrl', { value: 'https://example.com' });
  makeEl('websiteType', { value: 'saas' });
  makeEl('scanBtn');
  makeEl('resultsCard');
  makeEl('scoreDisplay');
  makeEl('resultStatus');
  makeEl('resultExplanation');
  makeEl('findingsSummaryBanner');
  makeEl('findingsContainer');
  makeEl('checkoutDomainInput', { value: '' });
  makeEl('checkoutBuyerEmailInput', { value: 'buyer@example.com' });
  makeEl('checkoutBtn', {
    disabled: false,
    attributes: {
      'data-ab-cta': 'Unlock Instant Ready-to-Paste Fix-Pack — ₹499'
    }
  });
  makeEl('checkoutGateNotice');
  makeEl('checkoutStatusText');
  makeEl('upiFallbackCard');
  makeEl('sandboxTestModeNotice');

  const rzpOpenSpy = vi.fn();
  const alertSpy = vi.fn();

  const sandbox: any = {
    URL,
    URLSearchParams,
    JSON,
    Math,
    Date,
    String,
    Number,
    Boolean,
    Array,
    Object,
    Promise,
    alert: alertSpy,
    fetch: fetchImpl,
    window: {
      location: { search: '?source=web&sandbox=1' },
      addEventListener: () => {}
    },
    localStorage: {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {}
    },
    sessionStorage: {
      getItem: () => null,
      setItem: () => {},
      removeItem: () => {}
    },
    document: {
      addEventListener: () => {},
      getElementById: (id: string) => elements.get(id) || null,
      createElement: () => ({
        className: '',
        style: {},
        innerHTML: '',
        textContent: '',
        children: [],
        appendChild(child: any) {
          this.children.push(child);
          return child;
        }
      })
    },
    Razorpay: function MockRazorpay(this: any, opts: any) {
      this.options = opts;
      this.on = () => {};
      this.open = () => rzpOpenSpy(opts);
    }
  };

  const html = renderSiteAuditPage(undefined, { allowSandbox: true });
  const scriptSrc = extractSiteAuditInlineScript(html);
  vm.runInNewContext(scriptSrc, sandbox);
  return { sandbox, elements, rzpOpenSpy, alertSpy };
}

describe('CI Guard (check:no-scratch-writes) & SiteFix Funnel Telemetry Regressions', () => {
  const originalEnv = { ...process.env };
  const tempDirs: string[] = [];

  beforeEach(() => {
    closeDb();
    getDb();
    RazorpayStandardAdapter.resetInstance();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
    for (const dir of tempDirs.splice(0)) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    }
  });

  it('1) check:no-scratch-writes passes on repository scripts/scratch and still fails on unauthorized D1 REST mutations', async () => {
    const repoViolations = checkNoScratchWrites(path.resolve(__dirname, '../../../..'));
    expect(repoViolations).toEqual([]);

    const badDir = fs.mkdtempSync(path.join(os.tmpdir(), 'scratch-d1-guard-'));
    tempDirs.push(badDir);
    const badFile = path.join(badDir, 'unauthorized-write.mjs');
    fs.writeFileSync(
      badFile,
      [
        `const url = 'https://api.cloudflare.com/client/v4/accounts/acct_1/d1/database/db_1/query';`,
        `const sql = "INSERT INTO public_deals (id) VALUES ('x')";`
      ].join('\n'),
      'utf8'
    );

    const detected = scanDir(badDir);
    expect(detected.length).toBe(1);
    expect(detected[0].reason).toContain('direct D1 REST API mutation');

    await expect(
      queryCloudflareD1(`UPDATE public_deals SET availability = 'OUT_OF_STOCK' WHERE id = 'x'`, [], {
        accountId: 'a',
        apiToken: 'b',
        databaseId: 'c'
      })
    ).rejects.toThrow(/D1_READ_ONLY_GUARD/);
  });

  it('2) autonomous-catalog-worker routes deal writes via governed POST /owner/deal-engine/catalog-worker-sync instead of direct D1 REST', async () => {
    getDb().pragma('foreign_keys = OFF');
    process.env.CRON_PING_SECRET = 'cron_secret_catalog_sync_test';
    const { apiRouter } = await import('../../src/routes/api.js');
    const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'catalog-worker-sync-'));
    tempDirs.push(outDir);

    const d1UrlsCalled: string[] = [];
    const backendSyncRequests: string[] = [];

    const summary = await runAutonomousCatalogWorker({
      outputDir: outDir,
      cuelinksApiKey: 'test_cuelinks_key',
      cuelinksChannelId: '331585',
      backendApiUrl: 'https://backend.local',
      cronPingSecret: 'cron_secret_catalog_sync_test',
      maxProbes: 1,
      concurrency: 1,
      merchants: [
        {
          merchant: 'boAt Lifestyle',
          brand: 'boAt',
          slug: 'boat',
          origin: 'https://www.boat-lifestyle.com',
          campaignId: '7192',
          maxPriceINR: 25000,
          category: 'Electronics',
          sectorCode: 'SECTOR_B_ELECTRONICS',
          allowNonSkincare: true
        }
      ],
      fetchImpl: (async (url: string, init?: any) => {
        if (url.includes('api.cloudflare.com')) {
          d1UrlsCalled.push(url);
        }
        if (url === 'https://backend.local/api/v1/owner/deal-engine/catalog-worker-sync') {
          backendSyncRequests.push(url);
          const apiRes = await apiRouter.request('/owner/deal-engine/catalog-worker-sync', {
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'X-Cron-Secret': 'cron_secret_catalog_sync_test'
            },
            body: init?.body
          });
          const text = await apiRes.text();
          return { ok: apiRes.ok, status: apiRes.status, text: async () => text };
        }
        if (url.includes('/products.json')) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                products: [
                  {
                    handle: 'boat-airdopes-141',
                    title: 'boAt Airdopes 141 Wireless Earbuds',
                    product_type: 'Electronics',
                    tags: ['earbuds', 'audio'],
                    variants: [{ id: 1, title: 'Black', price: '1299.00', compare_at_price: '4490.00', available: true }]
                  }
                ]
              })
          };
        }
        if (url.includes('/products/boat-airdopes-141.js')) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                title: 'boAt Airdopes 141 Wireless Earbuds',
                available: true,
                price: 129900,
                compare_at_price: 449000,
                variants: [{ id: 1, available: true, price: 129900, compare_at_price: 449000 }]
              })
          };
        }
        if (url.includes('/links/convert')) {
          return {
            ok: true,
            status: 200,
            text: async () =>
              JSON.stringify({
                affiliated: true,
                tracking_url:
                  'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fwww.boat-lifestyle.com%2Fproducts%2Fboat-airdopes-141',
                campaign: { id: 7192 }
              })
          };
        }
        return { ok: false, status: 404, text: async () => '' };
      }) as any
    });

    expect(d1UrlsCalled).toEqual([]);
    expect(backendSyncRequests.length).toBe(1);
    expect(summary.writtenToD1Count).toBeGreaterThanOrEqual(1);

    // Verify unauthenticated request to governed sync route fails closed (401)
    const unauthRes = await apiRouter.request('/owner/deal-engine/catalog-worker-sync', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ verifiedDeals: [] })
    });
    expect(unauthRes.status).toBe(401);
  });

  it('3) SiteFix renderResults() runs without ReferenceError, emits preview_displayed once per auditId, and initiates at most 1 checkout order per attempt', async () => {
    const beaconCalls: any[] = [];
    const orderCalls: any[] = [];
    let releaseOrderFetch!: () => void;
    const orderGate = new Promise<void>((resolve) => {
      releaseOrderFetch = resolve;
    });

    const sampleAudit = {
      auditId: 'audit_dom_verify_1',
      score: 76,
      overallStatus: 'NEEDS_IMPROVEMENT',
      scoreExplanation: 'Missing Open Graph tags.',
      url: 'https://example.com',
      domain: 'example.com',
      findings: [
        { category: 'SEO', title: 'Missing Meta Description', status: 'FAIL', severity: 'HIGH', recommendation: 'Add meta description' }
      ]
    };

    const { sandbox, rzpOpenSpy, alertSpy } = createSiteAuditSandbox(async (url: string, init?: any) => {
      if (url === '/api/v1/tools/site-audit/readiness') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            status: 'READY',
            isReady: true,
            paymentReadiness: { paymentMode: 'SANDBOX' }
          })
        };
      }
      if (url === '/api/v1/tools/site-audit/scan') {
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            source: 'web',
            result: sampleAudit
          })
        };
      }
      if (url === '/api/v1/referrals/beacon') {
        const payload = JSON.parse(init?.body || '{}');
        beaconCalls.push(payload);
        return { ok: true, status: 200, json: async () => ({ success: true, recorded: true, stage: payload.stage }) };
      }
      if (url === '/api/v1/payments/razorpay/create-order') {
        const payload = JSON.parse(init?.body || '{}');
        orderCalls.push({ payload, headers: init?.headers || {} });
        await orderGate;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            keyId: 'rzp_test_sitefix_123',
            orderId: 'ord_rzp_single_1',
            razorpayOrderId: 'order_test_single_1',
            amount: 49900,
            currency: 'INR',
            isTestMode: true,
            auditId: payload.auditId
          })
        };
      }
      return { ok: true, status: 200, json: async () => ({ success: true }) };
    });

    // Execute real handleAudit -> renderResults, plus duplicate renderResults call -> preview_displayed must fire once
    await sandbox.handleAudit({ preventDefault: () => {} });
    sandbox.renderResults(sampleAudit);

    expect(alertSpy).not.toHaveBeenCalled();
    const previewBeacons = beaconCalls.filter((b) => b.stage === 'preview_displayed');
    expect(previewBeacons.length).toBe(1);
    expect(previewBeacons[0].auditId).toBe('audit_dom_verify_1');
    expect(previewBeacons[0].source).toBe('web');

    // Trigger rapid concurrent double-click on initiateCheckout() -> must fire create-order ONLY ONCE
    const p1 = sandbox.initiateCheckout();
    const p2 = sandbox.initiateCheckout();
    releaseOrderFetch();
    await Promise.all([p1, p2]);

    // Dismiss/retry attempt for the exact same scan+domain+email -> must reuse cached order without extra create-order call
    await sandbox.initiateCheckout();

    expect(orderCalls.length).toBe(1);
    expect(orderCalls[0].payload.auditId).toBe('audit_dom_verify_1');
    expect(orderCalls[0].payload.idempotencyKey).toMatch(/^sfx_idem_/);
    expect(orderCalls[0].headers['X-Idempotency-Key']).toBe(orderCalls[0].payload.idempotencyKey);
    expect(rzpOpenSpy).toHaveBeenCalledTimes(2);
  });

  it('4) Backend /payments/razorpay/create-order and /tools/site-audit/checkout enforce idempotency so 4 rapid/repeated requests create only 1 order & 1 checkout_start event', async () => {
    const db = getDb();
    db.prepare(`DELETE FROM universal_orders`).run();
    db.prepare(`DELETE FROM payment_orders`).run();
    db.prepare(`DELETE FROM durable_events WHERE event_type = 'SITEFIX_FUNNEL_EVENT'`).run();

    process.env.RAZORPAY_TEST_KEY_ID = 'rzp_test_idem_001';
    process.env.RAZORPAY_TEST_KEY_SECRET = 'rzp_test_idem_secret';
    process.env.SITE_AUDIT_TERMS_ATTESTED = 'true';
    const { SiteAuditService } = await import('../../src/tools/site-audit/site-audit-service.js');
    process.env.SITE_AUDIT_TERMS_SHA256 = SiteAuditService.computeTermsFileHash() || 'a'.repeat(64);
    process.env.SITE_AUDIT_SIGNING_SECRET = 'test_signing_secret_1234567890123456';

    const { apiRouter } = await import('../../src/routes/api.js');

    // Mock Razorpay v1/orders calls and count them
    const originalFetch = globalThis.fetch;
    let razorpayApiOrderCalls = 0;
    globalThis.fetch = vi.fn(async (url: any, init?: any) => {
      const urlStr = String(url);
      if (urlStr === 'https://api.razorpay.com/v1/orders') {
        razorpayApiOrderCalls++;
        return {
          ok: true,
          status: 200,
          json: async () => ({ id: `order_rzp_mock_${razorpayApiOrderCalls}`, amount: 49900, currency: 'INR' }),
          text: async () => JSON.stringify({ id: `order_rzp_mock_${razorpayApiOrderCalls}` })
        } as any;
      }
      return originalFetch(url, init);
    }) as any;

    try {
      const reqBody = {
        sku: 'SITEFIX_AI_PACK_V1',
        amountINR: 499,
        domainOrUrl: 'example.com',
        buyerEmail: 'founder@example.com',
        auditId: 'audit_idem_backend_1',
        idempotencyKey: 'sfx_idem_fixed_key_1',
        source: 'web'
      };

      // Simulate 2 concurrent + 2 sequential duplicate submits (the 1-checkout -> 4-orders pattern)
      const [r1, r2] = await Promise.all([
        apiRouter.request('/payments/razorpay/create-order', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'Mozilla/5.0 Chrome/120.0.0.0 Safari/537.36'
          },
          body: JSON.stringify(reqBody)
        }),
        apiRouter.request('/payments/razorpay/create-order', {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            'User-Agent': 'Mozilla/5.0 Chrome/120.0.0.0 Safari/537.36'
          },
          body: JSON.stringify(reqBody)
        })
      ]);
      const r3 = await apiRouter.request('/payments/razorpay/create-order', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Idempotency-Key': 'sfx_idem_fixed_key_1',
          'User-Agent': 'Mozilla/5.0 Chrome/120.0.0.0 Safari/537.36'
        },
        body: JSON.stringify({ ...reqBody, idempotencyKey: undefined })
      });
      const r4 = await apiRouter.request('/payments/razorpay/create-order', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'User-Agent': 'Mozilla/5.0 Chrome/120.0.0.0 Safari/537.36'
        },
        body: JSON.stringify({ ...reqBody, idempotencyKey: undefined })
      });

      const [j1, j2, j3, j4] = await Promise.all([r1.json(), r2.json(), r3.json(), r4.json()]) as any[];
      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);
      expect(r3.status).toBe(200);
      expect(r4.status).toBe(200);
      expect(j2.orderId).toBe(j1.orderId);
      expect(j3.orderId).toBe(j1.orderId);
      expect(j4.orderId).toBe(j1.orderId);
      expect(j3.idempotentReplay).toBe(true);
      expect(j4.idempotentReplay).toBe(true);
      expect(razorpayApiOrderCalls).toBe(1);

      const uOrdersCount = (db.prepare(`SELECT COUNT(*) as cnt FROM universal_orders`).get() as any).cnt;
      expect(uOrdersCount).toBe(1);

      const funnelEventsCount = (
        db.prepare(`SELECT COUNT(*) as cnt FROM durable_events WHERE event_type = 'SITEFIX_FUNNEL_EVENT'`).get() as any
      ).cnt;
      expect(funnelEventsCount).toBe(1);

      // Also verify /tools/site-audit/checkout idempotency across repeated calls for the same auditId+email
      const c1 = await apiRouter.request('/tools/site-audit/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ auditId: 'audit_legacy_idem_1', customerEmail: 'buyer@example.com' })
      });
      const c2 = await apiRouter.request('/tools/site-audit/checkout', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ auditId: 'audit_legacy_idem_1', customerEmail: 'buyer@example.com' })
      });
      const [cj1, cj2] = await Promise.all([c1.json(), c2.json()]) as any[];
      expect(c1.status).toBe(200);
      expect(c2.status).toBe(200);
      expect(cj2.orderId).toBe(cj1.orderId);
      expect(cj2.idempotentReplay).toBe(true);
      const poCount = (db.prepare(`SELECT COUNT(*) as cnt FROM payment_orders`).get() as any).cnt;
      expect(poCount).toBe(1);
    } finally {
      globalThis.fetch = originalFetch;
    }
  });

  it('5) Owner tool beacon uses CFG.apiBase, site-audit escapes UPI/links safely, and directory scanner rejects symlinks and runaway globs', async () => {
    const toolHtml = renderOwnerToolPage('json-ld-tester', {
      apiBaseUrl: 'https://ai-marketing-organization.onrender.com',
      publicSiteOrigin: 'https://ai-marketing-organization.web.app'
    });
    expect(toolHtml).toContain(`var beaconEndpoint = (CFG.apiBase || '') + '/api/v1/referrals/beacon';`);
    expect(toolHtml).not.toContain('CFG.apiBaseUrl');

    process.env.DIRECT_UPI_VPA = `owner'"><script>alert(1)</script>@upi`;
    process.env.DIRECT_UPI_PAYEE_NAME = 'SiteFix Owner';
    process.env.DIRECT_UPI_QR_URL = 'javascript:alert(1)';
    const auditHtml = renderSiteAuditPage();
    expect(auditHtml).not.toContain('<script>alert(1)</script>');
    expect(auditHtml).not.toContain('src="javascript:alert(1)"');
    expect(auditHtml).toContain('rel="noopener noreferrer"');
    expect(auditHtml).toContain('function safeHref(');

    // Directory scanner rejects symlinked root and ignores symlinked robots.txt
    const dirRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'sitefix-symlink-guard-'));
    tempDirs.push(dirRoot);
    const buildDir = path.join(dirRoot, 'dist');
    const outsideSecret = path.join(dirRoot, 'outside-robots.txt');
    fs.mkdirSync(buildDir, { recursive: true });
    fs.writeFileSync(outsideSecret, 'User-agent: *\nDisallow: /\n', 'utf8');
    fs.writeFileSync(
      path.join(buildDir, 'index.html'),
      '<!doctype html><html lang="en"><head><title>Safe Page Title</title><meta name="description" content="Valid description for symlink test page."></head><body><h1>Safe Heading</h1><p>Substantive content exceeding fifty characters for clean scan testing.</p></body></html>',
      'utf8'
    );
    fs.symlinkSync(outsideSecret, path.join(buildDir, 'robots.txt'));
    const symlinkBuildDir = path.join(dirRoot, 'dist-link');
    fs.symlinkSync(buildDir, symlinkBuildDir);

    await expect(scanBuildDirectory(symlinkBuildDir)).rejects.toThrow(/SYMLINK_REJECTED/);

    const report = await scanBuildDirectory(buildDir, {
      ignoreRoutes: ['/**/**/**/**/**/**/**/**/**/**/**/**/admin']
    });
    // Symlinked robots.txt must NOT be followed/read (so DIR_ROBOTS_DISALLOW_ALL is NOT triggered; DIR_ROBOTS_MISSING is reported)
    expect(report.findings.some((f) => f.ruleId === 'DIR_ROBOTS_DISALLOW_ALL')).toBe(false);
    expect(report.findings.some((f) => f.ruleId === 'DIR_ROBOTS_MISSING')).toBe(true);
  });
});
