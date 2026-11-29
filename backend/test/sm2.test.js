// SM-2 scheduling (services/review/sm2.js) and question identity — pure.
import { describe, it, expect } from 'vitest';
import {
  sm2, schedule, isValidGrade, INITIAL_STATE, MIN_EASE_FACTOR, MAX_INTERVAL_DAYS,
  CORRECT_GRADE, INCORRECT_GRADE, GRADES,
} from '../services/review/sm2.js';
import { questionKeyFor, contentFingerprint, normalizeText } from '../services/review/identity.js';

const efAfter = (ef, q) => ef + (0.1 - (5 - q) * (0.08 + (5 - q) * 0.02));

describe('SM-2 ease factor', () => {
  it.each([0, 1, 2, 3, 4, 5])('applies EF\' = EF + (0.1 − (5−q)(0.08 + (5−q)·0.02)) for q=%i', (q) => {
    expect(sm2(INITIAL_STATE, q).easeFactor).toBeCloseTo(Math.max(1.3, efAfter(2.5, q)), 4);
  });

  it('matches hand-computed values', () => {
    expect(sm2(INITIAL_STATE, 5).easeFactor).toBe(2.6);
    expect(sm2(INITIAL_STATE, 4).easeFactor).toBe(2.5);
    expect(sm2(INITIAL_STATE, 3).easeFactor).toBe(2.36);
    expect(sm2(INITIAL_STATE, 2).easeFactor).toBe(2.18);
    expect(sm2(INITIAL_STATE, 1).easeFactor).toBe(1.96);
    expect(sm2(INITIAL_STATE, 0).easeFactor).toBe(1.7);
  });

  it('never drops below 1.3', () => {
    let s = INITIAL_STATE;
    for (let i = 0; i < 10; i++) s = sm2(s, 0);
    expect(s.easeFactor).toBe(MIN_EASE_FACTOR);
    expect(sm2({ ...INITIAL_STATE, easeFactor: 1.31 }, 3).easeFactor).toBe(1.3);
  });

  it('treats a stored EF below the floor as the floor', () => {
    expect(sm2({ easeFactor: 0.5, interval: 6, repetitions: 2 }, 4)).toEqual({ easeFactor: 1.3, interval: 8, repetitions: 3 });
  });
});

describe('SM-2 intervals and repetitions', () => {
  it('a failing grade resets repetitions and schedules 1 day', () => {
    for (const q of [0, 1, 2]) {
      expect(sm2({ easeFactor: 2.5, interval: 40, repetitions: 7 }, q)).toMatchObject({ repetitions: 0, interval: 1 });
    }
  });

  it('passing grades go 1 day → 6 days → round(previous × EF)', () => {
    const r1 = sm2(INITIAL_STATE, 4);
    expect(r1).toEqual({ easeFactor: 2.5, interval: 1, repetitions: 1 });
    const r2 = sm2(r1, 4);
    expect(r2).toEqual({ easeFactor: 2.5, interval: 6, repetitions: 2 });
    const r3 = sm2(r2, 4);
    expect(r3).toEqual({ easeFactor: 2.5, interval: 15, repetitions: 3 });   // round(6 × 2.5)
    expect(sm2(r3, 4).interval).toBe(38);                                    // round(15 × 2.5) = 37.5 → 38
  });

  it('uses the ease factor from before the review for the interval', () => {
    // EF 2.5, q=3 → interval round(10 × 2.5) = 25 (not × 2.36), then EF → 2.36.
    expect(sm2({ easeFactor: 2.5, interval: 10, repetitions: 3 }, 3)).toEqual({ easeFactor: 2.36, interval: 25, repetitions: 4 });
  });

  it('example: a missed question is due tomorrow, then 1, 6, 12 days as answers stay correct', () => {
    let s = sm2(INITIAL_STATE, INCORRECT_GRADE);          // the quiz miss
    expect(s).toEqual({ easeFactor: 1.96, interval: 1, repetitions: 0 });
    const intervals = [];
    for (let i = 0; i < 3; i++) { s = sm2(s, CORRECT_GRADE); intervals.push(s.interval); }
    expect(intervals).toEqual([1, 6, 12]);                // round(6 × 1.96) = 12
  });

  it('caps intervals at MAX_INTERVAL_DAYS', () => {
    expect(sm2({ easeFactor: 2.5, interval: 3000, repetitions: 9 }, 5).interval).toBe(MAX_INTERVAL_DAYS);
  });

  it('is pure and deterministic', () => {
    const state = Object.freeze({ easeFactor: 2.2, interval: 9, repetitions: 4 });
    expect(sm2(state, 4)).toEqual(sm2(state, 4));
    expect(state).toEqual({ easeFactor: 2.2, interval: 9, repetitions: 4 });
  });
});

describe('SM-2 grade validation and mapping', () => {
  it.each([-1, 6, 2.5, '4', NaN, null, undefined])('rejects grade %s', (q) => {
    expect(isValidGrade(q)).toBe(false);
    expect(() => sm2(INITIAL_STATE, q)).toThrow(RangeError);
  });

  it('documents the UI mappings', () => {
    expect(GRADES).toEqual({ AGAIN: 1, HARD: 3, GOOD: 4, EASY: 5 });
    expect(CORRECT_GRADE).toBe(4);
    expect(INCORRECT_GRADE).toBe(1);
  });
});

describe('due dates (local calendar days)', () => {
  it('nextReviewDate = today + interval, across month, year and leap-day boundaries', () => {
    expect(schedule(INITIAL_STATE, 1, '2026-11-29').nextReviewDate).toBe('2026-11-30');
    expect(schedule({ easeFactor: 2.5, interval: 1, repetitions: 1 }, 4, '2026-12-28').nextReviewDate).toBe('2027-01-03');
    expect(schedule({ easeFactor: 2.5, interval: 1, repetitions: 1 }, 4, '2028-02-26').nextReviewDate).toBe('2028-03-03');
  });

  it('is unaffected by DST transitions (whole calendar days)', () => {
    // US DST ends 2026-11-01; Europe 2026-10-25.
    expect(schedule({ easeFactor: 2.5, interval: 1, repetitions: 1 }, 4, '2026-10-30').nextReviewDate).toBe('2026-11-05');
    expect(schedule({ easeFactor: 2.5, interval: 1, repetitions: 1 }, 4, '2026-10-22').nextReviewDate).toBe('2026-10-28');
  });
});

describe('question identity', () => {
  it('uses the source question id when there is one', () => {
    expect(questionKeyFor({ questionId: '64b0000000000000000000aa', prompt: 'x', answer: 'y' })).toBe('quizq:64b0000000000000000000aa');
  });

  it('falls back to a deterministic content fingerprint', () => {
    const a = questionKeyFor({ prompt: '  What is   2+2? ', answer: 'Four' });
    const b = questionKeyFor({ prompt: 'what is 2+2?', answer: 'four' });
    expect(a).toBe(b);
    expect(a).toMatch(/^fp:[0-9a-f]{32}$/);
    expect(questionKeyFor({ prompt: 'what is 2+2?', answer: 'five' })).not.toBe(a);
    expect(contentFingerprint('ab', 'c')).not.toBe(contentFingerprint('a', 'bc'));   // separator matters
  });

  it('normalizes Unicode compatibility forms', () => {
    expect(normalizeText('Ｆｕｌｌ　Width')).toBe('full width');
  });
});
