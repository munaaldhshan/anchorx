import mongoose from 'mongoose';

// A quiz or a set of flashcards generated from a course's materials. Every
// question/card points to the page it came from. Quiz attempts are scored on
// the server and (with memory consent) update weak/mastered topics.

export const SET_KINDS = Object.freeze(['quiz', 'flashcards']);
export const MAX_SETS_PER_COURSE = 100;

const SourceFields = {
  materialId: { type: mongoose.Schema.Types.ObjectId, required: true },
  fileName:   { type: String, default: null },
  page:       { type: Number, required: true },
};

const QuestionSchema = new mongoose.Schema({
  question:    { type: String, required: true },
  options:     { type: [String], required: true },     // exactly 4
  answerIndex: { type: Number, required: true, min: 0, max: 3 },
  explanation: { type: String, required: true },
  ...SourceFields,
});   // _id kept: the spaced-repetition queue identifies a missed question by it

const CardSchema = new mongoose.Schema({
  front: { type: String, required: true },
  back:  { type: String, required: true },
  ...SourceFields,
}, { _id: false });

const AttemptSchema = new mongoose.Schema({
  answers: { type: [Number], required: true },
  correct: { type: Number, required: true },
  total:   { type: Number, required: true },
  takenAt: { type: Date, default: Date.now },
}, { _id: false });

const StudySetSchema = new mongoose.Schema({
  userId:   { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  courseId: { type: mongoose.Schema.Types.ObjectId, ref: 'Course', required: true, index: true },
  kind:     { type: String, enum: SET_KINDS, required: true },
  title:    { type: String, required: true, maxlength: 120 },
  topic:    { type: String, default: null, maxlength: 80 },
  questions: { type: [QuestionSchema], default: undefined },
  cards:     { type: [CardSchema], default: undefined },
  attempts:  { type: [AttemptSchema], default: [] },
}, { timestamps: true });

const source = (x) => ({ materialId: x.materialId.toString(), fileName: x.fileName, page: x.page });

StudySetSchema.statics.toRecord = function (doc, { reveal = false } = {}) {
  const best = doc.attempts.reduce((b, a) => (b && b.correct >= a.correct ? b : a), null);
  return {
    id: doc._id.toString(),
    courseId: doc.courseId.toString(),
    kind: doc.kind,
    title: doc.title,
    topic: doc.topic,
    createdAt: doc.createdAt,
    attempts: doc.attempts.length,
    bestScore: best ? { correct: best.correct, total: best.total } : null,
    ...(doc.kind === 'quiz' ? {
      // Answers and explanations are revealed only after an attempt (or on request).
      questions: doc.questions.map(q => ({
        question: q.question, options: q.options, ...source(q),
        ...(reveal ? { answerIndex: q.answerIndex, explanation: q.explanation } : {}),
      })),
    } : {
      cards: doc.cards.map(c => ({ front: c.front, back: c.back, ...source(c) })),
    }),
  };
};

export default mongoose.model('StudySet', StudySetSchema);
