import mongoose from 'mongoose';

// One document per Focus-Risk prediction (services/focusRisk). Owned by one
// user; every write/read filters on userId. Stores the model version and the
// training-data fingerprint so any served number can be traced to the exact
// algorithm + data that produced it, and (once the session starts) the
// session it was shown for, so live predictions can later be scored against
// real outcomes. Only the setup summary is stored — no raw history.
const FocusRiskPredictionSchema = new mongoose.Schema({
  userId:   { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
  // Set when the user starts a session after seeing this prediction.
  sessionId: { type: mongoose.Schema.Types.ObjectId, ref: 'Session', default: null },

  modelVersion:        { type: String, required: true },
  trainingFingerprint: { type: String, required: true },

  state:           { type: String, enum: ['not_enough_data', 'prediction_available'], required: true },
  method:          { type: String, enum: ['baseline', 'model', null], default: null },
  probability:     { type: Number, default: null, min: 0, max: 1 },
  probabilityKind: { type: String, enum: ['historical_rate', 'calibrated_model', null], default: null },
  riskLevel:       { type: String, enum: ['low', 'medium', 'high', null], default: null },
  confidenceLevel: { type: String, enum: ['none', 'low', 'medium', 'high'], required: true },
  confidenceReason: { type: String, default: null },
  eligibleSessions: { type: Number, default: 0 },
  shouldWarn:      { type: Boolean, default: false },
  suggestionType:  { type: String, default: null },

  // The session setup the prediction was made for (no history).
  inputs: {
    plannedMinutes: { type: Number },
    timerMode:      { type: String },
    categoryId:     { type: String },
    localHour:      { type: Number },
    weekday:        { type: Number },
    timezone:       { type: String },
  },
}, { timestamps: true });

FocusRiskPredictionSchema.index({ userId: 1, createdAt: -1 });
FocusRiskPredictionSchema.index({ sessionId: 1 }, { sparse: true });
// Keep ~180 days; older predictions expire automatically.
FocusRiskPredictionSchema.index({ createdAt: 1 }, { expireAfterSeconds: 180 * 24 * 3600 });

export default mongoose.model('FocusRiskPrediction', FocusRiskPredictionSchema);
