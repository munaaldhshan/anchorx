// Split page text into RAG chunks.
//
// Size is measured in characters (~4 characters per token for English):
// target ≈ 600 tokens, with ≈ 15% overlap so a sentence cut at a boundary
// still appears whole in one chunk. Chunks never cross pages, so each one
// cites exactly one page. Cuts prefer paragraph, then sentence, then word
// boundaries.

export const CHUNK_CHARS   = 2400;   // ≈ 600 tokens
export const OVERLAP_CHARS = 360;    // ≈ 15%
export const MIN_CHUNK_CHARS = 20;

/** Best cut position in text[start, max]: paragraph > sentence > word. */
function cutPoint(text, start, max) {
  const window = text.slice(start, max);
  const floor = Math.floor(window.length * 0.5);   // don't make tiny chunks
  for (const re of [/\n\n/g, /[.!?]\s/g, /\s/g]) {
    let best = -1;
    for (const m of window.matchAll(re)) if (m.index >= floor) best = m.index + m[0].length;
    if (best > 0) return start + best;
  }
  return max;
}

/** Chunks of one page's text: [{ text }]. */
export function chunkPageText(text, { size = CHUNK_CHARS, overlap = OVERLAP_CHARS } = {}) {
  const t = String(text ?? '').trim();
  if (t.length < MIN_CHUNK_CHARS) return t ? [t] : [];
  if (t.length <= size) return [t];
  const out = [];
  let start = 0;
  while (start < t.length) {
    const end = start + size >= t.length ? t.length : cutPoint(t, start, start + size);
    const piece = t.slice(start, end).trim();
    if (piece) out.push(piece);
    if (end >= t.length) break;
    // Next chunk starts `overlap` characters back, on a word boundary.
    let next = Math.max(end - overlap, start + 1);
    const space = t.indexOf(' ', next);
    if (space !== -1 && space < end) next = space + 1;
    start = next;
  }
  return out;
}

/**
 * Chunks for a whole material.
 * @param pages [{ page, text }]
 * @returns [{ page, chunkIndex, text }]
 */
export function chunkPages(pages, opts) {
  const out = [];
  for (const p of [...pages].sort((a, b) => a.page - b.page)) {
    for (const text of chunkPageText(p.text, opts)) out.push({ page: p.page, chunkIndex: out.length, text });
  }
  return out;
}
