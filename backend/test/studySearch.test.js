// RAG Step 2: chunking, embeddings and course search.
// Gemini is faked via fetch: embeddings are bag-of-words vectors, so texts
// that share words are "close in meaning" — enough to test ranking, the
// threshold, scoping and fallbacks without credentials.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import MaterialChunk from '../models/MaterialChunk.js';
import StudyMaterial from '../models/StudyMaterial.js';
import { makePdf } from './helpers/makePdf.js';
import { chunkPageText, chunkPages, CHUNK_CHARS } from '../services/study/chunker.js';
import { terms, keywordScore } from '../services/study/search.js';

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);
const app = createApp();

const DIMS = 768;
function fakeVector(text) {
  const v = new Array(DIMS).fill(0);
  for (const w of terms(text)) {
    let h = 0;
    for (const ch of w) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
    v[h % DIMS] += 1;
  }
  return v;
}
const embedCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).includes(':batchEmbedContents'));

beforeEach(() => {
  fetchMock.mockReset();
  for (const k of ['GEMINI_API_KEY', 'AI_DAILY_LIMIT', 'STUDY_VECTOR_SEARCH']) delete process.env[k];
  process.env.STUDY_MIN_SIMILARITY = '0.2';   // fake vectors are coarser than real ones
  fetchMock.mockImplementation(async (url, opts) => {
    const body = JSON.parse(opts.body);
    if (String(url).includes(':batchEmbedContents')) {
      return { ok: true, status: 200, json: async () => ({ embeddings: body.requests.map(r => ({ values: fakeVector(r.content.parts[0].text) })) }) };
    }
    // OCR: nothing readable
    return { ok: true, status: 200, json: async () => ({ candidates: [{ content: { parts: [{ text: '{"pages":[]}' }] } }] }) };
  });
});

let seq = 0;
async function makeUser() {
  const reg = await request(app).post('/api/auth/register')
    .send({ name: 'Search User', email: `search-${seq++}@example.test`, password: 'sup3rsecret' });
  return { token: reg.body.accessToken, userId: reg.body.user.id };
}
const authed = (method, url, token) => request(app)[method](url).set('Authorization', `Bearer ${token}`);
async function makeCourse(token, name = 'Databases') {
  return (await authed('post', '/api/study/courses', token).send({ name })).body.course;
}
async function uploadReady(token, courseId, pages, filename = 'lecture.pdf') {
  const up = await authed('post', `/api/study/courses/${courseId}/materials`, token).attach('file', makePdf(pages), filename);
  for (let i = 0; i < 100; i++) {
    const r = await authed('get', `/api/study/materials/${up.body.material.id}`, token);
    if (r.body.material.status !== 'PROCESSING') return r.body.material;
    await new Promise(res => setTimeout(res, 50));
  }
  throw new Error('still processing');
}
const search = (token, courseId, query, extra = {}) =>
  authed('post', `/api/study/courses/${courseId}/search`, token).send({ query, ...extra });

const LECTURE = [
  'Normalization removes redundancy from database tables. First normal form requires atomic values in every column.',
  '',
  'Joins combine rows from two tables. An inner join keeps matching rows; a left join keeps every row of the left table.',
];

// ─── Chunking ────────────────────────────────────────────────────────────────
describe('chunking', () => {
  it('keeps short pages whole and never crosses pages', () => {
    const out = chunkPages([{ page: 2, text: 'Joins combine rows.' }, { page: 1, text: 'Normalization basics.' }]);
    expect(out).toEqual([
      { page: 1, chunkIndex: 0, text: 'Normalization basics.' },
      { page: 2, chunkIndex: 1, text: 'Joins combine rows.' },
    ]);
  });

  it('splits long pages into overlapping chunks within the size limit', () => {
    const long = Array.from({ length: 150 }, (_, i) => `Sentence ${i} explains one database idea.`).join(' ');
    const chunks = chunkPageText(long);
    expect(chunks.length).toBeGreaterThan(2);
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(CHUNK_CHARS);
    // Overlap: the start of each chunk appears at the end of the previous one.
    for (let i = 1; i < chunks.length; i++) expect(chunks[i - 1]).toContain(chunks[i].split(' ').slice(0, 3).join(' '));
    // Nothing lost: every sentence is in some chunk.
    for (let i = 0; i < 150; i += 37) expect(chunks.some(c => c.includes(`Sentence ${i} `))).toBe(true);
  });

  it('scores keyword overlap with light stemming', () => {
    expect(terms('What is NORMALIZATION?')).toEqual(['normalization']);
    expect(keywordScore(['normalization', 'forms'], 'Normal forms reduce redundancy')).toBe(1);   // "normal…" ~ normalization
    expect(keywordScore(['photosynthesis'], 'Normal forms reduce redundancy')).toBe(0);
  });
});

// ─── Search ──────────────────────────────────────────────────────────────────
describe('course search', () => {
  it('indexes uploads (chunks + embeddings) and finds the right page', async () => {
    process.env.GEMINI_API_KEY = 'gk';
    const u = await makeUser();
    const c = await makeCourse(u.token);
    const m = await uploadReady(u.token, c.id, LECTURE);
    expect(m).toMatchObject({ status: 'READY', chunkCount: 2, embeddedChunks: 2 });
    expect(embedCalls()).toHaveLength(1);
    expect(JSON.parse(embedCalls()[0][1].body).requests[0]).toMatchObject({ taskType: 'RETRIEVAL_DOCUMENT', outputDimensionality: 768 });

    const r = await search(u.token, c.id, 'What is normalization?');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ found: true, mode: 'hybrid' });
    expect(r.body.results[0]).toMatchObject({ page: 1, fileName: 'lecture.pdf', materialId: m.id });
    expect(r.body.results[0].text).toContain('Normalization');
    expect(JSON.parse(embedCalls().at(-1)[1].body).requests[0].taskType).toBe('RETRIEVAL_QUERY');

    const joins = await search(u.token, c.id, 'left join vs inner join');
    expect(joins.body.results[0].page).toBe(3);
  });

  it('says not found when nothing in the notes is close enough', async () => {
    process.env.GEMINI_API_KEY = 'gk';
    const u = await makeUser();
    const c = await makeCourse(u.token);
    await uploadReady(u.token, c.id, LECTURE);
    const r = await search(u.token, c.id, 'How does photosynthesis work in plants?');
    expect(r.body).toEqual({ found: false, mode: 'hybrid', results: [] });
  });

  it('falls back to keyword search without embeddings', async () => {
    const u = await makeUser();
    const c = await makeCourse(u.token);
    const m = await uploadReady(u.token, c.id, LECTURE);
    expect(m).toMatchObject({ chunkCount: 2, embeddedChunks: 0 });
    expect(fetchMock).not.toHaveBeenCalled();

    const r = await search(u.token, c.id, 'normalization');
    expect(r.body).toMatchObject({ found: true, mode: 'keyword' });
    expect(r.body.results[0].page).toBe(1);
    expect((await search(u.token, c.id, 'photosynthesis')).body.found).toBe(false);
  });

  it('embeds chunks that were saved without vectors on the next search', async () => {
    const u = await makeUser();
    const c = await makeCourse(u.token);
    const m = await uploadReady(u.token, c.id, LECTURE);          // no key → no vectors
    process.env.GEMINI_API_KEY = 'gk';
    const r = await search(u.token, c.id, 'normalization');
    expect(r.body.mode).toBe('hybrid');
    expect(await MaterialChunk.countDocuments({ materialId: m.id, embedding: { $exists: true } })).toBe(2);
    expect((await StudyMaterial.findById(m.id)).embeddedChunks).toBe(2);
  });

  it('returns at most 2 chunks from one page so results cover more of the notes', async () => {
    process.env.GEMINI_API_KEY = 'gk';
    const u = await makeUser();
    const c = await makeCourse(u.token);
    const longPage = Array.from({ length: 160 }, (_, i) => `Normalization rule ${i} removes redundancy from tables.`).join(' ');
    await uploadReady(u.token, c.id, [longPage, 'Normalization summary: normal forms remove redundancy.']);
    const r = await search(u.token, c.id, 'normalization redundancy', { limit: 5 });
    const perPage = r.body.results.reduce((m, x) => ({ ...m, [x.page]: (m[x.page] ?? 0) + 1 }), {});
    expect(perPage[1]).toBeLessThanOrEqual(2);
    expect(perPage[2]).toBe(1);
  });

  it('only searches the asked course, and only the owner\'s courses', async () => {
    const a = await makeUser();
    const b = await makeUser();
    const db = await makeCourse(a.token, 'Databases');
    const bio = await makeCourse(a.token, 'Biology');
    await uploadReady(a.token, bio.id, ['Photosynthesis turns light into chemical energy in plants.']);
    await uploadReady(a.token, db.id, LECTURE);

    expect((await search(a.token, db.id, 'photosynthesis')).body.found).toBe(false);
    expect((await search(a.token, bio.id, 'photosynthesis')).body.found).toBe(true);
    expect((await search(b.token, db.id, 'normalization')).status).toBe(404);
  });

  it('deleting a material removes its search chunks', async () => {
    const u = await makeUser();
    const c = await makeCourse(u.token);
    const m = await uploadReady(u.token, c.id, LECTURE);
    expect(await MaterialChunk.countDocuments({ materialId: m.id })).toBe(2);
    await authed('delete', `/api/study/materials/${m.id}`, u.token);
    expect(await MaterialChunk.countDocuments({ materialId: m.id })).toBe(0);
    expect((await search(u.token, c.id, 'normalization')).body.found).toBe(false);
  });

  it('validates the query', async () => {
    const u = await makeUser();
    const c = await makeCourse(u.token);
    expect((await search(u.token, c.id, '')).status).toBe(400);
    expect((await search(u.token, c.id, 'x'.repeat(501))).status).toBe(400);
    expect((await search(u.token, c.id, 'ok', { limit: 50 })).status).toBe(400);
  });
});
