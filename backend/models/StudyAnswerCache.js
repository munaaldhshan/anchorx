import mongoose from 'mongoose';

// Answers already given in a course, reused for the same or a very similar
// question so no search and no answer generation is needed (0 answer tokens).
//
// An entry is valid only for the course's `materialsVersion` it was made
// from and the memory `prefsKey` that shaped it: uploading or deleting a
// file, or changing preferences, makes old entries stale. Entries expire
// after CACHE_TTL_DAYS.

export const CACHE_TTL_DAYS = 30;

const StudyAnswerCacheSchema = new mongoose.Schema({
  userId:   { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  courseId: { type: mongoose.Schema.Types.ObjectId, ref: 'Course', required: true },
  materialsVersion: { type: Number, required: true },
  prefsKey:  { type: String, default: '' },
  questionHash: { type: String, required: true },       // sha256 of the normalized question
  question:     { type: String, required: true },
  embedding:    { type: [Number], default: undefined }, // for similar-question matches
  answer: {
    status:    { type: String, required: true },
    text:      { type: String, required: true },
    citations: { type: Array, default: [] },
  },
  hits:      { type: Number, default: 0 },
  expiresAt: { type: Date, required: true },
}, { timestamps: true });

StudyAnswerCacheSchema.index({ userId: 1, courseId: 1, questionHash: 1 });
StudyAnswerCacheSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export default mongoose.model('StudyAnswerCache', StudyAnswerCacheSchema);
