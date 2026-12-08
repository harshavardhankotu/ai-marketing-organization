import crypto from 'node:crypto';
import vm from 'node:vm';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { app } from '../../src/index.js';
import { closeDb, getDb } from '../../src/db/client.js';
import { OwnerAuthService } from '../../src/auth/owner-auth.js';
import { RazorpayStandardAdapter } from '../../src/payments/razorpay-adapter.js';
import { renderSiteAuditPage } from '../../src/tools/site-audit/site-audit-page.js';
import {
  getSiteFixFunnelAttributionSummarySync,
  normalizeSiteFixSource,
  reconstructSiteFixBuyerJourney,
  recordSiteFixFunnelEvent
} from '../../src/tools/site-audit/sitefix-funnel-attribution.js';
import { computeSiteFixFunnelProgression } from '../../src/revenue/owner-digest.js';

function extractMainInlineScript(html: string): string {
  const regex = /<script(?![^>]*src=)[^>]*>([\s\S]*?)<\/script>/gi;
  let match: RegExpExecArray | null;
  let longest = '';
  while ((match = regex.exec(html)) !== null) {
    if (match[1].length > longest.length) {
      longest = match[1];
    }
  }
  return longest;
}

function makeMockElement(id: string) {
  const attrs = new Map<string, string>();
  return {
    id,
    value: '',
    textContent: '',
    innerText: '',
    innerHTML: '',
    disabled: false,
    href: '',
    style: { display: '' } as Record<string, string>,
    getAttribute: (name: string) => attrs.get(name) ?? null,
    setAttribute: (name: string, val: string) => { attrs.set(name, String(val)); },
    removeAttribute: (name: string) => { attrs.delete(name); },
    classList: {
      add: () => {},
      remove: () => {},
      contains: () => false
    },
    scrollIntoView: () => {}
  };
}

function runSiteAuditClientVm(opts: {
  html: string;
  search: string;
  fetchImpl: (...args: any[]) => Promise<any>;
}) {
  const elements = new Map<string, any>();
  const ids = [
    'urlInput',
    'targetUrl',
    'scanBtn',
    'loadingSpinner',
    'resultsSection',
    'checkoutBtn',
    'checkoutGateNotice',
    'checkoutStatusText',
    'sandboxTestModeNotice',
    'upiFallbackCard',
    'upiBuyerEmail',
    'upiPayerName',
    'upiUtrInput',
    'upiSubmitBtn',
    'upiClaimStatus',
    'fixPackSummaryList',
    'fixPackIssueCountBadge',
    'buyerEmail',
    'buyerPhone'
  ];
  for (const id of ids) {
    elements.set(id, makeMockElement(id));
  }
  elements.get('buyerEmail').value = 'buyer@clinic.in';
  elements.get('buyerPhone').value = '9876543210';

  const rzpOpenSpy = vi.fn();
  const store = new Map<string, string>();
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
    encodeURIComponent,
    decodeURIComponent,
    setTimeout: () => 0,
    clearTimeout: () => {},
    alert: vi.fn(),
    fetch: opts.fetchImpl,
    window: {
      location: { search: opts.search },
      addEventListener: () => {}
    },
    localStorage: {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => { store.set(k, String(v)); },
      removeItem: (k: string) => { store.delete(k); }
    },
    sessionStorage: {
      getItem: (k: string) => store.get(`s:${k}`) ?? null,
      setItem: (k: string, v: string) => { store.set(`s:${k}`, String(v)); },
      removeItem: (k: string) => { store.delete(`s:${k}`); }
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
        appendChild: () => {}
      })
    },
    Razorpay: function MockRazorpay(this: any, options: any) {
      this.options = options;
      this.on = () => {};
      this.open = () => rzpOpenSpy(options);
    }
  };

  vm.runInNewContext(extractMainInlineScript(opts.html), sandbox);
  return { sandbox, elements, rzpOpenSpy };
}

describe('SiteFix End-to-End Revenue Loop (3 Minimal Wires)', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    closeDb();
    const db = getDb();
    for (const tbl of ['durable_events', 'universal_orders', 'payment_orders', 'manual_upi_claims', 'delivery_tasks', 'site_audits', 'site_audit_runs', 'traffic_sessions']) {
      try {
        db.prepare(`DELETE FROM ${tbl}`).run();
      } catch {}
    }
    RazorpayStandardAdapter.resetInstance();
    process.env.OWN_OFFER_CONFIRMED = 'true';
    process.env.DIRECT_OFFER_TERMS_SHA256 = 'test_sha256_attestation';
    process.env.PUBLIC_SITE_NAME = 'SiteFix India';
    process.env.PUBLIC_AUTHOR_NAME = 'SiteFix Owner';
    process.env.PUBLIC_CONTACT_EMAIL = 'owner@sitefix.in';
    process.env.PUBLIC_SITE_URL = 'https://ai-marketing-organization.onrender.com';
    process.env.OWNER_ACCESS_TOKEN = 'test-owner-secret-token-12345';
    process.env.AUTH_SECRET = 'test-auth-secret-12345';
    process.env.SITE_AUDIT_SIGNING_SECRET = 'test-site-audit-signing-secret-12345';
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    RazorpayStandardAdapter.resetInstance();
    vi.restoreAllMocks();
  });

  describe('Wire 1 — Cash-Safe Checkout on /tools/site-audit', () => {
    it('hides Razorpay sandbox test credentials from public visitors and promotes Live Direct UPI when DIRECT_UPI_VPA is configured', async () => {
      process.env.RAZORPAY_KEY_ID = 'rzp_test_1234567890';
      process.env.RAZORPAY_KEY_SECRET = 'rzp_test_secret_1234567890';
      process.env.DIRECT_UPI_VPA = 'owner@okhdfcbank';

      const res = await app.request('/tools/site-audit', {
        headers: { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' }
      });
      expect(res.status).toBe(200);
      const html = await res.text();
      expect(html).not.toContain('4100 2800 0000 1007');
      expect(html).not.toContain('success@razorpay');
      expect(html).toContain('owner@okhdfcbank');

      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          isReady: true,
          status: 'READY',
          paymentReadiness: {
            paymentMode: 'SANDBOX',
            liveCheckoutReady: false,
            razorpayCheckoutReady: true,
            directUpiVpa: 'owner@okhdfcbank',
            directUpiPayeeName: 'SiteFix India'
          }
        })
      });

      const { sandbox, elements, rzpOpenSpy } = runSiteAuditClientVm({
        html,
        search: '',
        fetchImpl: fetchMock
      });
      await sandbox.checkReadiness();

      // Fake Razorpay test checkout button is hidden and disabled for public visitors
      expect(elements.get('checkoutBtn').style.display).toBe('none');
      expect(elements.get('checkoutBtn').disabled).toBe(true);
      // Live Direct UPI (₹499) is promoted as primary checkout CTA
      expect(elements.get('upiFallbackCard').style.display).toBe('block');
      expect(elements.get('checkoutStatusText').innerHTML).toContain('Live Direct UPI Checkout Active');

      // Attempting to invoke Razorpay sandbox checkout directly fails closed
      await sandbox.initiateCheckout();
      expect(rzpOpenSpy).not.toHaveBeenCalled();
    });

    it('fails closed cleanly with honest unavailable state when neither Live Razorpay nor DIRECT_UPI_VPA is configured', async () => {
      process.env.RAZORPAY_KEY_ID = 'rzp_test_1234567890';
      process.env.RAZORPAY_KEY_SECRET = 'rzp_test_secret_1234567890';
      delete process.env.DIRECT_UPI_VPA;

      const html = renderSiteAuditPage(undefined, { allowSandbox: false });
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({
          isReady: true,
          status: 'READY',
          paymentReadiness: {
            paymentMode: 'SANDBOX',
            liveCheckoutReady: false,
            razorpayCheckoutReady: true,
            directUpiVpa: null
          }
        })
      });

      const { sandbox, elements, rzpOpenSpy } = runSiteAuditClientVm({
        html,
        search: '',
        fetchImpl: fetchMock
      });
      await sandbox.checkReadiness();

      expect(elements.get('checkoutBtn').style.display).toBe('none');
      expect(elements.get('checkoutBtn').disabled).toBe(true);
      expect(elements.get('upiFallbackCard').style.display).toBe('none');
      expect(elements.get('checkoutStatusText').innerText).toContain('Live checkout is currently unavailable');
      await sandbox.initiateCheckout();
      expect(rzpOpenSpy).not.toHaveBeenCalled();
    });

    it('unlocks Razorpay sandbox testing strictly via ?sandbox=1 or authenticated owner session', async () => {
      const sandboxRes = await app.request('/tools/site-audit?sandbox=1', {
        headers: { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' }
      });
      expect(sandboxRes.status).toBe(200);
      const sandboxHtml = await sandboxRes.text();
      expect(sandboxHtml).toContain('4100 2800 0000 1007');
      expect(sandboxHtml).toContain('success@razorpay');

      const ownerSession = OwnerAuthService.getInstance().createSession('127.0.0.1', 'Mozilla/5.0');
      const ownerSessionRes = await app.request('/tools/site-audit', {
        headers: {
          'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
          Authorization: `Bearer ${ownerSession.token}`
        }
      });
      expect(ownerSessionRes.status).toBe(200);
      const ownerHtml = await ownerSessionRes.text();
      expect(ownerHtml).toContain('4100 2800 0000 1007');
      expect(ownerHtml).toContain('success@razorpay');

      // Forged/invalid bearer token must NOT unlock sandbox credentials
      const forgedRes = await app.request('/tools/site-audit', {
        headers: {
          'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
          Authorization: 'Bearer invalid-forged-token'
        }
      });
      expect(forgedRes.status).toBe(200);
      const forgedHtml = await forgedRes.text();
      expect(forgedHtml).not.toContain('4100 2800 0000 1007');
      expect(forgedHtml).not.toContain('success@razorpay');
    });
  });

  describe('Wire 2 — End-to-End Acquisition & Customer Identity Bridge', () => {
    it('preserves external UTM channels (linkedin, reddit, hn, google, direct_invite) without collapsing to web', () => {
      expect(normalizeSiteFixSource(undefined, 'web', 'linkedin')).toBe('linkedin');
      expect(normalizeSiteFixSource('web', 'web', 'reddit')).toBe('reddit');
      expect(normalizeSiteFixSource('hn', 'web')).toBe('hn');
      expect(normalizeSiteFixSource('google', 'web')).toBe('google');
      expect(normalizeSiteFixSource('direct_invite', 'web')).toBe('direct_invite');
      expect(normalizeSiteFixSource('cli', 'web', 'linkedin')).toBe('cli');
    });

    it('threads utm_* and prospectId -> auditId -> orderId -> paymentId -> deliveryId end-to-end across all funnel stages and order metadata', async () => {
      process.env.RAZORPAY_KEY_ID = 'rzp_live_1234567890';
      process.env.RAZORPAY_KEY_SECRET = 'rzp_live_secret_key_for_hmac_999';
      RazorpayStandardAdapter.resetInstance();

      const { SiteAuditService } = await import('../../src/tools/site-audit/site-audit-service.js');
      const seededAuditId = 'aud_bridge_linkedin_01';
      vi.spyOn(SiteAuditService.getInstance(), 'executeScan').mockImplementation(async () => {
        getDb().prepare(`
          INSERT OR REPLACE INTO site_audits (
            domain, target_url, business_name, performance_score, seo_score,
            core_web_vitals_json, checklist_json, status, created_at, updated_at
          ) VALUES (
            'brightsmile-clinic.in', 'https://brightsmile-clinic.in', 'BrightSmile Clinic', 78, 62,
            '{}', ?, 'COMPLETED', datetime('now'), datetime('now')
          )
        `).run(
          JSON.stringify({
            items: [
              { id: 'meta_desc', title: 'Missing meta description', status: 'FAIL', severity: 'HIGH', fix: 'Add meta description' }
            ]
          })
        );
        return {
          auditId: seededAuditId,
          targetUrl: 'https://brightsmile-clinic.in',
          domain: 'brightsmile-clinic.in',
          status: 'COMPLETED',
          overallScore: 62,
          checklist: [
            { id: 'meta_desc', title: 'Missing meta description', status: 'FAIL', severity: 'HIGH', fix: 'Add meta description' }
          ]
        } as any;
      });

      const browserHeaders = {
        'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/126.0.0.0 Safari/537.36',
        'x-forwarded-for': '49.36.120.42'
      };
      const prospectId = 'pros_dental_hyderabad_01';

      // Mock upstream fetch for Razorpay order creation
      const originalFetch = globalThis.fetch;
      vi.spyOn(globalThis, 'fetch').mockImplementation(async (input: any, init?: any) => {
        const url = String(input);
        if (url.includes('api.razorpay.com/v1/orders')) {
          return new Response(
            JSON.stringify({
              id: 'order_RzpLiveBridge001',
              amount: 49900,
              currency: 'INR',
              status: 'created'
            }),
            { status: 200, headers: { 'Content-Type': 'application/json' } }
          );
        }
        return originalFetch(input, init);
      });

      // 1. page_view with UTM + prospect_id
      const pageRes = await app.request(
        `/tools/site-audit?utm_source=linkedin&utm_medium=organic&utm_campaign=clinic_q4&utm_content=post_1&prospect_id=${prospectId}`,
        { headers: browserHeaders }
      );
      expect(pageRes.status).toBe(200);

      // 2. scan
      const scanRes = await app.request('/api/v1/tools/site-audit/scan', {
        method: 'POST',
        headers: { ...browserHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          url: 'https://brightsmile-clinic.in',
          userConfirmedOwnership: true,
          utm_source: 'linkedin',
          utm_medium: 'organic',
          utm_campaign: 'clinic_q4',
          utm_content: 'post_1',
          prospect_id: prospectId
        })
      });
      expect(scanRes.status).toBe(200);
      const scanJson = await scanRes.json() as any;
      const auditId = scanJson.result?.auditId || scanJson.data?.auditId || scanJson.auditId;
      expect(auditId).toBe(seededAuditId);

      // 3. preview_displayed beacon
      const previewRes = await app.request('/api/v1/referrals/beacon', {
        method: 'POST',
        headers: { ...browserHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          stage: 'preview_displayed',
          utm_source: 'linkedin',
          utm_medium: 'organic',
          utm_campaign: 'clinic_q4',
          utm_content: 'post_1',
          prospect_id: prospectId,
          auditId
        })
      });
      expect(previewRes.status).toBe(200);

      // 4. checkout_start (create-order)
      const orderRes = await app.request('/api/v1/payments/razorpay/create-order', {
        method: 'POST',
        headers: { ...browserHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          sku: 'SITEFIX_AI_PACK_V1',
          amountINR: 499,
          domainOrUrl: 'brightsmile-clinic.in',
          buyerEmail: 'anita@brightsmile-clinic.in',
          customerName: 'Dr. Anita Rao',
          customerEmail: 'anita@brightsmile-clinic.in',
          customerPhone: '9876543210',
          auditId,
          utm_source: 'linkedin',
          utm_medium: 'organic',
          utm_campaign: 'clinic_q4',
          utm_content: 'post_1',
          prospect_id: prospectId
        })
      });
      expect([200, 201]).toContain(orderRes.status);
      const orderJson = await orderRes.json() as any;
      const orderId = orderJson.orderId || orderJson.data?.orderId;
      const razorpayOrderId = orderJson.razorpayOrderId || orderJson.data?.razorpayOrderId || orderJson.data?.orderId;
      expect(orderId).toBeTruthy();
      expect(razorpayOrderId).toBe('order_RzpLiveBridge001');

      // 5. payment_captured (verify)
      const paymentId = 'pay_LiveBridge001';
      const sig = crypto
        .createHmac('sha256', process.env.RAZORPAY_KEY_SECRET!)
        .update(`${razorpayOrderId}|${paymentId}`)
        .digest('hex');

      const verifyRes = await app.request('/api/v1/payments/razorpay/verify', {
        method: 'POST',
        headers: { ...browserHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          orderId,
          razorpay_order_id: razorpayOrderId,
          razorpay_payment_id: paymentId,
          razorpay_signature: sig,
          auditId
        })
      });
      expect(verifyRes.status).toBe(200);
      const verifyJson = await verifyRes.json() as any;
      expect(verifyJson.success).toBe(true);
      const deliveryId = verifyJson.deliveryId || verifyJson.data?.deliveryId || `deliv_${orderId}_${paymentId}`;
      const downloadUrl: string = verifyJson.downloadUrl || verifyJson.data?.downloadUrl;
      expect(downloadUrl).toBeTruthy();

      // 6. deliverable_downloaded
      const downloadRes = await app.request(downloadUrl, { headers: browserHeaders });
      expect(downloadRes.status).toBe(200);

      // Verify attribution summary preserves linkedin (did NOT collapse into web)
      const summary = getSiteFixFunnelAttributionSummarySync();
      expect(summary.bySource.linkedin).toBeDefined();
      expect(summary.bySource.linkedin.page_view).toBeGreaterThanOrEqual(1);
      expect(summary.bySource.linkedin.scan).toBeGreaterThanOrEqual(1);
      expect(summary.bySource.linkedin.preview_displayed).toBeGreaterThanOrEqual(1);
      expect(summary.bySource.linkedin.checkout_start).toBeGreaterThanOrEqual(1);
      expect(summary.bySource.linkedin.payment_captured).toBeGreaterThanOrEqual(1);
      expect(summary.bySource.linkedin.deliverable_downloaded).toBeGreaterThanOrEqual(1);
      expect(summary.bySource.web.payment_captured).toBe(0);

      // Verify universal_orders.metadata_json persisted full attribution + identity chain
      const db = getDb();
      const orderRow = db.prepare(`SELECT metadata_json FROM universal_orders WHERE id = ?`).get(orderId) as any;
      expect(orderRow).toBeTruthy();
      const meta = JSON.parse(orderRow.metadata_json);
      expect(meta.prospectId).toBe(prospectId);
      expect(meta.auditId).toBe(auditId);
      expect(meta.deliveryId).toBe(deliveryId);
      expect(meta.source).toBe('linkedin');
      expect(meta.utmSource).toBe('linkedin');
      expect(meta.utmMedium).toBe('organic');
      expect(meta.utmCampaign).toBe('clinic_q4');
      expect(meta.utmContent).toBe('post_1');

      // Reconstruct one buyer journey end-to-end starting ONLY from prospectId
      const journey = await reconstructSiteFixBuyerJourney({ prospectId });
      expect(journey).not.toBeNull();
      expect(journey!.prospectId).toBe(prospectId);
      expect(journey!.auditId).toBe(auditId);
      expect(journey!.orderId).toBe(orderId);
      expect(journey!.paymentId).toBe(paymentId);
      expect(journey!.deliveryId).toBe(deliveryId);
      expect(journey!.source).toBe('linkedin');
      expect(journey!.utmSource).toBe('linkedin');
      expect(journey!.utmMedium).toBe('organic');
      expect(journey!.utmCampaign).toBe('clinic_q4');
      expect(journey!.utmContent).toBe('post_1');
      expect(journey!.stages).toEqual(
        expect.arrayContaining([
          'page_view',
          'scan',
          'preview_displayed',
          'checkout_start',
          'payment_captured',
          'deliverable_downloaded'
        ])
      );
    });
  });

  describe('Wire 3 — SiteFix Funnel Progression in /api/v1/owner/today', () => {
    it('deterministically identifies all 4 SiteFix commercial bottlenecks and exact next actions', () => {
      const offerClarity = computeSiteFixFunnelProgression({
        scans: 4,
        previews: 0,
        checkout_starts: 0,
        live_payments: 0,
        downloads: 0
      });
      expect(offerClarity.bottleneck).toBe('OFFER_CLARITY');
      expect(offerClarity.nextCommercialAction.toLowerCase()).toContain('offer clarity');

      const paymentFriction = computeSiteFixFunnelProgression({
        scans: 4,
        previews: 3,
        checkout_starts: 2,
        live_payments: 0,
        downloads: 0
      });
      expect(paymentFriction.bottleneck).toBe('PAYMENT_FRICTION');
      expect(paymentFriction.nextCommercialAction.toLowerCase()).toContain('payment friction');

      const fulfillment = computeSiteFixFunnelProgression({
        scans: 4,
        previews: 3,
        checkout_starts: 2,
        live_payments: 1,
        downloads: 0
      });
      expect(fulfillment.bottleneck).toBe('FULFILLMENT_DELIVERY');
      expect(fulfillment.nextCommercialAction.toLowerCase()).toContain('fulfillment delivery');

      const feedback = computeSiteFixFunnelProgression({
        scans: 4,
        previews: 3,
        checkout_starts: 2,
        live_payments: 1,
        downloads: 1
      });
      expect(feedback.bottleneck).toBe('FEEDBACK_AND_CASE_STUDY');
      expect(feedback.nextCommercialAction.toLowerCase()).toContain('feedback');
      expect(feedback.nextCommercialAction.toLowerCase()).toContain('case-study');
      expect(feedback.outboundGuard).toBe('HUMAN_APPROVAL_REQUIRED_ZERO_COLD_WHATSAPP');
    });

    it('surfaces live measured SiteFix progression on GET /api/v1/owner/today and excludes TEST_SANDBOX captures from live_payments', async () => {
      const ownerToken = OwnerAuthService.getInstance().createSession('127.0.0.1', 'Mozilla/5.0').token;
      const headers = { Authorization: `Bearer ${ownerToken}` };

      // 1. Scan only -> OFFER_CLARITY
      await recordSiteFixFunnelEvent({
        stage: 'scan_completed',
        source: 'reddit',
        utmSource: 'reddit',
        prospectId: 'pros_1',
        auditId: 'aud_1',
        isProbe: false
      });

      let res = await app.request('/api/v1/owner/today', { headers });
      expect(res.status).toBe(200);
      let json = await res.json() as any;
      expect(json.data.sitefixProgression.bottleneck).toBe('OFFER_CLARITY');
      expect(json.data.sitefixProgression.counts).toEqual({
        scans: 1,
        previews: 0,
        checkout_starts: 0,
        live_payments: 0,
        downloads: 0
      });

      // 2. Preview + checkout_start + a TEST_SANDBOX capture (must NOT count as live_payments) -> PAYMENT_FRICTION
      await recordSiteFixFunnelEvent({
        stage: 'preview_displayed',
        source: 'reddit',
        utmSource: 'reddit',
        prospectId: 'pros_1',
        auditId: 'aud_1',
        isProbe: false
      });
      await recordSiteFixFunnelEvent({
        stage: 'checkout_start',
        source: 'reddit',
        utmSource: 'reddit',
        prospectId: 'pros_1',
        auditId: 'aud_1',
        orderId: 'ord_live_1',
        isProbe: false
      });
      getDb().prepare(`
        INSERT INTO universal_orders (
          id, business_id, organization_id, offer_id, offer_title, customer_name,
          customer_email, customer_phone, amount_minor, currency, status, payment_provider,
          fulfillment_status, metadata_json, is_test, created_at, updated_at
        ) VALUES (
          'ord_sandbox_ignored', ?, ?, 'sitefix_core_499', 'SiteFix Core Fix-Pack',
          'Sandbox User', 'sandbox@test.in', '9999999999', 49900, 'INR', 'TEST_CAPTURED', 'RAZORPAY',
          'FULFILLED', '{"mode":"TEST_SANDBOX"}', 1, datetime('now'), datetime('now')
        )
      `).run(OwnerAuthService.PLATFORM_BUSINESS_ID, OwnerAuthService.OWNER_ORGANIZATION_ID);
      await recordSiteFixFunnelEvent({
        stage: 'payment_captured',
        source: 'reddit',
        auditId: 'aud_sandbox',
        orderId: 'ord_sandbox_ignored',
        paymentId: 'pay_sandbox_ignored',
        isProbe: false
      });

      res = await app.request('/api/v1/owner/today', { headers });
      json = await res.json() as any;
      expect(json.data.sitefixProgression.bottleneck).toBe('PAYMENT_FRICTION');
      expect(json.data.sitefixProgression.counts.live_payments).toBe(0);
      expect(json.data.sitefixProgression.counts.checkout_starts).toBe(1);

      // 3. Live payment captured without download -> FULFILLMENT_DELIVERY
      await recordSiteFixFunnelEvent({
        stage: 'payment_captured',
        source: 'reddit',
        utmSource: 'reddit',
        prospectId: 'pros_1',
        auditId: 'aud_1',
        orderId: 'ord_live_1',
        paymentId: 'pay_live_1',
        deliveryId: 'deliv_ord_live_1_pay_live_1',
        isProbe: false
      });

      res = await app.request('/api/v1/owner/today', { headers });
      json = await res.json() as any;
      expect(json.data.sitefixProgression.bottleneck).toBe('FULFILLMENT_DELIVERY');
      expect(json.data.sitefixProgression.counts.live_payments).toBe(1);
      expect(json.data.sitefixProgression.counts.downloads).toBe(0);

      // 4. Deliverable downloaded -> FEEDBACK_AND_CASE_STUDY (zero cold WhatsApp sends)
      await recordSiteFixFunnelEvent({
        stage: 'deliverable_downloaded',
        source: 'reddit',
        utmSource: 'reddit',
        prospectId: 'pros_1',
        auditId: 'aud_1',
        orderId: 'ord_live_1',
        paymentId: 'pay_live_1',
        deliveryId: 'deliv_ord_live_1_pay_live_1',
        isProbe: false
      });

      res = await app.request('/api/v1/owner/today', { headers });
      json = await res.json() as any;
      expect(json.data.sitefixProgression.bottleneck).toBe('FEEDBACK_AND_CASE_STUDY');
      expect(json.data.sitefixProgression.counts.downloads).toBe(1);
      expect(json.data.sitefixProgression.outboundGuard).toBe('HUMAN_APPROVAL_REQUIRED_ZERO_COLD_WHATSAPP');
      expect(json.data.sitefixProgression.nextCommercialAction.toLowerCase()).toContain('case-study');
    });
  });
});
