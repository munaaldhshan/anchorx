// L2-regularized logistic regression, fit by Newton–Raphson (IRLS), plus the
// metrics used to evaluate it. Pure and deterministic: no randomness, a fixed
// iteration cap and a fixed convergence tolerance, so the same data always
// produces the same coefficients.
//
// Why not scikit-learn: the backend is a single Node/Express service on Render
// with no Python runtime. A model with ~11 features doesn't justify adding a
// second service; this closed-form solver is small enough to test fully.

const EPS = 1e-6;
const sigmoid = (z) => (z >= 0 ? 1 / (1 + Math.exp(-z)) : Math.exp(z) / (1 + Math.exp(z)));
const clip = (p) => Math.min(1 - EPS, Math.max(EPS, p));

// ─── Standardization ─────────────────────────────────────────────────────────

/** Mean/std per column from TRAINING rows only. Constant columns get std 0. */
export function fitScaler(X) {
  const d = X[0]?.length ?? 0;
  const mean = Array(d).fill(0), std = Array(d).fill(0);
  for (const row of X) row.forEach((v, j) => { mean[j] += v / X.length; });
  for (const row of X) row.forEach((v, j) => { std[j] += (v - mean[j]) ** 2 / X.length; });
  return { mean, std: std.map(v => (Math.sqrt(v) < 1e-9 ? 0 : Math.sqrt(v))) };
}

/** Standardize a row; constant columns map to 0 (they carry no signal). */
export const scaleRow = (row, { mean, std }) => row.map((v, j) => (std[j] === 0 ? 0 : (v - mean[j]) / std[j]));

// ─── Linear algebra ──────────────────────────────────────────────────────────

/** Solve A x = b (Gaussian elimination, partial pivoting). null if singular. */
export function solve(A, b) {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]]);
  for (let c = 0; c < n; c++) {
    let p = c;
    for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
    if (Math.abs(M[p][c]) < 1e-12) return null;
    [M[c], M[p]] = [M[p], M[c]];
    for (let r = c + 1; r < n; r++) {
      const f = M[r][c] / M[c][c];
      for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k];
    }
  }
  const x = Array(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = M[r][n];
    for (let k = r + 1; k < n; k++) s -= M[r][k] * x[k];
    x[r] = s / M[r][r];
  }
  return x;
}

// ─── Logistic regression ─────────────────────────────────────────────────────

/**
 * Fit on raw (unscaled) rows. Returns { ok: true, model } or { ok: false, reason }.
 * model = { intercept, weights, scaler, iterations }
 */
export function fitLogistic(X, y, { l2 = 1.0, maxIter = 100, tol = 1e-8 } = {}) {
  if (!X.length || X.length !== y.length) return { ok: false, reason: 'no_data' };
  const scaler = fitScaler(X);
  const Z = X.map(r => [1, ...scaleRow(r, scaler)]);     // column 0 = intercept
  const d = Z[0].length;
  let w = Array(d).fill(0);

  for (let it = 1; it <= maxIter; it++) {
    const g = Array(d).fill(0);
    const H = Array.from({ length: d }, () => Array(d).fill(0));
    for (let i = 0; i < Z.length; i++) {
      const z = Z[i];
      const p = sigmoid(z.reduce((a, v, j) => a + v * w[j], 0));
      const s = p * (1 - p);
      for (let j = 0; j < d; j++) {
        g[j] += (p - y[i]) * z[j];
        for (let k = j; k < d; k++) H[j][k] += s * z[j] * z[k];
      }
    }
    for (let j = 0; j < d; j++) for (let k = 0; k < j; k++) H[j][k] = H[k][j];
    // Ridge on every weight except the intercept; a tiny jitter keeps H
    // invertible for perfectly separable or all-zero columns.
    for (let j = 0; j < d; j++) {
      const lam = j === 0 ? 1e-9 : l2;
      g[j] += lam * w[j];
      H[j][j] += lam;
    }
    const step = solve(H, g);
    if (!step || step.some(v => !Number.isFinite(v))) return { ok: false, reason: 'singular' };
    w = w.map((v, j) => v - step[j]);
    if (w.some(v => !Number.isFinite(v))) return { ok: false, reason: 'diverged' };
    if (Math.max(...step.map(Math.abs)) < tol) {
      return { ok: true, model: { intercept: w[0], weights: w.slice(1), scaler, iterations: it } };
    }
  }
  return { ok: false, reason: 'not_converged' };
}

/** P(abandon) for one raw row + per-feature log-odds contributions. */
export function predictRow(model, row) {
  const z = scaleRow(row, model.scaler);
  // Contribution relative to an average training session (z = 0 there).
  const contributions = z.map((v, j) => v * model.weights[j]);
  const logit = model.intercept + contributions.reduce((a, b) => a + b, 0);
  return { probability: sigmoid(logit), contributions };
}

// ─── Metrics ─────────────────────────────────────────────────────────────────

export function logLoss(p, y) {
  return y.reduce((a, yi, i) => a - (yi ? Math.log(clip(p[i])) : Math.log(1 - clip(p[i]))), 0) / y.length;
}

export function brier(p, y) {
  return y.reduce((a, yi, i) => a + (p[i] - yi) ** 2, 0) / y.length;
}

/** |mean predicted − observed rate| ("calibration in the large"). */
export function calibrationGap(p, y) {
  const mean = (xs) => xs.reduce((a, b) => a + b, 0) / xs.length;
  return Math.abs(mean(p) - mean(y));
}

/** Expected calibration error over `bins` equal-width probability bins. */
export function expectedCalibrationError(p, y, bins = 5) {
  const acc = Array.from({ length: bins }, () => ({ n: 0, p: 0, y: 0 }));
  p.forEach((pi, i) => {
    const b = acc[Math.min(bins - 1, Math.floor(pi * bins))];
    b.n++; b.p += pi; b.y += y[i];
  });
  return acc.reduce((a, b) => (b.n ? a + (b.n / p.length) * Math.abs(b.p / b.n - b.y / b.n) : a), 0);
}
