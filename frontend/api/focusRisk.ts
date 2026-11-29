// Focus-Risk Prediction client. The backend predicts from the signed-in
// user's own history; this call never sends any history.
import { apiFetch } from './client';
import { buildRiskRequest, type FocusRiskPrediction, type SessionSetup } from '../utils/focusRisk';

export function fetchFocusRisk(setup: SessionSetup, token: string | null): Promise<FocusRiskPrediction> {
  const body = buildRiskRequest(setup);
  if (!body) return Promise.reject(new Error('Incomplete session setup'));
  return apiFetch<FocusRiskPrediction>('/focus-risk/predictions', token, {
    method: 'POST',
    body: JSON.stringify(body),
  });
}
