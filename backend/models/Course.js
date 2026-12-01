import mongoose from 'mongoose';

// A course (subject) in the Subject Assistant. Its materials, chats and
// quizzes belong to it and are deleted with it. Separate from the focus
// session categories (max 3) so a student can add a whole semester; it can
// link to one of those categories with `categoryId`.

export const MAX_COURSES_PER_USER = 20;

const CourseSchema = new mongoose.Schema({
  userId:     { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  name:       { type: String, required: true, trim: true, maxlength: 60 },
  categoryId: { type: String, default: null },   // optional link to User.categories[].id
  // Bumped whenever a material becomes READY or is deleted. Cached answers
  // remember the version they were made from, so changing the notes makes
  // old answers stale automatically (services/study/cache.js).
  materialsVersion: { type: Number, default: 0 },
}, { timestamps: true });

CourseSchema.statics.toRecord = function (doc, extra = {}) {
  return {
    id:         doc._id.toString(),
    name:       doc.name,
    categoryId: doc.categoryId ?? null,
    createdAt:  doc.createdAt,
    ...extra,
  };
};

export default mongoose.model('Course', CourseSchema);
