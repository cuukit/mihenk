/**
 * The model behind `standard power`: families, tasks within a family and
 * repeats within a task, with a binary outcome per trial on a logit scale.
 * Experimental: it is a planning aid, not part of the scoring engine, and it
 * lives outside the engine's hashed modules on purpose.
 */

/** Variance of the standard logistic distribution: the trial-level residual on the latent scale. */
export const LOGISTIC_VARIANCE = Math.PI ** 2 / 3;

export const expit = (x: number) => 1 / (1 + Math.exp(-x));
export const logit = (p: number) => Math.log(p / (1 - p));

// The trapezoid rule over ±8 standard deviations converges geometrically for a smooth f against a normal weight: well under 1e-8 here.
const NODES: number[] = [];
const WEIGHTS: number[] = [];
{
  let total = 0;
  for (let i = -400; i <= 400; i++) {
    const z = i / 50;
    const w = Math.exp(-z * z / 2);
    NODES.push(z);
    WEIGHTS.push(w);
    total += w;
  }
  for (let i = 0; i < WEIGHTS.length; i++) WEIGHTS[i]! /= total;
}

/** E[f(mu + Z·√variance)] for Z standard normal. */
export function normalExpectation(f: (x: number) => number, mu: number, variance: number) {
  if (variance === 0) return f(mu);
  const sd = Math.sqrt(variance);
  let e = 0;
  for (let i = 0; i < NODES.length; i++) e += WEIGHTS[i]! * f(mu + sd * NODES[i]!);
  return e;
}

/** Marginal success probability of a trial whose task logit is N(mu, variance). */
export const marginal = (mu: number, variance: number) => normalExpectation(expit, mu, variance);

function bisect(f: (x: number) => number, target: number, lo: number, hi: number) {
  // f increasing on [lo, hi]
  for (let i = 0; i < 80; i++) {
    const mid = (lo + hi) / 2;
    if (f(mid) < target) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

const LOGIT_BOUND = 30;

/** The logit of the median task that gives a marginal success probability p under the given between-task variance. */
export function medianLogit(p: number, variance: number) {
  if (!(p > 0 && p < 1)) throw new Error('A success probability must lie strictly between 0 and 1');
  return bisect(mu => marginal(mu, variance), p, -LOGIT_BOUND, LOGIT_BOUND);
}

/**
 * The logit shift δ that moves the participant's marginal success probability
 * from `baseline` to `baseline + difference`, given the baseline's median
 * logit and the participant's between-task variance (which carries the effect
 * heterogeneity on top of the baseline's).
 */
export function effectLogit(baseline: number, difference: number, mu0: number, participantVariance: number) {
  const target = baseline + difference;
  if (!(target > 0 && target < 1)) {
    throw new Error(`An effect of ${round(100 * difference)} points on a baseline of ${round(100 * baseline)}% leaves the success probability at ${round(100 * target)}%, outside (0, 100)`);
  }
  const f = (d: number) => marginal(mu0 + d, participantVariance);
  if (f(-LOGIT_BOUND) > target || f(LOGIT_BOUND) < target) throw new Error('The effect is too close to a probability bound to be modelled');
  return bisect(f, target, -LOGIT_BOUND, LOGIT_BOUND);
}

/**
 * Expected standard score (0–100) of one side: five tracks score a task by its
 * pass rate, reliability by whether every repeat passed, and the six tracks
 * weigh equally (src/standard/scoring.ts).
 */
export function expectedScore(mu: number, variance: number, repeats: number) {
  const rate = marginal(mu, variance);
  const allPass = normalExpectation(x => expit(x) ** repeats, mu, variance);
  return 100 * (5 * rate + allPass) / 6;
}

/** Latent-scale intraclass correlations of family and task, from variances on the logit scale. */
export function iccs(familyVariance: number, taskVariance: number) {
  const total = familyVariance + taskVariance + LOGISTIC_VARIANCE;
  return { family: familyVariance / total, task: taskVariance / total };
}

/**
 * Variances from latent-scale ICCs. Either side may be given as a variance
 * instead; the latent total is family + task + π²/3.
 */
export function variancesFromIccs(family: { icc?: number; variance?: number }, task: { icc?: number; variance?: number }) {
  const r = LOGISTIC_VARIANCE;
  if (family.icc !== undefined && task.icc !== undefined) {
    if (family.icc + task.icc >= 1) throw new Error('The family and task ICCs must sum to less than 1');
    const total = r / (1 - family.icc - task.icc);
    return { family: family.icc * total, task: task.icc * total };
  }
  if (family.icc !== undefined) {
    const t = task.variance!;
    return { family: family.icc * (t + r) / (1 - family.icc), task: t };
  }
  if (task.icc !== undefined) {
    const f = family.variance!;
    return { family: f, task: task.icc * (f + r) / (1 - task.icc) };
  }
  return { family: family.variance!, task: task.variance! };
}

// Numerical Recipes erfc: fractional error below 1.2e-7.
function erfc(x: number) {
  const z = Math.abs(x);
  const t = 1 / (1 + z / 2);
  const r = t * Math.exp(-z * z - 1.26551223 + t * (1.00002368 + t * (0.37409196 + t * (0.09678418 + t * (-0.18628806 +
    t * (0.27886807 + t * (-1.13520398 + t * (1.48851587 + t * (-0.82215223 + t * 0.17087277)))))))));
  return x >= 0 ? r : 2 - r;
}

export const normalCdf = (x: number) => erfc(-x / Math.SQRT2) / 2;

/** Inverse of the standard normal distribution (Acklam), refined by one Newton step. */
export function normalQuantile(p: number) {
  if (!(p > 0 && p < 1)) throw new Error('normalQuantile needs 0 < p < 1');
  const a = [-39.69683028665376, 220.9460984245205, -275.9285104469687, 138.357751867269, -30.66479806614716, 2.506628277459239];
  const b = [-54.47609879822406, 161.5858368580409, -155.6989798598866, 66.80131188771972, -13.28068155211881];
  const c = [-0.007784894002430293, -0.3223964580411365, -2.400758277161838, -2.549732539343734, 4.374664141464968, 2.938163982698783];
  const d = [0.007784695709041462, 0.3224671290700398, 2.445134137142996, 3.754408661907416];
  const lowTail = 0.02425;
  let x: number;
  if (p < lowTail) {
    const q = Math.sqrt(-2 * Math.log(p));
    x = (((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) / ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1);
  } else if (p > 1 - lowTail) {
    const q = Math.sqrt(-2 * Math.log(1 - p));
    x = -(((((c[0]! * q + c[1]!) * q + c[2]!) * q + c[3]!) * q + c[4]!) * q + c[5]!) / ((((d[0]! * q + d[1]!) * q + d[2]!) * q + d[3]!) * q + 1);
  } else {
    const q = p - 0.5;
    const r = q * q;
    x = (((((a[0]! * r + a[1]!) * r + a[2]!) * r + a[3]!) * r + a[4]!) * r + a[5]!) * q /
      (((((b[0]! * r + b[1]!) * r + b[2]!) * r + b[3]!) * r + b[4]!) * r + 1);
  }
  const e = normalCdf(x) - p;
  return x - e * Math.sqrt(2 * Math.PI) * Math.exp(x * x / 2);
}

export const round = (x: number, digits = 1) => Number(x.toFixed(digits));
