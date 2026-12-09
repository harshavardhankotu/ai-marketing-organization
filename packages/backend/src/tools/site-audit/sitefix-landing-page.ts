/**
 * SiteFix AI — Indexable Product Landing Page (/sitefix)
 *
 * Organic discovery front door for SiteFix AI:
 * - Indexable (<meta name="robots" content="index, follow">) with canonical URL, complete Open Graph,
 *   Twitter/X large card, local HTTPS og:image (/og-sitefix.jpg), and valid Schema.org JSON-LD.
 * - Explains the deterministic 12-point HTML, Open Graph, WhatsApp preview, JSON-LD, and crawler audit.
 * - Provides interactive sample audit findings, transparent ₹499 Fix-Pack breakdown, sitefix-guard CI info,
 *   and direct links into /tools/site-audit and all 4 free single-purpose diagnostic tools.
 */

import { CANONICAL_SITEFIX_TERMS } from './site-audit-service.js';

export interface SiteFixLandingAttribution {
  utm_source?: string;
  utm_medium?: string;
  utm_campaign?: string;
  utm_content?: string;
  prospect_id?: string;
}

export interface SiteFixLandingPageOptions {
  siteUrl?: string;
  contactEmail?: string;
  attribution?: SiteFixLandingAttribution;
}

function escapeHtml(val: string): string {
  return String(val || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function sanitizeAttrValue(val?: string): string {
  return String(val || '')
    .trim()
    .replace(/[^a-zA-Z0-9._:@/-]/g, '')
    .slice(0, 96);
}

function buildAttributedHref(basePath: string, attribution?: SiteFixLandingAttribution): string {
  const [pathOnly, existingQs = ''] = basePath.split('?');
  const params = new URLSearchParams(existingQs);
  const keys: Array<keyof SiteFixLandingAttribution> = [
    'utm_source',
    'utm_medium',
    'utm_campaign',
    'utm_content',
    'prospect_id'
  ];
  if (attribution) {
    for (const k of keys) {
      const cleaned = sanitizeAttrValue(attribution[k]);
      if (cleaned) params.set(k, cleaned);
    }
  }
  const qs = params.toString();
  return qs ? `${pathOnly}?${qs}` : pathOnly;
}

export function renderSiteFixLandingPage(options?: SiteFixLandingPageOptions): string {
  const siteUrl = String(
    options?.siteUrl || process.env.PUBLIC_SITE_URL || 'https://ai-marketing-organization.onrender.com'
  )
    .trim()
    .replace(/\/+$/, '');
  const contactEmail = options?.contactEmail || (process.env.PUBLIC_CONTACT_EMAIL ? process.env.PUBLIC_CONTACT_EMAIL.trim() : '');
  const fixpackPrice = CANONICAL_SITEFIX_TERMS.priceINR;
  const attr: SiteFixLandingAttribution = {
    utm_source: sanitizeAttrValue(options?.attribution?.utm_source),
    utm_medium: sanitizeAttrValue(options?.attribution?.utm_medium),
    utm_campaign: sanitizeAttrValue(options?.attribution?.utm_campaign),
    utm_content: sanitizeAttrValue(options?.attribution?.utm_content),
    prospect_id: sanitizeAttrValue(options?.attribution?.prospect_id)
  };
  const landingAuditHref = buildAttributedHref('/tools/site-audit?source=sitefix_landing', attr);
  const ciAuditHref = buildAttributedHref('/tools/site-audit?source=sitefix_ci', attr);
  const footerAuditHref = buildAttributedHref('/tools/site-audit?source=sitefix_landing', attr);
  const whatsappToolHref = buildAttributedHref('/tools/whatsapp-link-preview-checker', attr);
  const ogToolHref = buildAttributedHref('/tools/open-graph-checker', attr);
  const jsonLdToolHref = buildAttributedHref('/tools/json-ld-tester', attr);
  const robotsToolHref = buildAttributedHref('/tools/robots-and-sitemap-validator', attr);

  const pageUrl = `${siteUrl}/sitefix`;
  const ogImageUrl = `${siteUrl}/og-sitefix.jpg`;
  const pageTitle = 'SiteFix AI — Deterministic Website SEO & Schema Audit';
  const pageDescription =
    'Run a free 12-point HTML, Open Graph, WhatsApp link preview, JSON-LD, and robots.txt audit on any live URL. Unlock a copy-paste ₹499 Fix-Pack in seconds.';

  const jsonLdPayload = JSON.stringify({
    '@context': 'https://schema.org',
    '@graph': [
      {
        '@type': 'WebSite',
        name: 'SiteFix AI',
        url: pageUrl,
        description: pageDescription
      },
      {
        '@type': 'SoftwareApplication',
        name: 'SiteFix AI',
        applicationCategory: 'DeveloperApplication',
        operatingSystem: 'Web, CLI (Node.js)',
        url: pageUrl,
        image: ogImageUrl,
        description: pageDescription,
        offers: {
          '@type': 'Offer',
          name: 'SiteFix AI Optimization Fix-Pack (SITEFIX_AI_PACK_V1)',
          price: String(fixpackPrice),
          priceCurrency: 'INR',
          availability: 'https://schema.org/InStock',
          url: `${siteUrl}/tools/site-audit`
        }
      }
    ]
  }).replace(/</g, '\\u003c');

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>${escapeHtml(pageTitle)}</title>
  <meta name="description" content="${escapeHtml(pageDescription)}">
  <meta name="robots" content="index, follow">
  <link rel="canonical" href="${escapeHtml(pageUrl)}">
  <meta property="og:type" content="website">
  <meta property="og:site_name" content="SiteFix AI">
  <meta property="og:title" content="${escapeHtml(pageTitle)}">
  <meta property="og:description" content="${escapeHtml(pageDescription)}">
  <meta property="og:url" content="${escapeHtml(pageUrl)}">
  <meta property="og:image" content="${escapeHtml(ogImageUrl)}">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta property="og:image:alt" content="SiteFix AI deterministic HTML, Open Graph, and Schema.org diagnostic inspector">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${escapeHtml(pageTitle)}">
  <meta name="twitter:description" content="${escapeHtml(pageDescription)}">
  <meta name="twitter:image" content="${escapeHtml(ogImageUrl)}">
  <script type="application/ld+json">${jsonLdPayload}</script>
  <style>
    :root {
      color-scheme: dark;
      --bg: #080c15;
      --surface: #0f1626;
      --surface-alt: #131c31;
      --border: #1e293b;
      --border-strong: #334155;
      --text: #f8fafc;
      --muted: #94a3b8;
      --soft: #cbd5e1;
      --emerald: #10b981;
      --emerald-strong: #059669;
      --sky: #38bdf8;
      --amber: #f59e0b;
      --red: #ef4444;
      --font-sans: 'Plus Jakarta Sans', 'Inter', -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
      --font-mono: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html { scroll-behavior: smooth; }
    body {
      background: var(--bg);
      color: var(--text);
      font-family: var(--font-sans);
      line-height: 1.6;
      -webkit-font-smoothing: antialiased;
    }
    a { color: var(--sky); }
    .nav-wrap {
      position: sticky;
      top: 0;
      z-index: 40;
      background: rgba(8, 12, 21, 0.92);
      border-bottom: 1px solid var(--border);
      backdrop-filter: blur(10px);
    }
    nav.topbar {
      max-width: 1120px;
      margin: 0 auto;
      padding: 0.85rem 1.25rem;
      display: grid;
      grid-template-columns: auto 1fr auto;
      align-items: center;
      gap: 1.25rem;
    }
    .brand-link {
      font-weight: 800;
      font-size: 1.05rem;
      letter-spacing: -0.02em;
      color: #ffffff;
      text-decoration: none;
      white-space: nowrap;
    }
    .nav-center {
      display: flex;
      justify-content: center;
      gap: 1.5rem;
      flex-wrap: wrap;
    }
    .nav-center a {
      color: var(--muted);
      text-decoration: none;
      font-size: 0.88rem;
      font-weight: 600;
      transition: color 0.15s ease;
    }
    .nav-center a:hover { color: #ffffff; }
    .btn {
      display: inline-flex;
      align-items: center;
      justify-content: center;
      gap: 0.45rem;
      padding: 0.72rem 1.25rem;
      border-radius: 8px;
      font-weight: 700;
      font-size: 0.92rem;
      text-decoration: none;
      border: 1px solid transparent;
      cursor: pointer;
      transition: background-color 0.15s ease, border-color 0.15s ease;
      white-space: nowrap;
    }
    .btn-primary {
      background: var(--emerald-strong);
      color: #ffffff;
    }
    .btn-primary:hover {
      background: #047857;
      color: #ffffff;
    }
    .btn-secondary {
      background: var(--surface);
      color: #f8fafc;
      border-color: var(--border-strong);
    }
    .btn-secondary:hover {
      border-color: var(--sky);
      color: #ffffff;
    }
    .nav-cta {
      padding: 0.55rem 1rem;
      font-size: 0.86rem;
    }
    main {
      max-width: 1120px;
      margin: 0 auto;
      padding: 0 1.25rem 5rem;
    }
    .hero {
      display: grid;
      grid-template-columns: minmax(0, 1.15fr) minmax(0, 0.95fr);
      gap: 2.5rem;
      align-items: center;
      padding: 3.75rem 0 3.25rem;
      border-bottom: 1px solid var(--border);
    }
    .eyebrow {
      font-family: var(--font-mono);
      font-size: 0.78rem;
      letter-spacing: 0.08em;
      text-transform: uppercase;
      color: var(--emerald);
      margin-bottom: 0.9rem;
      font-weight: 700;
    }
    h1 {
      font-size: clamp(2.25rem, 4vw, 3.35rem);
      font-weight: 800;
      line-height: 1.12;
      letter-spacing: -0.03em;
      color: #ffffff;
      margin-bottom: 1.1rem;
    }
    .hero-sub {
      font-size: 1.06rem;
      color: var(--soft);
      max-width: 58ch;
      margin-bottom: 1.75rem;
    }
    .quick-scan-form {
      display: flex;
      gap: 0.65rem;
      flex-wrap: wrap;
      margin-bottom: 1rem;
    }
    .quick-scan-form input[type="url"] {
      flex: 1 1 250px;
      background: var(--surface);
      border: 1px solid var(--border-strong);
      color: #ffffff;
      padding: 0.8rem 1rem;
      border-radius: 8px;
      font-size: 0.95rem;
      outline: none;
    }
    .quick-scan-form input[type="url"]:focus {
      border-color: var(--emerald);
    }
    .hero-note {
      font-size: 0.82rem;
      color: var(--muted);
    }
    .hero-media {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 12px;
      overflow: hidden;
    }
    .hero-media img {
      display: block;
      width: 100%;
      height: auto;
      aspect-ratio: 16 / 9;
      object-fit: cover;
    }
    .hero-caption {
      display: flex;
      justify-content: space-between;
      align-items: center;
      padding: 0.75rem 1rem;
      border-top: 1px solid var(--border);
      font-size: 0.8rem;
      color: var(--muted);
      font-family: var(--font-mono);
    }
    section.block {
      padding: 3.5rem 0;
      border-bottom: 1px solid var(--border);
    }
    .section-head {
      margin-bottom: 2rem;
      max-width: 68ch;
    }
    .section-head h2 {
      font-size: clamp(1.55rem, 2.5vw, 2.1rem);
      font-weight: 800;
      letter-spacing: -0.02em;
      color: #ffffff;
      margin-bottom: 0.55rem;
    }
    .section-head p {
      color: var(--muted);
      font-size: 0.98rem;
    }
    .bento-grid {
      display: grid;
      grid-template-columns: repeat(12, minmax(0, 1fr));
      gap: 1.15rem;
    }
    .bento-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 1.5rem;
    }
    .span-7 { grid-column: span 7; }
    .span-5 { grid-column: span 5; }
    .card-num {
      font-family: var(--font-mono);
      font-size: 0.78rem;
      color: var(--emerald);
      font-weight: 700;
      margin-bottom: 0.55rem;
    }
    .bento-card h3 {
      font-size: 1.1rem;
      color: #ffffff;
      margin-bottom: 0.45rem;
    }
    .bento-card p {
      font-size: 0.92rem;
      color: var(--soft);
    }
    .check-list {
      list-style: none;
      margin-top: 0.9rem;
      display: grid;
      gap: 0.4rem;
      font-size: 0.86rem;
      color: var(--muted);
    }
    .check-list li::before {
      content: "✓ ";
      color: var(--emerald);
      font-weight: 700;
    }
    .sample-shell {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      overflow: hidden;
    }
    .sample-tabs {
      display: flex;
      gap: 0.5rem;
      flex-wrap: wrap;
      padding: 0.9rem 1.25rem;
      background: #0b1120;
      border-bottom: 1px solid var(--border);
    }
    .tab-btn {
      background: transparent;
      color: var(--muted);
      border: 1px solid var(--border);
      border-radius: 6px;
      padding: 0.48rem 0.9rem;
      font-size: 0.84rem;
      font-weight: 600;
      cursor: pointer;
    }
    .tab-btn.active {
      background: rgba(16, 185, 129, 0.14);
      border-color: var(--emerald);
      color: #ffffff;
    }
    .sample-body {
      display: grid;
      grid-template-columns: minmax(0, 1fr) minmax(0, 1.1fr);
      gap: 1.5rem;
      padding: 1.5rem;
    }
    .sev-tag {
      display: inline-block;
      font-family: var(--font-mono);
      font-size: 0.74rem;
      font-weight: 700;
      padding: 0.18rem 0.55rem;
      border-radius: 4px;
      margin-bottom: 0.65rem;
    }
    .sev-high { background: rgba(239, 68, 68, 0.16); color: #fca5a5; border: 1px solid rgba(239, 68, 68, 0.4); }
    .sev-medium { background: rgba(245, 158, 11, 0.16); color: #fcd34d; border: 1px solid rgba(245, 158, 11, 0.4); }
    .sample-code {
      background: #060a12;
      border: 1px solid var(--border);
      border-radius: 8px;
      padding: 1rem;
      font-family: var(--font-mono);
      font-size: 0.8rem;
      color: #e2e8f0;
      overflow-x: auto;
      line-height: 1.55;
      white-space: pre;
    }
    .pricing-grid {
      display: grid;
      grid-template-columns: repeat(3, minmax(0, 1fr));
      gap: 1.15rem;
    }
    .price-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 1.65rem;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      gap: 1.25rem;
    }
    .price-card.featured {
      border-color: var(--emerald);
      background: var(--surface-alt);
    }
    .price-figure {
      font-size: 2rem;
      font-weight: 800;
      color: #ffffff;
      margin: 0.35rem 0 0.55rem;
      letter-spacing: -0.02em;
    }
    .price-figure span {
      font-size: 0.88rem;
      font-weight: 500;
      color: var(--muted);
    }
    .tools-grid {
      display: grid;
      grid-template-columns: repeat(2, minmax(0, 1fr));
      gap: 1.1rem;
    }
    .tool-card {
      background: var(--surface);
      border: 1px solid var(--border);
      border-radius: 10px;
      padding: 1.4rem;
      text-decoration: none;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      gap: 0.8rem;
      transition: border-color 0.15s ease;
    }
    .tool-card:hover {
      border-color: var(--sky);
    }
    .tool-card h3 {
      color: #ffffff;
      font-size: 1.05rem;
      margin-bottom: 0.3rem;
    }
    .tool-card p {
      color: var(--muted);
      font-size: 0.9rem;
    }
    .tool-link-label {
      color: var(--sky);
      font-weight: 700;
      font-size: 0.86rem;
    }
    footer {
      max-width: 1120px;
      margin: 0 auto;
      padding: 2.25rem 1.25rem 3.5rem;
      display: flex;
      justify-content: space-between;
      align-items: center;
      flex-wrap: wrap;
      gap: 1rem;
      color: var(--muted);
      font-size: 0.85rem;
    }
    .footer-links {
      display: flex;
      gap: 1.1rem;
      flex-wrap: wrap;
    }
    .footer-links a {
      color: var(--muted);
      text-decoration: none;
    }
    .footer-links a:hover { color: #ffffff; }
    @media (max-width: 880px) {
      nav.topbar { grid-template-columns: 1fr auto; }
      .nav-center { display: none; }
      .hero { grid-template-columns: 1fr; padding: 2.5rem 0; }
      .span-7, .span-5 { grid-column: span 12; }
      .sample-body, .pricing-grid, .tools-grid { grid-template-columns: 1fr; }
    }
  </style>
</head>
<body>
  <div class="nav-wrap">
    <nav class="topbar" aria-label="SiteFix Navigation">
      <a href="/sitefix" class="brand-link">SiteFix AI</a>
      <div class="nav-center">
        <a href="#checks">12-Point Audit</a>
        <a href="#samples">Sample Findings</a>
        <a href="#pricing">Fix-Pack ₹${fixpackPrice}</a>
        <a href="#free-tools">Free Tools</a>
      </div>
      <a href="${escapeHtml(landingAuditHref)}" data-preserve-utm="true" class="btn btn-primary nav-cta">Run Free Audit &rarr;</a>
    </nav>
  </div>

  <main>
    <section class="hero" aria-labelledby="hero-title">
      <div>
        <div class="eyebrow">Deterministic Launch QA &bull; Zero Fake Scores</div>
        <h1 id="hero-title">Fix broken social previews, invalid JSON-LD, and crawl blockers in minutes.</h1>
        <p class="hero-sub">
          SiteFix AI inspects any public URL across 12 verifiable HTML, Open Graph, WhatsApp share card, Schema.org, and crawler directives checks. See exact evidence for free, or download a ready-to-paste ₹${fixpackPrice} Fix-Pack tailored to your live markup.
        </p>
        <form class="quick-scan-form" id="sitefixQuickScanForm" action="/tools/site-audit" method="get">
          <input type="hidden" name="source" value="sitefix_landing">${attr.utm_source ? `\n          <input type="hidden" name="utm_source" value="${escapeHtml(attr.utm_source)}">` : ''}${attr.utm_medium ? `\n          <input type="hidden" name="utm_medium" value="${escapeHtml(attr.utm_medium)}">` : ''}${attr.utm_campaign ? `\n          <input type="hidden" name="utm_campaign" value="${escapeHtml(attr.utm_campaign)}">` : ''}${attr.utm_content ? `\n          <input type="hidden" name="utm_content" value="${escapeHtml(attr.utm_content)}">` : ''}${attr.prospect_id ? `\n          <input type="hidden" name="prospect_id" value="${escapeHtml(attr.prospect_id)}">` : ''}
          <label for="landingUrlInput" style="position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0,0,0,0);">Website URL to audit</label>
          <input id="landingUrlInput" type="url" name="url" placeholder="https://yourwebsite.com" required>
          <button type="submit" class="btn btn-primary">Run Free 12-Point Audit &rarr;</button>
        </form>
        <p class="hero-note">
          Non-intrusive single-URL inspection with OWASP SSRF protection &bull; No login required &bull; Instant results.
        </p>
      </div>
      <div class="hero-media">
        <img src="/og-sitefix.jpg" alt="SiteFix AI HTML metadata, Open Graph, and Schema.org diagnostic graph" width="1200" height="630">
        <div class="hero-caption">
          <span>12 deterministic checks</span>
          <span>HTML &bull; OG &bull; JSON-LD &bull; robots.txt</span>
        </div>
      </div>
    </section>

    <section class="block" id="checks" aria-labelledby="checks-heading">
      <div class="section-head">
        <h2 id="checks-heading">What the deterministic 12-point audit inspects</h2>
        <p>Every finding is backed by raw response headers, parsed DOM tags, or live crawler files fetched from your URL—never guessed or padded.</p>
      </div>
      <div class="bento-grid">
        <article class="bento-card span-7">
          <div class="card-num">01. HTML &lt;head&gt; &amp; Canonical Integrity</div>
          <h3>Title, meta description, heading hierarchy, and canonical alignment</h3>
          <p>Verifies that your page exposes a non-empty title, clean meta description length, single primary H1, and a valid canonical URL so search engines index the exact destination you intend.</p>
          <ul class="check-list">
            <li>Exact character length validation for &lt;title&gt; and meta description</li>
            <li>Detects accidental &lt;meta name="robots" content="noindex"&gt; tags</li>
            <li>Checks canonical href syntax and HTTPS alignment</li>
          </ul>
        </article>
        <article class="bento-card span-5">
          <div class="card-num">02. Open Graph &amp; WhatsApp Previews</div>
          <h3>Rich share cards on WhatsApp, LinkedIn, Slack, and X</h3>
          <p>Checks og:title, og:description, absolute HTTPS og:image, explicit dimensions (1200&times;630), and twitter:card so shared links stop rendering as blank boxes.</p>
          <ul class="check-list">
            <li>Flags relative or HTTP-only og:image paths</li>
            <li>Verifies twitter:card summary_large_image declaration</li>
          </ul>
        </article>
        <article class="bento-card span-5">
          <div class="card-num">03. Schema.org JSON-LD Validation</div>
          <h3>Syntax-checked structured data blocks</h3>
          <p>Parses every &lt;script type="application/ld+json"&gt; block to catch trailing commas, invalid JSON syntax, or missing @context / @type declarations.</p>
          <ul class="check-list">
            <li>Reports exact parse failure location when JSON-LD breaks</li>
            <li>Recommends Website, Organization, or Product schema templates</li>
          </ul>
        </article>
        <article class="bento-card span-7">
          <div class="card-num">04. Search Crawler &amp; Sitemap Safety</div>
          <h3>Live robots.txt directive parsing and sitemap.xml reachability</h3>
          <p>Distinguishes legitimate scoped disallow paths (like /admin or /api/) from catastrophic global Disallow: / blocks, and checks whether your declared sitemap responds cleanly.</p>
          <ul class="check-list">
            <li>Exact-line Disallow: / detection with zero false alarms on /admin</li>
            <li>Verifies declared Sitemap: directives and HTTP 200 reachability</li>
            <li>Strict separation of High, Medium, and Low severity counts</li>
          </ul>
        </article>
      </div>
    </section>

    <section class="block" id="samples" aria-labelledby="samples-heading">
      <div class="section-head">
        <h2 id="samples-heading">Interactive sample audit findings</h2>
        <p>Inspect how SiteFix classifies real defects by severity and outputs ready-to-paste markup fixes inside the ₹${fixpackPrice} Fix-Pack.</p>
      </div>
      <div class="sample-shell">
        <div class="sample-tabs" role="tablist" aria-label="Sample audit scenarios">
          <button type="button" class="tab-btn active" role="tab" aria-selected="true" onclick="selectSampleTab('og', this)">Missing WhatsApp / OG Image</button>
          <button type="button" class="tab-btn" role="tab" aria-selected="false" onclick="selectSampleTab('jsonld', this)">Broken JSON-LD Syntax</button>
          <button type="button" class="tab-btn" role="tab" aria-selected="false" onclick="selectSampleTab('robots', this)">Accidental Staging Noindex</button>
        </div>
        <div class="sample-body">
          <div>
            <span id="sampleSev" class="sev-tag sev-high">HIGH PRIORITY • SOCIAL_META</span>
            <h3 id="sampleTitle" style="font-size:1.15rem;color:#ffffff;margin-bottom:0.55rem;">Missing Open Graph Image (og:image)</h3>
            <p id="sampleEvidence" style="font-size:0.9rem;color:#cbd5e1;margin-bottom:0.85rem;">
              <strong>Observed evidence:</strong> Page declares og:title but omits &lt;meta property="og:image"&gt; and image dimensions. WhatsApp and LinkedIn render a plain text box with zero visual thumbnail.
            </p>
            <p id="sampleAction" style="font-size:0.88rem;color:#94a3b8;">
              <strong>Fix-Pack patch:</strong> Generates absolute HTTPS og:image, width/height tags, and matching twitter:card markup ready to paste into your HTML &lt;head&gt;.
            </p>
          </div>
          <pre id="sampleCode" class="sample-code">&lt;meta property="og:type" content="website"&gt;
&lt;meta property="og:title" content="Your Product Name"&gt;
&lt;meta property="og:image" content="https://yourdomain.com/og-card.jpg"&gt;
&lt;meta property="og:image:width" content="1200"&gt;
&lt;meta property="og:image:height" content="630"&gt;
&lt;meta name="twitter:card" content="summary_large_image"&gt;</pre>
        </div>
      </div>
    </section>

    <section class="block" id="pricing" aria-labelledby="pricing-heading">
      <div class="section-head">
        <h2 id="pricing-heading">Transparent pricing &amp; developer workflow</h2>
        <p>Start with an unlimited free live diagnostic. Upgrade only when you want the generated copy-paste Fix-Pack, or run automated CI checks with sitefix-guard.</p>
      </div>
      <div class="pricing-grid">
        <article class="price-card">
          <div>
            <div class="card-num">FREE DIAGNOSTIC</div>
            <h3>Live 12-Point Scan</h3>
            <div class="price-figure">₹0 <span>per scan</span></div>
            <ul class="check-list">
              <li>Full HTML, Open Graph, JSON-LD, and robots.txt report</li>
              <li>Exact High, Medium, and Low severity breakdown</li>
              <li>Observed raw evidence for every finding</li>
              <li>No account or credit card required</li>
            </ul>
          </div>
          <a href="${escapeHtml(landingAuditHref)}" data-preserve-utm="true" class="btn btn-secondary">Start Free Audit</a>
        </article>

        <article class="price-card featured">
          <div>
            <div class="card-num">INSTANT FIX-PACK &bull; SITEFIX_AI_PACK_V1</div>
            <h3>Complete Optimization Pack</h3>
            <div class="price-figure">₹${fixpackPrice} <span>one-time INR</span></div>
            <ul class="check-list">
              <li>Ready-to-paste &lt;head&gt; meta, Open Graph &amp; Twitter/X tags</li>
              <li>Syntax-validated Schema.org JSON-LD tailored to your site</li>
              <li>Clean robots.txt &amp; sitemap.xml starter directives</li>
              <li>Instant browser download + email receipt</li>
              <li>1 automated verification recheck within 7 days</li>
              <li>7-day refund guarantee if fixes do not validate</li>
            </ul>
          </div>
          <a href="${escapeHtml(landingAuditHref)}" data-preserve-utm="true" class="btn btn-primary">Audit &amp; Unlock Fix-Pack &rarr;</a>
        </article>

        <article class="price-card">
          <div>
            <div class="card-num">CI &amp; MONITORING</div>
            <h3>sitefix-guard CLI &amp; Upcoming Monitoring</h3>
            <div class="price-figure">CI Guard <span>open CLI</span></div>
            <ul class="check-list">
              <li>Run deterministic pre-deploy checks in CI pipelines</li>
              <li>Catch accidental noindex or broken sitemaps before merge</li>
              <li>Scheduled continuous uptime &amp; metadata regression alerts (upcoming)</li>
            </ul>
          </div>
          <a href="${escapeHtml(ciAuditHref)}" data-preserve-utm="true" class="btn btn-secondary">Try Web Scanner First</a>
        </article>
      </div>
    </section>

    <section class="block" id="free-tools" aria-labelledby="tools-heading" style="border-bottom:none;padding-bottom:1.5rem;">
      <div class="section-head">
        <h2 id="tools-heading">4 free single-purpose diagnostic tools</h2>
        <p>Need to inspect one specific layer fast? Run any focused check directly in your browser.</p>
      </div>
      <div class="tools-grid">
        <a href="${escapeHtml(whatsappToolHref)}" data-preserve-utm="true" class="tool-card">
          <div>
            <h3>WhatsApp Link Preview Checker</h3>
            <p>Check og:title, og:description, HTTPS og:image, and declared dimensions before sharing links in WhatsApp chats.</p>
          </div>
          <span class="tool-link-label">Open WhatsApp Checker &rarr;</span>
        </a>
        <a href="${escapeHtml(ogToolHref)}" data-preserve-utm="true" class="tool-card">
          <div>
            <h3>Open Graph &amp; X Card Checker</h3>
            <p>Validate every Open Graph and Twitter/X Card tag for LinkedIn, Facebook, Slack, and X link previews.</p>
          </div>
          <span class="tool-link-label">Open Social Card Checker &rarr;</span>
        </a>
        <a href="${escapeHtml(jsonLdToolHref)}" data-preserve-utm="true" class="tool-card">
          <div>
            <h3>Schema.org JSON-LD Tester</h3>
            <p>Parse live JSON-LD script blocks to detect syntax errors, missing @context, and incomplete structured data.</p>
          </div>
          <span class="tool-link-label">Open JSON-LD Tester &rarr;</span>
        </a>
        <a href="${escapeHtml(robotsToolHref)}" data-preserve-utm="true" class="tool-card">
          <div>
            <h3>Robots.txt &amp; Sitemap Validator</h3>
            <p>Verify that noindex tags or global Disallow rules are not hiding your pages from Google and confirm sitemap HTTP 200.</p>
          </div>
          <span class="tool-link-label">Open Robots &amp; Sitemap Validator &rarr;</span>
        </a>
      </div>
    </section>
  </main>

  <footer>
    <div>&copy; ${new Date().getFullYear()} SiteFix AI &bull; Deterministic Technical Website Audits</div>
    <div class="footer-links">
      <a href="/">Home</a>
      <a href="/sitefix">SiteFix AI</a>
      <a href="${escapeHtml(footerAuditHref)}" data-preserve-utm="true">Full Audit Tool</a>
      <a href="/deals">Verified Deals</a>
      <a href="/terms">Terms</a>
      <a href="/privacy">Privacy</a>
      <a href="/refund">Refund Policy</a>
      <a href="/contact">Contact</a>${contactEmail ? `<a href="mailto:${escapeHtml(contactEmail)}">${escapeHtml(contactEmail)}</a>` : ''}
    </div>
  </footer>

  <script>
    var SAMPLE_FINDINGS = {
      og: {
        sevClass: 'sev-tag sev-high',
        sevText: 'HIGH PRIORITY • SOCIAL_META',
        title: 'Missing Open Graph Image (og:image)',
        evidence: 'Observed evidence: Page declares og:title but omits <meta property="og:image"> and image dimensions. WhatsApp and LinkedIn render a plain text box with zero visual thumbnail.',
        action: 'Fix-Pack patch: Generates absolute HTTPS og:image, width/height tags, and matching twitter:card markup ready to paste into your HTML <head>.',
        code: '<meta property="og:type" content="website">\\n<meta property="og:title" content="Your Product Name">\\n<meta property="og:image" content="https://yourdomain.com/og-card.jpg">\\n<meta property="og:image:width" content="1200">\\n<meta property="og:image:height" content="630">\\n<meta name="twitter:card" content="summary_large_image">'
      },
      jsonld: {
        sevClass: 'sev-tag sev-high',
        sevText: 'HIGH PRIORITY • STRUCTURED_DATA',
        title: 'Invalid Schema.org JSON-LD Syntax',
        evidence: 'Observed evidence: Embedded \\x3cscript type="application/ld+json"\\x3e failed JSON.parse() due to a trailing comma, causing search crawlers to ignore rich result markup.',
        action: 'Fix-Pack patch: Outputs validated Schema.org Organization, WebSite, or SoftwareApplication JSON-LD with safe script serialization.',
        code: '\\x3cscript type="application/ld+json"\\x3e\\n{\\n  "@context": "https://schema.org",\\n  "@type": "WebSite",\\n  "name": "Your Brand",\\n  "url": "https://yourdomain.com/"\\n}\\n\\x3c/script\\x3e'
      },
      robots: {
        sevClass: 'sev-tag sev-medium',
        sevText: 'MEDIUM PRIORITY • SEARCH_ACCESSIBILITY',
        title: 'Missing XML Sitemap Declaration in robots.txt',
        evidence: 'Observed evidence: /robots.txt allows public crawling (scoped Disallow: /admin only), but omits a Sitemap: directive pointing crawlers to /sitemap.xml.',
        action: 'Fix-Pack patch: Provides clean robots.txt directives preserving admin protections while declaring your canonical HTTPS sitemap URL.',
        code: 'User-agent: *\\nAllow: /\\nDisallow: /admin\\nDisallow: /api/v1/auth/\\nSitemap: https://yourdomain.com/sitemap.xml'
      }
    };

    function selectSampleTab(key, btn) {
      var item = SAMPLE_FINDINGS[key];
      if (!item) return;
      var btns = document.querySelectorAll('.tab-btn');
      for (var i = 0; i < btns.length; i++) {
        btns[i].classList.remove('active');
        btns[i].setAttribute('aria-selected', 'false');
      }
      if (btn) {
        btn.classList.add('active');
        btn.setAttribute('aria-selected', 'true');
      }
      var sevEl = document.getElementById('sampleSev');
      var titleEl = document.getElementById('sampleTitle');
      var evEl = document.getElementById('sampleEvidence');
      var actEl = document.getElementById('sampleAction');
      var codeEl = document.getElementById('sampleCode');
      if (sevEl) { sevEl.className = item.sevClass; sevEl.textContent = item.sevText; }
      if (titleEl) titleEl.textContent = item.title;
      if (evEl) evEl.textContent = item.evidence;
      if (actEl) actEl.textContent = item.action;
      if (codeEl) codeEl.textContent = item.code;
    }

    (function preserveSiteFixLandingAttribution() {
      try {
        var incoming = new URLSearchParams(window.location.search || '');
        var keys = ['utm_source', 'utm_medium', 'utm_campaign', 'utm_content', 'prospect_id'];
        var found = {};
        var hasAny = false;
        for (var i = 0; i < keys.length; i++) {
          var k = keys[i];
          var val = (incoming.get(k) || '').trim();
          if (val) {
            found[k] = val.slice(0, 96);
            hasAny = true;
          }
        }
        if (!hasAny) return;
        var form = document.getElementById('sitefixQuickScanForm');
        if (form) {
          for (var j = 0; j < keys.length; j++) {
            var fk = keys[j];
            if (!found[fk]) continue;
            var existing = form.querySelector('input[name="' + fk + '"]');
            if (existing) {
              existing.value = found[fk];
            } else {
              var hidden = document.createElement('input');
              hidden.type = 'hidden';
              hidden.name = fk;
              hidden.value = found[fk];
              form.appendChild(hidden);
            }
          }
        }
        var links = document.querySelectorAll('a[data-preserve-utm="true"]');
        for (var l = 0; l < links.length; l++) {
          var a = links[l];
          var rawHref = a.getAttribute('href') || '';
          if (!rawHref) continue;
          var parsed = new URL(rawHref, window.location.origin);
          for (var m = 0; m < keys.length; m++) {
            var lk = keys[m];
            if (found[lk]) parsed.searchParams.set(lk, found[lk]);
          }
          a.setAttribute('href', parsed.pathname + (parsed.search || '') + (parsed.hash || ''));
        }
      } catch (e) {}
    })();
  </script>
</body>
</html>`;
}
