// Focus-Risk Prediction API: auth, validation, user scoping, persistence and
// versioning, linking to the started session, account deletion.
import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import Session from '../models/Session.js';
import FocusLog from '../models/FocusLog.js';
import FocusRiskPrediction from '../models/FocusRiskPrediction.js';
import { BASELINE_VERSION, MODEL_VERSION } from '../services/focusRisk/config.js';
import { localDayOf } from '../utils/datetime.js';

const app = createApp();
const DAY = 864e5;
const MIN = 60_000;

let seq = 0;
async function makeUser() {
  const reg = await request(app).post('/api/auth/register')
    .send({ name: 'Risk User', email: `risk-${seq++}@example.test`, password: 'sup3rsecret' });
  const token = reg.body.accessToken;
  const cats = await request(app).get('/api/user/categories').set('Authorization', `Bearer ${token}`);
  return { token, userId: reg.body.user.id, categoryId: cats.body[0].id };
}
const predict = (token, body) => request(app).post('/api/focus-risk/predictions')
  .set('Authorization', `Bearer ${token}`).send(body);

/** n ended sessions, one per day ending yesterday; long (90 min) ones mostly abandoned. */
async function seedHistory({ userId, categoryId }, n, abandoned = (i, long) => (long ? i % 5 !== 0 : i % 10 === 0)) {
  const now = Date.now();
  const docs = Array.from({ length: n }, (_, i) => {
    const long = i % 2 === 1;
    const startedAt = new Date(now - (n - i + 1) * DAY);
    return {
      userId, categoryId, status: abandoned(i, long) ? 'ABANDONED' : 'COMPLETED', timerMode: 'COUNTDOWN',
      plannedDurationSec: (long ? 90 : 25) * 60, startedAt, endedAt: new Date(startedAt.getTime() + 20 * MIN),
      dateStr: localDayOf(startedAt, 'UTC'), timezone: 'UTC',
    };
  });
  return Session.insertMany(docs);
}

describe('POST /api/focus-risk/predictions — auth & validation', () => {
  it('requires authentication', async () => {
    const res = await request(app).post('/api/focus-risk/predictions').send({ categoryId: 'x', plannedDurationSec: 1500 });
    expect(res.status).toBe(401);
  });

  it('rejects invalid input', async () => {
    const { token, categoryId } = await makeUser();
    const cases = [
      {},
      { plannedDurationSec: 1500 },
      { categoryId: 'not-mine', plannedDurationSec: 1500 },
      { categoryId, plannedDurationSec: 30 },
      { categoryId, plannedDurationSec: 9 * 3600 },
      { categoryId, plannedDurationSec: '1500abc' },
      { categoryId, plannedDurationSec: 1500, timerMode: 'LAP' },
      { categoryId, plannedDurationSec: 1500, timezone: 'Mars/Olympus' },
      { categoryId, plannedDurationSec: 1500, userId: '64b000000000000000000000' },
    ];
    for (const body of cases) expect((await predict(token, body)).status, JSON.stringify(body)).toBe(400);
    expect(await FocusRiskPrediction.countDocuments({})).toBe(0);
  });
});

describe('POST /api/focus-risk/predictions — behavior', () => {
  it('a new user gets not_enough_data, persisted with its model version', async () => {
    const u = await makeUser();
    const res = await predict(u.token, { categoryId: u.categoryId, plannedDurationSec: 1500 });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      state: 'not_enough_data', probability: null, riskLevel: null, shouldWarn: false, modelVersion: BASELINE_VERSION,
    });
    const doc = await FocusRiskPrediction.findById(res.body.id).lean();
    expect(doc).toMatchObject({ state: 'not_enough_data', modelVersion: BASELINE_VERSION, confidenceLevel: 'none' });
    expect(String(doc.userId)).toBe(u.userId);
  });

  it('uses only the authenticated user\'s history', async () => {
    const rich = await makeUser();
    await seedHistory(rich, 100);
    const fresh = await makeUser();
    await seedHistory(fresh, 20, (i) => i % 4 === 0);                          // 5 of 20 abandoned

    const mine = await predict(fresh.token, { categoryId: fresh.categoryId, plannedDurationSec: 90 * 60 });
    expect(mine.body).toMatchObject({ state: 'prediction_available', method: 'baseline' });
    expect(mine.body.confidence).toMatchObject({ eligibleSessions: 20, abandonedSessions: 5 });

    const empty = await makeUser();
    const none = await predict(empty.token, { categoryId: empty.categoryId, plannedDurationSec: 90 * 60 });
    expect(none.body.state).toBe('not_enough_data');
    expect(none.body.confidence.eligibleSessions).toBe(0);
  });

  it('excludes active, pending and malformed sessions from the history', async () => {
    const u = await makeUser();
    await seedHistory(u, 14);
    const now = new Date();
    await Session.insertMany([
      { userId: u.userId, categoryId: u.categoryId, status: 'ACTIVE', plannedDurationSec: 1500, startedAt: new Date(now - DAY), dateStr: 'x', timerMode: 'COUNTDOWN' },
      { userId: u.userId, categoryId: u.categoryId, status: 'PENDING', plannedDurationSec: 1500, startedAt: new Date(now - DAY), dateStr: 'x', timerMode: 'COUNTDOWN' },
      { userId: u.userId, categoryId: u.categoryId, status: 'ABANDONED', plannedDurationSec: 1500, startedAt: new Date(now - DAY), endedAt: null, dateStr: 'x', timerMode: 'COUNTDOWN' },
    ]);
    const res = await predict(u.token, { categoryId: u.categoryId, plannedDurationSec: 1500 });
    expect(res.body.state).toBe('not_enough_data');
    expect(res.body.confidence.eligibleSessions).toBe(14);
  });

  it('excludes sessions whose SESSION_ENDED log conflicts with their status', async () => {
    const u = await makeUser();
    const docs = await seedHistory(u, 15);
    await FocusLog.create({ userId: u.userId, sessionId: docs[0]._id, event: 'SESSION_ENDED',
                            metadata: { reason: docs[0].status === 'COMPLETED' ? 'ABANDONED' : 'COMPLETED' } });
    const res = await predict(u.token, { categoryId: u.categoryId, plannedDurationSec: 1500 });
    expect(res.body.confidence.eligibleSessions).toBe(14);
  });

  it('serves the validated model with enough history and persists its version + fingerprint', async () => {
    const u = await makeUser();
    await seedHistory(u, 100);
    const res = await predict(u.token, { categoryId: u.categoryId, plannedDurationSec: 90 * 60, timezone: 'Europe/Istanbul' });
    expect(res.body).toMatchObject({
      state: 'prediction_available', method: 'model', probabilityKind: 'calibrated_model',
      riskLevel: 'high', shouldWarn: true, modelVersion: MODEL_VERSION,
      suggestion: { type: 'shorter_session', minutes: 25 },
    });
    const doc = await FocusRiskPrediction.findById(res.body.id).lean();
    expect(doc).toMatchObject({
      modelVersion: MODEL_VERSION, trainingFingerprint: res.body.trainingFingerprint,
      method: 'model', probability: res.body.probability, shouldWarn: true, suggestionType: 'shorter_session',
      inputs: { plannedMinutes: 90, timerMode: 'COUNTDOWN', categoryId: u.categoryId, timezone: 'Europe/Istanbul' },
    });
    // Same data → same fingerprint and same number (deterministic).
    const again = await predict(u.token, { categoryId: u.categoryId, plannedDurationSec: 90 * 60, timezone: 'Europe/Istanbul' });
    expect(again.body.trainingFingerprint).toBe(res.body.trainingFingerprint);
    expect(again.body.probability).toBe(res.body.probability);
  });

  it('does not expose raw history in the response', async () => {
    const u = await makeUser();
    const docs = await seedHistory(u, 100);
    const res = await predict(u.token, { categoryId: u.categoryId, plannedDurationSec: 1500 });
    const body = JSON.stringify(res.body);
    expect(body).not.toContain(String(docs[0]._id));
    expect(body).not.toContain(u.userId);
  });
});

describe('linking a prediction to the started session', () => {
  const start = (token, categoryId, extra) => request(app).post('/api/sessions').set('Authorization', `Bearer ${token}`)
    .send({ categoryId, timerMode: 'COUNTDOWN', plannedDurationSec: 1500, timezone: 'UTC', ...extra });

  it('links the caller\'s own prediction once', async () => {
    const u = await makeUser();
    const p = await predict(u.token, { categoryId: u.categoryId, plannedDurationSec: 1500 });
    const s = await start(u.token, u.categoryId, { riskPredictionId: p.body.id });
    expect(s.status).toBe(201);
    expect(String((await FocusRiskPrediction.findById(p.body.id)).sessionId)).toBe(s.body.id);
  });

  it('ignores another user\'s prediction id and never blocks starting', async () => {
    const owner = await makeUser();
    const other = await makeUser();
    const p = await predict(owner.token, { categoryId: owner.categoryId, plannedDurationSec: 1500 });

    const s = await start(other.token, other.categoryId, { riskPredictionId: p.body.id });
    expect(s.status).toBe(201);
    expect((await FocusRiskPrediction.findById(p.body.id)).sessionId).toBeNull();

    for (const junk of ['nope', 42, { $ne: null }, null]) {
      expect((await start(other.token, other.categoryId, { riskPredictionId: junk })).status).toBe(201);
    }
  });
});

describe('account deletion', () => {
  it('removes the user\'s predictions only', async () => {
    const a = await makeUser();
    const b = await makeUser();
    await predict(a.token, { categoryId: a.categoryId, plannedDurationSec: 1500 });
    await predict(b.token, { categoryId: b.categoryId, plannedDurationSec: 1500 });
    await request(app).delete('/api/user/me').set('Authorization', `Bearer ${a.token}`).expect(200);
    expect(await FocusRiskPrediction.countDocuments({ userId: a.userId })).toBe(0);
    expect(await FocusRiskPrediction.countDocuments({ userId: b.userId })).toBe(1);
  });
});
