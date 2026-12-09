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
