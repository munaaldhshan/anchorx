// Focus-Risk Prediction: pure layer (labels, features, leakage, minimum data,
// baseline vs model, chronological evaluation, calibration gates). No DB.
import { describe, it, expect, afterEach } from 'vitest';
import {
  labelSession, buildFeatures, buildDataset, FEATURE_NAMES, smoothedRate, DISTRACTION_WINDOW_MS,
} from '../services/focusRisk/dataset.js';
import {
  fitLogistic, predictRow, solve, logLoss, brier, calibrationGap, expectedCalibrationError,
} from '../services/focusRisk/model.js';
import { predictRisk, evaluateModel, riskLevelOf, buildSuggestion } from '../services/focusRisk/predictor.js';
import { focusRiskConfig, BASELINE_VERSION, MODEL_VERSION } from '../services/focusRisk/config.js';

const DAY = 864e5;
const MIN = 60_000;
const BASE = Date.UTC(2026, 0, 1, 9);   // Thursday 09:00 UTC
const F = (name, x) => x[FEATURE_NAMES.indexOf(name)];

afterEach(() => {
  for (const k of Object.keys(process.env)) if (k.startsWith('FOCUS_RISK_')) delete process.env[k];
});

/** Deterministic history: one session per day, alternating 25 / 90 min. */
function history(n, abandoned, { start = BASE, mode = 'COUNTDOWN', category = 'work' } = {}) {
  return Array.from({ length: n }, (_, i) => {
    const long = i % 2 === 1;
    const s = new Date(start + i * DAY);
    return {
      _id: `s${String(i).padStart(4, '0')}`,
      status: abandoned(i, long) ? 'ABANDONED' : 'COMPLETED',
      timerMode: mode, categoryId: category,
      plannedDurationSec: (long ? 90 : 25) * 60,
      startedAt: s, endedAt: new Date(s.getTime() + 20 * MIN), timezone: 'UTC',
    };
  });
}
const signal = (i, long) => (long ? i % 5 !== 0 : i % 10 === 0);   // long sessions mostly abandoned
const lcg = (seed) => { let x = seed; return () => ((x = (x * 1103515245 + 12345) % 2147483648) / 2147483648); };

const candidate = (over = {}) => ({
  startMs: BASE + 200 * DAY, plannedSec: 90 * 60, timerMode: 'COUNTDOWN', categoryId: 'work', tz: 'UTC', ...over,
});
const run = (sessions, over = {}, { endedReasons = new Map(), distractions = [] } = {}) => predictRisk({
  dataset: buildDataset(sessions, endedReasons, distractions, 'UTC'),
  distractions, candidate: candidate(over), cfg: focusRiskConfig(),
});

// ─── Labels ──────────────────────────────────────────────────────────────────
describe('label eligibility', () => {
  const ok = { status: 'COMPLETED', timerMode: 'COUNTDOWN', plannedDurationSec: 1500,
               startedAt: new Date(BASE), endedAt: new Date(BASE + 25 * MIN) };

  it('labels ended sessions: ABANDONED = 1, COMPLETED = 0', () => {
    expect(labelSession(ok)).toEqual({ eligible: true, label: 0 });
    expect(labelSession({ ...ok, status: 'ABANDONED' })).toEqual({ eligible: true, label: 1 });
  });

  it.each([
    ['ACTIVE',  { status: 'ACTIVE' }, 'not_ended'],
    ['PENDING', { status: 'PENDING' }, 'not_ended'],
    ['no endedAt', { endedAt: null }, 'missing_timestamps'],
    ['no startedAt', { startedAt: null }, 'missing_timestamps'],
    ['end before start', { endedAt: new Date(BASE - MIN) }, 'ends_before_start'],
    ['no planned duration', { plannedDurationSec: null }, 'bad_planned_duration'],
    ['absurd planned duration', { plannedDurationSec: 10 * 3600 }, 'bad_planned_duration'],
    ['unknown timer mode', { timerMode: 'LAP' }, 'bad_timer_mode'],
  ])('excludes %s', (_label, patch, reason) => {
    expect(labelSession({ ...ok, ...patch })).toEqual({ eligible: false, reason });
  });

  it('excludes a session whose SESSION_ENDED log disagrees with its status', () => {
    expect(labelSession(ok, 'ABANDONED')).toEqual({ eligible: false, reason: 'conflicting_lifecycle' });
    expect(labelSession(ok, 'COMPLETED').eligible).toBe(true);
  });

  it('accepts legacy rows that only have planned minutes', () => {
    const legacy = { ...ok, plannedDurationSec: undefined, timerConfig: { plannedDuration: 30 } };
    expect(labelSession(legacy).eligible).toBe(true);
  });

  it('buildDataset reports exclusions and keeps only labeled rows', () => {
    const rows = [...history(3, () => false), { ...ok, _id: 'x1', status: 'ACTIVE' }, { ...ok, _id: 'x2', endedAt: null }];
    const { examples, excluded } = buildDataset(rows, new Map(), [], 'UTC');
    expect(examples).toHaveLength(3);
    expect(excluded).toEqual({ not_ended: 1, missing_timestamps: 1 });
  });
});

// ─── Features ────────────────────────────────────────────────────────────────
describe('feature construction', () => {
  const setup = (over = {}) => ({ startMs: BASE, plannedSec: 50 * 60, timerMode: 'POMODORO', categoryId: 'work', tz: 'UTC', ...over });

  it('uses local hour and weekday in the session timezone', () => {
    const { raw } = buildFeatures(setup({ tz: 'Europe/Istanbul' }), [], []);   // 09:00Z = 12:00 local
    expect(raw.localHour).toBe(12);
    expect(raw.weekday).toBe(4);                                                // Thursday
    const ny = buildFeatures(setup({ startMs: Date.UTC(2026, 0, 1, 3), tz: 'America/New_York' }), [], []);
    expect(ny.raw).toMatchObject({ localHour: 22, weekday: 3 });               // Wed 22:00 local
  });

  it('encodes planned duration, timer mode and hour cyclically', () => {
    const { vector } = buildFeatures(setup(), [], []);
    expect(F('log_planned_minutes', vector)).toBeCloseTo(Math.log(50));
    expect(F('is_pomodoro', vector)).toBe(1);
    expect(F('is_stopwatch', vector)).toBe(0);
    expect(F('hour_sin', vector) ** 2 + F('hour_cos', vector) ** 2).toBeCloseTo(1);
  });

  it('with no history, outcome features are the uninformative 0.5 prior', () => {
    const { vector, raw } = buildFeatures(setup(), [], []);
    expect(raw.lastOutcome).toBeNull();
    expect(F('last_abandoned', vector)).toBe(0.5);
    expect(F('recent_abandon_rate', vector)).toBe(0.5);
    expect(F('category_abandon_rate', vector)).toBe(0.5);
  });

  it('summarizes previous outcomes and smooths the category rate toward the user prior', () => {
    const prior = [
      { id: 'a', endMs: BASE - 3 * DAY, categoryId: 'work', label: 1 },
      { id: 'b', endMs: BASE - 2 * DAY, categoryId: 'read', label: 0 },
      { id: 'c', endMs: BASE - 1 * DAY, categoryId: 'work', label: 1 },
    ];
    const { vector, raw } = buildFeatures(setup(), prior, []);
    const p0 = smoothedRate(2, 3);
    expect(raw).toMatchObject({ priorSessions: 3, lastOutcome: 'ABANDONED', recentAbandoned: 2, categorySessions: 2 });
    expect(F('last_abandoned', vector)).toBe(1);
    expect(F('category_abandon_rate', vector)).toBeCloseTo((2 + 3 * p0) / (2 + 3));
  });

  it('counts distractions only in the 7 days before start, from other sessions', () => {
    const d = [
      { sessionId: 'old', ms: BASE - DISTRACTION_WINDOW_MS - 1 },  // too old
      { sessionId: 'p1',  ms: BASE - 3 * DAY },                     // counts
      { sessionId: 'p2',  ms: BASE - 1 },                           // counts
      { sessionId: 'p3',  ms: BASE },                               // at start → not before
      { sessionId: 'me',  ms: BASE - MIN },                         // own session → excluded
    ];
    const { raw, vector } = buildFeatures(setup({ id: 'me' }), [], d);
    expect(raw.recentDistractions).toBe(2);
    expect(F('log_recent_distractions', vector)).toBeCloseTo(Math.log1p(2));
  });
});

// ─── Leakage ─────────────────────────────────────────────────────────────────
describe('temporal ordering and leakage prevention', () => {
  it('a session\'s own outcome never changes its own features', () => {
    const rows = history(10, () => false);
    const flipped = rows.map((s, i) => (i === 9 ? { ...s, status: 'ABANDONED' } : s));
    const a = buildDataset(rows, new Map(), [], 'UTC').examples[9];
    const b = buildDataset(flipped, new Map(), [], 'UTC').examples[9];
    expect(b.label).not.toBe(a.label);
    expect(b.x).toEqual(a.x);
  });

  it('future sessions and their distractions never change earlier examples', () => {
    const rows = history(10, signal);
    const before = buildDataset(rows, new Map(), [], 'UTC').examples;
    const future = history(5, () => true, { start: BASE + 30 * DAY }).map(s => ({ ...s, _id: `f${s._id}` }));
    const futureLogs = future.map(s => ({ sessionId: s._id, ms: s.startedAt.getTime() + MIN }));
    const after = buildDataset([...rows, ...future], new Map(), futureLogs, 'UTC').examples.slice(0, 10);
    expect(after.map(e => e.x)).toEqual(before.map(e => e.x));
  });

  it('an earlier-started session that ends after this one starts is not "previous"', () => {
    const long = { _id: 'overlap', status: 'ABANDONED', timerMode: 'COUNTDOWN', categoryId: 'work', plannedDurationSec: 3600,
                   startedAt: new Date(BASE), endedAt: new Date(BASE + 60 * MIN), timezone: 'UTC' };
    const next = { ...long, _id: 'next', status: 'COMPLETED', startedAt: new Date(BASE + 10 * MIN), endedAt: new Date(BASE + 40 * MIN) };
    const { examples } = buildDataset([next, long], new Map(), [], 'UTC');
    expect(examples.map(e => e.id)).toEqual(['overlap', 'next']);          // chronological by start
    expect(examples[1].raw.priorSessions).toBe(0);                         // outcome unknown at its start
  });

  it('in-session distraction events are not inputs for that session', () => {
    const rows = history(3, () => false);
    const own = [{ sessionId: rows[2]._id, ms: rows[2].startedAt.getTime() + MIN }];
    const ex = buildDataset(rows, new Map(), own, 'UTC').examples;
    expect(ex[2].raw.recentDistractions).toBe(0);
  });

  it('the evaluation split is chronological and drops training rows whose outcome came after the test start', () => {
    const rows = history(80, signal);
    // A training-period session that only ended after the test period began.
    rows[50] = { ...rows[50], endedAt: new Date(BASE + 70 * DAY) };
    const { examples } = buildDataset(rows, new Map(), [], 'UTC');
    const cfg = focusRiskConfig();
    const ev = evaluateModel(examples, cfg);
    const nTest = Math.round(80 * cfg.testFraction);
    expect(ev.split.testSessions).toBe(nTest);
    expect(ev.split.trainSessions).toBe(80 - nTest - 1);
  });

  it('input order does not matter (no random split)', () => {
    const rows = history(100, signal);
    const shuffled = [...rows].reverse();
    expect(run(shuffled)).toEqual(run(rows));
  });
});

// ─── Minimum data & baseline ─────────────────────────────────────────────────
describe('minimum-data rule and baseline', () => {
  it('returns not_enough_data (no numbers) below the session minimum — far above 3', () => {
    const r = run(history(14, signal));
    expect(focusRiskConfig().minBaselineSessions).toBeGreaterThan(3);
    expect(r).toMatchObject({ state: 'not_enough_data', probability: null, riskLevel: null, shouldWarn: false, modelVersion: BASELINE_VERSION });
    expect(r.confidence).toMatchObject({ level: 'none', reason: 'too_few_sessions', eligibleSessions: 14 });
  });

  it('requires both outcomes, not just a session count', () => {
    const r = run(history(40, () => false));
    expect(r.state).toBe('not_enough_data');
    expect(r.confidence.reason).toBe('needs_both_outcomes');
  });

  it('ignores ineligible sessions when counting', () => {
    const rows = [...history(14, signal), ...Array.from({ length: 10 }, (_, i) => ({ ...history(1, () => false)[0], _id: `a${i}`, status: 'ACTIVE' }))];
    expect(run(rows).state).toBe('not_enough_data');
  });

  it('serves the per-user baseline (a historical rate, not a personalized claim) until the model is eligible', () => {
    const rows = history(30, signal);
    const k = rows.filter(s => s.status === 'ABANDONED').length;
    const r = run(rows);
    expect(r).toMatchObject({
      state: 'prediction_available', method: 'baseline', probabilityKind: 'historical_rate', modelVersion: BASELINE_VERSION,
    });
    expect(r.probability).toBeCloseTo(smoothedRate(k, 30), 3);
    expect(r.confidence).toMatchObject({ level: 'low', reason: 'model_needs_more_sessions' });
    expect(r.factors).toEqual([expect.objectContaining({ key: 'overall_history', weight: null })]);
    // Same answer whatever the session setup — the baseline isn't personalized.
    expect(run(rows, { plannedSec: 25 * 60 }).probability).toBe(r.probability);
  });

  it('minimums are configurable', () => {
    process.env.FOCUS_RISK_MIN_BASELINE_SESSIONS = '40';
    expect(run(history(30, signal)).state).toBe('not_enough_data');
    process.env.FOCUS_RISK_MIN_BASELINE_SESSIONS = '2';   // below the floor → default kept
    expect(focusRiskConfig().minBaselineSessions).toBe(15);
  });
});

// ─── Model ───────────────────────────────────────────────────────────────────
describe('personalized model', () => {
  it('is used only after beating the baseline on the time-based holdout, and personalizes the risk', () => {
    const rows = history(100, signal);
    const long  = run(rows, { plannedSec: 90 * 60 });
    const short = run(rows, { plannedSec: 25 * 60 });
    expect(long).toMatchObject({ method: 'model', probabilityKind: 'calibrated_model', modelVersion: MODEL_VERSION, riskLevel: 'high', shouldWarn: true });
    expect(long.confidence.reason).toBe('model_validated');
    expect(long.evaluation.modelLogLoss).toBeLessThan(long.evaluation.baselineLogLoss);
    expect(long.evaluation.calibrationGap).toBeLessThanOrEqual(0.1);
    expect(short.probability).toBeLessThan(long.probability);
    expect(long.factors[0]).toMatchObject({ key: 'planned_duration', direction: 'higher_risk', label: 'Planned length of 90 min' });
    expect(short.factors.find(f => f.key === 'planned_duration')?.direction).toBe('lower_risk');
    expect(long.factors.length).toBeLessThanOrEqual(3);
  });

  it('is deterministic', () => {
    const rows = history(100, signal);
    expect(run(rows)).toEqual(run(rows));
  });

  it('falls back to the baseline when the model does not beat it (no signal)', () => {
    const rnd = lcg(42);
    const r = run(history(100, () => rnd() < 0.35));
    expect(r).toMatchObject({ method: 'baseline', probabilityKind: 'historical_rate', modelVersion: BASELINE_VERSION });
    expect(r.confidence).toMatchObject({ level: 'medium', reason: 'model_not_better_than_baseline' });
    expect(r.evaluation.modelLogLoss).toBeGreaterThan(r.evaluation.baselineLogLoss);
  });

  it('never serves an uncalibrated model score', () => {
    process.env.FOCUS_RISK_MAX_ECE = '0';      // impossible calibration bar
    const r = run(history(100, signal));
    expect(r).toMatchObject({ method: 'baseline', probabilityKind: 'historical_rate' });
    expect(r.confidence.reason).toBe('model_not_calibrated');
  });

  it('falls back when the holdout can\'t support an evaluation', () => {
    // Newest 30 sessions all completed → holdout has one class only.
    const r = run(history(100, (i, long) => i < 70 && signal(i, long)));
    expect(r.method).toBe('baseline');
    expect(r.confidence.reason).toBe('holdout_lacks_both_outcomes');
  });

  it('confidence is separate from risk: a high-risk baseline still reports low confidence', () => {
    const r = run(history(20, (i) => i % 4 !== 0));                       // 75% abandoned
    expect(r.riskLevel).toBe('high');
    expect(r.confidence.level).toBe('low');
  });
});

// ─── Thresholds, warning, suggestion ─────────────────────────────────────────
describe('thresholds, warning and suggestion', () => {
  const cfg = focusRiskConfig();

  it('maps probabilities to risk levels at the documented thresholds', () => {
    expect(riskLevelOf(0.29, cfg)).toBe('low');
    expect(riskLevelOf(0.30, cfg)).toBe('medium');
    expect(riskLevelOf(0.49, cfg)).toBe('medium');
    expect(riskLevelOf(0.50, cfg)).toBe('high');
  });

  it('a medium baseline never warns; a high baseline does', () => {
    expect(run(history(20, (i) => i % 3 === 0)).shouldWarn).toBe(false);   // ~36%
    const high = run(history(20, (i) => i % 4 !== 0));
    expect(high.shouldWarn).toBe(true);
    expect(high.suggestion).not.toBeNull();
  });

  it('suggests a shorter session using only the user\'s own completed lengths', () => {
    const { examples } = buildDataset(history(100, signal), new Map(), [], 'UTC');
    const s = buildSuggestion(examples, { plannedMinutes: 90, timerMode: 'COUNTDOWN' });
    expect(s).toEqual({ type: 'shorter_session', minutes: 25, message: 'Sessions like this are often abandoned. Try 25 minutes?' });
  });

  it('falls back to Pomodoro or a generic tip when a shorter length doesn\'t apply', () => {
    expect(buildSuggestion([], { plannedMinutes: 60, timerMode: 'COUNTDOWN' }).type).toBe('try_pomodoro');
    expect(buildSuggestion([], { plannedMinutes: 20, timerMode: 'POMODORO' })).toMatchObject({ type: 'none', minutes: null });
  });
});

// ─── Math ────────────────────────────────────────────────────────────────────
describe('model math', () => {
  it('solves linear systems and reports singular ones', () => {
    expect(solve([[2, 1], [1, 3]], [3, 5]).map(v => +v.toFixed(6))).toEqual([0.8, 1.4]);
    expect(solve([[1, 2], [2, 4]], [1, 2])).toBeNull();
  });

  it('L2 keeps perfectly separable data finite and constant columns at zero weight', () => {
    const X = [[0, 1], [1, 1], [2, 1], [3, 1]];
    const fit = fitLogistic(X, [0, 0, 1, 1], { l2: 1 });
    expect(fit.ok).toBe(true);
    expect(fit.model.weights[1]).toBe(0);
    expect(predictRow(fit.model, [3, 1]).probability).toBeGreaterThan(predictRow(fit.model, [0, 1]).probability);
  });

  it('metrics match hand-computed values', () => {
    expect(logLoss([0.5, 0.5], [0, 1])).toBeCloseTo(Math.LN2);
    expect(brier([1, 0], [1, 0])).toBe(0);
    expect(calibrationGap([0.2, 0.4], [0, 1])).toBeCloseTo(0.2);
    expect(expectedCalibrationError([0.1, 0.1, 0.9, 0.9], [0, 0, 1, 1])).toBeCloseTo(0.1);
  });
});
