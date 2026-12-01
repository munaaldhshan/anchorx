import mongoose from 'mongoose';
import { GENERAL_NOTICE } from '../services/study/general.js';

// A saved conversation in one course, so the student can come back to earlier
// answers. Assistant messages keep the validated answer and its page
// citations; nothing else (no prompts, no raw model output).

export const MAX_CHATS_PER_COURSE = 50;
export const MAX_MESSAGES_PER_CHAT = 100;
// general = not in the notes; a labelled general-knowledge explanation (services/study/general.js).
export const ANSWER_STATUSES = Object.freeze(['answered', 'general', 'not_found', 'unavailable']);
export const ANSWER_SOURCES = Object.freeze(['llm', 'fallback', 'cache', 'none']);

const CitationSchema = new mongoose.Schema({
  n:          { type: Number, required: true },        // [p. …] marker order in the text
  materialId: { type: mongoose.Schema.Types.ObjectId, required: true },
  fileName:   { type: String, default: null },
  page:       { type: Number, required: true },
  quote:      { type: String, default: '' },           // short excerpt of the cited chunk
}, { _id: false });

const MessageSchema = new mongoose.Schema({
  role:      { type: String, enum: ['user', 'assistant'], required: true },
  content:   { type: String, required: true },          // question, or answer text
  status:    { type: String, enum: ANSWER_STATUSES, default: null },
  source:    { type: String, enum: ANSWER_SOURCES, default: null },
  citations: { type: [CitationSchema], default: undefined },
  feedback:  { type: String, enum: ['up', 'down', null], default: null },
  createdAt: { type: Date, default: Date.now },
});

const StudyChatSchema = new mongoose.Schema({
  userId:   { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  courseId: { type: mongoose.Schema.Types.ObjectId, ref: 'Course', required: true, index: true },
  title:    { type: String, default: 'New chat', maxlength: 80 },
  messages: { type: [MessageSchema], default: [] },
}, { timestamps: true });

StudyChatSchema.statics.messageRecord = function (m) {
  return {
    id: m._id.toString(),
    role: m.role,
    content: m.content,
    ...(m.role === 'assistant' ? {
      status: m.status, source: m.source, feedback: m.feedback ?? null,
      ...(m.status === 'general' ? { notice: GENERAL_NOTICE } : {}),
      citations: (m.citations ?? []).map(c => ({ n: c.n, materialId: c.materialId.toString(), fileName: c.fileName, page: c.page, quote: c.quote })),
    } : {}),
    createdAt: m.createdAt,
  };
};

StudyChatSchema.statics.toRecord = function (doc, { withMessages = true } = {}) {
  const last = doc.messages[doc.messages.length - 1];
  return {
    id: doc._id.toString(),
    courseId: doc.courseId.toString(),
    title: doc.title,
    messageCount: doc.messages.length,
    preview: last ? last.content.slice(0, 120) : '',
    updatedAt: doc.updatedAt,
    ...(withMessages ? { messages: doc.messages.map(m => this.messageRecord(m)) } : {}),
  };
};

export default mongoose.model('StudyChat', StudyChatSchema);
