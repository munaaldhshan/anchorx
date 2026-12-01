// Meaning vectors (embeddings) with the Gemini embedding API.
//
//   GEMINI_EMBEDDING_MODEL  default gemini-embedding-001
//   EMBEDDING_DIMS          default 768 (must match the Atlas index)
//
// Documents and questions use different task types (RETRIEVAL_DOCUMENT /
// RETRIEVAL_QUERY), as the API recommends for search. Vectors are scaled to
// unit length, so cosine similarity is a plain dot product.
//
// Each batch call counts once against the user's AI_DAILY_LIMIT. Without
// GEMINI_API_KEY, over the limit, or on an API error, the result is null and
// search falls back to keywords.
import { reserveUserCall, recordUserTokens } from '../../llm/userQuota.js';
import logger from '../../utils/logger.js';

export const EMBED_BATCH = 100;          // API maximum per batch request
const EMBED_TIMEOUT_MS = 60_000;

const baseUrl = () => (process.env.GEMINI_BASE_URL || 'https://generativelanguage.googleapis.com/v1beta').replace(/\/$/, '');
export const embeddingModel = () => process.env.GEMINI_EMBEDDING_MODEL || 'gemini-embedding-001';
export const embeddingDims = () => Number(process.env.EMBEDDING_DIMS) || 768;
export const isEmbeddingAvailable = () => Boolean(process.env.GEMINI_API_KEY);

export function normalize(v) {
  let n = 0;
  for (const x of v) n += x * x;
  n = Math.sqrt(n);
  return n > 0 ? v.map(x => x / n) : v;
}

export function dot(a, b) {
  let s = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) s += a[i] * b[i];
  return s;
}

async function embedBatch(texts, taskType, { userId, log }) {
  if (userId && !(await reserveUserCall(userId, 'study_embed', log))) {
    log.info({ userId: String(userId) }, '[study] embeddings skipped: daily AI limit reached');
    return null;
  }
  const model = embeddingModel();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), EMBED_TIMEOUT_MS);
  try {
    const res = await fetch(`${baseUrl()}/models/${encodeURIComponent(model)}:batchEmbedContents`, {
      method: 'POST',
      signal: controller.signal,
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': process.env.GEMINI_API_KEY },
      body: JSON.stringify({
        requests: texts.map(text => ({
          model: `models/${model}`,
          content: { parts: [{ text }] },
          taskType,
          outputDimensionality: embeddingDims(),
        })),
      }),
    });
    if (!res.ok) {
      log.warn({ status: res.status, model }, '[study] embedding request failed');
      return null;
    }
    const data = await res.json();
    const vectors = (data?.embeddings ?? []).map(e => e?.values);
    if (vectors.length !== texts.length || vectors.some(v => !Array.isArray(v) || v.length !== embeddingDims())) {
      log.warn({ model, got: vectors.length, want: texts.length }, '[study] embedding response malformed');
      return null;
    }
    // ~4 characters per token; the batch API doesn't report usage.
    if (userId) await recordUserTokens(userId, { inputTokens: Math.ceil(texts.join('').length / 4), outputTokens: 0 }, log);
    return vectors.map(normalize);
  } catch (err) {
    log.warn({ err: err.message, model }, '[study] embedding call failed');
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Embed many texts. Returns an array aligned with `texts`: a vector, or null
 * where that batch failed (so the caller can keep partial results).
 */
export async function embedDocuments(texts, { userId, log = logger } = {}) {
  const out = new Array(texts.length).fill(null);
  if (!isEmbeddingAvailable()) return out;
  for (let i = 0; i < texts.length; i += EMBED_BATCH) {
    const vectors = await embedBatch(texts.slice(i, i + EMBED_BATCH), 'RETRIEVAL_DOCUMENT', { userId, log });
    if (!vectors) break;   // limit reached or API down: stop, keep what we have
    vectors.forEach((v, j) => { out[i + j] = v; });
  }
  return out;
}

/** Embed one search question, or null. */
export async function embedQuery(text, { userId, log = logger } = {}) {
  if (!isEmbeddingAvailable()) return null;
  const vectors = await embedBatch([text], 'RETRIEVAL_QUERY', { userId, log });
  return vectors?.[0] ?? null;
}
