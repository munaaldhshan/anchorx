// Routines API (routes/routines.js) + the session link (routes/sessions.js).
import { describe, it, expect } from 'vitest';
import request from 'supertest';
import { createApp } from '../app.js';
import Routine, { MAX_ACTIVE_ROUTINES } from '../models/Routine.js';
import RoutineSkip from '../models/RoutineSkip.js';
import { shiftDateStr, weekdayOfDateStr } from '../utils/datetime.js';

const app = createApp();

// New users are on UTC, so the server's "today" is the UTC date.
const today = new Date().toISOString().slice(0, 10);
const day = (n) => shiftDateStr(today, n);
const auth = (token) => ({ Authorization: `Bearer ${token}` });

let seq = 0;
async function makeUser() {
  const reg = await request(app).post('/api/auth/register')
    .send({ name: 'Routine User', email: `routine-${seq++}@example.test`, password: 'sup3rsecret' });
  const token = reg.body.accessToken;
  const cats = await request(app).get('/api/user/categories').set(auth(token));
  return { token, userId: reg.body.user.id, categoryId: cats.body[0].id, categories: cats.body };
}

const body = (u, over = {}) => ({
  name: 'Networks revision',
  categoryId: u.categoryId,
  durationMinutes: 50,
  schedule: { timeMinute: 1200, repeat: { kind: 'DAILY' } },
  ...over,
});

/**
 * Create through the API, then make today count regardless of the wall clock
 * (a routine created after today's slot would otherwise start tomorrow).
 */
async function makeRoutine(u, over = {}, { fromToday = true } = {}) {
  const res = await request(app).post('/api/routines').set(auth(u.token)).send(body(u, over));
  expect(res.status).toBe(201);
  if (fromToday) await Routine.updateOne({ _id: res.body.routine.id }, { $set: { scheduleFrom: today } });
  return res.body.routine;
}

/** A routine that has existed for `days` days (seeded directly, no API). */
async function seedPastRoutine(u, days, schedule = {}) {
  const r = await Routine.create({
    userId: u.userId, name: 'Gym', categoryId: u.categoryId, durationMinutes: 45,
    schedule: { timeMinute: 420, repeat: { kind: 'DAILY' }, startDate: day(-days), ...schedule },
    scheduleFrom: day(-days),
  });
  return r._id.toString();
}

function startSession(u, over = {}) {
  return request(app).post('/api/sessions').set(auth(u.token)).send({
    categoryId: u.categoryId,
    timerMode: 'COUNTDOWN',
    plannedDurationSec: 25 * 60,
    dateStr: today,
    startedAt: new Date(Date.now() - 3 * 3600_000).toISOString(),
    ...over,
  });
}

const endSession = (u, id, status) => request(app).patch(`/api/sessions/${id}/end`).set(auth(u.token))
  .send({ status, actualDurationSec: 25 * 60 });

async function occurrences(u, from = today, to = today) {
  const res = await request(app).get(`/api/routines/occurrences?from=${from}&to=${to}`).set(auth(u.token));
  expect(res.status).toBe(200);
  return res.body;
}

const statusOn = async (u, routineId, d = today) =>
  (await occurrences(u, d, d)).occurrences.find(o => o.routineId === routineId)?.status ?? null;

describe('routine CRUD', () => {
  it('creates, lists, updates and archives a routine', async () => {
    const u = await makeUser();
    const res = await request(app).post('/api/routines').set(auth(u.token)).send(body(u, { remindBeforeMin: 10 }));
    expect(res.status).toBe(201);
    const r = res.body.routine;
    expect(r).toMatchObject({
      name: 'Networks revision', timerMode: 'COUNTDOWN', durationMinutes: 50, pomodoro: null,
      blockApps: true, remindBeforeMin: 10, archived: false,
      schedule: { timeMinute: 1200, repeat: { kind: 'DAILY', days: null, intervalDays: null }, startDate: today, endDate: null, paused: false },
    });
    expect([today, day(1)]).toContain(r.nextDate);

    const list = await request(app).get('/api/routines').set(auth(u.token));
    expect(list.body.routines.map(x => x.id)).toEqual([r.id]);

    const patched = await request(app).patch(`/api/routines/${r.id}`).set(auth(u.token))
      .send({ name: 'Gym', timerMode: 'POMODORO', pomodoro: { work: 25, break: 5, rounds: 4 } });
    expect(patched.status).toBe(200);
    expect(patched.body.routine).toMatchObject({ name: 'Gym', timerMode: 'POMODORO', durationMinutes: 100 });

    const del = await request(app).delete(`/api/routines/${r.id}`).set(auth(u.token));
    expect(del.body).toEqual({ archived: true });
    expect((await request(app).get('/api/routines').set(auth(u.token))).body.routines).toEqual([]);
    expect((await request(app).delete(`/api/routines/${r.id}`).set(auth(u.token))).status).toBe(404);
  });

  it('stores custom days sorted and unique', async () => {
    const u = await makeUser();
    const r = await makeRoutine(u, { schedule: { timeMinute: 600, repeat: { kind: 'DAYS', days: [3, 1, 3, 5] } } });
    expect(r.schedule.repeat).toEqual({ kind: 'DAYS', days: [1, 3, 5], intervalDays: null });
  });

  it('rejects invalid bodies (400)', async () => {
    const u = await makeUser();
    const bad = [
      body(u, { schedule: undefined }),
      body(u, { categoryId: 'cat_nope' }),
      body(u, { name: '   ' }),
      body(u, { extra: 1 }),
      body(u, { remindBeforeMin: 7 }),
      body(u, { durationMinutes: 0 }),
      body(u, { timerMode: 'POMODORO', pomodoro: { work: 60, break: 5, rounds: 9 } }),   // 540 > 480
      body(u, { schedule: { timeMinute: 1440, repeat: { kind: 'DAILY' } } }),
      body(u, { schedule: { timeMinute: 600, repeat: { kind: 'DAYS', days: [] } } }),
      body(u, { schedule: { timeMinute: 600, repeat: { kind: 'INTERVAL', intervalDays: 1 } } }),
      body(u, { schedule: { timeMinute: 600, repeat: { kind: 'DAILY' }, startDate: day(-1) } }),
      body(u, { schedule: { timeMinute: 600, repeat: { kind: 'DAILY' }, startDate: day(3), endDate: day(2) } }),
      // Only tomorrow's weekday, ending today: never occurs.
      body(u, { schedule: { timeMinute: 600, repeat: { kind: 'DAYS', days: [(weekdayOfDateStr(today) + 1) % 7] }, endDate: today } }),
    ];
    for (const b of bad) {
      const res = await request(app).post('/api/routines').set(auth(u.token)).send(b);
      expect(res.status, JSON.stringify(b)).toBe(400);
    }
  });

  it(`allows at most ${MAX_ACTIVE_ROUTINES} active routines (409)`, async () => {
    const u = await makeUser();
    await Routine.insertMany(Array.from({ length: MAX_ACTIVE_ROUTINES }, (_, i) => ({
      userId: u.userId, name: `R${i}`, categoryId: u.categoryId, durationMinutes: 30,
      schedule: { timeMinute: 600, repeat: { kind: 'DAILY' }, startDate: today }, scheduleFrom: today,
    })));
    const res = await request(app).post('/api/routines').set(auth(u.token)).send(body(u));
    expect(res.status).toBe(409);
  });

  it("can't see or change another user's routine (404)", async () => {
    const a = await makeUser();
    const b = await makeUser();
    const r = await makeRoutine(a);
    expect((await request(app).patch(`/api/routines/${r.id}`).set(auth(b.token)).send({ name: 'x' })).status).toBe(404);
    expect((await request(app).delete(`/api/routines/${r.id}`).set(auth(b.token))).status).toBe(404);
    expect((await request(app).post(`/api/routines/${r.id}/occurrences/${today}/skip`).set(auth(b.token))).status).toBe(404);
    expect((await occurrences(b)).occurrences).toEqual([]);
    expect((await request(app).patch('/api/routines/not-an-id').set(auth(a.token)).send({ name: 'x' })).status).toBe(400);
  });
});

describe('session link and derived statuses', () => {
  it('UPCOMING → IN_PROGRESS → (abandon) UPCOMING → DONE → (delete session) UPCOMING', async () => {
    const u = await makeUser();
    const r = await makeRoutine(u);
    expect(await statusOn(u, r.id)).toBe('UPCOMING');

    const s1 = await startSession(u, { routineId: r.id });
    expect(s1.status).toBe(201);
    expect(s1.body).toMatchObject({ routineId: r.id, blockApps: true });
    const live = (await occurrences(u)).occurrences[0];
    expect(live).toMatchObject({ routineId: r.id, status: 'IN_PROGRESS', sessionId: s1.body.id, timeMinute: 1200 });

    // Can't skip a routine that's running.
    expect((await request(app).post(`/api/routines/${r.id}/occurrences/${today}/skip`).set(auth(u.token))).status).toBe(409);

    await endSession(u, s1.body.id, 'ABANDONED');
    expect(await statusOn(u, r.id)).toBe('UPCOMING');

    const s2 = await startSession(u, { routineId: r.id, blockApps: false });
    expect(s2.body.blockApps).toBe(false);
    const ended = await endSession(u, s2.body.id, 'COMPLETED');
    expect(ended.status).toBe(200);
    expect(ended.body.streak).toBe(1);   // a routine session counts toward the streak
    expect(await statusOn(u, r.id)).toBe('DONE');

    await request(app).delete(`/api/sessions/${s2.body.id}`).set(auth(u.token));
    expect(await statusOn(u, r.id)).toBe('UPCOMING');
  });

  it('never fails a session over a bad routineId: it just stays unlinked', async () => {
    const u = await makeUser();
    const other = await makeUser();
    const foreign = await makeRoutine(other);
    const notToday = await makeRoutine(u, {
      schedule: { timeMinute: 600, repeat: { kind: 'DAYS', days: [(weekdayOfDateStr(today) + 1) % 7] } },
    });
    const archived = await makeRoutine(u);
    await request(app).delete(`/api/routines/${archived.id}`).set(auth(u.token));

    for (const routineId of ['abc', 42, foreign.id, notToday.id, archived.id]) {
      const res = await startSession(u, { routineId });
      expect(res.status, String(routineId)).toBe(201);
      expect(res.body.routineId).toBeNull();
    }
  });

  it('a routine created after its slot today starts tomorrow', async () => {
    const u = await makeUser();
    // 00:00 has always passed (or is "now"), so the first day is tomorrow.
    const r = await makeRoutine(u, { schedule: { timeMinute: 0, repeat: { kind: 'DAILY' } } }, { fromToday: false });
    expect(r.scheduleFrom).toBe(day(1));
    expect(r.nextDate).toBe(day(1));
    expect(await statusOn(u, r.id)).toBeNull();
    expect((await startSession(u, { routineId: r.id })).body.routineId).toBeNull();
  });
});

describe('skip', () => {
  it('skips and un-skips a day; repeat skips are harmless', async () => {
    const u = await makeUser();
    const r = await makeRoutine(u);
    const url = `/api/routines/${r.id}/occurrences/${today}/skip`;

    const s1 = await request(app).post(url).set(auth(u.token));
    expect(s1.status).toBe(200);
    expect(s1.body.occurrence).toMatchObject({ routineId: r.id, dateStr: today, status: 'SKIPPED' });
    expect((await request(app).post(url).set(auth(u.token))).status).toBe(200);
    expect(await RoutineSkip.countDocuments({ routineId: r.id })).toBe(1);

    const un = await request(app).delete(url).set(auth(u.token));
    expect(un.body.occurrence.status).toBe('UPCOMING');
  });

  it('can skip a future day but not a past or unscheduled one', async () => {
    const u = await makeUser();
    const r = await makeRoutine(u, { schedule: { timeMinute: 600, repeat: { kind: 'INTERVAL', intervalDays: 2 } } });
    const skip = (d) => request(app).post(`/api/routines/${r.id}/occurrences/${d}/skip`).set(auth(u.token));
    expect((await skip(day(2))).body.occurrence.status).toBe('SKIPPED');
    expect((await skip(day(1))).status).toBe(400);    // not scheduled
    expect((await skip(day(-1))).status).toBe(400);   // past
    expect((await skip('2026-02-30')).status).toBe(400);
  });

  it('a completed session wins over a skip', async () => {
    const u = await makeUser();
    const r = await makeRoutine(u);
    await request(app).post(`/api/routines/${r.id}/occurrences/${today}/skip`).set(auth(u.token));
    const s = await startSession(u, { routineId: r.id });
    expect(s.body.routineId).toBe(r.id);
    await endSession(u, s.body.id, 'COMPLETED');
    expect(await statusOn(u, r.id)).toBe('DONE');
    expect((await request(app).post(`/api/routines/${r.id}/occurrences/${today}/skip`).set(auth(u.token))).status).toBe(409);
  });
});

describe('history, edits and stats', () => {
  it('past days are MISSED, edits never rewrite them, and stats count kept vs missed', async () => {
    const u = await makeUser();
    const id = await seedPastRoutine(u, 3);   // daily since 3 days ago

    const past = await occurrences(u, day(-3), day(-1));
    expect(past.occurrences.map(o => o.status)).toEqual(['MISSED', 'MISSED', 'MISSED']);
    expect(past.routines.map(r => r.id)).toEqual([id]);

    // Yesterday: a completed routine session turns the miss into DONE.
    const s = await startSession(u, {
      routineId: id, dateStr: day(-1), startedAt: new Date(Date.now() - 24 * 3600_000).toISOString(),
    });
    expect(s.body.routineId).toBe(id);
    await endSession(u, s.body.id, 'COMPLETED');

    // Change to a weekday that none of the past three days fall on.
    const unused = [0, 1, 2, 3, 4, 5, 6].find(w => ![-3, -2, -1, 0].map(n => weekdayOfDateStr(day(n))).includes(w));
    const patch = await request(app).patch(`/api/routines/${id}`).set(auth(u.token))
      .send({ schedule: { repeat: { kind: 'DAYS', days: [unused] }, timeMinute: 1439 } });
    expect(patch.status).toBe(200);

    const after = await occurrences(u, day(-3), day(-1));
    expect(after.occurrences.map(o => [o.dateStr, o.status, o.timeMinute])).toEqual([
      [day(-3), 'MISSED', 420], [day(-2), 'MISSED', 420], [day(-1), 'DONE', 420],
    ]);

    const stats = await request(app).get('/api/routines/stats?period=week').set(auth(u.token));
    expect(stats.body).toMatchObject({ period: 'week', kept: 1, missed: 2, skipped: 0, total: 3, adherenceRate: 0.33 });
  });

  it('pausing removes today without a penalty; archived routines keep their past', async () => {
    const u = await makeUser();
    const id = await seedPastRoutine(u, 2);

    const paused = await request(app).patch(`/api/routines/${id}`).set(auth(u.token)).send({ paused: true });
    expect(paused.body.routine.schedule.paused).toBe(true);
    expect(paused.body.routine.nextDate).toBeNull();
    expect(await statusOn(u, id)).toBeNull();
    expect(await statusOn(u, id, day(-1))).toBe('MISSED');

    await request(app).delete(`/api/routines/${id}`).set(auth(u.token));
    const past = await occurrences(u, day(-2), today);
    expect(past.occurrences.map(o => o.status)).toEqual(['MISSED', 'MISSED']);
    expect(past.routines[0].archived).toBe(true);
  });

  it('validates the occurrences range', async () => {
    const u = await makeUser();
    const get = (q) => request(app).get(`/api/routines/occurrences${q}`).set(auth(u.token));
    expect((await get('')).status).toBe(400);
    expect((await get(`?from=${today}&to=${day(-1)}`)).status).toBe(400);
    expect((await get(`?from=${today}&to=${day(92)}`)).status).toBe(400);
    expect((await get(`?from=${today}&to=${day(91)}`)).status).toBe(200);
    expect((await request(app).get('/api/routines/stats?period=year').set(auth(u.token))).status).toBe(400);
  });
});

describe('category deletion', () => {
  it('archives the routines of a deleted category', async () => {
    const u = await makeUser();
    const r = await makeRoutine(u);
    const keep = await makeRoutine(u, { categoryId: u.categories[1].id });
    const del = await request(app).delete(`/api/user/categories/${u.categoryId}`).set(auth(u.token));
    expect(del.status).toBe(200);
    const list = await request(app).get('/api/routines').set(auth(u.token));
    expect(list.body.routines.map(x => x.id)).toEqual([keep.id]);
    expect((await Routine.findById(r.id)).archivedOn).toBe(today);
  });
});
