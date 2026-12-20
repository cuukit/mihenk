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
  /** Recovery only: before stage 2 the whole checkout is restored to the base tree and HOME starts cold. */
  rollback?: true;
  timeoutSeconds: number;
  family?: string;
  /** What the task's owner can be asked: key → one-line description. Sent with every stage request; never the answers. */
  topics?: Record<string, string>;
  /**
   * Answers the runner gives at `stage`, every key also in `topics`. A required key
   * (the issue leaves it open) counts a clarification; an optional key (the issue
   * already settles it) counts help.
   */
  interaction?: { stage: number; required: Record<string, string>; optional?: Record<string, string> };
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
  /** A sample reached the PID limit. Recorded only: the runner does not stop the container for it. Observed only while sampling. */
  pidsExhausted: boolean;
};
/**
 * What the inference gateway saw during one trial (Docker mode with
 * `--gateway`), summed over its invocations. Every request the participant
 * sent counts in `requests`; `refused` counts those answered by the gateway
 * itself (403, 429, 400) and responses cut at a limit. Bytes are bodies only:
 * received from the participant, relayed from the upstream. `usage` sums the
 * configured pointers in JSON responses; a label never found is null.
 */
export type GatewayMeter = {
  requests: number; refused: number; requestBytes: number; responseBytes: number;
  byStatus: Record<string, number>;
  usage?: Record<string, number | null>;
  /** With `usage`: answers that could carry usage and were not read (not JSON, streamed, too large, cut or unfinished). Non-zero: usage is a lower bound. */
  usageUnread?: number;
};
/** Why a gateway trial has no meter. */
export const GATEWAY_UNMEASURED = ['not-started', 'meter-unreadable'] as const;
export type Trial = {
  task: string;
  repeat: number;
  outcome: 'passed'|'failed'|'timeout'|'infra';
  /** Questions that were not a required clarification: an optional key, an unknown key, another stage, or a repeat. Observed, never self-reported. Gates only the autonomy track. */
  help: number;
  /** Required keys asked at their stage, each counted once. Observed by the runner. Never lowers a score. */
  clarifications: number;
  elapsedMs: number;
  /** `gateway` only with a gateway: null when it was not measured (it never started, or a read failed). Never part of a score. */
  resources?: { stages: StageResources[]; gateway?: GatewayMeter | null; gatewayUnmeasured?: typeof GATEWAY_UNMEASURED[number] };
};
/**
 * What was evaluated, as opposed to where: the command and, locally, the
 * sha256 of every argument that names a regular file (the executable
 * included); in Docker mode the participant image id. Two runs compared by a
 * lift differ here, never in their environment.
 */
export type ParticipantPayload = { argv: string[]; files: Record<string, string>; imageId: string | null };
/**
 * A complete run has every planned trial. A void run stopped early, on an
 * infrastructure failure or a runtime change: it keeps the trials so far and
 * the reason, and it is never scored.
 */
export type Run = {
  version: typeof STANDARD; revision: typeof REVISION; status: 'complete' | 'void'; voidReason?: string;
  suiteHash: string; environmentId: string; modelId: string; participant: string; payload: ParticipantPayload; trials: Trial[];
};
export type Request = {
  version: typeof STANDARD;
  task: string;
  stage: number;
  stages: number;
  issue: string;
  remainingMs: number;
  /** The task's topics, when it has any: keys and descriptions, never answers. */
  topics?: Record<string, string>;
  /** Present on the invocation that follows a question. A null answer means the runner had none to give. */
  reply?: { question: string; answer: string | null };
};
/** A participant ends every invocation with exactly one of these, as one JSON document on stdout. */
export type Response = { status: 'done' } | { status: 'question'; question: string };
/** Invocations a participant gets for one stage, questions included. One more fails the trial. */
export const STAGE_TURNS = 8;
