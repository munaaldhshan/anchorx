import mongoose from 'mongoose';

// A focus session that repeats on a schedule ("Networks revision, daily at
// 20:00"). Reminders are local notifications on the device; the server keeps
// the routine and works out each day's status (see docs/routines.md and
// services/routines/).
//
// Past days must never change when a routine is edited, so the schedule is a
// timeline: `schedule` applies from `scheduleFrom` onward, and each earlier
// version is kept in `scheduleHistory` with the dates it covered.

export const ROUTINE_TIMER_MODES = Object.freeze(['COUNTDOWN', 'POMODORO']);
export const REPEAT_KINDS        = Object.freeze(['DAILY', 'DAYS', 'INTERVAL']);
export const REMIND_BEFORE       = Object.freeze([0, 5, 10, 15]);
export const MAX_ACTIVE_ROUTINES = 20;

const RepeatSchema = new mongoose.Schema({
  kind:         { type: String, enum: REPEAT_KINDS, required: true },
  days:         { type: [Number], default: undefined },   // DAYS: weekdays, 0 = Sunday
  intervalDays: { type: Number, default: null },          // INTERVAL: every N days from startDate
}, { _id: false });

// One version of the schedule. The same shape is used for the current one and
// for each history entry (which adds from/to).
const scheduleFields = {
  timeMinute: { type: Number, required: true, min: 0, max: 1439 },   // local minutes from midnight
  repeat:     { type: RepeatSchema, required: true },
  startDate:  { type: String, required: true },                      // YYYY-MM-DD, user's zone
  endDate:    { type: String, default: null },                       // inclusive; null = never ends
  paused:     { type: Boolean, default: false },
};

const ScheduleSchema = new mongoose.Schema(scheduleFields, { _id: false });

const ScheduleHistorySchema = new mongoose.Schema({
  from: { type: String, required: true },   // first local day this version applied
  to:   { type: String, required: true },   // last local day (inclusive)
  ...scheduleFields,
}, { _id: false });

const PomodoroSchema = new mongoose.Schema({
  work:   { type: Number, required: true, min: 1, max: 60 },
  break:  { type: Number, required: true, min: 1, max: 60 },
  rounds: { type: Number, required: true, min: 1, max: 20 },
}, { _id: false });

const RoutineSchema = new mongoose.Schema({
  userId:     { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  name:       { type: String, required: true, trim: true, maxlength: 60 },
  categoryId: { type: String, required: true },                // User.categories[].id
  timerMode:  { type: String, enum: ROUTINE_TIMER_MODES, default: 'COUNTDOWN' },
  // Planned focus minutes. For POMODORO it is work × rounds.
  durationMinutes: { type: Number, required: true, min: 1, max: 480 },
  pomodoro:   { type: PomodoroSchema, default: null },         // POMODORO only
  // Apply the device's Screen Time selection when the session starts.
  blockApps:  { type: Boolean, default: true },
  remindBeforeMin: { type: Number, enum: REMIND_BEFORE, default: 0 },

  schedule:        { type: ScheduleSchema, required: true },
  scheduleFrom:    { type: String, required: true },           // first day `schedule` applies
  scheduleHistory: { type: [ScheduleHistorySchema], default: [] },

  // Archived = deleted by the user (or its category was deleted). Kept so past
  // days still count in adherence. Nothing is expected on or after archivedOn.
  archivedOn: { type: String, default: null },                 // local YYYY-MM-DD
  archivedAt: { type: Date,   default: null },
}, { timestamps: true });

RoutineSchema.index({ userId: 1, archivedOn: 1 });

function scheduleRecord(s) {
  return {
    timeMinute: s.timeMinute,
    repeat: {
      kind:         s.repeat.kind,
      days:         s.repeat.kind === 'DAYS' ? [...(s.repeat.days ?? [])] : null,
      intervalDays: s.repeat.kind === 'INTERVAL' ? s.repeat.intervalDays : null,
    },
    startDate: s.startDate,
    endDate:   s.endDate ?? null,
    paused:    Boolean(s.paused),
  };
}

RoutineSchema.statics.toRecord = function (doc) {
  return {
    id:              doc._id.toString(),
    name:            doc.name,
    categoryId:      doc.categoryId,
    timerMode:       doc.timerMode,
    durationMinutes: doc.durationMinutes,
    pomodoro:        doc.pomodoro
      ? { work: doc.pomodoro.work, break: doc.pomodoro.break, rounds: doc.pomodoro.rounds }
      : null,
    blockApps:       doc.blockApps !== false,
    remindBeforeMin: doc.remindBeforeMin ?? 0,
    schedule:        scheduleRecord(doc.schedule),
    scheduleFrom:    doc.scheduleFrom,
    archived:        Boolean(doc.archivedOn),
    archivedOn:      doc.archivedOn ?? null,
    createdAt:       doc.createdAt ? new Date(doc.createdAt).toISOString() : null,
    updatedAt:       doc.updatedAt ? new Date(doc.updatedAt).toISOString() : null,
  };
};

export default mongoose.model('Routine', RoutineSchema);
