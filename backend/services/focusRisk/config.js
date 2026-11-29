// Focus-Risk Prediction configuration. Read from env at call time (like
// llm/config.js) so tests and deployments can tune it without code changes.
// All thresholds are documented in docs/focus-risk.md.

const num = (v, fallback, { min = -Infinity, max = Infinity } = {}) => {
  const n = Number(v);
  return v !== undefined && v !== '' && Number.isFinite(n) && n >= min && n <= max ? n : fallback;
};

export const BASELINE_VERSION = 'focus-risk-baseline@1';
export const MODEL_VERSION    = 'focus-risk-logreg@1';

export function focusRiskConfig() {
  const e = process.env;
  return {
    // ── Minimum-data rules ───────────────────────────────────────────────────
    // Below this many labeled (ended, well-formed) sessions: not_enough_data.
    minBaselineSessions: num(e.FOCUS_RISK_MIN_BASELINE_SESSIONS, 15, { min: 5 }),
    // …and the baseline also needs at least this many of EACH outcome, so a
    // rate of 0/15 or 15/15 isn't presented as a probability.
    minBaselinePerClass: num(e.FOCUS_RISK_MIN_BASELINE_PER_CLASS, 3, { min: 1 }),
    // A personalized model is only attempted with this much history…
    minModelSessions:    num(e.FOCUS_RISK_MIN_MODEL_SESSIONS, 60, { min: 20 }),
    // …and at least this many of the minority outcome overall.
    minModelPerClass:    num(e.FOCUS_RISK_MIN_MODEL_PER_CLASS, 12, { min: 5 }),

    // ── Chronological evaluation ─────────────────────────────────────────────
    testFraction:        num(e.FOCUS_RISK_TEST_FRACTION, 0.3, { min: 0.1, max: 0.5 }),
    minTestSessions:     num(e.FOCUS_RISK_MIN_TEST_SESSIONS, 15, { min: 5 }),
    minTestPerClass:     num(e.FOCUS_RISK_MIN_TEST_PER_CLASS, 3, { min: 1 }),
    minTrainPerClass:    num(e.FOCUS_RISK_MIN_TRAIN_PER_CLASS, 8, { min: 3 }),
    // Model must beat the baseline's holdout log loss by this relative margin.
    minLogLossGain:      num(e.FOCUS_RISK_MIN_LOGLOSS_GAIN, 0.02, { min: 0, max: 0.5 }),
    // Calibration gates on the holdout (see evaluate()).
    maxCalibrationGap:   num(e.FOCUS_RISK_MAX_CALIBRATION_GAP, 0.10, { min: 0, max: 1 }),
    maxECE:              num(e.FOCUS_RISK_MAX_ECE, 0.15, { min: 0, max: 1 }),

    // ── Model ────────────────────────────────────────────────────────────────
    l2:                  num(e.FOCUS_RISK_L2, 1.0, { min: 0 }),

    // ── Risk levels (probability of abandonment) ─────────────────────────────
    mediumThreshold:     num(e.FOCUS_RISK_MEDIUM_THRESHOLD, 0.30, { min: 0, max: 1 }),
    highThreshold:       num(e.FOCUS_RISK_HIGH_THRESHOLD, 0.50, { min: 0, max: 1 }),
    // A medium-risk model prediction warns only when it is this far above the
    // user's own baseline rate (otherwise every session would warn).
    warnAboveBaseline:   num(e.FOCUS_RISK_WARN_ABOVE_BASELINE, 0.10, { min: 0, max: 1 }),

    // ── History window ───────────────────────────────────────────────────────
    historyDays:         num(e.FOCUS_RISK_HISTORY_DAYS, 365, { min: 30 }),
    maxHistorySessions:  num(e.FOCUS_RISK_MAX_HISTORY_SESSIONS, 1000, { min: 50 }),
  };
}
