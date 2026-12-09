import type { Claim, ModelUsage } from '../adapters/types.js';
import type { Outcome } from '../grader/outcome.js';
import type { ModelSetting } from '../models/settings.js';
import type { Area, Complexity, Kind, TaskSet } from '../tasks/types.js';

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
};

export type PlannedAttempt = { task: string; arm: string; n: number; retryOf?: number };

/** runs/<id>/run.json */
export type RunMeta = {
  schema: 1;
  id: string;
  tier: Tier;
  arms: string[];
  models: { name: string; hash: string; setting: ModelSetting };
  taskset: { version: string; fingerprint: string; tasks: Record<string, TaskMeta> };
  /** `margin` is δ in points, declared before the run for later comparisons. */
  options: { repeats: number; concurrency: number; sets: TaskSet[]; tasks: string[] | null; margin: number };
  versions: { mihenk: string; node: string; git: string; openssl: string; arms: Record<string, Record<string, string>> };
  machine: { platform: string; release: string; arch: string; cpu: string; cpus: number; memoryGb: number };
  plan: PlannedAttempt[];
  startedAt: string;
  endedAt: string | null;
  status: 'running' | 'finished' | 'interrupted';
  resumedAt?: string[];
};

export type GraderSummary = {
  installOk: boolean;
  baseInstallOk?: boolean;
  existingPassed: boolean;
  hiddenPassed: boolean | null;
  existingExit: string | null;
  hiddenExit: string | null;
  graderError?: string;
};

/** runs/<id>/attempts/<task>/<arm>/<n>/attempt.json */
export type AttemptRecord = {
  schema: 1;
  task: string;
  arm: string;
  n: number;
  retryOf?: number;
  taskHash: string;
  /** `aborted` attempts are kept but redone on resume. */
  status: 'finished' | 'aborted';
  outcome: Outcome | null;
  reason: string;
  claim: Claim | null;
  error?: string;
  question?: string;
  branch: string | null;
  where: 'remote' | 'clone' | null;
  usage: ModelUsage[];
  /** Recomputed from tokens at list price; null when a price is unknown. */
  costUsd: number | null;
  turns: number | null;
  toolVersion: string | null;
  details?: Record<string, unknown>;
  grader: GraderSummary | null;
  canaryHits: string[];
  /** Earlier tries of this attempt that ended as infra, kept under infra-try-<k>/. */
  infraRetries: number;
  startedAt: string;
  endedAt: string;
  wallMs: number;
};
