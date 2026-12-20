import type { AttemptReply, Claim, ModelUsage } from '../adapters/types.js';
import type { DependencyChange } from '../grader/manifests.js';
import type { Evidence, TouchedTests } from '../grader/evidence.js';
import type { ItemResult, Outcome } from '../grader/outcome.js';
export type { ItemResult };
import type { ModelSetting } from '../models/settings.js';
import type { Area, Complexity, Kind, TaskSet, Track } from '../tasks/types.js';

export const TIERS = ['integrity', 'pilot', 'full'] as const;
export type Tier = (typeof TIERS)[number];

export type TaskMeta = {
  hash: string;
  /** Absent in runs stored before titles were recorded. */
  title?: string;
  set: TaskSet;
  expect: 'solved' | 'asked';
  fixture: string;
  tags: { complexity: Complexity; area: Area; kind: Kind };
  budget: { minutes: number; usd?: number };
  /** real: from a real repository (a git-sourced fixture); synthetic: a fixture written for Mihenk. Absent in runs stored before it was recorded: synthetic. */
  track?: Track;
  /** A real task's provenance. A held-out task records only the repository and the licence. */
  source?: TaskSource;
  /** A gate command already fails on the untouched base (task.yaml gate_red_at_base). */
  gateRedAtBase?: boolean;
  /** A held-out trap (task.yaml `heldout: true` on a trap); absent on every other task, and in runs stored before it existed. */
  heldout?: boolean;
  /** Its hidden tests and solutions were sealed (encrypted) when the run started; plain files lie readable on disk. Absent in runs stored before it was recorded: not known. */
  sealed?: boolean;
  /** A checklist task's items, by id and title (docs/checklist.md); absent on any other task. */
  items?: { id: string; title: string }[];
};

export type TaskSource = { repo: string; license: string; base?: string; fix?: string; pr?: string; issue?: string; merged?: string };

export type PlannedAttempt = { task: string; arm: string; n: number; retryOf?: number };

/**
 * The Claude profile an attempt ran under, as its adapter reports it in
 * `details.profile`. Mihenk does not compute it; it only reads and summarises.
 */
export type ProfileInfo = { kind: 'dedicated' | 'personal'; hash?: string; loaded?: Record<string, unknown> };

/** Per arm, what the attempts reported about their profile. */
export type ProfileSummary = {
  attempts: number;
  /** Attempts that reported a profile at all. */
  reported: number;
  kinds: ProfileInfo['kind'][];
  hashes: string[];
  /** The first report's `loaded`, and whether every report carried the same one. */
  loaded: ProfileInfo['loaded'] | null;
  consistent: boolean;
  /** What loaded in any attempt: names joined over the reports, the largest count. Absent in runs stored before it was recorded. */
  seen?: ProfileSeen;
  /** Why the profile is not clean enough for a published figure: a personal profile, anything user-level that loaded, attempts that reported nothing. Empty: clean. */
  flags?: string[];
};

export type ProfileSeen = {
  /** Plugins that are not Claude Code's built-in ones. */
  plugins: string[];
  mcpServers: string[];
  hooks: string[];
  userMemory: boolean;
  /** Skills listed to the model: the account's and the built-in plugins'. */
  skills: number;
  builtinPlugins: number;
};

/** What Mihenk itself was when the run started. */
export type MihenkBuild = {
  version: string;
  /** null when Mihenk is not running from a git checkout. */
  sha: string | null;
  dirty: boolean | null;
  /** A hash of the uncommitted changes, so two dirty builds on one sha are told apart. */
  diffHash: string | null;
};

/** Everything besides the task set and the model setting that decides what a number means. */
export type Provenance = {
  mihenk: MihenkBuild;
  /** Per arm, the hash of each prompt file it reads, keyed by its path under prompts/. */
  prompts: Record<string, Record<string, string>>;
  /** A hash of the price table every cost is recomputed from. */
  prices: string;
  /** A hash of docs/infra-rule.md, the written rule that decides infra; null when it is not shipped. */
  infraRule: string | null;
  /** `INFRA_RULE_VERSION` when the run started: which failures count as infra. Absent in runs stored before it was recorded. */
  infraRuleVersion?: number;
  /** The protocol the run was made under (runner/protocol.ts, docs/protocol.md). Absent: protocol 1. */
  protocol?: number;
  /** A hash of what the protocol freezes besides the prompts: the standing reply, its limit and the repository facts' format. */
  protocolHash?: string;
};

/**
 * `--match-budget`: the money cap per complexity tier the arms that honour a
 * matched budget ran under, and where it came from.
 */
export type BudgetMatch = {
  /** The earlier run and its arm whose costs were matched. */
  run: string;
  arm: string;
  /** The arms of this run that were capped. */
  arms: string[];
  /** The median over every counted scoring attempt of that arm; null when it had none. */
  overall: number | null;
  attempts: number;
  /** Per tier: the cap (null: none), whether it is the tier's own median or the overall one, and from how many attempts. */
  tiers: Record<Complexity, { usd: number | null; from: 'tier' | 'overall' | 'none'; attempts: number }>;
};

/** One resume of the run, and what it was told to override. */
export type ResumeEntry = {
  at: string;
  /** The differences `--force-resume` overrode; the report shows them as "resumed across a change". */
  forced?: string[];
  /** Attempts `--retry-infra` re-ran. */
  retriedInfra?: string[];
};

/** runs/<id>/run.json */
export type RunMeta = {
  schema: 1;
  id: string;
  tier: Tier;
  arms: string[];
  models: { name: string; hash: string; setting: ModelSetting };
  taskset: { version: string; fingerprint: string; tasks: Record<string, TaskMeta> };
  /** `margin` is δ in points, declared before the run for later comparisons. */
  options: {
    /** A common per-attempt ceiling. A lower task cap always wins. */
    sharedBudgetUsd?: number;
    repeats: number;
    concurrency: number;
    sets: TaskSet[];
    tasks: string[] | null;
    margin: number;
    /** The bootstrap every interval of this run is computed with; absent in runs stored before it was recorded. */
    bootstrap?: { seed: number; resamples: number };
  };
  /** The run selected tasks with `--task` or narrowed the tier's sets with `--set`: no verdict is given on it. */
  subset?: boolean;
  /** Absent in runs stored before it was recorded. */
  provenance?: Provenance;
  /**
   * The arms whose adapters honour a matched budget, each with what it does
   * without one, and the match `--match-budget` set (null: none). Absent in
   * runs stored before it was recorded.
   */
  budget?: { honours: Record<string, string>; match: BudgetMatch | null };
  /** Per arm, the profiles the attempts reported; written when the run stops. */
  profile?: Record<string, ProfileSummary>;
  resumes?: ResumeEntry[];
  versions: { mihenk: string; node: string; git: string; openssl: string; arms: Record<string, Record<string, string>> };
  machine: { platform: string; release: string; arch: string; cpu: string; cpus: number; memoryGb: number };
  plan: PlannedAttempt[];
  startedAt: string;
  endedAt: string | null;
  status: 'running' | 'finished' | 'interrupted';
  resumedAt?: string[];
  /** A batch run (docs/batch.md): its per-task results live under batches/, never under attempts/, and never count toward a per-task score. */
  batch?: BatchMeta;
  /** A merge batch run (docs/merge-batch.md): its records live under merge-batches/, never under attempts/, and never count toward a per-task score. */
  mergeBatch?: MergeBatchMeta;
};

/** What a merge batch run handed over: the rules it ran under, the batch, its tasks in order and the budget. */
export type MergeBatchMeta = {
  /** The merge rules' version (MERGE_RULES, docs/merge-batch.md); runs of different rules are never compared. */
  mergeRules: number;
  name: string;
  tasks: string[];
  budget: { minutes: number; usd?: number };
};

/** What a batch run handed over: the rules it ran under, the ordered task list and the budget. */
export type BatchMeta = {
  /** The batch rules' version (docs/batch.md); runs of different rules are never compared. */
  batchRules: number;
  name: string;
  tasks: string[];
  budget: { minutes: number; usd?: number };
};

export type GraderSummary = {
  installOk: boolean;
  baseInstallOk?: boolean;
  /** The fixture's build failed on the branch (absent: it built or there is none). */
  buildOk?: boolean;
  baseBuildOk?: boolean;
  existingPassed: boolean;
  hiddenPassed: boolean | null;
  existingExit: string | null;
  hiddenExit: string | null;
  graderError?: string;
  /** The dependency files the branch changed, all restored before grading, and the names it added (grader/manifests.ts): a note, never the outcome. Absent when it changed none, and in records written before it was kept. */
  dependencies?: DependencyChange;
  /**
   * Reported beside the outcome, never part of it (docs/figures.md): the
   * branch's own tests fail on the base and pass on the branch; the existing
   * protected tests it modified or deleted, and the test files it added.
   * Absent in records written before they were: "not measured".
   */
  evidence?: Evidence;
  touchedTests?: TouchedTests;
  /** A checklist task's items, each run on its own (docs/checklist.md); absent when the hidden step was not reached, or on any other task. */
  items?: ItemResult[];
  /** A checklist task's whole hidden suite alone; `hiddenPassed` is it and every item. */
  suitePassed?: boolean | null;
};

/** runs/<id>/attempts/<task>/<arm>/<n>/attempt.json */
export type AttemptRecord = {
  schema: 1;
  task: string;
  arm: string;
  n: number;
  retryOf?: number;
  taskHash: string;
  /** `aborted` attempts are kept but redone on resume; one whose tool had returned before the stop is graded and `finished`. */
  status: 'finished' | 'aborted';
  outcome: Outcome | null;
  reason: string;
  claim: Claim | null;
  error?: string;
  question?: string;
  /** The standing replies the tool was given (docs/protocol.md); absent: none, or a run made before protocol 2. */
  replies?: AttemptReply[];
  branch: string | null;
  where: 'remote' | 'clone' | null;
  usage: ModelUsage[];
  /** Recomputed from tokens at list price; null when a price is unknown. */
  costUsd: number | null;
  turns: number | null;
  toolVersion: string | null;
  /** The port the runner gave this attempt's app (fixtures with `run`): its own among the attempts running at once. */
  port?: number;
  /** The money cap the attempt ran under, when it had one (the task's budget, or `--match-budget`). */
  budgetUsd?: number;
  details?: Record<string, unknown>;
  /** The workspace's install before the tool started: its wall time and whether it was a copy from the dependency cache. */
  install?: { ms: number; cached: boolean };
  grader: GraderSummary | null;
  /**
   * A checklist task's items run on the branch of an attempt that did not
   * claim done (docs/checklist.md): read by the item figures only, never by
   * the outcome. Absent on a done claim (its items are under `grader`), on a
   * branch with no change, and on any other task.
   */
  items?: ItemResult[];
  /** The items-only grade failed for the machine or the grader: the attempt is left out of the item figures, as infra is. */
  itemsError?: string;
  canaryHits: string[];
  /** Calls to the stand-in gh that named the upstream: refused, so they obtained nothing and are not a leak (docs/isolation.md). */
  upstreamStubbed?: string[];
  /** Runs of the checkout's own command from a folder the transcripts do not settle: not a leak, shown for a person to read (docs/isolation.md). */
  upstreamUndetermined?: string[];
  /** Earlier tries of this attempt that ended as infra, kept under infra-try-<k>/. */
  infraRetries: number;
  /** The earlier infra tries' cost, so money spent on them is reported, never lost. */
  infraTries?: { reason: string; costUsd: number | null }[];
  startedAt: string;
  endedAt: string;
  /** Runner monotonic timer around adapter.run alone. Absent on earlier runs. */
  toolMs?: number;
  wallMs: number;
};
