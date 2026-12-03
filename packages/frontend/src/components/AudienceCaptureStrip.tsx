import React, { useEffect, useState } from 'react';
import { Bell, CheckCircle2, ExternalLink, Send } from 'lucide-react';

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
    if (telegramInviteUrl && /^https:\/\/t\.me\//i.test(telegramInviteUrl)) {
      setChannelHref(telegramInviteUrl);
      return;
    }
    fetch('/api/v1/integrations/telegram/status')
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
      const res = await fetch('/api/v1/public/watchlists/subscribe', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          email: cleanEmail,
          category: defaultCategory || undefined,
          maxBudgetINR: Number.isFinite(budgetNum) && budgetNum > 0 ? budgetNum : undefined,
          consentAccepted: true
        })
      });
      const json = await res.json().catch(() => ({}));
      if (res.ok && json?.success) {
        setFeedback({
          ok: true,
          text: 'Watchlist registered (double opt-in). Check your inbox for the confirmation link to activate alerts.'
        });
        setEmail('');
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

  const cleanTag = encodeURIComponent(sourceTag.replace(/[^a-zA-Z0-9_-]/g, '_'));

  return (
    <section className="space-y-3 my-4" aria-label="Price-Drop Watchlist and Telegram Alerts">
      {/* Persistent Telegram Channel & Bot CTA Bar */}
      <div className="rounded-xl bg-gradient-to-r from-cyan-950/60 via-slate-900 to-sky-950/60 border border-cyan-500/30 p-4 flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3">
        <div className="space-y-0.5">
          <div className="text-xs font-bold text-cyan-300 uppercase tracking-wide">
            Price Drop Deals &bull; Instant Alerts
          </div>
          <p className="text-xs sm:text-sm text-slate-200">
            Join <strong className="text-white">@PriceDropDealsIndia101</strong> for verified drops or ask{' '}
            <strong className="text-white">@marketing101bot</strong> to match your budget.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <a
            href={channelHref}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-sky-500 hover:bg-sky-400 text-slate-950 text-xs font-bold transition-colors"
          >
            <Send className="w-3.5 h-3.5" />
            <span>Join @PriceDropDealsIndia101</span>
            <ExternalLink className="w-3 h-3" />
          </a>
          <a
            href={`https://t.me/marketing101bot?start=${cleanTag}`}
            target="_blank"
            rel="noopener noreferrer"
            className="inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-slate-900 border border-cyan-500/40 hover:border-cyan-400 text-cyan-300 text-xs font-semibold transition-colors"
          >
            <span>Ask @marketing101bot</span>
            <ExternalLink className="w-3 h-3" />
          </a>
        </div>
      </div>

      {/* Double Opt-In Price-Drop Watchlist Signup */}
      <div className="rounded-xl bg-slate-900/90 border border-slate-800 p-4 space-y-2.5">
        <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-1">
          <div className="flex items-center gap-2 text-sm font-semibold text-white">
            <Bell className="w-4 h-4 text-cyan-400" />
            <span>Email Price-Drop Watchlist (Double Opt-In)</span>
          </div>
          <span className="text-[11px] text-slate-400">
            1-click signed unsubscribe anytime &bull;{' '}
            <a href="/privacy" className="text-cyan-400 hover:underline">
              Privacy Notice
            </a>
          </span>
        </div>
        <form onSubmit={handleSubscribe} className="space-y-2">
          <div className="flex flex-col sm:flex-row gap-2">
            <input
              type="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder="you@example.com"
              className="flex-1 px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-xs sm:text-sm text-white placeholder-slate-500"
            />
            <input
              type="number"
              min={1}
              value={maxBudget}
              onChange={(e) => setMaxBudget(e.target.value)}
              placeholder="Max budget (₹)"
              className="w-full sm:w-36 px-3 py-2 rounded-lg bg-slate-950 border border-slate-700 text-xs sm:text-sm text-white placeholder-slate-500"
            />
            <button
              type="submit"
              disabled={submitting || !consentAccepted}
              className="px-4 py-2 rounded-lg bg-cyan-500 hover:bg-cyan-400 disabled:bg-slate-800 disabled:text-slate-500 text-slate-950 text-xs font-bold shrink-0"
            >
              {submitting ? 'Sending...' : 'Subscribe'}
            </button>
          </div>
          <label className="flex items-start gap-2 text-[11px] text-slate-300 cursor-pointer">
            <input
              type="checkbox"
              required
              checked={consentAccepted}
              onChange={(e) => setConsentAccepted(e.target.checked)}
              className="mt-0.5 rounded border-slate-600 bg-slate-950 text-cyan-500"
            />
            <span>I consent to receive price-drop alert emails and can unsubscribe in 1 click</span>
          </label>
        </form>
        {feedback && (
          <div
            className={`text-xs flex items-center gap-1.5 ${
              feedback.ok ? 'text-emerald-300' : 'text-rose-300'
            }`}
          >
            {feedback.ok && <CheckCircle2 className="w-3.5 h-3.5 shrink-0" />}
            <span>{feedback.text}</span>
          </div>
        )}
      </div>
    </section>
  );
};
