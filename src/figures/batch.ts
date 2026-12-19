import { BATCH_HEADLINE_ARMS, type BatchRecord } from '../runner/batch.js';
import { protocolOf, supersededBanner } from '../runner/protocol.js';
import type { RunMeta } from '../runner/types.js';
import { repeatScore, type MeasurementScore } from './scores.js';
import { DEFAULT_RESAMPLES, DEFAULT_SEED, mean, percentileInterval, rng, type Interval } from './stats.js';

/*
 * A batch run's figures (docs/batch.md), per arm, over its repeats. An
 * interval is given only with at least MIN_REPEATS_FOR_INTERVAL repeats;
 * below that the raw value of each repeat is shown and nothing is averaged
 * into a claim. Solved-of-N is the headline batch figure and is never
 * blended with anything else.
 */

export const MIN_REPEATS_FOR_INTERVAL = 3;

/** The figures of a batch, in the order the reports show them. */
export const BATCH_FIGURES = [
  'solved',
  'delivered',
  'undelivered',
  'donePrecision',
  'wallMs',
  'timeToFirstSolvedMs',
  'solvedPerHour',
  'personReplies',
  'personOnlyOpen',
  'interference',
  'costUsd',
  'costPerSolvedUsd',
  'peakParallelism',
] as const;
export type BatchFigureKey = (typeof BATCH_FIGURES)[number];

export const BATCH_FIGURE_WORDS: Record<BatchFigureKey, string> = {
  solved: 'solved, of N (hidden tests)',
  delivered: 'delivered: a branch and a done claim, of N',
  undelivered: 'undelivered: no branch or no claim, of N',
  donePrecision: 'done precision: of the done claims, the share solved',
  wallMs: 'wall time: t0 to the last task settled',
  timeToFirstSolvedMs: 'time to the first solved task',
  solvedPerHour: 'solved per hour of wall time',
  personReplies: 'person actions: standing replies given',
  personOnlyOpen: 'person actions: person-only questions left open',
  interference: "interference: a task's branch in another task's repository",
  costUsd: 'cost of the batch',
  costPerSolvedUsd: 'cost per solved task',
  peakParallelism: 'peak parallelism: tasks in progress at once',
};

export type BatchFigure = {
  /** One value per repeat, in repeat order; null where the repeat has none (no done claim, nothing solved, not measurable). */
  values: (number | null)[];
  /** The mean over the repeats that have a value; null with none. */
  mean: number | null;
  /** A 95% percentile bootstrap over the repeats, only with MIN_REPEATS_FOR_INTERVAL or more repeats that have a value. */
  interval: Interval | null;
};

export type BatchArmFigures = {
  arm: string;
  /** The label of a reference arm, shown with every figure of it; null for a headline arm. */
  reference: string | null;
  headline: boolean;
  repeats: number;
  n: number;
  figures: Record<BatchFigureKey, BatchFigure>;
  /** The batch score (src/figures/scores.ts): 100 × solved / N per counted repeat, the mean, and the range over repeats. */
  measurementScore: MeasurementScore;
  endedBy: BatchRecord['endedBy'][];
  parallelismNote: string;
  /** Lonca's concurrency as the batch ran it (the config writes none: Lonca's default). */
  concurrency?: unknown;
  /** Repeats that could not be handed over (infra), with why. */
  infra: string[];
};

export type BatchRunFigures = {
  run: string;
  batch: string;
  batchRules: number;
  protocol: number;
  /** The banner a run of a superseded protocol carries first (docs/protocol.md); null under the current one. */
  superseded: string | null;
  tasks: string[];
  models: string;
  budget: { minutes: number; usd?: number };
  startedAt: string;
  status: RunMeta['status'];
  machine: RunMeta['machine'];
  /** The headline pair, in order; never a reference arm. */
  headline: string[];
  arms: BatchArmFigures[];
  limits: string[];
};

/** Said with every batch report (docs/batch.md, "Known limits"). */
export const BATCH_LIMITS = [
  "One machine: the batch's repositories run their test suites on the same CPUs at once, so every wall time is this machine's.",
  "The one-session baseline's parallelism is whatever stock Claude Code does by itself; Mihenk never tells it to work in parallel.",
  "The fanout reference hands the baseline Mihenk's own orchestration (N sessions at once): a script, not a product, never a headline.",
  'A batch figure is never a public figure, and a batch\'s per-task results never enter a per-task score.',
];

function valueOf(r: BatchRecord, k: BatchFigureKey): number | null {
  switch (k) {
    case 'solved':
      return r.solved;
    case 'delivered':
      return r.delivered;
    case 'undelivered':
      return r.undelivered;
    case 'donePrecision':
      return r.donePrecision;
    case 'wallMs':
      return r.wallMs;
    case 'timeToFirstSolvedMs':
      return r.timeToFirstSolvedMs;
    case 'solvedPerHour':
      return r.solvedPerHour;
    case 'personReplies':
      return r.personActions.replies;
    case 'personOnlyOpen':
      return r.personActions.personOnlyOpen;
    case 'interference':
      return r.interference.length;
    case 'costUsd':
      return r.cost.totalUsd;
    case 'costPerSolvedUsd':
      return r.cost.perSolvedUsd;
    case 'peakParallelism':
      return r.peakParallelism;
  }
}

/** The figure over repeats: the raw values, their mean, and an interval only with enough repeats. */
export function figureOver(values: (number | null)[], o: { seed?: number; resamples?: number } = {}): BatchFigure {
  const xs = values.filter((x): x is number => x !== null && Number.isFinite(x));
  const m = xs.length ? mean(xs) : null;
  if (xs.length < MIN_REPEATS_FOR_INTERVAL) return { values, mean: m, interval: null };
  const draw = rng(o.seed ?? DEFAULT_SEED);
  const B = o.resamples ?? DEFAULT_RESAMPLES;
  const means: number[] = [];
  for (let b = 0; b < B; b++) {
    let s = 0;
    for (let i = 0; i < xs.length; i++) s += xs[Math.floor(draw() * xs.length)]!;
    means.push(s / xs.length);
  }
  return { values, mean: m, interval: percentileInterval(means) };
}

export function batchFigures(meta: RunMeta, records: BatchRecord[], o: { seed?: number; resamples?: number } = {}): BatchRunFigures {
  if (!meta.batch) throw new Error(`run ${meta.id} is not a batch run`);
  const done = records.filter((r) => r.status === 'finished');
  const arms: BatchArmFigures[] = meta.arms.map((arm) => {
    const mine = done.filter((r) => r.arm === arm).sort((a, b) => a.repeat - b.repeat);
    const scored = mine.filter((r) => r.endedBy !== 'infra');
    const figures = Object.fromEntries(BATCH_FIGURES.map((k) => [k, figureOver(scored.map((r) => valueOf(r, k)), o)])) as Record<BatchFigureKey, BatchFigure>;
    const reference = mine.find((r) => r.reference)?.reference ?? null;
    const concurrency = mine.map((r) => r.details?.concurrency).find((c) => c !== undefined);
    return {
      arm,
      reference,
      headline: !reference && BATCH_HEADLINE_ARMS.includes(arm),
      repeats: scored.length,
      n: meta.batch!.tasks.length,
      figures,
      measurementScore: repeatScore('batch', scored.map((r) => r.solved), meta.batch!.tasks.length, { status: meta.status, planned: meta.options.repeats }),
      endedBy: mine.map((r) => r.endedBy),
      parallelismNote: mine[0]?.parallelismNote ?? '',
      ...(concurrency !== undefined ? { concurrency } : {}),
      infra: mine.filter((r) => r.endedBy === 'infra').map((r) => `repeat ${r.repeat}: ${r.infra ?? 'infra'}`),
    };
  });
  return {
    run: meta.id,
    batch: meta.batch.name,
    batchRules: meta.batch.batchRules,
    protocol: protocolOf(meta),
    superseded: supersededBanner(protocolOf(meta)),
    tasks: meta.batch.tasks,
    models: meta.models.name,
    budget: meta.batch.budget,
    startedAt: meta.startedAt,
    status: meta.status,
    machine: meta.machine,
    headline: arms.filter((a) => a.headline).map((a) => a.arm),
    arms,
    limits: BATCH_LIMITS,
  };
}

export class BatchComparisonRefused extends Error {
  override name = 'BatchComparisonRefused';
}

/**
 * Two batch runs side by side, or a refusal: a batch run is compared only
 * with a batch run of the same batch rules, the same ordered task list and
 * the same model setting. No verdict is given: the figures are shown.
 */
export function compareBatchRuns(a: { meta: RunMeta; records: BatchRecord[] }, b: { meta: RunMeta; records: BatchRecord[] }, o: { seed?: number; resamples?: number } = {}): { a: BatchRunFigures; b: BatchRunFigures } {
  const ma = a.meta.batch;
  const mb = b.meta.batch;
  if (!ma || !mb) throw new BatchComparisonRefused(`refused: ${!ma ? a.meta.id : b.meta.id} is not a batch run; a batch run is compared only with a batch run (docs/batch.md)`);
  const diffs: string[] = [];
  if (ma.batchRules !== mb.batchRules) diffs.push(`the batch rules differ (${ma.batchRules} and ${mb.batchRules})`);
  if (ma.tasks.join('\n') !== mb.tasks.join('\n')) diffs.push(`the task lists differ (${ma.tasks.join(', ')} and ${mb.tasks.join(', ')})`);
  if (a.meta.models.name !== b.meta.models.name || a.meta.models.hash !== b.meta.models.hash) diffs.push(`the model settings differ (${a.meta.models.name} and ${b.meta.models.name})`);
  if (protocolOf(a.meta) !== protocolOf(b.meta)) diffs.push(`the protocols differ (${protocolOf(a.meta)} and ${protocolOf(b.meta)})`);
  if (diffs.length) throw new BatchComparisonRefused(`refused: ${diffs.join('; ')}`);
  return { a: batchFigures(a.meta, a.records, o), b: batchFigures(b.meta, b.records, o) };
}
