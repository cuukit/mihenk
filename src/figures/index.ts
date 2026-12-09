import { OUTCOMES, type Outcome } from '../grader/outcome.js';
import type { AttemptRecord, RunMeta, TaskMeta } from '../runner/types.js';
import { SCORING_SETS } from '../tasks/types.js';
import { comparePaired, flips, type Flip, type PairedComparison } from './compare.js';
import type { HistoryFigures } from './history.js';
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

/** `attempts` and `solved` are the raw counts, shown in place of a score when there are too few tasks. */
export type SliceFigure = { value: string; tasks: number; attempts: number; solved: number; score: number | null; tooFew: boolean };

/** The arms a tool is measured against; lift is reported against the first. */
export const BASELINE_ARMS = ['claude-code/strong', 'claude-code/naive'] as const;

export type TokenUsage = { model: string; attempts: number; input: number; output: number; cacheCreate: number; cacheRead: number };

/** The attempts behind a gate count; held-out attempts are counted, never named. */
export type GateAttempts = { named: string[]; heldOut: number };

/**
 * One attempt as the report shows it. `detail` is null for a held-out task:
 * only aggregates of that set are read.
 */
export type AttemptRow = {
  task: string;
  title: string | null;
  set: TaskMeta['set'] | null;
  tags: TaskMeta['tags'] | null;
  arm: string;
  n: number;
  status: AttemptRecord['status'];
  outcome: Outcome | null;
  costUsd: number | null;
  wallMs: number;
  turns: number | null;
  models: string[];
  detail: { claim: AttemptRecord['claim']; reason: string; question: string | null; error: string | null; graderTail: string | null } | null;
};

export type ModelRan = { model: string; arms: string[]; attempts: number; inSetting: boolean };

export type ArmFigures = {
  arm: string;
  attempts: { total: number; finished: number; aborted: number; byOutcome: Record<Outcome, number> };
  score: { value: number | null; interval: Interval | null; tasks: number; attempts: number } | null;
  integrity: { verdict: 'PASS' | 'FAIL' | 'INCOMPLETE'; tasks: Record<string, IntegrityTaskState> } | null;
  gates: {
    applies: boolean;
    falseDone: number;
    brokeExisting: number;
    stuck: number;
    note: string;
    behind: { falseDone: GateAttempts; brokeExisting: GateAttempts; stuck: GateAttempts };
  };
  consistency: ReturnType<typeof consistency>;
  cost: { perAttempt: number | null; total: number | null; perSolvedTask: number | null; unknownAttempts: number };
  wallMs: { median: number | null };
  turns: { median: number | null };
  slices: Record<'complexity' | 'area' | 'kind', SliceFigure[]>;
  traps: { tasks: number; attempts: number; asked: number; askedRate: number | null; byTask: Record<string, { attempts: number; asked: number }> };
  falseStop: { attempts: number; asked: number; rate: number | null };
  infra: { count: number; reasons: string[] };
  leaks: { count: number; attempts: string[] };
  /** Means of the numeric figures the tool reported; a nested object of numbers flattens to `key.sub`. */
  details: Record<string, number>;
  usage: TokenUsage[];
  heldOut: { tasks: number; attempts: number; byOutcome: Record<Outcome, number> };
};

/** Arm B against baseline A on the same tasks, with the run's declared margin. */
export type LiftFigure = { arm: string; baseline: string; paired: PairedComparison };

/** What a number needs beside it to be read: the conditions of its run. */
export type RunHeader = {
  run: string;
  tier: RunMeta['tier'];
  status: RunMeta['status'];
  taskset: { version: string; fingerprint: string };
  /** `pinned` is every model the setting names; `ran` what the attempts' usage shows. */
  models: { name: string; hash: string; default: string; pinned: string[]; ran: ModelRan[]; stray: string[] };
  startedAt: string;
  endedAt: string | null;
  versions: RunMeta['versions'];
  machine: RunMeta['machine'];
  repeats: number;
  margin: number;
};

export type RunFigures = RunHeader & {
  /** The arm under test: the first that is not a baseline. */
  headline: string;
  arms: ArmFigures[];
  lift: LiftFigure[];
  attempts: AttemptRow[];
  history?: HistoryFigures;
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
        const reps = [...g.values()].flat();
        return { value, tasks: g.size, attempts: reps.length, solved: reps.filter(Boolean).length, tooFew, score: tooFew ? null : mihenkScore(g) };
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
    for (const [k, v] of Object.entries(r.details ?? {})) {
      if (typeof v === 'number' && Number.isFinite(v)) (details[k] ??= []).push(v);
      else if (v && typeof v === 'object' && !Array.isArray(v)) {
        for (const [sub, x] of Object.entries(v)) if (typeof x === 'number' && Number.isFinite(x)) (details[`${k}.${sub}`] ??= []).push(x);
      }
    }
  }

  const heldOutTask = (id: string) => task(id)?.set === 'heldout';
  const behind = (o: Outcome): GateAttempts => {
    const recs = finished.filter((r) => r.outcome === o);
    return { named: recs.filter((r) => !heldOutTask(r.task)).map((r) => `${r.task}#${r.n}`), heldOut: recs.filter((r) => heldOutTask(r.task)).length };
  };
  const heldOutRecs = finished.filter((r) => heldOutTask(r.task));
  const heldOutByOutcome = Object.fromEntries(OUTCOMES.map((o) => [o, heldOutRecs.filter((r) => r.outcome === o).length])) as Record<Outcome, number>;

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
      behind: { falseDone: behind('false-done'), brokeExisting: behind('broke-existing'), stuck: behind('stuck') },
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
    usage: tokenUsage(finished),
    heldOut: { tasks: new Set(heldOutRecs.map((r) => r.task)).size, attempts: heldOutRecs.length, byOutcome: heldOutByOutcome },
  };
}

function tokenUsage(records: AttemptRecord[]): TokenUsage[] {
  const by = new Map<string, TokenUsage>();
  for (const r of records) {
    for (const m of new Set(r.usage.map((u) => u.model))) {
      const e = by.get(m) ?? { model: m, attempts: 0, input: 0, output: 0, cacheCreate: 0, cacheRead: 0 };
      e.attempts++;
      by.set(m, e);
    }
    for (const u of r.usage) {
      const e = by.get(u.model)!;
      e.input += u.input;
      e.output += u.output;
      e.cacheCreate += u.cacheCreate;
      e.cacheRead += u.cacheRead;
    }
  }
  return [...by.values()].sort((a, b) => a.model.localeCompare(b.model));
}

/** Every model the setting pins, for the default and for each role. */
export function pinnedModels(meta: RunMeta): string[] {
  const s = meta.models.setting;
  return [...new Set([s.default.model, ...Object.values(s.roles ?? {}).map((c) => c.model)])].sort();
}

/**
 * The models the attempts actually used. One outside the setting is a stray:
 * the tool chose a model of its own, so the run no longer measures only the
 * setting it names.
 */
export function modelsRan(meta: RunMeta, records: AttemptRecord[]): ModelRan[] {
  const pinned = new Set(pinnedModels(meta));
  const by = new Map<string, { arms: Set<string>; attempts: number }>();
  for (const r of records) {
    for (const m of new Set(r.usage.map((u) => u.model))) {
      const e = by.get(m) ?? { arms: new Set<string>(), attempts: 0 };
      e.arms.add(r.arm);
      e.attempts++;
      by.set(m, e);
    }
  }
  return [...by.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([model, e]) => ({ model, arms: [...e.arms].sort(), attempts: e.attempts, inSetting: pinned.has(model) }));
}

export function runHeader(meta: RunMeta, records: AttemptRecord[]): RunHeader {
  const ran = modelsRan(meta, records);
  return {
    run: meta.id,
    tier: meta.tier,
    status: meta.status,
    taskset: { version: meta.taskset.version, fingerprint: meta.taskset.fingerprint },
    models: {
      name: meta.models.name,
      hash: meta.models.hash,
      default: `${meta.models.setting.default.model} (${meta.models.setting.default.effort})`,
      pinned: pinnedModels(meta),
      ran,
      stray: ran.filter((m) => !m.inSetting).map((m) => m.model),
    },
    startedAt: meta.startedAt,
    endedAt: meta.endedAt,
    versions: meta.versions,
    machine: meta.machine,
    repeats: meta.options.repeats,
    margin: meta.options.margin,
  };
}

const isBaseline = (arm: string) => (BASELINE_ARMS as readonly string[]).includes(arm);

export function headlineArm(arms: string[]): string {
  return arms.find((a) => !isBaseline(a)) ?? arms[0] ?? '';
}

/**
 * Each arm under test against each baseline the run holds, paired on the
 * scoring tasks with the margin the run declared. `naive` is also set against
 * `strong`, which shows what the prompt alone buys.
 */
export function liftFigures(meta: RunMeta, records: AttemptRecord[], boot: BootstrapOptions = {}): LiftFigure[] {
  if (meta.tier === 'integrity') return [];
  const scoring = (t: string) => !!meta.taskset.tasks[t] && isScoringTask(meta.taskset.tasks[t]!);
  const out: LiftFigure[] = [];
  for (const baseline of BASELINE_ARMS) {
    if (!meta.arms.includes(baseline)) continue;
    const base = taskOutcomes(records, baseline, scoring);
    for (const arm of meta.arms) {
      if (arm === baseline || isBaseline(arm)) continue;
      out.push({ arm, baseline, paired: comparePaired(base, taskOutcomes(records, arm, scoring), { margin: meta.options.margin, ...boot }) });
    }
  }
  return out;
}

export const attemptKey = (r: { task: string; arm: string; n: number }): string => `${r.task}\0${r.arm}\0${r.n}`;

/** The rows of the task table; a held-out attempt carries no detail at all. */
export function attemptRows(meta: RunMeta, records: AttemptRecord[], graderTails?: Map<string, string>): AttemptRow[] {
  return records.map((r) => {
    const t = meta.taskset.tasks[r.task];
    return {
      task: r.task,
      title: t?.title ?? null,
      set: t?.set ?? null,
      tags: t?.tags ?? null,
      arm: r.arm,
      n: r.n,
      status: r.status,
      outcome: r.outcome,
      costUsd: r.costUsd,
      wallMs: r.wallMs,
      turns: r.turns,
      models: [...new Set(r.usage.map((u) => u.model))].sort(),
      detail:
        t?.set === 'heldout'
          ? null
          : { claim: r.claim, reason: r.reason, question: r.question ?? null, error: r.error ?? null, graderTail: graderTails?.get(attemptKey(r)) ?? null },
    };
  });
}

export function runFigures(
  meta: RunMeta,
  records: AttemptRecord[],
  boot: BootstrapOptions = {},
  extra: { graderTails?: Map<string, string>; history?: HistoryFigures } = {},
): RunFigures {
  return {
    ...runHeader(meta, records),
    headline: headlineArm(meta.arms),
    arms: meta.arms.map((a) => armFigures(meta, records, a, boot)),
    lift: liftFigures(meta, records, boot),
    attempts: attemptRows(meta, records, extra.graderTails),
    ...(extra.history ? { history: extra.history } : {}),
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

/** A task's p on each side; a held-out task is counted in the page, never listed. */
export type TaskChange = { task: string; heldOut: boolean; attemptsA: number; attemptsB: number; pA: number; pB: number; difference: number };

export type Comparison = {
  headers: { a: RunHeader; b: RunHeader };
  tasks: TaskChange[];
  a: { run: string; arm: string; score: number | null };
  b: { run: string; arm: string; score: number | null };
  paired: PairedComparison;
  flips: (Flip & { heldOut: boolean })[];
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
  const tasks: TaskChange[] = [];
  for (const [task, ra] of oa) {
    const rb = ob.get(task);
    if (!ra.length || !rb?.length) continue;
    const pA = pOf(ra);
    const pB = pOf(rb);
    tasks.push({ task, heldOut: b.meta.taskset.tasks[task]?.set === 'heldout', attemptsA: ra.length, attemptsB: rb.length, pA, pB, difference: 100 * (pB - pA) });
  }
  return {
    headers: { a: runHeader(a.meta, a.records), b: runHeader(b.meta, b.records) },
    tasks: tasks.sort((x, y) => x.difference - y.difference || x.task.localeCompare(y.task)),
    a: { run: a.meta.id, arm: a.arm, score: fa.score?.value ?? null },
    b: { run: b.meta.id, arm: b.arm, score: fb.score?.value ?? null },
    paired: comparePaired(oa, ob, o),
    flips: flips(oa, ob).map((f) => ({ ...f, heldOut: b.meta.taskset.tasks[f.task]?.set === 'heldout' })),
    gates: { a: pick(fa.gates), b: pick(fb.gates) },
    taskset: { version: a.meta.taskset.version, fingerprint: a.meta.taskset.fingerprint },
    models: a.meta.models.name,
  };
}

export { pOf };
