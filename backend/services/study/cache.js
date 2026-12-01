// Answer cache for the study assistant: the same (or a very similar)
// question in the same course, with the same notes and preferences, gets the
// saved answer — no search and no answer generation (0 answer tokens).
//
//   1. exact match  — normalized question text (hash). Costs nothing.
//   2. similar match — cosine ≥ SIMILAR_MIN between question vectors. Costs
//      one embedding call, which the search would need anyway.
//
// Stale entries are never served: the lookup requires the course's current
// materialsVersion (bumped on every upload/delete) and the same prefsKey.
import crypto from 'node:crypto';
import StudyAnswerCache, { CACHE_TTL_DAYS } from '../../models/StudyAnswerCache.js';
import { dot } from './embeddings.js';

export const SIMILAR_MIN = 0.95;
const MAX_SIMILAR_SCAN = 500;

/** Lower case, no punctuation, single spaces: "What IS normalization??" → "what is normalization". */
export function normalizeQuestion(q) {
  return String(q ?? '').toLowerCase().replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
}
export const questionHash = (q) => crypto.createHash('sha256').update(normalizeQuestion(q)).digest('hex');

const valid = (userId, courseId, materialsVersion, prefsKey) => ({
  userId, courseId, materialsVersion, prefsKey: prefsKey ?? '', expiresAt: { $gt: new Date() },
});

async function hit(entry) {
  await StudyAnswerCache.updateOne({ _id: entry._id }, { $inc: { hits: 1 } });
  return { ...entry.answer, cacheMatch: entry.match };
}

/** Exact-text lookup. */
export async function lookupExact({ userId, courseId, materialsVersion, prefsKey, question }) {
  const entry = await StudyAnswerCache.findOne({ ...valid(userId, courseId, materialsVersion, prefsKey), questionHash: questionHash(question) }).lean();
  return entry ? hit({ ...entry, match: 'exact' }) : null;
}

/** Similar-question lookup with a precomputed question vector. */
export async function lookupSimilar({ userId, courseId, materialsVersion, prefsKey, vector }) {
  if (!vector) return null;
  const entries = await StudyAnswerCache.find({ ...valid(userId, courseId, materialsVersion, prefsKey), embedding: { $exists: true } })
    .sort({ updatedAt: -1 }).limit(MAX_SIMILAR_SCAN).lean();
  let best = null;
  for (const e of entries) {
    const s = dot(vector, e.embedding);
    if (s >= SIMILAR_MIN && (!best || s > best.s)) best = { e, s };
  }
  return best ? hit({ ...best.e, match: 'similar' }) : null;
}

export async function storeAnswer({ userId, courseId, materialsVersion, prefsKey, question, vector, answer }) {
  await StudyAnswerCache.findOneAndUpdate(
    { userId, courseId, materialsVersion, prefsKey: prefsKey ?? '', questionHash: questionHash(question) },
    { $set: {
      question: question.slice(0, 500),
      ...(vector ? { embedding: vector } : {}),
      answer: { status: answer.status, text: answer.text, citations: answer.citations ?? [] },
      expiresAt: new Date(Date.now() + CACHE_TTL_DAYS * 86_400_000),
    } },
    { upsert: true },
  );
}
