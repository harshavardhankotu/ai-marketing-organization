/**
 * Conversion Templates — Branded Watchlist Confirmation, Price-Truth Share Cards,
 * and Out-of-Stock / Expired Deal Redirect Recovery UI.
 *
 * Security & Honesty Rules:
 * - Every interpolated string is strictly HTML/XML escaped.
 * - All URLs are sanitized to https://, http://, or safe relative / paths.
 * - Strictly honest observed price history only — zero fake countdowns or invented discounts.
 * - Upfront #Ad / affiliate disclosure on every monetizable surface.
 * - Zero D1 migrations required.
 */

export interface TemplateDealCard {
  id: string;
  slug?: string;
  title: string;
  brand?: string;
  merchant: string;
  category: string;
  currentPriceINR?: number | null;
  pricePerMlINR?: number | null;
  unitLabel?: string | null; // e.g. "₹6.50 / ml" or "₹18.20 / g" or "12 GB RAM · ₹1,499/GB"
  specPerRupeeLabel?: string | null;
  priceHistoryLabel?: string | null; // e.g. "Observed ₹399–₹549 across 9 checks since 2026-11-18"
  observedPoints?: Array<{ priceINR: number; observedAt: string }>;
  lastCheckedAt?: string | null;
  redirectPath?: string;
}

export interface WatchlistConfirmTemplateInput {
  siteName?: string;
  publicBaseUrl: string;
  confirmedContact: string;
  category?: string;
  concern?: string;
  maxBudgetINR?: number;
  confirmedAtIso: string;
  matchingDeals: TemplateDealCard[]; // Up to 3 live matching deals
  telegramInviteUrl?: string | null;
  telegramCampaignLabel?: string | null;
  unsubscribeToken?: string | null;
}

export type ShareCardFormat = 'whatsapp' | 'telegram' | 'instagram_story';

export interface PriceTruthShareCardInput {
  siteName?: string;
  siteDomain?: string;
  format: ShareCardFormat;
  mode: 'deal' | 'comparison';
  canonicalPath: string; // /deals/:slug or /vs/:slug
  primaryDeal: TemplateDealCard;
  comparedDeal?: TemplateDealCard; // Required when mode === 'comparison'
  observedSinceDate?: string | null;
  checkCount?: number;
}

export interface OutOfStockRecoveryTemplateInput {
  siteName?: string;
  publicBaseUrl: string;
  reason: 'OUT_OF_STOCK' | 'EXPIRED';
  unavailableDeal: {
    id: string;
    title: string;
    brand?: string;
    merchant?: string;
    category: string;
    lastObservedPriceINR?: number | null;
    unitLabel?: string | null;
    lastCheckedAt?: string | null;
    expiryDate?: string | null;
  };
  alternatives: TemplateDealCard[]; // Top 2 verified IN_STOCK same-category alternatives
  telegramInviteUrl?: string | null;
}

export function escapeHtml(input: unknown): string {
  return String(input ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function escapeXml(input: unknown): string {
  return escapeHtml(input);
}

export function sanitizeHref(raw: unknown, fallback = '/deals'): string {
  const s = String(raw ?? '').trim();
  if (!s) return fallback;
  if (s.startsWith('/') && !s.startsWith('//')) return s;
  try {
    const parsed = new URL(s);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return parsed.toString();
    }
  } catch {
    // Reject javascript:, data:, vbscript:, malformed URLs
  }
  return fallback;
}

export function formatInr(amount?: number | null): string {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount <= 0) {
    return 'Check merchant price';
  }
  return `₹${Math.round(amount).toLocaleString('en-IN')}`;
}

export function formatUnitCost(deal: Pick<TemplateDealCard, 'unitLabel' | 'pricePerMlINR' | 'specPerRupeeLabel'>): string {
  if (deal.unitLabel && deal.unitLabel.trim()) return deal.unitLabel.trim();
  if (typeof deal.pricePerMlINR === 'number' && Number.isFinite(deal.pricePerMlINR) && deal.pricePerMlINR > 0) {
    return `₹${deal.pricePerMlINR.toFixed(2)} / ml`;
  }
  if (deal.specPerRupeeLabel && deal.specPerRupeeLabel.trim()) {
    return deal.specPerRupeeLabel.trim();
  }
  return 'Unit price verified on merchant page';
}

function maskEmailForDisplay(email: string): string {
  const clean = String(email || '').trim();
  const at = clean.indexOf('@');
  if (at <= 1) return clean;
  const local = clean.slice(0, at);
  const domain = clean.slice(at + 1);
  const visible = local.slice(0, Math.min(3, local.length));
  return `${visible}***@${domain}`;
}

function truncateText(text: string, maxLen: number): string {
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  if (clean.length <= maxLen) return clean;
  return `${clean.slice(0, Math.max(1, maxLen - 1)).trimEnd()}…`;
}

function summarizeObservedHistory(deal: TemplateDealCard, fallbackChecks?: number, fallbackSince?: string | null): string {
  if (deal.priceHistoryLabel && deal.priceHistoryLabel.trim()) {
    return deal.priceHistoryLabel.trim();
  }
  const pts = (deal.observedPoints || []).filter(
    (p) => typeof p?.priceINR === 'number' && Number.isFinite(p.priceINR) && p.priceINR > 0
  );
  if (pts.length >= 2) {
    const prices = pts.map((p) => p.priceINR);
    const minP = Math.min(...prices);
    const maxP = Math.max(...prices);
    const since = String(pts[0]?.observedAt || fallbackSince || '').slice(0, 10) || 'tracking start';
    return `Observed ${formatInr(minP)}–${formatInr(maxP)} across ${pts.length} checks since ${since}`;
  }
  if (pts.length === 1) {
    const since = String(pts[0]?.observedAt || fallbackSince || '').slice(0, 10) || 'today';
    return `Observed ${formatInr(pts[0].priceINR)} · History building since ${since}`;
  }
  if (fallbackChecks && fallbackChecks >= 2 && fallbackSince) {
    return `${fallbackChecks} verified checks recorded since ${fallbackSince.slice(0, 10)}`;
  }
  return 'Observed live price · History building (no unverified MRP claims)';
}

/**
 * 1. Branded Watchlist Confirmation HTML Template
 * Replaces raw JSON for browser visits to GET /api/v1/public/watchlists/confirm
 */
export function renderWatchlistConfirmHtml(input: WatchlistConfirmTemplateInput): string {
  const siteName = escapeHtml(input.siteName || 'Price Drop Deals');
  const baseUrl = sanitizeHref(input.publicBaseUrl, 'https://ai-marketing-organization.onrender.com').replace(/\/+$/, '');
  const maskedContact = escapeHtml(maskEmailForDisplay(input.confirmedContact));
  const confirmedDate = escapeHtml(String(input.confirmedAtIso || new Date().toISOString()).slice(0, 10));
  const categoryLabel = escapeHtml(input.category || 'All verified categories');
  const concernLabel = input.concern ? escapeHtml(input.concern) : null;
  const budgetLabel =
    typeof input.maxBudgetINR === 'number' && input.maxBudgetINR > 0
      ? `Up to ${formatInr(input.maxBudgetINR)}`
      : 'Any verified budget';

  const deals = (input.matchingDeals || []).slice(0, 3);
  const telegramUrl = input.telegramInviteUrl ? sanitizeHref(input.telegramInviteUrl, '') : '';
  const telegramLabel = escapeHtml(input.telegramCampaignLabel || 'Instant Verified Price-Drop Alerts on Telegram');
  const unsubscribeToken = input.unsubscribeToken ? String(input.unsubscribeToken).trim() : '';

  const dealsHtml =
    deals.length > 0
      ? deals
          .map((deal) => {
            const redirectHref = sanitizeHref(
              deal.redirectPath ||
                `/api/v1/public/deals/${encodeURIComponent(deal.id)}/redirect?placement_id=watchlist_confirm&utm_source=watchlist_confirm&utm_medium=email_landing`,
              '/deals'
            );
            const historyNote = escapeHtml(summarizeObservedHistory(deal));
            const unitMetric = escapeHtml(formatUnitCost(deal));
            return `
            <article class="deal-row">
              <div class="deal-meta">
                <span>${escapeHtml(deal.brand || deal.merchant)}</span>
                <span class="sep">&middot;</span>
                <span>${escapeHtml(deal.merchant)}</span>
                <span class="sep">&middot;</span>
                <span>${escapeHtml(deal.category)}</span>
              </div>
              <h3 class="deal-title">${escapeHtml(truncateText(deal.title, 96))}</h3>
              <div class="deal-metrics">
                <span class="deal-price">${escapeHtml(formatInr(deal.currentPriceINR))}</span>
                <span class="sep">&middot;</span>
                <span class="deal-unit">${unitMetric}</span>
              </div>
              <p class="deal-history">${historyNote}</p>
              <a class="btn-deal" href="${escapeHtml(redirectHref)}" rel="noopener noreferrer sponsored">
                View Verified Offer on ${escapeHtml(deal.merchant)} &rarr;
              </a>
            </article>`;
          })
          .join('')
      : `
        <div class="empty-box">
          <p>No live in-stock deals currently match your exact filter combination. We will email you only when a verified, in-stock deal drops within your budget.</p>
          <a class="btn-secondary" href="${escapeHtml(baseUrl)}/deals">Browse All Live Verified Deals</a>
        </div>`;

  const telegramBlock = telegramUrl
    ? `
      <section class="panel panel-telegram" aria-label="Telegram instant alerts">
        <p class="kicker">FASTER CHANNEL ALERTS</p>
        <h2>${telegramLabel}</h2>
        <p class="muted">Prefer instant mobile pings over email digests? Join our tracked Price Drop Deals Telegram channel. Choose your category on join—zero spam.</p>
        <a class="btn-telegram" href="${escapeHtml(telegramUrl)}" target="_blank" rel="noopener noreferrer">
          Join Tracked Telegram Channel &rarr;
        </a>
      </section>`
    : '';

  const unsubscribeBlock = unsubscribeToken
    ? `
      <form method="POST" action="/api/v1/public/watchlists/unsubscribe" class="unsub-form">
        <input type="hidden" name="token" value="${escapeHtml(unsubscribeToken)}" />
        <button type="submit" class="btn-unsub" id="unsubBtn">1-Click Unsubscribe</button>
      </form>
      <script>
        (function () {
          var form = document.querySelector('.unsub-form');
          if (!form) return;
          form.addEventListener('submit', function (ev) {
            ev.preventDefault();
            var btn = document.getElementById('unsubBtn');
            if (btn) { btn.disabled = true; btn.textContent = 'Unsubscribing...'; }
            fetch('/api/v1/public/watchlists/unsubscribe', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ token: ${JSON.stringify(unsubscribeToken)} })
            })
              .then(function (r) { return r.json(); })
              .then(function (d) {
                if (d && d.unsubscribed) {
                  form.innerHTML = '<span class="unsub-done">You have been unsubscribed from watchlist alerts.</span>';
                } else if (btn) {
                  btn.disabled = false;
                  btn.textContent = 'Retry 1-Click Unsubscribe';
                }
              })
              .catch(function () {
                if (btn) { btn.disabled = false; btn.textContent = 'Retry 1-Click Unsubscribe'; }
              });
          });
        })();
      </script>`
    : `<a href="${escapeHtml(baseUrl)}/deals" class="link-muted">Manage preferences on ${siteName}</a>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="robots" content="noindex, nofollow" />
  <title>Watchlist Confirmed — ${siteName}</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #090d16;
      --surface: #111827;
      --surface-alt: #0f172a;
      --border: #1f2937;
      --text: #f8fafc;
      --muted: #94a3b8;
      --accent: #10b981;
      --accent-hover: #34d399;
      --tg: #0ea5e9;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: 'Plus Jakarta Sans', 'DM Sans', system-ui, -apple-system, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.55;
      padding: 1.25rem 1rem 3rem;
    }
    .wrap { max-width: 680px; margin: 0 auto; display: flex; flex-direction: column; gap: 1.25rem; }
    .topbar { display: flex; justify-content: space-between; align-items: center; gap: 0.75rem; font-size: 0.82rem; color: var(--muted); padding-bottom: 0.75rem; border-bottom: 1px solid var(--border); }
    .brand { color: var(--text); font-weight: 700; text-decoration: none; font-size: 0.95rem; letter-spacing: -0.01em; }
    .panel { background: var(--surface); border: 1px solid var(--border); border-radius: 14px; padding: 1.4rem; }
    .kicker { font-size: 0.72rem; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: var(--accent); margin-bottom: 0.45rem; }
    h1 { font-size: 1.5rem; line-height: 1.25; letter-spacing: -0.02em; margin-bottom: 0.5rem; }
    h2 { font-size: 1.12rem; line-height: 1.3; margin-bottom: 0.45rem; }
    .muted { color: var(--muted); font-size: 0.9rem; }
    .pref-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 0.85rem; margin-top: 1rem; padding-top: 1rem; border-top: 1px solid var(--border); }
    .pref-label { display: block; font-size: 0.72rem; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); }
    .pref-val { display: block; font-size: 0.92rem; font-weight: 600; color: var(--text); margin-top: 0.15rem; font-variant-numeric: tabular-nums; }
    .deals-list { display: flex; flex-direction: column; gap: 0.9rem; margin-top: 0.85rem; }
    .deal-row { background: var(--surface-alt); border: 1px solid var(--border); border-radius: 12px; padding: 1.1rem; display: flex; flex-direction: column; gap: 0.45rem; }
    .deal-meta { font-size: 0.76rem; color: var(--muted); display: flex; flex-wrap: wrap; gap: 0.4rem; text-transform: uppercase; letter-spacing: 0.04em; }
    .sep { color: #475569; }
    .deal-title { font-size: 1rem; font-weight: 600; color: var(--text); line-height: 1.35; }
    .deal-metrics { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0.45rem; font-variant-numeric: tabular-nums; }
    .deal-price { font-size: 1.15rem; font-weight: 800; color: var(--text); }
    .deal-unit { font-size: 0.86rem; font-weight: 600; color: var(--accent); }
    .deal-history { font-size: 0.8rem; color: var(--muted); }
    .btn-deal, .btn-telegram, .btn-secondary {
      display: inline-flex; align-items: center; justify-content: center; min-height: 44px;
      padding: 0.65rem 1rem; border-radius: 10px; font-weight: 600; font-size: 0.9rem;
      text-decoration: none; margin-top: 0.35rem; transition: opacity 0.15s ease;
    }
    .btn-deal { background: var(--accent); color: #052e16; }
    .btn-deal:hover { background: var(--accent-hover); }
    .btn-telegram { background: var(--tg); color: #082f49; width: 100%; }
    .btn-secondary { background: #1e293b; color: var(--text); border: 1px solid var(--border); }
    .panel-telegram { background: linear-gradient(180deg, rgba(14,165,233,0.10), rgba(15,23,42,0.9)); border-color: rgba(14,165,233,0.35); }
    .empty-box { padding: 1rem; background: var(--surface-alt); border: 1px solid var(--border); border-radius: 10px; font-size: 0.88rem; color: var(--muted); display: flex; flex-direction: column; gap: 0.75rem; }
    footer { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 0.75rem; padding-top: 0.75rem; border-top: 1px solid var(--border); font-size: 0.8rem; color: var(--muted); }
    .btn-unsub { background: transparent; border: 1px solid #334155; color: #cbd5e1; border-radius: 8px; padding: 0.45rem 0.8rem; min-height: 38px; font-size: 0.8rem; cursor: pointer; }
    .btn-unsub:hover { border-color: #f87171; color: #fca5a5; }
    .unsub-done { color: #34d399; font-weight: 600; }
    .link-muted { color: var(--muted); }
  </style>
</head>
<body>
  <main class="wrap">
    <header class="topbar">
      <a class="brand" href="${escapeHtml(baseUrl)}/deals">${siteName}</a>
      <span>#Ad &middot; Affiliate links may earn commission</span>
    </header>

    <section class="panel">
      <p class="kicker">WATCHLIST CONFIRMED &middot; ${confirmedDate}</p>
      <h1>Your price-drop watchlist is active</h1>
      <p class="muted">We confirmed alerts for <strong>${maskedContact}</strong>. You will only receive verified, in-stock drops with real unit-cost comparisons.</p>

      <div class="pref-grid">
        <div>
          <span class="pref-label">Category</span>
          <span class="pref-val">${categoryLabel}</span>
        </div>
        <div>
          <span class="pref-label">Max Budget</span>
          <span class="pref-val">${escapeHtml(budgetLabel)}</span>
        </div>
        ${
          concernLabel
            ? `<div><span class="pref-label">Focus / Concern</span><span class="pref-val">${concernLabel}</span></div>`
            : ''
        }
      </div>
    </section>

    <section class="panel" aria-label="Live matching deals">
      <p class="kicker">LIVE RIGHT NOW &middot; VERIFIED IN STOCK</p>
      <h2>Top ${deals.length || 0} Matching Deals for Your Watchlist</h2>
      <div class="deals-list">
        ${dealsHtml}
      </div>
    </section>

    ${telegramBlock}

    <footer>
      <span>DPDP Act 2023 compliant &middot; Zero third-party data sharing</span>
      ${unsubscribeBlock}
    </footer>
  </main>
</body>
</html>`;
}

/**
 * Helper: Generates a minimal, honest SVG polyline sparkline strictly from observed price history.
 */
function buildObservedSparklineSvg(
  points: Array<{ priceINR: number; observedAt: string }>,
  x: number,
  y: number,
  width: number,
  height: number
): string {
  const valid = (points || []).filter((p) => typeof p.priceINR === 'number' && Number.isFinite(p.priceINR) && p.priceINR > 0);
  if (valid.length < 2) {
    return `<line x1="${x}" y1="${y + height / 2}" x2="${x + width}" y2="${y + height / 2}" stroke="#334155" stroke-width="2" stroke-dasharray="6 6" />`;
  }
  const prices = valid.map((p) => p.priceINR);
  const minP = Math.min(...prices);
  const maxP = Math.max(...prices);
  const range = Math.max(1, maxP - minP);

  const coords = valid.map((pt, idx) => {
    const px = x + (idx / (valid.length - 1)) * width;
    const norm = (pt.priceINR - minP) / range;
    const py = y + height - norm * height;
    return `${px.toFixed(1)},${py.toFixed(1)}`;
  });

  const last = coords[coords.length - 1].split(',');
  return [
    `<polyline fill="none" stroke="#10b981" stroke-width="3.5" stroke-linecap="round" stroke-linejoin="round" points="${coords.join(' ')}" />`,
    `<circle cx="${last[0]}" cy="${last[1]}" r="5.5" fill="#10b981" />`
  ].join('\n');
}

/**
 * 2A. Price Truth / Real ₹-per-ml & Spec-per-₹ Share Card SVG Template
 * Optimized for WhatsApp (1200x630), Telegram (1200x630), and Instagram Stories (1080x1920).
 * Strictly honest observed price history only — zero fake urgency.
 */
export function renderPriceTruthShareCardSvg(input: PriceTruthShareCardInput): string {
  const isStory = input.format === 'instagram_story';
  const width = isStory ? 1080 : 1200;
  const height = isStory ? 1920 : 630;
  const siteName = escapeXml(input.siteName || 'Price Drop Deals');
  const siteDomain = escapeXml(input.siteDomain || 'pricedropdeals.in');
  const d1 = input.primaryDeal;
  const d2 = input.mode === 'comparison' ? input.comparedDeal : undefined;

  const history1 = escapeXml(summarizeObservedHistory(d1, input.checkCount, input.observedSinceDate));
  const unit1 = escapeXml(formatUnitCost(d1));
  const price1 = escapeXml(formatInr(d1.currentPriceINR));
  const title1 = escapeXml(truncateText(d1.title, isStory ? 54 : 62));
  const meta1 = escapeXml(`${d1.brand || d1.merchant} · ${d1.merchant} · ${d1.category}`);

  if (d2) {
    const history2 = escapeXml(summarizeObservedHistory(d2));
    const unit2 = escapeXml(formatUnitCost(d2));
    const price2 = escapeXml(formatInr(d2.currentPriceINR));
    const title2 = escapeXml(truncateText(d2.title, isStory ? 46 : 42));
    const meta2 = escapeXml(`${d2.brand || d2.merchant} · ${d2.merchant}`);

    if (isStory) {
      return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="Price Truth Comparison Share Card">
  <rect width="${width}" height="${height}" fill="#090d16" />
  <rect x="48" y="48" width="984" height="1824" rx="32" fill="#0f172a" stroke="#1e293b" stroke-width="2" />
  <text x="96" y="128" fill="#10b981" font-family="system-ui, sans-serif" font-size="24" font-weight="700" letter-spacing="2">PRICE TRUTH · HEAD-TO-HEAD COMPARISON</text>
  <text x="984" y="128" text-anchor="end" fill="#94a3b8" font-family="system-ui, sans-serif" font-size="22" font-weight="600">#Ad</text>
  <text x="96" y="196" fill="#f8fafc" font-family="system-ui, sans-serif" font-size="44" font-weight="800">Real ₹-per-ml &amp; Spec-per-₹</text>
  <text x="96" y="244" fill="#94a3b8" font-family="system-ui, sans-serif" font-size="26">Observed merchant prices only · Zero invented discounts</text>

  <!-- Card A -->
  <rect x="96" y="310" width="888" height="620" rx="24" fill="#111827" stroke="#334155" stroke-width="2" />
  <text x="140" y="376" fill="#94a3b8" font-family="system-ui, sans-serif" font-size="24" font-weight="600">OPTION A · ${meta1}</text>
  <text x="140" y="438" fill="#f8fafc" font-family="system-ui, sans-serif" font-size="36" font-weight="700">${title1}</text>
  <text x="140" y="540" fill="#f8fafc" font-family="monospace" font-size="68" font-weight="800">${price1}</text>
  <text x="140" y="610" fill="#10b981" font-family="monospace" font-size="34" font-weight="700">${unit1}</text>
  ${buildObservedSparklineSvg(d1.observedPoints || [], 140, 660, 800, 120)}
  <text x="140" y="846" fill="#cbd5e1" font-family="system-ui, sans-serif" font-size="24">${history1}</text>

  <!-- Card B -->
  <rect x="96" y="980" width="888" height="620" rx="24" fill="#111827" stroke="#334155" stroke-width="2" />
  <text x="140" y="1046" fill="#94a3b8" font-family="system-ui, sans-serif" font-size="24" font-weight="600">OPTION B · ${meta2}</text>
  <text x="140" y="1108" fill="#f8fafc" font-family="system-ui, sans-serif" font-size="36" font-weight="700">${title2}</text>
  <text x="140" y="1210" fill="#f8fafc" font-family="monospace" font-size="68" font-weight="800">${price2}</text>
  <text x="140" y="1280" fill="#38bdf8" font-family="monospace" font-size="34" font-weight="700">${unit2}</text>
  ${buildObservedSparklineSvg(d2.observedPoints || [], 140, 1330, 800, 120)}
  <text x="140" y="1516" fill="#cbd5e1" font-family="system-ui, sans-serif" font-size="24">${history2}</text>

  <!-- Footer -->
  <line x1="96" y1="1685" x2="984" y2="1685" stroke="#1e293b" stroke-width="2" />
  <text x="96" y="1755" fill="#f8fafc" font-family="system-ui, sans-serif" font-size="30" font-weight="700">${siteName}</text>
  <text x="96" y="1802" fill="#94a3b8" font-family="monospace" font-size="24">${siteDomain}${escapeXml(input.canonicalPath)}</text>
</svg>`;
    }

    // 1200x630 WhatsApp / Telegram Comparison Card
    return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="Price Truth Comparison Card">
  <rect width="${width}" height="${height}" fill="#090d16" />
  <rect x="28" y="28" width="1144" height="574" rx="22" fill="#0f172a" stroke="#1e293b" stroke-width="2" />
  <text x="64" y="82" fill="#10b981" font-family="system-ui, sans-serif" font-size="18" font-weight="700" letter-spacing="1.6">PRICE TRUTH · REAL ₹-PER-ML &amp; SPEC-PER-₹</text>
  <text x="1136" y="82" text-anchor="end" fill="#94a3b8" font-family="system-ui, sans-serif" font-size="18" font-weight="600">#Ad · Observed Prices Only</text>

  <!-- Left Option -->
  <rect x="64" y="116" width="516" height="398" rx="16" fill="#111827" stroke="#334155" stroke-width="1.5" />
  <text x="92" y="156" fill="#94a3b8" font-family="system-ui, sans-serif" font-size="16" font-weight="600">${meta1}</text>
  <text x="92" y="200" fill="#f8fafc" font-family="system-ui, sans-serif" font-size="24" font-weight="700">${title1}</text>
  <text x="92" y="276" fill="#f8fafc" font-family="monospace" font-size="48" font-weight="800">${price1}</text>
  <text x="92" y="324" fill="#10b981" font-family="monospace" font-size="24" font-weight="700">${unit1}</text>
  ${buildObservedSparklineSvg(d1.observedPoints || [], 92, 356, 460, 74)}
  <text x="92" y="476" fill="#94a3b8" font-family="system-ui, sans-serif" font-size="16">${escapeXml(truncateText(history1, 56))}</text>

  <!-- Right Option -->
  <rect x="620" y="116" width="516" height="398" rx="16" fill="#111827" stroke="#334155" stroke-width="1.5" />
  <text x="648" y="156" fill="#94a3b8" font-family="system-ui, sans-serif" font-size="16" font-weight="600">${meta2}</text>
  <text x="648" y="200" fill="#f8fafc" font-family="system-ui, sans-serif" font-size="24" font-weight="700">${title2}</text>
  <text x="648" y="276" fill="#f8fafc" font-family="monospace" font-size="48" font-weight="800">${price2}</text>
  <text x="648" y="324" fill="#38bdf8" font-family="monospace" font-size="24" font-weight="700">${unit2}</text>
  ${buildObservedSparklineSvg(d2.observedPoints || [], 648, 356, 460, 74)}
  <text x="648" y="476" fill="#94a3b8" font-family="system-ui, sans-serif" font-size="16">${escapeXml(truncateText(history2, 56))}</text>

  <!-- Footer -->
  <text x="64" y="566" fill="#f8fafc" font-family="system-ui, sans-serif" font-size="20" font-weight="700">${siteName}</text>
  <text x="1136" y="566" text-anchor="end" fill="#94a3b8" font-family="monospace" font-size="18">${siteDomain}${escapeXml(input.canonicalPath)}</text>
</svg>`;
  }

  // Single Deal Share Card (Story vs Landscape)
  if (isStory) {
    return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="Price Truth Deal Share Card">
  <rect width="${width}" height="${height}" fill="#090d16" />
  <rect x="48" y="48" width="984" height="1824" rx="32" fill="#0f172a" stroke="#1e293b" stroke-width="2" />
  <text x="96" y="136" fill="#10b981" font-family="system-ui, sans-serif" font-size="24" font-weight="700" letter-spacing="2">PRICE TRUTH CARD · ${meta1}</text>
  <text x="984" y="136" text-anchor="end" fill="#94a3b8" font-family="system-ui, sans-serif" font-size="22" font-weight="600">#Ad</text>

  <text x="96" y="280" fill="#f8fafc" font-family="system-ui, sans-serif" font-size="52" font-weight="800">${title1}</text>

  <rect x="96" y="380" width="888" height="360" rx="24" fill="#111827" stroke="#334155" stroke-width="2" />
  <text x="144" y="454" fill="#94a3b8" font-family="system-ui, sans-serif" font-size="24" font-weight="600">OBSERVED MERCHANT PRICE</text>
  <text x="144" y="566" fill="#f8fafc" font-family="monospace" font-size="96" font-weight="800">${price1}</text>
  <text x="144" y="664" fill="#10b981" font-family="monospace" font-size="40" font-weight="700">${unit1}</text>

  <rect x="96" y="800" width="888" height="540" rx="24" fill="#111827" stroke="#1e293b" stroke-width="2" />
  <text x="144" y="874" fill="#94a3b8" font-family="system-ui, sans-serif" font-size="24" font-weight="600">VERIFIED OBSERVED PRICE HISTORY</text>
  ${buildObservedSparklineSvg(d1.observedPoints || [], 144, 940, 792, 230)}
  <text x="144" y="1264" fill="#e2e8f0" font-family="system-ui, sans-serif" font-size="28" font-weight="600">${escapeXml(truncateText(history1, 58))}</text>

  <text x="96" y="1470" fill="#94a3b8" font-family="system-ui, sans-serif" font-size="26">Honest observed data only · No fake countdowns or inflated MRP claims.</text>

  <line x1="96" y1="1660" x2="984" y2="1660" stroke="#1e293b" stroke-width="2" />
  <text x="96" y="1740" fill="#f8fafc" font-family="system-ui, sans-serif" font-size="34" font-weight="800">${siteName}</text>
  <text x="96" y="1796" fill="#94a3b8" font-family="monospace" font-size="24">${siteDomain}${escapeXml(input.canonicalPath)}</text>
</svg>`;
  }

  return `<?xml version="1.0" encoding="UTF-8"?>
<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="Price Truth Deal Share Card">
  <rect width="${width}" height="${height}" fill="#090d16" />
  <rect x="28" y="28" width="1144" height="574" rx="22" fill="#0f172a" stroke="#1e293b" stroke-width="2" />
  <text x="68" y="86" fill="#10b981" font-family="system-ui, sans-serif" font-size="18" font-weight="700" letter-spacing="1.6">PRICE TRUTH · ${meta1}</text>
  <text x="1132" y="86" text-anchor="end" fill="#94a3b8" font-family="system-ui, sans-serif" font-size="18" font-weight="600">#Ad · Verified Observed Price</text>

  <text x="68" y="156" fill="#f8fafc" font-family="system-ui, sans-serif" font-size="36" font-weight="800">${title1}</text>

  <!-- Left Metric Block -->
  <rect x="68" y="200" width="470" height="296" rx="18" fill="#111827" stroke="#334155" stroke-width="1.5" />
  <text x="100" y="248" fill="#94a3b8" font-family="system-ui, sans-serif" font-size="16" font-weight="600">CURRENT OBSERVED PRICE</text>
  <text x="100" y="336" fill="#f8fafc" font-family="monospace" font-size="68" font-weight="800">${price1}</text>
  <text x="100" y="402" fill="#10b981" font-family="monospace" font-size="28" font-weight="700">${unit1}</text>
  <text x="100" y="458" fill="#94a3b8" font-family="system-ui, sans-serif" font-size="16">Merchant: ${escapeXml(d1.merchant)}</text>

  <!-- Right Price History Block -->
  <rect x="566" y="200" width="566" height="296" rx="18" fill="#111827" stroke="#1e293b" stroke-width="1.5" />
  <text x="598" y="248" fill="#94a3b8" font-family="system-ui, sans-serif" font-size="16" font-weight="600">OBSERVED PRICE HISTORY</text>
  ${buildObservedSparklineSvg(d1.observedPoints || [], 598, 286, 500, 120)}
  <text x="598" y="458" fill="#e2e8f0" font-family="system-ui, sans-serif" font-size="17" font-weight="600">${escapeXml(truncateText(history1, 56))}</text>

  <!-- Footer -->
  <text x="68" y="562" fill="#f8fafc" font-family="system-ui, sans-serif" font-size="20" font-weight="700">${siteName}</text>
  <text x="1132" y="562" text-anchor="end" fill="#94a3b8" font-family="monospace" font-size="18">${siteDomain}${escapeXml(input.canonicalPath)}</text>
</svg>`;
}

/**
 * 2B. Mobile-First HTML Wrapper for the Price Truth Share Card
 * Ready for WhatsApp, Telegram, and Instagram Stories sharing.
 */
export function renderPriceTruthShareCardHtml(input: PriceTruthShareCardInput): string {
  const siteName = escapeHtml(input.siteName || 'Price Drop Deals');
  const svg = renderPriceTruthShareCardSvg(input);
  const title = escapeHtml(
    input.mode === 'comparison' && input.comparedDeal
      ? `${input.primaryDeal.title} vs ${input.comparedDeal.title} — Price Truth`
      : `${input.primaryDeal.title} — Price Truth (${formatUnitCost(input.primaryDeal)})`
  );
  const description = escapeHtml(
    `Observed ${formatInr(input.primaryDeal.currentPriceINR)} · ${formatUnitCost(input.primaryDeal)} · ${summarizeObservedHistory(input.primaryDeal)}`
  );

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${title} | ${siteName}</title>
  <meta name="description" content="${description}" />
  <meta property="og:title" content="${title}" />
  <meta property="og:description" content="${description}" />
  <meta property="og:type" content="website" />
  <meta name="twitter:card" content="summary_large_image" />
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body { background: #090d16; color: #f8fafc; font-family: system-ui, -apple-system, sans-serif; padding: 1rem; display: flex; justify-content: center; align-items: center; min-height: 100vh; }
    .frame { width: 100%; max-width: ${input.format === 'instagram_story' ? '440px' : '820px'}; }
    .frame svg { width: 100%; height: auto; display: block; border-radius: 16px; }
  </style>
</head>
<body>
  <main class="frame">${svg}</main>
</body>
</html>`;
}

/**
 * 3. Out-of-Stock / Expired Deal Redirect Recovery UI
 * Mobile-first interstitial shown when a clicked deal is OUT_OF_STOCK or EXPIRED,
 * immediately offering the top 2 verified IN_STOCK alternatives in the same category.
 */
export function renderOutOfStockRecoveryHtml(input: OutOfStockRecoveryTemplateInput): string {
  const siteName = escapeHtml(input.siteName || 'Price Drop Deals');
  const baseUrl = sanitizeHref(input.publicBaseUrl, 'https://ai-marketing-organization.onrender.com').replace(/\/+$/, '');
  const deal = input.unavailableDeal;
  const isExpired = input.reason === 'EXPIRED';

  const statusHeadline = isExpired
    ? 'This offer has expired'
    : 'This item is currently out of stock';
  const statusDetail = isExpired
    ? `We paused the merchant redirect because this offer expired${deal.expiryDate ? ` on ${String(deal.expiryDate).slice(0, 10)}` : ''}.`
    : `We paused the merchant redirect because our latest availability check${deal.lastCheckedAt ? ` (${String(deal.lastCheckedAt).slice(0, 16).replace('T', ' ')} UTC)` : ''} showed it out of stock.`;

  const alternatives = (input.alternatives || []).slice(0, 2);
  const telegramUrl = input.telegramInviteUrl ? sanitizeHref(input.telegramInviteUrl, '') : '';

  const alternativesHtml =
    alternatives.length > 0
      ? alternatives
          .map((alt, index) => {
            const altRedirect = sanitizeHref(
              alt.redirectPath ||
                `/api/v1/public/deals/${encodeURIComponent(alt.id)}/redirect?placement_id=oos_recovery&utm_source=oos_interstitial&utm_medium=recovery`,
              '/deals'
            );
            const unitMetric = formatUnitCost(alt);
            let comparisonNote = 'Verified IN_STOCK in same category';
            if (
              typeof deal.lastObservedPriceINR === 'number' &&
              deal.lastObservedPriceINR > 0 &&
              typeof alt.currentPriceINR === 'number' &&
              alt.currentPriceINR > 0
            ) {
              const delta = Math.round(alt.currentPriceINR - deal.lastObservedPriceINR);
              if (delta < 0) {
                comparisonNote = `${formatInr(Math.abs(delta))} lower than unavailable item's last observed price`;
              } else if (delta > 0) {
                comparisonNote = `${formatInr(delta)} above unavailable item's last observed price`;
              } else {
                comparisonNote = 'Same observed price as unavailable item';
              }
            }
            const historyLabel = summarizeObservedHistory(alt);

            return `
            <article class="alt-card">
              <div class="alt-meta">
                <span class="alt-rank">0${index + 1}. VERIFIED IN STOCK</span>
                <span class="sep">&middot;</span>
                <span>${escapeHtml(alt.brand || alt.merchant)}</span>
                <span class="sep">&middot;</span>
                <span>${escapeHtml(alt.merchant)}</span>
              </div>
              <h3 class="alt-title">${escapeHtml(truncateText(alt.title, 100))}</h3>
              <div class="alt-metrics">
                <span class="alt-price">${escapeHtml(formatInr(alt.currentPriceINR))}</span>
                <span class="sep">&middot;</span>
                <span class="alt-unit">${escapeHtml(unitMetric)}</span>
              </div>
              <p class="alt-compare">${escapeHtml(comparisonNote)}</p>
              <p class="alt-history">${escapeHtml(historyLabel)}</p>
              <a class="btn-primary" href="${escapeHtml(altRedirect)}" rel="noopener noreferrer sponsored">
                Shop Verified Alternative on ${escapeHtml(alt.merchant)} &rarr;
              </a>
            </article>`;
          })
          .join('')
      : `
        <div class="empty-alt">
          <p>No identical in-stock alternatives are verified in <strong>${escapeHtml(deal.category)}</strong> right now.</p>
          <a class="btn-secondary" href="${escapeHtml(baseUrl)}/deals">Browse All Live Verified Deals</a>
        </div>`;

  return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <meta name="robots" content="noindex, nofollow" />
  <title>${escapeHtml(statusHeadline)} — ${siteName}</title>
  <style>
    :root {
      color-scheme: dark;
      --bg: #090d16;
      --surface: #111827;
      --surface-alt: #0f172a;
      --border: #1f2937;
      --text: #f8fafc;
      --muted: #94a3b8;
      --warn: #f59e0b;
      --accent: #10b981;
      --accent-hover: #34d399;
    }
    * { box-sizing: border-box; margin: 0; padding: 0; }
    body {
      font-family: 'Plus Jakarta Sans', 'DM Sans', system-ui, -apple-system, sans-serif;
      background: var(--bg);
      color: var(--text);
      line-height: 1.55;
      padding: 1.25rem 1rem 2.75rem;
    }
    .wrap { max-width: 680px; margin: 0 auto; display: flex; flex-direction: column; gap: 1.2rem; }
    .topbar { display: flex; justify-content: space-between; align-items: center; gap: 0.75rem; font-size: 0.82rem; color: var(--muted); padding-bottom: 0.75rem; border-bottom: 1px solid var(--border); }
    .brand { color: var(--text); font-weight: 700; text-decoration: none; font-size: 0.95rem; }
    .notice { background: var(--surface); border: 1px solid rgba(245, 158, 11, 0.35); border-radius: 14px; padding: 1.35rem; }
    .kicker { font-size: 0.72rem; font-weight: 700; letter-spacing: 0.08em; text-transform: uppercase; color: var(--warn); margin-bottom: 0.4rem; }
    .kicker-ok { color: var(--accent); }
    h1 { font-size: 1.4rem; line-height: 1.25; margin-bottom: 0.45rem; letter-spacing: -0.02em; }
    h2 { font-size: 1.08rem; line-height: 1.3; margin-bottom: 0.35rem; }
    .muted { color: var(--muted); font-size: 0.88rem; }
    .orig-box { margin-top: 0.9rem; padding-top: 0.9rem; border-top: 1px solid var(--border); font-size: 0.86rem; color: #cbd5e1; display: flex; flex-direction: column; gap: 0.2rem; }
    .orig-title { font-weight: 600; color: var(--text); }
    .section { background: var(--surface); border: 1px solid var(--border); border-radius: 14px; padding: 1.35rem; }
    .alt-list { display: flex; flex-direction: column; gap: 0.9rem; margin-top: 0.9rem; }
    .alt-card { background: var(--surface-alt); border: 1px solid var(--border); border-radius: 12px; padding: 1.1rem; display: flex; flex-direction: column; gap: 0.42rem; }
    .alt-meta { font-size: 0.75rem; color: var(--muted); display: flex; flex-wrap: wrap; gap: 0.4rem; letter-spacing: 0.04em; text-transform: uppercase; }
    .alt-rank { color: var(--accent); font-weight: 700; }
    .sep { color: #475569; }
    .alt-title { font-size: 1rem; font-weight: 600; color: var(--text); line-height: 1.35; }
    .alt-metrics { display: flex; flex-wrap: wrap; align-items: baseline; gap: 0.45rem; font-variant-numeric: tabular-nums; }
    .alt-price { font-size: 1.15rem; font-weight: 800; color: var(--text); }
    .alt-unit { font-size: 0.86rem; font-weight: 600; color: var(--accent); }
    .alt-compare { font-size: 0.82rem; color: #e2e8f0; }
    .alt-history { font-size: 0.78rem; color: var(--muted); }
    .btn-primary, .btn-secondary {
      display: inline-flex; align-items: center; justify-content: center; min-height: 44px;
      padding: 0.65rem 1rem; border-radius: 10px; font-weight: 600; font-size: 0.9rem;
      text-decoration: none; margin-top: 0.35rem;
    }
    .btn-primary { background: var(--accent); color: #052e16; }
    .btn-primary:hover { background: var(--accent-hover); }
    .btn-secondary { background: #1e293b; color: var(--text); border: 1px solid var(--border); }
    .empty-alt { display: flex; flex-direction: column; gap: 0.75rem; font-size: 0.88rem; color: var(--muted); }
    .footer-links { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 0.75rem; font-size: 0.84rem; }
    .footer-links a { color: #38bdf8; text-decoration: none; font-weight: 600; }
  </style>
</head>
<body>
  <main class="wrap">
    <header class="topbar">
      <a class="brand" href="${escapeHtml(baseUrl)}/deals">${siteName}</a>
      <span>#Ad &middot; Affiliate links may earn commission</span>
    </header>

    <section class="notice" aria-live="polite">
      <p class="kicker">${isExpired ? 'OFFER EXPIRED' : 'OUT OF STOCK'} &middot; ${escapeHtml(deal.category)}</p>
      <h1>${escapeHtml(statusHeadline)}</h1>
      <p class="muted">${escapeHtml(statusDetail)}</p>

      <div class="orig-box">
        <span class="orig-title">${escapeHtml(truncateText(deal.title, 100))}</span>
        <span class="muted">
          ${escapeHtml(deal.merchant || 'Merchant')}
          ${deal.lastObservedPriceINR ? ` &middot; Last observed ${escapeHtml(formatInr(deal.lastObservedPriceINR))}` : ''}
          ${deal.unitLabel ? ` &middot; ${escapeHtml(deal.unitLabel)}` : ''}
        </span>
      </div>
    </section>

    <section class="section" aria-label="Verified in-stock alternatives">
      <p class="kicker kicker-ok">VERIFIED IN-STOCK ALTERNATIVES</p>
      <h2>Top ${alternatives.length || 0} Live Alternatives in ${escapeHtml(deal.category)}</h2>
      <p class="muted">Ranked by real unit cost and verified stock status so you do not waste a click on an unavailable listing.</p>
      <div class="alt-list">
        ${alternativesHtml}
      </div>
    </section>

    <div class="footer-links">
      <a href="${escapeHtml(baseUrl)}/deals">&larr; Explore all verified deals</a>
      ${telegramUrl ? `<a href="${escapeHtml(telegramUrl)}" target="_blank" rel="noopener noreferrer">Get restock alerts on Telegram &rarr;</a>` : ''}
    </div>
  </main>
</body>
</html>`;
}
