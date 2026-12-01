// Routine occurrences, adherence stats and the session/category hooks.
// Statuses are derived on read (see schedule.js): DONE / IN_PROGRESS from the
// user's sessions, SKIPPED from RoutineSkip, MISSED / UPCOMING from the
// schedule. Nothing here writes on a GET. See docs/routines.md.
import mongoose from 'mongoose';
import Routine from '../../models/Routine.js';
import RoutineSkip from '../../models/RoutineSkip.js';
import Session from '../../models/Session.js';
import logger from '../../utils/logger.js';
import { resolveTimezone, toUserDate, shiftDateStr } from '../../utils/datetime.js';
import { expectedDatesBetween, isExpectedOn, snapshotOn, statusOf, ROUTINE_STATUS } from './schedule.js';

export const MAX_OCCURRENCE_DAYS = 92;

/** The user's local today + minute-of-day at `now`. */
export function userClock(user, now = new Date()) {
  const tz = resolveTimezone(user);
  const p = toUserDate(now, tz);
  return { tz, today: p.dateStr, nowMinute: p.hour * 60 + p.minute };
}

/**
 * Every routine occurrence in [from, to] that has something to show, sorted by
 * date then time. Includes archived routines for the days before they were
 * archived, and DONE / SKIPPED days even if a later edit unscheduled them.
 */
export async function occurrencesBetween(user, from, to, now = new Date()) {
  const { today } = userClock(user, now);
  const userId = user._id;

  const routines = await Routine.find({
    userId,
    $or: [{ archivedOn: null }, { archivedOn: { $gt: from } }],
  }).lean();
  if (!routines.length) return { routines: [], occurrences: [] };

  const ids = routines.map(r => r._id);
  const [sessions, skips] = await Promise.all([
    Session.find(
      { userId, routineId: { $in: ids }, dateStr: { $gte: from, $lte: to }, status: { $in: ['COMPLETED', 'ACTIVE'] } },
      { routineId: 1, dateStr: 1, status: 1, startedAt: 1 },
    ).sort({ startedAt: 1 }).lean(),
    RoutineSkip.find({ userId, routineId: { $in: ids }, dateStr: { $gte: from, $lte: to } }, { routineId: 1, dateStr: 1 }).lean(),
  ]);

  // key = routineId|dateStr
  const key = (rid, d) => `${rid}|${d}`;
  const completed = new Map();
  const active = new Map();
  for (const s of sessions) {
    const map = s.status === 'COMPLETED' ? completed : active;
    const k = key(s.routineId, s.dateStr);
    if (!map.has(k)) map.set(k, s._id.toString());
  }
  const skipped = new Set(skips.map(s => key(s.routineId, s.dateStr)));

  const occurrences = [];
  const shown = new Set();
  for (const r of routines) {
    const rid = r._id.toString();
    const dates = new Set(expectedDatesBetween(r, from, to));
    for (const k of [...completed.keys(), ...active.keys(), ...skipped]) {
      const [kr, d] = k.split('|');
      if (kr === rid) dates.add(d);
    }

    for (const dateStr of dates) {
      const k = key(rid, dateStr);
      const status = statusOf({
        expected:  isExpectedOn(r, dateStr),
        completed: completed.has(k),
        active:    active.has(k),
        skipped:   skipped.has(k),
        dateStr,
        today,
      });
      if (!status) continue;
      // A DONE / SKIPPED day may have no schedule version left (archived
      // since, or a gap); show it at the current time.
      const snap = snapshotOn(r, dateStr) ?? r.schedule;
      occurrences.push({
        routineId:  rid,
        dateStr,
        timeMinute: snap.timeMinute,
        status,
        sessionId:  completed.get(k) ?? active.get(k) ?? null,
      });
      shown.add(rid);
    }
  }

  occurrences.sort((a, b) => (a.dateStr === b.dateStr ? a.timeMinute - b.timeMinute : a.dateStr < b.dateStr ? -1 : 1));
  return { routines: routines.filter(r => shown.has(r._id.toString())), occurrences };
}

/**
 * Adherence for `period`: week = the last 7 days, month = this calendar month
 * so far (both include today). total = kept + missed; skips don't count
 * against the user. Today can't be missed yet.
 */
export async function statsFor(user, period, now = new Date()) {
  const { today } = userClock(user, now);
  const from = period === 'month' ? `${today.slice(0, 8)}01` : shiftDateStr(today, -6);
  const { occurrences } = await occurrencesBetween(user, from, today, now);

  let kept = 0, missed = 0, skipped = 0;
  for (const o of occurrences) {
    if (o.status === ROUTINE_STATUS.DONE) kept++;
    else if (o.status === ROUTINE_STATUS.MISSED) missed++;
    else if (o.status === ROUTINE_STATUS.SKIPPED) skipped++;
  }
  const total = kept + missed;
  return {
    period, from, to: today,
    kept, missed, skipped, total,
    adherenceRate: total ? Math.round((kept / total) * 100) / 100 : null,
  };
}

/**
 * The routine a new session should be linked to, or null. Soft on purpose: a
 * malformed, foreign, archived or not-scheduled-that-day id is ignored, never
 * a 400, because the app keeps running a session whose POST failed without a
 * server record.
 */
export async function resolveRoutineLink(user, routineId, dateStr, log = logger) {
  if (routineId === undefined || routineId === null || routineId === '') return null;
  if (typeof routineId !== 'string' || !mongoose.Types.ObjectId.isValid(routineId)) return null;
  try {
    const routine = await Routine.findOne({ _id: routineId, userId: user._id, archivedOn: null }).lean();
    if (!routine || !isExpectedOn(routine, dateStr)) return null;
    return routine._id;
  } catch (err) {
    log.warn({ err, routineId }, 'routine link failed');
    return null;
  }
}

/** Category deleted → archive its routines (past days still count). */
export async function onCategoryDeleted(user, categoryId, now = new Date()) {
  const { today } = userClock(user, now);
  await Routine.updateMany(
    { userId: user._id, categoryId, archivedOn: null },
    { $set: { archivedOn: today, archivedAt: now } },
  );
}
