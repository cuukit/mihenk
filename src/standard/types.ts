export const STANDARD = '1.0' as const;
export const TRACKS = ['autonomy','reliability','verification','coordination','recovery','long-horizon'] as const;
export type Track = typeof TRACKS[number];
export type Task = { id: string; track: Track; stages: string[]; rollbackFile?: string; timeoutSeconds: number };
export type Suite = { version: typeof STANDARD; name: string; repeats: number; tasks: Task[] };
export type Trial = { task: string; repeat: number; outcome: 'passed'|'failed'|'timeout'|'infra'; help: number; elapsedMs: number };
export type Run = { version: typeof STANDARD; suiteHash: string; environmentId: string; modelId: string; participant: string; trials: Trial[] };
export type Request = { version: typeof STANDARD; task: string; stage: number; stages: number; issue: string; remainingMs: number };
