// Focus-Risk warning: pure view logic for the session setup screen.
// No React / React Native imports so it runs under `node --test`
// (utils/focusRisk.test.ts). The numbers shown come straight from the
// backend's measured prediction (POST /api/focus-risk/predictions); nothing
// here computes or adjusts a probability.

export type RiskLevel = 'low' | 'medium' | 'high';
export type ConfidenceLevel = 'none' | 'low' | 'medium' | 'high';

export type FocusRiskFactor = {
  key: string;
  label: string;
  direction: 'higher_risk' | 'lower_risk';
  weight: number | null;
};

export type FocusRiskSuggestion = {
  type: 'shorter_session' | 'try_pomodoro' | 'none';
  minutes: number | null;
  message: string;
};

export type FocusRiskPrediction = {
  id: string;
  state: 'not_enough_data' | 'prediction_available';
  method: 'baseline' | 'model' | null;
  probability: number | null;
  probabilityKind: 'historical_rate' | 'calibrated_model' | null;
  riskLevel: RiskLevel | null;
  confidence: {
    level: ConfidenceLevel;
    reason: string;
    eligibleSessions: number;
    abandonedSessions: number;
    requiredForBaseline: number;
  };
  factors: FocusRiskFactor[];
  shouldWarn: boolean;
  suggestion: FocusRiskSuggestion | null;
  modelVersion: string;
};

/** Where the request is in its lifecycle. */
export type RiskFetchState =
  | { status: 'idle' }
  | { status: 'loading'; key: string }
  | { status: 'error'; key: string }
  | { status: 'ready'; key: string; prediction: FocusRiskPrediction };

export type SessionSetup = {
  categoryId: string;
  plannedMinutes: number;
  pomodoro: boolean;
  timezone?: string;
};

export type RiskAction =
  | { kind: 'use_minutes'; minutes: number; label: string }
  | { kind: 'use_pomodoro'; label: string };

export type RiskNoticeView =
  | { visible: false }
  | {
      visible: true;
      title: string;          // the suggestion (AI-free, templated server-side)
      measured: string;       // the measured figure, labeled by kind
      confidenceNote: string | null;
      factors: string[];      // associations, not causes
      action: RiskAction | null;
    };

const HIDDEN: RiskNoticeView = { visible: false };

/** Body for POST /focus-risk/predictions, or null when it can't be asked. */
export function buildRiskRequest(setup: SessionSetup | null) {
  if (!setup || !setup.categoryId) return null;
  const minutes = Math.round(setup.plannedMinutes);
  if (!Number.isFinite(minutes) || minutes < 1 || minutes > 480) return null;
  return {
    categoryId: setup.categoryId,
    plannedDurationSec: minutes * 60,
    timerMode: setup.pomodoro ? 'POMODORO' : 'COUNTDOWN',
    ...(setup.timezone ? { timezone: setup.timezone } : {}),
  };
}

/** Identity of a setup: a new key means the old prediction no longer applies. */
export function riskRequestKey(setup: SessionSetup | null): string | null {
  const body = buildRiskRequest(setup);
  return body ? `${body.categoryId}|${body.plannedDurationSec}|${body.timerMode}` : null;
}

const pct = (p: number) => `${Math.round(p * 100)}%`;

/**
 * What the setup screen should render. Hidden unless a fresh, available
 * prediction for the CURRENT setup says to warn and the user hasn't
 * dismissed it. Loading, errors and not-enough-data are all silent: the
 * warning is optional and never stands between the user and Start.
 */
export function riskNoticeView(
  fetchState: RiskFetchState,
  currentKey: string | null,
  dismissed: boolean,
  setup: SessionSetup | null,
): RiskNoticeView {
  if (dismissed || fetchState.status !== 'ready' || !currentKey || fetchState.key !== currentKey) return HIDDEN;
  const p = fetchState.prediction;
  if (p.state !== 'prediction_available' || !p.shouldWarn || p.probability === null) return HIDDEN;

  const measured = p.probabilityKind === 'calibrated_model'
    ? `Estimated abandonment risk for this setup: ${pct(p.probability)}, from your own session history.`
    : `You've abandoned ${p.confidence.abandonedSessions} of your last ${p.confidence.eligibleSessions} sessions.`;

  const confidenceNote = p.confidence.level === 'low'
    ? 'Based on limited history, so treat this as a rough guide.'
    : p.method === 'baseline'
      ? 'Based on your overall history, not this specific setup.'
      : null;

  let action: RiskAction | null = null;
  const s = p.suggestion;
  if (s?.type === 'shorter_session' && s.minutes && setup && !setup.pomodoro && s.minutes < setup.plannedMinutes) {
    action = { kind: 'use_minutes', minutes: s.minutes, label: `Use ${s.minutes} min` };
  } else if (s?.type === 'try_pomodoro' && setup && !setup.pomodoro) {
    action = { kind: 'use_pomodoro', label: 'Use Pomodoro' };
  }

  return {
    visible: true,
    title: s?.message ?? 'Sessions like this are often abandoned.',
    measured,
    confidenceNote,
    factors: p.method === 'model'
      ? p.factors.filter(f => f.direction === 'higher_risk').slice(0, 2).map(f => f.label)
      : [],
    action,
  };
}
