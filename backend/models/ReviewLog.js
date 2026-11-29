import mongoose from 'mongoose';

// Append-only history of every SM-2 application (a review, or a quiz miss).
// `opKey` is unique per user and doubles as the idempotency ledger:
//   review:<client reviewId>                 — POST /api/review/items/:id/reviews
//   quiz:<attemptKey>:<questionId>           — a miss from a graded quiz attempt
// so the same operation can never move a schedule twice.
const StateSchema = new mongoose.Schema({
  easeFactor: Number, interval: Number, repetitions: Number, nextReviewDate: String,
}, { _id: false });

const ReviewLogSchema = new mongoose.Schema({
  userId:  { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  itemId:  { type: mongoose.Schema.Types.ObjectId, ref: 'ReviewItem', required: true },
  opKey:   { type: String, required: true, maxlength: 140 },
  kind:    { type: String, enum: ['REVIEW', 'QUIZ_MISS'], required: true },
  grade:   { type: Number, required: true, min: 0, max: 5 },
  correct: { type: Boolean, default: null },
  today:   { type: String, required: true },             // local day it was applied
  before:  { type: StateSchema, required: true },
  after:   { type: StateSchema, required: true },
}, { timestamps: true });

ReviewLogSchema.index({ userId: 1, opKey: 1 }, { unique: true });
ReviewLogSchema.index({ userId: 1, itemId: 1, createdAt: -1 });

export default mongoose.model('ReviewLog', ReviewLogSchema);
