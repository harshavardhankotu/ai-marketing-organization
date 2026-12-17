import { createHash } from 'crypto';
import { isExcludedHealthSkincareMerchant, isProhibitedHealthSkincareSupplementDeal } from '@ai-marketing/shared';
import { isProduction, isPlaceholderCredential, normalizeSecretValue } from '../config/env.js';
import { D1RevenueRepository } from '../db/d1-revenue-repository.js';
import { getDb } from '../db/client.js';

const LOW_PAYOUT_APPAREL_PATTERN =
  /\b(t-?shirt|polo|flatknit|boxy|full\s*sleeve|half\s*sleeve|shirt|jeans|trouser|chinos|kurta|kurti|saree|lehenga|hoodie|sweatshirt|jogger|denim|legging|boxer|brief|socks?|flip\s*flop|slipper|sandal|footwear|apparel|clothing|fashion|dress|skirt|palazzo|blouse|vest|sneaker|trackpant)\b/i;

const HIGH_PAYOUT_EXEMPT_PATTERN =
  /\b(hdfc|axis|idfc|sbi\s*card|icici|kotak|au\s*bank|indusind|hsbc|rbl|amex|credit\s*card|bfsi|loan|insurance|makemytrip|easemytrip|air\s*india|goibibo|cleartrip|agoda|booking|ixigo|indigo|yatra|flight|hotel|vijay\s*sales|tata\s*cliq|croma|reliance\s*digital|pepperfry|kurlon|havells|wakefit|urban\s*ladder|laptop|smartphone|headphone|earbuds|smartwatch|mattress|furniture|appliance|refrigerator|air\s*conditioner|washing\s*machine|television)\b/i;

const TIER1_BFSI_PATTERN =
  /\b(axis|hdfc\s*swiggy|hdfc|idfc\s*first|idfc|sbi\s*card|icici|kotak|au\s*bank|indusind|hsbc|rbl|amex|credit\s*card|bfsi|card|bank)\b/i;

const TIER2_TRAVEL_PATTERN =
  /\b(air\s*india|airindia|makemytrip|easemytrip|goibibo|cleartrip|agoda|booking\.com|ixigo|indigo|yatra|flight|hotel|travel)\b/i;

const TIER3_HIGH_TICKET_PATTERN =
  /\b(vijay\s*sales|vijaysales|tata\s*cliq|tatacliq|croma|reliance\s*digital|pepperfry|kurlon|havells|wakefit|urban\s*ladder|samsung|lg|lenovo|dell|hp|boat|noise|electronics|appliance|home|furniture|mattress)\b/i;

export function isLowPayoutApparelItem(item: {
  title?: string;
  name?: string;
  category?: string;
  merchant?: string;
  merchant_domain?: string;
  brand?: string;
}): boolean {
  const hay = `${item?.title || ''} ${item?.name || ''} ${item?.category || ''} ${item?.merchant || ''} ${item?.merchant_domain || ''} ${item?.brand || ''}`;
  if (!hay.trim()) return false;
  if (HIGH_PAYOUT_EXEMPT_PATTERN.test(hay)) return false;
  return LOW_PAYOUT_APPAREL_PATTERN.test(hay);
}

export function classifyYouTubePriorityTier(item: {
  title?: string;
  name?: string;
  category?: string;
  merchant_domain?: string;
  sectorSlug?: string;
}): 1 | 2 | 3 | 0 {
  if (isExcludedHealthSkincareMerchant(item) || isLowPayoutApparelItem(item)) return 0;
  const hay = `${item?.title || ''} ${item?.name || ''} ${item?.category || ''} ${item?.merchant_domain || ''} ${item?.sectorSlug || ''}`;
  if (TIER1_BFSI_PATTERN.test(hay) || item?.sectorSlug === 'entertainment-cards') return 1;
  if (TIER2_TRAVEL_PATTERN.test(hay) || item?.sectorSlug === 'travel') return 2;
  if (
    TIER3_HIGH_TICKET_PATTERN.test(hay) ||
    item?.sectorSlug === 'electronics' ||
    item?.sectorSlug === 'home-furniture'
  ) {
    return 3;
  }
  return 0;
}

export interface YouTubeReview {
  videoId: string;
  title: string;
  channelTitle: string;
  thumbnailUrl: string;
  videoUrl: string;
  embedUrl: string;
  label?: string;
  curationMethod?: string;
  aiWatchedFullVideo?: boolean;
}

export class YouTubeReviewEnricher {
  private static instance: YouTubeReviewEnricher;
  private static readonly REVIEW_MEMORY_TTL_MS = 300_000;
  private d1Repo = D1RevenueRepository.getInstance();
  private inFlight = new Map<string, Promise<YouTubeReview | null>>();
  private reviewMemoryCache = new Map<string, { value: YouTubeReview[] | 'NOT_FOUND' | null; expiresAt: number }>();
  private quotaWindowDate: string | null = null;
  private reviewPoolCache: { reviews: YouTubeReview[]; expiresAt: number } | null = null;
  private reservedLiveSearchesToday = 0;
  private quotaReservationChain: Promise<void> = Promise.resolve();
  private lastLiveCall: {
    provider: 'youtube_api' | 'youtube_search';
    query: string;
    statusCode: number;
    resultsCount: number;
    ranAt: string;
    verified2xx: boolean;
  } | null = null;

  public static getInstance(): YouTubeReviewEnricher {
    if (!YouTubeReviewEnricher.instance) {
      YouTubeReviewEnricher.instance = new YouTubeReviewEnricher();
    }
    return YouTubeReviewEnricher.instance;
  }

  public static resetInstance(): void {
    (YouTubeReviewEnricher as any).instance = undefined;
  }

  public clearMemoryCache(): void {
    this.reviewMemoryCache.clear();
    this.cachedCountMemo = null;
    this.reviewPoolCache = null;
  }

  private hasConfiguredSearchProvider(): boolean {
    const ytApiKey = normalizeSecretValue(process.env.YOUTUBE_API_KEY || process.env.GOOGLE_API_KEY);
    const tavilyKey = normalizeSecretValue(process.env.TAVILY_API_KEY);
    return Boolean(
      (ytApiKey && !isPlaceholderCredential(ytApiKey)) ||
      (tavilyKey && !isPlaceholderCredential(tavilyKey))
    );
  }

  public cleanTitleForSearch(rawTitle: string): string {
    return String(rawTitle || '')
      .replace(/\[.*?\]|\(.*?\)/g, ' ')
      .replace(/[\u{1F600}-\u{1F6FF}|[\u{2600}-\u{26FF}]/gu, '')
      .replace(/[^a-zA-Z0-9\s-]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 80);
  }

  public isRelevantReview(
    review: { title?: string; channelTitle?: string },
    deal: { title?: string; brand?: string; merchant?: string }
  ): boolean {
    const videoTitleText = String(review?.title || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .trim();
    const channelText = String(review?.channelTitle || '')
      .toLowerCase()
      .replace(/[^a-z0-9\s]/g, ' ')
      .trim();
    if (!videoTitleText) return false;

    const stopWords = new Set([
      'the', 'and', 'for', 'with', 'from', 'pack', 'india', 'review', 'reviews',
      'price', 'best', 'under', 'deal', 'deals', 'offer', 'new', 'combo', 'set',
      'face', 'skin', 'care', 'serum', 'cream', 'gel', 'lotion', 'wash', 'toner',
      'laptop', 'laptops', 'gaming', 'notebook', 'inch', 'ram', 'ssd', 'hdd', 'pro'
    ]);

    const extractTokens = (raw: string): string[] =>
      String(raw || '')
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, ' ')
        .split(/\s+/)
        .filter((t) => t.length >= 3 && !/^\d+(ml|gm|kg|gb|tb)?$/.test(t) && !stopWords.has(t));

    const brandTokens = extractTokens(deal?.brand || '');
    const combinedText = `${videoTitleText} ${channelText}`;
    if (brandTokens.length > 0 && !brandTokens.some((bt) => combinedText.includes(bt))) {
      return false;
    }

    const titleTokens = extractTokens(this.cleanTitleForSearch(deal?.title || ''));
    const productTokens = titleTokens.filter((t) => !brandTokens.includes(t));
    const tokensToMatchInTitle = productTokens.length > 0 ? productTokens : titleTokens;
    if (tokensToMatchInTitle.length === 0) {
      // If no distinctive product tokens remain, require brand token inside the video title itself
      return brandTokens.length > 0 && brandTokens.some((bt) => videoTitleText.includes(bt));
    }

    const matchedInTitle = tokensToMatchInTitle.filter((t) => videoTitleText.includes(t)).length;
    const minRequired = tokensToMatchInTitle.length >= 3 ? 2 : 1;
    return matchedInTitle >= minRequired;
  }

  public getCacheEventId(dealId: string): string {
    const sha = createHash('sha256').update(String(dealId || 'deal_unknown')).digest('hex');
    return `yt_review_${sha.slice(0, 36)}`;
  }

  /**
   * Retrieves cached YouTube reviews from D1 durable_events table.
   * Negative cache entries expire after 24 hours to allow recovery.
   */
  public async getCachedReviews(dealId: string): Promise<YouTubeReview[] | null | 'NOT_FOUND'> {
    const cleanId = String(dealId || '').trim();
    if (!cleanId) return null;
    const shouldUseMemCache = !process.env.VITEST || process.env.ALLOW_D1_CACHE_IN_TEST === 'true' || process.env.ALLOW_PUBLIC_API_CACHE_IN_TEST === 'true';
    const memHit = shouldUseMemCache ? this.reviewMemoryCache.get(cleanId) : undefined;
    if (memHit && Date.now() < memHit.expiresAt) {
      return memHit.value;
    }

    const eventId = this.getCacheEventId(cleanId);
    try {
      const fetchRow = async () => {
        if (isProduction() && !process.env.VITEST) {
          return await this.d1Repo.queryOne<{ payload_json: string }>(
            'durable_events',
            `SELECT payload_json FROM durable_events WHERE id = ? AND event_type = 'YOUTUBE_REVIEW_CACHED' LIMIT 1`,
            [eventId]
          );
        }
        return getDb().prepare(
          `SELECT payload_json FROM durable_events WHERE id = ? AND event_type = 'YOUTUBE_REVIEW_CACHED' LIMIT 1`
        ).get(eventId) as any;
      };

      const row = await fetchRow();
      let decoded: YouTubeReview[] | null | 'NOT_FOUND' = null;
      if (row?.payload_json) {
        const parsed = JSON.parse(row.payload_json);
        if (parsed?.notFound) {
          const cachedAt = parsed.cachedAt ? new Date(parsed.cachedAt).getTime() : 0;
          decoded = Date.now() - cachedAt > 24 * 60 * 60 * 1000 ? null : 'NOT_FOUND';
        } else if (Array.isArray(parsed)) {
          decoded = parsed as YouTubeReview[];
        } else {
          decoded = [parsed as YouTubeReview];
        }
      }
      if (shouldUseMemCache) {
        this.reviewMemoryCache.set(cleanId, { value: decoded, expiresAt: Date.now() + YouTubeReviewEnricher.REVIEW_MEMORY_TTL_MS });
      }
      return decoded;
    } catch {
      // Return null on cache read miss or transient error
    }
    return null;
  }

  /**
   * Batch-fetches cached YouTube reviews for multiple deal/campaign IDs in O(chunks)
   * SQL queries (40 IDs per chunk) plus in-memory 300s TTL memoization.
   */
  public async getCachedReviewsBatch(
    dealIds: string[]
  ): Promise<Map<string, YouTubeReview[] | 'NOT_FOUND' | null>> {
    const out = new Map<string, YouTubeReview[] | 'NOT_FOUND' | null>();
    const uniqueIds = Array.from(new Set((dealIds || []).map((id) => String(id || '').trim()).filter(Boolean)));
    if (uniqueIds.length === 0) return out;

    const shouldUseMemCache = !process.env.VITEST || process.env.ALLOW_D1_CACHE_IN_TEST === 'true' || process.env.ALLOW_PUBLIC_API_CACHE_IN_TEST === 'true';
    const now = Date.now();
    const missingIds: string[] = [];
    const eventIdToDealId = new Map<string, string>();

    for (const id of uniqueIds) {
      const memHit = shouldUseMemCache ? this.reviewMemoryCache.get(id) : undefined;
      if (memHit && now < memHit.expiresAt) {
        out.set(id, memHit.value);
      } else {
        missingIds.push(id);
        eventIdToDealId.set(this.getCacheEventId(id), id);
      }
    }

    if (missingIds.length === 0) return out;

    const useRemoteD1 = isProduction() && !process.env.VITEST;
    const eventIds = Array.from(eventIdToDealId.keys());
    const foundByDealId = new Map<string, YouTubeReview[] | 'NOT_FOUND' | null>();

    for (let i = 0; i < eventIds.length; i += 40) {
      const chunk = eventIds.slice(i, i + 40);
      const placeholders = chunk.map(() => '?').join(', ');
      const sql = `SELECT id, payload_json FROM durable_events WHERE id IN (${placeholders}) AND event_type = 'YOUTUBE_REVIEW_CACHED' LIMIT ${chunk.length}`;
      let rows: Array<{ id: string; payload_json?: string }> = [];
      try {
        rows = useRemoteD1
          ? await this.d1Repo.query<{ id: string; payload_json?: string }>('durable_events', sql, chunk)
          : (getDb().prepare(sql).all(...chunk) as any[]);
      } catch {
        rows = [];
      }

      for (const row of rows || []) {
        const dealId = eventIdToDealId.get(String(row?.id || ''));
        if (!dealId || !row?.payload_json) continue;
        try {
          const parsed = JSON.parse(row.payload_json);
          if (parsed?.notFound) {
            const cachedAt = parsed.cachedAt ? new Date(parsed.cachedAt).getTime() : 0;
            foundByDealId.set(dealId, now - cachedAt > 24 * 60 * 60 * 1000 ? null : 'NOT_FOUND');
          } else if (Array.isArray(parsed)) {
            foundByDealId.set(dealId, parsed as YouTubeReview[]);
          } else {
            foundByDealId.set(dealId, [parsed as YouTubeReview]);
          }
        } catch {}
      }
    }

    for (const id of missingIds) {
      const resolved = foundByDealId.has(id) ? foundByDealId.get(id)! : null;
      out.set(id, resolved);
      if (shouldUseMemCache) {
        this.reviewMemoryCache.set(id, { value: resolved, expiresAt: now + YouTubeReviewEnricher.REVIEW_MEMORY_TTL_MS });
      }
    }
    return out;
  }

  public async getCachedReview(dealId: string): Promise<YouTubeReview | null | 'NOT_FOUND'> {
    const res = await this.getCachedReviews(dealId);
    if (res === 'NOT_FOUND') return 'NOT_FOUND';
    if (Array.isArray(res)) return res[0] || null;
    return null;
  }

  /**
   * Persists resolved reviews into D1 durable_events.
   */
  public async cacheReviews(dealId: string, reviews: YouTubeReview[]): Promise<void> {
    const eventId = this.getCacheEventId(dealId);
    const payloadJson = JSON.stringify(reviews);
    try {
      if (isProduction() && !process.env.VITEST) {
        await this.d1Repo.executeWrite(
          'durable_events',
          `INSERT INTO durable_events (id, event_type, business_id, organization_id, payload_json, processed, created_at)
           VALUES (?, 'YOUTUBE_REVIEW_CACHED', 'biz_platform_aro', 'org_owner_primary', ?, 1, datetime('now'))
           ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json, processed = 1`,
          [eventId, payloadJson]
        );
      } else {
        getDb().prepare(
          `INSERT INTO durable_events (id, event_type, business_id, organization_id, payload_json, processed, created_at)
           VALUES (?, 'YOUTUBE_REVIEW_CACHED', 'biz_platform_aro', 'org_owner_primary', ?, 1, datetime('now'))
           ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json, processed = 1`
        ).run(eventId, payloadJson);
      }
      this.reviewMemoryCache.set(dealId, {
        value: reviews,
        expiresAt: Date.now() + YouTubeReviewEnricher.REVIEW_MEMORY_TTL_MS
      });
      this.cachedCountMemo = null;
    } catch {
      // Non-fatal if write fails
    }
  }

  public async cacheReview(dealId: string, review: YouTubeReview): Promise<void> {
    return this.cacheReviews(dealId, [review]);
  }

  /**
   * Persists negative lookup result so subsequent requests don't exhaust search quota.
   */
  public async cacheNegativeResult(dealId: string): Promise<void> {
    const eventId = this.getCacheEventId(dealId);
    const payloadJson = JSON.stringify({ notFound: true, cachedAt: new Date().toISOString() });
    try {
      if (isProduction() && !process.env.VITEST) {
        await this.d1Repo.executeWrite(
          'durable_events',
          `INSERT INTO durable_events (id, event_type, business_id, organization_id, payload_json, processed, created_at)
           VALUES (?, 'YOUTUBE_REVIEW_CACHED', 'biz_platform_aro', 'org_owner_primary', ?, 1, datetime('now'))
           ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json, processed = 1`,
          [eventId, payloadJson]
        );
      } else {
        getDb().prepare(
          `INSERT INTO durable_events (id, event_type, business_id, organization_id, payload_json, processed, created_at)
           VALUES (?, 'YOUTUBE_REVIEW_CACHED', 'biz_platform_aro', 'org_owner_primary', ?, 1, datetime('now'))
           ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json, processed = 1`
        ).run(eventId, payloadJson);
      }
      this.reviewMemoryCache.set(dealId, {
        value: 'NOT_FOUND',
        expiresAt: Date.now() + YouTubeReviewEnricher.REVIEW_MEMORY_TTL_MS
      });
      this.cachedCountMemo = null;
    } catch {
      // Non-fatal
    }
  }

  /**
   * Primary: YouTube Data API v3 Search (regionCode=IN, videoEmbeddable=true).
   * Upgraded in PR #92 to return up to 2-3 curated review references.
   */
  private async searchYouTubeApi(cleanTitle: string, maxResults = 3): Promise<YouTubeReview[]> {
    const apiKey = normalizeSecretValue(process.env.YOUTUBE_API_KEY || process.env.GOOGLE_API_KEY);
    if (!apiKey || isPlaceholderCredential(apiKey)) {
      return [];
    }

    const slot = await this.reserveLiveSearchSlot('youtube_api', `${cleanTitle} review`);
    if (!slot.allowed) {
      return [];
    }

    const startedAt = Date.now();
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 4500);
    try {
      const query = encodeURIComponent(`${cleanTitle} review`);
      const url = `https://www.googleapis.com/youtube/v3/search?part=snippet&type=video&videoEmbeddable=true&maxResults=${maxResults}&regionCode=IN&q=${query}&key=${apiKey}`;

      const res = await fetch(url, {
        headers: { 'Accept': 'application/json' },
        signal: controller.signal
      });

      if (!res.ok) {
        await this.recordLiveSearchExecution({
          provider: 'youtube_api',
          query: `${cleanTitle} review`,
          statusCode: res.status,
          resultsCount: 0,
          latencyMs: Date.now() - startedAt
        });
        return [];
      }

      const data = await res.json() as any;
      const items = Array.isArray(data.items) ? data.items : [];
      const reviews: YouTubeReview[] = [];

      for (const item of items) {
        const videoId = item?.id?.videoId;
        if (!videoId) continue;
        const snippet = item?.snippet || {};
        reviews.push({
          videoId,
          title: snippet.title || `${cleanTitle} Review`,
          channelTitle: snippet.channelTitle || 'YouTube',
          thumbnailUrl: snippet.thumbnails?.high?.url || snippet.thumbnails?.medium?.url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
          videoUrl: `https://www.youtube.com/watch?v=${videoId}`,
          embedUrl: `https://www.youtube.com/embed/${videoId}`
        });
        if (reviews.length >= maxResults) break;
      }
      await this.recordLiveSearchExecution({
        provider: 'youtube_api',
        query: `${cleanTitle} review`,
        statusCode: res.status,
        resultsCount: reviews.length,
        latencyMs: Date.now() - startedAt
      });
      return reviews;
    } catch {
      // Fall through to Tavily fallback
    } finally {
      clearTimeout(timeoutId);
    }
    return [];
  }

  /**
   * Fallback: Tavily search (site:youtube.com/watch ${cleanTitle} review India).
   * Extracts canonical 11-char video ID, up to 2-3 reviews.
   */
  private async searchTavilyFallback(cleanTitle: string, maxResults = 3): Promise<YouTubeReview[]> {
    const tavilyKey = normalizeSecretValue(process.env.TAVILY_API_KEY);
    if (!tavilyKey || isPlaceholderCredential(tavilyKey)) {
      return [];
    }

    const slot = await this.reserveLiveSearchSlot('youtube_search', `${cleanTitle} review India`);
    if (!slot.allowed) {
      return [];
    }

    const startedAt = Date.now();
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 4500);
    try {
      const res = await fetch('https://api.tavily.com/search', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Accept': 'application/json'
        },
        body: JSON.stringify({
          api_key: tavilyKey,
          query: `site:youtube.com/watch ${cleanTitle} review India`,
          search_depth: 'basic',
          max_results: 5
        }),
        signal: controller.signal
      });

      if (!res.ok) {
        await this.recordLiveSearchExecution({
          provider: 'youtube_search',
          query: `${cleanTitle} review India`,
          statusCode: res.status,
          resultsCount: 0,
          latencyMs: Date.now() - startedAt
        });
        return [];
      }

      const data = await res.json() as any;
      const results = Array.isArray(data.results) ? data.results : [];
      const reviews: YouTubeReview[] = [];
      const seenIds = new Set<string>();
      const seenChannels = new Set<string>();

      for (const r of results) {
        const rawUrl = String(r.url || '').trim();
        let parsedUrl: URL;
        try {
          parsedUrl = new URL(rawUrl);
        } catch {
          continue;
        }

        const validHost = ['youtube.com', 'www.youtube.com', 'm.youtube.com', 'youtu.be'].includes(parsedUrl.hostname.toLowerCase());
        if (!validHost) continue;

        let videoId: string | null = null;
        if (parsedUrl.hostname.toLowerCase() === 'youtu.be') {
          const pathId = parsedUrl.pathname.replace(/^\//, '').slice(0, 11);
          if (/^[a-zA-Z0-9_-]{11}$/.test(pathId)) videoId = pathId;
        } else if (parsedUrl.pathname === '/watch') {
          const v = parsedUrl.searchParams.get('v');
          if (v && /^[a-zA-Z0-9_-]{11}$/.test(v)) videoId = v;
        } else if (parsedUrl.pathname.startsWith('/embed/')) {
          const embId = parsedUrl.pathname.replace(/^\/embed\//, '').slice(0, 11);
          if (/^[a-zA-Z0-9_-]{11}$/.test(embId)) videoId = embId;
        }

        if (!videoId || seenIds.has(videoId)) continue;

        let rawChannel = String(r.author || r.siteName || '').trim();
        if (!rawChannel && typeof r.title === 'string' && r.title.includes(' - ')) {
          const parts = r.title.split(' - ');
          if (parts.length > 1 && parts[parts.length - 1].length < 35) {
            rawChannel = parts[parts.length - 1].trim();
          }
        }
        const cleanChannel = rawChannel || 'Independent Review Channel';
        const channelKey = cleanChannel.toLowerCase();
        if (seenChannels.has(channelKey) && seenChannels.size < results.length) {
          continue;
        }

        seenIds.add(videoId);
        seenChannels.add(channelKey);

        reviews.push({
          videoId,
          title: r.title || `${cleanTitle} Review`,
          channelTitle: cleanChannel,
          thumbnailUrl: `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`,
          videoUrl: `https://www.youtube.com/watch?v=${videoId}`,
          embedUrl: `https://www.youtube.com/embed/${videoId}`,
          label: 'Independent Video Reviews to Watch',
          curationMethod: 'EXTERNAL_INDEPENDENT_REVIEWER',
          aiWatchedFullVideo: false
        });

        if (reviews.length >= maxResults) break;
      }
      await this.recordLiveSearchExecution({
        provider: 'youtube_search',
        query: `${cleanTitle} review India`,
        statusCode: res.status,
        resultsCount: reviews.length,
        latencyMs: Date.now() - startedAt
      });
      return reviews;
    } catch {
      // Return empty array on failure
    } finally {
      clearTimeout(timeoutId);
    }
    return [];
  }

  private inFlightMulti = new Map<string, Promise<YouTubeReview[]>>();

  public getDailyLiveSearchCap(): number {
    const raw = Number(process.env.YOUTUBE_DAILY_SEARCH_CAP || 15);
    return Number.isFinite(raw) ? Math.max(1, Math.min(50, Math.floor(raw))) : 15;
  }

  private getTodayUtcDate(): string {
    return new Date().toISOString().slice(0, 10);
  }

  /**
   * Atomically checks and reserves 1 live outbound search slot under dailyCap.
   * Serialized through quotaReservationChain so parallel/loop fan-out can NEVER exceed dailyCap.
   */
  private async reserveLiveSearchSlot(
    provider: 'youtube_api' | 'youtube_search',
    query: string
  ): Promise<{ allowed: boolean; usedAfterReservation: number; dailyCap: number }> {
    const runSerialized = async (): Promise<{ allowed: boolean; usedAfterReservation: number; dailyCap: number }> => {
      const nowIso = new Date().toISOString();
      const today = nowIso.slice(0, 10);
      const dailyCap = this.getDailyLiveSearchCap();
      if (this.quotaWindowDate !== today) {
        this.quotaWindowDate = today;
        this.reservedLiveSearchesToday = 0;
      }

      const persistedUsed = await this.getLiveSearchesTodayCount();
      const effectiveUsed = Math.max(this.reservedLiveSearchesToday, persistedUsed);

      if (effectiveUsed >= dailyCap) {
        this.reservedLiveSearchesToday = effectiveUsed;
        return { allowed: false, usedAfterReservation: effectiveUsed, dailyCap };
      }

      const nextCount = effectiveUsed + 1;
      this.reservedLiveSearchesToday = nextCount;

      // Immediately persist the incremented counter before issuing the outbound HTTP request
      if (!process.env.VITEST || process.env.ALLOW_YT_LOG_IN_TEST === 'true') {
        try {
          const prevVerified = await this.getLiveVerifiedTodayCount();
          const cachedCount = await this.getCachedCount();
          const payloadJson = JSON.stringify({
            lastRunAt: nowIso,
            windowDate: today,
            liveSearchesToday: nextCount,
            liveVerifiedToday: prevVerified,
            dailyCap,
            lastProvider: provider,
            lastQuery: query.slice(0, 120),
            lastStatusCode: this.lastLiveCall?.statusCode ?? null,
            lastResultsCount: this.lastLiveCall?.resultsCount ?? 0,
            cachedReviewsCount: cachedCount,
            status: nextCount >= dailyCap ? 'DAILY_CAP_REACHED' : 'LIVE_PROVIDER_VERIFIED'
          });
          const sql = `INSERT INTO durable_events (id, event_type, business_id, organization_id, payload_json, processed, created_at)
            VALUES ('youtube_review_engine_latest', 'YOUTUBE_REVIEW_ENGINE_TELEMETRY', 'biz_platform_aro', 'org_owner_primary', ?, 1, datetime('now'))
            ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json, processed = 1, created_at = datetime('now')`;
          if (isProduction() && !process.env.VITEST) {
            await this.d1Repo.executeWrite('durable_events', sql, [payloadJson]);
          } else {
            getDb().prepare(sql).run(payloadJson);
          }
        } catch {}
      }

      return { allowed: true, usedAfterReservation: nextCount, dailyCap };
    };

    const resultPromise = this.quotaReservationChain.then(runSerialized, runSerialized);
    this.quotaReservationChain = resultPromise.then(
      () => undefined,
      () => undefined
    );
    return resultPromise;
  }

  public async getLiveSearchesTodayCount(): Promise<number> {
    const today = this.getTodayUtcDate();
    let localCount = 0;
    try {
      const row = getDb().prepare(`
        SELECT COUNT(*) as cnt
        FROM search_queries_log
        WHERE LOWER(provider) IN ('youtube', 'youtube_api', 'youtube_search')
          AND substr(created_at, 1, 10) = ?
      `).get(today) as { cnt?: number } | undefined;
      localCount = Number(row?.cnt || 0);
    } catch {}

    let durableCount = 0;
    try {
      const row = isProduction() && !process.env.VITEST
        ? await this.d1Repo.queryOne<{ payload_json?: string }>(
            'durable_events',
            `SELECT payload_json FROM durable_events WHERE id = 'youtube_review_engine_latest' LIMIT 1`
          )
        : (getDb().prepare(`SELECT payload_json FROM durable_events WHERE id = 'youtube_review_engine_latest' LIMIT 1`).get() as { payload_json?: string } | undefined);
      if (row?.payload_json) {
        const parsed = JSON.parse(row.payload_json);
        if (parsed?.windowDate === today) {
          durableCount = Number(parsed?.liveSearchesToday || 0);
        }
      }
    } catch {}

    const reservedCount = this.quotaWindowDate === today ? this.reservedLiveSearchesToday : 0;
    const inMemCount =
      this.lastLiveCall && this.lastLiveCall.ranAt.slice(0, 10) === today ? Math.max(1, reservedCount) : reservedCount;

    return Math.max(localCount, durableCount, inMemCount);
  }

  public async getLiveVerifiedTodayCount(): Promise<number> {
    const today = this.getTodayUtcDate();
    let localVerified = 0;
    try {
      const row = getDb().prepare(`
        SELECT COUNT(*) as cnt
        FROM search_queries_log
        WHERE LOWER(provider) IN ('youtube', 'youtube_api', 'youtube_search')
          AND status_code >= 200 AND status_code < 300
          AND substr(created_at, 1, 10) = ?
      `).get(today) as { cnt?: number } | undefined;
      localVerified = Number(row?.cnt || 0);
    } catch {}

    let durableVerified = 0;
    try {
      const row = isProduction() && !process.env.VITEST
        ? await this.d1Repo.queryOne<{ payload_json?: string }>(
            'durable_events',
            `SELECT payload_json FROM durable_events WHERE id = 'youtube_review_engine_latest' LIMIT 1`
          )
        : (getDb().prepare(`SELECT payload_json FROM durable_events WHERE id = 'youtube_review_engine_latest' LIMIT 1`).get() as { payload_json?: string } | undefined);
      if (row?.payload_json) {
        const parsed = JSON.parse(row.payload_json);
        if (parsed?.windowDate === today) {
          durableVerified = Number(parsed?.liveVerifiedToday || 0);
        }
      }
    } catch {}

    const inMemVerified =
      this.lastLiveCall && this.lastLiveCall.verified2xx && this.lastLiveCall.ranAt.slice(0, 10) === today ? 1 : 0;

    return Math.max(localVerified, durableVerified, inMemVerified);
  }

  private async recordLiveSearchExecution(params: {
    provider: 'youtube_api' | 'youtube_search';
    query: string;
    statusCode: number;
    resultsCount: number;
    latencyMs: number;
  }): Promise<void> {
    const nowIso = new Date().toISOString();
    const today = nowIso.slice(0, 10);
    const verified2xx = params.statusCode >= 200 && params.statusCode < 300;
    this.lastLiveCall = {
      provider: params.provider,
      query: params.query.slice(0, 120),
      statusCode: params.statusCode,
      resultsCount: params.resultsCount,
      ranAt: nowIso,
      verified2xx
    };
    if (process.env.VITEST && process.env.ALLOW_YT_LOG_IN_TEST !== 'true') {
      return;
    }
    const logId = `yt_search_${createHash('sha256').update(`${nowIso}:${params.query}:${Math.random()}`).digest('hex').slice(0, 16)}`;

    try {
      getDb().prepare(`
        INSERT INTO search_queries_log (
          id, business_id, query_text, provider, endpoint_url,
          status_code, is_cached, latency_ms, results_count, raw_response_json, created_at
        ) VALUES (?, 'biz_platform_aro', ?, ?, ?, ?, 0, ?, ?, ?, ?)
      `).run(
        logId,
        params.query.slice(0, 200),
        params.provider,
        params.provider === 'youtube_api' ? 'https://www.googleapis.com/youtube/v3/search' : 'https://api.tavily.com/search',
        params.statusCode,
        Math.max(0, Math.round(params.latencyMs)),
        params.resultsCount,
        JSON.stringify({ resultsCount: params.resultsCount }),
        nowIso
      );
    } catch {}

    try {
      const prevCount = await this.getLiveSearchesTodayCount();
      const prevVerified = await this.getLiveVerifiedTodayCount();
      const cachedCount = await this.getCachedCount();
      const liveVerifiedToday = verified2xx ? Math.max(1, prevVerified) : prevVerified;
      const derivedStatus =
        params.statusCode === 401 || params.statusCode === 403
          ? 'UNAVAILABLE'
          : verified2xx
          ? 'LIVE_PROVIDER_VERIFIED'
          : cachedCount > 0
          ? 'CACHE_AVAILABLE'
          : 'UNAVAILABLE';
      const payload = {
        lastRunAt: nowIso,
        windowDate: today,
        liveSearchesToday: Math.max(1, prevCount),
        liveVerifiedToday,
        dailyCap: this.getDailyLiveSearchCap(),
        lastProvider: params.provider,
        lastQuery: params.query.slice(0, 120),
        lastStatusCode: params.statusCode,
        lastResultsCount: params.resultsCount,
        cachedReviewsCount: cachedCount,
        status: derivedStatus
      };
      const payloadJson = JSON.stringify(payload);
      const sql = `INSERT INTO durable_events (id, event_type, business_id, organization_id, payload_json, processed, created_at)
        VALUES ('youtube_review_engine_latest', 'YOUTUBE_REVIEW_ENGINE_TELEMETRY', 'biz_platform_aro', 'org_owner_primary', ?, 1, datetime('now'))
        ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json, processed = 1, created_at = datetime('now')`;

      if (isProduction() && !process.env.VITEST) {
        await this.d1Repo.executeWrite('durable_events', sql, [payloadJson]);
      } else {
        getDb().prepare(sql).run(payloadJson);
      }
    } catch {}
  }

  public async getExecutionTelemetry(): Promise<{
    lastRunAt: string | null;
    liveSearchesToday: number;
    liveVerifiedToday: number;
    dailyCap: number;
    cachedReviewsCount: number;
    lastProvider: string | null;
    lastQuery: string | null;
    lastStatusCode: number | null;
    executionStatus: 'LIVE_PROVIDER_VERIFIED' | 'CACHE_AVAILABLE' | 'UNAVAILABLE' | 'DAILY_CAP_REACHED' | 'CONFIGURED_NOT_YET_CALLED';
  }> {
    const today = this.getTodayUtcDate();
    const dailyCap = this.getDailyLiveSearchCap();
    const cachedReviewsCount = await this.getCachedCount();
    const liveSearchesToday = await this.getLiveSearchesTodayCount();
    const liveVerifiedToday = await this.getLiveVerifiedTodayCount();
    const hasConfiguredProvider = this.hasConfiguredSearchProvider();

    let persisted: any = null;
    try {
      const row = isProduction() && !process.env.VITEST
        ? await this.d1Repo.queryOne<{ payload_json?: string; created_at?: string }>(
            'durable_events',
            `SELECT payload_json, created_at FROM durable_events WHERE id = 'youtube_review_engine_latest' LIMIT 1`
          )
        : (getDb().prepare(
            `SELECT payload_json, created_at FROM durable_events WHERE id = 'youtube_review_engine_latest' LIMIT 1`
          ).get() as { payload_json?: string; created_at?: string } | undefined);
      if (row?.payload_json) {
        persisted = JSON.parse(row.payload_json);
      }
    } catch {}

    let lastLogRow: { created_at?: string; status_code?: number; provider?: string; query_text?: string } | undefined;
    try {
      lastLogRow = getDb().prepare(`
        SELECT created_at, status_code, provider, query_text
        FROM search_queries_log
        WHERE LOWER(provider) IN ('youtube', 'youtube_api', 'youtube_search')
        ORDER BY created_at DESC LIMIT 1
      `).get() as any;
    } catch {}

    const lastRunAt: string | null =
      (typeof persisted?.lastRunAt === 'string' ? persisted.lastRunAt : null) ||
      (typeof lastLogRow?.created_at === 'string' ? lastLogRow.created_at : null) ||
      this.lastLiveCall?.ranAt ||
      null;

    const persistedLiveToday = persisted?.windowDate === today ? Number(persisted?.liveSearchesToday || 0) : 0;
    const persistedVerifiedToday = persisted?.windowDate === today ? Number(persisted?.liveVerifiedToday || 0) : 0;
    const effectiveLiveToday = Math.max(liveSearchesToday, persistedLiveToday);
    const effectiveVerifiedToday = Math.max(liveVerifiedToday, persistedVerifiedToday);

    const lastStatusCode: number | null =
      (typeof this.lastLiveCall?.statusCode === 'number' ? this.lastLiveCall.statusCode : null) ??
      (typeof lastLogRow?.status_code === 'number' ? lastLogRow.status_code : null) ??
      (typeof persisted?.lastStatusCode === 'number' ? persisted.lastStatusCode : null);

    const authRejected = lastStatusCode === 401 || lastStatusCode === 403;

    let executionStatus: 'LIVE_PROVIDER_VERIFIED' | 'CACHE_AVAILABLE' | 'UNAVAILABLE' | 'DAILY_CAP_REACHED' | 'CONFIGURED_NOT_YET_CALLED';
    if (effectiveLiveToday >= dailyCap) {
      executionStatus = 'DAILY_CAP_REACHED';
    } else if (effectiveVerifiedToday > 0) {
      executionStatus = 'LIVE_PROVIDER_VERIFIED';
    } else if (authRejected) {
      executionStatus = 'UNAVAILABLE';
    } else if (!hasConfiguredProvider && cachedReviewsCount === 0) {
      executionStatus = 'UNAVAILABLE';
    } else if (cachedReviewsCount > 0) {
      executionStatus = 'CACHE_AVAILABLE';
    } else {
      executionStatus = 'CONFIGURED_NOT_YET_CALLED';
    }

    return {
      lastRunAt,
      liveSearchesToday: effectiveLiveToday,
      liveVerifiedToday: effectiveVerifiedToday,
      dailyCap,
      cachedReviewsCount,
      lastProvider: persisted?.lastProvider || lastLogRow?.provider || this.lastLiveCall?.provider || null,
      lastQuery: persisted?.lastQuery || lastLogRow?.query_text || this.lastLiveCall?.query || null,
      lastStatusCode,
      executionStatus
    };
  }

  /**
   * Resolves 2-3 YouTube review references for a given deal.
   */
  public async resolveReviewsForDeal(
    deal: { id: string; title: string; merchant?: string; category?: string; [key: string]: any },
    options?: { cacheOnly?: boolean }
  ): Promise<YouTubeReview[]> {
    if (!deal || !deal.id) return [];

    if (options?.cacheOnly) {
      const cached = await this.getCachedReviews(deal.id);
      if (Array.isArray(cached) && cached.length > 0) {
        return cached.filter((r) => this.isRelevantReview(r, deal));
      }
      return [];
    }

    const existing = this.inFlightMulti.get(deal.id);
    if (existing) return existing;

    const lookupPromise = this.executeResolveReviews(deal);
    this.inFlightMulti.set(deal.id, lookupPromise);
    try {
      return await lookupPromise;
    } finally {
      this.inFlightMulti.delete(deal.id);
    }
  }

  /**
   * Resolves a single primary YouTube review for backwards compatibility.
   */
  public async resolveReviewForDeal(
    deal: { id: string; title: string; merchant?: string; category?: string; [key: string]: any },
    options?: { cacheOnly?: boolean }
  ): Promise<YouTubeReview | null> {
    const reviews = await this.resolveReviewsForDeal(deal, options);
    return reviews[0] || null;
  }

  private async executeResolveReviews(deal: { id: string; title: string; merchant?: string; category?: string; [key: string]: any }): Promise<YouTubeReview[]> {
    // 1. D1 durable cache hit
    const cached = await this.getCachedReviews(deal.id);
    if (cached === 'NOT_FOUND') {
      return [];
    }
    if (Array.isArray(cached) && cached.length > 0) {
      const relevantCached = cached.filter((r) => this.isRelevantReview(r, deal));
      if (relevantCached.length > 0) return relevantCached;
    }

    // Never spend live YouTube/Tavily quota on excluded health/skincare or low-payout apparel/clothing items
    if (isExcludedHealthSkincareMerchant(deal) || isLowPayoutApparelItem(deal)) {
      return [];
    }

    const cleanTitle = this.cleanTitleForSearch(deal.title || 'Product');
    if (!cleanTitle) return [];

    const ytApiKey = normalizeSecretValue(process.env.YOUTUBE_API_KEY || process.env.GOOGLE_API_KEY);
    const tavilyKey = normalizeSecretValue(process.env.TAVILY_API_KEY);
    const hasKeys = Boolean(
      (ytApiKey && !isPlaceholderCredential(ytApiKey)) ||
      (tavilyKey && !isPlaceholderCredential(tavilyKey))
    );
    if (!process.env.VITEST && !hasKeys) {
      return [];
    }

    // Strict daily free-tier cap enforcement (never exhaust YouTube/Tavily quota)
    const dailyCap = this.getDailyLiveSearchCap();
    const usedToday = await this.getLiveSearchesTodayCount();
    if (usedToday >= dailyCap) {
      return [];
    }

    // Helper to normalize array vs single review object (for tests/legacy spies)
    const normalizeReviews = (res: any): YouTubeReview[] => {
      if (!res) return [];
      if (Array.isArray(res)) return res;
      if (typeof res === 'object' && (res.videoId || res.videoUrl || res.url)) return [res];
      return [];
    };

    // 2. Primary: YouTube API (enforces atomic per-call dailyCap inside searchYouTubeApi)
    const rawYt = await this.searchYouTubeApi(cleanTitle, 3);
    let reviews = normalizeReviews(rawYt).filter((r) => this.isRelevantReview(r, deal));

    // 3. Fallback: Tavily Search (enforces atomic per-call dailyCap inside searchTavilyFallback)
    if (reviews.length === 0 && (await this.getLiveSearchesTodayCount()) < dailyCap) {
      const rawTavily = await this.searchTavilyFallback(cleanTitle, 3);
      reviews = normalizeReviews(rawTavily).filter((r) => this.isRelevantReview(r, deal));
    }

    // 4. Cache durably if found; do NOT poison negative cache if skipped strictly due to daily cap
    if (reviews && reviews.length > 0) {
      await this.cacheReviews(deal.id, reviews);
      return reviews;
    } else {
      if ((await this.getLiveSearchesTodayCount()) < dailyCap) {
        await this.cacheNegativeResult(deal.id);
      }
      return [];
    }
  }

  private async loadCachedReviewPool(): Promise<YouTubeReview[]> {
    const shouldUseMemCache =
      !process.env.VITEST ||
      process.env.ALLOW_D1_CACHE_IN_TEST === 'true' ||
      process.env.ALLOW_PUBLIC_API_CACHE_IN_TEST === 'true';
    if (shouldUseMemCache && this.reviewPoolCache && Date.now() < this.reviewPoolCache.expiresAt) {
      return this.reviewPoolCache.reviews;
    }

    const sql = `SELECT payload_json FROM durable_events WHERE event_type = 'YOUTUBE_REVIEW_CACHED' AND payload_json NOT LIKE '%"notFound":true%' ORDER BY created_at DESC LIMIT 60`;
    let rows: Array<{ payload_json?: string }> = [];
    try {
      if (isProduction() && !process.env.VITEST) {
        rows = await this.d1Repo.query<{ payload_json: string }>('durable_events', sql, []);
      } else {
        rows = getDb().prepare(sql).all() as Array<{ payload_json: string }>;
      }
    } catch {
      rows = [];
    }

    const pool: YouTubeReview[] = [];
    const seenVideoIds = new Set<string>();
    for (const row of rows) {
      if (!row?.payload_json) continue;
      try {
        const parsed = JSON.parse(row.payload_json);
        const list = Array.isArray(parsed) ? parsed : [parsed];
        for (const rev of list) {
          if (!rev || rev.notFound || !rev.videoId || !rev.title || seenVideoIds.has(rev.videoId)) continue;
          const hay = `${rev.title || ''} ${rev.channelTitle || ''} ${rev.description || ''}`;
          if (
            isExcludedHealthSkincareMerchant({ title: hay, name: hay }) ||
            isProhibitedHealthSkincareSupplementDeal({ title: hay, name: hay, category: hay })
          ) {
            continue;
          }
          seenVideoIds.add(rev.videoId);
          pool.push(rev as YouTubeReview);
        }
      } catch {}
    }

    if (shouldUseMemCache) {
      this.reviewPoolCache = {
        reviews: pool,
        expiresAt: Date.now() + YouTubeReviewEnricher.REVIEW_MEMORY_TTL_MS
      };
    }
    return pool;
  }

  private getSectorKeywordRegexes(sectorSlug?: string): RegExp[] {
    const slug = String(sectorSlug || '').toLowerCase();
    if (slug === 'entertainment-cards' || slug.includes('card') || slug.includes('bfsi')) {
      return [/\bhdfc\b/i, /\bswiggy\b/i, /\baxis\b/i, /\bidfc\b/i, /\bcredit\s*card\b/i, /\bcashback\b/i, /\bicici\b/i, /\bsbi\b/i, /\bkotak\b/i];
    }
    if (slug === 'travel') {
      return [/\bmakemytrip\b/i, /\beasemytrip\b/i, /\bair\s*india\b/i, /\bgoibibo\b/i, /\bflight\b/i, /\bhotel\b/i];
    }
    if (slug === 'electronics') {
      return [/\bvijay\s*sales\b/i, /\btata\s*cliq\b/i, /\bcroma\b/i, /\blaptop\b/i, /\bsmartphone\b/i, /\bearbuds\b/i, /\bsamsung\b/i];
    }
    if (slug === 'home-furniture') {
      return [/\bpepperfry\b/i, /\bkurlon\b/i, /\bhavells\b/i, /\bwakefit\b/i, /\bmattress\b/i, /\bkitchen\b/i];
    }
    return [];
  }

  /**
   * Cache-only keyword + target ID lookup for /c/:slug calculator and comparison pages (zero external HTTP).
   */
  public async getCachedReviewsForKeywords(options: {
    targetIds?: string[];
    keywords: string[];
    sectorSlug?: string;
    limit?: number;
  }): Promise<Array<YouTubeReview & { targetTitle: string }>> {
    const maxItems = Math.max(1, Math.min(6, Number(options.limit || 3)));
    const collected: Array<YouTubeReview & { targetTitle: string }> = [];
    const seenVideoIds = new Set<string>();
    const cleanKeywords = Array.from(
      new Set(
        (options.keywords || [])
          .flatMap((k) => String(k || '').toLowerCase().replace(/[^a-z0-9\s]/g, ' ').split(/\s+/))
          .filter((t) => t.length >= 3 && !/^(calculator|compare|credit|card|india|bank|first|program|best|review|reviews)$/.test(t))
      )
    );

    const exactKeys = Array.from(new Set((options.targetIds || []).map((k) => String(k || '').trim()).filter(Boolean)));
    if (exactKeys.length > 0) {
      const batchMap = await this.getCachedReviewsBatch(exactKeys);
      for (const k of exactKeys) {
        const res = batchMap.get(k);
        if (!Array.isArray(res)) continue;
        for (const rev of res) {
          if (!rev?.videoId || seenVideoIds.has(rev.videoId)) continue;
          seenVideoIds.add(rev.videoId);
          collected.push({ ...rev, targetTitle: cleanKeywords[0] || k });
          if (collected.length >= maxItems) return collected;
        }
      }
    }

    const pool = await this.loadCachedReviewPool();
    if (pool.length > 0 && cleanKeywords.length > 0) {
      const scored = pool
        .filter((rev) => !seenVideoIds.has(rev.videoId))
        .map((rev) => {
          const hay = `${rev.title || ''} ${rev.channelTitle || ''} ${(rev as any).description || ''}`.toLowerCase();
          const hits = cleanKeywords.filter((kw) => new RegExp(`\\b${kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i').test(hay)).length;
          return { rev, hits };
        })
        .filter((x) => x.hits >= (cleanKeywords.length >= 2 ? 1 : 1))
        .sort((a, b) => b.hits - a.hits);

      for (const item of scored) {
        if (seenVideoIds.has(item.rev.videoId)) continue;
        seenVideoIds.add(item.rev.videoId);
        collected.push({ ...item.rev, targetTitle: cleanKeywords[0] || 'Comparison Review' });
        if (collected.length >= maxItems) return collected;
      }
    }

    if (collected.length === 0 && options.sectorSlug) {
      const sectorRegexes = this.getSectorKeywordRegexes(options.sectorSlug);
      for (const rev of pool) {
        if (seenVideoIds.has(rev.videoId)) continue;
        const hay = `${rev.title || ''} ${rev.channelTitle || ''}`;
        if (sectorRegexes.some((rx) => rx.test(hay))) {
          seenVideoIds.add(rev.videoId);
          collected.push({ ...rev, targetTitle: String(options.sectorSlug) });
          if (collected.length >= maxItems) return collected;
        }
      }
    }

    return collected;
  }

  /**
   * Cache-only lookup of verified YouTube reviews for a sector hub page (zero external HTTP during SSR).
   */
  public async getCachedReviewsForSector(
    sectorSlug: string,
    targets: Array<{ id: string; title: string; brand?: string }> = []
  ): Promise<Array<YouTubeReview & { targetTitle: string }>> {
    const collected: Array<YouTubeReview & { targetTitle: string }> = [];
    const seenVideoIds = new Set<string>();

    const lookupList: Array<{ key: string; title: string; brand?: string; skipRelevance?: boolean }> = [
      { key: `sector_hub:${String(sectorSlug || '').toLowerCase()}`, title: sectorSlug, skipRelevance: true },
      ...targets.slice(0, 8).map((t) => ({ key: t.id, title: t.title, brand: t.brand }))
    ];

    for (const item of lookupList) {
      const cached = await this.getCachedReviews(item.key);
      if (!Array.isArray(cached) || cached.length === 0) continue;
      for (const rev of cached) {
        if (!rev?.videoId || seenVideoIds.has(rev.videoId)) continue;
        if (!item.skipRelevance && !this.isRelevantReview(rev, { title: item.title, brand: item.brand })) {
          continue;
        }
        seenVideoIds.add(rev.videoId);
        collected.push({ ...rev, targetTitle: item.title });
        if (collected.length >= 3) return collected;
      }
    }

    if (collected.length < 3) {
      const pool = await this.loadCachedReviewPool();
      const sectorRegexes = this.getSectorKeywordRegexes(sectorSlug);
      for (const rev of pool) {
        if (seenVideoIds.has(rev.videoId)) continue;
        const matchedTarget = targets.find((t) => this.isRelevantReview(rev, { title: t.title, brand: t.brand }));
        const hay = `${rev.title || ''} ${rev.channelTitle || ''}`;
        if (matchedTarget || sectorRegexes.some((rx) => rx.test(hay))) {
          seenVideoIds.add(rev.videoId);
          collected.push({ ...rev, targetTitle: matchedTarget?.title || sectorSlug });
          if (collected.length >= 3) return collected;
        }
      }
    }

    return collected;
  }

  /**
   * Builds a strictly commercial-payout-prioritized list of YouTube review targets
   * from currently ACTIVE non-excluded campaigns and high-intent /compare/:slug pages:
   *   Tier 1: Active BFSI Credit Card campaigns & card comparisons
   *   Tier 2: Active Travel campaigns & travel comparisons
   *   Tier 3: Active High-Ticket Electronics & Home campaigns
   * Strictly excludes health/skincare/supplements and low-payout apparel/clothing.
   */
  public async buildHighPayoutYouTubeTargets(
    activeCampaignRows?: any[]
  ): Promise<Array<{ id: string; title: string; brand?: string; sectorSlug?: string; priorityTier: 1 | 2 | 3 }>> {
    let rows = Array.isArray(activeCampaignRows) ? activeCampaignRows : [];
    if (rows.length === 0) {
      const sql = `SELECT campaign_id, name, merchant_domain, status, payout_model, payout_rate, category
                   FROM cuelinks_campaigns
                   WHERE status IN ('ACTIVE', 'active')
                   ORDER BY updated_at DESC
                   LIMIT 120`;
      try {
        if (isProduction() && !process.env.VITEST) {
          rows = await this.d1Repo.query<any>('cuelinks_campaigns', sql, []);
        } else {
          rows = getDb().prepare(sql).all() as any[];
        }
      } catch {
        rows = [];
      }
    }

    const tier1: Array<{ id: string; title: string; brand?: string; sectorSlug: string; priorityTier: 1 }> = [];
    const tier2: Array<{ id: string; title: string; brand?: string; sectorSlug: string; priorityTier: 2 }> = [];
    const tier3: Array<{ id: string; title: string; brand?: string; sectorSlug: string; priorityTier: 3 }> = [];
    const seenIds = new Set<string>();

    const parseNumericPayout = (raw: any): number => {
      const m = String(raw || '').replace(/,/g, '').match(/(\d+(\.\d+)?)/);
      return m ? Number(m[1]) : 0;
    };

    const sortedRows = [...rows].sort((a, b) => {
      const aModel = String(a?.payout_model || '').toUpperCase() === 'CPL' ? 1000 : 0;
      const bModel = String(b?.payout_model || '').toUpperCase() === 'CPL' ? 1000 : 0;
      return bModel + parseNumericPayout(b?.payout_rate) - (aModel + parseNumericPayout(a?.payout_rate));
    });

    for (const row of sortedRows) {
      if (isExcludedHealthSkincareMerchant(row) || isLowPayoutApparelItem(row)) continue;
      const cid = String(row?.campaign_id || '').trim();
      const rawName = String(row?.name || '').trim();
      if (!cid || !rawName) continue;
      const targetId = `camp_${cid}`;
      if (seenIds.has(targetId)) continue;

      const tier = classifyYouTubePriorityTier({
        name: rawName,
        category: row?.category,
        merchant_domain: row?.merchant_domain
      });
      if (tier === 0) continue;

      const cleanName = this.cleanTitleForSearch(rawName.replace(/\b(CPL|CPS|CPA|CPI|India)\b/gi, ' ').trim());
      if (!cleanName) continue;
      seenIds.add(targetId);

      const brand = cleanName.split(/\s+/).slice(0, 2).join(' ');
      if (tier === 1 && tier1.length < 8) {
        tier1.push({
          id: targetId,
          title: `${cleanName} Review India`,
          brand,
          sectorSlug: 'entertainment-cards',
          priorityTier: 1
        });
      } else if (tier === 2 && tier2.length < 6) {
        tier2.push({
          id: targetId,
          title: `${cleanName} Booking Review India`,
          brand,
          sectorSlug: 'travel',
          priorityTier: 2
        });
      } else if (tier === 3 && tier3.length < 6) {
        const isHome = /\b(pepperfry|kurlon|wakefit|urban\s*ladder|home|furniture|mattress)\b/i.test(
          `${rawName} ${row?.category || ''}`
        );
        tier3.push({
          id: targetId,
          title: `${cleanName} Review India`,
          brand,
          sectorSlug: isHome ? 'home-furniture' : 'electronics',
          priorityTier: 3
        });
      }
    }

    const fallbackHubTargets: Array<{ id: string; title: string; brand?: string; sectorSlug: string; priorityTier: 1 | 2 | 3 }> = [
      { id: 'camp_5507', title: 'HDFC Swiggy Credit Card Review Cashback India', brand: 'HDFC', sectorSlug: 'entertainment-cards', priorityTier: 1 },
      { id: 'camp_4615', title: 'Axis Bank Credit Card Review India', brand: 'Axis', sectorSlug: 'entertainment-cards', priorityTier: 1 },
      { id: 'sector_hub:entertainment-cards', title: 'HDFC Swiggy Credit Card Axis Bank Credit Card Review India', brand: 'HDFC', sectorSlug: 'entertainment-cards', priorityTier: 1 },
      { id: 'camp_3801', title: 'MakeMyTrip Flight Hotel Booking Offers Review India', brand: 'MakeMyTrip', sectorSlug: 'travel', priorityTier: 2 },
      { id: 'camp_5622', title: 'Air India Domestic International Flight Review India', brand: 'Air India', sectorSlug: 'travel', priorityTier: 2 },
      { id: 'sector_hub:travel', title: 'MakeMyTrip Hotels EaseMyTrip Air India Booking Review India', brand: 'MakeMyTrip', sectorSlug: 'travel', priorityTier: 2 },
      { id: 'sector_hub:electronics', title: 'Vijay Sales Tata Cliq Croma Electronics Review India', brand: 'Vijay Sales', sectorSlug: 'electronics', priorityTier: 3 },
      { id: 'sector_hub:home-furniture', title: 'Pepperfry Kurlon Havells Home Furniture Review India', brand: 'Pepperfry', sectorSlug: 'home-furniture', priorityTier: 3 }
    ];

    const mergedTargets = [
      ...fallbackHubTargets.slice(0, 3),
      ...tier1,
      ...fallbackHubTargets.slice(3, 6),
      ...tier2,
      ...tier3,
      fallbackHubTargets[6],
      fallbackHubTargets[7]
    ];
    const deduped: typeof mergedTargets = [];
    const mergedSeen = new Set<string>();
    for (const item of mergedTargets) {
      if (mergedSeen.has(item.id)) continue;
      mergedSeen.add(item.id);
      deduped.push(item);
    }
    return deduped;
  }

  /**
   * Bounded autonomous batch enrichment for top active sector hubs and comparison/deal targets.
   * Strictly honors daily free-tier caps (<= 15/day), ranks strictly by commercial payout priority
   * (BFSI -> Travel -> High-Ticket Electronics/Home), and skips low-payout apparel and cached items.
   */
  public async enrichSectorHubsAndTopComparisons(options?: {
    maxLiveSearches?: number;
    activeCampaignRows?: any[];
    targets?: Array<{ id: string; title: string; brand?: string; sectorSlug?: string; category?: string }>;
    signal?: AbortSignal;
    timeoutMs?: number;
  }): Promise<{
    attempted: number;
    cachedHits: number;
    liveLookups: number;
    reviewsAttached: number;
    stoppedByQuotaCap: boolean;
  }> {
    const dailyCap = this.getDailyLiveSearchCap();
    const maxLive = Math.max(1, Math.min(dailyCap, Number(options?.maxLiveSearches ?? 3)));

    let targets: Array<{ id: string; title: string; brand?: string; sectorSlug?: string; category?: string }>;
    if (options?.targets && options.targets.length > 0) {
      // Strictly drop low-payout apparel & health/skincare targets and rank BFSI -> Travel -> Electronics/Home first
      const filtered = options.targets.filter(
        (t) => !isExcludedHealthSkincareMerchant(t) && !isLowPayoutApparelItem(t)
      );
      targets = filtered.sort((a, b) => {
        const tierA = classifyYouTubePriorityTier(a) || 99;
        const tierB = classifyYouTubePriorityTier(b) || 99;
        return tierA - tierB;
      });
    } else {
      targets = await this.buildHighPayoutYouTubeTargets(options?.activeCampaignRows);
    }

    let attempted = 0;
    let cachedHits = 0;
    let liveLookups = 0;
    let reviewsAttached = 0;
    let stoppedByQuotaCap = false;

    const deadlineMs = Date.now() + Math.max(500, Math.min(4500, Number(options?.timeoutMs ?? 4500)));

    for (const target of targets) {
      if (options?.signal?.aborted || Date.now() >= deadlineMs) {
        break;
      }
      attempted++;
      const existing = await this.getCachedReviews(target.id);
      if (Array.isArray(existing) && existing.length > 0) {
        cachedHits++;
        reviewsAttached += existing.length;
        continue;
      }
      if (existing === 'NOT_FOUND') {
        cachedHits++;
        continue;
      }

      const usedToday = await this.getLiveSearchesTodayCount();
      if (usedToday >= dailyCap || liveLookups >= maxLive) {
        stoppedByQuotaCap = usedToday >= dailyCap;
        break;
      }

      const beforeTargetUsed = usedToday;
      const found = await this.resolveReviewsForDeal({
        id: target.id,
        title: target.title,
        brand: target.brand
      });
      const afterTargetUsed = await this.getLiveSearchesTodayCount();
      const targetCalls = Math.max(0, afterTargetUsed - beforeTargetUsed);
      liveLookups += targetCalls > 0 ? targetCalls : 1;
      if (found.length > 0) {
        reviewsAttached += found.length;
        if (target.sectorSlug && target.id !== `sector_hub:${target.sectorSlug}`) {
          const existingHub = await this.getCachedReviews(`sector_hub:${target.sectorSlug}`);
          if (!Array.isArray(existingHub) || existingHub.length === 0) {
            await this.cacheReviews(`sector_hub:${target.sectorSlug}`, found.slice(0, 3));
          }
        }
      }
      if (afterTargetUsed >= dailyCap) {
        stoppedByQuotaCap = true;
        break;
      }
    }

    // Record honest heartbeat telemetry (distinguish LIVE_PROVIDER_VERIFIED vs CACHE_AVAILABLE vs UNAVAILABLE vs DAILY_CAP_REACHED)
    try {
      const nowIso = new Date().toISOString();
      const today = nowIso.slice(0, 10);
      const liveSearchesToday = await this.getLiveSearchesTodayCount();
      const liveVerifiedToday = await this.getLiveVerifiedTodayCount();
      const cachedCount = await this.getCachedCount();
      const hasConfiguredProvider = this.hasConfiguredSearchProvider();
      const lastLiveStatus = liveLookups > 0 ? (this.lastLiveCall?.statusCode ?? null) : null;
      const authRejected = lastLiveStatus === 401 || lastLiveStatus === 403;
      const heartbeatStatus = liveSearchesToday >= dailyCap || stoppedByQuotaCap
        ? 'DAILY_CAP_REACHED'
        : liveVerifiedToday > 0
        ? 'LIVE_PROVIDER_VERIFIED'
        : authRejected || (!hasConfiguredProvider && cachedCount === 0)
        ? 'UNAVAILABLE'
        : cachedCount > 0
        ? 'CACHE_AVAILABLE'
        : 'CONFIGURED_NOT_YET_CALLED';
      const payloadJson = JSON.stringify({
        lastRunAt: nowIso,
        windowDate: today,
        liveSearchesToday,
        liveVerifiedToday,
        dailyCap,
        lastProvider: liveVerifiedToday > 0 ? (this.lastLiveCall?.provider || 'youtube_api') : (cachedCount > 0 ? 'cache' : null),
        lastQuery: targets[0]?.title?.slice(0, 120) || 'sector_hub_enrichment',
        lastStatusCode: lastLiveStatus,
        lastResultsCount: reviewsAttached,
        cachedReviewsCount: cachedCount,
        status: heartbeatStatus
      });
      const sql = `INSERT INTO durable_events (id, event_type, business_id, organization_id, payload_json, processed, created_at)
        VALUES ('youtube_review_engine_latest', 'YOUTUBE_REVIEW_ENGINE_TELEMETRY', 'biz_platform_aro', 'org_owner_primary', ?, 1, datetime('now'))
        ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json, processed = 1, created_at = datetime('now')`;
      if (isProduction() && !process.env.VITEST) {
        await this.d1Repo.executeWrite('durable_events', sql, [payloadJson]);
      } else {
        getDb().prepare(sql).run(payloadJson);
      }
    } catch {}

    return { attempted, cachedHits, liveLookups, reviewsAttached, stoppedByQuotaCap };
  }

  /**
   * Enriches a deal object with youtubeReview and youtubeReviews properties.
   */
  public async enrichDeal<T extends { id: string; title: string; youtubeReview?: any; youtubeReviews?: any }>(
    deal: T,
    options?: { cacheOnly?: boolean }
  ): Promise<T> {
    if (!deal) return deal;
    try {
      const reviews = await this.resolveReviewsForDeal(deal, options);
      return {
        ...deal,
        youtubeReview: reviews[0] || null,
        youtubeReviews: reviews
      };
    } catch {
      return {
        ...deal,
        youtubeReview: null,
        youtubeReviews: []
      };
    }
  }

  /**
   * Enriches an array of deals with youtubeReview properties.
   * Defaults to cacheOnly=true for public listing routes so crawlers/visitors never exhaust daily live YouTube quota on legacy apparel deals.
   */
  public async enrichDeals<T extends { id: string; title: string; youtubeReview?: any }>(
    deals: T[],
    maxEnrich: number = 8,
    options?: { cacheOnly?: boolean }
  ): Promise<T[]> {
    if (!Array.isArray(deals) || deals.length === 0) return [];
    const cacheOnly = options?.cacheOnly !== undefined ? options.cacheOnly : true;
    const topSlice = deals.slice(0, maxEnrich);
    const remaining = deals.slice(maxEnrich);

    if (cacheOnly) {
      try {
        const batchMap = await this.getCachedReviewsBatch(topSlice.map((d) => String(d?.id || '')));
        const enrichedTop = topSlice.map((deal) => {
          const cached = deal?.id ? batchMap.get(deal.id) : null;
          const relevant = Array.isArray(cached) ? cached.filter((r) => this.isRelevantReview(r, deal)) : [];
          return {
            ...deal,
            youtubeReview: relevant[0] || null,
            youtubeReviews: relevant
          };
        });
        return [
          ...enrichedTop,
          ...remaining.map(d => ({ ...d, youtubeReview: d.youtubeReview || null }))
        ];
      } catch {}
    }

    const enrichedTop: T[] = [];
    for (const deal of topSlice) {
      enrichedTop.push(await this.enrichDeal(deal, { cacheOnly }));
    }

    return [
      ...enrichedTop,
      ...remaining.map(d => ({ ...d, youtubeReview: d.youtubeReview || null }))
    ];
  }

  private cachedCountMemo: { count: number; expiresAt: number } | null = null;

  /**
   * Counts total cached YouTube reviews in D1 durable_events (180s TTL memo to avoid repeated full scans).
   */
  public async getCachedCount(): Promise<number> {
    if (!process.env.VITEST && this.cachedCountMemo && Date.now() < this.cachedCountMemo.expiresAt) {
      return this.cachedCountMemo.count;
    }
    try {
      let count = 0;
      if (isProduction() && !process.env.VITEST) {
        const row = await this.d1Repo.queryOne<{ cnt: number }>(
          'durable_events',
          `SELECT COUNT(*) as cnt FROM durable_events WHERE event_type = 'YOUTUBE_REVIEW_CACHED' AND payload_json NOT LIKE '%"notFound":true%'`
        );
        count = Number(row?.cnt || 0);
      } else {
        const row = getDb().prepare(
          `SELECT COUNT(*) as cnt FROM durable_events WHERE event_type = 'YOUTUBE_REVIEW_CACHED' AND payload_json NOT LIKE '%"notFound":true%'`
        ).get() as any;
        count = Number(row?.cnt || 0);
      }
      this.cachedCountMemo = { count, expiresAt: Date.now() + 180_000 };
      return count;
    } catch {
      return 0;
    }
  }
}
