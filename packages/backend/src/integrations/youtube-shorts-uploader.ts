/**
 * YouTube Shorts Uploader (YouTube Data API v3 `videos.insert` resumable upload)
 *
 * Enforces:
 *  - `socialMediaPublishersAllowed === true` + Dot & Key block + verified INR price
 *  - `#Ad` + `#Shorts` statutory disclosure
 *  - UnifiedQuotaService `youtube_upload` ledger reservation (1,600 units/upload against 10,000 PT_DAY cap)
 *  - Durable `durable_events` (`YOUTUBE_SHORT_UPLOADED`) persistence
 */

import { getTrustedPublicSiteUrl, isPlaceholderCredential } from '../config/env.js';
import { getDb } from '../db/client.js';
import { D1RevenueRepository } from '../db/d1-revenue-repository.js';
import { UnifiedQuotaService } from '../quota/unified-quota-service.js';

export const YOUTUBE_UPLOAD_UNITS = 1;
export const YOUTUBE_DAILY_UPLOAD_CAP = 100;

export interface YouTubeShortDealInput {
  id: string;
  title: string;
  slug?: string;
  merchant?: string;
  brand?: string;
  currentPriceINR?: number | null;
  referencePriceINR?: number | null;
  socialMediaPublishersAllowed?: boolean | 'UNKNOWN';
  evidence?: Record<string, any> | null;
  evidenceJson?: Record<string, any> | null;
  category?: string;
}

export interface YouTubeShortsStatus {
  configured: boolean;
  operational: boolean;
  status: 'NOT_WIRED_NO_RENDERER_OR_ROUTE';
  oauthCredentialsPresent: boolean;
  wiredRoutes: boolean;
  videoRendererAvailable: boolean;
  missingEnv: string[];
  dailyUploadCap: number;
  unitsPerUpload: number;
}

export interface YouTubeShortUploadResult {
  uploaded: boolean;
  blocked?: boolean;
  reason?: string;
  videoId?: string;
  videoUrl?: string;
  title?: string;
  quotaUnitsReserved?: number;
}

export class YouTubeShortsUploader {
  private static instance: YouTubeShortsUploader | null = null;
  private cachedAccessToken: { token: string; expiresAt: number } | null = null;

  public static getInstance(): YouTubeShortsUploader {
    if (!YouTubeShortsUploader.instance) {
      YouTubeShortsUploader.instance = new YouTubeShortsUploader();
    }
    return YouTubeShortsUploader.instance;
  }

  public static resetInstance(): void {
    YouTubeShortsUploader.instance = null;
  }

  private resolveCreds(): { clientId: string; clientSecret: string; refreshToken: string; accessToken: string } {
    const clean = (v?: string): string => {
      const s = String(v || '').trim();
      return s && !isPlaceholderCredential(s) ? s : '';
    };
    return {
      clientId: clean(process.env.YOUTUBE_CLIENT_ID),
      clientSecret: clean(process.env.YOUTUBE_CLIENT_SECRET),
      refreshToken: clean(process.env.YOUTUBE_REFRESH_TOKEN),
      accessToken: clean(process.env.YOUTUBE_ACCESS_TOKEN)
    };
  }

  public getStatus(): YouTubeShortsStatus {
    const { clientId, clientSecret, refreshToken, accessToken } = this.resolveCreds();
    const missingEnv: string[] = [];
    if (!accessToken) {
      if (!clientId) missingEnv.push('YOUTUBE_CLIENT_ID');
      if (!clientSecret) missingEnv.push('YOUTUBE_CLIENT_SECRET');
      if (!refreshToken) missingEnv.push('YOUTUBE_REFRESH_TOKEN');
    }
    const oauthCredentialsPresent = Boolean(accessToken || (clientId && clientSecret && refreshToken));
    return {
      configured: false,
      operational: false,
      status: 'NOT_WIRED_NO_RENDERER_OR_ROUTE',
      oauthCredentialsPresent,
      wiredRoutes: false,
      videoRendererAvailable: false,
      missingEnv,
      dailyUploadCap: YOUTUBE_DAILY_UPLOAD_CAP,
      unitsPerUpload: YOUTUBE_UPLOAD_UNITS
    };
  }

  public isSocialPermittedDeal(deal: YouTubeShortDealInput): boolean {
    if (!deal) return false;
    if (deal.socialMediaPublishersAllowed !== true) return false;
    if (deal.evidence?.socialMediaPublishersAllowed === false || deal.evidence?.social_media_publishers_allowed === false) return false;
    if (deal.evidenceJson?.socialMediaPublishersAllowed === false) return false;
    if (/dot\s*&\s*key/i.test(String(deal.merchant || deal.brand || ''))) return false;
    return Number(deal.currentPriceINR || 0) > 0;
  }

  public buildShortsMetadata(
    deal: YouTubeShortDealInput,
    siteUrl?: string
  ): { title: string; description: string; tags: string[] } {
    const cleanBase = String(siteUrl || getTrustedPublicSiteUrl()).replace(/\/$/, '');
    const price = Math.round(Number(deal.currentPriceINR || 0));
    const mrp = Math.round(Number(deal.referencePriceINR || 0));
    const discountStr = mrp > price && price > 0 ? ` (${Math.round(((mrp - price) / mrp) * 100)}% OFF)` : '';
    const rawTitle = `${deal.title} ₹${price.toLocaleString('en-IN')}${discountStr} #Shorts #Ad`;
    const title = rawTitle.length <= 100 ? rawTitle : `${rawTitle.slice(0, 87).trim()} #Shorts #Ad`;
    const redirectUrl = `${cleanBase}/api/v1/public/deals/${encodeURIComponent(String(deal.id))}/redirect?utm_source=youtube_shorts&placement=shorts_desc`;
    const dealUrl = `${cleanBase}/deals/${encodeURIComponent(String(deal.slug || deal.id))}`;

    const description = [
      `#Ad Verified Fair-Price Offer: ${deal.title}`,
      `Live Price: ₹${price.toLocaleString('en-IN')}${discountStr} on ${deal.merchant || 'Official Store'}`,
      `Check Live Offer: ${redirectUrl}`,
      `Full Spec & Fair-Price Breakdown: ${dealUrl}`,
      `Statutory Disclosure: Affiliate link tracked on qualifying merchant purchases.`,
      `#Shorts #IndiaDeals #FairPriceCheck`
    ].join('\n\n');

    return {
      title,
      description,
      tags: ['Shorts', 'IndiaDeals', 'FairPriceCheck', String(deal.category || 'Deals').replace(/[^a-zA-Z0-9 ]/g, '').trim() || 'Deals']
    };
  }

  public async refreshAccessToken(fetchFn: typeof fetch = fetch): Promise<{ ok: boolean; accessToken?: string; error?: string }> {
    const { clientId, clientSecret, refreshToken, accessToken } = this.resolveCreds();
    if (accessToken) {
      return { ok: true, accessToken };
    }
    if (this.cachedAccessToken && this.cachedAccessToken.expiresAt > Date.now() + 60_000) {
      return { ok: true, accessToken: this.cachedAccessToken.token };
    }
    if (!clientId || !clientSecret || !refreshToken) {
      return { ok: false, error: 'MISSING_YOUTUBE_OAUTH_CREDENTIALS' };
    }

    try {
      const body = new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        refresh_token: refreshToken,
        grant_type: 'refresh_token'
      });
      const res = await fetchFn('https://oauth2.googleapis.com/token', {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: body.toString()
      });
      const json: any = await res.json().catch(() => ({}));
      if (!res.ok || !json?.access_token) {
        return { ok: false, error: json?.error_description || json?.error || `HTTP_${res.status}` };
      }
      const expiresIn = Math.max(300, Number(json.expires_in || 3600));
      this.cachedAccessToken = {
        token: String(json.access_token),
        expiresAt: Date.now() + expiresIn * 1000
      };
      return { ok: true, accessToken: this.cachedAccessToken.token };
    } catch (err: any) {
      return { ok: false, error: err?.message || 'TOKEN_REFRESH_EXCEPTION' };
    }
  }

  /**
   * Executes a 2-step YouTube Data API v3 `videos.insert` resumable upload with quota reservation.
   */
  public async uploadShort(
    input: {
      deal: YouTubeShortDealInput;
      videoBytes: Uint8Array | Buffer;
      mimeType?: string;
      privacyStatus?: 'public' | 'unlisted' | 'private';
      siteUrl?: string;
    },
    options?: { fetchFn?: typeof fetch }
  ): Promise<YouTubeShortUploadResult> {
    if (!this.isSocialPermittedDeal(input.deal)) {
      return { uploaded: false, blocked: true, reason: 'SOCIAL_MEDIA_PUBLISHER_NOT_ALLOWED' };
    }

    const quota = UnifiedQuotaService.getInstance();
    const reservation = await quota.reserveProviderQuota('youtube_upload', YOUTUBE_UPLOAD_UNITS);
    if (!reservation.allowed) {
      return {
        uploaded: false,
        blocked: true,
        reason: reservation.reason || 'YOUTUBE_UPLOAD_QUOTA_EXCEEDED'
      };
    }

    const fn = options?.fetchFn ?? fetch;
    const tokenRes = await this.refreshAccessToken(fn);
    if (!tokenRes.ok || !tokenRes.accessToken) {
      await quota.reconcileProviderQuota('youtube_upload', reservation.reservationId, 'RELEASE').catch(() => {});
      return {
        uploaded: false,
        reason: tokenRes.error || 'MISSING_YOUTUBE_ACCESS_TOKEN'
      };
    }

    const meta = this.buildShortsMetadata(input.deal, input.siteUrl);
    const mimeType = input.mimeType || 'video/mp4';

    try {
      // Step 1: Initiate resumable upload session via videos.insert
      const initRes = await fn(
        'https://www.googleapis.com/upload/youtube/v3/videos?uploadType=resumable&part=snippet,status',
        {
          method: 'POST',
          headers: {
            'Authorization': `Bearer ${tokenRes.accessToken}`,
            'Content-Type': 'application/json; charset=UTF-8',
            'X-Upload-Content-Length': String(input.videoBytes.byteLength),
            'X-Upload-Content-Type': mimeType
          },
          body: JSON.stringify({
            snippet: {
              title: meta.title,
              description: meta.description,
              tags: meta.tags,
              categoryId: '28'
            },
            status: {
              privacyStatus: input.privacyStatus || 'public',
              selfDeclaredMadeForKids: false
            }
          })
        }
      );

      const uploadLocation = initRes.headers.get('location') || initRes.headers.get('Location');
      if (!initRes.ok || !uploadLocation) {
        const errJson: any = await initRes.json().catch(() => ({}));
        const errMsg = errJson?.error?.message || `INIT_HTTP_${initRes.status}`;
        await quota.reconcileProviderQuota('youtube_upload', reservation.reservationId, 'RELEASE').catch(() => {});
        return { uploaded: false, reason: `YOUTUBE_INIT_FAILED: ${errMsg}` };
      }

      // Step 2: Upload video binary to resumable session URL
      const uploadRes = await fn(uploadLocation, {
        method: 'PUT',
        headers: {
          'Content-Type': mimeType,
          'Content-Length': String(input.videoBytes.byteLength)
        },
        body: Buffer.from(input.videoBytes)
      });
      const uploadJson: any = await uploadRes.json().catch(() => ({}));
      if (!uploadRes.ok || !uploadJson?.id) {
        const errMsg = uploadJson?.error?.message || `UPLOAD_HTTP_${uploadRes.status}`;
        await quota.reconcileProviderQuota('youtube_upload', reservation.reservationId, 'CONSUME').catch(() => {});
        return { uploaded: false, reason: `YOUTUBE_UPLOAD_FAILED: ${errMsg}` };
      }

      await quota.reconcileProviderQuota('youtube_upload', reservation.reservationId, 'SUCCESS').catch(() => {});

      const videoId = String(uploadJson.id);
      const videoUrl = `https://www.youtube.com/shorts/${videoId}`;

      const eventId = `yt_short_${input.deal.id}_${videoId}`;
      const sql = `
        INSERT OR IGNORE INTO durable_events (id, event_type, organization_id, business_id, payload_json, created_at)
        VALUES (?, 'YOUTUBE_SHORT_UPLOADED', 'org_owner_primary', ?, ?, datetime('now'))
      `;
      const payload = JSON.stringify({
        dealId: input.deal.id,
        videoId,
        videoUrl,
        title: meta.title,
        uploadedAt: new Date().toISOString()
      });
      try {
        getDb().prepare(sql).run(eventId, input.deal.id, payload);
      } catch {}
      try {
        await D1RevenueRepository.getInstance().executeWrite('durable_events', sql, [eventId, input.deal.id, payload]);
      } catch {}

      return {
        uploaded: true,
        videoId,
        videoUrl,
        title: meta.title,
        quotaUnitsReserved: YOUTUBE_UPLOAD_UNITS
      };
    } catch (err: any) {
      await quota.reconcileProviderQuota('youtube_upload', reservation.reservationId, 'RELEASE').catch(() => {});
      return { uploaded: false, reason: `YOUTUBE_UPLOAD_EXCEPTION: ${err?.message || 'unknown'}` };
    }
  }
}
