// Spaced Repetition end to end: quizzes, grading, missed-question enqueueing,
// deduplication, idempotency, due-today filtering, review submission,
// authorization, invalid input and failure isolation.
import { describe, it, expect, vi, afterEach } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import User from '../models/User.js';
import Quiz from '../models/Quiz.js';
import QuizAttempt from '../models/QuizAttempt.js';
import ReviewItem from '../models/ReviewItem.js';
import ReviewLog from '../models/ReviewLog.js';
import { userTodayStr, shiftDateStr } from '../utils/datetime.js';

const app = createApp();
afterEach(() => vi.restoreAllMocks());

let seq = 0;
const key = (p = 'k') => `${p}-${String(++seq).padStart(6, '0')}-key`;

async function makeUser(timezone = 'UTC') {
  const reg = await request(app).post('/api/auth/register')
    .send({ name: 'Quiz User', email: `quiz-${seq++}@example.test`, password: 'sup3rsecret' });
  await User.updateOne({ _id: reg.body.user.id }, { 'settings.timezone': timezone });
  const cats = await request(app).get('/api/user/categories').set('Authorization', `Bearer ${reg.body.accessToken}`);
  return { token: reg.body.accessToken, userId: reg.body.user.id, categoryId: cats.body[0].id, today: userTodayStr(timezone) };
}
const as = (token) => ({
  get:  (url) => request(app).get(url).set('Authorization', `Bearer ${token}`),
  post: (url, body) => request(app).post(url).set('Authorization', `Bearer ${token}`).send(body),
  del:  (url) => request(app).delete(url).set('Authorization', `Bearer ${token}`),
});

const QUESTIONS = [
  { prompt: 'Capital of France?', choices: ['Paris', 'Rome', 'Madrid'], correctIndex: 0, explanation: 'Paris since 508 AD.' },
  { prompt: '2 + 2 = ?', choices: ['3', '4'], correctIndex: 1 },
  { prompt: 'H2O is…', choices: ['Water', 'Salt', 'Sugar', 'Air'], correctIndex: 0 },
];

async function createQuiz(u, questions = QUESTIONS) {
  const res = await as(u.token).post('/api/quizzes', { title: 'Basics', categoryId: u.categoryId, questions });
  expect(res.status).toBe(201);
  return res.body;
}

/** Answer each question: `wrong` = set of indexes to answer incorrectly. */
const answersFor = (quiz, wrong = new Set()) => quiz.questions.map((q, i) => ({
  questionId: q.id,
  choiceIndex: wrong.has(i) ? (q.correctIndex + 1) % q.choices.length : q.correctIndex,
}));
const attempt = (u, quiz, wrong, attemptKey = key('a')) =>
  as(u.token).post(`/api/quizzes/${quiz.id}/attempts`, { attemptKey, answers: answersFor(quiz, wrong) });

const makeDue = (filter = {}, today) => ReviewItem.updateMany(filter, { nextReviewDate: today });
const review = (u, itemId, body) => as(u.token).post(`/api/review/items/${itemId}/reviews`, { reviewId: key('r'), ...body });

// ─── Quizzes ─────────────────────────────────────────────────────────────────
describe('quizzes', () => {
  it('requires authentication', async () => {
    for (const [m, url] of [['get', '/api/quizzes'], ['post', '/api/quizzes'], ['get', '/api/review/due'], ['post', '/api/review/items/64b000000000000000000000/reviews']]) {
      expect((await request(app)[m](url).send({})).status).toBe(401);
    }
  });

  it('creates, lists and deletes the owner\'s quizzes', async () => {
    const u = await makeUser();
    const quiz = await createQuiz(u);
    expect(quiz.questions).toHaveLength(3);
    expect(quiz.questions[0]).toMatchObject({ prompt: 'Capital of France?', correctIndex: 0, explanation: 'Paris since 508 AD.' });
    const list = await as(u.token).get('/api/quizzes');
    expect(list.body.quizzes).toEqual([expect.objectContaining({ id: quiz.id, questionCount: 3 })]);
    expect(list.body.quizzes[0]).not.toHaveProperty('questions');
    expect((await as(u.token).del(`/api/quizzes/${quiz.id}`)).body).toEqual({ deleted: true });
    expect((await as(u.token).get(`/api/quizzes/${quiz.id}`)).status).toBe(404);
  });

  it('rejects invalid quizzes', async () => {
    const u = await makeUser();
    const q = QUESTIONS[0];
    const bad = [
      {},
      { title: '', questions: [q] },
      { title: 'x'.repeat(101), questions: [q] },
      { title: 'T', questions: [] },
      { title: 'T', questions: Array(51).fill(q) },
      { title: 'T', questions: [{ ...q, choices: ['only'] }] },
      { title: 'T', questions: [{ ...q, choices: ['a', 'b', 'c', 'd', 'e', 'f', 'g'] }] },
      { title: 'T', questions: [{ ...q, choices: ['Same', 'same'] }] },
      { title: 'T', questions: [{ ...q, choices: ['a', ''] }] },
      { title: 'T', questions: [{ ...q, correctIndex: 3 }] },
      { title: 'T', questions: [{ ...q, correctIndex: -1 }] },
      { title: 'T', questions: [{ ...q, prompt: 'x'.repeat(501) }] },
      { title: 'T', questions: [{ ...q, easeFactor: 9 }] },
      { title: 'T', questions: [q], userId: '64b000000000000000000000' },
      { title: 'T', questions: [q], categoryId: 'not-mine' },
    ];
    for (const body of bad) expect((await as(u.token).post('/api/quizzes', body)).status, JSON.stringify(body).slice(0, 80)).toBe(400);
    expect(await Quiz.countDocuments({})).toBe(0);
  });

  it('another user cannot read, take or delete the quiz', async () => {
    const owner = await makeUser();
    const quiz = await createQuiz(owner);
    const other = await makeUser();
    expect((await as(other.token).get(`/api/quizzes/${quiz.id}`)).status).toBe(404);
    expect((await as(other.token).del(`/api/quizzes/${quiz.id}`)).status).toBe(404);
    expect((await attempt(other, quiz, new Set([0]))).status).toBe(404);
    expect((await as(other.token).get('/api/quizzes')).body.quizzes).toEqual([]);
    expect(await ReviewItem.countDocuments({})).toBe(0);
  });
});

// ─── Attempts → queue ────────────────────────────────────────────────────────
describe('quiz attempts and the review queue', () => {
  it('grades on the server and enqueues only incorrect answers, due tomorrow', async () => {
    const u = await makeUser('Pacific/Kiritimati');          // UTC+14: "today" differs from UTC
    const quiz = await createQuiz(u);
    const res = await attempt(u, quiz, new Set([0, 2]));
    expect(res.status).toBe(201);
    expect(res.body.attempt).toMatchObject({ score: 1, total: 3 });
    expect(res.body.review).toEqual({ status: 'queued', queued: 2, nextReviewDate: shiftDateStr(u.today, 1) });

    const items = await ReviewItem.find({ userId: u.userId }).sort({ prompt: 1 }).lean();
    expect(items.map(i => i.prompt)).toEqual(['Capital of France?', 'H2O is…']);
    expect(items[0]).toMatchObject({
      questionKey: `quizq:${quiz.questions[0].id}`, answer: 'Paris', correctIndex: 0, explanation: 'Paris since 508 AD.',
      easeFactor: 1.96, interval: 1, repetitions: 0, nextReviewDate: shiftDateStr(u.today, 1), lastGrade: 1, lapses: 1,
      source: { kind: 'QUIZ', categoryId: u.categoryId, quizTitle: 'Basics' },
    });
    expect(String(items[0].source.quizId)).toBe(quiz.id);
  });

  it('a perfect attempt queues nothing', async () => {
    const u = await makeUser();
    const quiz = await createQuiz(u);
    const res = await attempt(u, quiz, new Set());
    expect(res.body.review).toEqual({ status: 'none', queued: 0, nextReviewDate: null });
    expect(await ReviewItem.countDocuments({})).toBe(0);
  });

  it('missing the same question again updates the one entry (no duplicates)', async () => {
    const u = await makeUser();
    const quiz = await createQuiz(u);
    await attempt(u, quiz, new Set([1]));
    await attempt(u, quiz, new Set([1]));
    const items = await ReviewItem.find({ userId: u.userId }).lean();
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ reviewCount: 2, lapses: 2, repetitions: 0, interval: 1, easeFactor: 1.42 });  // 1.96 − 0.54
    expect(await ReviewLog.countDocuments({ userId: u.userId })).toBe(2);
  });

  it('a retried attempt (same attemptKey) is not graded or enqueued twice', async () => {
    const u = await makeUser();
    const quiz = await createQuiz(u);
    const k = key('a');
    const first = await attempt(u, quiz, new Set([0]), k);
    const again = await attempt(u, quiz, new Set([0, 1, 2]), k);   // even with different answers
    expect(again.status).toBe(200);
    expect(again.body.duplicate).toBe(true);
    expect(again.body.attempt).toEqual(first.body.attempt);
    expect(await QuizAttempt.countDocuments({})).toBe(1);
    expect(await ReviewItem.countDocuments({})).toBe(1);
    expect((await ReviewItem.findOne().lean()).reviewCount).toBe(1);
  });

  it('rejects an attemptKey reused for another quiz', async () => {
    const u = await makeUser();
    const a = await createQuiz(u);
    const b = await createQuiz(u);
    const k = key('a');
    await attempt(u, a, new Set(), k);
    expect((await attempt(u, b, new Set(), k)).status).toBe(409);
  });

  it('rejects invalid answers without storing anything', async () => {
    const u = await makeUser();
    const quiz = await createQuiz(u);
    const good = answersFor(quiz);
    const bad = [
      { attemptKey: 'short', answers: good },
      { attemptKey: 'has spaces in it', answers: good },
      { attemptKey: key(), answers: good.slice(1) },
      { attemptKey: key(), answers: [...good, good[0]] },
      { attemptKey: key(), answers: [good[0], good[0], good[2]] },
      { attemptKey: key(), answers: [{ ...good[0], questionId: '64b000000000000000000000' }, good[1], good[2]] },
      { attemptKey: key(), answers: [{ ...good[0], choiceIndex: 9 }, good[1], good[2]] },
      { attemptKey: key(), answers: [{ ...good[0], correct: true }, good[1], good[2]] },
      { attemptKey: key(), answers: good, nextReviewDate: '2020-01-01' },
    ];
    for (const body of bad) expect((await as(u.token).post(`/api/quizzes/${quiz.id}/attempts`, body)).status).toBe(400);
    expect(await QuizAttempt.countDocuments({})).toBe(0);
    expect(await ReviewItem.countDocuments({})).toBe(0);
  });

  it('keeps the quiz result when the review queue write fails, and a retry fills the queue', async () => {
    const u = await makeUser();
    const quiz = await createQuiz(u);
    vi.spyOn(ReviewItem, 'create').mockRejectedValueOnce(new Error('db down'));
    const k = key('a');
    const res = await attempt(u, quiz, new Set([0]), k);
    expect(res.status).toBe(201);
    expect(res.body.attempt).toMatchObject({ score: 2, total: 3 });
    expect(res.body.review).toMatchObject({ status: 'failed', queued: 0 });
    expect(await QuizAttempt.countDocuments({})).toBe(1);
    expect(await ReviewItem.countDocuments({})).toBe(0);

    const retry = await attempt(u, quiz, new Set([0]), k);
    expect(retry.body.review).toMatchObject({ status: 'queued', queued: 1 });
    expect(await ReviewItem.countDocuments({})).toBe(1);
  });

  it('review items survive deleting their quiz', async () => {
    const u = await makeUser();
    const quiz = await createQuiz(u);
    await attempt(u, quiz, new Set([0]));
    await as(u.token).del(`/api/quizzes/${quiz.id}`);
    expect(await ReviewItem.countDocuments({ userId: u.userId })).toBe(1);
    expect(await QuizAttempt.countDocuments({})).toBe(0);
  });
});

// ─── Due today ───────────────────────────────────────────────────────────────
describe('GET /api/review/due', () => {
  it('returns only items due on or before today in the user\'s timezone, oldest first', async () => {
    const u = await makeUser('Pacific/Kiritimati');
    const quiz = await createQuiz(u);
    await attempt(u, quiz, new Set([0, 1, 2]));
    const [a, b, c] = await ReviewItem.find({ userId: u.userId }).sort({ createdAt: 1, _id: 1 });
    await ReviewItem.updateOne({ _id: a._id }, { nextReviewDate: u.today });                    // due today
    await ReviewItem.updateOne({ _id: b._id }, { nextReviewDate: shiftDateStr(u.today, -3) });  // overdue
    // c stays due tomorrow

    const res = await as(u.token).get('/api/review/due');
    expect(res.body.today).toBe(u.today);
    expect(res.body.total).toBe(2);
    expect(res.body.items.map(i => i.id)).toEqual([String(b._id), String(a._id)]);
    expect(res.body.items.some(i => i.id === String(c._id))).toBe(false);
    expect(res.body.items[0]).not.toHaveProperty('userId');
  });

  it('a "tomorrow" in UTC can already be today further east', async () => {
    const east = await makeUser('Pacific/Kiritimati');
    const quiz = await createQuiz(east);
    await attempt(east, quiz, new Set([0]));
    await makeDue({ userId: east.userId }, userTodayStr('Pacific/Kiritimati'));
    expect((await as(east.token).get('/api/review/due')).body.total).toBe(1);

    await User.updateOne({ _id: east.userId }, { 'settings.timezone': 'Pacific/Pago_Pago' });   // UTC−11
    const west = (await as(east.token).get('/api/review/due')).body;
    // Kiritimati's today is 1 day after Pago Pago's (UTC+14 vs UTC−11), so it isn't due yet there.
    expect(west.today).toBe(userTodayStr('Pacific/Pago_Pago'));
    expect(west.total).toBe(userTodayStr('Pacific/Kiritimati') <= west.today ? 1 : 0);
  });

  it('paginates with a bounded limit and reports the total', async () => {
    const u = await makeUser();
    const qs = Array.from({ length: 5 }, (_, i) => ({ prompt: `Q${i}`, choices: ['a', 'b'], correctIndex: 0 }));
    const quiz = await createQuiz(u, qs);
    await attempt(u, quiz, new Set([0, 1, 2, 3, 4]));
    await makeDue({ userId: u.userId }, u.today);
    const res = await as(u.token).get('/api/review/due?limit=2');
    expect(res.body).toMatchObject({ total: 5 });
    expect(res.body.items).toHaveLength(2);
    for (const bad of ['0', '51', 'abc', '2.5']) expect((await as(u.token).get(`/api/review/due?limit=${bad}`)).status).toBe(400);
  });

  it('never returns another user\'s items', async () => {
    const owner = await makeUser();
    await attempt(owner, await createQuiz(owner), new Set([0, 1]));
    await makeDue({}, owner.today);
    const other = await makeUser();
    expect((await as(other.token).get('/api/review/due')).body).toMatchObject({ total: 0, items: [] });
  });

  it('is empty for a new user', async () => {
    const u = await makeUser();
    expect((await as(u.token).get('/api/review/due')).body).toEqual({ today: u.today, total: 0, items: [] });
  });
});

// ─── Review submission ───────────────────────────────────────────────────────
describe('POST /api/review/items/:id/reviews', () => {
  async function dueItem(tz = 'UTC') {
    const u = await makeUser(tz);
    const quiz = await createQuiz(u);
    await attempt(u, quiz, new Set([0]));
    await makeDue({ userId: u.userId }, u.today);
    const item = await ReviewItem.findOne({ userId: u.userId }).lean();
    return { u, item };
  }

  it('applies SM-2 to a due item and returns the new schedule', async () => {
    const { u, item } = await dueItem('America/New_York');
    const res = await review(u, item._id, { grade: 4, choiceIndex: 0 });
    expect(res.status).toBe(201);
    expect(res.body.review).toEqual({ grade: 4, correct: true, interval: 1, nextReviewDate: shiftDateStr(u.today, 1), duplicate: false });
    expect(res.body.item).toMatchObject({ repetitions: 1, interval: 1, easeFactor: 1.96, lastGrade: 4, reviewCount: 2 });
  });

  it('follows 1 → 6 → round(6 × EF) days on later due dates', async () => {
    const { u, item } = await dueItem();
    const intervals = [];
    for (let i = 0; i < 3; i++) {
      const res = await review(u, item._id, { grade: 5 });
      intervals.push(res.body.review.interval);
      await makeDue({ _id: item._id }, u.today);                          // pretend the due date arrived
    }
    expect(intervals).toEqual([1, 6, 13]);                                 // EF 1.96 → 2.06 → 2.16: round(6 × 2.16) = 13
  });

  it('a failing grade resets repetitions and schedules tomorrow', async () => {
    const { u, item } = await dueItem();
    await ReviewItem.updateOne({ _id: item._id }, { repetitions: 4, interval: 20, easeFactor: 2.5 });
    const res = await review(u, item._id, { grade: 1, choiceIndex: 2 });
    expect(res.body.review).toMatchObject({ correct: false, interval: 1, nextReviewDate: shiftDateStr(u.today, 1) });
    expect(res.body.item).toMatchObject({ repetitions: 0, easeFactor: 1.96 });
  });

  it('a retried request (same reviewId) is applied once', async () => {
    const { u, item } = await dueItem();
    const reviewId = key('r');
    const first = await review(u, item._id, { reviewId, grade: 4 });
    const again = await review(u, item._id, { reviewId, grade: 4 });
    expect(again.status).toBe(200);
    expect(again.body.review).toEqual({ ...first.body.review, duplicate: true });
    expect(again.body.item.reviewCount).toBe(first.body.item.reviewCount);
    expect(await ReviewLog.countDocuments({ itemId: item._id, kind: 'REVIEW' })).toBe(1);
  });

  it('a second review the same day is rejected (not due) instead of applied twice', async () => {
    const { u, item } = await dueItem();
    await review(u, item._id, { grade: 4 });
    const res = await review(u, item._id, { grade: 4 });
    expect(res.status).toBe(409);
    expect((await ReviewItem.findById(item._id).lean()).reviewCount).toBe(2);
  });

  it('concurrent reviews of the same item apply once', async () => {
    const { u, item } = await dueItem();
    const results = await Promise.all([review(u, item._id, { grade: 4 }), review(u, item._id, { grade: 5 })]);
    expect(results.map(r => r.status).sort()).toEqual([201, 409]);
    expect((await ReviewItem.findById(item._id).lean()).reviewCount).toBe(2);
  });

  it('rejects items that are not due yet', async () => {
    const u = await makeUser();
    await attempt(u, await createQuiz(u), new Set([0]));
    const item = await ReviewItem.findOne().lean();                       // due tomorrow
    const res = await review(u, item._id, { grade: 4 });
    expect(res.status).toBe(409);
    expect(res.body.message).toMatch(/isn't due until/);
  });

  it('a wrong multiple-choice answer can only be graded as failing', async () => {
    const { u, item } = await dueItem();
    expect((await review(u, item._id, { grade: 4, choiceIndex: 1 })).status).toBe(400);
    expect((await review(u, item._id, { grade: 2, choiceIndex: 1 })).body.review.correct).toBe(false);
  });

  it('rejects invalid input and any client-supplied schedule fields', async () => {
    const { u, item } = await dueItem();
    const bad = [
      { grade: 6 }, { grade: -1 }, { grade: 2.5 }, { grade: '4' }, {},
      { grade: 4, reviewId: 'x' }, { grade: 4, reviewId: 'bad id with spaces' },
      { grade: 4, choiceIndex: 7 }, { grade: 4, choiceIndex: '0' },
      { grade: 4, easeFactor: 5 }, { grade: 4, interval: 365 }, { grade: 4, repetitions: 9 },
      { grade: 4, nextReviewDate: '2099-01-01' }, { grade: 4, userId: u.userId },
    ];
    for (const body of bad) expect((await review(u, item._id, body)).status, JSON.stringify(body)).toBe(400);
    expect((await as(u.token).post('/api/review/items/not-an-id/reviews', { reviewId: key(), grade: 4 })).status).toBe(400);
    const after = await ReviewItem.findById(item._id).lean();
    expect(after).toMatchObject({ reviewCount: 1, easeFactor: item.easeFactor, nextReviewDate: item.nextReviewDate });
  });

  it('another user cannot review the item', async () => {
    const { item } = await dueItem();
    const other = await makeUser();
    expect((await review(other, item._id, { grade: 5 })).status).toBe(404);
    expect((await ReviewItem.findById(item._id).lean()).reviewCount).toBe(1);
  });

  it('a reviewId reused for a different item is rejected', async () => {
    const u = await makeUser();
    await attempt(u, await createQuiz(u), new Set([0, 1]));
    await makeDue({ userId: u.userId }, u.today);
    const [a, b] = await ReviewItem.find({ userId: u.userId }).lean();
    const reviewId = key('r');
    await review(u, a._id, { reviewId, grade: 4 });
    expect((await review(u, b._id, { reviewId, grade: 4 })).status).toBe(409);
  });
});

describe('account deletion', () => {
  it('removes quizzes, attempts, review items and logs', async () => {
    const u = await makeUser();
    await attempt(u, await createQuiz(u), new Set([0]));
    const keep = await makeUser();
    await attempt(keep, await createQuiz(keep), new Set([0]));
    await as(u.token).del('/api/user/me').expect(200);
    for (const M of [Quiz, QuizAttempt, ReviewItem, ReviewLog]) {
      expect(await M.countDocuments({ userId: u.userId })).toBe(0);
      expect(await M.countDocuments({ userId: keep.userId })).toBeGreaterThan(0);
    }
  });
});
