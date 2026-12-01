# Routines (backend)

A routine is a focus session that repeats on a schedule, for example "Networks revision, every day at 20:00" or "Gym, Sun/Tue/Thu at 07:00". The app reminds the user at that time and has the session ready to start. Each day the routine is scheduled ends up **Done**, **Skipped** or **Missed**, and that feeds an adherence stat ("You kept 18 of 21 routines this month").

This page covers the backend: `backend/models/Routine.js`, `backend/models/RoutineSkip.js`, `backend/services/routines/` and `backend/routes/routines.js`, plus the session link in `backend/routes/sessions.js`. The API contract below is what the app builds against.

## Who does what

| Concern | Done by |
|---|---|
| Store routines, their schedule history, and skips | **Backend** |
| Decide each day's status (Upcoming / In progress / Done / Skipped / Missed) | **Backend**: derived on read; nothing is stored except skips |
| Adherence stats | **Backend** (`GET /api/routines/stats`) |
| Reminders at the scheduled time (Start / Snooze 10 min / Skip today) | **App**: local notifications scheduled from `GET /api/routines/occurrences`. There is no server cron for routines. |
| Snooze | **App only** (re-schedules a local notification) |
| Streak | Unchanged: a completed routine session is a normal completed session |

## Decisions

- **No Study/Other session type.** Sessions use the user's categories, and routines do the same.
- **Blocked apps:** `blockApps` is a boolean. When true, the app applies the device's single Screen Time selection, as for any session. Per-routine app lists are out of scope.
- **Done** only counts a COMPLETED session that was **started from the routine** (`Session.routineId`). A manual session in the same category does not count.
- **"Weekdays"** is an app-side preset that selects Sun–Thu. The server only knows `DAILY`, `DAYS` and `INTERVAL`.
- **Milestones** ("Kept 20 routines") are deferred.

## Data

**`Routine`**
- `name` (1–60 characters) and `categoryId` (one of `User.categories`).
- `timerMode`: `COUNTDOWN | POMODORO`.
  - `durationMinutes`: 1–480. For POMODORO it is computed as `work × rounds`.
  - `pomodoro`: `{ work 1–60, break 1–60, rounds 1–20 }`, or null. `work × rounds` must be ≤ 480.
- `blockApps` (default true).
- `remindBeforeMin`: one of `0 | 5 | 10 | 15`.
- `schedule`: the current version.
  - `timeMinute`: 0–1439, in the user's local time.
  - `repeat`: `{ kind, days, intervalDays }`.
    - `DAILY`.
    - `DAYS`: `days` is 1–7 weekdays, where 0 = Sunday, stored sorted and unique.
    - `INTERVAL`: every `intervalDays` (2–30) days, counted from `startDate`.
  - `startDate` and `endDate`: local `YYYY-MM-DD`. `endDate` is inclusive, or null for never.
  - `paused`.
- `scheduleFrom`: the first day the current `schedule` applies.
- `scheduleHistory`: earlier versions, each with the `from` / `to` days it covered.
- `archivedOn` / `archivedAt`: set when the user deletes the routine or its category is deleted. Archived routines are kept, so their past days still count.
- Limit: 20 routines that aren't archived (`MAX_ACTIVE_ROUTINES`).

**`RoutineSkip`**: `{ userId, routineId, dateStr }`, unique per routine and day. This is the only status that is stored.

**`Session.routineId`**: the routine a session was started from, or null. **`Session.blockApps`**: whether the app applied the shield (default true).

**`User.settings.notify.routineReminders`** (default true): syncs the reminder toggle across devices. The server sends nothing for routines.

## Status rules

Statuses are worked out on every read from three sources: the routine's schedule timeline, the user's sessions, and `RoutineSkip`. There is no cron, and a GET never writes anything. For one routine on one local day, the first match wins:

| Status | When |
|---|---|
| `DONE` | A COMPLETED session with this `routineId` has `dateStr` = that day |
| `IN_PROGRESS` | An ACTIVE session with this `routineId` is on that day |
| `SKIPPED` | A `RoutineSkip` exists for that day |
| `MISSED` | The routine was scheduled that day, and the day is before today |
| `UPCOMING` | The routine is scheduled that day, and the day is today or later |

Consequences:
- **Abandoning** a routine session puts the day back to `UPCOMING`, and it becomes `MISSED` once the day ends.
- **Deleting** a session reverts its day automatically.
- A completed session beats a skip.
- Today is never `MISSED`, even after its time has passed. It turns `MISSED` once the local day ends. The app can label a late `UPCOMING` as "Now" or "Late".

**"Scheduled on a day"** means the schedule version that applied that day matches it:
- The day is between `startDate` and `endDate`.
- The version isn't paused.
- The repeat rule matches.
- The day is before `archivedOn`.

All days are the user's local days (`User.settings.timezone`), using `utils/datetime.js`.

### Edits never rewrite the past

Changing the schedule (time, repeat, dates) or pausing/resuming doesn't overwrite the old version. The old one moves into `scheduleHistory`, and the new one applies from an **effective day**:
- **Pausing** applies from today, so today is not missed.
- **Any other change** applies from today if the new time is still ahead today, otherwise from tomorrow. So once today's slot has passed, the change can't create or erase a status for today.
- **Creating** a routine uses the same rule. A routine created at 21:00 for 20:00 starts tomorrow (`scheduleFrom` = tomorrow).

Name, category, timer, `blockApps` and reminder changes don't touch the timeline; they are just updated.

Pure functions in `services/routines/schedule.js` hold all of this (`snapshotOn`, `isExpectedOn`, `effectiveFrom`, `applyScheduleChange`, `statusOf`), tested in `test/routineSchedule.test.js`.

## Linking a session

`POST /api/sessions` accepts an optional `routineId` (and `blockApps`). The link is **soft**: if the id is malformed, belongs to another user, is archived, or the routine isn't scheduled on the session's day, the session is still created (201) with `routineId: null`.
- This is deliberate. If that POST fails, the app keeps the session running locally with no server record, so a 400 here would lose the user's session and its stats.
- The app can check `routineId` in the response to see whether the link worked.
- If `planBlockId` is also sent, the plan block wins and `routineId` is ignored.

A session counts on the local day it **started** (the existing `dateStr` rule), so DONE lands on that day even if the session ends after midnight.

## API contract

All routes require `Authorization: Bearer <token>`. Errors are `{ "message": "..." }`. A request for another user's routine is a 404, the same as one that doesn't exist. Unknown body fields are a 400.

### Routine record

```json
{
  "id": "665f…",
  "name": "Networks revision",
  "categoryId": "cat_1717…",
  "timerMode": "POMODORO",
  "durationMinutes": 100,
  "pomodoro": { "work": 25, "break": 5, "rounds": 4 },
  "blockApps": true,
  "remindBeforeMin": 10,
  "schedule": {
    "timeMinute": 1200,
    "repeat": { "kind": "DAYS", "days": [0, 1, 2, 3, 4], "intervalDays": null },
    "startDate": "2026-12-01",
    "endDate": "2027-01-15",
    "paused": false
  },
  "scheduleFrom": "2026-12-02",
  "archived": false,
  "archivedOn": null,
  "nextDate": "2026-12-02",
  "createdAt": "2026-12-01T19:05:00.000Z",
  "updatedAt": "2026-12-01T19:05:00.000Z"
}
```

- `nextDate` is the first scheduled day on or after today. It doesn't look at status: it can be today even if today is already done. It is null when paused, archived or ended.
- `repeat.days` is only set for `DAYS`, and `repeat.intervalDays` only for `INTERVAL`.

### `GET /api/routines` → `{ routines: [Routine] }`
Routines that aren't archived, oldest first.

### `POST /api/routines` → 201 `{ routine }`
```json
{
  "name": "Gym",
  "categoryId": "cat_1717…",
  "timerMode": "COUNTDOWN",
  "durationMinutes": 45,
  "blockApps": false,
  "remindBeforeMin": 5,
  "schedule": {
    "timeMinute": 420,
    "repeat": { "kind": "INTERVAL", "intervalDays": 3 },
    "startDate": "2026-12-03",
    "endDate": null
  }
}
```

Defaults: `timerMode` COUNTDOWN, `blockApps` true, `remindBeforeMin` 0, `startDate` today, `endDate` null.

Required:
- `name`, `categoryId`, `schedule.timeMinute` and `schedule.repeat`.
- `durationMinutes` for COUNTDOWN, or `pomodoro` for POMODORO.

Errors:
- **400:**
  - Any field out of bounds.
  - `startDate` in the past or more than a year ahead.
  - `endDate` in the past or before `startDate`.
  - A schedule that **never occurs**, e.g. Fridays only, ending on a Thursday.
- **409:** 20 routines already exist.

### `PATCH /api/routines/:id` → `{ routine }`
Accepts any subset of the create fields, plus `paused` (boolean). `schedule` can be partial (for example only `{ "timeMinute": 450 }`); missing keys keep their current values.
- Schedule and pause changes follow the effective-day rule above.
- A new `startDate` / `endDate` must be today or later.
- Switching to POMODORO requires `pomodoro`. Switching to COUNTDOWN clears it.
- Errors: 400 for an empty body or invalid fields; 404 if the routine is not found or archived.

### `DELETE /api/routines/:id` → `{ archived: true }`
Archives the routine: nothing is scheduled from today, and past days still count in stats. Returns 404 if it is already archived.

### `GET /api/routines/occurrences?from=YYYY-MM-DD&to=YYYY-MM-DD`
At most 92 days. One feed for the Dashboard Today card, the reminder schedule on the device, and calendars.

```json
{
  "today": "2026-12-01",
  "timezone": "Africa/Cairo",
  "routines": [ { "id": "665f…", "name": "Networks revision" } ],
  "occurrences": [
    { "routineId": "665f…", "dateStr": "2026-12-01", "timeMinute": 1200, "status": "UPCOMING", "sessionId": null },
    { "routineId": "665f…", "dateStr": "2026-11-30", "timeMinute": 1200, "status": "DONE", "sessionId": "6660…" }
  ]
}
```

(Each entry in `routines` is a full routine record, shortened here.)

- `occurrences` is sorted by date, then time.
- `timeMinute` is the time that applied **on that day**, so it can differ from the routine's current time after an edit.
- `sessionId` is the completed session for DONE, the running one for IN_PROGRESS, and otherwise null.
- `routines` holds the full record of every routine that appears, including archived ones. Use it for names, durations and reminder offsets.
- To schedule reminders, use the `UPCOMING` entries from today forward. The reminder time is `dateStr` at `timeMinute` minus `remindBeforeMin`, in device-local time.

### `POST /api/routines/:id/occurrences/:dateStr/skip` → `{ occurrence }`
Skips one day, from today up to 92 days ahead. Sending it again does nothing new.

Errors:
- **400:** a past day, or a day the routine isn't scheduled.
- **409:** a routine session already started or completed that day.
- **404:** an unknown or archived routine.

### `DELETE /api/routines/:id/occurrences/:dateStr/skip` → `{ occurrence }`
Undoes a skip, for today or a future day. `occurrence` is null if the day isn't scheduled any more.

### `GET /api/routines/stats?period=week|month` (default `month`)
```json
{ "period": "month", "from": "2026-12-01", "to": "2026-12-01",
  "kept": 18, "missed": 3, "skipped": 2, "total": 21, "adherenceRate": 0.86 }
```
- `week` is the last 7 days including today. `month` is the calendar month so far.
- `total = kept + missed`, because skips don't count against the user. "You kept {kept} of {total} routines this month."
- `adherenceRate` is null when `total` is 0.

### Session fields
- `POST /api/sessions` accepts `routineId` (a string, optional) and `blockApps` (a boolean, default true).
- Session records now include `routineId` (a string or null) and `blockApps`.

### Settings
`PATCH /api/user/settings` takes `{ "notify": { "routineReminders": false } }`. `GET /api/user/me` returns it under `settings.notify`.

## Hooks

- **Category deleted** (`DELETE /api/user/categories/:id`): that category's routines are archived from today, and their past days keep counting.
- **Account deleted** (`DELETE /api/user/me`): `Routine` and `RoutineSkip` are removed.
- **Session ended or deleted:** no hook is needed, because statuses are derived from sessions.

## Edge cases

| Case | Behavior |
|---|---|
| Routine started before its time (same day) | Counts for that day. The app should cancel that day's reminder. |
| Session runs past midnight | Counts on the day it started |
| Started at 00:10 for a 23:55 routine | Linked only if the routine is also scheduled on the new day. Otherwise the session is unlinked and the previous day is `MISSED`. |
| Created or rescheduled after today's slot | The change applies from tomorrow, and today keeps its old status |
| Paused / resumed | Paused days are never scheduled, so they are never missed |
| Routine archived | Past days stay in history and stats. Archived routines appear in `occurrences` only for days before `archivedOn`. |
| A DONE day the schedule no longer covers | Still shown as DONE, at its old time if known |
| Timezone change | Days follow `User.settings.timezone`, which the app syncs from the device |
| Two devices | Each schedules its own reminders. A skip or start on one shows on the other at its next sync. |

Known limitation (existing behavior, not routines): the Study Planner doesn't revert a plan block to PLANNED when its session is deleted.

## Out of scope / later

- Milestones ("Kept 20 routines").
- A per-routine Screen Time selection (needs native changes to `anchor-screen-time`).
- A server push fallback for users who haven't opened the app in days. Local reminders only cover the window the app last scheduled.
- Showing routines in `GET /api/planner/calendar`. The app can merge `occurrences` itself.

## Tests

- `test/routineSchedule.test.js`: pure schedule rules (repeat kinds, bounds, the timeline, effective day, status priority).
- `test/routines.test.js`: CRUD and validation, the limit, ownership, the soft session link, the status flow (start → abandon → complete → delete), skip/unskip, edits that don't rewrite the past, stats, and category deletion.
- `test/accountDeletion.test.js` and `test/user.test.js` cover the deletion cascade and the `routineReminders` setting.

Run them with `npm test` in `backend/`.
