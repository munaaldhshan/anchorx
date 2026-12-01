// Routines API: mounted at /api/routines (auth required).
// See docs/routines.md for the data model, status rules and API contract.
//
// Ownership: every lookup filters on the authenticated user's id; another
// user's routine is a 404, the same as one that doesn't exist.
import express from 'express';
import auth from '../middleware/auth.js';
import asyncHandler from '../middleware/asyncHandler.js';
import {
  requireString, requireInt, requireEnum, requireBool, requireObjectId, requireDateStr, badRequest,
} from '../middleware/validate.js';
import Routine, {
  ROUTINE_TIMER_MODES, REPEAT_KINDS, REMIND_BEFORE, MAX_ACTIVE_ROUTINES,
} from '../models/Routine.js';
import RoutineSkip from '../models/RoutineSkip.js';
import Session from '../models/Session.js';
import {
  effectiveFrom, applyScheduleChange, firstMatchBetween, isExpectedOn, nextExpectedDate, SEARCH_HORIZON_DAYS,
} from '../services/routines/schedule.js';
import {
  occurrencesBetween, statsFor, userClock, MAX_OCCURRENCE_DAYS,
} from '../services/routines/routineService.js';
import { shiftDateStr, diffDays } from '../utils/datetime.js';

const router = express.Router();
router.use(auth);

// ─── Validation ──────────────────────────────────────────────────────────────

function onlyKeys(body, allowed, field = 'Request body') {
  if (body === undefined || body === null) return {};
  if (typeof body !== 'object' || Array.isArray(body)) throw badRequest(`${field} must be a JSON object`);
  const extra = Object.keys(body).filter(k => !allowed.includes(k));
  if (extra.length) throw badRequest(`Unexpected field(s): ${extra.join(', ')}`);
  return body;
}

const isRealDate = (s) => shiftDateStr(s, 0) === s;

function readDay(v, field) {
  requireDateStr(v, { field });
  if (!isRealDate(v)) throw badRequest(`${field} is not a real calendar date`);
  return v;
}

function readCategory(user, v) {
  const id = requireString(v, { min: 1, max: 100, field: 'categoryId' });
  if (!user.categories?.some(c => c.id === id)) throw badRequest('categoryId is not one of your categories');
  return id;
}

function readName(v) {
  const name = requireString(v, { min: 1, max: 60, field: 'name' }).trim();
  if (!name) throw badRequest('name must not be empty');
  return name;
}

/** timerMode + durationMinutes + pomodoro, validated together. */
function readTimer({ timerMode, durationMinutes, pomodoro }) {
  const mode = requireEnum(timerMode, ROUTINE_TIMER_MODES, { field: 'timerMode' });
  if (mode === 'COUNTDOWN') {
    if (durationMinutes === undefined || durationMinutes === null) throw badRequest('durationMinutes is required');
    return {
      timerMode: mode,
      durationMinutes: requireInt(durationMinutes, { min: 1, max: 480, field: 'durationMinutes' }),
      pomodoro: null,
    };
  }
  if (pomodoro === undefined || pomodoro === null) throw badRequest('pomodoro is required for POMODORO routines');
  const p = onlyKeys(pomodoro, ['work', 'break', 'rounds'], 'pomodoro');
  const work   = requireInt(p.work,   { min: 1, max: 60, field: 'pomodoro.work' });
  const brk    = requireInt(p.break,  { min: 1, max: 60, field: 'pomodoro.break' });
  const rounds = requireInt(p.rounds, { min: 1, max: 20, field: 'pomodoro.rounds' });
  // Focus time only (breaks excluded), the same bound as a session's plan.
  if (work * rounds > 480) throw badRequest('pomodoro work × rounds must be at most 480 minutes');
  return { timerMode: mode, durationMinutes: work * rounds, pomodoro: { work, break: brk, rounds } };
}

function readRepeat(raw) {
  const r = onlyKeys(raw, ['kind', 'days', 'intervalDays'], 'schedule.repeat');
  const kind = requireEnum(r.kind, REPEAT_KINDS, { field: 'schedule.repeat.kind' });
  if (kind === 'DAYS') {
    if (!Array.isArray(r.days) || r.days.length < 1 || r.days.length > 7)
      throw badRequest('schedule.repeat.days must be an array of 1-7 weekdays (0 = Sunday)');
    const days = [...new Set(r.days.map((d, i) => requireInt(d, { min: 0, max: 6, field: `schedule.repeat.days[${i}]` })))];
    return { kind, days: days.sort((a, b) => a - b), intervalDays: null };
  }
  if (kind === 'INTERVAL') {
    return { kind, intervalDays: requireInt(r.intervalDays, { min: 2, max: 30, field: 'schedule.repeat.intervalDays' }) };
  }
  return { kind, intervalDays: null };
}

/**
 * A full schedule version from the body, merged over `current` for a PATCH.
 * New dates must be today or later, so an edit can't reach into the past.
 */
function readSchedule(raw, { today, current = null }) {
  if (raw === undefined || raw === null) throw badRequest('schedule is required');
  const body = onlyKeys(raw, ['timeMinute', 'repeat', 'startDate', 'endDate'], 'schedule');
  const has = (k) => body[k] !== undefined;
  if (!current && !has('timeMinute')) throw badRequest('schedule.timeMinute is required');
  if (!current && !has('repeat')) throw badRequest('schedule.repeat is required');

  const out = {
    timeMinute: has('timeMinute')
      ? requireInt(body.timeMinute, { min: 0, max: 1439, field: 'schedule.timeMinute' })
      : current.timeMinute,
    repeat: has('repeat') ? readRepeat(body.repeat) : current.repeat,
    startDate: current ? current.startDate : today,
    endDate: current ? (current.endDate ?? null) : null,
    paused: current ? Boolean(current.paused) : false,
  };

  if (has('startDate')) {
    out.startDate = readDay(body.startDate, 'schedule.startDate');
    if (out.startDate < today) throw badRequest('schedule.startDate must not be in the past');
    if (out.startDate > shiftDateStr(today, 365)) throw badRequest('schedule.startDate must be within a year');
  }
  if (has('endDate')) {
    if (body.endDate === null) out.endDate = null;
    else {
      out.endDate = readDay(body.endDate, 'schedule.endDate');
      if (out.endDate < today) throw badRequest('schedule.endDate must not be in the past');
    }
  }
  if (out.endDate && out.endDate < out.startDate) throw badRequest('schedule.endDate must be on or after startDate');

  // Reject a schedule with no future date at all (e.g. Fridays only, ending
  // on a Thursday).
  const from = out.startDate > today ? out.startDate : today;
  const to = out.endDate ?? shiftDateStr(from, SEARCH_HORIZON_DAYS);
  if (out.endDate && out.endDate < from) throw badRequest('This schedule has no dates left');
  if (!firstMatchBetween({ ...out, paused: false }, from, to)) throw badRequest('This schedule never occurs');
  return out;
}

function plainRoutine(doc) {
  return typeof doc?.toObject === 'function' ? doc.toObject() : doc;
}

function routineRecord(doc, today) {
  const r = plainRoutine(doc);
  return { ...Routine.toRecord(r), nextDate: r.archivedOn ? null : nextExpectedDate(r, today) };
}

async function findOwned(req, id) {
  return Routine.findOne({ _id: requireObjectId(id, { field: 'routine id' }), userId: req.user._id, archivedOn: null });
}

/** The single occurrence for a routine on a day (after a skip / unskip). */
async function occurrenceOf(user, routineId, dateStr) {
  const { occurrences } = await occurrencesBetween(user, dateStr, dateStr);
  return occurrences.find(o => o.routineId === routineId.toString()) ?? null;
}

const ROUTINE_FIELDS = ['name', 'categoryId', 'timerMode', 'durationMinutes', 'pomodoro', 'blockApps', 'remindBeforeMin', 'schedule'];

// ─── GET /api/routines → { routines } (not archived) ────────────────────────

router.get('/', asyncHandler(async (req, res) => {
  const { today } = userClock(req.user);
  const routines = await Routine.find({ userId: req.user._id, archivedOn: null }).sort({ createdAt: 1 }).lean();
  res.json({ routines: routines.map(r => routineRecord(r, today)) });
}));

// ─── POST /api/routines → { routine } ───────────────────────────────────────

router.post('/', asyncHandler(async (req, res) => {
  const body = onlyKeys(req.body, ROUTINE_FIELDS);
  const { today, nowMinute } = userClock(req.user);

  const name = readName(body.name);
  const categoryId = readCategory(req.user, body.categoryId);
  const timer = readTimer({
    timerMode: body.timerMode ?? 'COUNTDOWN', durationMinutes: body.durationMinutes, pomodoro: body.pomodoro,
  });
  const blockApps = body.blockApps === undefined ? true : requireBool(body.blockApps, { field: 'blockApps' });
  const remindBeforeMin = body.remindBeforeMin === undefined
    ? 0 : requireEnum(body.remindBeforeMin, REMIND_BEFORE, { field: 'remindBeforeMin' });
  const schedule = readSchedule(body.schedule, { today });

  const active = await Routine.countDocuments({ userId: req.user._id, archivedOn: null });
  if (active >= MAX_ACTIVE_ROUTINES)
    return res.status(409).json({ message: `You can have up to ${MAX_ACTIVE_ROUTINES} routines. Delete one first.` });

  const routine = await Routine.create({
    userId: req.user._id, name, categoryId, ...timer, blockApps, remindBeforeMin,
    schedule,
    // Created after today's slot → the first occurrence is tomorrow at the earliest.
    scheduleFrom: effectiveFrom({ today, nowMinute, timeMinute: schedule.timeMinute }),
  });
  res.status(201).json({ routine: routineRecord(routine, today) });
}));

// ─── PATCH /api/routines/:id → { routine } ──────────────────────────────────
// Any subset of the create fields, plus `paused`. Schedule / pause changes
// apply from today (if the new slot is still ahead, or when pausing) or
// tomorrow; earlier days keep the schedule they had.

router.patch('/:id', asyncHandler(async (req, res) => {
  const body = onlyKeys(req.body, [...ROUTINE_FIELDS, 'paused']);
  const routine = await findOwned(req, req.params.id);
  if (!routine) return res.status(404).json({ message: 'Routine not found' });
  const { today, nowMinute } = userClock(req.user);
  const current = plainRoutine(routine);

  const sets = {};
  if (body.name !== undefined) sets.name = readName(body.name);
  if (body.categoryId !== undefined) sets.categoryId = readCategory(req.user, body.categoryId);
  if (body.blockApps !== undefined) sets.blockApps = requireBool(body.blockApps, { field: 'blockApps' });
  if (body.remindBeforeMin !== undefined)
    sets.remindBeforeMin = requireEnum(body.remindBeforeMin, REMIND_BEFORE, { field: 'remindBeforeMin' });
  if (body.timerMode !== undefined || body.durationMinutes !== undefined || body.pomodoro !== undefined) {
    Object.assign(sets, readTimer({
      timerMode:       body.timerMode ?? current.timerMode,
      durationMinutes: body.durationMinutes ?? current.durationMinutes,
      pomodoro:        body.pomodoro !== undefined ? body.pomodoro : current.pomodoro,
    }));
  }

  const paused = body.paused === undefined ? Boolean(current.schedule.paused) : requireBool(body.paused, { field: 'paused' });
  if (body.schedule !== undefined || paused !== Boolean(current.schedule.paused)) {
    const next = body.schedule !== undefined
      ? readSchedule(body.schedule, { today, current: current.schedule })
      : { ...current.schedule };
    next.paused = paused;
    const from = effectiveFrom({ today, nowMinute, timeMinute: next.timeMinute, pausing: paused });
    Object.assign(sets, applyScheduleChange(current, next, from));
  }

  if (!Object.keys(sets).length) throw badRequest('No routine fields provided');
  routine.set(sets);
  await routine.save();
  res.json({ routine: routineRecord(routine, today) });
}));

// ─── DELETE /api/routines/:id → archive ─────────────────────────────────────
// Kept (archived) so its past days still count; nothing is scheduled from today.

router.delete('/:id', asyncHandler(async (req, res) => {
  const id = requireObjectId(req.params.id, { field: 'routine id' });
  const { today } = userClock(req.user);
  const r = await Routine.updateOne(
    { _id: id, userId: req.user._id, archivedOn: null },
    { $set: { archivedOn: today, archivedAt: new Date() } },
  );
  if (!r.matchedCount) return res.status(404).json({ message: 'Routine not found' });
  res.json({ archived: true });
}));

// ─── GET /api/routines/occurrences?from&to ──────────────────────────────────
// → { today, timezone, routines, occurrences }. One feed for the Today card,
// the reminder schedule on the device, and calendars.

router.get('/occurrences', asyncHandler(async (req, res) => {
  const from = readDay(req.query.from, 'from');
  const to = readDay(req.query.to, 'to');
  if (from > to) throw badRequest('from must be on or before to');
  if (diffDays(from, to) + 1 > MAX_OCCURRENCE_DAYS) throw badRequest(`range must span at most ${MAX_OCCURRENCE_DAYS} days`);

  const { today, tz } = userClock(req.user);
  const { routines, occurrences } = await occurrencesBetween(req.user, from, to);
  res.json({
    today,
    timezone: tz,
    routines: routines.map(r => routineRecord(r, today)),
    occurrences,
  });
}));

// ─── GET /api/routines/stats?period=week|month ──────────────────────────────

router.get('/stats', asyncHandler(async (req, res) => {
  const period = req.query.period === undefined
    ? 'month' : requireEnum(req.query.period, ['week', 'month'], { field: 'period' });
  res.json(await statsFor(req.user, period));
}));

// ─── POST / DELETE /api/routines/:id/occurrences/:dateStr/skip ──────────────
// Skip (or un-skip) one day, from today up to MAX_OCCURRENCE_DAYS ahead. A
// skip never counts against adherence. → { occurrence }

async function readSkipTarget(req, res) {
  const routine = await findOwned(req, req.params.id);
  if (!routine) { res.status(404).json({ message: 'Routine not found' }); return null; }
  const dateStr = readDay(req.params.dateStr, 'dateStr');
  const { today } = userClock(req.user);
  if (dateStr < today) throw badRequest('Past days cannot be skipped or un-skipped');
  if (dateStr > shiftDateStr(today, MAX_OCCURRENCE_DAYS)) throw badRequest(`dateStr must be within ${MAX_OCCURRENCE_DAYS} days`);
  return { routine, dateStr };
}

router.post('/:id/occurrences/:dateStr/skip', asyncHandler(async (req, res) => {
  const target = await readSkipTarget(req, res);
  if (!target) return;
  const { routine, dateStr } = target;
  if (!isExpectedOn(plainRoutine(routine), dateStr)) throw badRequest('This routine is not scheduled on that day');

  const started = await Session.exists({
    userId: req.user._id, routineId: routine._id, dateStr, status: { $in: ['COMPLETED', 'ACTIVE'] },
  });
  if (started) return res.status(409).json({ message: 'This routine was already started that day' });

  await RoutineSkip.updateOne(
    { routineId: routine._id, dateStr },
    { $setOnInsert: { userId: req.user._id, routineId: routine._id, dateStr } },
    { upsert: true },
  );
  res.json({ occurrence: await occurrenceOf(req.user, routine._id, dateStr) });
}));

router.delete('/:id/occurrences/:dateStr/skip', asyncHandler(async (req, res) => {
  const target = await readSkipTarget(req, res);
  if (!target) return;
  const { routine, dateStr } = target;
  await RoutineSkip.deleteOne({ userId: req.user._id, routineId: routine._id, dateStr });
  res.json({ occurrence: await occurrenceOf(req.user, routine._id, dateStr) });
}));

export default router;
