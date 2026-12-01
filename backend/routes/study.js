// Subject Assistant — courses and study materials. Mounted at /api/study
// (auth required). See docs/study.md.
//
// Ownership: every lookup filters on the authenticated user's id; another
// user's course or material is a 404, the same as a missing one.
import express from 'express';
import multer from 'multer';
import rateLimit from 'express-rate-limit';
import auth from '../middleware/auth.js';
import asyncHandler from '../middleware/asyncHandler.js';
import { requireString, requireObjectId, requireInt, badRequest } from '../middleware/validate.js';
import Course, { MAX_COURSES_PER_USER } from '../models/Course.js';
import StudyMaterial, { MATERIAL_LIMITS } from '../models/StudyMaterial.js';
import MaterialPage from '../models/MaterialPage.js';
import {
  SUPPORTED_TYPES, processMaterial, failStaleProcessing, deleteMaterial, deleteCourse,
} from '../services/study/materialService.js';
import { searchCourse } from '../services/study/search.js';
import { answerQuestion } from '../services/study/answer.js';
import { generateStudySet, MIN_ITEMS, MAX_ITEMS } from '../services/study/quiz.js';
import { recordQuizResult } from '../services/memory/memoryService.js';
import StudyChat, { MAX_CHATS_PER_COURSE, MAX_MESSAGES_PER_CHAT } from '../models/StudyChat.js';
import StudySet, { SET_KINDS, MAX_SETS_PER_COURSE } from '../models/StudySet.js';
import { requireEnum } from '../middleware/validate.js';
import mongoose from 'mongoose';
import { enqueueMisses } from '../services/review/reviewService.js';
import { resolveTimezone, userTodayStr } from '../utils/datetime.js';

const router = express.Router();
router.use(auth);

const uploadLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 10,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `study-upload:${req.user._id}`,
  skip: () => process.env.NODE_ENV === 'test',
  message: { message: 'Too many uploads, please slow down' },
});

const searchLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `study-search:${req.user._id}`,
  skip: () => process.env.NODE_ENV === 'test',
  message: { message: 'Too many searches, please slow down' },
});

// Asking questions and generating quizzes call the LLM.
const aiLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `study-ai:${req.user._id}`,
  skip: () => process.env.NODE_ENV === 'test',
  message: { message: 'Too many requests, please slow down' },
});

// In memory only: the file is processed and then dropped, never written to disk.
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MATERIAL_LIMITS.maxFileBytes, files: 1, fields: 0 },
});

function onlyKeys(body, allowed) {
  if (body === undefined || body === null) return {};
  if (typeof body !== 'object' || Array.isArray(body)) throw badRequest('Request body must be a JSON object');
  const extra = Object.keys(body).filter(k => !allowed.includes(k));
  if (extra.length) throw badRequest(`Unexpected field(s): ${extra.join(', ')}`);
  return body;
}

/** The file's real type from its first bytes (the client's MIME type isn't trusted). */
export function sniffMimeType(buf) {
  if (!buf || buf.length < 12) return null;
  if (buf.subarray(0, 5).toString('latin1') === '%PDF-') return 'application/pdf';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

const cleanFileName = (name) => String(name ?? 'file').split(/[\\/]/).pop().replace(/[\u0000-\u001f]/g, '').slice(0, 200) || 'file';

function readCategoryId(user, v) {
  if (v === null) return null;
  const id = requireString(v, { min: 1, max: 100, field: 'categoryId' });
  if (!user.categories?.some(c => c.id === id)) throw badRequest('categoryId is not one of your categories');
  return id;
}

async function findCourse(req) {
  const id = requireObjectId(req.params.courseId, { field: 'course id' });
  return Course.findOne({ _id: id, userId: req.user._id });
}

// ─── Courses ─────────────────────────────────────────────────────────────────

router.get('/courses', asyncHandler(async (req, res) => {
  const courses = await Course.find({ userId: req.user._id }).sort({ createdAt: 1 });
  const counts = await StudyMaterial.aggregate([
    { $match: { userId: req.user._id } },
    { $group: { _id: '$courseId', materials: { $sum: 1 }, pages: { $sum: '$pageCount' } } },
  ]);
  const byCourse = new Map(counts.map(c => [String(c._id), c]));
  res.json({ courses: courses.map(c => Course.toRecord(c, {
    materialCount: byCourse.get(String(c._id))?.materials ?? 0,
    pageCount:     byCourse.get(String(c._id))?.pages ?? 0,
  })) });
}));

router.post('/courses', asyncHandler(async (req, res) => {
  const body = onlyKeys(req.body, ['name', 'categoryId']);
  const name = requireString(body.name, { min: 1, max: 60, field: 'name' }).trim();
  if (!name) throw badRequest('name must not be empty');
  const categoryId = body.categoryId === undefined ? null : readCategoryId(req.user, body.categoryId);
  if (await Course.countDocuments({ userId: req.user._id }) >= MAX_COURSES_PER_USER)
    return res.status(409).json({ message: `You can have up to ${MAX_COURSES_PER_USER} courses. Delete one to add another.` });
  const course = await Course.create({ userId: req.user._id, name, categoryId });
  res.status(201).json({ course: Course.toRecord(course, { materialCount: 0, pageCount: 0 }) });
}));

// GET /courses/by-category/:categoryId → the course linked to one of the
// user's categories, created on first use. The app's course screens are keyed
// by category id, so this lets them reach materials, chats and quizzes without
// a separate "create course" step. The oldest linked course wins, so a rare
// double-create (two taps at once) is harmless.
router.get('/courses/by-category/:categoryId', asyncHandler(async (req, res) => {
  const categoryId = readCategoryId(req.user, req.params.categoryId);
  const category = req.user.categories.find(c => c.id === categoryId);
  let course = await Course.findOne({ userId: req.user._id, categoryId }).sort({ createdAt: 1, _id: 1 });
  let created = false;
  if (!course) {
    if (await Course.countDocuments({ userId: req.user._id }) >= MAX_COURSES_PER_USER)
      return res.status(409).json({ message: `You can have up to ${MAX_COURSES_PER_USER} courses. Delete one to add another.` });
    course = await Course.create({ userId: req.user._id, name: category.name.trim().slice(0, 60) || 'Course', categoryId });
    created = true;
  }
  const [counts] = await StudyMaterial.aggregate([
    { $match: { userId: req.user._id, courseId: course._id } },
    { $group: { _id: null, materials: { $sum: 1 }, pages: { $sum: '$pageCount' } } },
  ]);
  res.status(created ? 201 : 200).json({
    course: Course.toRecord(course, { materialCount: counts?.materials ?? 0, pageCount: counts?.pages ?? 0 }),
    created,
  });
}));

router.patch('/courses/:courseId', asyncHandler(async (req, res) => {
  const body = onlyKeys(req.body, ['name', 'categoryId']);
  const set = {};
  if (body.name !== undefined) {
    set.name = requireString(body.name, { min: 1, max: 60, field: 'name' }).trim();
    if (!set.name) throw badRequest('name must not be empty');
  }
  if (body.categoryId !== undefined) set.categoryId = readCategoryId(req.user, body.categoryId);
  if (!Object.keys(set).length) throw badRequest('Nothing to update');
  const id = requireObjectId(req.params.courseId, { field: 'course id' });
  const course = await Course.findOneAndUpdate({ _id: id, userId: req.user._id }, { $set: set }, { returnDocument: 'after', runValidators: true });
  if (!course) return res.status(404).json({ message: 'Course not found' });
  res.json({ course: Course.toRecord(course) });
}));

// Deletes the course with all its materials and their text.
router.delete('/courses/:courseId', asyncHandler(async (req, res) => {
  const id = requireObjectId(req.params.courseId, { field: 'course id' });
  if (!(await deleteCourse(req.user._id, id))) return res.status(404).json({ message: 'Course not found' });
  res.json({ deleted: true });
}));

// ─── Materials ───────────────────────────────────────────────────────────────

router.get('/courses/:courseId/materials', asyncHandler(async (req, res) => {
  const course = await findCourse(req);
  if (!course) return res.status(404).json({ message: 'Course not found' });
  await failStaleProcessing({ userId: req.user._id, courseId: course._id });
  const materials = await StudyMaterial.find({ userId: req.user._id, courseId: course._id }).sort({ createdAt: -1 });
  res.json({ materials: materials.map(m => StudyMaterial.toRecord(m)) });
}));

// POST multipart/form-data with one field "file" (PDF, JPEG, PNG or WebP, ≤ 20 MB).
// Answers 202 right away; poll GET /materials/:id until status is READY or FAILED.
router.post('/courses/:courseId/materials', uploadLimiter, (req, res, next) => {
  upload.single('file')(req, res, (err) => {
    if (!err) return next();
    if (err.code === 'LIMIT_FILE_SIZE') return res.status(413).json({ message: `File is too large (max ${MATERIAL_LIMITS.maxFileBytes / 1024 / 1024} MB).` });
    return res.status(400).json({ message: 'Upload one file in the "file" field.' });
  });
}, asyncHandler(async (req, res) => {
  const course = await findCourse(req);
  if (!course) return res.status(404).json({ message: 'Course not found' });
  if (!req.file) throw badRequest('Upload one file in the "file" field.');

  const mimeType = sniffMimeType(req.file.buffer);
  if (!mimeType || !SUPPORTED_TYPES[mimeType]) throw badRequest('Only PDF, JPEG, PNG and WebP files are supported.');
  if (await StudyMaterial.countDocuments({ userId: req.user._id }) >= MATERIAL_LIMITS.maxMaterialsPerUser)
    return res.status(409).json({ message: `You can keep up to ${MATERIAL_LIMITS.maxMaterialsPerUser} files. Delete some to add more.` });

  const material = await StudyMaterial.create({
    userId: req.user._id, courseId: course._id,
    fileName: cleanFileName(req.file.originalname), mimeType, sizeBytes: req.file.size,
  });
  // Background: the buffer is released when processing ends.
  const buffer = req.file.buffer;
  setImmediate(() => { processMaterial(material._id, buffer, { log: req.log }); });
  res.status(202).json({ material: StudyMaterial.toRecord(material) });
}));

// ─── Search (RAG retrieval) ──────────────────────────────────────────────────
// POST /courses/:id/search  { query, limit? } → the most relevant page excerpts.
router.post('/courses/:courseId/search', searchLimiter, asyncHandler(async (req, res) => {
  const body = onlyKeys(req.body, ['query', 'limit']);
  const query = requireString(body.query, { min: 1, max: 500, field: 'query' }).trim();
  if (!query) throw badRequest('query must not be empty');
  const limit = body.limit === undefined ? 5 : requireInt(body.limit, { min: 1, max: 10, field: 'limit' });
  const course = await findCourse(req);
  if (!course) return res.status(404).json({ message: 'Course not found' });
  res.json(await searchCourse({ userId: req.user._id, courseId: course._id, query, limit, log: req.log }));
}));

// ─── Course chats (RAG answers with page citations) ─────────────────────────

const chatNotFound = (res) => res.status(404).json({ message: 'Chat not found' });
const titleFrom = (text) => (text.length > 60 ? `${text.slice(0, 57).trimEnd()}…` : text);

router.get('/courses/:courseId/chats', asyncHandler(async (req, res) => {
  const course = await findCourse(req);
  if (!course) return res.status(404).json({ message: 'Course not found' });
  const chats = await StudyChat.find({ userId: req.user._id, courseId: course._id }).sort({ updatedAt: -1 }).limit(MAX_CHATS_PER_COURSE);
  res.json({ chats: chats.map(c => StudyChat.toRecord(c, { withMessages: false })) });
}));

router.post('/courses/:courseId/chats', asyncHandler(async (req, res) => {
  const body = onlyKeys(req.body, ['title']);
  const course = await findCourse(req);
  if (!course) return res.status(404).json({ message: 'Course not found' });
  if (await StudyChat.countDocuments({ userId: req.user._id, courseId: course._id }) >= MAX_CHATS_PER_COURSE)
    return res.status(409).json({ message: `You can keep up to ${MAX_CHATS_PER_COURSE} chats per course. Delete one to start another.` });
  const title = body.title === undefined ? 'New chat' : requireString(body.title, { min: 1, max: 80, field: 'title' }).trim() || 'New chat';
  const chat = await StudyChat.create({ userId: req.user._id, courseId: course._id, title });
  res.status(201).json({ chat: StudyChat.toRecord(chat) });
}));

router.get('/chats/:chatId', asyncHandler(async (req, res) => {
  const id = requireObjectId(req.params.chatId, { field: 'chat id' });
  const chat = await StudyChat.findOne({ _id: id, userId: req.user._id });
  if (!chat) return chatNotFound(res);
  res.json({ chat: StudyChat.toRecord(chat) });
}));

// POST /chats/:id/messages { message } → the answer (from cache, notes or "not found").
router.post('/chats/:chatId/messages', aiLimiter, asyncHandler(async (req, res) => {
  const id = requireObjectId(req.params.chatId, { field: 'chat id' });
  const body = onlyKeys(req.body, ['message']);
  const question = requireString(body.message, { min: 1, max: 1000, field: 'message' }).trim();
  if (!question) throw badRequest('message must not be empty');

  const chat = await StudyChat.findOne({ _id: id, userId: req.user._id });
  if (!chat) return chatNotFound(res);
  if (chat.messages.length + 2 > MAX_MESSAGES_PER_CHAT)
    return res.status(409).json({ message: 'This chat is full. Start a new one.' });
  const course = await Course.findOne({ _id: chat.courseId, userId: req.user._id });
  if (!course) return chatNotFound(res);

  const answer = await answerQuestion({
    user: req.user, course, question,
    history: chat.messages.map(m => ({ role: m.role, content: m.content })),
    log: req.log,
  });
  const now = new Date();
  const update = { $push: { messages: { $each: [
    { role: 'user', content: question, createdAt: now },
    { role: 'assistant', content: answer.text, status: answer.status, source: answer.source, citations: answer.citations, createdAt: new Date(now.getTime() + 1) },
  ] } } };
  if (chat.messages.length === 0 && chat.title === 'New chat') update.$set = { title: titleFrom(question) };
  const saved = await StudyChat.findOneAndUpdate(
    { _id: chat._id, userId: req.user._id, [`messages.${MAX_MESSAGES_PER_CHAT - 2}`]: { $exists: false } },
    update, { returnDocument: 'after' },
  );
  if (!saved) return res.status(409).json({ message: 'This chat is full. Start a new one.' });
  res.status(201).json({ reply: StudyChat.messageRecord(saved.messages[saved.messages.length - 1]), cached: answer.source === 'cache' });
}));

router.put('/chats/:chatId/messages/:messageId/feedback', asyncHandler(async (req, res) => {
  const id = requireObjectId(req.params.chatId, { field: 'chat id' });
  const messageId = requireObjectId(req.params.messageId, { field: 'message id' });
  const body = onlyKeys(req.body, ['rating']);
  if (!('rating' in body)) throw badRequest('rating is required');
  const rating = body.rating === null ? null : requireEnum(body.rating, ['up', 'down'], { field: 'rating' });
  const r = await StudyChat.updateOne(
    { _id: id, userId: req.user._id, messages: { $elemMatch: { _id: messageId, role: 'assistant' } } },
    { $set: { 'messages.$.feedback': rating } },
    { timestamps: false },
  );
  if (r.matchedCount === 0) return res.status(404).json({ message: 'Message not found' });
  res.json({ id: messageId, feedback: rating });
}));

router.delete('/chats/:chatId', asyncHandler(async (req, res) => {
  const id = requireObjectId(req.params.chatId, { field: 'chat id' });
  const r = await StudyChat.deleteOne({ _id: id, userId: req.user._id });
  if (r.deletedCount === 0) return chatNotFound(res);
  res.json({ deleted: true });
}));

// ─── Quizzes and flashcards ─────────────────────────────────────────────────

const setNotFound = (res) => res.status(404).json({ message: 'Study set not found' });

router.get('/courses/:courseId/study-sets', asyncHandler(async (req, res) => {
  const course = await findCourse(req);
  if (!course) return res.status(404).json({ message: 'Course not found' });
  const sets = await StudySet.find({ userId: req.user._id, courseId: course._id }).sort({ createdAt: -1 }).limit(MAX_SETS_PER_COURSE);
  res.json({ sets: sets.map(s => {
    const r = StudySet.toRecord(s);
    return { id: r.id, kind: r.kind, title: r.title, topic: r.topic, createdAt: r.createdAt, attempts: r.attempts, bestScore: r.bestScore,
      count: (r.questions ?? r.cards).length };
  }) });
}));

// POST /courses/:id/study-sets { kind: 'quiz'|'flashcards', topic?, count? (3-15, default 5) }
router.post('/courses/:courseId/study-sets', aiLimiter, asyncHandler(async (req, res) => {
  const body = onlyKeys(req.body, ['kind', 'topic', 'count']);
  const kind = requireEnum(body.kind, SET_KINDS, { field: 'kind' });
  const topic = body.topic === undefined ? null : (requireString(body.topic, { min: 1, max: 80, field: 'topic' }).trim() || null);
  const count = body.count === undefined ? 5 : requireInt(body.count, { min: MIN_ITEMS, max: MAX_ITEMS, field: 'count' });
  const course = await findCourse(req);
  if (!course) return res.status(404).json({ message: 'Course not found' });
  if (await StudySet.countDocuments({ userId: req.user._id, courseId: course._id }) >= MAX_SETS_PER_COURSE)
    return res.status(409).json({ message: `You can keep up to ${MAX_SETS_PER_COURSE} quizzes and flashcard sets per course.` });

  const out = await generateStudySet({ user: req.user, course, kind, topic, count, log: req.log });
  if (out.status === 'no_materials') return res.status(409).json({ message: 'Upload notes to this course first.', code: 'NO_MATERIALS' });
  if (out.status === 'topic_not_found') return res.status(404).json({ message: `Couldn't find "${topic}" in your notes.`, code: 'TOPIC_NOT_FOUND' });
  if (out.status === 'unavailable') return res.status(503).json({ message: "Couldn't create it right now. Please try again later.", code: out.reason === 'daily_limit' ? 'DAILY_LIMIT' : 'UNAVAILABLE' });
  const set = await StudySet.create({ userId: req.user._id, courseId: course._id, ...out.set });
  res.status(201).json({ set: StudySet.toRecord(set, { reveal: kind === 'flashcards' }), usedWeakTopic: out.usedWeakTopic });
}));

router.get('/study-sets/:setId', asyncHandler(async (req, res) => {
  const id = requireObjectId(req.params.setId, { field: 'study set id' });
  const set = await StudySet.findOne({ _id: id, userId: req.user._id });
  if (!set) return setNotFound(res);
  res.json({ set: StudySet.toRecord(set, { reveal: req.query.reveal === 'true' }) });
}));

// Missed questions go to the spaced-repetition queue (services/review, see
// docs/spaced-repetition.md), the same way user-authored quiz attempts do.
// The review item keeps its own copy of the question; quizId stays null
// because a study set is not a /api/quizzes quiz. A failure here never
// fails the attempt.
async function queueMissedForReview(req, set, results) {
  const missed = set.questions.filter((q, i) => !results[i].correct && q._id).map(q => q._id);
  if (!missed.length) return { status: 'none', queued: 0 };
  try {
    const course = await Course.findOne({ _id: set.courseId, userId: req.user._id }, { categoryId: 1 }).lean();
    const quiz = {
      _id: null,
      title: set.title.slice(0, 100),
      categoryId: course?.categoryId ?? null,
      questions: set.questions.map(q => ({
        _id: q._id, prompt: q.question, choices: [...q.options], correctIndex: q.answerIndex, explanation: (q.explanation ?? '').slice(0, 500) || null,
      })),
    };
    const queued = await enqueueMisses({
      userId: req.user._id, quiz, missedQuestionIds: missed,
      attemptKey: `studyset-${new mongoose.Types.ObjectId()}`,
      today: userTodayStr(resolveTimezone(req.user)), log: req.log,
    });
    return { status: 'queued', queued };
  } catch (err) {
    req.log.error({ err, setId: String(set._id) }, '[review] failed to enqueue missed study-set questions');
    return { status: 'failed', queued: 0 };
  }
}

// POST /study-sets/:id/attempts { answers: [answerIndex per question] } → scored on the server.
router.post('/study-sets/:setId/attempts', asyncHandler(async (req, res) => {
  const id = requireObjectId(req.params.setId, { field: 'study set id' });
  const body = onlyKeys(req.body, ['answers']);
  const set = await StudySet.findOne({ _id: id, userId: req.user._id });
  if (!set) return setNotFound(res);
  if (set.kind !== 'quiz') throw badRequest('Only quizzes can be attempted');
  if (!Array.isArray(body.answers) || body.answers.length !== set.questions.length)
    throw badRequest(`answers must be an array of ${set.questions.length} choices`);
  const answers = body.answers.map((a, i) => requireInt(a, { min: 0, max: 3, field: `answers[${i}]` }));

  const results = set.questions.map((q, i) => ({
    correct: answers[i] === q.answerIndex, chosen: answers[i], answerIndex: q.answerIndex,
    explanation: q.explanation, page: q.page, fileName: q.fileName,
  }));
  const correct = results.filter(r => r.correct).length;
  await StudySet.updateOne({ _id: set._id }, { $push: { attempts: { answers, correct, total: answers.length } } });
  const memory = await recordQuizResult(req.user, { courseId: set.courseId, topic: set.topic, correct, total: answers.length, log: req.log });
  const review = await queueMissedForReview(req, set, results);
  res.status(201).json({ correct, total: answers.length, results, review, memoryUpdated: memory ? { kind: memory.kind, text: memory.text } : null });
}));

router.delete('/study-sets/:setId', asyncHandler(async (req, res) => {
  const id = requireObjectId(req.params.setId, { field: 'study set id' });
  const r = await StudySet.deleteOne({ _id: id, userId: req.user._id });
  if (r.deletedCount === 0) return setNotFound(res);
  res.json({ deleted: true });
}));

router.get('/materials/:materialId', asyncHandler(async (req, res) => {
  const id = requireObjectId(req.params.materialId, { field: 'material id' });
  await failStaleProcessing({ userId: req.user._id, _id: id });
  const material = await StudyMaterial.findOne({ _id: id, userId: req.user._id });
  if (!material) return res.status(404).json({ message: 'Material not found' });
  res.json({ material: StudyMaterial.toRecord(material) });
}));

// GET /materials/:id/pages?from=1&to=10 — the extracted text (max 20 pages per call).
router.get('/materials/:materialId/pages', asyncHandler(async (req, res) => {
  const id = requireObjectId(req.params.materialId, { field: 'material id' });
  const from = req.query.from === undefined ? 1 : requireInt(req.query.from, { min: 1, max: 100_000, field: 'from' });
  const to = req.query.to === undefined ? from + 19 : requireInt(req.query.to, { min: from, max: from + 19, field: 'to' });
  const material = await StudyMaterial.findOne({ _id: id, userId: req.user._id }, { _id: 1 });
  if (!material) return res.status(404).json({ message: 'Material not found' });
  const pages = await MaterialPage.find({ userId: req.user._id, materialId: id, page: { $gte: from, $lte: to } })
    .sort({ page: 1 }).lean();
  res.json({ pages: pages.map(p => ({ page: p.page, text: p.text, source: p.source })) });
}));

router.delete('/materials/:materialId', asyncHandler(async (req, res) => {
  const id = requireObjectId(req.params.materialId, { field: 'material id' });
  if (!(await deleteMaterial(req.user._id, id))) return res.status(404).json({ message: 'Material not found' });
  res.json({ deleted: true });
}));

export default router;
