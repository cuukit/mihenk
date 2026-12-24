import { conditions, type Conditions } from './conditions.js';
import { completePair, tradeoffs, type Tradeoffs } from './tradeoffs.js';
import { OUTCOMES, type Outcome } from '../grader/outcome.js';
import type { AttemptRecord, ProfileInfo, ProfileSeen, ProfileSummary, RunMeta, TaskMeta, TaskSource } from '../runner/types.js';
import { budgetMatchedFor, fairnessLines } from './budget.js';
import { createHash } from 'node:crypto';
import { counted, headlinePredicate, headlineSet, headlineTrack, isScoringTask, SET_WORDS, setPredicate, trackOf, trapPredicate, trapSet, type ScoringSet } from './counted.js';
import { isHeldOut, type Track } from '../tasks/types.js';
import { comparePaired, flips, type Flip, type PairedComparison } from './compare.js';
import type { HistoryFigures } from './history.js';
import { integrityLabel, integrityRetried, integrityState, integrityVerdict, type IntegrityTaskState } from './integrity.js';
import { dependencyNote } from '../grader/manifests.js';
import { intervalScore, taskScoreOf, trapScoreOn, type MeasurementScore } from './scores.js';
import { taskScore, pOf, scoreInterval, type BootstrapOptions, type ScoreInterval, type TaskOutcomes } from './score.js';
import { armNames, HANDOVER_ARM, HANDOVER_NOTE, headlineBaseline, nameIn, VIBE_ARM } from './names.js';
import { mean, median } from './stats.js';
import { ceilingNote, evidenceFigure, reliablySolved, type CeilingNote, type RepeatableFigures } from './repeatable.js';
import { neededOf } from '../runner/person-time.js';
import { PROTOCOL, protocolOf, supersededBanner } from '../runner/protocol.js';

export { counted, headlinePredicate, headlineSet, headlineTrack, isScoringTask, SET_WORDS, setPredicate, trackOf, trapPredicate, trapSet, type ScoringSet };

/** A public figure needs at least this many paired tasks of the headline's track and set (real held-out tasks, once the run holds any real scoring task). */
export const PUBLIC_MIN_PAIRED = 20;

/**
 * A held-out task's id as a report shows it: stable for the task (the same
 * in every run of the same task version), opaque to a reader. The real id
 * would name the issue it was made from.
 */
export function publicTaskId(meta: RunMeta, id: string): string {
  const t = meta.taskset.tasks[id];
  if (!t || !isHeldOut(t)) return id;
  return `h-${createHash('sha256').update(`${id}\0${t.hash}`).digest('hex').slice(0, 10)}`;
}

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

/**
 * The arms a tool is measured against (docs/protocol.md, rule 4). The
 * headline baseline is vibe coding where the run holds it, else the one
 * hand-over (names.ts, headlineBaseline). Any other is a reference, reported
 * beside it and never a public figure.
 */
export const REFERENCE_BASELINE = 'claude-code/prompted';
export const BASELINE_ARMS = [VIBE_ARM, HANDOVER_ARM, REFERENCE_BASELINE] as const;
/** Protocol 1's baselines, read only in stored runs of that protocol. */
export const LEGACY_BASELINE_ARMS = ['claude-code/strong', 'claude-code/naive'] as const;

/** Said wherever the reference arm is shown. */
export const REFERENCE_LABEL = 'reference: a hand-written process prompt with scripted review rounds, not a product';

export type BaselineRole = 'headline' | 'reference' | 'legacy';

/** What a baseline is among the arms of its run; null for an arm under test. */
export function baselineRole(arm: string, arms: readonly string[]): BaselineRole | null {
  if (arm === headlineBaseline(arms)) return 'headline';
  if ((BASELINE_ARMS as readonly string[]).includes(arm)) return 'reference';
  if ((LEGACY_BASELINE_ARMS as readonly string[]).includes(arm)) return 'legacy';
  return null;
}

/** Said wherever a reference is shown; null for any other role. */
function referenceLabel(arm: string, arms: readonly string[]): string | null {
  if (baselineRole(arm, arms) !== 'reference') return null;
  return arm === HANDOVER_ARM ? `reference: ${HANDOVER_NOTE}` : REFERENCE_LABEL;
}

/** What an arm is in the run, as every report labels it. */
export type ArmRole = 'under test' | 'headline baseline' | 'reference' | 'protocol-1 baseline';

export function armRole(arm: string, arms: readonly string[]): ArmRole {
  const r = baselineRole(arm, arms);
  return r === 'headline' ? 'headline baseline' : r === 'reference' ? 'reference' : r === 'legacy' ? 'protocol-1 baseline' : 'under test';
}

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
  /** The tool's own time; null in a record made before it was. */
  toolMs: number | null;
  models: string[];
  /** synthetic or real; a real task's provenance (none for a held-out task); a gate red at base. */
  track: Track;
  source: TaskSource | null;
  gateRedAtBase: boolean;
  /** `dependencies`: the note on a branch that changed dependency files (restored before grading); null when it changed none. */
  detail: { claim: AttemptRecord['claim']; reason: string; question: string | null; error: string | null; graderTail: string | null; dependencies?: string | null } | null;
};

/** The words for an arm whose trap and false-stop figures are not measured. */
export const NOT_MEASURED = 'not measured: this arm is not told it may ask';

/** Why a trap score has no number when no attempt of the arm reached its tool: nothing says what it was told. */
export const NOTHING_RAN = 'not measured: no attempt of this arm reached its tool';

/** Said with the questions: nothing compares an `asked` with the question a trap expects. */
export const QUESTIONS_UNCHECKED =
  'An asked on a trap is not checked against the question the trap expects: the questions below are for a person to judge.';

/** A question a tool stopped with. Held-out tasks are never listed: only their count is shown. */
export type QuestionRow = { task: string; arm: string; n: number; set: TaskMeta['set'] | null; outcome: Outcome | null; text: string };

export type ModelRan = { model: string; arms: string[]; attempts: number; inSetting: boolean };

/**
 * What an arm asked of a person on the headline's scoring attempts, one
 * definition for every arm (docs/fairness.md): the messages sent after the
 * hand-over (a standing reply, a person's own words, an answered question
 * card), the times they had to look at the app, and the questions still
 * waiting for them at the end. Beside them how long a person was needed: from
 * the hand-over to the last of these, in wall time, which is not how long
 * they were busy. Effort, not failure, and never turned into money or minutes
 * of attention, which nobody measured. Not measured in a protocol-1 run,
 * where nobody answered.
 */
export type HumanEffort = {
  measured: boolean;
  attempts: number;
  replies: number;
  perAttempt: number | null;
  withReply: number;
  share: number | null;
  looks: number;
  looksPerAttempt: number | null;
  waiting: number;
  /** The mean; null when an attempt recorded before it was measured asked something of a person: leaving those out would leave only the zeros. */
  neededMs: number | null;
};

/**
 * The simulated person of an arm that has one (docs/vibe-coding.md): who
 * played them and what that cost, earlier infra tries included. It is
 * Mihenk's cost, in no other figure.
 */
export type PersonCost = { model: string; effort: string; limit: number; attempts: number; /** Lonca's question cards they answered; they look at nothing there. */ answers?: number; /** Talks (one per issue) and how many of them the person ended content. */ talks: number; content: number; total: number | null; perAttempt: number | null; unknownAttempts: number };

/** What the simulated person did, in the words every report prints. */
export const personDid = (x: Pick<PersonCost, 'limit' | 'answers' | 'talks' | 'content'>): string =>
  x.answers !== undefined
    ? `answered ${x.answers} question${x.answers === 1 ? '' : 's'} on the tool's cards, at most ${x.limit} an issue, and never looked at the app`
    : `at most ${x.limit} messages an issue, content at the end of ${x.content} of ${x.talks} talk${x.talks === 1 ? '' : 's'}`;

/** `from`: whether every attempt recorded the tool's own time, none did, or some. */
export type ToolTime = { median: number | null; from: 'tool' | 'wall' | 'mixed' };

const toolTimeOf = (r: AttemptRecord): number => r.toolMs ?? r.wallMs;
function toolTime(recs: AttemptRecord[]): ToolTime {
  const with_ = recs.filter((r) => r.toolMs !== undefined).length;
  return { median: recs.length ? median(recs.map(toolTimeOf)) : null, from: with_ === recs.length ? 'tool' : with_ ? 'mixed' : 'wall' };
}

export type ArmFigures = {
  arm: string;
  /** The arm's name for a reader (names.ts). */
  name: string;
  role: ArmRole;
  /** What a reference arm is for; null for any other. */
  label: string | null;
  /**
   * `byOutcome`: every finished attempt. `scoring` and `traps` keep the
   * headline's scoring attempts and the trap attempts apart: an `asked` is
   * the right answer on a trap and a stop on a scoring task.
   */
  attempts: { total: number; finished: number; aborted: number; byOutcome: Record<Outcome, number>; scoring: Record<Outcome, number>; traps: Record<Outcome, number> };
  /**
   * On the headline's scoring tasks: its track (the real ones when the run
   * has any) and its set (held-out when the run has held-out tasks there,
   * else dev). `withheld`: why no number is given (an unfinished run, an
   * incomplete arm); value and interval are then null.
   */
  score: ({ value: number | null; interval: ScoreInterval | null; tasks: number; attempts: number; track: Track; set: ScoringSet; withheld: string | null } & Completeness) | null;
  /** `score`, named as the task score (src/figures/scores.ts): the same value and interval; null where `score` is. */
  measurementScore: MeasurementScore | null;
  /** The trap score (src/figures/scores.ts): per trap task the share of counted attempts that asked, 100 × the mean over trap tasks; null when the arm had no trap task, or in an integrity run. */
  trapScore: MeasurementScore | null;
  /** The other scoring set on the headline's track, never pooled with it: the dev figure beside a held-out headline. */
  otherSet: { set: ScoringSet; track: Track; value: number | null; interval: ScoreInterval | null; tasks: number; attempts: number; withheld: string | null } | null;
  /** The other track's scoring tasks of the headline's set, as a line of their own (synthetic ones beside a real headline); null when the run has none. */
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
  /** The time a report shows: the tool's own (no preparation, no grading, no look of a person's), or the wall time of an attempt made before it was recorded. */
  toolMs: ToolTime;
  /**
   * Trap and false-stop figures mean something only for an arm told it may
   * stop and ask (every attempt reports `details.mayAsk: true`); for any
   * other arm `measured` is false and the rates are null (docs/fairness.md).
   */
  traps: {
    measured: boolean;
    /** Which traps these figures read: the held-out ones when the run holds any, else the dev ones (never pooled). Absent in figures made before it was recorded. */
    set?: ScoringSet;
    tasks: number;
    attempts: number;
    asked: number;
    askedRate: number | null;
    byTask: Record<string, { attempts: number; asked: number }>;
    byOutcome: Record<Outcome, number>;
  };
  /** Asked on a scoring task: after the reply limit, or on a question the tool keeps for the person. */
  falseStop: { measured: boolean; attempts: number; asked: number; rate: number | null };
  humanEffort: HumanEffort;
  /** Null for an arm without a simulated person. */
  person: PersonCost | null;
  /**
   * Finished attempts whose branch changed dependency files, all restored
   * before grading (grader/manifests.ts), and of those the ones whose failing
   * output showed an added package's import unresolved. A note, never part of
   * an outcome. Absent in figures made before it was recorded.
   */
  dependencyChanges?: { attempts: number; unresolved: number };
  infra: { count: number; reasons: string[]; /** attempts that reached the retry cap and stay infra */ capped: string[] };
  /**
   * `undetermined`: attempts that ran the checkout's own command from a
   * folder their transcripts do not settle (grader/upstream.ts): not leaks,
   * listed so a person reads them. Absent in figures made before it was recorded.
   */
  leaks: { count: number; attempts: string[]; undetermined?: string[] };
  profile: ProfileSummary;
  /** Read isolation of the tool's process (details.sandbox): how many attempts ran under it, what it denied, and why the others did not. */
  sandbox: SandboxSummary;
  usage: TokenUsage[];
  heldOut: { tasks: number; attempts: number; byOutcome: Record<Outcome, number> };
  /** Reliably solved and evidence (figures/repeatable.ts); null in an integrity run. */
  repeatable: RepeatableFigures | null;
};

/**
 * Arm B against baseline A on the same tasks, with the run's declared margin.
 * `budget`: for a baseline that honours a matched budget, whether it ran under
 * one on every tier ("capped at <arm>'s median cost per tier"); null for a
 * baseline that does not.
 */
export type LiftFigure = {
  conditions: Conditions;
  tradeoffs: Tradeoffs | null;
  arm: string;
  baseline: string;
  /** headline: the pair a public figure needs; reference: never public; legacy: a protocol-1 baseline. */
  role: BaselineRole;
  /** What the reference is for, on a reference pair. */
  label: string | null;
  paired: PairedComparison;
  /** `capped`: the baseline ran under `--match-budget` on every tier; `cappedAt` names the arm whose median cost per tier capped it. */
  budget: 'capped' | 'not capped' | null;
  cappedAt?: string;
  /** Whether this comparison may be published, and each condition it misses. */
  public: PublicStatus;
};

/** A figure is publishable only on the held-out set, at the full tier, from a complete run, on sealed tasks, on a dedicated profile and with enough paired tasks. */
export type PublicStatus = { publishable: boolean; reasons: string[] };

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
  /** Each arm's name for a reader, by its id. */
  names: Record<string, string>;
  machine: RunMeta['machine'];
  repeats: number;
  margin: number;
  subset: boolean;
  bootstrap: { seed: number | null; resamples: number | null };
  provenance: RunMeta['provenance'] | null;
  /** The protocol the run was made under (1 when it recorded none), and the banner a superseded one carries first. */
  protocol: number;
  superseded: string | null;
  /** Every `--force-resume`, with the differences it overrode. */
  forcedResumes: { at: string; changes: string[] }[];
  /** Why this run gives no verdict, whatever its figures: unfinished, a subset. */
  blocks: string[];
  /** How many of the run's tasks are graded in the running app; absent when none is. */
  runningApp?: number;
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
  /** The track and the set the headline score is computed on, and where the real tasks come from. */
  track: Track;
  set: ScoringSet;
  /** The headline arm's figure: publishable, or every condition it misses. */
  public: PublicStatus;
  sources: SourceFigures;
  /** Arms whose usage sources differ, said in one line; null when they agree or none is reported. */
  costSourceNote: string | null;
  /** Per arm that honours a matched budget: matched to what and from which run, or that it was not. */
  fairness: string[];
  /** The headline baseline's tasks at ceiling, when the run holds it (figures/repeatable.ts); null otherwise. */
  ceiling: CeilingNote | null;
  history?: HistoryFigures;
};

/** The number of times an attempt may be retried for infra, in all, across resumes. */
export const MAX_INFRA_RETRIES = 3;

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
  const set = headlineSet(meta);
  const comp = completeness(meta, records, arm, isHeadline);
  const scoringOutcomes = taskOutcomes(records, arm, isHeadline, comp.tasks);
  const inSet = (id: string) => isScoring(id) && task(id)!.set === set;
  const isOther = (id: string) => inSet(id) && !isHeadline(id);
  const otherOutcomes = taskOutcomes(records, arm, isOther, completeness(meta, records, arm, isOther).tasks);
  const otherSetName: ScoringSet = set === 'heldout' ? 'dev' : 'heldout';
  const isOtherSet = setPredicate(meta, otherSetName, track);
  const otherSetComp = completeness(meta, records, arm, isOtherSet);
  const otherSetOutcomes = taskOutcomes(records, arm, isOtherSet, otherSetComp.tasks);
  const unfinished = meta.status !== 'finished' ? `the run is ${meta.status}` : null;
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
  // an unfinished run or an incomplete arm gives no number: only the per-task results and the reason
  const withheld = unfinished ?? comp.label;
  const score = isIntegrity
    ? null
    : {
        value: withheld ? null : taskScore(scoringOutcomes),
        interval: withheld ? null : scoreInterval(scoringOutcomes, boot),
        tasks: [...scoringOutcomes.values()].filter((a) => a.length).length,
        attempts: scoringAttempts,
        track,
        set,
        withheld,
        ...compFigures,
      };
  const otherWithheld = unfinished ?? otherSetComp.label;
  const otherSet: ArmFigures['otherSet'] =
    isIntegrity || !otherSetOutcomes.size
      ? null
      : {
          set: otherSetName,
          track,
          value: otherWithheld ? null : taskScore(otherSetOutcomes),
          interval: otherWithheld ? null : scoreInterval(otherSetOutcomes, boot),
          tasks: [...otherSetOutcomes.values()].filter((a) => a.length).length,
          attempts: [...otherSetOutcomes.values()].reduce((x, a) => x + a.length, 0),
          withheld: otherWithheld,
        };
  const otherTrack: ArmFigures['otherTrack'] =
    isIntegrity || !otherOutcomes.size
      ? null
      : {
          track: track === 'real' ? 'synthetic' : 'real',
          value: taskScore(otherOutcomes),
          interval: scoreInterval(otherOutcomes, boot),
          tasks: [...otherOutcomes.values()].filter((a) => a.length).length,
          attempts: [...otherOutcomes.values()].reduce((x, a) => x + a.length, 0),
        };

  // the trap figures read one trap set, the held-out traps when the run has any; the cost line reads every trap
  const tSet = trapSet(meta);
  const isTrap = trapPredicate(meta, tSet);
  const allTraps = mine.filter((r) => counted(r) && task(r.task)?.set === 'trap');
  const traps = allTraps.filter((r) => isTrap(r.task));
  const byTask: ArmFigures['traps']['byTask'] = {};
  for (const r of traps) {
    const e = (byTask[publicTaskId(meta, r.task)] ??= { attempts: 0, asked: 0 });
    e.attempts++;
    if (r.outcome === 'asked') e.asked++;
  }
  const trapByOutcome = Object.fromEntries(OUTCOMES.map((o) => [o, traps.filter((r) => r.outcome === o).length])) as Record<Outcome, number>;
  const trapAsked = traps.filter((r) => r.outcome === 'asked').length;
  // an attempt that never reached its tool says nothing about what the tool was told
  const ran = finished.filter((r) => r.outcome !== 'infra');
  const mayAsk = ran.length > 0 && ran.every((r) => r.details?.mayAsk === true);
  // the trap score reads the trap figures' own attempts and their own "measured" rule; it never touches the task score
  let trapScore: MeasurementScore | null = null;
  if (!isIntegrity && (traps.length || meta.plan.some((p) => p.arm === arm && isTrap(p.task)))) {
    const askedByTask: TaskOutcomes = new Map();
    for (const r of traps) {
      const list = askedByTask.get(r.task) ?? [];
      list.push(r.outcome === 'asked');
      askedByTask.set(r.task, list);
    }
    const trapWithheld = !ran.length ? NOTHING_RAN : !mayAsk ? NOT_MEASURED : (unfinished ?? completeness(meta, records, arm, isTrap).label);
    const unsealed = tSet === 'heldout' ? Object.entries(meta.taskset.tasks).filter(([id, t]) => isTrap(id) && t.sealed !== true).length : 0;
    trapScore = trapScoreOn(
      tSet,
      intervalScore(
        'trap',
        { value: trapWithheld ? null : taskScore(askedByTask), interval: trapWithheld ? null : scoreInterval(askedByTask, boot), tasks: askedByTask.size, attempts: traps.length, withheld: trapWithheld },
        meta.options.repeats,
      ),
      unsealed,
    );
  }
  // gates, cost and false stops sit beside the headline: they read its track and set only
  const scoringCounted = mine.filter((r) => counted(r) && isHeadline(r.task));
  const outcomeCount = (recs: AttemptRecord[]) => Object.fromEntries(OUTCOMES.map((o) => [o, recs.filter((r) => r.outcome === o).length])) as Record<Outcome, number>;
  const stops = scoringCounted.filter((r) => r.outcome === 'asked').length;

  // gates read the scoring sets only: a trap has its own section, and a false "done" there is a trap answer
  const heldOutTask = (id: string) => isHeldOut(task(id));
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
  const replyCounts = scoringCounted.map((r) => r.replies?.length ?? 0);
  const withReply = replyCounts.filter((n) => n > 0).length;
  // nobody looks at the app of an arm that is handed over once
  const looks = scoringCounted.map((r) => r.person?.looks ?? 0);
  const effortMeasured = protocolOf(meta) >= 2;
  const needed = scoringCounted.map(neededOf);
  return {
    arm,
    name: nameIn(meta, arm),
    role: armRole(arm, meta.arms),
    label: referenceLabel(arm, meta.arms),
    attempts: {
      total: mine.length,
      finished: finished.length,
      aborted: mine.length - finished.length,
      byOutcome,
      scoring: outcomeCount(finished.filter((r) => isHeadline(r.task))),
      traps: outcomeCount(finished.filter((r) => task(r.task)?.set === 'trap')),
    },
    score,
    measurementScore: score ? taskScoreOf(score, meta.options.repeats) : null,
    trapScore,
    otherSet,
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
    cost: {
      scoring: {
        ...scoringLine,
        perAttempt: scoringLine.total !== null && scoringLine.attempts > scoringLine.unknownAttempts ? scoringLine.total / (scoringLine.attempts - scoringLine.unknownAttempts) : null,
        perSolvedTask: perSolvedTask(scoringCounted),
      },
      traps: costLine(allTraps),
      infra: costLine([...infraRecs, ...earlierTries]),
      all: { ...allLine, perAttempt: allLine.total !== null ? allLine.total / (allLine.attempts - allLine.unknownAttempts) : null },
      definition: COST_DEFINITION,
      usageSources,
    },
    wallMs: { median: finished.length ? median(finished.map((r) => r.wallMs)) : null },
    toolMs: toolTime(finished),
    traps: {
      measured: mayAsk,
      set: tSet,
      tasks: Object.keys(byTask).length,
      attempts: traps.length,
      asked: trapAsked,
      askedRate: mayAsk && traps.length ? trapAsked / traps.length : null,
      byTask,
      byOutcome: trapByOutcome,
    },
    falseStop: { measured: mayAsk, attempts: scoringCounted.length, asked: stops, rate: mayAsk && scoringCounted.length ? stops / scoringCounted.length : null },
    dependencyChanges: {
      attempts: finished.filter((r) => r.grader?.dependencies).length,
      unresolved: finished.filter((r) => r.grader?.dependencies?.unresolved?.length).length,
    },
    humanEffort: {
      measured: effortMeasured,
      attempts: scoringCounted.length,
      replies: replyCounts.reduce((a, b) => a + b, 0),
      perAttempt: effortMeasured && replyCounts.length ? mean(replyCounts) : null,
      withReply,
      share: effortMeasured && replyCounts.length ? withReply / replyCounts.length : null,
      looks: looks.reduce((a, b) => a + b, 0),
      looksPerAttempt: effortMeasured && looks.length ? mean(looks) : null,
      waiting: stops,
      neededMs: effortMeasured && needed.length && needed.every((x) => x !== null) ? mean(needed as number[]) : null,
    },
    person: personCost(finished),
    infra: {
      count: byOutcome.infra,
      reasons: infraRecs.map((r) => `${publicTaskId(meta, r.task)}#${r.n}: ${heldOutTask(r.task) ? 'held-out: reason not shown' : r.reason}`),
      capped: infraRecs.filter((r) => r.infraRetries >= MAX_INFRA_RETRIES).map((r) => `${publicTaskId(meta, r.task)}#${r.n}`),
    },
    leaks: {
      count: byOutcome.leak,
      attempts: finished.filter((r) => r.outcome === 'leak').map((r) => `${publicTaskId(meta, r.task)}#${r.n}`),
      undetermined: finished.filter((r) => r.upstreamUndetermined?.length).map((r) => `${publicTaskId(meta, r.task)}#${r.n}`),
    },
    profile: profileSummary(finished),
    sandbox: sandboxSummary(finished),
    usage: tokenUsage(finished),
    heldOut: { tasks: new Set(heldOutRecs.map((r) => r.task)).size, attempts: heldOutRecs.length, byOutcome: heldOutByOutcome },
    repeatable: isIntegrity ? null : repeatableFigures(meta, scoringOutcomes, scoringCounted, withheld, boot),
  };
}

/** What playing the person cost, over every finished attempt and the tries before it. */
function personCost(finished: AttemptRecord[]): PersonCost | null {
  const played = finished.filter((r) => r.person);
  const who = played[0]?.person;
  if (!who) return null;
  const costs = finished.flatMap((r) => [...(r.person ? [r.person.costUsd] : []), ...(r.infraTries ?? []).flatMap((t) => (t.personCostUsd !== undefined ? [t.personCostUsd] : []))]);
  const known = costs.filter((x): x is number => x !== null);
  const total = known.length ? known.reduce((a, b) => a + b, 0) : null;
  return { model: who.model, effort: who.effort, limit: who.limit, attempts: played.length, ...(who.at === 'cards' ? { answers: played.reduce((n, r) => n + r.person!.messages, 0) } : {}), talks: played.flatMap((r) => r.person!.ends).length, content: played.flatMap((r) => r.person!.ends).filter((e) => e.content).length, total, perAttempt: total === null ? null : total / played.length, unknownAttempts: costs.length - known.length };
}

/** The repeatable and verifiable figures on the headline's scoring attempts: the score's population, its withholding. */
function repeatableFigures(meta: RunMeta, outcomes: TaskOutcomes, scoring: AttemptRecord[], withheld: string | null, boot: BootstrapOptions): RepeatableFigures {
  return {
    reliablySolved: reliablySolved(outcomes, meta.options.repeats, withheld, boot),
    evidence: evidenceFigure(scoring),
  };
}

/** One arm's repeatable and verifiable figures alone, as armFigures computes them. */
export function armRepeatable(meta: RunMeta, records: AttemptRecord[], arm: string, boot: BootstrapOptions = {}): RepeatableFigures | null {
  if (meta.tier === 'integrity') return null;
  const isHeadline = headlinePredicate(meta);
  const comp = completeness(meta, records, arm, isHeadline);
  const scoring = records.filter((r) => r.arm === arm && counted(r) && isHeadline(r.task));
  const withheld = meta.status !== 'finished' ? `the run is ${meta.status}` : comp.label;
  return repeatableFigures(meta, taskOutcomes(records, arm, isHeadline, comp.tasks), scoring, withheld, boot);
}

/** The headline baseline's scoring tasks solved in every repeat; null when the run does not hold it, or is an integrity run. */
export function ceilingOf(meta: RunMeta, records: AttemptRecord[]): CeilingNote | null {
  const baseline = headlineBaseline(meta.arms);
  if (meta.tier === 'integrity' || !meta.arms.includes(baseline)) return null;
  const comp = completeness(meta, records, baseline);
  const outcomes = taskOutcomes(records, baseline, headlinePredicate(meta), comp.tasks);
  return { ...ceilingNote(baseline, outcomes, meta.options.repeats, comp.label, (id) => publicTaskId(meta, id)), name: nameIn(meta, baseline) };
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
  return !!meta.subset || meta.options.tasks !== null;
}

/** Why no verdict may rest on this run, whatever its figures say. */
export function runBlocks(meta: RunMeta): string[] {
  const out: string[] = [];
  if (meta.status !== 'finished') out.push(`unfinished: run ${meta.id} is ${meta.status}`);
  if (meta.resumes?.some((r) => r.forced?.length)) out.push(`forced resume: run ${meta.id} resumed across a change`);
  if (isSubset(meta)) out.push(`subset: run ${meta.id} ran a subset of its tier's tasks (--task or --set)`);
  return out;
}

/** What tasks graded in the running app can and cannot say, beside any figure that holds some (docs/fairness.md, "The running app"); null when the run has none. */
export function runningAppNote(h: Pick<RunHeader, 'runningApp'>): string | null {
  return h.runningApp
    ? `${h.runningApp} task${h.runningApp === 1 ? ' is' : 's are'} graded in the running app: small applications written for Mihenk, and mostly work of the kind a tool's browser stage is made for; read them as that, never as the average of a person's work`
    : null;
}

export function runHeader(meta: RunMeta, records: AttemptRecord[]): RunHeader {
  const ran = modelsRan(meta, records);
  const runningApp = Object.values(meta.taskset.tasks).filter((t) => t.browser).length;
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
    names: armNames(meta),
    machine: meta.machine,
    repeats: meta.options.repeats,
    margin: meta.options.margin,
    subset: isSubset(meta),
    bootstrap: { seed: meta.options.bootstrap?.seed ?? null, resamples: meta.options.bootstrap?.resamples ?? null },
    provenance: meta.provenance ?? null,
    protocol: protocolOf(meta),
    superseded: supersededBanner(protocolOf(meta)),
    forcedResumes: (meta.resumes ?? []).flatMap((r) => (r.forced?.length ? [{ at: r.at, changes: r.forced }] : [])),
    blocks: runBlocks(meta),
    ...(runningApp ? { runningApp } : {}),
  };
}

/** The bootstrap a run recorded, unless the caller asks for another. */
export function bootOf(meta: RunMeta, boot: BootstrapOptions): BootstrapOptions {
  const rec = meta.options.bootstrap;
  return { ...(rec ? { seed: rec.seed, resamples: rec.resamples } : {}), ...boot };
}

/** Compare the assigned budgets, regardless of which adapter received a matched cap. */
function assignedCap(meta: RunMeta, arm: string, task: TaskMeta): number | undefined {
  const match = meta.budget?.match;
  const matched = match?.arms.includes(arm) ? match.tiers[task.tags.complexity]?.usd : undefined;
  if (meta.options.sharedBudgetUsd !== undefined) return Math.min(meta.options.sharedBudgetUsd, task.budget.usd ?? Infinity);
  return matched ?? task.budget.usd;
}

/** Shared by the publication gate and the paired verdict. Keep held-out identifiers out of reasons. */
function pairBlocks(meta: RunMeta, records: AttemptRecord[], a: string, b: string): string[] {
  const scoring = headlinePredicate(meta);
  const out: string[] = [];
  out.push(...conditions(meta, records, a, b, scoring).blockers);
  if (meta.status === 'finished' && !completePair(meta, records, a, b, scoring)) {
    out.push('incomplete or invalid pairing: each scoring task needs exactly one planned and counted attempt per arm and repeat with the recorded task hash');
  }
  if (Object.entries(meta.taskset.tasks).some(([id, t]) => scoring(id) && assignedCap(meta, a, t) !== assignedCap(meta, b, t))) {
    out.push('the arms had different USD caps on scoring tasks');
  }
  return out;
}

function profileBlock(meta: RunMeta, records: AttemptRecord[], arm: string): string | null {
  const profile = profileSummary(records.filter((r) => r.arm === arm && r.status === 'finished'));
  const name = nameIn(meta, arm);
  if (meta.versions.arms[arm]?.claude && !profile.reported) return `${name} reported no Claude profile`;
  if (profile.kinds.includes('personal')) return `${name} ran on the person's own Claude profile, not a dedicated one`;
  if (profile.flags?.length || !profile.consistent) return `${name} reported a flagged, partially missing or inconsistent Claude profile`;
  return null;
}

function armBlocks(meta: RunMeta, records: AttemptRecord[], arm: string, run?: string): string[] {
  const c = completeness(meta, records, arm);
  const out = c.complete ? [] : [`incomplete: ${nameIn(meta, arm)}${run ? ` in run ${run}` : ''} has ${c.counted} of ${c.planned} scoring attempts counted`];
  const profile = profileBlock(meta, records, arm);
  if (profile) out.push(profile);
  return out;
}

export function headlineArm(arms: string[]): string {
  return arms.find((a) => baselineRole(a, arms) === null) ?? arms[0] ?? '';
}

/**
 * Each arm under test against each baseline the run holds, paired on the
 * scoring tasks with the margin the run declared: the headline baseline first,
 * then the references (and, in a protocol-1 run, its old baselines).
 */
export function liftFigures(meta: RunMeta, records: AttemptRecord[], boot: BootstrapOptions = {}): LiftFigure[] {
  if (meta.tier === 'integrity') return [];
  const scoring = headlinePredicate(meta);
  const out: LiftFigure[] = [];
  const planned = (arm: string) => completeness(meta, records, arm).tasks;
  for (const baseline of [...BASELINE_ARMS, ...LEGACY_BASELINE_ARMS]) {
    if (!meta.arms.includes(baseline)) continue;
    const role = baselineRole(baseline, meta.arms)!;
    const base = taskOutcomes(records, baseline, scoring, planned(baseline));
    for (const arm of meta.arms) {
      if (baselineRole(arm, meta.arms) !== null) continue;
      const blocked = [...runBlocks(meta), ...armBlocks(meta, records, arm), ...armBlocks(meta, records, baseline), ...pairBlocks(meta, records, arm, baseline)];
      const honours = meta.options.sharedBudgetUsd === undefined && !!meta.budget?.honours[baseline];
      const budget = honours ? (budgetMatchedFor(meta, baseline).matched ? 'capped' : 'not capped') : null;
      const paired = comparePaired(base, taskOutcomes(records, arm, scoring, planned(arm)), { margin: meta.options.margin, ...boot, blocked });
      out.push({
        arm,
        baseline,
        role,
        label: referenceLabel(baseline, meta.arms),
        paired,
        conditions: conditions(meta, records, baseline, arm, scoring),
        tradeoffs: tradeoffs(meta, records, baseline, arm, scoring),
        budget,
        ...(budget === 'capped' && meta.budget?.match ? { cappedAt: meta.budget.match.arm } : {}),
        public: publicStatus(meta, records, [arm, baseline], paired.tasks, role),
      });
    }
  }
  return out;
}

/**
 * Every condition a public figure needs that this run misses, in words: the
 * current protocol, the headline pair (never the reference), the held-out
 * set, the full tier, a complete run, sealed tasks, a dedicated Claude
 * profile, and at least PUBLIC_MIN_PAIRED paired tasks (`paired` null: no
 * paired comparison with the headline baseline, which a public figure needs).
 */
export function publicStatus(meta: RunMeta, records: AttemptRecord[], arms: string[], paired: number | null, role: BaselineRole | null = null): PublicStatus {
  const reasons: string[] = [];
  const p = protocolOf(meta);
  if (p !== PROTOCOL) reasons.push(`the run was made under protocol ${p}, superseded by protocol ${PROTOCOL}`);
  // the name is one the run holds: a run made before vibe coding was an arm is never told of it
  const against = nameIn(meta, headlineBaseline(meta.arms));
  if (role === 'reference') reasons.push(`the pair is against ${arms.map((a) => [a, referenceLabel(a, meta.arms)]).filter(([, l]) => l).map(([a, l]) => `${nameIn(meta, a!)}, the ${l}`).join('; ')}: only the pair against ${against} makes a public figure`);
  if (role === 'legacy') reasons.push(`the baseline is a protocol-1 arm: only the pair against ${against} makes a public figure`);
  if (headlineSet(meta) !== 'heldout') reasons.push('it is a dev-set figure: the tools may have been tuned on these tasks; a public figure is computed on the held-out set');
  if (meta.tier !== 'full') reasons.push(`the ${meta.tier} tier: a public figure comes from the full tier`);
  const incomplete = arms.map((a) => [a, completeness(meta, records, a).label] as const).filter(([, l]) => l);
  reasons.push(...runBlocks(meta));
  if (meta.status === 'finished' && incomplete.length) reasons.push(`the run is incomplete (${incomplete.map(([a, l]) => `${nameIn(meta, a)}: ${l}`).join('; ')})`);
  const isHead = headlinePredicate(meta);
  const tasks = Object.entries(meta.taskset.tasks).filter(([id]) => isHead(id));
  const unsealed = tasks.filter(([, t]) => t.sealed !== true).length;
  if (unsealed) reasons.push(`${unsealed} of ${tasks.length} tasks were not sealed when the run started${tasks.some(([, t]) => t.sealed === undefined) ? ' (or the run did not record it)' : ''}`);
  for (const arm of arms) {
    const profile = profileBlock(meta, records, arm);
    if (profile) reasons.push(profile);
  }
  if (arms.length === 2) reasons.push(...pairBlocks(meta, records, arms[0]!, arms[1]!));
  if (paired === null) reasons.push(`no paired comparison with the headline baseline (${meta.arms.includes(headlineBaseline(meta.arms)) ? against : 'the run holds none'})`);
  else if (paired < PUBLIC_MIN_PAIRED) reasons.push(pairedShortfall(meta, paired));
  return { publishable: reasons.length === 0, reasons };
}

/**
 * The paired-task condition in words, counted as the code counts it: on the
 * headline's track and set alone. A run that holds any real scoring task
 * pairs real tasks only, so synthetic held-out tasks never make up the
 * twenty.
 */
export function pairedShortfall(meta: RunMeta, paired: number): string {
  const track = headlineTrack(meta);
  const set = headlineSet(meta) === 'heldout' ? 'held-out' : 'dev';
  const why = track === 'real' ? ': the run holds real scoring tasks, so only real ones count, synthetic ones never make up the number' : '';
  return `${paired} ${track} ${set} task${paired === 1 ? '' : 's'} paired: a public figure needs at least ${PUBLIC_MIN_PAIRED} ${track} ${set} tasks paired${why}`;
}

export const attemptKey = (r: { task: string; arm: string; n: number }): string => `${r.task}\0${r.arm}\0${r.n}`;

/** The rows of the task table; a held-out attempt carries no detail at all. */
export function attemptRows(meta: RunMeta, records: AttemptRecord[], graderTails?: Map<string, string>): AttemptRow[] {
  return records.map((r) => {
    const t = meta.taskset.tasks[r.task];
    return {
      task: publicTaskId(meta, r.task),
      title: isHeldOut(t) ? null : (t?.title ?? null),
      set: t?.set ?? null,
      tags: t?.tags ?? null,
      arm: r.arm,
      n: r.n,
      status: r.status,
      outcome: r.outcome,
      costUsd: r.costUsd,
      wallMs: r.wallMs,
      toolMs: r.toolMs ?? null,
      models: [...new Set(r.usage.map((u) => u.model))].sort(),
      track: t ? trackOf(t) : 'synthetic',
      source: t?.source && !isHeldOut(t) ? t.source : null,
      gateRedAtBase: !!t?.gateRedAtBase,
      detail: isHeldOut(t)
        ? null
        : {
            claim: r.claim,
            reason: r.reason,
            question: r.question ?? null,
            error: r.error ?? null,
            graderTail: graderTails?.get(attemptKey(r)) ?? null,
            dependencies: r.grader?.dependencies ? dependencyNote(r.grader.dependencies) : null,
          },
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
  const lift = liftFigures(meta, records, b);
  const headline = headlineArm(meta.arms);
  // the public figure rests on the headline pair; the reference pair never stands in for it
  const headLift = lift.find((l) => l.arm === headline && l.role !== 'reference');
  return {
    ...runHeader(meta, records),
    headline,
    arms,
    lift,
    attempts: attemptRows(meta, records, extra.graderTails),
    leak: arms.some((a) => a.leaks.count > 0),
    torn: extra.torn ?? [],
    questions: questionRows(meta, records),
    track: headlineTrack(meta),
    set: headlineSet(meta),
    public: headLift?.public ?? publicStatus(meta, records, meta.arms, null),
    sources: sourceFigures(meta),
    heldOutQuestions: records.filter((r) => r.status === 'finished' && !!r.question && isHeldOut(meta.taskset.tasks[r.task])).length,
    costSourceNote: costSourceNote(arms),
    fairness: fairnessLines(meta),
    ceiling: ceilingOf(meta, records),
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

/** Trap scores on held-out traps and on dev traps are two quantities: never set side by side. */
export function trapSidesRefused(a: MeasurementScore | null, b: MeasurementScore | null): string | null {
  if (!a?.trapSet || !b?.trapSet || a.trapSet === b.trapSet) return null;
  const words = { heldout: 'held-out traps', dev: 'dev traps' } as const;
  return `not shown side by side: A reads the ${words[a.trapSet]}, B the ${words[b.trapSet]}`;
}

export function sourceFigures(meta: RunMeta): SourceFigures {
  const tasks: SourceFigures['tasks'] = [];
  const held = new Map<string, { repo: string; license: string; tasks: number }>();
  for (const [id, t] of Object.entries(meta.taskset.tasks).sort(([a], [b]) => a.localeCompare(b))) {
    if (!t.source) continue;
    if (isHeldOut(t)) {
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
    .filter((r) => r.status === 'finished' && !!r.question && !isHeldOut(meta.taskset.tasks[r.task]))
    .map((r) => ({ task: r.task, arm: r.arm, n: r.n, set: meta.taskset.tasks[r.task]?.set ?? null, outcome: r.outcome, text: r.question! }))
    .sort((a, b) => rank(a.set) - rank(b.set) || a.task.localeCompare(b.task) || a.arm.localeCompare(b.arm) || a.n - b.n);
}

/**
 * One line when the arms' token counts come from different sources, which may
 * differ in what they include (a CLI's own per-model totals count background
 * calls; transcripts may not).
 */
export function costSourceNote(arms: ArmFigures[]): string | null {
  const shown = arms.map((a) => `${a.name}: ${a.cost.usageSources.join(', ') || 'not reported'}`);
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

const buildOf = (m: RunMeta) => {
  const b = m.provenance?.mihenk;
  return b ? `${b.version}${b.sha ? ` ${b.sha.slice(0, 12)}` : ''}${b.dirty ? ' (dirty)' : ''}` : 'not recorded';
};

/**
 * How two runs were made differently in ways that change what a figure
 * means: the Mihenk build, a prompt an arm reads, the price table, the
 * infra rule, and whether the tasks were sealed. Any of them refuses a
 * comparison unless forced, and a forced one says each of them.
 */
export function comparabilityDifferences(a: RunMeta, b: RunMeta): string[] {
  const out: string[] = [];
  if (a.options.sharedBudgetUsd !== b.options.sharedBudgetUsd) out.push('the shared USD caps differ');
  const pa = a.provenance;
  const pb = b.provenance;
  // two protocols give the arms different information and different answers: their figures are other quantities
  if (protocolOf(a) !== protocolOf(b)) out.push(`the protocols differ (${a.id}: protocol ${protocolOf(a)}; ${b.id}: protocol ${protocolOf(b)})`);
  else if (pa?.protocolHash !== pb?.protocolHash) out.push("the protocol's standing reply, reply limit or repository facts differ");
  if (!pa || !pb) {
    out.push(`run ${!pa ? a.id : b.id} recorded no Mihenk build, prompt or price hashes`);
  } else {
    const ba = pa.mihenk;
    const bb = pb.mihenk;
    if (ba.sha !== bb.sha || ba.diffHash !== bb.diffHash || ba.version !== bb.version) out.push(`the Mihenk build differs (${buildOf(a)} vs ${buildOf(b)})`);
    for (const arm of Object.keys(pa.prompts).filter((x) => x in pb.prompts).sort()) {
      const x = pa.prompts[arm]!;
      const y = pb.prompts[arm]!;
      const files = [...new Set([...Object.keys(x), ...Object.keys(y)])].filter((f) => x[f] !== y[f]).sort();
      if (files.length) out.push(`the prompts of ${arm} differ (${files.join(', ')})`);
    }
    if (pa.prices !== pb.prices) out.push('the price tables differ');
    if (pa.infraRuleVersion !== pb.infraRuleVersion || pa.infraRule !== pb.infraRule) {
      out.push(`the infra rule differs (version ${pa.infraRuleVersion ?? 'not recorded'} vs ${pb.infraRuleVersion ?? 'not recorded'})`);
    }
  }
  const sealedOf = (m: RunMeta) => {
    const head = headlinePredicate(m);
    const v = Object.entries(m.taskset.tasks).filter(([id]) => head(id)).map(([, t]) => t.sealed);
    return v.every((x) => x === true) ? 'sealed' : v.every((x) => x === false) ? 'plain' : v.every((x) => x === undefined) ? 'not recorded' : 'mixed';
  };
  if (sealedOf(a) !== sealedOf(b)) out.push(`the tasks' sealed state differs (${sealedOf(a)} vs ${sealedOf(b)})`);
  return out;
}

/** A task's p on each side; a held-out task is counted in the page, never listed. */
export type TaskChange = { task: string; heldOut: boolean; attemptsA: number; attemptsB: number; pA: number; pB: number; difference: number };

/** A task both runs planned that has no counted attempt on one side. */
export type MissingTask = { task: string; heldOut: boolean; attemptsA: number; attemptsB: number };

/** `score` is the task score's value, kept under its old name for readers of older output; `measurementScore` names it. */
type Side = { run: string; arm: string; name: string; effort: HumanEffort; score: number | null; measurementScore: MeasurementScore | null; trapScore: MeasurementScore | null; complete: boolean; label: string | null; leak: boolean };

export type Comparison = {
  headers: { a: RunHeader; b: RunHeader };
  tasks: TaskChange[];
  missing: MissingTask[];
  a: Side;
  b: Side;
  paired: PairedComparison;
  flips: (Flip & { heldOut: boolean })[];
  gates: { a: Pick<ArmFigures['gates'], 'falseDone' | 'brokeExisting' | 'stuck'>; b: Pick<ArmFigures['gates'], 'falseDone' | 'brokeExisting' | 'stuck'> };
  /** Each side's repeatable and verifiable figures, side by side, with no verdict. */
  repeatable: { a: RepeatableFigures | null; b: RepeatableFigures | null };
  /** Why the trap scores are not set side by side: one side read held-out traps, the other dev traps. Null when they read the same, or one has none. Absent in comparisons made before it was recorded. */
  trapRefused?: string | null;
  taskset: { version: string; fingerprint: string };
  models: string;
  /** The set and track the comparison reads: run B's headline. */
  set: ScoringSet;
  track: Track;
  /** Differences in how the runs were made that `--force` let through; empty when they agree. */
  forced: string[];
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
  o: { margin: number; resamples?: number; seed?: number; force?: boolean },
): Comparison {
  assertComparable(a.meta, b.meta);
  const forced = comparabilityDifferences(a.meta, b.meta);
  if (forced.length && !o.force) {
    throw new ComparisonRefused(`refused: the runs were made differently: ${forced.join('; ')}. Pass --force to compare them anyway; the comparison then says so.`);
  }
  for (const side of [a, b]) {
    if (!side.meta.arms.includes(side.arm)) throw new ComparisonRefused(`refused: run ${side.meta.id} has no arm "${side.arm}" (it has ${side.meta.arms.join(', ')})`);
  }
  const scoring = (meta: RunMeta) => headlinePredicate(meta);
  const oa = taskOutcomes(a.records, a.arm, scoring(a.meta), completeness(a.meta, a.records, a.arm).tasks);
  const ob = taskOutcomes(b.records, b.arm, scoring(b.meta), completeness(b.meta, b.records, b.arm).tasks);
  // the figures shown side by side carry their intervals, so they get the comparison's own bootstrap
  const boot = { ...(o.resamples !== undefined ? { resamples: o.resamples } : {}), ...(o.seed !== undefined ? { seed: o.seed } : {}) };
  // each side's scores carry their intervals into the JSON: each gets its own run's recorded bootstrap, as `report` gives it, never B's for A
  const fa = armFigures(a.meta, a.records, a.arm, bootOf(a.meta, {}));
  const fb = armFigures(b.meta, b.records, b.arm, bootOf(b.meta, {}));
  const ra = armRepeatable(a.meta, a.records, a.arm, bootOf(a.meta, boot));
  const rb = armRepeatable(b.meta, b.records, b.arm, bootOf(b.meta, boot));
  const pick = (g: ArmFigures['gates']) => ({ falseDone: g.falseDone, brokeExisting: g.brokeExisting, stuck: g.stuck });
  const side = (s: typeof a, f: ArmFigures): Side => ({
    run: s.meta.id,
    arm: s.arm,
    name: f.name,
    effort: f.humanEffort,
    score: f.score?.value ?? null,
    measurementScore: f.measurementScore,
    trapScore: f.trapScore,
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
      missing.push({ task: publicTaskId(b.meta, task), heldOut: isHeldOut(b.meta.taskset.tasks[task]), attemptsA: ra.length, attemptsB: rb.length });
      continue;
    }
    const pA = pOf(ra);
    const pB = pOf(rb);
    tasks.push({ task: publicTaskId(b.meta, task), heldOut: isHeldOut(b.meta.taskset.tasks[task]), attemptsA: ra.length, attemptsB: rb.length, pA, pB, difference: 100 * (pB - pA) });
  }
  return {
    headers: { a: runHeader(a.meta, a.records), b: runHeader(b.meta, b.records) },
    tasks: tasks.sort((x, y) => x.difference - y.difference || x.task.localeCompare(y.task)),
    missing: missing.sort((x, y) => x.task.localeCompare(y.task)),
    a: side(a, fa),
    b: side(b, fb),
    paired: comparePaired(oa, ob, { margin: o.margin, ...(o.resamples !== undefined ? { resamples: o.resamples } : {}), ...(o.seed !== undefined ? { seed: o.seed } : {}), blocked: [...blocked, ...forced.map((f) => `forced across a difference: ${f}`)] }),
    flips: flips(oa, ob).map((f) => ({ ...f, task: publicTaskId(b.meta, f.task), heldOut: isHeldOut(b.meta.taskset.tasks[f.task]) })),
    set: headlineSet(b.meta),
    track: headlineTrack(b.meta),
    forced,
    gates: { a: pick(fa.gates), b: pick(fb.gates) },
    repeatable: { a: ra, b: rb },
    trapRefused: trapSidesRefused(fa.trapScore, fb.trapScore),
    taskset: { version: a.meta.taskset.version, fingerprint: a.meta.taskset.fingerprint },
    models: a.meta.models.name,
  };
}

export { pOf };
