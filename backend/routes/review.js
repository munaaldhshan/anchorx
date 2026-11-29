// Spaced Repetition review queue. Mounted at /api/review.
// Only the authenticated user's own items are ever read or changed; no route
// accepts a user id or any schedule field (ease factor, interval,
// repetitions, due date) — those are computed by SM-2 in services/review.
import express from 'express';
import auth from '../middleware/auth.js';
import asyncHandler from '../middleware/asyncHandler.js';
import { requireInt, requireObjectId, badRequest } from '../middleware/validate.js';
import ReviewItem from '../models/ReviewItem.js';
import { getDue, submitReview } from '../services/review/reviewService.js';
import { resolveTimezone, userTodayStr } from '../utils/datetime.js';
import { IDEMPOTENCY_KEY_RE } from './quizzes.js';

const router = express.Router();
router.use(auth);

const todayFor = (user) => userTodayStr(resolveTimezone(user));

// ─── GET /api/review/due?limit=20 ────────────────────────────────────────────
// Items due on or before today in the user's timezone (overdue included),
// oldest due first. `total` is the full due count; `items` is capped by limit.
router.get('/due', asyncHandler(async (req, res) => {
  const limit = req.query.limit === undefined ? 20 : requireInt(req.query.limit, { min: 1, max: 50, field: 'limit' });
  const today = todayFor(req.user);
  const { items, total } = await getDue(req.user._id, today, { limit });
  res.json({ today, total, items: items.map(d => ReviewItem.toRecord(d)) });
}));

// ─── POST /api/review/items/:id/reviews  { reviewId, grade, choiceIndex? } ───
// grade: SM-2 quality 0–5 (UI: Again 1 · Hard 3 · Good 4 · Easy 5;
// right/wrong only: 4 / 1). reviewId is a client idempotency key: retrying
// the same request returns the same result without applying it twice.
router.post('/items/:id/reviews', asyncHandler(async (req, res) => {
  const itemId = requireObjectId(req.params.id, { field: 'review item id' });
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('Request body must be a JSON object');
  const extra = Object.keys(body).filter(k => !['reviewId', 'grade', 'choiceIndex'].includes(k));
  if (extra.length) throw badRequest(`Unexpected field(s): ${extra.join(', ')}`);
  if (typeof body.reviewId !== 'string' || !IDEMPOTENCY_KEY_RE.test(body.reviewId))
    throw badRequest('reviewId must be 8–64 characters of A–Z, a–z, 0–9, _ or -');
  if (typeof body.grade !== 'number') throw badRequest('grade must be an integer from 0 to 5');
  const grade = requireInt(body.grade, { min: 0, max: 5, field: 'grade' });
  if (body.choiceIndex !== undefined && typeof body.choiceIndex !== 'number') throw badRequest('choiceIndex must be an integer');
  const choiceIndex = body.choiceIndex === undefined ? undefined
    : requireInt(body.choiceIndex, { min: 0, max: 10, field: 'choiceIndex' });

  const { item, applied, log } = await submitReview({
    userId: req.user._id, itemId, reviewId: body.reviewId, grade, choiceIndex, today: todayFor(req.user), log: req.log,
  });
  res.status(applied ? 201 : 200).json({
    item: ReviewItem.toRecord(item),
    review: {
      grade: log.grade,
      correct: log.correct ?? null,
      interval: log.after.interval,
      nextReviewDate: log.after.nextReviewDate,
      duplicate: !applied,
    },
  });
}));

export default router;
