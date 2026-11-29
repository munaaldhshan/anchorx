// Stable identity of a reviewable question, so missing it again updates the
// existing queue entry instead of adding a duplicate.
//
//   1. A source question id when one exists:   quizq:<quiz question ObjectId>
//      (ids survive quiz retakes; the review item keeps its own copy of the
//      text, so it stays usable if the quiz is deleted).
//   2. Otherwise a deterministic content fingerprint (for future sources
//      such as RAG-generated questions without durable ids):
//        fp:<first 32 hex of sha256(normalize(prompt) + U+241F + normalize(answer))>
//      normalize = Unicode NFKC, lower-case, collapse whitespace, trim.
import { createHash } from 'node:crypto';

export function normalizeText(s) {
  return String(s ?? '').normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim();
}

export function contentFingerprint(prompt, answer) {
  return createHash('sha256').update(`${normalizeText(prompt)}␟${normalizeText(answer)}`).digest('hex').slice(0, 32);
}

/** @param src { questionId?, prompt, answer } */
export function questionKeyFor(src) {
  if (src?.questionId) return `quizq:${String(src.questionId)}`;
  return `fp:${contentFingerprint(src?.prompt, src?.answer)}`;
}
