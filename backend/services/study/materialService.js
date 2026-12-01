// Study materials: process an uploaded file into per-page text.
//
//   upload → StudyMaterial (PROCESSING) → [background] processMaterial()
//          → PDF text layer per page (free) → scanned/photo pages via OCR
//          → MaterialPage per page → READY (or FAILED with a user-safe error)
//
// The original file is never stored: the buffer lives only for the duration
// of processMaterial(). Every query is scoped to the owner's userId.
import mongoose from 'mongoose';
import Course from '../../models/Course.js';
import StudyMaterial, { MATERIAL_LIMITS } from '../../models/StudyMaterial.js';
import MaterialPage from '../../models/MaterialPage.js';
import MaterialChunk from '../../models/MaterialChunk.js';
import { extractPdfPages, MIN_TEXT_CHARS } from './extract.js';
import { ocrPages, MAX_OCR_PAGES } from './ocr.js';
import { chunkPages } from './chunker.js';
import { embedDocuments, embeddingModel } from './embeddings.js';
import logger from '../../utils/logger.js';

export const SUPPORTED_TYPES = Object.freeze({
  'application/pdf': 'pdf',
  'image/jpeg': 'image',
  'image/png': 'image',
  'image/webp': 'image',
});

// A material still PROCESSING after this long was interrupted (e.g. a server
// restart during processing) and is reported as FAILED.
export const STALE_PROCESSING_MS = 15 * 60_000;

const FAIL = {
  BAD_PDF:        "Couldn't read this file. Make sure it's a valid PDF.",
  TOO_MANY_PAGES: `This file has too many pages (max ${MATERIAL_LIMITS.maxPagesPerFile}).`,
  USER_PAGES:     `You've reached the limit of ${MATERIAL_LIMITS.maxPagesPerUser} pages across your materials. Delete some to add more.`,
  NO_TEXT:        "Couldn't find any readable text in this file.",
  INTERRUPTED:    'Processing was interrupted. Please upload the file again.',
  UNKNOWN:        'Something went wrong while reading this file. Please try again.',
};

async function fail(materialId, key) {
  await StudyMaterial.updateOne({ _id: materialId, status: 'PROCESSING' }, { $set: { status: 'FAILED', error: FAIL[key], processedAt: new Date() } });
}

/**
 * Turn the uploaded bytes into MaterialPage documents. Never throws: any
 * problem ends as status FAILED with a user-safe message.
 */
export async function processMaterial(materialId, buffer, { log = logger } = {}) {
  const material = await StudyMaterial.findById(materialId);
  if (!material || material.status !== 'PROCESSING') return;
  const { userId, courseId, mimeType } = material;
  try {
    // 1. Text per page.
    let texts;
    if (SUPPORTED_TYPES[mimeType] === 'pdf') {
      ({ pages: texts } = await extractPdfPages(buffer, { maxPages: MATERIAL_LIMITS.maxPagesPerFile }));
    } else {
      texts = [''];   // an image is one page with no text layer
    }

    // 2. Page budget across the user's materials.
    const used = await MaterialPage.countDocuments({ userId });
    if (used + texts.length > MATERIAL_LIMITS.maxPagesPerUser) return fail(materialId, 'USER_PAGES');

    // 3. OCR the pages without a usable text layer (bounded per file).
    const scanned = texts.map((t, i) => (t.length < MIN_TEXT_CHARS ? i + 1 : null)).filter(Boolean);
    const ocr = scanned.length
      ? await ocrPages({ buffer, mimeType, pages: scanned.slice(0, MAX_OCR_PAGES), userId, log })
      : new Map();

    const pages = texts.map((t, i) => {
      const n = i + 1;
      if (t.length >= MIN_TEXT_CHARS) return { page: n, text: t, source: 'text' };
      const o = ocr.get(n);
      if (o && o.length >= MIN_TEXT_CHARS / 3) return { page: n, text: o, source: 'ocr' };
      return { page: n, text: t, source: t ? 'text' : 'empty' };   // keep short text-layer text
    });
    if (!pages.some(p => p.text.length > 0)) return fail(materialId, 'NO_TEXT');

    // 4. Search index: chunk the pages and embed the chunks. Chunks whose
    //    embedding failed are kept and found by keywords until re-embedded.
    const chunks = chunkPages(pages.filter(p => p.text));
    const vectors = await embedDocuments(chunks.map(c => c.text), { userId, log });

    // 5. Save, unless the material was deleted meanwhile.
    if (!(await StudyMaterial.exists({ _id: materialId, status: 'PROCESSING' }))) return;
    await MaterialPage.insertMany(pages.map(p => ({ ...p, userId, courseId, materialId })));
    await MaterialChunk.insertMany(chunks.map((c, i) => ({
      ...c, userId, courseId, materialId,
      ...(vectors[i] ? { embedding: vectors[i], embeddingModel: embeddingModel() } : {}),
    })));
    const counts = {
      pageCount:  pages.length,
      textPages:  pages.filter(p => p.source === 'text' && p.text).length,
      ocrPages:   pages.filter(p => p.source === 'ocr').length,
      emptyPages: pages.filter(p => !p.text).length,
      chunkCount: chunks.length,
      embeddedChunks: vectors.filter(Boolean).length,
    };
    const r = await StudyMaterial.updateOne(
      { _id: materialId, status: 'PROCESSING' },
      { $set: { status: 'READY', error: null, processedAt: new Date(), ...counts } },
    );
    if (r.matchedCount === 0) {   // deleted during the save
      await MaterialPage.deleteMany({ materialId });
      await MaterialChunk.deleteMany({ materialId });
    } else {
      // New notes → cached answers for this course are stale.
      await Course.updateOne({ _id: courseId }, { $inc: { materialsVersion: 1 } });
    }
    log.info({ study: { materialId: String(materialId), ...counts } }, '[study] material ready');
  } catch (err) {
    log.warn({ err: err.message, code: err.code, materialId: String(materialId) }, '[study] material failed');
    await MaterialPage.deleteMany({ materialId });
    await MaterialChunk.deleteMany({ materialId });
    await fail(materialId, FAIL[err.code] ? err.code : 'UNKNOWN');
  }
}

/** Report PROCESSING materials older than STALE_PROCESSING_MS as FAILED. */
export async function failStaleProcessing(filter) {
  await StudyMaterial.updateMany(
    { ...filter, status: 'PROCESSING', createdAt: { $lt: new Date(Date.now() - STALE_PROCESSING_MS) } },
    { $set: { status: 'FAILED', error: FAIL.INTERRUPTED, processedAt: new Date() } },
  );
}

/** Delete a material and its page text. */
export async function deleteMaterial(userId, materialId) {
  const material = await StudyMaterial.findOneAndDelete({ _id: materialId, userId });
  if (!material) return false;
  await Promise.all([
    MaterialPage.deleteMany({ userId, materialId }),
    MaterialChunk.deleteMany({ userId, materialId }),
    // Removed notes → cached answers for this course are stale.
    Course.updateOne({ _id: material.courseId, userId }, { $inc: { materialsVersion: 1 } }),
  ]);
  return true;
}

// Everything that belongs to a course (deleted with it). Imported lazily by
// name so this module doesn't depend on the chat/quiz/cache/memory modules.
const COURSE_OWNED = ['StudyMaterial', 'MaterialPage', 'MaterialChunk', 'StudyChat', 'StudySet', 'StudyAnswerCache', 'UserMemory'];

/** Delete a course and everything in it (materials, text, chunks, chats, quizzes, cache, its memory items). */
export async function deleteCourse(userId, courseId) {
  const r = await Course.deleteOne({ _id: courseId, userId });
  if (r.deletedCount === 0) return false;
  await Promise.all(COURSE_OWNED.map(name => mongoose.model(name).deleteMany({ userId, courseId })));
  return true;
}

/** Account deletion: everything study-related for this user (incl. learning memory). */
export async function deleteAllStudyData(userId) {
  await Promise.all(['Course', ...COURSE_OWNED].map(name => mongoose.model(name).deleteMany({ userId })));
}
