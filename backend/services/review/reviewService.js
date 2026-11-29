// Spaced Repetition queue. The ONLY code that writes schedule fields
// (easeFactor / interval / repetitions / nextReviewDate). Every query is
// scoped to the authenticated user's id passed in by the route.
//
// Concurrency & idempotency:
//   - ReviewLog.opKey is unique per user: an operation that already ran
//     (same review id, or the same quiz attempt + question) is never applied
//     again — the stored result is returned instead.
//   - Schedule updates are conditional on ReviewItem.version, so two
//     different operations can't both apply on top of the same old state.
//   - Reviews also require the item to be due, and every review moves the
//     due date to tomorrow or later, so a double-tap can't count twice.
import ReviewItem, { MAX_REVIEW_ITEMS_PER_USER } from '../../models/ReviewItem.js';
import ReviewLog from '../../models/ReviewLog.js';
import { schedule, INITIAL_STATE, INCORRECT_GRADE, PASSING_GRADE } from './sm2.js';
import { questionKeyFor } from './identity.js';
import logger from '../../utils/logger.js';

const MAX_TRIES = 3;

function httpError(status, message, code) {
  const err = new Error(message);
  err.status = status;
  if (code) err.code = code;
  return err;
}

const stateOf = (d) => ({
  easeFactor: d.easeFactor, interval: d.interval, repetitions: d.repetitions, nextReviewDate: d.nextReviewDate,
});

async function writeLog(entry, log) {
  try {
    await ReviewLog.create(entry);
  } catch (err) {
    // Duplicate = a concurrent identical op logged first; anything else is
    // logged but doesn't undo a schedule change the user already saw.
    if (err?.code !== 11000) log.warn({ err }, '[review] failed to write review log');
  }
}

/**
 * Apply one SM-2 grade to an existing item, at most once per opKey.
 * @returns { item, applied: boolean, log }
 */
async function applyGrade({ userId, itemId, grade, correct, opKey, kind, today, now, requireDue, log }) {
  for (let attempt = 0; attempt < MAX_TRIES; attempt++) {
    const done = await ReviewLog.findOne({ userId, opKey }).lean();
    if (done) {
      if (String(done.itemId) !== String(itemId)) throw httpError(409, 'This review id was already used for another question', 'REVIEW_ID_REUSED');
      const item = await ReviewItem.findOne({ _id: itemId, userId });
      if (!item) throw httpError(404, 'Review item not found');
      return { item, applied: false, log: done };
    }

    const item = await ReviewItem.findOne({ _id: itemId, userId }).lean();
    if (!item) throw httpError(404, 'Review item not found');
    if (requireDue && item.nextReviewDate > today)
      throw httpError(409, `This question isn't due until ${item.nextReviewDate}`, 'NOT_DUE');

    const before = stateOf(item);
    const after = schedule(item, grade, today);
    const filter = { _id: item._id, userId, version: item.version };
    if (requireDue) filter.nextReviewDate = { $lte: today };
    const updated = await ReviewItem.findOneAndUpdate(
      filter,
      {
        $set: { ...after, lastReviewedAt: now, lastGrade: grade },
        $inc: { version: 1, reviewCount: 1, lapses: grade < PASSING_GRADE ? 1 : 0 },
      },
      { returnDocument: 'after' },
    );
    if (!updated) continue;   // changed underneath us → re-check the ledger and retry

    const entry = { userId, itemId: item._id, opKey, kind, grade, correct, today, before, after };
    await writeLog(entry, log);
    return { item: updated, applied: true, log: entry };
  }
  throw httpError(409, 'This question was updated at the same time. Please try again.', 'CONFLICT');
}

// ─── Queue reads ─────────────────────────────────────────────────────────────

/** Items due on or before `today` (overdue included), oldest due first. */
export async function getDue(userId, today, { limit = 20 } = {}) {
  const filter = { userId, nextReviewDate: { $lte: today } };
  const [items, total] = await Promise.all([
    ReviewItem.find(filter).sort({ nextReviewDate: 1, createdAt: 1, _id: 1 }).limit(limit),
    ReviewItem.countDocuments(filter),
  ]);
  return { items, total };
}

// ─── Review submission ───────────────────────────────────────────────────────

/**
 * Record a grade for a due item.
 * @param choiceIndex optional; for multiple-choice items a wrong choice can
 *                    only be graded as failing (< 3).
 */
export async function submitReview({ userId, itemId, reviewId, grade, choiceIndex, today, now = new Date(), log = logger }) {
  let correct = null;
  if (choiceIndex !== undefined) {
    const item = await ReviewItem.findOne({ _id: itemId, userId }, { choices: 1, correctIndex: 1 }).lean();
    if (!item) throw httpError(404, 'Review item not found');
    if (!item.choices?.length) throw httpError(400, 'choiceIndex is only allowed for multiple-choice questions');
    if (choiceIndex >= item.choices.length) throw httpError(400, `choiceIndex must be < ${item.choices.length}`);
    correct = choiceIndex === item.correctIndex;
    if (!correct && grade >= PASSING_GRADE)
      throw httpError(400, 'An incorrect answer must be graded below 3', 'GRADE_MISMATCH');
  }
  return applyGrade({
    userId, itemId, grade, correct, opKey: `review:${reviewId}`, kind: 'REVIEW', today, now, requireDue: true, log,
  });
}

// ─── Quiz misses → queue ─────────────────────────────────────────────────────

/**
 * Enqueue (or update) one missed quiz question as an SM-2 failing review
 * (grade INCORRECT_GRADE). Never accepts schedule fields from the caller.
 * @returns 'queued' | 'duplicate' | 'limit'
 */
export async function enqueueMiss({ userId, quiz, question, attemptKey, today, now = new Date(), log = logger }) {
  const questionKey = questionKeyFor({ questionId: question._id });
  const opKey = `quiz:${attemptKey}:${question._id}`;
  if (await ReviewLog.exists({ userId, opKey })) return 'duplicate';

  const existing = await ReviewItem.findOne({ userId, questionKey }, { _id: 1 }).lean();
  if (existing) {
    const r = await applyGrade({
      userId, itemId: existing._id, grade: INCORRECT_GRADE, correct: false, opKey, kind: 'QUIZ_MISS', today, now, requireDue: false, log,
    });
    return r.applied ? 'queued' : 'duplicate';
  }

  if (await ReviewItem.countDocuments({ userId }) >= MAX_REVIEW_ITEMS_PER_USER) {
    log.warn({ userId: String(userId) }, '[review] queue full; miss not enqueued');
    return 'limit';
  }

  const after = schedule(INITIAL_STATE, INCORRECT_GRADE, today);
  let created;
  try {
    created = await ReviewItem.create({
      userId,
      questionKey,
      prompt: question.prompt,
      choices: [...question.choices],
      correctIndex: question.correctIndex,
      answer: question.choices[question.correctIndex],
      explanation: question.explanation ?? null,
      source: { kind: 'QUIZ', quizId: quiz._id, questionId: question._id, quizTitle: quiz.title, categoryId: quiz.categoryId ?? null },
      ...after,
      lastReviewedAt: now,
      lastGrade: INCORRECT_GRADE,
      reviewCount: 1,
      lapses: 1,
    });
  } catch (err) {
    if (err?.code !== 11000) throw err;
    // Created concurrently by another request: update that entry instead.
    return enqueueMiss({ userId, quiz, question, attemptKey, today, now, log });
  }
  await writeLog({
    userId, itemId: created._id, opKey, kind: 'QUIZ_MISS', grade: INCORRECT_GRADE, correct: false, today,
    before: { ...INITIAL_STATE, nextReviewDate: null }, after,
  }, log);
  return 'queued';
}

/**
 * Enqueue every missed question of an attempt. Throws only for unexpected
 * errors; the caller keeps the attempt regardless.
 * @returns number of questions queued or updated
 */
export async function enqueueMisses({ userId, quiz, missedQuestionIds, attemptKey, today, now, log = logger }) {
  const byId = new Map(quiz.questions.map(q => [String(q._id), q]));
  let queued = 0;
  for (const id of missedQuestionIds) {
    const question = byId.get(String(id));
    if (!question) continue;
    const r = await enqueueMiss({ userId, quiz, question, attemptKey, today, now, log });
    if (r === 'queued' || r === 'duplicate') queued++;
  }
  return queued;
}
