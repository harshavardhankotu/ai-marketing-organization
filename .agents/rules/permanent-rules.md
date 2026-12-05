# Permanent Operational Rules (Irreducible Governance)

> Mechanically enforced invariants (D1 migration freeze `0050`, quota ceilings, zero live secrets, zero `amazon.*` scraping, zero fixture URLs, owner price/claims/rupee-estimate lints, affiliate tag masking, and PreToolUse guards) are enforced by CI (`npm run lint:repo-invariants` & `npm run board:verify`).

## Governance & Judgment Rules
1. **Owner Approval Gates:** Never activate production offers, B2B checkout prices, public claims, or outbound messages (`human_approved = 0, dispatched = 0`) without explicit human owner attestation.
2. **Owner Facts Only:** Read `PUBLIC_SITE_NAME`, `PUBLIC_AUTHOR_NAME`, `PUBLIC_CONTACT_EMAIL`, and `PUBLIC_SITE_URL` from environment configuration; never invent owner facts.
3. **Evidence & Execution Limits:** Grade `PASS` only on raw machine evidence. Enforce `curl -m 30` (or `curl.exe -m 30`) and `vitest run --test-timeout=30000`.
4. **Learning Memory Before Paid/External Calls:** Check `learning_records` and cooldowns before external API or LLM calls.
5. **On-Demand Compliance:** Load [amazon-associates-compliance](../skills/amazon-associates-compliance/SKILL.md) only when modifying Amazon Associates India workflows.
