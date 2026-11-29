# Spaced Repetition

Questions a user misses in a quiz come back for review on a schedule set by the classic **SM-2** algorithm. Scheduling is ordinary, deterministic code: no AI computes or adjusts an interval or ease factor.

## Scope: why there is a quiz flow here

The app had **no quiz questions, quiz generation or RAG**. `StudyTask.kind = 'QUIZ'` is a planner deadline, and the assistant's study agent is a placeholder. So this feature includes the **smallest coherent quiz flow** that can feed a review queue:

- **Users author** multiple-choice quizzes: a title, an optional category, 1–50 questions, 2–6 distinct choices each, one correct answer, and an optional explanation.
- **Taking a quiz** shows one question at a time and reveals the answer after each pick. The **server grades** the attempt from the stored quiz.
- **Not included:** editing a quiz (delete and recreate it), AI-generated questions, and RAG over study material. When a RAG quiz flow arrives, it should call `enqueueMiss` (`backend/services/review/reviewService.js`) the same way the attempt route does.

There is **no XP or gamification system** in the app, so none was added.

## Pieces

| Piece | Where |
|---|---|
| SM-2 (pure) | `backend/services/review/sm2.js` |
| Question identity (pure) | `backend/services/review/identity.js` |
| Queue logic (the only writer of schedule fields) | `backend/services/review/reviewService.js` |
| Models | `Quiz`, `QuizAttempt`, `ReviewItem`, `ReviewLog` in `backend/models/` |
| API | `backend/routes/quizzes.js` (`/api/quizzes`), `backend/routes/review.js` (`/api/review`) |
| UI | `frontend/screens/QuizzesScreen.tsx`, `frontend/screens/ReviewScreen.tsx` (drawer: **Quizzes**, **Review**) |
| UI logic (pure) | `frontend/utils/review.ts` (review state machine), `frontend/utils/quiz.ts` |

## SM-2

For quality *q* (an integer from 0 to 5) and the current state (EF, interval *I*, repetitions *n*):

```
if q < 3:  n = 0, I = 1
else:      I = 1 if n == 0;  6 if n == 1;  round(I × EF) otherwise;   n = n + 1
EF' = max(1.3, EF + (0.1 − (5 − q) × (0.08 + (5 − q) × 0.02)))
```

- **Order of updates:** as in the reference algorithm, the interval uses the EF from **before** this review. The EF is then updated, failures included.
- **New items** start at EF 2.5, *n* = 0, *I* = 0.
- **Storage:** EF is stored rounded to 4 decimals, only to avoid floating-point noise such as `2.3600000000000003`.
- **Bounds:** intervals are capped at 3,650 days so stored dates stay sane. Invalid grades throw. A stored EF below 1.3 is treated as 1.3.

**Example.** A question missed in a quiz (q = 1) gets EF 1.96 and is due **tomorrow**. Answering it *Good* (q = 4) on each due date then gives intervals of **1, 6 and 12 days**, since round(6 × 1.96) = 12. That is 1 day, 2 days, 8 days and 20 days after the miss.

## Grade mapping

| UI | SM-2 quality |
|---|---|
| Quiz answer wrong (automatic) | **1** (`INCORRECT_GRADE`) |
| Right/wrong only: "I was right" / "I was wrong" (self-graded items) | **4** / **1** |
| After a correct multiple-choice review: Again · Hard · Good · Easy | 1 · 3 · 4 · 5 |
| After a wrong multiple-choice review: "Review again tomorrow" | 1 |

The API accepts any integer 0–5. If the review includes a `choiceIndex` that is wrong, the server rejects passing grades (3 or above) with a 400.

A **correct** quiz answer does not enqueue or change anything. Only misses enter the queue.

## Date convention

- **`nextReviewDate`** is a **local calendar date** (`YYYY-MM-DD`) in the user's timezone (`User.settings.timezone`, synced from the device). It follows the app-wide rule in `docs/step0.md`.
- **"Today"** is `userTodayStr(tz)` on the server; clients never send dates.
- **Next due date** = today + interval whole days (`shiftDateStr`), so DST changes don't shift it.
- **Due today** means `nextReviewDate ≤ today`, so overdue items are included.
- **`lastReviewedAt`** and the timestamps are UTC instants.
- **If the user changes timezone,** stored dates keep their calendar value and are read against the new zone's "today".

## Identity and deduplication

There is one `ReviewItem` per `(userId, questionKey)`, enforced by a unique index.

- **`questionKey` from a quiz:** `quizq:<quiz question ObjectId>`, which is stable across retakes.
- **Fallback for future sources without durable ids:** `fp:<sha256(normalize(prompt) ␟ normalize(answer))[0:32]>`, where normalize means NFKC, lower-case, whitespace collapsed and trimmed.
- **A repeat miss updates the same entry:** SM-2 is applied with q = 1, and `lapses` and `reviewCount` go up. A concurrent first insert that hits the unique index falls back to updating.
- **Copied content:** each item stores its own copy of the question, choices, answer and explanation, plus `source { kind, quizId, questionId, quizTitle, categoryId }`. It therefore survives deletion of its quiz.

## Idempotency and concurrency

- **Quiz attempts.** The client sends an `attemptKey` (8–64 characters of `[A-Za-z0-9_-]`), unique per user. A retry returns the stored attempt: it isn't graded again and misses aren't enqueued again.
- **Quiz misses.** Each one is logged with `opKey = quiz:<attemptKey>:<questionId>`, which is unique per user in `ReviewLog`, so the same miss can never move a schedule twice.
- **Reviews.** The client sends a `reviewId`, giving `opKey = review:<reviewId>`. A retry returns the stored result with `duplicate: true`. A `reviewId` reused on another item gets a 409.
- **Updates.** Every update is conditional on `ReviewItem.version`. Reviews also require the item to be due, and a review always moves it to tomorrow or later. As a result, a double-tap or two concurrent reviews apply **once**; the other request gets a 409.
- **Client schedule fields are never accepted.** Unknown fields such as `easeFactor`, `interval`, `repetitions`, `nextReviewDate` or `userId` are rejected with a 400.

## Failure isolation

The attempt is saved **before** misses are enqueued. If the queue write fails:

- the error is logged;
- the response is still 201 with the score, and `review.status = 'failed'`;
- the results screen says the score is saved;
- resubmitting with the same `attemptKey` retries the enqueue, and the op keys keep it from double-applying.

Quizzes never depend on Review being available.

## API

All endpoints require a Bearer token, and every query filters on `req.user._id`. Another user's quiz or item returns 404.

| Method | Path | Body / query | Notes |
|---|---|---|---|
| `GET` | `/api/quizzes` | — | List (no questions) |
| `POST` | `/api/quizzes` | `{ title, categoryId?, questions: [{ prompt, choices, correctIndex, explanation? }] }` | Max 100 quizzes per user |
| `GET` | `/api/quizzes/:id` | — | With questions |
| `DELETE` | `/api/quizzes/:id` | — | Its attempts are deleted; review items stay |
| `POST` | `/api/quizzes/:id/attempts` | `{ attemptKey, answers: [{ questionId, choiceIndex }] }`, one answer per question | Returns `{ attempt, duplicate, review: { status, queued, nextReviewDate } }` |
| `GET` | `/api/review/due` | `?limit=1..50` (default 20) | `{ today, total, items }`, oldest due first |
| `POST` | `/api/review/items/:id/reviews` | `{ reviewId, grade, choiceIndex? }` | Returns `{ item, review: { grade, correct, interval, nextReviewDate, duplicate } }`. 409 if not due |

Limits: at most 5,000 review items per user (further misses are skipped and logged). Account deletion removes quizzes, attempts, items and logs.

## UI

- **Quizzes** (drawer). Lists quizzes, with a "N questions due for review" shortcut when any are due. Here users create, start and delete quizzes. A quiz shows one question at a time, reveals the right answer and explanation after each pick, and submits at the end. The results screen shows the score and what was added to Review, with **Open Review** if anything was.
- **Review** (drawer). Shows "Due today", one question at a time:
  1. Pick a choice (or tap "Show answer" for a self-graded item).
  2. See whether it was right.
  3. Grade it.
  4. See "Due tomorrow" / "Due in 6 days" / "Due in 13 days (Dec 12)".
- **States:** loading, error with retry, empty ("Nothing due today", with a link to Quizzes), a save error that keeps the same `reviewId` for the retry, **Skip for now** (the item stays due), and completed (with **Review more** when more were due than were loaded).
- **Optional:** reviewing never blocks any other flow.

## Limitations

- Users write the questions themselves; there is no AI or RAG generation yet.
- Quizzes can't be edited.
- Answers are multiple choice. Self-graded items are supported by the review screen and API, but nothing creates them yet.
- Reviewing early is not allowed: SM-2 assumes reviews on the due date. Overdue items are reviewed with the normal formula, with no bonus for lateness.
- "Today" follows `settings.timezone`, which the app syncs at launch. A device that has just changed zone may use the old zone until the next sync.
- The quiz-take screen reveals answers client-side from the quiz's own data. That is fine for self-authored quizzes, but a future RAG quiz should check answers on the server.
