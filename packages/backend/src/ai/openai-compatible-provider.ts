import { D1RevenueRepository } from '../db/d1-revenue-repository.js';
import { isPlaceholderCredential, getGeminiKeyDiagnostics } from '../config/env.js';
import { GeminiProvider } from './gemini-provider.js';
import type { ModelProvider, ModelRequestOptions, ModelResponse, ModelTelemetry, ThinkingLevel } from './model-provider.js';

export type FreeLlmProviderId = 'GEMINI_FREE' | 'GROQ_FREE' | 'OPENROUTER_FREE' | 'OPENAI_OPTIONAL' | 'DETERMINISTIC';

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
const DEFAULT_GROQ_MODEL = 'llama-3.3-70b-versatile';
const DEFAULT_OPENAI_MODEL = 'gpt-4o-mini';
const BUYER_VERDICT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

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

function extractJsonObjectText(raw: string): string {
  const trimmed = String(raw || '').trim();
  if (!trimmed) return '{}';
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  if (fenced?.[1]) return fenced[1].trim();
  return trimmed;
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

  constructor(config: OpenAICompatibleProviderConfig) {
    this.config = config;
    this.providerName = config.providerName;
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

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), this.config.timeoutMs ?? 12_000);
    let response: Response;
    try {
      this.usedToday += 1;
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
        body: JSON.stringify({
          model: requestedModel,
          temperature: 0.2,
          max_tokens: 320,
          response_format: { type: 'json_object' },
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
        })
      });
    } catch (networkErr: any) {
      const msg = redactSecret(networkErr?.message || 'NETWORK_ERROR', key).slice(0, 200);
      this.lastStatus = 0;
      this.lastError = msg;
      throw new Error(`[${this.config.providerId}] ${msg}`);
    } finally {
      clearTimeout(timeout);
    }

    const completionTimestamp = new Date().toISOString();
    const latencyMs = Date.now() - startedMs;
    this.lastStatus = response.status;

    if (!response.ok) {
      const bodyText = redactSecret(await response.text().catch(() => ''), key).slice(0, 240);
      this.lastError = `HTTP ${response.status}: ${bodyText}`;
      const isCircuitTrigger =
        response.status === 401 ||
        response.status === 402 ||
        response.status === 403 ||
        response.status === 429 ||
        /insufficient_quota|rate_limit|invalid_api_key/i.test(bodyText);
      if (isCircuitTrigger) {
        this.circuitOpen = true;
        this.circuitReason =
          response.status === 429 || /insufficient_quota/i.test(bodyText)
            ? `HTTP_${response.status}_QUOTA_OR_RATE_LIMIT`
            : `HTTP_${response.status}_AUTH_BLOCKED`;
        this.circuitOpenKeyDigest = keyMarker;
      }
      const err = new Error(`[${this.config.providerId}] HTTP ${response.status}: ${bodyText}`);
      (err as any).status = response.status;
      (err as any).circuitOpened = isCircuitTrigger;
      throw err;
    }

    const payload = (await response.json()) as any;
    const rawContent = payload?.choices?.[0]?.message?.content || '{}';
    const jsonText = extractJsonObjectText(rawContent);
    const parsedData = JSON.parse(jsonText) as T;

    this.lastError = null;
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
      retryCount: 0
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
  }

  public static getInstance(): FreeMultiLlmRouter {
    if (!FreeMultiLlmRouter.instance) {
      FreeMultiLlmRouter.instance = new FreeMultiLlmRouter();
    }
    return FreeMultiLlmRouter.instance;
  }

  public static resetForTesting(): void {
    const inst = FreeMultiLlmRouter.getInstance();
    inst.groqProvider.resetForTesting();
    inst.openRouterProvider.resetForTesting();
    inst.openAiOptionalProvider.resetForTesting();
  }

  public getProviderStatuses(env: NodeJS.ProcessEnv = process.env): {
    fallbackOrder: FreeLlmProviderId[];
    providers: Record<FreeLlmProviderId, LlmProviderStatusSnapshot>;
  } {
    const geminiDiag = getGeminiKeyDiagnostics(env);
    const geminiHealth = GeminiProvider.getHealthStatus();
    return {
      fallbackOrder: ['GEMINI_FREE', 'GROQ_FREE', 'OPENROUTER_FREE', 'OPENAI_OPTIONAL', 'DETERMINISTIC'],
      providers: {
        GEMINI_FREE: {
          providerId: 'GEMINI_FREE',
          configured: geminiDiag.configured,
          enabled: geminiDiag.configured && geminiDiag.formatValid && geminiHealth.state !== 'BLOCKED_KEY_INVALID' && geminiHealth.state !== 'UNAVAILABLE',
          model: GeminiProvider.getModelName(),
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          usedToday: 0,
          dailyCap: 5,
          circuitOpen: geminiHealth.state === 'BLOCKED_KEY_INVALID' || geminiHealth.state === 'UNAVAILABLE',
          circuitReason: geminiHealth.reason || null,
          lastStatus: null,
          lastError: geminiHealth.reason || null
        },
        GROQ_FREE: this.groqProvider.getStatusSnapshot(env),
        OPENROUTER_FREE: this.openRouterProvider.getStatusSnapshot(env),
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
    }
  ): Promise<{
    providerUsed: FreeLlmProviderId;
    attemptedProviders: FreeLlmProviderId[];
    response: ModelResponse<T>;
  }> {
    const attempted: FreeLlmProviderId[] = [];
    const env = process.env;

    // 1. Gemini Free (only if configured and format-valid and not blocked/unavailable)
    const gemDiag = getGeminiKeyDiagnostics(env);
    const gemHealth = GeminiProvider.getHealthStatus();
    if (
      gemDiag.configured &&
      gemDiag.formatValid &&
      gemHealth.state !== 'BLOCKED_KEY_INVALID' &&
      gemHealth.state !== 'UNAVAILABLE'
    ) {
      attempted.push('GEMINI_FREE');
      try {
        const res = await new GeminiProvider().generateStructured<T>(options);
        if (res.executionType === 'LLM') {
          return { providerUsed: 'GEMINI_FREE', attemptedProviders: attempted, response: res };
        }
      } catch {
        // Fall through cleanly to Groq Free
      }
    }

    // 2. Groq Free (50/day)
    if (this.groqProvider.isEnabled(env)) {
      attempted.push('GROQ_FREE');
      try {
        const res = await this.groqProvider.generateStructured<T>(options);
        return { providerUsed: 'GROQ_FREE', attemptedProviders: attempted, response: res };
      } catch {
        // Fall through cleanly to OpenRouter Free
      }
    }

    // 3. OpenRouter Free (strict :free models only, 25/day)
    if (this.openRouterProvider.isEnabled(env)) {
      attempted.push('OPENROUTER_FREE');
      try {
        const res = await this.openRouterProvider.generateStructured<T>(options);
        return { providerUsed: 'OPENROUTER_FREE', attemptedProviders: attempted, response: res };
      } catch {
        // Fall through cleanly to OpenAI optional / deterministic
      }
    }

    // 4. Optional OpenAI (strictly requires OPENAI_API_KEY + OPENAI_ALLOW_LIVE=true, 10/day)
    if (this.openAiOptionalProvider.isEnabled(env)) {
      attempted.push('OPENAI_OPTIONAL');
      try {
        const res = await this.openAiOptionalProvider.generateStructured<T>(options);
        return { providerUsed: 'OPENAI_OPTIONAL', attemptedProviders: attempted, response: res };
      } catch {
        // Fall through cleanly to deterministic fallback
      }
    }

    // 5. Deterministic non-LLM fallback (never fails, zero external cost)
    attempted.push('DETERMINISTIC');
    const data = options.deterministicFallback();
    const now = new Date().toISOString();
    return {
      providerUsed: 'DETERMINISTIC',
      attemptedProviders: attempted,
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
          provider: 'deterministic',
          model: 'deterministic-facts-v1',
          agentId: options.agentId,
          agentVersion: options.strategyVersion || 1,
          thinkingLevel: options.thinkingLevel || 'low',
          requestTimestamp: now,
          completionTimestamp: now,
          latencyMs: 0,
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
    };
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
}): Promise<BuyerVerdictResult> {
  const slug = String(input.slug || '').trim().toLowerCase();
  const cachedMap = await getCachedBuyerVerdictsMap([slug]);
  const existing = cachedMap.get(slug);
  if (existing) return existing;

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

  const verdict: BuyerVerdictResult = {
    buyIf: sanitizeVerdictSentence(res.response.data?.buyIf, deterministic.buyIf),
    skipIf: sanitizeVerdictSentence(res.response.data?.skipIf, deterministic.skipIf),
    source: res.providerUsed,
    model: res.response.model,
    cached: false,
    generatedAt: new Date().toISOString()
  };

  // Persist to D1 `durable_events` for 7-day caching so subsequent page renders cost 0 LLM calls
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

  return verdict;
}
