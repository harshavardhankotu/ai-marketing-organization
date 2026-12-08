import { createHmac, timingSafeEqual, randomUUID } from 'crypto';
import { isProduction, isPlaceholderCredential, normalizeSecretValue } from '../config/env.js';
import { getDb } from '../db/client.js';
import { D1RevenueRepository } from '../db/d1-revenue-repository.js';
import { D1Client } from '../db/d1-client.js';
import { SiteAuditFixPackGenerator } from '../tools/site-audit/site-audit-fixpack-generator.js';
import { TelegramBotAdapter } from '../integrations/telegram-adapter.js';
import { BrevoMcpClient } from '../integrations/brevo-mcp-client.js';
import { getTrustedPublicSiteUrl } from '../config/env.js';

export interface RazorpayStandardOrderParams {
  sku?: string;
  domainOrUrl?: string;
  buyerEmail?: string;
  customerName?: string;
  amountINR?: number;
  idempotencyKey?: string;
  auditId?: string;
  prospectId?: string;
  source?: string;
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  utmContent?: string;
  notes?: Record<string, string>;
}

export interface B2BOrderParams {
  proposalId: string;
  customerEmail?: string;
  customerName?: string;
  customerPhone?: string;
  notes?: Record<string, string>;
}

export interface RazorpayStandardOrderResult {
  success: boolean;
  keyId: string;
  orderId: string;
  razorpayOrderId: string;
  amount: number; // in paise
  amountPaise?: number;
  amountINR?: number;
  sku?: string;
  offerId?: string;
  proposalId?: string;
  auditId?: string;
  prospectId?: string;
  idempotencyKey?: string;
  idempotentReplay?: boolean;
  currency: 'INR';
  isTestMode: boolean;
}

export interface RazorpayVerifyParams {
  orderId?: string;
  razorpay_order_id?: string;
  razorpay_payment_id: string;
  razorpay_signature?: string;
  method?: string;
  isWebhook?: boolean;
}

export interface RazorpayVerifyResult {
  success: boolean;
  paymentCaptured?: boolean;
  orderId: string;
  razorpayPaymentId: string;
  status: 'CAPTURED' | 'TEST_CAPTURED';
  auditId?: string;
  prospectId?: string;
  deliveryId?: string;
  downloadUrl?: string;
  downloadToken?: string;
  recheckToken?: string;
  mode: 'LIVE' | 'TEST_SANDBOX';
  fulfillmentStatus?: string;
  deliverableStatus?: 'READY' | 'PENDING';
  emailReceiptStatus?: 'SENT' | 'PENDING_RETRY' | 'SKIPPED_UNCONFIGURED';
  retryRequired?: boolean;
  message?: string;
}

export interface RazorpayAuthProbeResult {
  providerAcceptedAuth: boolean;
  httpStatus: number | null;
  authDiagnosticCode: 'OK' | 'MISSING_KEYS' | 'MODE_PREFIX_MISMATCH' | 'RAZORPAY_401_REJECTED_SECRET' | 'NETWORK_ERROR';
  authStatus: 'NOT_CONFIGURED' | 'CREDENTIALS_PRESENT' | 'PROVIDER_AUTHENTICATED' | 'AUTH_FAILED';
  keyMode: 'LIVE' | 'TEST_SANDBOX' | 'NONE';
  timestamp: string;
}

export class RazorpayStandardAdapter {
  private static instance: RazorpayStandardAdapter;
  private static cachedAuthProbe: RazorpayAuthProbeResult | null = null;
  private static authProbeLastChecked: number = 0;
  private static inFlightAuthProbe: Promise<RazorpayAuthProbeResult> | null = null;
  private static inFlightStandardOrders = new Map<string, Promise<RazorpayStandardOrderResult>>();
  private d1Repo = D1RevenueRepository.getInstance();
  private d1 = D1Client.getInstance();

  public static getInstance(): RazorpayStandardAdapter {
    if (!RazorpayStandardAdapter.instance) {
      RazorpayStandardAdapter.instance = new RazorpayStandardAdapter();
    }
    return RazorpayStandardAdapter.instance;
  }

  public static getCachedAuthProbe(): RazorpayAuthProbeResult | null {
    return RazorpayStandardAdapter.cachedAuthProbe;
  }

  public static setCachedAuthProbe(probe: RazorpayAuthProbeResult | null): void {
    RazorpayStandardAdapter.cachedAuthProbe = probe;
    RazorpayStandardAdapter.authProbeLastChecked = probe ? Date.now() : 0;
  }

  public async probeRazorpayAuth(forceRefresh = false): Promise<RazorpayAuthProbeResult> {
    const now = Date.now();
    if (!forceRefresh && RazorpayStandardAdapter.cachedAuthProbe && (now - RazorpayStandardAdapter.authProbeLastChecked < 60000)) {
      return RazorpayStandardAdapter.cachedAuthProbe;
    }
    if (!forceRefresh && RazorpayStandardAdapter.inFlightAuthProbe) {
      return RazorpayStandardAdapter.inFlightAuthProbe;
    }

    const runProbe = async (): Promise<RazorpayAuthProbeResult> => {

    let creds: { keyId: string; keySecret: string; isLive: boolean; mode: 'LIVE' | 'TEST_SANDBOX' } | null = null;
    let resolveErrorMsg = '';
    try {
      creds = this.resolveCredentials();
    } catch (err: any) {
      resolveErrorMsg = String(err?.message || '');
    }

    if (!creds || !creds.keyId || !creds.keySecret || isPlaceholderCredential(creds.keyId) || isPlaceholderCredential(creds.keySecret)) {
      const isMismatch = resolveErrorMsg.includes('MODE_PREFIX_MISMATCH');
      const res: RazorpayAuthProbeResult = {
        providerAcceptedAuth: false,
        httpStatus: null,
        authDiagnosticCode: isMismatch ? 'MODE_PREFIX_MISMATCH' : 'MISSING_KEYS',
        authStatus: isMismatch ? 'AUTH_FAILED' : 'NOT_CONFIGURED',
        keyMode: 'NONE',
        timestamp: new Date().toISOString()
      };
      RazorpayStandardAdapter.setCachedAuthProbe(res);
      return res;
    }

    if (creds.keyId.includes('fallback') || creds.keySecret.includes('fallback')) {
      const res: RazorpayAuthProbeResult = {
        providerAcceptedAuth: false,
        httpStatus: null,
        authDiagnosticCode: 'OK',
        authStatus: 'CREDENTIALS_PRESENT',
        keyMode: creds.mode,
        timestamp: new Date().toISOString()
      };
      RazorpayStandardAdapter.setCachedAuthProbe(res);
      return res;
    }

    try {
      const basicAuth = Buffer.from(`${creds.keyId}:${creds.keySecret}`).toString('base64');
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), 5000);
      let res: Response;
      try {
        res = await fetch('https://api.razorpay.com/v1/orders?count=1', {
          method: 'GET',
          headers: {
            Authorization: `Basic ${basicAuth}`,
            'User-Agent': 'SiteFix-AI-Revenue-Engine/1.0'
          },
          signal: controller.signal
        });
      } finally {
        clearTimeout(timeoutId);
      }

      if (res.status === 200) {
        const probeRes: RazorpayAuthProbeResult = {
          providerAcceptedAuth: true,
          httpStatus: 200,
          authDiagnosticCode: 'OK',
          authStatus: 'PROVIDER_AUTHENTICATED',
          keyMode: creds.mode,
          timestamp: new Date().toISOString()
        };
        RazorpayStandardAdapter.setCachedAuthProbe(probeRes);
        return probeRes;
      } else if (res.status === 401) {
        const probeRes: RazorpayAuthProbeResult = {
          providerAcceptedAuth: false,
          httpStatus: 401,
          authDiagnosticCode: 'RAZORPAY_401_REJECTED_SECRET',
          authStatus: 'AUTH_FAILED',
          keyMode: creds.mode,
          timestamp: new Date().toISOString()
        };
        RazorpayStandardAdapter.setCachedAuthProbe(probeRes);
        return probeRes;
      } else {
        const probeRes: RazorpayAuthProbeResult = {
          providerAcceptedAuth: false,
          httpStatus: res.status,
          authDiagnosticCode: 'OK',
          authStatus: 'AUTH_FAILED',
          keyMode: creds.mode,
          timestamp: new Date().toISOString()
        };
        RazorpayStandardAdapter.setCachedAuthProbe(probeRes);
        return probeRes;
      }
    } catch {
      const probeRes: RazorpayAuthProbeResult = {
        providerAcceptedAuth: false,
        httpStatus: null,
        authDiagnosticCode: 'NETWORK_ERROR',
        authStatus: 'AUTH_FAILED',
        keyMode: creds.mode,
        timestamp: new Date().toISOString()
      };
      RazorpayStandardAdapter.setCachedAuthProbe(probeRes);
      return probeRes;
    }
    };

    RazorpayStandardAdapter.inFlightAuthProbe = runProbe().finally(() => {
      RazorpayStandardAdapter.inFlightAuthProbe = null;
    });
    return RazorpayStandardAdapter.inFlightAuthProbe;
  }

  public static resetInstance(): void {
    (RazorpayStandardAdapter as any).instance = undefined;
    RazorpayStandardAdapter.inFlightStandardOrders.clear();
  }

  /**
   * Flexible paired credential resolution (Spec Stage P.3.3 & P.3.4 Task B):
   * Key ID and Secret must form a complete, matching pair.
   * Strict mode selection via process.env.RAZORPAY_MODE ('test' or 'live').
   * Supports rzp_test_* in RAZORPAY_KEY_ID + RAZORPAY_KEY_SECRET or RAZORPAY_TEST_KEY_ID + RAZORPAY_TEST_KEY_SECRET.
   * Never mixes a key ID from one variable prefix with a secret from another prefix.
   */
  public resolveCredentials(): { keyId: string; keySecret: string; isLive: boolean; mode: 'LIVE' | 'TEST_SANDBOX' } {
    const rawMode = (process.env.RAZORPAY_MODE || '').trim().toLowerCase();
    if (rawMode && rawMode !== 'test' && rawMode !== 'live') {
      throw new Error(`INVALID_RAZORPAY_MODE: Unknown RAZORPAY_MODE '${process.env.RAZORPAY_MODE}'. Must be 'test' or 'live'.`);
    }

    const liveKeyId = normalizeSecretValue(process.env.RAZORPAY_KEY_ID || process.env.RAZORPAY_KEY);
    const liveSecret = normalizeSecretValue(process.env.RAZORPAY_KEY_SECRET || process.env.RAZORPAY_SECRET);
    const testKeyId = normalizeSecretValue(process.env.RAZORPAY_TEST_KEY_ID);
    const testSecret = normalizeSecretValue(process.env.RAZORPAY_TEST_KEY_SECRET);

    // Strictly block any cross-mixing
    if (
      (liveKeyId.startsWith('rzp_test_') && liveSecret.startsWith('rzp_live_')) ||
      (liveKeyId.startsWith('rzp_live_') && liveSecret.startsWith('rzp_test_')) ||
      testKeyId.startsWith('rzp_live_') ||
      testSecret.startsWith('rzp_live_')
    ) {
      throw new Error('MODE_PREFIX_MISMATCH: Cross-mixing live and test Razorpay key ID and secret is strictly prohibited.');
    }

    const hasLivePair = liveKeyId.startsWith('rzp_live_') &&
      !isPlaceholderCredential(liveKeyId) &&
      liveSecret.length > 0 &&
      !liveSecret.startsWith('rzp_test_') &&
      !isPlaceholderCredential(liveSecret);

    const hasTestInMainPair = liveKeyId.startsWith('rzp_test_') &&
      !isPlaceholderCredential(liveKeyId) &&
      liveSecret.length > 0 &&
      !liveSecret.startsWith('rzp_live_') &&
      !isPlaceholderCredential(liveSecret);

    const hasDedicatedTestPair = testKeyId.startsWith('rzp_test_') &&
      !isPlaceholderCredential(testKeyId) &&
      testSecret.length > 0 &&
      !testSecret.startsWith('rzp_live_') &&
      !isPlaceholderCredential(testSecret);

    // Strict Live Mode
    if (rawMode === 'live') {
      if (liveKeyId.startsWith('rzp_test_')) {
        throw new Error('MODE_PREFIX_MISMATCH: Test Razorpay credentials cannot be used when RAZORPAY_MODE=live.');
      }
      if (hasLivePair) {
        return { keyId: liveKeyId, keySecret: liveSecret, isLive: true, mode: 'LIVE' };
      }
      throw new Error('PAYMENT_PROVIDER_NOT_CONFIGURED: Valid live Razorpay credentials (rzp_live_*) required when RAZORPAY_MODE=live.');
    }

    // Strict Test Mode
    if (rawMode === 'test') {
      if (hasDedicatedTestPair) {
        return { keyId: testKeyId, keySecret: testSecret, isLive: false, mode: 'TEST_SANDBOX' };
      }
      if (hasTestInMainPair) {
        return { keyId: liveKeyId, keySecret: liveSecret, isLive: false, mode: 'TEST_SANDBOX' };
      }
      if (liveKeyId.startsWith('rzp_live_')) {
        throw new Error('MODE_PREFIX_MISMATCH: Live Razorpay credentials cannot be used when RAZORPAY_MODE=test.');
      }
      if (!isProduction()) {
        return { keyId: 'rzp_test_sandbox_fallback', keySecret: 'rzp_test_secret_fallback', isLive: false, mode: 'TEST_SANDBOX' };
      }
      throw new Error('PAYMENT_PROVIDER_NOT_CONFIGURED: Valid test Razorpay credentials (rzp_test_*) required when RAZORPAY_MODE=test.');
    }

    // Default resolution: Live first if available
    if (hasLivePair) {
      return { keyId: liveKeyId, keySecret: liveSecret, isLive: true, mode: 'LIVE' };
    }

    // Main pair configured with test keys
    if (hasTestInMainPair) {
      return { keyId: liveKeyId, keySecret: liveSecret, isLive: false, mode: 'TEST_SANDBOX' };
    }

    // Dedicated test pair configured
    if (hasDedicatedTestPair) {
      return { keyId: testKeyId, keySecret: testSecret, isLive: false, mode: 'TEST_SANDBOX' };
    }

    if (!isProduction()) {
      return { keyId: 'rzp_test_sandbox_fallback', keySecret: 'rzp_test_secret_fallback', isLive: false, mode: 'TEST_SANDBOX' };
    }

    throw new Error('PAYMENT_PROVIDER_NOT_CONFIGURED: Valid paired Razorpay credentials (matching key ID and secret) are required.');
  }

  public getCredentialPair(): { keyId: string; keySecret: string; isLive: boolean } {
    const creds = this.resolveCredentials();
    return { keyId: creds.keyId, keySecret: creds.keySecret, isLive: creds.isLive };
  }

  public getKeyId(): string {
    try {
      return this.getCredentialPair().keyId;
    } catch {
      return '';
    }
  }

  public getKeySecret(): string {
    try {
      return this.getCredentialPair().keySecret;
    } catch {
      return '';
    }
  }

  /**
   * Ensures that a genuine customer_journeys record exists for this order before inserting into delivery_tasks.
   * Satisfies the FOREIGN KEY (customer_journey_id) REFERENCES customer_journeys(id) constraint.
   */
  public async ensureCustomerJourney(
    journeyId: string,
    buyerEmail: string,
    customerName: string,
    isLive: boolean,
    stage: string = 'PAYMENT_VERIFIED',
    organizationId: string = 'org_owner_primary',
    businessId: string = 'biz_platform_aro'
  ): Promise<void> {
    const classification = isLive ? 'REAL' : 'TEST';
    const touchpoints = JSON.stringify([{ channel: 'DIRECT_CHECKOUT', at: new Date().toISOString() }]);

    // Anti-IDOR Tenant Authorization Guard (Spec Stage R.1 Task 1 / Comment #10)
    let existingJourney: any = null;
    try {
      if (isProduction() && !process.env.VITEST) {
        existingJourney = await this.d1Repo.queryOne<any>('customer_journeys', 'SELECT id, business_id FROM customer_journeys WHERE id = ?', [journeyId]);
      } else {
        existingJourney = getDb().prepare('SELECT id, business_id FROM customer_journeys WHERE id = ?').get(journeyId) as any;
      }
    } catch {}

    if (existingJourney && existingJourney.business_id && existingJourney.business_id !== businessId) {
      throw new Error(`TENANT_MISMATCH: Journey '${journeyId}' belongs to business '${existingJourney.business_id}' and cannot be modified for business '${businessId}'.`);
    }

    // Try schema with organization_id first (local SQLite schema.ts)
    try {
      await this.d1Repo.executeWrite(
        'customer_journeys',
        `INSERT INTO customer_journeys (
          id, organization_id, business_id, visitor_id, customer_name,
          customer_email, stage, first_touch_channel, last_touch_channel,
          touchpoints_json, classification, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 'DIRECT_CHECKOUT', 'DIRECT_CHECKOUT', ?, ?, datetime('now'), datetime('now'))
        ON CONFLICT(id) DO UPDATE SET
          stage = excluded.stage,
          customer_email = excluded.customer_email,
          updated_at = datetime('now')
        WHERE customer_journeys.business_id = excluded.business_id`,
        [journeyId, organizationId, businessId, journeyId, customerName || 'SiteFix Customer', buyerEmail, stage, touchpoints, classification]
      );
    } catch (err: any) {
      const errMsg = String(err?.message || '');
      if (
        errMsg.includes('no such column: organization_id') ||
        errMsg.includes('has no column named organization_id')
      ) {
        await this.d1Repo.executeWrite(
          'customer_journeys',
          `INSERT INTO customer_journeys (
            id, business_id, visitor_id, customer_name,
            customer_email, stage, first_touch_channel, last_touch_channel,
            touchpoints_json, classification, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'DIRECT_CHECKOUT', 'DIRECT_CHECKOUT', ?, ?, datetime('now'), datetime('now'))
          ON CONFLICT(id) DO UPDATE SET
            stage = excluded.stage,
            customer_email = excluded.customer_email,
            updated_at = datetime('now')
          WHERE customer_journeys.business_id = excluded.business_id`,
          [journeyId, businessId, journeyId, customerName || 'SiteFix Customer', buyerEmail, stage, touchpoints, classification]
        );
      } else {
        console.error(`[RazorpayAdapter] Failed to ensure customer_journey: ${err.message}`);
        throw err;
      }
    }
  }

  /**
   * Server-authoritative SKU price resolution (Spec Stage P.3 & P.3.1).
   * Strictly prevents client price tampering and rejects empty/omitted SKUs.
   */
  public resolveAuthoritativePrice(sku?: string, requestedAmountINR?: number): { amountINR: number; amountPaise: number; canonicalSku: string } {
    if (!sku || !String(sku).trim()) {
      throw new Error('INVALID_SKU: SKU is required. Allowed SKUs: SITEFIX_AI_PACK_V1 (₹499), sitefix_competitor_keyword_pack (₹1,999).');
    }
    const s = String(sku).trim().toLowerCase();

    let expectedINR: number;
    let expectedPaise: number;
    let canonicalSku: string;

    if (s === 'sitefix_competitor_keyword_pack') {
      expectedINR = 1999;
      expectedPaise = 199900;
      canonicalSku = 'sitefix_competitor_keyword_pack';
    } else if (s === 'sitefix_ai_pack_v1' || s === 'sitefix_core_499' || s === 'sitefix_ai_core_fixpack') {
      expectedINR = 499;
      expectedPaise = 49900;
      canonicalSku = 'SITEFIX_AI_PACK_V1';
    } else {
      throw new Error(`INVALID_SKU: Unknown SKU "${sku}". Allowed SKUs: SITEFIX_AI_PACK_V1 (₹499), sitefix_competitor_keyword_pack (₹1,999).`);
    }

    if (requestedAmountINR !== undefined && requestedAmountINR !== null) {
      const parsedINR = Number(requestedAmountINR);
      if (!Number.isFinite(parsedINR) || parsedINR !== expectedINR) {
        throw new Error(`INVALID_SKU: Client-tampered amount ₹${requestedAmountINR} does not match authoritative price ₹${expectedINR} for SKU "${canonicalSku}".`);
      }
    }

    return { amountINR: expectedINR, amountPaise: expectedPaise, canonicalSku };
  }

  private async findExistingOpenStandardOrder(params: {
    canonicalSku: string;
    buyerEmail: string;
    cleanDomain: string;
    idempotencyKey: string;
    auditId: string;
  }): Promise<RazorpayStandardOrderResult | null> {
    if (!params.idempotencyKey && !params.auditId) {
      return null;
    }
    const { keyId, isLive } = this.getCredentialPair();
    const isTestMode = !isLive;
    const sql = `
      SELECT id, provider_order_id, amount_minor, status, metadata_json
      FROM universal_orders
      WHERE offer_id = ? AND customer_email = ? AND status IN ('CHECKOUT', 'CREATED')
      ORDER BY created_at DESC
      LIMIT 20
    `;
    let rows: any[] = [];
    try {
      if (isProduction() && !process.env.VITEST) {
        rows = await this.d1Repo.query<any>('universal_orders', sql, [params.canonicalSku, params.buyerEmail]);
      } else {
        rows = getDb().prepare(sql).all(params.canonicalSku, params.buyerEmail) as any[];
      }
    } catch {
      return null;
    }

    for (const row of rows || []) {
      let meta: any = {};
      try {
        meta = row.metadata_json ? JSON.parse(row.metadata_json) : {};
      } catch {
        continue;
      }
      const rowMode = String(meta?.mode || '').toUpperCase();
      if (rowMode && rowMode !== (isLive ? 'LIVE' : 'TEST_SANDBOX')) {
        continue;
      }
      const rowIdem = String(meta?.idempotencyKey || meta?.notes?.idempotencyKey || '').trim();
      const rowAuditId = String(meta?.auditId || meta?.notes?.auditId || '').trim();
      const rowDomain = String(meta?.domainOrUrl || meta?.notes?.domainOrUrl || '').trim().toLowerCase();

      const idemMatches = Boolean(params.idempotencyKey && rowIdem && rowIdem === params.idempotencyKey);
      const auditMatches = Boolean(
        !params.idempotencyKey &&
        params.auditId &&
        rowAuditId &&
        rowAuditId === params.auditId &&
        (!rowDomain || rowDomain === params.cleanDomain)
      );
      if (!idemMatches && !auditMatches) {
        continue;
      }

      const amountPaise = Number(row.amount_minor || 0);
      return {
        success: true,
        keyId: keyId || 'rzp_test_placeholder',
        orderId: String(row.id),
        razorpayOrderId: String(row.provider_order_id || row.id),
        amount: amountPaise,
        amountPaise,
        amountINR: Math.round(amountPaise / 100),
        sku: params.canonicalSku,
        offerId: params.canonicalSku,
        ...(rowAuditId ? { auditId: rowAuditId } : {}),
        ...(rowIdem ? { idempotencyKey: rowIdem } : {}),
        idempotentReplay: true,
        currency: 'INR',
        isTestMode
      };
    }
    return null;
  }

  /**
   * Server-Side Order Creation (POST /api/v1/payments/razorpay/create-order)
   * Calls POST https://api.razorpay.com/v1/orders with Basic Auth.
   * Enforces per-attempt idempotency (idempotencyKey or auditId+sku+domain+email)
   * so rapid double-clicks/retries return the existing open order cleanly.
   */
  public async createStandardOrder(params: RazorpayStandardOrderParams): Promise<RazorpayStandardOrderResult> {
    const { amountINR, amountPaise, canonicalSku } = this.resolveAuthoritativePrice(params.sku, params.amountINR);

    const rawDomain = String(params.domainOrUrl || '').trim();
    const cleanDomain = rawDomain.replace(/^https?:\/\//i, '').replace(/\/.*$/, '').trim().toLowerCase();
    if (!cleanDomain || !cleanDomain.includes('.') || cleanDomain.length < 3) {
      throw new Error('INVALID_DOMAIN: A valid domain or website URL is required.');
    }

    const buyerEmail = String(params.buyerEmail || '').trim().toLowerCase();
    if (!buyerEmail || !buyerEmail.includes('@') || !buyerEmail.includes('.') || buyerEmail.indexOf('@') >= buyerEmail.lastIndexOf('.')) {
      throw new Error('INVALID_EMAIL: A valid buyer email address is required.');
    }

    const customerName = String(params.customerName || 'SiteFix Customer').trim();
    const idempotencyKey = String(params.idempotencyKey || params.notes?.idempotencyKey || '').trim().slice(0, 120);
    const auditId = String(params.auditId || params.notes?.auditId || '').trim().slice(0, 120);
    const prospectId = String(params.prospectId || params.notes?.prospectId || params.notes?.prospect_id || '').trim().slice(0, 120);
    const source = String(params.source || params.notes?.source || '').trim().slice(0, 48);
    const utmSource = String(params.utmSource || params.notes?.utmSource || params.notes?.utm_source || '').trim().slice(0, 64);
    const utmMedium = String(params.utmMedium || params.notes?.utmMedium || params.notes?.utm_medium || '').trim().slice(0, 64);
    const utmCampaign = String(params.utmCampaign || params.notes?.utmCampaign || params.notes?.utm_campaign || '').trim().slice(0, 96);
    const utmContent = String(params.utmContent || params.notes?.utmContent || params.notes?.utm_content || '').trim().slice(0, 96);
    const { isLive } = this.getCredentialPair();
    const modeTag = isLive ? 'LIVE' : 'TEST_SANDBOX';
    const singleFlightKey = idempotencyKey
      ? `idem:${modeTag}:${idempotencyKey}:${canonicalSku}:${cleanDomain}:${buyerEmail}`
      : (auditId ? `audit:${modeTag}:${auditId}:${canonicalSku}:${cleanDomain}:${buyerEmail}` : '');

    const executeCreation = async (): Promise<RazorpayStandardOrderResult> => {
      const existing = await this.findExistingOpenStandardOrder({
        canonicalSku,
        buyerEmail,
        cleanDomain,
        idempotencyKey,
        auditId
      });
      if (existing) {
        return existing;
      }

      const created = await this.createGatewayOrderAndPersist({
        offerId: canonicalSku,
        amountINR,
        amountPaise,
        cleanDomain,
        buyerEmail,
        customerName,
        customerPhone: '',
        offerDescription: `SiteFix Fix-Pack (${canonicalSku})`,
        notes: {
          sku: canonicalSku,
          domainOrUrl: cleanDomain,
          buyerEmail,
          ...(auditId ? { auditId } : {}),
          ...(prospectId ? { prospectId } : {}),
          ...(source ? { source } : {}),
          ...(utmSource ? { utmSource } : {}),
          ...(utmMedium ? { utmMedium } : {}),
          ...(utmCampaign ? { utmCampaign } : {}),
          ...(utmContent ? { utmContent } : {}),
          ...(idempotencyKey ? { idempotencyKey } : {}),
          ...(params.notes || {})
        },
        extraMeta: {
          sku: canonicalSku,
          domainOrUrl: cleanDomain,
          ...(auditId ? { auditId } : {}),
          ...(prospectId ? { prospectId } : {}),
          ...(source ? { source } : {}),
          ...(utmSource ? { utmSource } : {}),
          ...(utmMedium ? { utmMedium } : {}),
          ...(utmCampaign ? { utmCampaign } : {}),
          ...(utmContent ? { utmContent } : {}),
          ...(idempotencyKey ? { idempotencyKey } : {})
        }
      });
      return {
        ...created,
        ...(auditId ? { auditId } : {}),
        ...(prospectId ? { prospectId } : {}),
        ...(idempotencyKey ? { idempotencyKey } : {}),
        idempotentReplay: false
      };
    };

    if (!singleFlightKey) {
      return executeCreation();
    }

    const existingInFlight = RazorpayStandardAdapter.inFlightStandardOrders.get(singleFlightKey);
    if (existingInFlight) {
      const replayed = await existingInFlight;
      return {
        ...replayed,
        idempotentReplay: true
      };
    }

    const promise = executeCreation().finally(() => {
      RazorpayStandardAdapter.inFlightStandardOrders.delete(singleFlightKey);
    });
    RazorpayStandardAdapter.inFlightStandardOrders.set(singleFlightKey, promise);
    return promise;
  }

  /**
   * Server-Side B2B Order Creation (POST /api/v1/payments/razorpay/create-b2b-order)
   * Looks up proposalId from D1, fails closed if not OWNER_APPROVED or expired,
   * and uses ONLY D1-stored approvedPriceINR.
   */
  public async createB2BOrder(params: B2BOrderParams): Promise<RazorpayStandardOrderResult> {
    const proposalId = String(params.proposalId || '').trim();
    if (!proposalId) {
      throw new Error('PROPOSAL_ID_REQUIRED: proposalId is required.');
    }

    const { B2BPilotService, B2B_PILOT_OFFER_ID } = await import('../revenue/b2b-pilot-service.js');
    const proposal = await B2BPilotService.getInstance().getProposalById(proposalId);
    if (!proposal) {
      throw new Error(`PROPOSAL_NOT_FOUND: No B2B pilot proposal found for ID '${proposalId}'.`);
    }
    if (proposal.approvalStatus === 'EXPIRED' || (proposal.expiresAt && Date.parse(proposal.expiresAt) <= Date.now())) {
      throw new Error(`PROPOSAL_EXPIRED: Proposal '${proposalId}' has expired.`);
    }
    if (proposal.approvalStatus !== 'OWNER_APPROVED' || !proposal.approvedPriceINR || proposal.approvedPriceINR <= 0) {
      throw new Error(`PROPOSAL_NOT_APPROVED: Proposal '${proposalId}' is not owner-approved for checkout (status: ${proposal.approvalStatus}).`);
    }

    const buyerEmail = String(params.customerEmail || proposal.contactEmail || '').trim().toLowerCase();
    if (!buyerEmail || !buyerEmail.includes('@') || !buyerEmail.includes('.') || buyerEmail.indexOf('@') >= buyerEmail.lastIndexOf('.')) {
      throw new Error('INVALID_EMAIL: A valid customerEmail address is required.');
    }

    const amountINR = proposal.approvedPriceINR;
    const amountPaise = Math.round(amountINR * 100);
    const cleanDomain = String(proposal.targetUrl || '').replace(/^https?:\/\//i, '').replace(/\/.*$/, '').trim().toLowerCase() || proposalId;
    const customerName = String(params.customerName || proposal.businessName || 'B2B Client').trim();
    const customerPhone = String(params.customerPhone || '').trim();

    return this.createGatewayOrderAndPersist({
      offerId: B2B_PILOT_OFFER_ID,
      proposalId,
      amountINR,
      amountPaise,
      cleanDomain,
      buyerEmail,
      customerName,
      customerPhone,
      offerDescription: `B2B Pilot Setup (${proposalId})`,
      notes: {
        offerId: B2B_PILOT_OFFER_ID,
        proposalId,
        targetUrl: proposal.targetUrl,
        businessName: proposal.businessName,
        buyerEmail,
        ...(params.notes || {})
      },
      extraMeta: {
        sku: B2B_PILOT_OFFER_ID,
        offerId: B2B_PILOT_OFFER_ID,
        proposalId,
        targetUrl: proposal.targetUrl,
        domainOrUrl: proposal.targetUrl,
        businessName: proposal.businessName,
        scopeNotes: proposal.scopeNotes,
        approvedPriceINR: amountINR
      }
    });
  }

  private async createGatewayOrderAndPersist(input: {
    offerId: string;
    proposalId?: string;
    amountINR: number;
    amountPaise: number;
    cleanDomain: string;
    buyerEmail: string;
    customerName: string;
    customerPhone: string;
    offerDescription: string;
    notes: Record<string, string>;
    extraMeta: Record<string, any>;
  }): Promise<RazorpayStandardOrderResult> {
    const { keyId, keySecret, isLive } = this.getCredentialPair();
    const isTestMode = !isLive;
    const internalOrderId = `ord_rzp_${Date.now()}_${randomUUID().replace(/-/g, '').slice(0, 8)}`;

    let razorpayOrderId = '';
    if (keyId && keySecret && !isPlaceholderCredential(keyId) && !isPlaceholderCredential(keySecret)) {
      const basicAuth = 'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64');
      const orderPayload = {
        amount: input.amountPaise,
        currency: 'INR',
        receipt: internalOrderId.slice(0, 40),
        payment_capture: 1,
        notes: {
          internalOrderId,
          ...input.notes
        }
      };

      try {
        const res = await fetch('https://api.razorpay.com/v1/orders', {
          method: 'POST',
          headers: {
            'Authorization': basicAuth,
            'Content-Type': 'application/json'
          },
          body: JSON.stringify(orderPayload),
          signal: AbortSignal.timeout(15000)
        });

        if (!res.ok) {
          const errText = await res.text();
          throw new Error(`Razorpay API error (${res.status}): ${errText}`);
        }

        const data = (await res.json()) as any;
        razorpayOrderId = String(data?.id || '').trim();
      } catch (err: any) {
        if (isProduction()) {
          throw new Error(`PAYMENT_PROVIDER_FAULT: Failed to create order with Razorpay: ${err.message}`);
        }
        razorpayOrderId = `order_test_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
      }
    } else {
      razorpayOrderId = `order_test_${randomUUID().replace(/-/g, '').slice(0, 14)}`;
    }

    const mode = isLive ? 'LIVE' : 'TEST_SANDBOX';
    const journeyId = `cj_rzp_${internalOrderId}`;

    // Persist parent customer_journey cleanly (for FK integrity & B2B audit trail)
    if (input.proposalId) {
      await this.ensureCustomerJourney(journeyId, input.buyerEmail, input.customerName, isLive, 'CHECKOUT');
    }

    const metadataJson = JSON.stringify({
      ...input.extraMeta,
      buyerEmail: input.buyerEmail,
      customerName: input.customerName,
      journeyId,
      mode,
      keyId: keyId ? `${keyId.slice(0, 8)}...` : 'NONE',
      notes: input.notes
    });

    try {
      await this.d1Repo.executeWrite(
        'universal_orders',
        `INSERT INTO universal_orders (
          id, business_id, organization_id, offer_id, customer_name,
          customer_email, customer_phone, amount_minor, currency, status,
          payment_provider, provider_order_id, metadata_json, created_at, updated_at
        ) VALUES (?, 'biz_platform_aro', 'org_owner_primary', ?, ?, ?, ?, ?, 'INR', 'CHECKOUT', 'RAZORPAY', ?, ?, datetime('now'), datetime('now'))`,
        [
          internalOrderId,
          input.offerId,
          input.customerName,
          input.buyerEmail,
          input.customerPhone || '',
          input.amountPaise,
          razorpayOrderId,
          metadataJson
        ]
      );
    } catch (d1Err: any) {
      console.error(`[RazorpayAdapter] Failed to persist universal_order in D1: ${d1Err.message}`);
      throw new Error(`D1_ORDER_PERSISTENCE_FAILED: Failed to persist order in ledger: ${d1Err.message}`);
    }

    try {
      const isRemoteD1 = this.d1.isRemoteD1WriteAllowed();
      if (isRemoteD1) {
        await this.d1Repo.executeWrite(
          'payment_requests',
          `INSERT INTO payment_requests (
            id, business_id, organization_id, lead_id, reference_id, offer_description,
            amount_inr, currency, billing_model, status, classification,
            provider, is_test, created_at, updated_at
          ) VALUES (?, 'biz_platform_aro', 'org_owner_primary', ?, ?, ?, ?, 'INR', 'ONE_TIME', 'REQUEST_CREATED', ?, 'RAZORPAY', ?, datetime('now'), datetime('now'))`,
          [
            internalOrderId,
            journeyId,
            input.cleanDomain,
            input.offerDescription,
            input.amountINR,
            isLive ? 'REAL' : 'TEST',
            isLive ? 0 : 1
          ]
        );
      } else {
        await this.d1Repo.executeWrite(
          'payment_requests',
          `INSERT INTO payment_requests (
            id, business_id, organization_id, reference_id, offer_description,
            amount_inr, currency, billing_model, status, classification,
            provider, created_at, updated_at
          ) VALUES (?, 'biz_platform_aro', 'org_owner_primary', ?, ?, ?, 'INR', 'ONE_TIME', 'REQUEST_CREATED', ?, 'RAZORPAY', datetime('now'), datetime('now'))`,
          [
            internalOrderId,
            input.cleanDomain,
            input.offerDescription,
            input.amountINR,
            isLive ? 'REAL' : 'TEST'
          ]
        );
      }
    } catch (prErr: any) {
      console.error(`[RazorpayAdapter] Failed to persist payment_request in D1: ${prErr.message}`);
      if (isProduction()) {
        throw new Error(`D1_ORDER_PERSISTENCE_FAILED: Failed to persist payment_request in ledger: ${prErr.message}`);
      }
    }

    try {
      const tg = TelegramBotAdapter.getInstance();
      tg.sendOwnerAlert(
        `🛍️ <b>New ${input.proposalId ? 'B2B Pilot' : 'SiteFix'} Order Created</b>\n\n` +
        `• <b>Order ID:</b> <code>${internalOrderId}</code>\n` +
        `• <b>Razorpay Order:</b> <code>${razorpayOrderId}</code>\n` +
        `• <b>Offer / SKU:</b> ${input.offerId}\n` +
        (input.proposalId ? `• <b>Proposal ID:</b> <code>${input.proposalId}</code>\n` : '') +
        `• <b>Amount:</b> ₹${input.amountINR.toLocaleString('en-IN')}\n` +
        `• <b>Target:</b> ${input.cleanDomain}\n` +
        `• <b>Customer:</b> ${input.buyerEmail}\n` +
        `• <b>Mode:</b> ${mode}`
      ).catch(() => {});
    } catch {}

    return {
      success: true,
      keyId: keyId || 'rzp_test_placeholder',
      orderId: internalOrderId,
      razorpayOrderId,
      amount: input.amountPaise,
      amountPaise: input.amountPaise,
      amountINR: input.amountINR,
      sku: input.offerId,
      offerId: input.offerId,
      ...(input.proposalId ? { proposalId: input.proposalId } : {}),
      currency: 'INR',
      isTestMode
    };
  }

  /**
   * Cryptographic verification of Razorpay Standard Checkout payment signature.
   * HMAC-SHA256 of (order_id + "|" + razorpay_payment_id) with key_secret.
   */
  public verifyPaymentSignature(razorpayOrderId: string, razorpayPaymentId: string, signature: string, secret?: string): boolean {
    if (!razorpayOrderId || !razorpayPaymentId || !signature) return false;
    const keySecret = (secret || this.getKeySecret()).trim();
    if (!keySecret) return false;

    const payload = `${razorpayOrderId}|${razorpayPaymentId}`;
    const expected = createHmac('sha256', keySecret).update(payload).digest('hex');

    if (expected.length !== signature.length) return false;
    try {
      return timingSafeEqual(Buffer.from(expected, 'utf8'), Buffer.from(signature, 'utf8'));
    } catch {
      return false;
    }
  }

  /**
   * Server-Side Payment Verification & Fulfillment
   * Strict test vs. live separation: rzp_test_ NEVER writes to commission_ledger!
   */
  public async verifyPaymentAndFulfill(params: RazorpayVerifyParams): Promise<RazorpayVerifyResult> {
    const orderId = params.orderId || params.razorpay_order_id;
    const razorpay_order_id = params.razorpay_order_id || params.orderId;
    const { razorpay_payment_id } = params;
    const razorpay_signature = params.razorpay_signature || '';

    if (!orderId || !razorpay_payment_id) {
      throw new Error('MISSING_VERIFICATION_PARAMS: orderId and razorpay_payment_id are required.');
    }

    // Resolve authoritative order record from D1 universal_orders
    let storedOrder = await this.d1Repo.queryOne<any>(
      'universal_orders',
      'SELECT id, offer_id, amount_minor, customer_email, customer_name, metadata_json, status, fulfillment_status, provider_order_id FROM universal_orders WHERE id = ? OR provider_order_id = ? LIMIT 1',
      [orderId, razorpay_order_id]
    );

    if (!storedOrder) {
      const pr = await this.d1Repo.queryOne<any>(
        'payment_requests',
        'SELECT id, reference_id, amount_inr, status, provider_order_id FROM payment_requests WHERE id = ? OR reference_id = ? LIMIT 1',
        [orderId, orderId]
      );
      if (pr) {
        storedOrder = {
          id: pr.id,
          provider_order_id: pr.provider_order_id || '',
          offer_id: 'sitefix_core_499',
          amount_minor: Math.round(Number(pr.amount_inr) * 100),
          customer_email: '',
          customer_name: 'Customer',
          metadata_json: JSON.stringify({ domainOrUrl: pr.reference_id }),
          status: pr.status || 'CREATED',
          fulfillment_status: 'PENDING'
        };
      }
    }

    if (!storedOrder) {
      if (!isProduction() && (orderId.startsWith('order_test_') || orderId.startsWith('ord_test_') || orderId.includes('_test_') || orderId.startsWith('test_'))) {
        storedOrder = {
          id: orderId,
          provider_order_id: razorpay_order_id,
          offer_id: 'sitefix_core_499',
          amount_minor: 49900,
          customer_email: 'test@example.com',
          metadata_json: JSON.stringify({ domainOrUrl: 'test-domain.com', buyerEmail: 'test@example.com' })
        };
      } else {
        throw new Error('ORDER_NOT_FOUND_IN_D1: Order ID not found in database ledger.');
      }
    }

    // Ensure authoritative provider order ID is pre-bound on the order record
    if (!storedOrder?.provider_order_id) {
      if (!isProduction() && (orderId.startsWith('order_test_') || orderId.startsWith('ord_test_') || orderId.includes('_test_') || orderId.startsWith('test_'))) {
        storedOrder.provider_order_id = razorpay_order_id;
      } else {
        throw new Error(`SECURITY_VIOLATION: Order '${storedOrder?.id || orderId}' has no pre-bound gateway order. Verification rejected.`);
      }
    }

    // Enforce authorization consistency: caller-supplied orderId / razorpay_order_id must match the resolved record
    if (params.orderId && storedOrder) {
      const matchesInternal = storedOrder.id && params.orderId === storedOrder.id;
      const matchesProvider = storedOrder.provider_order_id && params.orderId === storedOrder.provider_order_id;
      if (!matchesInternal && !matchesProvider) {
        throw new Error(`SECURITY_VIOLATION: Provided orderId '${params.orderId}' does not identify the verified order record.`);
      }
    }

    if (params.razorpay_order_id) {
      const matchesInternal = storedOrder.id && params.razorpay_order_id === storedOrder.id;
      const matchesProvider = storedOrder.provider_order_id && params.razorpay_order_id === storedOrder.provider_order_id;
      if (!matchesInternal && !matchesProvider) {
        throw new Error(`SECURITY_VIOLATION: Provided razorpay_order_id '${params.razorpay_order_id}' does not match the verified order record.`);
      }
    }

    const authoritativeOrderId = storedOrder.id;

    if (!params.isWebhook) {
      if (!razorpay_signature) {
        throw new Error('MISSING_VERIFICATION_PARAMS: razorpay_signature is required.');
      }
      const keySecret = this.getKeySecret();
      const candidateOrderIds = Array.from(new Set([
        storedOrder?.provider_order_id,
        razorpay_order_id,
        orderId
      ])).filter(Boolean) as string[];

      const isSigValid = candidateOrderIds.some(candId =>
        this.verifyPaymentSignature(candId, razorpay_payment_id, razorpay_signature, keySecret)
      );
      if (!isSigValid) {
        throw new Error('SECURITY_VIOLATION: Invalid Razorpay payment signature. Verification rejected.');
      }
    }

    const verifiedAmountINR = Number(storedOrder.amount_minor || 0) / 100;
    const storedSku = String(storedOrder.offer_id || 'sitefix_core_499');

    let meta: any = {};
    try {
      meta = storedOrder.metadata_json
        ? (typeof storedOrder.metadata_json === 'string' ? JSON.parse(storedOrder.metadata_json) : storedOrder.metadata_json)
        : {};
    } catch {
      meta = {};
    }

    const cleanDomain = String(meta.domainOrUrl || '').trim();
    const buyerEmail = String(storedOrder.customer_email || meta.buyerEmail || '').trim();
    const customerName = String(meta.customerName || (storedOrder as any).customer_name || 'SiteFix Customer').trim();

    if (!cleanDomain) {
      throw new Error('MISSING_ORDER_DOMAIN: Order record does not contain a target domain.');
    }
    if (!buyerEmail || !buyerEmail.includes('@')) {
      throw new Error('MISSING_ORDER_EMAIL: Order record does not contain a valid buyer email address.');
    }

    const { keyId, keySecret, isLive } = this.getCredentialPair();
    const mode: 'LIVE' | 'TEST_SANDBOX' = isLive ? 'LIVE' : 'TEST_SANDBOX';
    const status: 'CAPTURED' | 'TEST_CAPTURED' = isLive ? 'CAPTURED' : 'TEST_CAPTURED';

    const hasRealCredentials = keyId && keySecret && !isPlaceholderCredential(keyId) && !isPlaceholderCredential(keySecret) && !keyId.includes('fallback') && !keySecret.includes('fallback');

    if (hasRealCredentials && !process.env.VITEST) {
      try {
        const basicAuth = 'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64');
        const payRes = await fetch(`https://api.razorpay.com/v1/payments/${razorpay_payment_id}`, {
          headers: { 'Authorization': basicAuth },
          signal: AbortSignal.timeout(15000)
        });
        if (!payRes.ok) {
          const payErr = await payRes.text();
          throw new Error(`Razorpay payment fetch failed (${payRes.status}): ${payErr}`);
        }
        const payment = (await payRes.json()) as any;

        if (payment.order_id !== storedOrder.provider_order_id) {
          throw new Error(`SECURITY_VIOLATION: Razorpay payment order_id mismatch. Expected '${storedOrder.provider_order_id}', got '${payment.order_id || 'NONE'}'.`);
        }

        const expectedPaise = Math.round(verifiedAmountINR * 100);
        if (payment.amount !== expectedPaise) {
          throw new Error(`SECURITY_VIOLATION: Razorpay payment amount mismatch. Expected ${expectedPaise} paise, got ${payment.amount}.`);
        }

        if (payment.currency !== 'INR') {
          throw new Error(`SECURITY_VIOLATION: Razorpay payment currency mismatch. Expected 'INR', got '${payment.currency}'.`);
        }

        if (payment.status === 'authorized') {
          const capRes = await fetch(`https://api.razorpay.com/v1/payments/${razorpay_payment_id}/capture`, {
            method: 'POST',
            headers: { 'Authorization': basicAuth, 'Content-Type': 'application/json' },
            body: JSON.stringify({ amount: expectedPaise, currency: 'INR' }),
            signal: AbortSignal.timeout(15000)
          });
          if (!capRes.ok) {
            const capErr = await capRes.text();
            throw new Error(`Razorpay capture failed (${capRes.status}): ${capErr}`);
          }
          payment.status = 'captured';
        }

        if (payment.status !== 'captured') {
          throw new Error(`PAYMENT_NOT_CAPTURED: Payment status is '${payment.status}', expected 'captured'.`);
        }
      } catch (fetchErr: any) {
        if (
          isProduction() ||
          isLive ||
          fetchErr.message?.startsWith('SECURITY_VIOLATION') ||
          fetchErr.message?.startsWith('PAYMENT_AMOUNT_MISMATCH') ||
          fetchErr.message?.startsWith('PAYMENT_CURRENCY_MISMATCH') ||
          fetchErr.message?.startsWith('PAYMENT_NOT_CAPTURED')
        ) {
          throw new Error(`PAYMENT_PROVIDER_VERIFICATION_FAILED: ${fetchErr.message}`);
        }
      }
    }

    // Step (a): Update D1 universal_orders and payment_requests
    try {
      await this.d1Repo.executeWrite(
        'universal_orders',
        `UPDATE universal_orders SET
          status = ?,
          provider_payment_id = ?,
          updated_at = datetime('now')
        WHERE id = ?`,
        [status, razorpay_payment_id, authoritativeOrderId]
      );
    } catch (d1Err: any) {
      console.warn(`[RazorpayAdapter] Failed to update universal_order status: ${d1Err.message}`);
      if (isProduction()) {
        throw new Error(`D1_ORDER_PERSISTENCE_FAILED: Failed to update universal_order status: ${d1Err.message}`);
      }
    }

    try {
      await this.d1Repo.executeWrite(
        'payment_requests',
        `UPDATE payment_requests SET
          status = 'PAID',
          updated_at = datetime('now')
        WHERE id = ?`,
        [authoritativeOrderId]
      );
    } catch (prErr: any) {
      console.warn(`[RazorpayAdapter] Failed to update payment_request status: ${prErr.message}`);
      if (isProduction()) {
        throw new Error(`D1_ORDER_PERSISTENCE_FAILED: Failed to update payment_request status: ${prErr.message}`);
      }
    }

    // STRICT TEST VS. LIVE CASH SEPARATION & IDEMPOTENT ACCOUNTING:
    // Only rzp_live_ verified payments record live cash in transactions / commission_ledger!
    if (isLive) {
      const txId = `tx_rzp_${razorpay_payment_id}`;
      try {
        await this.d1Repo.executeWrite(
          'transactions',
          `INSERT INTO transactions (
            id, organization_id, business_id, invoice_number,
            amount_inr, payment_method, payment_gateway, transaction_ref,
            status, classification, service_rendered, created_at
          ) VALUES (?, 'org_owner_primary', 'biz_platform_aro', ?, ?, 'ONLINE', 'RAZORPAY', ?, 'CAPTURED', 'REAL', 'SiteFix AI Technical Fix-Pack', datetime('now'))
          ON CONFLICT(id) DO NOTHING`,
          [txId, authoritativeOrderId, verifiedAmountINR, razorpay_payment_id]
        );
      } catch (txErr: any) {
        console.error(`[RazorpayAdapter] Failed to record transaction in financial ledger: ${txErr.message}`);
        throw new Error(`D1_TRANSACTION_PERSISTENCE_FAILED: Failed to record transaction in financial ledger: ${txErr.message}`);
      }
    }

    // Step (b): B2B Implementation Delivery Task vs. Self-Serve Fix-Pack Deliverable
    const siteUrl = getTrustedPublicSiteUrl().replace(/\/$/, '');
    let downloadToken = '';
    let downloadUrl = '';
    const journeyId = meta.journeyId || `cj_rzp_${authoritativeOrderId}`;
    const isB2BOrder = storedSku === 'B2B_WEBSITE_ENQUIRY_SETUP' || Boolean(meta.proposalId);

    if (isB2BOrder) {
      await this.ensureCustomerJourney(journeyId, buyerEmail, customerName, isLive, 'PAYMENT_VERIFIED');
      const taskId = `deliv_${authoritativeOrderId}_${razorpay_payment_id}`;
      await this.d1Repo.executeWrite(
        'delivery_tasks',
        `INSERT INTO delivery_tasks (
          id, organization_id, business_id, customer_journey_id,
          service_type, stage, deliverables_json, results_json,
          action_classification, completed_at, created_at
        ) VALUES (?, 'org_owner_primary', 'biz_platform_aro', ?, 'B2B_WEBSITE_ENQUIRY_SETUP', 'PENDING_IMPLEMENTATION', ?, ?, 'INTERNAL_AUTOMATION', NULL, datetime('now'))
        ON CONFLICT(id) DO UPDATE SET stage = 'PENDING_IMPLEMENTATION', deliverables_json = excluded.deliverables_json, results_json = excluded.results_json`,
        [
          taskId,
          journeyId,
          JSON.stringify({
            proposalId: meta.proposalId || null,
            targetUrl: meta.targetUrl || cleanDomain,
            businessName: meta.businessName || customerName,
            offerId: 'B2B_WEBSITE_ENQUIRY_SETUP',
            approvedPriceINR: verifiedAmountINR,
            scopeNotes: meta.scopeNotes || null
          }),
          JSON.stringify({
            status: 'PENDING_IMPLEMENTATION',
            deliveredTo: buyerEmail,
            paymentId: razorpay_payment_id,
            orderId: authoritativeOrderId
          })
        ]
      );

      const updatedMetadata = JSON.stringify({
        ...meta,
        sku: 'B2B_WEBSITE_ENQUIRY_SETUP',
        offerId: 'B2B_WEBSITE_ENQUIRY_SETUP',
        deliveryTaskId: taskId,
        fulfillmentStatus: 'PENDING_IMPLEMENTATION',
        journeyId
      });
      await this.d1Repo.executeWrite(
        'universal_orders',
        `UPDATE universal_orders SET fulfillment_status = 'PENDING_IMPLEMENTATION', metadata_json = ?, updated_at = datetime('now') WHERE id = ?`,
        [updatedMetadata, authoritativeOrderId]
      ).catch(() => {});

      if (meta.proposalId) {
        try {
          const { B2BPilotService } = await import('../revenue/b2b-pilot-service.js');
          await B2BPilotService.getInstance().markProposalPaid(meta.proposalId, authoritativeOrderId, razorpay_payment_id);
        } catch {}
      }

      try {
        const tg = TelegramBotAdapter.getInstance();
        tg.sendOwnerAlert(
          `🏢 <b>B2B Pilot Payment Confirmed (${mode})</b>\n\n` +
          `• <b>Order:</b> <code>${authoritativeOrderId}</code>\n` +
          `• <b>Proposal:</b> <code>${meta.proposalId || 'N/A'}</code>\n` +
          `• <b>Delivery Task:</b> <code>${taskId}</code> (PENDING_IMPLEMENTATION)\n` +
          `• <b>Target:</b> ${meta.targetUrl || cleanDomain}\n` +
          `• <b>Customer:</b> ${buyerEmail}\n` +
          `• <b>Amount:</b> ₹${verifiedAmountINR.toFixed(2)}`
        ).catch(() => {});
      } catch {}

      return {
        success: true,
        paymentCaptured: true,
        orderId: authoritativeOrderId,
        razorpayPaymentId: razorpay_payment_id,
        status,
        mode,
        fulfillmentStatus: 'PENDING_IMPLEMENTATION',
        deliverableStatus: 'PENDING',
        retryRequired: false,
        deliveryTaskId: taskId,
        proposalId: meta.proposalId || undefined,
        offerId: 'B2B_WEBSITE_ENQUIRY_SETUP',
        message: 'Payment verified and B2B implementation delivery task created (PENDING_IMPLEMENTATION).'
      } as RazorpayVerifyResult & { deliveryTaskId?: string; proposalId?: string; offerId?: string };
    }

    let fulfilledAuditId = String(meta.auditId || meta.notes?.auditId || '').trim();
    const orderProspectId = String(meta.prospectId || meta.notes?.prospectId || meta.notes?.prospect_id || '').trim() || undefined;
    let deliveryId = `deliv_${authoritativeOrderId}_${razorpay_payment_id}`;

    try {
      const { SiteAuditService } = await import('../tools/site-audit/site-audit-service.js');
      const auditService = SiteAuditService.getInstance();
      let audit = await auditService.getAuditByDomain(cleanDomain);
      if (!audit) {
        // Run genuine diagnostic scan (never fabricate fake score-55 audit)
        audit = await auditService.runScan(`https://${cleanDomain}`);
        await auditService.persistAuditToD1(audit);
      } else {
        audit = SiteAuditService.reconstructAuditFromDbRow(audit);
      }

      const resolvedAuditId = (fulfilledAuditId || audit.auditId || audit.id || `audit_${cleanDomain}`).replace(/\./g, '_');
      fulfilledAuditId = resolvedAuditId;
      audit.auditId = resolvedAuditId;
      auditService.setAuditInCache(audit);

      // Await deliverable generation and durable D1 persistence BEFORE generating and returning signed delivery token
      await auditService.generateDeliverable(resolvedAuditId, authoritativeOrderId);

      downloadToken = auditService.generateSignedDeliveryToken(authoritativeOrderId, resolvedAuditId, razorpay_payment_id, 168);
      downloadUrl = `${siteUrl}/api/v1/offer/download/${encodeURIComponent(downloadToken)}`;

      // Task 1: Ensure parent customer_journeys row exists to satisfy FOREIGN KEY constraint
      await this.ensureCustomerJourney(journeyId, buyerEmail, customerName, isLive, 'PAYMENT_VERIFIED');

      // Spec Stage P.3.4 Task E: Deterministic delivery_tasks ID so browser verification and webhook reuse the single task
      const taskId = deliveryId;
      await this.d1Repo.executeWrite(
        'delivery_tasks',
        `INSERT INTO delivery_tasks (
          id, organization_id, business_id, customer_journey_id,
          service_type, stage, deliverables_json, results_json,
          action_classification, completed_at, created_at
        ) VALUES (?, 'org_owner_primary', 'biz_platform_aro', ?, 'SITE_AUDIT_FIXPACK', 'COMPLETED', ?, ?, 'INTERNAL_AUTOMATION', datetime('now'), datetime('now'))
        ON CONFLICT(id) DO UPDATE SET stage = 'COMPLETED', deliverables_json = excluded.deliverables_json, results_json = excluded.results_json, completed_at = datetime('now')`,
        [
          taskId,
          journeyId,
          JSON.stringify({
            auditId: audit.auditId,
            domain: cleanDomain,
            downloadToken,
            sku: storedSku,
            ...(orderProspectId ? { prospectId: orderProspectId } : {}),
            deliveryId: taskId
          }),
          JSON.stringify({ status: 'DELIVERABLE_READY_EMAIL_PENDING', deliveredTo: buyerEmail, paymentId: razorpay_payment_id, deliveryId: taskId })
        ]
      );
    } catch (fixPackErr: any) {
      console.error(`[RazorpayAdapter] Fix-Pack generation failed: ${fixPackErr.message}`);
      await this.d1Repo.executeWrite(
        'universal_orders',
        `UPDATE universal_orders SET fulfillment_status = 'PAYMENT_CAPTURED_PENDING_DELIVERY', updated_at = datetime('now') WHERE id = ?`,
        [authoritativeOrderId]
      ).catch(() => {});
      return {
        success: true,
        paymentCaptured: true,
        orderId: authoritativeOrderId,
        razorpayPaymentId: razorpay_payment_id,
        status,
        mode,
        fulfillmentStatus: 'PAYMENT_CAPTURED_PENDING_DELIVERY',
        deliverableStatus: 'PENDING',
        retryRequired: true,
        message: `Payment captured, deliverable generation pending: ${fixPackErr.message}`
      };
    }

    // Step (c): Send transactional email via Brevo to actual buyer email with durable idempotency (Task 3)
    let emailReceiptStatus: 'SENT' | 'PENDING_RETRY' | 'SKIPPED_UNCONFIGURED' = 'PENDING_RETRY';
    const activeBrevoKey = (process.env.BREVO_MCP_SERVER_API || process.env.BREVO_API_KEY || '').trim();
    const isBrevoConfigured = Boolean(activeBrevoKey && !isPlaceholderCredential(activeBrevoKey));
    const brevoReceiptKey = `brevo_receipt_${razorpay_payment_id}`;
    let shouldSendReceipt = false;
    let receiptAlreadySent = false;

    if (buyerEmail && buyerEmail.includes('@')) {
      try {
        const existingReceipt = await this.d1Repo.queryOne<any>(
          'durable_events',
          `SELECT id, processed, error_message, created_at FROM durable_events WHERE id = ?`,
          [brevoReceiptKey]
        );

        if (existingReceipt) {
          if (existingReceipt.processed === 1) {
            receiptAlreadySent = true;
            emailReceiptStatus = 'SENT';
          } else {
            const isRetryable = typeof existingReceipt.error_message === 'string' && existingReceipt.error_message.startsWith('RETRYABLE:');
            const createdAtMs = new Date(existingReceipt.created_at).getTime();
            const isStale = isNaN(createdAtMs) || (Date.now() - createdAtMs > 60000);

            if (isRetryable || isStale) {
              const reclaim = await this.d1Repo.executeWrite(
                'durable_events',
                `UPDATE durable_events SET error_message = 'PROCESSING', created_at = datetime('now') WHERE id = ? AND processed = 0 AND (error_message LIKE 'RETRYABLE:%' OR datetime(created_at) <= datetime('now', '-60 seconds') OR created_at <= datetime('now', '-60 seconds'))`,
                [brevoReceiptKey]
              ).catch(() => ({ rowsAffected: 0 }));

              const changes = (reclaim as any)?.rowsAffected ?? (reclaim as any)?.meta?.changes ?? 0;
              if (changes === 1) {
                shouldSendReceipt = true;
              } else {
                receiptAlreadySent = true;
                emailReceiptStatus = 'SENT';
              }
            } else {
              receiptAlreadySent = true;
            }
          }
        } else {
          try {
            await this.d1Repo.executeWrite(
              'durable_events',
              `INSERT INTO durable_events (id, event_type, organization_id, payload_json, processed, error_message, created_at)
               VALUES (?, 'BREVO_RECEIPT_CLAIMED', 'org_owner_primary', ?, 0, 'PROCESSING', datetime('now'))`,
              [brevoReceiptKey, JSON.stringify({ orderId: authoritativeOrderId, paymentId: razorpay_payment_id, buyerEmail, domain: cleanDomain })]
            );
            shouldSendReceipt = true;
          } catch (reserveErr: any) {
            if (reserveErr.message?.includes('UNIQUE') || reserveErr.message?.includes('already exists') || reserveErr.message?.includes('constraint failed')) {
              receiptAlreadySent = true;
              emailReceiptStatus = 'SENT';
            } else {
              throw reserveErr;
            }
          }
        }
      } catch (checkErr: any) {
        console.warn(`[RazorpayAdapter] Brevo receipt idempotency check error: ${checkErr.message}`);
      }

      if (shouldSendReceipt) {
        try {
          const brevo = BrevoMcpClient.getInstance();
          const emailRes = await brevo.sendTransactionalEmail({
            to: buyerEmail,
            subject: `Payment Receipt & Fix-Pack Download (${authoritativeOrderId})`,
            htmlContent: `
              <div style="font-family:sans-serif;max-width:600px;margin:0 auto;padding:20px;border:1px solid #e2e8f0;border-radius:8px;">
                <h2 style="color:#0f172a;">Thank You for Your Order!</h2>
                <p>Your payment of <strong>₹${verifiedAmountINR.toFixed(2)}</strong> for <strong>${cleanDomain}</strong> was received successfully.</p>
                <p><strong>Order ID:</strong> ${authoritativeOrderId}<br><strong>Payment Ref:</strong> ${razorpay_payment_id}</p>
                <div style="margin:24px 0;">
                  <a href="${downloadUrl}" style="background:#2563eb;color:#fff;padding:12px 20px;border-radius:6px;text-decoration:none;font-weight:bold;display:inline-block;">Download Your SiteFix Technical Fix-Pack</a>
                </div>
                <p style="color:#64748b;font-size:12px;">This download link contains your 7-day (168-hour) cryptographic access token and included verification recheck entitlement.</p>
                <p style="color:#64748b;font-size:12px;">AI Marketing Organization • Automated Delivery Engine</p>
              </div>
            `
          });

          if (emailRes && emailRes.success === true && emailRes.status === 'SENT') {
            emailReceiptStatus = 'SENT';
            await this.d1Repo.executeWrite(
              'durable_events',
              `UPDATE durable_events SET processed = 1, processed_at = datetime('now'), payload_json = ?, error_message = NULL WHERE id = ?`,
              [
                JSON.stringify({
                  orderId: authoritativeOrderId,
                  paymentId: razorpay_payment_id,
                  buyerEmail,
                  domain: cleanDomain,
                  messageId: emailRes.messageId || null,
                  status: 'SENT'
                }),
                brevoReceiptKey
              ]
            ).catch(() => {});
          } else {
            emailReceiptStatus = 'PENDING_RETRY';
            const failStatus = emailRes?.status || 'UNKNOWN_ERROR';
            await this.d1Repo.executeWrite(
              'durable_events',
              `UPDATE durable_events SET error_message = ? WHERE id = ? AND processed = 0`,
              [`RETRYABLE:${failStatus}`, brevoReceiptKey]
            ).catch(() => {});
            console.warn(`[RazorpayAdapter] Brevo receipt send notice: status=${emailRes?.status}, reason=${emailRes?.reason}`);
          }
        } catch (brevoErr: any) {
          emailReceiptStatus = 'PENDING_RETRY';
          await this.d1Repo.executeWrite(
            'durable_events',
            `UPDATE durable_events SET error_message = ? WHERE id = ? AND processed = 0`,
            [`RETRYABLE:${brevoErr.message}`, brevoReceiptKey]
          ).catch(() => {});
          console.warn(`[RazorpayAdapter] Brevo receipt send notice: ${brevoErr.message}`);
        }
      }
    } else {
      emailReceiptStatus = isBrevoConfigured ? 'PENDING_RETRY' : 'SKIPPED_UNCONFIGURED';
    }

    // Truthful Delivery & Email States (Spec Stage P.3.4 Task E):
    // Never mark an order DELIVERED when Brevo is unconfigured (SKIPPED_UNCONFIGURED) or failed (PENDING_RETRY).
    // Track states separately:
    // - DELIVERABLE_READY_EMAIL_PENDING (Fix-Pack generated and durably stored with download token)
    // - EMAIL_ACCEPTED (Brevo API returned success: true, status: 'SENT' or previously verified)
    // - EMAIL_DELIVERED (updated only when Brevo's webhook reports 'delivered')
    const finalFulfillmentStatus = (emailReceiptStatus === 'SENT' || receiptAlreadySent)
      ? 'EMAIL_ACCEPTED'
      : 'DELIVERABLE_READY_EMAIL_PENDING';

    const updatedMetadata = JSON.stringify({
      ...meta,
      sku: storedSku,
      domainOrUrl: cleanDomain,
      buyerEmail,
      journeyId,
      ...(fulfilledAuditId ? { auditId: fulfilledAuditId } : {}),
      ...(orderProspectId ? { prospectId: orderProspectId } : {}),
      paymentId: razorpay_payment_id,
      deliveryId,
      deliverable_status: 'READY',
      email_receipt_status: emailReceiptStatus,
      downloadUrl,
      downloadToken
    });

    // Update fulfillment_status and metadata in universal_orders
    try {
      await this.d1Repo.executeWrite(
        'universal_orders',
        `UPDATE universal_orders SET fulfillment_status = ?, metadata_json = ?, updated_at = datetime('now') WHERE id = ?`,
        [finalFulfillmentStatus, updatedMetadata, authoritativeOrderId]
      );
    } catch (fulErr: any) {
      console.warn(`[RazorpayAdapter] Failed to update fulfillment_status: ${fulErr.message}`);
    }

    // Keep delivery_tasks results_json synchronized with actual fulfillment status
    try {
      const taskId = deliveryId;
      await this.d1Repo.executeWrite(
        'delivery_tasks',
        `UPDATE delivery_tasks SET results_json = ? WHERE id = ?`,
        [
          JSON.stringify({ status: finalFulfillmentStatus, deliveredTo: buyerEmail, paymentId: razorpay_payment_id, deliveryId: taskId, emailStatus: emailReceiptStatus }),
          taskId
        ]
      );
    } catch {}

    // Instant Telegram Alert for successful payment
    try {
      const tg = TelegramBotAdapter.getInstance();
      tg.sendOwnerAlert(
        `💰 <b>Payment Confirmed (${mode})</b>\n\n` +
        `• <b>Order:</b> <code>${authoritativeOrderId}</code>\n` +
        `• <b>Payment ID:</b> <code>${razorpay_payment_id}</code>\n` +
        `• <b>Domain:</b> ${cleanDomain}\n` +
        `• <b>Customer:</b> ${buyerEmail}\n` +
        `• <b>SKU:</b> ${storedSku}\n` +
        `• <b>Status:</b> ${status}\n` +
        `• <b>Mode:</b> ${mode}\n` +
        `• <b>Fulfillment:</b> ${finalFulfillmentStatus}\n` +
        `• <b>Email Receipt:</b> ${emailReceiptStatus}\n` +
        (isLive ? `• <b>Cash Recognized:</b> ₹${verifiedAmountINR.toFixed(2)}\n` : `• <b>Ledger Note:</b> Sandbox test mode, zero bank revenue recorded\n`) +
        `• <b>Deliverable:</b> <a href="${downloadUrl}">Download Link</a>`
      ).catch(() => {});
    } catch {}

    return {
      success: true,
      paymentCaptured: true,
      orderId: authoritativeOrderId,
      razorpayPaymentId: razorpay_payment_id,
      status,
      mode,
      ...(fulfilledAuditId ? { auditId: fulfilledAuditId } : {}),
      ...(orderProspectId ? { prospectId: orderProspectId } : {}),
      deliveryId,
      downloadUrl,
      downloadToken,
      recheckToken: downloadToken,
      fulfillmentStatus: finalFulfillmentStatus,
      deliverableStatus: 'READY',
      emailReceiptStatus,
      retryRequired: (finalFulfillmentStatus as string) === 'DELIVERABLE_READY_EMAIL_PENDING' || (finalFulfillmentStatus as string) === 'PAYMENT_CAPTURED_PENDING_DELIVERY',
      message: ((finalFulfillmentStatus as string) === 'EMAIL_ACCEPTED' || (finalFulfillmentStatus as string) === 'EMAIL_DELIVERED' || (finalFulfillmentStatus as string) === 'DELIVERED')
        ? 'Payment verified, deliverable generated, and buyer receipt sent.'
        : 'Payment verified and deliverable generated, but email receipt is pending delivery retry.'
    };
  }

  /**
   * Idempotently reconciles refund.processed webhook event (Spec Stage U.1.1, PR #91 Hardening).
   * Persists deduplicated refund into durable_events and processed_webhook_events,
   * accurately computes partial vs full refund status, preserves captured gross amounts,
   * and fails closed by throwing on any persistence failure (triggering HTTP 503 retry).
   */
  public async handleRefundProcessed(params: {
    eventId: string;
    payloadHash: string;
    refundId: string;
    orderId?: string;
    paymentId?: string;
    amountPaise: number;
    rawPayload: any;
  }): Promise<{ processed: boolean; duplicate?: boolean; refundAmountINR: number; orderId?: string; status: 'REFUNDED' | 'PARTIALLY_REFUNDED' }> {
    const refundAmountINR = params.amountPaise > 0 ? params.amountPaise / 100 : 0;
    const isProd = isProduction() && !process.env.VITEST;
    const targetOrderId = params.orderId;
    const targetPaymentId = params.paymentId;
    const refundDurableEventId = `rfnd_evt_${params.refundId}`;

    // 1. Strict Idempotency check via processed_webhook_events AND durable_events
    let isDuplicate = false;
    if (isProd) {
      const existingWebhook = await this.d1Repo.queryOne<any>(
        'processed_webhook_events',
        'SELECT event_id FROM processed_webhook_events WHERE event_id = ?',
        [params.eventId]
      );
      if (existingWebhook) isDuplicate = true;

      if (!isDuplicate) {
        const existingDurable = await this.d1Repo.queryOne<any>(
          'durable_events',
          'SELECT id FROM durable_events WHERE id = ?',
          [refundDurableEventId]
        );
        if (existingDurable) isDuplicate = true;
      }
    } else {
      const db = getDb();
      const existingWebhook = db.prepare('SELECT event_id FROM processed_webhook_events WHERE event_id = ?').get(params.eventId);
      if (existingWebhook) isDuplicate = true;

      if (!isDuplicate) {
        const existingDurable = db.prepare('SELECT id FROM durable_events WHERE id = ?').get(refundDurableEventId);
        if (existingDurable) isDuplicate = true;
      }
    }

    if (isDuplicate) {
      return { processed: true, duplicate: true, refundAmountINR, orderId: targetOrderId, status: 'REFUNDED' };
    }

    // 2. Fetch original order to check captured amount
    let originalCapturedPaise = 0;
    try {
      if (targetOrderId || targetPaymentId) {
        let uOrder: any = null;
        if (isProd) {
          uOrder = await this.d1Repo.queryOne<any>(
            'universal_orders',
            'SELECT amount_minor FROM universal_orders WHERE id = ? OR provider_order_id = ? OR provider_payment_id = ?',
            [targetOrderId || '', targetOrderId || '', targetPaymentId || '']
          );
        } else {
          uOrder = getDb()
            .prepare('SELECT amount_minor FROM universal_orders WHERE id = ? OR provider_order_id = ? OR provider_payment_id = ?')
            .get(targetOrderId || '', targetOrderId || '', targetPaymentId || '');
        }
        if (uOrder && typeof uOrder.amount_minor === 'number') {
          originalCapturedPaise = uOrder.amount_minor;
        } else {
          // Check payment_orders fallback
          let pOrder: any = null;
          if (isProd) {
            pOrder = await this.d1Repo.queryOne<any>(
              'payment_orders',
              'SELECT amount_inr, amount_paise FROM payment_orders WHERE order_id = ? OR payment_id = ?',
              [targetOrderId || '', targetPaymentId || '']
            );
          } else {
            pOrder = getDb()
              .prepare('SELECT amount_inr, amount_paise FROM payment_orders WHERE order_id = ? OR payment_id = ?')
              .get(targetOrderId || '', targetPaymentId || '');
          }
          if (pOrder) {
            originalCapturedPaise = pOrder.amount_paise ?? Math.round((Number(pOrder.amount_inr) || 0) * 100);
          }
        }
      }
    } catch (fetchErr: any) {
      console.warn(`[RazorpayAdapter] Failed to fetch original order for refund check: ${fetchErr.message}`);
    }

    // 3. Sum previous deduplicated refunds for this order/payment from durable_events
    let cumulativeRefundedPaise = params.amountPaise;
    try {
      let pastRefundRows: any[] = [];
      const pastRefundsSql = `SELECT payload_json FROM durable_events WHERE event_type = 'RAZORPAY_REFUND_PROCESSED'`;
      if (isProd) {
        pastRefundRows = await this.d1Repo.query<any>('durable_events', pastRefundsSql, []);
      } else {
        pastRefundRows = getDb().prepare(pastRefundsSql).all();
      }
      for (const row of pastRefundRows) {
        try {
          const p = typeof row.payload_json === 'string' ? JSON.parse(row.payload_json) : (row.payload_json || {});
          if (
            (targetOrderId && p.orderId === targetOrderId) ||
            (targetPaymentId && p.paymentId === targetPaymentId)
          ) {
            if (p.refundId !== params.refundId) {
              cumulativeRefundedPaise += Number(p.amountPaise || 0);
            }
          }
        } catch {}
      }
    } catch (pastErr: any) {
      console.warn(`[RazorpayAdapter] Warning checking past refunds: ${pastErr.message}`);
    }

    // Determine status: full vs partial refund
    const isFullRefund = originalCapturedPaise > 0
      ? cumulativeRefundedPaise >= originalCapturedPaise
      : true;
    const newStatus: 'REFUNDED' | 'PARTIALLY_REFUNDED' = isFullRefund ? 'REFUNDED' : 'PARTIALLY_REFUNDED';

    const refundPayloadJson = JSON.stringify({
      refundId: params.refundId,
      paymentId: targetPaymentId || null,
      orderId: targetOrderId || null,
      amountPaise: params.amountPaise,
      amountINR: refundAmountINR,
      cumulativeRefundedPaise,
      originalCapturedPaise,
      newStatus,
      reconciledAt: new Date().toISOString()
    });

    // 4. Persist to durable_events (FAIL CLOSED: do NOT swallow errors)
    const durableInsertSql = `INSERT INTO durable_events (
      id, event_type, organization_id, business_id, payload_json, processed, processed_at, created_at
    ) VALUES (?, 'RAZORPAY_REFUND_PROCESSED', 'org_owner_primary', 'biz_platform_aro', ?, 1, datetime('now'), datetime('now'))
    ON CONFLICT(id) DO NOTHING`;

    if (isProd) {
      await this.d1Repo.executeWrite('durable_events', durableInsertSql, [refundDurableEventId, refundPayloadJson]);
    } else {
      getDb().prepare(durableInsertSql).run(refundDurableEventId, refundPayloadJson);
    }

    // 5. Persist to processed_webhook_events (FAIL CLOSED)
    const insertWebhookSql = `INSERT OR IGNORE INTO processed_webhook_events (event_id, event_type, payload_hash, order_id, payment_id, created_at) VALUES (?, 'refund.processed', ?, ?, ?, datetime('now'))`;
    if (isProd) {
      await this.d1Repo.executeWrite('processed_webhook_events', insertWebhookSql, [
        params.eventId,
        params.payloadHash,
        targetOrderId || null,
        targetPaymentId || null
      ]);
    } else {
      getDb().prepare(insertWebhookSql).run(params.eventId, params.payloadHash, targetOrderId || null, targetPaymentId || null);
    }

    // 6. Update order records (FAIL CLOSED: throw if DB fails)
    if (targetOrderId || targetPaymentId) {
      const orderUpdateSql = `UPDATE universal_orders SET status = ?, updated_at = datetime('now') WHERE id = ? OR provider_order_id = ? OR provider_payment_id = ?`;
      const poUpdateSql = `UPDATE payment_orders SET status = ?, updated_at = datetime('now') WHERE order_id = ? OR payment_id = ?`;

      if (isProd) {
        await this.d1Repo.executeWrite('universal_orders', orderUpdateSql, [newStatus, targetOrderId || '', targetOrderId || '', targetPaymentId || '']);
        await this.d1Repo.executeWrite('payment_orders', poUpdateSql, [newStatus, targetOrderId || '', targetPaymentId || '']);
      } else {
        getDb().prepare(orderUpdateSql).run(newStatus, targetOrderId || '', targetOrderId || '', targetPaymentId || '');
        getDb().prepare(poUpdateSql).run(newStatus, targetOrderId || '', targetPaymentId || '');
      }
    }

    return { processed: true, duplicate: false, refundAmountINR, orderId: targetOrderId, status: newStatus };
  }
}
