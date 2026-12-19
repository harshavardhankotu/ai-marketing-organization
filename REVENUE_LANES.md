# REVENUE LANES AUDIT & EXECUTION MAP

> Generated from direct codebase inspection and live production state.
> Single-owner, India-first commercial engine.
> Currency: INR (₹). Free tier API limits enforced. No unbacked estimates.
> Version: 5.2 (5 Nov 2026 IST — First Genuine Customer, Revenue Activation & Autonomous Operations)
> Financial Truth: ₹0.00 bank-confirmed cash (0 bank statement credits), ₹0.00 paid advertising spend.

---

## Executive Summary

| Lane | Name | Status | Measured Revenue | Operational Reality | Owner Action |
| :--- | :--- | :--- | :--- | :--- | :--- |
| **Lane C** | Own Direct B2B Lead Conversion System | **INFRASTRUCTURE_VERIFIED_AWAITING_FIRST_CONVERSION** | ₹0.00 bank-confirmed cash (0 completed payments) | Public Homepage (`/`) and Service Offer (`/offer`) live with 24/7 WhatsApp triage deliverables, sample preview demo, DPDP form, 10 genuinely researched independent Hyderabad dental practices, owner review queue (`/owner/today`), and proposal checkout (`/proposals/:id/checkout`) with Method A Razorpay dynamic links & Method B UPI QR. Durable Cloudflare D1 suppression list, strict fail-closed opt-out guards, 10-15 digit phone validation enforced, all leads default to `PENDING_OWNER_REVIEW` (never auto-QUALIFIED). | Review 10 pending outreach drafts in `/owner/today` and click to dispatch |
| **Lane F** | Cuelinks India Affiliate Network | **INFRASTRUCTURE_VERIFIED_AWAITING_FIRST_CONVERSION** | ₹0.00 bank-confirmed cash (0 completed sales) | Publisher 281897 & Channel 331585 approved. Cuelinks V3 dynamic conversion and strict campaign verification active. Student flight discount guide live (`/guides/student-flight-discounts-india`). Public deals catalog live (`/deals`). Public revenue dashboard live (`/revenue`). Variant-level merchant stock proof enforced across all deals with fail-closed stock guards. | Distribute guide link to authorized student/alumni groups |
| **Lane B** | Razorpay Hosted Payment Page | **ACTIVE_READY** | ₹0.00 cash (0 client transactions) | Canonical hosted page `https://razorpay.me/@venkatasaiharshavardhankotu` live and verified. Dedicated test-order and test-verify paths operational with strict key separation. | Share hosted link with prospective consulting clients |
| **Lane H** | Multi-Agent Coordinated Operations | **ACTIVE_COORDINATED** | Indirect | Coordinated orchestrator routes LLM tasks through `AgentRuntime` → unified `FreeMultiLlmRouter` (`GROQ_FREE` `openai/gpt-oss-120b` → `OPENROUTER_FREE` `:free` → `GEMINI_FREE` skipped on `402`/invalid-key → `OPENAI_OPTIONAL` disabled unless `OPENAI_ALLOW_LIVE=true` → `DETERMINISTIC`). Tracks exact `executionModeCounts` (`LLM`, `CACHED`, `DETERMINISTIC_FALLBACK`, `DETERMINISTIC_NATIVE`) and logs telemetry to D1 `durable_events` (`LLM_GATEWAY_EXECUTION`). No xAI/Grok adapter. | Review pending publication approvals in dashboard |
| **Lane D** | Manual UPI Claim & Owner Confirm | **ACTIVE_CHECKOUT_READY** | ₹0.00 cash | Direct UPI QR and UTR claim endpoint `/api/v1/payments/manual-upi/claim` integrated in `/proposals/:id/checkout`; strict ₹0.00 cash invariant enforced until bank statement proof. | Verify submitted UTR against bank account |
| **Lane A** | Amazon Search-Link Guides | **CONFIG_PENDING** | ₹0.00 cash | Static generator built; awaiting 6 owner statutory variables and 3 qualifying sales. | Configure 6 owner transparency variables in Render |
| **Lane E** | Tenant Funnels & Lead Ingestion | **DORMANT** | ₹0.00 cash | 0 external business tenants onboarded. | Onboard first SMB client |
| **Lane G** | Owned Telegram Broadcast | **CONFIGURED_OR_DISABLED** | ₹0.00 cash | Atomic D1 outbox state machine active (`TelegramBotAdapter`); publishing is never inferred from a connected bot token and requires explicit owner approval (`TELEGRAM_ENABLED=true` + channel config). | Confirm explicit approval before any channel broadcast |

---

## Detailed Lane Specifications

### Lane F: Cuelinks India Affiliate Network (Primary Commercial Lane)
- **Entry Points:**
  - Guide: `https://ai-marketing-organization.onrender.com/guides/student-flight-discounts-india`
  - Deals Catalog: `https://ai-marketing-organization.onrender.com/deals`
  - Public Funnel: `https://ai-marketing-organization.onrender.com/revenue`
  - Partner Tracking Redirects:
    - Akasa Air: `https://clnk.in/DKX3`
    - Air India: `https://clnk.in/DKX4`
    - Air India Express: `https://clnk.in/DKRM`
    - Cleartrip: `https://clnk.in/DKRN`
- **Payment / Click Flow:** External visitor lands on guide or deals catalog -> clicks through tracked affiliate link -> completes booking/purchase on merchant site -> Cuelinks tracks referral via sub-ID -> merchant validates sale -> Cuelinks credits publisher account -> payment settled via NEFT in INR.
- **Revenue Proof Mechanism:** Cuelinks V3 API sync (`/pub_api/v3/reports`, `/pub_api/v3/transactions`) ingested into D1 database; cash confirmed only upon matching bank statement credit.
- **Status:** **INFRASTRUCTURE_VERIFIED_AWAITING_FIRST_CONVERSION** (₹0.00 bank-confirmed cash)
- **Blockers Cleared:**
  1. Publisher Account `281897` approved.
  2. Channel `331585` (`ai-marketing-organization.onrender.com`) verified and approved.
  3. All 6 required API scopes (`read:campaigns`, `read:offers`, `write:links`, `read:transactions`, `read:reports`, `read:channels`) verified active.
  4. Student flight guide published and verified serving 4 monetized partner links with ASCI compliant disclosures.
- **Current Metrics:**
  - External Visitors: 0 (empirically separated from internal test runs)
  - Real Outbound Clicks: 0
  - Diagnostic Test Clicks: 2 (strictly quarantined)
  - Provider Attributed Clicks: 0 (Cuelinks report)
  - Reported Transactions: 0
  - Pending Commission: ₹0.00
  - Confirmed Commission: ₹0.00
  - Bank Cash: ₹0.00
- **Owner Action Needed:** Share student travel guide link in compliant, authorized student and alumni communities.
- **Compliance:** ASCI Affiliate Disclosure guidelines prominently displayed at top and bottom of guide.

---

### Lane B: Razorpay Hosted Page & Platform Offers
- **Entry Point:** Canonical hosted payment page: `https://razorpay.me/@venkatasaiharshavardhankotu` (defined in `OwnerAuthService.PLATFORM_RAZORPAY_PAYMENT_PAGE_URL`).
- **Payment / Click Flow:** Prospective business visits hosted payment page -> selects setup or retainer amount -> completes payment via UPI, Credit/Debit card, or Netbanking -> Razorpay captures payment.
- **Revenue Proof Mechanism:** Razorpay webhook verification (`payment.captured`, `order.paid`) with HMAC-SHA256 signature, or owner manual reconciliation with bank statement. Recorded in `revenue_records` as verified platform revenue.
- **Status:** **ACTIVE_READY**
- **Blocker:** Zero client transactions completed.
- **Owner Action Needed:** Provide payment page link to prospective clients inquiring about marketing automation.
- **Compliance:** Razorpay merchant terms of service, GST invoice compliance on delivery.

---

### Lane C: Own Offer with Razorpay API Payment Link
- **Status:** **INFRASTRUCTURE_VERIFIED_AWAITING_FIRST_CONVERSION** (₹0.00 bank-confirmed cash)
- **Entry Point:** `RazorpayAdapter.createPaymentLink()` via `/api/v1/commercial/proposals/accept` and `/api/v1/payments/create-order` in `packages/backend/src/integrations/razorpay.ts`.
- **Payment / Click Flow:** Client accepts proposal -> system generates specific Razorpay payment link (e.g., `https://rzp.io/i/...`) with exact server-side authorized price -> client opens link and pays -> Razorpay webhooks fire to `/api/v1/webhooks/razorpay`.
- **Revenue Proof Mechanism:** Webhook verifies `X-Razorpay-Signature` against secret, verifies exact amount in paise against database record, marks payment request `PAID`, and logs immutable record in `revenue_records`.
- **Status:** **ACTIVE_READY**
- **Blocker:** Zero client proposals accepted.
- **Owner Action Needed:** Present commercial proposal to qualified prospect.
- **Compliance:** Server-side price authority enforced; client-side tampering rejected.

---

### Lane H: Multi-Agent Coordinated Operations & Unified Model Gateway
- **Entry Point:** `CoordinatedAgentOrchestrator.executeCoordinatedCampaign()` in `packages/backend/src/agents/coordinated-orchestrator.ts` and `POST /api/v1/owner/workflows/sitefix-cycle`.
- **Execution Flow:** Coordinated tasks execute across 4 divisions (Research & Intelligence → Content Studio → Marketing & Growth → Analytics & Learning). All runtime LLM calls route through ONE shared gateway: `FreeMultiLlmRouter`.
- **Model Gateway Priority:** `GROQ_FREE` (`openai/gpt-oss-120b`, `reasoning_effort: "low"`, `include_reasoning: false`, `max_completion_tokens: 1024`, `50/day` cap) → `OPENROUTER_FREE` (`:free` suffix models only) → `GEMINI_FREE` (automatically skipped when key format is invalid or `402`/billing circuit is open) → `OPENAI_OPTIONAL` (disabled unless `OPENAI_API_KEY` + `OPENAI_ALLOW_LIVE=true`) → `DETERMINISTIC`. No xAI/Grok adapter is configured or called.
- **Truthful Telemetry:** Every execution persists sanitized telemetry (`provider`, `model`, `requestId`, `executionMode`, `fallbackReason`, `latencyMs`) to D1 `durable_events` (`LLM_GATEWAY_EXECUTION`). Deterministic fallback output is strictly labeled `DETERMINISTIC_FALLBACK` (never `LLM`) with `0` fabricated tokens.
- **Status:** **ACTIVE_COORDINATED**
- **Owner Action Needed:** Review and approve pending assets (`WAITING_APPROVAL`) via `POST /api/v1/owner/content/:id/approve` or `/reject`.

---

### Lane D: Manual UPI Claim & Owner Confirm Routes
- **Entry Point:**
  - Buyer Submission: `POST /api/v1/payments/manual-upi/claim`
  - Owner Confirmation: `POST /api/v1/payments/manual-upi/confirm`
  - Claims Review: `GET /api/v1/payments/manual-upi/claims`
- **Payment / Click Flow:** Buyer scans owner UPI QR / sends payment to platform VPA -> buyer enters 12-digit bank UTR reference number and claimed amount at `/payments/manual-upi/claim` -> status becomes `PAYMENT_CLAIMED` -> owner verifies UTR against bank statement -> owner calls `/payments/manual-upi/confirm` -> status becomes `CONFIRMED`.
- **Revenue Proof Mechanism:** Explicit owner confirmation tied to bank statement reference, logged as `MANUAL_VERIFIED` in `revenue_records`.
- **Status:** **CONFIG_PENDING**
- **Blocker:** `PLATFORM_UPI_VPA` not configured in environment; zero claims submitted.
- **Owner Action Needed:** Set `PLATFORM_UPI_VPA` in environment and verify incoming UTRs upon payment.

---

### Lane A: Amazon Search-Link Guides
- **Entry Point:** Static site deployment (`https://ai-marketing-platform-core.web.app/guides/...`) generated by `packages/backend/src/commission/automatic-offer-lane.ts` linking to Amazon.in search queries (`https://www.amazon.in/s?k=...&tag=...`).
- **Payment / Click Flow:** Visitor reads buyer guide -> clicks out to Amazon.in search query with masked partner tag -> visitor completes qualifying purchase on Amazon.in within 24-hour cookie window.
- **Revenue Proof Mechanism:** Official Amazon Associates India monthly earnings report ingested via CSV/reconciliation into `commission_records`.
- **Status:** **CONFIG_PENDING**
- **Blocker:** Six owner transparency variables missing from Render environment: `ASSOCIATES_APPLICATION_DATE`, `ASSOCIATES_LISTED_SITE_URL`, `ASSOCIATES_AGREEMENT_READ`, `PUBLIC_SITE_NAME`, `PUBLIC_AUTHOR_NAME`, `PUBLIC_CONTACT_EMAIL`.
- **Owner Action Needed:** Set the 6 statutory environment variables in the Render dashboard.

---

### Lane E: Tenant Funnels, Booking & Lead Ingestion
- **Entry Point:** Local business landing pages (`/f/:tenantSlug`), booking endpoints (`/f/:tenantSlug/book`), and inbound webhook/lead endpoints.
- **Status:** **DORMANT**
- **Blocker:** 0 real commercial tenants exist in production database.
- **Owner Action Needed:** Onboard first local service business client.

---

### Lane G: Owned Telegram Channel Broadcast
- **Entry Point:** `TelegramBotAdapter` in `packages/backend/src/integrations/telegram-adapter.ts` using atomic D1 outbox state transitions (`automation-registry-engine.ts`).
- **Status:** **CONFIGURED_OR_DISABLED** (runtime state derived from env + D1 delivery rows; never inferred as published from a bot token alone)
- **Guardrails:** `SiteFix` workflow approvals emit copy-ready distribution bundles with `autoPostPerformed: false`; Telegram broadcast only runs when explicitly permitted and `TELEGRAM_ENABLED=true`.
- **Owner Action Needed:** Confirm `TELEGRAM_ENABLED=true`, `TELEGRAM_BOT_TOKEN`, and `TELEGRAM_CHANNEL_ID` only if channel broadcasting is intentionally enabled.

---

### Quarantined Legacy Paths (`LEGACY_NON_RUNTIME`)
- `packages/backend/src/workflows/closed-loop-cycle.ts` — retained for legacy/test compatibility only.
- `packages/backend/src/scheduler/daily-research-scheduler.ts` — retained for legacy/test compatibility only.
- `packages/backend/src/analytics/event-tracker.ts` (`EventTracker.ingest()`) — retained for legacy/test compatibility only.
- Active runtime scheduling & attribution use `automation-registry-engine.ts`, `sitefix-funnel-attribution.ts`, and canonical D1 `analytics_events` / `traffic_sessions` / `durable_events`.
- `verifyFixPackRecheck()` is publicly wired and HMAC-token-gated at `POST /api/v1/tools/site-audit/recheck` and `POST /tools/site-audit/recheck` (`WIRED_PUBLIC_TOKEN_GATED`).
