// Pure routine-schedule rules (services/routines/schedule.js). No database.
import { describe, it, expect } from 'vitest';
import {
  snapshotMatches, firstMatchBetween, snapshotOn, isExpectedOn, expectedDatesBetween,
  nextExpectedDate, effectiveFrom, applyScheduleChange, statusOf,
} from '../services/routines/schedule.js';
import { shiftDateStr, weekdayOfDateStr } from '../utils/datetime.js';

const TODAY = '2026-03-02';   // a Monday
const day = (n) => shiftDateStr(TODAY, n);

const snap = (over = {}) => ({
  timeMinute: 1200, repeat: { kind: 'DAILY' }, startDate: TODAY, endDate: null, paused: false, ...over,
});
const routine = (over = {}) => ({
  schedule: snap(), scheduleFrom: TODAY, scheduleHistory: [], archivedOn: null, ...over,
});

describe('snapshotMatches: repeat kinds and bounds', () => {
  it('DAILY matches every day from startDate through endDate', () => {
    const s = snap({ endDate: day(2) });
    expect(snapshotMatches(s, day(-1))).toBe(false);
    expect(snapshotMatches(s, day(0))).toBe(true);
    expect(snapshotMatches(s, day(2))).toBe(true);
    expect(snapshotMatches(s, day(3))).toBe(false);
  });

  it('DAYS matches only the listed weekdays (0 = Sunday)', () => {
    const s = snap({ repeat: { kind: 'DAYS', days: [0, 3] } });   // Sun, Wed
    const hits = expectedDatesBetween(routine({ schedule: s }), TODAY, day(13));
    expect(hits.map(weekdayOfDateStr).every(w => w === 0 || w === 3)).toBe(true);
    expect(hits).toHaveLength(4);
  });

  it('DAYS works across a month and a year boundary', () => {
    const s = snap({ startDate: '2026-12-28', repeat: { kind: 'DAYS', days: [5] } });  // Fridays
    const r = routine({ schedule: s, scheduleFrom: '2026-12-28' });
    expect(expectedDatesBetween(r, '2026-12-28', '2027-01-10')).toEqual(['2027-01-01', '2027-01-08']);
  });

  it('INTERVAL is anchored on startDate, not on the query range', () => {
    const s = snap({ startDate: day(1), repeat: { kind: 'INTERVAL', intervalDays: 3 } });
    const r = routine({ schedule: s });
    expect(expectedDatesBetween(r, day(3), day(10))).toEqual([day(4), day(7), day(10)]);
  });

  it('a paused version never matches', () => {
    expect(snapshotMatches(snap({ paused: true }), TODAY)).toBe(false);
  });

  it('firstMatchBetween finds nothing for a schedule that never occurs', () => {
    // Fridays only, but it ends on the Thursday.
    const s = snap({ repeat: { kind: 'DAYS', days: [5] }, endDate: day(3) });
    expect(firstMatchBetween(s, TODAY, day(3))).toBeNull();
    expect(firstMatchBetween(snap({ repeat: { kind: 'DAYS', days: [5] } }), TODAY, day(30))).toBe(day(4));
  });
});

describe('timeline: snapshotOn / isExpectedOn', () => {
  const r = routine({
    schedule: snap({ timeMinute: 600, startDate: day(-10) }),
    scheduleFrom: day(-2),
    scheduleHistory: [
      { ...snap({ timeMinute: 480, startDate: day(-10), repeat: { kind: 'DAYS', days: [1] } }), from: day(-10), to: day(-6) },
      { ...snap({ timeMinute: 540, startDate: day(-10), paused: true }), from: day(-5), to: day(-3) },
    ],
  });

  it('uses the version that applied on each day', () => {
    expect(snapshotOn(r, day(-11))).toBeNull();               // before the routine existed
    expect(snapshotOn(r, day(-7)).timeMinute).toBe(480);
    expect(snapshotOn(r, day(-4)).timeMinute).toBe(540);
    expect(snapshotOn(r, day(-2)).timeMinute).toBe(600);
    expect(snapshotOn(r, day(5)).timeMinute).toBe(600);
  });

  it('respects the old repeat rule and the paused stretch', () => {
    expect(isExpectedOn(r, day(-7))).toBe(true);    // Monday under DAYS [1]
    expect(isExpectedOn(r, day(-8))).toBe(false);   // Sunday
    expect(isExpectedOn(r, day(-4))).toBe(false);   // paused
    expect(isExpectedOn(r, day(-2))).toBe(true);    // current DAILY
  });

  it('nothing is expected on or after archivedOn', () => {
    const a = { ...r, archivedOn: day(1) };
    expect(isExpectedOn(a, day(0))).toBe(true);
    expect(isExpectedOn(a, day(1))).toBe(false);
    expect(nextExpectedDate(a, day(1))).toBeNull();
  });
});

describe('effectiveFrom', () => {
  it('applies today while the new slot is still ahead, else tomorrow', () => {
    expect(effectiveFrom({ today: TODAY, nowMinute: 600, timeMinute: 601 })).toBe(TODAY);
    expect(effectiveFrom({ today: TODAY, nowMinute: 600, timeMinute: 600 })).toBe(day(1));
    expect(effectiveFrom({ today: TODAY, nowMinute: 600, timeMinute: 300 })).toBe(day(1));
  });

  it('pausing always applies today', () => {
    expect(effectiveFrom({ today: TODAY, nowMinute: 1000, timeMinute: 300, pausing: true })).toBe(TODAY);
  });
});

describe('applyScheduleChange', () => {
  it('moves the current version into history when the change starts later', () => {
    const r = routine({ scheduleFrom: day(-5) });
    const out = applyScheduleChange(r, snap({ timeMinute: 420 }), day(1));
    expect(out.scheduleFrom).toBe(day(1));
    expect(out.schedule.timeMinute).toBe(420);
    expect(out.scheduleHistory).toEqual([{
      timeMinute: 1200, repeat: { kind: 'DAILY', intervalDays: null }, startDate: TODAY, endDate: null, paused: false,
      from: day(-5), to: TODAY,
    }]);
    // Past days keep the old time, the future gets the new one.
    const next = { ...r, ...out };
    expect(snapshotOn(next, day(-1)).timeMinute).toBe(1200);
    expect(snapshotOn(next, day(1)).timeMinute).toBe(420);
  });

  it('replaces in place when the current version has not applied yet', () => {
    const r = routine({ scheduleFrom: day(1) });   // created today after its slot
    const out = applyScheduleChange(r, snap({ timeMinute: 1300 }), TODAY);
    expect(out.scheduleFrom).toBe(TODAY);
    expect(out.scheduleHistory).toEqual([]);
  });

  it('trims a history entry that would overlap the new version', () => {
    const r = routine({
      scheduleFrom: day(1),
      scheduleHistory: [{ ...snap({ timeMinute: 500 }), from: day(-3), to: TODAY }],
    });
    const out = applyScheduleChange(r, snap({ timeMinute: 1300 }), TODAY);
    expect(out.scheduleHistory).toHaveLength(1);
    expect(out.scheduleHistory[0].to).toBe(day(-1));
  });
});

describe('statusOf', () => {
  const base = { expected: true, completed: false, active: false, skipped: false, today: TODAY };
  it('derives each status with DONE > IN_PROGRESS > SKIPPED > MISSED/UPCOMING', () => {
    expect(statusOf({ ...base, dateStr: day(-1) })).toBe('MISSED');
    expect(statusOf({ ...base, dateStr: TODAY })).toBe('UPCOMING');
    expect(statusOf({ ...base, dateStr: day(-1), skipped: true })).toBe('SKIPPED');
    expect(statusOf({ ...base, dateStr: day(-1), active: true })).toBe('IN_PROGRESS');
    expect(statusOf({ ...base, dateStr: TODAY, completed: true, skipped: true })).toBe('DONE');
    expect(statusOf({ ...base, expected: false, dateStr: day(-1) })).toBeNull();
    expect(statusOf({ ...base, expected: false, dateStr: day(-1), completed: true })).toBe('DONE');
  });
});
