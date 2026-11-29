// Focus-Risk predictor: decides between "not enough data", the per-user
// baseline, and the personalized logistic model, and builds the structured
// result. Pure (no DB, no clock reads except via arguments) — see
// test/focusRisk.test.js. Rules are documented in docs/focus-risk.md.
import { createHash } from 'node:crypto';
import { buildFeatures, smoothedRate, FEATURE_NAMES, FACTOR_GROUPS } from './dataset.js';
import {
  fitLogistic, predictRow, logLoss, brier, calibrationGap, expectedCalibrationError,
} from './model.js';
import { BASELINE_VERSION, MODEL_VERSION } from './config.js';

const round = (n, dp = 3) => (n === null || n === undefined ? null : Math.round(n * 10 ** dp) / 10 ** dp);
const countPos = (ex) => ex.reduce((a, e) => a + e.label, 0);
const DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
const MIN_FACTOR_WEIGHT = 0.05;   // |log-odds| below this isn't worth showing
const MAX_FACTORS = 3;

/** Stable id of the exact training data (ids + labels, in order). */
export function trainingFingerprint(examples) {
  const h = createHash('sha256');
  for (const e of examples) h.update(`${e.id}:${e.label};`);
  return h.digest('hex').slice(0, 12);
}

export function riskLevelOf(p, cfg) {
  if (p >= cfg.highThreshold) return 'high';
  if (p >= cfg.mediumThreshold) return 'medium';
  return 'low';
}

// ─── Chronological evaluation ────────────────────────────────────────────────

/**
 * Time-based holdout: the newest sessions are the test set, older ones train.
 * Training rows whose outcome wasn't known yet when the first test session
 * started (endMs > testStart) are dropped, so no label from "the future" of
 * the test period is learned from.
 *
 * @returns { accepted: boolean, reason, metrics?, split? }
 */
export function evaluateModel(examples, cfg) {
  const n = examples.length;
  const pos = countPos(examples);
  if (n < cfg.minModelSessions) return { accepted: false, reason: 'model_needs_more_sessions' };
  if (Math.min(pos, n - pos) < cfg.minModelPerClass) return { accepted: false, reason: 'model_needs_both_outcomes' };

  const nTest = Math.max(cfg.minTestSessions, Math.round(n * cfg.testFraction));
  const test  = examples.slice(n - nTest);
  const testStart = test[0].startMs;
  const train = examples.slice(0, n - nTest).filter(e => e.endMs <= testStart);

  const testPos = countPos(test), trainPos = countPos(train);
  const split = { trainSessions: train.length, testSessions: test.length, testAbandoned: testPos };
  if (Math.min(testPos, test.length - testPos) < cfg.minTestPerClass)
    return { accepted: false, reason: 'holdout_lacks_both_outcomes', split };
  if (Math.min(trainPos, train.length - trainPos) < cfg.minTrainPerClass)
    return { accepted: false, reason: 'training_lacks_both_outcomes', split };

  const fit = fitLogistic(train.map(e => e.x), train.map(e => e.label), { l2: cfg.l2 });
  if (!fit.ok) return { accepted: false, reason: `fit_failed:${fit.reason}`, split };

  const y = test.map(e => e.label);
  const pModel = test.map(e => predictRow(fit.model, e.x).probability);
  const baseRate = smoothedRate(trainPos, train.length);
  const pBase = test.map(() => baseRate);

  const metrics = {
    modelLogLoss:    logLoss(pModel, y),
    baselineLogLoss: logLoss(pBase, y),
    modelBrier:      brier(pModel, y),
    baselineBrier:   brier(pBase, y),
    calibrationGap:  calibrationGap(pModel, y),
    ece:             expectedCalibrationError(pModel, y),
  };
  const beatsBaseline = metrics.modelLogLoss <= metrics.baselineLogLoss * (1 - cfg.minLogLossGain);
  const calibrated = metrics.calibrationGap <= cfg.maxCalibrationGap && metrics.ece <= cfg.maxECE;

  if (!beatsBaseline) return { accepted: false, reason: 'model_not_better_than_baseline', metrics, split };
  if (!calibrated)    return { accepted: false, reason: 'model_not_calibrated', metrics, split };
  return { accepted: true, reason: 'model_validated', metrics, split };
}

// ─── Factors & suggestion ────────────────────────────────────────────────────

function factorLabel(key, raw) {
  switch (key) {
    case 'time_of_day':         return `Start time around ${String(raw.localHour).padStart(2, '0')}:00`;
    case 'day_of_week':         return `Starting on a ${DAYS[raw.weekday]}`;
    case 'planned_duration':    return `Planned length of ${raw.plannedMinutes} min`;
    case 'timer_mode':          return `${raw.timerMode[0]}${raw.timerMode.slice(1).toLowerCase()} timer`;
    case 'category_history':    return `Your past sessions in this category (${raw.categorySessions})`;
    case 'recent_outcomes':     return `Your last ${raw.recentSessions} sessions (${raw.recentAbandoned} abandoned)`;
    case 'recent_distractions': return `${raw.recentDistractions} distractions logged in the past 7 days`;
    default:                    return key;
  }
}

/** Top grouped log-odds contributions. Associations, not causes. */
function topFactors(contributions, raw) {
  const idx = Object.fromEntries(FEATURE_NAMES.map((n, i) => [n, i]));
  return Object.entries(FACTOR_GROUPS)
    .map(([key, names]) => ({ key, weight: names.reduce((a, n) => a + contributions[idx[n]], 0) }))
    .filter(f => Math.abs(f.weight) >= MIN_FACTOR_WEIGHT)
    .sort((a, b) => Math.abs(b.weight) - Math.abs(a.weight) || a.key.localeCompare(b.key))
    .slice(0, MAX_FACTORS)
    .map(f => ({
      key: f.key,
      label: factorLabel(f.key, raw),
      direction: f.weight > 0 ? 'higher_risk' : 'lower_risk',
      weight: round(f.weight, 2),
    }));
}

const median = (xs) => {
  const s = [...xs].sort((a, b) => a - b);
  return s.length % 2 ? s[(s.length - 1) / 2] : (s[s.length / 2 - 1] + s[s.length / 2]) / 2;
};

/**
 * Deterministic, optional suggestion. Its numbers come only from the user's
 * own completed-session lengths; no LLM is involved.
 */
export function buildSuggestion(examples, raw) {
  const completed = examples.filter(e => e.label === 0).map(e => e.raw.plannedMinutes);
  if (completed.length >= 3) {
    const typical = Math.round(median(completed) / 5) * 5;
    const minutes = Math.max(10, Math.min(typical, raw.plannedMinutes - 5));
    if (raw.plannedMinutes - minutes >= 5) {
      return {
        type: 'shorter_session',
        minutes,
        message: `Sessions like this are often abandoned. Try ${minutes} minutes?`,
      };
    }
  }
  if (raw.timerMode === 'COUNTDOWN' && raw.plannedMinutes >= 50) {
    return { type: 'try_pomodoro', minutes: null, message: 'Sessions like this are often abandoned. Try Pomodoro mode with short breaks?' };
  }
  return { type: 'none', minutes: null, message: 'Sessions like this are often abandoned. A short plan for the first few minutes can help.' };
}

// ─── Entry point ─────────────────────────────────────────────────────────────

/**
 * @param dataset      buildDataset() output ({ examples, prior })
 * @param distractions [{ sessionId, ms }]
 * @param candidate    { startMs, plannedSec, timerMode, categoryId, tz }
 * @param cfg          focusRiskConfig()
 */
export function predictRisk({ dataset, distractions, candidate, cfg }) {
  const { examples, prior } = dataset;
  const n = examples.length;
  const abandoned = countPos(examples);
  const dataSufficiency = {
    eligibleSessions: n,
    abandonedSessions: abandoned,
    completedSessions: n - abandoned,
    requiredForBaseline: cfg.minBaselineSessions,
    requiredForModel: cfg.minModelSessions,
  };

  if (n < cfg.minBaselineSessions || Math.min(abandoned, n - abandoned) < cfg.minBaselinePerClass) {
    return {
      state: 'not_enough_data',
      method: null,
      probability: null,
      probabilityKind: null,
      riskLevel: null,
      confidence: { level: 'none', reason: n < cfg.minBaselineSessions ? 'too_few_sessions' : 'needs_both_outcomes', ...dataSufficiency },
      factors: [],
      shouldWarn: false,
      suggestion: null,
      evaluation: null,
      modelVersion: BASELINE_VERSION,
      trainingFingerprint: trainingFingerprint(examples),
    };
  }

  const baselineRate = smoothedRate(abandoned, n);
  const { vector, raw } = buildFeatures({ ...candidate, id: null }, prior, distractions);
  const evaluation = evaluateModel(examples, cfg);

  let method = 'baseline', probability = baselineRate, factors, confidenceLevel, modelVersion = BASELINE_VERSION;
  if (evaluation.accepted) {
    // Validated on the time-based holdout → refit on all history for serving.
    const full = fitLogistic(examples.map(e => e.x), examples.map(e => e.label), { l2: cfg.l2 });
    if (full.ok) {
      const out = predictRow(full.model, vector);
      method = 'model';
      probability = out.probability;
      factors = topFactors(out.contributions, raw);
      modelVersion = MODEL_VERSION;
      confidenceLevel = evaluation.split.testSessions >= 2 * cfg.minTestSessions ? 'high' : 'medium';
    } else {
      evaluation.accepted = false;
      evaluation.reason = `fit_failed:${full.reason}`;
    }
  }
  if (method === 'baseline') {
    factors = [{
      key: 'overall_history',
      label: `Your past sessions (${abandoned} of ${n} abandoned)`,
      direction: baselineRate >= cfg.mediumThreshold ? 'higher_risk' : 'lower_risk',
      weight: null,
    }];
    confidenceLevel = n >= cfg.minModelSessions ? 'medium' : 'low';
  }

  const riskLevel = riskLevelOf(probability, cfg);
  const shouldWarn = riskLevel === 'high'
    || (method === 'model' && riskLevel === 'medium' && probability >= baselineRate + cfg.warnAboveBaseline);

  return {
    state: 'prediction_available',
    method,
    probability: round(probability),
    // The baseline is an observed (smoothed) frequency; a model probability
    // is only served after passing the holdout calibration gates.
    probabilityKind: method === 'model' ? 'calibrated_model' : 'historical_rate',
    baselineRate: round(baselineRate),
    riskLevel,
    confidence: { level: confidenceLevel, reason: evaluation.reason, ...dataSufficiency },
    factors,
    shouldWarn,
    suggestion: shouldWarn ? buildSuggestion(examples, raw) : null,
    evaluation: evaluation.metrics
      ? {
          ...evaluation.split,
          modelLogLoss: round(evaluation.metrics.modelLogLoss),
          baselineLogLoss: round(evaluation.metrics.baselineLogLoss),
          modelBrier: round(evaluation.metrics.modelBrier),
          baselineBrier: round(evaluation.metrics.baselineBrier),
          calibrationGap: round(evaluation.metrics.calibrationGap),
          ece: round(evaluation.metrics.ece),
        }
      : (evaluation.split ?? null),
    modelVersion,
    trainingFingerprint: trainingFingerprint(examples),
  };
}
