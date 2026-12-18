import { clopperPearson, DEFAULT_RESAMPLES, DEFAULT_SEED, mean, percentileInterval, rng, type Interval } from './stats.js';

/** Per task, the solved/not of each counted attempt (repeats). */
export type TaskOutcomes = Map<string, boolean[]>;

export function pOf(attempts: boolean[]): number {
  return attempts.length ? attempts.filter(Boolean).length / attempts.length : NaN;
}

/** The task score: 100 × mean over tasks of p = solved / attempts. Tasks with no attempt are left out. */
export function taskScore(outcomes: TaskOutcomes): number | null {
  const ps = [...outcomes.values()].filter((a) => a.length).map(pOf);
  return ps.length ? 100 * mean(ps) : null;
}

export type BootstrapOptions = { resamples?: number; seed?: number; level?: number };

export const BOOTSTRAP_METHOD = 'two-level bootstrap (tasks, then repeats within each task), 95% percentile';
export const EXACT_METHOD = 'exact one-sided 95% bound on the task-level rate (Clopper–Pearson): every task had the same all-or-nothing result';

/** The interval and the method that produced it, so a reader knows which kind of bound it is. */
export type ScoreInterval = Interval & { method: string };

/**
 * Two-level bootstrap: resample tasks with replacement, then each sampled
 * task's repeats with replacement, and take the score. 95% percentile interval.
 *
 * When every task was solved on every repeat (or on none), every resample is
 * the same and the bootstrap gives a zero-width interval that claims a
 * certainty the data cannot carry. Then the bound is the exact one-sided
 * Clopper–Pearson bound on the share of tasks solved: 17 of 17 reads
 * [83.8, 100], not [100, 100].
 */
export function scoreInterval(outcomes: TaskOutcomes, o: BootstrapOptions = {}): ScoreInterval | null {
  const tasks = [...outcomes.values()].filter((a) => a.length);
  if (!tasks.length) return null;
  const T = tasks.length;
  const level = o.level ?? 0.95;
  const allSolved = tasks.every((reps) => reps.every(Boolean));
  const noneSolved = tasks.every((reps) => reps.every((x) => !x));
  if (allSolved || noneSolved) {
    const cp = clopperPearson(allSolved ? T : 0, T, 1 - level);
    return allSolved ? { lo: 100 * cp.lo, hi: 100, method: EXACT_METHOD } : { lo: 0, hi: 100 * cp.hi, method: EXACT_METHOD };
  }
  const B = o.resamples ?? DEFAULT_RESAMPLES;
  const r = rng(o.seed ?? DEFAULT_SEED);
  const samples = new Array<number>(B);
  for (let b = 0; b < B; b++) {
    let sum = 0;
    for (let t = 0; t < T; t++) sum += resampledP(tasks[Math.floor(r() * T)]!, r);
    samples[b] = (100 * sum) / T;
  }
  return { ...percentileInterval(samples, level), method: BOOTSTRAP_METHOD };
}

/** One task's p after resampling its repeats with replacement. */
export function resampledP(reps: boolean[], r: () => number): number {
  let solved = 0;
  for (let k = 0; k < reps.length; k++) if (reps[Math.floor(r() * reps.length)]) solved++;
  return solved / reps.length;
}

/** The distribution of p over tasks and the share of tasks with mixed outcomes. */
export function consistency(outcomes: TaskOutcomes): {
  tasks: number;
  allSolved: number;
  noneSolved: number;
  mixed: number;
  mixedShare: number | null;
  histogram: { p: string; tasks: number }[];
} {
  const ps = [...outcomes.values()].filter((a) => a.length).map(pOf);
  const bins = [
    { p: '0', test: (p: number) => p === 0 },
    { p: '(0, 0.25]', test: (p: number) => p > 0 && p <= 0.25 },
    { p: '(0.25, 0.5]', test: (p: number) => p > 0.25 && p <= 0.5 },
    { p: '(0.5, 0.75]', test: (p: number) => p > 0.5 && p <= 0.75 },
    { p: '(0.75, 1)', test: (p: number) => p > 0.75 && p < 1 },
    { p: '1', test: (p: number) => p === 1 },
  ];
  const mixed = ps.filter((p) => p > 0 && p < 1).length;
  return {
    tasks: ps.length,
    allSolved: ps.filter((p) => p === 1).length,
    noneSolved: ps.filter((p) => p === 0).length,
    mixed,
    mixedShare: ps.length ? mixed / ps.length : null,
    histogram: bins.map((b) => ({ p: b.p, tasks: ps.filter(b.test).length })),
  };
}
