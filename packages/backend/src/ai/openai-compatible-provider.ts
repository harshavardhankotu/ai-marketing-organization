import { randomUUID } from 'node:crypto';
import { D1RevenueRepository } from '../db/d1-revenue-repository.js';
import { isPlaceholderCredential, getGeminiKeyDiagnostics } from '../config/env.js';
import { isExcludedHealthSkincareMerchant, isProhibitedHealthSkincareSupplementDeal } from '@ai-marketing/shared';
import { GeminiProvider } from './gemini-provider.js';
import type { ExecutionMode, ModelProvider, ModelRequestOptions, ModelResponse, ModelTelemetry, ThinkingLevel } from './model-provider.js';

export type FreeLlmProviderId = 'GEMINI_FREE' | 'GROQ_FREE' | 'OPENROUTER_FREE' | 'OPENAI_OPTIONAL' | 'DETERMINISTIC';
export const LLM_GATEWAY_EXECUTION_EVENT_TYPE = 'LLM_GATEWAY_EXECUTION';

export interface OpenAICompatibleProviderConfig {
  providerId: Exclude<FreeLlmProviderId, 'GEMINI_FREE' | 'DETERMINISTIC'>;
  providerName: string;
  baseUrlEnvVar?: string;
  defaultBaseUrl: string;
  apiKeyEnvVar: string;
  modelEnvVar: string;
  defaultModel: string;
  dailyCap: number;
  strictFreeSuffixOnly?: boolean;
  requireOptInEnvVar?: string;
  timeoutMs?: number;
}

export interface LlmProviderStatusSnapshot {
  providerId: FreeLlmProviderId;
  configured: boolean;
  enabled: boolean;
  model: string | null;
  baseUrl: string | null;
  usedToday: number;
  dailyCap: number | null;
  circuitOpen: boolean;
  circuitReason: string | null;
  lastStatus: number | null;
  lastError: string | null;
  strictFreeSuffixOnly?: boolean;
  optInRequired?: string;
  optInActive?: boolean;
}

export interface BuyerVerdictResult {
  buyIf: string;
  skipIf: string;
  source: FreeLlmProviderId;
  model: string;
  cached: boolean;
  generatedAt: string;
}

const DEFAULT_OPENROUTER_FREE_MODEL = 'meta-llama/llama-3.3-70b-instruct:free';
const DEFAULT_GROQ_MODEL = 'openai/gpt-oss-120b';
const RETIRED_GROQ_MODELS = new Set(['llama-3.3-70b-versatile']);
const DEFAULT_OPENAI_MODEL = 'gpt-4o-mini';
const BUYER_VERDICT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const LLM_ROUTER_QUOTA_STATE_ID = 'llm_router_quota_state_latest';

export const LAPTOP_EXCLUDED_ACCESSORY_REGEX =
  /\b(bag|bags|tote|totes|backpack|backpacks|rucksack|messenger|handbag|duffel|sleeve|sleeves|case|cases|pouch|stand|skin|sticker|cover|charger|adapter|cable|mousepad|caprese|lavie|fastrack|wildcraft|skybags|safari|american\s*tourister|tiffin|bottle)\b/i;
export const LAPTOP_INCLUDE_REGEX =
  /\b(laptop|laptops|notebook|macbook|thinkpad|ideapad|vivobook|zenbook|pavilion|inspiron|victus|aspire|nitro|tuf|rog|chromebook|ultrabook|workstation|desktop)\b/i;
export const LAPTOP_COMPUTING_CATEGORY_REGEX =
  /\b(laptop|laptops|computer|computers|computing|electronics|tech|pc|hardware|gadget|it)\b/i;

export function isStrictVerifiedLaptopDeal(deal: any): boolean {
  if (!deal) return false;
  if (isExcludedHealthSkincareMerchant(deal) || isProhibitedHealthSkincareSupplementDeal(deal)) {
    return false;
  }
  const price = Number(deal.current_price_inr ?? deal.currentPriceINR ?? 0);
  if (!Number.isFinite(price) || price <= 0) {
    return false;
  }
  if (deal.availability !== undefined && deal.availability !== null) {
    const avail = String(deal.availability).trim().toUpperCase();
    if (avail && avail !== 'IN_STOCK') {
      return false;
    }
  }
  const fullText = `${deal.title || ''} ${deal.brand || ''} ${deal.merchant || ''} ${deal.category || ''}`;
  if (LAPTOP_EXCLUDED_ACCESSORY_REGEX.test(fullText)) {
    return false;
  }
  const productText = `${deal.title || ''} ${deal.brand || ''}`;
  if (!LAPTOP_INCLUDE_REGEX.test(productText)) {
    return false;
  }
  const categoryText = `${deal.category || ''} ${deal.sector_code || ''} ${deal.sectorCode || ''}`;
  return (
    LAPTOP_COMPUTING_CATEGORY_REGEX.test(categoryText) ||
    /SECTOR_B_ELECTRONICS/i.test(categoryText)
  );
}

export interface CriticVerificationResult {
  approved: boolean;
  reasons: string[];
}

export function verifyGeneratedBuyerOutput(input: {
  text: string;
  expectedSector?: string;
  requireAffiliateDisclosure?: boolean;
  requireUrl?: boolean;
}): CriticVerificationResult {
  const text = String(input.text || '').trim();
  const reasons: string[] = [];

  if (!text || text.length < 20) {
    reasons.push('EMPTY_OR_TOO_SHORT');
  }
  if (/\b(sunscreen|skincare|serum|moisturizer|plum\s+goodness|mamaearth|healthkart|man\s*company|supplement|probiotic|collagen)\b/i.test(text)) {
    reasons.push('PROHIBITED_HEALTH_SKINCARE_TERM');
  }
  if (input.expectedSector === 'laptops' && LAPTOP_EXCLUDED_ACCESSORY_REGEX.test(text)) {
    reasons.push('LAPTOP_ACCESSORY_OR_BAG_MISMATCH');
  }
  if (/(?:₹|Rs\.?|INR)\s*0(?:\b|\.00\b)/i.test(text) || /\bUNKNOWN\s*stock\b|\bunverified\s+price\b/i.test(text)) {
    reasons.push('ZERO_PRICE_OR_UNVERIFIED_CLAIM');
  }
  if (/\[insert\b|TODO:|AIza[0-9A-Za-z_-]{20}|test_key\b/i.test(text)) {
    reasons.push('UNRESOLVED_PLACEHOLDER_OR_SECRET_PATTERN');
  }
  if (input.requireUrl) {
    const hasValidUrl = /(https?:\/\/[^\s"'<>]+|\/(?:c|deals|sitefix|tools|go)\/[a-z0-9/_?=&%-]+)/i.test(text);
    if (!hasValidUrl) {
      reasons.push('MISSING_VALID_TARGET_URL');
    }
  }
  if (input.requireAffiliateDisclosure) {
    if (!/#Affiliate\b/i.test(text) || !/#Ad\b/i.test(text)) {
      reasons.push('MISSING_AFFILIATE_AD_DISCLOSURE');
    }
  }

  return {
    approved: reasons.length === 0,
    reasons
  };
}

function normalizeApiKey(raw?: string | null): string {
  if (typeof raw !== 'string') return '';
  let v = raw.trim();
  if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
    v = v.slice(1, -1).trim();
  }
  if (/^bearer\s+/i.test(v)) {
    v = v.replace(/^bearer\s+/i, '').trim();
  }
  return v;
}

function redactSecret(text: string, secret?: string): string {
  const safe = String(text || '');
  if (!secret || secret.length < 4) return safe;
  return safe.split(secret).join('[REDACTED]');
}

export function sanitizeLlmError(rawError: unknown, env: NodeJS.ProcessEnv = process.env): string {
  let msg = String((rawError as any)?.message ?? rawError ?? '').trim();
  if (!msg) return '';
  const envSecretNames = [
    'GEMINI_API_KEY',
    'GOOGLE_API_KEY',
    'GOOGLE_GENAI_API_KEY',
    'API_KEY',
    'GROQ_API_KEY',
    'OPENROUTER_API_KEY',
    'OPENAI_API_KEY',
    'OWNER_API_KEY',
    'TELEGRAM_BOT_TOKEN',
    'RAZORPAY_KEY_SECRET'
  ];
  for (const name of envSecretNames) {
    const val = normalizeApiKey(env[name]);
    if (val && val.length >= 4) {
      msg = msg.split(val).join('[REDACTED]');
    }
  }
  msg = msg
    .replace(/AIza[0-9A-Za-z_-]{12,}/g, '[REDACTED_KEY]')
    .replace(/AQ\.[0-9A-Za-z._-]{12,}/g, '[REDACTED_KEY]')
    .replace(/\b(?:gsk|sk|sk-or|xai)-[0-9A-Za-z._-]{10,}/gi, '[REDACTED_KEY]')
    .replace(/Bearer\s+[0-9A-Za-z._-]{10,}/gi, 'Bearer [REDACTED]');
  return msg.slice(0, 260);
}

export async function persistModelGatewayTelemetry(entry: {
  requestId: string;
  agentId: string;
  provider: string;
  model: string;
  executionMode: ExecutionMode;
  fallbackReason?: string | null;
  latencyMs: number;
  error?: string | null;
  attemptedProviders?: string[];
}): Promise<void> {
  try {
    const repo = D1RevenueRepository.getInstance();
    const safeError = entry.error ? sanitizeLlmError(entry.error) : null;
    const safeFallbackReason = entry.fallbackReason ? sanitizeLlmError(entry.fallbackReason).slice(0, 140) : null;
    const eventId = `llm_evt_${entry.requestId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48)}`;
    const payload = {
      requestId: entry.requestId,
      agentId: entry.agentId,
      provider: entry.provider,
      model: entry.model,
      executionMode: entry.executionMode,
      fallbackReason: safeFallbackReason,
      latencyMs: Math.max(0, Math.round(Number(entry.latencyMs || 0))),
      error: safeError,
      attemptedProviders: Array.isArray(entry.attemptedProviders) ? entry.attemptedProviders : [],
      recordedAt: new Date().toISOString()
    };
    await repo.executeWrite(
      'durable_events',
      `INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
       VALUES (?, ?, 'org_owner_primary', ?, ?)
       ON CONFLICT(id) DO UPDATE SET payload_json = excluded.payload_json, created_at = excluded.created_at`,
      [eventId, LLM_GATEWAY_EXECUTION_EVENT_TYPE, JSON.stringify(payload), payload.recordedAt]
    );
  } catch {
    // Non-fatal telemetry write failure
  }
}

function extractJsonObjectText(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '{}';
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  const candidate = fenced?.[1] ? fenced[1].trim() : trimmed;
  try {
    JSON.parse(candidate);
    return candidate;
  } catch {
    // Extract first balanced JSON object from mixed plain text/markdown output
    let startIdx = -1;
    let depth = 0;
    let inString = false;
    let escaped = false;
    for (let i = 0; i < candidate.length; i++) {
      const ch = candidate[i];
      if (escaped) {
        escaped = false;
        continue;
      }
      if (ch === '\\' && inString) {
        escaped = true;
        continue;
      }
      if (ch === '"') {
        inString = !inString;
        continue;
      }
      if (inString) continue;
      if (ch === '{') {
        if (depth === 0) startIdx = i;
        depth += 1;
      } else if (ch === '}' && depth > 0) {
        depth -= 1;
        if (depth === 0 && startIdx >= 0) {
          const slice = candidate.slice(startIdx, i + 1);
          try {
            JSON.parse(slice);
            return slice;
          } catch {
            startIdx = -1;
          }
        }
      }
    }
    return candidate;
  }
}

function getUtcDayKey(): string {
  return new Date().toISOString().slice(0, 10);
}

export function isStrictOpenRouterFreeModel(model: string): boolean {
  const cleaned = String(model || '').trim().toLowerCase();
  return Boolean(cleaned) && cleaned.endsWith(':free');
}

export class OpenAICompatibleProvider implements ModelProvider {
  public readonly providerName: string;
  private readonly config: OpenAICompatibleProviderConfig;

  private dayKey: string = getUtcDayKey();
  private usedToday = 0;
  private circuitOpen = false;
  private circuitReason: string | null = null;
  private circuitOpenKeyDigest: string | null = null;
  private lastStatus: number | null = null;
  private lastError: string | null = null;
  private onStateChanged?: () => void;

  constructor(config: OpenAICompatibleProviderConfig & { onStateChanged?: () => void }) {
    this.config = config;
    this.providerName = config.providerName;
    this.onStateChanged = config.onStateChanged;
  }

  public setOnStateChanged(cb: () => void): void {
    this.onStateChanged = cb;
  }

  public exportState(): {
    dayKey: string;
    usedToday: number;
    circuitOpen: boolean;
    circuitReason: string | null;
    circuitOpenKeyDigest: string | null;
    lastStatus: number | null;
    lastError: string | null;
  } {
    this.rollDayIfNeeded();
    return {
      dayKey: this.dayKey,
      usedToday: this.usedToday,
      circuitOpen: this.circuitOpen,
      circuitReason: this.circuitReason,
      circuitOpenKeyDigest: this.circuitOpenKeyDigest,
      lastStatus: this.lastStatus,
      lastError: this.lastError
    };
  }

  public importState(state: any): void {
    if (!state || typeof state !== 'object') return;
    const today = getUtcDayKey();
    if (String(state.dayKey || '') === today) {
      this.usedToday = Math.max(this.usedToday, Math.max(0, Number(state.usedToday || 0)));
    }
    if (state.circuitOpen === true && typeof state.circuitOpenKeyDigest === 'string') {
      const currentDigest = this.getKeyMarker(this.getApiKey());
      if (currentDigest !== 'none' && state.circuitOpenKeyDigest === currentDigest) {
        this.circuitOpen = true;
        this.circuitReason = state.circuitReason ? String(state.circuitReason) : 'PERSISTED_CIRCUIT_OPEN';
        this.circuitOpenKeyDigest = state.circuitOpenKeyDigest;
      }
    }
    if (typeof state.lastStatus === 'number') this.lastStatus = state.lastStatus;
    if (typeof state.lastError === 'string') this.lastError = state.lastError;
  }

  public resetForTesting(): void {
    this.dayKey = getUtcDayKey();
    this.usedToday = 0;
    this.circuitOpen = false;
    this.circuitReason = null;
    this.circuitOpenKeyDigest = null;
    this.lastStatus = null;
    this.lastError = null;
  }

  private rollDayIfNeeded(): void {
    const today = getUtcDayKey();
    if (this.dayKey !== today) {
      this.dayKey = today;
      this.usedToday = 0;
    }
  }

  private getApiKey(env: NodeJS.ProcessEnv = process.env): string {
    return normalizeApiKey(env[this.config.apiKeyEnvVar]);
  }

  private getKeyMarker(key: string): string {
    if (!key) return 'none';
    let hash = 0;
    for (let i = 0; i < key.length; i++) {
      hash = ((hash << 5) - hash + key.charCodeAt(i)) | 0;
    }
    return `${key.length}:${hash}`;
  }

  public getBaseUrl(env: NodeJS.ProcessEnv = process.env): string {
    const raw = this.config.baseUrlEnvVar ? String(env[this.config.baseUrlEnvVar] || '').trim() : '';
    const base = raw || this.config.defaultBaseUrl;
    return base.replace(/\/+$/, '');
  }

  public get modelName(): string {
    return this.resolveModel();
  }

  public resolveModel(env: NodeJS.ProcessEnv = process.env): string {
    const raw = String(env[this.config.modelEnvVar] || '').trim();
    if (!raw) return this.config.defaultModel;
    if (this.config.providerId === 'GROQ_FREE' && RETIRED_GROQ_MODELS.has(raw.toLowerCase())) {
      return this.config.defaultModel;
    }
    if (this.config.strictFreeSuffixOnly && !isStrictOpenRouterFreeModel(raw)) {
      return this.config.defaultModel;
    }
    return raw;
  }

  public isConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
    const key = this.getApiKey(env);
    return Boolean(key) && !isPlaceholderCredential(key);
  }

  public isOptInSatisfied(env: NodeJS.ProcessEnv = process.env): boolean {
    if (!this.config.requireOptInEnvVar) return true;
    return String(env[this.config.requireOptInEnvVar] || '').trim().toLowerCase() === 'true';
  }

  public isEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
    this.rollDayIfNeeded();
    if (!this.isConfigured(env)) return false;
    if (!this.isOptInSatisfied(env)) return false;
    const keyMarker = this.getKeyMarker(this.getApiKey(env));
    if (this.circuitOpen && this.circuitOpenKeyDigest === keyMarker) return false;
    if (this.circuitOpen && this.circuitOpenKeyDigest !== keyMarker) {
      // Key rotated -> clear stale key circuit
      this.circuitOpen = false;
      this.circuitReason = null;
      this.circuitOpenKeyDigest = null;
    }
    return this.usedToday < this.config.dailyCap;
  }

  public getStatusSnapshot(env: NodeJS.ProcessEnv = process.env): LlmProviderStatusSnapshot {
    this.rollDayIfNeeded();
    const configured = this.isConfigured(env);
    const optInActive = this.isOptInSatisfied(env);
    const keyMarker = this.getKeyMarker(this.getApiKey(env));
    const activeCircuit = this.circuitOpen && this.circuitOpenKeyDigest === keyMarker;
    return {
      providerId: this.config.providerId,
      configured,
      enabled: configured && optInActive && !activeCircuit && this.usedToday < this.config.dailyCap,
      model: this.resolveModel(env),
      baseUrl: this.getBaseUrl(env),
      usedToday: this.usedToday,
      dailyCap: this.config.dailyCap,
      circuitOpen: activeCircuit,
      circuitReason: activeCircuit ? this.circuitReason : null,
      lastStatus: this.lastStatus,
      lastError: this.lastError,
      ...(this.config.strictFreeSuffixOnly ? { strictFreeSuffixOnly: true } : {}),
      ...(this.config.requireOptInEnvVar
        ? {
            optInRequired: this.config.requireOptInEnvVar,
            optInActive
          }
        : {})
    };
  }

  public async generateStructured<T>(
    options: ModelRequestOptions & { modelOverride?: string }
  ): Promise<ModelResponse<T>> {
    this.rollDayIfNeeded();
    const thinkingLevel: ThinkingLevel = options.thinkingLevel || 'low';
    const key = this.getApiKey();
    if (!key || isPlaceholderCredential(key)) {
      throw new Error(`[${this.config.providerId}] API key not configured`);
    }
    if (!this.isOptInSatisfied()) {
      throw new Error(
        `[${this.config.providerId}] Disabled until ${this.config.requireOptInEnvVar}=true is explicitly configured`
      );
    }

    const keyMarker = this.getKeyMarker(key);
    if (this.circuitOpen && this.circuitOpenKeyDigest === keyMarker) {
      throw new Error(`[${this.config.providerId}] Circuit open (${this.circuitReason || 'BLOCKED'})`);
    }
    if (this.usedToday >= this.config.dailyCap) {
      throw new Error(`[${this.config.providerId}] Daily cap reached (${this.usedToday}/${this.config.dailyCap})`);
    }

    const requestedModel = options.modelOverride ? options.modelOverride.trim() : this.resolveModel();
    if (this.config.strictFreeSuffixOnly && !isStrictOpenRouterFreeModel(requestedModel)) {
      throw new Error(
        `[${this.config.providerId}] Refusing non-free OpenRouter model '${requestedModel}'; only ':free' models are permitted`
      );
    }

    const endpoint = `${this.getBaseUrl()}/chat/completions`;
    const requestTimestamp = new Date().toISOString();
    const startedMs = Date.now();
    const totalTimeoutMs = this.config.timeoutMs ?? 12_000;
    const isGroqGptOss =
      this.config.providerId === 'GROQ_FREE' && /^openai\/gpt-oss-/i.test(requestedModel);

    let useJsonObjectFormat = true;
    let retryCount = 0;
    let response!: Response;
    let payload: any;
    let jsonText = '{}';
    let parsedData!: T;

    for (let attempt = 0; attempt < 2; attempt++) {
      const remainingMs = Math.max(500, totalTimeoutMs - (Date.now() - startedMs));
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), remainingMs);

      const requestBody: Record<string, any> = {
        model: requestedModel,
        temperature: 0.2,
        ...(isGroqGptOss
          ? {
              reasoning_effort: 'low',
              include_reasoning: false,
              max_completion_tokens: 1024
            }
          : {
              max_tokens: 320
            }),
        ...(useJsonObjectFormat ? { response_format: { type: 'json_object' } } : {}),
        messages: [
          {
            role: 'system',
            content: `${options.systemInstruction}\nReturn valid JSON only.`
          },
          {
            role: 'user',
            content: options.prompt
          }
        ]
      };

      try {
        this.usedToday += 1;
        this.onStateChanged?.();
        response = await fetch(endpoint, {
          method: 'POST',
          signal: controller.signal,
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${key}`,
            ...(this.config.providerId === 'OPENROUTER_FREE'
              ? { 'X-Title': 'India Deal & Savings Companion' }
              : {})
          },
          body: JSON.stringify(requestBody)
        });
      } catch (networkErr: any) {
        const msg = sanitizeLlmError(redactSecret(networkErr?.message || 'NETWORK_ERROR', key)).slice(0, 200);
        this.lastStatus = 0;
        this.lastError = msg;
        throw new Error(`[${this.config.providerId}] ${msg}`);
      } finally {
        clearTimeout(timeout);
      }

      this.lastStatus = response.status;

      if (!response.ok) {
        const bodyText = sanitizeLlmError(redactSecret(await response.text().catch(() => ''), key)).slice(0, 240);
        const isRecoverableJsonValidate =
          attempt === 0 &&
          useJsonObjectFormat &&
          response.status === 400 &&
          /json_validate_failed/i.test(bodyText);

        if (isRecoverableJsonValidate) {
          useJsonObjectFormat = false;
          retryCount = 1;
          continue;
        }

        this.lastError = `HTTP ${response.status}: ${bodyText}`;
        const isCircuitTrigger =
          response.status === 401 ||
          response.status === 402 ||
          response.status === 403 ||
          response.status === 404 ||
          response.status === 429 ||
          /insufficient_quota|rate_limit|invalid_api_key|model_not_found|decommissioned|does not exist/i.test(bodyText);
        if (isCircuitTrigger) {
          this.circuitOpen = true;
          this.circuitReason =
            response.status === 404 || /model_not_found|decommissioned/i.test(bodyText)
              ? `HTTP_${response.status}_MODEL_RETIRED_OR_MISSING`
              : response.status === 429 || /insufficient_quota/i.test(bodyText)
                ? `HTTP_${response.status}_QUOTA_OR_RATE_LIMIT`
                : `HTTP_${response.status}_AUTH_BLOCKED`;
          this.circuitOpenKeyDigest = keyMarker;
        }
        this.onStateChanged?.();
        const err = new Error(`[${this.config.providerId}] HTTP ${response.status}: ${bodyText}`);
        (err as any).status = response.status;
        (err as any).circuitOpened = isCircuitTrigger;
        throw err;
      }

      payload = (await response.json()) as any;
      const rawContent = payload?.choices?.[0]?.message?.content || '{}';
      jsonText = extractJsonObjectText(rawContent);
      parsedData = JSON.parse(jsonText) as T;
      break;
    }

    const completionTimestamp = new Date().toISOString();
    const latencyMs = Date.now() - startedMs;

    this.lastError = null;
    this.onStateChanged?.();
    const usage = payload?.usage;
    const inputTokens = Number(usage?.prompt_tokens ?? 0);
    const outputTokens = Number(usage?.completion_tokens ?? 0);
    const totalTokens = Number(usage?.total_tokens ?? inputTokens + outputTokens);
    const tokenUsageStatus = usage ? 'VERIFIED' : 'UNKNOWN';

    const telemetry: ModelTelemetry = {
      provider: this.providerName,
      model: requestedModel,
      agentId: options.agentId,
      agentVersion: options.strategyVersion || 1,
      thinkingLevel,
      requestTimestamp,
      completionTimestamp,
      latencyMs,
      inputTokens,
      outputTokens,
      totalTokens,
      tokenUsageStatus,
      cached: false,
      executionType: 'LLM',
      success: true,
      retryCount
    };

    return {
      data: parsedData,
      rawText: jsonText,
      model: requestedModel,
      thinkingLevel,
      cached: false,
      tokenCount: totalTokens,
      tokenUsageStatus,
      executionType: 'LLM',
      telemetry
    };
  }
}

export class FreeMultiLlmRouter {
  private static instance: FreeMultiLlmRouter | null = null;

  public readonly groqProvider: OpenAICompatibleProvider;
  public readonly openRouterProvider: OpenAICompatibleProvider;
  public readonly openAiOptionalProvider: OpenAICompatibleProvider;
  private hydratedFromD1 = false;

  private constructor() {
    this.groqProvider = new OpenAICompatibleProvider({
      providerId: 'GROQ_FREE',
      providerName: 'groq',
      defaultBaseUrl: 'https://api.groq.com/openai/v1',
      apiKeyEnvVar: 'GROQ_API_KEY',
      modelEnvVar: 'GROQ_MODEL',
      defaultModel: DEFAULT_GROQ_MODEL,
      dailyCap: 50
    });

    this.openRouterProvider = new OpenAICompatibleProvider({
      providerId: 'OPENROUTER_FREE',
      providerName: 'openrouter',
      defaultBaseUrl: 'https://openrouter.ai/api/v1',
      apiKeyEnvVar: 'OPENROUTER_API_KEY',
      modelEnvVar: 'OPENROUTER_MODEL',
      defaultModel: DEFAULT_OPENROUTER_FREE_MODEL,
      dailyCap: 25,
      strictFreeSuffixOnly: true
    });

    this.openAiOptionalProvider = new OpenAICompatibleProvider({
      providerId: 'OPENAI_OPTIONAL',
      providerName: 'openai',
      baseUrlEnvVar: 'OPENAI_BASE_URL',
      defaultBaseUrl: 'https://api.openai.com/v1',
      apiKeyEnvVar: 'OPENAI_API_KEY',
      modelEnvVar: 'OPENAI_MODEL',
      defaultModel: DEFAULT_OPENAI_MODEL,
      dailyCap: 10,
      requireOptInEnvVar: 'OPENAI_ALLOW_LIVE'
    });

    const persist = () => {
      void this.persistToD1();
    };
    this.groqProvider.setOnStateChanged(persist);
    this.openRouterProvider.setOnStateChanged(persist);
    this.openAiOptionalProvider.setOnStateChanged(persist);
  }

  public static getInstance(): FreeMultiLlmRouter {
    if (!FreeMultiLlmRouter.instance) {
      FreeMultiLlmRouter.instance = new FreeMultiLlmRouter();
    }
    return FreeMultiLlmRouter.instance;
  }

  public static resetForTesting(): void {
    const inst = FreeMultiLlmRouter.getInstance();
    inst.hydratedFromD1 = false;
    inst.groqProvider.resetForTesting();
    inst.openRouterProvider.resetForTesting();
    inst.openAiOptionalProvider.resetForTesting();
  }

  public async hydrateFromD1(force: boolean = false): Promise<void> {
    if (this.hydratedFromD1 && !force) return;
    this.hydratedFromD1 = true;
    try {
      const repo = D1RevenueRepository.getInstance();
      const row = await repo
        .queryOne<{ payload_json?: string }>(
          'durable_events',
          `SELECT payload_json FROM durable_events WHERE id = ? LIMIT 1`,
          [LLM_ROUTER_QUOTA_STATE_ID]
        )
        .catch(() => null);
      if (!row?.payload_json) return;
      const parsed = JSON.parse(String(row.payload_json));
      this.groqProvider.importState(parsed?.providers?.GROQ_FREE);
      this.openRouterProvider.importState(parsed?.providers?.OPENROUTER_FREE);
      this.openAiOptionalProvider.importState(parsed?.providers?.OPENAI_OPTIONAL);
    } catch {
      // Non-fatal D1 quota hydration miss
    }
  }

  public async persistToD1(): Promise<void> {
    try {
      const repo = D1RevenueRepository.getInstance();
      const payload = {
        dayKey: getUtcDayKey(),
        updatedAt: new Date().toISOString(),
        providers: {
          GROQ_FREE: this.groqProvider.exportState(),
          OPENROUTER_FREE: this.openRouterProvider.exportState(),
          OPENAI_OPTIONAL: this.openAiOptionalProvider.exportState()
        }
      };
      await repo.executeWrite(
        'durable_events',
        `INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
         VALUES (?, 'LLM_ROUTER_QUOTA_STATE', 'org_owner_primary', ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           payload_json = excluded.payload_json,
           created_at = excluded.created_at`,
        [LLM_ROUTER_QUOTA_STATE_ID, JSON.stringify(payload), payload.updatedAt]
      );
    } catch {
      // Non-fatal D1 quota persist failure
    }
  }

  public getProviderStatuses(
    env: NodeJS.ProcessEnv = process.env,
    overrides?: { geminiUsedToday?: number; geminiDailyCap?: number }
  ): {
    fallbackOrder: FreeLlmProviderId[];
    providers: Record<FreeLlmProviderId, LlmProviderStatusSnapshot>;
  } {
    const geminiDiag = getGeminiKeyDiagnostics(env);
    const geminiHealth = GeminiProvider.getHealthStatus(env);
    const geminiCircuitOpen =
      geminiHealth.state === 'BLOCKED_KEY_INVALID' ||
      geminiHealth.state === 'UNAVAILABLE' ||
      geminiHealth.state === 'BLOCKED_NO_KEY';
    return {
      fallbackOrder: ['GROQ_FREE', 'OPENROUTER_FREE', 'GEMINI_FREE', 'OPENAI_OPTIONAL', 'DETERMINISTIC'],
      providers: {
        GROQ_FREE: this.groqProvider.getStatusSnapshot(env),
        OPENROUTER_FREE: this.openRouterProvider.getStatusSnapshot(env),
        GEMINI_FREE: {
          providerId: 'GEMINI_FREE',
          configured: geminiDiag.configured,
          enabled: geminiDiag.configured && geminiDiag.formatValid && !geminiCircuitOpen,
          model: GeminiProvider.getModelName(),
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          usedToday: Math.max(0, Number(overrides?.geminiUsedToday ?? 0)),
          dailyCap: Math.max(1, Number(overrides?.geminiDailyCap ?? 5)),
          circuitOpen: geminiCircuitOpen,
          circuitReason: geminiHealth.reason || null,
          lastStatus: null,
          lastError: geminiHealth.reason ? sanitizeLlmError(geminiHealth.reason, env) : null
        },
        OPENAI_OPTIONAL: this.openAiOptionalProvider.getStatusSnapshot(env),
        DETERMINISTIC: {
          providerId: 'DETERMINISTIC',
          configured: true,
          enabled: true,
          model: 'deterministic-facts-v1',
          baseUrl: null,
          usedToday: 0,
          dailyCap: null,
          circuitOpen: false,
          circuitReason: null,
          lastStatus: 200,
          lastError: null
        }
      }
    };
  }

  public async generateStructuredWithFallback<T>(
    options: ModelRequestOptions & {
      deterministicFallback: () => T;
      skipGeminiWhenCircuitOpen?: boolean;
    }
  ): Promise<{
    providerUsed: FreeLlmProviderId;
    attemptedProviders: FreeLlmProviderId[];
    executionMode: ExecutionMode;
    fallbackReason: string | null;
    requestId: string;
    error: string | null;
    response: ModelResponse<T>;
  }> {
    const requestId = `req_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const startedMs = Date.now();
    const attempted: FreeLlmProviderId[] = [];
    const fallbackReasons: string[] = [];
    let lastSanitizedError: string | null = null;
    const env = process.env;
    await this.hydrateFromD1();

    const finish = async (params: {
      providerUsed: FreeLlmProviderId;
      executionMode: ExecutionMode;
      response: ModelResponse<T>;
    }) => {
      const fallbackReason =
        params.executionMode === 'LLM' && attempted.length <= 1
          ? null
          : fallbackReasons.length > 0
            ? fallbackReasons.join(' | ').slice(0, 200)
            : params.executionMode === 'DETERMINISTIC_FALLBACK'
              ? 'NO_ENABLED_LLM_PROVIDER'
              : null;
      const totalLatencyMs = Math.max(0, Date.now() - startedMs);
      const enrichedResponse: ModelResponse<T> = {
        ...params.response,
        executionMode: params.executionMode,
        requestId,
        fallbackReason,
        providerUsed: params.providerUsed,
        telemetry: {
          ...params.response.telemetry,
          provider: params.response.telemetry?.provider || params.providerUsed,
          requestId,
          executionMode: params.executionMode,
          fallbackReason,
          latencyMs: params.response.telemetry?.latencyMs ?? totalLatencyMs,
          ...(params.executionMode === 'DETERMINISTIC_FALLBACK' && lastSanitizedError
            ? { error: lastSanitizedError }
            : {})
        }
      };
      await persistModelGatewayTelemetry({
        requestId,
        agentId: options.agentId,
        provider: params.providerUsed,
        model: enrichedResponse.model,
        executionMode: params.executionMode,
        fallbackReason,
        latencyMs: enrichedResponse.telemetry.latencyMs,
        error: params.executionMode === 'DETERMINISTIC_FALLBACK' ? lastSanitizedError : null,
        attemptedProviders: attempted
      });
      return {
        providerUsed: params.providerUsed,
        attemptedProviders: attempted,
        executionMode: params.executionMode,
        fallbackReason,
        requestId,
        error: params.executionMode === 'DETERMINISTIC_FALLBACK' ? lastSanitizedError : null,
        response: enrichedResponse
      };
    };

    // 1. Groq Free FIRST (openai/gpt-oss-120b, 50/day cap)
    if (this.groqProvider.isEnabled(env)) {
      attempted.push('GROQ_FREE');
      try {
        const res = await this.groqProvider.generateStructured<T>(options);
        const mode: ExecutionMode = res.cached ? 'CACHED' : res.executionType === 'LLM' ? 'LLM' : 'DETERMINISTIC_FALLBACK';
        return await finish({ providerUsed: 'GROQ_FREE', executionMode: mode, response: res });
      } catch (err: any) {
        const safeErr = sanitizeLlmError(err, env);
        lastSanitizedError = safeErr;
        fallbackReasons.push(`GROQ_FREE_FAILED:${err?.status ? `HTTP_${err.status}` : 'ERROR'}`);
      }
    } else if (this.groqProvider.isConfigured(env)) {
      const snap = this.groqProvider.getStatusSnapshot(env);
      fallbackReasons.push(`GROQ_FREE_SKIPPED:${snap.circuitReason || 'CAP_OR_CIRCUIT'}`);
    } else {
      fallbackReasons.push('GROQ_FREE_UNCONFIGURED');
    }

    // 2. OpenRouter Free SECOND (strict :free suffix models only, 25/day cap)
    if (this.openRouterProvider.isEnabled(env)) {
      attempted.push('OPENROUTER_FREE');
      try {
        const res = await this.openRouterProvider.generateStructured<T>(options);
        const mode: ExecutionMode = res.cached ? 'CACHED' : res.executionType === 'LLM' ? 'LLM' : 'DETERMINISTIC_FALLBACK';
        return await finish({ providerUsed: 'OPENROUTER_FREE', executionMode: mode, response: res });
      } catch (err: any) {
        const safeErr = sanitizeLlmError(err, env);
        lastSanitizedError = safeErr;
        fallbackReasons.push(`OPENROUTER_FREE_FAILED:${err?.status ? `HTTP_${err.status}` : 'ERROR'}`);
      }
    } else if (this.openRouterProvider.isConfigured(env)) {
      const snap = this.openRouterProvider.getStatusSnapshot(env);
      fallbackReasons.push(`OPENROUTER_FREE_SKIPPED:${snap.circuitReason || 'CAP_OR_CIRCUIT'}`);
    }

    // 3. Gemini Free THIRD (skipped whenever invalid format, 402/billing circuit, or UNAVAILABLE is active)
    const gemDiag = getGeminiKeyDiagnostics(env);
    const gemHealth = GeminiProvider.getHealthStatus(env);
    const geminiSkipReason =
      !gemDiag.configured
        ? 'GEMINI_FREE_UNCONFIGURED'
        : !gemDiag.formatValid
          ? 'GEMINI_FREE_INVALID_KEY_FORMAT'
          : gemHealth.state === 'BLOCKED_KEY_INVALID'
            ? 'GEMINI_FREE_CIRCUIT_OPEN_KEY_INVALID'
            : gemHealth.state === 'UNAVAILABLE'
              ? /402|billing|payment/i.test(String(gemHealth.reason || gemHealth.failureFingerprint || ''))
                ? 'GEMINI_FREE_CIRCUIT_OPEN_402'
                : 'GEMINI_FREE_UNAVAILABLE'
              : null;

    if (!geminiSkipReason) {
      attempted.push('GEMINI_FREE');
      try {
        const res = await new GeminiProvider().generateStructured<T>(options);
        if (res.executionType === 'LLM') {
          const mode: ExecutionMode = res.cached ? 'CACHED' : 'LLM';
          return await finish({ providerUsed: 'GEMINI_FREE', executionMode: mode, response: res });
        }
        // In test/deterministic mode GeminiProvider may return cached or deterministic fixture response
        const mode: ExecutionMode = res.cached ? 'CACHED' : 'DETERMINISTIC_FALLBACK';
        return await finish({ providerUsed: 'GEMINI_FREE', executionMode: mode, response: res });
      } catch (err: any) {
        const safeErr = sanitizeLlmError(err, env);
        lastSanitizedError = safeErr;
        fallbackReasons.push(`GEMINI_FREE_FAILED:${err?.status ? `HTTP_${err.status}` : 'ERROR'}`);
      }
    } else if (gemDiag.configured) {
      fallbackReasons.push(geminiSkipReason);
    }

    // 4. Optional OpenAI FOURTH (strictly requires OPENAI_API_KEY + OPENAI_ALLOW_LIVE=true, 10/day cap)
    if (this.openAiOptionalProvider.isEnabled(env)) {
      attempted.push('OPENAI_OPTIONAL');
      try {
        const res = await this.openAiOptionalProvider.generateStructured<T>(options);
        const mode: ExecutionMode = res.cached ? 'CACHED' : res.executionType === 'LLM' ? 'LLM' : 'DETERMINISTIC_FALLBACK';
        return await finish({ providerUsed: 'OPENAI_OPTIONAL', executionMode: mode, response: res });
      } catch (err: any) {
        const safeErr = sanitizeLlmError(err, env);
        lastSanitizedError = safeErr;
        fallbackReasons.push(`OPENAI_OPTIONAL_FAILED:${err?.status ? `HTTP_${err.status}` : 'ERROR'}`);
      }
    }

    // 5. Deterministic non-LLM fallback (never fails, zero external cost)
    attempted.push('DETERMINISTIC');
    const data = options.deterministicFallback();
    const now = new Date().toISOString();
    return await finish({
      providerUsed: 'DETERMINISTIC',
      executionMode: 'DETERMINISTIC_FALLBACK',
      response: {
        data,
        rawText: JSON.stringify(data),
        model: 'deterministic-facts-v1',
        thinkingLevel: options.thinkingLevel || 'low',
        cached: false,
        tokenCount: 0,
        tokenUsageStatus: 'UNKNOWN',
        executionType: 'DETERMINISTIC',
        telemetry: {
          provider: 'DETERMINISTIC',
          model: 'deterministic-facts-v1',
          agentId: options.agentId,
          agentVersion: options.strategyVersion || 1,
          thinkingLevel: options.thinkingLevel || 'low',
          requestTimestamp: now,
          completionTimestamp: now,
          latencyMs: Date.now() - startedMs,
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          tokenUsageStatus: 'UNKNOWN',
          cached: false,
          executionType: 'DETERMINISTIC',
          success: true,
          retryCount: 0
        }
      }
    });
  }
}

export function buildDeterministicBuyerVerdict(input: {
  slug: string;
  title: string;
  sectorLabel: string;
  partnerNames: string[];
  minPriceINR?: number | null;
}): BuyerVerdictResult {
  const partners = input.partnerNames.filter(Boolean).slice(0, 3);
  const partnerList = partners.length > 0 ? partners.join(', ') : `active ${input.sectorLabel} stores`;
  const priceHint =
    typeof input.minPriceINR === 'number' && input.minPriceINR > 0
      ? ` Starting verified deal price currently tracks from ₹${Math.round(input.minPriceINR).toLocaleString('en-IN')}.`
      : '';
  return {
    buyIf: `Best for Indian buyers actively comparing ${partnerList} who want verified partner links and clear net-savings math before checkout.${priceHint}`,
    skipIf: `Skip if your bank card terms, coupon caps, or final partner checkout fees are not yet verified on the official merchant page.`,
    source: 'DETERMINISTIC',
    model: 'deterministic-facts-v1',
    cached: false,
    generatedAt: new Date().toISOString()
  };
}

function sanitizeVerdictSentence(raw: unknown, fallback: string): string {
  const cleaned = String(raw || '').replace(/\s+/g, ' ').trim();
  if (!cleaned || cleaned.length < 15) return fallback;
  return cleaned.slice(0, 260);
}

/**
 * Loads cached 7-day "Who Should Buy / Who Should Skip" buyer verdicts from D1 `durable_events`
 * in one bounded query (or SQLite fallback in tests) without blocking SSR.
 */
export async function getCachedBuyerVerdictsMap(slugs: string[]): Promise<Map<string, BuyerVerdictResult>> {
  const out = new Map<string, BuyerVerdictResult>();
  const normalized = Array.from(new Set(slugs.map((s) => String(s || '').trim().toLowerCase()).filter(Boolean)));
  if (normalized.length === 0) return out;

  const cutoffMs = Date.now() - BUYER_VERDICT_TTL_MS;
  const repo = D1RevenueRepository.getInstance();
  try {
    const rows = await repo
      .query<any>(
        'durable_events',
        `SELECT id, payload_json, created_at
         FROM durable_events
         WHERE event_type = 'BUYER_VERDICT_CACHED'
         ORDER BY created_at DESC
         LIMIT 80`,
        []
      )
      .catch(() => [] as any[]);

    const wanted = new Set(normalized);
    for (const row of rows || []) {
      try {
        const parsed = JSON.parse(String(row.payload_json || '{}'));
        const slug = String(parsed?.slug || '').trim().toLowerCase();
        if (!slug || !wanted.has(slug) || out.has(slug)) continue;
        const createdMs = Date.parse(String(row.created_at || ''));
        if (Number.isFinite(createdMs) && createdMs < cutoffMs) continue;
        if (parsed?.buyIf && parsed?.skipIf) {
          out.set(slug, {
            buyIf: String(parsed.buyIf),
            skipIf: String(parsed.skipIf),
            source: (parsed.source as FreeLlmProviderId) || 'DETERMINISTIC',
            model: String(parsed.model || 'deterministic-facts-v1'),
            cached: true,
            generatedAt: String(parsed.generatedAt || row.created_at || new Date().toISOString())
          });
        }
      } catch {}
    }
  } catch {
    // Non-fatal: SSR continues with deterministic verdict
  }
  return out;
}

/**
 * Generates and caches a 7-day "Who Should Buy / Who Should Skip" buyer verdict
 * from strictly verified D1 facts only using FreeMultiLlmRouter.
 */
export async function getOrGenerateBuyerVerdict(input: {
  slug: string;
  title: string;
  sectorLabel: string;
  partnerNames: string[];
  minPriceINR?: number | null;
  verifiedFactsSummary?: string;
  allowLiveLlm?: boolean;
  forceRefresh?: boolean;
}): Promise<BuyerVerdictResult> {
  const slug = String(input.slug || '').trim().toLowerCase();
  if (!input.forceRefresh) {
    const cachedMap = await getCachedBuyerVerdictsMap([slug]);
    const existing = cachedMap.get(slug);
    if (existing) return existing;
  }

  const deterministic = buildDeterministicBuyerVerdict(input);
  if (!input.allowLiveLlm) {
    return deterministic;
  }

  const router = FreeMultiLlmRouter.getInstance();
  const res = await router.generateStructuredWithFallback<{ buyIf: string; skipIf: string }>({
    agentId: 'buyer_verdict_synthesizer',
    skipCache: true,
    systemInstruction:
      'You write a crisp 2-sentence Indian buyer verdict ("buyIf" and "skipIf") ONLY from the verified D1 facts provided. Never invent prices, cashback percentages, annual fees, or specs that are not in the input.',
    prompt: JSON.stringify({
      pageTitle: input.title,
      sector: input.sectorLabel,
      verifiedPartners: input.partnerNames.slice(0, 5),
      minVerifiedPriceINR: input.minPriceINR ?? null,
      verifiedFacts: input.verifiedFactsSummary || null,
      requiredJsonShape: { buyIf: '1 crisp sentence', skipIf: '1 crisp sentence' }
    }),
    deterministicFallback: () => ({
      buyIf: deterministic.buyIf,
      skipIf: deterministic.skipIf
    })
  });

  const rawBuyIf = sanitizeVerdictSentence(res.response.data?.buyIf, deterministic.buyIf);
  const rawSkipIf = sanitizeVerdictSentence(res.response.data?.skipIf, deterministic.skipIf);
  const critic = verifyGeneratedBuyerOutput({
    text: `${rawBuyIf} ${rawSkipIf}`,
    expectedSector: /laptop/i.test(`${input.slug} ${input.title}`) ? 'laptops' : undefined,
    requireAffiliateDisclosure: false,
    requireUrl: false
  });

  const verdict: BuyerVerdictResult = critic.approved
    ? {
        buyIf: rawBuyIf,
        skipIf: rawSkipIf,
        source: res.providerUsed,
        model: res.response.model,
        cached: false,
        generatedAt: new Date().toISOString()
      }
    : deterministic;

  // Persist to D1 `durable_events` for 7-day caching ONLY when Critic approved (never cache rejected copy)
  if (critic.approved) {
    try {
      const repo = D1RevenueRepository.getInstance();
      const id = `bv_${slug.replace(/[^a-z0-9_-]/g, '_').slice(0, 64)}`;
      const sql = `INSERT INTO durable_events (id, event_type, organization_id, payload_json, created_at)
                   VALUES (?, 'BUYER_VERDICT_CACHED', 'org_owner_primary', ?, ?)
                   ON CONFLICT(id) DO UPDATE SET
                     payload_json = excluded.payload_json,
                     created_at = excluded.created_at`;
      const params = [id, JSON.stringify({ slug, ...verdict }), verdict.generatedAt];
      await repo.executeWrite('durable_events', sql, params);
    } catch {
      // Non-fatal cache write failure
    }
  }

  return verdict;
}
