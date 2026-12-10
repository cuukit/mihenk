import { pOf, resampledP, type TaskOutcomes } from './score.js';
import { DEFAULT_RESAMPLES, DEFAULT_SEED, mean, percentileInterval, rng, type Interval } from './stats.js';

export type Verdict = 'better' | 'not worse' | 'worse' | 'inconclusive';

/**
 * Below this many paired scoring tasks no verdict is given: the bootstrap
 * over a handful of tasks is too narrow to trust, and a verdict would be
 * handed out by the small sample, not by the data. The difference and its
 * interval are still shown, as descriptive figures.
 */
export const MIN_PAIRED_TASKS = 20;

export const PAIRED_METHOD = 'two-level bootstrap (tasks, then repeats within each task on both sides), 95% percentile';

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
  /** Tasks with counted attempts on both sides. */
  tasks: number;
  /** Tasks both sides planned where one side has no counted attempt: they make the comparison incomplete. */
  missing: number;
  /** mean over tasks of (pB − pA), in points */
  difference: number | null;
  interval: Interval | null;
  method: string;
  margin: number;
  verdict: Verdict;
  /** Why no verdict was given although the interval exists; empty when the verdict stands. */
  reasons: string[];
  /** True when the figures are shown without a verdict: read them as a description only. */
  descriptive: boolean;
};

/**
 * Paired on the tasks both sides planned: the per-task difference in p, with
 * a two-level bootstrap interval (resample tasks, then each side's repeats
 * within the task), the same scheme as the score's.
 *
 * A task present on both sides with no counted attempt on one of them is not
 * dropped: it makes the comparison incomplete, and an incomplete comparison
 * gives no verdict. `blocked` carries reasons the caller already knows (a run
 * unfinished, a subset, an arm incomplete).
 */
export function comparePaired(
  a: TaskOutcomes,
  b: TaskOutcomes,
  o: { margin: number; resamples?: number; seed?: number; blocked?: string[] },
): PairedComparison {
  const pairs: [boolean[], boolean[]][] = [];
  let missing = 0;
  for (const [task, ra] of a) {
    const rb = b.get(task);
    if (!rb) continue;
    if (!ra.length || !rb.length) {
      missing++;
      continue;
    }
    pairs.push([ra, rb]);
  }
  const reasons = [...(o.blocked ?? [])];
  if (missing) reasons.push(`incomplete: ${missing} paired task(s) have no counted attempt on one side`);
  const base = { missing, method: PAIRED_METHOD, margin: o.margin };
  if (!pairs.length) {
    reasons.push('no task has counted attempts on both sides');
    return { ...base, tasks: 0, difference: null, interval: null, verdict: 'inconclusive', reasons, descriptive: true };
  }
  const ds = pairs.map(([ra, rb]) => 100 * (pOf(rb) - pOf(ra)));
  const B = o.resamples ?? DEFAULT_RESAMPLES;
  const r = rng(o.seed ?? DEFAULT_SEED);
  const samples = new Array<number>(B);
  for (let i = 0; i < B; i++) {
    let s = 0;
    for (let t = 0; t < pairs.length; t++) {
      const [ra, rb] = pairs[Math.floor(r() * pairs.length)]!;
      s += resampledP(rb, r) - resampledP(ra, r);
    }
    samples[i] = (100 * s) / pairs.length;
  }
  const interval = percentileInterval(samples);
  if (pairs.length < MIN_PAIRED_TASKS) reasons.push(`too few tasks: ${pairs.length} paired, a verdict needs at least ${MIN_PAIRED_TASKS}`);
  if (interval.hi - interval.lo === 0 || ds.every((d) => d === ds[0])) {
    reasons.push('zero-width interval: every paired difference is the same, so the interval measures nothing');
  }
  const verdict = reasons.length ? 'inconclusive' : verdictOf(interval, o.margin);
  return { ...base, tasks: pairs.length, difference: mean(ds), interval, verdict, reasons, descriptive: reasons.length > 0 };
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
