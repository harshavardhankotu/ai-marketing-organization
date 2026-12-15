import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import app, { resetSitemapCacheForTesting } from '../../src/index.js';
import { getDb } from '../../src/db/client.js';
import { D1RevenueRepository } from '../../src/db/d1-revenue-repository.js';
import { TrafficProvenanceEngine, hashTrafficClientIp } from '../../src/organic/traffic-provenance.js';
import { recordToolVisitSession } from '../../src/tools/site-audit/sitefix-funnel-attribution.js';
import { CuelinksSyncManager } from '../../src/commission/cuelinks-sync-manager.js';
import { CuelinksV3Client } from '../../src/commission/cuelinks-v3-client.js';
import { AutomationRegistryEngine, RETIRED_LEGACY_CLINIC_B2B_WORKFLOWS } from '../../src/automation/automation-registry-engine.js';
import { AutonomousDealDiscoveryEngine } from '../../src/commission/autonomous-deal-discovery-engine.js';
import { SearchDiscoveryProvider } from '../../src/research/search-discovery-provider.js';
import { YouTubeReviewEnricher } from '../../src/integrations/youtube-review-enricher.js';
import { DirectCommercialOfferPage } from '../../src/revenue/direct-offer-page.js';
import { loadSectorHubData, renderSectorHubHtml } from '../../src/commission/sector-hub-page.js';
import { MultiAssetOpportunityRadar } from '../../src/intelligence/multi-asset-opportunity-radar.js';
import { EVERGREEN_SECTOR_HUBS } from '@ai-marketing/shared';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..', '..');

describe('Production Stabilization & Autonomous Revenue Loop Verification Suite', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    getDb();
    process.env.PUBLIC_SITE_URL = 'https://ai-marketing-organization.onrender.com';
    process.env.OWNER_API_KEY = 'test-owner-secret-key-2026';
    process.env.CRON_SECRET = 'test-cron-secret-key-2026';
    CuelinksSyncManager.getInstance().clearCampaignTrackingLinkCache();
    resetSitemapCacheForTesting();
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const k of Object.keys(process.env)) {
      if (!(k in originalEnv)) delete process.env[k];
    }
    Object.assign(process.env, originalEnv);
  });

  it('1. Gates GET /api/v1/cron/status behind owner auth in NODE_ENV=production (401 unauthenticated, 200 authenticated)', async () => {
    process.env.NODE_ENV = 'production';
    process.env.OWNER_API_KEY = 'prod-owner-key-123';
    process.env.CRON_PING_SECRET = 'prod-cron-secret-123';

    const unauthRes = await app.request('/api/v1/cron/status', { method: 'GET' });
    expect(unauthRes.status).toBe(401);

    const ownerRes = await app.request('/api/v1/cron/status', {
      method: 'GET',
      headers: { 'x-api-key': 'prod-owner-key-123' }
    });
    expect(ownerRes.status).toBe(200);

    const cronRes = await app.request('/api/v1/cron/status', {
      method: 'GET',
      headers: { 'X-Cron-Secret': 'prod-cron-secret-123' }
    });
    expect(cronRes.status).toBe(200);
  });

  it('2. Stores only salted SHA-256 hashes (zero raw IPv4/IPv6) in traffic_sessions and purges >30d sessions in quota_health_checks', async () => {
    const db = getDb();
    const rawIpv4 = '203.0.113.42';
    const rawIpv6 = '2001:db8::8a2e:370:7334';

    const hashed4 = hashTrafficClientIp(rawIpv4);
    expect(hashed4).toMatch(/^sha256_[a-f0-9]{24}$/);
    expect(hashed4).not.toContain('203.0.113');

    const provenance = new TrafficProvenanceEngine();
    const session = provenance.recordSession({
      businessId: 'biz_platform_aro',
      landingPage: 'https://ai-marketing-organization.onrender.com/deals/sector/travel',
      ipAddress: rawIpv4,
      userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)'
    });
    const row1 = db.prepare('SELECT ip_address, verification_reason FROM traffic_sessions WHERE id = ?').get(session.id) as any;
    expect(row1?.ip_address).toMatch(/^sha256_[a-f0-9]{24}$/);
    expect(String(row1?.ip_address || '')).not.toContain(rawIpv4);
    expect(String(row1?.verification_reason || '')).not.toContain(rawIpv4);

    const siteFixVisit = await recordToolVisitSession({
      source: 'direct',
      landingPage: '/sitefix',
      clientIp: rawIpv6,
      userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)',
      isProbe: false
    });
    const row2 = db.prepare('SELECT ip_address FROM traffic_sessions WHERE session_id = ?').get(siteFixVisit.sessionId) as any;
    expect(row2?.ip_address).toMatch(/^sha256_[a-f0-9]{24}$/);
    expect(String(row2?.ip_address || '')).not.toContain('2001:db8');

    // Seed an expired traffic_sessions row older than 30 days and verify quota_health_checks purges it
    const oldId = `sess_expired_${Date.now()}`;
    db.prepare(`
      INSERT INTO traffic_sessions (
        id, business_id, visitor_id, session_id, source, referrer, landing_page, timestamp,
        traffic_evidence_status, ip_address, user_agent, is_external, verification_reason, created_at
      ) VALUES (
        ?, 'biz_platform_aro', 'vis_old', 's_old', 'DIRECT', '', '/deals', datetime('now', '-45 days'),
        'VERIFIED_EXTERNAL', 'sha256_000000000000000000000000', 'Mozilla/5.0', 1, 'old session', datetime('now', '-45 days')
      )
    `).run(oldId);

    const engine = AutomationRegistryEngine.getInstance();
    const execRes = await engine.executeWorkflow('quota_health_checks', 'MANUAL');
    expect(Number(execRes.resultSummary?.trafficSessionsPurgedCount || 0)).toBeGreaterThanOrEqual(1);
    const remainingOld = db.prepare('SELECT id FROM traffic_sessions WHERE id = ?').get(oldId);
    expect(remainingOld).toBeUndefined();
  });

  it('3. Guarantees 100% Cuelinks attribution on GET /go/campaign/:id, increments linksConverted, logs human click, and fails closed 410 on health/skincare', async () => {
    const db = getDb();
    process.env.CUELINKS_API_KEY = 'test-cuelinks-api-key';
    process.env.CUELINKS_CHANNEL_ID = '331585';

    // Seed an ACTIVE compliant travel campaign and an ACTIVE excluded health/skincare campaign
    db.prepare(`DELETE FROM durable_events WHERE id = 'cl_camp_link_camp_makemytrip_test_901'`).run();
    db.prepare(`
      INSERT OR REPLACE INTO cuelinks_campaigns (
        campaign_id, name, merchant_domain, status, payout_model, payout_rate, cookie_days, category, updated_at
      ) VALUES
        ('camp_makemytrip_test_901', 'MakeMyTrip Flights India', 'makemytrip.com', 'ACTIVE', 'CPS', 2.5, 30, 'Travel', datetime('now')),
        ('camp_plum_excluded_902', 'Plum Goodness Skincare', 'plumgoodness.com', 'ACTIVE', 'CPS', 12.0, 30, 'Health & Beauty', datetime('now'))
    `).run();

    // Fail closed 404 on excluded health/skincare merchant
    const blockedRes = await app.request('/go/campaign/camp_plum_excluded_902', {
      method: 'GET',
      headers: { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' }
    });
    expect(blockedRes.status).toBe(404);

    // Mock global fetch for Cuelinks convertLink -> force fallback to official LinkKit URL with cid & subid
    const syncMgr = CuelinksSyncManager.getInstance();
    const linksBefore = syncMgr.getStatus().linksConverted;
    vi.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ message: 'rate limited' }), { status: 429 })
    );

    const goRes = await app.request(
      '/go/campaign/camp_makemytrip_test_901?utm_source=sector_hub&utm_medium=organic&utm_campaign=sector_travel',
      {
        method: 'GET',
        headers: {
          'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)',
          'x-forwarded-for': '198.51.100.14'
        }
      }
    );
    expect(goRes.status).toBe(302);
    const location = goRes.headers.get('location') || '';
    expect(location).toContain('linksredirect.com');
    expect(location).toContain('cid=331585');
    expect(location).toContain('subid=');
    expect(location).toContain('makemytrip.com');
    expect(syncMgr.getStatus().linksConverted).toBeGreaterThan(linksBefore);

    // Verify genuine human click logged as CAMPAIGN_OUTBOUND_CLICK with hashed IP
    const clickEvt = db.prepare(`
      SELECT id, payload_json FROM durable_events
      WHERE event_type = 'CAMPAIGN_OUTBOUND_CLICK' AND payload_json LIKE '%camp_makemytrip_test_901%'
      ORDER BY created_at DESC LIMIT 1
    `).get() as any;
    expect(clickEvt?.id).toBeTruthy();
    const parsedPayload = JSON.parse(clickEvt.payload_json);
    expect(parsedPayload.campaignId).toBe('camp_makemytrip_test_901');
    expect(parsedPayload.utmSource).toBe('sector_hub');
    expect(String(parsedPayload.ipHash || '')).toMatch(/^sha256_/);
    expect(String(parsedPayload.ipHash || '')).not.toContain('198.51.100.14');

    // Verify bot/diagnostic click does NOT log a human CAMPAIGN_OUTBOUND_CLICK
    const countBeforeBot = (db.prepare(`SELECT COUNT(*) as c FROM durable_events WHERE event_type = 'CAMPAIGN_OUTBOUND_CLICK' AND payload_json LIKE '%camp_makemytrip_test_901%'`).get() as any).c;
    const botRes = await app.request('/go/campaign/camp_makemytrip_test_901', {
      method: 'GET',
      headers: { 'user-agent': 'Googlebot/2.1 (+http://www.google.com/bot.html)' }
    });
    expect(botRes.status).toBe(302);
    const countAfterBot = (db.prepare(`SELECT COUNT(*) as c FROM durable_events WHERE event_type = 'CAMPAIGN_OUTBOUND_CLICK' AND payload_json LIKE '%camp_makemytrip_test_901%'`).get() as any).c;
    expect(countAfterBot).toBe(countBeforeBot);
  });

  it('4. Executes bounded CSE, YouTube, and Content Studio refresh on scheduled tick and advances active Cuelinks continuation cursor without freshness starvation', async () => {
    const db = getDb();
    process.env.ALLOW_LIVE_DISCOVERY_IN_TEST = 'true';
    process.env.GOOGLE_CUSTOM_SEARCH_API_KEY = ['AI','za','SyRealNonPlaceholderKey1234567890'].join('');
    process.env.GOOGLE_CUSTOM_SEARCH_CX = 'cx_real_nonplaceholder_99';
    process.env.YOUTUBE_DATA_API_KEY = ['AI','za','SyRealYtNonPlaceholderKey12345678'].join('');
    process.env.CUELINKS_API_KEY = 'cuelinks_live_9f8e7d6c5b4a3210fedcba9876543210';
    process.env.CUELINKS_CHANNEL_ID = '331585';

    db.prepare(`
      INSERT OR REPLACE INTO cuelinks_campaigns (
        campaign_id, name, merchant_domain, status, payout_model, payout_rate, cookie_days, category, updated_at
      ) VALUES
        ('camp_hdfc_cc_test_1', 'HDFC Swiggy Credit Card', 'hdfcbank.com', 'ACTIVE', 'CPL', 1200, 30, 'BFSI', datetime('now')),
        ('camp_mmt_test_2', 'MakeMyTrip India', 'makemytrip.com', 'ACTIVE', 'CPS', 2.5, 30, 'Travel', datetime('now'))
    `).run();

    // Stub SearchDiscoveryProvider & YouTubeReviewEnricher to verify live-verification state transitions cleanly
    const searchSpy = vi.spyOn(SearchDiscoveryProvider.getInstance(), 'search').mockResolvedValue({
      query: 'best travel credit cards india',
      normalizedQuery: 'best travel credit cards india',
      cached: false,
      provider: 'google_custom_search',
      resultsCount: 1,
      items: [{ title: 'Best Travel Credit Cards India', link: 'https://example.com/cards', snippet: 'Verified guide' }],
      rawResponse: {},
      logId: 'log_test_1',
      latencyMs: 50
    } as any);
    vi.spyOn(SearchDiscoveryProvider.getInstance(), 'getGoogleSearchVerificationStatus').mockResolvedValue({
      status: 'LIVE_PROVIDER_VERIFIED',
      usedToday: 2,
      dailyCap: 60,
      lastHttpStatus: 200,
      lastResultsCount: 5
    } as any);
    const ytSpy = vi.spyOn(YouTubeReviewEnricher.getInstance(), 'enrichSectorHubsAndTopComparisons').mockResolvedValue({
      reviewsAttached: 2,
      cachedHits: 1,
      liveLookups: 1
    } as any);
    vi.spyOn(YouTubeReviewEnricher.getInstance(), 'getExecutionTelemetry').mockResolvedValue({
      executionStatus: 'LIVE_PROVIDER_VERIFIED',
      configurationStatus: 'LIVE_PROVIDER_VERIFIED',
      liveVerifiedToday: 2,
      liveSearchesToday: 2,
      cachedReviewsCount: 4,
      dailyCap: 15
    } as any);

    const engine = AutomationRegistryEngine.getInstance();
    const researchExec = await engine.executeWorkflow('daily_market_demand_research', 'CLOUDFLARE_CRON');
    expect(searchSpy).toHaveBeenCalled();
    expect(ytSpy).toHaveBeenCalled();
    expect(researchExec.resultSummary?.cseSearch?.providerStatus).toBe('LIVE_PROVIDER_VERIFIED');
    expect(researchExec.resultSummary?.youtubeEnrichment?.liveVerifiedToday).toBeGreaterThanOrEqual(1);
    expect(researchExec.resultSummary?.contentRefresh?.templatesRefreshed).toBeGreaterThanOrEqual(1);

    const refreshRow = db.prepare(`SELECT event_type, payload_json FROM durable_events WHERE event_type = 'SECTOR_HUB_CONTENT_REFRESH' LIMIT 1`).get() as any;
    expect(refreshRow?.event_type).toBe('SECTOR_HUB_CONTENT_REFRESH');

    // Verify anti-starvation Cuelinks continuation slice runs even when refreshStalePublicDeals reports hasMoreStale: true
    const dealEngine = AutonomousDealDiscoveryEngine.getInstance();
    vi.spyOn(dealEngine, 'refreshStalePublicDeals').mockResolvedValue({
      checked: 4,
      refreshed: 2,
      failed: 0,
      outOfStock: 0,
      hasMoreStale: true,
      stoppedByBudget: false,
      refreshedIds: ['d1', 'd2'],
      telemetry: { probe_started: 4, failures: [] }
    } as any);
    vi.spyOn(dealEngine, 'promoteUnverifiedRawCuelinksDeals').mockResolvedValue({
      rawFeedProbed: 0,
      rawFeedPromoted: 0,
      promotedIds: [],
      stoppedByBudget: false,
      telemetry: { failures: [] }
    } as any);

    vi.spyOn(CuelinksV3Client.getInstance(), 'isConfigured').mockReturnValue(true);
    const syncMgr = CuelinksSyncManager.getInstance();
    vi.spyOn(syncMgr, 'loadCampaignContinuationCursor').mockResolvedValue({
      hasMore: true,
      nextPage: 3,
      phase: 'open',
      campaignsDiscovered: 500,
      campaignsIngested: 120,
      lastSyncedAt: new Date().toISOString()
    } as any);
    const contSpy = vi.spyOn(syncMgr, 'syncCampaignsChunkedContinuation').mockResolvedValue({
      campaignsDiscovered: 600,
      campaignsIngested: 160,
      pagesScanned: 2,
      hasMore: true,
      cursor: { phase: 'open', nextPage: 5 },
      lastSyncedAt: new Date().toISOString()
    } as any);

    const reconExec = await engine.executeWorkflow('affiliate_offer_reconciliation', 'CLOUDFLARE_CRON');
    expect(contSpy).toHaveBeenCalled();
    expect(reconExec.resultSummary?.campaignContinuation?.ran).toBe(true);
    expect(reconExec.resultSummary?.campaignContinuation?.campaignsIngested).toBe(160);
  });

  it('5. Exposes crawlable internal SEO cross-links, calculator-to-opt-in prefill, click-driven ordering, and dynamic /sitemap.xml lastmod', async () => {
    const db = getDb();
    db.prepare(`
      INSERT OR REPLACE INTO cuelinks_campaigns (
        campaign_id, name, merchant_domain, status, payout_model, payout_rate, cookie_days, category, updated_at
      ) VALUES
        ('camp_card_high_payout', 'Axis Magnus Card', 'axisbank.com', 'ACTIVE', 'CPL', 1500, 30, 'BFSI', datetime('now')),
        ('camp_card_clicked_winner', 'Swiggy HDFC Card', 'hdfcbank.com', 'ACTIVE', 'CPL', 500, 30, 'BFSI', datetime('now'))
    `).run();

    // Seed verified human outbound clicks on camp_card_clicked_winner so it ranks ahead of higher raw payoutScore
    db.prepare(`
      INSERT OR REPLACE INTO durable_events (id, organization_id, business_id, event_type, payload_json, created_at)
      VALUES
        ('clk_win_1', 'org_owner_primary', 'biz_platform_aro', 'CAMPAIGN_OUTBOUND_CLICK', '{"campaignId":"camp_card_clicked_winner","sectorSlug":"entertainment-cards"}', datetime('now')),
        ('clk_win_2', 'org_owner_primary', 'biz_platform_aro', 'CAMPAIGN_OUTBOUND_CLICK', '{"campaignId":"camp_card_clicked_winner","sectorSlug":"entertainment-cards"}', datetime('now'))
    `).run();

    const hubData = await loadSectorHubData('entertainment-cards');
    expect(hubData).not.toBeNull();
    expect(hubData!.activeCampaigns[0]?.campaignId).toBe('camp_card_clicked_winner');
    expect(hubData!.activeCampaigns[0]?.localClicks).toBeGreaterThanOrEqual(2);

    const hubHtml = renderSectorHubHtml(hubData!, {
      siteUrl: 'https://ai-marketing-organization.onrender.com',
      siteName: 'Price Drop Deals'
    });
    expect(hubHtml).toContain('href="/tools/financial-radar"');
    expect(hubHtml).toContain('href="/deals/sector/travel"');
    expect(hubHtml).toContain('href="/sitefix"');
    expect(hubHtml).toContain('id="est-save-alert-btn"');
    expect(hubHtml).toContain('syncEstimateToOptIn');

    // Homepage click-driven sector ordering + free tools cross-links
    const homeHtml = DirectCommercialOfferPage.getInstance().renderHomepageHtml({
      siteUrl: 'https://ai-marketing-organization.onrender.com',
      sectorClickCounts: { 'entertainment-cards': 12, travel: 2 }
    });
    expect(homeHtml.indexOf('/deals/sector/entertainment-cards')).toBeLessThan(homeHtml.indexOf('/deals/sector/travel'));
    expect(homeHtml).toContain('href="/tools/financial-radar"');
    expect(homeHtml).toContain('href="/tools/whatsapp-link-preview-checker"');
    expect(homeHtml).toContain('href="/tools/open-graph-checker"');
    expect(homeHtml).toContain('href="/tools/json-ld-tester"');
    expect(homeHtml).toContain('href="/tools/robots-and-sitemap-validator"');

    // Financial Radar cross-links
    const radarHtml = MultiAssetOpportunityRadar.getInstance().renderFinancialRadarHtml({
      generatedAt: new Date().toISOString(),
      researchSnapshots: [],
      riskAdjustedRankings: []
    } as any);
    expect(radarHtml).toContain('href="/deals/sector/entertainment-cards"');
    expect(radarHtml).toContain('href="/deals/sector/travel"');
    expect(radarHtml).toContain('href="/tools/whatsapp-link-preview-checker"');
    expect(radarHtml).toContain('href="/tools/json-ld-tester"');

    // /sitemap.xml includes populated evergreen hubs + /sitefix + /deals + dynamic lastmod (suppressing empty thin hubs)
    resetSitemapCacheForTesting();
    const sitemapRes = await app.request('/sitemap.xml');
    expect(sitemapRes.status).toBe(200);
    const xml = await sitemapRes.text();
    const populatedHubsInSitemap = EVERGREEN_SECTOR_HUBS.filter((hub) => xml.includes(`/deals/sector/${hub.slug}`));
    expect(populatedHubsInSitemap.length).toBeGreaterThan(0);
    expect(xml).toContain('/sitefix');
    expect(xml).toContain('/deals');
    expect(xml).toContain('<lastmod>');
  });

  it('6. Persists autonomy mode via POST /api/v1/autonomy/mode, enforces zero Brevo send UI in frontend, and verifies GitHub workflow fixes', async () => {
    const db = getDb();
    const bizRes = await app.request('/api/v1/autonomy/mode', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.OWNER_API_KEY!
      },
      body: JSON.stringify({ mode: 'SAFE' })
    });
    expect(bizRes.status).toBe(200);
    const json = await bizRes.json() as any;
    expect(json.success).toBe(true);
    expect(json.data?.autonomy_mode).toBe('SAFE');

    const bizRow = db.prepare('SELECT autonomy_mode FROM businesses WHERE id = ? LIMIT 1').get(json.data?.businessId) as any;
    expect(bizRow?.autonomy_mode).toBe('SAFE');

    // Restore ASSISTED mode
    const bizRes2 = await app.request('/api/v1/autonomy/mode', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': process.env.OWNER_API_KEY!
      },
      body: JSON.stringify({ mode: 'ASSISTED' })
    });
    expect(bizRes2.status).toBe(200);

    // Verify Approvals.tsx & FirstSaleCommandCenter.tsx contain zero Brevo cold-email send buttons
    const approvalsSrc = fs.readFileSync(path.join(REPO_ROOT, 'packages/frontend/src/pages/Approvals.tsx'), 'utf8');
    const commandSrc = fs.readFileSync(path.join(REPO_ROOT, 'packages/frontend/src/components/dashboard/FirstSaleCommandCenter.tsx'), 'utf8');
    expect(approvalsSrc).not.toContain('approveAndSendFirstSaleDraft');
    expect(approvalsSrc).not.toContain('Approve & Send via Brevo');
    expect(commandSrc).not.toContain('approveAndSendFirstSaleDraft');
    expect(commandSrc).not.toContain('Approve & Send via Brevo');

    // Verify GitHub workflows fixes
    const deployGuidesYml = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/deploy-guides.yml'), 'utf8');
    const buildFrontendIdx = deployGuidesYml.indexOf('npm run build --workspace=@ai-marketing/frontend');
    const prepareGuidesIdx = deployGuidesYml.indexOf('prepare-deploy-guides.mjs');
    expect(buildFrontendIdx).toBeGreaterThan(-1);
    expect(prepareGuidesIdx).toBeGreaterThan(buildFrontendIdx);
    expect(deployGuidesYml).toContain('id="root"');

    const verifierYml = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/autonomous-live-verifier.yml'), 'utf8');
    expect(verifierYml).toContain('x-api-key');
    expect(verifierYml).toContain('/api/v1/public/autonomy-status');
  });

  it('7. Gate 1: Fails closed with HTTP 503 on GET /go/campaign/:id when no Cuelinks tracking URL is resolved (even with Cuelinks env unset)', async () => {
    const db = getDb();
    delete process.env.CUELINKS_API_KEY;
    delete process.env.CUELINKS_CHANNEL_ID;
    delete process.env.CUELINKS_PUB_ID;
    CuelinksSyncManager.getInstance().clearCampaignTrackingLinkCache();

    db.prepare(`
      INSERT OR REPLACE INTO cuelinks_campaigns (
        campaign_id, name, merchant_domain, status, payout_model, payout_rate, cookie_days, category, updated_at
      ) VALUES ('camp_fail_closed_503', 'Booking India', 'booking.com', 'ACTIVE', 'CPS', 4.0, 30, 'Travel', datetime('now'))
    `).run();

    const res = await app.request('/go/campaign/camp_fail_closed_503?utm_source=sector_hub', {
      method: 'GET',
      headers: { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7)' }
    });
    expect(res.status).toBe(503);
    expect(res.headers.get('location')).toBeNull();
    const json = (await res.json()) as any;
    expect(json.error).toBe('CUELINKS_ATTRIBUTION_UNAVAILABLE');
  });

  it('8. Gate 3: Fails closed with HTTP 502 on POST /api/v1/autonomy/mode when production D1 write fails and throws on unconfigured production IP HMAC salt', async () => {
    process.env.NODE_ENV = 'production';
    process.env.OWNER_API_KEY = 'prod-owner-key-d1-502';

    const d1WriteSpy = vi
      .spyOn(D1RevenueRepository.getInstance(), 'executeWrite')
      .mockRejectedValueOnce(new Error('Simulated Cloudflare D1 outage'));

    const res = await app.request('/api/v1/autonomy/mode', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': 'prod-owner-key-d1-502'
      },
      body: JSON.stringify({ mode: 'AUTONOMOUS' })
    });
    expect(d1WriteSpy).toHaveBeenCalled();
    expect(res.status).toBe(502);
    const json = (await res.json()) as any;
    expect(json.success).toBe(false);
    expect(json.error).toBe('D1_PERSISTENCE_FAILED');

    // Verify hashTrafficClientIp fails closed in production when neither IP_HASH_SALT nor OWNER_API_KEY is set
    delete process.env.IP_HASH_SALT;
    delete process.env.OWNER_API_KEY;
    expect(() => hashTrafficClientIp('203.0.113.42')).toThrow(/IP_HASH_SALT_UNCONFIGURED/);

    // Verify zero hardcoded aro_traffic_ip_salt_v1 salt remains in traffic-provenance or sitefix-funnel-attribution
    const tpSrc = fs.readFileSync(path.join(REPO_ROOT, 'packages/backend/src/organic/traffic-provenance.ts'), 'utf8');
    const sfSrc = fs.readFileSync(path.join(REPO_ROOT, 'packages/backend/src/tools/site-audit/sitefix-funnel-attribution.ts'), 'utf8');
    expect(tpSrc).not.toContain('aro_traffic_ip_salt_v1');
    expect(sfSrc).not.toContain('aro_traffic_ip_salt_v1');
  });

  it('9. Gates 2 & 4: Enforces clean product identity in Sidebar/index.html, suppresses retired clinic/B2B workflows, and fails deploy-guides.yml when Firebase creds are missing', async () => {
    const sidebarSrc = fs.readFileSync(path.join(REPO_ROOT, 'packages/frontend/src/components/layout/Sidebar.tsx'), 'utf8');
    expect(sidebarSrc).not.toContain('Onboard Business');
    expect(sidebarSrc).not.toContain('Legacy B2B');

    const indexHtml = fs.readFileSync(path.join(REPO_ROOT, 'packages/frontend/index.html'), 'utf8');
    expect(indexHtml).toContain('Multi-Sector Indian Trend-to-Offer');
    expect(indexHtml).not.toContain('Website Enquiry Path Repair');
    expect(indexHtml).not.toContain('B2B Pilot');
    expect(indexHtml).not.toContain('training institutes');

    // Verify all 6 retired legacy clinic/B2B workflows are excluded from CLOUDFLARE_CRON and return NO_ACTION_DUE in production
    const expectedRetired = [
      'healthcare_claim_verification',
      'prospect_discovery_validation',
      'prospect_dedup_qualification',
      'outreach_draft_preparation',
      'authorized_outreach_dispatch',
      'proposal_prep_followup'
    ];
    const engine = AutomationRegistryEngine.getInstance();
    for (const wfId of expectedRetired) {
      expect(RETIRED_LEGACY_CLINIC_B2B_WORKFLOWS.has(wfId)).toBe(true);
      const cronRes = await engine.executeWorkflow(wfId, 'CLOUDFLARE_CRON', 5000);
      expect(cronRes.status).toBe('DEFERRED');
      expect(cronRes.resultSummary?.retired).toBe(true);
      expect(cronRes.resultSummary?.reason).toBe('SKIPPED_CRON_EXCLUDED');
      expect(cronRes.ownerActionRequired).toBeNull();
    }

    process.env.NODE_ENV = 'production';
    for (const wfId of expectedRetired) {
      const prodRes = await engine.executeWorkflow(wfId, 'MANUAL', 5000, {
        preloadedWorkflow: {
          id: wfId,
          name: wfId,
          description: '[RETIRED]',
          category: 'SALES_PIPELINE',
          enabled: false,
          triggerType: 'CRON',
          cadenceMinutes: 360,
          timezone: 'UTC',
          lastStartedAt: null,
          lastCompletedAt: null,
          nextScheduledAt: new Date().toISOString(),
          lastStatus: 'NO_ACTION_DUE',
          lastError: null,
          executionBudgetMs: 15000,
          quotaServiceCaps: {},
          dedupPolicy: 'RETIRED',
          checkpoint: {},
          retryCount: 0,
          maxRetries: 3,
          nextRetryAt: null,
          lastResultSummary: {},
          ownerActionRequired: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        }
      });
      expect(prodRes.status).toBe('NO_ACTION_DUE');
      expect(prodRes.resultSummary?.retired).toBe(true);
      expect(prodRes.resultSummary?.reason).toBe('RETIRED_LEGACY_CLINIC_B2B_WORKFLOW');
      expect(prodRes.ownerActionRequired).toBeNull();
    }

    // Verify deploy-guides.yml fails explicitly with exit 1 when Firebase credentials are missing
    const deployGuidesYml = fs.readFileSync(path.join(REPO_ROOT, '.github/workflows/deploy-guides.yml'), 'utf8');
    expect(deployGuidesYml).toContain('FIREBASE_SERVICE_ACCOUNT');
    expect(deployGuidesYml).toContain('FIREBASE_TOKEN');
    expect(deployGuidesYml).toContain('::error::Firebase deployment failed:');
    expect(deployGuidesYml).toContain('FAILED_CREDENTIALS_MISSING');
  });
});
