// User-authored quizzes — the minimal quiz flow that feeds Spaced Repetition
// (the app has no RAG / AI quiz generation yet; see docs/spaced-repetition.md).
// Mounted at /api/quizzes. Every query filters on { _id, userId: req.user._id };
// another user's quiz is a 404, same as a missing one.
import express from 'express';
import auth from '../middleware/auth.js';
import asyncHandler from '../middleware/asyncHandler.js';
import { requireString, requireInt, requireObjectId, badRequest } from '../middleware/validate.js';
import Quiz, { QUIZ_LIMITS as L } from '../models/Quiz.js';
import QuizAttempt from '../models/QuizAttempt.js';
import { enqueueMisses } from '../services/review/reviewService.js';
import { resolveTimezone, userTodayStr, shiftDateStr } from '../utils/datetime.js';

const router = express.Router();
router.use(auth);

export const IDEMPOTENCY_KEY_RE = /^[A-Za-z0-9_-]{8,64}$/;
const notFound = (res) => res.status(404).json({ message: 'Quiz not found' });

function onlyKeys(obj, allowed, where = 'Request body') {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) throw badRequest(`${where} must be an object`);
  const extra = Object.keys(obj).filter(k => !allowed.includes(k));
  if (extra.length) throw badRequest(`Unexpected field(s) in ${where.toLowerCase()}: ${extra.join(', ')}`);
  return obj;
}

const trimmed = (v, opts) => {
  const s = requireString(v, opts).trim();
  if (s.length < (opts.min ?? 0)) throw badRequest(`${opts.field} must not be empty`);
  return s;
};

function readQuestion(raw, i) {
  const f = `questions[${i}]`;
  onlyKeys(raw, ['prompt', 'choices', 'correctIndex', 'explanation'], f);
  const prompt = trimmed(raw.prompt, { min: 1, max: L.promptMax, field: `${f}.prompt` });
  if (!Array.isArray(raw.choices) || raw.choices.length < L.minChoices || raw.choices.length > L.maxChoices)
    throw badRequest(`${f}.choices must have ${L.minChoices}–${L.maxChoices} items`);
  const choices = raw.choices.map((c, j) => trimmed(c, { min: 1, max: L.choiceMax, field: `${f}.choices[${j}]` }));
  if (new Set(choices.map(c => c.toLowerCase())).size !== choices.length)
    throw badRequest(`${f}.choices must be distinct`);
  const correctIndex = requireInt(raw.correctIndex, { min: 0, max: choices.length - 1, field: `${f}.correctIndex` });
  const explanation = raw.explanation === undefined || raw.explanation === null || raw.explanation === ''
    ? null : trimmed(raw.explanation, { min: 1, max: L.explanationMax, field: `${f}.explanation` });
  return { prompt, choices, correctIndex, explanation };
}

// ─── GET /api/quizzes ────────────────────────────────────────────────────────
router.get('/', asyncHandler(async (req, res) => {
  const docs = await Quiz.find({ userId: req.user._id }).sort({ updatedAt: -1 }).limit(L.maxQuizzesPerUser);
  res.json({ quizzes: docs.map(d => Quiz.toRecord(d, { withQuestions: false })) });
}));

// ─── POST /api/quizzes  { title, categoryId?, questions[] } ──────────────────
router.post('/', asyncHandler(async (req, res) => {
  const body = onlyKeys(req.body, ['title', 'categoryId', 'questions']);
  const title = trimmed(body.title, { min: 1, max: L.titleMax, field: 'title' });
  let categoryId = null;
  if (body.categoryId !== undefined && body.categoryId !== null) {
    categoryId = requireString(body.categoryId, { min: 1, max: 100, field: 'categoryId' });
    if (!req.user.categories?.some(c => c.id === categoryId)) throw badRequest('Invalid categoryId');
  }
  if (!Array.isArray(body.questions) || body.questions.length < L.minQuestions || body.questions.length > L.maxQuestions)
    throw badRequest(`questions must have ${L.minQuestions}–${L.maxQuestions} items`);
  const questions = body.questions.map(readQuestion);

  if (await Quiz.countDocuments({ userId: req.user._id }) >= L.maxQuizzesPerUser)
    return res.status(409).json({ message: `You can keep up to ${L.maxQuizzesPerUser} quizzes. Delete one first.` });

  const quiz = await Quiz.create({ userId: req.user._id, title, categoryId, questions });
  res.status(201).json(Quiz.toRecord(quiz));
}));

// ─── GET /api/quizzes/:id ────────────────────────────────────────────────────
router.get('/:id', asyncHandler(async (req, res) => {
  const id = requireObjectId(req.params.id, { field: 'quiz id' });
  const quiz = await Quiz.findOne({ _id: id, userId: req.user._id });
  if (!quiz) return notFound(res);
  res.json(Quiz.toRecord(quiz));
}));

// ─── DELETE /api/quizzes/:id ─────────────────────────────────────────────────
// Review items keep their own copy of each question, so deleting a quiz
// doesn't break the review queue. Attempts go with the quiz.
router.delete('/:id', asyncHandler(async (req, res) => {
  const id = requireObjectId(req.params.id, { field: 'quiz id' });
  const r = await Quiz.deleteOne({ _id: id, userId: req.user._id });
  if (r.deletedCount === 0) return notFound(res);
  await QuizAttempt.deleteMany({ userId: req.user._id, quizId: id });
  res.json({ deleted: true });
}));

// ─── POST /api/quizzes/:id/attempts ──────────────────────────────────────────
// Body: { attemptKey, answers: [{ questionId, choiceIndex }] } — one per question.
// Graded on the server. Missed questions are added to the review queue
// best-effort: the attempt is saved first, so a queue failure never loses the
// result. Retrying with the same attemptKey returns the stored attempt (and
// retries a failed enqueue) without grading or enqueueing twice.
router.post('/:id/attempts', asyncHandler(async (req, res) => {
  const id = requireObjectId(req.params.id, { field: 'quiz id' });
  const body = onlyKeys(req.body, ['attemptKey', 'answers']);
  if (typeof body.attemptKey !== 'string' || !IDEMPOTENCY_KEY_RE.test(body.attemptKey))
    throw badRequest('attemptKey must be 8–64 characters of A–Z, a–z, 0–9, _ or -');

  const quiz = await Quiz.findOne({ _id: id, userId: req.user._id });
  if (!quiz) return notFound(res);

  const tz = resolveTimezone(req.user);
  const today = userTodayStr(tz);
  const userId = req.user._id;

  const runEnqueue = async (attempt) => {
    const missed = attempt.answers.filter(a => !a.correct).map(a => a.questionId);
    if (!missed.length) {
      attempt.review = { status: 'none', queued: 0 };
    } else {
      try {
        const queued = await enqueueMisses({ userId, quiz, missedQuestionIds: missed, attemptKey: attempt.attemptKey, today, log: req.log });
        attempt.review = { status: 'queued', queued };
      } catch (err) {
        req.log.error({ err, quizId: String(quiz._id) }, '[review] failed to enqueue missed questions');
        attempt.review = { status: 'failed', queued: 0 };
      }
    }
    try { await attempt.save(); } catch (err) { req.log.warn({ err }, '[review] failed to save attempt review status'); }
    return attempt;
  };
  const respond = (attempt, status, duplicate) => res.status(status).json({
    attempt: QuizAttempt.toRecord(attempt),
    duplicate,
    review: {
      status: attempt.review.status,
      queued: attempt.review.queued,
      // A miss is always due the next local day (SM-2 failing grade → 1 day).
      nextReviewDate: attempt.review.queued > 0 ? shiftDateStr(today, 1) : null,
    },
  });

  const prior = await QuizAttempt.findOne({ userId, attemptKey: body.attemptKey });
  if (prior) {
    if (String(prior.quizId) !== String(quiz._id)) return res.status(409).json({ message: 'attemptKey was already used for another quiz' });
    if (prior.review.status === 'failed' || prior.review.status === 'pending') await runEnqueue(prior);
    return respond(prior, 200, true);
  }

  // Grade: exactly one answer per question, each in range.
  if (!Array.isArray(body.answers) || body.answers.length !== quiz.questions.length)
    throw badRequest(`answers must contain exactly ${quiz.questions.length} item(s), one per question`);
  const byId = new Map(quiz.questions.map(q => [String(q._id), q]));
  const seen = new Set();
  const answers = body.answers.map((raw, i) => {
    onlyKeys(raw, ['questionId', 'choiceIndex'], `answers[${i}]`);
    const qid = requireObjectId(raw.questionId, { field: `answers[${i}].questionId` });
    const q = byId.get(qid);
    if (!q) throw badRequest(`answers[${i}].questionId is not in this quiz`);
    if (seen.has(qid)) throw badRequest(`answers[${i}].questionId is answered twice`);
    seen.add(qid);
    const choiceIndex = requireInt(raw.choiceIndex, { min: 0, max: q.choices.length - 1, field: `answers[${i}].choiceIndex` });
    return { questionId: q._id, choiceIndex, correct: choiceIndex === q.correctIndex };
  });

  let attempt;
  try {
    attempt = await QuizAttempt.create({
      userId, quizId: quiz._id, attemptKey: body.attemptKey, answers,
      score: answers.filter(a => a.correct).length, total: answers.length,
      review: { status: 'pending', queued: 0 },
    });
  } catch (err) {
    if (err?.code !== 11000) throw err;
    const raced = await QuizAttempt.findOne({ userId, attemptKey: body.attemptKey });
    return respond(raced, 200, true);
  }
  await runEnqueue(attempt);
  respond(attempt, 201, false);
}));

export default router;
