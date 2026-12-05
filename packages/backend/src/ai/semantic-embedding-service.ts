import { GoogleGenAI } from '@google/genai';
import { isPlaceholderCredential } from '../config/env.js';

export interface SemanticSearchCandidate {
  id: string;
  kind: 'failure' | 'success' | 'decision' | 'improvement';
  title: string;
  text: string;
  metadata?: Record<string, any>;
}

export interface SemanticSearchMatch {
  id: string;
  kind: SemanticSearchCandidate['kind'];
  title: string;
  text: string;
  similarity: number;
  metadata?: Record<string, any>;
}

export interface SemanticSearchResult {
  ok: boolean;
  status?: 'OK' | 'UNAVAILABLE' | 'ERROR';
  model: 'gemini-embedding-2';
  query: string;
  totalCandidates: number;
  matches: SemanticSearchMatch[];
  error?: string;
  failureFingerprint?: string;
  statusCode?: number;
}

export function cosineSimilarity(a: number[], b: number[]): number {
  if (!Array.isArray(a) || !Array.isArray(b) || a.length === 0 || a.length !== b.length) {
    return 0;
  }
  let dot = 0;
  let normA = 0;
  let normB = 0;
  for (let i = 0; i < a.length; i++) {
    const va = Number(a[i]) || 0;
    const vb = Number(b[i]) || 0;
    dot += va * vb;
    normA += va * va;
    normB += vb * vb;
  }
  if (normA <= 0 || normB <= 0) return 0;
  return Math.round((dot / (Math.sqrt(normA) * Math.sqrt(normB))) * 10000) / 10000;
}

function createServerGeminiClient(): GoogleGenAI | null {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey || isPlaceholderCredential(apiKey)) {
    return null;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build'
      }
    }
  });
}

/**
 * Server-side semantic & multimodal similarity matching via `gemini-embedding-2`
 * (`ai.models.embedContent`) with exact cosine similarity ranking.
 * Never fabricates scores when GEMINI_API_KEY is missing or upstream fails.
 */
export async function rankCandidatesWithGeminiEmbeddings(input: {
  query: string;
  inlineMedia?: { data: string; mimeType: string };
  candidates: SemanticSearchCandidate[];
  topK?: number;
  embedFn?: (contents: any[]) => Promise<number[][]>;
}): Promise<SemanticSearchResult> {
  const cleanQuery = String(input.query || '').trim();
  const hasMedia = Boolean(input.inlineMedia?.data && input.inlineMedia?.mimeType);
  if (!cleanQuery && !hasMedia) {
    return {
      ok: false,
      model: 'gemini-embedding-2',
      query: cleanQuery,
      totalCandidates: input.candidates.length,
      matches: [],
      error: 'QUERY_OR_MEDIA_REQUIRED',
      statusCode: 400
    };
  }

  const cappedCandidates = input.candidates.slice(0, 40);
  if (cappedCandidates.length === 0) {
    return {
      ok: true,
      model: 'gemini-embedding-2',
      query: cleanQuery,
      totalCandidates: 0,
      matches: []
    };
  }

  const queryContent: any = hasMedia
    ? {
        parts: [
          ...(cleanQuery ? [{ text: cleanQuery }] : []),
          {
            inlineData: {
              data: input.inlineMedia!.data,
              mimeType: input.inlineMedia!.mimeType
            }
          }
        ]
      }
    : cleanQuery;

  const contents = [queryContent, ...cappedCandidates.map((c) => `${c.title}: ${c.text}`.slice(0, 1200))];

  try {
    let vectors: number[][];
    if (input.embedFn) {
      vectors = await input.embedFn(contents);
    } else {
      const ai = createServerGeminiClient();
      if (!ai) {
        return {
          ok: false,
          model: 'gemini-embedding-2',
          query: cleanQuery,
          totalCandidates: cappedCandidates.length,
          matches: [],
          error: 'GEMINI_API_KEY_NOT_CONFIGURED: Configure GEMINI_API_KEY in Settings > Secrets to run gemini-embedding-2 semantic matching.',
          statusCode: 503
        };
      }

      const result = await ai.models.embedContent({
        model: 'gemini-embedding-2',
        contents
      });

      vectors = (result.embeddings || []).map((e: { values?: number[] }) =>
        Array.isArray(e?.values) ? e.values : []
      );
    }

    const queryVec = vectors[0];
    if (!queryVec || queryVec.length === 0) {
      return {
        ok: false,
        model: 'gemini-embedding-2',
        query: cleanQuery,
        totalCandidates: cappedCandidates.length,
        matches: [],
        error: 'EMBEDDING_VECTOR_EMPTY',
        statusCode: 502
      };
    }

    const scored: SemanticSearchMatch[] = cappedCandidates
      .map((cand, idx) => ({
        id: cand.id,
        kind: cand.kind,
        title: cand.title,
        text: cand.text,
        similarity: cosineSimilarity(queryVec, vectors[idx + 1] || []),
        metadata: cand.metadata
      }))
      .sort((a, b) => b.similarity - a.similarity);

    // Advance GeminiProvider health state on verified execution without extra probes
    try {
      const { GeminiProvider } = await import('./gemini-provider.js');
      GeminiProvider.recordExternalExecutionSuccess();
    } catch {}

    const topK = Math.min(20, Math.max(1, Math.round(Number(input.topK || 8))));
    return {
      ok: true,
      model: 'gemini-embedding-2',
      query: cleanQuery,
      totalCandidates: cappedCandidates.length,
      matches: scored.slice(0, topK)
    };
  } catch (err: any) {
    const rawMsg = String(err?.message || 'GEMINI_EMBEDDING_ERROR');
    const explicitStatus = Number(err?.status || err?.statusCode || 0);
    const isAuthErr = /API_KEY_INVALID|API key not valid|INVALID_API_KEY|PERMISSION_DENIED|\b401\b|\b403\b/i.test(rawMsg);
    const isPayment402 = explicitStatus === 402 || /\b402\b|PAYMENT_REQUIRED|BILLING_NOT_ACTIVE|billing.*depleted/i.test(rawMsg);
    const isQuotaErr = isPayment402 || explicitStatus === 429 || /\b429\b|RESOURCE_EXHAUSTED|QUOTA_EXHAUSTED|quota/i.test(rawMsg);
    const statusCode = isAuthErr ? 401 : isPayment402 ? 402 : isQuotaErr ? 429 : 502;

    let failureFingerprint = `GEMINI_HTTP_${statusCode}:${isAuthErr ? 'API_KEY_INVALID' : isQuotaErr ? 'RESOURCE_EXHAUSTED' : 'ERROR'}:gemini-embedding-2`;
    try {
      const { GeminiProvider } = await import('./gemini-provider.js');
      failureFingerprint = GeminiProvider.recordExternalExecutionFailure(rawMsg, statusCode, 'gemini-embedding-2');
    } catch {}

    if (isAuthErr || isQuotaErr) {
      try {
        const { UnifiedQuotaService } = await import('../quota/unified-quota-service.js');
        await UnifiedQuotaService.getInstance().recordGeminiQuotaGuardExecution({
          success: false,
          model: 'gemini-embedding-2',
          error: rawMsg,
          isAuthError: isAuthErr,
          isQuotaExhausted: isQuotaErr,
          isUnavailable: !isAuthErr && isQuotaErr,
          statusCode,
          failureFingerprint
        });
      } catch {}
      try {
        const { AutonomousLearningEngine } = await import('../audit/autonomous-learning-engine.js');
        await AutonomousLearningEngine.getInstance().recordFailure({
          workflow: 'gemini_embedding_2',
          subsystem: 'ai_providers',
          errorClass: isAuthErr ? 'API_KEY_INVALID' : isPayment402 ? 'GEMINI_402_UNAVAILABLE' : 'GEMINI_429_UNAVAILABLE',
          rootCause: `${failureFingerprint} | ${rawMsg.slice(0, 200)}`,
          message: rawMsg.slice(0, 360),
          severity: isAuthErr ? 'CRITICAL' : 'HIGH',
          errorFingerprint: failureFingerprint
        });
      } catch {}
    }

    return {
      ok: false,
      status: !isAuthErr && isQuotaErr ? 'UNAVAILABLE' : 'ERROR',
      model: 'gemini-embedding-2',
      query: cleanQuery,
      totalCandidates: cappedCandidates.length,
      matches: [],
      error: rawMsg,
      failureFingerprint,
      statusCode
    };
  }
}
