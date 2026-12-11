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
  /** Every standing reply given, in order: the question it answered and what was sent (counted as human effort, docs/protocol.md). */
  replies?: AttemptReply[];
  toolVersion: string;       // e.g. `claude --version`
  details?: Record<string, unknown>;   // tool-specific figures (rounds, stage costs…)
  error?: string;
};
export type AttemptReply = { question: string; answer: string };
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
