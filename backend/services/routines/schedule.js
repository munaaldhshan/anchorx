// Pure routine-schedule rules: no database, no clock. Every "today" / "now" is
// passed in, so the same input always gives the same answer. Dates are local
// YYYY-MM-DD strings in the user's zone; times are minutes from local midnight.
// See docs/routines.md.
import { diffDays, shiftDateStr, weekdayOfDateStr } from '../../utils/datetime.js';

export const ROUTINE_STATUS = Object.freeze({
  UPCOMING:    'UPCOMING',
  IN_PROGRESS: 'IN_PROGRESS',
  DONE:        'DONE',
  SKIPPED:     'SKIPPED',
  MISSED:      'MISSED',
});

// Upper bound for any day-by-day walk (create checks, nextDate).
export const SEARCH_HORIZON_DAYS = 366;

/** Does a single schedule version (ignoring the timeline) fall on `dateStr`? */
export function snapshotMatches(snap, dateStr) {
  if (!snap || snap.paused) return false;
  if (dateStr < snap.startDate) return false;
  if (snap.endDate && dateStr > snap.endDate) return false;
  const { kind, days, intervalDays } = snap.repeat;
  if (kind === 'DAILY') return true;
  if (kind === 'DAYS') return (days ?? []).includes(weekdayOfDateStr(dateStr));
  if (kind === 'INTERVAL') return intervalDays > 0 && diffDays(snap.startDate, dateStr) % intervalDays === 0;
  return false;
}

/** First date in [from, to] the schedule version falls on, or null. */
export function firstMatchBetween(snap, from, to) {
  const span = Math.min(diffDays(from, to), SEARCH_HORIZON_DAYS);
  for (let i = 0; i <= span; i++) {
    const d = shiftDateStr(from, i);
    if (snapshotMatches(snap, d)) return d;
  }
  return null;
}

/** The first day the routine had any schedule. */
function firstFrom(routine) {
  return routine.scheduleHistory?.[0]?.from ?? routine.scheduleFrom;
}

/**
 * The schedule version that applied on `dateStr`, or null when the routine did
 * not exist yet / was archived by then.
 */
export function snapshotOn(routine, dateStr) {
  if (routine.archivedOn && dateStr >= routine.archivedOn) return null;
  if (dateStr >= routine.scheduleFrom) return routine.schedule;
  if (dateStr < firstFrom(routine)) return null;
  return (routine.scheduleHistory ?? []).find(h => h.from <= dateStr && dateStr <= h.to) ?? null;
}

/** Was / is the routine scheduled on `dateStr`? */
export function isExpectedOn(routine, dateStr) {
  return snapshotMatches(snapshotOn(routine, dateStr), dateStr);
}

/** Every scheduled date in [from, to], ascending. */
export function expectedDatesBetween(routine, from, to) {
  const out = [];
  const span = diffDays(from, to);
  for (let i = 0; i <= span; i++) {
    const d = shiftDateStr(from, i);
    if (isExpectedOn(routine, d)) out.push(d);
  }
  return out;
}

/** First scheduled date on or after `today`, or null within the horizon. */
export function nextExpectedDate(routine, today, horizon = SEARCH_HORIZON_DAYS) {
  for (let i = 0; i <= horizon; i++) {
    const d = shiftDateStr(today, i);
    if (isExpectedOn(routine, d)) return d;
  }
  return null;
}

/**
 * The first day a schedule change applies to. Today stays as it was once its
 * slot has passed, so a change can't erase or create a "missed" for today.
 * Pausing always applies today, so pausing never leaves a miss behind.
 */
export function effectiveFrom({ today, nowMinute, timeMinute, pausing = false }) {
  if (pausing) return today;
  return timeMinute > nowMinute ? today : shiftDateStr(today, 1);
}

/**
 * Return a copy of `routine`'s timeline fields with `newSchedule` applying from
 * `from` onward. Days before `from` keep the version they had. `from` is always
 * today or later, so the past is never rewritten.
 */
export function applyScheduleChange(routine, newSchedule, from) {
  let history = [...(routine.scheduleHistory ?? [])];
  if (from > routine.scheduleFrom) {
    history.push({ ...plain(routine.schedule), from: routine.scheduleFrom, to: shiftDateStr(from, -1) });
  } else {
    // The current version never got to apply before `from`; drop anything
    // that would overlap the new one.
    history = history
      .filter(h => h.from < from)
      .map(h => (h.to >= from ? { ...h, to: shiftDateStr(from, -1) } : h));
  }
  return { schedule: plain(newSchedule), scheduleFrom: from, scheduleHistory: history };
}

function plain(s) {
  const o = typeof s?.toObject === 'function' ? s.toObject() : s;
  return {
    timeMinute: o.timeMinute,
    repeat: {
      kind: o.repeat.kind,
      ...(o.repeat.kind === 'DAYS' ? { days: [...o.repeat.days] } : {}),
      intervalDays: o.repeat.kind === 'INTERVAL' ? o.repeat.intervalDays : null,
    },
    startDate: o.startDate,
    endDate:   o.endDate ?? null,
    paused:    Boolean(o.paused),
  };
}

/**
 * Status of one routine on one day. DONE wins over everything (a completed
 * session can't be undone by a skip); a skip is never a miss. Returns null when
 * the day has nothing to show.
 */
export function statusOf({ expected, completed, active, skipped, dateStr, today }) {
  if (completed) return ROUTINE_STATUS.DONE;
  if (active)    return ROUTINE_STATUS.IN_PROGRESS;
  if (skipped)   return ROUTINE_STATUS.SKIPPED;
  if (!expected) return null;
  return dateStr < today ? ROUTINE_STATUS.MISSED : ROUTINE_STATUS.UPCOMING;
}
