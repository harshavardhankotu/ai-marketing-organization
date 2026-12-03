# Architecture & Governance Decisions — Draft for Owner Signature

**Status:** `PENDING_OWNER_SIGNATURE`  
**Owner:** Harshavardhan Venkata Sai Kotu  
**Authoring Mode:** Draft only — NEVER self-approved by agent. Requires explicit owner review and signature before lifting any freeze gate.

---

## 1. D1 Migration Baseline Reconciliation (`0040` vs `0050`)

### Observed Discrepancy
- `RESTRICTIONS.md` (§2, §7) references a migration freeze at **`0040`** from the initial stabilization pass.
- `STATE.md` (§2) and the repository's `packages/backend/src/db/d1-migrations/` directory record the actual deployed production baseline at **`0050_stage_d_deal_reconciliation_and_schedule.sql`** (88 verified tables in `prod-db`).

### Proposed Resolution (`PENDING_OWNER_SIGNATURE`)
- **Keep the Cloudflare D1 migration baseline strictly frozen at `0050`** (zero new `.sql` migration files or tables).
- All stabilization, outbox, watchlist, and audit telemetry continues to reuse existing `durable_events` (with deterministic PK IDs and `json_extract` / covering-index queries) and `referral_click_events` / `public_deals` without altering production schema.
- Update `RESTRICTIONS.md` reference from `0040` to `0050` **only upon owner signature below**.

---

## 2. Audience-to-Revenue Expansion Proposal (Owner-Controlled)

Aligned with `docs/STANDING_ORDERS.md` (`₹0.00` paid-acquisition budget, zero unapproved outreach, upfront `#Ad`/`#Sponsored` disclosures, and verified bank-cash truth):

1. **Storefront Capture**
   - Public deal pages (`/deals`, `/deals/:slug`), head-to-head comparisons (`/vs/:comparisonSlug`), and buyer guides (`/best/:intentSlug`) with consistent `Price Drop Deals` branding and product-title-matched independent YouTube reviews.
   - Public email watchlist double opt-in (`PENDING_CONFIRMATION` -> HMAC-signed confirmation) and HMAC-signed one-click unsubscribe, rate-limited per IP and per email.
2. **Cloudflare Edge Ingress**
   - Bounded Cloudflare Worker cron execution respecting per-cycle (`50,000` rows) and daily (`500,000` rows) D1 read budgets, with atomic `json_set` delta merging on remote D1 sync.
3. **Attention Ledger**
   - Privacy-safe placement-level click attribution (`placement_id`, `utm_source`, `deal_id`, `click_id` / Cuelinks `subid`) in `referral_click_events` — storing zero hashed personal contact data.
   - Accurate traffic classification separating verified human / Telegram in-app browser redirects from bots, diagnostic probes, and test fixtures.
4. **Feature-Flagged Telegram Suggested Posts / Direct Sponsorships**
   - Gated behind explicit environment feature flags (`TELEGRAM_ENABLED=true`, channel readiness checks) with zero automated cold outreach.
   - Mandatory upfront `#Ad` / `#Sponsored` / `#Affiliate` disclosures on every post and comparison table.
   - Strict `₹0.00` paid ad spend cap remains enforced; any direct sponsorship or commercial commitment requires explicit human owner approval.

---

## 3. Owner Sign-Off

- **Decision:** `[ ] APPROVED` / `[ ] CHANGES REQUESTED` / `[ ] REJECTED`
- **Owner Signature:** ___________________________
- **Date (IST):** ___________________________
