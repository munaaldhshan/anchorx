// Focus-Risk dataset: label eligibility + prediction-time feature construction.
// Pure functions over plain objects (no DB), so they're deterministic and
// unit-testable. See docs/focus-risk.md for the full contract.
//
// TARGET  y = 1 if an ended session was ABANDONED, 0 if COMPLETED.
//
// LEAKAGE RULE  Every feature of the session being predicted is computed only
// from information that existed at its start instant `t`:
//   - its own setup (start time, planned duration, timer mode, category);
//   - outcomes of OTHER sessions that had already ENDED by `t`
//     (endedAt <= t — an overlapping session that ended later is excluded);
//   - distraction events with timestamp < t that belong to OTHER sessions.
// Its own outcome, actual duration, focus score and in-session events are
// never inputs.
import { toUserDate, isValidTimezone } from '../../utils/datetime.js';
import { plannedSecOf } from '../../models/Session.js';

export const LABELS = Object.freeze({ COMPLETED: 0, ABANDONED: 1 });
export const TIMER_MODES = Object.freeze(['COUNTDOWN', 'POMODORO', 'STOPWATCH']);

export const RECENT_OUTCOMES_N      = 5;
export const DISTRACTION_WINDOW_MS  = 7 * 24 * 3600_000;
export const CATEGORY_SMOOTHING     = 3;      // pseudo-sessions at the user's prior rate
const MAX_PLANNED_SEC               = 480 * 60;

/** Ordered model inputs. Changing this list requires a MODEL_VERSION bump. */
export const FEATURE_NAMES = Object.freeze([
  'hour_sin', 'hour_cos',
  'weekday_sin', 'weekday_cos',
  'log_planned_minutes',
  'is_pomodoro', 'is_stopwatch',
  'category_abandon_rate',
  'last_abandoned', 'recent_abandon_rate',
  'log_recent_distractions',
]);

/** Human-facing groups used for contributing factors (never causal claims). */
export const FACTOR_GROUPS = Object.freeze({
  time_of_day:         ['hour_sin', 'hour_cos'],
  day_of_week:         ['weekday_sin', 'weekday_cos'],
  planned_duration:    ['log_planned_minutes'],
  timer_mode:          ['is_pomodoro', 'is_stopwatch'],
  category_history:    ['category_abandon_rate'],
  recent_outcomes:     ['last_abandoned', 'recent_abandon_rate'],
  recent_distractions: ['log_recent_distractions'],
});

const toMs = (d) => {
  if (d === null || d === undefined) return NaN;
  const t = d instanceof Date ? d.getTime() : new Date(d).getTime();
  return Number.isFinite(t) ? t : NaN;
};

/** Beta(1,1)-smoothed rate: (k + 1) / (n + 2). 0.5 with no history. */
export const smoothedRate = (k, n) => (k + 1) / (n + 2);

// ─── Label eligibility ───────────────────────────────────────────────────────

/**
 * Decide whether a session is a usable training example.
 * @param session        lean Session doc
 * @param endedReason    metadata.reason of its SESSION_ENDED log, if any
 * @returns { eligible: true, label } | { eligible: false, reason }
 */
export function labelSession(session, endedReason = null) {
  const status = session?.status;
  if (status !== 'COMPLETED' && status !== 'ABANDONED') return { eligible: false, reason: 'not_ended' };
  const start = toMs(session.startedAt);
  const end   = toMs(session.endedAt);
  if (!Number.isFinite(start) || !Number.isFinite(end)) return { eligible: false, reason: 'missing_timestamps' };
  if (end < start) return { eligible: false, reason: 'ends_before_start' };
  const planned = plannedSecOf(session);
  if (!Number.isFinite(planned) || planned <= 0 || planned > MAX_PLANNED_SEC) return { eligible: false, reason: 'bad_planned_duration' };
  if (!TIMER_MODES.includes(session.timerMode)) return { eligible: false, reason: 'bad_timer_mode' };
  // The lifecycle log, when present, must agree with the session status.
  if (endedReason && endedReason !== status) return { eligible: false, reason: 'conflicting_lifecycle' };
  return { eligible: true, label: LABELS[status] };
}

// ─── Features ────────────────────────────────────────────────────────────────

/**
 * Features for one session-to-be, given only what is known at `startMs`.
 *
 * @param setup  { startMs, plannedSec, timerMode, categoryId, tz }
 * @param prior  labeled examples [{ id, endMs, categoryId, label }], ANY order;
 *               filtered here to endMs <= startMs and id !== setup.id
 * @param distractions  [{ sessionId, ms }] distraction events, any order;
 *               filtered here to [startMs − 7d, startMs) and other sessions
 * @returns { vector: number[], raw: object }
 */
export function buildFeatures(setup, prior, distractions) {
  const { startMs, plannedSec, timerMode, categoryId, id = null } = setup;
  const tz = isValidTimezone(setup.tz) ? setup.tz : 'UTC';

  const known = prior
    .filter(p => p.endMs <= startMs && p.id !== id)
    .sort((a, b) => a.endMs - b.endMs || String(a.id).localeCompare(String(b.id)));
  const k = known.reduce((a, p) => a + p.label, 0);
  const priorRate = smoothedRate(k, known.length);

  const inCat = known.filter(p => p.categoryId === categoryId);
  const kCat  = inCat.reduce((a, p) => a + p.label, 0);
  const categoryRate = (kCat + CATEGORY_SMOOTHING * priorRate) / (inCat.length + CATEGORY_SMOOTHING);

  const recent  = known.slice(-RECENT_OUTCOMES_N);
  const kRecent = recent.reduce((a, p) => a + p.label, 0);
  const last    = known.length ? known[known.length - 1].label : null;

  const from = startMs - DISTRACTION_WINDOW_MS;
  const recentDistractions = distractions
    .filter(d => d.ms >= from && d.ms < startMs && (id === null || String(d.sessionId) !== String(id)))
    .length;

  const local   = toUserDate(new Date(startMs), tz);
  const hourF   = local.hour + local.minute / 60;
  const minutes = plannedSec / 60;

  const raw = {
    localHour: local.hour,
    localMinute: local.minute,
    weekday: local.weekday,
    plannedMinutes: Math.round(minutes),
    timerMode,
    categoryId,
    priorSessions: known.length,
    priorAbandonRate: priorRate,
    categorySessions: inCat.length,
    categoryAbandonRate: categoryRate,
    lastOutcome: last === null ? null : (last ? 'ABANDONED' : 'COMPLETED'),
    recentSessions: recent.length,
    recentAbandoned: kRecent,
    recentDistractions,
  };

  const byName = {
    hour_sin:    Math.sin((2 * Math.PI * hourF) / 24),
    hour_cos:    Math.cos((2 * Math.PI * hourF) / 24),
    weekday_sin: Math.sin((2 * Math.PI * local.weekday) / 7),
    weekday_cos: Math.cos((2 * Math.PI * local.weekday) / 7),
    log_planned_minutes: Math.log(Math.max(1, minutes)),
    is_pomodoro:  timerMode === 'POMODORO' ? 1 : 0,
    is_stopwatch: timerMode === 'STOPWATCH' ? 1 : 0,
    category_abandon_rate: categoryRate,
    // No previous session → the (uninformative) prior rate, not a fake outcome.
    last_abandoned: last === null ? priorRate : last,
    recent_abandon_rate: smoothedRate(kRecent, recent.length),
    log_recent_distractions: Math.log1p(recentDistractions),
  };
  return { vector: FEATURE_NAMES.map(n => byName[n]), raw };
}

/**
 * Turn raw history into chronologically ordered training examples.
 *
 * @param sessions     lean Session docs (any status)
 * @param endedReasons Map(sessionId → SESSION_ENDED metadata.reason)
 * @param distractions [{ sessionId, ms }]
 * @param userTz       fallback zone for sessions without a stored timezone
 * @returns { examples: [{ id, startMs, endMs, label, x, raw }], excluded: { reason: count } }
 *          examples sorted by startMs (ties by id) — the order the split uses.
 */
export function buildDataset(sessions, endedReasons, distractions, userTz = 'UTC') {
  const excluded = {};
  const labeled = [];
  for (const s of sessions) {
    const r = labelSession(s, endedReasons?.get(String(s._id)) ?? null);
    if (!r.eligible) { excluded[r.reason] = (excluded[r.reason] ?? 0) + 1; continue; }
    labeled.push({
      id: String(s._id),
      startMs: toMs(s.startedAt),
      endMs: toMs(s.endedAt),
      label: r.label,
      categoryId: s.categoryId,
      plannedSec: plannedSecOf(s),
      timerMode: s.timerMode,
      tz: isValidTimezone(s.timezone) ? s.timezone : userTz,
    });
  }
  labeled.sort((a, b) => a.startMs - b.startMs || a.id.localeCompare(b.id));

  const prior = labeled.map(e => ({ id: e.id, endMs: e.endMs, categoryId: e.categoryId, label: e.label }));
  const examples = labeled.map(e => {
    const { vector, raw } = buildFeatures(e, prior, distractions);
    return { id: e.id, startMs: e.startMs, endMs: e.endMs, label: e.label, x: vector, raw };
  });
  return { examples, prior, excluded };
}
