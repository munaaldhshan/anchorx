import mongoose from 'mongoose';

// The text of one page of a StudyMaterial. One document per page keeps large
// PDFs under MongoDB's 16 MB document limit, and lets citations point to an
// exact page. Step 2 (RAG) splits these into chunks and embeds them.

export const PAGE_SOURCES = Object.freeze(['text', 'ocr', 'empty']);

const MaterialPageSchema = new mongoose.Schema({
  userId:     { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  courseId:   { type: mongoose.Schema.Types.ObjectId, ref: 'Course', required: true },
  materialId: { type: mongoose.Schema.Types.ObjectId, ref: 'StudyMaterial', required: true },
  page:       { type: Number, required: true, min: 1 },          // 1-based page number
  text:       { type: String, default: '' },
  source:     { type: String, enum: PAGE_SOURCES, required: true },
}, { timestamps: true });

MaterialPageSchema.index({ materialId: 1, page: 1 }, { unique: true });
MaterialPageSchema.index({ userId: 1, courseId: 1 });

export default mongoose.model('MaterialPage', MaterialPageSchema);
