# Single-Source Quota, Readiness & Dual-Checkout Reconciliation Spec

**Repository Baseline:** `harshavardhankotu/ai-marketing-organization` @ `main` commit `13bafcff315a486b78d6435ec94de26b91c6d434`  
**Schema Constraint:** **Zero D1 migrations beyond `0050_stage_d_deal_reconciliation_and_schedule.sql`** (88 verified tables in `prod-db`).  
**Secret Hygiene:** All secret values, tokens, and personal UPI VPAs are omitted; only environment variable names and code locations are referenced.

---

## 1. Complete `file:line` Drift Inventory (Verified at `13bafcff`)

> **Line-offset note:** Commit `13bafcff` (PR #118 + PR #119) shifted `packages/backend/src/routes/api.ts` by +10 to +12 lines relative to the earlier `7b87e09` audit (`3768/3980` -> `3778/3990`, and `16342/16579` -> `16354/16589`). Both references are shown below for traceability.

### A. Governance & Migration Baseline Conflicts

| File | Exact Line(s) (`13bafcff`) | Observed Content / Behavior | Conflict / Defect |
|---|---|---|---|
| `RESTRICTIONS.md` | `:15` | `FEATURES_FROZEN = true` until owner logs >=1 customer conversation | Conflicts with post-freeze PRs unless formally updated via owner sign-off in `docs/DECISIONS.md` |
| `RESTRICTIONS.md` | `:18`, `:69` | `"Do not add D1 migrations after 0040"` | Stale baseline: `prod-db` is already at migration `0050` |
| `RESTRICTIONS.md` | `:45` | `"Tavily is limited to 2 searches per day; do not use Firecrawl. Gemini content generation is capped at 5 calls per day."` | Direct contradiction with `unified-quota-service.ts` (`48/day` & `1200/day` Gemini; `750/mo` & `800/mo` Tavily) and `quota-manager.ts` (`1500/day` Gemini) |
| `RESTRICTIONS.md` | `:46` | `"Stop any provider at 70% of its allowed allowance."` | Not enforced uniformly across `provider_quota_state` vs `provider_quota_ledger` |
| `STATE.md` | `:5` | `"Tavily: 2 searches per day. Firecrawl: 500 credits. Stop each provider at 70% of its allowance."` | Contradicts `RESTRICTIONS.md:45` (`do not use Firecrawl`) and runtime Tavily cap (`750/mo` / `800/mo`) |
| `STATE.md` | `:7` | `"Razorpay: manual mode now."` | Out of sync with live `RazorpayStandardAdapter` checkout endpoints in `api.ts` |
| `STATE.md` | `:13`, `:16`, `:22` | `FEATURES_FROZEN = true`; baseline `6ba3656e` (PR #53); `Last Applied D1 Migration: 0050_...sql` | Baseline SHA is stale vs `13bafcff`; migration `0050` conflicts with `RESTRICTIONS.md:18,69` (`0040`) |
| `docs/DECISIONS.md` | `:12–18` | Draft proposal (`PENDING_OWNER_SIGNATURE`) to freeze D1 baseline at `0050` | Awaiting owner signature; does not yet unify Gemini/Tavily numeric caps |

### B. Quota Engine Conflicts (4 Competing Gemini Caps & 3 Competing Tavily Caps)

| File | Exact Line(s) (`13bafcff`) | Observed Value / Logic | Conflict / Defect |
|---|---|---|---|
| `packages/backend/src/quota/unified-quota-service.ts` | `:11`, `:14` | Docblock claims Tavily `800 credits/mo`, Gemini `applicationSafetyLimit = 1,200 requests/day` | Contradicts `AUTONOMOUS_PROVIDER_SPECS` in the same file (`:75`, `:77`) |
| `packages/backend/src/quota/unified-quota-service.ts` | `:75` | `gemini_flash: { windowType: 'PT_DAY', capLimit: 48, safetyReserve: 5 }` | `provider_quota_ledger` caps `gemini_flash` at **48/day** (effective 43 before reserve) |
| `packages/backend/src/quota/unified-quota-service.ts` | `:77` | `tavily_search: { windowType: 'UTC_MONTH', capLimit: 750, safetyReserve: 50 }` | Monthly cap **750/mo** (no daily 2/day guard matching `RESTRICTIONS.md:45` / `STATE.md:5`) |
| `packages/backend/src/quota/unified-quota-service.ts` | `:228–229` | `GEMINI_APPLICATION_LIMIT \|\| '1200'`; `TAVILY_APPLICATION_LIMIT \|\| '800'` | Seeds `provider_quota_state` at **1,200/day** (Gemini) and **800/mo** (Tavily), diverging from `:75` (`48`) and `:77` (`750`) |
| `packages/backend/src/quota/unified-quota-service.ts` | `:641–673` | Mirrors `GEMINI` executions into `provider_quota_ledger` (`gemini_flash`, cap `48`) while `provider_quota_state` uses `1200`; Tavily fallback `row.application_limit \|\| 800` | Two tables track the same provider with different caps (`48` vs `1200`, `750` vs `800`) |
| `packages/backend/src/ai/quota-manager.ts` | `:169–172` | Hardcodes `storageEngine = 'LOCAL_SQLITE'` and `runtimeEnvironment = 'LOCAL_SQLITE (PRODUCTION)'` | Misreports storage engine in production where Cloudflare D1 is authoritative |
| `packages/backend/src/ai/quota-manager.ts` | `:177`, `:190` | `geminiMaxDailyRequests: 1500`; `quotaWarning: geminiRequestsToday > 1200` | Third & fourth conflicting Gemini caps (`1500` / `1200`) vs `48` (`unified-quota-service.ts:75`) and `5` (`RESTRICTIONS.md:45`) |

### C. System Readiness Conflicts (`system-readiness.ts`)

| File | Exact Line(s) (`13bafcff`) | Observed Value / Logic | Conflict / Defect |
|---|---|---|---|
| `packages/backend/src/control-plane/system-readiness.ts` | `:76–96` | Check 3 (`campaign_ids_persistent`): queries SQLite `campaigns`, falls back to SQLite `cuelinks_campaigns` (`CUELINKS_API_V3`) | PR #119 resolved the `0` vs `43` mismatch, but duplicates query logic across 3 places (`:76–88`, `:347–356`, `:430–453`) |
| `packages/backend/src/control-plane/system-readiness.ts` | `:124–136` | Line `:126`: `const directUpiConfigured = Boolean((process.env.OWNER_UPI_VPA \|\| '<REDACTED_PERSONAL_UPI_VPA_FALLBACK>').trim());` | **P0 Privacy & Fail-Closed Bug:** Hardcoded personal VPA fallback in source code (public repo risk!) AND forces `payment_verification_configured` to `true` even when all payment env vars are unset |
| `packages/backend/src/control-plane/system-readiness.ts` | `:347–356` | Re-queries SQLite `campaigns` and `cuelinks_campaigns` to set `metrics.activeCampaignsCount` | Duplicate query of Check 3; uses `status = 'ACTIVE'` while Check 3 uses `status IN ('ACTIVE', 'DRAFT')` |
| `packages/backend/src/control-plane/system-readiness.ts` | `:427–457` | `evaluateReadinessAsync` re-queries D1 `campaigns` & `cuelinks_campaigns` and patches `report.operatingState = 'READY_FOR_REAL_EXPERIMENT'` when previously `NOT_READY` | Bypassing the state ladder (`:365–383`) means if real leads/customers/revenue existed in D1 while SQLite had 0 campaigns, `operatingState` gets stuck at `READY_FOR_REAL_EXPERIMENT` instead of recomputing the true state |
| `packages/backend/src/control-plane/system-readiness.ts` | `:481` | `upiClaimProcessingVerified: Boolean((process.env.MERCHANT_UPI_ID \|\| process.env.UPI_MERCHANT_VPA \|\| process.env.OWNER_UPI_VPA \|\| '').trim())` | Inconsistent env-var precedence vs `:126` (and properly omits hardcoded fallback, unlike `:126`) |

### D. Dual SiteFix Razorpay Checkout & Verification Routes (`api.ts`)

| Route Pair | `13bafcff` Lines (Prior `7b87e09`) | Handler / Implementation | Conflict / Risk |
|---|---|---|---|
| **Path A (Standard Checkout)** | `api.ts:3778` (`3768`) | `POST /payments/razorpay/create-order` -> `RazorpayStandardAdapter.getInstance().createOrder(...)` | Active path called by `site-audit-page.ts:708` and `FixPackPreviewCard.tsx`. Uses authoritative SKU price lookup (`:3797`). |
| **Path A (Standard Verify)** | `api.ts:3990` (`3980`) | `POST /payments/razorpay/verify` -> checks **local SQLite only** at `:4005` (`getDb().prepare('SELECT 1 FROM payment_orders WHERE order_id = ?')`) to detect legacy orders, else calls `RazorpayStandardAdapter.verifyPaymentAndFulfill(...)` | Cold-boot Render container has empty local SQLite; legacy check at `:4005` misses D1 orders. Also records `capture` + `delivery` stages (`:4042–4063`), not `payment_captured` / `deliverable_ready` directly. |
| **Path B (Legacy Site-Audit Checkout)** | `api.ts:16210–16355` (`16342` at `:auditId/checkout`) | `handleSiteAuditCheckout` mounted at `/tools/site-audit/checkout`, `/tools/site-audit/:auditId/checkout` (`:16354`) & `/api/v1/...` (`:16355`) | Duplicates Razorpay order creation, inserts into `payment_orders` separately, emits `rzp_test_placeholder` fallback (`:16330`, `:16345`), and duplicates `/v1/payment_links` call (`:16279`). |
| **Path B (Legacy Site-Audit Verify)** | `api.ts:16360–16590` (`16579` at `:auditId/verify-payment`) | `handleSiteAuditVerifyPayment` mounted at `/tools/site-audit/:auditId/verify-payment` (`:16589`) & `/api/v1/...` (`:16590`) | Duplicates HMAC verification, D1 `payment_orders` update, and signed download token generation independently of `RazorpayStandardAdapter.verifyPaymentAndFulfill`. Drift between Path A and Path B risks mismatched fulfillment/receipts. |

---

## 2. Minimal Patch Plan (Zero D1 Migrations Beyond `0050`)

All 4 reconciliation patches reuse existing tables (`provider_quota_state`, `provider_quota_ledger`, `payment_orders`, `cuelinks_campaigns`, `campaigns`, `durable_events`) with **zero schema changes**.

### Patch 1 — Single-Source Provider Quota Config (`unified-quota-service.ts` + `quota-manager.ts`)

1. **Create one exported resolver in `packages/backend/src/quota/unified-quota-service.ts`** (right below `AUTONOMOUS_PROVIDER_SPECS` at `:80`):
   ```ts
   export const CANONICAL_QUOTA_STOP_RATIO = 0.7; // Matches RESTRICTIONS.md:46 & STATE.md:5

   export function resolveCanonicalProviderCaps(): {
     geminiDailyCap: number;
     geminiSafetyReserve: number;
     tavilyDailyCap: number;
     tavilyMonthlyCap: number;
     tavilySafetyReserve: number;
   } {
     const geminiDailyCap = Math.max(
       1,
       Number.parseInt(process.env.GEMINI_DAILY_CAP || process.env.GEMINI_APPLICATION_LIMIT || '48', 10) || 48
     );
     const tavilyDailyCap = Math.max(
       1,
       Number.parseInt(process.env.TAVILY_DAILY_CAP || '2', 10) || 2
     );
     const tavilyMonthlyCap = Math.max(
       tavilyDailyCap,
       Number.parseInt(process.env.TAVILY_APPLICATION_LIMIT || '60', 10) || 60
     );
     return {
       geminiDailyCap,
       geminiSafetyReserve: Math.max(1, Math.floor(geminiDailyCap * (1 - CANONICAL_QUOTA_STOP_RATIO))),
       tavilyDailyCap,
       tavilyMonthlyCap,
       tavilySafetyReserve: Math.max(1, Math.floor(tavilyMonthlyCap * (1 - CANONICAL_QUOTA_STOP_RATIO)))
     };
   }
   ```
   - **Why `48` default (env-overridable to `5` via `GEMINI_DAILY_CAP=5`):** Keeps existing autonomous tests green while giving the owner a single env var (`GEMINI_DAILY_CAP=5`, `TAVILY_DAILY_CAP=2`) that simultaneously governs `provider_quota_state`, `provider_quota_ledger`, and `QuotaManager`.
2. **Update `unified-quota-service.ts:228–229` & `:643–673`:** Replace `'1200'` and `'800'` literals with `resolveCanonicalProviderCaps().geminiDailyCap` and `resolveCanonicalProviderCaps().tavilyMonthlyCap`, and enforce the daily Tavily cap (`tavilyDailyCap`) inside `reserve()` using the existing UTC day window key (`UTC_DAY`) in `provider_quota_ledger` (zero schema change).
3. **Update `packages/backend/src/ai/quota-manager.ts:169–191`:**
   - Import `resolveCanonicalProviderCaps` from `../quota/unified-quota-service.js` and `D1RevenueRepository` from `../db/d1-revenue-repository.js`.
   - Replace `geminiMaxDailyRequests: 1500` (`:177`) with `caps.geminiDailyCap`.
   - Replace `quotaWarning: geminiRequestsToday > 1200` (`:190`) with `geminiRequestsToday >= Math.floor(caps.geminiDailyCap * 0.7)`.
   - Replace hardcoded `storageEngine = 'LOCAL_SQLITE'` (`:169–172`) with dynamic `D1RevenueRepository.getInstance().isRemoteD1Configured() && isProduction() ? 'CLOUDFLARE_D1' : 'LOCAL_SQLITE'`.

### Patch 2 — Single-Source Readiness & VPA Hygiene (`system-readiness.ts`)

1. **Remove hardcoded personal UPI VPA fallback at `system-readiness.ts:126` (P0 Privacy Fix):**
   ```ts
   // Replace line 126 with canonical env-var lookup matching line 481 (ZERO hardcoded VPA fallback)
   const configuredUpiVpa = (
     process.env.MERCHANT_UPI_ID ||
     process.env.UPI_MERCHANT_VPA ||
     process.env.OWNER_UPI_VPA ||
     ''
   ).trim();
   const directUpiConfigured = Boolean(configuredUpiVpa);
   ```
   - Note: Because this literal existed in Git history on a public repository, flag to the owner to rotate/review repository visibility per `RESTRICTIONS.md:9–10`.
2. **Extract pure helper `resolveOperatingState(...)` + single campaign-count resolver:**
   - Reuse the exact same `registeredCampaignsCount` computed in Check 3 (`:76–88`) for `metrics.activeCampaignsCount` (`:347–356`) so Check 3 and `metrics.activeCampaignsCount` can never diverge.
   - In `evaluateReadinessAsync` (`:427–457`), after patching `campaign_ids_persistent` from D1, call the shared `resolveOperatingState(allReqPassed, metrics, runningExperimentsCount)` helper instead of hardcoding `READY_FOR_REAL_EXPERIMENT` (`:450–451`), ensuring higher states (`FIRST_REAL_LEAD`, `FIRST_VERIFIED_REVENUE`, etc.) are preserved accurately.

### Patch 3 — Unify Dual SiteFix Razorpay Checkout & Verify Routes (`api.ts`)

Unify both route pairs onto **`RazorpayStandardAdapter.getInstance()` as the single authoritative engine** while keeping legacy URLs working as thin backward-compatible shims (zero breaking changes to callers or existing unit tests):

1. **In `POST /payments/razorpay/verify` (`api.ts:4002–4021`):**
   - When `isProduction() && !process.env.VITEST`, check D1 `payment_orders` via `D1RevenueRepository.getInstance().queryOne(...)` instead of local SQLite `getDb().prepare(...)` (`:4005`) to classify legacy vs standard orders.
2. **In `handleSiteAuditCheckout` (`api.ts:16210–16355`):**
   - Delegate order creation to `RazorpayStandardAdapter.getInstance().createOrder({ sku, domainOrUrl, buyerEmail: customerEmail, auditId, source })` instead of duplicating `payment_orders` inserts and `'rzp_test_placeholder'` responses (`:16330`, `:16345`).
   - Keep the optional UPI hosted payment link generation (`:16264–16293`) and legacy response envelope (`{ success, orderId, amount, keyId, order: {...} }`) mapped directly from the canonical adapter result.
3. **In `handleSiteAuditVerifyPayment` (`api.ts:16360–16590`):**
   - Delegate signature verification, D1 `payment_orders` capture update, and HMAC download token generation to `RazorpayStandardAdapter.getInstance().verifyPaymentAndFulfill(...)` (passing expected `auditId` for cross-audit mismatch protection, keeping the exact `400/404/200` contract).
   - Emit canonical SiteFix funnel events once inside the shared verification service (`capture` + `delivery`), eliminating duplicate/divergent telemetry between Path A and Path B.

### Patch 4 — Governance Docs Synchronization (Owner Sign-Off Required)

Do **not** self-approve `RESTRICTIONS.md` or `docs/DECISIONS.md` (`RESTRICTIONS.md:33`, `docs/DECISIONS.md:5`). Present this exact 4-line update checklist for owner approval in `docs/DECISIONS.md`:
1. Reconcile D1 migration freeze reference in `RESTRICTIONS.md:18,69` from `0040` -> `0050` (already drafted in `docs/DECISIONS.md:12–18`).
2. Set explicit owner-approved daily caps in one table (`GEMINI_DAILY_CAP` = `5` or `48`; `TAVILY_DAILY_CAP` = `2`; Firecrawl = `DISABLED` per `RESTRICTIONS.md:45`), then update `STATE.md:5` and `RESTRICTIONS.md:45` to match identically.
3. Update `STATE.md:16` baseline commit SHA and `STATE.md:7` Razorpay mode once live keys are attested.

---

## 3. Acceptance & Regression Verification Checklist

- [ ] **Zero new migrations:** `ls packages/backend/src/db/d1-migrations/` ends at `0050_stage_d_deal_reconciliation_and_schedule.sql`.
- [ ] **Single quota truth test:** With `GEMINI_DAILY_CAP=5` and `TAVILY_DAILY_CAP=2`, `UnifiedQuotaService.getStatus()`, `provider_quota_ledger`, and `QuotaManager.getStatus().geminiMaxDailyRequests` all report `5` (Gemini) and `2/day` (Tavily), stopping at 70%.
- [ ] **Zero hardcoded VPA test:** With `OWNER_UPI_VPA`, `MERCHANT_UPI_ID`, `UPI_MERCHANT_VPA`, `RAZORPAY_KEY_SECRET`, and `STRIPE_SECRET_KEY` unset in production mode (`NODE_ENV=production`), `SystemReadinessEngine.evaluateReadiness()` fails Check 6 (`payment_verification_configured = false`).
- [ ] **Single Razorpay fulfillment test:** An order created via `POST /api/v1/tools/site-audit/:auditId/checkout` verifies identically via BOTH `POST /api/v1/tools/site-audit/:auditId/verify-payment` and `POST /api/v1/payments/razorpay/verify`, updating D1 `payment_orders` once and issuing a valid signed Fix-Pack download token.
- [ ] **Preview funnel test:** Completing a SiteFix scan fires `POST /api/v1/referrals/beacon` with `stage: 'preview_displayed'` once per `auditId` and increments `totals.preview_displayed` in `getSiteFixFunnelAttributionSummaryAsync()`.
