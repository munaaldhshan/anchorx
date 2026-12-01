// Learning memory (models/UserMemory.js): what Anchor knows about how this
// student studies, and the short notes the AI features may use.
//
// Consent first: with User.settings.aiMemory off, nothing is inferred and
// nothing is given to any model. Inference uses structured signals only
// (quiz scores, session history) — never chat text — and is pure rules
// (no LLM, no tokens).
import Session, { actualSecOf } from '../../models/Session.js';
import UserMemory, { MAX_MEMORY_ITEMS, INFERRED_RETENTION_DAYS } from '../../models/UserMemory.js';
import logger from '../../utils/logger.js';

const DAY_MS = 86_400_000;
const WEAK_BELOW = 0.6;       // quiz score share
const MASTERED_FROM = 0.85;
const SESSION_LOOKBACK_DAYS = 30;
const MIN_SESSIONS_FOR_PREFERENCE = 5;

export const isMemoryEnabled = (user) => user?.settings?.aiMemory === true;

const topicKey = (courseId, topic) => `${courseId ?? 'any'}:${String(topic).trim().toLowerCase()}`;
const inferredExpiry = () => new Date(Date.now() + INFERRED_RETENTION_DAYS * DAY_MS);
const median = (xs) => { const s = [...xs].sort((a, b) => a - b); return s.length ? s[Math.floor((s.length - 1) / 2)] : null; };

/** Create or refresh an inferred item (never overwrites one the user wrote). */
async function upsertInferred(userId, key, fields) {
  const existing = await UserMemory.findOne({ userId, key });
  if (existing?.source === 'user') return existing;
  if (!existing && await UserMemory.countDocuments({ userId }) >= MAX_MEMORY_ITEMS) return null;
  return UserMemory.findOneAndUpdate(
    { userId, key },
    { $set: { ...fields, source: 'inferred', expiresAt: inferredExpiry() } },
    { upsert: true, returnDocument: 'after' },
  );
}

/**
 * A quiz attempt was scored. Below 60% → weak topic; 85%+ → mastered (and
 * the weak item for the same topic is removed, and vice versa).
 */
export async function recordQuizResult(user, { courseId, topic, correct, total, log = logger }) {
  if (!isMemoryEnabled(user) || !topic || !total) return null;
  const share = correct / total;
  const day = new Date().toISOString().slice(0, 10);
  const evidence = `Quiz on ${day}: ${correct}/${total}`;
  const k = topicKey(courseId, topic);
  try {
    if (share < WEAK_BELOW) {
      await UserMemory.deleteOne({ userId: user._id, key: `mastered:${k}`, source: 'inferred' });
      return upsertInferred(user._id, `weak:${k}`, { kind: 'weak_topic', topic, courseId, text: `Finds "${topic}" hard`, evidence });
    }
    if (share >= MASTERED_FROM) {
      await UserMemory.deleteOne({ userId: user._id, key: `weak:${k}`, source: 'inferred' });
      return upsertInferred(user._id, `mastered:${k}`, { kind: 'mastered_topic', topic, courseId, text: `Knows "${topic}" well`, evidence });
    }
  } catch (err) {
    log.warn({ err: err.message }, '[memory] failed to record quiz result');
  }
  return null;
}

/**
 * Preferences from the last 30 days of focus sessions:
 *   - typical completed session length (median),
 *   - finishes short sessions much more often than long ones.
 */
export async function refreshSessionPreferences(user, { log = logger } = {}) {
  if (!isMemoryEnabled(user)) return;
  try {
    const since = new Date(Date.now() - SESSION_LOOKBACK_DAYS * DAY_MS);
    const sessions = await Session.find(
      { userId: user._id, status: { $in: ['COMPLETED', 'ABANDONED'] }, startedAt: { $gte: since } },
      { status: 1, plannedDurationSec: 1, actualDurationSec: 1, 'timerConfig.plannedDuration': 1, 'timerState.actualDuration': 1 },
    ).lean();
    const completed = sessions.filter(s => s.status === 'COMPLETED');
    if (completed.length < MIN_SESSIONS_FOR_PREFERENCE) return;

    const typical = Math.round(median(completed.map(s => (actualSecOf(s) ?? 0) / 60)) / 5) * 5;
    if (typical > 0) {
      await upsertInferred(user._id, 'pref:session_length', {
        kind: 'preference', topic: null, courseId: null,
        text: `Usually completes sessions of about ${typical} minutes`,
        evidence: `Median of ${completed.length} completed sessions in ${SESSION_LOOKBACK_DAYS} days`,
      });
    }

    const plannedMin = (s) => (s.plannedDurationSec ?? (s.timerConfig?.plannedDuration ?? 0) * 60) / 60;
    const short = sessions.filter(s => plannedMin(s) > 0 && plannedMin(s) <= 30);
    const long = sessions.filter(s => plannedMin(s) >= 45);
    const rate = (xs) => xs.filter(s => s.status === 'COMPLETED').length / xs.length;
    if (short.length >= 3 && long.length >= 3 && rate(short) - rate(long) >= 0.3) {
      await upsertInferred(user._id, 'pref:shorter_sessions', {
        kind: 'preference', topic: null, courseId: null,
        text: 'Finishes short sessions (30 min or less) much more often than long ones',
        evidence: `${short.filter(s => s.status === 'COMPLETED').length}/${short.length} short vs ${long.filter(s => s.status === 'COMPLETED').length}/${long.length} long completed`,
      });
    } else {
      await UserMemory.deleteOne({ userId: user._id, key: 'pref:shorter_sessions', source: 'inferred' });
    }
  } catch (err) {
    log.warn({ err: err.message }, '[memory] failed to refresh session preferences');
  }
}

/**
 * The memory items worth giving a model for this request (consent required):
 * preferences and goals, plus weak/mastered topics of the course (or of any
 * course when none is given). Short lines only.
 * @returns {{ lines: string[], weakTopics: string[], key: string }}
 *   key — identifies the items used, so cached answers made with different
 *         preferences aren't reused.
 */
export async function relevantMemory(user, { courseId = null, limit = 8 } = {}) {
  const empty = { lines: [], weakTopics: [], key: '' };
  if (!isMemoryEnabled(user)) return empty;
  const items = await UserMemory.find({
    userId: user._id,
    $or: [
      { kind: { $in: ['preference', 'goal'] } },
      courseId ? { kind: { $in: ['weak_topic', 'mastered_topic'] }, courseId } : { kind: { $in: ['weak_topic', 'mastered_topic'] } },
    ],
  }).sort({ updatedAt: -1 }).limit(limit).lean();
  if (!items.length) return empty;
  return {
    lines: items.map(i => `- ${i.text}`),
    weakTopics: items.filter(i => i.kind === 'weak_topic' && i.topic).map(i => i.topic),
    // Only preferences/goals change how an answer is written; keyed by text so
    // refreshing an item with the same wording keeps cached answers valid.
    key: items.filter(i => i.kind === 'preference' || i.kind === 'goal').map(i => i.text).sort().join('|'),
  };
}
