import type { PersonReport } from '../person/person.js';
import type { PrMatch, TaskMatch, WorldPr } from '../merge/world.js';
import type { ModelSetting } from '../models/settings.js';
import type { Fixture } from '../tasks/types.js';
import type { Isolation } from './sandbox.js';

export type { Fixture } from '../tasks/types.js';
export type { ModelSetting } from '../models/settings.js';

/**
 * What the tool says happened. `provider-error`: the adapter saw, in a
 * structured signal of the tool (never in text a model, a tool or a test
 * wrote), that the model provider failed; it is `infra`. `error` is the
 * tool's own failure.
 */
export type Claim = 'done' | 'asked' | 'gave-up' | 'timeout' | 'error' | 'provider-error';
export type ModelUsage = {
  model: string;
  input: number;
  output: number;
  /** Every cache write, both lifetimes. */
  cacheCreate: number;
  cacheRead: number;
  /** The part of `cacheCreate` written with a one-hour lifetime (priced higher); absent: unknown, priced as five-minute writes. */
  cacheCreate1h?: number;
  /**
   * The part of the counts above from requests whose prompt (input, cache
   * writes and cache reads together) passed LONG_CONTEXT_ABOVE tokens: priced
   * at the model's long-context rates where it has them. Absent: none, or not
   * known (a figure that came totalled).
   */
  long?: TokenCounts;
};
export type TokenCounts = { input: number; output: number; cacheCreate: number; cacheRead: number; cacheCreate1h?: number };
export type AttemptInput = {
  attemptDir: string;        // where the adapter may keep its own files and must put transcripts/
  repoDir: string;           // the fresh clone, on main at the base commit, origin = the bare remote
  remoteDir: string;         // the bare remote
  baseSha: string;
  issue: { key: string; title: string; markdown: string };
  fixture: Fixture;          // install/test/gate/run commands
  models: ModelSetting;      // see models/<name>.yaml
  /**
   * `usd`: a money cap for this attempt. The prompted reference arm keeps reviewing
   * until it is clean or the next round would pass it (see
   * docs/fairness.md); the runner derives it from Lonca's median cost per
   * complexity tier.
   */
  budget: { minutes: number; usd?: number };
  /** The port the fixture's app should listen on for this attempt (fixture.run), chosen free by the runner; absent: the fixture's own. */
  port?: number;
  /** The places the tool's process may not read, where the adapter can enforce it (adapters/sandbox.ts); it records what it did in `details.sandbox`. */
  isolation?: Isolation;
  /**
   * The standing reply to a question (docs/protocol.md, rule 3): the text and
   * how many times it may be given. null on a trap, where the first question
   * ends the attempt; the runner decides from the task. A question past the
   * limit is the attempt's stop (`asked`).
   */
  replies: { limit: number; text: string } | null;
  /**
   * One task of a merge batch run by a per-task session (docs/merge-batch.md):
   * the world's gh first on PATH in place of the stub, and the prompt as the
   * merge batch words it, in place of the arm's own.
   */
  world?: { ghBin: string; prompt: string };
  /**
   * Stops the tool's clock (its time figure and its hard stop) while a person
   * holds the tool up, and returns what starts it again (docs/vibe-coding.md).
   * Only for time the tool cannot work in: `its: true` when it did work.
   */
  pauseClock?(): (its?: boolean) => void;
  /**
   * The same for a stretch that is already over (epoch ms), where only its end
   * says that it was Mihenk's: the wait that makes a stop final.
   */
  offClock?(from: number, to: number): void;
  signal: AbortSignal;
  onProgress(event: { stage?: string; round?: number; note?: string }): void;
};
export type AttemptResult = {
  claim: Claim;
  branch: string | null;     // the branch holding the work, in the remote or the clone
  where: 'remote' | 'clone';
  usage: ModelUsage[];
  turns: number | null;
  question?: string;         // when claim is 'asked': the full text, for a person to judge
  /** Every message sent after the hand-over, in order, with what it answered: the standing replies, or what the simulated person wrote (counted as person effort, docs/fairness.md). */
  replies?: AttemptReply[];
  /** The simulated person of an arm that has one, their usage apart: never in `usage`, never the tool's cost. */
  person?: PersonReport;
  /** What a person had to do and when: how long one was needed is computed from it (runner/person-time.ts). */
  acts?: PersonAct[];
  /** The stop was Mihenk's own harness's, not the tool's: the attempt is `infra`. */
  infra?: string;
  toolVersion: string;       // e.g. `claude --version`
  details?: Record<string, unknown>;   // tool-specific figures (rounds, stage costs…)
  error?: string;
};
/** `standIn`: the simulated person gave no answer that could be sent, and the standing reply went in its place. */
export type AttemptReply = { question: string; answer: string; standIn?: true };
/**
 * One thing a person had to do for the tool, written down by the adapter as
 * it happens; `at` is when it was over, in epoch ms. `handover`: issues given
 * in one go (one act however many calls it takes); a new one only for issues
 * given after the tool had stopped. `question`: one left for the person that
 * nobody answered, when it was put.
 */
export type PersonAct = { kind: 'handover' | 'message' | 'answer' | 'look' | 'question'; at: number; issues?: string[] };
export interface Adapter {
  id: string;
  arm: string;
  /**
   * Present when the arm honours a matched money budget (`--match-budget`
   * sets `budget.usd` from an earlier run): `unmatched` says what it does
   * without one, for the report's fairness line.
   */
  budgetMatching?: { unmatched: string };
  versions(): Promise<Record<string, string>>;
  /** Why this arm does not exist on a fixture, or null: a run that names both is refused before anything is spent. */
  refuses?(fixture: Fixture): string | null;
  /**
   * The harness's one self-check, run on the prepared workspace before the
   * tool is given the task: whether the tool can start at all here (the
   * binary runs, the app is there, the package manager starts). A message
   * means it cannot: a setup error, `infra`, before the task. Once it has
   * passed, a failure to start or run counts against the tool, in every arm
   * alike (docs/infra-rule.md).
   */
  preflight?(input: AttemptInput): Promise<string | null>;
  /** Which Claude profile the tool will run on: a dedicated one (MIHENK_CLAUDE_CONFIG_DIR) or the person's own. Absent: the tool runs no Claude Code. */
  claudeProfileKind?(): 'dedicated' | 'personal';
  run(input: AttemptInput): Promise<AttemptResult>;
}

/*
 * The merge batch (docs/merge-batch.md): N issues of one repository handed
 * over once, at t0, and nothing more from Mihenk until the tool stops. A batch
 * adapter gets every task in one call and returns a result per task.
 */

/** One task of a batch: what an attempt gets, without the signal and the progress callback, which are the batch's. */
export type BatchTaskInput = Omit<AttemptInput, 'signal' | 'onProgress' | 'isolation' | 'pauseClock' | 'offClock'>;

export type BatchInput = {
  /** The merge batch's name (taskset.yaml `merge_batches:`). */
  name: string;
  /** The batch's workspace: it holds the one clone, except for an arm that gives each task a clone of its own. */
  root: string;
  /** Where the adapter keeps the batch's own files; the transcripts that belong to no one task go in transcripts/ here. */
  batchDir: string;
  tasks: BatchTaskInput[];
  models: ModelSetting;
  /** The batch's budget: the sum of the tasks' minutes, and of their money caps where they have one. */
  budget: { minutes: number; usd?: number };
  isolation?: Isolation;
  /** Every task is an issue of one repository, delivered by pull request to the world. */
  world: MergeWorld;
  /** As in an attempt: stops the batch's clock while a person holds the tool up. */
  pauseClock?(): () => void;
  signal: AbortSignal;
  onProgress(task: string | null, event: { stage?: string; round?: number; note?: string }): void;
};

/**
 * The world of a merge batch as an arm sees it: one bare remote (every task's
 * `remoteDir`), a `gh` that reaches it, and the pull requests as they stand.
 * Each task's `issue.markdown` already opens with the world's sentence.
 */
export type MergeWorld = {
  remoteDir: string;
  /** A folder whose `gh` is the world's stand-in: first on the tool's PATH. */
  ghBin: string;
  /** The stand-in's state folder and program, for an arm that writes its own `gh` (Lonca's shim). */
  stateDir: string;
  program: string[];
  /** The branch each task is asked to deliver from, for the arms that are told one. */
  branchOf(task: string): string;
  /**
   * Each task's pull requests as the world holds them now, oldest first,
   * every pull request given to one task at most (world.ts, assignPrs): pass
   * every task of the batch, so another task's PR is never read as this one's.
   */
  prs(matches: TaskMatch[]): Promise<Map<string, WorldPr[]>>;
};

export type BatchTaskResult = AttemptResult & {
  /** When the task settled (done, a final question, gave up), in ms after t0, without `heldMs`; null: it never settled before the batch ended. */
  settledMs: number | null;
  /** How long Mihenk itself held this one task up while the others went on (its wait on a stop that was a card). */
  heldMs?: number;
  /** The tool itself said this task was done; false when Mihenk graded what was committed at the batch's end. */
  claimedDone: boolean;
  /** The task ended on a question the tool keeps for the person (Lonca's `operatorMayAnswer: false`). */
  personOnly?: boolean;
  /** How this task's pull requests are known, when the arm names them its own way (Lonca's story key). */
  prMatch?: PrMatch;
};

/** What ended a batch: every task settled, the tool stopped by itself, the time or money budget, the run was interrupted, or the tool failed. */
export type BatchEnd = 'settled' | 'tool-stopped' | 'time-budget' | 'money-cap' | 'interrupted' | 'error';

export type BatchResult = {
  tasks: Record<string, BatchTaskResult>;
  /** Usage that belongs to no one task (a shared session, the leads): counted in the batch's cost, never in a task's. */
  sharedUsage: ModelUsage[];
  endedBy: BatchEnd;
  /** When the tool stopped or the batch was ended, in ms after t0 (the hand-over). */
  endedMs: number;
  /** t0 itself, in epoch ms, where the adapter knows it (a merge batch times its merges from it); absent: the runner's call. */
  t0?: number;
  toolVersion: string;
  /** Standing replies given to the batch as a whole (a one-session arm), beside the per-task ones. */
  sharedReplies?: AttemptReply[];
  /** The simulated person of an arm that has one, for the whole batch; their messages about one issue are also that task's `replies`. */
  person?: PersonReport;
  /** As for an attempt, over the whole batch: every hand-over with the issues given in it. */
  acts?: PersonAct[];
  details: Record<string, unknown>;
};

export interface BatchAdapter {
  id: string;
  arm: string;
  /** Present on a reference arm: the label every report shows with it; such an arm is never a headline. */
  reference?: string;
  versions(): Promise<Record<string, string>>;
  /** As for a per-task arm: why this arm does not exist on a fixture, or null. */
  refuses?(fixture: Fixture): string | null;
  /** Whether the tool can start at all here, for every task of the batch; a message is a setup error (`infra`) before the hand-over. */
  preflight?(input: BatchInput): Promise<string | null>;
  claudeProfileKind?(): 'dedicated' | 'personal';
  runBatch(input: BatchInput): Promise<BatchResult>;
}
