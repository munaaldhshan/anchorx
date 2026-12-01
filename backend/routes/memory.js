// "My memory" — what the AI features remember about how the student studies.
// Mounted at /api/memory (auth required). See docs/study.md (Learning memory).
//
//   GET    /            { enabled, items }   (refreshes session preferences when on)
//   PUT    /settings    { enabled }          consent on/off (off deletes nothing; it stops use)
//   POST   /            { kind, text, topic?, courseId? }  the student adds a fact
//   PATCH  /:id         { text?, topic? }    edits become the student's own (never expire)
//   DELETE /:id         one item
//   DELETE /            everything
import express from 'express';
import auth from '../middleware/auth.js';
import asyncHandler from '../middleware/asyncHandler.js';
import { requireString, requireObjectId, requireEnum, requireBool, badRequest } from '../middleware/validate.js';
import User from '../models/User.js';
import Course from '../models/Course.js';
import UserMemory, { MEMORY_KINDS, MAX_MEMORY_ITEMS } from '../models/UserMemory.js';
import { isMemoryEnabled, refreshSessionPreferences } from '../services/memory/memoryService.js';

const router = express.Router();
router.use(auth);

function onlyKeys(body, allowed) {
  if (body === undefined || body === null) return {};
  if (typeof body !== 'object' || Array.isArray(body)) throw badRequest('Request body must be a JSON object');
  const extra = Object.keys(body).filter(k => !allowed.includes(k));
  if (extra.length) throw badRequest(`Unexpected field(s): ${extra.join(', ')}`);
  return body;
}

const cleanText = (v, field, max) => requireString(v, { min: 1, max, field }).trim() || (() => { throw badRequest(`${field} must not be empty`); })();

async function readCourseId(userId, v) {
  if (v === undefined || v === null) return null;
  requireObjectId(v, { field: 'courseId' });
  if (!await Course.exists({ _id: v, userId })) throw Object.assign(new Error('Course not found'), { status: 404 });
  return v;
}

router.get('/', asyncHandler(async (req, res) => {
  const enabled = isMemoryEnabled(req.user);
  if (enabled) await refreshSessionPreferences(req.user, { log: req.log });
  const items = await UserMemory.find({ userId: req.user._id }).sort({ kind: 1, updatedAt: -1 }).lean();
  res.json({ enabled, items: items.map(UserMemory.toRecord) });
}));

router.put('/settings', asyncHandler(async (req, res) => {
  const body = onlyKeys(req.body, ['enabled']);
  const enabled = requireBool(body.enabled, { field: 'enabled' });
  await User.updateOne({ _id: req.user._id }, { $set: { 'settings.aiMemory': enabled } });
  res.json({ enabled });
}));

router.post('/', asyncHandler(async (req, res) => {
  const body = onlyKeys(req.body, ['kind', 'text', 'topic', 'courseId']);
  const kind = requireEnum(body.kind, MEMORY_KINDS, { field: 'kind' });
  const text = cleanText(body.text, 'text', 160);
  const topic = body.topic === undefined || body.topic === null ? null : cleanText(body.topic, 'topic', 80);
  if ((kind === 'weak_topic' || kind === 'mastered_topic') && !topic) throw badRequest('topic is required for this kind');
  const courseId = await readCourseId(req.user._id, body.courseId);
  if (await UserMemory.countDocuments({ userId: req.user._id }) >= MAX_MEMORY_ITEMS)
    return res.status(409).json({ message: `You can keep up to ${MAX_MEMORY_ITEMS} memory items` });
  const doc = await UserMemory.create({ userId: req.user._id, kind, text, topic, courseId, source: 'user', key: null, expiresAt: null });
  res.status(201).json({ item: UserMemory.toRecord(doc) });
}));

router.patch('/:id', asyncHandler(async (req, res) => {
  requireObjectId(req.params.id);
  const body = onlyKeys(req.body, ['text', 'topic']);
  const set = {};
  if (body.text !== undefined) set.text = cleanText(body.text, 'text', 160);
  if (body.topic !== undefined) set.topic = body.topic === null ? null : cleanText(body.topic, 'topic', 80);
  if (!Object.keys(set).length) throw badRequest('Nothing to update');
  const doc = await UserMemory.findOne({ _id: req.params.id, userId: req.user._id });
  if (!doc) return res.status(404).json({ message: 'Memory item not found' });
  if (set.topic === null && (doc.kind === 'weak_topic' || doc.kind === 'mastered_topic')) throw badRequest('topic is required for this kind');
  // Edited by the student → theirs: no expiry, no inference key (inference won't overwrite it).
  Object.assign(doc, set, { source: 'user', expiresAt: null, key: null });
  await doc.save();
  res.json({ item: UserMemory.toRecord(doc) });
}));

router.delete('/:id', asyncHandler(async (req, res) => {
  requireObjectId(req.params.id);
  const { deletedCount } = await UserMemory.deleteOne({ _id: req.params.id, userId: req.user._id });
  if (!deletedCount) return res.status(404).json({ message: 'Memory item not found' });
  res.status(204).end();
}));

router.delete('/', asyncHandler(async (req, res) => {
  const { deletedCount } = await UserMemory.deleteMany({ userId: req.user._id });
  res.json({ deleted: deletedCount });
}));

export default router;
