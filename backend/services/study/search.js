// RAG retrieval: find the parts of a course's materials that answer a question.
//
//   question → meaning vector (Gemini RETRIEVAL_QUERY)
//            → candidates: Atlas $vectorSearch (STUDY_VECTOR_SEARCH=atlas) or a
//              local scan of the course's chunks (default; also tests/dev)
//            → hybrid score = 0.85 × cosine + 0.15 × keyword overlap
//            → top 20 → rerank: at most 2 chunks per page → top 5
//            → threshold: nothing close enough → found: false
//
// Without embeddings (no key, daily limit, API down) it falls back to keyword
// search, so retrieval always works. Every query is filtered on the
// authenticated user's id AND the course id.
import mongoose from 'mongoose';
import MaterialChunk from '../../models/MaterialChunk.js';
import StudyMaterial from '../../models/StudyMaterial.js';
import { embedQuery, embedDocuments, dot, embeddingModel, isEmbeddingAvailable, EMBED_BATCH } from './embeddings.js';
import logger from '../../utils/logger.js';

export const TOP_K = 20;
export const FINAL_K = 5;
export const MAX_PER_PAGE = 2;
export const MAX_LOCAL_CHUNKS = 6000;
export const VECTOR_INDEX = 'material_chunk_vector';

const minSimilarity = () => Number(process.env.STUDY_MIN_SIMILARITY ?? 0.55);
const KEYWORD_MIN = 0.5;   // keyword-only hit: at least half of the question's words

const STOP = new Set(('a an the and or but of to in on at for from by with about as is are was were be been being '
  + 'what which who whom whose when where why how do does did can could should would will shall may might must '
  + 'this that these those it its i me my we our you your he she they them their there here than then so if not no '
  + 'explain define tell give show please describe summarize summarise summary notes note lecture lectures slides').split(' '));

/** Distinct meaningful words (lower case, any language, ≥ 2 chars). */
export function terms(text) {
  const words = String(text ?? '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return [...new Set(words.filter(w => w.length >= 2 && !STOP.has(w)))];
}

// Light English stemming: strip one common ending if a 4+ letter stem stays
// ("normalization" → "normal", "joins" → "join", "indexing" → "index").
const SUFFIXES = ['izations', 'ization', 'ations', 'ation', 'ments', 'ment', 'ings', 'ing', 'ies', 'es', 'ed', 'ly', 's'];
export function stem(word) {
  for (const s of SUFFIXES) {
    if (word.endsWith(s) && word.length - s.length >= 4) return word.slice(0, -s.length);
  }
  return word;
}

/** Share of the question's words found in the chunk (exact or same stem). */
export function keywordScore(queryTerms, chunkText) {
  if (!queryTerms.length) return 0;
  const words = terms(chunkText);
  const exact = new Set(words);
  const stems = new Set(words.map(stem));
  let hit = 0;
  for (const q of queryTerms) if (exact.has(q) || stems.has(stem(q))) hit++;
  return hit / queryTerms.length;
}

/** Embed chunks of this course that have no vector yet (one batch per search). */
export async function embedPendingChunks({ userId, courseId, log = logger }) {
  if (!isEmbeddingAvailable()) return 0;
  const pending = await MaterialChunk.find({ userId, courseId, embedding: { $exists: false } }, { text: 1, materialId: 1 })
    .limit(EMBED_BATCH).lean();
  if (!pending.length) return 0;
  const vectors = await embedDocuments(pending.map(c => c.text), { userId, log });
  const ops = pending.flatMap((c, i) => (vectors[i]
    ? [{ updateOne: { filter: { _id: c._id }, update: { $set: { embedding: vectors[i], embeddingModel: embeddingModel() } } } }]
    : []));
  if (ops.length) {
    await MaterialChunk.bulkWrite(ops);
    const byMaterial = new Map();
    pending.forEach((c, i) => { if (vectors[i]) byMaterial.set(String(c.materialId), (byMaterial.get(String(c.materialId)) ?? 0) + 1); });
    for (const [id, n] of byMaterial) await StudyMaterial.updateOne({ _id: id }, { $inc: { embeddedChunks: n } });
  }
  return ops.length;
}

async function atlasCandidates({ userId, courseId, vector }) {
  const rows = await MaterialChunk.aggregate([
    { $vectorSearch: {
      index: VECTOR_INDEX, path: 'embedding', queryVector: vector, numCandidates: TOP_K * 10, limit: TOP_K,
      filter: { userId: new mongoose.Types.ObjectId(String(userId)), courseId: new mongoose.Types.ObjectId(String(courseId)) },
    } },
    { $project: { text: 1, page: 1, materialId: 1, chunkIndex: 1, score: { $meta: 'vectorSearchScore' } } },
  ]);
  // Atlas cosine score is (1 + cos) / 2; turn it back into cosine.
  const vectorRows = rows.map(r => ({ ...r, similarity: 2 * r.score - 1 }));
  // Chunks without a vector are invisible to $vectorSearch: add them for keywords.
  const unembedded = await MaterialChunk.find({ userId, courseId, embedding: { $exists: false } }, { text: 1, page: 1, materialId: 1, chunkIndex: 1 })
    .limit(MAX_LOCAL_CHUNKS).lean();
  return [...vectorRows, ...unembedded.map(c => ({ ...c, similarity: null }))];
}

async function localCandidates({ userId, courseId, vector }) {
  const chunks = await MaterialChunk.find({ userId, courseId }, { text: 1, page: 1, materialId: 1, chunkIndex: 1, embedding: 1 })
    .limit(MAX_LOCAL_CHUNKS).lean();
  return chunks.map(c => ({ ...c, similarity: vector && c.embedding?.length ? dot(vector, c.embedding) : null }));
}

/**
 * @returns {{ found: boolean, mode: 'hybrid'|'keyword', results: Array<{ chunkId, materialId, fileName, page, text, score, similarity }> }}
 */
export async function searchCourse({ userId, courseId, query, limit = FINAL_K, log = logger, vector: given }) {
  await embedPendingChunks({ userId, courseId, log });
  // `vector` may be passed in (already computed for the cache check); null = keyword-only.
  const vector = given !== undefined ? given : await embedQuery(query, { userId, log });
  const qTerms = terms(query);

  let candidates;
  if (vector && process.env.STUDY_VECTOR_SEARCH === 'atlas') {
    try {
      candidates = await atlasCandidates({ userId, courseId, vector });
    } catch (err) {
      log.warn({ err: err.message }, '[study] Atlas vector search failed; using local search');
    }
  }
  candidates ??= await localCandidates({ userId, courseId, vector });

  const minSim = minSimilarity();
  const scored = candidates.map(c => {
    const kw = keywordScore(qTerms, c.text);
    const hasSim = typeof c.similarity === 'number';
    return {
      ...c, kw,
      score: hasSim ? 0.85 * c.similarity + 0.15 * kw : 0.7 * kw,   // semantic hits rank above keyword-only ones
      relevant: hasSim ? c.similarity >= minSim : kw >= KEYWORD_MIN,
    };
  }).filter(c => c.relevant)
    .sort((a, b) => b.score - a.score || a.chunkIndex - b.chunkIndex)
    .slice(0, TOP_K);

  // Rerank for coverage: at most MAX_PER_PAGE chunks from one page.
  const perPage = new Map();
  const picked = [];
  for (const c of scored) {
    const key = `${c.materialId}:${c.page}`;
    if ((perPage.get(key) ?? 0) >= MAX_PER_PAGE) continue;
    perPage.set(key, (perPage.get(key) ?? 0) + 1);
    picked.push(c);
    if (picked.length >= limit) break;
  }

  const names = Object.fromEntries((await StudyMaterial.find({ userId, _id: { $in: picked.map(c => c.materialId) } }, { fileName: 1 }).lean())
    .map(m => [String(m._id), m.fileName]));
  return {
    found: picked.length > 0,
    mode: vector ? 'hybrid' : 'keyword',
    results: picked.map(c => ({
      chunkId:    String(c._id),
      materialId: String(c.materialId),
      fileName:   names[String(c.materialId)] ?? null,
      page:       c.page,
      text:       c.text,
      score:      Math.round(c.score * 1000) / 1000,
      similarity: typeof c.similarity === 'number' ? Math.round(c.similarity * 1000) / 1000 : null,
    })),
  };
}
