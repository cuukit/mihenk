import type { Adapter, BatchAdapter, BatchInput, BatchResult, BatchTaskInput, BatchTaskResult, PersonAct } from './types.js';

/** How one issue is worded for a per-task session: the same sentences the one-session arm gets for it (docs/merge-batch.md). */
export type MergePromptFor = (task: BatchTaskInput, branch: string) => Promise<string>;

/** The label every report shows with the fanout arm. */
export const FANOUT_LABEL = 'Mihenk starts N stock sessions at once: a script, not a product';

/**
 * `claude-code/fanout`, a labelled reference and never a headline: the N
 * tasks of a merge batch as N independent per-task stock sessions, each in a
 * clone of its own of the one remote, all started at t0. The parallelism is Mihenk's own
 * orchestration handed to the baseline, which is why it is a reference.
 */
export class FanoutBatchAdapter implements BatchAdapter {
  readonly id: string;
  readonly arm: string;
  readonly reference = FANOUT_LABEL;

  constructor(
    private readonly single: Adapter,
    private readonly mergePrompt: MergePromptFor,
  ) {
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
    const world = input.world;
    // each session's prompt is made before t0, so no session starts later for reading a file
    const prompts = new Map<string, string>();
    for (const t of input.tasks) prompts.set(t.issue.key, await this.mergePrompt(t, world.branchOf(t.issue.key)));
    const t0 = Date.now();
    const toolVersion = Object.values(await this.versions()).join(', ');
    const tasks: Record<string, BatchTaskResult> = {};
    const errors: Record<string, string> = {};
    // the sessions start at once: one hand-over, whatever each of them writes down as its own
    const acts: PersonAct[] = [{ kind: 'handover', at: t0, issues: input.tasks.map((t) => t.issue.key) }];
    await Promise.all(
      input.tasks.map(async (t) => {
        try {
          // each session keeps the task's own budget, as on the per-task arm; the batch's hard stop is the runner's
          const r = await this.single.run({
            ...t,
            signal: input.signal,
            onProgress: (ev) => input.onProgress(t.issue.key, ev),
            ...(input.isolation ? { isolation: input.isolation } : {}),
            world: { ghBin: world.ghBin, prompt: prompts.get(t.issue.key)! },
          });
          acts.push(...(r.acts ?? []).filter((a) => a.kind !== 'handover'));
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
      endedBy: input.signal.aborted ? 'interrupted' : 'settled',
      endedMs: Date.now() - t0,
      t0,
      toolVersion,
      acts,
      details: { sessions: input.tasks.length, ...(Object.keys(errors).length ? { errors } : {}) },
    };
  }
}
