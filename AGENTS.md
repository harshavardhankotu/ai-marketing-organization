# AI Marketing Organization — Root Agent Rules

> Authority: [RESTRICTIONS.md](RESTRICTIONS.md) (rules), [STATE.md](STATE.md) (state), [GLOBAL_AUTONOMY_BRAIN.md](GLOBAL_AUTONOMY_BRAIN.md) (architecture).

## Irreducible Invariants
- **Financial & Data Truth:** Bank cash received is strictly ₹0.00 until bank credit verification; paid-acquisition budget is ₹0.00. Never fabricate metrics, prices, stock, clicks, or testimonials.
- **Raw Evidence Only:** Report `PASS` only with verbatim command/test/HTTP output; never infer success.
- **Human-Approved Outbound:** Direct contact requires explicit owner review (`human_approved = 1 AND dispatched = 0`); never set `dispatched = 1` without provider/owner confirmation.
- **High-Risk Integrations:** WhatsApp, Brevo, Google Indexing, GBP, Cuelinks, and Razorpay may be edited only if tests pass, free-tier hard caps and fail-closed guards remain intact, and zero spam or paid overages can occur.
- **Secret Hygiene:** Never print, log, or commit secrets, tokens, credentials, or private tracking tags.

## Executable Guardrails (CI-Enforced)
Run before finishing: `npm run lint:repo-invariants`, `npm run lint:owner-prices`, `npm run lint:owner-claims`, `npm run lint:rupee-estimates`, `npm run lint:mask-affiliate-tag`, `npm run check:no-scratch-writes`, `npm run board:verify`, `npm run typecheck`, `npm run build`.

## On-Demand Skills & References
- Skills (`.agents/skills/`): `revenue-ops`, `money-path-check`, `amazon-associates-compliance`, `verify-evidence`, `deploy-and-verify`.
- Rules & Directory: [permanent-rules.md](.agents/rules/permanent-rules.md), [revenue-integrity.md](.agents/rules/revenue-integrity.md), [canonical-agents.md](.agents/references/canonical-agents.md).
