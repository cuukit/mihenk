import { pOf, type TaskOutcomes } from './score.js';
import { DEFAULT_RESAMPLES, DEFAULT_SEED, mean, percentileInterval, rng, type Interval } from './stats.js';

export type Verdict = 'better' | 'not worse' | 'worse' | 'inconclusive';

/**
 * The verdict on the interval of B − A in points, with margin δ.
 * Where the design's rules overlap (an interval wholly below 0 but above −δ),
 * "worse" wins over "not worse": a difference that is established is not
 * waved through by a margin. "better" is checked first.
 */
export function verdictOf(ci: Interval, margin: number): Verdict {
  if (ci.lo > 0) return 'better';
  if (ci.hi < 0) return 'worse';
  if (ci.lo > -margin) return 'not worse';
  return 'inconclusive';
}

export type PairedComparison = {
  tasks: number;
  /** mean over tasks of (pB − pA), in points */
  difference: number | null;
  interval: Interval | null;
  margin: number;
  verdict: Verdict;
};

/**
 * Paired on the tasks both sides attempted: the per-task difference in p,
 * with a bootstrap interval over tasks.
 */
export function comparePaired(
  a: TaskOutcomes,
  b: TaskOutcomes,
  o: { margin: number; resamples?: number; seed?: number },
): PairedComparison {
  const ds: number[] = [];
  for (const [task, ra] of a) {
    const rb = b.get(task);
    if (!ra.length || !rb?.length) continue;
    ds.push(100 * (pOf(rb) - pOf(ra)));
  }
  if (!ds.length) return { tasks: 0, difference: null, interval: null, margin: o.margin, verdict: 'inconclusive' };
  const B = o.resamples ?? DEFAULT_RESAMPLES;
  const r = rng(o.seed ?? DEFAULT_SEED);
  const samples = new Array<number>(B);
  for (let i = 0; i < B; i++) {
    let s = 0;
    for (let t = 0; t < ds.length; t++) s += ds[Math.floor(r() * ds.length)]!;
    samples[i] = s / ds.length;
  }
  const interval = percentileInterval(samples);
  return { tasks: ds.length, difference: mean(ds), interval, margin: o.margin, verdict: verdictOf(interval, o.margin) };
}

export type Flip = { task: string; repeatsA: number; repeatsB: number; confirmed: boolean };

/**
 * Tasks that went from every repeat solved in A to none in B. A flip is
 * confirmed only when both sides ran at least `confirmAt` repeats.
 */
export function flips(a: TaskOutcomes, b: TaskOutcomes, confirmAt = 5): Flip[] {
  const out: Flip[] = [];
  for (const [task, ra] of a) {
    const rb = b.get(task);
    if (!ra.length || !rb?.length) continue;
    if (ra.every(Boolean) && rb.every((x) => !x)) {
      out.push({ task, repeatsA: ra.length, repeatsB: rb.length, confirmed: ra.length >= confirmAt && rb.length >= confirmAt });
    }
  }
  return out;
}
