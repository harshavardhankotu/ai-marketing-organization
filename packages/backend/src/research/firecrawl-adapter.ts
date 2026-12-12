import { randomUUID } from 'crypto';
import {
  isExcludedHealthSkincareMerchant,
  normalizeCampaignToSectors,
  normalizeMerchantDomain,
  scoreCampaignPayoutPotential
} from '@ai-marketing/shared';
import { getDb } from '../db/client.js';
import { isProduction, isPlaceholderCredential } from '../config/env.js';
import { D1RevenueRepository } from '../db/d1-revenue-repository.js';

export type FirecrawlStatus =
  | 'OK'
  | 'DISABLED'
  | 'UNAVAILABLE'
  | 'DAILY_QUOTA_REACHED'
  | 'BLOCKED_POLICY';

export interface FirecrawlScrapeResult {
  status: FirecrawlStatus;
  markdown: string;
  title?: string;
  sourceUrl: string;
  fromCache: boolean;
  creditsConsumed: number;
  reason?: string;
}

export interface FirecrawlMerchantOfferFact {
  campaignId: string;
  merchantDomain: string;
  merchantName: string;
  sourceUrl: string;
  retrievedAt: string;
  title: string;
  offerHighlights: string[];
  feeAndTermsSnippets: string[];
  availabilityStatus: 'VERIFIED_LIVE' | 'CHECK_OFFICIAL_SITE';
  creditsConsumed: number;
  fromCache: boolean;
}

export interface FirecrawlOfferVerificationResult {
  status: FirecrawlStatus;
  fact: FirecrawlMerchantOfferFact | null;
  creditsConsumed: number;
  fromCache: boolean;
  reason?: string;
}

export interface ManufacturerHostRecord {
  host: string;
  reason: string;
  status: 'OWNER_APPROVAL_REQUIRED' | 'APPROVED';
  approved: boolean;
}

const PRIORITY_CAMPAIGN_ID_ORDER: Readonly<Record<string, number>> = {
  '4615': 100, // Axis Bank Credit Card CPL
  '5507': 98, // HDFC Swiggy Credit Card CPL
  '5465': 96, // HDFC Credit Card CPL
  '4606': 94, // IDFC First Credit Card CPL
  '5622': 90, // Air India
  '3801': 88, // MakeMyTrip
  '80705': 86 // EaseMyTrip
};

const PRIORITY_MERCHANT_DOMAINS: Readonly<Record<string, number>> = {
  'axisbank.com': 85,
  'axis.bank.in': 85,
  'hdfcbank.com': 84,
  'hdfc.bank.in': 84,
  'idfcfirstbank.com': 82,
  'airindia.com': 80,
  'makemytrip.com': 78,
  'easemytrip.com': 76,
  'vijaysales.com': 74,
  'tatacliq.com': 72,
  'pepperfry.com': 70,
  'havells.com': 68,
  'kurlon.com': 66
};

export class FirecrawlAdapter {
  private static instance: FirecrawlAdapter;
  private d1Repo = D1RevenueRepository.getInstance();
  private inMemoryDailyCreditsDate = new Date().toISOString().slice(0, 10);
  private inMemoryDailyCreditsUsed = 0;

  public static readonly APPLICATION_LIMIT = 'UNKNOWN_OWNER_TO_CHECK';
  public static readonly MONTHLY_FREE_ALLOWANCE = 'UNKNOWN_OWNER_TO_CHECK';
  /**
   * Strict daily live scrape cap so 927 free credits stretch sustainably across a full 30-day cycle
   * (15 credits/day * 30 days = 450 credits/month, keeping >50% safety reserve).
   */
  public static readonly MAX_DAILY_LIVE_CREDITS = 15;
  public static readonly DEFAULT_OFFER_CACHE_TTL_HOURS = 48;
  public static readonly MIN_OFFER_CACHE_TTL_HOURS = 24;
  public static readonly MAX_OFFER_CACHE_TTL_HOURS = 72;

  /**
   * Legacy manufacturer hosts (kept for backwards compatibility of scrapeManufacturerSpec).
   * Every host is OWNER_APPROVAL_REQUIRED by default and blocked from fetching until approved by owner.
   */
  public static readonly OWNER_APPROVED_HOSTS: Record<string, ManufacturerHostRecord> = {
    'phomemo.com': {
      host: 'phomemo.com',
      reason: 'Direct manufacturer of thermal shipping label printers (PM-241BT, PM-246S) with official specification sheets.',
      status: 'OWNER_APPROVAL_REQUIRED',
      approved: false
    },
    'www.phomemo.com': {
      host: 'www.phomemo.com',
      reason: 'Alternate www subdomain for Phomemo official manufacturer site.',
      status: 'OWNER_APPROVAL_REQUIRED',
      approved: false
    },
    'tvs-e.in': {
      host: 'tvs-e.in',
      reason: 'TVS Electronics India — domestic manufacturer of commercial thermal barcode and POS printers (LP 46 Neo).',
      status: 'OWNER_APPROVAL_REQUIRED',
      approved: false
    },
    'www.tvs-e.in': {
      host: 'www.tvs-e.in',
      reason: 'Alternate www subdomain for TVS Electronics India.',
      status: 'OWNER_APPROVAL_REQUIRED',
      approved: false
    },
    'zebra.com': {
      host: 'zebra.com',
      reason: 'Global industrial manufacturer of commercial barcode and RFID logistics printers (ZD220, ZD421).',
      status: 'OWNER_APPROVAL_REQUIRED',
      approved: false
    },
    'www.zebra.com': {
      host: 'www.zebra.com',
      reason: 'Alternate www subdomain for Zebra Technologies.',
      status: 'OWNER_APPROVAL_REQUIRED',
      approved: false
    },
    'epson.co.in': {
      host: 'epson.co.in',
      reason: 'Epson India official manufacturer portal for thermal receipt and commercial POS label printers.',
      status: 'OWNER_APPROVAL_REQUIRED',
      approved: false
    },
    'www.epson.co.in': {
      host: 'www.epson.co.in',
      reason: 'Alternate www subdomain for Epson India.',
      status: 'OWNER_APPROVAL_REQUIRED',
      approved: false
    },
    'epson.com': {
      host: 'epson.com',
      reason: 'Global manufacturer portal for Epson thermal printing hardware.',
      status: 'OWNER_APPROVAL_REQUIRED',
      approved: false
    },
    'www.brother.in': {
      host: 'www.brother.in',
      reason: 'Brother India official manufacturer of commercial desktop label and barcode printers (QL/TD series).',
      status: 'OWNER_APPROVAL_REQUIRED',
      approved: false
    }
  };

  private constructor() {
    this.ensureCacheTable();
  }

  public static getInstance(): FirecrawlAdapter {
    if (!FirecrawlAdapter.instance) {
      FirecrawlAdapter.instance = new FirecrawlAdapter();
    }
    return FirecrawlAdapter.instance;
  }

  public static resetInstanceForTesting(): void {
    FirecrawlAdapter.instance = undefined as any;
  }

  public static approveHostByOwner(host: string): void {
    const key = (host || '').toLowerCase().trim();
    if (FirecrawlAdapter.OWNER_APPROVED_HOSTS[key]) {
      FirecrawlAdapter.OWNER_APPROVED_HOSTS[key].status = 'APPROVED';
      FirecrawlAdapter.OWNER_APPROVED_HOSTS[key].approved = true;
    }
  }

  private ensureCacheTable(): void {
    try {
      const db = getDb();
      db.exec(`
        CREATE TABLE IF NOT EXISTS spec_page_cache (
          url TEXT PRIMARY KEY,
          markdown TEXT NOT NULL,
          title TEXT,
          status_code INTEGER NOT NULL DEFAULT 200,
          created_at TEXT NOT NULL DEFAULT (datetime('now'))
        );
      `);
    } catch {}
  }

  /**
   * Validates if a hostname is an amazon domain or sub/lookalike domain.
   */
  public isAmazonHost(hostname: string): boolean {
    const host = (hostname || '').toLowerCase().trim();
    return (
      host === 'amazon.com' ||
      host === 'amazon.in' ||
      host.endsWith('.amazon.in') ||
      host.endsWith('.amazon.com') ||
      host.includes('amazon.') ||
      host.includes('amzn.')
    );
  }

  /**
   * SSRF guard: strictly enforces HTTPS and blocks localhost, private IPv4/IPv6, link-local,
   * metadata endpoints, Amazon domains, and excluded health/skincare/supplement merchants.
   */
  public validateOfficialPublicUrl(rawUrl: string): { valid: boolean; parsed?: URL; reason?: string } {
    const clean = String(rawUrl || '').trim();
    if (!clean) return { valid: false, reason: 'EMPTY_URL' };

    let parsed: URL;
    try {
      parsed = new URL(clean);
    } catch {
      return { valid: false, reason: 'MALFORMED_URL' };
    }

    if (parsed.protocol !== 'https:') {
      return { valid: false, reason: 'NON_HTTPS_URL_BLOCKED' };
    }

    const host = parsed.hostname.toLowerCase();
    if (!host || !host.includes('.')) {
      return { valid: false, reason: 'INVALID_HOSTNAME' };
    }

    // Block loopback, RFC1918 private networks, link-local, cloud metadata, IPv6 local, and .local/.internal
    const isPrivateOrLocal =
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host === '0.0.0.0' ||
      host === '[::1]' ||
      host === '::1' ||
      host.startsWith('127.') ||
      host.startsWith('10.') ||
      host.startsWith('192.168.') ||
      host.startsWith('169.254.') ||
      /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
      host.startsWith('[fc') ||
      host.startsWith('[fd') ||
      host.startsWith('[fe80');
    if (isPrivateOrLocal) {
      return { valid: false, reason: 'SSRF_PRIVATE_HOST_BLOCKED' };
    }

    if (this.isAmazonHost(host) || clean.toLowerCase().includes('amazon.')) {
      return { valid: false, reason: 'AMAZON_DOMAIN_FORBIDDEN' };
    }

    if (isExcludedHealthSkincareMerchant({ merchant_domain: host, url: clean, name: host })) {
      return { valid: false, reason: 'POLICY_BLOCKED:LRN_BLOCK_HEALTH_SKINCARE_SUPPLEMENTS' };
    }

    return { valid: true, parsed };
  }

  /**
   * Validates if a host is on the owner-approved manufacturer source list.
   */
  public isApprovedHost(hostname: string): boolean {
    const host = (hostname || '').toLowerCase().trim();
    return Boolean(FirecrawlAdapter.OWNER_APPROVED_HOSTS[host]?.approved);
  }

  public isLiveEnabled(): boolean {
    const apiKey = process.env.FIRECRAWL_API_KEY;
    return (
      process.env.FIRECRAWL_ENABLE_LIVE === 'true' &&
      Boolean(apiKey && !isPlaceholderCredential(apiKey))
    );
  }

  /**
   * Returns total live Firecrawl credits consumed today (UTC date) across DB + local memory.
   */
  public async getDailyLiveCreditsUsed(): Promise<number> {
    const today = new Date().toISOString().slice(0, 10);
    if (this.inMemoryDailyCreditsDate !== today) {
      this.inMemoryDailyCreditsDate = today;
      this.inMemoryDailyCreditsUsed = 0;
    }

    const sql = `SELECT COALESCE(SUM(units), 0) as used FROM provider_call_logs WHERE provider = 'FIRECRAWL' AND created_at >= date('now')`;
    let dbUsed = 0;
    try {
      if (isProduction() && !process.env.VITEST) {
        const row = await this.d1Repo.queryOne<{ used?: number }>('provider_call_logs', sql, []);
        dbUsed = Number(row?.used || 0);
      } else {
        const row = getDb().prepare(sql).get() as { used?: number } | undefined;
        dbUsed = Number(row?.used || 0);
      }
    } catch {
      dbUsed = 0;
    }

    return Math.max(this.inMemoryDailyCreditsUsed, Number.isFinite(dbUsed) ? dbUsed : 0);
  }

  /**
   * Validates if Firecrawl allowance has been recorded from the credit-usage API endpoint.
   */
  public async isAllowanceRecorded(): Promise<{ recorded: boolean; limit?: number; reason?: string }> {
    const sql = `SELECT * FROM provider_quota_state WHERE provider = 'FIRECRAWL' LIMIT 1;`;
    let row: any = null;
    if (isProduction() && !process.env.VITEST) {
      row = await this.d1Repo.queryOne<any>('provider_quota_state', sql);
    } else {
      try {
        row = getDb().prepare(sql).get();
      } catch {
        row = null;
      }
    }

    if (!row) {
      return { recorded: false, reason: 'NO_FIRECRAWL_QUOTA_ROW' };
    }
    if (row.source !== 'PROVIDER_API') {
      return { recorded: false, reason: `SOURCE_NOT_PROVIDER_API (${row.source || 'UNKNOWN'})` };
    }
    if (row.unlogged_reason === 'NO_USAGE_API_FREE_PLAN') {
      return { recorded: false, reason: 'NO_USAGE_API_FREE_PLAN' };
    }
    if (typeof row.provider_limit !== 'number' || row.provider_limit <= 0) {
      return { recorded: false, reason: 'PROVIDER_LIMIT_NOT_SET' };
    }

    return { recorded: true, limit: row.provider_limit };
  }

  /**
   * Scrapes an owner-approved manufacturer specification page (30-day static spec cache).
   * ZERO MOCK FALLBACKS: When FIRECRAWL_ENABLE_LIVE !== 'true', returns explicit status 'DISABLED'
   * with creditsConsumed: 0, zero cache writes, and zero fabricated markdown.
   */
  public async scrapeManufacturerSpec(
    targetUrl: string,
    options: { caller?: string; bypassCache?: boolean; organizationId?: string } = {}
  ): Promise<FirecrawlScrapeResult> {
    const rawUrl = (targetUrl || '').trim();
    if (!rawUrl) {
      throw new Error('FIRECRAWL_ERROR: Target URL is required.');
    }

    let parsed: URL;
    try {
      parsed = new URL(rawUrl);
    } catch {
      throw new Error(`FIRECRAWL_ERROR: Malformed URL '${rawUrl}'.`);
    }

    const host = parsed.hostname.toLowerCase();

    // RULE 1: Block every amazon.* host, including lookalikes
    if (this.isAmazonHost(host) || rawUrl.toLowerCase().includes('amazon.')) {
      throw new Error('SECURITY_ERROR: Firecrawl is strictly forbidden from scraping any amazon.* domain. Direct or redirected Amazon fetching is prohibited.');
    }

    const ssrfCheck = this.validateOfficialPublicUrl(rawUrl);
    if (!ssrfCheck.valid) {
      throw new Error(`SECURITY_ERROR: Target URL rejected (${ssrfCheck.reason}).`);
    }

    // RULE 2: Only fetch hosts approved by the owner
    if (!this.isApprovedHost(host)) {
      throw new Error(`SECURITY_ERROR: Host '${host}' has status OWNER_APPROVAL_REQUIRED and is not approved by owner. Nothing is fetched until approved.`);
    }

    // RULE 3: 30-day Cache Check
    if (!options.bypassCache) {
      const cached = await this.getCachedSpec(rawUrl);
      if (cached) {
        return {
          status: 'OK',
          markdown: cached.markdown,
          title: cached.title,
          sourceUrl: rawUrl,
          fromCache: true,
          creditsConsumed: 0
        };
      }
    }

    // RULE 4: Refuse to run unless FIRECRAWL_API_KEY is set
    const apiKey = process.env.FIRECRAWL_API_KEY;
    if (!apiKey || isPlaceholderCredential(apiKey)) {
      throw new Error('CONFIG_ERROR: FIRECRAWL_API_KEY is not configured. Refusing to run.');
    }

    // RULE 5: Refuse to run unless allowance is recorded from credit-usage response
    const allowanceCheck = await this.isAllowanceRecorded();
    if (!allowanceCheck.recorded) {
      throw new Error(`ALLOWANCE_ERROR: Firecrawl allowance is not recorded from credit-usage response (${allowanceCheck.reason}). Refusing to run.`);
    }

    // RULE 6: Zero mock fallbacks when live mode is disabled
    if (process.env.FIRECRAWL_ENABLE_LIVE !== 'true') {
      return {
        status: 'DISABLED',
        markdown: '',
        title: undefined,
        sourceUrl: rawUrl,
        fromCache: false,
        creditsConsumed: 0,
        reason: 'FIRECRAWL_ENABLE_LIVE_IS_NOT_TRUE'
      };
    }

    // RULE 7: Hard daily live credit cap
    const usedToday = await this.getDailyLiveCreditsUsed();
    if (usedToday >= FirecrawlAdapter.MAX_DAILY_LIVE_CREDITS) {
      return {
        status: 'DAILY_QUOTA_REACHED',
        markdown: '',
        title: undefined,
        sourceUrl: rawUrl,
        fromCache: false,
        creditsConsumed: 0,
        reason: `DAILY_CAP_REACHED:${usedToday}/${FirecrawlAdapter.MAX_DAILY_LIVE_CREDITS}`
      };
    }

    const response = await fetch('https://api.firecrawl.dev/v1/scrape', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${apiKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        url: rawUrl,
        formats: ['markdown'],
        onlyMainContent: true
      }),
      signal: AbortSignal.timeout(20000)
    });

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      throw new Error(`FIRECRAWL_API_ERROR: HTTP ${response.status} from Firecrawl: ${errText.substring(0, 200)}`);
    }

    const result = await response.json() as any;
    const markdown = String(result.data?.markdown || '').trim();
    const title = String(result.data?.metadata?.title || host).trim();

    if (markdown) {
      await this.cacheSpec(rawUrl, markdown, title);
    }

    const reportedCredits = result.creditsUsed ?? result.data?.creditsUsed ?? result.metadata?.credits;
    const creditsConsumed = typeof reportedCredits === 'number' && reportedCredits >= 0 ? reportedCredits : 1;
    const flag = typeof reportedCredits === 'number' ? undefined : 'DEFAULT_1_CREDIT';

    this.recordDailyMemoryCredit(creditsConsumed);
    await this.logCall(rawUrl, creditsConsumed, options.caller || 'firecrawl-adapter', 'SPEC_SCRAPE', flag);

    return {
      status: 'OK',
      markdown,
      title,
      sourceUrl: rawUrl,
      fromCache: false,
      creditsConsumed
    };
  }

  /**
   * Cuelinks-first Official Merchant Verification Engine (allowed sectors A–G).
   * Scrapes an active Cuelinks partner's official landing page within strict daily credit
   * caps, caches factual offer & terms highlights for 24–72h (separate from 30-day static
   * spec cache), and NEVER fabricates specs or logs credits when disabled.
   */
  public async scrapeCuelinksMerchantOffer(
    target: {
      campaignId: string;
      merchantName: string;
      merchantDomain: string;
      targetUrl: string;
    },
    options: {
      ttlHours?: number;
      bypassCache?: boolean;
      caller?: string;
    } = {}
  ): Promise<FirecrawlOfferVerificationResult> {
    const campaignId = String(target.campaignId || '').trim();
    const merchantName = String(target.merchantName || target.merchantDomain || '').trim();
    const merchantDomain = normalizeMerchantDomain(target.merchantDomain || target.targetUrl);
    const rawUrl = String(target.targetUrl || (merchantDomain ? `https://${merchantDomain}/` : '')).trim();

    if (!campaignId || !rawUrl) {
      return {
        status: 'UNAVAILABLE',
        fact: null,
        creditsConsumed: 0,
        fromCache: false,
        reason: 'MISSING_CAMPAIGN_OR_URL'
      };
    }

    const urlCheck = this.validateOfficialPublicUrl(rawUrl);
    if (!urlCheck.valid) {
      return {
        status: 'BLOCKED_POLICY',
        fact: null,
        creditsConsumed: 0,
        fromCache: false,
        reason: urlCheck.reason
      };
    }

    if (
      isExcludedHealthSkincareMerchant({
        campaign_id: campaignId,
        name: merchantName,
        merchant_domain: merchantDomain,
        url: rawUrl
      })
    ) {
      return {
        status: 'BLOCKED_POLICY',
        fact: null,
        creditsConsumed: 0,
        fromCache: false,
        reason: 'POLICY_BLOCKED:LRN_BLOCK_HEALTH_SKINCARE_SUPPLEMENTS'
      };
    }

    const ttlHours = Math.min(
      FirecrawlAdapter.MAX_OFFER_CACHE_TTL_HOURS,
      Math.max(FirecrawlAdapter.MIN_OFFER_CACHE_TTL_HOURS, Number(options.ttlHours || FirecrawlAdapter.DEFAULT_OFFER_CACHE_TTL_HOURS))
    );

    if (!options.bypassCache) {
      const cached = await this.getCachedOfferFact(campaignId, ttlHours);
      if (cached) {
        return {
          status: 'OK',
          fact: { ...cached, fromCache: true, creditsConsumed: 0 },
          creditsConsumed: 0,
          fromCache: true
        };
      }
    }

    const apiKey = process.env.FIRECRAWL_API_KEY;
    if (process.env.FIRECRAWL_ENABLE_LIVE !== 'true' || !apiKey || isPlaceholderCredential(apiKey)) {
      return {
        status: 'DISABLED',
        fact: null,
        creditsConsumed: 0,
        fromCache: false,
        reason: !apiKey || isPlaceholderCredential(apiKey)
          ? 'FIRECRAWL_API_KEY_MISSING'
          : 'FIRECRAWL_ENABLE_LIVE_DISABLED'
      };
    }

    const usedToday = await this.getDailyLiveCreditsUsed();
    if (usedToday >= FirecrawlAdapter.MAX_DAILY_LIVE_CREDITS) {
      return {
        status: 'DAILY_QUOTA_REACHED',
        fact: null,
        creditsConsumed: 0,
        fromCache: false,
        reason: `DAILY_CAP_REACHED:${usedToday}/${FirecrawlAdapter.MAX_DAILY_LIVE_CREDITS}`
      };
    }

    let response: Response;
    try {
      response = await fetch('https://api.firecrawl.dev/v1/scrape', {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${apiKey}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          url: rawUrl,
          formats: ['markdown'],
          onlyMainContent: true
        }),
        signal: AbortSignal.timeout(15000)
      });
    } catch (err: any) {
      return {
        status: 'UNAVAILABLE',
        fact: null,
        creditsConsumed: 0,
        fromCache: false,
        reason: `NETWORK_ERROR:${String(err?.message || 'timeout').slice(0, 120)}`
      };
    }

    if (!response.ok) {
      const errText = await response.text().catch(() => '');
      return {
        status: 'UNAVAILABLE',
        fact: null,
        creditsConsumed: 0,
        fromCache: false,
        reason: `FIRECRAWL_HTTP_${response.status}:${errText.slice(0, 120)}`
      };
    }

    const result = (await response.json().catch(() => ({}))) as any;
    const markdown = String(result?.data?.markdown || '').trim();
    const pageTitle = String(result?.data?.metadata?.title || merchantName).trim().slice(0, 140);
    const reportedCredits = result?.creditsUsed ?? result?.data?.creditsUsed ?? result?.metadata?.credits;
    const creditsConsumed = typeof reportedCredits === 'number' && reportedCredits >= 0 ? reportedCredits : 1;

    this.recordDailyMemoryCredit(creditsConsumed);
    await this.logCall(
      rawUrl,
      creditsConsumed,
      options.caller || 'cuelinks-offer-verifier',
      'CUELINKS_OFFER_VERIFY',
      typeof reportedCredits === 'number' ? undefined : 'DEFAULT_1_CREDIT'
    );

    const extracted = this.extractFactualOfferEvidence(markdown);
    const fact: FirecrawlMerchantOfferFact = {
      campaignId,
      merchantDomain,
      merchantName,
      sourceUrl: rawUrl,
      retrievedAt: new Date().toISOString(),
      title: pageTitle || merchantName,
      offerHighlights: extracted.offerHighlights,
      feeAndTermsSnippets: extracted.feeAndTermsSnippets,
      availabilityStatus:
        extracted.offerHighlights.length > 0 || extracted.feeAndTermsSnippets.length > 0
          ? 'VERIFIED_LIVE'
          : 'CHECK_OFFICIAL_SITE',
      creditsConsumed,
      fromCache: false
    };

    await this.saveCachedOfferFact(fact);

    return {
      status: 'OK',
      fact,
      creditsConsumed,
      fromCache: false
    };
  }

  /**
   * Bounded batch verification of top ACTIVE high-payout Cuelinks campaigns across
   * allowed sectors A–G (prioritizing BFSI cards, travel, and high-ticket electronics/home).
   */
  public async verifyActiveCuelinksOffersBatch(options: {
    maxScrapes?: number;
    ttlHours?: number;
    deadlineMs?: number;
    caller?: string;
  } = {}): Promise<{
    status: FirecrawlStatus;
    attempted: number;
    verified: number;
    cacheHits: number;
    creditsConsumed: number;
    dailyCreditsUsed: number;
    dailyCreditCap: number;
    verifiedCampaignIds: string[];
    skippedReason?: string;
  }> {
    const maxScrapes = Math.min(4, Math.max(1, Number(options.maxScrapes ?? 2)));
    const ttlHours = options.ttlHours ?? FirecrawlAdapter.DEFAULT_OFFER_CACHE_TTL_HOURS;
    const deadlineMs = options.deadlineMs ?? Date.now() + 12_000;

    if (!this.isLiveEnabled()) {
      return {
        status: 'DISABLED',
        attempted: 0,
        verified: 0,
        cacheHits: 0,
        creditsConsumed: 0,
        dailyCreditsUsed: await this.getDailyLiveCreditsUsed(),
        dailyCreditCap: FirecrawlAdapter.MAX_DAILY_LIVE_CREDITS,
        verifiedCampaignIds: [],
        skippedReason: 'FIRECRAWL_LIVE_DISABLED_OR_KEY_MISSING'
      };
    }

    const dailyUsedBefore = await this.getDailyLiveCreditsUsed();
    if (dailyUsedBefore >= FirecrawlAdapter.MAX_DAILY_LIVE_CREDITS) {
      return {
        status: 'DAILY_QUOTA_REACHED',
        attempted: 0,
        verified: 0,
        cacheHits: 0,
        creditsConsumed: 0,
        dailyCreditsUsed: dailyUsedBefore,
        dailyCreditCap: FirecrawlAdapter.MAX_DAILY_LIVE_CREDITS,
        verifiedCampaignIds: [],
        skippedReason: 'DAILY_CREDIT_CAP_REACHED'
      };
    }

    const sql = `SELECT campaign_id, name, merchant_domain, status, payout_model, payout_rate, cookie_days, category, updated_at
                 FROM cuelinks_campaigns
                 WHERE status IN ('ACTIVE', 'active')
                 ORDER BY updated_at DESC
                 LIMIT 120`;
    let rows: any[] = [];
    try {
      if (isProduction() && !process.env.VITEST) {
        rows = await this.d1Repo.query<any>('cuelinks_campaigns', sql, []);
      } else {
        rows = getDb().prepare(sql).all() as any[];
      }
    } catch {
      rows = [];
    }

    const eligibleTargets = (rows || [])
      .filter((r) => {
        if (!r || !r.campaign_id) return false;
        const norm = normalizeCampaignToSectors(r);
        if (norm.excluded || !norm.primarySector || !norm.normalizedDomain) return false;
        const urlCheck = this.validateOfficialPublicUrl(`https://${norm.normalizedDomain}/`);
        return urlCheck.valid;
      })
      .map((r) => {
        const cid = String(r.campaign_id).trim();
        const domain = normalizeMerchantDomain(r.merchant_domain);
        const idBoost = PRIORITY_CAMPAIGN_ID_ORDER[cid] ?? 0;
        const domainBoost = PRIORITY_MERCHANT_DOMAINS[domain] ?? 0;
        const payoutScore = scoreCampaignPayoutPotential(r).payoutScore;
        return {
          campaignId: cid,
          merchantName: String(r.name || domain).trim(),
          merchantDomain: domain,
          targetUrl: `https://${domain}/`,
          priorityScore: idBoost * 10 + domainBoost * 5 + payoutScore
        };
      })
      .sort((a, b) => b.priorityScore - a.priorityScore);

    // Deduplicate by campaignId and hydrate cached state in one deterministic PK query
    const topCandidates = eligibleTargets.slice(0, 20);
    const cachedMap = await this.getCachedMerchantOfferFactsByCampaignIds(
      topCandidates.map((c) => c.campaignId),
      ttlHours
    );

    let attempted = 0;
    let verified = 0;
    let cacheHits = 0;
    let creditsConsumed = 0;
    const verifiedCampaignIds: string[] = [];

    for (const candidate of topCandidates) {
      if (Date.now() > deadlineMs) break;
      if (attempted >= maxScrapes) break;

      if (cachedMap.has(candidate.campaignId)) {
        cacheHits += 1;
        continue;
      }

      attempted += 1;
      const res = await this.scrapeCuelinksMerchantOffer(candidate, {
        ttlHours,
        caller: options.caller || 'cuelinks-offer-verifier-batch'
      });
      creditsConsumed += res.creditsConsumed;
      if (res.status === 'DAILY_QUOTA_REACHED') {
        break;
      }
      if (res.status === 'OK' && res.fact) {
        verified += 1;
        verifiedCampaignIds.push(candidate.campaignId);
      }
    }

    return {
      status: 'OK',
      attempted,
      verified,
      cacheHits,
      creditsConsumed,
      dailyCreditsUsed: await this.getDailyLiveCreditsUsed(),
      dailyCreditCap: FirecrawlAdapter.MAX_DAILY_LIVE_CREDITS,
      verifiedCampaignIds
    };
  }

  /**
   * Deterministic PK lookup (zero table scan) returning cached Firecrawl merchant facts
   * for SSR rendering on /compare/:slug and /deals/sector/:slug.
   */
  public async getCachedMerchantOfferFactsByCampaignIds(
    campaignIds: string[],
    ttlHours: number = FirecrawlAdapter.MAX_OFFER_CACHE_TTL_HOURS
  ): Promise<Map<string, FirecrawlMerchantOfferFact>> {
    const out = new Map<string, FirecrawlMerchantOfferFact>();
    const cleanIds = Array.from(
      new Set(
        (campaignIds || [])
          .map((id) => String(id || '').trim())
          .filter(Boolean)
      )
    ).slice(0, 24);
    if (cleanIds.length === 0) return out;

    const eventIds = cleanIds.map((id) => this.buildOfferFactEventId(id));
    const placeholders = eventIds.map(() => '?').join(', ');
    const sql = `SELECT id, payload_json, created_at FROM durable_events WHERE id IN (${placeholders})`;

    let rows: Array<{ id: string; payload_json?: string; created_at?: string }> = [];
    try {
      if (isProduction() && !process.env.VITEST) {
        rows = await this.d1Repo.query<{ id: string; payload_json?: string; created_at?: string }>(
          'durable_events',
          sql,
          eventIds
        );
      } else {
        rows = getDb().prepare(sql).all(...eventIds) as Array<{ id: string; payload_json?: string; created_at?: string }>;
      }
    } catch {
      rows = [];
    }

    const maxAgeMs = ttlHours * 60 * 60 * 1000;
    const nowMs = Date.now();
    for (const row of rows || []) {
      if (!row?.payload_json) continue;
      try {
        const parsed = JSON.parse(row.payload_json) as FirecrawlMerchantOfferFact;
        const retrievedMs = Date.parse(String(parsed?.retrievedAt || row.created_at || ''));
        if (!Number.isFinite(retrievedMs) || nowMs - retrievedMs > maxAgeMs) {
          continue;
        }
        if (parsed?.campaignId && parsed?.sourceUrl) {
          out.set(String(parsed.campaignId), {
            ...parsed,
            fromCache: true,
            creditsConsumed: 0
          });
        }
      } catch {}
    }

    return out;
  }

  private buildOfferFactEventId(campaignId: string): string {
    const safe = String(campaignId || '').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48);
    return `firecrawl_offer_fact_${safe}`;
  }

  private async getCachedOfferFact(
    campaignId: string,
    ttlHours: number
  ): Promise<FirecrawlMerchantOfferFact | null> {
    const map = await this.getCachedMerchantOfferFactsByCampaignIds([campaignId], ttlHours);
    return map.get(campaignId) ?? null;
  }

  private async saveCachedOfferFact(fact: FirecrawlMerchantOfferFact): Promise<void> {
    const eventId = this.buildOfferFactEventId(fact.campaignId);
    const payloadJson = JSON.stringify(fact);
    const sql = `
      INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
      VALUES (?, 'FIRECRAWL_MERCHANT_OFFER_FACT', 'org_owner_primary', ?, datetime('now'))
      ON CONFLICT(id) DO UPDATE SET
        payload_json = excluded.payload_json,
        created_at = datetime('now')
    `;
    if (isProduction() && !process.env.VITEST) {
      await this.d1Repo.executeWrite('durable_events', sql, [eventId, payloadJson]).catch(() => {});
      return;
    }
    try {
      getDb().prepare(sql).run(eventId, payloadJson);
    } catch {}
  }

  private extractFactualOfferEvidence(markdown: string): {
    offerHighlights: string[];
    feeAndTermsSnippets: string[];
  } {
    const lines = String(markdown || '')
      .split('\n')
      .map((l) =>
        l
          .replace(/^#+\s*/, '')
          .replace(/^[-*•]\s*/, '')
          .replace(/\[([^\]]+)\]\([^)]+\)/g, '$1')
          .replace(/\*\*|__|`/g, '')
          .replace(/\s+/g, ' ')
          .trim()
      )
      .filter((l) => l.length >= 18 && l.length <= 180)
      .filter((l) => !/^https?:\/\//i.test(l) && !/cookie|privacy policy|sign in|log in|javascript/i.test(l));

    const termsRegex =
      /\b(?:fee|annual|joining|waiver|cap|cashback|reward|lounge|emi|warranty|cancellation|refund|convenience|eligibility|terms|t&c|mitc|milestone)\b/i;
    const offerRegex =
      /\b(?:benefit|offer|discount|save|cashback|points|flight|hotel|dining|delivery|instant|lounge|credit card|no-cost|zero)\b/i;

    const offerHighlights: string[] = [];
    const feeAndTermsSnippets: string[] = [];
    const seen = new Set<string>();

    for (const line of lines) {
      const key = line.toLowerCase();
      if (seen.has(key)) continue;
      if (termsRegex.test(line) && feeAndTermsSnippets.length < 3) {
        seen.add(key);
        feeAndTermsSnippets.push(line);
      } else if (offerRegex.test(line) && offerHighlights.length < 3) {
        seen.add(key);
        offerHighlights.push(line);
      }
      if (offerHighlights.length >= 3 && feeAndTermsSnippets.length >= 3) break;
    }

    if (offerHighlights.length === 0) {
      for (const line of lines) {
        const key = line.toLowerCase();
        if (seen.has(key)) continue;
        seen.add(key);
        offerHighlights.push(line);
        if (offerHighlights.length >= 2) break;
      }
    }

    return { offerHighlights, feeAndTermsSnippets };
  }

  private recordDailyMemoryCredit(credits: number): void {
    const today = new Date().toISOString().slice(0, 10);
    if (this.inMemoryDailyCreditsDate !== today) {
      this.inMemoryDailyCreditsDate = today;
      this.inMemoryDailyCreditsUsed = 0;
    }
    this.inMemoryDailyCreditsUsed += Math.max(0, Number(credits || 0));
  }

  private async getCachedSpec(url: string): Promise<{ markdown: string; title?: string } | null> {
    const sql = `
      SELECT markdown, title
      FROM spec_page_cache
      WHERE url = ? AND created_at >= datetime('now', '-30 days')
      LIMIT 1;
    `;
    if (isProduction() && !process.env.VITEST) {
      return await this.d1Repo.queryOne<{ markdown: string; title?: string }>('spec_page_cache', sql, [url]);
    }
    try {
      const row = getDb().prepare(sql).get(url) as any;
      return row ? { markdown: row.markdown, title: row.title } : null;
    } catch {
      return null;
    }
  }

  private async cacheSpec(url: string, markdown: string, title?: string): Promise<void> {
    const sql = `
      INSERT INTO spec_page_cache (url, markdown, title, status_code, created_at)
      VALUES (?, ?, ?, 200, datetime('now'))
      ON CONFLICT(url) DO UPDATE SET
        markdown = excluded.markdown,
        title = excluded.title,
        created_at = datetime('now');
    `;
    if (isProduction() && !process.env.VITEST) {
      await this.d1Repo.executeWrite('spec_page_cache', sql, [url, markdown, title || null]).catch(() => {});
      return;
    }
    try {
      getDb().prepare(sql).run(url, markdown, title || null);
    } catch {}
  }

  private async logCall(
    url: string,
    credits: number,
    caller: string,
    actionType: 'SPEC_SCRAPE' | 'CUELINKS_OFFER_VERIFY' = 'SPEC_SCRAPE',
    flag?: string
  ): Promise<void> {
    const callId = `call_${Date.now()}_${randomUUID().substring(0, 5)}`;
    const sql = `
      INSERT INTO provider_call_logs (
        id, provider, action_type, priority, units, success, is_rate_limit,
        query, url, duplicate_of, flag, created_at
      ) VALUES (?, 'FIRECRAWL', ?, 'P3', ?, 1, 0, ?, ?, NULL, ?, datetime('now'));
    `;
    if (isProduction() && !process.env.VITEST) {
      await this.d1Repo.executeWrite('provider_call_logs', sql, [callId, actionType, credits, caller, url, flag || null]).catch(() => {});
      return;
    }
    try {
      getDb().prepare(sql).run(callId, actionType, credits, caller, url, flag || null);
    } catch {}
  }
}
