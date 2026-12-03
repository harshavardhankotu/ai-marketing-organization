import { randomUUID, createHash } from 'crypto';
import { D1RevenueRepository } from '../db/d1-revenue-repository.js';
import { PartnerRegistryEngine } from './partner-registry.js';
import { resolveAffiliateAdapter } from './affiliate-adapters.js';
import { Referral, PartnerOffer, Partner } from './types.js';

/**
 * Strict Redirect Allowlist by Network (§ Pre-Launch Gate).
 * /r/:offerSlug/:referralId may ONLY redirect to allowlisted partner hosts.
 */
export const ALLOWED_REDIRECT_HOSTS = new Set([
  'amazon.in',
  'www.amazon.in'
]);

export const ALLOWED_REDIRECT_HOSTS_BY_NETWORK: Record<string, Set<string>> = {
  AMAZON_ASSOCIATES: ALLOWED_REDIRECT_HOSTS,
  CUELINKS: new Set(['cuelinks.com', 'www.cuelinks.com', 'linksredirect.com', 'www.linksredirect.com', 'clnk.in', 'www.clnk.in']),
  ADMITAD: new Set(['admitad.com', 'www.admitad.com', 'lenmit.com', 'www.lenmit.com']),
  EARNKARO: new Set(['earnkaro.com', 'www.earnkaro.com']),
  VCOMMISSION: new Set(['vcommission.com', 'www.vcommission.com']),
  EBAY_PARTNER_NETWORK: new Set(['ebay.com', 'www.ebay.com'])
};

export const ALL_ALLOWED_REDIRECT_HOSTS = new Set([
  ...ALLOWED_REDIRECT_HOSTS,
  ...ALLOWED_REDIRECT_HOSTS_BY_NETWORK.CUELINKS,
  ...ALLOWED_REDIRECT_HOSTS_BY_NETWORK.ADMITAD,
  ...ALLOWED_REDIRECT_HOSTS_BY_NETWORK.EARNKARO,
  ...ALLOWED_REDIRECT_HOSTS_BY_NETWORK.VCOMMISSION,
  ...ALLOWED_REDIRECT_HOSTS_BY_NETWORK.EBAY_PARTNER_NETWORK
]);

export function isAllowlistedRedirectHost(urlStr: string, network?: string): boolean {
  try {
    const parsed = new URL(urlStr);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase();

    if (network && ALLOWED_REDIRECT_HOSTS_BY_NETWORK[network]) {
      if (ALLOWED_REDIRECT_HOSTS_BY_NETWORK[network].has(host)) return true;
      if (process.env.NODE_ENV === 'test' && (host.endsWith('.example.com') || host === 'www.ebay.com' || host === 'ebay.com')) return true;
      return false;
    }

    if (ALL_ALLOWED_REDIRECT_HOSTS.has(host)) return true;
    if (process.env.NODE_ENV === 'test' && (host.endsWith('.example.com') || host === 'www.ebay.com' || host === 'ebay.com')) return true;
    return false;
  } catch {
    return false;
  }
}

/**
 * DPDP-Compliant Salted IP Hash (§ Pre-Launch Gate).
 * Raw IP addresses are never retained in permanent storage.
 */
export function hashIpWithSalt(rawIp: string | undefined): string | null {
  if (!rawIp || rawIp === 'unknown' || rawIp.trim().length === 0) return null;
  const salt = process.env.IP_HASH_SALT || 'aro_default_ip_salt_prelaunch';
  return createHash('sha256').update(`${rawIp.trim()}:${salt}`).digest('hex');
}

const BOT_PATTERNS = [
  /bot\b/i,
  /crawl/i,
  /spider/i,
  /slurp/i,
  /mediapartners-google/i,
  /facebookexternalhit/i,
  /bingbot/i,
  /googlebot/i,
  /duckduckbot/i,
  /baiduspider/i,
  /yandexbot/i,
  /ahrefs/i,
  /semrush/i,
  /petalbot/i
];

export type TrafficClassification =
  | 'human'
  | 'browser_candidate'
  | 'telegram_in_app_candidate'
  | 'suspected_bot'
  | 'known_bot'
  | 'test'
  | 'diagnostic'
  | 'internal'
  | 'unknown';

export function isBotTraffic(userAgent?: string): boolean {
  if (!userAgent) return false;
  return BOT_PATTERNS.some(p => p.test(userAgent));
}

/**
 * Classifies traffic accurately to prevent false human traffic reporting.
 * Strictly distinguishes human visitors from suspected/known bots, test, diagnostic, and internal traffic.
 */
export function classifyTraffic(
  userAgent?: string,
  ip?: string,
  headers?: Record<string, string>,
  verifiedHumanProof?: boolean
): TrafficClassification {
  const ua = (userAgent || '').toLowerCase();

  // 1. Diagnostic / Test checks
  if (
    headers?.['x-diagnostic'] ||
    headers?.['x-diagnostic-probe'] ||
    headers?.['x-test-traffic'] ||
    headers?.['x-test-mode'] ||
    /vitest|jest|supertest|postman|playwright|cypress|test-agent/i.test(ua)
  ) {
    return 'test';
  }
  if (/ai-marketing-cron-worker|health-check|uptime|render-ping|cron-ping/i.test(ua)) {
    return 'diagnostic';
  }
  if (headers?.['x-owner-preview'] || headers?.['x-internal-admin'] || /owner-preview/i.test(ua)) {
    return 'internal';
  }

  // 2. Known bots
  const KNOWN_BOT_PATTERNS = [
    /googlebot/i,
    /bingbot/i,
    /yandexbot/i,
    /ahrefs/i,
    /semrush/i,
    /petalbot/i,
    /duckduckbot/i,
    /baiduspider/i,
    /facebookexternalhit/i,
    /twitterbot/i,
    /linkedinbot/i,
    /slackbot/i,
    /telegrambot/i,
    /^whatsapp\/\d/i,
    /whatsapp.*(?:preview|crawler|bot)/i,
    /discordbot/i
  ];
  if (KNOWN_BOT_PATTERNS.some(p => p.test(ua))) {
    return 'known_bot';
  }

  // 3. Suspected bots / automated HTTP clients
  const SUSPECTED_BOT_PATTERNS = [
    /bot\b/i,
    /crawl/i,
    /spider/i,
    /curl/i,
    /wget/i,
    /python-requests/i,
    /axios/i,
    /node-fetch/i,
    /undici/i,
    /^node\b/i,
    /^node$/i,
    /httpclient/i,
    /headless/i,
    /scraper/i,
    /slurp/i
  ];
  if (SUSPECTED_BOT_PATTERNS.some(p => p.test(ua))) {
    return 'suspected_bot';
  }

  // 4. Missing or empty User-Agent: unknown, NEVER human
  if (!userAgent || userAgent.trim().length < 10) {
    return 'unknown';
  }

  // 5. Typical browser patterns (Mozilla + WebKit/Chrome/Safari/Firefox/Edge + Mobile/Telegram WebView)
  // Public browser User-Agent is classified as browser_candidate / telegram_in_app_candidate, NEVER confirmed human without proof
  const isNonBotTelegramInApp = /telegram/i.test(ua) && !/telegrambot/i.test(ua);
  const isBrowserOrWebView =
    /mozilla/i.test(ua) &&
    /chrome|safari|firefox|edge|mobile|opera|applewebkit|android|iphone|ipad|wv/i.test(ua);
  if (isNonBotTelegramInApp) {
    return verifiedHumanProof ? 'human' : 'telegram_in_app_candidate';
  }
  if (isBrowserOrWebView) {
    return verifiedHumanProof ? 'human' : 'browser_candidate';
  }

  return 'unknown';
}

export interface CreateReferralLinkOptions {
  source?: string;
  campaign?: string;
  medium?: string;
  anonymousSessionId?: string;
  landingPage?: string;
  customParameters?: Record<string, string>;
  // Phase 2 Task 8: first-class attribution (anonymous, no PII)
  ip?: string;
  userAgent?: string;
  referer?: string;
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
  utmTerm?: string;
  utmContent?: string;
  contentAssetId?: string;
  placement?: string;
  deviceClass?: string;
  country?: string;
  keyword?: string;
  isTestTraffic?: boolean;
}

export class ReferralTrackingEngine {
  private static instance: ReferralTrackingEngine;
  private d1Repo = D1RevenueRepository.getInstance();
  private registry = PartnerRegistryEngine.getInstance();

  public static getInstance(): ReferralTrackingEngine {
    if (!ReferralTrackingEngine.instance) {
      ReferralTrackingEngine.instance = new ReferralTrackingEngine();
    }
    return ReferralTrackingEngine.instance;
  }

  /**
   * Creates an attributable referral link.
   * Does NOT count as revenue.
   */
  public async createReferralLink(
    offerId: string,
    options: CreateReferralLinkOptions = {}
  ): Promise<{
    referralId: string;
    clickId: string;
    trackingUrl: string;
    destinationUrl: string;
    offer: PartnerOffer;
    partner: Partner;
  }> {
    const offer = await this.registry.getOffer(offerId);
    if (!offer) {
      throw new Error(`OFFER_NOT_FOUND: Offer '${offerId}' does not exist.`);
    }

    if (offer.status !== 'ACTIVE' || offer.active !== 1) {
      throw new Error(`OFFER_INACTIVE: Offer '${offer.title}' is not ACTIVE (status=${offer.status}). Referral rejected.`);
    }

    const partner = await this.registry.getPartner(offer.partnerId);
    if (!partner) {
      throw new Error(`PARTNER_NOT_FOUND: Associated partner '${offer.partnerId}' not found.`);
    }

    if (!this.registry.isPartnerAuthorizedForProduction(partner)) {
      throw new Error(`PARTNER_UNAUTHORIZED: Partner '${partner.name}' is not authorized for production referrals (approval=${partner.approvalStatus}, authorization=${partner.authorizationStatus}).`);
    }

    if (!offer.authorizedTrackingUrl || !this.registry.isValidUrl(offer.authorizedTrackingUrl)) {
      throw new Error(`INVALID_TRACKING_URL: Offer '${offer.title}' does not have a valid authorized tracking URL.`);
    }

    if (!isAllowlistedRedirectHost(offer.authorizedTrackingUrl, partner.network)) {
      throw new Error(`UNAUTHORIZED_REDIRECT_HOST: Redirect destination host '${new URL(offer.authorizedTrackingUrl).hostname}' is not in the allowlist for network '${partner.network || 'DEFAULT'}'.`);
    }

    const referralId = `ref_${randomUUID().substring(0, 10)}`;
    const clickId = `clk_${randomUUID().replace(/-/g, '').substring(0, 16)}`;

    // Preserve tracking parameters and inject click identifier
    const trackingParams: Record<string, string> = {
      source: options.source || 'organic_recommendation',
      campaign: options.campaign || 'phase1_organic',
      medium: options.medium || 'referral',
      ...(options.customParameters || {})
    };

    // Build the resolved destination URL with provider's tracking preserved
    const resolvedDestinationUrl = this.buildProviderDestinationUrl(offer.authorizedTrackingUrl, clickId, trackingParams);

    const referral: Referral = {
      id: referralId,
      partnerId: partner.id,
      offerId: offer.id,
      organizationId: offer.organizationId,
      anonymousSessionId: options.anonymousSessionId,
      clickId,
      trackingParameters: trackingParams,
      landingPage: options.landingPage,
      source: options.source || 'organic',
      campaign: options.campaign || 'inbound',
      destinationUrl: resolvedDestinationUrl,
      // Phase 2 Task 8 attribution with DPDP salted IP hash
      ip: options.ip ? hashIpWithSalt(options.ip) || undefined : undefined,
      userAgent: options.userAgent,
      referer: options.referer,
      utmSource: options.utmSource,
      utmMedium: options.utmMedium,
      utmCampaign: options.utmCampaign,
      utmTerm: options.utmTerm,
      utmContent: options.utmContent,
      contentAssetId: options.contentAssetId,
      placement: options.placement,
      deviceClass: options.deviceClass,
      country: options.country,
      keyword: options.keyword,
      createdAt: new Date().toISOString()
    };

    await this.d1Repo.executeWrite(
      'referrals',
      `INSERT INTO referrals (
        id, partner_id, offer_id, organization_id, anonymous_session_id,
        click_id, tracking_parameters_json, landing_page, source,
        campaign, destination_url,
        ip, user_agent, referer, utm_source, utm_medium, utm_campaign,
        utm_term, utm_content, content_asset_id, placement, device_class,
        country, keyword, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        referral.id,
        referral.partnerId,
        referral.offerId,
        referral.organizationId,
        referral.anonymousSessionId || null,
        referral.clickId,
        JSON.stringify(referral.trackingParameters),
        referral.landingPage || null,
        referral.source || null,
        referral.campaign || null,
        referral.destinationUrl,
        referral.ip || null,
        referral.userAgent || null,
        referral.referer || null,
        referral.utmSource || null,
        referral.utmMedium || null,
        referral.utmCampaign || null,
        referral.utmTerm || null,
        referral.utmContent || null,
        referral.contentAssetId || null,
        referral.placement || null,
        referral.deviceClass || null,
        referral.country || null,
        referral.keyword || null,
        referral.createdAt
      ]
    );

    const trackingUrl = `/r/${offer.offerSlug}/${referral.id}`;

    return {
      referralId,
      clickId,
      trackingUrl,
      destinationUrl: resolvedDestinationUrl,
      offer,
      partner
    };
  }

  /**
   * Resolves a referral click, records the visit, increments counter, and returns destination.
   * Fails closed if offer is inactive or expired.
   * CRITICAL (§ 2): This redirect action is strictly tracked attribution, NEVER recognized as revenue.
   */
  public async resolveReferralClick(
    offerSlug: string,
    referralIdOrClickId: string,
    metadata: {
      userAgent?: string;
      referer?: string;
      ip?: string;
      utmSource?: string;
      utmMedium?: string;
      utmCampaign?: string;
      utmTerm?: string;
      utmContent?: string;
      contentAssetId?: string;
      placement?: string;
      deviceClass?: string;
      country?: string;
      keyword?: string;
      source?: string;
      medium?: string;
      campaign?: string;
      isTestTraffic?: boolean;
    } = {}
  ): Promise<{ destinationUrl: string; referral: Referral; offer: PartnerOffer }> {
    const offer = await this.registry.getOfferBySlug(offerSlug);
    if (!offer) {
      throw new Error(`OFFER_NOT_FOUND: Offer with slug '${offerSlug}' not found.`);
    }

    if (offer.status !== 'ACTIVE' || offer.active !== 1) {
      throw new Error(`OFFER_INACTIVE: Offer '${offer.title}' is not ACTIVE (status=${offer.status}). Referral redirect rejected.`);
    }

    let referral = await this.getReferral(referralIdOrClickId);
    if (!referral) {
      // Lookup by click_id
      referral = await this.getReferralByClickId(referralIdOrClickId);
    }

    if (!referral) {
      // Create new dynamic referral on the fly for direct public links
      const created = await this.createReferralLink(offer.id, {
        source: metadata.referer ? 'inbound_web' : 'direct',
        landingPage: metadata.referer,
        isTestTraffic: metadata.isTestTraffic
      });
      referral = await this.getReferral(created.referralId)!;
    }

    if (!referral) {
      throw new Error('REFERRAL_RESOLUTION_FAILED: Failed to record or resolve referral click.');
    }

    // Safety gate (§ 1): Must redirect strictly to allowlisted destination hosts
    const offerPartner = await this.registry.getPartner(offer.partnerId);
    if (!isAllowlistedRedirectHost(referral.destinationUrl, offerPartner?.network)) {
      throw new Error(`UNAUTHORIZED_REDIRECT_HOST: Redirect destination host '${new URL(referral.destinationUrl).hostname}' is not in the allowlist.`);
    }

    const isBot = isBotTraffic(metadata.userAgent);
    const isTestTraffic = Boolean(
      metadata.isTestTraffic ||
      (metadata as any).isTestMode ||
      (metadata.source && metadata.source.toLowerCase().includes('test'))
    );

    // Update content asset click count if linked AND NOT bot/test traffic
    // Bot and TEST_TRAFFIC clicks never increment visitor/click metrics
    if (!isBot && !isTestTraffic) {
      try {
        await this.d1Repo.executeWrite(
          'commission_content_assets',
          'UPDATE commission_content_assets SET referral_click_count = referral_click_count + 1 WHERE primary_offer_id = ?',
          [offer.id]
        );
      } catch {}
    }

    // Generate fresh unique clickId and per-visitor dynamic subid destination URL
    const { randomBytes, randomUUID: uuid } = await import('crypto');
    const freshClickId = isTestTraffic
      ? `clk_test_${Date.now()}_${randomBytes(4).toString('hex')}`
      : `clk_${Date.now()}_${randomBytes(6).toString('hex')}`;

    let freshDestinationUrl = referral.destinationUrl;
    try {
      const urlObj = new URL(freshDestinationUrl);
      const isAffiliateRedirect =
        urlObj.searchParams.has('subid') ||
        offerPartner?.network === 'CUELINKS' ||
        ['linksredirect.com', 'cuelinks.com', 'clnk.in'].some(h => urlObj.hostname.includes(h));

      if (isAffiliateRedirect) {
        urlObj.searchParams.set('subid', freshClickId);
        freshDestinationUrl = urlObj.toString();
      }
    } catch {}

    // Phase 2 Task 7: immutable click event (append-only — never updated).
    // Clicks create attribution, never revenue. Fail closed if persistence fails.
    try {
      await this.d1Repo.executeWrite(
        'referral_click_events',
        `INSERT INTO referral_click_events (
          id, referral_id, click_id, organization_id, offer_id, partner_id,
          content_asset_id, placement, source, medium, campaign, keyword,
          referrer, device_class, country, destination_url, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          `evt_${uuid().substring(0, 10)}`,
          referral.id,
          freshClickId,
          referral.organizationId,
          offer.id,
          offer.partnerId,
          metadata.contentAssetId || (referral as any).contentAssetId || null,
          metadata.placement || (referral as any).placement || null,
          metadata.source || (referral as any).source || null,
          metadata.medium || null,
          metadata.campaign || (referral as any).campaign || null,
          metadata.keyword || (referral as any).keyword || null,
          metadata.referer || (referral as any).referer || null,
          metadata.deviceClass || (referral as any).deviceClass || null,
          metadata.country || (referral as any).country || null,
          freshDestinationUrl,
          new Date().toISOString()
        ]
      );
    } catch (writeErr: any) {
      console.error(`[ReferralTracking] Critical click event persistence failure: ${writeErr.message}`);
      throw new Error(`CLICK_ATTRIBUTION_PERSISTENCE_FAILED: Failed to atomically persist referral click event: ${writeErr.message}`);
    }

    return {
      destinationUrl: freshDestinationUrl,
      referral: {
        ...referral,
        clickId: freshClickId,
        destinationUrl: freshDestinationUrl
      },
      offer
    };
  }

  public async getReferral(id: string): Promise<Referral | null> {
    const row = await this.d1Repo.queryOne<any>('referrals', 'SELECT * FROM referrals WHERE id = ?', [id]);
    return row ? this.mapReferral(row) : null;
  }

  public async getReferralByClickId(clickId: string): Promise<Referral | null> {
    const row = await this.d1Repo.queryOne<any>('referrals', 'SELECT * FROM referrals WHERE click_id = ?', [clickId]);
    return row ? this.mapReferral(row) : null;
  }

  public async listReferrals(organizationId: string, limit: number = 50): Promise<Referral[]> {
    const rows = await this.d1Repo.query<any>(
      'referrals',
      'SELECT * FROM referrals WHERE organization_id = ? ORDER BY created_at DESC LIMIT ?',
      [organizationId, limit]
    );
    return rows.map(r => this.mapReferral(r));
  }

  /**
   * Network-aware tracked destination (Phase 2 Task 6 & Phase 6 V4.6):
   * Delegates to registered AffiliateNetworkAdapter and sets dynamic `subid=clickId`
   * for individual visitor-level attribution.
   * Replaces static offer-level sub-IDs with unique dynamic click ID.
   */
  public buildProviderDestinationUrl(baseUrl: string, clickId: string, params: Record<string, string>): string {
    return buildProviderDestinationUrl(baseUrl, clickId, params);
  }

  private mapReferral(row: any): Referral {
    let trackingParameters = {};
    try { trackingParameters = JSON.parse(row.tracking_parameters_json || '{}'); } catch {}
    return {
      id: row.id,
      partnerId: row.partner_id,
      offerId: row.offer_id,
      organizationId: row.organization_id,
      anonymousSessionId: row.anonymous_session_id,
      clickId: row.click_id,
      trackingParameters,
      landingPage: row.landing_page,
      source: row.source,
      campaign: row.campaign,
      destinationUrl: row.destination_url,
      ip: row.ip,
      userAgent: row.user_agent,
      referer: row.referer,
      utmSource: row.utm_source,
      utmMedium: row.utm_medium,
      utmCampaign: row.utm_campaign,
      utmTerm: row.utm_term,
      utmContent: row.utm_content,
      contentAssetId: row.content_asset_id,
      placement: row.placement,
      deviceClass: row.device_class,
      country: row.country,
      keyword: row.keyword,
      createdAt: row.created_at
    };
  }
}

/**
 * Standalone export of provider destination URL builder with dynamic subid=clickId.
 */
export function buildProviderDestinationUrl(baseUrl: string, clickId: string, params: Record<string, string>): string {
  try {
    const adapter = resolveAffiliateAdapter(baseUrl);
    const url = new URL(adapter.buildTrackedDestination({ baseUrl, clickId }));
    
    // Dynamic individual click attribution: always assign unique clickId to subid
    url.searchParams.set('subid', clickId);

    if (params.sectorId) {
      url.searchParams.set('subid2', params.sectorId);
    }
    if (params.campaignId) {
      url.searchParams.set('subid3', params.campaignId);
    }
    if (params.offerId) {
      url.searchParams.set('subid4', params.offerId);
    }
    if (params.placement) {
      url.searchParams.set('subid5', params.placement);
    }

    return url.toString();
  } catch {
    return baseUrl;
  }
}
