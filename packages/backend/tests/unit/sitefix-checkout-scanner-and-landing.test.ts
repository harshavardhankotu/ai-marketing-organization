import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import vm from 'vm';

vi.hoisted(() => {
  process.env.DATABASE_PATH = ':memory:';
});

import app, { resetSitemapCacheForTesting } from '../../src/index.js';
import { getDb, closeDb } from '../../src/db/client.js';
import { SiteAuditScanner } from '@ai-marketing/sitefix-core';
import { renderSiteAuditPage } from '../../src/tools/site-audit/site-audit-page.js';
import { encodeQrMatrix, renderUpiQrSvg } from '../../src/tools/site-audit/upi-qr-svg.js';

function extractSiteAuditInlineScript(html: string): string {
  const matches = [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)];
  const bodyScript = matches.map((m) => m[1]).find((s) => s.includes('function renderResults('));
  if (!bodyScript) {
    throw new Error('Could not locate inline SiteAudit script containing renderResults()');
  }
  return bodyScript;
}

function createInteractiveSiteAuditVm(
  html: string,
  options: {
    fetchImpl: (url: string, init?: any) => Promise<any>;
    withRazorpay?: boolean;
    clipboardImpl?: { writeText: (text: string) => Promise<void> } | null;
    execCommandResult?: boolean;
  }
) {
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
      parentNode: null as any,
      appendChild(child: any) {
        child.parentNode = this;
        this.children.push(child);
        return child;
      },
      removeChild(child: any) {
        this.children = this.children.filter((c: any) => c !== child);
        child.parentNode = null;
        return child;
      },
      scrollIntoView() {},
      focus() {
        this.focused = true;
      },
      select() {
        this.selected = true;
      },
      setAttribute(k: string, v: string) {
        this.attributes[k] = v;
      },
      getAttribute(k: string) {
        return this.attributes[k] ?? null;
      },
      ...extra
    };
    elements.set(id, el);
    return el;
  };

  makeEl('targetUrl', { value: 'https://example.com' });
  makeEl('websiteType', { value: 'SAAS' });
  makeEl('scanBtn');
  makeEl('resultsCard');
  makeEl('scoreDisplay');
  makeEl('resultStatus');
  makeEl('resultExplanation');
  makeEl('findingsSummaryBanner');
  makeEl('findingsContainer');
  makeEl('checkoutDomainInput', { value: 'example.com' });
  makeEl('checkoutBuyerEmailInput', { value: '' });
  makeEl('checkoutBtn', {
    disabled: false,
    attributes: { 'data-ab-cta': 'Download Complete SEO & Schema Patch — ₹499' }
  });
  makeEl('checkoutInlineError');
  makeEl('checkoutGateNotice');
  makeEl('checkoutStatusText');
  makeEl('upiFallbackCard');
  makeEl('sandboxTestModeNotice');
  makeEl('upiCopyFeedback');
  makeEl('copyUpiVpaBtn', {
    innerText: 'Copy UPI ID',
    attributes: { 'data-upi-vpa': 'merchant@okaxis' }
  });
  makeEl('upiPayerName', { value: 'Priya Founder' });
  makeEl('upiBuyerEmail', { value: 'priya@example.com' });
  makeEl('upiPayerPhone', { value: '9876543210' });
  makeEl('upiUtrInput', { value: '' });
  makeEl('upiClaimBtn', { innerText: 'Submit 12-Digit UPI UTR Claim (₹499)' });
  makeEl('upiClaimResultMsg');

  const bodyEl = makeEl('__body');
  const alertSpy = vi.fn();
  const rzpOpenSpy = vi.fn();
  const execCommandSpy = vi.fn(() => options.execCommandResult ?? true);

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
    setTimeout,
    clearTimeout,
    alert: alertSpy,
    fetch: options.fetchImpl,
    navigator: options.clipboardImpl === null ? {} : { clipboard: options.clipboardImpl },
    window: {
      location: { search: '?source=web' },
      addEventListener: () => {}
    },
    localStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    sessionStorage: { getItem: () => null, setItem: () => {}, removeItem: () => {} },
    document: {
      body: bodyEl,
      head: null, // prevents real external script loading in VM tests
      addEventListener: () => {},
      execCommand: execCommandSpy,
      getElementById: (id: string) => elements.get(id) || null,
      createElement: () => {
        const node: any = {
          className: '',
          style: {},
          innerHTML: '',
          textContent: '',
          value: '',
          children: [],
          attributes: {},
          parentNode: null,
          setAttribute(k: string, v: string) {
            this.attributes[k] = v;
          },
          focus() {},
          select() {},
          appendChild(child: any) {
            child.parentNode = this;
            this.children.push(child);
            return child;
          }
        };
        return node;
      }
    }
  };

  if (options.withRazorpay !== false) {
    sandbox.Razorpay = function MockRazorpay(this: any, opts: any) {
      this.options = opts;
      this.on = () => {};
      this.open = () => rzpOpenSpy(opts);
    };
  }

  vm.runInNewContext(extractSiteAuditInlineScript(html), sandbox);
  return { sandbox, elements, alertSpy, rzpOpenSpy, execCommandSpy };
}

function createMockFetcher(responses: Record<string, { statusCode: number; body: string; contentType?: string }>) {
  return {
    fetch: async (url: string) => {
      const parsed = new URL(url);
      const entry = responses[url] || responses[parsed.pathname];
      if (!entry) {
        throw new Error(`Not found in mock fetcher: ${url}`);
      }
      return {
        finalUrl: url,
        statusCode: entry.statusCode,
        headers: { 'content-type': entry.contentType || 'text/html; charset=utf-8' },
        body: entry.body,
        bytesRead: Buffer.byteLength(entry.body),
        redirectCount: 0,
        fetchTimeMs: 12
      };
    }
  } as any;
}

describe('SiteFix Checkout Fixes, Scanner Credibility & Indexable /sitefix Discovery Page', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    closeDb();
    getDb();
    resetSitemapCacheForTesting();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it('1) Scanner robots.txt check triggers robots_txt_disallow_all ONLY on exact Disallow: /, never on Disallow: /api/v1/auth/ or /admin', async () => {
    const cleanHtml = `<!DOCTYPE html><html lang="en"><head>
      <title>Clean SiteFix Target Website Title</title>
      <meta name="description" content="A clean, well-structured website with valid metadata, Open Graph, JSON-LD, and scoped robots.txt directives.">
      <link rel="canonical" href="https://clean.example.com/">
      <meta property="og:type" content="website">
      <meta property="og:title" content="Clean SiteFix Target Website Title">
      <meta property="og:description" content="Valid social description for clean target site.">
      <meta property="og:url" content="https://clean.example.com/">
      <meta property="og:image" content="https://clean.example.com/og.jpg">
      <meta property="og:image:width" content="1200">
      <meta property="og:image:height" content="630">
      <meta name="twitter:card" content="summary_large_image">
      <script type="application/ld+json">{"@context":"https://schema.org","@type":"WebSite","name":"Clean","url":"https://clean.example.com/"}</script>
    </head><body><h1>Clean SiteFix Target</h1><p>Substantive body content exceeding fifty characters cleanly.</p></body></html>`;

    const scopedRobots = [
      'User-agent: *',
      'Allow: /',
      'Disallow: /api/v1/auth/',
      'Disallow: /admin',
      'Sitemap: https://clean.example.com/sitemap.xml'
    ].join('\n');

    const scopedScanner = new SiteAuditScanner({
      fetcher: createMockFetcher({
        '/': { statusCode: 200, body: cleanHtml },
        '/robots.txt': { statusCode: 200, body: scopedRobots, contentType: 'text/plain' },
        '/sitemap.xml': {
          statusCode: 200,
          body: '<?xml version="1.0"?><urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9"><url><loc>https://clean.example.com/</loc></url></urlset>',
          contentType: 'application/xml'
        }
      })
    });
    const scopedResult = await scopedScanner.scanUrl({
      url: 'https://clean.example.com/',
      userConfirmedOwnership: true
    });
    expect(scopedResult.diagnostics.robotsAndSitemap.robotsTxtDisallowsAll).toBe(false);
    expect(scopedResult.findings.some((f) => f.id === 'robots_txt_disallow_all')).toBe(false);

    const blockingRobots = ['User-agent: *', 'Disallow: / # block staging crawlers'].join('\n');
    const blockingScanner = new SiteAuditScanner({
      fetcher: createMockFetcher({
        '/': { statusCode: 200, body: cleanHtml },
        '/robots.txt': { statusCode: 200, body: blockingRobots, contentType: 'text/plain' },
        '/sitemap.xml': { statusCode: 404, body: 'Not Found', contentType: 'text/plain' }
      })
    });
    const blockingResult = await blockingScanner.scanUrl({
      url: 'https://clean.example.com/',
      userConfirmedOwnership: true
    });
    expect(blockingResult.diagnostics.robotsAndSitemap.robotsTxtDisallowsAll).toBe(true);
    expect(blockingResult.findings.some((f) => f.id === 'robots_txt_disallow_all' && f.severity === 'HIGH')).toBe(true);
  });

  it('2) SiteFix renderResults() strictly counts HIGH/CRITICAL, MEDIUM, and LOW separately without miscounting LOW warnings as Medium Priority Issues', () => {
    process.env.DIRECT_UPI_VPA = 'merchant@okaxis';
    delete process.env.DIRECT_UPI_QR_URL;

    const html = renderSiteAuditPage();
    const { sandbox, elements } = createInteractiveSiteAuditVm(html, {
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ success: true }) })
    });

    sandbox.renderResults({
      auditId: 'aud_sev_check_1',
      score: 94,
      overallStatus: 'PASS',
      scoreExplanation: 'Only low-priority warnings detected.',
      url: 'https://example.com',
      domain: 'example.com',
      findings: [
        { category: 'SOCIAL', title: 'Missing Twitter Card', status: 'WARNING', severity: 'LOW', recommendation: 'Add twitter:card' },
        { category: 'META', title: 'Title Slightly Long', status: 'WARNING', severity: 'LOW', recommendation: 'Trim title to 60 chars' },
        { category: 'SEO', title: 'Canonical Present', status: 'PASS', severity: 'INFO', recommendation: 'No action needed' }
      ]
    });

    const bannerHtml = elements.get('findingsSummaryBanner').innerHTML;
    expect(bannerHtml).toContain('0 High Priority Issues');
    expect(bannerHtml).toContain('0 Medium Priority Issues');
    expect(bannerHtml).toContain('2 Low Warnings');
  });

  it('3) Desktop #upiFallbackCard renders scannable SVG QR when DIRECT_UPI_QR_URL is unset, high-contrast white #upiDeepLinkAnchor, and working inline checkout/copy/UTR flows', async () => {
    process.env.DIRECT_UPI_VPA = 'merchant@okaxis';
    process.env.DIRECT_UPI_PAYEE_NAME = 'SiteFix AI';
    delete process.env.DIRECT_UPI_QR_URL;

    const upiUri = 'upi://pay?pa=merchant@okaxis&pn=SiteFix%20AI&cu=INR&am=499';
    const matrix = encodeQrMatrix(upiUri);
    expect(matrix.version).toBeGreaterThanOrEqual(3);
    expect(matrix.size).toBe(matrix.version * 4 + 17);
    // Verify top-left 7x7 finder outer border dark modules
    expect(matrix.modules[0]).toBe(1);
    expect(matrix.modules[6]).toBe(1);
    expect(matrix.modules[6 * matrix.size + 6]).toBe(1);
    const svg = renderUpiQrSvg(upiUri);
    expect(svg).toContain('<svg ');
    expect(svg).toContain('<path d="M');

    const html = renderSiteAuditPage();
    expect(html).toContain('Direct UPI Payment Option (Live INR via GPay / PhonePe / Paytm)');
    expect(html).toContain('pattern="[0-9]{12}"');
    expect(html).toContain('id="upiDesktopQrBox"');
    expect(html).toContain('<svg xmlns="http://www.w3.org/2000/svg"');
    expect(html).toContain('#upiDeepLinkAnchor, #upiDeepLinkAnchor:visited, #upiDeepLinkAnchor:hover {\n      color: #ffffff !important;');
    expect(html).toContain('id="checkoutInlineError"');

    // Test Razorpay inline email validation + missing SDK graceful inline error + clipboard fallback + UTR validation/submission
    const upiClaimPosts: any[] = [];
    const { sandbox, elements, alertSpy, execCommandSpy } = createInteractiveSiteAuditVm(html, {
      withRazorpay: false,
      clipboardImpl: {
        writeText: async () => {
          throw new Error('Clipboard denied in test');
        }
      },
      fetchImpl: async (url: string, init?: any) => {
        if (url === '/api/v1/tools/site-audit/readiness') {
          return {
            ok: true,
            status: 200,
            json: async () => ({ status: 'READY', isReady: true, paymentReadiness: { paymentMode: 'LIVE' } })
          };
        }
        if (url === '/api/v1/tools/site-audit/scan') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              result: {
                auditId: 'aud_checkout_inline_1',
                score: 80,
                overallStatus: 'NEEDS_IMPROVEMENT',
                scoreExplanation: 'Missing OG image',
                url: 'https://example.com',
                domain: 'example.com',
                findings: []
              }
            })
          };
        }
        if (url === '/api/v1/payments/razorpay/create-order') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              success: true,
              keyId: 'rzp_live_12345',
              orderId: 'ord_live_1',
              razorpayOrderId: 'order_live_1',
              amount: 49900,
              currency: 'INR',
              isTestMode: false
            })
          };
        }
        if (url === '/api/v1/offer/upi-claim') {
          upiClaimPosts.push(JSON.parse(init?.body || '{}'));
          return {
            ok: true,
            status: 200,
            json: async () => ({ success: true, data: { claimId: 'claim_live_99', status: 'PAYMENT_CLAIMED' } })
          };
        }
        return { ok: true, status: 200, json: async () => ({ success: true }) };
      }
    });

    await sandbox.checkReadiness();
    await sandbox.handleAudit({ preventDefault: () => {} });

    // 1. Clicking checkout with empty email shows inline error (zero window.alert)
    elements.get('checkoutBuyerEmailInput').value = '';
    await sandbox.initiateCheckout();
    expect(alertSpy).not.toHaveBeenCalled();
    expect(elements.get('checkoutInlineError').style.display).toBe('block');
    expect(elements.get('checkoutInlineError').textContent).toContain('Buyer Delivery Email');

    // 2. Clicking checkout with valid email when Razorpay SDK failed to load shows actionable inline error
    elements.get('checkoutBuyerEmailInput').value = 'founder@example.com';
    await sandbox.initiateCheckout();
    expect(alertSpy).not.toHaveBeenCalled();
    expect(elements.get('checkoutInlineError').style.display).toBe('block');
    expect(elements.get('checkoutInlineError').textContent).toContain('Razorpay Checkout script could not load');
    expect(elements.get('checkoutBtn').disabled).toBe(false);

    // 3. Copy UPI ID falls back cleanly to execCommand('copy') and shows Copied VPA!
    const copyBtn = elements.get('copyUpiVpaBtn');
    await sandbox.copySiteFixUpiVpa(copyBtn);
    expect(execCommandSpy).toHaveBeenCalledWith('copy');
    expect(copyBtn.innerText).toBe('Copied VPA!');
    expect(elements.get('upiCopyFeedback').textContent).toContain('merchant@okaxis');

    // 4. Invalid UTR shows visible inline error instead of alert
    elements.get('upiUtrInput').value = '12345';
    await sandbox.submitSiteAuditUpiClaim({ preventDefault: () => {} });
    expect(alertSpy).not.toHaveBeenCalled();
    expect(elements.get('upiClaimResultMsg').style.display).toBe('block');
    expect(elements.get('upiClaimResultMsg').textContent).toContain('12-digit numeric UPI UTR');

    // 5. Valid 12-digit UTR submits cleanly and confirms PAYMENT_CLAIMED
    elements.get('upiUtrInput').value = '412345678901';
    await sandbox.submitSiteAuditUpiClaim({ preventDefault: () => {} });
    expect(upiClaimPosts.length).toBe(1);
    expect(upiClaimPosts[0].utr).toBe('412345678901');
    expect(upiClaimPosts[0].amountINR).toBe(499);
    expect(elements.get('upiClaimResultMsg').innerHTML).toContain('PAYMENT_CLAIMED');
    expect(elements.get('upiClaimResultMsg').innerHTML).toContain('claim_live_99');
  });

  it('4) /sitefix, /, /og-sitefix.jpg, and /sitemap.xml serve cleanly and both / and /sitefix pass SiteAuditScanner with zero High-priority defects', async () => {
    const [homeRes, sitefixRes, ogImgRes, robotsRes, sitemapRes] = await Promise.all([
      app.request('/'),
      app.request('/sitefix'),
      app.request('/og-sitefix.jpg'),
      app.request('/robots.txt'),
      app.request('/sitemap.xml')
    ]);

    expect(homeRes.status).toBe(200);
    expect(sitefixRes.status).toBe(200);
    expect(ogImgRes.status).toBe(200);
    expect(ogImgRes.headers.get('content-type')).toContain('image/jpeg');
    const ogBytes = new Uint8Array(await ogImgRes.arrayBuffer());
    expect(ogBytes.byteLength).toBeGreaterThan(10_000);

    const homeHtml = await homeRes.text();
    const sitefixHtml = await sitefixRes.text();
    const robotsTxt = await robotsRes.text();
    const sitemapXml = await sitemapRes.text();

    // Homepage links clearly to /sitefix and includes og:image + twitter:card
    expect(homeHtml).toContain('href="/sitefix"');
    expect(homeHtml).toContain('property="og:image"');
    expect(homeHtml).toContain('/og-sitefix.jpg');
    expect(homeHtml).toContain('name="twitter:card" content="summary_large_image"');

    // /sitefix is indexable, includes og:image, twitter:card, JSON-LD, /tools/site-audit, and all 4 free tools
    expect(sitefixHtml).toContain('<meta name="robots" content="index, follow">');
    expect(sitefixHtml).toContain('property="og:image" content="https://ai-marketing-organization.onrender.com/og-sitefix.jpg"');
    expect(sitefixHtml).toContain('<meta name="twitter:card" content="summary_large_image">');
    expect(sitefixHtml).toContain('application/ld+json');
    expect(sitefixHtml).toContain('SoftwareApplication');
    expect(sitefixHtml).toContain('/tools/site-audit');
    expect(sitefixHtml).toContain('/tools/whatsapp-link-preview-checker');
    expect(sitefixHtml).toContain('/tools/open-graph-checker');
    expect(sitefixHtml).toContain('/tools/json-ld-tester');
    expect(sitefixHtml).toContain('/tools/robots-and-sitemap-validator');

    // /sitemap.xml includes /sitefix
    expect(sitemapXml).toContain('<loc>https://ai-marketing-organization.onrender.com/sitefix</loc>');

    // Self-audit BOTH / and /sitefix with SiteAuditScanner -> ZERO High-priority defects!
    const origin = 'https://ai-marketing-organization.onrender.com';
    const selfScanner = new SiteAuditScanner({
      fetcher: createMockFetcher({
        [`${origin}/`]: { statusCode: 200, body: homeHtml },
        [`${origin}/sitefix`]: { statusCode: 200, body: sitefixHtml },
        [`${origin}/robots.txt`]: { statusCode: 200, body: robotsTxt, contentType: 'text/plain' },
        [`${origin}/sitemap.xml`]: { statusCode: 200, body: sitemapXml, contentType: 'application/xml' }
      })
    });

    const homeAudit = await selfScanner.scanUrl({ url: `${origin}/`, userConfirmedOwnership: true });
    const homeHigh = homeAudit.findings.filter(
      (f) => (f.severity === 'HIGH' || f.severity === 'CRITICAL') && f.status !== 'PASS'
    );
    expect(homeHigh).toEqual([]);

    const sitefixAudit = await selfScanner.scanUrl({ url: `${origin}/sitefix`, userConfirmedOwnership: true });
    const sitefixHigh = sitefixAudit.findings.filter(
      (f) => (f.severity === 'HIGH' || f.severity === 'CRITICAL') && f.status !== 'PASS'
    );
    expect(sitefixHigh).toEqual([]);
  });
});
