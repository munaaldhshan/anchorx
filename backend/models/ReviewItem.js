import mongoose from 'mongoose';
import { INITIAL_EASE_FACTOR, MIN_EASE_FACTOR, MAX_INTERVAL_DAYS } from '../services/review/sm2.js';

// One spaced-repetition queue entry per (user, question). Schedule fields
// are written ONLY by services/review (SM-2); no route accepts them from a
// client. `questionKey` is the dedup identity (services/review/identity.js).
// The question content is copied here so the item stays reviewable even if
// its source quiz is later deleted.
export const MAX_REVIEW_ITEMS_PER_USER = 5000;

const ReviewItemSchema = new mongoose.Schema({
  userId:      { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  questionKey: { type: String, required: true, maxlength: 80 },

  prompt:       { type: String, required: true, maxlength: 500 },
  choices:      { type: [String], default: [] },        // empty → self-graded (reveal answer)
  correctIndex: { type: Number, default: null },
  answer:       { type: String, required: true, maxlength: 500 },
  explanation:  { type: String, default: null, maxlength: 500 },

  // Where it came from, to reconnect it to its quiz / study material.
  source: {
    kind:       { type: String, enum: ['QUIZ'], required: true },
    quizId:     { type: mongoose.Schema.Types.ObjectId, ref: 'Quiz', default: null },
    questionId: { type: mongoose.Schema.Types.ObjectId, default: null },
    quizTitle:  { type: String, default: null, maxlength: 100 },
    categoryId: { type: String, default: null },
  },

  // SM-2 state
  easeFactor:     { type: Number, default: INITIAL_EASE_FACTOR, min: MIN_EASE_FACTOR },
  interval:       { type: Number, default: 0, min: 0, max: MAX_INTERVAL_DAYS },   // days
  repetitions:    { type: Number, default: 0, min: 0 },
  // Local calendar date (YYYY-MM-DD, user's timezone) the item is due.
  nextReviewDate: { type: String, required: true, match: /^\d{4}-\d{2}-\d{2}$/ },
  lastReviewedAt: { type: Date, default: null },        // UTC instant
  lastGrade:      { type: Number, default: null, min: 0, max: 5 },
  reviewCount:    { type: Number, default: 0 },
  lapses:         { type: Number, default: 0 },          // failing grades so far
  // Optimistic-concurrency guard for schedule updates.
  version:        { type: Number, default: 0 },
}, { timestamps: true });

ReviewItemSchema.index({ userId: 1, questionKey: 1 }, { unique: true });
ReviewItemSchema.index({ userId: 1, nextReviewDate: 1, createdAt: 1 });

ReviewItemSchema.statics.toRecord = function (doc) {
  return {
    id:             doc._id.toString(),
    prompt:         doc.prompt,
    choices:        [...(doc.choices ?? [])],
    correctIndex:   doc.correctIndex ?? null,
    answer:         doc.answer,
    explanation:    doc.explanation ?? null,
    source: {
      kind:       doc.source?.kind,
      quizId:     doc.source?.quizId ? doc.source.quizId.toString() : null,
      questionId: doc.source?.questionId ? doc.source.questionId.toString() : null,
      quizTitle:  doc.source?.quizTitle ?? null,
      categoryId: doc.source?.categoryId ?? null,
    },
    easeFactor:     doc.easeFactor,
    interval:       doc.interval,
    repetitions:    doc.repetitions,
    nextReviewDate: doc.nextReviewDate,
    lastReviewedAt: doc.lastReviewedAt ?? null,
    lastGrade:      doc.lastGrade ?? null,
    reviewCount:    doc.reviewCount ?? 0,
    createdAt:      doc.createdAt,
    updatedAt:      doc.updatedAt,
  };
};

export default mongoose.model('ReviewItem', ReviewItemSchema);
