/** A small seeded generator (mulberry32): the same seed, the same interval. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function mean(xs: number[]): number {
  if (!xs.length) return NaN;
  let s = 0;
  for (const x of xs) s += x;
  return s / xs.length;
}

/** Linear-interpolated quantile (type 7) of a sorted array. */
export function quantileSorted(sorted: number[], q: number): number {
  if (!sorted.length) return NaN;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const hi = Math.ceil(pos);
  return sorted[lo]! + (sorted[hi]! - sorted[lo]!) * (pos - lo);
}

export function median(xs: number[]): number {
  return quantileSorted([...xs].sort((a, b) => a - b), 0.5);
}

export const DEFAULT_RESAMPLES = 10_000;
export const DEFAULT_SEED = 20261210;

export type Interval = { lo: number; hi: number };

export function percentileInterval(samples: number[], level = 0.95): Interval {
  const s = [...samples].sort((a, b) => a - b);
  const tail = (1 - level) / 2;
  return { lo: quantileSorted(s, tail), hi: quantileSorted(s, 1 - tail) };
}

function logChoose(n: number, k: number): number {
  let s = 0;
  for (let i = 1; i <= k; i++) s += Math.log(n - k + i) - Math.log(i);
  return s;
}

/** P(X ≤ k) for X ~ Binomial(n, p), summed in log space so large n stays exact enough. */
export function binomialCdf(k: number, n: number, p: number): number {
  if (k < 0) return 0;
  if (k >= n) return 1;
  if (p <= 0) return 1;
  if (p >= 1) return 0;
  let s = 0;
  for (let i = 0; i <= k; i++) s += Math.exp(logChoose(n, i) + i * Math.log(p) + (n - i) * Math.log(1 - p));
  return Math.min(1, s);
}

/** The p in [0, 1] where a monotone decreasing f crosses `target`, by bisection. */
function solveDecreasing(f: (p: number) => number, target: number): number {
  let lo = 0;
  let hi = 1;
  for (let i = 0; i < 200; i++) {
    const mid = (lo + hi) / 2;
    if (f(mid) > target) lo = mid;
    else hi = mid;
  }
  return (lo + hi) / 2;
}

/**
 * Clopper–Pearson bounds for x successes in n trials, as proportions. `tail`
 * is the probability left outside each bound: (1 − level) / 2 for a two-sided
 * interval, 1 − level for a one-sided one.
 */
export function clopperPearson(x: number, n: number, tail: number): Interval {
  if (n <= 0 || x < 0 || x > n) throw new Error(`clopperPearson: ${x} of ${n} is not a count`);
  // lower: P(X ≥ x; p) = tail, i.e. 1 − P(X ≤ x − 1; p) = tail; P(X ≤ x − 1; p) falls as p rises
  const lo = x === 0 ? 0 : solveDecreasing((p) => binomialCdf(x - 1, n, p), 1 - tail);
  // upper: P(X ≤ x; p) = tail
  const hi = x === n ? 1 : solveDecreasing((p) => binomialCdf(x, n, p), tail);
  return { lo, hi };
}
