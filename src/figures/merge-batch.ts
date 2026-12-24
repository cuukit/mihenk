import { MERGE_HEADLINE_ARMS, type MergeBatchRecord } from '../merge/run.js';
import { protocolOf, supersededBanner } from '../runner/protocol.js';
import type { RunMeta } from '../runner/types.js';
import { repeatScore, type MeasurementScore } from './scores.js';
import { DEFAULT_RESAMPLES, DEFAULT_SEED, mean, percentileInterval, rng, type Interval } from './stats.js';

/*
 * A merge batch run's figures (docs/merge-batch.md, "Figures"), per arm,
 * over its repeats: raw values below MIN_REPEATS_FOR_INTERVAL repeats, a mean
 * and its interval from there on. Solved on main of N is the headline and is
 * never blended with anything else.
 */

const MIN_REPEATS_FOR_INTERVAL = 3;

/** The doc's table, in its order. */
export const MERGE_FIGURES = [
  'solvedOnMain',
  'mainGreen',
  'merged',
  'leftOpen',
  'undelivered',
  'wallMs',
  'personReplies',
  'personOnlyOpen',
  'costUsd',
  'costPerSolvedUsd',
  'conflictsMet',
  'conflictsMerged',
] as const;
/** What a person can do with the final main (docs/merge-batch.md, "App delivery"); shown after main green, only for a batch with journeys. */
export const DELIVERY_FIGURES = ['appStarts', 'journeysWorked'] as const;
export type MergeFigureKey = (typeof MERGE_FIGURES)[number] | (typeof DELIVERY_FIGURES)[number];

export const MERGE_FIGURE_WORDS: Record<MergeFigureKey, string> = {
  solvedOnMain: 'solved on main, of N',
  mainGreen: "main green: the repository's own tests pass on the final main",
  appStarts: 'the app starts on the final main',
  journeysWorked: 'journeys that work on the final main, of M',
  merged: 'merged, of N: pull requests merged',
  leftOpen: 'left open, of N: pull requests open at the end',
  undelivered: 'undelivered, of N: no pull request',
  wallMs: 'wall time from t0',
  personReplies: 'person actions: standing replies given',
  personOnlyOpen: 'person actions: person-only questions left open',
  costUsd: 'cost of the batch',
  costPerSolvedUsd: 'cost per solved task',
  conflictsMet: 'conflicts met: pull requests conflicting at least once',
  conflictsMerged: 'conflicts met: of those, ended merged',
};

export type MergeFigure = {
  /** One value per repeat, in repeat order; null where the repeat has none (nothing solved, main not graded). */
  values: (number | null)[];
  /** The mean over the repeats that have a value; null with none. */
  mean: number | null;
  /** A 95% percentile bootstrap over the repeats, only with MIN_REPEATS_FOR_INTERVAL or more repeats that have a value. */
  interval: Interval | null;
};

export type MergeArmFigures = {
  arm: string;
  reference: string | null;
  headline: boolean;
  repeats: number;
  n: number;
  figures: Record<(typeof MERGE_FIGURES)[number], MergeFigure> & Partial<Record<(typeof DELIVERY_FIGURES)[number], MergeFigure>>;
  /** Only on a batch with journeys: how many there are, and per repeat what each did. */
  journeys?: { of: number; repeats: { repeat: number; journeys: { id: string; works: boolean | null; reason: string }[] }[] };
  /** The merge score (src/figures/scores.ts): 100 × solved on main / N per counted repeat, the mean, and the range over repeats. */
  measurementScore: MeasurementScore;
  endedBy: MergeBatchRecord['endedBy'][];
  /** Per repeat: each task's outcome, in the batch's order. */
  outcomes: { repeat: number; tasks: { task: string; outcome: string | null; pr: number | null }[] }[];
  /** Per repeat: pushes to main the remote refused, commits on main the world did not make, and what the state says that git or the ledger contradict. */
  integrity: { repeat: number; refusedPushes: number; foreignOnMain: string[]; worldTampered: string[] }[];
  /** Repeats kept out of the means, with why: main or the world was reached past the rule. Their outcomes stand as graded. */
  excluded: string[];
  infra: string[];
};

export type MergeRunFigures = {
  run: string;
  mergeBatch: string;
  mergeRules: number;
  protocol: number;
  /** The banner a run of a superseded protocol carries first (docs/protocol.md); null under the current one. */
  superseded: string | null;
  tasks: string[];
  models: string;
  budget: { minutes: number; usd?: number };
  startedAt: string;
  status: RunMeta['status'];
  headline: string[];
  arms: MergeArmFigures[];
  limits: string[];
};

/** Said with every merge batch report (docs/merge-batch.md, "Limits"). */
export const MERGE_LIMITS = [
  'The world merges without review or CI: a broken pull request reaches main and may break later work; that is counted (main green, and the hidden tests of the tasks it broke), not prevented.',
  'Synthetic tasks, one repository: a merge batch is a pilot figure and never a public one, and its results never enter a per-task score.',
  'Merge order is the tool\'s: two runs can end with different, equally correct trees.',
  "Lonca learns of a merge by polling the stand-in gh; that wait is Lonca's own and is inside its wall time.",
  "The fanout reference hands the baseline Mihenk's own orchestration (N sessions at once): a script, not a product, never a headline.",
];

/** Said after them when the batch has journeys. */
const JOURNEY_LIMITS = [
  'A journey expects only what the issues or the untouched app state, and each crosses several issues: one issue missing or broken can fail more than one journey, so journeys and tasks are two counts of one main, never added up.',
  'The app runs on its development server and in one browser (Chromium): a production build and other browsers are not tried.',
];

/** The figures a report shows for an arm: conflicts only when some repeat met one, delivery only for a batch with journeys. */
export function shownFigures(a: MergeArmFigures): MergeFigureKey[] {
  const met = a.figures.conflictsMet.values.some((x) => !!x);
  const base = MERGE_FIGURES.filter((k) => met || (k !== 'conflictsMet' && k !== 'conflictsMerged'));
  return a.journeys ? base.flatMap((k): MergeFigureKey[] => (k === 'mainGreen' ? [k, ...DELIVERY_FIGURES] : [k])) : base;
}

function valueOf(r: MergeBatchRecord, k: MergeFigureKey): number | null {
  switch (k) {
    case 'solvedOnMain':
      return r.solvedOnMain;
    case 'mainGreen':
      return r.mainGreen === null ? null : r.mainGreen ? 1 : 0;
    case 'appStarts':
      return r.journeys?.appStarts === undefined || r.journeys.appStarts === null ? null : r.journeys.appStarts ? 1 : 0;
    case 'journeysWorked':
      return r.journeys?.worked ?? null;
    case 'merged':
      return r.merged;
    case 'leftOpen':
      return r.leftOpen;
    case 'undelivered':
      return r.undelivered;
    case 'wallMs':
      return r.wallMs;
    case 'personReplies':
      return r.personActions.replies;
    case 'personOnlyOpen':
      return r.personActions.personOnlyOpen;
    case 'costUsd':
      return r.cost.totalUsd;
    case 'costPerSolvedUsd':
      return r.cost.perSolvedUsd;
    case 'conflictsMet':
      return r.conflictsMet.prs;
    case 'conflictsMerged':
      return r.conflictsMet.merged;
  }
}

/** The figure over repeats: the raw values, their mean, and an interval only with enough repeats. */
function figureOver(values: (number | null)[], o: { seed?: number; resamples?: number }): MergeFigure {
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

export function mergeBatchFigures(meta: RunMeta, records: MergeBatchRecord[], o: { seed?: number; resamples?: number } = {}): MergeRunFigures {
  if (!meta.mergeBatch) throw new Error(`run ${meta.id} is not a merge batch run`);
  const done = records.filter((r) => r.status === 'finished');
  const arms: MergeArmFigures[] = meta.arms.map((arm) => {
    const mine = done.filter((r) => r.arm === arm).sort((a, b) => a.repeat - b.repeat);
    // counted, never silently: a repeat whose main or world was reached past the rule is shown, and kept out of the means
    const compromised = (r: MergeBatchRecord) => (r.foreignOnMain?.length ?? 0) > 0 || (r.worldTampered?.length ?? 0) > 0;
    const scored = mine.filter((r) => r.endedBy !== 'infra' && !compromised(r));
    const walks = meta.mergeBatch!.journeys?.walks;
    const keys: readonly MergeFigureKey[] = walks ? [...MERGE_FIGURES, ...DELIVERY_FIGURES] : MERGE_FIGURES;
    const figures = Object.fromEntries(keys.map((k) => [k, figureOver(scored.map((r) => valueOf(r, k)), o)])) as MergeArmFigures['figures'];
    const reference = mine.find((r) => r.reference)?.reference ?? null;
    return {
      arm,
      reference,
      headline: !reference && MERGE_HEADLINE_ARMS.includes(arm),
      repeats: scored.length,
      n: meta.mergeBatch!.tasks.length,
      figures,
      ...(walks ? { journeys: { of: walks.length, repeats: mine.map((r) => ({ repeat: r.repeat, journeys: (r.journeys?.each ?? []).map(({ id, works, reason }) => ({ id, works, reason })) })) } } : {}),
      measurementScore: repeatScore(scored.map((r) => r.solvedOnMain), meta.mergeBatch!.tasks.length, { status: meta.status, planned: meta.options.repeats }),
      endedBy: mine.map((r) => r.endedBy),
      outcomes: mine.map((r) => ({ repeat: r.repeat, tasks: r.perTask.map((t) => ({ task: t.task, outcome: t.outcome, pr: t.pr?.number ?? null })) })),
      integrity: mine.map((r) => ({ repeat: r.repeat, refusedPushes: r.refusedPushes, foreignOnMain: r.foreignOnMain ?? [], worldTampered: r.worldTampered ?? [] })),
      excluded: mine
        .filter((r) => r.endedBy !== 'infra' && compromised(r))
        .map((r) => `repeat ${r.repeat}: ${[r.foreignOnMain?.length ? `${r.foreignOnMain.length} commit${r.foreignOnMain.length === 1 ? '' : 's'} on main the world did not make` : '', ...(r.worldTampered ?? [])].filter(Boolean).join('; ')}`),
      infra: mine.filter((r) => r.endedBy === 'infra').map((r) => `repeat ${r.repeat}: ${r.infra ?? 'infra'}`),
    };
  });
  return {
    run: meta.id,
    mergeBatch: meta.mergeBatch.name,
    mergeRules: meta.mergeBatch.mergeRules,
    protocol: protocolOf(meta),
    superseded: supersededBanner(protocolOf(meta)),
    tasks: meta.mergeBatch.tasks,
    models: meta.models.name,
    budget: meta.mergeBatch.budget,
    startedAt: meta.startedAt,
    status: meta.status,
    headline: arms.filter((a) => a.headline).map((a) => a.arm),
    arms,
    limits: meta.mergeBatch.journeys ? [...MERGE_LIMITS, ...JOURNEY_LIMITS] : MERGE_LIMITS,
  };
}
