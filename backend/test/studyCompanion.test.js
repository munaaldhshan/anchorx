// RAG Steps 3-6: answers with page citations, the answer cache, quizzes and
// flashcards, and learning memory ("My memory" API + inference + use).
// Gemini is faked via fetch: embeddings are bag-of-words vectors and the
// model replies come from queues chosen by the system prompt.
import { describe, it, expect, beforeEach, vi } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import UserMemory from '../models/UserMemory.js';
import StudyAnswerCache from '../models/StudyAnswerCache.js';
import MaterialChunk from '../models/MaterialChunk.js';
import StudyChat from '../models/StudyChat.js';
import ReviewItem from '../models/ReviewItem.js';
import { makePdf } from './helpers/makePdf.js';
import { terms } from '../services/study/search.js';
import { resetLimiters } from '../llm/rateLimiter.js';
import { answerProblem, renderAnswer } from '../services/study/answer.js';
import { normalizeQuestion, questionHash } from '../services/study/cache.js';
import { setProblem } from '../services/study/quiz.js';

const fetchMock = vi.fn();
vi.stubGlobal('fetch', fetchMock);
const app = createApp();

// ─── Fake Gemini ─────────────────────────────────────────────────────────────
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
let answerReplies = [];
let generalReplies = [];
const isGeneral = (s) => s.includes('notes do NOT cover');
let setReplies = [];
const take = (q, dflt) => (q.length > 1 ? q.shift() : (q[0] ?? dflt));
const geminiOk = (obj) => ({
  ok: true, status: 200, headers: { get: () => null },
  json: async () => ({
    candidates: [{ content: { parts: [{ text: typeof obj === 'string' ? obj : JSON.stringify(obj) }] }, finishReason: 'STOP' }],
    usageMetadata: { promptTokenCount: 10, candidatesTokenCount: 10 },
  }),
});
const systemOf = (opts) => JSON.parse(opts.body).systemInstruction?.parts?.[0]?.text ?? '';
const answerCalls = () => fetchMock.mock.calls.filter(([, o]) => systemOf(o).startsWith('You are a study assistant') && !isGeneral(systemOf(o)));
const generalCalls = () => fetchMock.mock.calls.filter(([, o]) => isGeneral(systemOf(o)));
const setCalls = () => fetchMock.mock.calls.filter(([, o]) => systemOf(o).startsWith('You write study material'));
const embedCalls = () => fetchMock.mock.calls.filter(([url]) => String(url).includes(':batchEmbedContents'));

beforeEach(() => {
  fetchMock.mockReset();
  resetLimiters();
  for (const k of ['LLM_API_KEY', 'LLM_PROVIDER', 'LLM_FALLBACKS', 'AI_DAILY_LIMIT', 'STUDY_VECTOR_SEARCH', 'LLM_MAX_RETRIES']) delete process.env[k];
  process.env.GEMINI_API_KEY = 'gk';
  process.env.LLM_MAX_RETRIES = '0';
  process.env.STUDY_MIN_SIMILARITY = '0.2';
  answerReplies = [];
  generalReplies = [];
  setReplies = [];
  fetchMock.mockImplementation(async (url, opts) => {
    const body = JSON.parse(opts.body);
    if (String(url).includes(':batchEmbedContents')) {
      return { ok: true, status: 200, json: async () => ({ embeddings: body.requests.map(r => ({ values: fakeVector(r.content.parts[0].text) })) }) };
    }
    const system = systemOf(opts);
    if (isGeneral(system)) return geminiOk(take(generalReplies, 'not json'));
    if (system.startsWith('You are a study assistant')) return geminiOk(take(answerReplies, { notFound: true, answer: '', citations: [] }));
    if (system.startsWith('You write study material')) return geminiOk(take(setReplies, { title: 'x', questions: [], cards: [] }));
    return geminiOk({ pages: [] });   // OCR: nothing readable
  });
});

// ─── Helpers ─────────────────────────────────────────────────────────────────
let seq = 0;
async function makeUser() {
  const reg = await request(app).post('/api/auth/register')
    .send({ name: 'Companion User', email: `companion-${seq++}@example.test`, password: 'sup3rsecret' });
  return { token: reg.body.accessToken, userId: reg.body.user.id };
}
const authed = (method, url, token) => request(app)[method](url).set('Authorization', `Bearer ${token}`);
const makeCourse = async (token, name = 'Databases') => (await authed('post', '/api/study/courses', token).send({ name })).body.course;
async function uploadReady(token, courseId, pages, filename = 'lecture.pdf') {
  const up = await authed('post', `/api/study/courses/${courseId}/materials`, token).attach('file', makePdf(pages), filename);
  for (let i = 0; i < 100; i++) {
    const r = await authed('get', `/api/study/materials/${up.body.material.id}`, token);
    if (r.body.material.status !== 'PROCESSING') return r.body.material;
    await new Promise(res => setTimeout(res, 50));
  }
  throw new Error('still processing');
}
const newChat = async (token, courseId) => (await authed('post', `/api/study/courses/${courseId}/chats`, token).send({})).body.chat;
const ask = (token, chatId, message) => authed('post', `/api/study/chats/${chatId}/messages`, token).send({ message });
const enableMemory = (token) => authed('put', '/api/memory/settings', token).send({ enabled: true });

const LECTURE = [
  'Normalization removes redundancy from database tables. First normal form requires atomic values in every column.',
  'Indexes speed up lookups. A B-tree index keeps keys sorted so range queries are fast.',
  'Joins combine rows from two tables. An inner join keeps matching rows; a left join keeps every row of the left table.',
];
async function readyCourse() {
  const u = await makeUser();
  const c = await makeCourse(u.token);
  const m = await uploadReady(u.token, c.id, LECTURE);
  return { ...u, course: c, material: m };
}
const quizQ = (n, source = 1) => ({
  question: `Question number ${n} about joins?`, options: [`A${n}`, `B${n}`, `C${n}`, `D${n}`],
  answerIndex: 0, explanation: 'Because the notes say so.', source,
});

// ─── Pure helpers ────────────────────────────────────────────────────────────
describe('answer and quiz checks', () => {
  it('requires valid [S#] markers unless notFound', () => {
    expect(answerProblem({ notFound: true, answer: '', citations: [] }, 3)).toBeNull();
    expect(answerProblem({ notFound: false, answer: 'No markers here.', citations: [] }, 3)).toMatch(/Cite/);
    expect(answerProblem({ notFound: false, answer: 'Fact [S4].', citations: [4] }, 3)).toMatch(/S1\.\.S3/);
    expect(answerProblem({ notFound: false, answer: 'Fact [S2].', citations: [2] }, 3)).toBeNull();
  });

  it('renders page markers and a citation list in order of use', () => {
    const sources = [
      { materialId: 'm1', fileName: 'a.pdf', page: 4, text: 'four' },
      { materialId: 'm1', fileName: 'a.pdf', page: 9, text: 'nine' },
    ];
    const r = renderAnswer('First [S2]. Second [S1]. Again [S2].', sources);
    expect(r.text).toBe('First [p. 9]. Second [p. 4]. Again [p. 9].');
    expect(r.citations.map(c => c.page)).toEqual([9, 4]);
    const multi = renderAnswer('X [S2].', [sources[0], { ...sources[1], materialId: 'm2', fileName: 'b.pdf' }]);
    expect(multi.text).toBe('X [b.pdf, p. 9].');
  });

  it('normalizes questions for the exact cache', () => {
    expect(normalizeQuestion('  What IS normalization?? ')).toBe('what is normalization');
    expect(questionHash('What is normalization?')).toBe(questionHash('what is NORMALIZATION'));
  });

  it('rejects quizzes with duplicate options, wrong counts or unknown sources', () => {
    const ok = { title: 't', questions: [quizQ(1), quizQ(2), quizQ(3)], cards: [] };
    expect(setProblem(ok, { kind: 'quiz', count: 3, sourceCount: 2 })).toBeNull();
    expect(setProblem({ ...ok, questions: [quizQ(1), quizQ(2)] }, { kind: 'quiz', count: 3, sourceCount: 2 })).toMatch(/exactly 3/);
    expect(setProblem({ ...ok, questions: [quizQ(1), quizQ(2), quizQ(3, 5)] }, { kind: 'quiz', count: 3, sourceCount: 2 })).toMatch(/S1\.\.S2/);
    const dup = { ...quizQ(3), options: ['Same', 'same ', 'C', 'D'] };
    expect(setProblem({ ...ok, questions: [quizQ(1), quizQ(2), dup] }, { kind: 'quiz', count: 3, sourceCount: 2 })).toMatch(/duplicate/);
  });
});

// ─── Chats: answers, citations, cache ────────────────────────────────────────
describe('study chat answers', () => {
  it('answers from the notes with page citations, then serves the repeat from cache', async () => {
    const u = await readyCourse();
    const chat = await newChat(u.token, u.course.id);
    answerReplies = [{ notFound: false, answer: 'Normalization removes redundancy [S1].', citations: [1] }];

    const r = await ask(u.token, chat.id, 'What is normalization?');
    expect(r.status).toBe(201);
    expect(r.body.cached).toBe(false);
    expect(r.body.reply).toMatchObject({ role: 'assistant', status: 'answered', source: 'llm', content: 'Normalization removes redundancy [p. 1].' });
    expect(r.body.reply.citations[0]).toMatchObject({ n: 1, page: 1, fileName: 'lecture.pdf', materialId: u.material.id });
    expect(answerCalls()).toHaveLength(1);
    // The model only saw the student's notes as numbered sources.
    expect(JSON.parse(answerCalls()[0][1].body).contents.at(-1).parts[0].text).toContain('[S1] (lecture.pdf, page 1)');

    const chatAfter = await authed('get', `/api/study/chats/${chat.id}`, u.token);
    expect(chatAfter.body.chat.title).toBe('What is normalization?');
    expect(chatAfter.body.chat.messages).toHaveLength(2);

    // Same question, different case/punctuation, in a new chat → exact cache: no embedding, no LLM.
    const embedsBefore = embedCalls().length;
    const chat2 = await newChat(u.token, u.course.id);
    const again = await ask(u.token, chat2.id, 'what is NORMALIZATION');
    expect(again.body).toMatchObject({ cached: true, reply: { status: 'answered', source: 'cache', content: 'Normalization removes redundancy [p. 1].' } });
    expect(answerCalls()).toHaveLength(1);
    expect(embedCalls().length).toBe(embedsBefore);
    expect((await StudyAnswerCache.findOne({})).hits).toBe(1);
  });

  it('explains a study topic the notes miss, labelled "Not from your notes", and caches it', async () => {
    const u = await readyCourse();
    generalReplies = [{ inScope: true, answer: 'Photosynthesis turns light energy into chemical energy.' }];
    const r = await ask(u.token, (await newChat(u.token, u.course.id)).id, 'Explain photosynthesis in chloroplasts');
    expect(r.body.reply).toMatchObject({ status: 'general', source: 'llm', citations: [], content: 'Photosynthesis turns light energy into chemical energy.' });
    expect(r.body.reply.notice).toMatch(/^Not from your notes/);
    expect(answerCalls()).toHaveLength(0);                       // no notes answer was attempted
    expect(systemOf(generalCalls()[0][1])).toContain('"Databases"');   // knows the course

    const again = await ask(u.token, (await newChat(u.token, u.course.id)).id, 'Explain photosynthesis in chloroplasts');
    expect(again.body).toMatchObject({ cached: true, reply: { status: 'general' } });
    expect(generalCalls()).toHaveLength(1);
  });

  it('declines off-topic questions, and says "not in your notes" when no model answers', async () => {
    const u = await readyCourse();
    generalReplies = [{ inScope: false, answer: '' }];
    const off = await ask(u.token, (await newChat(u.token, u.course.id)).id, 'Who won the 2018 World Cup?');
    expect(off.body.reply).toMatchObject({ status: 'not_found', content: expect.stringMatching(/outside what I can help with/) });
    expect(off.body.reply.notice).toBeUndefined();

    generalReplies = ['not json'];   // the model fails → the old honest text, not cached
    const down = await ask(u.token, (await newChat(u.token, u.course.id)).id, 'Explain photosynthesis in chloroplasts');
    expect(down.body.reply).toMatchObject({ status: 'not_found', source: 'fallback' });
    expect(down.body.reply.content).toMatch(/couldn't find this in your notes/i);
    expect(await StudyAnswerCache.countDocuments({ 'answer.status': 'not_found', question: /photosynthesis/ })).toBe(0);
  });

  it('falls back to quoting the notes when the model cites sources that do not exist, and does not cache it', async () => {
    const u = await readyCourse();
    const chat = await newChat(u.token, u.course.id);
    answerReplies = [{ notFound: false, answer: 'Made up [S9].', citations: [9] }];
    const r = await ask(u.token, chat.id, 'How does a left join work?');
    expect(r.body.reply).toMatchObject({ status: 'answered', source: 'fallback' });
    expect(r.body.reply.content).toMatch(/^Here is what your notes say: ".*join.*" \[p\. 3\]$/s);
    expect(answerCalls().length).toBeGreaterThan(1);   // asked to correct itself first
    expect(await StudyAnswerCache.countDocuments({})).toBe(0);
  });

  it('stops serving cached answers once the notes change', async () => {
    const u = await readyCourse();
    answerReplies = [{ notFound: false, answer: 'Indexes speed up lookups [S1].', citations: [1] }];
    await ask(u.token, (await newChat(u.token, u.course.id)).id, 'What do indexes do?');
    expect(answerCalls()).toHaveLength(1);

    await uploadReady(u.token, u.course.id, ['Hash indexes support equality lookups only.'], 'extra.pdf');
    const r = await ask(u.token, (await newChat(u.token, u.course.id)).id, 'What do indexes do?');
    expect(r.body.cached).toBe(false);
    expect(answerCalls()).toHaveLength(2);
  });

  it('treats short messages after a question as follow-ups (searched with context, never cached)', async () => {
    const u = await readyCourse();
    const chat = await newChat(u.token, u.course.id);
    answerReplies = [{ notFound: false, answer: 'A left join keeps every left row [S1].', citations: [1] }];
    await ask(u.token, chat.id, 'How does a left join work?');
    const r = await ask(u.token, chat.id, 'simpler please');
    expect(r.body.reply.status).toBe('answered');
    // The earlier turn was sent as history.
    const contents = JSON.parse(answerCalls().at(-1)[1].body).contents;
    expect(contents.some(c => c.parts[0].text === 'How does a left join work?')).toBe(true);
    expect(await StudyAnswerCache.countDocuments({})).toBe(1);   // only the first question
  });

  it('keeps chats private and records feedback', async () => {
    const u = await readyCourse();
    const other = await makeUser();
    const chat = await newChat(u.token, u.course.id);
    answerReplies = [{ notFound: false, answer: 'Joins combine rows [S1].', citations: [1] }];
    const r = await ask(u.token, chat.id, 'What do joins do?');

    expect((await authed('get', `/api/study/chats/${chat.id}`, other.token)).status).toBe(404);
    expect((await ask(other.token, chat.id, 'hi')).status).toBe(404);
    expect((await authed('post', `/api/study/courses/${u.course.id}/chats`, other.token).send({})).status).toBe(404);

    const fb = await authed('put', `/api/study/chats/${chat.id}/messages/${r.body.reply.id}/feedback`, u.token).send({ rating: 'up' });
    expect(fb.body).toMatchObject({ feedback: 'up' });
    expect((await authed('put', `/api/study/chats/${chat.id}/messages/${r.body.reply.id}/feedback`, u.token).send({ rating: 'meh' })).status).toBe(400);

    expect((await authed('delete', `/api/study/chats/${chat.id}`, other.token)).status).toBe(404);
    expect((await authed('delete', `/api/study/chats/${chat.id}`, u.token)).status).toBe(200);
    expect(await StudyChat.countDocuments({})).toBe(0);
  });

  it('deleting a course removes its chats, cache, quizzes and chunks', async () => {
    const u = await readyCourse();
    answerReplies = [{ notFound: false, answer: 'Joins combine rows [S1].', citations: [1] }];
    await ask(u.token, (await newChat(u.token, u.course.id)).id, 'What do joins do?');
    expect(await StudyAnswerCache.countDocuments({})).toBe(1);
    expect((await authed('delete', `/api/study/courses/${u.course.id}`, u.token)).status).toBeLessThan(300);
    expect(await StudyChat.countDocuments({})).toBe(0);
    expect(await StudyAnswerCache.countDocuments({})).toBe(0);
    expect(await MaterialChunk.countDocuments({})).toBe(0);
  });
});

// ─── Quizzes and flashcards ──────────────────────────────────────────────────
describe('study sets', () => {
  it('creates a quiz with source pages, hides answers, and scores attempts on the server', async () => {
    const u = await readyCourse();
    setReplies = [{ title: 'Joins quiz', questions: [quizQ(1), quizQ(2), quizQ(3)], cards: [] }];
    const r = await authed('post', `/api/study/courses/${u.course.id}/study-sets`, u.token).send({ kind: 'quiz', topic: 'joins', count: 3 });
    expect(r.status).toBe(201);
    expect(r.body.set).toMatchObject({ kind: 'quiz', title: 'Joins quiz', topic: 'joins' });
    expect(r.body.set.questions).toHaveLength(3);
    expect(r.body.set.questions[0].answerIndex).toBeUndefined();
    expect(r.body.set.questions[0]).toMatchObject({ page: 3, fileName: 'lecture.pdf' });

    const bad = await authed('post', `/api/study/study-sets/${r.body.set.id}/attempts`, u.token).send({ answers: [0, 1] });
    expect(bad.status).toBe(400);
    const att = await authed('post', `/api/study/study-sets/${r.body.set.id}/attempts`, u.token).send({ answers: [0, 1, 2] });
    expect(att.status).toBe(201);
    expect(att.body).toMatchObject({ correct: 1, total: 3, memoryUpdated: null });   // memory is off by default
    expect(await UserMemory.countDocuments({})).toBe(0);

    const list = await authed('get', `/api/study/courses/${u.course.id}/study-sets`, u.token);
    expect(list.body.sets[0]).toMatchObject({ attempts: 1, bestScore: { correct: 1, total: 3 }, count: 3 });
    const revealed = await authed('get', `/api/study/study-sets/${r.body.set.id}?reveal=true`, u.token);
    expect(revealed.body.set.questions[0].answerIndex).toBe(0);
  });

  it('sends missed questions to the spaced-repetition queue, without duplicates on a retake', async () => {
    const u = await readyCourse();
    setReplies = [{ title: 'Joins quiz', questions: [quizQ(1), quizQ(2), quizQ(3)], cards: [] }];
    const set = (await authed('post', `/api/study/courses/${u.course.id}/study-sets`, u.token).send({ kind: 'quiz', topic: 'joins', count: 3 })).body.set;

    const att = await authed('post', `/api/study/study-sets/${set.id}/attempts`, u.token).send({ answers: [0, 1, 2] });
    expect(att.body.review).toEqual({ status: 'queued', queued: 2 });
    const items = await ReviewItem.find({ userId: u.userId }).lean();
    expect(items).toHaveLength(2);
    expect(items[0]).toMatchObject({ prompt: 'Question number 2 about joins?', choices: ['A2', 'B2', 'C2', 'D2'], correctIndex: 0, answer: 'A2' });
    expect(items[0].source).toMatchObject({ kind: 'QUIZ', quizId: null, quizTitle: 'Joins quiz' });

    // Missing the same question again updates its entry instead of adding one.
    await authed('post', `/api/study/study-sets/${set.id}/attempts`, u.token).send({ answers: [0, 1, 0] });
    expect(await ReviewItem.countDocuments({ userId: u.userId })).toBe(2);
    const perfect = await authed('post', `/api/study/study-sets/${set.id}/attempts`, u.token).send({ answers: [0, 0, 0] });
    expect(perfect.body.review).toEqual({ status: 'none', queued: 0 });
  });

  it('retries a quiz with duplicate options and reports unavailable when it stays invalid', async () => {
    const u = await readyCourse();
    const dup = { ...quizQ(3), options: ['Same', 'Same', 'C', 'D'] };
    setReplies = [{ title: 'Joins quiz', questions: [quizQ(1), quizQ(2), dup], cards: [] }];
    const r = await authed('post', `/api/study/courses/${u.course.id}/study-sets`, u.token).send({ kind: 'quiz', count: 3 });
    expect(r.status).toBe(503);
    expect(setCalls().length).toBeGreaterThan(1);
  });

  it('makes flashcards, and reports missing notes or topics', async () => {
    const u = await readyCourse();
    setReplies = [{ title: 'Cards', questions: [], cards: [
      { front: 'Normalization', back: 'Removes redundancy', source: 1 },
      { front: 'B-tree', back: 'Sorted keys', source: 2 },
      { front: 'Inner join', back: 'Matching rows', source: 3 },
    ] }];
    const r = await authed('post', `/api/study/courses/${u.course.id}/study-sets`, u.token).send({ kind: 'flashcards', count: 3 });
    expect(r.status).toBe(201);
    expect(r.body.set.cards[0]).toMatchObject({ front: 'Normalization', back: 'Removes redundancy' });

    const missing = await authed('post', `/api/study/courses/${u.course.id}/study-sets`, u.token).send({ kind: 'quiz', topic: 'photosynthesis' });
    expect(missing.body.code).toBe('TOPIC_NOT_FOUND');
    const empty = await makeCourse(u.token, 'Empty');
    const none = await authed('post', `/api/study/courses/${empty.id}/study-sets`, u.token).send({ kind: 'quiz' });
    expect(none.body.code).toBe('NO_MATERIALS');
  });
});

// ─── Learning memory ─────────────────────────────────────────────────────────
describe('learning memory', () => {
  it('is off by default; with consent a low quiz score becomes a weak topic used for the next quiz', async () => {
    const u = await readyCourse();
    expect((await authed('get', '/api/memory', u.token)).body).toEqual({ enabled: false, items: [] });
    expect((await enableMemory(u.token)).body).toEqual({ enabled: true });

    setReplies = [{ title: 'Joins quiz', questions: [quizQ(1, 1), quizQ(2, 1), quizQ(3, 1)], cards: [] }];
    const set = (await authed('post', `/api/study/courses/${u.course.id}/study-sets`, u.token).send({ kind: 'quiz', topic: 'joins', count: 3 })).body.set;
    const att = await authed('post', `/api/study/study-sets/${set.id}/attempts`, u.token).send({ answers: [1, 1, 0] });
    expect(att.body.memoryUpdated).toMatchObject({ kind: 'weak_topic', text: 'Finds "joins" hard' });

    const mem = await authed('get', '/api/memory', u.token);
    expect(mem.body.items).toHaveLength(1);
    expect(mem.body.items[0]).toMatchObject({ kind: 'weak_topic', topic: 'joins', source: 'inferred', courseId: u.course.id });
    expect(mem.body.items[0].evidence).toMatch(/1\/3/);
    expect(mem.body.items[0].expiresAt).not.toBeNull();

    // No topic given → the weak topic is used.
    const next = await authed('post', `/api/study/courses/${u.course.id}/study-sets`, u.token).send({ kind: 'quiz', count: 3 });
    expect(next.body).toMatchObject({ usedWeakTopic: true, set: { topic: 'joins' } });

    // A high score replaces "weak" with "mastered".
    await authed('post', `/api/study/study-sets/${set.id}/attempts`, u.token).send({ answers: [0, 0, 0] });
    const after = await authed('get', '/api/memory', u.token);
    expect(after.body.items.map(i => i.kind)).toEqual(['mastered_topic']);
  });

  it('lets the student add, edit and delete items; edits are never overwritten by inference', async () => {
    const u = await readyCourse();
    const other = await makeUser();
    await enableMemory(u.token);

    const add = await authed('post', '/api/memory', u.token).send({ kind: 'preference', text: 'Explain with examples' });
    expect(add.status).toBe(201);
    expect(add.body.item).toMatchObject({ source: 'user', expiresAt: null });
    expect((await authed('post', '/api/memory', u.token).send({ kind: 'weak_topic', text: 'x' })).status).toBe(400);   // topic required
    expect((await authed('post', '/api/memory', u.token).send({ kind: 'goal', text: 'x', extra: 1 })).status).toBe(400);
    expect((await authed('post', '/api/memory', u.token).send({ kind: 'goal', text: 'x', courseId: '507f1f77bcf86cd799439011' })).status).toBe(404);

    // An inferred weak topic, then the student edits it.
    setReplies = [{ title: 'Joins quiz', questions: [quizQ(1), quizQ(2), quizQ(3)], cards: [] }];
    const set = (await authed('post', `/api/study/courses/${u.course.id}/study-sets`, u.token).send({ kind: 'quiz', topic: 'joins', count: 3 })).body.set;
    await authed('post', `/api/study/study-sets/${set.id}/attempts`, u.token).send({ answers: [1, 1, 1] });
    const weak = (await authed('get', '/api/memory', u.token)).body.items.find(i => i.kind === 'weak_topic');
    const edit = await authed('patch', `/api/memory/${weak.id}`, u.token).send({ text: 'Outer joins confuse me' });
    expect(edit.body.item).toMatchObject({ text: 'Outer joins confuse me', source: 'user', expiresAt: null });
    expect((await authed('patch', `/api/memory/${weak.id}`, u.token).send({ topic: null })).status).toBe(400);
    expect((await authed('patch', `/api/memory/${weak.id}`, other.token).send({ text: 'x' })).status).toBe(404);

    // Another low score doesn't touch the student's own item or add a duplicate.
    await authed('post', `/api/study/study-sets/${set.id}/attempts`, u.token).send({ answers: [1, 1, 1] });
    const items = (await authed('get', '/api/memory', u.token)).body.items;
    expect(items.filter(i => i.kind === 'weak_topic').map(i => i.text).sort()).toEqual(['Finds "joins" hard', 'Outer joins confuse me']);

    expect((await authed('delete', `/api/memory/${add.body.item.id}`, other.token)).status).toBe(404);
    expect((await authed('delete', `/api/memory/${add.body.item.id}`, u.token)).status).toBe(204);
    expect((await authed('delete', '/api/memory', u.token)).body).toEqual({ deleted: 2 });
    expect(await UserMemory.countDocuments({})).toBe(0);
  });

  it('gives the model memory notes only with consent', async () => {
    const u = await readyCourse();
    await authed('post', '/api/memory', u.token).send({ kind: 'preference', text: 'Likes short bullet points' });
    answerReplies = [{ notFound: false, answer: 'Joins combine rows [S1].', citations: [1] }];

    await ask(u.token, (await newChat(u.token, u.course.id)).id, 'What do joins do?');
    expect(systemOf(answerCalls().at(-1)[1])).not.toContain('Likes short bullet points');

    await enableMemory(u.token);
    await ask(u.token, (await newChat(u.token, u.course.id)).id, 'What do joins do?');
    // Different preferences → not served from the cache made without them.
    expect(answerCalls()).toHaveLength(2);
    expect(systemOf(answerCalls().at(-1)[1])).toContain('Likes short bullet points');

    await authed('put', '/api/memory/settings', u.token).send({ enabled: false });
    expect((await authed('get', '/api/memory', u.token)).body.enabled).toBe(false);
    expect((await authed('put', '/api/memory/settings', u.token).send({ enabled: 'yes' })).status).toBe(400);
  });

  it('is deleted with the account', async () => {
    const u = await readyCourse();
    await enableMemory(u.token);
    await authed('post', '/api/memory', u.token).send({ kind: 'goal', text: 'Pass databases with an A' });
    answerReplies = [{ notFound: false, answer: 'Joins combine rows [S1].', citations: [1] }];
    await ask(u.token, (await newChat(u.token, u.course.id)).id, 'What do joins do?');

    const del = await authed('delete', '/api/user/me', u.token);
    expect(del.status).toBeLessThan(300);
    expect(await UserMemory.countDocuments({})).toBe(0);
    expect(await StudyChat.countDocuments({})).toBe(0);
    expect(await StudyAnswerCache.countDocuments({})).toBe(0);
    expect(await MaterialChunk.countDocuments({})).toBe(0);
  });
});
