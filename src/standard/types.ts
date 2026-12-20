export const STANDARD = '1.0' as const;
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
};
export type Trial = {
  task: string;
  repeat: number;
  outcome: 'passed'|'failed'|'timeout'|'infra';
  help: number;
  clarifications?: number;
  elapsedMs: number;
  resources?: { stages: StageResources[] };
};
export type Run = { version: typeof STANDARD; suiteHash: string; environmentId: string; modelId: string; participant: string; trials: Trial[] };
export type Request = {
  version: typeof STANDARD;
  task: string;
  stage: number;
  stages: number;
  issue: string;
  remainingMs: number;
  reply?: { question: string; answer: string };
};
