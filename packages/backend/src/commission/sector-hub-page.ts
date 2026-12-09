/**
 * Evergreen Dynamic Sector Hubs (/deals/sector/:slug)
 *
 * Serves Google-indexable, zero-fabrication multi-sector hub pages backed strictly
 * by live ACTIVE Cuelinks campaigns, verified public_deals, and active partner_offers
 * using bounded SQL LIMITs to protect D1 read quota.
 */

import {
  EVERGREEN_SECTOR_HUBS,
  getSectorHubBySlug,
  groupAndRankCampaignsBySector,
  isExcludedHealthSkincareMerchant,
  normalizeCampaignToSectors,
  type CampaignLike,
  type EvergreenSectorHubDefinition,
  type RankedSectorCampaign,
  type TrendSectorCode
} from '@ai-marketing/shared';
import { D1RevenueRepository } from '../db/d1-revenue-repository.js';
import {
  getSectorTrendBanner,
  type SectorTrendBanner
} from '../discovery/trend-calendar-radar.js';
import {
  YouTubeReviewEnricher,
  type YouTubeReview
} from '../integrations/youtube-review-enricher.js';

export interface SectorHubUtmParams {
  utmSource?: string;
  utmMedium?: string;
  utmCampaign?: string;
}

export interface SectorHubDealItem {
  id: string;
  slug: string;
  title: string;
  merchant: string;
  brand: string;
  currentPriceINR: number | null;
  referencePriceINR: number | null;
  discountPercent: number | null;
  verifiedAt: string | null;
  trackedGoUrl: string;
  detailUrl: string;
}

export interface SectorHubOfferItem {
  id: string;
  offerSlug: string;
  title: string;
  description: string;
  priceINR: number | null;
  priceRange: string | null;
  verifiedAt: string | null;
  trackedGoUrl: string;
}

export interface SectorHubCampaignItem {
  campaignId: string;
  name: string;
  merchantDomain: string;
  payoutModel: string;
  cookieDays: number | null;
  payoutScore: number;
  updatedAt: string | null;
  trackedGoUrl: string;
}

export interface SectorHubData {
  hub: EvergreenSectorHubDefinition;
  banner: SectorTrendBanner;
  deals: SectorHubDealItem[];
  partnerOffers: SectorHubOfferItem[];
  activeCampaigns: SectorHubCampaignItem[];
  youtubeReviews: Array<YouTubeReview & { targetTitle: string }>;
  totalVerifiedItems: number;
  lastUpdatedDate: string;
}

function escapeHtml(raw: unknown): string {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeUtm(raw: unknown, maxLen = 64): string {
  const clean = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._:/-]+/g, '_')
    .slice(0, maxLen);
  return clean;
}

function buildTrackedGoUrl(
  basePath: string,
  slug: string,
  utm: SectorHubUtmParams
): string {
  const params = new URLSearchParams();
  params.set('utm_source', sanitizeUtm(utm.utmSource) || 'sector_hub');
  params.set('utm_medium', sanitizeUtm(utm.utmMedium) || 'organic');
  params.set('utm_campaign', sanitizeUtm(utm.utmCampaign) || `sector_${slug}`);
  return `${basePath}?${params.toString()}`;
}

function getTargetSectorSet(hub: EvergreenSectorHubDefinition): Set<TrendSectorCode> {
  return new Set<TrendSectorCode>([hub.sectorCode, ...(hub.additionalSectorCodes || [])]);
}

function matchesHubSectors(
  record: CampaignLike,
  targetSectors: ReadonlySet<TrendSectorCode>,
  activeMerchantDomains: ReadonlySet<string>
): boolean {
  if (isExcludedHealthSkincareMerchant(record)) {
    return false;
  }
  const norm = normalizeCampaignToSectors(record);
  if (norm.excluded) return false;
  if (norm.sectors.some((s) => targetSectors.has(s))) {
    return true;
  }
  if (norm.normalizedDomain && activeMerchantDomains.has(norm.normalizedDomain)) {
    return true;
  }
  return false;
}

/**
 * Loads bounded, strictly verified active campaigns, deals, and partner offers
 * for a single evergreen sector hub without spiking D1 read quotas.
 */
export async function loadSectorHubData(
  slug: string,
  options: { now?: Date; utm?: SectorHubUtmParams } = {}
): Promise<SectorHubData | null> {
  const hub = getSectorHubBySlug(slug);
  if (!hub) return null;

  const now = options.now ?? new Date();
  const utm = options.utm ?? {};
  const banner = getSectorTrendBanner(hub.sectorCode, now);
  const targetSectors = getTargetSectorSet(hub);
  const d1Repo = D1RevenueRepository.getInstance();

  // Bounded queries (LIMIT 250 / 40 / 40) to protect D1 row-read budgets while covering all 7 active sectors
  const [campaignRows, dealRows, offerRows] = await Promise.all([
    d1Repo
      .query<any>(
        'cuelinks_campaigns',
        `SELECT campaign_id, name, merchant_domain, status, payout_model, payout_rate, cookie_days, category, updated_at
         FROM cuelinks_campaigns
         WHERE UPPER(status) = 'ACTIVE'
         ORDER BY updated_at DESC
         LIMIT 250`,
        []
      )
      .catch(() => []),
    d1Repo
      .query<any>(
        'public_deals',
        `SELECT id, slug, canonical_slug, title, brand, merchant, category, sector_code,
                product_url, affiliate_url, current_price_inr, reference_price_inr,
                discount_percent, availability, verification_status, last_verified_at, updated_at
         FROM public_deals
         WHERE UPPER(availability) = 'IN_STOCK'
           AND UPPER(verification_status) IN ('VERIFIED', 'LIVE_VERIFIED')
         ORDER BY updated_at DESC
         LIMIT 40`,
        []
      )
      .catch(() => []),
    d1Repo
      .query<any>(
        'partner_offers',
        `SELECT id, title, offer_slug, category, description, price_inr, price_range,
                destination_url, authorized_tracking_url, status, availability, active, last_verified_at, updated_at
         FROM partner_offers
         WHERE active = 1 AND UPPER(status) = 'ACTIVE'
         ORDER BY updated_at DESC
         LIMIT 40`,
        []
      )
      .catch(() => [])
  ]);

  const grouped = groupAndRankCampaignsBySector(campaignRows || []);
  const seenCampaignIds = new Set<string>();
  const rankedCampaigns: RankedSectorCampaign<any>[] = [];
  for (const sector of targetSectors) {
    for (const item of grouped.get(sector) || []) {
      const cid = String(item.campaign.campaign_id || '');
      if (!cid || seenCampaignIds.has(cid)) continue;
      seenCampaignIds.add(cid);
      rankedCampaigns.push(item);
    }
  }
  rankedCampaigns.sort((a, b) => b.payoutScore - a.payoutScore);

  const activeMerchantDomains = new Set<string>(
    rankedCampaigns.map((c) => c.normalizedDomain).filter(Boolean)
  );

  const activeCampaigns: SectorHubCampaignItem[] = rankedCampaigns.slice(0, 16).map((item) => ({
    campaignId: String(item.campaign.campaign_id),
    name: String(item.campaign.name || item.normalizedDomain),
    merchantDomain: item.normalizedDomain,
    payoutModel: item.payoutModel,
    cookieDays:
      Number.isFinite(Number(item.campaign.cookie_days)) && Number(item.campaign.cookie_days) > 0
        ? Number(item.campaign.cookie_days)
        : null,
    payoutScore: item.payoutScore,
    updatedAt: item.campaign.updated_at ? String(item.campaign.updated_at) : null,
    trackedGoUrl: buildTrackedGoUrl(
      `/go/campaign/${encodeURIComponent(String(item.campaign.campaign_id))}`,
      hub.slug,
      utm
    )
  }));

  const deals: SectorHubDealItem[] = [];
  for (const row of dealRows || []) {
    if (
      !matchesHubSectors(
        {
          title: row.title,
          brand: row.brand,
          merchant: row.merchant,
          category: row.category,
          url: row.product_url
        },
        targetSectors,
        activeMerchantDomains
      )
    ) {
      continue;
    }
    const price = Number(row.current_price_inr);
    const refPrice = Number(row.reference_price_inr);
    const discountPct = Number(row.discount_percent);
    const validPrice = Number.isFinite(price) && price > 0 ? price : null;
    const validRef =
      validPrice !== null && Number.isFinite(refPrice) && refPrice > validPrice ? refPrice : null;
    const validDiscount =
      validRef !== null && Number.isFinite(discountPct) && discountPct > 0 && discountPct < 95
        ? Math.round(discountPct)
        : null;

    const dealSlug = String(row.slug || row.canonical_slug || row.id);
    deals.push({
      id: String(row.id),
      slug: dealSlug,
      title: String(row.title || ''),
      merchant: String(row.merchant || ''),
      brand: String(row.brand || row.merchant || ''),
      currentPriceINR: validPrice,
      referencePriceINR: validRef,
      discountPercent: validDiscount,
      verifiedAt: row.last_verified_at || row.updated_at || null,
      trackedGoUrl: buildTrackedGoUrl(`/go/${encodeURIComponent(String(row.id))}`, hub.slug, utm),
      detailUrl: `/deals/${encodeURIComponent(dealSlug)}`
    });
    if (deals.length >= 12) break;
  }

  const partnerOffers: SectorHubOfferItem[] = [];
  for (const row of offerRows || []) {
    if (
      !matchesHubSectors(
        {
          title: row.title,
          category: row.category,
          destination_url: row.destination_url
        },
        targetSectors,
        activeMerchantDomains
      )
    ) {
      continue;
    }
    const price = Number(row.price_inr);
    partnerOffers.push({
      id: String(row.id),
      offerSlug: String(row.offer_slug || row.id),
      title: String(row.title || ''),
      description: String(row.description || ''),
      priceINR: Number.isFinite(price) && price > 0 ? price : null,
      priceRange: row.price_range ? String(row.price_range) : null,
      verifiedAt: row.last_verified_at || row.updated_at || null,
      trackedGoUrl: buildTrackedGoUrl(
        `/go/offer/${encodeURIComponent(String(row.offer_slug || row.id))}`,
        hub.slug,
        utm
      )
    });
    if (partnerOffers.length >= 12) break;
  }

  const allTimestamps = [
    ...deals.map((d) => d.verifiedAt),
    ...partnerOffers.map((o) => o.verifiedAt),
    ...activeCampaigns.map((c) => c.updatedAt)
  ]
    .filter((v): v is string => typeof v === 'string' && v.length > 0 && Number.isFinite(Date.parse(v)))
    .map((v) => new Date(Date.parse(v)).toISOString().slice(0, 10))
    .sort();

  const lastUpdatedDate =
    allTimestamps.length > 0 ? allTimestamps[allTimestamps.length - 1] : banner.istDate;

  const youtubeReviews = await YouTubeReviewEnricher.getInstance()
    .getCachedReviewsForSector(
      hub.slug,
      [
        ...deals.slice(0, 4).map((d) => ({ id: d.id, title: d.title, brand: d.brand || d.merchant })),
        ...activeCampaigns.slice(0, 3).map((c) => ({ id: `camp_${c.campaignId}`, title: c.name, brand: c.name }))
      ]
    )
    .catch(() => []);

  return {
    hub,
    banner,
    deals,
    partnerOffers,
    activeCampaigns,
    youtubeReviews,
    totalVerifiedItems: deals.length + partnerOffers.length + activeCampaigns.length,
    lastUpdatedDate
  };
}

/**
 * Renders the SSR evergreen HTML page for /deals/sector/:slug with full SEO metadata,
 * valid Schema.org JSON-LD, live verified offers/campaigns, and mounted UTM-preserving
 * Buyer Preference Capture form.
 */
export function renderSectorHubHtml(
  data: SectorHubData,
  options: {
    siteUrl: string;
    siteName: string;
    utm?: SectorHubUtmParams;
  }
): string {
  const siteUrl = options.siteUrl.replace(/\/+$/, '');
  const siteName = options.siteName || 'Price Drop Deals';
  const utm = options.utm ?? {};
  const { hub, banner, deals, partnerOffers, activeCampaigns, youtubeReviews = [] } = data;
  const canonicalUrl = `${siteUrl}/deals/sector/${hub.slug}`;
  const ogImageUrl = `${siteUrl}/og-sitefix.jpg`;
  const pageTitle = `${hub.title} | ${siteName}`;
  const pageDesc = `${banner.headline} — ${hub.description}`;

  const safeUtmSource = sanitizeUtm(utm.utmSource);
  const safeUtmMedium = sanitizeUtm(utm.utmMedium);
  const safeUtmCampaign = sanitizeUtm(utm.utmCampaign);

  const itemListElements = [
    ...deals.map((d, idx) => ({
      '@type': 'ListItem',
      position: idx + 1,
      name: d.title,
      url: `${siteUrl}${d.detailUrl}`
    })),
    ...activeCampaigns.map((c, idx) => ({
      '@type': 'ListItem',
      position: deals.length + idx + 1,
      name: `${c.name} (${c.merchantDomain})`,
      url: `${siteUrl}${c.trackedGoUrl}`
    }))
  ];

  const jsonLd = JSON.stringify({
    '@context': 'https://schema.org',
    '@type': 'CollectionPage',
    name: hub.title,
    description: pageDesc,
    url: canonicalUrl,
    dateModified: data.lastUpdatedDate,
    isPartOf: {
      '@type': 'WebSite',
      name: siteName,
      url: `${siteUrl}/`
    },
    mainEntity: {
      '@type': 'ItemList',
      numberOfItems: itemListElements.length,
      itemListElement: itemListElements
    }
  }).replace(/</g, '\\u003c');

  const navSectorLinks = EVERGREEN_SECTOR_HUBS.map((item) => {
    const activeClass = item.slug === hub.slug ? ' class="pill active"' : ' class="pill"';
    return `<a href="/deals/sector/${escapeHtml(item.slug)}"${activeClass}>${escapeHtml(item.shortLabel)}</a>`;
  }).join('\n      ');

  const dealsSectionHtml =
    deals.length > 0
      ? `<section class="section" aria-labelledby="verified-deals-heading">
      <div class="section-head">
        <h2 id="verified-deals-heading">Live Verified Deals (${deals.length})</h2>
        <span class="disclosure-chip">#Affiliate &bull; #Ad &bull; Verified Price &amp; Stock</span>
      </div>
      <div class="card-grid">
        ${deals
          .map(
            (d) => `<article class="offer-card">
          <div>
            <div class="meta-row">
              <span class="merchant-tag">${escapeHtml(d.brand || d.merchant)}</span>
              <span class="badge-live">Verified In Stock</span>
            </div>
            <h3><a href="${escapeHtml(d.detailUrl)}">${escapeHtml(d.title)}</a></h3>
            <div class="price-row">
              ${d.currentPriceINR !== null ? `<span class="price-now">₹${d.currentPriceINR.toLocaleString('en-IN')}</span>` : `<span class="price-note">Check live price at store</span>`}
              ${d.referencePriceINR !== null ? `<span class="price-mrp">₹${d.referencePriceINR.toLocaleString('en-IN')}</span>` : ''}
              ${d.discountPercent !== null ? `<span class="discount-tag">${d.discountPercent}% off verified MRP</span>` : ''}
            </div>
          </div>
          <div class="card-actions">
            <a href="${escapeHtml(d.trackedGoUrl)}" target="_blank" rel="sponsored noopener noreferrer" class="btn btn-primary">Shop Verified Deal &rarr;</a>
            <a href="${escapeHtml(d.detailUrl)}" class="btn btn-secondary">Details</a>
          </div>
        </article>`
          )
          .join('')}
      </div>
    </section>`
      : '';

  const partnerOffersSectionHtml =
    partnerOffers.length > 0
      ? `<section class="section" aria-labelledby="partner-offers-heading">
      <div class="section-head">
        <h2 id="partner-offers-heading">Verified Partner Offers (${partnerOffers.length})</h2>
        <span class="disclosure-chip">Tracked Affiliate Partner Links</span>
      </div>
      <div class="card-grid">
        ${partnerOffers
          .map(
            (o) => `<article class="offer-card">
          <div>
            <div class="meta-row">
              <span class="merchant-tag">Verified Partner</span>
              <span class="badge-live">Active</span>
            </div>
            <h3>${escapeHtml(o.title)}</h3>
            ${o.description ? `<p class="card-desc">${escapeHtml(o.description.slice(0, 180))}</p>` : ''}
            <div class="price-row">
              ${o.priceINR !== null ? `<span class="price-now">₹${o.priceINR.toLocaleString('en-IN')}</span>` : o.priceRange ? `<span class="price-note">${escapeHtml(o.priceRange)}</span>` : '<span class="price-note">Live merchant pricing</span>'}
            </div>
          </div>
          <div class="card-actions">
            <a href="${escapeHtml(o.trackedGoUrl)}" target="_blank" rel="sponsored noopener noreferrer" class="btn btn-primary">Visit Official Partner &rarr;</a>
          </div>
        </article>`
          )
          .join('')}
      </div>
    </section>`
      : '';

  const campaignsSectionHtml =
    activeCampaigns.length > 0
      ? `<section class="section" aria-labelledby="active-partners-heading">
      <div class="section-head">
        <h2 id="active-partners-heading">Active Verified ${escapeHtml(hub.shortLabel)} Partners (${activeCampaigns.length})</h2>
        <span class="disclosure-chip">#Affiliate &bull; Direct Official Store Tracking</span>
      </div>
      <div class="card-grid">
        ${activeCampaigns
          .map(
            (c) => `<article class="offer-card">
          <div>
            <div class="meta-row">
              <span class="merchant-tag">${escapeHtml(c.merchantDomain)}</span>
              <span class="badge-live">Active Partner</span>
            </div>
            <h3>${escapeHtml(c.name)}</h3>
            <p class="card-desc">Verified active affiliate partner store for ${escapeHtml(hub.shortLabel)}. Live prices and availability are confirmed directly on the official store.</p>
          </div>
          <div class="card-actions">
            <a href="${escapeHtml(c.trackedGoUrl)}" target="_blank" rel="sponsored noopener noreferrer" class="btn btn-primary">Shop ${escapeHtml(c.name)} (#Affiliate) &rarr;</a>
          </div>
        </article>`
          )
          .join('')}
      </div>
    </section>`
      : '';

  const youtubeReviewsSectionHtml =
    youtubeReviews.length > 0
      ? `<section class="section" aria-labelledby="sector-reviews-heading">
      <div class="section-head">
        <h2 id="sector-reviews-heading">Independent Indian Video Reviews (${youtubeReviews.length})</h2>
        <span class="disclosure-chip">Verified YouTube Reviews &bull; Cached in D1</span>
      </div>
      <div class="card-grid">
        ${youtubeReviews
          .map(
            (rev) => `<article class="offer-card">
          <div>
            <div class="meta-row">
              <span class="merchant-tag">${escapeHtml(rev.channelTitle || 'YouTube Review')}</span>
              <span class="badge-live">Independent Video</span>
            </div>
            <h3>${escapeHtml(rev.title)}</h3>
            <p class="card-desc">Independent review reference for ${escapeHtml(hub.shortLabel)} buyers.</p>
          </div>
          <div class="card-actions">
            <a href="${escapeHtml(rev.videoUrl)}" target="_blank" rel="noopener noreferrer" class="btn btn-secondary">Watch on YouTube &rarr;</a>
          </div>
        </article>`
          )
          .join('')}
      </div>
    </section>`
      : '';

  const emptyStateHtml =
    data.totalVerifiedItems === 0
      ? `<section class="section empty-card" aria-labelledby="tracking-upcoming-heading">
      <h2 id="tracking-upcoming-heading">Tracking upcoming verified partner offers</h2>
      <p>
        We do not publish unverified listings or fabricated discounts. No active verified partner campaigns are currently live in
        <strong>${escapeHtml(hub.shortLabel)}</strong>. This hub automatically populates the moment an authorized partner campaign becomes active—subscribe below to get alerted first.
      </p>
    </section>`
      : '';

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(pageTitle)}</title>
  <meta name="description" content="${escapeHtml(pageDesc)}">
  <meta name="robots" content="index, follow">
  <link rel="canonical" href="${escapeHtml(canonicalUrl)}">
  <meta property="og:title" content="${escapeHtml(pageTitle)}">
  <meta property="og:description" content="${escapeHtml(pageDesc)}">
  <meta property="og:type" content="website">
  <meta property="og:url" content="${escapeHtml(canonicalUrl)}">
  <meta property="og:site_name" content="${escapeHtml(siteName)}">
  <meta property="og:image" content="${escapeHtml(ogImageUrl)}">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${escapeHtml(pageTitle)}">
  <meta name="twitter:description" content="${escapeHtml(pageDesc)}">
  <meta name="twitter:image" content="${escapeHtml(ogImageUrl)}">
  <script type="application/ld+json">${jsonLd}</script>
  <style>
    :root {
      color-scheme: dark;
      --bg: #070b14;
      --surface: #0f172a;
      --card: #111827;
      --border: #1e293b;
      --text: #f8fafc;
      --muted: #94a3b8;
      --accent: #06b6d4;
      --accent-2: #10b981;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.6;
    }
    nav.top-nav {
      background: rgba(11, 17, 32, 0.95);
      border-bottom: 1px solid var(--border);
      padding: 0.75rem 1rem;
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 0.6rem;
      position: sticky;
      top: 0;
      z-index: 30;
    }
    .brand { font-weight: 800; color: #fff; text-decoration: none; font-size: 0.95rem; }
    .nav-links { display: flex; gap: 0.9rem; flex-wrap: wrap; }
    .nav-links a { color: var(--muted); text-decoration: none; font-size: 0.84rem; font-weight: 600; }
    .nav-links a:hover, .nav-links a.active { color: var(--accent); }
    .container { max-width: 1040px; margin: 0 auto; padding: 1.75rem 1rem 3rem; }
    .sector-strip { display: flex; flex-wrap: wrap; gap: 0.45rem; margin-bottom: 1.4rem; }
    .pill {
      display: inline-block;
      padding: 0.35rem 0.75rem;
      border-radius: 6px;
      border: 1px solid var(--border);
      background: var(--surface);
      color: #cbd5e1;
      text-decoration: none;
      font-size: 0.8rem;
      font-weight: 600;
    }
    .pill:hover, .pill.active {
      border-color: var(--accent);
      color: #fff;
      background: rgba(6, 182, 212, 0.16);
    }
    .trend-banner {
      background: linear-gradient(135deg, rgba(6, 182, 212, 0.14), rgba(16, 185, 129, 0.1));
      border: 1px solid rgba(6, 182, 212, 0.35);
      border-radius: 12px;
      padding: 1.25rem 1.35rem;
      margin-bottom: 1.5rem;
    }
    .trend-badge {
      display: inline-block;
      font-size: 0.73rem;
      font-weight: 700;
      letter-spacing: 0.04em;
      text-transform: uppercase;
      color: #67e8f9;
      margin-bottom: 0.4rem;
    }
    .trend-banner h1 { font-size: 1.65rem; line-height: 1.25; margin-bottom: 0.45rem; color: #fff; }
    .trend-banner p { color: #cbd5e1; font-size: 0.94rem; }
    .disclosure-bar {
      font-size: 0.8rem;
      color: var(--muted);
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 0.65rem 0.9rem;
      margin-bottom: 1.5rem;
    }
    .disclosure-bar a { color: #38bdf8; text-decoration: none; }
    .section { margin-bottom: 1.85rem; }
    .section-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 0.5rem;
      margin-bottom: 0.9rem;
    }
    .section-head h2 { font-size: 1.2rem; color: #fff; }
    .disclosure-chip { font-size: 0.75rem; color: var(--muted); }
    .card-grid {
      display: grid;
      grid-template-columns: repeat(auto-fill, minmax(280px, 1fr));
      gap: 0.95rem;
    }
    .offer-card {
      background: var(--card);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 1rem;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      gap: 0.75rem;
    }
    .meta-row {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: 0.4rem;
      margin-bottom: 0.4rem;
    }
    .merchant-tag { font-size: 0.74rem; font-weight: 700; color: #38bdf8; text-transform: uppercase; }
    .badge-live {
      font-size: 0.7rem;
      font-weight: 700;
      color: #34d399;
      background: rgba(16, 185, 129, 0.14);
      border: 1px solid rgba(16, 185, 129, 0.3);
      padding: 0.12rem 0.45rem;
      border-radius: 4px;
    }
    .offer-card h3 { font-size: 1rem; line-height: 1.35; color: #fff; margin-bottom: 0.35rem; }
    .offer-card h3 a { color: #fff; text-decoration: none; }
    .card-desc { font-size: 0.84rem; color: var(--muted); }
    .price-row { display: flex; align-items: baseline; flex-wrap: wrap; gap: 0.45rem; margin-top: 0.45rem; }
    .price-now { font-size: 1.2rem; font-weight: 800; color: #fff; }
    .price-mrp { font-size: 0.82rem; color: var(--muted); text-decoration: line-through; }
    .discount-tag { font-size: 0.74rem; font-weight: 700; color: #34d399; }
    .price-note { font-size: 0.8rem; color: #cbd5e1; }
    .card-actions { display: flex; gap: 0.5rem; flex-wrap: wrap; padding-top: 0.55rem; border-top: 1px solid var(--border); }
    .btn {
      display: inline-block;
      padding: 0.52rem 0.85rem;
      border-radius: 7px;
      font-size: 0.82rem;
      font-weight: 700;
      text-decoration: none;
      cursor: pointer;
      border: none;
      text-align: center;
    }
    .btn-primary { background: #0284c7; color: #fff; flex: 1 1 auto; }
    .btn-primary:hover { background: #0369a1; }
    .btn-secondary { background: #1e293b; color: #e2e8f0; }
    .empty-card, .capture-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      padding: 1.25rem;
    }
    .empty-card h2, .capture-card h2 { font-size: 1.15rem; margin-bottom: 0.45rem; color: #fff; }
    .empty-card p, .capture-card p { font-size: 0.88rem; color: #cbd5e1; margin-bottom: 0.9rem; }
    .form-grid {
      display: grid;
      grid-template-columns: repeat(auto-fit, minmax(210px, 1fr));
      gap: 0.75rem;
      margin-bottom: 0.8rem;
    }
    label { display: block; font-size: 0.78rem; font-weight: 600; color: #cbd5e1; margin-bottom: 0.25rem; }
    input[type="email"], input[type="number"], input[type="text"] {
      width: 100%;
      background: #090d16;
      border: 1px solid #334155;
      border-radius: 7px;
      padding: 0.58rem 0.75rem;
      color: #fff;
      font-size: 0.86rem;
    }
    .consent-row {
      display: flex;
      align-items: flex-start;
      gap: 0.5rem;
      font-size: 0.8rem;
      color: #cbd5e1;
      margin-bottom: 0.9rem;
      cursor: pointer;
    }
    .form-status { margin-top: 0.65rem; font-size: 0.84rem; min-height: 1.2rem; }
    footer {
      border-top: 1px solid var(--border);
      background: #0b1120;
      padding: 1.5rem 1rem;
      text-align: center;
      color: var(--muted);
      font-size: 0.82rem;
    }
    footer a { color: #38bdf8; text-decoration: none; }
  </style>
</head>
<body>
  <nav class="top-nav" aria-label="Primary Navigation">
    <a href="/" class="brand">${escapeHtml(siteName)}</a>
    <div class="nav-links">
      <a href="/">Home</a>
      <a href="/deals" class="active">Verified Deals</a>
      <a href="/sitefix">SiteFix AI</a>
      <a href="/disclosure">Disclosure</a>
      <a href="/privacy">Privacy</a>
    </div>
  </nav>

  <main class="container">
    <div class="sector-strip" aria-label="Verified Deal Sectors">
      ${navSectorLinks}
    </div>

    <header class="trend-banner">
      <div class="trend-badge">${escapeHtml(banner.badge)} &bull; Updated ${escapeHtml(data.lastUpdatedDate)}</div>
      <h1>${escapeHtml(hub.title)}</h1>
      <p><strong>${escapeHtml(banner.headline)}:</strong> ${escapeHtml(banner.subtitle)}</p>
    </header>

    <div class="disclosure-bar">
      <strong>#Affiliate &bull; #Ad Disclosure:</strong> Outgoing partner links route through tracked <code>/go/</code> affiliate URLs and may earn a commission at zero extra cost to you. Prices and stock are shown only when verified in our database; never fabricated. <a href="/disclosure">Read full disclosure</a>.
    </div>

    ${dealsSectionHtml}
    ${partnerOffersSectionHtml}
    ${campaignsSectionHtml}
    ${youtubeReviewsSectionHtml}
    ${emptyStateHtml}

    <section class="capture-card" id="sector-preference-capture" aria-labelledby="capture-heading">
      <h2 id="capture-heading">Get Verified ${escapeHtml(hub.shortLabel)} Price-Drop Alerts</h2>
      <p>
        Tell us your budget for <strong>${escapeHtml(hub.shortLabel)}</strong>. We send double-opt-in alerts only when verified partners drop prices or activate seasonal offers—1-click unsubscribe anytime.
      </p>
      <form id="sectorWatchlistForm" action="/api/v1/public/watchlists/subscribe" method="POST">
        <input type="hidden" name="category" id="pref-category" value="${escapeHtml(hub.watchlistCategory)}">
        <input type="hidden" name="sectorSlug" id="pref-sector-slug" value="${escapeHtml(hub.slug)}">
        <input type="hidden" name="utm_source" id="pref-utm-source" value="${escapeHtml(safeUtmSource)}">
        <input type="hidden" name="utm_medium" id="pref-utm-medium" value="${escapeHtml(safeUtmMedium)}">
        <input type="hidden" name="utm_campaign" id="pref-utm-campaign" value="${escapeHtml(safeUtmCampaign)}">
        <div class="form-grid">
          <div>
            <label for="pref-email">Email Address *</label>
            <input id="pref-email" name="email" type="email" required placeholder="you@example.com">
          </div>
          <div>
            <label for="pref-budget">Max Budget (₹ INR, optional)</label>
            <input id="pref-budget" name="maxBudgetINR" type="number" min="100" max="500000" placeholder="e.g. ${hub.defaultBudgetPlaceholderINR}">
          </div>
          <div>
            <label for="pref-concern">Specific Need / Brand (optional)</label>
            <input id="pref-concern" name="concern" type="text" maxlength="120" placeholder="e.g. ${escapeHtml(banner.headline.slice(0, 48))}">
          </div>
        </div>
        <label class="consent-row">
          <input id="pref-consent" name="consentAccepted" type="checkbox" required>
          <span>I consent to double-opt-in ${escapeHtml(hub.shortLabel)} deal alerts and understand I can unsubscribe in 1 click anytime (<a href="/privacy" style="color:#38bdf8;">Privacy Policy</a>).</span>
        </label>
        <button type="submit" id="pref-submit" class="btn btn-primary">Subscribe to ${escapeHtml(hub.shortLabel)} Alerts</button>
        <div id="pref-status" class="form-status" role="status" aria-live="polite"></div>
      </form>
    </section>
  </main>

  <footer>
    <p>&copy; ${new Date().getFullYear()} ${escapeHtml(siteName)} &bull; #Affiliate Disclosure: Qualifying partner links may earn a commission.</p>
    <p style="margin-top:0.5rem;">
      <a href="/">Home</a> &bull;
      <a href="/deals">All Verified Deals</a> &bull;
      <a href="/sitefix">SiteFix AI</a> &bull;
      <a href="/sitemap.xml">Sitemap</a> &bull;
      <a href="/disclosure">Disclosure</a> &bull;
      <a href="/privacy">Privacy</a>
    </p>
  </footer>

  <script>
    (function () {
      var params = new URLSearchParams(window.location.search);
      var setIfPresent = function (key, id) {
        var val = params.get(key);
        var el = document.getElementById(id);
        if (val && el && !el.value) el.value = val.slice(0, 64);
      };
      setIfPresent('utm_source', 'pref-utm-source');
      setIfPresent('utm_medium', 'pref-utm-medium');
      setIfPresent('utm_campaign', 'pref-utm-campaign');

      var form = document.getElementById('sectorWatchlistForm');
      var statusEl = document.getElementById('pref-status');
      var submitBtn = document.getElementById('pref-submit');
      if (!form) return;

      form.addEventListener('submit', async function (ev) {
        ev.preventDefault();
        var consent = document.getElementById('pref-consent');
        if (!consent || !consent.checked) {
          statusEl.style.color = '#fbbf24';
          statusEl.textContent = 'Please check the consent box to subscribe.';
          return;
        }
        submitBtn.disabled = true;
        statusEl.style.color = '#94a3b8';
        statusEl.textContent = 'Saving your preference...';
        try {
          var payload = {
            email: (document.getElementById('pref-email').value || '').trim(),
            category: document.getElementById('pref-category').value || '${escapeHtml(hub.watchlistCategory)}',
            sectorSlug: document.getElementById('pref-sector-slug').value || '${escapeHtml(hub.slug)}',
            concern: (document.getElementById('pref-concern').value || '').trim() || undefined,
            maxBudgetINR: document.getElementById('pref-budget').value ? Number(document.getElementById('pref-budget').value) : undefined,
            consentAccepted: true,
            utm_source: document.getElementById('pref-utm-source').value || undefined,
            utm_medium: document.getElementById('pref-utm-medium').value || undefined,
            utm_campaign: document.getElementById('pref-utm-campaign').value || undefined
          };
          var res = await fetch('/api/v1/public/watchlists/subscribe', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
          });
          var json = await res.json().catch(function () { return {}; });
          if (res.ok && json.success) {
            statusEl.style.color = '#34d399';
            statusEl.textContent = json.confirmationEmailSent
              ? 'Subscribed! Check your inbox to confirm your double-opt-in alerts.'
              : 'Preference saved! Your verified alert request is recorded.';
            form.reset();
          } else {
            statusEl.style.color = '#f87171';
            statusEl.textContent = json.error || 'Unable to save subscription right now. Please try again.';
          }
        } catch (err) {
          statusEl.style.color = '#f87171';
          statusEl.textContent = 'Network error. Please retry in a moment.';
        } finally {
          submitBtn.disabled = false;
        }
      });
    })();
  </script>
</body>
</html>`;
}
