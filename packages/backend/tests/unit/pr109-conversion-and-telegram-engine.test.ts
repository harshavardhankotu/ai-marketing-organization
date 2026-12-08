import { describe, it, expect, beforeEach, vi } from 'vitest';
import { createHash } from 'crypto';
import fs from 'fs';
import path from 'path';
vi.hoisted(() => {
  process.env.DATABASE_PATH = ':memory:';
});
import { getDb } from '../../src/db/client.js';
import { RazorpayStandardAdapter } from '../../src/payments/razorpay-adapter.js';
import { classifyTraffic } from '../../src/commission/referral-tracking.js';
import { AutonomousDealDiscoveryEngine } from '../../src/commission/autonomous-deal-discovery-engine.js';
import { OrganicDistributionEngine } from '../../src/commission/organic-distribution-engine.js';
import { CuelinksV3Client } from '../../src/commission/cuelinks-v3-client.js';
import { CuelinksSyncManager } from '../../src/commission/cuelinks-sync-manager.js';
import { TelegramBotAdapter } from '../../src/integrations/telegram-adapter.js';
import { apiRouter } from '../../src/routes/api.js';

describe('PR #109: Checkout Cold-Start, Click Attribution, Serum Hydration, Content Studio & Telegram Engine', () => {
  beforeEach(() => {
    getDb();
    RazorpayStandardAdapter.setCachedAuthProbe(null);
    TelegramBotAdapter.resetInstance();
    vi.restoreAllMocks();
  });

  it('1) awaits probeRazorpayAuth() on cold-start POST /tools/site-audit/checkout when cachedAuthProbe is null (never false PROBE_UNREACHABLE)', async () => {
    const { SiteAuditService } = await import('../../src/tools/site-audit/site-audit-service.js');
    const actualSha = SiteAuditService.computeTermsFileHash() || 'a'.repeat(64);
    vi.stubEnv('SITE_AUDIT_TERMS_ATTESTED', 'true');
    vi.stubEnv('ALLOW_RAZORPAY_PROBE_IN_TEST', 'true');
    vi.stubEnv('SITE_AUDIT_TERMS_SHA256', actualSha);
    vi.stubEnv('SITE_AUDIT_SIGNING_SECRET', 'test_signing_secret_1234567890123456');
    vi.stubEnv('RAZORPAY_KEY_ID', 'rzp_test_coldstart1234');
    vi.stubEnv('RAZORPAY_KEY_SECRET', 'test_secret_coldstart1234');

    const probeSpy = vi.spyOn(RazorpayStandardAdapter.getInstance(), 'probeRazorpayAuth').mockResolvedValue({
      providerAcceptedAuth: true,
      httpStatus: 200,
      authDiagnosticCode: 'OK',
      authStatus: 'PROVIDER_AUTHENTICATED',
      keyMode: 'TEST_SANDBOX',
      timestamp: new Date().toISOString()
    });

    const res = await apiRouter.request('/api/v1/tools/site-audit/checkout', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ auditId: 'audit_cold_1', customerEmail: 'buyer@example.com' })
    });
    expect(probeSpy).toHaveBeenCalledTimes(1);
    expect(res.status).toBe(200);
    const json = (await res.json()) as any;
    expect(json.success).toBe(true);
    vi.unstubAllEnvs();
  });

  it('2) narrows WhatsApp crawler pattern and classifies first-party browser clicks as human (incrementing verifiedHumanOutboundClicks)', async () => {
    // WhatsApp link-preview crawler -> known_bot
    expect(classifyTraffic('WhatsApp/2.23.20.0 A', '1.2.3.4')).toBe('known_bot');
    // Real mobile WhatsApp in-app browser with first-party interaction proof -> human
    const mobileUa = 'Mozilla/5.0 (Linux; Android 13; SM-G991B) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/119.0.0.0 Mobile Safari/537.36 WhatsApp';
    expect(classifyTraffic(mobileUa, '1.2.3.4', {}, false)).toBe('browser_candidate');
    expect(classifyTraffic(mobileUa, '1.2.3.4', {}, true)).toBe('human');

    // End-to-end redirect with same-origin Referer records device_class = 'human'
    const db = getDb();
    vi.stubEnv('CUELINKS_API_KEY', 'test_cl_key_1234567890');
    vi.stubEnv('CUELINKS_CHANNEL_ID', '331585');
    db.prepare(`DELETE FROM public_deals WHERE id = 'deal_109_click'`).run();
    db.prepare(`DELETE FROM referral_click_events WHERE offer_id = 'deal_109_click'`).run();
    db.prepare(`
      INSERT OR REPLACE INTO partners (id, organization_id, name, industry, website, network, authorization_status, approval_status, active_status, updated_at)
      VALUES ('part_cuelinks', 'org_owner_primary', 'Cuelinks', 'E-commerce', 'https://cuelinks.com', 'CUELINKS', 'AUTHORIZED', 'APPROVED', 1, datetime('now'))
    `).run();
    db.prepare(`
      INSERT OR REPLACE INTO partner_offers (id, partner_id, organization_id, title, offer_slug, category, target_customer, destination_url, authorized_tracking_url, active, status)
      VALUES ('deal_109_click', 'part_cuelinks', 'org_owner_primary', 'Click Test Serum 30ml', 'click-test-serum', 'Skincare & Beauty', 'Skincare shoppers', 'https://worldofasaya.com/products/click-test-serum', 'https://linksredirect.com/?cid=331585', 1, 'ACTIVE')
    `).run();
    db.prepare(`
      INSERT OR REPLACE INTO cuelinks_campaigns (campaign_id, name, merchant_domain, category, status, verification_source, created_at, updated_at)
      VALUES ('6458', 'World of Asaya', 'worldofasaya.com', 'Skincare & Beauty', 'ACTIVE', 'CUELINKS_API_V3', datetime('now'), datetime('now'))
    `).run();
    db.prepare(`
      INSERT INTO public_deals (
        id, slug, title, brand, merchant, category, sector_code, product_url, affiliate_url,
        current_price_inr, currency, availability, verification_status, evidence_json, last_verified_at,
        product_verified, affiliate_verified, is_monetizable, created_at, updated_at
      ) VALUES (
        'deal_109_click', 'click-test-serum', 'Click Test Serum 30ml', 'Asaya', 'World of Asaya',
        'Skincare & Beauty', 'SECTOR_G_LIFESTYLE', 'https://worldofasaya.com/products/click-test-serum',
        'https://linksredirect.com/?pub_id=281897CL264028&url=https%3A%2F%2Fworldofasaya.com%2Fproducts%2Fclick-test-serum',
        439, 'INR', 'IN_STOCK', 'AFFILIATE_VERIFIED', '{"affiliateCampaignId":"6458","affiliateNetwork":"CUELINKS"}', datetime('now'), 1, 1, 1, datetime('now'), datetime('now')
      )
    `).run();
    AutonomousDealDiscoveryEngine.invalidateEligibleDealsCache();
    (AutonomousDealDiscoveryEngine.getInstance() as any).dealsMap.clear();

    const chanSpy = vi.spyOn(CuelinksSyncManager.prototype, 'getApprovedChannel').mockResolvedValue({
      approved: true,
      channel: { id: 331585, name: 'Primary', status: 'APPROVED' }
    } as any);
    const convSpy = vi.spyOn(CuelinksV3Client.prototype, 'convertLink').mockResolvedValue({
      url: 'https://worldofasaya.com/products/click-test-serum',
      affiliated: true,
      tracking_url: 'https://linksredirect.com/?pub_id=281897CL264028&source=linkkit&url=https%3A%2F%2Fworldofasaya.com%2Fproducts%2Fclick-test-serum',
      campaign: { id: '6458', name: 'World of Asaya' }
    } as any);

    const redirectRes = await apiRouter.request('/public/deals/deal_109_click/redirect?placement=deals_card', {
      headers: {
        'user-agent': mobileUa,
        'referer': 'https://ai-marketing-organization.onrender.com/deals',
        'sec-fetch-site': 'same-origin'
      }
    });
    chanSpy.mockRestore();
    convSpy.mockRestore();
    vi.unstubAllEnvs();
    expect(redirectRes.status).toBe(302);

    const clickRow = db.prepare(`SELECT device_class FROM referral_click_events WHERE offer_id = 'deal_109_click' ORDER BY created_at DESC LIMIT 1`).get() as any;
    expect(clickRow?.device_class).toBe('human');
  });

  it('3) hydrates missing payout/evidence fields on pre-existing Asaya & Kama D1 serum rows without clobbering fresh prices, and enforces Content Studio guardrails', async () => {
    const db = getDb();
    db.prepare(`DELETE FROM public_deals WHERE id IN ('deal_109_click', 'deal_asaya_10_niacinamide_serum_30ml', 'deal_kama_kumkumadi_silky_serum_15ml')`).run();
    db.prepare(`
      INSERT OR REPLACE INTO cuelinks_campaigns (campaign_id, name, merchant_domain, category, status, verification_source, created_at, updated_at)
      VALUES
        ('6458', 'World of Asaya', 'worldofasaya.com', 'Skincare & Beauty', 'ACTIVE', 'CUELINKS_API_V3', datetime('now'), datetime('now')),
        ('4161', 'Kama Ayurveda', 'kamaayurveda.in', 'Skincare & Beauty', 'ACTIVE', 'CUELINKS_API_V3', datetime('now'), datetime('now'))
    `).run();
    db.prepare(`
      INSERT INTO public_deals (
        id, slug, title, brand, merchant, category, sector_code, product_url, affiliate_url,
        current_price_inr, currency, availability, verification_status,
        evidence_json, last_verified_at, product_verified, affiliate_verified, is_monetizable, created_at, updated_at
      ) VALUES
        ('deal_asaya_10_niacinamide_serum_30ml', 'world-of-asaya-10-niacinamide-1-alpha-arbutin-serum-30ml', 'World of Asaya 10% Niacinamide Serum', 'World of Asaya', 'World of Asaya', 'Skincare & Beauty', 'SECTOR_G_LIFESTYLE', 'https://worldofasaya.com/products/niacinamide-serum', 'https://linksredirect.com/?pub_id=281897CL264028&url=asaya', 415, 'INR', 'IN_STOCK', 'AFFILIATE_VERIFIED', '{"affiliateCampaignId":"6458","affiliateNetwork":"CUELINKS"}', datetime('now'), 1, 1, 1, datetime('now'), datetime('now')),
        ('deal_kama_kumkumadi_silky_serum_15ml', 'kama-ayurveda-kumkumadi-silky-serum-15ml', 'Kama Ayurveda Kumkumadi Silky Serum', 'Kama Ayurveda', 'Kama Ayurveda', 'Skincare & Beauty', 'SECTOR_G_LIFESTYLE', 'https://www.kamaayurveda.in/kumkumadi-youth-illuminating-silky-serums.html', 'https://linksredirect.com/?pub_id=281897CL264028&url=kama', 2695, 'INR', 'IN_STOCK', 'AFFILIATE_VERIFIED', '{"affiliateCampaignId":"4161","affiliateNetwork":"CUELINKS"}', datetime('now'), 1, 1, 1, datetime('now'), datetime('now'))
    `).run();

    const engine = AutonomousDealDiscoveryEngine.getInstance();
    AutonomousDealDiscoveryEngine.invalidateEligibleDealsCache();
    (engine as any).dealsMap.clear();
    const eligible = await engine.getEligiblePublicDeals({ limit: 50 });
    const asaya = eligible.deals.find(d => d.id === 'deal_asaya_10_niacinamide_serum_30ml');
    const kama = eligible.deals.find(d => d.id === 'deal_kama_kumkumadi_silky_serum_15ml');

    expect(asaya).toBeDefined();
    expect(asaya!.currentPriceINR).toBe(415); // Fresh price preserved!
    expect(asaya!.expectedProfitPer100VisitorsINR).toBeGreaterThan(0);
    expect(kama).toBeDefined();
    expect(kama!.expectedProfitPer100VisitorsINR).toBeGreaterThan(0);

    // OrganicDistributionEngine anchors canonical URL and suppresses TELEGRAM for Dot & Key (socialMediaPublishersAllowed: false)
    const dist = OrganicDistributionEngine.getInstance();
    const pkg = dist.generateDistributionPackage(
      {
        dealId: 'deal_dotkey_1',
        sku: 'dotkey-1',
        title: 'Dot & Key Vitamin C Serum',
        merchant: 'Dot & Key',
        currentPriceINR: 591,
        referencePriceINR: 695,
        discountPercent: 15,
        sectorCode: 'SECTOR_G_LIFESTYLE',
        socialMediaPublishersAllowed: false
      } as any,
      'https://ais-dev-preview-123.run.app'
    );
    expect(pkg.buyingGuideUrl).toMatch(/^https:\/\/ai-marketing-organization\.onrender\.com\//);
    expect(pkg.shareKit.some(p => p.platform === 'TELEGRAM')).toBe(false);
  });

  it('4) sends rich Telegram deal & /vs/ cards with inline buttons (preserving dedup/social filter) and handles authenticated /api/v1/webhooks/telegram', async () => {
    vi.stubEnv('TELEGRAM_BOT_TOKEN', '123456:ABC-DEF1234ghIkl-zyx57W2v1u123ew11');
    vi.stubEnv('TELEGRAM_CHAT_ID', '-1001234567890');
    vi.stubEnv('TELEGRAM_ENABLED', 'true');
    vi.stubEnv('TELEGRAM_WEBHOOK_SECRET', 'tg_secret_109_valid');

    const adapter = TelegramBotAdapter.getInstance();
    const sentPayloads: any[] = [];
    const mockFetch = vi.fn(async (_url: any, init: any) => {
      sentPayloads.push(JSON.parse(String(init?.body || '{}')));
      return new Response(JSON.stringify({ ok: true, result: { message_id: 999 } }), { status: 200 });
    }) as any;

    // Dot & Key blocked from Telegram
    const blockedRes = await adapter.postRichDealCard(
      {
        id: 'deal_dotkey_109',
        title: 'Dot & Key Serum',
        merchant: 'Dot & Key',
        currentPriceINR: 591,
        socialMediaPublishersAllowed: false
      },
      { fetchFn: mockFetch }
    );
    expect(blockedRes.posted).toBe(false);
    expect(blockedRes.reason).toBe('SOCIAL_MEDIA_PUBLISHER_NOT_ALLOWED');

    // Permitted non-health/skincare deal posts with 3 inline keyboard buttons (Live Price, Compare Specs, Watch Review)
    const okRes = await adapter.postRichDealCard(
      {
        id: 'deal_boat_109',
        slug: 'boat-airdopes-141',
        title: 'boAt Airdopes 141 ANC Wireless Earbuds',
        merchant: 'boAt',
        category: 'Electronics',
        currentPriceINR: 1299,
        referencePriceINR: 4490,
        socialMediaPublishersAllowed: true,
        youtubeReview: { videoUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }
      },
      { comparisonSlug: 'boat-vs-noise', fetchFn: mockFetch }
    );
    expect(okRes.posted).toBe(true);
    expect(sentPayloads[0].reply_markup.inline_keyboard[0][0].text).toContain('Check Live Price');
    expect(sentPayloads[0].reply_markup.inline_keyboard[0][1].url).toContain('/vs/boat-vs-noise');
    expect(sentPayloads[0].reply_markup.inline_keyboard[1][0].text).toContain('Watch Review');

    // Duplicate same-day post is blocked by PR #82 claim deduplication
    const dupRes = await adapter.postRichDealCard(
      {
        id: 'deal_boat_109',
        slug: 'boat-airdopes-141',
        title: 'boAt Airdopes 141 ANC Wireless Earbuds',
        merchant: 'boAt',
        category: 'Electronics',
        currentPriceINR: 1299,
        socialMediaPublishersAllowed: true
      },
      { fetchFn: mockFetch }
    );
    expect(dupRes.posted).toBe(false);
    expect(dupRes.reason).toContain('DUPLICATE_DEAL_POST_BLOCKED');

    // Health/skincare policy explicitly blocks skincare serum even when socialMediaPublishersAllowed=true
    const skincareBlocked = await adapter.postRichDealCard(
      {
        id: 'deal_asaya_109',
        slug: 'asaya-serum',
        title: 'World of Asaya 10% Niacinamide Serum',
        merchant: 'World of Asaya',
        category: 'Health & Beauty',
        currentPriceINR: 439,
        socialMediaPublishersAllowed: true
      },
      { fetchFn: mockFetch }
    );
    expect(skincareBlocked.posted).toBe(false);
    expect(skincareBlocked.reason).toBe('SOCIAL_MEDIA_POLICY_BLOCKED_HEALTH_SKINCARE');

    // Webhook route rejects invalid secret with 401 and processes /deals with valid secret
    const unauthRes = await apiRouter.request('/webhooks/telegram', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-telegram-bot-api-secret-token': 'wrong' },
      body: JSON.stringify({ message: { chat: { id: 12345 }, text: '/deals' } })
    });
    expect(unauthRes.status).toBe(401);

    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockImplementation(mockFetch);
    const authRes = await apiRouter.request('/webhooks/telegram', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-telegram-bot-api-secret-token': 'tg_secret_109_valid' },
      body: JSON.stringify({ message: { chat: { id: 12345 }, text: '/deals' } })
    });
    fetchSpy.mockRestore();
    expect(authRes.status).toBe(200);
    const authJson = (await authRes.json()) as any;
    expect(authJson.handled).toBe(true);
    expect(authJson.command).toBe('/deals');
    vi.unstubAllEnvs();
  });
});
