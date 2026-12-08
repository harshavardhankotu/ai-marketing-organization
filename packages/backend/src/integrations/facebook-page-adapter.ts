import { evaluateSocialDealEligibility } from '@ai-marketing/shared';
import { getTrustedPublicSiteUrl, isPlaceholderCredential } from '../config/env.js';

export interface FacebookPagePublishResult {
  posted: boolean;
  status: 'SENT' | 'NOT_CONFIGURED' | 'BLOCKED_POLICY' | 'FAILED_RETRYABLE' | 'FAILED_DETERMINISTIC';
  postId?: string;
  reason?: string;
}

export interface FacebookPageValidationResult {
  configured: boolean;
  authenticated: boolean;
  canPublish: boolean;
  pageId: string | null;
  pageName: string | null;
  tasks: string[];
  reason?: string;
}

export class FacebookPageAdapter {
  private static instance: FacebookPageAdapter | null = null;

  public static getInstance(): FacebookPageAdapter {
    if (!FacebookPageAdapter.instance) {
      FacebookPageAdapter.instance = new FacebookPageAdapter();
    }
    return FacebookPageAdapter.instance;
  }

  public static resetInstance(): void {
    FacebookPageAdapter.instance = null;
  }

  public getPageId(): string {
    const raw = (process.env.FACEBOOK_PAGE_ID || '').trim();
    return raw && !isPlaceholderCredential(raw) ? raw : '';
  }

  public getPageAccessToken(): string {
    const raw = (process.env.FACEBOOK_PAGE_ACCESS_TOKEN || '').trim();
    return raw && !isPlaceholderCredential(raw) ? raw : '';
  }

  public isConfigured(): boolean {
    return Boolean(this.getPageId() && this.getPageAccessToken());
  }

  private redactToken(text: string, token: string): string {
    if (!token) return String(text || '');
    return String(text || '').split(token).join('[REDACTED]');
  }

  public async validatePageTokenAndPermissions(options?: {
    fetchFn?: typeof fetch;
  }): Promise<FacebookPageValidationResult> {
    const pageId = this.getPageId();
    const token = this.getPageAccessToken();
    if (!pageId || !token) {
      return {
        configured: false,
        authenticated: false,
        canPublish: false,
        pageId: pageId || null,
        pageName: null,
        tasks: [],
        reason: 'NOT_CONFIGURED'
      };
    }

    const fetchFn = options?.fetchFn || fetch;
    const version = (process.env.FACEBOOK_GRAPH_API_VERSION || 'v27.0').trim();
    const url = `https://graph.facebook.com/${version}/${encodeURIComponent(pageId)}?fields=id,name,tasks&access_token=${encodeURIComponent(token)}`;
    try {
      const res = await fetchFn(url, { method: 'GET' });
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok || data?.error) {
        return {
          configured: true,
          authenticated: false,
          canPublish: false,
          pageId,
          pageName: null,
          tasks: [],
          reason: this.redactToken(data?.error?.message || `HTTP ${res.status}`, token)
        };
      }
      const tasks: string[] = Array.isArray(data?.tasks) ? data.tasks.map(String) : [];
      const canPublish = tasks.includes('CREATE_CONTENT');
      return {
        configured: true,
        authenticated: true,
        canPublish,
        pageId: String(data?.id || pageId),
        pageName: data?.name ? String(data.name) : null,
        tasks,
        ...(!canPublish ? { reason: 'MISSING_CREATE_CONTENT_TASK' } : {})
      };
    } catch (err: any) {
      return {
        configured: true,
        authenticated: false,
        canPublish: false,
        pageId,
        pageName: null,
        tasks: [],
        reason: this.redactToken(err?.message || 'NETWORK_ERROR', token)
      };
    }
  }

  public async publishDealPost(
    deal: any,
    options?: { siteUrl?: string; hookText?: string; fetchFn?: typeof fetch }
  ): Promise<FacebookPagePublishResult> {
    const pageId = this.getPageId();
    const token = this.getPageAccessToken();
    if (!pageId || !token) {
      return { posted: false, status: 'NOT_CONFIGURED', reason: 'NOT_CONFIGURED' };
    }

    const socialCheck = evaluateSocialDealEligibility(deal);
    if (!socialCheck.allowed) {
      return { posted: false, status: 'BLOCKED_POLICY', reason: socialCheck.reason || 'SOCIAL_MEDIA_PUBLISHER_NOT_ALLOWED' };
    }

    const cleanBase = String(options?.siteUrl || getTrustedPublicSiteUrl()).replace(/\/$/, '');
    const price = Math.round(Number(deal.currentPriceINR || 0));
    const trackedUrl = `${cleanBase}/api/v1/public/deals/${encodeURIComponent(String(deal.id))}/redirect?utm_source=facebook&placement=fb_page_post`;
    const hook = (options?.hookText || deal.buyerFitSummary || '').trim();
    const message = [
      `🔥 ${deal.title}`,
      `💰 ₹${price.toLocaleString('en-IN')} on ${deal.merchant || 'Official Store'}`,
      hook ? `✅ ${hook}` : '',
      `🔗 Check live price: ${trackedUrl}`,
      `#Ad Statutory Disclosure: Verified partner affiliate link. We may earn a commission on qualifying purchases.`
    ].filter(Boolean).join('\n\n');

    const fetchFn = options?.fetchFn || fetch;
    const version = (process.env.FACEBOOK_GRAPH_API_VERSION || 'v27.0').trim();
    const hasImage = typeof deal.imageUrl === 'string' && /^https?:\/\//i.test(deal.imageUrl);
    const endpoint = hasImage
      ? `https://graph.facebook.com/${version}/${encodeURIComponent(pageId)}/photos`
      : `https://graph.facebook.com/${version}/${encodeURIComponent(pageId)}/feed`;

    const payload = hasImage
      ? { url: deal.imageUrl, caption: message, access_token: token }
      : { message, link: trackedUrl, access_token: token };

    try {
      const res = await fetchFn(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload)
      });
      const data: any = await res.json().catch(() => ({}));
      if (!res.ok || data?.error) {
        const isDeterministic = res.status >= 400 && res.status < 500 && res.status !== 429;
        return {
          posted: false,
          status: isDeterministic ? 'FAILED_DETERMINISTIC' : 'FAILED_RETRYABLE',
          reason: this.redactToken(data?.error?.message || `HTTP ${res.status}`, token)
        };
      }

      const postId = String(data?.post_id || data?.id || '').trim() || undefined;
      return { posted: true, status: 'SENT', postId };
    } catch (err: any) {
      return {
        posted: false,
        status: 'FAILED_RETRYABLE',
        reason: this.redactToken(err?.message || 'NETWORK_ERROR', token)
      };
    }
  }
}
