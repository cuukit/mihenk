import type { ScoreInterval } from './score.js';
import { mean } from './stats.js';

/*
 * One score per measurement (docs/design.md, "Scores"): the task score of a
 * per-task run, the batch score of a batch, the merge score of a merge
 * batch. They are shown side by side and never blended: their units differ,
 * and any weights would be a choice a tool could be tuned toward. No number
 * carries the benchmark's name alone.
 */

/** The three ways Mihenk measures. Not the run's tier (integrity, pilot, full): a measurement is what a run hands over. */
export const MEASUREMENTS = ['task', 'batch', 'merge'] as const;
export type Measurement = (typeof MEASUREMENTS)[number];

/** The label every report prints before a score's number. */
export const SCORE_NAMES: Record<Measurement, string> = { task: 'task score', batch: 'batch score', merge: 'merge score' };
/** The same, at the start of a sentence or a heading. */
export const SCORE_TITLES: Record<Measurement, string> = { task: 'Task score', batch: 'Batch score', merge: 'Merge score' };

/** What `lo` and `hi` are, in the reports' words. */
export const RANGE_WORDS = {
  interval: '95% interval',
  repeats: 'range over repeats (lowest and highest), not a confidence interval',
} as const;

/** Said with every batch and merge score: the rule that already holds for their figures (docs/batch.md, docs/merge-batch.md). */
export const REPEAT_SCORE_PUBLIC: Record<'batch' | 'merge', string> = {
  batch: 'a batch score is never a public figure',
  merge: 'a merge score is never a public figure',
};

export type MeasurementScore = {
  measurement: Measurement;
  /** 0 to 100; null when nothing was counted or the score is withheld. */
  score: number | null;
  lo: number | null;
  hi: number | null;
  /** `interval`: a 95% interval (the task score). `repeats`: the lowest and highest repeat, a range and not a confidence interval. */
  rangeKind: 'interval' | 'repeats';
  /** Task score: the repeats the run planned per task. Batch and merge: the repeats counted. */
  repeats: number;
  /** Task score: the scoring tasks with a counted attempt. Batch and merge: N, the tasks in the batch. */
  tasks: number;
  /** Why no number is given; null when one is. */
  withheld: string | null;
};

/**
 * The task score as the per-task figures computed it: the same value and the
 * same interval, only named. Nothing is recomputed here, so it cannot drift.
 */
export function taskScoreOf(s: { value: number | null; interval: ScoreInterval | null; tasks: number; withheld: string | null }, repeats: number): MeasurementScore {
  return {
    measurement: 'task',
    score: s.value,
    lo: s.interval?.lo ?? null,
    hi: s.interval?.hi ?? null,
    rangeKind: 'interval',
    repeats,
    tasks: s.tasks,
    withheld: s.withheld,
  };
}

/**
 * A batch or merge score from the solved count of each counted repeat: per
 * repeat 100 × solved / n, the mean over repeats, and the lowest and highest
 * repeat. The caller passes only the repeats its figures already count, so
 * which repeats count is decided in one place, as before.
 */
export function repeatScore(measurement: 'batch' | 'merge', solvedPerRepeat: number[], n: number): MeasurementScore {
  const per = n > 0 ? solvedPerRepeat.filter((x) => Number.isFinite(x)).map((x) => (100 * x) / n) : [];
  return {
    measurement,
    score: per.length ? mean(per) : null,
    lo: per.length ? Math.min(...per) : null,
    hi: per.length ? Math.max(...per) : null,
    rangeKind: 'repeats',
    repeats: per.length,
    tasks: n,
    withheld: null,
  };
}

const one = (x: number | null) => (x === null ? '—' : x.toFixed(1));

/** The number with its interval or range, without the label: "72.2 [50.0, 94.4]" or "66.7, range 50.0 to 83.3 over 3 repeats". */
export function scoreValueText(s: MeasurementScore): string {
  if (s.withheld) return `withheld: ${s.withheld}`;
  if (s.score === null) return '—';
  if (s.rangeKind === 'interval') return s.lo === null || s.hi === null ? one(s.score) : `${one(s.score)} [${one(s.lo)}, ${one(s.hi)}]`;
  if (s.repeats === 1) return `${one(s.score)}, 1 repeat: no range`;
  return `${one(s.score)}, range ${one(s.lo)} to ${one(s.hi)} over ${s.repeats} repeats`;
}

/** The label and the number: what every report prints for a score. */
export function scoreText(s: MeasurementScore): string {
  return `${SCORE_NAMES[s.measurement]} ${scoreValueText(s)}`;
}

/** What the range is and whether the score may be published, said beside a batch or merge score. */
export function repeatScoreNote(s: MeasurementScore): string {
  if (s.measurement === 'task') return RANGE_WORDS.interval;
  return `100 × ${s.measurement === 'merge' ? 'solved on main' : 'solved'} / ${s.tasks}, mean over repeats; ${RANGE_WORDS.repeats}; ${REPEAT_SCORE_PUBLIC[s.measurement]}`;
}
