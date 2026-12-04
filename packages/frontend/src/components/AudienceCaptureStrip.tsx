import React, { useEffect, useMemo, useState } from 'react';
import { Bell, CheckCircle2, ExternalLink, Send } from 'lucide-react';
import { getApiBaseUrl } from '../services/api.js';

interface AudienceCaptureStripProps {
  sourceTag: string;
  defaultCategory?: string;
  telegramInviteUrl?: string;
}

export const AudienceCaptureStrip: React.FC<AudienceCaptureStripProps> = ({
  sourceTag,
  defaultCategory,
  telegramInviteUrl
}) => {
  const [email, setEmail] = useState('');
  const [selectedCategory, setSelectedCategory] = useState(defaultCategory || '');
  const [concern, setConcern] = useState('');
  const [maxBudget, setMaxBudget] = useState('');
  const [consentAccepted, setConsentAccepted] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [feedback, setFeedback] = useState<{ ok: boolean; text: string } | null>(null);
  const [channelHref, setChannelHref] = useState(
    telegramInviteUrl && /^https:\/\/t\.me\//i.test(telegramInviteUrl)
      ? telegramInviteUrl
      : 'https://t.me/PriceDropDealsIndia101'
  );

  useEffect(() => {
    if (defaultCategory) setSelectedCategory(defaultCategory);
  }, [defaultCategory]);

  useEffect(() => {
    if (telegramInviteUrl && /^https:\/\/t\.me\//i.test(telegramInviteUrl)) {
      setChannelHref(telegramInviteUrl);
      return;
    }
    const base = getApiBaseUrl();
    fetch(`${base}/integrations/telegram/status`)
      .then((r) => (r.ok ? r.json() : null))
      .then((j) => {
        const invite = String(j?.publicTelegramCampaignInviteUrl || '').trim();
        if (invite && /^https:\/\/t\.me\//i.test(invite)) {
          setChannelHref(invite);
        }
      })
      .catch(() => {});
  }, [telegramInviteUrl]);

  const handleSubscribe = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanEmail = email.trim();
    if (!cleanEmail) return;
    if (!consentAccepted) {
      setFeedback({ ok: false, text: 'Please check the consent box to subscribe to price-drop alerts.' });
      return;
    }
    setSubmitting(true);
    setFeedback(null);
    try {
      const budgetNum = Number(maxBudget);
      const base = getApiBaseUrl();
      const res = await fetch(`${base}/public/watchlists/subscribe`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: cleanEmail,
          category: selectedCategory.trim() || undefined,
          concern: concern.trim() || undefined,
          maxBudgetINR: Number.isFinite(budgetNum) && budgetNum > 0 ? budgetNum : undefined,
          consentAccepted: true
        })
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok && json?.success) {
        setFeedback({
          ok: true,
          text: 'Personal watchlist registered (double opt-in). Check your inbox for the confirmation link to activate matched alerts.'
        });
        setEmail('');
        setConcern('');
        setMaxBudget('');
      } else {
        setFeedback({
          ok: false,
          text: json?.error || 'Could not register watchlist. Please check your email and try again.'
        });
      }
    } catch {
      setFeedback({ ok: false, text: 'Network error while registering watchlist.' });
    } finally {
      setSubmitting(false);
    }
  };

  // Build consent-safe Telegram 1-tap deep-link (/start w_<category>_<budget>, <=64 [A-Za-z0-9_-])
  const telegramBotDeepLink = useMemo(() => {
    const cleanCat = selectedCategory.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '').slice(0, 24);
    const budgetInt = Math.round(Number(maxBudget));
    const hasValidBudget = Number.isFinite(budgetInt) && budgetInt >= 50 && budgetInt <= 500000;

    if (cleanCat || hasValidBudget) {
      const payload = `w_${cleanCat || 'all'}${hasValidBudget ? `_${budgetInt}` : ''}`.slice(0, 64);
      return `https://t.me/marketing101bot?start=${encodeURIComponent(payload)}`;
    }
    const fallbackTag = sourceTag.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64) || 'deals';
    return `https://t.me/marketing101bot?start=${encodeURIComponent(fallbackTag)}`;
  }, [selectedCategory, maxBudget, sourceTag]);

  return (
    <section className="space-y-3 my-4" aria-label="Price-Drop Watchlist and Telegram Alerts">
      {/* Persistent Telegram Channel & Bot CTA Bar */}
      <div className="rounded-xl bg-gradient-to-r from-cyan-950/60 via-slate-900 to-sky-950/60 border border-cyan-500/30 p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div className="space-y-0.5">
          <div className="text-xs font-bold text-cyan-300 uppercase tracking-wide">
            Price Drop Deals &bull; Instant Alerts
          </div>
          <p className="text-xs sm:text-sm text-slate-200">
            Join <strong className="text-white">@PriceDropDealsIndia101</strong> for verified drops or tap{' '}
            <strong className="text-white">@marketing101bot</strong> to preview &amp; confirm personal alerts.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <a
            href={channelHref}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-sky-500 hover:bg-sky-400 text-slate-950 text-xs font-bold transition-colors whitespace-nowrap"
          >
            <Send className="w-3.5 h-3.5" aria-hidden="true" />
            <span>Join @PriceDropDealsIndia101</span>
            <ExternalLink className="w-3 h-3" aria-hidden="true" />
          </a>
          <a
            href={telegramBotDeepLink}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-slate-900 border border-cyan-500/40 hover:border-cyan-400 text-cyan-300 text-xs font-semibold transition-colors whitespace-nowrap"
          >
            <span>
              {selectedCategory || maxBudget
                ? '1-Tap Telegram Alert Preview'
                : 'Ask @marketing101bot'}
            </span>
            <ExternalLink className="w-3 h-3" aria-hidden="true" />
          </a>
        </div>
      </div>

      {/* Double Opt-In Personalized Price-Drop Watchlist Signup */}
      <div className="rounded-xl bg-slate-900/90 border border-slate-800 p-4 space-y-2.5">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1">
          <div className="flex items-center gap-2 text-sm font-semibold text-white">
            <Bell className="w-4 h-4 text-cyan-400" aria-hidden="true" />
            <span>Personalized Price-Drop Watchlist (Double Opt-In)</span>
          </div>
          <span className="text-[11px] text-slate-400">
            Max 1/day, 2/week &bull; 1-click unsubscribe anytime &bull;{' '}
            <a href="/privacy" className="text-cyan-400 hover:underline">
              Privacy Notice
            </a>
          </span>
        </div>
        <form onSubmit={handleSubscribe} className="space-y-2">
          <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
            <input
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              className="sm:col-span-4 px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-xs sm:text-sm text-white placeholder-slate-500"
            />
            <select
              value={selectedCategory}
              onChange={(e) => setSelectedCategory(e.target.value)}
              aria-label="Preferred category"
              className="sm:col-span-3 px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-xs sm:text-sm text-white"
            >
              <option value="">All Categories</option>
              <option value="Skincare">Skincare &amp; Personal Care</option>
              <option value="Electronics">Electronics &amp; Audio</option>
              <option value="Laptops">Laptops &amp; Computing</option>
              <option value="Fashion">Fashion &amp; Footwear</option>
              <option value="Home">Home &amp; Kitchen</option>
              <option value="Health">Health &amp; Wellness</option>
            </select>
            <input
              type="text"
              maxLength={100}
              value={concern}
              onChange={(e) => setConcern(e.target.value)}
              placeholder="Need (e.g. sunscreen, ANC earbuds)"
              className="sm:col-span-3 px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-xs sm:text-sm text-white placeholder-slate-500"
            />
            <input
              type="number"
              min={1}
              value={maxBudget}
              onChange={(e) => setMaxBudget(e.target.value)}
              placeholder="Max ₹"
              className="sm:col-span-2 px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-xs sm:text-sm text-white placeholder-slate-500 font-mono tabular-nums"
            />
          </div>
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 pt-0.5">
            <label className="flex items-start gap-2 text-[11px] text-slate-300 cursor-pointer">
              <input
                type="checkbox"
                required
                checked={consentAccepted}
                onChange={(e) => setConsentAccepted(e.target.checked)}
                className="mt-0.5 rounded border-slate-600 bg-slate-950 text-cyan-500"
              />
              <span>I consent to receive matched price-drop alert emails and can unsubscribe in 1 click</span>
            </label>
            <button
              type="submit"
              disabled={submitting || !consentAccepted}
              className="px-4 py-2 rounded-lg bg-cyan-500 hover:bg-cyan-400 disabled:bg-slate-800 disabled:text-slate-500 text-slate-950 text-xs font-bold shrink-0 whitespace-nowrap"
            >
              {submitting ? 'Sending...' : 'Track My Price Drops'}
            </button>
          </div>
        </form>
        {feedback && (
          <div
            className={`text-xs flex items-center gap-1.5 ${
              feedback.ok ? 'text-emerald-300' : 'text-rose-300'
            }`}
          >
            {feedback.ok && <CheckCircle2 className="w-3.5 h-3.5 shrink-0" aria-hidden="true" />}
            <span>{feedback.text}</span>
          </div>
        )}
      </div>
    </section>
  );
};
