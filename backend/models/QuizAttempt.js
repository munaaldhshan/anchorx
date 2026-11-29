import mongoose from 'mongoose';

// One graded quiz attempt. Graded server-side from the stored quiz; the
// client only sends choice indexes. `attemptKey` is a client-generated
// idempotency key: a retried submission returns this document instead of
// grading (and enqueueing misses) twice.
const AnswerSchema = new mongoose.Schema({
  questionId:  { type: mongoose.Schema.Types.ObjectId, required: true },
  choiceIndex: { type: Number, required: true },
  correct:     { type: Boolean, required: true },
}, { _id: false });

const QuizAttemptSchema = new mongoose.Schema({
  userId:     { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  quizId:     { type: mongoose.Schema.Types.ObjectId, ref: 'Quiz', required: true },
  attemptKey: { type: String, required: true },
  answers:    { type: [AnswerSchema], default: [] },
  score:      { type: Number, required: true },
  total:      { type: Number, required: true },
  // Outcome of adding misses to the review queue. 'failed' never loses the
  // attempt itself; a retry with the same attemptKey tries the queue again.
  review: {
    status: { type: String, enum: ['pending', 'queued', 'none', 'failed'], default: 'pending' },
    queued: { type: Number, default: 0 },
  },
}, { timestamps: true });

QuizAttemptSchema.index({ userId: 1, attemptKey: 1 }, { unique: true });
QuizAttemptSchema.index({ userId: 1, quizId: 1, createdAt: -1 });

QuizAttemptSchema.statics.toRecord = function (doc) {
  return {
    id:      doc._id.toString(),
    quizId:  doc.quizId.toString(),
    score:   doc.score,
    total:   doc.total,
    answers: doc.answers.map(a => ({ questionId: a.questionId.toString(), choiceIndex: a.choiceIndex, correct: a.correct })),
    review:  { status: doc.review?.status ?? 'none', queued: doc.review?.queued ?? 0 },
    createdAt: doc.createdAt,
  };
};

export default mongoose.model('QuizAttempt', QuizAttemptSchema);
