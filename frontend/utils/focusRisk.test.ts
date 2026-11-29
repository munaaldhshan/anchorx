// Run with: npm test (node --test, native TypeScript type stripping; Node 22.18+)
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  buildRiskRequest, riskRequestKey, riskNoticeView,
  type FocusRiskPrediction, type RiskFetchState, type SessionSetup,
} from './focusRisk.ts';

const setup: SessionSetup = { categoryId: 'work', plannedMinutes: 90, pomodoro: false };
const KEY = riskRequestKey(setup)!;

function prediction(over: Partial<FocusRiskPrediction> = {}): FocusRiskPrediction {
  return {
    id: 'p1',
    state: 'prediction_available',
    method: 'model',
    probability: 0.72,
    probabilityKind: 'calibrated_model',
    riskLevel: 'high',
    confidence: { level: 'high', reason: 'model_validated', eligibleSessions: 100, abandonedSessions: 40, requiredForBaseline: 15 },
    factors: [
      { key: 'planned_duration', label: 'Planned length of 90 min', direction: 'higher_risk', weight: 1.9 },
      { key: 'time_of_day', label: 'Start time around 21:00', direction: 'lower_risk', weight: -0.4 },
      { key: 'recent_outcomes', label: 'Your last 5 sessions (3 abandoned)', direction: 'higher_risk', weight: 0.8 },
    ],
    shouldWarn: true,
    suggestion: { type: 'shorter_session', minutes: 25, message: 'Sessions like this are often abandoned. Try 25 minutes?' },
    modelVersion: 'focus-risk-logreg@1',
    ...over,
  };
}
const ready = (p: FocusRiskPrediction, key = KEY): RiskFetchState => ({ status: 'ready', key, prediction: p });

test('builds the request from the current setup', () => {
  assert.deepEqual(buildRiskRequest(setup), { categoryId: 'work', plannedDurationSec: 5400, timerMode: 'COUNTDOWN' });
  assert.equal(buildRiskRequest({ ...setup, pomodoro: true })?.timerMode, 'POMODORO');
  assert.equal(buildRiskRequest({ ...setup, timezone: 'Europe/Istanbul' })?.timezone, 'Europe/Istanbul');
  assert.equal(buildRiskRequest(null), null);
  assert.equal(buildRiskRequest({ ...setup, categoryId: '' }), null);
  assert.equal(buildRiskRequest({ ...setup, plannedMinutes: 0 }), null);
  assert.equal(buildRiskRequest({ ...setup, plannedMinutes: 600 }), null);
});

test('the key changes whenever the setup changes', () => {
  assert.notEqual(riskRequestKey({ ...setup, plannedMinutes: 25 }), KEY);
  assert.notEqual(riskRequestKey({ ...setup, pomodoro: true }), KEY);
  assert.notEqual(riskRequestKey({ ...setup, categoryId: 'read' }), KEY);
  assert.equal(riskRequestKey({ ...setup }), KEY);
});

test('hidden while idle, loading or after an error', () => {
  assert.deepEqual(riskNoticeView({ status: 'idle' }, KEY, false, setup), { visible: false });
  assert.deepEqual(riskNoticeView({ status: 'loading', key: KEY }, KEY, false, setup), { visible: false });
  assert.deepEqual(riskNoticeView({ status: 'error', key: KEY }, KEY, false, setup), { visible: false });
});

test('hidden for not enough data', () => {
  const p = prediction({ state: 'not_enough_data', method: null, probability: null, probabilityKind: null, riskLevel: null, shouldWarn: false, suggestion: null });
  assert.equal(riskNoticeView(ready(p), KEY, false, setup).visible, false);
});

test('hidden when risk is not elevated', () => {
  assert.equal(riskNoticeView(ready(prediction({ shouldWarn: false, riskLevel: 'low', probability: 0.1 })), KEY, false, setup).visible, false);
});

test('hidden once dismissed', () => {
  assert.equal(riskNoticeView(ready(prediction()), KEY, true, setup).visible, false);
});

test('hidden when the prediction is for an older setup', () => {
  const stale = ready(prediction(), riskRequestKey({ ...setup, plannedMinutes: 120 })!);
  assert.equal(riskNoticeView(stale, KEY, false, setup).visible, false);
});

test('model warning shows the exact measured probability, risk-raising factors and a shorter-session action', () => {
  const v = riskNoticeView(ready(prediction()), KEY, false, setup);
  assert.ok(v.visible);
  assert.equal(v.title, 'Sessions like this are often abandoned. Try 25 minutes?');
  assert.match(v.measured, /72%/);
  assert.equal(v.confidenceNote, null);
  assert.deepEqual(v.factors, ['Planned length of 90 min', 'Your last 5 sessions (3 abandoned)']);
  assert.deepEqual(v.action, { kind: 'use_minutes', minutes: 25, label: 'Use 25 min' });
});

test('baseline warning shows counts, not a personalized percentage, and flags low confidence', () => {
  const p = prediction({
    method: 'baseline', probabilityKind: 'historical_rate', probability: 0.68,
    confidence: { level: 'low', reason: 'model_needs_more_sessions', eligibleSessions: 20, abandonedSessions: 13, requiredForBaseline: 15 },
    factors: [{ key: 'overall_history', label: 'Your past sessions (13 of 20 abandoned)', direction: 'higher_risk', weight: null }],
  });
  const v = riskNoticeView(ready(p), KEY, false, setup);
  assert.ok(v.visible);
  assert.equal(v.measured, "You've abandoned 13 of your last 20 sessions.");
  assert.doesNotMatch(v.measured, /%/);
  assert.match(v.confidenceNote ?? '', /limited history/);
  assert.deepEqual(v.factors, []);
});

test('no action when the suggestion does not apply to the current setup', () => {
  const pomoSetup = { ...setup, pomodoro: true };
  const v = riskNoticeView(ready(prediction(), riskRequestKey(pomoSetup)!), riskRequestKey(pomoSetup), false, pomoSetup);
  assert.ok(v.visible);
  assert.equal(v.action, null);

  const pomo = prediction({ suggestion: { type: 'try_pomodoro', minutes: null, message: 'Try Pomodoro?' } });
  const v2 = riskNoticeView(ready(pomo), KEY, false, setup);
  assert.ok(v2.visible);
  assert.deepEqual(v2.action, { kind: 'use_pomodoro', label: 'Use Pomodoro' });
});
