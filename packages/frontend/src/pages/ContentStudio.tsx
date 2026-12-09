import React, { useState, useEffect } from 'react';
import {
  FileText,
  CheckCircle2,
  Copy,
  ShieldCheck,
  Globe,
  ExternalLink,
  RefreshCw
} from 'lucide-react';
import { INDIAN_LANGUAGES } from '@ai-marketing/shared';
import { api } from '../services/api.js';

interface ContentStudioProps {
  contentAssets: any[];
  business?: any;
}

export const ContentStudio: React.FC<ContentStudioProps> = ({ contentAssets, business: propBusiness }) => {
  const [selectedLanguage, setSelectedLanguage] = useState<string>('ALL');
  const [selectedChannel, setSelectedChannel] = useState<string>('ALL');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [liveDeals, setLiveDeals] = useState<any[]>([]);
  const [comparisons, setComparisons] = useState<any[]>([]);
  const [buyerGuides, setBuyerGuides] = useState<any[]>([]);
  const [platformIntel, setPlatformIntel] = useState<any>(null);
  const [isRefreshingTemplates, setIsRefreshingTemplates] = useState<boolean>(false);
  const [refreshMessage, setRefreshMessage] = useState<string | null>(null);
  const [publicSiteUrl, setPublicSiteUrl] = useState<string>('https://ai-marketing-organization.onrender.com');

  const loadContentFeeds = async () => {
    const [dealsRes, cmpRes, guideRes, statusRes, intelRes] = await Promise.all([
      api.getPublicDeals(8).catch(() => null),
      api.getPublicComparisons(6).catch(() => null),
      api.getPublicBuyerGuides(6).catch(() => null),
      api.getPublicAutonomyStatus().catch(() => null),
      api.getPlatformIntelligence().catch(() => null)
    ]);
    const dealsList = dealsRes?.data?.deals ?? dealsRes?.deals ?? (Array.isArray(dealsRes?.data) ? dealsRes.data : []);
    const cmpList = cmpRes?.comparisons ?? cmpRes?.data?.comparisons ?? (Array.isArray(cmpRes?.data) ? cmpRes.data : []);
    const guideList = guideRes?.guides ?? guideRes?.data?.guides ?? (Array.isArray(guideRes?.data) ? guideRes.data : []);
    const rawSiteUrl = String(statusRes?.data?.publicSiteUrl || statusRes?.publicSiteUrl || '').trim().replace(/\/$/, '');
    if (rawSiteUrl && !/localhost|127\.0\.0\.1|ais-dev-/i.test(rawSiteUrl)) {
      setPublicSiteUrl(rawSiteUrl);
    }
    setLiveDeals(Array.isArray(dealsList) ? dealsList : []);
    setComparisons(Array.isArray(cmpList) ? cmpList : []);
    setBuyerGuides(Array.isArray(guideList) ? guideList : []);
    setPlatformIntel(intelRes?.data || null);
  };

  useEffect(() => {
    loadContentFeeds();
  }, []);

  const handleRefreshDeterministicTemplates = async () => {
    setIsRefreshingTemplates(true);
    setRefreshMessage(null);
    try {
      const res = await api.refreshPlatformIntelligence({ includeYouTube: false, includeContentTemplates: true });
      const count = res?.data?.templatesRefreshed ?? 0;
      setRefreshMessage(`Deterministic templates refreshed (${count} sector guide asset(s) updated without Gemini dependency).`);
      await loadContentFeeds();
    } catch (err: any) {
      setRefreshMessage(err?.message || 'Unable to refresh deterministic templates.');
    } finally {
      setIsRefreshingTemplates(false);
    }
  };

  const channels = ['ALL', 'SECTOR_HUB', 'INSTAGRAM', 'TELEGRAM', 'YOUTUBE', 'EMAIL', 'SEO_COMPARISON', 'BUYER_GUIDE'];

  const activeBiz = propBusiness || (() => {
    if (typeof window !== 'undefined') {
      try {
        const stored = localStorage.getItem('ai_marketing_active_business');
        if (stored) return JSON.parse(stored);
      } catch {}
    }
    return null;
  })();

  const bizName = activeBiz?.name || 'Single-Owner Catalog';

  // Convert live verified deals, /vs/ comparisons, and /best/ buyer guides into ready copyable distribution assets
  const safeLiveDeals = Array.isArray(liveDeals) ? liveDeals : [];
  const safeComparisons = Array.isArray(comparisons) ? comparisons : [];
  const safeBuyerGuides = Array.isArray(buyerGuides) ? buyerGuides : [];
  const canonicalOrigin = /localhost|127\.0\.0\.1|ais-dev-/i.test(publicSiteUrl)
    ? 'https://ai-marketing-organization.onrender.com'
    : publicSiteUrl.replace(/\/$/, '');

  const isSocialPermittedDeal = (d: any): boolean => {
    if (!d) return false;
    if (d.socialMediaPublishersAllowed !== true) return false;
    if (d.evidence?.socialMediaPublishersAllowed === false || d.evidenceJson?.socialMediaPublishersAllowed === false) return false;
    if (/dot\s*&\s*key/i.test(String(d.merchant || d.brand || ''))) return false;
    return true;
  };

  const socialPermittedDeals = safeLiveDeals.filter(isSocialPermittedDeal);

  const liveDistributionAssets = [
    ...socialPermittedDeals.map((d: any, idx: number) => {
      const price = Math.round(Number(d.dealPriceINR || d.currentPriceINR || 0));
      const ytLine = d.youtubeReview?.videoUrl ? `\nReview Video: ${d.youtubeReview.videoUrl}` : '';
      const dealKey = d.id || d.slug || idx;
      const dealSlug = String(d.slug || d.id || '').trim();
      const hasVerifiedAmazon = Boolean(d.amazonAffiliateUrl || d.affiliateNetwork === 'AMAZON_IN');
      const ctaCopy = hasVerifiedAmazon
        ? 'Comment "DEAL" or visit /ig for tracked Store + Amazon.in links.'
        : 'Comment "DEAL" or visit /ig for the tracked Official Store offer link.';
      return {
        id: `deal_ig_${dealKey}_${idx}`,
        title: d.title,
        channel: 'INSTAGRAM',
        language: 'English',
        content: `#Ad Verified Fair-Price Offer: ${d.title}\nLive Price: ₹${price.toLocaleString('en-IN')} on ${d.merchant}${ytLine}\n${ctaCopy}`,
        call_to_action: dealSlug ? `${canonicalOrigin}/deals/${encodeURIComponent(dealSlug)}` : '',
        status: d.youtubeReview?.videoUrl ? 'YOUTUBE_ENRICHED' : 'LIVE_DEAL',
        externalUrl: dealSlug ? `/deals/${encodeURIComponent(dealSlug)}` : undefined
      };
    }),
    ...socialPermittedDeals.slice(0, 6).map((d: any, idx: number) => {
      const price = Math.round(Number(d.dealPriceINR || d.currentPriceINR || 0));
      const dealKey = d.id || d.slug || idx;
      const dealSlug = String(d.slug || d.id || '').trim();
      return {
        id: `deal_yt_${dealKey}_${idx}`,
        title: `${d.title} — YouTube #Shorts Script`,
        channel: 'YOUTUBE',
        language: 'English',
        content: `[0-3s Hook]: Worth ₹${price.toLocaleString('en-IN')}? Let's check ${d.title} on ${d.merchant}.\n[3-15s Specs]: Verified fair-price listing with tracked link in pinned comment.\n[15-25s CTA]: #Ad Tap the pinned link for live price & comparison.`,
        call_to_action: dealSlug ? `${canonicalOrigin}/deals/${encodeURIComponent(dealSlug)}` : '',
        status: 'SHORTS_READY',
        externalUrl: dealSlug ? `/deals/${encodeURIComponent(dealSlug)}` : undefined
      };
    }),
    ...safeComparisons.map((c: any, idx: number) => {
      const slug = String(c.comparisonSlug || c.slug || '').trim();
      return {
        id: `cmp_${slug || idx}_${idx}`,
        title: c.title || (c.dealA?.title && c.dealB?.title ? `${c.dealA.title} vs ${c.dealB.title}` : `${c.productA || ''} vs ${c.productB || ''}`.trim() || slug),
        channel: 'SEO_COMPARISON',
        language: 'English',
        content: c.summary || `Head-to-head Indian pricing comparison: ${c.title || slug}`,
        call_to_action: slug ? `${canonicalOrigin}/vs/${encodeURIComponent(slug)}` : '',
        status: 'PUBLISHED_VS_PAGE',
        externalUrl: slug ? `/vs/${encodeURIComponent(slug)}` : undefined
      };
    }),
    ...safeBuyerGuides.map((g: any, idx: number) => {
      const slug = String(g.intentSlug || g.slug || '').trim();
      return {
        id: `guide_${slug || idx}_${idx}`,
        title: g.title || g.h1 || slug,
        channel: 'BUYER_GUIDE',
        language: 'English',
        content: g.intro || `Curated buyer guide for ${g.title || g.h1 || slug}`,
        call_to_action: slug ? `${canonicalOrigin}/best/${encodeURIComponent(slug)}` : '',
        status: 'PUBLISHED_GUIDE',
        externalUrl: slug ? `/best/${encodeURIComponent(slug)}` : undefined
      };
    })
  ];

  const sectorHubAssets = (platformIntel?.sectorHubs || [])
    .filter((hub: any) => Number(hub?.activeCampaignCount || 0) > 0)
    .map((hub: any, idx: number) => {
      const topNames = (hub.campaigns || []).slice(0, 4).map((c: any) => c.name).join(', ');
      const waveLabel = hub.activeTrendWaves?.[0]?.name || 'Evergreen Verified Offers';
      return {
        id: `sector_hub_${hub.slug}_${idx}`,
        title: `${hub.shortLabel} — ${waveLabel}`,
        channel: 'SECTOR_HUB',
        language: 'English',
        content: `#Affiliate #Ad Verified ${hub.shortLabel} Partners (${hub.activeCampaignCount} active)\nActive Partners: ${topNames}\nCheck live pricing directly on each official partner store via our tracked hub.`,
        call_to_action: `${canonicalOrigin}${hub.hubUrl}`,
        status: 'DETERMINISTIC_READY',
        externalUrl: hub.hubUrl
      };
    });

  const baseAssets = [
    ...sectorHubAssets,
    ...(Array.isArray(contentAssets) ? contentAssets : []),
    ...liveDistributionAssets
  ];

  const filteredAssets = baseAssets.filter(asset => {
    const matchesLang = selectedLanguage === 'ALL' || asset.language === selectedLanguage;
    const matchesChan = selectedChannel === 'ALL' || asset.channel === selectedChannel;
    return matchesLang && matchesChan;
  });

  const handleCopy = (id: string, text: string) => {
    navigator.clipboard.writeText(text);
    setCopiedId(id);
    setTimeout(() => setCopiedId(null), 2000);
  };

  return (
    <div className="space-y-6">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div>
          <h2 className="text-xl font-extrabold text-white flex items-center gap-2">
            <FileText className="w-5 h-5 text-cyan-400" />
            Content Studio &amp; Multi-Sector Asset Library
          </h2>
          <p className="text-slate-400 text-xs mt-1">
            Live Multi-Sector Trend Hub templates, verified Deal Posts (#Ad &amp; YouTube Reviews), /vs/ comparisons, and /best/ buyer guides for <strong className="text-cyan-300">{bizName}</strong>.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-3">
          <div className="flex items-center gap-2 text-xs font-mono tabular-nums text-slate-300">
            <span>{sectorHubAssets.length} Sector Hubs</span>
            <span aria-hidden="true">·</span>
            <span>{liveDeals.length} Deals</span>
            <span aria-hidden="true">·</span>
            <span>{comparisons.length} /vs/</span>
          </div>
          <button
            type="button"
            onClick={handleRefreshDeterministicTemplates}
            disabled={isRefreshingTemplates}
            className="px-3.5 py-2 rounded-lg text-xs font-bold bg-cyan-600 hover:bg-cyan-500 text-white disabled:opacity-50 transition-all inline-flex items-center gap-1.5"
          >
            <RefreshCw className={`w-3.5 h-3.5 ${isRefreshingTemplates ? 'animate-spin' : ''}`} />
            <span>{isRefreshingTemplates ? 'Refreshing...' : 'Refresh Deterministic Templates'}</span>
          </button>
        </div>
      </div>

      {refreshMessage && (
        <div className="p-3 rounded-xl bg-emerald-500/10 border border-emerald-500/30 text-emerald-300 text-xs flex items-center gap-2">
          <CheckCircle2 className="w-4 h-4 shrink-0 text-emerald-400" />
          <span>{refreshMessage}</span>
        </div>
      )}

      {/* Filters */}
      <div className="flex flex-wrap items-center justify-between gap-4 p-4 rounded-xl bg-slate-900 border border-slate-800">
        <div className="flex items-center gap-2">
          <span className="text-xs text-slate-400 font-semibold">Channel:</span>
          <div className="flex flex-wrap gap-1">
            {channels.map(ch => (
              <button
                key={ch}
                onClick={() => setSelectedChannel(ch)}
                className={`px-2.5 py-1 rounded text-xs font-semibold transition-all ${
                  selectedChannel === ch
                    ? 'bg-cyan-500 text-slate-950 font-bold'
                    : 'bg-slate-800 text-slate-400 hover:text-slate-200'
                }`}
              >
                {ch}
              </button>
            ))}
          </div>
        </div>

        <div className="flex items-center gap-2">
          <Globe className="w-4 h-4 text-slate-400" />
          <select
            value={selectedLanguage}
            onChange={(e) => setSelectedLanguage(e.target.value)}
            className="px-3 py-1 bg-slate-800 border border-slate-700 rounded text-xs text-slate-200 focus:outline-none focus:border-cyan-500"
          >
            <option value="ALL">All Languages</option>
            {INDIAN_LANGUAGES.map(lang => (
              <option key={lang.code} value={lang.name}>
                {lang.name} ({lang.nativeName})
              </option>
            ))}
          </select>
        </div>
      </div>

      {/* Assets Grid */}
      {filteredAssets.length === 0 ? (
        <div className="p-12 text-center rounded-xl bg-slate-900 border border-slate-800 space-y-2">
          <p className="text-sm font-semibold text-slate-300">No live content assets matched filters</p>
          <p className="text-xs text-slate-500">
            Run Trigger 1 Live Harvest Cycle on Overview or adjust channel/language filters above.
          </p>
          <button
            onClick={() => { setSelectedChannel('ALL'); setSelectedLanguage('ALL'); }}
            className="mt-3 px-3 py-1.5 rounded-lg bg-slate-800 hover:bg-slate-700 text-xs text-cyan-400 transition"
          >
            Reset Filters
          </button>
        </div>
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
          {filteredAssets.map((asset: any, idx: number) => (
            <div key={asset.id || `asset_${idx}`} className="p-5 rounded-xl bg-slate-900 border border-slate-800 flex flex-col justify-between space-y-4">
              <div>
                <div className="flex items-center justify-between mb-2 text-[11px] font-mono">
                  <div className="text-cyan-400">
                    <span>{asset.channel}</span>
                    <span aria-hidden="true"> · </span>
                    <span className="text-slate-400">{asset.language || 'English'}</span>
                  </div>
                  <span className="flex items-center gap-1 text-emerald-400 font-semibold">
                    <ShieldCheck className="w-3.5 h-3.5" />
                    {asset.status || 'PUBLISHED'}
                  </span>
                </div>

                <h3 className="font-bold text-sm text-slate-100 mb-2">{asset.title}</h3>

                <div className="p-3.5 rounded-lg bg-slate-950 border border-slate-800 text-xs text-slate-300 whitespace-pre-line leading-relaxed">
                  {asset.content}
                </div>

                {asset.call_to_action && (
                  <div className="mt-3 p-2.5 rounded bg-slate-950 border border-slate-800 text-xs flex items-center justify-between gap-2">
                    <span className="text-slate-400 shrink-0">Destination:</span>
                    <span className="font-mono text-cyan-400 truncate">{asset.call_to_action}</span>
                  </div>
                )}
              </div>

              <div className="pt-3 border-t border-slate-800 flex items-center justify-between text-xs text-slate-400">
                {asset.externalUrl ? (
                  <a
                    href={asset.externalUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="text-cyan-400 hover:underline inline-flex items-center gap-1"
                  >
                    <span>Open Live Page</span>
                    <ExternalLink className="w-3 h-3" />
                  </a>
                ) : (
                  <span className="text-slate-500">Workspace Asset</span>
                )}

                <button
                  onClick={() => handleCopy(asset.id, asset.content)}
                  className="flex items-center gap-1.5 px-3 py-1.5 rounded bg-slate-800 hover:bg-slate-700 text-slate-200 text-xs font-semibold transition-all"
                >
                  {copiedId === asset.id ? (
                    <>
                      <CheckCircle2 className="w-3.5 h-3.5 text-emerald-400" />
                      <span>Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" />
                      <span>Copy Post</span>
                    </>
                  )}
                </button>
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};