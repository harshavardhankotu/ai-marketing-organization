# SiteFix Guard (`sitefix-guard`)

Zero-dependency, **100% offline-capable** CLI & GitHub Action for deterministic pre-deploy website QA and automated remediation PRs — catching accidental `noindex`, `robots.txt` blocks, broken `sitemap.xml`, missing canonicals, Open Graph cards, and invalid Schema.org JSON-LD **before you deploy**.

> Also installed as binary alias `sitefix-check`.

## 5-Second `npx` Quickstart

```bash
# 1. Scan a static build directory offline (exits 1 on CRITICAL defects)
npx sitefix-guard --dir ./dist --base-url https://your-site.com

# 2. Preview deterministic auto-fixes as unified diffs (safe dry-run, touches zero files)
npx sitefix-guard fix --dir ./dist --base-url https://your-site.com --dry-run

# 3. Apply deterministic fixes to durable source files & rebuild to verify
npx sitefix-guard fix --dir ./dist --source-dir ./public --rebuild-cmd "npm run build" --base-url https://your-site.com --write
```

## Online Diagnostic & ₹499 Copy-Paste Fix-Pack

Prefer a browser check or need copy-paste HTML, JSON-LD, `robots.txt`, and `sitemap.xml` fixes after a CLI scan finds defects? Open the free online diagnostic & ₹499 Fix-Pack generator directly:

- [Online SiteFix Diagnostic & ₹499 Fix-Pack (`SITEFIX_AI_PACK_V1`)](https://ai-marketing-organization.onrender.com/tools/site-audit?r=cli) — Run a live URL check and optionally unlock copy-paste fixes + verification recheck via Razorpay or UPI, then download via `npx sitefix-guard --unlock <orderToken> --out ./sitefix-pack`.

## Copy-Paste GitHub Action (Pre-Deploy Gate + Opt-In Auto-Fix PRs)

```yaml
jobs:
  sitefix-guard:
    runs-on: ubuntu-latest
    permissions:
      contents: write
      pull-requests: write
    steps:
      - uses: actions/checkout@v4
      - run: npm ci && npm run build
      - uses: harshavardhankotu/sitefix-guard@v1
        with:
          build-dir: ./dist
          base-url: https://your-site.com
          auto-pr: 'true' # opt-in: opens a clean PR on branch pushes & workflow_dispatch (never pushes to main)
```

> Using separate source & build directories (e.g., `public/` -> `dist/`)? Add `source-dir: ./public` and `rebuild-cmd: 'npm run build'` so SiteFix writes to source and verifies `VERIFIED_IN_BUILD` after rebuild. Set `fix-critical-indexing: 'true'` only when you want auto-fix to clear accidental `noindex` / `Disallow: /` blocks.

## Live Proof

See SiteFix Guard running end-to-end on a real repository:
- Demo repository: https://github.com/harshavardhankotu/sitefix-guard-demo
- Automated remediation PR #1 (`10 findings -> 0 findings`): https://github.com/harshavardhankotu/sitefix-guard-demo/pull/1

## Honest Scope Note

SiteFix Guard performs **deterministic pre-deploy technical launch hygiene** — validating HTML metadata, `<link rel="canonical">`, `noindex` directives, Open Graph / social tags, Schema.org JSON-LD syntax, `robots.txt`, and `sitemap.xml` directly against your built files or authorized target URL. It does **not** fabricate SEO rankings, guarantee search engine indexing or traffic, or generate speculative marketing copy.

---

## `sitefix.config.json` (Auto-Discovered)

Place `sitefix.config.json` inside your build directory or repository root (or pass `--config <path>`):

```json
{
  "baseUrl": "https://your-site.com",
  "failOn": "critical",
  "maxPages": 100,
  "ignoreRoutes": [
    "/internal/*",
    "/404.html"
  ],
  "ignoreRules": [],
  "ignoreRuleRoutes": {
    "/tools/site-audit/*": [
      "DIR_META_NOINDEX"
    ]
  }
}
```

Use `ignoreRuleRoutes` when a single rule (such as intentional `DIR_META_NOINDEX`) should be suppressed on a route without hiding other unexpected defects (such as malformed JSON-LD) on that same route.

Suppressed findings are never silently hidden — every text, Markdown, and JSON report explicitly prints `Suppressed: N`.

### Auto-PR Guardrails & Permissions
- **Event rules:** Pre-deploy scanning runs on all events (`push`, `pull_request`, `workflow_dispatch`, tags). When `auto-pr: 'true'` is set, branch creation & PR updates run **only** on branch pushes (`push` to `refs/heads/*`) and `workflow_dispatch` — never on `pull_request`, `pull_request_target`, or tag refs.
- **Required permissions:** Grant `contents: write` and `pull-requests: write` on the job when `auto-pr: 'true'`.
- **`--rebuild-cmd` requirement:** When `source-dir` differs from `build-dir`, pass `rebuild-cmd` (e.g. `npm run build`) so SiteFix rebuilds `build-dir` before re-scanning to report `VERIFIED_IN_BUILD`; otherwise status is reported honestly as `APPLIED_TO_SOURCE_REBUILD_REQUIRED`.
- **`GITHUB_TOKEN` workflow chaining:** PRs created or updated with the default `${{ github.token }}` do not automatically trigger new `on: pull_request` CI workflow runs by GitHub Actions design. If you want remediation PRs to auto-run downstream CI checks immediately, pass a fine-grained PAT or GitHub App token via `github-token` (or close/reopen the PR manually).

## Additional CLI Modes (Live URL & Fix-Pack Unlock)

```bash
# Report-only mode (always exit 0, even when critical defects are found)
npx sitefix-guard --dir ./dist --base-url https://your-site.com --fail-on none

# Suppress intentional exclusions & append Markdown summary to GitHub Step Summary
npx sitefix-guard --dir ./dist --base-url https://your-site.com \
  --ignore-route "/tools/*" --ignore-route "/404.html" \
  --ignore-rule DIR_ROBOTS_MISSING \
  --format markdown --summary-file "$GITHUB_STEP_SUMMARY"

# Run a local deterministic pre-deployment scan against a live URL (zero remote scan calls)
npx sitefix-guard https://your-site.com --confirm-authorized

# Fail CI builds when any CRITICAL defect (e.g., missing <title>, noindex, broken JSON-LD) is found
npx sitefix-guard https://your-site.com --confirm-authorized --fail-on-critical

# Machine-readable JSON output with Fix-Pack preview & checkout URL
npx sitefix-guard https://your-site.com --confirm-authorized --json

# Download a paid ₹499 Fix-Pack (SKU: SITEFIX_AI_PACK_V1) after verified payment
npx sitefix-guard --unlock <orderToken> --out ./sitefix-pack
```

## Required Authorization (Live URL Mode)

- `--confirm-authorized`: Required flag confirming you own or are explicitly authorized to audit the target live URL (or set `SITEFIX_CONFIRM_AUTHORIZED=true`). Omitting this flag fails closed with exit code `2` before any network request is made. (Not required for offline `--dir` build directory scans.)

## Options

- `--dir <path>`: Scan a local static build output directory (`dist/`, `build/`, `out/`, `public/`) offline across all HTML routes (bounded by `--max-pages`).
- `--source-dir <path>`: Durable repository source root for `fix` (default: same as `--dir`).
- `--dry-run`: Preview proposed fixes and unified diffs without writing files (default for `fix`).
- `--write`: Apply deterministic repairs to durable target files and run post-fix verification.
- `--fix-critical-indexing`: Allow `fix` to remove accidental `noindex` / `Disallow: /` blocks (default: proposal only).
- `--rebuild-cmd <cmd>`: Optional build command run after `--write` when `--source-dir != --dir`.
- `--base-url <origin>`: Intended production origin (e.g., `https://your-site.com`) used to validate `<link rel="canonical">` and `sitemap.xml` URLs in `--dir` mode.
- `--max-pages <n>`: Maximum number of HTML files to scan in `--dir` mode (default: `100`, max: `500`).
- `--format <fmt>`: Output format: `text` (default), `json`, or `markdown`.
- `--fail-on <level>`: Exit status `1` threshold: `critical` (default in `--dir` mode), `warning`, or `none`.
- `--ignore-route <pattern>`: Exclude matching routes or glob patterns (e.g., `/tools/*`, `/404.html`), repeatable or comma-separated.
- `--ignore-rule <ruleId>`: Suppress a specific finding rule ID (e.g., `DIR_META_NOINDEX`), repeatable or comma-separated.
- `--config <path>`: Explicit path to `sitefix.config.json` (auto-discovered from `--dir` or repository root if omitted).
- `--fail-on-critical`: Shorthand for `--fail-on critical` (CI/CD launch gate).
- `--source <src>`: Attribution source for the Fix-Pack checkout link (`cli`, `action`, `web`, `mcp`; default: `cli`).
- `--html-file <path>`: Audit a single local pre-deploy HTML file against the target canonical URL.
- `--unlock <orderToken>`: Calls the SiteFix backend API **only** to download a paid Fix-Pack after verified payment.
- `--out <dir>`: Write unlocked Fix-Pack HTML snippets, `robots.txt`, `sitemap.xml`, and `checklist.md` to `<dir>`.
- `--api-url <url>`: Override the SiteFix base URL for checkout links and `--unlock` (default: `https://ai-marketing-organization.onrender.com`).
- `--json`: Shorthand for `--format json`.
- `--summary-file <path>`: Append a Markdown pass/fail evidence report (ideal for `$GITHUB_STEP_SUMMARY`).
- `--report-file <path>`: Write the machine-readable JSON report to `<path>`.

## Free Browser Diagnostic Tools for Website Owners

Prefer a fast browser check for non-technical website owners? Use our free single-purpose web tools:

- [WhatsApp Link Preview Checker](https://ai-marketing-organization.onrender.com/tools/whatsapp-link-preview-checker) — Verify Open Graph metadata readiness (`og:title`, `og:description`, `og:image`, HTTPS image URL & dimensions)
- [Open Graph & Social Card Checker](https://ai-marketing-organization.onrender.com/tools/open-graph-checker) — Validate Open Graph & Twitter/X Card social share previews
- [Robots.txt & Sitemap.xml Validator](https://ai-marketing-organization.onrender.com/tools/robots-and-sitemap-validator) — Catch accidental `noindex` / `Disallow: /` blocks and verify `sitemap.xml` reachability
- [JSON-LD Schema Tester](https://ai-marketing-organization.onrender.com/tools/json-ld-tester) — Validate `application/ld+json` syntax and required `Organization`, `WebSite`, and `Product` fields
- [Full SiteFix Launch Gate Audit & ₹499 Fix-Pack](https://ai-marketing-organization.onrender.com/tools/site-audit?r=cli)
