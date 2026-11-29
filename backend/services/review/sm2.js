// Classic SM-2 (SuperMemo 2, Wozniak 1987) — deterministic, rule-based, no AI.
// See docs/spaced-repetition.md for the grade mapping and date convention.
//
//   q ∈ {0..5}
//   q < 3  → repetitions = 0, interval = 1 day
//   q ≥ 3  → repetitions 0 → interval 1, repetitions 1 → interval 6,
//            otherwise interval = round(previous interval × EF);  repetitions++
//   always → EF' = EF + (0.1 − (5 − q)(0.08 + (5 − q)·0.02)),  EF' ≥ 1.3
//
// As in the reference algorithm, the interval uses the ease factor from
// BEFORE this review; the ease factor is then updated (also on failures).
import { shiftDateStr } from '../../utils/datetime.js';

export const INITIAL_EASE_FACTOR = 2.5;
export const MIN_EASE_FACTOR     = 1.3;
export const PASSING_GRADE       = 3;
// Upper bound on any interval, so persisted dates stay sane (~10 years).
export const MAX_INTERVAL_DAYS   = 3650;

/** Self-rating buttons → SM-2 quality. */
export const GRADES = Object.freeze({ AGAIN: 1, HARD: 3, GOOD: 4, EASY: 5 });
/** Right/wrong-only answers (quiz misses, plain right/wrong UIs). */
export const CORRECT_GRADE   = GRADES.GOOD;   // 4: correct after some hesitation
export const INCORRECT_GRADE = GRADES.AGAIN;  // 1: incorrect, recognized once shown

export const INITIAL_STATE = Object.freeze({ easeFactor: INITIAL_EASE_FACTOR, interval: 0, repetitions: 0 });

const round4 = (n) => Math.round(n * 1e4) / 1e4;   // avoid 2.3600000000000003 in storage

export function isValidGrade(q) {
  return Number.isInteger(q) && q >= 0 && q <= 5;
}

/**
 * One SM-2 step. Pure.
 * @param state { easeFactor, interval, repetitions }
 * @param quality integer 0–5
 * @returns { easeFactor, interval, repetitions }
 */
export function sm2(state, quality) {
  if (!isValidGrade(quality)) throw new RangeError('quality must be an integer from 0 to 5');
  const ef0  = Number.isFinite(state?.easeFactor) ? Math.max(MIN_EASE_FACTOR, state.easeFactor) : INITIAL_EASE_FACTOR;
  const reps = Number.isInteger(state?.repetitions) && state.repetitions > 0 ? state.repetitions : 0;
  const prev = Number.isInteger(state?.interval) && state.interval > 0 ? state.interval : 0;

  let repetitions, interval;
  if (quality < PASSING_GRADE) {
    repetitions = 0;
    interval = 1;
  } else {
    if (reps === 0) interval = 1;
    else if (reps === 1) interval = 6;
    else interval = Math.round(Math.max(1, prev) * ef0);
    repetitions = reps + 1;
  }

  const d = 5 - quality;
  const easeFactor = Math.max(MIN_EASE_FACTOR, round4(ef0 + (0.1 - d * (0.08 + d * 0.02))));
  return { easeFactor, interval: Math.min(MAX_INTERVAL_DAYS, interval), repetitions };
}

/**
 * Apply a review on local day `todayStr` (YYYY-MM-DD in the user's zone).
 * nextReviewDate = todayStr + interval days, as a local calendar date.
 */
export function schedule(state, quality, todayStr) {
  const next = sm2(state, quality);
  return { ...next, nextReviewDate: shiftDateStr(todayStr, next.interval) };
}
