# sitefix-check

Zero-install, **100% local** CLI for **SiteFix Launch Gate** — deterministic pre-deployment website QA for multi-page static build directories (`dist/`, `build/`, `out/`, `public/`) and live URLs: accidental `noindex`, `robots.txt` blocks, `sitemap.xml` hygiene, metadata, Open Graph cards, canonicals, and Schema.org JSON-LD.

All diagnostic scans run **locally** in your terminal or CI runner using `@ai-marketing/sitefix-core` with zero remote cold-start latency.

## Pre-Deploy Build Directory Scanner (Recommended for CI)

Scan a built static directory completely offline before deploying to production:

```bash
# Scan a static build directory offline (defaults to --fail-on critical -> exits 1 on criticals)
npx sitefix-check --dir ./dist --base-url https://your-site.com

# Report-only mode (always exit 0, even when critical defects are found)
npx sitefix-check --dir ./dist --base-url https://your-site.com --fail-on none

# Suppress intentional exclusions inline or via sitefix.config.json
npx sitefix-check --dir ./dist --base-url https://your-site.com \
  --ignore-route "/tools/*" --ignore-route "/404.html" \
  --ignore-rule DIR_ROBOTS_MISSING \
  --format markdown --summary-file "$GITHUB_STEP_SUMMARY"
```

### `sitefix.config.json` (Auto-Discovered)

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

## GitHub Actions Pre-Deploy Gate Snippet

Run SiteFix Launch Gate right after `npm run build` and before your deployment job.
When enabling opt-in `auto-pr: 'true'`, grant `contents: write` and `pull-requests: write` permissions:

```yaml
name: Pre-Deploy Website QA
on: [push, pull_request]

permissions:
  contents: read

jobs:
  sitefix-launch-gate:
    runs-on: ubuntu-latest
    # Uncomment when auto-pr is set to 'true':
    # permissions:
    #   contents: write
    #   pull-requests: write
    steps:
      - uses: actions/checkout@v4
      - uses: actions/setup-node@v4
        with:
          node-version: 22
      - run: npm ci && npm run build
      - name: SiteFix Launch Gate (Offline Build Scan)
        uses: harshavardhankotu/ai-marketing-organization@main
        with:
          build-dir: ./dist
          base-url: https://your-site.com
          fail-on: critical # critical (default in build-dir mode) | warning | none
          # config: ./sitefix.config.json # optional; auto-discovered from repo root or build-dir
          # auto-pr: 'true' # opt-in: runs on branch pushes & workflow_dispatch only (never commits to main)
          # fix-critical-indexing: 'false' # set 'true' only to allow auto-clearing accidental noindex / Disallow: /
          # source-dir: ./public # durable source target when auto-pr is enabled
          # rebuild-cmd: 'npm run build' # required when source-dir != build-dir to confirm VERIFIED_IN_BUILD
```

### Auto-PR Guardrails & Permissions
- **Event rules:** Pre-deploy scanning runs on all events (`push`, `pull_request`, `workflow_dispatch`, tags). When `auto-pr: 'true'` is set, branch creation & PR updates run **only** on branch pushes (`push` to `refs/heads/*`) and `workflow_dispatch` — never on `pull_request`, `pull_request_target`, or tag refs.
- **Required permissions:** Grant `contents: write` and `pull-requests: write` on the job when `auto-pr: 'true'`.
- **`--rebuild-cmd` requirement:** When `source-dir` differs from `build-dir`, pass `rebuild-cmd` (e.g. `npm run build`) so SiteFix rebuilds `build-dir` before re-scanning to report `VERIFIED_IN_BUILD`; otherwise status is reported honestly as `APPLIED_TO_SOURCE_REBUILD_REQUIRED`.
- **`GITHUB_TOKEN` workflow chaining:** PRs created or updated with the default `${{ github.token }}` do not automatically trigger new `on: pull_request` CI workflow runs by GitHub Actions design. If you want remediation PRs to auto-run downstream CI checks immediately, pass a fine-grained PAT or GitHub App token via `github-token` (or close/reopen the PR manually).

## Deterministic Auto-Fix Mode (`fix`)

Preview (`--dry-run`, default) or apply (`--write`) deterministic repairs to durable repository files and immediately re-verify:

```bash
# Preview unified diffs without touching files (default --dry-run)
npx sitefix-check fix --dir ./dist --source-dir ./public --base-url https://your-site.com

# Apply deterministic repairs and rebuild dist/ to verify VERIFIED_IN_BUILD
npx sitefix-check fix --dir ./dist --source-dir ./public --rebuild-cmd "npm run build" --base-url https://your-site.com --write

# Explicitly allow clearing accidental noindex / Disallow: / blocks
npx sitefix-check fix --dir ./public --base-url https://your-site.com --write --fix-critical-indexing
```

## Live URL & Single-File Usage

```bash
# Run a local deterministic pre-deployment scan against a live URL (zero remote scan calls)
npx sitefix-check https://your-site.com --confirm-authorized

# Fail CI builds when any CRITICAL defect (e.g., missing <title>, noindex, broken JSON-LD) is found
npx sitefix-check https://your-site.com --confirm-authorized --fail-on-critical

# Machine-readable JSON output with Fix-Pack preview & checkout URL
npx sitefix-check https://your-site.com --confirm-authorized --json

# Download your paid ₹499 Fix-Pack (SKU: SITEFIX_AI_PACK_V1) after verified payment
npx sitefix-check --unlock <orderToken> --out ./sitefix-pack
```

## Required Authorization (Live URL Mode)

- `--confirm-authorized`: Required flag confirming you own or are explicitly authorized to audit the target live URL (or set `SITEFIX_CONFIRM_AUTHORIZED=true`). Omitting this flag fails closed with exit code `2` before any network request is made. (Not required for offline `--dir` build directory scans.)

## Options

- `--dir <path>`: Scan a local static build output directory (`dist/`, `build/`, `out/`, `public/`) offline across all HTML routes (bounded by `--max-pages`).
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
- [Full SiteFix Launch Gate Audit & ₹499 Fix-Pack](https://ai-marketing-organization.onrender.com/tools/site-audit)
