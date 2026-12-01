import mongoose from 'mongoose';

// "Skip today" for one routine on one local day. The only routine status that
// is stored: DONE / IN_PROGRESS come from sessions, MISSED / UPCOMING from the
// schedule (see services/routines/schedule.js).
const RoutineSkipSchema = new mongoose.Schema({
  userId:    { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
  routineId: { type: mongoose.Schema.Types.ObjectId, ref: 'Routine', required: true },
  dateStr:   { type: String, required: true },   // local YYYY-MM-DD
}, { timestamps: true });

RoutineSkipSchema.index({ routineId: 1, dateStr: 1 }, { unique: true });
RoutineSkipSchema.index({ userId: 1, dateStr: 1 });

export default mongoose.model('RoutineSkip', RoutineSkipSchema);
