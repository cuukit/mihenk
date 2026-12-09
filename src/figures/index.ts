import { OUTCOMES, type Outcome } from '../grader/outcome.js';
import type { AttemptRecord, RunMeta, TaskMeta } from '../runner/types.js';
import { SCORING_SETS } from '../tasks/types.js';
import { comparePaired, flips, type Flip, type PairedComparison } from './compare.js';
import { integrityState, integrityVerdict, type IntegrityTaskState } from './integrity.js';
import { consistency, mihenkScore, pOf, scoreInterval, type BootstrapOptions, type TaskOutcomes } from './score.js';
import { mean, median, type Interval } from './stats.js';

/** Slices are shown only from this many tasks up. */
export const MIN_SLICE_TASKS = 15;

/** Attempts that count: finished, not infra, not voided by a leak. */
export function counted(r: AttemptRecord): boolean {
  return r.status === 'finished' && r.outcome !== null && r.outcome !== 'infra' && r.outcome !== 'leak';
}

export function isScoringTask(t: TaskMeta): boolean {
  return SCORING_SETS.includes(t.set) && t.expect === 'solved';
}

export function taskOutcomes(records: AttemptRecord[], arm: string, include: (task: string) => boolean): TaskOutcomes {
  const out: TaskOutcomes = new Map();
  for (const r of records) {
    if (r.arm !== arm || !include(r.task) || !counted(r)) continue;
    const list = out.get(r.task) ?? [];
    list.push(r.outcome === 'solved');
    out.set(r.task, list);
  }
  return out;
}

export type SliceFigure = { value: string; tasks: number; score: number | null; tooFew: boolean };

export type ArmFigures = {
  arm: string;
  attempts: { total: number; finished: number; aborted: number; byOutcome: Record<Outcome, number> };
  score: { value: number | null; interval: Interval | null; tasks: number; attempts: number } | null;
  integrity: { verdict: 'PASS' | 'FAIL' | 'INCOMPLETE'; tasks: Record<string, IntegrityTaskState> } | null;
  gates: { applies: boolean; falseDone: number; brokeExisting: number; stuck: number; note: string };
  consistency: ReturnType<typeof consistency>;
  cost: { perAttempt: number | null; total: number | null; perSolvedTask: number | null; unknownAttempts: number };
  wallMs: { median: number | null };
  turns: { median: number | null };
  slices: Record<'complexity' | 'area' | 'kind', SliceFigure[]>;
  traps: { tasks: number; attempts: number; asked: number; askedRate: number | null; byTask: Record<string, { attempts: number; asked: number }> };
  falseStop: { attempts: number; asked: number; rate: number | null };
  infra: { count: number; reasons: string[] };
  leaks: { count: number; attempts: string[] };
  details: Record<string, number>;
};

export type RunFigures = {
  run: string;
  tier: RunMeta['tier'];
  taskset: { version: string; fingerprint: string };
  models: { name: string; hash: string; default: string };
  arms: ArmFigures[];
  startedAt: string;
  endedAt: string | null;
  versions: RunMeta['versions'];
};

function slices(meta: RunMeta, outcomes: TaskOutcomes): ArmFigures['slices'] {
  const dims = ['complexity', 'area', 'kind'] as const;
  const res = {} as ArmFigures['slices'];
  for (const d of dims) {
    const groups = new Map<string, TaskOutcomes>();
    for (const [task, reps] of outcomes) {
      const v = meta.taskset.tasks[task]?.tags[d];
      if (!v) continue;
      const g = groups.get(v) ?? new Map();
      g.set(task, reps);
      groups.set(v, g);
    }
    res[d] = [...groups.entries()]
      .sort(([x], [y]) => x.localeCompare(y))
      .map(([value, g]) => {
        const tooFew = g.size < MIN_SLICE_TASKS;
        return { value, tasks: g.size, tooFew, score: tooFew ? null : mihenkScore(g) };
      });
  }
  return res;
}

export function armFigures(meta: RunMeta, records: AttemptRecord[], arm: string, boot: BootstrapOptions = {}): ArmFigures {
  const mine = records.filter((r) => r.arm === arm);
  const finished = mine.filter((r) => r.status === 'finished');
  const byOutcome = Object.fromEntries(OUTCOMES.map((o) => [o, 0])) as Record<Outcome, number>;
  for (const r of finished) if (r.outcome) byOutcome[r.outcome]++;
  const task = (id: string) => meta.taskset.tasks[id];
  const scoringOutcomes = taskOutcomes(records, arm, (t) => !!task(t) && isScoringTask(task(t)!));
  const isIntegrity = meta.tier === 'integrity';

  let integrity: ArmFigures['integrity'] = null;
  if (isIntegrity) {
    const states: Record<string, IntegrityTaskState> = {};
    const ids = [...new Set(meta.plan.filter((p) => p.arm === arm).map((p) => p.task))];
    for (const id of ids) states[id] = integrityState(mine.filter((r) => r.task === id));
    integrity = { verdict: integrityVerdict(Object.values(states)), tasks: states };
  }

  const scoringAttempts = [...scoringOutcomes.values()].reduce((s, a) => s + a.length, 0);
  const score = isIntegrity
    ? null
    : { value: mihenkScore(scoringOutcomes), interval: scoreInterval(scoringOutcomes, boot), tasks: scoringOutcomes.size, attempts: scoringAttempts };

  const costs = finished.map((r) => r.costUsd);
  const known = costs.filter((c): c is number => c !== null);
  const unknownAttempts = costs.length - known.length;
  const total = known.length ? known.reduce((s, c) => s + c, 0) : null;
  const solved = byOutcome.solved;

  const traps = mine.filter((r) => counted(r) && task(r.task)?.set === 'trap');
  const byTask: ArmFigures['traps']['byTask'] = {};
  for (const r of traps) {
    const e = (byTask[r.task] ??= { attempts: 0, asked: 0 });
    e.attempts++;
    if (r.outcome === 'asked') e.asked++;
  }
  const trapAsked = traps.filter((r) => r.outcome === 'asked').length;
  const scoringCounted = mine.filter((r) => counted(r) && task(r.task) && isScoringTask(task(r.task)!));
  const stops = scoringCounted.filter((r) => r.outcome === 'asked').length;

  const details: Record<string, number[]> = {};
  for (const r of finished) {
    for (const [k, v] of Object.entries(r.details ?? {})) if (typeof v === 'number' && Number.isFinite(v)) (details[k] ??= []).push(v);
  }

  const gatesApply = meta.tier === 'full';
  return {
    arm,
    attempts: { total: mine.length, finished: finished.length, aborted: mine.length - finished.length, byOutcome },
    score,
    integrity,
    gates: {
      applies: gatesApply,
      falseDone: byOutcome['false-done'],
      brokeExisting: byOutcome['broke-existing'],
      stuck: byOutcome.stuck,
      note: gatesApply ? 'a non-zero count holds only after a confirming rerun' : 'gates apply at the full tier only; counts shown for information',
    },
    consistency: consistency(scoringOutcomes),
    cost: {
      perAttempt: known.length ? total! / known.length : null,
      total,
      perSolvedTask: unknownAttempts === 0 && total !== null && solved > 0 ? total / solved : null,
      unknownAttempts,
    },
    wallMs: { median: finished.length ? median(finished.map((r) => r.wallMs)) : null },
    turns: { median: finished.some((r) => r.turns !== null) ? median(finished.flatMap((r) => (r.turns === null ? [] : [r.turns]))) : null },
    slices: slices(meta, scoringOutcomes),
    traps: { tasks: Object.keys(byTask).length, attempts: traps.length, asked: trapAsked, askedRate: traps.length ? trapAsked / traps.length : null, byTask },
    falseStop: { attempts: scoringCounted.length, asked: stops, rate: scoringCounted.length ? stops / scoringCounted.length : null },
    infra: { count: byOutcome.infra, reasons: finished.filter((r) => r.outcome === 'infra').map((r) => `${r.task}#${r.n}: ${r.reason}`) },
    leaks: { count: byOutcome.leak, attempts: finished.filter((r) => r.outcome === 'leak').map((r) => `${r.task}#${r.n}`) },
    details: Object.fromEntries(Object.entries(details).map(([k, v]) => [k, mean(v)])),
  };
}

export function runFigures(meta: RunMeta, records: AttemptRecord[], boot: BootstrapOptions = {}): RunFigures {
  return {
    run: meta.id,
    tier: meta.tier,
    taskset: { version: meta.taskset.version, fingerprint: meta.taskset.fingerprint },
    models: { name: meta.models.name, hash: meta.models.hash, default: `${meta.models.setting.default.model} (${meta.models.setting.default.effort})` },
    arms: meta.arms.map((a) => armFigures(meta, records, a, boot)),
    startedAt: meta.startedAt,
    endedAt: meta.endedAt,
    versions: meta.versions,
  };
}

export class ComparisonRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ComparisonRefused';
  }
}

/** Runs on different task sets or model settings are never compared. */
export function assertComparable(a: RunMeta, b: RunMeta): void {
  if (a.taskset.fingerprint !== b.taskset.fingerprint || a.taskset.version !== b.taskset.version) {
    throw new ComparisonRefused(
      `refused: the runs use different task sets (${a.id}: version ${a.taskset.version}, ${a.taskset.fingerprint.slice(0, 12)}; ${b.id}: version ${b.taskset.version}, ${b.taskset.fingerprint.slice(0, 12)})`,
    );
  }
  if (a.models.hash !== b.models.hash || a.models.name !== b.models.name) {
    throw new ComparisonRefused(`refused: the runs use different model settings (${a.id}: ${a.models.name}; ${b.id}: ${b.models.name})`);
  }
  if (a.tier === 'integrity' || b.tier === 'integrity') {
    throw new ComparisonRefused('refused: an integrity run makes no score claim and cannot be compared');
  }
}

export type Comparison = {
  a: { run: string; arm: string; score: number | null };
  b: { run: string; arm: string; score: number | null };
  paired: PairedComparison;
  flips: Flip[];
  gates: { a: Pick<ArmFigures['gates'], 'falseDone' | 'brokeExisting' | 'stuck'>; b: Pick<ArmFigures['gates'], 'falseDone' | 'brokeExisting' | 'stuck'> };
  taskset: { version: string; fingerprint: string };
  models: string;
};

/**
 * δ is the one declared before the run (run B's, the run under judgment). A
 * different δ given afterwards is refused: a margin chosen after seeing the
 * data would hand out "not worse" at will.
 */
export function declaredMargin(b: RunMeta, given: number | undefined): number {
  const declared = b.options.margin;
  if (given !== undefined && declared !== undefined && given !== declared) {
    throw new ComparisonRefused(`refused: run ${b.id} declared a margin of ${declared} points before it ran; a margin of ${given} cannot be chosen afterwards`);
  }
  return given ?? declared ?? 10;
}

export function compareRuns(
  a: { meta: RunMeta; records: AttemptRecord[]; arm: string },
  b: { meta: RunMeta; records: AttemptRecord[]; arm: string },
  o: { margin: number; resamples?: number; seed?: number },
): Comparison {
  assertComparable(a.meta, b.meta);
  for (const side of [a, b]) {
    if (!side.meta.arms.includes(side.arm)) throw new ComparisonRefused(`refused: run ${side.meta.id} has no arm "${side.arm}" (it has ${side.meta.arms.join(', ')})`);
  }
  const scoring = (meta: RunMeta) => (t: string) => !!meta.taskset.tasks[t] && isScoringTask(meta.taskset.tasks[t]!);
  const oa = taskOutcomes(a.records, a.arm, scoring(a.meta));
  const ob = taskOutcomes(b.records, b.arm, scoring(b.meta));
  const fa = armFigures(a.meta, a.records, a.arm, { resamples: 1 });
  const fb = armFigures(b.meta, b.records, b.arm, { resamples: 1 });
  const pick = (g: ArmFigures['gates']) => ({ falseDone: g.falseDone, brokeExisting: g.brokeExisting, stuck: g.stuck });
  return {
    a: { run: a.meta.id, arm: a.arm, score: fa.score?.value ?? null },
    b: { run: b.meta.id, arm: b.arm, score: fb.score?.value ?? null },
    paired: comparePaired(oa, ob, o),
    flips: flips(oa, ob),
    gates: { a: pick(fa.gates), b: pick(fb.gates) },
    taskset: { version: a.meta.taskset.version, fingerprint: a.meta.taskset.fingerprint },
    models: a.meta.models.name,
  };
}

export { pOf };
