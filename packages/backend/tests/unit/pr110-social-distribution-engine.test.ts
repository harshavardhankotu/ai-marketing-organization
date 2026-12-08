import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.hoisted(() => {
  process.env.DATABASE_PATH = ':memory:';
});

import { getDb, closeDb } from '../../src/db/client.js';
import { InstagramBusinessAdapter } from '../../src/integrations/instagram-business-adapter.js';
import { YouTubeShortsUploader, YOUTUBE_UPLOAD_UNITS } from '../../src/integrations/youtube-shorts-uploader.js';
import { UnifiedQuotaService } from '../../src/quota/unified-quota-service.js';
import { AutonomousDealDiscoveryEngine } from '../../src/commission/autonomous-deal-discovery-engine.js';

describe('PR #110 — Instagram 3-Step Container Polling, Durable Tracking & YouTube Shorts Uploader', () => {
  const originalEnv = { ...process.env };

  beforeEach(() => {
    closeDb();
    getDb();
    InstagramBusinessAdapter.resetInstance();
    YouTubeShortsUploader.resetInstance();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it('polls Instagram container status IN_PROGRESS -> FINISHED before media_publish and persists durable container state', async () => {
    process.env.INSTAGRAM_ACCESS_TOKEN = 'ig_test_token_123456';
    process.env.INSTAGRAM_USER_ID = '17841400000001';

    let pollCount = 0;
    const calls: string[] = [];
    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      calls.push(`${init?.method || 'GET'} ${url}`);
      if (url.endsWith('/media')) {
        return new Response(JSON.stringify({ id: 'creation_110' }), { status: 200 });
      }
      if (url.includes('/creation_110?fields=status_code,status')) {
        pollCount++;
        const status_code = pollCount === 1 ? 'IN_PROGRESS' : 'FINISHED';
        return new Response(JSON.stringify({ id: 'creation_110', status_code }), { status: 200 });
      }
      if (url.endsWith('/media_publish')) {
        return new Response(JSON.stringify({ id: 'media_published_110' }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    const adapter = InstagramBusinessAdapter.getInstance({ fetchFn: mockFetch });
    const result = await adapter.publishDealToInstagram(
      {
        id: 'deal_ig_poll_test',
        title: 'boAt Rockerz 550 ANC Headphones',
        merchant: 'boAt Lifestyle',
        currentPriceINR: 1499,
        referencePriceINR: 4999,
        imageUrl: 'https://cdn.example.com/boat.jpg',
        productVerified: true,
        socialMediaPublishersAllowed: true
      },
      { statusPollIntervalMs: 0, statusPollMaxAttempts: 4 }
    );

    expect(result.ok).toBe(true);
    expect(result.creationId).toBe('creation_110');
    expect(result.mediaId).toBe('media_published_110');
    expect(result.containerStatus).toBe('FINISHED');
    expect(pollCount).toBe(2);
    expect(calls.length).toBe(4);

    const row = getDb()
      .prepare(`SELECT payload_json FROM durable_events WHERE id = 'ig_container_creation_110'`)
      .get() as any;
    expect(row).toBeTruthy();
    const parsed = JSON.parse(row.payload_json);
    expect(parsed.status).toBe('PUBLISHED');
    expect(parsed.mediaId).toBe('media_published_110');
  });

  it('aborts media_publish when Instagram container reports ERROR', async () => {
    process.env.INSTAGRAM_ACCESS_TOKEN = 'ig_test_token_123456';
    process.env.INSTAGRAM_USER_ID = '17841400000001';

    const mockFetch = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.endsWith('/media')) {
        return new Response(JSON.stringify({ id: 'creation_err_1' }), { status: 200 });
      }
      if (url.includes('/creation_err_1?fields=status_code,status')) {
        return new Response(JSON.stringify({ id: 'creation_err_1', status_code: 'ERROR' }), { status: 200 });
      }
      throw new Error(`Unexpected call to ${url}`);
    }) as unknown as typeof fetch;

    const adapter = InstagramBusinessAdapter.getInstance({ fetchFn: mockFetch });
    const result = await adapter.publishDealToInstagram(
      {
        id: 'deal_ig_err_test',
        title: 'Noise Airwave Max Headphones',
        merchant: 'Noise',
        currentPriceINR: 1799,
        imageUrl: 'https://cdn.example.com/noise.jpg',
        productVerified: true,
        socialMediaPublishersAllowed: true
      },
      { statusPollIntervalMs: 0 }
    );

    expect(result.ok).toBe(false);
    expect(result.reason).toContain('MEDIA_CONTAINER_NOT_READY: ERROR');
    expect(mockFetch).toHaveBeenCalledTimes(2);
  });

  it('omits Amazon.in copy in Instagram Comment-to-DM reply for non-Amazon deals', async () => {
    vi.spyOn(AutonomousDealDiscoveryEngine.getInstance(), 'getEligiblePublicDeals').mockResolvedValue({
      deals: [
        {
          id: 'deal_asaya_non_amz',
          title: 'World of Asaya Serum',
          merchant: 'World of Asaya',
          currentPriceINR: 399,
          affiliateNetwork: 'CUELINKS',
          socialMediaPublishersAllowed: true
        } as any
      ],
      source: 'LOCAL_SQLITE',
      totalCount: 1
    });

    const adapter = InstagramBusinessAdapter.getInstance();
    const reply = await adapter.buildCommentOrDmReply('DEAL');
    expect(reply.triggered).toBe(true);
    expect(reply.replyText).toContain('Official Store Offer:');
    expect(reply.replyText).not.toContain('Amazon.in');
  });

  it('blocks disallowed YouTube Shorts deals and uploads permitted Shorts with quota ledger accounting', async () => {
    const uploader = YouTubeShortsUploader.getInstance();
    expect(uploader.getStatus().status).toBe('NOT_WIRED_NO_RENDERER_OR_ROUTE');
    expect(uploader.getStatus().oauthCredentialsPresent).toBe(false);

    const blocked = await uploader.uploadShort({
      deal: {
        id: 'deal_dot_key',
        title: 'Dot & Key Moisturizer',
        merchant: 'Dot & Key',
        currentPriceINR: 495,
        socialMediaPublishersAllowed: false
      },
      videoBytes: new Uint8Array([1, 2, 3])
    });
    expect(blocked.uploaded).toBe(false);
    expect(blocked.blocked).toBe(true);
    expect(blocked.reason).toBe('SOCIAL_MEDIA_PUBLISHER_NOT_ALLOWED');

    process.env.YOUTUBE_CLIENT_ID = 'yt_client_id_live_110';
    process.env.YOUTUBE_CLIENT_SECRET = 'yt_client_secret_live_110';
    process.env.YOUTUBE_REFRESH_TOKEN = 'yt_refresh_token_live_110';
    expect(uploader.getStatus().status).toBe('NOT_WIRED_NO_RENDERER_OR_ROUTE');
    expect(uploader.getStatus().oauthCredentialsPresent).toBe(true);

    const mockFetch = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === 'https://oauth2.googleapis.com/token') {
        return new Response(JSON.stringify({ access_token: 'yt_access_live_1', expires_in: 3600 }), { status: 200 });
      }
      if (url.includes('upload_id=abc123') && init?.method === 'PUT') {
        return new Response(JSON.stringify({ id: 'yt_vid_110' }), { status: 200 });
      }
      if (url.startsWith('https://www.googleapis.com/upload/youtube/v3/videos')) {
        return new Response(null, {
          status: 200,
          headers: { location: 'https://www.googleapis.com/upload/youtube/v3/videos?upload_id=abc123' }
        });
      }
      return new Response('{}', { status: 404 });
    }) as unknown as typeof fetch;

    const okRes = await uploader.uploadShort(
      {
        deal: {
          id: 'deal_asaya_yt_1',
          title: 'Asaya 10% Niacinamide Serum',
          slug: 'asaya-niacinamide-serum',
          merchant: 'World of Asaya',
          currentPriceINR: 399,
          referencePriceINR: 599,
          socialMediaPublishersAllowed: true,
          category: 'Skincare & Beauty'
        },
        videoBytes: new Uint8Array([10, 20, 30, 40])
      },
      { fetchFn: mockFetch }
    );

    expect(okRes.reason).toBeUndefined();
    expect(okRes.uploaded).toBe(true);
    expect(okRes.videoId).toBe('yt_vid_110');
    expect(okRes.videoUrl).toBe('https://www.youtube.com/shorts/yt_vid_110');
    expect(okRes.quotaUnitsReserved).toBe(YOUTUBE_UPLOAD_UNITS);

    const ledger = await UnifiedQuotaService.getInstance().getAllProviderQuotaStatus();
    expect(ledger.youtube_upload.used).toBe(YOUTUBE_UPLOAD_UNITS);
    expect(ledger.youtube_upload.remaining).toBe(100 - YOUTUBE_UPLOAD_UNITS);

    const row = getDb()
      .prepare(`SELECT payload_json FROM durable_events WHERE id = 'yt_short_deal_asaya_yt_1_yt_vid_110'`)
      .get() as any;
    expect(row).toBeTruthy();
  });
});
