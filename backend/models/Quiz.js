import mongoose from 'mongoose';

// A user-authored multiple-choice quiz (the minimal quiz flow that feeds
// Spaced Repetition — the app has no RAG/quiz generation yet). Owned by one
// user; every route filters on { _id, userId }. See docs/spaced-repetition.md.

export const QUIZ_LIMITS = Object.freeze({
  maxQuizzesPerUser: 100,
  titleMax: 100,
  minQuestions: 1,
  maxQuestions: 50,
  promptMax: 500,
  minChoices: 2,
  maxChoices: 6,
  choiceMax: 200,
  explanationMax: 500,
});

const QuestionSchema = new mongoose.Schema({
  prompt:       { type: String, required: true, trim: true, maxlength: QUIZ_LIMITS.promptMax },
  choices:      { type: [String], required: true },
  correctIndex: { type: Number, required: true, min: 0 },
  explanation:  { type: String, default: null, maxlength: QUIZ_LIMITS.explanationMax },
});   // _id kept: it is the question's stable identity (review queue key)

const QuizSchema = new mongoose.Schema({
  userId:     { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  title:      { type: String, required: true, trim: true, maxlength: QUIZ_LIMITS.titleMax },
  categoryId: { type: String, default: null },        // User.categories[].id, optional
  questions:  { type: [QuestionSchema], default: [] },
}, { timestamps: true });

QuizSchema.index({ userId: 1, updatedAt: -1 });

QuizSchema.statics.toRecord = function (doc, { withQuestions = true } = {}) {
  return {
    id:            doc._id.toString(),
    title:         doc.title,
    categoryId:    doc.categoryId ?? null,
    questionCount: doc.questions?.length ?? 0,
    createdAt:     doc.createdAt,
    updatedAt:     doc.updatedAt,
    ...(withQuestions ? {
      questions: (doc.questions ?? []).map(q => ({
        id:           q._id.toString(),
        prompt:       q.prompt,
        choices:      [...q.choices],
        correctIndex: q.correctIndex,
        explanation:  q.explanation ?? null,
      })),
    } : {}),
  };
};

export default mongoose.model('Quiz', QuizSchema);
