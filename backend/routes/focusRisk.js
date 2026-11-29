// Focus-Risk Prediction. Mounted at /api/focus-risk.
//
// POST /api/focus-risk/predictions
//   Body: { categoryId, plannedDurationSec, timerMode?, timezone? }
//   Predicts abandonment risk for the session the user is ABOUT to start,
//   from their own history only (req.user). There is no user-id parameter, so
//   no caller can ask about anyone else. The prediction is persisted with its
//   model version; the client passes its `id` as `riskPredictionId` when it
//   creates the session (POST /api/sessions) to link the two.
import express from 'express';
import rateLimit from 'express-rate-limit';
import auth from '../middleware/auth.js';
import asyncHandler from '../middleware/asyncHandler.js';
import { requireString, requireInt, requireEnum, badRequest } from '../middleware/validate.js';
import { isValidTimezone } from '../utils/datetime.js';
import { TIMER_MODES } from '../services/focusRisk/dataset.js';
import { predictForUser } from '../services/focusRisk/service.js';

const router = express.Router();
router.use(auth);

// The setup screen refetches as the user changes options; keep that bounded.
const predictLimiter = rateLimit({
  windowMs: 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => `focus-risk:${req.user._id}`,
  skip: () => process.env.NODE_ENV === 'test',
  message: { message: 'Too many risk checks, please slow down' },
});

const ALLOWED = ['categoryId', 'plannedDurationSec', 'timerMode', 'timezone'];

router.post('/predictions', predictLimiter, asyncHandler(async (req, res) => {
  const body = req.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw badRequest('Request body must be a JSON object');
  const extra = Object.keys(body).filter(k => !ALLOWED.includes(k));
  if (extra.length) throw badRequest(`Unexpected field(s): ${extra.join(', ')}`);

  const categoryId = requireString(body.categoryId, { min: 1, max: 100, field: 'categoryId' });
  if (!req.user.categories?.some(c => c.id === categoryId)) throw badRequest('Invalid categoryId');
  const plannedDurationSec = requireInt(body.plannedDurationSec, { min: 60, max: 480 * 60, field: 'plannedDurationSec' });
  const timerMode = body.timerMode === undefined ? 'COUNTDOWN' : requireEnum(body.timerMode, TIMER_MODES, { field: 'timerMode' });
  if (body.timezone !== undefined && !isValidTimezone(body.timezone)) throw badRequest('timezone must be a valid IANA timezone');

  const prediction = await predictForUser(req.user, { categoryId, plannedDurationSec, timerMode, timezone: body.timezone });
  res.status(201).json(prediction);
}));

export default router;
