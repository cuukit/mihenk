import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { batchBranch } from '../../src/adapters/batch-branches.js';
import type { BatchAdapter, BatchEnd, BatchInput, BatchResult, BatchTaskResult, Claim } from '../../src/adapters/types.js';
import { git, gitTry } from '../../src/util/git.js';

/** What the fake tool does with one task of the batch. */
export type FakeBatchTask = {
  claim: Claim;
  /** A patch committed on the task's own batch branch in its clone. */
  patch?: string;
  /** The tool said it was done; default: claim is done. */
  claimedDone?: boolean;
  settledMs?: number | null;
  question?: string;
  personOnly?: boolean;
  /** Commit this task's patch on its branch in this other task's clone instead (interference). */
  into?: string;
};

/**
 * A test-only batch adapter: does to each clone what it is told, so the
 * batch runner, grader and figures can be reached end to end without a model.
 */
export class FakeBatchAdapter implements BatchAdapter {
  readonly id = 'fake';
  calls: BatchInput[] = [];
  constructor(
    readonly arm: string,
    private readonly script: Record<string, FakeBatchTask>,
    private readonly o: { endedBy?: BatchEnd; peak?: number | null; reference?: string; shared?: string } = {},
  ) {
    if (o.reference) this.reference = o.reference;
  }
  reference?: string;

  async versions(): Promise<Record<string, string>> {
    return { fake: '1.0.0' };
  }

  async runBatch(input: BatchInput): Promise<BatchResult> {
    this.calls.push(input);
    const byKey = new Map(input.tasks.map((t) => [t.issue.key, t]));
    const tasks: Record<string, BatchTaskResult> = {};
    if (this.o.shared !== undefined) {
      await mkdir(path.join(input.batchDir, 'transcripts'), { recursive: true });
      await writeFile(path.join(input.batchDir, 'transcripts', 'session.jsonl'), this.o.shared);
    }
    for (const t of input.tasks) {
      const s = this.script[t.issue.key] ?? { claim: 'gave-up' };
      let branch: string | null = null;
      if (s.patch) {
        const where = s.into ? byKey.get(s.into)!.repoDir : t.repoDir;
        await git(where, ['switch', '-q', '-c', batchBranch(t.issue.key)]);
        const r = await gitTry(where, ['apply', s.patch]);
        if (r.code !== 0) throw new Error(`fake: patch does not apply: ${r.stderr}`);
        await git(where, ['add', '-A']);
        await git(where, ['commit', '-q', '-m', 'fake work']);
        await git(where, ['switch', '-q', 'main']);
        if (!s.into) branch = batchBranch(t.issue.key);
      }
      tasks[t.issue.key] = {
        claim: s.claim,
        branch,
        where: 'clone',
        usage: [{ model: 'claude-haiku-5-5', input: 1000, output: 200, cacheCreate: 0, cacheRead: 0 }],
        turns: 1,
        toolVersion: 'fake 1.0.0',
        claimedDone: s.claimedDone ?? s.claim === 'done',
        settledMs: s.settledMs === undefined ? 1000 : s.settledMs,
        ...(s.question ? { question: s.question } : {}),
        ...(s.personOnly ? { personOnly: true } : {}),
      };
    }
    return {
      tasks,
      sharedUsage: [],
      peakParallelism: this.o.peak === undefined ? input.tasks.length : this.o.peak,
      parallelismNote: 'fake',
      endedBy: this.o.endedBy ?? 'settled',
      endedMs: 2000,
      toolVersion: 'fake 1.0.0',
      details: {},
    };
  }
}
