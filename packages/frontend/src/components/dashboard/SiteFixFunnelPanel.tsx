import React, { useMemo, useState } from 'react';
import { Check, Copy, ExternalLink, Wrench } from 'lucide-react';

interface SiteFixToolItem {
  id: string;
  label: string;
  path: string;
  purpose: string;
  recommendedFor: string;
}

const SITEFIX_TOOLS: SiteFixToolItem[] = [
  {
    id: 'site-audit',
    label: 'SiteFix 12-Point Audit',
    path: '/tools/site-audit',
    purpose: 'Deterministic HTML, SEO, meta, and speed diagnostic with clear fix steps.',
    recommendedFor: 'Site owners fixing search or sharing issues'
  },
  {
    id: 'whatsapp-preview',
    label: 'WhatsApp Link Preview Checker',
    path: '/tools/whatsapp-link-preview-checker',
    purpose: 'Checks og:title, og:description, and og:image tags before sharing on WhatsApp.',
    recommendedFor: 'Creators and SMBs seeing blank link previews'
  },
  {
    id: 'open-graph',
    label: 'Open Graph Checker',
    path: '/tools/open-graph-checker',
    purpose: 'Validates social share card tags across WhatsApp, X, LinkedIn, and Facebook.',
    recommendedFor: 'Launch pages and product announcements'
  },
  {
    id: 'json-ld',
    label: 'JSON-LD Schema Tester',
    path: '/tools/json-ld-tester',
    purpose: 'Inspects structured data syntax and required rich-result fields.',
    recommendedFor: 'Blogs, product pages, and local businesses'
  },
  {
    id: 'robots-sitemap',
    label: 'Robots & Sitemap Validator',
    path: '/tools/robots-and-sitemap-validator',
    purpose: 'Catches crawl-blocking rules and malformed sitemap XML entries.',
    recommendedFor: 'Sites not appearing in search indexes'
  }
];

interface ShareChannelPreset {
  id: string;
  label: string;
  utmSource: string;
  utmMedium: string;
  refCode: string;
}

const SHARE_CHANNELS: ShareChannelPreset[] = [
  { id: 'reddit', label: 'Reddit', utmSource: 'reddit', utmMedium: 'organic_community', refCode: 'rd' },
  { id: 'whatsapp', label: 'WhatsApp', utmSource: 'whatsapp', utmMedium: 'direct_share', refCode: 'wa' },
  { id: 'x', label: 'X / Twitter', utmSource: 'x', utmMedium: 'organic_social', refCode: 'x' },
  { id: 'linkedin', label: 'LinkedIn', utmSource: 'linkedin', utmMedium: 'organic_social', refCode: 'li' },
  { id: 'github', label: 'GitHub README', utmSource: 'github', utmMedium: 'readme_docs', refCode: 'gh' }
];

interface SiteFixFunnelPanelProps {
  siteFixCaptures7d?: unknown;
  visits7d?: unknown;
  onNavigateTab?: (tab: string) => void;
}

function formatVerifiedCount(val: unknown): string {
  if (val === 'UNKNOWN' || val === null || val === undefined) return 'UNKNOWN';
  const num = Number(val);
  return Number.isFinite(num) ? num.toLocaleString('en-IN') : 'UNKNOWN';
}

export const SiteFixFunnelPanel: React.FC<SiteFixFunnelPanelProps> = ({
  siteFixCaptures7d,
  visits7d,
  onNavigateTab
}) => {
  const [selectedChannelId, setSelectedChannelId] = useState<string>('reddit');
  const [campaignSlug, setCampaignSlug] = useState<string>('sitefix_organic');
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [copyFailedId, setCopyFailedId] = useState<string | null>(null);

  const origin = useMemo(() => {
    if (typeof window === 'undefined') return 'https://ai-marketing-organization.onrender.com';
    return window.location.origin;
  }, []);

  const activeChannel = useMemo(
    () => SHARE_CHANNELS.find((c) => c.id === selectedChannelId) || SHARE_CHANNELS[0],
    [selectedChannelId]
  );

  const cleanCampaign = useMemo(() => {
    const cleaned = campaignSlug
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '_')
      .replace(/^_+|_+$/g, '')
      .slice(0, 48);
    return cleaned || 'sitefix_organic';
  }, [campaignSlug]);

  const buildTrackedUrl = (toolPath: string): string => {
    const params = new URLSearchParams({
      r: activeChannel.refCode,
      utm_source: activeChannel.utmSource,
      utm_medium: activeChannel.utmMedium,
      utm_campaign: cleanCampaign
    });
    return `${origin}${toolPath}?${params.toString()}`;
  };

  const handleCopy = async (id: string, text: string) => {
    try {
      if (!navigator?.clipboard?.writeText) throw new Error('CLIPBOARD_UNAVAILABLE');
      await navigator.clipboard.writeText(text);
      setCopyFailedId(null);
      setCopiedId(id);
      setTimeout(() => setCopiedId((prev) => (prev === id ? null : prev)), 2000);
    } catch {
      setCopiedId(null);
      setCopyFailedId(id);
      setTimeout(() => setCopyFailedId((prev) => (prev === id ? null : prev)), 2500);
    }
  };

  return (
    <section
      id="sitefix-funnel-panel"
      aria-labelledby="sitefix-funnel-heading"
      className="p-4 sm:p-5 rounded-xl bg-slate-900 border border-slate-800 space-y-4"
    >
      <div className="flex flex-col lg:flex-row lg:items-end justify-between gap-3 border-b border-slate-800 pb-4">
        <div className="space-y-1">
          <div className="flex items-center gap-2 text-xs text-slate-400">
            <Wrench className="w-3.5 h-3.5 text-cyan-400 shrink-0" />
            <span>Lane 2 · Free inbound tools</span>
            <span aria-hidden="true">·</span>
            <span>Manual sharing only</span>
          </div>
          <h3 id="sitefix-funnel-heading" className="text-base font-semibold text-white tracking-tight">
            SiteFix Scanner &amp; Free SEO Tool Funnel
          </h3>
          <p className="text-xs text-slate-400">
            Pick a channel to generate copy-ready links with referral and UTM tracking. No auto-posting occurs.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-xs">
          <div>
            <span className="text-slate-400">7d Visits</span>
            <span className="ml-2 font-mono tabular-nums font-semibold text-slate-100">
              {formatVerifiedCount(visits7d)}
            </span>
          </div>
          <div>
            <span className="text-slate-400">7d SiteFix Captures</span>
            <span className="ml-2 font-mono tabular-nums font-semibold text-cyan-300">
              {formatVerifiedCount(siteFixCaptures7d)}
            </span>
          </div>
          {onNavigateTab && (
            <button
              type="button"
              onClick={() => onNavigateTab('approvals')}
              className="text-cyan-300 hover:text-cyan-200 underline underline-offset-4 font-medium whitespace-nowrap min-h-[36px]"
            >
              Review approvals
            </button>
          )}
        </div>
      </div>

      {/* Channel segmented selector + campaign slug */}
      <div className="flex flex-col md:flex-row md:items-center justify-between gap-3">
        <div
          className="flex items-center gap-1 p-1 bg-slate-950 rounded-lg border border-slate-800 overflow-x-auto"
          role="group"
          aria-label="Share channel preset"
        >
          {SHARE_CHANNELS.map((channel) => (
            <button
              key={channel.id}
              type="button"
              onClick={() => setSelectedChannelId(channel.id)}
              className={`px-3 py-1.5 text-xs font-medium rounded-md transition-colors whitespace-nowrap shrink-0 min-h-[36px] sm:min-h-[32px] ${
                selectedChannelId === channel.id
                  ? 'bg-slate-800 text-white'
                  : 'text-slate-400 hover:text-slate-200'
              }`}
            >
              {channel.label}
            </button>
          ))}
        </div>

        <label className="flex items-center gap-2 text-xs text-slate-400 shrink-0">
          <span className="whitespace-nowrap">Campaign</span>
          <input
            type="text"
            value={campaignSlug}
            onChange={(e) => setCampaignSlug(e.target.value)}
            placeholder="sitefix_organic"
            aria-label="UTM campaign slug"
            className="w-44 px-3 py-2 rounded-lg bg-slate-950 border border-slate-800 text-xs font-mono text-slate-100 placeholder-slate-500 focus:outline-none focus:border-cyan-500 min-h-[40px] sm:min-h-[36px]"
          />
        </label>
      </div>

      {/* Tool list with hairline dividers (zero nested card clutter) */}
      <div className="divide-y divide-slate-800 border-t border-b border-slate-800">
        {SITEFIX_TOOLS.map((tool) => {
          const trackedUrl = buildTrackedUrl(tool.path);
          const isCopied = copiedId === tool.id;
          const isFailed = copyFailedId === tool.id;
          return (
            <div
              key={tool.id}
              className="py-3.5 flex flex-col lg:flex-row lg:items-center justify-between gap-3"
            >
              <div className="min-w-0 space-y-1">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
                  <span className="text-sm font-medium text-slate-100">{tool.label}</span>
                  <span className="text-xs font-mono text-slate-500">{tool.path}</span>
                </div>
                <p className="text-xs text-slate-400">{tool.purpose}</p>
                <div className="text-[11px] font-mono text-slate-500 truncate" title={trackedUrl}>
                  {trackedUrl}
                </div>
              </div>

              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => void handleCopy(tool.id, trackedUrl)}
                  className="flex-1 sm:flex-initial px-3.5 py-2 rounded-lg bg-slate-800 hover:bg-slate-700 border border-slate-700 text-slate-100 text-xs font-medium inline-flex items-center justify-center gap-1.5 whitespace-nowrap min-h-[44px] sm:min-h-[36px] transition-colors"
                >
                  {isCopied ? (
                    <>
                      <Check className="w-3.5 h-3.5 text-emerald-400" />
                      <span className="text-emerald-300">Copied</span>
                    </>
                  ) : (
                    <>
                      <Copy className="w-3.5 h-3.5" />
                      <span>{isFailed ? 'Copy failed' : 'Copy Link'}</span>
                    </>
                  )}
                </button>
                <a
                  href={trackedUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="flex-1 sm:flex-initial px-3.5 py-2 rounded-lg border border-slate-800 hover:border-slate-700 text-cyan-300 hover:text-cyan-200 text-xs font-medium inline-flex items-center justify-center gap-1.5 whitespace-nowrap min-h-[44px] sm:min-h-[36px] transition-colors"
                >
                  <span>Open</span>
                  <ExternalLink className="w-3.5 h-3.5" />
                </a>
              </div>
            </div>
          );
        })}
      </div>

      <p className="text-[11px] text-slate-500">
        Attribution tags applied: <span className="font-mono text-slate-400">r={activeChannel.refCode}</span>
        <span aria-hidden="true"> · </span>
        <span className="font-mono text-slate-400">utm_source={activeChannel.utmSource}</span>
        <span aria-hidden="true"> · </span>
        <span className="font-mono text-slate-400">utm_medium={activeChannel.utmMedium}</span>
        <span aria-hidden="true"> · </span>
        <span className="font-mono text-slate-400">utm_campaign={cleanCampaign}</span>
      </p>
    </section>
  );
};
