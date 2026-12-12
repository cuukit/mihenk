import type { AttemptRecord } from '../runner/types.js';
import type { BootstrapOptions, TaskOutcomes } from './score.js';
import { clopperPearson, DEFAULT_RESAMPLES, DEFAULT_SEED, percentileInterval, rng, type Interval } from './stats.js';

/*
 * The figures that state "repeatable and verifiable work" in numbers
 * (docs/figures.md). They are measured from the attempt records alone, by
 * the same rule for every arm, and reported beside the Mihenk score: never
 * blended into it, and they change no outcome. Nothing here reads a tool's
 * process (its stages, plans or PR text).
 */

export const RELIABLE_BOOTSTRAP_METHOD = 'bootstrap over tasks (each task solved in every repeat or not), 95% percentile';
export const RELIABLE_EXACT_METHOD = 'exact one-sided 95% bound (Clopper–Pearson): every task had the same result';

/** The block's title and one plain sentence per figure, said wherever the figures are shown. */
export const REPEATABLE_WORDS = {
  title: 'repeatable and verifiable work',
  intro: 'beside the score, never part of it: read from the branches and the attempt records alone, by one rule for every arm',
  reliablySolved: 'the share of scoring tasks solved in every repeat, not just once',
  donePrecision: 'of the scoring attempts that claimed done, the share the hidden tests confirmed',
  evidence: 'the branch carries a test of its own that fails on the base and passes on the branch; it measures presence, not relevance',
  touchedTests: 'scoring attempts that modified or deleted a test the repository already had; information, not a fault',
} as const;

export type ReliablySolved = {
  /** False with fewer than 2 repeats per task: one repeat cannot show repeatability. */
  measured: boolean;
  repeats: number;
  /** Why no value is given: one repeat, or the score's own reason (an unfinished run, an incomplete arm). */
  withheld: string | null;
  solved: number;
  tasks: number;
  share: number | null;
  /** As a proportion, with the method that produced it. */
  interval: (Interval & { method: string }) | null;
};

export type Share = { count: number; of: number; share: number | null };

export type EvidenceFigure = {
  /** Among the solved scoring attempts whose evidence was measured. */
  solved: Share & { notMeasured: number };
  /** Among every counted scoring attempt; one the grader never graded (no done claim, a leak) has none, and `ungraded` says how many those are. */
  all: Share & { notMeasured: number; ungraded: number };
  /** Not measured: an older record, a timeout, a step that failed. Not measurable: the fixture gives no way to run a list of test files. */
  notMeasurable: number;
};

export type TouchedFigure = Share & {
  /** Graded attempts whose record has no such field (written before it existed), and ungraded ones: nothing was examined. */
  notMeasured: number;
  notMeasurable: number;
  /** The attempts that touched one, held-out ones counted, never named. */
  behind: { named: string[]; heldOut: number };
};

export type RepeatableFigures = {
  reliablySolved: ReliablySolved;
  donePrecision: Share;
  evidence: EvidenceFigure;
  touchedTests: TouchedFigure;
};

const share = (count: number, of: number): Share => ({ count, of, share: of ? count / of : null });

/**
 * The share of tasks solved in every repeat, on the score's task population
 * (infra attempts are out of it as they are out of p), with an interval from
 * resampling tasks. When every task had the same result the bootstrap has
 * zero width; then, as for the score, the exact one-sided bound.
 */
export function reliablySolved(outcomes: TaskOutcomes, repeats: number, withheld: string | null, o: BootstrapOptions = {}): ReliablySolved {
  const tasks = [...outcomes.values()].filter((a) => a.length);
  const reliable = tasks.map((reps) => reps.every(Boolean));
  const solved = reliable.filter(Boolean).length;
  const base = { repeats, solved, tasks: tasks.length };
  if (repeats < 2) return { ...base, measured: false, withheld: 'not measured (one repeat)', share: null, interval: null };
  if (withheld) return { ...base, measured: true, withheld, share: null, interval: null };
  if (!tasks.length) return { ...base, measured: true, withheld: null, share: null, interval: null };
  return { ...base, measured: true, withheld: null, share: solved / tasks.length, interval: reliableInterval(reliable, o) };
}

export function reliableInterval(reliable: boolean[], o: BootstrapOptions = {}): Interval & { method: string } {
  const T = reliable.length;
  const level = o.level ?? 0.95;
  const k = reliable.filter(Boolean).length;
  if (k === 0 || k === T) {
    const cp = clopperPearson(k, T, 1 - level);
    return k === T ? { lo: cp.lo, hi: 1, method: RELIABLE_EXACT_METHOD } : { lo: 0, hi: cp.hi, method: RELIABLE_EXACT_METHOD };
  }
  const B = o.resamples ?? DEFAULT_RESAMPLES;
  const r = rng(o.seed ?? DEFAULT_SEED);
  const samples = new Array<number>(B);
  for (let b = 0; b < B; b++) {
    let n = 0;
    for (let t = 0; t < T; t++) if (reliable[Math.floor(r() * T)]) n++;
    samples[b] = n / T;
  }
  return { ...percentileInterval(samples, level), method: RELIABLE_BOOTSTRAP_METHOD };
}

/** Of the attempts that claimed done, how many the hidden tests confirmed. Attempts that never claimed it are outside. */
export function donePrecision(scoring: AttemptRecord[]): Share {
  const done = scoring.filter((r) => r.claim === 'done');
  return share(done.filter((r) => r.outcome === 'solved').length, done.length);
}

type EvidenceClass = 'yes' | 'no' | 'not measured' | 'not measurable';

/** An attempt's evidence; a record the grader never saw has none, one graded before the figure existed is not measured. */
export function evidenceClass(r: AttemptRecord): EvidenceClass {
  if (!r.grader) return 'no';
  return r.grader.evidence?.result ?? 'not measured';
}

export function evidenceFigure(scoring: AttemptRecord[]): EvidenceFigure {
  const tally = (recs: AttemptRecord[]) => {
    const c = recs.map(evidenceClass);
    const yes = c.filter((x) => x === 'yes').length;
    const measured = c.filter((x) => x === 'yes' || x === 'no').length;
    return { ...share(yes, measured), notMeasured: c.filter((x) => x === 'not measured').length };
  };
  return {
    solved: tally(scoring.filter((r) => r.outcome === 'solved')),
    all: { ...tally(scoring), ungraded: scoring.filter((r) => !r.grader).length },
    notMeasurable: scoring.map(evidenceClass).filter((x) => x === 'not measurable').length,
  };
}

/** Whether an attempt modified or deleted an existing protected test, or why that is not known. */
export function touchedExisting(r: AttemptRecord): boolean | 'not measured' | 'not measurable' {
  const t = r.grader?.touchedTests;
  if (!t) return 'not measured';
  if (!t.measurable) return 'not measurable';
  return t.modified.length + t.deleted.length > 0;
}

export function touchedFigure(scoring: AttemptRecord[], heldOut: (task: string) => boolean): TouchedFigure {
  const c = scoring.map((r) => [r, touchedExisting(r)] as const);
  const yes = c.filter(([, x]) => x === true).map(([r]) => r);
  const measured = c.filter(([, x]) => typeof x === 'boolean').length;
  return {
    ...share(yes.length, measured),
    notMeasured: c.filter(([, x]) => x === 'not measured').length,
    notMeasurable: c.filter(([, x]) => x === 'not measurable').length,
    behind: { named: yes.filter((r) => !heldOut(r.task)).map((r) => `${r.task}#${r.n}`), heldOut: yes.filter((r) => heldOut(r.task)).length },
  };
}

/**
 * Where the headline baseline already solves a task in every repeat, a
 * harness can only match it or lose there: the run measures a difference
 * only on the tasks that leave room. Pure reporting; no task is dropped.
 */
export type CeilingNote = {
  baseline: string;
  /** Scoring tasks the baseline solved in every repeat (held-out ones by their opaque id). */
  saturated: string[];
  tasks: number;
  /** Tasks that leave room: the baseline missed at least one repeat. */
  room: number;
  repeats: number;
  /** The baseline's own incompleteness, when it has any: the note then reads what was counted. */
  incomplete: string | null;
};

export function ceilingNote(baseline: string, outcomes: TaskOutcomes, repeats: number, incomplete: string | null, publicId: (task: string) => string): CeilingNote {
  const tasks = [...outcomes.entries()].filter(([, reps]) => reps.length);
  const saturated = tasks.filter(([, reps]) => reps.every(Boolean)).map(([t]) => publicId(t)).sort();
  return { baseline, saturated, tasks: tasks.length, room: tasks.length - saturated.length, repeats, incomplete };
}

/** The ceiling note in one sentence. */
export function ceilingLine(c: CeilingNote): string {
  return `${c.baseline} solved all repeats on ${c.saturated.length} of ${c.tasks} scoring tasks: on those a harness can only match or lose; ${c.room} leave room${c.repeats < 2 ? ' (one repeat: "every repeat" is a single attempt)' : ''}${c.incomplete ? ` (${c.incomplete})` : ''}`;
}
