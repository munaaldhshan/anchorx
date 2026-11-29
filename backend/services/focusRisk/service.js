// Focus-Risk service: loads the AUTHENTICATED user's own history, runs the
// pure predictor and persists the result. The user id always comes from
// req.user; nothing here accepts a caller-supplied user id.
import mongoose from 'mongoose';
import Session from '../../models/Session.js';
import FocusLog from '../../models/FocusLog.js';
import FocusRiskPrediction from '../../models/FocusRiskPrediction.js';
import { DISTRACTION_EVENTS, FOCUS_EVENT } from '../../constants/focusEvents.js';
import { resolveTimezone, isValidTimezone, toUserDate } from '../../utils/datetime.js';
import { buildDataset, DISTRACTION_WINDOW_MS } from './dataset.js';
import { predictRisk } from './predictor.js';
import { focusRiskConfig } from './config.js';

const DAY_MS = 24 * 3600_000;

/** History the predictor may use, scoped to `userId`, ended before `now`. */
async function loadHistory(userId, now, cfg) {
  const since = new Date(now.getTime() - cfg.historyDays * DAY_MS);
  const sessions = await Session.find(
    { userId, status: { $in: ['COMPLETED', 'ABANDONED'] }, startedAt: { $gte: since, $lt: now } },
    {
      status: 1, timerMode: 1, categoryId: 1, startedAt: 1, endedAt: 1, timezone: 1,
      plannedDurationSec: 1, 'timerConfig.plannedDuration': 1,
    },
  ).sort({ startedAt: -1 }).limit(cfg.maxHistorySessions).lean();

  const ids = sessions.map(s => s._id);
  const [ended, distractionLogs] = await Promise.all([
    ids.length
      ? FocusLog.find({ userId, sessionId: { $in: ids }, event: FOCUS_EVENT.SESSION_ENDED },
                      { sessionId: 1, 'metadata.reason': 1 }).lean()
      : [],
    FocusLog.find(
      { userId, event: { $in: DISTRACTION_EVENTS },
        timestamp: { $gte: new Date(since.getTime() - DISTRACTION_WINDOW_MS), $lt: now } },
      { sessionId: 1, timestamp: 1 },
    ).lean(),
  ]);

  const endedReasons = new Map(ended.map(l => [String(l.sessionId), l.metadata?.reason ?? null]));
  const distractions = distractionLogs.map(l => ({ sessionId: String(l.sessionId), ms: l.timestamp.getTime() }));
  return { sessions, endedReasons, distractions };
}

/**
 * Predict abandonment risk for a session the user is about to start.
 * @param user   authenticated user doc (req.user)
 * @param setup  validated { categoryId, timerMode, plannedDurationSec, timezone? }
 * @returns { id, ...predictRisk() result }
 */
export async function predictForUser(user, setup, { now = new Date() } = {}) {
  const cfg = focusRiskConfig();
  const tz = setup.timezone && isValidTimezone(setup.timezone) ? setup.timezone : resolveTimezone(user);

  const { sessions, endedReasons, distractions } = await loadHistory(user._id, now, cfg);
  const dataset = buildDataset(sessions, endedReasons, distractions, resolveTimezone(user));
  const result = predictRisk({
    dataset,
    distractions,
    candidate: {
      startMs: now.getTime(),
      plannedSec: setup.plannedDurationSec,
      timerMode: setup.timerMode,
      categoryId: setup.categoryId,
      tz,
    },
    cfg,
  });

  const local = toUserDate(now, tz);
  const doc = await FocusRiskPrediction.create({
    userId: user._id,
    modelVersion: result.modelVersion,
    trainingFingerprint: result.trainingFingerprint,
    state: result.state,
    method: result.method,
    probability: result.probability,
    probabilityKind: result.probabilityKind,
    riskLevel: result.riskLevel,
    confidenceLevel: result.confidence.level,
    confidenceReason: result.confidence.reason,
    eligibleSessions: result.confidence.eligibleSessions,
    shouldWarn: result.shouldWarn,
    suggestionType: result.suggestion?.type ?? null,
    inputs: {
      plannedMinutes: Math.round(setup.plannedDurationSec / 60),
      timerMode: setup.timerMode,
      categoryId: setup.categoryId,
      localHour: local.hour,
      weekday: local.weekday,
      timezone: tz,
    },
  });

  return { id: doc._id.toString(), ...result };
}

/**
 * Attach a prediction to the session the user then started. Best-effort and
 * owner-scoped: an unknown, foreign or already-linked id is silently ignored
 * so a prediction problem can never block starting a session.
 */
export async function linkPredictionToSession(userId, predictionId, sessionId) {
  if (typeof predictionId !== 'string' || !mongoose.Types.ObjectId.isValid(predictionId)) return false;
  try {
    const r = await FocusRiskPrediction.updateOne(
      { _id: predictionId, userId, sessionId: null },
      { $set: { sessionId } },
    );
    return r.modifiedCount === 1;
  } catch {
    return false;
  }
}
