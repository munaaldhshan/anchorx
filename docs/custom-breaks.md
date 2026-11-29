# Custom Breaks: API contract

Planned and on-demand breaks for **COUNTDOWN** and **STOPWATCH** sessions. Pomodoro keeps its own break cycle, and its client-logged `BREAK_*` events are unchanged. The server records every Custom Break's real start and end, so the allowance, focus time and temptation counts can't drift from what happened.

Backend: `backend/utils/breaks.js` and `backend/routes/sessions.js`. Tests: `backend/test/breaks.test.js`. The app's on-device mock (`frontend/api/mockBreaks.ts`) follows the same rules.

## Rules

- A `breakPlan` is accepted only for `COUNTDOWN` and `STOPWATCH` sessions. A plan on a `POMODORO` session returns 400. A session without a plan behaves exactly as before.
- The planned duration (`plannedDurationSec`) counts **focus time only**. Breaks are added on top of it.
- A planned break's `startAfter` is measured in **focus minutes**, not wall-clock time. Pauses and earlier breaks don't move it. The client owns the focus clock, so the client decides when a planned break is due and calls start. The server only refuses a planned break when less wall-clock time than `startAfter` has passed since the session started (with 60 s of slack).
- Only one break can be open at a time. Each planned break can be taken once.
- A break can never run longer than its length. The server clamps its end to `startedAt + duration`.
- A break whose time ran out without being closed (for example, because the app was killed) is closed automatically at its deadline the next time the session is read (`GET /api/sessions`) or a break starts. Any break still open is also closed when the session ends.
- On-demand allowance:
  - If `allowance` is left out (or `null`), on-demand breaks are off for that session.
  - Every on-demand break counts **1** toward `maxBreaks`, even if it was ended early.
  - An **open** on-demand break reserves its **full requested length** against `maxMinutes`.
  - Once **closed**, it uses only the time it actually lasted: `min(duration, ceil((endedAt − startedAt) / 60 s))` minutes. Partial minutes round **up**, and it never goes below 0. Ending early gives the unused minutes back.
  - A break that ran out, or was auto-closed at its deadline, uses its full length.
  - Planned breaks never use the allowance.
  - Example: allowance 20 min. Take a 10 min break → 10 left while it's open. End it after 3 min 20 s → it uses 4 → **16 left**.
- `actualDurationSec` (or the legacy `timerState.actualDuration`) sent on `/end` must be **focus time only**. The server clamps it to `wall-clock time − break time + 60s`.
- Distractions (`APP_BLOCKED` / `DISTRACTION`) that fall inside a break window don't count toward the focus score, the `distractionCount` returned by `/end`, or `topBlockedApp`.
- Breaks never lower the focus score. A session with breaks still counts toward streaks if it's COMPLETED.
- Starting a break, ending a break and ending the session are atomic (guarded on `status` and the open break in the update query), so racing requests can't open two breaks or close one twice.

## Create: `POST /api/sessions`

`breakPlan` is optional and goes at the **top level** of the body. `timerConfig.breakPlan` is still accepted for compatibility; if both are sent, the top-level one wins. The server stores it on the session.

```json
{
  "breakPlan": {
    "planned":   [{ "startAfter": 45, "duration": 10 }],
    "allowance": { "maxBreaks": 2, "maxMinutes": 20 },
    "unlockAppsDuringBreak": false
  }
}
```

All numbers must be JSON integers (strings such as `"10"` are rejected).

| Field | Limits |
|---|---|
| `planned` | 0–10 breaks, sorted by `startAfter`, no duplicates |
| `planned[].startAfter` | An integer. COUNTDOWN: from 1 to the planned minutes − 1. STOPWATCH: from 1 to 480. |
| `planned[].duration` | 1–60 minutes |
| `allowance` | `null` / absent = on-demand breaks off |
| `allowance.maxBreaks` | 0–10, or `null` for no count limit |
| `allowance.maxMinutes` | 0–180, or `null` for no minutes limit. You must set at least one of `maxBreaks` and `maxMinutes`. |
| `unlockAppsDuringBreak` | A boolean, default `false`. The server only stores this flag; the app itself lifts the shield during the break. |

## Start a break: `POST /api/sessions/:id/breaks/start`

```json
{ "type": "PLANNED", "plannedIndex": 0 }
{ "type": "ON_DEMAND", "duration": 10 }
```
For a `PLANNED` break, the length always comes from the plan. For an `ON_DEMAND` break, `duration` must be an integer from 1 to 60 minutes.

Errors are JSON `{ message, code }`.

| Status | `code` | When |
|---|---|---|
| 200 | – | The updated SessionRecord. `activeBreak` is now set. |
| 400 | `INVALID_BREAK` or none | Validation failed, the session has no `breakPlan`, or `plannedIndex` is out of range. |
| 403 | `ALLOWANCE_EXCEEDED` | The on-demand break would go over `maxBreaks` or `maxMinutes`, or the session has no allowance. |
| 404 | – | The session doesn't exist or isn't the user's. |
| 409 | `BREAK_ALREADY_OPEN` | Another break is in progress. |
| 409 | `PLANNED_BREAK_TAKEN` | That planned break was already taken. |
| 409 | `PLANNED_BREAK_NOT_DUE` | Less wall-clock time than `startAfter` has passed since the session started, with 60s of slack. |
| 409 | `SESSION_NOT_ACTIVE` | The session has already ended. |

## End a break: `POST /api/sessions/:id/breaks/end`

Body: `{}` or `{ "endedAt": ISO }`. If you leave `endedAt` out, the server uses the current time. The end is clamped between the break's start and the earlier of now and the break's deadline (`startedAt + duration`). Ending a break whose time has already run out (but which hasn't been auto-closed yet) succeeds and records it as ended at its deadline (`endedEarly: false`).

| Status | `code` | When |
|---|---|---|
| 200 | – | The updated SessionRecord. `activeBreak` is now `null`. |
| 404 | – | The session doesn't exist or isn't the user's. |
| 409 | `NO_OPEN_BREAK` | No break is in progress (including one already auto-closed). |
| 409 | `SESSION_NOT_ACTIVE` | The session has already ended. |

## End the session: `PATCH /api/sessions/:id/end`

This works as before. Any break still open is closed at `endedAt` (never past its deadline). If a break is started or ended at the same moment, `/end` returns 409 and the client should retry.

## SessionRecord fields

Every session endpoint returns these fields, including `GET /api/sessions` and the `session` in the `PATCH /:id/end` reply:

```ts
breakPlan: {
  planned: { startAfter: number; duration: number }[];
  allowance: { maxBreaks: number | null; maxMinutes: number | null } | null;
  unlockAppsDuringBreak: boolean;
} | null;                       // null = no Custom Breaks
breaks: {
  type: 'PLANNED' | 'ON_DEMAND';
  plannedIndex: number | null;
  duration: number;             // minutes requested / planned
  startedAtISO: string;
  endedAtISO: string | null;    // null = in progress
  endedEarly: boolean;
}[];                            // includes the open break
activeBreak: Break | null;      // the open break, used to resume after an app kill
breakMinutes: number;           // actual break time so far, rounded to minutes (for the summary)
breaksTaken: number;            // includes an open break
allowanceRemaining: { breaks: number | null; minutes: number | null } | null;
                                // null field = unlimited; {0,0} = on-demand off; null = no plan
breakDurationSec: number;       // total break time in seconds, set at /end (0 before)
```

Sessions without a plan return `breakPlan: null`, `breaks: []`, `activeBreak: null`, `breakMinutes: 0`, `breaksTaken: 0`, `allowanceRemaining: null`.

## Focus log events

The server writes `BREAK_STARTED` and `BREAK_ENDED` for Custom Breaks, with `metadata.breakType` and `metadata.breakIndex` (`null` for on-demand breaks). On `BREAK_ENDED`, `metadata.reason` is `EARLY` (ended by the user before its length), `ELAPSED` (ran out, including auto-closes) or `SESSION_ENDED` (closed early by the session ending). Clients must not post `BREAK_*` events to `/log` for non-Pomodoro sessions; doing so returns 400.
