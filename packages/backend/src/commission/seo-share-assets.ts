/**
 * Deterministic Zero-Dependency Social Share Assets & Organic Discovery Feeds
 *
 * - Crisp 1200x630 Open Graph SVG preview cards for `/og/compare/:slug.svg` and `/og/sector/:slug.svg`
 * - Automatic RSS 2.0 XML feed (`/feeds/comparisons.xml`) for active `/compare/:slug` & `/deals/sector/:slug`
 * - Strict XML escaping on every dynamic field, zero external network fetches, and strict
 *   `lrn_block_health_skincare_supplements` enforcement.
 */

import { EVERGREEN_SECTOR_HUBS, isExcludedHealthSkincareMerchant, sanitizeConsumerBrandName } from '@ai-marketing/shared';
import { getCanonicalBaseUrl } from '../config/env.js';
import {
  ComparisonPageData,
  ComparisonPageSummary,
  isExcludedComparisonSlug
} from './campaign-comparison-page.js';
import type { SectorHubData } from './sector-hub-page.js';

export function escapeXml(raw: unknown): string {
  return String(raw ?? '')
    .replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function wrapLines(text: string, maxCharsPerLine: number, maxLines: number): string[] {
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return ['Verified Partner Comparison'];
  const lines: string[] = [];
  let current = '';

  for (const word of words) {
    const candidate = current ? `${current} ${word}` : word;
    if (candidate.length <= maxCharsPerLine) {
      current = candidate;
    } else {
      if (current) lines.push(current);
      current = word.slice(0, maxCharsPerLine);
      if (lines.length >= maxLines - 1) break;
    }
  }
  if (current && lines.length < maxLines) {
    lines.push(current);
  }
  if (lines.length === maxLines && words.join(' ').length > lines.join(' ').length + 2) {
    lines[maxLines - 1] = `${lines[maxLines - 1].slice(0, Math.max(8, maxCharsPerLine - 1))}…`;
  }
  return lines;
}

function getDisplayHost(siteUrl: string): string {
  try {
    return new URL(siteUrl).host;
  } catch {
    return 'ai-marketing-organization.onrender.com';
  }
}

function toRfc2822Date(isoDate?: string | null): string {
  const raw = String(isoDate || '').trim();
  const parsed = raw ? Date.parse(raw.length === 10 ? `${raw}T00:00:00.000Z` : raw) : NaN;
  const dt = Number.isFinite(parsed) ? new Date(parsed) : new Date();
  return dt.toUTCString();
}

export function renderComparisonOgSvg(
  page: ComparisonPageData,
  options?: { siteName?: string; siteUrl?: string }
): string {
  const siteUrl = (options?.siteUrl || getCanonicalBaseUrl()).replace(/\/$/, '');
  const siteName = sanitizeConsumerBrandName(options?.siteName || process.env.PUBLIC_SITE_NAME);
  const host = getDisplayHost(siteUrl);

  const titleLines = wrapLines(page.shortTitle || page.title, 34, 2);
  const partners = (page.campaigns || []).slice(0, 3);
  const badgeText = page.hasEstimator
    ? `VERIFIED INDIA COMPARISON • INTERACTIVE ESTIMATOR`
    : `VERIFIED INDIA PARTNER COMPARISON • #AFFILIATE`;

  const partnerCardsSvg = partners
    .map((p, idx) => {
      const cardWidth = partners.length === 2 ? 500 : 326;
      const gap = 24;
      const x = 72 + idx * (cardWidth + gap);
      const safeName = escapeXml((p.name || 'Verified Partner').slice(0, partners.length === 2 ? 34 : 24));
      const safeDomain = escapeXml((p.merchantDomain || '').slice(0, 30));
      const safeCookie = p.cookieDays ? `${p.cookieDays}d tracking window` : 'Active partner program';
      return `
  <g transform="translate(${x}, 330)">
    <rect x="0" y="0" width="${cardWidth}" height="156" rx="16" fill="#0f172a" stroke="#1e293b" stroke-width="2" />
    <rect x="20" y="20" width="84" height="24" rx="6" fill="#064e3b" />
    <text x="62" y="36" text-anchor="middle" fill="#6ee7b7" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="12" font-weight="700">ACTIVE</text>
    <text x="20" y="78" fill="#f8fafc" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="22" font-weight="800">${safeName}</text>
    <text x="20" y="108" fill="#38bdf8" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="15">${safeDomain}</text>
    <text x="20" y="136" fill="#94a3b8" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="13">${escapeXml(safeCookie)}</text>
  </g>`;
    })
    .join('');

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630" role="img" aria-label="${escapeXml(page.shortTitle)}">
  <defs>
    <linearGradient id="bgGrad" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#020617" />
      <stop offset="55%" stop-color="#0f172a" />
      <stop offset="100%" stop-color="#082f49" />
    </linearGradient>
    <linearGradient id="accentBar" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#10b981" />
      <stop offset="100%" stop-color="#06b6d4" />
    </linearGradient>
  </defs>
  <rect width="1200" height="630" fill="url(#bgGrad)" />
  <rect x="0" y="0" width="1200" height="8" fill="url(#accentBar)" />
  <rect x="72" y="56" width="540" height="36" rx="8" fill="#0f2937" stroke="#0e7490" stroke-width="1.5" />
  <text x="92" y="79" fill="#67e8f9" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="14" font-weight="700" letter-spacing="0.8">${escapeXml(badgeText)}</text>
  <text x="72" y="160" fill="#ffffff" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="48" font-weight="800">${escapeXml(titleLines[0] || page.shortTitle)}</text>
  ${titleLines[1] ? `<text x="72" y="218" fill="#e2e8f0" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="44" font-weight="800">${escapeXml(titleLines[1])}</text>` : ''}
  <text x="72" y="${titleLines[1] ? 270 : 224}" fill="#94a3b8" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="21">Compare active verified Indian partner programs side by side &amp; verify official T&amp;C before applying.</text>
  ${partnerCardsSvg}
  <line x1="72" y1="534" x2="1128" y2="534" stroke="#1e293b" stroke-width="2" />
  <text x="72" y="576" fill="#e2e8f0" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="18" font-weight="700">${escapeXml(siteName)}</text>
  <text x="72" y="600" fill="#64748b" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="14">${escapeXml(host)}${escapeXml(page.urlPath)}</text>
  <text x="1128" y="582" text-anchor="end" fill="#6ee7b7" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="15">Updated ${escapeXml(page.lastmod)} • Zero Fabricated Rates</text>
</svg>`;
}

export function renderSectorHubOgSvg(
  hubData: SectorHubData,
  options?: { siteName?: string; siteUrl?: string }
): string {
  const siteUrl = (options?.siteUrl || getCanonicalBaseUrl()).replace(/\/$/, '');
  const siteName = sanitizeConsumerBrandName(options?.siteName || process.env.PUBLIC_SITE_NAME);
  const host = getDisplayHost(siteUrl);
  const { hub, activeCampaigns } = hubData;
  const isEstimator = hub.slug === 'entertainment-cards' || hub.slug === 'travel';
  const titleLines = wrapLines(hub.title, 34, 2);
  const topPartners = (activeCampaigns || []).slice(0, 3);

  const partnerCardsSvg = topPartners.length > 0
    ? topPartners
        .map((c, idx) => {
          const cardWidth = topPartners.length === 1 ? 520 : topPartners.length === 2 ? 500 : 326;
          const x = 72 + idx * (cardWidth + 24);
          return `
  <g transform="translate(${x}, 330)">
    <rect x="0" y="0" width="${cardWidth}" height="150" rx="16" fill="#0f172a" stroke="#1e293b" stroke-width="2" />
    <text x="20" y="42" fill="#34d399" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="13" font-weight="700">VERIFIED ACTIVE PARTNER</text>
    <text x="20" y="84" fill="#f8fafc" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="22" font-weight="800">${escapeXml((c.name || '').slice(0, 28))}</text>
    <text x="20" y="118" fill="#38bdf8" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="15">${escapeXml((c.merchantDomain || '').slice(0, 30))}</text>
  </g>`;
        })
        .join('')
    : `
  <g transform="translate(72, 330)">
    <rect x="0" y="0" width="1056" height="140" rx="16" fill="#0f172a" stroke="#1e293b" stroke-width="2" />
    <text x="32" y="64" fill="#f8fafc" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="24" font-weight="700">Evergreen Verified Indian ${escapeXml(hub.shortLabel)} Partner Hub</text>
    <text x="32" y="102" fill="#94a3b8" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="17">Only currently active verified partner links &amp; transparent affiliate disclosures — zero fabricated discounts.</text>
  </g>`;

  const badge = isEstimator
    ? `EVERGREEN SECTOR HUB • SHAREABLE SPEND ESTIMATOR`
    : `VERIFIED INDIAN PARTNER HUB • #AFFILIATE`;

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="1200" height="630" viewBox="0 0 1200 630" role="img" aria-label="${escapeXml(hub.title)}">
  <defs>
    <linearGradient id="secBg" x1="0%" y1="0%" x2="100%" y2="100%">
      <stop offset="0%" stop-color="#020617" />
      <stop offset="55%" stop-color="#0f172a" />
      <stop offset="100%" stop-color="#064e3b" />
    </linearGradient>
    <linearGradient id="secBar" x1="0%" y1="0%" x2="100%" y2="0%">
      <stop offset="0%" stop-color="#06b6d4" />
      <stop offset="100%" stop-color="#10b981" />
    </linearGradient>
  </defs>
  <rect width="1200" height="630" fill="url(#secBg)" />
  <rect x="0" y="0" width="1200" height="8" fill="url(#secBar)" />
  <rect x="72" y="56" width="540" height="36" rx="8" fill="#064e3b" stroke="#10b981" stroke-width="1.5" />
  <text x="92" y="79" fill="#a7f3d0" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="14" font-weight="700" letter-spacing="0.8">${escapeXml(badge)}</text>
  <text x="72" y="160" fill="#ffffff" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="48" font-weight="800">${escapeXml(titleLines[0] || hub.title)}</text>
  ${titleLines[1] ? `<text x="72" y="218" fill="#e2e8f0" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="44" font-weight="800">${escapeXml(titleLines[1])}</text>` : ''}
  <text x="72" y="${titleLines[1] ? 270 : 224}" fill="#94a3b8" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="21">${escapeXml(`${activeCampaigns.length} active verified partners • Verified Partner Comparison • India`)}</text>
  ${partnerCardsSvg}
  <line x1="72" y1="534" x2="1128" y2="534" stroke="#1e293b" stroke-width="2" />
  <text x="72" y="576" fill="#e2e8f0" font-family="system-ui, -apple-system, Segoe UI, sans-serif" font-size="18" font-weight="700">${escapeXml(siteName)}</text>
  <text x="72" y="600" fill="#64748b" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="14">${escapeXml(host)}/deals/sector/${escapeXml(hub.slug)}</text>
  <text x="1128" y="582" text-anchor="end" fill="#67e8f9" font-family="ui-monospace, SFMono-Regular, Menlo, monospace" font-size="15">Updated ${escapeXml(hubData.lastUpdatedDate)} • #Affiliate</text>
</svg>`;
}

export function renderComparisonsRssXml(
  comparisons: ComparisonPageSummary[],
  hubLastmodMap: Map<string, string> = new Map(),
  options?: { siteName?: string; siteUrl?: string }
): string {
  const siteUrl = (options?.siteUrl || getCanonicalBaseUrl()).replace(/\/$/, '');
  const siteName = sanitizeConsumerBrandName(options?.siteName || process.env.PUBLIC_SITE_NAME);
  const feedUrl = `${siteUrl}/feeds/comparisons.xml`;
  const nowRfc = new Date().toUTCString();

  const itemsXml: string[] = [];

  for (const cmp of comparisons || []) {
    if (!cmp?.slug || isExcludedComparisonSlug(cmp.slug)) continue;
    if (isExcludedHealthSkincareMerchant({ name: cmp.title, category: cmp.sectorLabel })) continue;
    const shortSlug = cmp.shortSlug || cmp.slug;
    const link = cmp.urlPath?.startsWith('/c/')
      ? `${siteUrl}/c/${encodeURIComponent(shortSlug)}`
      : `${siteUrl}/compare/${encodeURIComponent(cmp.slug)}`;
    itemsXml.push(`    <item>
      <title>${escapeXml(cmp.title)}</title>
      <link>${escapeXml(link)}</link>
      <guid isPermaLink="true">${escapeXml(link)}</guid>
      <description>${escapeXml(cmp.description)}</description>
      <category>${escapeXml(cmp.sectorLabel)}</category>
      <pubDate>${escapeXml(toRfc2822Date(cmp.lastmod))}</pubDate>
    </item>`);
    if (!cmp.urlPath?.startsWith('/c/') && shortSlug) {
      const shortLink = `${siteUrl}/c/${encodeURIComponent(shortSlug)}`;
      itemsXml.push(`    <item>
      <title>${escapeXml(cmp.shortTitle || cmp.title)}</title>
      <link>${escapeXml(shortLink)}</link>
      <guid isPermaLink="true">${escapeXml(shortLink)}</guid>
      <description>${escapeXml(cmp.description)}</description>
      <category>${escapeXml(cmp.sectorLabel)}</category>
      <pubDate>${escapeXml(toRfc2822Date(cmp.lastmod))}</pubDate>
    </item>`);
    }
  }

  for (const hub of EVERGREEN_SECTOR_HUBS) {
    if (isExcludedHealthSkincareMerchant({ name: hub.title, category: hub.shortLabel })) continue;
    const link = `${siteUrl}/deals/sector/${encodeURIComponent(hub.slug)}`;
    const lastmod = hubLastmodMap.get(hub.slug) || new Date().toISOString().slice(0, 10);
    itemsXml.push(`    <item>
      <title>${escapeXml(hub.title)}</title>
      <link>${escapeXml(link)}</link>
      <guid isPermaLink="true">${escapeXml(link)}</guid>
      <description>${escapeXml(hub.description)}</description>
      <category>${escapeXml(hub.shortLabel)}</category>
      <pubDate>${escapeXml(toRfc2822Date(lastmod))}</pubDate>
    </item>`);
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>${escapeXml(siteName)} — Verified Indian Partner Comparisons &amp; Sector Hubs</title>
    <link>${escapeXml(siteUrl)}/</link>
    <atom:link href="${escapeXml(feedUrl)}" rel="self" type="application/rss+xml" />
    <description>Live updates for verified Indian credit card, travel, electronics, and home partner comparisons and interactive calculators. #Affiliate</description>
    <language>en-in</language>
    <lastBuildDate>${escapeXml(nowRfc)}</lastBuildDate>
${itemsXml.join('\n')}
  </channel>
</rss>`;
}
