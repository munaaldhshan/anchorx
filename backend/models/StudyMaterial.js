import mongoose from 'mongoose';

// One uploaded file (lecture PDF or photo) in a course. The original file is
// NOT stored: it is read once, its text is kept per page in MaterialPage,
// and the upload buffer is dropped.
//
//   PROCESSING → READY   text extracted (some pages may still be empty)
//              → FAILED  unreadable file, or processing was interrupted

export const MATERIAL_STATUSES = Object.freeze(['PROCESSING', 'READY', 'FAILED']);
export const MATERIAL_LIMITS = Object.freeze({
  maxFileBytes:        20 * 1024 * 1024,
  maxPagesPerFile:     300,
  maxMaterialsPerUser: 50,
  maxPagesPerUser:     2000,
});

const StudyMaterialSchema = new mongoose.Schema({
  userId:    { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  courseId:  { type: mongoose.Schema.Types.ObjectId, ref: 'Course', required: true, index: true },
  fileName:  { type: String, required: true, maxlength: 200 },
  mimeType:  { type: String, required: true },
  sizeBytes: { type: Number, required: true },
  status:    { type: String, enum: MATERIAL_STATUSES, default: 'PROCESSING' },
  error:     { type: String, default: null },        // user-safe message when FAILED
  pageCount: { type: Number, default: 0 },
  // How each page's text was obtained.
  textPages: { type: Number, default: 0 },           // from the PDF's text layer
  ocrPages:  { type: Number, default: 0 },           // read from the image by the model
  emptyPages: { type: Number, default: 0 },          // no readable text
  // Search index (RAG): chunks of the page text, and how many have a
  // meaning vector. Chunks without one are found by keywords and get
  // embedded later (on the next search).
  chunkCount:     { type: Number, default: 0 },
  embeddedChunks: { type: Number, default: 0 },
  processedAt: { type: Date, default: null },
}, { timestamps: true });

StudyMaterialSchema.statics.toRecord = function (doc) {
  return {
    id:         doc._id.toString(),
    courseId:   doc.courseId.toString(),
    fileName:   doc.fileName,
    mimeType:   doc.mimeType,
    sizeBytes:  doc.sizeBytes,
    status:     doc.status,
    error:      doc.error ?? null,
    pageCount:  doc.pageCount,
    textPages:  doc.textPages,
    ocrPages:   doc.ocrPages,
    emptyPages: doc.emptyPages,
    chunkCount:     doc.chunkCount ?? 0,
    embeddedChunks: doc.embeddedChunks ?? 0,
    createdAt:  doc.createdAt,
    processedAt: doc.processedAt ?? null,
  };
};

export default mongoose.model('StudyMaterial', StudyMaterialSchema);
