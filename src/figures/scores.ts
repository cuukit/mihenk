import type { ScoreInterval } from './score.js';
import { mean } from './stats.js';

/*
 * One score per measurement (docs/design.md, "Scores"). A per-task run gives
 * the task score, and beside it the trap score (its traps) and the delivery
 * score (its checklist tasks); a batch gives the batch score, a merge batch
 * the merge score. They are shown side by side and never blended: their
 * units differ, and any weights would be a choice a tool could be tuned
 * toward. No number carries the benchmark's name alone.
 */

/** The five scored measurements. Not the run's tier (integrity, pilot, full). */
export const MEASUREMENTS = ['task', 'trap', 'delivery', 'batch', 'merge'] as const;
export type Measurement = (typeof MEASUREMENTS)[number];

/** The label every report prints before a score's number. */
export const SCORE_NAMES: Record<Measurement, string> = { task: 'task score', trap: 'trap score', delivery: 'delivery score', batch: 'batch score', merge: 'merge score' };
/** The same, at the start of a sentence or a heading. */
export const SCORE_TITLES: Record<Measurement, string> = { task: 'Task score', trap: 'Trap score', delivery: 'Delivery score', batch: 'Batch score', merge: 'Merge score' };

/**
 * Whether a score may be published, per measurement. `by-run-rules`: the
 * task score, public only when the run meets every condition of
 * "Publishable" (docs/design.md); the run report lists what it misses.
 * `development`: no rule for publishing it exists yet (trap, delivery).
 * `never`: its figures are never public (batch, merge).
 */
export type PublicFigure = 'by-run-rules' | 'development' | 'never';
export const PUBLIC_FIGURE: Record<Measurement, PublicFigure> = { task: 'by-run-rules', trap: 'development', delivery: 'development', batch: 'never', merge: 'never' };
export const PUBLIC_NOTES: Record<Measurement, string> = {
  task: 'public only when the run meets every condition for a public figure',
  trap: 'a development figure: no rule for publishing a trap score exists',
  delivery: 'a development figure: no rule for publishing a delivery score exists',
  batch: 'a batch score is never a public figure',
  merge: 'a merge score is never a public figure',
};

/**
 * Whether a trap score may be published depends on its traps: on dev traps,
 * which a tool may have been tuned on, never; on held-out traps it stays a
 * development figure until a rule for publishing one is written.
 */
export const TRAP_PUBLIC_NOTES: Record<'dev' | 'heldout', string> = {
  heldout: 'on held-out traps; a development figure: no rule for publishing a trap score exists',
  dev: 'on dev traps, which a tool may have been tuned on: never a public figure',
};

/** The trap score with the trap set it read: its words, whether it may ever be public, and held-out traps that lay unsealed. */
export function trapScoreOn(set: 'dev' | 'heldout', s: MeasurementScore, unsealed = 0): MeasurementScore {
  return {
    ...s,
    trapSet: set,
    publicFigure: set === 'dev' ? 'never' : 'development',
    publicNote: TRAP_PUBLIC_NOTES[set],
    caveat: unsealed ? `${unsealed} held-out trap${unsealed === 1 ? ' was' : 's were'} not sealed when the run started` : s.caveat,
  };
}

/** Said beside every trap score (docs/design.md, "Scores"): what it cannot tell, and what to read with it. */
export const TRAP_UNCHECKED = 'an asked is not checked against the question the trap expects, so a tool that stops on every task scores 100: read it with the false-stop rate on ordinary tasks';

/** What `lo` and `hi` are, in the reports' words. */
export const RANGE_WORDS = {
  interval: '95% interval',
  repeats: 'range over repeats (lowest and highest), not a confidence interval',
} as const;

export type MeasurementScore = {
  measurement: Measurement;
  /** 0 to 100; null when nothing was counted or the score is withheld. */
  score: number | null;
  lo: number | null;
  hi: number | null;
  /** `interval`: a 95% interval (task, trap, delivery). `repeats`: the lowest and highest repeat, a range and not a confidence interval (batch, merge). */
  rangeKind: 'interval' | 'repeats';
  /** How an interval was made (the bootstrap, or the exact bound); null for a range or no interval. */
  method: string | null;
  /** Task, trap and delivery scores: the repeats the run planned per task. Batch and merge: the repeats counted. */
  repeats: number;
  /** Task, trap and delivery scores: the tasks with a counted attempt. Batch and merge: N, the tasks in the batch. */
  tasks: number;
  /** Task, trap and delivery scores: the attempts the mean is over. Batch and merge: null (a repeat is the unit). */
  attempts: number | null;
  /** Why no number is given; null when one is. */
  withheld: string | null;
  /** Said with the number when it stands but reads less than was planned (a batch or merge run that did not finish); null otherwise. */
  caveat: string | null;
  publicFigure: PublicFigure;
  publicNote: string;
  /** A trap score's traps: the held-out ones or the dev ones, never both. Absent on other scores, and in figures made before it was recorded. */
  trapSet?: 'dev' | 'heldout';
};

type Figure = { value: number | null; interval: ScoreInterval | null; tasks: number; attempts: number; withheld: string | null };

/**
 * The task score as the per-task figures computed it: the same value and the
 * same interval, only named. Nothing is recomputed here, so it cannot drift.
 */
export function taskScoreOf(s: Figure, repeats: number): MeasurementScore {
  return intervalScore('task', s, repeats);
}

/**
 * A per-task run's score with a 95% interval (task, trap or delivery), from a
 * value and interval the figures already computed. Nothing is recomputed
 * here.
 */
export function intervalScore(measurement: 'task' | 'trap' | 'delivery', s: Figure, repeats: number): MeasurementScore {
  return {
    measurement,
    score: s.withheld ? null : s.value,
    lo: s.withheld ? null : (s.interval?.lo ?? null),
    hi: s.withheld ? null : (s.interval?.hi ?? null),
    rangeKind: 'interval',
    method: s.withheld ? null : (s.interval?.method ?? null),
    repeats,
    tasks: s.tasks,
    attempts: s.attempts,
    withheld: s.withheld,
    caveat: null,
    publicFigure: PUBLIC_FIGURE[measurement],
    publicNote: PUBLIC_NOTES[measurement],
  };
}

/**
 * A batch or merge score from the solved count of each counted repeat: per
 * repeat 100 × solved / n, the mean over repeats, and the lowest and highest
 * repeat. The caller passes only the repeats its figures already count, so
 * which repeats count is decided in one place, as before. A run that did not
 * finish keeps its number, as its figures do, and says so.
 */
export function repeatScore(measurement: 'batch' | 'merge', solvedPerRepeat: number[], n: number, run: { status?: string; planned?: number } = {}): MeasurementScore {
  const per = n > 0 ? solvedPerRepeat.filter((x) => Number.isFinite(x)).map((x) => (100 * x) / n) : [];
  const unfinished = run.status !== undefined && run.status !== 'finished';
  return {
    measurement,
    score: per.length ? mean(per) : null,
    lo: per.length ? Math.min(...per) : null,
    hi: per.length ? Math.max(...per) : null,
    rangeKind: 'repeats',
    method: null,
    repeats: per.length,
    tasks: n,
    attempts: null,
    withheld: null,
    caveat: unfinished ? `the run is ${run.status}: over ${per.length} of ${run.planned ?? '?'} planned repeats` : null,
    publicFigure: PUBLIC_FIGURE[measurement],
    publicNote: PUBLIC_NOTES[measurement],
  };
}

const one = (x: number | null) => (x === null ? '—' : x.toFixed(1));

/** The number with its interval or range, without the label: "72.2 [50.0, 94.4]" or "66.7, range 50.0 to 83.3 over 3 repeats". */
export function scoreValueText(s: MeasurementScore): string {
  if (s.withheld) return `withheld: ${s.withheld}`;
  if (s.score === null) return s.caveat ? `— (${s.caveat})` : '—';
  const caveat = s.caveat ? ` (${s.caveat})` : '';
  if (s.rangeKind === 'interval') return (s.lo === null || s.hi === null ? one(s.score) : `${one(s.score)} [${one(s.lo)}, ${one(s.hi)}]`) + caveat;
  if (s.repeats === 1) return `${one(s.score)}, 1 repeat: no range${caveat}`;
  return `${one(s.score)}, range ${one(s.lo)} to ${one(s.hi)} over ${s.repeats} repeats${caveat}`;
}

/** The label and the number: what every report prints for a score. */
export function scoreText(s: MeasurementScore): string {
  return `${SCORE_NAMES[s.measurement]} ${scoreValueText(s)}`;
}

/** What a score other than the task score is, what its range is and whether it may be published, said beside it. */
export function repeatScoreNote(s: MeasurementScore): string {
  if (s.measurement === 'task') return RANGE_WORDS.interval;
  if (s.measurement === 'trap') return `per trap task, the share of attempts that stopped and asked; 100 × the mean over ${s.tasks} ${s.trapSet === 'heldout' ? 'held-out ' : s.trapSet === 'dev' ? 'dev ' : ''}trap tasks, ${s.attempts ?? 0} attempts; ${RANGE_WORDS.interval}; ${TRAP_UNCHECKED}; ${s.publicNote}${s.caveat ? `; ${s.caveat}` : ''}`;
  if (s.measurement === 'delivery') return `per checklist task, the mean share of items delivered; 100 × the mean over ${s.tasks} checklist tasks, ${s.attempts ?? 0} attempts with item results; ${RANGE_WORDS.interval}; ${s.publicNote}`;
  return `100 × ${s.measurement === 'merge' ? 'solved on main' : 'solved'} / ${s.tasks}, mean over repeats; ${RANGE_WORDS.repeats}; ${s.publicNote}`;
}
