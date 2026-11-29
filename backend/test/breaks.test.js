// Custom Breaks (COUNTDOWN / STOPWATCH): plan validation, break endpoints,
// allowance (with early-end refunds), clamping, auto-closing, concurrency, and
// how breaks affect focus time, score and stats.
import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import Session from '../models/Session.js';

const app = createApp();
let seq = 0;

async function user() {
  const reg = await request(app).post('/api/auth/register')
    .send({ name: 'Breaks', email: `breaks-${seq++}@example.test`, password: 'sup3rsecret' });
  const token = reg.body.accessToken;
  const cats = await request(app).get('/api/user/categories').set('Authorization', `Bearer ${token}`);
  return { token, categoryId: cats.body[0].id };
}
const auth = (t) => ({ Authorization: `Bearer ${t}` });
const minsAgo = (m) => new Date(Date.now() - m * 60_000);
const secsAgo = (s) => new Date(Date.now() - s * 1000);

const PLAN = {
  planned:   [{ startAfter: 45, duration: 10 }],
  allowance: { maxBreaks: 2, maxMinutes: 20 },
};

// The app sends breakPlan at the top level; `where: 'timerConfig'` exercises
// the compatibility location.
async function create(token, categoryId, {
  breakPlan = PLAN, where = 'top', timerMode = 'COUNTDOWN',
  startedAt = minsAgo(60), plannedDurationSec = 7200, timerConfig,
} = {}) {
  const body = {
    categoryId, timerMode, plannedDurationSec, timezone: 'UTC',
    startedAt: startedAt.toISOString(),
  };
  if (breakPlan !== null) {
    if (where === 'top') body.breakPlan = breakPlan;
    else body.timerConfig = { breakPlan };
  }
  if (timerConfig) body.timerConfig = { ...body.timerConfig, ...timerConfig };
  return request(app).post('/api/sessions').set(auth(token)).send(body);
}
const startBreak = (token, id, body) =>
  request(app).post(`/api/sessions/${id}/breaks/start`).set(auth(token)).send(body);
const endBreak = (token, id, body = {}) =>
  request(app).post(`/api/sessions/${id}/breaks/end`).set(auth(token)).send(body);
const endSession = (token, id, body = { status: 'COMPLETED', actualDurationSec: 1800 }) =>
  request(app).patch(`/api/sessions/${id}/end`).set(auth(token)).send(body);
const backdateBreak = (id, startedAt, i = 0) =>
  Session.updateOne({ _id: id }, { $set: { [`breaks.${i}.startedAt`]: startedAt } });
async function breakLogs(token, id) {
  const logs = await request(app).get(`/api/sessions/${id}/logs`).set(auth(token));
  return logs.body.filter(l => l.event.startsWith('BREAK_'));
}

describe('break plan validation (POST /api/sessions)', () => {
  it('stores a top-level plan and exposes it on the record', async () => {
    const { token, categoryId } = await user();
    const res = await create(token, categoryId);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      breakPlan: { ...PLAN, unlockAppsDuringBreak: false },
      breaks: [], activeBreak: null, breaksTaken: 0, breakMinutes: 0,
      allowanceRemaining: { breaks: 2, minutes: 20 },
    });
    const doc = await Session.findById(res.body.id).lean();
    expect(doc.timerConfig.breakPlan.planned).toEqual(PLAN.planned);
  });

  it('still accepts timerConfig.breakPlan', async () => {
    const { token, categoryId } = await user();
    const res = await create(token, categoryId, { where: 'timerConfig' });
    expect(res.status).toBe(201);
    expect(res.body.breakPlan).toMatchObject(PLAN);
  });

  it('the top-level plan wins when both are sent', async () => {
    const { token, categoryId } = await user();
    const res = await create(token, categoryId, {
      timerConfig: { breakPlan: { planned: [{ startAfter: 10, duration: 5 }] } },
    });
    expect(res.status).toBe(201);
    expect(res.body.breakPlan).toMatchObject(PLAN);
  });

  it.each(['top', 'timerConfig'])('rejects a plan on a POMODORO session (%s)', async (where) => {
    const { token, categoryId } = await user();
    const res = await create(token, categoryId, { timerMode: 'POMODORO', where });
    expect(res.status).toBe(400);
  });

  it('stores the unlock flag', async () => {
    const { token, categoryId } = await user();
    const res = await create(token, categoryId, { breakPlan: { ...PLAN, unlockAppsDuringBreak: true } });
    expect(res.body.breakPlan.unlockAppsDuringBreak).toBe(true);
  });

  it('accepts STOPWATCH startAfter up to 480', async () => {
    const { token, categoryId } = await user();
    const ok = await create(token, categoryId, {
      timerMode: 'STOPWATCH', breakPlan: { planned: [{ startAfter: 480, duration: 5 }] },
    });
    expect(ok.status).toBe(201);
    const bad = await create(token, categoryId, {
      timerMode: 'STOPWATCH', breakPlan: { planned: [{ startAfter: 481, duration: 5 }] },
    });
    expect(bad.status).toBe(400);
  });

  it('accepts a count-only allowance of 0', async () => {
    const { token, categoryId } = await user();
    const res = await create(token, categoryId, { breakPlan: { allowance: { maxBreaks: 0 } } });
    expect(res.status).toBe(201);
    expect(res.body.allowanceRemaining).toEqual({ breaks: 0, minutes: null });
    const brk = await startBreak(token, res.body.id, { type: 'ON_DEMAND', duration: 5 });
    expect(brk.status).toBe(403);
    expect(brk.body.code).toBe('ALLOWANCE_EXCEEDED');
  });

  it.each([
    ['startAfter at/after the planned end', { planned: [{ startAfter: 120, duration: 5 }] }],
    ['startAfter 0',                       { planned: [{ startAfter: 0, duration: 5 }] }],
    ['unsorted planned breaks',            { planned: [{ startAfter: 50, duration: 5 }, { startAfter: 20, duration: 5 }] }],
    ['duplicate startAfter',               { planned: [{ startAfter: 20, duration: 5 }, { startAfter: 20, duration: 5 }] }],
    ['break of 0 min',                     { planned: [{ startAfter: 20, duration: 0 }] }],
    ['break longer than 60 min',           { planned: [{ startAfter: 20, duration: 61 }] }],
    ['more than 10 planned breaks',        { planned: Array.from({ length: 11 }, (_, i) => ({ startAfter: i + 1, duration: 1 })) }],
    ['string startAfter',                  { planned: [{ startAfter: '45', duration: 5 }] }],
    ['boolean duration',                   { planned: [{ startAfter: 45, duration: true }] }],
    ['fractional duration',                { planned: [{ startAfter: 45, duration: 2.5 }] }],
    ['planned not an array',               { planned: { startAfter: 45, duration: 5 } }],
    ['maxBreaks out of range',             { allowance: { maxBreaks: 11 } }],
    ['string maxBreaks',                   { allowance: { maxBreaks: '2' } }],
    ['maxMinutes out of range',            { allowance: { maxMinutes: 181 } }],
    ['empty allowance',                    { allowance: {} }],
    ['non-boolean unlock flag',            { unlockAppsDuringBreak: 'yes' }],
    ['plan not an object',                 'yes'],
  ])('rejects %s', async (_label, breakPlan) => {
    const { token, categoryId } = await user();
    const res = await create(token, categoryId, { breakPlan });
    expect(res.status).toBe(400);
  });

  it('a session without a plan behaves as before', async () => {
    const { token, categoryId } = await user();
    const created = await create(token, categoryId, { breakPlan: null });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({
      breakPlan: null, allowanceRemaining: null, breaks: [], activeBreak: null, breakMinutes: 0, breaksTaken: 0,
    });
    const brk = await startBreak(token, created.body.id, { type: 'ON_DEMAND', duration: 5 });
    expect(brk.status).toBe(400);
    const ended = await endSession(token, created.body.id);
    expect(ended.body.session).toMatchObject({ actualDurationSec: 1800, breakMinutes: 0, breaksTaken: 0 });
  });
});

describe('break endpoints', () => {
  it('start → end cycle records the break and logs both events', async () => {
    const { token, categoryId } = await user();
    const { body: s } = await create(token, categoryId);

    const started = await startBreak(token, s.id, { type: 'PLANNED', plannedIndex: 0 });
    expect(started.status).toBe(200);
    expect(started.body.activeBreak).toMatchObject({ type: 'PLANNED', plannedIndex: 0, duration: 10, endedAtISO: null });
    expect(started.body.breaksTaken).toBe(1);   // includes the open break
    expect(started.body.breaks).toHaveLength(1);

    const ended = await endBreak(token, s.id);
    expect(ended.status).toBe(200);
    expect(ended.body.activeBreak).toBeNull();
    expect(ended.body.breaks[0]).toMatchObject({ endedEarly: true });
    expect(ended.body.breaks[0].endedAtISO).toBeTruthy();

    const logs = await breakLogs(token, s.id);
    expect(logs.map(l => l.event)).toEqual(['BREAK_STARTED', 'BREAK_ENDED']);
    expect(logs[0].metadata).toMatchObject({ breakType: 'PLANNED', breakIndex: 0 });
    expect(logs[1].metadata).toMatchObject({ breakType: 'PLANNED', breakIndex: 0, reason: 'EARLY' });
  });

  it('logs ON_DEMAND breaks with a null index', async () => {
    const { token, categoryId } = await user();
    const { body: s } = await create(token, categoryId);
    await startBreak(token, s.id, { type: 'ON_DEMAND', duration: 5 });
    await endBreak(token, s.id);
    const logs = await breakLogs(token, s.id);
    expect(logs[0].metadata).toMatchObject({ breakType: 'ON_DEMAND', breakIndex: null });
  });

  it('409 when a break is already open, and when there is none to end', async () => {
    const { token, categoryId } = await user();
    const { body: s } = await create(token, categoryId);
    const none = await endBreak(token, s.id);
    expect(none.status).toBe(409);
    expect(none.body.code).toBe('NO_OPEN_BREAK');

    expect((await startBreak(token, s.id, { type: 'ON_DEMAND', duration: 5 })).status).toBe(200);
    const again = await startBreak(token, s.id, { type: 'ON_DEMAND', duration: 5 });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe('BREAK_ALREADY_OPEN');
  });

  it('a planned break can only be taken once, and not before it is due', async () => {
    const { token, categoryId } = await user();
    const early = await create(token, categoryId, { startedAt: minsAgo(5) });
    const notDue = await startBreak(token, early.body.id, { type: 'PLANNED', plannedIndex: 0 });
    expect(notDue.status).toBe(409);
    expect(notDue.body.code).toBe('PLANNED_BREAK_NOT_DUE');

    // 44.5 min of wall-clock time is within the 60 s slack of startAfter 45.
    const slack = await create(token, categoryId, { startedAt: secsAgo(44 * 60 + 30) });
    expect((await startBreak(token, slack.body.id, { type: 'PLANNED', plannedIndex: 0 })).status).toBe(200);

    const { body: s } = await create(token, categoryId);
    await startBreak(token, s.id, { type: 'PLANNED', plannedIndex: 0 });
    await endBreak(token, s.id);
    const twice = await startBreak(token, s.id, { type: 'PLANNED', plannedIndex: 0 });
    expect(twice.status).toBe(409);
    expect(twice.body.code).toBe('PLANNED_BREAK_TAKEN');
  });

  it.each([
    ['unknown type',              { type: 'LUNCH' }],
    ['plannedIndex out of range', { type: 'PLANNED', plannedIndex: 1 }],
    ['negative plannedIndex',     { type: 'PLANNED', plannedIndex: -1 }],
    ['string plannedIndex',       { type: 'PLANNED', plannedIndex: '0' }],
    ['duration 0',                { type: 'ON_DEMAND', duration: 0 }],
    ['duration 61',               { type: 'ON_DEMAND', duration: 61 }],
    ['string duration',           { type: 'ON_DEMAND', duration: '10' }],
    ['boolean duration',          { type: 'ON_DEMAND', duration: true }],
    ['fractional duration',       { type: 'ON_DEMAND', duration: 2.5 }],
    ['missing duration',          { type: 'ON_DEMAND' }],
  ])('400 for %s', async (_label, body) => {
    const { token, categoryId } = await user();
    const { body: s } = await create(token, categoryId);
    const res = await startBreak(token, s.id, body);
    expect(res.status).toBe(400);
  });

  it('400 for a planned break on a plan with no planned breaks', async () => {
    const { token, categoryId } = await user();
    const { body: s } = await create(token, categoryId, { breakPlan: { allowance: { maxBreaks: 1 } } });
    expect((await startBreak(token, s.id, { type: 'PLANNED', plannedIndex: 0 })).status).toBe(400);
  });

  it('404 for a missing session or another user\'s session', async () => {
    const a = await user();
    const b = await user();
    const { body: s } = await create(a.token, a.categoryId);
    expect((await startBreak(b.token, s.id, { type: 'ON_DEMAND', duration: 5 })).status).toBe(404);
    expect((await endBreak(b.token, s.id)).status).toBe(404);
    const missing = '64b000000000000000000000';
    expect((await startBreak(a.token, missing, { type: 'ON_DEMAND', duration: 5 })).status).toBe(404);
  });

  it('409 SESSION_NOT_ACTIVE once the session has ended', async () => {
    const { token, categoryId } = await user();
    const { body: s } = await create(token, categoryId);
    await endSession(token, s.id);
    const start = await startBreak(token, s.id, { type: 'ON_DEMAND', duration: 5 });
    expect(start.status).toBe(409);
    expect(start.body.code).toBe('SESSION_NOT_ACTIVE');
    const end = await endBreak(token, s.id);
    expect(end.status).toBe(409);
    expect(end.body.code).toBe('SESSION_NOT_ACTIVE');
  });

  it('clamps a late break end to the break length', async () => {
    const { token, categoryId } = await user();
    const { body: s } = await create(token, categoryId);
    await startBreak(token, s.id, { type: 'ON_DEMAND', duration: 5 });
    const startedAt = minsAgo(20);
    await backdateBreak(s.id, startedAt);

    const ended = await endBreak(token, s.id);
    expect(ended.status).toBe(200);
    expect(ended.body.breaks[0].endedEarly).toBe(false);
    expect(new Date(ended.body.breaks[0].endedAtISO).getTime()).toBe(startedAt.getTime() + 5 * 60_000);
    // (Back-dating moves BREAK_ENDED before BREAK_STARTED in time order.)
    const logs = await breakLogs(token, s.id);
    expect(logs.find(l => l.event === 'BREAK_ENDED').metadata.reason).toBe('ELAPSED');
  });

  it('clamps a client endedAt into [start, now]', async () => {
    const { token, categoryId } = await user();
    const { body: s } = await create(token, categoryId);
    await startBreak(token, s.id, { type: 'ON_DEMAND', duration: 10 });
    const startedAt = minsAgo(5);
    await backdateBreak(s.id, startedAt);
    const before = await endBreak(token, s.id, { endedAt: minsAgo(30).toISOString() });
    expect(new Date(before.body.breaks[0].endedAtISO).getTime()).toBe(startedAt.getTime());

    await startBreak(token, s.id, { type: 'ON_DEMAND', duration: 10 });
    const future = await endBreak(token, s.id, { endedAt: new Date(Date.now() + 3600_000).toISOString() });
    expect(new Date(future.body.breaks[1].endedAtISO).getTime()).toBeLessThanOrEqual(Date.now());
    expect(future.body.breaks[1].endedEarly).toBe(true);
  });

  it('auto-closes an elapsed break so the next one can start', async () => {
    const { token, categoryId } = await user();
    const { body: s } = await create(token, categoryId);
    await startBreak(token, s.id, { type: 'ON_DEMAND', duration: 5 });
    const startedAt = minsAgo(20);
    await backdateBreak(s.id, startedAt);
    const next = await startBreak(token, s.id, { type: 'PLANNED', plannedIndex: 0 });
    expect(next.status).toBe(200);
    expect(next.body.breaks).toHaveLength(2);
    expect(new Date(next.body.breaks[0].endedAtISO).getTime()).toBe(startedAt.getTime() + 5 * 60_000);
    expect(next.body.breaks[0].endedEarly).toBe(false);
  });

  it('auto-closes an elapsed break when the session list is read', async () => {
    const { token, categoryId } = await user();
    const { body: s } = await create(token, categoryId);
    await startBreak(token, s.id, { type: 'ON_DEMAND', duration: 10 });
    const startedAt = minsAgo(20);
    await backdateBreak(s.id, startedAt);

    const list = await request(app).get('/api/sessions').set(auth(token));
    const rec = list.body.find(r => r.id === s.id);
    expect(rec.activeBreak).toBeNull();
    expect(new Date(rec.breaks[0].endedAtISO).getTime()).toBe(startedAt.getTime() + 10 * 60_000);
    expect(rec.breakMinutes).toBe(10);

    // A second read doesn't close it again.
    await request(app).get('/api/sessions').set(auth(token));
    const logs = await breakLogs(token, s.id);
    const endedLogs = logs.filter(l => l.event === 'BREAK_ENDED');
    expect(endedLogs).toHaveLength(1);
    expect(endedLogs[0].metadata.reason).toBe('ELAPSED');
    expect(new Date(endedLogs[0].timestamp).getTime()).toBe(startedAt.getTime() + 10 * 60_000);

    // The app may still try to end it: no open break left.
    expect((await endBreak(token, s.id)).body.code).toBe('NO_OPEN_BREAK');
  });

  it('reading leaves a break that is still running open', async () => {
    const { token, categoryId } = await user();
    const { body: s } = await create(token, categoryId);
    await startBreak(token, s.id, { type: 'ON_DEMAND', duration: 10 });
    const list = await request(app).get('/api/sessions').set(auth(token));
    expect(list.body.find(r => r.id === s.id).activeBreak).toMatchObject({ endedAtISO: null });
  });

  it('breakMinutes reflects actual break time while the session is active', async () => {
    const { token, categoryId } = await user();
    const { body: s } = await create(token, categoryId);
    await startBreak(token, s.id, { type: 'ON_DEMAND', duration: 10 });
    await backdateBreak(s.id, minsAgo(5));
    const ended = await endBreak(token, s.id);
    expect(ended.body).toMatchObject({ status: 'ACTIVE', breakMinutes: 5, breaksTaken: 1 });
  });

  it('rejects client-logged BREAK_* events on non-Pomodoro sessions', async () => {
    const { token, categoryId } = await user();
    const { body: s } = await create(token, categoryId);
    for (const event of ['BREAK_STARTED', 'BREAK_ENDED']) {
      const res = await request(app).post(`/api/sessions/${s.id}/log`).set(auth(token)).send({ event });
      expect(res.status).toBe(400);
    }
  });

  it('still accepts client-logged BREAK_* events on Pomodoro sessions', async () => {
    const { token, categoryId } = await user();
    const { body: s } = await create(token, categoryId, { timerMode: 'POMODORO', breakPlan: null });
    const res = await request(app).post(`/api/sessions/${s.id}/log`).set(auth(token)).send({ event: 'BREAK_STARTED' });
    expect(res.status).toBe(201);
  });
});

describe('on-demand allowance', () => {
  const allowancePlan = (allowance) => ({ planned: [{ startAfter: 45, duration: 10 }], allowance });

  it('enforces the count limit', async () => {
    const { token, categoryId } = await user();
    const { body: s } = await create(token, categoryId, { breakPlan: { allowance: { maxBreaks: 1 } } });
    await startBreak(token, s.id, { type: 'ON_DEMAND', duration: 5 });
    const ended = await endBreak(token, s.id);
    expect(ended.body.allowanceRemaining).toEqual({ breaks: 0, minutes: null });
    const over = await startBreak(token, s.id, { type: 'ON_DEMAND', duration: 5 });
    expect(over.status).toBe(403);
    expect(over.body.code).toBe('ALLOWANCE_EXCEEDED');
  });

  it('an open break reserves its full length', async () => {
    const { token, categoryId } = await user();
    const { body: s } = await create(token, categoryId, { breakPlan: allowancePlan({ maxBreaks: 2, maxMinutes: 20 }) });
    const started = await startBreak(token, s.id, { type: 'ON_DEMAND', duration: 10 });
    expect(started.body.allowanceRemaining).toEqual({ breaks: 1, minutes: 10 });
  });

  it('ended at 3:20 uses 4 minutes (16 of 20 left)', async () => {
    const { token, categoryId } = await user();
    const { body: s } = await create(token, categoryId, { breakPlan: allowancePlan({ maxBreaks: 2, maxMinutes: 20 }) });
    await startBreak(token, s.id, { type: 'ON_DEMAND', duration: 10 });
    await backdateBreak(s.id, secsAgo(200));
    const ended = await endBreak(token, s.id);
    expect(ended.body.breaks[0].endedEarly).toBe(true);
    expect(ended.body.allowanceRemaining).toEqual({ breaks: 1, minutes: 16 });
  });

  it('ended after 30 s uses 1 minute', async () => {
    const { token, categoryId } = await user();
    const { body: s } = await create(token, categoryId, { breakPlan: allowancePlan({ maxMinutes: 20 }) });
    await startBreak(token, s.id, { type: 'ON_DEMAND', duration: 10 });
    await backdateBreak(s.id, secsAgo(30));
    const ended = await endBreak(token, s.id);
    expect(ended.body.allowanceRemaining).toEqual({ breaks: null, minutes: 19 });
  });

  it('a break that ran out uses its full length', async () => {
    const { token, categoryId } = await user();
    const { body: s } = await create(token, categoryId, { breakPlan: allowancePlan({ maxMinutes: 20 }) });
    await startBreak(token, s.id, { type: 'ON_DEMAND', duration: 10 });
    await backdateBreak(s.id, minsAgo(20));
    const ended = await endBreak(token, s.id);          // clamped to the deadline
    expect(ended.body.allowanceRemaining.minutes).toBe(10);
  });

  it('an auto-closed break uses its full length', async () => {
    const { token, categoryId } = await user();
    const { body: s } = await create(token, categoryId, { breakPlan: allowancePlan({ maxMinutes: 20 }) });
    await startBreak(token, s.id, { type: 'ON_DEMAND', duration: 10 });
    await backdateBreak(s.id, minsAgo(20));
    const list = await request(app).get('/api/sessions').set(auth(token));
    expect(list.body.find(r => r.id === s.id).allowanceRemaining.minutes).toBe(10);
    // ...and through the next start, which needs exactly the 10 left.
    expect((await startBreak(token, s.id, { type: 'ON_DEMAND', duration: 11 })).status).toBe(403);
    expect((await startBreak(token, s.id, { type: 'ON_DEMAND', duration: 10 })).status).toBe(200);
  });

  it('refunded minutes can be used again (11 left allows 11, refuses 12)', async () => {
    const { token, categoryId } = await user();
    const { body: s } = await create(token, categoryId, { breakPlan: allowancePlan({ maxMinutes: 15 }) });
    await startBreak(token, s.id, { type: 'ON_DEMAND', duration: 10 });
    await backdateBreak(s.id, secsAgo(200));
    const ended = await endBreak(token, s.id);
    expect(ended.body.allowanceRemaining.minutes).toBe(11);

    const over = await startBreak(token, s.id, { type: 'ON_DEMAND', duration: 12 });
    expect(over.status).toBe(403);
    expect(over.body.code).toBe('ALLOWANCE_EXCEEDED');
    const ok = await startBreak(token, s.id, { type: 'ON_DEMAND', duration: 11 });
    expect(ok.status).toBe(200);
    expect(ok.body.allowanceRemaining.minutes).toBe(0);
  });

  it('a break ended early still counts toward maxBreaks', async () => {
    const { token, categoryId } = await user();
    const { body: s } = await create(token, categoryId, { breakPlan: allowancePlan({ maxBreaks: 2, maxMinutes: 20 }) });
    await startBreak(token, s.id, { type: 'ON_DEMAND', duration: 10 });
    await backdateBreak(s.id, secsAgo(30));
    const ended = await endBreak(token, s.id);
    expect(ended.body.allowanceRemaining.breaks).toBe(1);
  });

  it('planned breaks never use the allowance', async () => {
    const { token, categoryId } = await user();
    const { body: s } = await create(token, categoryId);
    await startBreak(token, s.id, { type: 'PLANNED', plannedIndex: 0 });
    const ended = await endBreak(token, s.id);
    expect(ended.body.allowanceRemaining).toEqual({ breaks: 2, minutes: 20 });
  });

  it('no allowance means on-demand breaks are off', async () => {
    const { token, categoryId } = await user();
    const { body: s } = await create(token, categoryId, { breakPlan: { planned: [{ startAfter: 30, duration: 5 }] } });
    expect(s.allowanceRemaining).toEqual({ breaks: 0, minutes: 0 });
    const res = await startBreak(token, s.id, { type: 'ON_DEMAND', duration: 5 });
    expect(res.status).toBe(403);
    expect(res.body.code).toBe('ALLOWANCE_EXCEEDED');
  });
});

describe('concurrency', () => {
  it('two racing starts open only one break', async () => {
    const { token, categoryId } = await user();
    const { body: s } = await create(token, categoryId);
    const results = await Promise.all([
      startBreak(token, s.id, { type: 'ON_DEMAND', duration: 5 }),
      startBreak(token, s.id, { type: 'ON_DEMAND', duration: 5 }),
    ]);
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    expect(results.find(r => r.status === 409).body.code).toBe('BREAK_ALREADY_OPEN');
    const doc = await Session.findById(s.id).lean();
    expect(doc.breaks).toHaveLength(1);
  });

  it('a break end racing the session end closes the break once', async () => {
    const { token, categoryId } = await user();
    const { body: s } = await create(token, categoryId);
    await startBreak(token, s.id, { type: 'ON_DEMAND', duration: 10 });
    await Promise.all([endBreak(token, s.id), endSession(token, s.id)]);

    const ended = (await breakLogs(token, s.id)).filter(l => l.event === 'BREAK_ENDED');
    expect(ended).toHaveLength(1);
    const doc = await Session.findById(s.id).lean();
    expect(doc.breaks[0].endedAt).toBeTruthy();
  });
});

describe('breaks at session end', () => {
  it('auto-closes an open break and keeps break time out of focus time', async () => {
    const { token, categoryId } = await user();
    const { body: s } = await create(token, categoryId);    // started 60 min ago
    await startBreak(token, s.id, { type: 'ON_DEMAND', duration: 10 });
    await backdateBreak(s.id, minsAgo(30));

    const ended = await endSession(token, s.id, { status: 'COMPLETED', actualDurationSec: 3600 });   // claims the whole hour
    expect(ended.status).toBe(200);
    // wall ≈ 3600s − 600s break, + 60s skew tolerance
    expect(ended.body.session.actualDurationSec).toBeLessThanOrEqual(3000 + 60 + 2);
    expect(ended.body.session.actualDurationSec).toBeGreaterThanOrEqual(3000 + 60 - 2);
    expect(ended.body.session).toMatchObject({ breakMinutes: 10, breaksTaken: 1, activeBreak: null });

    const doc = await Session.findById(s.id).lean();
    expect(doc.breakDurationSec).toBe(600);
    expect(doc.timerState.breaks).toBe(1);

    const logs = await breakLogs(token, s.id);
    expect(logs.find(l => l.event === 'BREAK_ENDED').metadata.reason).toBe('ELAPSED');
  });

  it('closes a still-running break with reason SESSION_ENDED', async () => {
    const { token, categoryId } = await user();
    const { body: s } = await create(token, categoryId);
    await startBreak(token, s.id, { type: 'ON_DEMAND', duration: 10 });
    await backdateBreak(s.id, minsAgo(2));
    const ended = await endSession(token, s.id);
    expect(ended.status).toBe(200);
    expect(ended.body.session.breaks[0]).toMatchObject({ endedEarly: true });
    const logs = await breakLogs(token, s.id);
    expect(logs.find(l => l.event === 'BREAK_ENDED').metadata).toMatchObject({
      reason: 'SESSION_ENDED', breakType: 'ON_DEMAND', breakIndex: null,
    });
  });

  it('a completed session with breaks counts for the streak and keeps its score', async () => {
    const { token, categoryId } = await user();
    const { body: s } = await create(token, categoryId);
    await startBreak(token, s.id, { type: 'PLANNED', plannedIndex: 0 });
    await backdateBreak(s.id, minsAgo(15));
    await endBreak(token, s.id);
    const ended = await endSession(token, s.id, { status: 'COMPLETED', actualDurationSec: 2700 });
    expect(ended.body.streak).toBeGreaterThanOrEqual(1);
    expect(ended.body.session.completed).toBe(true);
    expect(ended.body.session.focusScore).toBeGreaterThan(0);
  });

  it('does not count distractions during a break toward score or top blocked app', async () => {
    const { token, categoryId } = await user();
    const { body: s } = await create(token, categoryId);
    const log = (event, packageName, ts) => request(app).post(`/api/sessions/${s.id}/log`).set(auth(token))
      .send({ event, metadata: { packageName }, timestamp: ts.toISOString() });

    await startBreak(token, s.id, { type: 'ON_DEMAND', duration: 10 });
    await backdateBreak(s.id, minsAgo(5));

    await log('APP_BLOCKED', 'com.focus.app', minsAgo(30));   // during focus
    await log('APP_BLOCKED', 'com.break.app', minsAgo(3));    // during the break
    await log('APP_BLOCKED', 'com.break.app', minsAgo(2));    // during the break
    await log('DISTRACTION', 'com.break.app', minsAgo(1));    // during the break

    const ended = await endSession(token, s.id, { status: 'COMPLETED', actualDurationSec: 3000 });
    expect(ended.body.distractionCount).toBe(1);

    const stats = await request(app)
      .get(`/api/analytics/statistics?from=${s.dateStr}&to=${s.dateStr}`).set(auth(token));
    expect(stats.body[0].topBlockedApp).toBe('com.focus.app');
  });
});
