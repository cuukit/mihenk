import type { ModelSetting } from '../models/settings.js';
import type { Fixture } from '../tasks/types.js';

export type { Fixture } from '../tasks/types.js';
export type { ModelSetting } from '../models/settings.js';

export type Claim = 'done' | 'asked' | 'gave-up' | 'timeout' | 'error';
export type ModelUsage = { model: string; input: number; output: number; cacheCreate: number; cacheRead: number };
export type AttemptInput = {
  attemptDir: string;        // where the adapter may keep its own files and must put transcripts/
  repoDir: string;           // the fresh clone, on main at the base commit, origin = the bare remote
  remoteDir: string;         // the bare remote
  baseSha: string;
  issue: { key: string; title: string; markdown: string };
  fixture: Fixture;          // install/test/gate/run commands
  models: ModelSetting;      // see models/<name>.yaml
  budget: { minutes: number; usd?: number };
  signal: AbortSignal;
  onProgress(event: { stage?: string; round?: number; note?: string }): void;
};
export type AttemptResult = {
  claim: Claim;
  branch: string | null;     // the branch holding the work, in the remote or the clone
  where: 'remote' | 'clone';
  usage: ModelUsage[];
  turns: number | null;
  question?: string;         // when claim is 'asked'
  toolVersion: string;       // e.g. `claude --version`
  details?: Record<string, unknown>;   // tool-specific figures (rounds, stage costs…)
  error?: string;
};
export interface Adapter { id: string; arm: string; versions(): Promise<Record<string,string>>; run(input: AttemptInput): Promise<AttemptResult>; }
