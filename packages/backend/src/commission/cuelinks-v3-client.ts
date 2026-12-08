/**
 * Cuelinks V3 Monetization API & MCP Client
 * Official Documentation: https://developers.cuelinks.com/docs
 * Authentication: Authorization: Token <API_KEY>
 * Strict error handling, SSRF defense, retry backoff, and idempotent sub-ID mapping.
 */

import { DealSsrfGuard } from './deal-ssrf-guard.js';
import {
  CuelinksCampaign,
  CuelinksOffer,
  CuelinksLinkConvertRequest,
  CuelinksLinkConvertResponse,
  CuelinksChannel,
  CuelinksTransaction,
  CuelinksReport,
  CuelinksCategory,
  CuelinksCountry,
  CuelinksPingResponse,
  CuelinksPingResult,
  CuelinksPingPublisher,
  CuelinksPingApiKey,
  CUELINKS_STANDARD_SCOPES,
  CUELINKS_REQUIRED_SCOPES,
  CuelinksPerformanceReportItem,
  CuelinksPerformanceTotals,
  CuelinksPerformanceReportResponse
} from './cuelinks-v3-types.js';

export class CuelinksApiError extends Error {
  public readonly code:
    | 'CUELINKS_UNAUTHORIZED'
    | 'CUELINKS_FORBIDDEN'
    | 'CUELINKS_UNPROCESSABLE_ENTITY'
    | 'CUELINKS_RATE_LIMITED'
    | 'CUELINKS_SERVER_ERROR'
    | 'CUELINKS_API_ERROR'
    | 'CUELINKS_UNCONFIGURED'
    | 'CUELINKS_TIMEOUT'
    | 'CUELINKS_INVALID_URL'
    | 'CUELINKS_UNSCOPED_REPORT_BLOCKED';
  public readonly statusCode: number;

  constructor(
    code:
      | 'CUELINKS_UNAUTHORIZED'
      | 'CUELINKS_FORBIDDEN'
      | 'CUELINKS_UNPROCESSABLE_ENTITY'
      | 'CUELINKS_RATE_LIMITED'
      | 'CUELINKS_SERVER_ERROR'
      | 'CUELINKS_API_ERROR'
      | 'CUELINKS_UNCONFIGURED'
      | 'CUELINKS_TIMEOUT'
      | 'CUELINKS_INVALID_URL'
      | 'CUELINKS_UNSCOPED_REPORT_BLOCKED',
    message: string,
    statusCode: number = 0
  ) {
    super(`${code}: ${message}`);
    this.name = 'CuelinksApiError';
    this.code = code;
    this.statusCode = statusCode;
    Object.setPrototypeOf(this, CuelinksApiError.prototype);
  }
}

export interface CuelinksClientOptions {
  apiKey?: string;
  baseUrl?: string;
  fetchFn?: typeof fetch;
  timeoutMs?: number;
  maxRetries?: number;
}

export class CuelinksV3Client {
  private static instance: CuelinksV3Client | null = null;
  private apiKey: string;
  private baseUrl: string;
  private fetchFn: typeof fetch;
  private timeoutMs: number;
  private maxRetries: number;

  constructor(options?: CuelinksClientOptions) {
    this.apiKey = options?.apiKey ?? (process.env.CUELINKS_API_KEY || process.env.CUELINKS_TOKEN || '').trim();
    this.baseUrl = (options?.baseUrl ?? 'https://developers.cuelinks.com/pub_api/v3').replace(/\/$/, '');
    this.fetchFn = options?.fetchFn ?? fetch;
    this.timeoutMs = options?.timeoutMs ?? 15000;
    this.maxRetries = options?.maxRetries ?? (process.env.NODE_ENV === 'test' ? 1 : 3);
  }

  public static getInstance(options?: CuelinksClientOptions): CuelinksV3Client {
    if (!CuelinksV3Client.instance || options) {
      CuelinksV3Client.instance = new CuelinksV3Client(options);
    }
    return CuelinksV3Client.instance;
  }

  public static resetInstance(): void {
    CuelinksV3Client.instance = null;
  }

  public isConfigured(): boolean {
    return this.apiKey.length > 0;
  }

  public getTimeoutMs(): number {
    return this.timeoutMs;
  }

  private getDeadlineRequestOptions(
    deadlineMs?: number,
    signal?: AbortSignal
  ): { timeoutMs?: number; maxRetries?: number; signal?: AbortSignal } {
    if (signal?.aborted) {
      throw new CuelinksApiError(
        'CUELINKS_TIMEOUT',
        'Cuelinks request aborted before dispatch',
        408
      );
    }
    if (typeof deadlineMs !== 'number' || !Number.isFinite(deadlineMs)) {
      return signal ? { signal } : {};
    }
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs < 50) {
      throw new CuelinksApiError(
        'CUELINKS_TIMEOUT',
        `Cuelinks deadline exhausted before dispatch (${Math.floor(remainingMs)}ms remaining)`,
        408
      );
    }
    return {
      timeoutMs: Math.max(50, Math.min(this.timeoutMs, Math.floor(remainingMs))),
      maxRetries: 0,
      ...(signal ? { signal } : {})
    };
  }

  private getHeaders(): Record<string, string> {
    return {
      'Authorization': `Token ${this.apiKey}`,
      'Accept': 'application/json',
      'Content-Type': 'application/json',
      'User-Agent': 'ai-marketing-organization-cuelinks/1.0'
    };
  }

  /**
   * Redacts sensitive tokens, API keys, and authorization headers from strings.
   * Enforces zero secret leakage across all logs and error messages.
   */
  private redactSecrets(text: string): string {
    if (!text || typeof text !== 'string') return '';
    let sanitized = text;
    if (this.apiKey && this.apiKey.length > 0) {
      sanitized = sanitized.split(this.apiKey).join('[REDACTED]');
    }
    sanitized = sanitized
      .replace(/Token\s+[A-Za-z0-9_\-\.]+/gi, 'Token [REDACTED]')
      .replace(/Bearer\s+[A-Za-z0-9_\-\.]+/gi, 'Bearer [REDACTED]')
      .replace(/(api[-_]?key|token|secret|password|authorization)["']?\s*[:=]\s*["']?[^"',\s}]+/gi, '$1=[REDACTED]');
    return sanitized;
  }

  private async raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal, timeoutMs: number, endpoint: string): Promise<T> {
    if (signal.aborted) {
      const abortErr = new Error(`Request to ${endpoint} aborted after ${timeoutMs}ms`);
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    return await new Promise<T>((resolve, reject) => {
      const onAbort = () => {
        const abortErr = new Error(`Request to ${endpoint} aborted after ${timeoutMs}ms`);
        abortErr.name = 'AbortError';
        reject(abortErr);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      promise.then(
        (val) => {
          signal.removeEventListener('abort', onAbort);
          resolve(val);
        },
        (err) => {
          signal.removeEventListener('abort', onAbort);
          reject(err);
        }
      );
    });
  }

  private async request<T>(
    endpoint: string,
    options: {
      method?: string;
      body?: any;
      query?: Record<string, any>;
      maxRetries?: number;
      timeoutMs?: number;
      signal?: AbortSignal;
    } = {}
  ): Promise<T> {
    if (!this.isConfigured()) {
      throw new CuelinksApiError('CUELINKS_UNCONFIGURED', 'CUELINKS_API_KEY is not set.', 0);
    }

    let urlStr = `${this.baseUrl}${endpoint.startsWith('/') ? '' : '/'}${endpoint}`;
    if (options.query) {
      const sp = new URLSearchParams();
      for (const [k, v] of Object.entries(options.query)) {
        if (v !== undefined && v !== null && v !== '') {
          sp.set(k, String(v));
        }
      }
      const qs = sp.toString();
      if (qs) {
        urlStr += (urlStr.includes('?') ? '&' : '?') + qs;
      }
    }

    const effectiveTimeoutMs =
      typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs)
        ? Math.max(50, Math.floor(options.timeoutMs))
        : this.timeoutMs;
    const maxAttempts =
      typeof options.maxRetries === 'number' && Number.isFinite(options.maxRetries)
        ? Math.max(1, Math.floor(options.maxRetries) + 1)
        : Math.max(1, this.maxRetries);
    let lastError: any = null;

    if (options.signal?.aborted) {
      throw new CuelinksApiError('CUELINKS_TIMEOUT', `Request to ${endpoint} aborted before dispatch`, 408);
    }

    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      if (options.signal?.aborted) {
        throw new CuelinksApiError('CUELINKS_TIMEOUT', `Request to ${endpoint} aborted by caller deadline`, 408);
      }

      const controller = new AbortController();
      const onExternalAbort = () => controller.abort();
      if (options.signal) {
        options.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
      const timeout = setTimeout(() => controller.abort(), effectiveTimeoutMs);

      try {
        const res = await this.raceWithAbort(
          this.fetchFn(urlStr, {
            method: options.method || 'GET',
            headers: this.getHeaders(),
            body: options.body ? JSON.stringify(options.body) : undefined,
            signal: controller.signal
          }),
          controller.signal,
          effectiveTimeoutMs,
          endpoint
        );

        if (!res) {
          throw new CuelinksApiError('CUELINKS_SERVER_ERROR', 'Network returned empty response', 500);
        }

        if (!res.ok) {
          let errBody = '';
          try {
            errBody = await this.raceWithAbort(res.text(), controller.signal, effectiveTimeoutMs, endpoint);
          } catch {}
          const safeBody = this.redactSecrets(errBody);

          if (res.status === 401) {
            throw new CuelinksApiError(
              'CUELINKS_UNAUTHORIZED',
              `Invalid API key or unauthorized token. Status 401: ${safeBody}`,
              401
            );
          }
          if (res.status === 403) {
            throw new CuelinksApiError(
              'CUELINKS_FORBIDDEN',
              `Missing required API scope or forbidden access. Status 403: ${safeBody}`,
              403
            );
          }
          if (res.status === 422) {
            throw new CuelinksApiError(
              'CUELINKS_UNPROCESSABLE_ENTITY',
              `Unprocessable entity or invalid parameters. Status 422: ${safeBody}`,
              422
            );
          }

          // Retryable status codes: 429 & 5xx
          if (res.status === 429 || (res.status >= 500 && res.status <= 599)) {
            if (attempt < maxAttempts - 1 && !options.signal?.aborted) {
              const retryAfterHeader = res.headers?.get ? res.headers.get('retry-after') : null;
              let delayMs = 100 * Math.pow(2, attempt) + Math.random() * 50;
              if (retryAfterHeader) {
                const parsed = parseInt(retryAfterHeader, 10);
                if (!isNaN(parsed) && parsed > 0) {
                  delayMs = Math.min(2000, parsed * 1000);
                }
              }
              await new Promise(r => setTimeout(r, delayMs));
              continue;
            }

            if (res.status === 429) {
              throw new CuelinksApiError(
                'CUELINKS_RATE_LIMITED',
                `Rate limit exceeded. Status 429: ${safeBody}`,
                429
              );
            }
            throw new CuelinksApiError(
              'CUELINKS_SERVER_ERROR',
              `Transient server error. Status ${res.status}: ${safeBody}`,
              res.status
            );
          }

          throw new CuelinksApiError(
            'CUELINKS_API_ERROR',
            `HTTP ${res.status}: ${safeBody}`,
            res.status
          );
        }

        return await this.raceWithAbort(res.json() as Promise<T>, controller.signal, effectiveTimeoutMs, endpoint);
      } catch (err: any) {
        if (err?.name === 'AbortError' || controller.signal.aborted) {
          if (attempt < maxAttempts - 1 && !options.signal?.aborted) {
            await new Promise(r => setTimeout(r, 100));
            continue;
          }
          throw new CuelinksApiError('CUELINKS_TIMEOUT', `Request to ${endpoint} timed out after ${effectiveTimeoutMs}ms`, 408);
        }
        if (err instanceof CuelinksApiError) {
          throw err;
        }
        if (attempt < maxAttempts - 1 && !options.signal?.aborted) {
          await new Promise(r => setTimeout(r, 100));
          continue;
        }
        const safeMessage = this.redactSecrets(err?.message || 'Unknown network error');
        throw new Error(`CUELINKS_NETWORK_ERROR: ${safeMessage}`);
      } finally {
        clearTimeout(timeout);
        if (options.signal) {
          options.signal.removeEventListener('abort', onExternalAbort);
        }
      }
    }

    throw lastError || new Error(`CUELINKS_NETWORK_ERROR: Request failed after ${maxAttempts} attempts`);
  }

  /**
   * Domain safety guard: strictly validates allowed Cuelinks tracking domains.
   * Permitted tracking domains must strictly match:
   *  - clnk.in
   *  - *.clnk.in (strictly valid subdomains of clnk.in)
   *  - linksredirect.com
   *  - *.linksredirect.com (e.g. www.linksredirect.com)
   *
   * Rejects domain spoofing, tricky suffix matches (e.g. fakeclnk.in, clnk.in.attacker.com),
   * non-allowlisted domains, and invalid characters.
   */
  public static isAllowedTrackingDomain(hostname: string): boolean {
    if (!hostname || typeof hostname !== 'string') return false;
    const host = hostname.toLowerCase().trim().replace(/:\d+$/, '');

    // 1. Exact match: clnk.in
    if (host === 'clnk.in') return true;

    // 2. Subdomain of clnk.in (*.clnk.in)
    if (host.endsWith('.clnk.in')) {
      const subdomain = host.slice(0, -'.clnk.in'.length);
      if (
        subdomain.length > 0 &&
        !subdomain.startsWith('.') &&
        !subdomain.endsWith('.') &&
        /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(subdomain)
      ) {
        return true;
      }
      return false;
    }

    // 3. Exact match: linksredirect.com
    if (host === 'linksredirect.com') return true;

    // 4. Subdomain of linksredirect.com (e.g. www.linksredirect.com)
    if (host.endsWith('.linksredirect.com')) {
      const subdomain = host.slice(0, -'.linksredirect.com'.length);
      if (
        subdomain.length > 0 &&
        !subdomain.startsWith('.') &&
        !subdomain.endsWith('.') &&
        /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)*$/.test(subdomain)
      ) {
        return true;
      }
      return false;
    }

    return false;
  }

  /**
   * Validates whether a candidate tracking URL is a valid, safe, and allowlisted tracking URL.
   * Strictly enforces:
   * 1. Protocol must be HTTPS (reject unencrypted plain HTTP)
   * 2. No embedded user credentials (username/password)
   * 3. No non-standard ports
   * 4. Safe public destination under SSRF policy
   * 5. Allowlisted tracking domain (clnk.in, *.clnk.in, linksredirect.com, *.linksredirect.com)
   */
  public static isAllowedTrackingUrl(urlStr: string): boolean {
    if (!urlStr || typeof urlStr !== 'string') return false;
    try {
      const parsed = new URL(urlStr.trim());
      // Enforce HTTPS strictly for affiliate tracking URLs
      if (parsed.protocol !== 'https:') {
        return false;
      }
      // Reject URLs with embedded credentials to prevent credential leaking or user confusion
      if (parsed.username || parsed.password) {
        return false;
      }
      // Reject non-standard ports
      if (parsed.port && parsed.port !== '443' && parsed.port !== '') {
        return false;
      }
      const ssrf = DealSsrfGuard.isSafePublicUrl(urlStr);
      if (!ssrf.safe) {
        return false;
      }
      return CuelinksV3Client.isAllowedTrackingDomain(parsed.hostname);
    } catch {
      return false;
    }
  }

  /**
   * Ping/Validation check using official GET /pub_api/v3/ping endpoint.
   * Parses official publisher identity metadata:
   *   publisher.id, publisher.publisher_id, publisher.currency, publisher.name, publisher.email
   *   api_key.scopes, api_key.last_used_at
   * Crucial rule: Do NOT return the default scope list when the server did not supply scopes.
   * An unknown permission set must remain unknown (or empty / undefined) until validated.
   */
  public async ping(options?: { deadlineMs?: number; signal?: AbortSignal }): Promise<CuelinksPingResult> {
    if (!this.isConfigured()) {
      return { connected: false, message: 'CUELINKS_API_KEY is unset in environment.' };
    }
    try {
      const res = await this.request<any>('/ping', this.getDeadlineRequestOptions(options?.deadlineMs, options?.signal));
      const payload = res?.data || res || {};

      const publisher: CuelinksPingPublisher = payload.publisher || {};
      const apiKey: CuelinksPingApiKey = payload.api_key || {};

      const publisherId = publisher.publisher_id ?? publisher.id ?? payload.publisher_id ?? payload.id;
      const publisherName = publisher.name ?? payload.name;
      const currency = publisher.currency ?? payload.currency;
      const email = publisher.email ?? payload.email;
      const lastUsedAt = apiKey.last_used_at ?? payload.last_used_at;

      // Extract scopes: api_key.scopes prioritized over payload.scopes
      const rawScopes = apiKey.scopes !== undefined ? apiKey.scopes : payload.scopes;
      let scopes: string[] | undefined = undefined;

      if (Array.isArray(rawScopes)) {
        scopes = rawScopes.map((s: any) => String(s).trim()).filter(Boolean);
      } else if (typeof rawScopes === 'string' && rawScopes.trim().length > 0) {
        scopes = rawScopes.split(',').map((s: string) => s.trim()).filter(Boolean);
      }
      // CRUCIAL RULE: Do NOT return CUELINKS_STANDARD_SCOPES when scopes are missing/undefined!
      // Unknown scopes must remain undefined or empty until validated by the server.
      // Strict fail-closed rule: If scopes are missing, empty, or not an array, hasRequiredScopes = false.
      let missingScopes: string[] | undefined = undefined;
      let hasRequiredScopes = false;
      if (Array.isArray(scopes) && scopes.length > 0) {
        missingScopes = CUELINKS_REQUIRED_SCOPES.filter(reqScope => !scopes!.includes(reqScope));
        hasRequiredScopes = missingScopes.length === 0;
      } else {
        missingScopes = [...CUELINKS_REQUIRED_SCOPES];
        hasRequiredScopes = false;
      }

      const isConnected =
        payload.status === 'success' ||
        payload.status === 'ok' ||
        Boolean(publisherId !== undefined && publisherId !== null && publisherId !== '') ||
        Boolean(email) ||
        Boolean(publisher.email || publisher.id || publisher.name) ||
        Boolean(scopes && scopes.length > 0);

      const resolvedPublisher: CuelinksPingPublisher | undefined =
        Object.keys(publisher).length > 0
          ? publisher
          : (publisherId !== undefined || email || publisherName || currency
              ? { id: publisherId, publisher_id: publisherId, name: publisherName, email, currency }
              : undefined);

      const resolvedApiKey: CuelinksPingApiKey | undefined =
        Object.keys(apiKey).length > 0
          ? apiKey
          : (scopes !== undefined || lastUsedAt
              ? { scopes, last_used_at: lastUsedAt }
              : undefined);

      const message = !isConnected
        ? (payload.message || 'Ping returned unsuccessful status or invalid payload')
        : (!hasRequiredScopes && missingScopes && missingScopes.length > 0
            ? (scopes === undefined || scopes.length === 0
                ? 'Cuelinks API key connected, but no scopes reported or verified by provider.'
                : `Cuelinks API key connected, but lacks required scopes: ${missingScopes.join(', ')}`)
            : 'Successfully authenticated with Cuelinks V3 API.');

      return {
        connected: isConnected,
        authorized: isConnected && hasRequiredScopes,
        hasRequiredScopes,
        message,
        publisherId,
        publisher_id: publisherId,
        publisherName,
        currency,
        email,
        scopes,
        missingScopes,
        lastUsedAt,
        publisher: resolvedPublisher,
        apiKey: resolvedApiKey
      };
    } catch (err: any) {
      return { connected: false, authorized: false, hasRequiredScopes: false, message: err.message };
    }
  }

  /**
   * Fetch available reference categories
   */
  public async getCategories(): Promise<CuelinksCategory[]> {
    const res = await this.request<{ data: CuelinksCategory[] }>('/categories');
    return res.data || [];
  }

  /**
   * Fetch available countries
   */
  public async getCountries(): Promise<CuelinksCountry[]> {
    const res = await this.request<{ data: CuelinksCountry[] }>('/countries');
    return res.data || [];
  }

  /**
   * Search campaigns available to the publisher
   * Scope: read:campaigns
   */
  public async searchCampaigns(options?: {
    q?: string;
    access_status?: string;
    category_id?: number | string;
    country_id?: number | string;
    sort?: string;
    order?: 'asc' | 'desc';
    page?: number;
    per_page?: number;
    deadlineMs?: number;
    signal?: AbortSignal;
  }): Promise<{ campaigns: CuelinksCampaign[]; total: number; total_pages?: number; page?: number; next_page?: number | null }> {
    const perPage = Math.min(250, Math.max(1, options?.per_page || 100));
    const res = await this.request<any>('/campaigns', {
      ...this.getDeadlineRequestOptions(options?.deadlineMs, options?.signal),
      query: {
        q: options?.q,
        access_status: options?.access_status,
        category_id: options?.category_id,
        country_id: options?.country_id,
        sort: options?.sort || 'epc_7d',
        order: options?.order || 'desc',
        page: options?.page || 1,
        per_page: perPage
      }
    });

    const rawList = Array.isArray(res?.data)
      ? res.data
      : (Array.isArray(res?.campaigns) ? res.campaigns : (Array.isArray(res) ? res : []));
    const meta = res?.meta || res?.pagination || {};
    const total = meta.total ?? rawList.length;
    const total_pages = meta.total_pages ?? Math.max(1, Math.ceil(total / perPage));

    return {
      campaigns: rawList,
      total,
      total_pages,
      page: meta.page ?? (options?.page || 1),
      next_page: meta.next_page ?? null
    };
  }

  /**
   * Retrieve highest 7-day EPC approved/open campaigns from /pub_api/v3/campaigns.json
   * Scope: read:campaigns
   */
  public async getHighEpcCampaigns(options?: {
    access_status?: 'approved' | 'open' | string;
    country_id?: number | string;
    page?: number;
    per_page?: number;
  }): Promise<{ campaigns: CuelinksCampaign[]; total: number; total_pages?: number; page?: number }> {
    const perPage = Math.min(250, Math.max(1, options?.per_page || 100));
    const page = options?.page || 1;
    const res = await this.request<any>('/campaigns.json', {
      query: {
        access_status: options?.access_status || 'approved',
        country_id: options?.country_id,
        sort: 'epc_7d',
        order: 'desc',
        page,
        per_page: perPage
      }
    });

    const rawList: CuelinksCampaign[] = Array.isArray(res?.campaigns)
      ? res.campaigns
      : (Array.isArray(res?.data) ? res.data : (Array.isArray(res) ? res : []));
    const meta = res?.meta || res?.pagination || {};
    const total = meta.total ?? rawList.length;
    const total_pages = meta.total_pages ?? Math.max(1, Math.ceil(total / perPage));

    return {
      campaigns: rawList,
      total,
      total_pages,
      page: meta.page ?? page
    };
  }

  /**
   * Get single campaign details
   */
  public async getCampaignDetails(
    campaignId: number | string,
    options?: { deadlineMs?: number; signal?: AbortSignal }
  ): Promise<CuelinksCampaign> {
    const res = await this.request<any>(`/campaigns/${campaignId}`, this.getDeadlineRequestOptions(options?.deadlineMs, options?.signal));
    return res?.data || res?.campaign || res;
  }

  /**
   * Request access to restricted campaign
   */
  public async requestCampaignAccess(campaignId: number | string): Promise<{ success: boolean; message: string }> {
    try {
      const res = await this.request<{ message?: string }>(`/campaigns/${campaignId}/request_access`, {
        method: 'POST'
      });
      return { success: true, message: res.message || 'Access requested successfully.' };
    } catch (err: any) {
      return { success: false, message: err.message };
    }
  }

  /**
   * Retrieve current offers and coupons
   * Scope: read:offers
   */
  public async getOffers(options?: {
    campaign_id?: number | string;
    category_id?: number | string;
    q?: string;
    page?: number;
    per_page?: number;
    deadlineMs?: number;
    signal?: AbortSignal;
  }): Promise<{ offers: CuelinksOffer[]; total: number; total_pages?: number; page?: number; next_page?: number | null }> {
    const perPage = Math.min(100, Math.max(1, options?.per_page || 100));
    const res = await this.request<any>('/offers', {
      ...this.getDeadlineRequestOptions(options?.deadlineMs, options?.signal),
      query: {
        campaign_id: options?.campaign_id,
        category_id: options?.category_id,
        q: options?.q,
        page: options?.page || 1,
        per_page: perPage
      }
    });

    const rawOffers = Array.isArray(res?.data)
      ? res.data
      : (Array.isArray(res?.offers) ? res.offers : (Array.isArray(res) ? res : []));
    const meta = res?.meta || res?.pagination || {};
    const total = meta.total ?? rawOffers.length;
    const total_pages = meta.total_pages ?? Math.max(1, Math.ceil(total / perPage));

    return {
      offers: rawOffers,
      total,
      total_pages,
      page: meta.page ?? (options?.page || 1),
      next_page: meta.next_page ?? null
    };
  }

  /**
   * Retrieve active, non-expired live daily offers from /pub_api/v3/offers.json
   * scoped to the publisher channel (defaults to CUELINKS_CHANNEL_ID or '331585').
   * Scope: read:offers
   */
  public async getLiveOffers(options?: {
    channel_id?: number | string;
    campaign_id?: number | string;
    category_id?: number | string;
    q?: string;
    page?: number;
    per_page?: number;
    includeExpired?: boolean;
    deadlineMs?: number;
    signal?: AbortSignal;
  }): Promise<{ offers: CuelinksOffer[]; total: number; total_pages?: number; page?: number; next_page?: number | null; channelId: string }> {
    const channelId = String(options?.channel_id ?? (process.env.CUELINKS_CHANNEL_ID || '331585')).trim() || '331585';
    const perPage = Math.min(100, Math.max(1, options?.per_page || 100));
    const page = options?.page || 1;
    const res = await this.request<any>('/offers.json', {
      ...this.getDeadlineRequestOptions(options?.deadlineMs, options?.signal),
      query: {
        channel_id: channelId,
        status: 'live',
        sort_column: 'id',
        sort_direction: 'desc',
        campaign_id: options?.campaign_id,
        category_id: options?.category_id,
        q: options?.q,
        page,
        per_page: perPage
      }
    });

    const rawOffers: CuelinksOffer[] = Array.isArray(res?.offers)
      ? res.offers
      : (Array.isArray(res?.data) ? res.data : (Array.isArray(res) ? res : []));

    const nowMs = Date.now();
    const activeOffers = options?.includeExpired
      ? rawOffers
      : rawOffers.filter((offer: CuelinksOffer) => {
          if (!offer) return false;
          const status = String(offer.status || 'active').toLowerCase().trim();
          if (['expired', 'inactive', 'paused', 'closed', 'rejected', 'deleted'].includes(status)) {
            return false;
          }
          if (offer.end_date) {
            const expMs = Date.parse(String(offer.end_date));
            if (Number.isFinite(expMs) && expMs <= nowMs) {
              return false;
            }
          }
          return true;
        });

    const meta = res?.meta || res?.pagination || {};
    const total = meta.total ?? activeOffers.length;
    const total_pages = meta.total_pages ?? Math.max(1, Math.ceil(total / perPage));

    return {
      offers: activeOffers,
      total,
      total_pages,
      page: meta.page ?? page,
      next_page: meta.next_page ?? null,
      channelId
    };
  }

  /**
   * Convert merchant URL to authorized trackable affiliate link
   * Scope: write:links
   * Official Contract: https://developers.cuelinks.com/docs/reference/links/convert
   * - Uses `shorten: true`
   * - Requires explicit `affiliated: true` before labeling a link commission-eligible.
   *   A `tracking_url` alone is NOT proof of commission eligibility.
   * - Domain safety guard: strictly validates actual tracking domain (clnk.in, *.clnk.in, linksredirect.com)
   *   and permitted destination before enabling redirect.
   */
  public async convertLink(
    request: CuelinksLinkConvertRequest,
    requestOptions?: { timeoutMs?: number; signal?: AbortSignal; maxRetries?: number; deadlineMs?: number }
  ): Promise<CuelinksLinkConvertResponse> {
    if (!request || !request.url || typeof request.url !== 'string') {
      throw new CuelinksApiError('CUELINKS_INVALID_URL', 'Missing target URL for conversion.', 400);
    }

    const trimmedUrl = request.url.trim();

    // 0. Extract clean merchant destination if provider tracking URL was inadvertently passed
    let destinationUrl = trimmedUrl;
    let isTrackingHost = false;
    try {
      const parsed = new URL(trimmedUrl);
      isTrackingHost =
        parsed.hostname === 'linksredirect.com' || parsed.hostname.endsWith('.linksredirect.com') ||
        parsed.hostname === 'cuelinks.com' || parsed.hostname.endsWith('.cuelinks.com') ||
        parsed.hostname === 'clnk.in' || parsed.hostname.endsWith('.clnk.in');

      if (isTrackingHost) {
        const extracted = parsed.searchParams.get('url') || parsed.searchParams.get('dest') || parsed.searchParams.get('redirect');
        if (extracted && /^https?:\/\//i.test(extracted)) {
          destinationUrl = decodeURIComponent(extracted).trim();
          isTrackingHost = false; // clean merchant destination successfully extracted
        }
      }
    } catch {}

    // If destination is still a tracking URL and could not be unwrapped, refuse to convert
    // to prevent double-wrapping or looping tracking links (Finding 1)
    if (isTrackingHost) {
      return {
        url: destinationUrl,
        tracking_url: destinationUrl,
        affiliated: false
      };
    }

    // 1. SSRF and destination protocol/domain verification
    const ssrf = DealSsrfGuard.isSafePublicUrl(destinationUrl);
    if (!ssrf.safe) {
      throw new CuelinksApiError(
        'CUELINKS_INVALID_URL',
        `SSRF_REJECTED: URL '${destinationUrl}' violates safe public domain policy: ${ssrf.reason}`,
        400
      );
    }

    // 2. Official Cuelinks V3 contract: default to `shorten: true` unless caller specifies otherwise
    const shouldShorten = request.shorten !== undefined
      ? Boolean(request.shorten)
      : (request.short_url !== undefined ? Boolean(request.short_url) : true);

    const payload: Record<string, any> = {
      url: destinationUrl,
      shorten: shouldShorten
    };

    if (request.channel_id) payload.channel_id = request.channel_id;
    if (request.subid) payload.subid = String(request.subid).substring(0, 50);
    if (request.subid2) payload.subid2 = String(request.subid2).substring(0, 50);
    if (request.subid3) payload.subid3 = String(request.subid3).substring(0, 50);
    if (request.subid4) payload.subid4 = String(request.subid4).substring(0, 50);
    if (request.subid5) payload.subid5 = String(request.subid5).substring(0, 50);

    const deadlineReqOpts = this.getDeadlineRequestOptions(requestOptions?.deadlineMs, requestOptions?.signal);
    const res = await this.request<{
      data?: CuelinksLinkConvertResponse;
      short_url?: string;
      url?: string;
      tracking_url?: string;
      affiliated?: boolean;
      campaign?: any;
    }>('/links/convert', {
      method: 'POST',
      body: payload,
      timeoutMs: requestOptions?.timeoutMs ?? deadlineReqOpts.timeoutMs,
      signal: requestOptions?.signal ?? deadlineReqOpts.signal,
      maxRetries: requestOptions?.maxRetries ?? deadlineReqOpts.maxRetries
    });

    // 3. Handle envelope { data: { ... } }, flat { short_url: ... }, or malformed null/undefined
    const result = (res && typeof res === 'object') ? (res.data || res) : {};

    // 4. Domain safety guard: validate provider tracking URL candidates strictly
    // Keep full provider tracking_url and provider short_url separate; never overwrite tracking_url with short_url if tracking_url provided
    const safeShortUrl = (result.short_url && typeof result.short_url === 'string' && CuelinksV3Client.isAllowedTrackingUrl(result.short_url))
      ? result.short_url
      : undefined;

    const safeTrackingUrl = (result.tracking_url && typeof result.tracking_url === 'string' && CuelinksV3Client.isAllowedTrackingUrl(result.tracking_url))
      ? result.tracking_url
      : undefined;

    const safeUrl = (result.url && typeof result.url === 'string' && CuelinksV3Client.isAllowedTrackingUrl(result.url))
      ? result.url
      : undefined;

    const effectiveTrackingUrl = safeTrackingUrl || safeShortUrl || safeUrl;
    const isCandidateSafe = Boolean(effectiveTrackingUrl);

    // 5. Strict monetization gate: require explicit affiliated: true AND allowlisted HTTPS tracking URL
    const isAffiliated = result.affiliated === true && isCandidateSafe;

    if (isAffiliated) {
      try {
        const { CuelinksSyncManager } = await import('./cuelinks-sync-manager.js');
        CuelinksSyncManager.getInstance(this).recordScopeSuccess('write:links');
      } catch {}
    }

    return {
      url: destinationUrl,
      tracking_url: isAffiliated && effectiveTrackingUrl ? (safeTrackingUrl || safeShortUrl || safeUrl) : destinationUrl,
      short_url: isAffiliated ? safeShortUrl : undefined,
      affiliated: isAffiliated,
      campaign: result.campaign,
      channel_id: request.channel_id
    };
  }

  /**
   * Convert multiple URLs in bounded batches (max 25 per request)
   */
  public async convertBulkLinks(requests: CuelinksLinkConvertRequest[]): Promise<CuelinksLinkConvertResponse[]> {
    const results: CuelinksLinkConvertResponse[] = [];
    const batchSize = 25;

    for (let i = 0; i < requests.length; i += batchSize) {
      const batch = requests.slice(i, i + batchSize);
      for (const req of batch) {
        try {
          const converted = await this.convertLink(req);
          results.push(converted);
        } catch (err: any) {
          results.push({
            url: req.url,
            affiliated: false,
            tracking_url: req.url // fallback to clean direct URL
          });
        }
      }
    }

    return results;
  }

  /**
   * Inspect existing publisher channels
   * Scope: read:channels
   */
  public async getChannels(options?: { deadlineMs?: number; signal?: AbortSignal }): Promise<CuelinksChannel[]> {
    const res = await this.request<{ data: CuelinksChannel[] }>('/channels', this.getDeadlineRequestOptions(options?.deadlineMs, options?.signal));
    const rawList = res.data || [];
    return rawList.map(c => ({
      ...c,
      url: c.url || c.source_url
    }));
  }

  /**
   * Create or register publisher channel
   * Scope: write:channels
   * Enforces 25-character maximum channel name per Cuelinks API contract
   */
  public async createChannel(name: string, url: string, type: string = 'website'): Promise<CuelinksChannel> {
    const safeName = (name && name.length <= 25 ? name : (name ? name.substring(0, 25) : 'ARO Deals')).trim();
    const cleanUrl = url.toLowerCase().replace(/\/$/, '');
    const urlDomain = cleanUrl.replace(/^https?:\/\//, '').split('/')[0];
    const existing = await this.getChannels();
    const found = existing.find(c => {
      const chUrl = (c.source_url || c.url || '').toLowerCase().replace(/\/$/, '');
      const chDomain = chUrl.replace(/^https?:\/\//, '').split('/')[0];
      return chUrl === cleanUrl || (chDomain && chDomain === urlDomain);
    });

    if (found) {
      return found;
    }

    const res = await this.request<{ data: CuelinksChannel }>('/channels', {
      method: 'POST',
      body: { name: safeName, url: cleanUrl, source_url: cleanUrl, type }
    });

    return res.data;
  }

  /**
   * Retrieve real provider transactions for reconciliation
   * Scope: read:transactions
   * Official Contract: https://developers.cuelinks.com/docs/reference/transactions
   * Supports incremental synchronization via `updated_since`.
   */
  public async getTransactions(options?: {
    start_date?: string;
    end_date?: string;
    updated_since?: string;
    channel_id?: number | string;
    campaign_id?: number | string;
    status?: string;
    page?: number;
    per_page?: number;
    deadlineMs?: number;
    signal?: AbortSignal;
  }): Promise<{ transactions: CuelinksTransaction[]; total: number; total_pages?: number; page?: number }> {
    const res = await this.request<{
      data: CuelinksTransaction[];
      meta?: { total?: number; total_pages?: number; page?: number };
    }>('/transactions', {
      ...this.getDeadlineRequestOptions(options?.deadlineMs, options?.signal),
      query: {
        start_date: options?.start_date,
        end_date: options?.end_date,
        updated_since: options?.updated_since,
        channel_id: options?.channel_id,
        campaign_id: options?.campaign_id,
        status: options?.status,
        page: options?.page || 1,
        per_page: Math.min(100, Math.max(1, options?.per_page || 100))
      }
    });

    return {
      transactions: res.data || (res as any).transactions || [],
      total: res.meta?.total ?? (res.data ? res.data.length : ((res as any).transactions ? (res as any).transactions.length : 0)),
      total_pages: res.meta?.total_pages,
      page: res.meta?.page
    };
  }

  /**
   * Retrieve aggregated performance reports
   * Scope: read:reports
   * Official Contract: https://developers.cuelinks.com/docs/reference/reports/performance
   */
  public async getPerformanceReport(options?: {
    start_date?: string;
    end_date?: string;
    channel_id?: number | string;
    campaign_id?: number | string;
    slice_by?: string;
    page?: number;
    per_page?: number;
    deadlineMs?: number;
    signal?: AbortSignal;
  }): Promise<CuelinksPerformanceReportResponse> {
    try {
      const res = await this.request<CuelinksPerformanceReportResponse>('/reports/performance', {
        ...this.getDeadlineRequestOptions(options?.deadlineMs, options?.signal),
        query: {
          start_date: options?.start_date,
          end_date: options?.end_date,
          channel_id: options?.channel_id,
          campaign_id: options?.campaign_id,
          slice_by: options?.slice_by,
          page: options?.page || 1,
          per_page: Math.min(100, Math.max(1, options?.per_page || 100))
        }
      });

      return {
        data: res?.data || [],
        totals: res?.totals,
        meta: res?.meta
      };
    } catch (err: any) {
      if (err.statusCode === 404) {
        // Backward compatibility fallback for legacy mock fixtures:
        // Must preserve channel_id, campaign_id, date range and pagination.
        // If channel_id is not provided, block fallback to prevent unscoped publisher-account leaks.
        if (!options?.channel_id) {
          throw new CuelinksApiError(
            'CUELINKS_UNSCOPED_REPORT_BLOCKED',
            'Cannot query fallback reports without a verified channel_id; unscoped account-wide reports are blocked.',
            400
          );
        }

        const legacyRes = await this.request<{ data: CuelinksPerformanceReportItem[]; meta?: any }>('/reports', {
          ...this.getDeadlineRequestOptions(options?.deadlineMs, options?.signal),
          query: {
            channel_id: options?.channel_id,
            campaign_id: options?.campaign_id,
            start_date: options?.start_date,
            end_date: options?.end_date,
            page: options?.page || 1,
            per_page: Math.min(100, Math.max(1, options?.per_page || 100))
          }
        });
        return {
          data: legacyRes?.data || [],
          meta: legacyRes?.meta
        };
      }
      throw err;
    }
  }

  /**
   * Retrieve unmonetized outbound click opportunities from /pub_api/v3/reports/unmonetized
   * Gracefully returns an empty list if unsupported or empty.
   */
  public async getUnmonetizedTrafficReport(options?: {
    start_date?: string;
    end_date?: string;
    channel_id?: number | string;
    page?: number;
    per_page?: number;
    deadlineMs?: number;
    signal?: AbortSignal;
  }): Promise<{ items: Array<Record<string, any>>; total: number }> {
    try {
      const res = await this.request<any>('/reports/unmonetized', {
        ...this.getDeadlineRequestOptions(options?.deadlineMs, options?.signal),
        query: {
          start_date: options?.start_date,
          end_date: options?.end_date,
          channel_id: options?.channel_id,
          page: options?.page || 1,
          per_page: Math.min(100, Math.max(1, options?.per_page || 100))
        }
      });
      const items = Array.isArray(res?.data)
        ? res.data
        : (Array.isArray(res?.items) ? res.items : (Array.isArray(res?.urls) ? res.urls : []));
      return {
        items,
        total: Number(res?.meta?.total ?? items.length)
      };
    } catch {
      return { items: [], total: 0 };
    }
  }

  /**
   * Read-only summary of unmonetized traffic opportunities & recent transaction statuses.
   * Gracefully reports UNAVAILABLE if Cuelinks account scope/endpoint restricts it.
   */
  public async getUnmonetizedTrafficAndTransactionSummary(options?: {
    channel_id?: number | string;
  }): Promise<{
    status: 'AVAILABLE' | 'UNAVAILABLE';
    unmonetizedCount: number;
    sampleUnmonetized: Array<Record<string, any>>;
    recentTransactionsCount: number;
    transactionStatusBreakdown: Record<string, number>;
  }> {
    if (!this.isConfigured()) {
      return {
        status: 'UNAVAILABLE',
        unmonetizedCount: 0,
        sampleUnmonetized: [],
        recentTransactionsCount: 0,
        transactionStatusBreakdown: {}
      };
    }
    try {
      const [unmonetizedRes, txRes] = await Promise.all([
        this.request<any>('/reports/unmonetized', {
          query: { channel_id: options?.channel_id, page: 1, per_page: 10 }
        }).catch(() => null),
        this.getTransactions({ channel_id: options?.channel_id, page: 1, per_page: 20 }).catch(() => null)
      ]);
      if (!unmonetizedRes && !txRes) {
        return {
          status: 'UNAVAILABLE',
          unmonetizedCount: 0,
          sampleUnmonetized: [],
          recentTransactionsCount: 0,
          transactionStatusBreakdown: {}
        };
      }
      const uItems = Array.isArray(unmonetizedRes?.data)
        ? unmonetizedRes.data
        : (Array.isArray(unmonetizedRes?.items) ? unmonetizedRes.items : (Array.isArray(unmonetizedRes?.urls) ? unmonetizedRes.urls : []));
      const txList = Array.isArray(txRes?.transactions) ? txRes.transactions : [];
      const breakdown: Record<string, number> = {};
      for (const tx of txList) {
        const st = String((tx as any)?.status || 'UNKNOWN').toUpperCase();
        breakdown[st] = (breakdown[st] || 0) + 1;
      }
      return {
        status: 'AVAILABLE',
        unmonetizedCount: Number(unmonetizedRes?.meta?.total ?? uItems.length),
        sampleUnmonetized: uItems.slice(0, 5),
        recentTransactionsCount: txList.length,
        transactionStatusBreakdown: breakdown
      };
    } catch {
      return {
        status: 'UNAVAILABLE',
        unmonetizedCount: 0,
        sampleUnmonetized: [],
        recentTransactionsCount: 0,
        transactionStatusBreakdown: {}
      };
    }
  }

  /**
   * Legacy getReports alias delegating to getPerformanceReport
   * Scope: read:reports
   */
  public async getReports(options?: {
    start_date?: string;
    end_date?: string;
    channel_id?: number | string;
    campaign_id?: number | string;
    slice_by?: string;
    page?: number;
    per_page?: number;
    deadlineMs?: number;
    signal?: AbortSignal;
  }): Promise<{ reports: CuelinksReport[]; total: number; totals?: CuelinksPerformanceTotals }> {
    const perf = await this.getPerformanceReport(options);
    return {
      reports: perf.data || [],
      total: perf.meta?.total ?? (perf.data ? perf.data.length : 0),
      totals: perf.totals
    };
  }
}
