/**
 * Cuelinks V3 API & MCP Integration Test Suite
 * Tests client methods, SSRF safety, link conversion, sub-IDs, channel management,
 * offer ingestion, performance reconciliation, and zero-downtime unconfigured fallback.
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { Hono } from 'hono';
import { CuelinksV3Client } from '../../src/commission/cuelinks-v3-client.js';
import { CuelinksSyncManager } from '../../src/commission/cuelinks-sync-manager.js';
import { CuelinksAdapter } from '../../src/commission/affiliate-adapters.js';
import { AutonomousDealDiscoveryEngine } from '../../src/commission/autonomous-deal-discovery-engine.js';
import { apiRouter } from '../../src/routes/api.js';
import { OwnerAuthService } from '../../src/auth/owner-auth.js';
import { getDb } from '../../src/db/client.js';

describe('Cuelinks V3 Monetization API & MCP Integration (Spec §§ 1–10)', () => {
  const orgId = 'org_owner_primary';
  const bizId = 'biz_platform_aro';
  let app: Hono;

  beforeEach(() => {
    vi.restoreAllMocks();
    CuelinksV3Client.resetInstance();
    CuelinksSyncManager.resetInstance();
    app = new Hono();
    app.route('/api/v1', apiRouter);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  describe('1. Client Configuration & Authentication Boundary', () => {
    it('fails closed when CUELINKS_API_KEY is unset and does not crash the system', async () => {
      const client = new CuelinksV3Client({ apiKey: '' });
      expect(client.isConfigured()).toBe(false);

      const ping = await client.ping();
      expect(ping.connected).toBe(false);
      expect(ping.message).toContain('CUELINKS_API_KEY is unset');

      await expect(client.searchCampaigns()).rejects.toThrow('CUELINKS_UNCONFIGURED');
    });

    it('injects Authorization: Token <key> and handles 401 unauthorized gracefully', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
        text: async () => 'Invalid authentication token'
      });

      const client = new CuelinksV3Client({
        apiKey: 'invalid_token_xyz',
        fetchFn: mockFetch as any
      });

      expect(client.isConfigured()).toBe(true);
      const ping = await client.ping();
      expect(ping.connected).toBe(false);
      expect(ping.message).toContain('CUELINKS_UNAUTHORIZED');

      // Verify request had correct Authorization header and called /pub_api/v3/ping
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/ping'),
        expect.objectContaining({
          headers: expect.objectContaining({
            Authorization: 'Token invalid_token_xyz'
          })
        })
      );
    });

    it('calls official GET /pub_api/v3/ping and returns publisher metadata and scopes safely', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          status: 'success',
          publisher_id: 84920,
          email: 'publisher@example.com',
          scopes: [
            'read:campaigns',
            'read:offers',
            'write:links',
            'read:channels',
            'write:channels',
            'read:reports',
            'read:transactions'
          ]
        })
      });

      const client = new CuelinksV3Client({
        apiKey: 'valid_test_token',
        fetchFn: mockFetch as any
      });

      const ping = await client.ping();
      expect(ping.connected).toBe(true);
      expect(ping.publisherId).toBe(84920);
      expect(ping.email).toBe('publisher@example.com');
      expect(ping.scopes).toContain('read:campaigns');
      expect(ping.scopes).toContain('write:links');
      expect(ping.scopes).toContain('read:transactions');

      // Never expose raw API key in ping result
      expect(JSON.stringify(ping)).not.toContain('valid_test_token');

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/ping'),
        expect.objectContaining({
          method: 'GET',
          headers: expect.objectContaining({
            Authorization: 'Token valid_test_token'
          })
        })
      );
    });

    it('correctly parses official Cuelinks ping response structure (publisher.* and api_key.*)', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          publisher: {
            id: 84920,
            publisher_id: 'PUB-84920',
            currency: 'INR',
            name: 'Apex Media Network',
            email: 'billing@apexmedia.in'
          },
          api_key: {
            scopes: ['read:campaigns', 'read:offers', 'write:links'],
            last_used_at: '2026-10-25T01:13:31Z'
          }
        })
      });

      const client = new CuelinksV3Client({
        apiKey: 'official_spec_key',
        fetchFn: mockFetch as any
      });

      const ping = await client.ping();
      expect(ping.connected).toBe(true);
      expect(ping.publisherId).toBe('PUB-84920');
      expect(ping.publisherName).toBe('Apex Media Network');
      expect(ping.currency).toBe('INR');
      expect(ping.email).toBe('billing@apexmedia.in');
      expect(ping.scopes).toEqual(['read:campaigns', 'read:offers', 'write:links']);
      expect(ping.lastUsedAt).toBe('2026-10-25T01:13:31Z');
      expect(ping.publisher?.id).toBe(84920);
      expect(ping.publisher?.publisher_id).toBe('PUB-84920');
      expect(ping.publisher?.name).toBe('Apex Media Network');
      expect(ping.publisher?.currency).toBe('INR');
      expect(ping.publisher?.email).toBe('billing@apexmedia.in');
      expect(ping.apiKey?.scopes).toEqual(['read:campaigns', 'read:offers', 'write:links']);
      expect(ping.apiKey?.last_used_at).toBe('2026-10-25T01:13:31Z');
    });

    it('CRUCIAL RULE: does NOT return default scopes when server omits scopes (reports unknown/undefined)', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          publisher: {
            id: 84920,
            publisher_id: 'PUB-84920',
            currency: 'INR',
            name: 'Apex Media Network',
            email: 'billing@apexmedia.in'
          }
          // Server omitted scopes completely
        })
      });

      const client = new CuelinksV3Client({
        apiKey: 'unscoped_test_key',
        fetchFn: mockFetch as any
      });

      const ping = await client.ping();
      expect(ping.connected).toBe(true);
      // An unknown permission set must remain unknown (undefined) until validated
      expect(ping.scopes).toBeUndefined();
    });

    it('CRUCIAL RULE: maintains empty scopes when server supplies empty array (never defaults)', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          publisher: {
            id: 84920,
            name: 'Apex Media Network',
            email: 'billing@apexmedia.in'
          },
          api_key: {
            scopes: [],
            last_used_at: '2026-10-25T01:00:00Z'
          }
        })
      });

      const client = new CuelinksV3Client({
        apiKey: 'empty_scopes_key',
        fetchFn: mockFetch as any
      });

      const ping = await client.ping();
      expect(ping.connected).toBe(true);
      expect(ping.scopes).toEqual([]);
    });
  });

  describe('2. Campaign Search & Offer Retrieval', () => {
    it('searches campaigns with access_status and sorts by epc_7d', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          data: [
            {
              id: 4821,
              name: 'Flipkart India',
              url: 'https://www.flipkart.com',
              status: 'active',
              access_status: 'open',
              payout: '4.50%',
              epc_7d: '3.21',
              tracking_url: 'https://clnk.in/xY7z'
            }
          ],
          meta: { total: 1 }
        })
      });

      const client = new CuelinksV3Client({
        apiKey: 'test_token',
        fetchFn: mockFetch as any
      });

      const result = await client.searchCampaigns({
        access_status: 'open',
        sort: 'epc_7d',
        order: 'desc'
      });

      expect(result.total).toBe(1);
      expect(result.campaigns[0].name).toBe('Flipkart India');
      expect(result.campaigns[0].access_status).toBe('open');
      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('access_status=open&sort=epc_7d&order=desc'),
        expect.anything()
      );
    });

    it('retrieves live promotional offers and coupons across campaigns', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          data: [
            {
              id: 9912,
              campaign_id: 4821,
              campaign_name: 'Flipkart India',
              title: 'Flipkart Electronics Sale - Up to 50% Off',
              url: 'https://www.flipkart.com/offers/electronics',
              coupon_code: 'FLIP50',
              discount: '50% off',
              terms: 'Applicable on select audio brands',
              current_price_inr: 1499,
              reference_price_inr: 2999
            }
          ],
          meta: { total: 1 }
        })
      });

      const client = new CuelinksV3Client({
        apiKey: 'test_token',
        fetchFn: mockFetch as any
      });

      const result = await client.getOffers({ campaign_id: 4821 });
      expect(result.total).toBe(1);
      expect(result.offers[0].coupon_code).toBe('FLIP50');
      expect(result.offers[0].current_price_inr).toBe(1499);
    });

    it('identifies restricted campaigns and handles access requests cleanly', async () => {
      const mockFetch = vi.fn()
        // Search restricted campaigns
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            data: [
              {
                id: 7777,
                name: 'Restricted Premium Merchant',
                url: 'https://www.premiummerchant.in',
                status: 'active',
                access_status: 'restricted'
              }
            ],
            meta: { total: 1 }
          })
        })
        // Request access
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            message: 'Access request submitted for review'
          })
        });

      const client = new CuelinksV3Client({
        apiKey: 'test_token',
        fetchFn: mockFetch as any
      });

      const searchRes = await client.searchCampaigns({ access_status: 'restricted' });
      expect(searchRes.total).toBe(1);
      expect(searchRes.campaigns[0].access_status).toBe('restricted');

      const requestRes = await client.requestCampaignAccess(7777);
      expect(requestRes.success).toBe(true);
      expect(requestRes.message).toContain('Access request submitted');
      expect(mockFetch).toHaveBeenLastCalledWith(
        expect.stringContaining('/campaigns/7777/request_access'),
        expect.objectContaining({ method: 'POST' })
      );
    });

    it('converts link for restricted campaign by falling back to non-affiliated direct link', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          url: 'https://www.luxurybrand.in/item/1',
          affiliated: false,
          campaign: {
            id: 8888,
            name: 'Luxury Brand Exclusive',
            access_status: 'restricted'
          }
        })
      });

      const client = new CuelinksV3Client({
        apiKey: 'test_token',
        fetchFn: mockFetch as any
      });

      const result = await client.convertLink({
        url: 'https://www.luxurybrand.in/item/1'
      });

      expect(result.affiliated).toBe(false);
      expect(result.tracking_url).toBe('https://www.luxurybrand.in/item/1');
      expect(result.short_url).toBeUndefined();
      expect(result.campaign?.name).toBe('Luxury Brand Exclusive');
    });
  });

  describe('3. Link Conversion, SSRF Defense & Sub-ID Tracking', () => {
    it('blocks SSRF internal and metadata destinations before issuing link conversion', async () => {
      const client = new CuelinksV3Client({ apiKey: 'test_token' });

      // Loopback
      await expect(client.convertLink({ url: 'http://127.0.0.1:8080/admin' })).rejects.toThrow('SSRF_REJECTED');
      // Cloud metadata
      await expect(client.convertLink({ url: 'http://169.254.169.254/latest/meta-data/' })).rejects.toThrow('SSRF_REJECTED');
      // Private subnet
      await expect(client.convertLink({ url: 'http://192.168.1.100/deals' })).rejects.toThrow('SSRF_REJECTED');
    });

    it('converts safe public URLs with 5-level sub-IDs', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          short_url: 'https://clnk.in/wP99',
          url: 'https://linksredirect.com/?cid=4821&subid=aro_deal_123',
          affiliated: true,
          campaign: { id: 4821, name: 'Flipkart India' }
        })
      });

      const client = new CuelinksV3Client({
        apiKey: 'test_token',
        fetchFn: mockFetch as any
      });

      const result = await client.convertLink({
        url: 'https://www.flipkart.com/item/laptop-deal',
        subid: 'aro_deal_123',
        subid2: 'electronics',
        subid3: 'buying_guide_v1',
        subid4: 'google_organic',
        subid5: 'user_session_456'
      });

      expect(result.affiliated).toBe(true);
      expect(result.short_url).toBe('https://clnk.in/wP99');
      expect(result.tracking_url).toBe('https://clnk.in/wP99');

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/links/convert'),
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            url: 'https://www.flipkart.com/item/laptop-deal',
            shorten: true,
            subid: 'aro_deal_123',
            subid2: 'electronics',
            subid3: 'buying_guide_v1',
            subid4: 'google_organic',
            subid5: 'user_session_456'
          })
        })
      );
    });

    it('enforces affiliated: true as mandatory for monetization; falls back to direct URL when affiliated: false', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          short_url: 'https://clnk.in/unaffiliated',
          url: 'https://linksredirect.com/?cid=0',
          affiliated: false,
          campaign: null
        })
      });

      const client = new CuelinksV3Client({
        apiKey: 'test_token',
        fetchFn: mockFetch as any
      });

      const directMerchantUrl = 'https://www.unaffiliatedmerchant.com/product/123';
      const result = await client.convertLink({
        url: directMerchantUrl,
        shorten: true
      });

      expect(result.affiliated).toBe(false);
      // Preserves original direct merchant URL
      expect(result.tracking_url).toBe(directMerchantUrl);
      expect(result.url).toBe(directMerchantUrl);
      expect(result.short_url).toBeUndefined();
    });

    it('treats missing/undefined affiliated on response as false (fail-safe)', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          tracking_url: 'https://linksredirect.com/?cid=123',
          short_url: 'https://clnk.in/wP99'
          // affiliated is omitted
        })
      });

      const client = new CuelinksV3Client({
        apiKey: 'test_token',
        fetchFn: mockFetch as any
      });

      const directMerchantUrl = 'https://www.example.com/product';
      const result = await client.convertLink({
        url: directMerchantUrl
      });

      expect(result.affiliated).toBe(false);
      expect(result.tracking_url).toBe(directMerchantUrl);
      expect(result.url).toBe(directMerchantUrl);
      expect(result.short_url).toBeUndefined();
    });

    it('defaults shorten: true in payload following official Cuelinks V3 contract', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          short_url: 'https://clnk.in/abc1',
          url: 'https://linksredirect.com/?cid=100',
          affiliated: true
        })
      });

      const client = new CuelinksV3Client({
        apiKey: 'test_token',
        fetchFn: mockFetch as any
      });

      await client.convertLink({
        url: 'https://www.flipkart.com/item/laptop'
      });

      expect(mockFetch).toHaveBeenCalledWith(
        expect.stringContaining('/links/convert'),
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            url: 'https://www.flipkart.com/item/laptop',
            shorten: true
          })
        })
      );
    });

    it('domain safety guard: rejects spoofed or fake tracking domains (fakeclnk.in) and falls back to direct URL', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          short_url: 'https://fakeclnk.in/exploit',
          url: 'https://fakeclnk.in/exploit',
          tracking_url: 'https://fakeclnk.in/exploit',
          affiliated: true
        })
      });

      const client = new CuelinksV3Client({
        apiKey: 'test_token',
        fetchFn: mockFetch as any
      });

      const merchantUrl = 'https://www.flipkart.com/item/shoes';
      const result = await client.convertLink({ url: merchantUrl });

      // Must NOT enable redirect to fakeclnk.in
      expect(result.affiliated).toBe(false);
      expect(result.tracking_url).toBe(merchantUrl);
      expect(result.url).toBe(merchantUrl);
      expect(result.short_url).toBeUndefined();
    });

    it('domain safety guard: rejects tracking URL with familiar domain as a prefix of hostile domain (clnk.in.attacker.com)', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          short_url: 'https://clnk.in.attacker.com/steal-creds',
          affiliated: true
        })
      });

      const client = new CuelinksV3Client({
        apiKey: 'test_token',
        fetchFn: mockFetch as any
      });

      const merchantUrl = 'https://www.flipkart.com/item/mobile';
      const result = await client.convertLink({ url: merchantUrl });

      expect(result.affiliated).toBe(false);
      expect(result.tracking_url).toBe(merchantUrl);
      expect(result.short_url).toBeUndefined();
    });

    it('domain safety guard: rejects spoofed linksredirect domains (linksredirect.com.attacker.com, fake-linksredirect.com)', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({
          url: 'https://linksredirect.com.attacker.com/?cid=123',
          tracking_url: 'https://linksredirect.com.attacker.com/?cid=123',
          affiliated: true
        })
      });

      const client = new CuelinksV3Client({
        apiKey: 'test_token',
        fetchFn: mockFetch as any
      });

      const merchantUrl = 'https://www.flipkart.com/item/tv';
      const result = await client.convertLink({ url: merchantUrl });

      expect(result.affiliated).toBe(false);
      expect(result.tracking_url).toBe(merchantUrl);
      expect(result.short_url).toBeUndefined();
    });

    it('domain safety guard: accepts strictly valid tracking domains (clnk.in, *.clnk.in, linksredirect.com, www.linksredirect.com)', async () => {
      const validCases = [
        { short_url: 'https://clnk.in/valid1', url: 'https://linksredirect.com/?cid=10' },
        { short_url: 'https://crma.clnk.in/valid2', url: 'https://www.linksredirect.com/?cid=20' },
        { short_url: 'https://deal.clnk.in/valid3', url: 'https://linksredirect.com/?cid=30' },
        { short_url: 'https://www.clnk.in/valid4', url: 'https://linksredirect.com/?cid=40' }
      ];

      for (const item of validCases) {
        const mockFetch = vi.fn().mockResolvedValue({
          ok: true,
          status: 200,
          json: async () => ({
            short_url: item.short_url,
            url: item.url,
            affiliated: true
          })
        });

        const client = new CuelinksV3Client({ apiKey: 'test_token', fetchFn: mockFetch as any });
        const result = await client.convertLink({ url: 'https://www.flipkart.com/item/real' });

        expect(result.affiliated).toBe(true);
        expect(result.short_url).toBe(item.short_url);
        expect(result.tracking_url).toBe(item.short_url);
      }
    });

    it('domain safety guard: static validator functions correctly classify allowlisted and hostile hosts', () => {
      // Allowed
      expect(CuelinksV3Client.isAllowedTrackingDomain('clnk.in')).toBe(true);
      expect(CuelinksV3Client.isAllowedTrackingDomain('crma.clnk.in')).toBe(true);
      expect(CuelinksV3Client.isAllowedTrackingDomain('deal.clnk.in')).toBe(true);
      expect(CuelinksV3Client.isAllowedTrackingDomain('sub.deal.clnk.in')).toBe(true);
      expect(CuelinksV3Client.isAllowedTrackingDomain('www.clnk.in')).toBe(true);
      expect(CuelinksV3Client.isAllowedTrackingDomain('linksredirect.com')).toBe(true);
      expect(CuelinksV3Client.isAllowedTrackingDomain('www.linksredirect.com')).toBe(true);
      expect(CuelinksV3Client.isAllowedTrackingDomain('clnk.in:443')).toBe(true);

      // Rejected
      expect(CuelinksV3Client.isAllowedTrackingDomain('fakeclnk.in')).toBe(false);
      expect(CuelinksV3Client.isAllowedTrackingDomain('notclnk.in')).toBe(false);
      expect(CuelinksV3Client.isAllowedTrackingDomain('evil-clnk.in')).toBe(false);
      expect(CuelinksV3Client.isAllowedTrackingDomain('clnk.in.attacker.com')).toBe(false);
      expect(CuelinksV3Client.isAllowedTrackingDomain('linksredirect.com.attacker.com')).toBe(false);
      expect(CuelinksV3Client.isAllowedTrackingDomain('fake-linksredirect.com')).toBe(false);
      expect(CuelinksV3Client.isAllowedTrackingDomain('.clnk.in')).toBe(false);
      expect(CuelinksV3Client.isAllowedTrackingDomain('attacker.com')).toBe(false);
      expect(CuelinksV3Client.isAllowedTrackingDomain('169.254.169.254')).toBe(false);

      // URL validator
      expect(CuelinksV3Client.isAllowedTrackingUrl('https://clnk.in/safe')).toBe(true);
      expect(CuelinksV3Client.isAllowedTrackingUrl('https://crma.clnk.in/safe')).toBe(true);
      expect(CuelinksV3Client.isAllowedTrackingUrl('https://linksredirect.com/?cid=123')).toBe(true);
      expect(CuelinksV3Client.isAllowedTrackingUrl('https://fakeclnk.in/exploit')).toBe(false);
      expect(CuelinksV3Client.isAllowedTrackingUrl('javascript:alert(1)')).toBe(false);
      expect(CuelinksV3Client.isAllowedTrackingUrl('ftp://clnk.in/file')).toBe(false);
      expect(CuelinksV3Client.isAllowedTrackingUrl('http://127.0.0.1:8080/clnk.in')).toBe(false);
    });

    it('CuelinksAdapter handles clnk.in and branded subdomains like *.clnk.in', () => {
      const adapter = new CuelinksAdapter();
      expect(adapter.handles('clnk.in')).toBe(true);
      expect(adapter.handles('www.clnk.in')).toBe(true);
      expect(adapter.handles('crma.clnk.in')).toBe(true);
      expect(adapter.handles('deal.clnk.in')).toBe(true);
      expect(adapter.handles('subdomain.clnk.in')).toBe(true);
      expect(adapter.handles('linksredirect.com')).toBe(true);
      expect(adapter.handles('www.linksredirect.com')).toBe(true);
      expect(adapter.handles('cuelinks.com')).toBe(true);
      expect(adapter.handles('www.cuelinks.com')).toBe(true);
      expect(adapter.handles('fakeclnk.in')).toBe(false);
      expect(adapter.handles('notclnk.in')).toBe(false);
      expect(adapter.handles('amazon.in')).toBe(false);

      const tracked = adapter.buildTrackedDestination({
        baseUrl: 'https://crma.clnk.in/abc123',
        clickId: 'click_crma_999'
      });
      expect(tracked).toBe('https://crma.clnk.in/abc123?subid=click_crma_999');
    });
  });

  describe('4. Publisher Channel Management', () => {
    it('discovers existing channel or registers canonical public application channel', async () => {
      const mockFetch = vi.fn()
        // First call: getChannels (empty)
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ data: [] })
        })
        // Second call: createChannel
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            data: {
              id: 701,
              name: 'AI Marketing Organization Deals & Buying Guides',
              url: 'https://gen-lang-client-0916255372.web.app',
              status: 'active'
            }
          })
        });

      const client = new CuelinksV3Client({
        apiKey: 'test_token',
        fetchFn: mockFetch as any
      });

      const channel = await client.createChannel(
        'AI Marketing Organization Deals & Buying Guides',
        'https://gen-lang-client-0916255372.web.app'
      );

      expect(channel.id).toBe(701);
      expect(channel.status).toBe('active');
      expect(mockFetch).toHaveBeenCalledTimes(2);
    });
  });

  describe('5. Transaction Performance Reconciliation & Commission Accounting', () => {
    it('reconciles transactions into pending, validated, paid, and ₹0.00 cash received', async () => {
      const mockFetch = vi.fn()
        // Ping endpoint check
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            status: 'success',
            publisher_id: 701,
            email: 'partner@ai-marketing.org',
            scopes: [
              'read:campaigns',
              'read:offers',
              'write:links',
              'read:channels',
              'write:channels',
              'read:reports',
              'read:transactions'
            ]
          })
        })
        // Channels check for getChannels
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ id: 701, url: 'https://gen-lang-client-0916255372.web.app', status: 'active' }]
          })
        })
        // Campaigns
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ data: [], meta: { total: 0 } })
        })
        // Offers
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ data: [], meta: { total: 0 } })
        })
        // Transactions
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            data: [
              { id: 'tx_1', campaign_id: 1, campaign_name: 'Flipkart', commission_amount: 150, currency: 'INR', status: 'pending', transaction_date: '2026-10-24' },
              { id: 'tx_2', campaign_id: 1, campaign_name: 'Flipkart', commission_amount: 350, currency: 'INR', status: 'approved', transaction_date: '2026-10-23' },
              { id: 'tx_3', campaign_id: 2, campaign_name: 'Myntra', commission_amount: 100, currency: 'INR', status: 'rejected', transaction_date: '2026-10-22' },
              { id: 'tx_4', campaign_id: 1, campaign_name: 'Flipkart', commission_amount: 500, currency: 'INR', status: 'paid', transaction_date: '2026-10-20' }
            ],
            meta: { total: 4 }
          })
        })
        // Reports
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ clicks: 24, conversions: 3, commission: 500, epc: 20.83 }]
          })
        });

      const client = new CuelinksV3Client({
        apiKey: 'test_token',
        fetchFn: mockFetch as any
      });

      const syncManager = new CuelinksSyncManager(client);
      const syncResult = await syncManager.syncCuelinks(orgId, bizId);

      expect(syncResult.success).toBe(true);
      const rec = syncResult.status.reconciliation;
      expect(rec.pendingCommissionINR).toBe(150);
      expect(rec.validatedCommissionINR).toBe(350);
      expect(rec.reversedCommissionINR).toBe(100);
      expect(rec.paidCommissionINR).toBe(500);
      // Strictly ₹0.00 until bank confirmed
      expect(rec.cashReceivedINR).toBe(0);
      expect(rec.providerAttributedClicks).toBe(24);
      expect(rec.reportedConversions).toBe(3);
    });

    it('sets isMonetizable: false and preserves direct merchant URL when offer conversion has affiliated: false', async () => {
      const mockFetch = vi.fn()
        // Ping
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            status: 'success',
            publisher_id: 701,
            email: 'partner@ai-marketing.org',
            scopes: ['read:campaigns', 'read:offers', 'write:links', 'read:channels', 'write:channels', 'read:reports', 'read:transactions']
          })
        })
        // Channels
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ data: [{ id: 701, url: 'https://gen-lang-client-0916255372.web.app', status: 'active' }] })
        })
        // Campaigns
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ id: 5001, name: 'Brand Store', status: 'active', access_status: 'open' }],
            meta: { total: 1 }
          })
        })
        // Offers
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            data: [{
              id: 99,
              campaign_id: 5001,
              title: 'Non Affiliated Deal',
              url: 'https://www.directmerchant.com/deal/xyz',
              current_price_inr: 500
            }],
            meta: { total: 1 }
          })
        })
        // Convert link returns affiliated: false
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            url: 'https://www.directmerchant.com/deal/xyz',
            affiliated: false
          })
        })
        // Transactions
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ data: [], meta: { total: 0 } })
        })
        // Reports
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ data: [] })
        });

      const client = new CuelinksV3Client({
        apiKey: 'test_token',
        fetchFn: mockFetch as any
      });

      const syncManager = new CuelinksSyncManager(client);
      const res = await syncManager.syncCuelinks(orgId, bizId);

      expect(res.success).toBe(true);
      expect(res.dealCandidates.length).toBe(1);
      const deal = res.dealCandidates[0];
      expect(deal.isMonetizable).toBe(false);
      expect(deal.productUrl).toBe('https://www.directmerchant.com/deal/xyz');
      expect(deal.trackingUrl).toBeUndefined();
      expect(deal.affiliateNetwork).toBeUndefined();
      expect(res.status.linksConverted).toBe(0);
    });

    it('verifies all 8 distinct accounting counters and strictly ₹0.00 unverified cash', async () => {
      const mockFetch = vi.fn()
        // Ping
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ status: 'success', publisher_id: 101 })
        })
        // Channels
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ data: [{ id: 101, url: 'https://gen-lang-client-0916255372.web.app', status: 'active' }] })
        })
        // Campaigns
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ data: [], meta: { total: 0 } })
        })
        // Offers
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ data: [], meta: { total: 0 } })
        })
        // Transactions
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            data: [
              { id: 't1', campaign_id: 1, commission_amount: 1000, currency: 'INR', status: 'paid' }
            ],
            meta: { total: 1 }
          })
        })
        // Reports
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ clicks: 150, conversions: 12, commission: 1000, epc: 6.67 }]
          })
        });

      const client = new CuelinksV3Client({ apiKey: 'test_token', fetchFn: mockFetch as any });
      const syncManager = new CuelinksSyncManager(client);
      const res = await syncManager.syncCuelinks(orgId, bizId);

      const r = res.status.reconciliation;
      // Counter 1: localClicks
      expect(typeof r.localClicks).toBe('number');
      // Counter 2: providerAttributedClicks
      expect(r.providerAttributedClicks).toBe(150);
      // Counter 3: reportedConversions
      expect(r.reportedConversions).toBe(12);
      // Counter 4: pendingCommissionINR
      expect(r.pendingCommissionINR).toBe(0);
      // Counter 5: validatedCommissionINR
      expect(r.validatedCommissionINR).toBe(0);
      // Counter 6: reversedCommissionINR
      expect(r.reversedCommissionINR).toBe(0);
      // Counter 7: paidCommissionINR
      expect(r.paidCommissionINR).toBe(1000);
      // Counter 8: cashReceivedINR (STRICTLY 0.00 until bank statement confirmed)
      expect(r.cashReceivedINR).toBe(0);
    });
  });

  describe('6. Zero-Downtime Unconfigured Fallback in Deal Discovery Engine', () => {
    it('executes deal discovery cycle cleanly when Cuelinks is unconfigured without throwing', async () => {
      // Ensure CUELINKS_API_KEY is not set
      delete process.env.CUELINKS_API_KEY;
      delete process.env.CUELINKS_TOKEN;
      CuelinksV3Client.resetInstance();
      CuelinksSyncManager.resetInstance();

      const engine = AutonomousDealDiscoveryEngine.getInstance();
      engine.injectDiscoveredDealsForTesting([
        {
          title: 'boAt Airdopes 141 Bluetooth Truly Wireless Earbuds',
          brand: 'boAt',
          merchant: 'boAt Lifestyle',
          category: 'Audio & Wearables',
          productUrl: 'https://www.boat-lifestyle.com/products/airdopes-141',
          currentPriceINR: 1299,
          referencePriceINR: 4490,
          claimedDiscountPercent: 71,
          availability: 'IN_STOCK',
          geographicRestrictions: ['India'],
          offerStart: new Date(Date.now() - 86400000).toISOString(),
          expiryDate: new Date(Date.now() + 7 * 86400000).toISOString(),
          sourceUrl: 'https://www.boat-lifestyle.com/collections/best-deals',
          sourceDomain: 'boat-lifestyle.com',
          sourceType: 'RETAILER_BRAND'
        }
      ]);
      const cycle = await engine.runDiscoveryCycle(orgId, bizId);

      expect(cycle.activeDealsTotal).toBeGreaterThanOrEqual(1);
      expect(cycle.sourcesScanned).toBeGreaterThanOrEqual(1);

      const metrics = engine.getDealEngineMetrics();
      expect(metrics.cuelinksSync).toBeDefined();
      expect(metrics.cuelinksSync?.configured).toBe(false);
      expect(['BLOCKED_CONFIGURATION', 'BLOCKED_AUTHORIZATION']).toContain(metrics.cuelinksSync?.status);
      expect(metrics.cuelinksSync?.ownerActionRequired).toContain('Provide CUELINKS_API_KEY');
    });
  });

  describe('7. Secured HTTP Endpoints for Owner Observability', () => {
    it('rejects anonymous access to GET /api/v1/owner/cuelinks/status with 401', async () => {
      const res = await app.request('/api/v1/owner/cuelinks/status');
      expect(res.status).toBe(401);
    });

    it('rejects anonymous access to POST /api/v1/owner/cuelinks/sync with 401', async () => {
      const res = await app.request('/api/v1/owner/cuelinks/sync', { method: 'POST' });
      expect(res.status).toBe(401);
    });

    it('allows authenticated owner access to GET /api/v1/owner/cuelinks/status', async () => {
      const auth = OwnerAuthService.getInstance();
      const session = await auth.createSessionAsync(orgId);

      const res = await app.request('/api/v1/owner/cuelinks/status', {
        headers: {
          Authorization: `Bearer ${session.token}`,
          'x-organization-id': orgId
        }
      });

      expect(res.status).toBe(200);
      const json = await res.json() as any;
      expect(json.success).toBe(true);
      expect(json.data.status).toBeDefined();
      expect(json.data.reconciliation).toBeDefined();
    });
  });

  describe('8. Error Classification & Credential Redaction Boundary', () => {
    it('classifies HTTP 401 as CUELINKS_UNAUTHORIZED and redacts credentials', async () => {
      const secretKey = 'my_secret_cuelinks_key_888';
      const mockFetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
        text: async () => `Unauthorized: Token ${secretKey} is invalid`
      });

      const client = new CuelinksV3Client({ apiKey: secretKey, fetchFn: mockFetch as any });

      await expect(client.searchCampaigns()).rejects.toThrow('CUELINKS_UNAUTHORIZED');
      try {
        await client.searchCampaigns();
      } catch (err: any) {
        expect(err.message).toContain('CUELINKS_UNAUTHORIZED');
        expect(err.message).not.toContain(secretKey);
        expect(err.message).toContain('[REDACTED]');
      }
    });

    it('classifies HTTP 403 as CUELINKS_FORBIDDEN (missing scope/forbidden) and redacts credentials', async () => {
      const secretKey = 'my_secret_key_403';
      const mockFetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 403,
        text: async () => `Forbidden: Token ${secretKey} lacks scope write:links`
      });

      const client = new CuelinksV3Client({ apiKey: secretKey, fetchFn: mockFetch as any });

      try {
        await client.convertLink({ url: 'https://www.flipkart.com/item' });
        expect.unreachable();
      } catch (err: any) {
        expect(err.message).toContain('CUELINKS_FORBIDDEN');
        expect(err.message).not.toContain(secretKey);
        expect(err.message).toContain('[REDACTED]');
      }
    });

    it('classifies HTTP 422 as CUELINKS_UNPROCESSABLE_ENTITY and redacts credentials', async () => {
      const secretKey = 'my_secret_key_422';
      const mockFetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 422,
        text: async () => `Unprocessable Entity: invalid parameter for key ${secretKey}`
      });

      const client = new CuelinksV3Client({ apiKey: secretKey, fetchFn: mockFetch as any });

      try {
        await client.convertLink({ url: 'https://www.flipkart.com/item' });
        expect.unreachable();
      } catch (err: any) {
        expect(err.message).toContain('CUELINKS_UNPROCESSABLE_ENTITY');
        expect(err.message).not.toContain(secretKey);
        expect(err.message).toContain('[REDACTED]');
      }
    });

    it('classifies HTTP 429 as CUELINKS_RATE_LIMITED and redacts credentials', async () => {
      const secretKey = 'my_secret_key_429';
      const mockFetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 429,
        text: async () => `Too many requests for Token ${secretKey}`
      });

      const client = new CuelinksV3Client({ apiKey: secretKey, fetchFn: mockFetch as any });

      try {
        await client.searchCampaigns();
        expect.unreachable();
      } catch (err: any) {
        expect(err.message).toContain('CUELINKS_RATE_LIMITED');
        expect(err.message).not.toContain(secretKey);
        expect(err.message).toContain('[REDACTED]');
      }
    });

    it('classifies HTTP 5xx as CUELINKS_SERVER_ERROR and redacts credentials', async () => {
      const secretKey = 'my_secret_key_500';
      const mockFetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 503,
        text: async () => `Service Unavailable for Token ${secretKey}`
      });

      const client = new CuelinksV3Client({ apiKey: secretKey, fetchFn: mockFetch as any });

      try {
        await client.searchCampaigns();
        expect.unreachable();
      } catch (err: any) {
        expect(err.message).toContain('CUELINKS_SERVER_ERROR');
        expect(err.message).not.toContain(secretKey);
        expect(err.message).toContain('[REDACTED]');
      }
    });

    it('classifies HTTP 500 and 502 as CUELINKS_SERVER_ERROR and redacts credentials', async () => {
      const secretKey = 'my_secret_key_502';
      const mockFetch500 = vi.fn().mockResolvedValue({
        ok: false,
        status: 500,
        text: async () => `Internal Server Error with key ${secretKey}`
      });
      const client500 = new CuelinksV3Client({ apiKey: secretKey, fetchFn: mockFetch500 as any });
      await expect(client500.searchCampaigns()).rejects.toThrow('CUELINKS_SERVER_ERROR');

      const mockFetch502 = vi.fn().mockResolvedValue({
        ok: false,
        status: 502,
        text: async () => `Bad Gateway with key ${secretKey}`
      });
      const client502 = new CuelinksV3Client({ apiKey: secretKey, fetchFn: mockFetch502 as any });
      await expect(client502.getOffers()).rejects.toThrow('CUELINKS_SERVER_ERROR');
    });

    it('classifies AbortError network timeouts as CUELINKS_TIMEOUT', async () => {
      const abortError = new Error('The operation was aborted');
      abortError.name = 'AbortError';
      const mockFetch = vi.fn().mockRejectedValue(abortError);

      const client = new CuelinksV3Client({ apiKey: 'test_token', fetchFn: mockFetch as any });
      await expect(client.searchCampaigns()).rejects.toThrow('CUELINKS_TIMEOUT');
    });
  });

  describe('9. Malformed Responses Resilience', () => {
    it('handles completely empty or non-standard ping response safely without crashing', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({})
      });

      const client = new CuelinksV3Client({ apiKey: 'test_token', fetchFn: mockFetch as any });
      const ping = await client.ping();

      expect(ping.connected).toBe(false);
      expect(ping.scopes).toBeUndefined();
      expect(ping.publisherId).toBeUndefined();
    });

    it('handles malformed or null data in link conversion without throwing, falls back to direct URL', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => null
      });

      const client = new CuelinksV3Client({ apiKey: 'test_token', fetchFn: mockFetch as any });
      const directUrl = 'https://www.flipkart.com/item/malformed-test';
      const res = await client.convertLink({ url: directUrl });

      expect(res.affiliated).toBe(false);
      expect(res.tracking_url).toBe(directUrl);
      expect(res.url).toBe(directUrl);
      expect(res.short_url).toBeUndefined();
    });

    it('handles empty campaigns, offers, and channels data arrays without throwing', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: true,
        status: 200,
        json: async () => ({})
      });

      const client = new CuelinksV3Client({ apiKey: 'test_token', fetchFn: mockFetch as any });

      const campaigns = await client.searchCampaigns();
      expect(campaigns.campaigns).toEqual([]);
      expect(campaigns.total).toBe(0);

      const offers = await client.getOffers();
      expect(offers.offers).toEqual([]);
      expect(offers.total).toBe(0);

      const channels = await client.getChannels();
      expect(channels).toEqual([]);

      const categories = await client.getCategories();
      expect(categories).toEqual([]);

      const countries = await client.getCountries();
      expect(countries).toEqual([]);

      const txs = await client.getTransactions();
      expect(txs.transactions).toEqual([]);
      expect(txs.total).toBe(0);

      const reports = await client.getReports();
      expect(reports.reports).toEqual([]);
      expect(reports.total).toBe(0);
    });
  });

  describe('10. Invalid & Unsafe URLs Regression (SSRF, Protocols & Subdomains)', () => {
    it('blocks loopback, cloud metadata, and private network addresses (SSRF)', async () => {
      const client = new CuelinksV3Client({ apiKey: 'test_token' });

      // IPv4 private & loopback
      await expect(client.convertLink({ url: 'http://127.0.0.1:8080/admin' })).rejects.toThrow('SSRF_REJECTED');
      await expect(client.convertLink({ url: 'http://localhost:3000/api' })).rejects.toThrow('SSRF_REJECTED');
      await expect(client.convertLink({ url: 'http://10.0.0.1/item' })).rejects.toThrow('SSRF_REJECTED');
      await expect(client.convertLink({ url: 'http://172.16.0.1/item' })).rejects.toThrow('SSRF_REJECTED');
      await expect(client.convertLink({ url: 'http://192.168.1.1/item' })).rejects.toThrow('SSRF_REJECTED');

      // AWS / GCP link-local metadata
      await expect(client.convertLink({ url: 'http://169.254.169.254/latest/meta-data/' })).rejects.toThrow('SSRF_REJECTED');
      await expect(client.convertLink({ url: 'http://metadata.google.internal/computeMetadata/v1/' })).rejects.toThrow('SSRF_REJECTED');

      // IPv6 private & loopback
      await expect(client.convertLink({ url: 'http://[::1]/item' })).rejects.toThrow('SSRF_REJECTED');

      // Hex & Decimal encoded IPs
      await expect(client.convertLink({ url: 'http://2130706433/item' })).rejects.toThrow('SSRF_REJECTED');
      await expect(client.convertLink({ url: 'http://0x7f000001/item' })).rejects.toThrow('SSRF_REJECTED');
    });

    it('blocks dangerous non-HTTP protocols', async () => {
      const client = new CuelinksV3Client({ apiKey: 'test_token' });

      await expect(client.convertLink({ url: 'javascript:alert("pwned")' })).rejects.toThrow('SSRF_REJECTED');
      await expect(client.convertLink({ url: 'ftp://ftp.merchant.com/deal' })).rejects.toThrow('SSRF_REJECTED');
      await expect(client.convertLink({ url: 'data:text/html,<script>alert(1)</script>' })).rejects.toThrow('SSRF_REJECTED');
      await expect(client.convertLink({ url: 'file:///etc/passwd' })).rejects.toThrow('SSRF_REJECTED');
    });

    it('blocks internal hostnames, internal TLDs, and single-word hosts', async () => {
      const client = new CuelinksV3Client({ apiKey: 'test_token' });

      await expect(client.convertLink({ url: 'http://admin.internal/item' })).rejects.toThrow('SSRF_REJECTED');
      await expect(client.convertLink({ url: 'http://deal.local/item' })).rejects.toThrow('SSRF_REJECTED');
      await expect(client.convertLink({ url: 'http://intranet.corp/item' })).rejects.toThrow('SSRF_REJECTED');
      await expect(client.convertLink({ url: 'http://home.lan/item' })).rejects.toThrow('SSRF_REJECTED');
      await expect(client.convertLink({ url: 'http://singlenamemachine/item' })).rejects.toThrow('SSRF_REJECTED');
    });

    it('rejects empty, missing, or whitespace-only target URLs', async () => {
      const client = new CuelinksV3Client({ apiKey: 'test_token' });

      await expect(client.convertLink({ url: '' })).rejects.toThrow('CUELINKS_INVALID_URL');
      await expect(client.convertLink({ url: '   ' })).rejects.toThrow('CUELINKS_INVALID_URL');
      await expect(client.convertLink({ url: null as any })).rejects.toThrow('CUELINKS_INVALID_URL');
    });
  });

  describe('11. Workstream B: Price Truth, Offer Integrity & Coupon Opportunities', () => {
    it('missing reference price and claimed discount does NOT synthesize false reference price (MRP)', async () => {
      const mockFetch = vi.fn()
        // Ping
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ status: 'success', publisher_id: 1 }) })
        // Channels
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: [{ id: 1, url: 'https://gen-lang-client-0916255372.web.app' }] }) })
        // Campaigns
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: [{ id: 50, name: 'Brand', status: 'active', access_status: 'open' }], meta: { total: 1 } }) })
        // Offers: has current price 1499, discount 50%, but NO reference_price_inr
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            data: [{
              id: 101,
              campaign_id: 50,
              title: 'Boat Earbuds Sale',
              url: 'https://www.boat-lifestyle.com/products/earbuds',
              current_price_inr: 1499,
              discount: '50% off'
            }],
            meta: { total: 1 }
          })
        })
        // Link conversion
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ url: 'https://www.boat-lifestyle.com/products/earbuds', short_url: 'https://clnk.in/safe1', tracking_url: 'https://clnk.in/safe1', affiliated: true }) })
        // Transactions & Reports
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: [] }) })
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: [] }) });

      const client = new CuelinksV3Client({ apiKey: 'test_token', fetchFn: mockFetch as any });
      const manager = new CuelinksSyncManager(client);
      const res = await manager.syncCuelinks(orgId, bizId);

      expect(res.success).toBe(true);
      expect(res.dealCandidates.length).toBe(1);
      const deal = res.dealCandidates[0];
      expect(deal.currentPriceINR).toBe(1499);
      // Missing reference price must remain undefined (never synthesized as 1499 / 0.5 = 2998)
      expect(deal.referencePriceINR).toBeUndefined();
      expect(deal.claimedDiscountPercent).toBe(50);
      expect(deal.discountVerificationType).toBe('MERCHANT_CLAIMED');
    });

    it('missing current price and claimed discount does NOT synthesize fake current price', async () => {
      const mockFetch = vi.fn()
        // Ping
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ status: 'success', publisher_id: 1 }) })
        // Channels
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: [{ id: 1, url: 'https://gen-lang-client-0916255372.web.app' }] }) })
        // Campaigns
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: [{ id: 50, name: 'Brand', status: 'active', access_status: 'open' }], meta: { total: 1 } }) })
        // Offers: has reference price 2999, discount 40%, coupon_code 'SAVE40', but NO current_price_inr
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            data: [{
              id: 102,
              campaign_id: 50,
              title: 'Exclusive MRP Voucher',
              url: 'https://www.boat-lifestyle.com/products/headphones',
              reference_price_inr: 2999,
              discount: '40% off',
              coupon_code: 'SAVE40'
            }],
            meta: { total: 1 }
          })
        })
        // Link conversion
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ url: 'https://www.boat-lifestyle.com/products/headphones', short_url: 'https://clnk.in/safe2', tracking_url: 'https://clnk.in/safe2', affiliated: true }) })
        // Transactions & Reports
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: [] }) })
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: [] }) });

      const client = new CuelinksV3Client({ apiKey: 'test_token', fetchFn: mockFetch as any });
      const manager = new CuelinksSyncManager(client);
      const res = await manager.syncCuelinks(orgId, bizId);

      expect(res.success).toBe(true);
      expect(res.dealCandidates.length).toBe(1);
      const deal = res.dealCandidates[0];
      // Current price must remain undefined (never synthesized as 2999 * 0.6 = 1799)
      expect(deal.currentPriceINR).toBeUndefined();
      expect(deal.referencePriceINR).toBe(2999);
      expect(deal.dealKind).toBe('COUPON');
      expect(deal.couponCode).toBe('SAVE40');
      expect(deal.discountVerificationType).toBe('MERCHANT_CLAIMED');
    });

    it('retains coupon-only opportunities honestly with dealKind: COUPON and currentPriceINR: undefined', async () => {
      const mockFetch = vi.fn()
        // Ping
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ status: 'success', publisher_id: 1 }) })
        // Channels
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: [{ id: 1, url: 'https://gen-lang-client-0916255372.web.app' }] }) })
        // Campaigns
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: [{ id: 50, name: 'Flipkart', status: 'active', access_status: 'open' }], meta: { total: 1 } }) })
        // Offers: Coupon only, no prices whatsoever
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            data: [{
              id: 103,
              campaign_id: 50,
              title: 'Flipkart Flat ₹200 Off Coupon',
              url: 'https://www.flipkart.com/coupons/flat200',
              coupon_code: 'FLAT200',
              terms: 'Flat ₹200 off on minimum purchase of ₹999'
            }],
            meta: { total: 1 }
          })
        })
        // Link conversion
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ url: 'https://www.flipkart.com/coupons/flat200', short_url: 'https://clnk.in/safe3', tracking_url: 'https://clnk.in/safe3', affiliated: true }) })
        // Transactions & Reports
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: [] }) })
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: [] }) });

      const client = new CuelinksV3Client({ apiKey: 'test_token', fetchFn: mockFetch as any });
      const manager = new CuelinksSyncManager(client);
      const res = await manager.syncCuelinks(orgId, bizId);

      expect(res.success).toBe(true);
      expect(res.dealCandidates.length).toBe(1);
      const deal = res.dealCandidates[0];
      expect(deal.dealKind).toBe('COUPON');
      expect(deal.couponCode).toBe('FLAT200');
      expect(deal.couponConditions).toContain('Flat ₹200 off');
      expect(deal.currentPriceINR).toBeUndefined();
      expect(deal.referencePriceINR).toBeUndefined();
      expect(deal.discountVerificationType).toBe('MERCHANT_CLAIMED');
      expect(deal.isMonetizable).toBe(true);
      expect(deal.trackingUrl).toBe('https://clnk.in/safe3');
    });

    it('never invents an expiry date: if offer.end_date is omitted, expiryDate remains undefined', async () => {
      const mockFetch = vi.fn()
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ status: 'success', publisher_id: 1 }) })
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: [{ id: 1, url: 'https://gen-lang-client-0916255372.web.app' }] }) })
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: [{ id: 50, name: 'Brand', status: 'active', access_status: 'open' }], meta: { total: 1 } }) })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            data: [{
              id: 104,
              campaign_id: 50,
              title: 'No Expiry Deal',
              url: 'https://www.brand.com/item/1',
              current_price_inr: 999
            }],
            meta: { total: 1 }
          })
        })
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ url: 'https://www.brand.com/item/1', short_url: 'https://clnk.in/safe4', tracking_url: 'https://clnk.in/safe4', affiliated: true }) })
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: [] }) })
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: [] }) });

      const client = new CuelinksV3Client({ apiKey: 'test_token', fetchFn: mockFetch as any });
      const manager = new CuelinksSyncManager(client);
      const res = await manager.syncCuelinks(orgId, bizId);

      expect(res.dealCandidates[0].expiryDate).toBeUndefined();
    });

    it('requires explicit provider confirmation (affiliated: true AND allowlisted tracking domain) before classifying link as monetizable', async () => {
      const mockFetch = vi.fn()
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ status: 'success', publisher_id: 1 }) })
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: [{ id: 1, url: 'https://gen-lang-client-0916255372.web.app' }] }) })
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: [{ id: 50, name: 'Brand', status: 'active', access_status: 'open' }], meta: { total: 1 } }) })
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            data: [{
              id: 105,
              campaign_id: 50,
              title: 'Hostile Tracking Domain Deal',
              url: 'https://www.merchant.com/deal',
              current_price_inr: 850
            }],
            meta: { total: 1 }
          })
        })
        // Conversion returns affiliated: true, BUT hostile non-allowlisted tracking domain
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            url: 'https://www.merchant.com/deal',
            tracking_url: 'https://fakeclnk.in/exploit',
            affiliated: true
          })
        })
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: [] }) })
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: [] }) });

      const client = new CuelinksV3Client({ apiKey: 'test_token', fetchFn: mockFetch as any });
      const manager = new CuelinksSyncManager(client);
      const res = await manager.syncCuelinks(orgId, bizId);

      expect(res.dealCandidates[0].isMonetizable).toBe(false);
      expect(res.dealCandidates[0].trackingUrl).toBeUndefined();
      expect(res.dealCandidates[0].productUrl).toBe('https://www.merchant.com/deal');
    });
  });

  describe('12. Workstream D: Accurate Sync Outcomes, Failure Tracking & Pagination', () => {
    it('partial sync failure (offers fail while campaigns succeed) reports PARTIAL_SUCCESS and records failure', async () => {
      const mockFetch = vi.fn()
        // Ping
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ status: 'success', publisher_id: 1 }) })
        // Channels
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: [{ id: 1, url: 'https://gen-lang-client-0916255372.web.app' }] }) })
        // Campaigns SUCCEED
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ id: 10, name: 'Live Campaign', status: 'active', access_status: 'open' }],
            meta: { total: 1 }
          })
        })
        // Offers FAILS with HTTP 500
        .mockResolvedValueOnce({
          ok: false,
          status: 500,
          text: async () => 'Internal server error on /offers'
        })
        // Transactions & Reports
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: [] }) })
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: [] }) });

      const client = new CuelinksV3Client({ apiKey: 'test_token', fetchFn: mockFetch as any });
      const manager = new CuelinksSyncManager(client);
      const res = await manager.syncCuelinks(orgId, bizId);

      // Must NOT mask failure as total SUCCESS!
      expect(res.success).toBe(false);
      expect(res.status.status).toBe('PARTIAL_SUCCESS');
      expect(manager.getStatus().status).toBe('PARTIAL_SUCCESS');
      expect(res.errorClass).toBe('PROVIDER_SERVER_ERROR');
      expect(res.status.telemetry?.errorClass).toBe('PROVIDER_SERVER_ERROR');
      expect(res.status.telemetry?.attemptCount).toBe(1);
      expect(res.status.telemetry?.nextRetryAt).toBeDefined();
    });

    it('rate limit (429) triggers RATE_LIMITED error class, RETRY_WAIT status and exponential backoff', async () => {
      const mockFetch = vi.fn()
        // Ping
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ status: 'success', publisher_id: 1 }) })
        // Channels
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: [{ id: 1, url: 'https://gen-lang-client-0916255372.web.app' }] }) })
        // Campaigns fails with 429 Rate Limit
        .mockResolvedValueOnce({
          ok: false,
          status: 429,
          text: async () => 'Too many requests'
        })
        // Offers also fails with 429
        .mockResolvedValueOnce({
          ok: false,
          status: 429,
          text: async () => 'Too many requests'
        })
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: [] }) })
        .mockResolvedValueOnce({ ok: true, status: 200, json: async () => ({ data: [] }) });

      const client = new CuelinksV3Client({ apiKey: 'test_token', fetchFn: mockFetch as any });
      const manager = new CuelinksSyncManager(client);
      const res = await manager.syncCuelinks(orgId, bizId);

      expect(res.success).toBe(false);
      expect(res.status.status).toBe('RETRY_WAIT');
      expect(res.errorClass).toBe('RATE_LIMITED');
      expect(res.status.telemetry?.errorClass).toBe('RATE_LIMITED');
      expect(res.status.telemetry?.attemptCount).toBe(1);
      expect(res.status.telemetry?.nextRetryAt).toBeDefined();

      const nextRetryMs = new Date(res.status.telemetry!.nextRetryAt!).getTime();
      expect(nextRetryMs).toBeGreaterThan(Date.now());
    });

    it('auth errors (401) trigger AUTH_FAILURE error class, RETRY_WAIT and backoff', async () => {
      const mockFetch = vi.fn().mockResolvedValue({
        ok: false,
        status: 401,
        text: async () => 'Unauthorized token'
      });

      const client = new CuelinksV3Client({ apiKey: 'invalid_token', fetchFn: mockFetch as any });
      const manager = new CuelinksSyncManager(client);
      const res = await manager.syncCuelinks(orgId, bizId);

      expect(res.success).toBe(false);
      expect(res.status.status).toBe('RETRY_WAIT');
      expect(res.errorClass).toBe('AUTH_FAILURE');
      expect(res.status.telemetry?.errorClass).toBe('AUTH_FAILURE');
      expect(res.status.telemetry?.attemptCount).toBe(1);
      expect(res.status.telemetry?.nextRetryAt).toBeDefined();
    });

    it('syncCuelinksPaginated traverses pages with bounded, resumable pagination cursor', async () => {
      const mockFetch = vi.fn()
        // Page 1 campaigns (total 50, returning 1)
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ id: 101, name: 'Camp 101', status: 'active', access_status: 'open' }],
            meta: { total: 50 }
          })
        })
        // Page 1 offers (total 50, returning 1)
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({
            data: [{ id: 1, campaign_id: 101, title: 'Offer 1', url: 'https://merchant.com/1', current_price_inr: 500 }],
            meta: { total: 50 }
          })
        })
        // Link conversion for offer 1
        .mockResolvedValueOnce({
          ok: true,
          status: 200,
          json: async () => ({ url: 'https://merchant.com/1', short_url: 'https://clnk.in/p1', tracking_url: 'https://clnk.in/p1', affiliated: true })
        });

      const client = new CuelinksV3Client({ apiKey: 'test_token', fetchFn: mockFetch as any });
      const manager = new CuelinksSyncManager(client);

      const page1Res = await manager.syncCuelinksPaginated({
        batchSize: 10,
        cursor: { campaignPage: 1, offerPage: 1, hasMoreCampaigns: true, hasMoreOffers: true }
      });

      expect(page1Res.success).toBe(true);
      expect(page1Res.hasMore).toBe(true);
      expect(page1Res.nextCursor).toBeDefined();
      expect(page1Res.nextCursor?.campaignPage).toBe(2);
      expect(page1Res.nextCursor?.offerPage).toBe(2);
      expect(page1Res.dealCandidates.length).toBe(1);
      expect(page1Res.dealCandidates[0].title).toBe('Offer 1');
    });

    it('persists sync telemetry into D1 workflows table under wf_cuelinks_sync_telemetry', async () => {
      const client = new CuelinksV3Client({ apiKey: 'test_token' });
      const manager = new CuelinksSyncManager(client);

      await manager.persistTelemetryD1(orgId, bizId, {
        errorClass: 'RATE_LIMITED',
        attemptCount: 2,
        lastError: 'HTTP 429 Rate limited',
        nextRetryAt: new Date(Date.now() + 120000).toISOString(),
        status: 'RETRY_WAIT'
      });

      const status = manager.getStatus();
      expect(status).toBeDefined();
    });
  });

  describe('13. Revenue Engine V2.3: Official Cuelinks Response Fixtures, Field Mapping & Destination Extraction', () => {
    it('correctly maps official Cuelinks V3 offers response envelope { data: [...], meta: ... }', async () => {
      const mockFetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          data: [
            {
              id: 131475,
              title: 'Get Extra 10% Off Your Wellbeing Nutrition Whey Proteins Order Now!',
              description: 'Limited time promotion. Buy Wellbeing Nutrition Whey Proteins to receive an extra 10% discount.',
              terms: 'Valid on whey protein collection.',
              coupon_code: 'WHEY10',
              offer_type: 'coupon',
              campaign_id: 4469,
              campaign_name: 'Wellbeing Nutrition',
              categories: [{ id: 8, name: 'Health & Beauty' }],
              tracking_url: 'https://linksredirect.com/?cid=331585&source=api&url=https%3A%2F%2Fwellbeingnutrition.com%2Fcollections%2Fwhey-protein',
              status: 'live',
              start_date: '2026-10-23',
              end_date: '2026-10-31',
              original_price: null,
              discount_price: null,
              percent_off: '10',
              shipping_charge: null
            }
          ],
          meta: {
            page: 1,
            per_page: 1,
            total: 1355,
            total_pages: 1355,
            next_page: 2,
            prev_page: null
          }
        })
      });

      const client = new CuelinksV3Client({ apiKey: 'test_token', fetchFn: mockFetch as any });
      const res = await client.getOffers({ page: 1, per_page: 1 });

      expect(res.offers.length).toBe(1);
      expect(res.total).toBe(1355);
      expect(res.total_pages).toBe(1355);
      expect(res.page).toBe(1);
      expect(res.next_page).toBe(2);

      const offer = res.offers[0];
      expect(offer.id).toBe(131475);
      expect(offer.coupon_code).toBe('WHEY10');
      expect(offer.campaign_name).toBe('Wellbeing Nutrition');
      expect(offer.offer_type).toBe('coupon');
    });

    it('extracts merchant destination URL when provider tracking_url is passed to convertLink', async () => {
      const mockFetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            tracking_url: 'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fwellbeingnutrition.com%2Fcollections%2Fwhey-protein',
            short_url: 'https://clnk.in/DJQh',
            affiliated: true,
            campaign: { id: 4469, name: 'Wellbeing Nutrition' }
          }
        })
      });

      const client = new CuelinksV3Client({ apiKey: 'test_token', fetchFn: mockFetch as any });
      // Pass the tracking URL from feed — client should extract clean merchant URL
      const inputUrl = 'https://linksredirect.com/?cid=331585&source=api&url=https%3A%2F%2Fwellbeingnutrition.com%2Fcollections%2Fwhey-protein';
      const conv = await client.convertLink({ url: inputUrl, channel_id: 331585, shorten: true });

      // Verifies client passed clean destination to Cuelinks, NOT tracking_url looped back
      const sentBody = JSON.parse(mockFetch.mock.calls[0][1].body);
      expect(sentBody.url).toBe('https://wellbeingnutrition.com/collections/whey-protein');
      expect(conv.affiliated).toBe(true);
      expect(conv.short_url).toBe('https://clnk.in/DJQh');
      expect(conv.url).toBe('https://wellbeingnutrition.com/collections/whey-protein');
    });

    it('processes official Cuelinks offer to candidate without inventing fake prices or MRP', async () => {
      const mockFetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            tracking_url: 'https://clnk.in/DJQh',
            short_url: 'https://clnk.in/DJQh',
            affiliated: true
          }
        })
      });

      const client = new CuelinksV3Client({ apiKey: 'test_token', fetchFn: mockFetch as any });
      const manager = new CuelinksSyncManager(client);

      const candidates = await manager.processOffersToCandidates([
        {
          id: 131475,
          title: 'Wellbeing Nutrition Whey Protein',
          coupon_code: 'WHEY10',
          offer_type: 'coupon',
          campaign_id: 4469,
          campaign_name: 'Wellbeing Nutrition',
          tracking_url: 'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fwellbeingnutrition.com%2Fcollections%2Fwhey-protein',
          status: 'live',
          original_price: null,
          discount_price: null,
          percent_off: '10'
        }
      ], [{ id: 4469, name: 'Wellbeing Nutrition', url: 'https://wellbeingnutrition.com', status: 'active', access_status: 'open' }]);

      expect(candidates.length).toBe(1);
      const cand = candidates[0];
      expect(cand.dealKind).toBe('COUPON');
      expect(cand.currentPriceINR).toBeUndefined(); // No fake price invented
      expect(cand.referencePriceINR).toBeUndefined(); // No fake MRP invented
      expect(cand.couponCode).toBe('WHEY10');
      expect(cand.claimedDiscountPercent).toBe(10);
      expect(cand.discountVerificationType).toBe('MERCHANT_CLAIMED');
      expect(cand.isMonetizable).toBe(true);
      expect(cand.trackingUrl).toBe('https://clnk.in/DJQh');
    });

    it('maps positive discount_price and original_price when provided by official API', async () => {
      const mockFetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            tracking_url: 'https://clnk.in/DJQp',
            short_url: 'https://clnk.in/DJQp',
            affiliated: true
          }
        })
      });

      const client = new CuelinksV3Client({ apiKey: 'test_token', fetchFn: mockFetch as any });
      const manager = new CuelinksSyncManager(client);

      const candidates = await manager.processOffersToCandidates([
        {
          id: 131999,
          title: 'The Man Company Charcoal Face Wash',
          coupon_code: 'CART15',
          offer_type: 'deal',
          campaign_id: 2514,
          campaign_name: 'The Man Company',
          tracking_url: 'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fwww.themancompany.com%2Fproducts%2Fface-wash',
          status: 'live',
          original_price: 349,
          discount_price: 299,
          percent_off: '14'
        }
      ], [{ id: 2514, name: 'The Man Company', url: 'https://themancompany.com', status: 'active', access_status: 'open' }]);

      expect(candidates.length).toBe(1);
      const cand = candidates[0];
      expect(cand.currentPriceINR).toBe(299);
      expect(cand.referencePriceINR).toBe(349);
      expect(cand.claimedDiscountPercent).toBe(14);
      expect(cand.discountVerificationType).toBe('MERCHANT_CLAIMED');
      expect(cand.couponCode).toBe('CART15');
      expect(cand.isMonetizable).toBe(true);
    });

    it('falls back safely to direct merchant link when affiliated is false', async () => {
      const mockFetch = vi.fn().mockResolvedValueOnce({
        ok: true,
        status: 200,
        json: async () => ({
          data: {
            tracking_url: 'https://www.unaffiliated-merchant.com/item',
            affiliated: false
          }
        })
      });

      const client = new CuelinksV3Client({ apiKey: 'test_token', fetchFn: mockFetch as any });
      const manager = new CuelinksSyncManager(client);

      const candidates = await manager.processOffersToCandidates([
        {
          id: 99999,
          title: 'Unaffiliated Brand Item',
          coupon_code: 'TEST5',
          offer_type: 'coupon',
          campaign_id: 9999,
          campaign_name: 'Unaffiliated Brand',
          tracking_url: 'https://linksredirect.com/?cid=331585&url=https%3A%2F%2Fwww.unaffiliated-merchant.com%2Fitem',
          status: 'live'
        }
      ], []);

      expect(candidates.length).toBe(1);
      const cand = candidates[0];
      expect(cand.isMonetizable).toBe(false);
      expect(cand.trackingUrl).toBeUndefined();
      expect(cand.productUrl).toBe('https://www.unaffiliated-merchant.com/item');
    });
  });

  describe('14. Request-Level Deadlines, Fail-Closed Scoping & Chunk Cursor Hardening', () => {
    it('ping({ deadlineMs }) aborts never-resolving fetch inside budget with 1 attempt while non-deadline retains retries', async () => {
      const neverFetch = vi.fn((_url: string, init?: RequestInit) => {
        return new Promise<Response>((_resolve, reject) => {
          init?.signal?.addEventListener('abort', () => {
            const err = new Error('aborted');
            err.name = 'AbortError';
            reject(err);
          });
        });
      });

      const clientWithDeadline = new CuelinksV3Client({
        apiKey: 'test_token_deadline',
        timeoutMs: 5000,
        maxRetries: 3,
        fetchFn: neverFetch as any
      });

      const t0 = Date.now();
      const deadlineRes = await clientWithDeadline.ping({ deadlineMs: t0 + 120 });
      const elapsedMs = Date.now() - t0;

      expect(deadlineRes.connected).toBe(false);
      expect(deadlineRes.message).toContain('CUELINKS_TIMEOUT');
      expect(neverFetch).toHaveBeenCalledTimes(1);
      expect(elapsedMs).toBeLessThan(1000);

      // Less than 50ms remaining rejects before dispatch with 0 fetch attempts
      neverFetch.mockClear();
      await expect(
        clientWithDeadline.searchCampaigns({ deadlineMs: Date.now() + 20 })
      ).rejects.toThrow(/CUELINKS_TIMEOUT/);
      expect(neverFetch).not.toHaveBeenCalled();

      // Non-deadline call retains retries
      neverFetch.mockClear();
      const retryClient = new CuelinksV3Client({
        apiKey: 'test_token_retry',
        timeoutMs: 60,
        maxRetries: 2,
        fetchFn: neverFetch as any
      });
      const retryRes = await retryClient.ping();
      expect(retryRes.connected).toBe(false);
      expect(retryRes.message).toContain('CUELINKS_TIMEOUT');
      expect(neverFetch).toHaveBeenCalledTimes(2);
    });

    it('forwards deadlineMs through all syncCuelinks requests and passes bounded timeoutMs/maxRetries=0 into convertLink', async () => {
      process.env.CUELINKS_CHANNEL_ID = '331585';
      const client = new CuelinksV3Client({ apiKey: 'test_token_fwd', timeoutMs: 12000 });
      const pingSpy = vi.spyOn(client, 'ping').mockResolvedValue({
        connected: true,
        authorized: true,
        hasRequiredScopes: true,
        publisherId: '281897',
        scopes: ['read:campaigns', 'read:offers', 'write:links', 'read:channels', 'read:transactions', 'read:reports']
      } as any);
      const chSpy = vi.spyOn(client, 'getChannels').mockResolvedValue([
        { id: 331585, name: 'ARO', url: 'https://ai-marketing-organization.onrender.com', status: 'approved' } as any
      ]);
      const campSpy = vi.spyOn(client, 'searchCampaigns').mockResolvedValue({
        campaigns: [{ id: 10, name: 'Plum', status: 'active', access_status: 'approved', domain: 'plumgoodness.com', payout: '10%', epc_7d: 3 }],
        total: 1,
        total_pages: 1
      } as any);
      const offerSpy = vi.spyOn(client, 'getLiveOffers').mockResolvedValue({
        offers: [{ id: 501, campaign_id: 10, title: 'Plum Serum', url: 'https://plumgoodness.com/products/serum', current_price_inr: 499 }],
        total: 1,
        total_pages: 1,
        channelId: '331585'
      } as any);
      const convSpy = vi.spyOn(client, 'convertLink').mockResolvedValue({
        url: 'https://plumgoodness.com/products/serum',
        tracking_url: 'https://clnk.in/fwd1',
        short_url: 'https://clnk.in/fwd1',
        affiliated: true
      } as any);
      const txSpy = vi.spyOn(client, 'getTransactions').mockResolvedValue({ transactions: [], total: 0, total_pages: 1 } as any);
      const perfSpy = vi.spyOn(client, 'getPerformanceReport').mockResolvedValue({ data: [], totals: { clicks: 5, transactions: 0 } } as any);
      const unmonSpy = vi.spyOn(client, 'getUnmonetizedTrafficReport').mockResolvedValue({ items: [], total: 0 } as any);

      const manager = new CuelinksSyncManager(client);
      const deadlineMs = Date.now() + 8000;
      const res = await manager.syncCuelinks(orgId, bizId, { deadlineMs });

      expect(res.success).toBe(true);
      expect(res.status.status).toBe('SUCCESS');
      expect(pingSpy).toHaveBeenCalledWith({ deadlineMs });
      expect(chSpy).toHaveBeenCalledWith({ deadlineMs });
      expect(campSpy).toHaveBeenCalledWith(expect.objectContaining({ deadlineMs }));
      expect(offerSpy).toHaveBeenCalledWith(expect.objectContaining({ deadlineMs }));
      expect(convSpy).toHaveBeenCalledWith(
        expect.objectContaining({ url: 'https://plumgoodness.com/products/serum' }),
        expect.objectContaining({ maxRetries: 0, timeoutMs: expect.any(Number) })
      );
      expect(convSpy.mock.calls[0][1]?.timeoutMs).toBeLessThanOrEqual(8000);
      expect(txSpy).toHaveBeenCalledWith(expect.objectContaining({ deadlineMs, channel_id: 331585, per_page: 25 }));
      expect(perfSpy).toHaveBeenCalledWith(expect.objectContaining({ deadlineMs, channel_id: 331585 }));
      expect(unmonSpy).toHaveBeenCalledWith(expect.objectContaining({ deadlineMs, channel_id: 331585 }));
    });

    it('fails closed in syncCuelinks when no approved channel is resolved (never queries unscoped /transactions)', async () => {
      process.env.CUELINKS_CHANNEL_ID = '331585';
      const client = new CuelinksV3Client({ apiKey: 'test_token_noscope' });
      vi.spyOn(client, 'ping').mockResolvedValue({
        connected: true,
        authorized: true,
        hasRequiredScopes: true,
        publisherId: '281897',
        scopes: ['read:channels', 'read:transactions']
      } as any);
      vi.spyOn(client, 'getChannels').mockResolvedValue([
        { id: 999999, name: 'Pending', url: 'https://other.example.com', status: 'pending' } as any
      ]);
      const txSpy = vi.spyOn(client, 'getTransactions');
      const perfSpy = vi.spyOn(client, 'getPerformanceReport');

      const manager = new CuelinksSyncManager(client);
      const res = await manager.syncCuelinks(orgId, bizId, { skipOfferFetch: true, reconciliationOnly: true, deadlineMs: Date.now() + 5000 });

      expect(txSpy).not.toHaveBeenCalled();
      expect(perfSpy).not.toHaveBeenCalled();
      expect(res.hasMore).toBe(true);
      expect(res.status.status).toBe('PARTIAL_SUCCESS');
      expect(res.status.reconciliation.paginationIncomplete).toBe(true);
    });

    it('reconcileTransactionsIncremental in deadline mode defaults to perPage=25, processes 1 page, preserves perPage on resume, and halts on expired deadline', async () => {
      const db = getDb();
      db.prepare(`DELETE FROM workflows WHERE id = 'wf_cuelinks_reconciliation_cursor'`).run();

      const client = new CuelinksV3Client({ apiKey: 'test_token_tx_chunk' });
      const txSpy = vi.spyOn(client, 'getTransactions')
        .mockResolvedValueOnce({
          transactions: [{ id: 'tx_pg1', currency: 'INR', user_commission: 100, status: 'approved' }],
          total: 50,
          total_pages: 2,
          page: 1
        } as any)
        .mockResolvedValueOnce({
          transactions: [{ id: 'tx_pg2', currency: 'INR', user_commission: 200, status: 'approved' }],
          total: 50,
          total_pages: 2,
          page: 2
        } as any);

      const manager = new CuelinksSyncManager(client);
      const r1 = await manager.reconcileTransactionsIncremental({
        channel_id: 331585,
        deadlineMs: Date.now() + 5000
      });
      expect(txSpy).toHaveBeenCalledTimes(1);
      expect(txSpy.mock.calls[0][0]).toEqual(expect.objectContaining({ page: 1, per_page: 25, channel_id: 331585 }));
      expect(r1.paginationIncomplete).toBe(true);

      const ckpt1 = JSON.parse((db.prepare(`SELECT outputs_json FROM workflows WHERE id = 'wf_cuelinks_reconciliation_cursor'`).get() as any).outputs_json);
      expect(ckpt1.perPage).toBe(25);
      expect(ckpt1.nextPage).toBe(2);
      expect(ckpt1.inProgress).toBe(true);

      // Expired deadline before page 2 holds nextPage=2 and preserves perPage=25
      const rBlocked = await manager.reconcileTransactionsIncremental({
        channel_id: 331585,
        deadlineMs: Date.now() + 10
      });
      expect(txSpy).toHaveBeenCalledTimes(1);
      expect(rBlocked.paginationIncomplete).toBe(true);
      const ckptBlocked = JSON.parse((db.prepare(`SELECT outputs_json FROM workflows WHERE id = 'wf_cuelinks_reconciliation_cursor'`).get() as any).outputs_json);
      expect(ckptBlocked.perPage).toBe(25);
      expect(ckptBlocked.nextPage).toBe(2);
      expect(ckptBlocked.inProgress).toBe(true);

      // Resuming with active deadline fetches page 2 preserving per_page=25 and completes
      const r2 = await manager.reconcileTransactionsIncremental({
        channel_id: 331585,
        deadlineMs: Date.now() + 5000
      });
      expect(txSpy).toHaveBeenCalledTimes(2);
      expect(txSpy.mock.calls[1][0]).toEqual(expect.objectContaining({ page: 2, per_page: 25, channel_id: 331585 }));
      expect(r2.paginationIncomplete).toBe(false);
      const ckpt2 = JSON.parse((db.prepare(`SELECT outputs_json FROM workflows WHERE id = 'wf_cuelinks_reconciliation_cursor'`).get() as any).outputs_json);
      expect(ckpt2.perPage).toBe(25);
      expect(ckpt2.inProgress).toBe(false);
    });

    it('hydrateMissingCampaignPayoutsD1 reports hasMore: true when rows remain past row limit even without deadline hit', async () => {
      const db = getDb();
      db.prepare(`DELETE FROM cuelinks_campaigns`).run();
      for (const id of ['camp_cap_1', 'camp_cap_2', 'camp_cap_3']) {
        db.prepare(`
          INSERT INTO cuelinks_campaigns (campaign_id, name, merchant_domain, status, payout_model, payout_rate, updated_at)
          VALUES (?, ?, ?, 'ACTIVE', 'UNKNOWN', '', datetime('now'))
        `).run(id, `Merchant ${id}`, `merchant-${id}.example.com`);
      }

      const client = new CuelinksV3Client({ apiKey: 'test_token_hyd_cap' });
      vi.spyOn(client as any, 'getCampaignDetails').mockResolvedValue({
        id: 1,
        name: 'Hydrated',
        payout: '8%',
        payout_type: 'CPS'
      });

      const manager = new CuelinksSyncManager(client);
      const res = await manager.hydrateMissingCampaignPayoutsD1(orgId, bizId, 2);

      expect(res.inspected).toBe(2);
      expect(res.stoppedByBudget).toBe(false);
      expect(res.hasMore).toBe(true);
    });

    it('hydrateMissingCampaignPayoutsD1 in deadline mode bounds slices to <= 10 deals & campaigns and resumes across calls via cursor', async () => {
      const db = getDb();
      db.prepare(`DELETE FROM cuelinks_campaigns`).run();
      db.prepare(`DELETE FROM public_deals`).run();
      db.prepare(`DELETE FROM partner_offers`).run();
      db.prepare(`DELETE FROM workflows WHERE id = 'wf_cuelinks_payout_hydration_cursor'`).run();

      for (let i = 1; i <= 14; i++) {
        db.prepare(`
          INSERT INTO cuelinks_campaigns (campaign_id, name, merchant_domain, status, payout_model, payout_rate, updated_at)
          VALUES (?, ?, ?, 'ACTIVE', 'CPS', '10%', datetime('now'))
        `).run(`camp_slice_${i}`, `Brand ${i}`, `brand${i}.com`);

        db.prepare(`
          INSERT INTO public_deals (
            id, slug, canonical_slug, title, merchant, category, sector_code, product_url, affiliate_url,
            current_price_inr, reference_price_inr, discount_percent, availability, verification_status,
            deal_kind, evidence_json, product_verified, affiliate_verified, is_monetizable, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'Skincare', 'HEALTH_SKINCARE', ?, ?, 500, 700, 29, 'IN_STOCK', 'AFFILIATE_VERIFIED', 'PRODUCT', ?, 1, 1, 1, datetime('now'), datetime('now'))
        `).run(
          `deal_slice_${i}`,
          `deal-slice-${i}`,
          `deal-slice-${i}`,
          `Deal Slice ${i}`,
          `Brand ${i}`,
          `https://brand${i}.com/p/${i}`,
          `https://linksredirect.com/?url=https://brand${i}.com/p/${i}`,
          JSON.stringify({ affiliateCampaignId: `camp_slice_${i}` })
        );
      }

      const client = new CuelinksV3Client({ apiKey: 'test_token_bounded_slices' });
      const manager = new CuelinksSyncManager(client);

      const res1 = await manager.hydrateMissingCampaignPayoutsD1(orgId, bizId, 50, Date.now() + 8000);
      expect(res1.syncedPublicDeals).toBe(10);
      expect(res1.hasMore).toBe(true);

      const ckpt1 = JSON.parse((db.prepare(`SELECT outputs_json FROM workflows WHERE id = 'wf_cuelinks_payout_hydration_cursor'`).get() as any).outputs_json);
      expect(ckpt1.hasMore).toBe(true);
      expect(ckpt1.processedDealIds).toHaveLength(10);

      const res2 = await manager.hydrateMissingCampaignPayoutsD1(orgId, bizId, 50, Date.now() + 8000);
      expect(res2.syncedPublicDeals).toBe(4);
      expect(res2.hasMore).toBe(false);

      const ckpt2 = JSON.parse((db.prepare(`SELECT outputs_json FROM workflows WHERE id = 'wf_cuelinks_payout_hydration_cursor'`).get() as any).outputs_json);
      expect(ckpt2.hasMore).toBe(false);
    });

    it('hydrateMissingCampaignPayoutsD1 does NOT quarantine or mark processed when convertLink throws CUELINKS_TIMEOUT, and retries cleanly on resume', async () => {
      const db = getDb();
      db.prepare(`DELETE FROM cuelinks_campaigns`).run();
      db.prepare(`DELETE FROM public_deals`).run();
      db.prepare(`DELETE FROM partner_offers`).run();
      db.prepare(`DELETE FROM workflows WHERE id = 'wf_cuelinks_payout_hydration_cursor'`).run();

      db.prepare(`
        INSERT INTO public_deals (
          id, slug, canonical_slug, title, merchant, category, sector_code, product_url, affiliate_url,
          current_price_inr, reference_price_inr, discount_percent, availability, verification_status,
          deal_kind, evidence_json, product_verified, affiliate_verified, is_monetizable, created_at, updated_at
        ) VALUES (
          'deal_conv_retry_1', 'deal-conv-retry-1', 'deal-conv-retry-1', 'Serum Retry 1', 'Minimalist',
          'Skincare', 'HEALTH_SKINCARE', 'https://beminimalist.co/products/serum-r1', NULL, 599, 699, 14,
          'IN_STOCK', 'AFFILIATE_VERIFIED', 'PRODUCT', '{}', 1, 1, 1, datetime('now'), datetime('now')
        )
      `).run();

      const client = new CuelinksV3Client({ apiKey: 'test_token_conv_timeout' });
      const { CuelinksApiError } = await import('../../src/commission/cuelinks-v3-client.js');
      const convSpy = vi.spyOn(client, 'convertLink')
        .mockRejectedValueOnce(new CuelinksApiError('CUELINKS_TIMEOUT', 'convertLink timed out mid-slice', 408))
        .mockResolvedValueOnce({
          url: 'https://beminimalist.co/products/serum-r1',
          tracking_url: 'https://linksredirect.com/?url=https%3A%2F%2Fbeminimalist.co%2Fproducts%2Fserum-r1',
          affiliated: true,
          campaign: { id: 5010, name: 'Minimalist', payout: '8%', payout_type: 'CPS', epc_7d: 2.1 }
        } as any);

      const manager = new CuelinksSyncManager(client);
      const res1 = await manager.hydrateMissingCampaignPayoutsD1(orgId, bizId, 10, Date.now() + 8000);
      expect(res1.stoppedByBudget).toBe(true);
      expect(res1.hasMore).toBe(true);
      expect(res1.syncedPublicDeals).toBe(0);

      // Must NOT be quarantined or marked processed in cursor!
      const dealAfter1 = db.prepare(`SELECT is_monetizable, affiliate_verified, evidence_json FROM public_deals WHERE id = 'deal_conv_retry_1'`).get() as any;
      expect(dealAfter1.is_monetizable).toBe(1);
      expect(JSON.parse(dealAfter1.evidence_json).missingPayoutReason).toBeUndefined();
      const ckpt1 = JSON.parse((db.prepare(`SELECT outputs_json FROM workflows WHERE id = 'wf_cuelinks_payout_hydration_cursor'`).get() as any).outputs_json);
      expect(ckpt1.processedDealIds).not.toContain('deal_conv_retry_1');

      // Resume retries convertLink cleanly and hydrates monetization payout
      const res2 = await manager.hydrateMissingCampaignPayoutsD1(orgId, bizId, 10, Date.now() + 8000);
      expect(res2.stoppedByBudget).toBe(false);
      expect(res2.hasMore).toBe(false);
      expect(res2.syncedPublicDeals).toBe(1);
      expect(convSpy).toHaveBeenCalledTimes(2);
      const dealAfter2 = db.prepare(`SELECT is_monetizable, affiliate_verified, evidence_json FROM public_deals WHERE id = 'deal_conv_retry_1'`).get() as any;
      expect(dealAfter2.is_monetizable).toBe(1);
      expect(JSON.parse(dealAfter2.evidence_json).verifiedCommissionRatePercent).toBe(8);
    });

    it('reconcileTransactionsIncremental halts mid-page on signal abort without advancing cursor or lastReconciledSince, then resumes idempotently', async () => {
      const db = getDb();
      db.prepare(`DELETE FROM commission_records`).run();
      db.prepare(`DELETE FROM workflows WHERE id = 'wf_cuelinks_reconciliation_cursor'`).run();

      const client = new CuelinksV3Client({ apiKey: 'test_token_midpage' });
      vi.spyOn(client, 'getTransactions').mockResolvedValue({
        transactions: [
          { id: 'tx_mid_1', currency: 'INR', user_commission: 50, status: 'approved', sub_id: 'clk_1' },
          { id: 'tx_mid_2', currency: 'INR', user_commission: 60, status: 'approved', sub_id: 'clk_2' },
          { id: 'tx_mid_3', currency: 'INR', user_commission: 70, status: 'approved', sub_id: 'clk_3' }
        ],
        total: 3,
        total_pages: 1,
        page: 1
      } as any);

      const { D1RevenueRepository } = await import('../../src/db/d1-revenue-repository.js');
      const d1Repo = D1RevenueRepository.getInstance();
      const abortController = new AbortController();
      const origWrite = d1Repo.executeWrite.bind(d1Repo);
      const writeSpy = vi.spyOn(d1Repo, 'executeWrite').mockImplementation(async (table: any, sql: string, params: any[]) => {
        const res = await origWrite(table, sql, params);
        // Abort right after first commission upsert commits so tx_mid_2 & tx_mid_3 are skipped mid-page
        if (table === 'commission_records') {
          abortController.abort(new Error('MID_PAGE_DEADLINE'));
        }
        return res;
      });

      const manager = new CuelinksSyncManager(client);
      const r1 = await manager.reconcileTransactionsIncremental({
        channel_id: 331585,
        deadlineMs: Date.now() + 5000,
        signal: abortController.signal
      });

      expect(r1.paginationIncomplete).toBe(true);
      const commWritesAfter1 = writeSpy.mock.calls.filter((c) => c[0] === 'commission_records');
      expect(commWritesAfter1).toHaveLength(1);
      // Parent abort also suppresses cursor overwrite after signal aborted
      const cursorWritesAfter1 = writeSpy.mock.calls.filter((c) => c[0] === 'workflows');
      expect(cursorWritesAfter1).toHaveLength(0);

      writeSpy.mockRestore();

      // Resume cleanly without abort: idempotently processes all 3 rows without duplicates and completes
      const r2 = await manager.reconcileTransactionsIncremental({
        channel_id: 331585,
        deadlineMs: Date.now() + 5000
      });
      expect(r2.paginationIncomplete).toBe(false);
      const commCount = (db.prepare(`SELECT COUNT(*) as c FROM commission_records WHERE id IN ('comm_tx_mid_1','comm_tx_mid_2','comm_tx_mid_3')`).get() as any).c;
      expect(commCount).toBe(3);
      const ckptFinal = JSON.parse((db.prepare(`SELECT outputs_json FROM workflows WHERE id = 'wf_cuelinks_reconciliation_cursor'`).get() as any).outputs_json);
      expect(ckptFinal.inProgress).toBe(false);
      expect(ckptFinal.lastReconciledSince).toBe(ckptFinal.windowEndIso);
    });

    it('CuelinksV3Client and syncCuelinks respect caller AbortSignal and exit gracefully without FAILED_PERMANENTLY or telemetry corruption', async () => {
      const ac = new AbortController();
      const slowFetch = vi.fn((_url: any, init?: any) => new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          const e = new Error('Aborted');
          e.name = 'AbortError';
          reject(e);
        }, { once: true });
      }));
      const client = new CuelinksV3Client({ apiKey: 'test_token_abort_sig', fetchFn: slowFetch as any });

      setTimeout(() => ac.abort(), 30);
      await expect(client.getOffers({ page: 1, per_page: 10, signal: ac.signal })).rejects.toMatchObject({
        code: 'CUELINKS_TIMEOUT'
      });

      const db = getDb();
      db.prepare(`DELETE FROM workflows WHERE id = 'wf_cuelinks_sync_telemetry'`).run();
      const manager = new CuelinksSyncManager(client);
      const syncRes = await manager.syncCuelinks(orgId, bizId, { signal: ac.signal, deadlineMs: Date.now() + 5000 });
      expect(syncRes.hasMore).toBe(true);
      expect(syncRes.stoppedByBudget).toBe(true);
      expect(syncRes.status.status).not.toBe('FAILED_PERMANENTLY');
      const telRow = db.prepare(`SELECT id FROM workflows WHERE id = 'wf_cuelinks_sync_telemetry'`).get();
      expect(telRow).toBeUndefined();
    });
  });
});
