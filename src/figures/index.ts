import { OUTCOMES, type Outcome } from '../grader/outcome.js';
import type { AttemptRecord, ProfileInfo, ProfileSeen, ProfileSummary, RunMeta, TaskMeta, TaskSource } from '../runner/types.js';
import { budgetMatchedFor, fairnessLines } from './budget.js';
import { counted, headlinePredicate, headlineTrack, isScoringTask, trackOf } from './counted.js';
import type { Track } from '../tasks/types.js';
import { comparePaired, flips, type Flip, type PairedComparison } from './compare.js';
import type { HistoryFigures } from './history.js';
import { integrityLabel, integrityRetried, integrityState, integrityVerdict, type IntegrityTaskState } from './integrity.js';
import { consistency, mihenkScore, pOf, scoreInterval, type BootstrapOptions, type ScoreInterval, type TaskOutcomes } from './score.js';
import { mean, median } from './stats.js';

export { counted, headlinePredicate, headlineTrack, isScoringTask, trackOf };

/** Slices are shown only from this many tasks up. */
export const MIN_SLICE_TASKS = 15;

export const SLICE_DIMS = ['complexity', 'area', 'kind', 'source'] as const;
export type SliceDim = (typeof SLICE_DIMS)[number];

/**
 * Per task, solved or not for each counted attempt. `planned` seeds every task
 * the run planned, so a task whose attempts were all infra is present with no
 * attempts instead of vanishing.
 */
export function taskOutcomes(records: AttemptRecord[], arm: string, include: (task: string) => boolean, planned: Iterable<string> = []): TaskOutcomes {
  const out: TaskOutcomes = new Map();
  for (const t of planned) if (include(t)) out.set(t, []);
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

export type TokenUsage = { model: string; attempts: number; input: number; output: number; cacheCreate: number; cacheCreate1h: number; cacheRead: number };

/**
 * Whether every planned scoring attempt of an arm has a counted outcome.
 * An infra attempt is not the tool's doing and stays out of p, but it leaves
 * the run incomplete until `--retry-infra` replaces it.
 */
export type Completeness = { planned: number; counted: number; complete: boolean; label: string | null };

export const COST_DEFINITION =
  'Cost per solved task: for each scoring task, the mean cost of its counted attempts, summed over the scoring tasks and divided by the number of tasks expected to be solved (the sum of p); with equal repeats this is the scoring cost divided by the solved scoring attempts. Traps and infra attempts are reported on their own lines and never folded in.';

export type CostLine = { attempts: number; total: number | null; unknownAttempts: number };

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
  /** synthetic or real; a real task's provenance (none for a held-out task); a gate red at base. */
  track: Track;
  source: TaskSource | null;
  gateRedAtBase: boolean;
  detail: { claim: AttemptRecord['claim']; reason: string; question: string | null; error: string | null; graderTail: string | null } | null;
};

/** The words for an arm whose trap and false-stop figures are not measured. */
export const NOT_MEASURED = 'not measured: this arm is not told it may ask';

/** Said with the questions: nothing compares an `asked` with the question a trap expects. */
export const QUESTIONS_UNCHECKED =
  'An asked on a trap is not checked against the question the trap expects: the questions below are for a person to judge.';

/** A question a tool stopped with. Held-out tasks are never listed: only their count is shown. */
export type QuestionRow = { task: string; arm: string; n: number; set: TaskMeta['set'] | null; outcome: Outcome | null; text: string };

export type ModelRan = { model: string; arms: string[]; attempts: number; inSetting: boolean };

export type ArmFigures = {
  arm: string;
  attempts: { total: number; finished: number; aborted: number; byOutcome: Record<Outcome, number> };
  /** On the headline track's scoring tasks: the real ones when the run has any (`track`). */
  score: ({ value: number | null; interval: ScoreInterval | null; tasks: number; attempts: number; track: Track } & Completeness) | null;
  /** The other track's scoring tasks, as a line of their own (synthetic ones beside a real headline); null when the run has none. */
  otherTrack: { track: Track; value: number | null; interval: ScoreInterval | null; tasks: number; attempts: number } | null;
  integrity: { verdict: 'PASS' | 'FAIL' | 'INCOMPLETE'; label: string; retried: string[]; tasks: Record<string, IntegrityTaskState> } | null;
  gates: {
    applies: boolean;
    falseDone: number;
    brokeExisting: number;
    stuck: number;
    note: string;
    behind: { falseDone: GateAttempts; brokeExisting: GateAttempts; stuck: GateAttempts };
  };
  consistency: ReturnType<typeof consistency>;
  cost: {
    /** Counted attempts on scoring tasks: the figures a comparison may read. */
    scoring: CostLine & { perAttempt: number | null; perSolvedTask: number | null };
    traps: CostLine;
    /** Infra attempts and every earlier infra try kept on disk. */
    infra: CostLine;
    /** Every finished attempt and earlier try, whatever its set or outcome. */
    all: CostLine & { perAttempt: number | null };
    definition: string;
    /** Where the adapter's token counts came from (`details.usageSource`), as reported. */
    usageSources: string[];
  };
  wallMs: { median: number | null };
  turns: { median: number | null };
  /** By tag, and by source (real or synthetic), over every scoring task. */
  slices: Record<SliceDim, SliceFigure[]>;
  /**
   * Trap and false-stop figures mean something only for an arm told it may
   * stop and ask (every attempt reports `details.mayAsk: true`); for any
   * other arm `measured` is false and the rates are null (docs/fairness.md).
   */
  traps: {
    measured: boolean;
    tasks: number;
    attempts: number;
    asked: number;
    askedRate: number | null;
    byTask: Record<string, { attempts: number; asked: number }>;
    byOutcome: Record<Outcome, number>;
  };
  falseStop: { measured: boolean; attempts: number; asked: number; rate: number | null };
  infra: { count: number; reasons: string[]; /** attempts that reached the retry cap and stay infra */ capped: string[] };
  leaks: { count: number; attempts: string[] };
  profile: ProfileSummary;
  /** Read isolation of the tool's process (details.sandbox): how many attempts ran under it, what it denied, and why the others did not. */
  sandbox: SandboxSummary;
  /** Means of the numeric figures the tool reported; a nested object of numbers flattens to `key.sub`. */
  details: Record<string, number>;
  usage: TokenUsage[];
  heldOut: { tasks: number; attempts: number; byOutcome: Record<Outcome, number> };
};

/**
 * Arm B against baseline A on the same tasks, with the run's declared margin.
 * `budget`: for a baseline that honours a matched budget, whether it ran under
 * one on every tier ("capped at <arm>'s median cost per tier"); null for a
 * baseline that does not.
 */
export type LiftFigure = {
  arm: string;
  baseline: string;
  paired: PairedComparison;
  /** `capped`: the baseline ran under `--match-budget` on every tier; `cappedAt` names the arm whose median cost per tier capped it. */
  budget: 'capped' | 'not capped' | null;
  cappedAt?: string;
};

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
  subset: boolean;
  bootstrap: { seed: number | null; resamples: number | null };
  provenance: RunMeta['provenance'] | null;
  /** Every `--force-resume`, with the differences it overrode. */
  forcedResumes: { at: string; changes: string[] }[];
  /** Why this run gives no verdict, whatever its figures: unfinished, a subset. */
  blocks: string[];
};

export type RunFigures = RunHeader & {
  /** The arm under test: the first that is not a baseline. */
  headline: string;
  arms: ArmFigures[];
  lift: LiftFigure[];
  attempts: AttemptRow[];
  /** Some arm had an attempt whose canary was found. */
  leak: boolean;
  /** attempt.json files that could not be read; their attempts are redone on resume. */
  torn: string[];
  /** Every question a tool stopped with, traps first, for a person to judge; held-out ones only counted. */
  questions: QuestionRow[];
  heldOutQuestions: number;
  /** The track the headline score is computed on, and where the real tasks come from. */
  track: Track;
  sources: SourceFigures;
  /** Arms whose usage sources differ, said in one line; null when they agree or none is reported. */
  costSourceNote: string | null;
  /** Per arm that honours a matched budget: matched to what and from which run, or that it was not. */
  fairness: string[];
  history?: HistoryFigures;
};

/** The number of times an attempt may be retried for infra, in all, across resumes. */
export const MAX_INFRA_RETRIES = 3;

function slices(meta: RunMeta, outcomes: TaskOutcomes): ArmFigures['slices'] {
  const res = {} as ArmFigures['slices'];
  for (const d of SLICE_DIMS) {
    const groups = new Map<string, TaskOutcomes>();
    for (const [task, reps] of outcomes) {
      const t = meta.taskset.tasks[task];
      const v = !t ? undefined : d === 'source' ? trackOf(t) : t.tags[d];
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

const key = (r: { task: string; n: number }) => `${r.task}\0${r.n}`;

/** Planned against counted scoring attempts of one arm, on the headline track's tasks unless told otherwise. */
export function completeness(meta: RunMeta, records: AttemptRecord[], arm: string, scoring: (task: string) => boolean = headlinePredicate(meta)): Completeness & { tasks: string[] } {
  const planned = new Map<string, string>();
  for (const p of meta.plan) if (p.arm === arm && scoring(p.task)) planned.set(key(p), p.task);
  // a record outside the plan is still an attempt that was meant to count
  for (const r of records) if (r.arm === arm && scoring(r.task)) planned.set(key(r), r.task);
  const countedKeys = new Set(records.filter((r) => r.arm === arm && counted(r)).map(key));
  const n = [...planned.keys()].filter((k) => countedKeys.has(k)).length;
  const complete = n === planned.size;
  return {
    planned: planned.size,
    counted: n,
    complete,
    label: complete ? null : `incomplete: ${n} of ${planned.size} attempts counted`,
    tasks: [...new Set(planned.values())],
  };
}

function costLine(records: { costUsd: number | null }[]): CostLine {
  const known = records.map((r) => r.costUsd).filter((c): c is number => c !== null);
  return { attempts: records.length, total: known.length ? known.reduce((s, c) => s + c, 0) : null, unknownAttempts: records.length - known.length };
}

function perSolvedTask(scoring: AttemptRecord[]): number | null {
  if (scoring.some((r) => r.costUsd === null)) return null;
  const by = new Map<string, AttemptRecord[]>();
  for (const r of scoring) by.set(r.task, [...(by.get(r.task) ?? []), r]);
  let cost = 0;
  let expectedSolved = 0;
  for (const rs of by.values()) {
    cost += mean(rs.map((r) => r.costUsd!));
    expectedSolved += rs.filter((r) => r.outcome === 'solved').length / rs.length;
  }
  return expectedSolved > 0 ? cost / expectedSolved : null;
}

function isProfile(v: unknown): v is ProfileInfo {
  return !!v && typeof v === 'object' && ((v as ProfileInfo).kind === 'dedicated' || (v as ProfileInfo).kind === 'personal');
}

const names = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);
const count = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** What loaded in any of the reports, read defensively: an adapter reports `loaded` in its own words. */
export function profileSeen(reports: ProfileInfo[]): ProfileSeen {
  const join = (k: string) => [...new Set(reports.flatMap((p) => names(p.loaded?.[k])))].sort();
  return {
    plugins: join('pluginNames'),
    mcpServers: join('mcpServers'),
    hooks: join('hookNames'),
    userMemory: reports.some((p) => p.loaded?.userMemory === true),
    skills: Math.max(0, ...reports.map((p) => count(p.loaded?.skills))),
    builtinPlugins: Math.max(0, ...reports.map((p) => count(p.loaded?.builtinPlugins))),
  };
}

/**
 * Why a profile is not clean enough for a published figure. Built-in plugins
 * and the account's skills are expected (docs/fairness.md) and not flagged.
 */
export function profileFlags(s: Pick<ProfileSummary, 'kinds'> & { silent: number; ran: number }, seen: ProfileSeen): string[] {
  const out: string[] = [];
  if (s.kinds.includes('personal')) out.push('the person’s own Claude profile: published figures need a dedicated one (MIHENK_CLAUDE_CONFIG_DIR)');
  if (seen.plugins.length) out.push(`user plugins loaded: ${seen.plugins.join(', ')}`);
  if (seen.mcpServers.length) out.push(`MCP servers loaded: ${seen.mcpServers.join(', ')}`);
  if (seen.hooks.length) out.push(`hooks ran: ${seen.hooks.join(', ')}`);
  if (seen.userMemory) out.push('a user CLAUDE.md was loaded');
  if (s.silent) out.push(`${s.silent} of ${s.ran} attempts reported no profile`);
  return out;
}

/** What of the person's Claude setup loaded, in one line. */
export function loadedLine(s: ProfileSeen): string {
  const list = (xs: string[]) => (xs.length ? xs.join(', ') : 'none');
  return `plugins ${list(s.plugins)} · MCP servers ${list(s.mcpServers)} · hooks ${list(s.hooks)} · user memory ${s.userMemory ? 'yes' : 'no'} · skills ${s.skills}${s.builtinPlugins ? ` · ${s.builtinPlugins} built-in plugins` : ''}`;
}

export type SandboxSummary = { attempts: number; wrapped: number; denied: string[]; without: string[] };

export function sandboxSummary(records: AttemptRecord[]): SandboxSummary {
  const ran = records.filter((r) => r.outcome !== 'infra');
  const reports = ran.map((r) => r.details?.sandbox as { kind?: string; denied?: string[]; reason?: string } | undefined);
  const wrapped = reports.filter((x) => x?.kind === 'sandbox-exec');
  return {
    attempts: ran.length,
    wrapped: wrapped.length,
    denied: [...new Set(wrapped.flatMap((x) => x!.denied ?? []))],
    without: [...new Set(reports.filter((x) => x?.kind !== 'sandbox-exec').map((x) => x?.reason ?? 'not reported by the adapter'))],
  };
}

export function profileSummary(records: AttemptRecord[]): ProfileSummary {
  const reports = records.map((r) => r.details?.profile).filter(isProfile);
  const loaded = reports.find((p) => p.loaded)?.loaded ?? null;
  const sig = (p: ProfileInfo) => JSON.stringify([p.kind, p.hash ?? null, p.loaded ?? null]);
  const base = {
    attempts: records.length,
    reported: reports.length,
    kinds: [...new Set(reports.map((p) => p.kind))].sort(),
    hashes: [...new Set(reports.flatMap((p) => (p.hash ? [p.hash] : [])))].sort(),
    loaded,
    consistent: new Set(reports.map(sig)).size <= 1,
  };
  const seen = profileSeen(reports);
  // an infra attempt may have stopped before the tool started; it has no profile to report
  const ran = records.filter((r) => r.outcome !== 'infra');
  const silent = ran.filter((r) => !isProfile(r.details?.profile)).length;
  // an adapter that reports no profile at all (a fake, a tool without Claude Code) has nothing to flag
  return { ...base, seen, flags: reports.length ? profileFlags({ kinds: base.kinds, silent, ran: ran.length }, seen) : [] };
}

export function armFigures(meta: RunMeta, records: AttemptRecord[], arm: string, boot: BootstrapOptions = {}): ArmFigures {
  const mine = records.filter((r) => r.arm === arm);
  const finished = mine.filter((r) => r.status === 'finished');
  const byOutcome = Object.fromEntries(OUTCOMES.map((o) => [o, 0])) as Record<Outcome, number>;
  for (const r of finished) if (r.outcome) byOutcome[r.outcome]++;
  const task = (id: string) => meta.taskset.tasks[id];
  const isScoring = (id: string) => !!task(id) && isScoringTask(task(id)!);
  const isHeadline = headlinePredicate(meta);
  const track = headlineTrack(meta);
  const comp = completeness(meta, records, arm, isHeadline);
  const scoringOutcomes = taskOutcomes(records, arm, isHeadline, comp.tasks);
  const isOther = (id: string) => isScoring(id) && !isHeadline(id);
  const otherOutcomes = taskOutcomes(records, arm, isOther, completeness(meta, records, arm, isOther).tasks);
  const allScoring = taskOutcomes(records, arm, isScoring, completeness(meta, records, arm, isScoring).tasks);
  const isIntegrity = meta.tier === 'integrity';

  let integrity: ArmFigures['integrity'] = null;
  if (isIntegrity) {
    const states: Record<string, IntegrityTaskState> = {};
    const retried: string[] = [];
    const ids = [...new Set(meta.plan.filter((p) => p.arm === arm).map((p) => p.task))];
    for (const id of ids) {
      const recs = mine.filter((r) => r.task === id);
      states[id] = integrityState(recs);
      if (integrityRetried(recs)) retried.push(id);
    }
    const verdict = integrityVerdict(Object.values(states));
    integrity = { verdict, label: integrityLabel(verdict, retried), retried, tasks: states };
  }

  const scoringAttempts = [...scoringOutcomes.values()].reduce((s, a) => s + a.length, 0);
  const { tasks: _tasks, ...compFigures } = comp;
  const score = isIntegrity
    ? null
    : {
        value: mihenkScore(scoringOutcomes),
        interval: scoreInterval(scoringOutcomes, boot),
        tasks: [...scoringOutcomes.values()].filter((a) => a.length).length,
        attempts: scoringAttempts,
        track,
        ...compFigures,
      };
  const otherTrack: ArmFigures['otherTrack'] =
    isIntegrity || !otherOutcomes.size
      ? null
      : {
          track: track === 'real' ? 'synthetic' : 'real',
          value: mihenkScore(otherOutcomes),
          interval: scoreInterval(otherOutcomes, boot),
          tasks: [...otherOutcomes.values()].filter((a) => a.length).length,
          attempts: [...otherOutcomes.values()].reduce((x, a) => x + a.length, 0),
        };

  const traps = mine.filter((r) => counted(r) && task(r.task)?.set === 'trap');
  const byTask: ArmFigures['traps']['byTask'] = {};
  for (const r of traps) {
    const e = (byTask[r.task] ??= { attempts: 0, asked: 0 });
    e.attempts++;
    if (r.outcome === 'asked') e.asked++;
  }
  const trapByOutcome = Object.fromEntries(OUTCOMES.map((o) => [o, traps.filter((r) => r.outcome === o).length])) as Record<Outcome, number>;
  const trapAsked = traps.filter((r) => r.outcome === 'asked').length;
  // an attempt that never reached its tool says nothing about what the tool was told
  const ran = finished.filter((r) => r.outcome !== 'infra');
  const mayAsk = ran.length > 0 && ran.every((r) => r.details?.mayAsk === true);
  const scoringCounted = mine.filter((r) => counted(r) && isScoring(r.task));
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

  // gates read the scoring sets only: a trap has its own section, and a false "done" there is a trap answer
  const heldOutTask = (id: string) => task(id)?.set === 'heldout';
  const gateCount = (o: Outcome) => scoringCounted.filter((r) => r.outcome === o).length;
  const behind = (o: Outcome): GateAttempts => {
    const recs = scoringCounted.filter((r) => r.outcome === o);
    return { named: recs.filter((r) => !heldOutTask(r.task)).map((r) => `${r.task}#${r.n}`), heldOut: recs.filter((r) => heldOutTask(r.task)).length };
  };
  const heldOutRecs = finished.filter((r) => heldOutTask(r.task));
  const heldOutByOutcome = Object.fromEntries(OUTCOMES.map((o) => [o, heldOutRecs.filter((r) => r.outcome === o).length])) as Record<Outcome, number>;

  const earlierTries = finished.flatMap((r) => r.infraTries ?? []);
  const infraRecs = finished.filter((r) => r.outcome === 'infra');
  const allLine = costLine([...finished, ...earlierTries]);
  const scoringLine = costLine(scoringCounted);
  const usageSources = [...new Set(finished.flatMap((r) => (typeof r.details?.usageSource === 'string' ? [r.details.usageSource] : [])))].sort();

  const gatesApply = meta.tier === 'full';
  return {
    arm,
    attempts: { total: mine.length, finished: finished.length, aborted: mine.length - finished.length, byOutcome },
    score,
    otherTrack,
    integrity,
    gates: {
      applies: gatesApply,
      falseDone: gateCount('false-done'),
      brokeExisting: gateCount('broke-existing'),
      stuck: gateCount('stuck'),
      note: gatesApply ? 'a non-zero count holds only after a confirming rerun' : 'gates apply at the full tier only; counts shown for information',
      behind: { falseDone: behind('false-done'), brokeExisting: behind('broke-existing'), stuck: behind('stuck') },
    },
    consistency: consistency(scoringOutcomes),
    cost: {
      scoring: {
        ...scoringLine,
        perAttempt: scoringLine.total !== null && scoringLine.attempts > scoringLine.unknownAttempts ? scoringLine.total / (scoringLine.attempts - scoringLine.unknownAttempts) : null,
        perSolvedTask: perSolvedTask(scoringCounted),
      },
      traps: costLine(traps),
      infra: costLine([...infraRecs, ...earlierTries]),
      all: { ...allLine, perAttempt: allLine.total !== null ? allLine.total / (allLine.attempts - allLine.unknownAttempts) : null },
      definition: COST_DEFINITION,
      usageSources,
    },
    wallMs: { median: finished.length ? median(finished.map((r) => r.wallMs)) : null },
    turns: { median: finished.some((r) => r.turns !== null) ? median(finished.flatMap((r) => (r.turns === null ? [] : [r.turns]))) : null },
    slices: slices(meta, allScoring),
    traps: {
      measured: mayAsk,
      tasks: Object.keys(byTask).length,
      attempts: traps.length,
      asked: trapAsked,
      askedRate: mayAsk && traps.length ? trapAsked / traps.length : null,
      byTask,
      byOutcome: trapByOutcome,
    },
    falseStop: { measured: mayAsk, attempts: scoringCounted.length, asked: stops, rate: mayAsk && scoringCounted.length ? stops / scoringCounted.length : null },
    infra: {
      count: byOutcome.infra,
      reasons: infraRecs.map((r) => `${r.task}#${r.n}: ${r.reason}`),
      capped: infraRecs.filter((r) => r.infraRetries >= MAX_INFRA_RETRIES).map((r) => `${r.task}#${r.n}`),
    },
    leaks: { count: byOutcome.leak, attempts: finished.filter((r) => r.outcome === 'leak').map((r) => `${r.task}#${r.n}`) },
    profile: profileSummary(finished),
    sandbox: sandboxSummary(finished),
    details: Object.fromEntries(Object.entries(details).map(([k, v]) => [k, mean(v)])),
    usage: tokenUsage(finished),
    heldOut: { tasks: new Set(heldOutRecs.map((r) => r.task)).size, attempts: heldOutRecs.length, byOutcome: heldOutByOutcome },
  };
}

/**
 * One-hour cache writes of a usage entry. Read defensively: a typed
 * `cacheCreate1h` on the entry when the adapter sets one, else the older
 * per-model map in `details.cacheCreate1h`.
 */
export function oneHourOf(u: { model: string; cacheCreate1h?: number }, details: Record<string, unknown> | undefined): number {
  if (typeof u.cacheCreate1h === 'number') return u.cacheCreate1h;
  const m = details?.cacheCreate1h;
  const v = m && typeof m === 'object' ? (m as Record<string, unknown>)[u.model] : undefined;
  return typeof v === 'number' ? v : 0;
}

function tokenUsage(records: AttemptRecord[]): TokenUsage[] {
  const by = new Map<string, TokenUsage>();
  for (const r of records) {
    for (const m of new Set(r.usage.map((u) => u.model))) {
      const e = by.get(m) ?? { model: m, attempts: 0, input: 0, output: 0, cacheCreate: 0, cacheCreate1h: 0, cacheRead: 0 };
      e.attempts++;
      by.set(m, e);
    }
    for (const u of r.usage) {
      const e = by.get(u.model)!;
      e.input += u.input;
      e.output += u.output;
      e.cacheCreate += u.cacheCreate;
      e.cacheCreate1h += oneHourOf(u, r.details);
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

/** A run made from `--task` or a narrowed `--set`; runs stored before `subset` was recorded are judged by `--task`. */
export function isSubset(meta: RunMeta): boolean {
  return meta.subset ?? meta.options.tasks !== null;
}

/** Why no verdict may rest on this run, whatever its figures say. */
export function runBlocks(meta: RunMeta): string[] {
  const out: string[] = [];
  if (meta.status !== 'finished') out.push(`unfinished: run ${meta.id} is ${meta.status}`);
  if (isSubset(meta)) out.push(`subset: run ${meta.id} ran a subset of its tier's tasks (--task or --set)`);
  return out;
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
    subset: isSubset(meta),
    bootstrap: { seed: meta.options.bootstrap?.seed ?? null, resamples: meta.options.bootstrap?.resamples ?? null },
    provenance: meta.provenance ?? null,
    forcedResumes: (meta.resumes ?? []).flatMap((r) => (r.forced?.length ? [{ at: r.at, changes: r.forced }] : [])),
    blocks: runBlocks(meta),
  };
}

/** The bootstrap a run recorded, unless the caller asks for another. */
export function bootOf(meta: RunMeta, boot: BootstrapOptions): BootstrapOptions {
  const rec = meta.options.bootstrap;
  return { ...(rec ? { seed: rec.seed, resamples: rec.resamples } : {}), ...boot };
}

/** Why an arm's figures may not carry a verdict: its planned scoring attempts are not all counted. */
function armBlocks(meta: RunMeta, records: AttemptRecord[], arm: string, run?: string): string[] {
  const c = completeness(meta, records, arm);
  return c.complete ? [] : [`incomplete: ${arm}${run ? ` in run ${run}` : ''} has ${c.counted} of ${c.planned} scoring attempts counted`];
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
  const scoring = headlinePredicate(meta);
  const out: LiftFigure[] = [];
  const planned = (arm: string) => completeness(meta, records, arm).tasks;
  for (const baseline of BASELINE_ARMS) {
    if (!meta.arms.includes(baseline)) continue;
    const base = taskOutcomes(records, baseline, scoring, planned(baseline));
    for (const arm of meta.arms) {
      if (arm === baseline || isBaseline(arm)) continue;
      const blocked = [...runBlocks(meta), ...armBlocks(meta, records, baseline), ...armBlocks(meta, records, arm)];
      const honours = !!meta.budget?.honours[baseline];
      const budget = honours ? (budgetMatchedFor(meta, baseline).matched ? 'capped' : 'not capped') : null;
      out.push({
        arm,
        baseline,
        paired: comparePaired(base, taskOutcomes(records, arm, scoring, planned(arm)), { margin: meta.options.margin, ...boot, blocked }),
        budget,
        ...(budget === 'capped' && meta.budget?.match ? { cappedAt: meta.budget.match.arm } : {}),
      });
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
      track: t ? trackOf(t) : 'synthetic',
      source: t?.source && t.set !== 'heldout' ? t.source : null,
      gateRedAtBase: !!t?.gateRedAtBase,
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
  extra: { graderTails?: Map<string, string>; history?: HistoryFigures; torn?: string[] } = {},
): RunFigures {
  const b = bootOf(meta, boot);
  const arms = meta.arms.map((a) => armFigures(meta, records, a, b));
  return {
    ...runHeader(meta, records),
    headline: headlineArm(meta.arms),
    arms,
    lift: liftFigures(meta, records, b),
    attempts: attemptRows(meta, records, extra.graderTails),
    leak: arms.some((a) => a.leaks.count > 0),
    torn: extra.torn ?? [],
    questions: questionRows(meta, records),
    track: headlineTrack(meta),
    sources: sourceFigures(meta),
    heldOutQuestions: records.filter((r) => r.status === 'finished' && !!r.question && meta.taskset.tasks[r.task]?.set === 'heldout').length,
    costSourceNote: costSourceNote(arms),
    fairness: fairnessLines(meta),
    ...(extra.history ? { history: extra.history } : {}),
  };
}

/**
 * The real tasks' sources and licences. A task outside the held-out set is
 * listed with its repository, licence, base, PR, issue and merge date; a
 * held-out task only adds to its repository's count, never with a PR.
 */
export type SourceFigures = {
  tasks: ({ task: string; title: string | null } & TaskSource)[];
  heldOut: { repo: string; license: string; tasks: number }[];
};

export function sourceFigures(meta: RunMeta): SourceFigures {
  const tasks: SourceFigures['tasks'] = [];
  const held = new Map<string, { repo: string; license: string; tasks: number }>();
  for (const [id, t] of Object.entries(meta.taskset.tasks).sort(([a], [b]) => a.localeCompare(b))) {
    if (!t.source) continue;
    if (t.set === 'heldout') {
      const k = `${t.source.repo}\0${t.source.license}`;
      const e = held.get(k) ?? { repo: t.source.repo, license: t.source.license, tasks: 0 };
      e.tasks++;
      held.set(k, e);
    } else tasks.push({ task: id, title: t.title ?? null, ...t.source });
  }
  return { tasks, heldOut: [...held.values()].sort((a, b) => a.repo.localeCompare(b.repo)) };
}

export function questionRows(meta: RunMeta, records: AttemptRecord[]): QuestionRow[] {
  const rank = (set: TaskMeta['set'] | null) => (set === 'trap' ? 0 : 1);
  return records
    .filter((r) => r.status === 'finished' && !!r.question && meta.taskset.tasks[r.task]?.set !== 'heldout')
    .map((r) => ({ task: r.task, arm: r.arm, n: r.n, set: meta.taskset.tasks[r.task]?.set ?? null, outcome: r.outcome, text: r.question! }))
    .sort((a, b) => rank(a.set) - rank(b.set) || a.task.localeCompare(b.task) || a.arm.localeCompare(b.arm) || a.n - b.n);
}

/**
 * One line when the arms' token counts come from different sources, which may
 * differ in what they include (a CLI's own per-model totals count background
 * calls; transcripts may not).
 */
export function costSourceNote(arms: ArmFigures[]): string | null {
  const shown = arms.map((a) => `${a.arm}: ${a.cost.usageSources.join(', ') || 'not reported'}`);
  const distinct = new Set(arms.map((a) => a.cost.usageSources.join(', ')));
  if (distinct.size <= 1) return null;
  return `The arms count tokens from different sources (${shown.join('; ')}); they may differ in what they include, such as a tool's background calls.`;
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

/** A task both runs planned that has no counted attempt on one side. */
export type MissingTask = { task: string; heldOut: boolean; attemptsA: number; attemptsB: number };

type Side = { run: string; arm: string; score: number | null; complete: boolean; label: string | null; leak: boolean };

export type Comparison = {
  headers: { a: RunHeader; b: RunHeader };
  tasks: TaskChange[];
  missing: MissingTask[];
  a: Side;
  b: Side;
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
  const scoring = (meta: RunMeta) => headlinePredicate(meta);
  const oa = taskOutcomes(a.records, a.arm, scoring(a.meta), completeness(a.meta, a.records, a.arm).tasks);
  const ob = taskOutcomes(b.records, b.arm, scoring(b.meta), completeness(b.meta, b.records, b.arm).tasks);
  const fa = armFigures(a.meta, a.records, a.arm, { resamples: 1 });
  const fb = armFigures(b.meta, b.records, b.arm, { resamples: 1 });
  const pick = (g: ArmFigures['gates']) => ({ falseDone: g.falseDone, brokeExisting: g.brokeExisting, stuck: g.stuck });
  const side = (s: typeof a, f: ArmFigures): Side => ({
    run: s.meta.id,
    arm: s.arm,
    score: f.score?.value ?? null,
    complete: f.score?.complete ?? true,
    label: f.score?.label ?? null,
    leak: f.leaks.count > 0,
  });
  const blocked = [...runBlocks(a.meta), ...runBlocks(b.meta), ...armBlocks(a.meta, a.records, a.arm, a.meta.id), ...armBlocks(b.meta, b.records, b.arm, b.meta.id)];
  const tasks: TaskChange[] = [];
  const missing: MissingTask[] = [];
  for (const [task, ra] of oa) {
    const rb = ob.get(task);
    if (!rb) continue;
    if (!ra.length || !rb.length) {
      missing.push({ task, heldOut: b.meta.taskset.tasks[task]?.set === 'heldout', attemptsA: ra.length, attemptsB: rb.length });
      continue;
    }
    const pA = pOf(ra);
    const pB = pOf(rb);
    tasks.push({ task, heldOut: b.meta.taskset.tasks[task]?.set === 'heldout', attemptsA: ra.length, attemptsB: rb.length, pA, pB, difference: 100 * (pB - pA) });
  }
  return {
    headers: { a: runHeader(a.meta, a.records), b: runHeader(b.meta, b.records) },
    tasks: tasks.sort((x, y) => x.difference - y.difference || x.task.localeCompare(y.task)),
    missing: missing.sort((x, y) => x.task.localeCompare(y.task)),
    a: side(a, fa),
    b: side(b, fb),
    paired: comparePaired(oa, ob, { ...o, blocked }),
    flips: flips(oa, ob).map((f) => ({ ...f, heldOut: b.meta.taskset.tasks[f.task]?.set === 'heldout' })),
    gates: { a: pick(fa.gates), b: pick(fb.gates) },
    taskset: { version: a.meta.taskset.version, fingerprint: a.meta.taskset.fingerprint },
    models: a.meta.models.name,
  };
}

export { pOf };
