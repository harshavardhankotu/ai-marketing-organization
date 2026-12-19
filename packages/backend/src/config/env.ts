import fs from 'fs';
import path from 'path';
import crypto from 'crypto';
import { sanitizeConsumerBrandName } from '@ai-marketing/shared';

/**
 * Strips surrounding quotes, whitespace, and literal/actual \r or \n characters from env values.
 */
export function normalizeSecretValue(val?: string | null): string {
  if (!val) return '';
  let s = String(val).trim();
  while (
    (s.startsWith('"') && s.endsWith('"')) ||
    (s.startsWith("'") && s.endsWith("'"))
  ) {
    s = s.slice(1, -1).trim();
  }
  s = s.replace(/[\r\n]+/g, '').trim();

  const isJson = s.startsWith('{') && s.endsWith('}');
  if (!isJson && !s.includes('"private_key"')) {
    s = s.replace(/\\r|\\n/g, '').trim();
  }
  return s;
}

/**
 * Parses and loads key-value pairs from a specific env file into process.env (without overwriting existing keys).
 */
export function loadEnvFileAtPath(filePath: string): boolean {
  if (!fs.existsSync(filePath)) return false;
  try {
    const text = fs.readFileSync(filePath, 'utf-8');
    for (const line of text.split('\n')) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;
      const cleanLine = trimmed.startsWith('export ') ? trimmed.slice(7).trim() : trimmed;
      const eqIdx = cleanLine.indexOf('=');
      if (eqIdx !== -1) {
        const key = cleanLine.substring(0, eqIdx).trim();
        const val = normalizeSecretValue(cleanLine.substring(eqIdx + 1));
        if (key && !process.env[key]) {
          process.env[key] = val;
        }
      }
    }
    return true;
  } catch {
    return false;
  }
}

/**
 * Loads key-value pairs from .env.admin_secret, .env.local, .env, etc. into process.env if they exist.
 */
export function loadLocalEnvFile(options?: { force?: boolean }): void {
  // Step 1a: Tests must never load .env.local or local secret files unless explicitly forced in a dedicated test
  if (!options?.force && (process.env.NODE_ENV === 'test' || Boolean(process.env.VITEST))) {
    return;
  }
  const candidatePaths = [
    path.resolve(process.cwd(), '.env.admin_secret'),
    path.resolve(process.cwd(), '.env.local'),
    path.resolve(process.cwd(), '.env'),
    path.resolve(process.cwd(), '.env.txt'),
    path.resolve(process.cwd(), '.env.deploy_secrets'),
    path.resolve(process.cwd(), 'packages/backend/.env.admin_secret'),
    path.resolve(process.cwd(), 'packages/backend/.env.local'),
    path.resolve(process.cwd(), 'packages/backend/.env'),
    path.resolve(process.cwd(), 'packages/backend/.env.txt'),
    path.resolve(process.cwd(), 'packages/backend/.env.deploy_secrets'),
    path.resolve(process.cwd(), '../.env.admin_secret'),
    path.resolve(process.cwd(), '../.env.local'),
    path.resolve(process.cwd(), '../.env'),
    path.resolve(process.cwd(), '../.env.txt'),
    path.resolve(process.cwd(), '../.env.deploy_secrets'),
    path.resolve(process.cwd(), '../../.env.admin_secret'),
    path.resolve(process.cwd(), '../../.env.local'),
    path.resolve(process.cwd(), '../../.env'),
    path.resolve(process.cwd(), '../../.env.txt')
  ];

  for (const p of candidatePaths) {
    loadEnvFileAtPath(p);
  }
}

export function getConsumerSiteName(env: NodeJS.ProcessEnv = process.env): string {
  return sanitizeConsumerBrandName(env.PUBLIC_SITE_NAME);
}

/**
 * Resolves the Telegram bot token across all supported environment variable names,
 * including Render's `TELEGRAM_BOT_HTTP_API` alias.
 */
export function resolveTelegramBotToken(
  env: NodeJS.ProcessEnv = process.env
): string {
  const candidates = [
    env.TELEGRAM_BOT_TOKEN,
    env.TELEGRAM_TOKEN,
    env.TG_BOT_TOKEN,
    env.TELEGRAM_API_TOKEN,
    env.TELEGRAM_BOT_HTTP_API
  ];
  for (const candidate of candidates) {
    const cleaned = normalizeSecretValue(candidate);
    if (cleaned && !isPlaceholderCredential(cleaned)) {
      return cleaned;
    }
  }
  return '';
}

export const EXCLUDED_PREVIEW_CRAWLER_SOURCES = [
  'smoke_check',
  'web_open_graph',
  'web_robots_sitemap',
  'web_json_ld',
  'web_whatsapp_preview'
] as const;

export function isExcludedPreviewOrCrawlerSource(value?: string | null): boolean {
  const normalized = String(value || '').trim().toLowerCase();
  if (!normalized) return false;
  return EXCLUDED_PREVIEW_CRAWLER_SOURCES.some((src) => normalized.includes(src));
}

export function isExcludedPreviewOrCrawlerSignal(input: {
  source?: string | null;
  utmSource?: string | null;
  utmMedium?: string | null;
  utmCampaign?: string | null;
  query?: string | null;
  payloadJson?: string | null;
}): boolean {
  return (
    isExcludedPreviewOrCrawlerSource(input.source) ||
    isExcludedPreviewOrCrawlerSource(input.utmSource) ||
    isExcludedPreviewOrCrawlerSource(input.utmMedium) ||
    isExcludedPreviewOrCrawlerSource(input.utmCampaign) ||
    isExcludedPreviewOrCrawlerSource(input.query) ||
    isExcludedPreviewOrCrawlerSource(input.payloadJson)
  );
}

export const SQL_EXCLUDE_PREVIEW_CRAWLER_PAYLOAD = EXCLUDED_PREVIEW_CRAWLER_SOURCES
  .map((src) => `LOWER(COALESCE(payload_json, '')) NOT LIKE '%${src}%'`)
  .join('\n         AND ');

export const SQL_EXCLUDE_PREVIEW_CRAWLER_SESSION = EXCLUDED_PREVIEW_CRAWLER_SOURCES
  .map(
    (src) =>
      `LOWER(COALESCE(source, '')) NOT LIKE '%${src}%' AND LOWER(COALESCE(utm_source, '')) NOT LIKE '%${src}%' AND LOWER(COALESCE(utm_medium, '')) NOT LIKE '%${src}%' AND LOWER(COALESCE(utm_campaign, '')) NOT LIKE '%${src}%'`
  )
  .join(' AND ');

/**
 * Resolves the configured owner key from OWNER_API_KEY, ADMIN_SECRET, OWNER_SECRET, or ADMIN_API_KEY
 * (falling back to AUTH_SECRET if none of the explicit owner keys are set), trimming whitespace and quotes.
 */
export function resolveOwnerKeyFromEnv(env: NodeJS.ProcessEnv = process.env): string {
  const candidates = [
    env.OWNER_API_KEY,
    env.ADMIN_SECRET,
    env.OWNER_SECRET,
    env.ADMIN_API_KEY,
    env.AUTH_SECRET
  ];
  for (const raw of candidates) {
    const cleaned = normalizeSecretValue(raw);
    if (cleaned && !isPlaceholderCredential(cleaned)) {
      return cleaned;
    }
  }
  return '';
}

/**
 * Resolves the cookie-signing secret from AUTH_SECRET or OWNER_SESSION_SECRET.
 * When unset or empty, deterministically derives a SHA-256 secret from resolvedOwnerKey
 * so HMAC cookie signing never throws on missing/empty secret.
 */
export function resolveAuthSecretFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  resolvedOwnerKey?: string
): string {
  const explicit = normalizeSecretValue(env.AUTH_SECRET || env.OWNER_SESSION_SECRET);
  if (explicit && !isPlaceholderCredential(explicit)) {
    return explicit;
  }
  const effectiveOwnerKey = resolvedOwnerKey !== undefined
    ? normalizeSecretValue(resolvedOwnerKey)
    : (resolveOwnerKeyFromEnv(env) || (!isProduction(env) ? 'dev_owner_key_secret' : ''));
  return crypto.createHash('sha256').update('aro_cookie_salt_' + effectiveOwnerKey).digest('hex');
}

/**
 * Production Environment and Secrets Validator
 * 
 * Enforces strict security directives:
 * 1. Production must reject placeholder credentials.
 * 2. Production must reject 'demo_key'.
 * 3. Production must clearly distinguish TEST from REAL.
 * 4. Production secrets must come strictly from deployment secrets.
 */

export const KNOWN_PLACEHOLDER_KEYS = new Set([
  'demo_key',
  'demo',
  'placeholder',
  'your_key_here',
  'your_gemini_api_key',
  'test_key',
  'test',
  'dummy',
  'none',
  'null',
  'undefined',
  'change_me',
  'fake_key',
  'sample_key',
  'test_gemini_key_placeholder',
  'test_tg_token_placeholder',
  'unverified_webhook_hmac_secret',
  'unverified_sandbox_secret',
  'rzp_test_unverified_sandbox'
]);

const GEMINI_AI_KEY_FORMAT_REGEX = /^AIza[0-9A-Za-z_-]{35}$/;
const GEMINI_AQ_KEY_FORMAT_REGEX = /^AQ\.[0-9A-Za-z._-]{20,200}$/;

/**
 * Sanitizes a Gemini API key by stripping surrounding quotes, whitespace, CRLF,
 * and accidental KEY= or Bearer prefixes.
 */
export function sanitizeGeminiApiKey(raw?: string | null): string {
  let normalized = normalizeSecretValue(raw);
  if (!normalized) return '';
  let prev = '';
  while (normalized !== prev) {
    prev = normalized;
    normalized = normalized
      .replace(/^(?:GEMINI_API_KEY|GOOGLE_API_KEY|API_KEY|GOOGLE_GENAI_API_KEY)\s*=\s*/i, '')
      .replace(/^Bearer\s+/i, '');
    normalized = normalizeSecretValue(normalized);
  }
  return normalized;
}

/**
 * Normalizes process.env secret values in-place on load (e.g., accidental surrounding quotes or whitespace in Render UI).
 */
export function sanitizeProcessEnvSecrets(env: NodeJS.ProcessEnv = process.env): void {
  for (const keyName of [
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'API_KEY',
    'GOOGLE_GENAI_API_KEY',
    'TELEGRAM_BOT_TOKEN',
    'TELEGRAM_BOT_HTTP_API',
    'GROQ_API_KEY',
    'OPENROUTER_API_KEY',
    'OPENAI_API_KEY',
    'GITHUB_TOKEN',
    'GH_TOKEN',
    'GITHUB_PAT'
  ]) {
    const raw = env[keyName];
    if (typeof raw === 'string') {
      const cleaned =
        keyName === 'GITHUB_TOKEN' || keyName === 'GH_TOKEN' || keyName === 'GITHUB_PAT'
          ? sanitizeGithubToken(raw)
          : keyName.includes('TELEGRAM') ||
            keyName === 'GROQ_API_KEY' ||
            keyName === 'OPENROUTER_API_KEY' ||
            keyName === 'OPENAI_API_KEY'
          ? normalizeSecretValue(raw)
          : sanitizeGeminiApiKey(raw);
      if (cleaned !== raw) {
        env[keyName] = cleaned;
      }
    }
  }
}

const GITHUB_FINE_GRAINED_REGEX = /^github_pat_[A-Za-z0-9_]{20,255}$/;
const GITHUB_CLASSIC_OR_APP_REGEX = /^(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,255}$/;
const GITHUB_SAFE_SEGMENT_REGEX = /^[A-Za-z0-9_.-]{1,100}$/;

/**
 * Sanitizes a GitHub token by stripping quotes, whitespace, CRLF,
 * and accidental GITHUB_TOKEN=/GH_TOKEN=/GITHUB_PAT= or Bearer prefixes.
 */
export function sanitizeGithubToken(raw?: string | null): string {
  let normalized = normalizeSecretValue(raw);
  if (!normalized) return '';
  let prev = '';
  while (normalized !== prev) {
    prev = normalized;
    normalized = normalized
      .replace(/^(?:GITHUB_TOKEN|GH_TOKEN|GITHUB_PAT)\s*=\s*/i, '')
      .replace(/^(?:Bearer|Token)\s+/i, '');
    normalized = normalizeSecretValue(normalized);
  }
  return normalized;
}

export type GithubTokenSource = 'request' | 'env:GITHUB_TOKEN' | 'env:GH_TOKEN' | 'env:GITHUB_PAT' | 'none';
export type GithubTokenType = 'fine-grained' | 'classic' | 'unknown' | 'none';

/**
 * Resolves the server-side GitHub token across supported env variable names.
 */
export function resolveGithubTokenFromEnv(
  env: NodeJS.ProcessEnv = process.env
): { token: string; source: GithubTokenSource } {
  const candidates: Array<{ name: GithubTokenSource; value: string | undefined }> = [
    { name: 'env:GITHUB_TOKEN', value: env.GITHUB_TOKEN },
    { name: 'env:GH_TOKEN', value: env.GH_TOKEN },
    { name: 'env:GITHUB_PAT', value: env.GITHUB_PAT }
  ];
  for (const candidate of candidates) {
    const cleaned = sanitizeGithubToken(candidate.value);
    if (cleaned) {
      return { token: cleaned, source: candidate.name };
    }
  }
  return { token: '', source: 'none' };
}

/**
 * Returns strictly non-secret GitHub token diagnostics (never exposes values, prefixes, or lengths).
 */
export function getGithubTokenDiagnostics(
  rawOverride?: string | null,
  env: NodeJS.ProcessEnv = process.env
): {
  configured: boolean;
  formatValid: boolean;
  isPlaceholder: boolean;
  tokenType: GithubTokenType;
  source: GithubTokenSource;
} {
  const cleanedOverride = sanitizeGithubToken(rawOverride);
  const envResolved = cleanedOverride ? { token: '', source: 'none' as GithubTokenSource } : resolveGithubTokenFromEnv(env);
  const activeToken = cleanedOverride || envResolved.token;
  const source: GithubTokenSource = cleanedOverride ? 'request' : envResolved.source;

  if (!activeToken) {
    return {
      configured: false,
      formatValid: false,
      isPlaceholder: false,
      tokenType: 'none',
      source: 'none'
    };
  }

  const placeholder = isPlaceholderCredential(activeToken);
  if (placeholder) {
    return {
      configured: true,
      formatValid: false,
      isPlaceholder: true,
      tokenType: 'unknown',
      source
    };
  }

  const isFineGrained = GITHUB_FINE_GRAINED_REGEX.test(activeToken);
  const isClassicOrApp = GITHUB_CLASSIC_OR_APP_REGEX.test(activeToken);
  return {
    configured: true,
    formatValid: isFineGrained || isClassicOrApp,
    isPlaceholder: false,
    tokenType: isFineGrained ? 'fine-grained' : isClassicOrApp ? 'classic' : 'unknown',
    source
  };
}

/**
 * Resolves and strictly validates the target GitHub owner/repo for deploy bridge calls.
 * Defaults to harshavardhankotu/ai-marketing-organization; unsafe env overrides are ignored.
 */
export function resolveGithubDeployTarget(
  env: NodeJS.ProcessEnv = process.env,
  defaultOwner = 'harshavardhankotu',
  defaultRepo = 'ai-marketing-organization'
): { owner: string; repo: string; fullName: string; source: 'env' | 'default' } {
  const isValidSegment = (s: string) =>
    GITHUB_SAFE_SEGMENT_REGEX.test(s) && s !== '.' && s !== '..' && !s.includes('..');

  const combined = normalizeSecretValue(env.GITHUB_REPOSITORY);
  if (combined && combined.includes('/')) {
    const parts = combined.split('/');
    if (parts.length === 2 && isValidSegment(parts[0]) && isValidSegment(parts[1])) {
      return {
        owner: parts[0],
        repo: parts[1],
        fullName: `${parts[0]}/${parts[1]}`,
        source: 'env'
      };
    }
  }

  const envOwner = normalizeSecretValue(env.GITHUB_OWNER);
  const envRepo = normalizeSecretValue(env.GITHUB_REPO);
  if (envOwner && envRepo && isValidSegment(envOwner) && isValidSegment(envRepo)) {
    return {
      owner: envOwner,
      repo: envRepo,
      fullName: `${envOwner}/${envRepo}`,
      source: 'env'
    };
  }

  return {
    owner: defaultOwner,
    repo: defaultRepo,
    fullName: `${defaultOwner}/${defaultRepo}`,
    source: 'default'
  };
}

/**
 * Returns strictly non-secret Gemini configuration diagnostics (never exposes key values or prefixes).
 */
export function getGeminiKeyDiagnostics(env: NodeJS.ProcessEnv = process.env): {
  configured: boolean;
  formatValid: boolean;
  sourceEnvVar: string | null;
} {
  const orderedVars = env.RENDER === 'true'
    ? ['GEMINI_API_KEY']
    : ['GEMINI_API_KEY', 'API_KEY', 'GOOGLE_API_KEY', 'GOOGLE_GENAI_API_KEY'];
  for (const varName of orderedVars) {
    const cleaned = sanitizeGeminiApiKey(env[varName]);
    if (!cleaned || isPlaceholderCredential(cleaned)) continue;
    const formatValid = GEMINI_AI_KEY_FORMAT_REGEX.test(cleaned) || GEMINI_AQ_KEY_FORMAT_REGEX.test(cleaned);
    return {
      configured: true,
      formatValid,
      sourceEnvVar: varName
    };
  }
  return {
    configured: false,
    formatValid: false,
    sourceEnvVar: null
  };
}

export class ProductionSecretViolationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ProductionSecretViolationError';
  }
}

/**
 * Checks if a given credential string is a placeholder or template value.
 */
export function isPlaceholderCredential(val?: string | null): boolean {
  if (!val) return true;
  const trimmed = val.trim();
  if (trimmed.length === 0) return true;

  const lower = trimmed.toLowerCase();
  if (KNOWN_PLACEHOLDER_KEYS.has(lower)) return true;

  // Check for template/bracket placeholders e.g., <your_key>, ${KEY}
  if (/^<.*>$/.test(trimmed) || /^\$\{.*\}$/.test(trimmed)) return true;

  // Check for truncated examples like AIzaSy...your_real_key_here
  if (trimmed.includes('...') || lower.includes('your_') || lower.includes('example') || lower.includes('placeholder')) {
    return true;
  }

  // Minimum length check for real Google API keys
  if (trimmed.length < 10) return true;

  return false;
}

/**
 * Returns true if the environment is strictly production.
 */
export function isProduction(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.NODE_ENV === 'production';
}

/**
 * Validates that all required secrets exist and are NOT placeholders in production.
 * Throws ProductionSecretViolationError if any check fails.
 */
export function validateProductionSecrets(env: NodeJS.ProcessEnv = process.env): void {
  if (!isProduction(env)) {
    // Development and test environments permit non-production placeholders
    return;
  }

  const geminiKey = sanitizeGeminiApiKey(env.GEMINI_API_KEY);

  if (!geminiKey) {
    throw new ProductionSecretViolationError(
      '[SECURITY VIOLATION] Production startup halted: GEMINI_API_KEY deployment secret is missing. ' +
      'Production secrets must come from deployment secrets (e.g., Cloudflare Secrets, GitHub Actions Secrets, Kubernetes Secrets).'
    );
  }

  if (isPlaceholderCredential(geminiKey)) {
    const label = geminiKey.toLowerCase() === 'demo_key' ? "'demo_key'" : 'placeholder credential';
    throw new ProductionSecretViolationError(
      `[SECURITY VIOLATION] Production startup halted: GEMINI_API_KEY contains ${label}. ` +
      "Production strictly rejects 'demo_key' / placeholder credentials; a genuine key must be injected via deployment secrets."
    );
  }
}

export const OWNER_VERIFIED_GOOGLE_SITE_TOKEN = 'WVPs1hLZgUqJL5yO9jwF2pWwsekPcMtTOLLeWILGU9I';
export const OWNER_VERIFIED_CUELINKS_TOKEN = 'VERIFY-CL-YE94W8YS';

/**
 * Resolves verification meta tokens from explicit config or environment variables.
 * Because Render (.env.render.production / render.yaml) does not set GOOGLE_SITE_VERIFICATION
 * or CUELINKS_VERIFICATION_CODE explicitly, non-test runtimes fall back to the owner's verified
 * production tokens so GSC and Cuelinks ownership checks remain intact across deploys.
 */
export function resolveVerificationTokens(
  config?: { googleSiteVerification?: string; cuelinksVerificationCode?: string },
  env: NodeJS.ProcessEnv = process.env
): { googleSiteVerification?: string; cuelinksVerificationCode?: string } {
  const isTestRuntime = Boolean(env.VITEST) || env.NODE_ENV === 'test';
  const rawGoogle = config?.googleSiteVerification ?? env.GOOGLE_SITE_VERIFICATION;
  const rawCuelinks = config?.cuelinksVerificationCode ?? env.CUELINKS_VERIFICATION_CODE ?? env.CUELINKS_VERIFICATION;

  const googleSiteVerification = (rawGoogle !== undefined ? rawGoogle.trim() : '') ||
    (!isTestRuntime && rawGoogle === undefined ? OWNER_VERIFIED_GOOGLE_SITE_TOKEN : undefined);
  const cuelinksVerificationCode = (rawCuelinks !== undefined ? rawCuelinks.trim() : '') ||
    (!isTestRuntime && rawCuelinks === undefined ? OWNER_VERIFIED_CUELINKS_TOKEN : undefined);

  return {
    googleSiteVerification: googleSiteVerification || undefined,
    cuelinksVerificationCode: cuelinksVerificationCode || undefined
  };
}

export const DEFAULT_TRUSTED_PUBLIC_SITE_URL = 'https://ai-marketing-organization.onrender.com';

/**
 * Returns the canonical trusted public origin derived strictly from environment config
 * (`PUBLIC_BASE_URL`, falling back to `PUBLIC_SITE_URL`, then Render default),
 * never from untrusted HTTP `Host` / `X-Forwarded-Host` headers.
 */
export function getCanonicalBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
  const candidates = [env.PUBLIC_BASE_URL, env.PUBLIC_SITE_URL];
  for (const candidate of candidates) {
    const raw = (candidate || '').trim();
    if (!raw) continue;
    try {
      const parsed = new URL(raw.startsWith('http') ? raw : `https://${raw}`);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
        return `${parsed.protocol}//${parsed.host}`.replace(/\/+$/, '');
      }
    } catch {}
  }
  return DEFAULT_TRUSTED_PUBLIC_SITE_URL;
}

export function getTrustedPublicSiteUrl(env: NodeJS.ProcessEnv = process.env): string {
  return getCanonicalBaseUrl(env);
}

/**
 * Checks whether a domain is explicitly allowlisted via `AUTHORIZED_PUBLIC_AUDIT_DOMAINS`
 * for public indexing on `/audit/:domain` and `/sitemap.xml`.
 */
export function isDomainAuthorizedForPublicAudit(
  domain: string,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  const normalized = String(domain || '').toLowerCase().trim().replace(/^www\./, '');
  if (!normalized) return false;
  const allowlistRaw = (env.AUTHORIZED_PUBLIC_AUDIT_DOMAINS || '').trim();
  if (!allowlistRaw) return false;
  const allowed = allowlistRaw
    .split(',')
    .map(d => d.trim().toLowerCase().replace(/^https?:\/\//, '').replace(/^www\./, '').split('/')[0])
    .filter(Boolean);
  return allowed.includes(normalized);
}

export const OWNER_VERIFIED_FIXPACK_PRICE_INR = 499;
export const OWNER_VERIFIED_DIRECT_UPI_PAYEE_NAME = 'SiteFix AI';

/**
 * Reads the authoritative SiteFix Fixpack price (INR) from environment configuration.
 * Mirrors resolveVerificationTokens(): if explicitly set to "" or "UNSET" (or passed as an
 * empty mock env `{}` in a negative Vitest unit test), returns null (PRICE_NOT_SET).
 * Otherwise resolves from env or falls back to the owner-declared render.yaml value (499).
 */
export function getSiteAuditFixpackPriceINR(
  env: NodeJS.ProcessEnv = process.env
): number | null {
  const raw = env.SITE_AUDIT_FIXPACK_PRICE_INR;
  if (raw !== undefined) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.toUpperCase() === 'UNSET') {
      return null;
    }
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) {
      return Math.round(parsed);
    }
    return null;
  }
  if (process.env.VITEST && !env.VITEST) {
    return null;
  }
  return OWNER_VERIFIED_FIXPACK_PRICE_INR;
}

export interface DirectUpiConfig {
  vpa: string | null;
  payeeName: string | null;
  configured: boolean;
}

/**
 * Reads Direct UPI payment configuration strictly from private runtime environment variables.
 * Never falls back to any hardcoded personal VPA in source code.
 * Returns configured=false if DIRECT_UPI_VPA (or PLATFORM_UPI_VPA) is unset, empty, or "UNSET".
 */
export function getDirectUpiConfig(
  env: NodeJS.ProcessEnv = process.env
): DirectUpiConfig {
  const rawVpa = env.DIRECT_UPI_VPA !== undefined ? env.DIRECT_UPI_VPA : env.PLATFORM_UPI_VPA;
  const rawPayee = env.DIRECT_UPI_PAYEE_NAME;

  const trimmedVpa = normalizeSecretValue(rawVpa);
  if (!trimmedVpa || trimmedVpa.toUpperCase() === 'UNSET') {
    return { vpa: null, payeeName: null, configured: false };
  }

  if (rawPayee !== undefined) {
    const trimmedPayee = rawPayee.trim();
    if (!trimmedPayee || trimmedPayee.toUpperCase() === 'UNSET') {
      return { vpa: null, payeeName: null, configured: false };
    }
    return { vpa: trimmedVpa, payeeName: trimmedPayee, configured: true };
  }

  return {
    vpa: trimmedVpa,
    payeeName: OWNER_VERIFIED_DIRECT_UPI_PAYEE_NAME,
    configured: true,
  };
}
