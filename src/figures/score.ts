import { DEFAULT_RESAMPLES, DEFAULT_SEED, mean, percentileInterval, rng, type Interval } from './stats.js';

/** Per task, the solved/not of each counted attempt (repeats). */
export type TaskOutcomes = Map<string, boolean[]>;

export function pOf(attempts: boolean[]): number {
  return attempts.length ? attempts.filter(Boolean).length / attempts.length : NaN;
}

/** 100 × mean over tasks of p = solved / attempts. Tasks with no attempt are left out. */
export function mihenkScore(outcomes: TaskOutcomes): number | null {
  const ps = [...outcomes.values()].filter((a) => a.length).map(pOf);
  return ps.length ? 100 * mean(ps) : null;
}

export type BootstrapOptions = { resamples?: number; seed?: number; level?: number };

/**
 * Two-level bootstrap: resample tasks with replacement, then each sampled
 * task's repeats with replacement, and take the score. 95% percentile interval.
 */
export function scoreInterval(outcomes: TaskOutcomes, o: BootstrapOptions = {}): Interval | null {
  const tasks = [...outcomes.values()].filter((a) => a.length);
  if (!tasks.length) return null;
  const B = o.resamples ?? DEFAULT_RESAMPLES;
  const r = rng(o.seed ?? DEFAULT_SEED);
  const samples = new Array<number>(B);
  const T = tasks.length;
  for (let b = 0; b < B; b++) {
    let sum = 0;
    for (let t = 0; t < T; t++) {
      const reps = tasks[Math.floor(r() * T)]!;
      let solved = 0;
      for (let k = 0; k < reps.length; k++) if (reps[Math.floor(r() * reps.length)]) solved++;
      sum += solved / reps.length;
    }
    samples[b] = (100 * sum) / T;
  }
  return percentileInterval(samples, o.level ?? 0.95);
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
