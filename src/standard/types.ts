export const STANDARD = '1.0' as const;
/**
 * Method revision of the 1.0 candidate. It changes whenever what a trial
 * measures changes. Runs of different revisions are never scored together,
 * compared or re-read under newer rules. A run without one is revision 1.
 */
export const REVISION = 2 as const;
export const TRACKS = ['autonomy','reliability','verification','coordination','recovery','long-horizon'] as const;
export type Track = typeof TRACKS[number];
export type Task = {
  id: string;
  track: Track;
  stages: string[];
  rollbackFile?: string;
  timeoutSeconds: number;
  family?: string;
  interaction?: { stage: number; questions: Record<string, string> };
  injections?: { stage: number; file: string; content: string }[];
};
export type Suite = { version: typeof STANDARD; name: string; repeats: number; tasks: Task[] };
export type StageResources = {
  stage: number;
  invocation: number;
  wallMs: number;
  peakMemoryBytes: number | null;
  meanCpuPercent: number | null;
  samples: number;
  oomKilled: boolean;
  /** A sample reached the PID limit, and the runner stopped the container. Observed only while sampling. */
  pidsExhausted: boolean;
};
export type Trial = {
  task: string;
  repeat: number;
  outcome: 'passed'|'failed'|'timeout'|'infra';
  /** Questions the runner could not answer: an undeclared key, another stage, or a key already answered. Observed, never self-reported. */
  help: number;
  /** Declared questions the runner answered, each once. Observed by the runner. */
  clarifications: number;
  elapsedMs: number;
  resources?: { stages: StageResources[] };
};
export type Run = { version: typeof STANDARD; revision: typeof REVISION; suiteHash: string; environmentId: string; modelId: string; participant: string; trials: Trial[] };
export type Request = {
  version: typeof STANDARD;
  task: string;
  stage: number;
  stages: number;
  issue: string;
  remainingMs: number;
  /** Present on the invocation that follows a question. A null answer means the runner had none to give. */
  reply?: { question: string; answer: string | null };
};
/** A participant ends every invocation with exactly one of these, as one JSON document on stdout. */
export type Response = { status: 'done' } | { status: 'question'; question: string };
/** Invocations a participant gets for one stage, questions included. One more fails the trial. */
export const STAGE_TURNS = 8;
