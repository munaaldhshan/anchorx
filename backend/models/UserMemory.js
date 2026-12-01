import mongoose from 'mongoose';

// Learning memory: short facts about how the student studies, which the AI
// features use for personalization. The student controls it:
//   - nothing is collected or used unless User.settings.aiMemory is on;
//   - every item can be viewed, edited and deleted (GET/PATCH/DELETE /api/memory);
//   - items come from structured signals (quiz scores, session history) or
//     from the student — never from saved chat text;
//   - inferred items expire after INFERRED_RETENTION_DAYS; all items are
//     deleted with the account.

export const MEMORY_KINDS = Object.freeze(['preference', 'weak_topic', 'mastered_topic', 'goal']);
export const MEMORY_SOURCES = Object.freeze(['inferred', 'user']);
export const MAX_MEMORY_ITEMS = 50;
export const INFERRED_RETENTION_DAYS = 180;

const UserMemorySchema = new mongoose.Schema({
  userId:   { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  kind:     { type: String, enum: MEMORY_KINDS, required: true },
  text:     { type: String, required: true, maxlength: 160 },
  topic:    { type: String, default: null, maxlength: 80 },
  courseId: { type: mongoose.Schema.Types.ObjectId, ref: 'Course', default: null },
  source:   { type: String, enum: MEMORY_SOURCES, required: true },
  // Stable identity for inferred items so new evidence updates instead of duplicating.
  key:      { type: String, default: null },
  evidence: { type: String, default: null, maxlength: 160 },   // e.g. "Quiz on 2026-11-30: 2/5"
  expiresAt: { type: Date, default: null },                    // null = kept until deleted
}, { timestamps: true });

UserMemorySchema.index({ userId: 1, key: 1 }, { unique: true, partialFilterExpression: { key: { $type: 'string' } } });
UserMemorySchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

UserMemorySchema.statics.toRecord = function (doc) {
  return {
    id: doc._id.toString(),
    kind: doc.kind,
    text: doc.text,
    topic: doc.topic ?? null,
    courseId: doc.courseId ? doc.courseId.toString() : null,
    source: doc.source,
    evidence: doc.evidence ?? null,
    updatedAt: doc.updatedAt,
    expiresAt: doc.expiresAt ?? null,
  };
};

export default mongoose.model('UserMemory', UserMemorySchema);
