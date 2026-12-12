import type { Adapter, BatchAdapter, BatchInput, BatchResult, BatchTaskResult } from './types.js';

/** The label every report shows with the fanout arm (docs/batch.md). */
export const FANOUT_LABEL = 'Mihenk starts N stock sessions at once: a script, not a product';

/**
 * `claude-code/fanout`, a labelled reference and never a headline: the N
 * tasks of a batch as N independent per-task stock sessions, exactly like
 * the per-task arm, all started at t0. The parallelism is Mihenk's own
 * orchestration handed to the baseline, which is why it is a reference.
 */
export class FanoutBatchAdapter implements BatchAdapter {
  readonly id: string;
  readonly arm: string;
  readonly reference = FANOUT_LABEL;

  constructor(private readonly single: Adapter) {
    this.id = `${single.id}/fanout`;
    this.arm = `${single.arm}/fanout`;
  }

  versions(): Promise<Record<string, string>> {
    return this.single.versions();
  }

  claudeProfileKind(): 'dedicated' | 'personal' {
    return this.single.claudeProfileKind?.() ?? 'personal';
  }

  async preflight(input: BatchInput): Promise<string | null> {
    if (!this.single.preflight) return null;
    for (const t of input.tasks) {
      const p = await this.single.preflight({ ...t, signal: input.signal, onProgress: () => undefined, ...(input.isolation ? { isolation: input.isolation } : {}) });
      if (p) return `${t.issue.key}: ${p}`;
    }
    return null;
  }

  async runBatch(input: BatchInput): Promise<BatchResult> {
    const t0 = Date.now();
    const toolVersion = Object.values(await this.versions()).join(', ');
    const tasks: Record<string, BatchTaskResult> = {};
    const errors: Record<string, string> = {};
    await Promise.all(
      input.tasks.map(async (t) => {
        try {
          // each session keeps the task's own budget, as on the per-task arm; the batch's hard stop is the runner's
          const r = await this.single.run({ ...t, signal: input.signal, onProgress: (ev) => input.onProgress(t.issue.key, ev), ...(input.isolation ? { isolation: input.isolation } : {}) });
          tasks[t.issue.key] = { ...r, settledMs: Date.now() - t0, claimedDone: r.claim === 'done' && r.details?.endedBy !== 'budget-cap' };
        } catch (e) {
          errors[t.issue.key] = (e as Error).message;
          tasks[t.issue.key] = { claim: 'error', error: `the session failed: ${(e as Error).message}`, branch: null, where: 'clone', usage: [], turns: null, toolVersion, settledMs: Date.now() - t0, claimedDone: false };
        }
      }),
    );
    return {
      tasks,
      sharedUsage: [],
      peakParallelism: input.tasks.length,
      parallelismNote: 'N: Mihenk started every session at t0',
      endedBy: input.signal.aborted ? 'interrupted' : 'settled',
      endedMs: Date.now() - t0,
      toolVersion,
      details: { sessions: input.tasks.length, ...(Object.keys(errors).length ? { errors } : {}) },
    };
  }
}
