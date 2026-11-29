# Focus-Risk Prediction

Before a session starts, Anchor estimates how likely the user is to abandon it. When the risk is elevated, the setup screen shows an optional, dismissible suggestion such as "Sessions like this are often abandoned. Try 25 minutes?".

- **The numbers come from a measurable model,** fitted to the user's own history. No LLM is involved: suggestion text is templated, and its only number is the user's own typical completed-session length.
- **The warning never blocks Start.**

| Piece | Where |
|---|---|
| Labels and features (pure) | `backend/services/focusRisk/dataset.js` |
| Logistic regression and metrics (pure) | `backend/services/focusRisk/model.js` |
| Baseline vs. model decision, result shape (pure) | `backend/services/focusRisk/predictor.js` |
| Thresholds (env-configurable) | `backend/services/focusRisk/config.js` |
| DB loading and persistence | `backend/services/focusRisk/service.js`, `backend/models/FocusRiskPrediction.js` |
| API | `POST /api/focus-risk/predictions` (`backend/routes/focusRisk.js`) |
| UI | `frontend/utils/focusRisk.ts` (view logic), `frontend/components/FocusRiskNotice.tsx`, `CreateSessionScreen` |

## Target

The target is **y = 1 if an ended session was `ABANDONED`, and 0 if it was `COMPLETED`.** `Session.status` is the source of truth.

A session is excluded from training and from every count if any of these is true:

- Its status is `ACTIVE` or `PENDING` (no outcome yet).
- `startedAt` or `endedAt` is missing, or it ended before it started.
- Its planned duration is missing, zero, or over 8 h.
- Its timer mode is unknown.
- Its `SESSION_ENDED` FocusLog `reason` disagrees with its status. A missing log is fine, since older rows lack one.

**Limitation:** an accidental start that was abandoned after a few seconds still counts as abandoned.

## Features

Every feature is computed only from what was known at the session's start instant *t*. Tests cover each rule below.

| Feature | Encoding | Known at *t* because… |
|---|---|---|
| Local start hour | sin/cos of hour + minute/60, in the session's timezone (else `settings.timezone`) | It's the session's own setup |
| Weekday | sin/cos of local weekday | Same |
| Planned duration | ln(minutes) | Same |
| Timer mode | `is_pomodoro`, `is_stopwatch` flags | Same |
| Category history | Smoothed abandon rate in this category: (abandoned + 3·p₀) / (n + 3) | Uses only sessions with `endedAt ≤ t` |
| Previous outcomes | Last outcome (1/0), and the smoothed rate over the last 5 | Same |
| Recent distractions | ln(1 + distraction events in [t − 7 days, t)) | Uses other sessions' events only |

- **p₀** is the user's smoothed prior rate (k + 1) / (n + 2). With no history, outcome features are 0.5, an uninformative prior rather than a fake outcome.
- **Never inputs:** the session's own outcome, actual duration, focus score, and in-session events.
- **Overlapping sessions:** a session that started earlier but ended after *t* is not "previous", because its outcome wasn't known yet.
- **Distraction events:** these are `APP_BLOCKED` and `DISTRACTION`, the same definition as `constants/focusEvents.js`. Most builds don't produce them yet (see `step0.md`), so this feature is usually 0 for now.
- **History window:** the last 365 days, at most 1,000 sessions.

## Minimum data and states

| State / method | Rule (defaults) | What is returned |
|---|---|---|
| `not_enough_data` | Fewer than **15** eligible sessions, **or** fewer than **3** of either outcome | No probability, no risk level, no warning. Includes the counts so the UI could show progress |
| `prediction_available` + `baseline` | Baseline minimum met, but the model isn't eligible or wasn't validated | p = (abandoned + 1) / (n + 2), labeled `historical_rate`. It's the same for every setup and is not a personalized claim |
| `prediction_available` + `model` | ≥ **60** sessions, ≥ **12** of the minority outcome, **and** it passed the holdout checks below | A personalized probability, labeled `calibrated_model` |

The 3-session minimum used by other AI features is far too low for this, so it is deliberately not reused here.

## Model and evaluation

The model is **logistic regression with L2 regularization** (λ = 1, intercept not penalized), on features standardized with training-set statistics. It is fit by Newton–Raphson / IRLS: there is no randomness, the iteration cap and tolerance are fixed, and identical data gives identical coefficients.

- **Constant features** (for example, a user who never used Stopwatch) get zero weight.
- **Why not scikit-learn:** the backend is a single Node/Express service on Render, and the repo has no Python runtime. A second service just for an 11-feature linear model would add deploys and network hops for no accuracy gain. If a richer model (for example, gradient boosting) is needed later, that's the point to add one.

**Chronological evaluation** (`evaluateModel`):

1. Sort eligible sessions by `startedAt`. The newest `max(15, 30%)` form the **test** set and the older ones form **training**. The split is never random.
2. Drop training rows whose outcome arrived after the first test session started (`endedAt > testStart`).
3. Reject (falling back to the baseline) if any of these holds:
   - the test set has fewer than 3 of either outcome;
   - training has fewer than 8 of either outcome;
   - the fit fails (singular or not converged).
4. Fit on training, then score the test set against the **baseline**, which is the training-set smoothed rate.
5. **Accept only if** the model's log loss ≤ the baseline's × 0.98, **and** it is calibrated on the holdout:
   - |mean predicted − observed rate| ≤ 0.10, and
   - expected calibration error (5 equal-width bins) ≤ 0.15.
6. If accepted, refit on all history to serve. The holdout metrics are returned in `evaluation`.

An uncalibrated score is never shown as a probability. When calibration fails, the baseline is served and `confidence.reason` is `model_not_calibrated`. On histories with no real signal, the model typically overfits and loses to the baseline, so the baseline is served.

**Versioning.** `modelVersion` is `focus-risk-logreg@1` or `focus-risk-baseline@1`. Bump it whenever the features, encoding or fitting change. `trainingFingerprint` is a SHA-256 prefix of the ordered `(sessionId, label)` pairs used, so a stored prediction can be reproduced exactly from that data. Models are refit on each request, which is cheap at this size; there is no model cache to go stale.

## Risk level, confidence and warning

The **risk level** is set from the probability, and the thresholds are configurable:

- `low` below 0.30
- `medium` from 0.30 to below 0.50
- `high` at 0.50 or above

**Confidence** describes data sufficiency. It is reported separately from risk:

| Level | When |
|---|---|
| `none` | `not_enough_data` |
| `low` | Baseline with fewer than 60 sessions |
| `medium` | Baseline with ≥ 60 sessions (the model wasn't validated), or a model whose holdout had fewer than 30 sessions |
| `high` | A validated model with ≥ 30 holdout sessions |

`confidence.reason` says why, for example `model_needs_more_sessions`, `model_not_better_than_baseline` or `model_validated`.

**`shouldWarn`** is true when the risk is **high**, or when a **model** prediction is **medium** and at least 0.10 above the user's own baseline rate. A medium baseline never warns, because it would say the same thing before every session.

**Factors** (model only): up to 3 grouped feature contributions, in log-odds relative to an average training session, each with `|weight| ≥ 0.05`. Examples are "Planned length of 90 min" or "Your last 5 sessions (3 abandoned)". They are associations in the user's history, not causes, and the UI phrases them as "Linked in your history to…". The baseline returns one descriptive `overall_history` factor.

**Suggestion** (only when warning), deterministic:

- `shorter_session`: the median planned length of the user's completed sessions, rounded to 5 and at least 10 minutes, if that is at least 5 minutes shorter than the planned session;
- otherwise `try_pomodoro`, for a Countdown of 50 minutes or more;
- otherwise a generic tip.

## API

`POST /api/focus-risk/predictions`, authenticated.

Body: `{ categoryId, plannedDurationSec (60–28800), timerMode? = COUNTDOWN, timezone? }`

- `categoryId` must be one of the caller's own categories.
- Unknown fields, including `userId`, are rejected with 400.
- History is read only for `req.user`; there is no way to request another user's prediction.
- The response is the result above plus an `id`, and is rate-limited to 30 per minute per user.

Response fields: `state`, `method`, `probability`, `probabilityKind`, `baselineRate`, `riskLevel`, `confidence { level, reason, eligibleSessions, abandonedSessions, completedSessions, requiredForBaseline, requiredForModel }`, `factors`, `shouldWarn`, `suggestion`, `evaluation`, `modelVersion`, `trainingFingerprint`.

**Persistence.** Every prediction is stored in `FocusRiskPrediction` with its model version, fingerprint and setup summary (no raw history). Records are kept for 180 days and deleted with the account. When the client creates the session it sends `riskPredictionId` to `POST /api/sessions`, which links the two so live predictions can later be scored against real outcomes. The link is owner-scoped and best-effort: a bad or foreign id is ignored and never blocks starting.

## UI

`CreateSessionScreen` requests a prediction about 0.6 s after the category, length or mode stops changing.

- **Shows nothing** while loading, on error, for `not_enough_data`, when `shouldWarn` is false, or when the prediction belongs to an older setup.
- **When warning**, shows the suggestion, the measured figure, any confidence note and the risk-raising factors. The measured figure is a percentage for a model, or "X of N sessions" for the baseline.
- **Actions:** "Use N min" or "Use Pomodoro", "Keep my plan", and ✕. Dismissal lasts for the rest of the screen visit.
- **Start** is never disabled or delayed.

## Configuration

All settings are optional environment variables, read at call time. Out-of-range values fall back to the default.

`FOCUS_RISK_MIN_BASELINE_SESSIONS` (15), `_MIN_BASELINE_PER_CLASS` (3), `_MIN_MODEL_SESSIONS` (60), `_MIN_MODEL_PER_CLASS` (12), `_TEST_FRACTION` (0.3), `_MIN_TEST_SESSIONS` (15), `_MIN_TEST_PER_CLASS` (3), `_MIN_TRAIN_PER_CLASS` (8), `_MIN_LOGLOSS_GAIN` (0.02), `_MAX_CALIBRATION_GAP` (0.10), `_MAX_ECE` (0.15), `_L2` (1.0), `_MEDIUM_THRESHOLD` (0.30), `_HIGH_THRESHOLD` (0.50), `_WARN_ABOVE_BASELINE` (0.10), `_HISTORY_DAYS` (365), `_MAX_HISTORY_SESSIONS` (1000).

## Known limitations

- **Small holdouts.** With 60–100 sessions, the test set holds 15–30 sessions, so calibration checks are coarse. That is why confidence is reported separately.
- **One split, no tuning.** Results can be sensitive to a few recent sessions.
- **Drift.** User behavior changes over time. Older history weighs as much as recent history, apart from the recent-outcome features.
- **Distraction data is mostly absent today** (see the Features section).
- **Personal categories.** Category is user-specific (at most 3 per user), so category effects don't transfer between users. There is no cross-user model, by design: data stays per-user.
- **Ignored inputs.** Pause behavior, breaks taken and NFC use are not features.
- **Accidental starts.** Sessions abandoned within seconds count as abandoned, which can inflate the rate.
