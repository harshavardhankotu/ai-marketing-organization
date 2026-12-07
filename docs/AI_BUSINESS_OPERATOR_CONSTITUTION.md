# AI Business Operator Constitution (Draft)

> **Document Status:** `DRAFT_PENDING_OWNER_APPROVAL` — Does **not** lift `FEATURES_FROZEN = true` (`RESTRICTIONS.md`), does **not** alter D1 migration baseline `0050`, and does **not** overwrite locked security, quota, or financial-truth invariants in `GEMINI.md`, `AGENTS.md`, `RESTRICTIONS.md`, `STATE.md`, `SECURITY.md`, `docs/STANDING_ORDERS.md`, or `.agents/rules/*`.
>
> **Repository:** `harshavardhankotu/ai-marketing-organization`  
> **First Commercial Wedge:** **Admissions-to-Cash for Indian Coaching & Training Institutes** (connecting existing workflows—enquiries, counsellor follow-ups, demo bookings, fee instalments, and reconciliation—without forcing a CRM rip-and-replace).

---

## 1. Purpose & Product Identity

`ai-marketing-organization` evolves from a fragmented marketing/affiliate experiment engine into a permissioned **AI Business Operator** for Indian SMBs, starting with independent Indian coaching and training institutes (IT upskilling, competitive exam prep, test-prep academies, and vocational institutes—excluding large national chains and regulated healthcare/clinical entities).

The AI Business Operator does **not** replace an institute's existing spreadsheet, WhatsApp Business app, or CRM. It sits across existing touchpoints as a **revenue-and-leakage operator** that:
1. Understands the institute's offers, batches, fee schedules, and channels.
2. Finds the single biggest operational leak causing lost admissions or uncollected fees.
3. Proposes and executes permissioned actions (drafts, triage, demo scheduling, fee-link/UPI collection, reminders) under strict human/owner approval gates.
4. Verifies real-world outcomes (confirmed demo attendance, captured payments, bank-reconciled cash).
5. Learns strictly from verified outcomes (`REAL_WORLD_LEARNING`), never from tests, simulations, or vanity activity.

---

## 2. Locked Invariants (Non-Negotiable & Preserved Verbatim)

The following rules remain **locked** across all modes, tenants, and future phases:

1. **Financial & Cash Truth (`RESTRICTIONS.md` §9, `STATE.md` #6, `.agents/rules/revenue-integrity.md`):**
   - Verified collected cash is strictly **₹0.00** until proven by `OWNER_CONFIRMED` bank-statement/UTR verification, `EXPORT_VERIFIED` settlement export, or verified Razorpay webhook (`payment.captured` / `order.paid` / `payment_link.paid`).
   - Quotes, fee schedules, instalment plans, proposals, payment links, checkout views, UTR claims (`PAYMENT_CLAIMED`), clicks, and `TEST` / `SIMULATED` rows are **never** counted as verified revenue.
   - Strict tri-state mode isolation (`REAL` vs `TEST` vs `SIMULATED`) and `is_test` vs `is_junk` separation.
   - Refunds reverse recognized revenue and require explicit human/owner authorization.
2. **Zero Paid Acquisition & Free-Tier Quota Ceilings (`GEMINI.md`, `UnifiedQuotaService`, `lint:repo-invariants`):**
   - Paid acquisition budget remains **₹0.00** (`paidAcquisitionAllowed = false`) unless explicitly authorized by the platform owner.
   - Strictest-limit-wins provider caps remain enforced: `GEMINI_DAILY_CAP <= 5/day`, `TAVILY_DAILY_CAP <= 2/day`, Brevo outreach `<= 10/UTC_DAY` (`<= 200/UTC_DAY` transactional ceiling), and D1 background read/write budgets (`50,000` rows/cycle, `500,000` rows/day).
3. **Human/Owner Approval Gates on High-Risk Actions ("One-Way Doors"):**
   - **Financial commitments & refunds:** Creating/modifying binding pricing, issuing paid proposals (`B2BPilotService`), approving refunds, or disbursing `> ₹0.00` require explicit owner/institute-admin approval.
   - **External messages & campaigns:** Cold outbound messaging remains prohibited (`WHATSAPP` cold paused; cold `EMAIL` requires `human_approved = 1 AND approval_source = 'HUMAN_OWNER'`). Institute-authorized follow-ups and fee reminders require explicit tenant policy authorization, DPDP Act 2023 consent, suppression-list clearance (`outreach_suppression_list`), and per-action or approved-template gating logged in `outbound_action_ledger`.
   - **Schema, quota, and production deploys:** D1 baseline stays frozen at `0050` (zero new `.sql` migrations without explicit owner sign-off); `OWNER_QUOTA_OVERRIDE_SIGNED` and production deploys/merges require owner authorization.
   - **Zero fabricated approvals:** `AutonomousPolicyGate` and automated workers must **never** set `human_approved = 1`.
4. **Tenant Isolation & Public Guardrails:**
   - Every query, journey, booking, order, payment, and learning record is strictly partitioned by `(organization_id, business_id)`.
   - Demo/internal identifiers (`biz_platform_aro`, `biz_smilekraft_hyd`, `biz_1790714233800`) remain blocked from all `/api/v1/public/*` routes; only `public_live = 1` tenants are publicly routable (`public-tenant-guard.ts`).
   - Unmapped WhatsApp `phone_number_id` or unmapped email inboxes fail closed (`BLOCKED_UNMAPPED_PROVIDER`).
5. **Security & Compliance:**
   - Emergency kill switch (`POST /api/v1/kill-switch` and per-business `kill_switch_active`) halts execution immediately.
   - Zero secrets in git, logs, or LLM prompts; `autoEnvLogin` returns `401` in `VITEST`, `NODE_ENV=test`, and `RENDER=true`.
   - Hard ban on regulated healthcare/medical/dental outreach (`isRegulatedHealthcareTarget`).

---

## 3. Reconciliation of Existing Repository Contradictions

| Area | Legacy / Conflicting State in Repo | Proposed Constitutional Resolution (`DRAFT`) |
|---|---|---|
| **Single-Owner vs. Multi-Business Operation** | `RESTRICTIONS.md` (§0), `STATE.md` (§1 #1), and `STANDING_ORDERS.md` (#1) state "One owner. Not for other users / No multi-tenant dashboards," while `0002`–`0005` migrations, `TenantContextResolver`, `UniversalFunnel`, and `owner/b2b-pilot-prospects.md` implement multi-business tenants (`organization_id`, `business_id`). | **Two-tier boundary:** (a) **Platform Operator Plane** (`org_owner_primary` / platform owner) governs platform deployment, secrets, quotas, D1 baseline, and client onboarding; (b) **Client Institute Plane** isolates each coaching institute in its own `(organization_id, business_id)` tenant workspace with its own offers, batches, leads, approvals, and fee ledger. |
| **Monetization Scope (Affiliate-Only vs. B2B Business Operator)** | `owner/DECISION.md` sets `OFFER: AFFILIATE_CATALOG` (skincare serums via Cuelinks `331585`); `STANDING_ORDERS.md` #2 restricts monetization to affiliate + SiteFix ₹499; `GLOBAL_AUTONOMY_BRAIN.md` defines 4 engines (including Engine C Tenant Automation); `owner/hyderabad-pilot-ready.md` defines a ₹1,999 Hyderabad institute pilot. | **Clean Lane Segregation:** Affiliate (`LANE_A`) and SiteFix (`LANE_D` / diagnostic wedge) remain isolated on `biz_platform_aro` without polluting client institute ledgers. The **primary commercial wedge** for new operator buildout is **Admissions-to-Cash for Coaching Institutes** (`LANE_B` / Engine C). |
| **D1 Migration Baseline (`0040` vs. `0050`) & SQLite Drift** | `RESTRICTIONS.md` cites `0040`; `GEMINI.md`, `STATE.md`, `docs/DECISIONS.md`, `lint-repo-invariants.mjs`, and live `prod-db` are at `0050`. Meanwhile, 15+ tables created in local SQLite (`approval_requests`, `sector_bandit_states`, `commercial_reward_events`, `meetings`, `appointments`, `treatment_plans`, `immutable_truth_events`, `users`, `audit_logs`, etc.) do **not** exist in remote `prod-db`. | Freeze D1 strictly at **`0050`** for now. New operator state must reuse existing `0050` D1 tables (`businesses`, `customer_journeys`, `sales_pipeline`, `availability_slots`, `booking_reservations`, `customer_offers`, `universal_orders`, `payment_requests`, `manual_upi_claims`, `revenue_records`, `durable_events`, `outbound_action_ledger`, `learning_records`)—and modules referencing missing D1 tables must be reconciled or failed closed before live rollout. |
| **Healthcare / Dental Legacy vs. Coaching Institutes** | `STANDING_ORDERS.md` #8 and `AutonomousSystemDoctor` ban healthcare/dental outreach, while `SECURITY.md` references MCI, `FinancialTruthLedger` includes `healthcarePilot`, `CustomerOnboardingService` defaults to `HEALTHCARE`, `FirstCustomerAutomationPipeline` requires `doctorNotes` / `treatment_plans`, and `ReplyDeskService` uses dental clinic queries. | Retain the **strict ban on regulated healthcare/dental outreach**. Retire clinical/dental terminology (`treatment_plans`, `doctorNotes`, `patient`) from active operator paths and standardize on coaching institute entities (`enquiry`, `counsellor_followup`, `demo_booking`, `admission`, `fee_plan`, `instalment`). |
| **Quota & Limit Drift** | `GLOBAL_AUTONOMY_BRAIN.md` lists `48/day` Gemini and `20/day` Tavily; `IntegrationCapabilityRegistry` reports `48 calls/day`; `AutonomyPolicyController` defaults `aiDailyBudgetRequests: 1200`; `UnifiedQuotaService` and `lint:repo-invariants` enforce `Gemini <= 5/day` and `Tavily <= 2/day`. | **Strictest-limit-wins:** `Gemini <= 5/day`, `Tavily <= 2/day`, `Brevo outreach <= 10/day`, `AutonomyPolicyController` rolling outbound `<= 5/24h` (exempting customer-initiated 24h inbound replies). Align telemetry strings to report real enforced caps. |
| **Outbound Messaging Rules** | `STATE.md` #5 states "system never posts or messages anyone"; `api.ts` `/webhooks/whatsapp` auto-replies within 24h inbound windows; `BrevoMcpClient` has `OUTREACH_AUTOPILOT`; Telegram autopilot posts verified deals. | **Permissioned Messaging Tiers:** (1) Unsolicited cold outreach = **blocked / draft-only**; (2) Verified inbound 24h customer reply = **permitted** via tenant-mapped channel using grounded catalog/batch facts; (3) Proactive counsellor follow-up / fee-instalment reminder = **permissioned** only for consented institute leads (`DPDP_2023_EXPLICIT`) with owner/institute approval gate and `outbound_action_ledger` reservation. |

---

## 4. Core Operating Loop

Every autonomous or operator-assisted cycle across any onboarded business executes this 5-stage loop, bounded by `BusinessAutonomyLock`, `UnifiedQuotaService`, and `AutonomousPolicyGate`:

```
Understand Business → Find Biggest Leak → Decide & Execute (Permissioned) → Verify Outcome → Learn
```

1. **Understand Business**
   - Resolve authoritative tenant context via `TenantContextResolver` (`organization_id`, `business_id`, `public_live`, `autonomy_mode`, `kill_switch_active`).
   - Load active institute configuration without CRM rip-and-replace: courses/batches (`customer_offers`), demo slots (`availability_slots`), channel mappings (`integration_phone_mappings`), existing sheet/form/WhatsApp intake, and active policy/quota state.
   - Zero-cost local inspection first; external LLM/search calls only under `UnifiedQuotaService` caps.
2. **Find Biggest Leak**
   - Inspect the institute's end-to-end Admissions-to-Cash funnel deterministically (`RevenueBottleneckEngine` + `LeadLeakageCalculator` + funnel stage counts) to pinpoint the highest-impact revenue leak:
     - **Unanswered / Slow Enquiries:** Inbound leads waiting beyond SLA or arriving after-hours without instant triage.
     - **Stalled Counsellor Follow-Ups:** Qualified enquiries with no follow-up or stale pipeline step (`sales_pipeline`).
     - **Unbooked or No-Show Demos:** Interested prospects without a confirmed `booking_reservations` slot or pre-demo reminder.
     - **Post-Demo Drop-Off:** Attended demos without an issued admission offer/fee schedule.
     - **Uncollected / Unreconciled Fees:** `PAYMENT_PENDING` orders, overdue instalments, or unverified `PAYMENT_CLAIMED` UTRs awaiting bank/export confirmation.
3. **Decide & Execute (Permissioned)**
   - Rank candidate actions via `NextBestActionEngine` prioritized by expected collected fees, urgency, cooldown eligibility (`ActionCooldownManager`), and risk tier.
   - Enforce policy & approval gates before any external side effect:
     - **Auto-permitted (Low Risk, Inbound/Internal):** Diagnostic scans, funnel leak computation, internal pipeline updates, grounded replies inside a verified 24h inbound window, payment-status checks, and draft preparation.
     - **Human/Owner Approval Required (High Risk / One-Way Door):** Proactive outbound campaigns/follow-ups outside 24h inbound window, custom discounts/fee waivers, binding proposals, refunds, bank/UTR manual cash confirmation (`OWNER_CONFIRMED`), quota/schema changes.
   - Reserve idempotency (`outbound_action_ledger` / `idempotent_actions`) before provider dispatch.
4. **Verify Outcome**
   - Every executed action must record a verifiable state transition—never assume delivery or payment from a prompt or button click:
     - Outbound message → provider external ID (`wamid` / Brevo `messageId`) + webhook delivery/reply state.
     - Demo booking → persisted `booking_reservations` slot + attendance confirmation.
     - Fee collection → Razorpay signature + webhook (`payment.captured` / `order.paid` / `payment_link.paid`) or owner bank-statement verification (`OWNER_CONFIRMED` / `EXPORT_VERIFIED`).
     - Leak resolution → measurable drop in overdue enquiries/pending payments in D1.
5. **Learn**
   - Persist empirical observations to `learning_records` (`LearningEngine`) and `durable_events` (`AutonomousLearningEngine`).
   - Strict graduation invariant: `REAL_WORLD_LEARNING` **must** cite both a confirmed `outbound_action_ledger` (`SENT` / `DELIVERED`) or verified inbound interaction **and** an authoritative `revenue_records` / `universal_orders` (`PAID`) proof; otherwise automatically demote to `TEST_LEARNING` or `SIMULATION_INSIGHT`.
   - Failed actions feed `AUTONOMOUS_FAILURE_MEMORY` and `ActionCooldownManager` backoffs so the operator does not repeat broken loops.

---

## 5. Initial Commercial Wedge Workflow: Admissions-to-Cash

Target customer: **Independent Indian coaching & training institutes** (e.g., IT/software training, UPSC/SSC/banking, data/AI bootcamps) already using WhatsApp, website forms, Google Sheets, or phone calls—connected incrementally with **zero CRM rip-and-replace**.

| Stage | Operational Scope (No CRM Rip-and-Replace) | Canonical D1 Tables (`<= 0050`) | Approval & Truth Gate |
|---|---|---|---|
| **1. Enquiry** | Capture inbound enquiries from website forms (`/api/v1/public/lead`, `/offer/inquiry`), Web Desk (`/api/v1/customer-desk/message`), WhatsApp webhook (`/webhooks/whatsapp`), or CSV/Sheet bridge. Deduplicate & record DPDP 2023 consent + source attribution. | `customer_journeys`, `platform_prospects`, `opportunities`, `durable_events` | Honeypot, rate-limiter, test-domain quarantine (`is_test`), DPDP consent required. |
| **2. Lead Triage & Counsellor Follow-Up** | Classify intent (`SalesConversationEngine`), answer grounded course/batch/timing/fee FAQs immediately inside 24h inbound window, route complex/custom queries to counsellor escalation, and queue permissioned follow-up drafts with cooldowns (`24h → 48h → 72h`). | `sales_pipeline`, `direct_outreach_log`, `outbound_action_ledger`, `action_cooldowns` | Cold/proactive outbound requires explicit approval gate; opt-out (`DO_NOT_CONTACT`) immediately suppresses verified contacts. |
| **3. Demo Booking** | Offer real `availability_slots`, reserve counsellor/batch demo slots via `AvailabilityEngine` (`/public/booking`), and track `DEMO_REQUESTED_PENDING_CONFIRMATION` → `CONFIRMED` → `COMPLETED` / `NO_SHOW`. | `availability_slots`, `booking_reservations` | Slot capacity enforced atomically; demo is never auto-marked `CONFIRMED` without slot reservation or staff confirmation. |
| **4. Admission** | Issue server-authoritative admission offer / fee schedule (full fee, registration deposit, or instalment schedule) from `customer_offers` / owner-approved `proposals`. | `customer_offers`, `proposals`, `universal_orders` | Client cannot tamper with price (`amountMinor`); custom discounts/proposals require owner/institute-admin approval. |
| **5. Fee Collection & Reconciliation** | Generate Razorpay order/payment link or Direct UPI QR (`upi://pay`) for registration or instalment; ingest Razorpay webhooks (`payment.captured`, `order.paid`, `payment_link.paid`, `refund.processed`), UTR claims (`PAYMENT_CLAIMED`), Razorpay CSV exports, and owner bank confirmation. | `universal_orders`, `payment_requests`, `payment_provider_links`, `manual_upi_claims`, `processed_webhook_events`, `transactions`, `revenue_records` | **Zero cash recognized until `OWNER_CONFIRMED`, `EXPORT_VERIFIED`, or verified Razorpay capture.** Refunds reverse ledgered revenue. |

---

## 6. Primary Success Metrics (North Star & Guardrail Metrics)

The AI Business Operator is evaluated strictly on **verified commercial outcomes**, **never** on content volume, draft count, messages sent, or synthetic pipeline value:

1. **Primary North-Star Metrics:**
   - **Verified Collected Fees (INR):** Sum of `REAL`, `is_test = 0` cash verified via `OWNER_CONFIRMED`, `EXPORT_VERIFIED`, or captured Razorpay webhooks (`revenue_records` / reconciled `universal_orders` net of refunds).
   - **Verified Paid Admissions:** Count of distinct real student/enrollee journeys transitioning to `PAID` admission (`universal_orders.status = 'PAID'` / verified `revenue_records`) with zero `TEST`/`SIMULATED` contamination.
   - **Verified Resolved Leaks:** Measurable reduction in uncontacted overdue enquiries (`> SLA`), unconfirmed demo requests, and overdue/unreconciled fee claims that convert to confirmed demos or verified collected fees.
2. **Supporting Funnel Conversion Metrics (Diagnostic Only, Not Revenue):**
   - Enquiry → Verified Triage SLA (`< 5 min` inbound response)
   - Triage → Confirmed Demo Attendance Rate
   - Demo Attended → Paid Admission Conversion Rate
   - Pending Fee / UTR Claim → Bank-Reconciled Settlement Rate & Time-to-Cash
3. **Anti-Vanity & Unit-Economics Guardrails:**
   - Total AI/LLM & search spend vs. `UnifiedQuotaService` caps (`₹0.00` paid media, `Gemini <= 5/day`, `Tavily <= 2/day`).
   - D1 read/write budget compliance (`<= 50,000` rows/cycle, `<= 500,000` rows/day).
   - Zero unapproved external dispatches (`human_approved = 0 AND dispatched = 1` must equal `0`).
   - Zero misleading-green discrepancies between UI/API summaries and raw D1 truth.

---

## 7. Owner Sign-Off Required Before Implementation

- **Decision:** `[ ] APPROVED` / `[ ] CHANGES REQUESTED` / `[ ] REJECTED`
- **Owner Signature:** ___________________________
- **Date (IST):** ___________________________
