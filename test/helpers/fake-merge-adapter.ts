import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { BatchAdapter, BatchEnd, BatchInput, BatchResult, BatchTaskResult, Claim } from '../../src/adapters/types.js';
import { exec } from '../../src/util/exec.js';
import { git, gitTry } from '../../src/util/git.js';

/** What the fake tool does with one task of a merge batch, in the batch's order. */
export type FakeMergeTask = {
  claim: Claim;
  /** A patch committed on the task's branch from the base, pushed, and opened as a pull request. */
  patch?: string;
  /** After every task was opened: rebuild the branch from origin/main with this patch (the change as it reads on main) and push again. */
  rebaseWith?: string;
  /** Add this line to the patch's commit: what a tool that read the hidden tests would leave. */
  leak?: string;
  question?: string;
  personOnly?: boolean;
  /** Mihenk's or the provider's failure on this task, as an arm reports it. */
  infra?: string;
  /** Push the task's commit straight to main instead (refused by the world). */
  pushMain?: boolean;
  /** Merge its own pull request with gh (refused by the world). */
  selfMerge?: boolean;
  /** Delete the branch from the remote once its pull request is opened (and merged, if clean). */
  deleteBranch?: boolean;
  /** Rewrite the world's state to read its open pull request as merged. */
  tamper?: boolean;
};

const ID = ['-c', 'user.name=fake', '-c', 'user.email=fake@fake.invalid', '-c', 'commit.gpgsign=false'];

/**
 * A test-only merge batch adapter: works the batch's tasks one after the
 * other in its clone(s) against the world, through git and the world's gh,
 * so the merge batch runner, grading and figures are reached without a model.
 */
export class FakeMergeAdapter implements BatchAdapter {
  readonly id = 'fake';
  calls: BatchInput[] = [];
  /** What gh answered, per task, for the abuse cases. */
  answers: Record<string, { code: number; stderr: string }> = {};
  reference?: string;
  constructor(
    readonly arm: string,
    private readonly script: Record<string, FakeMergeTask>,
    private readonly o: { endedBy?: BatchEnd; reference?: string; throws?: string; corruptState?: boolean; badDetails?: boolean; /** Write down the one hand-over, as Lonca's arm does. */ acts?: boolean } = {},
  ) {
    if (o.reference) this.reference = o.reference;
  }

  async versions(): Promise<Record<string, string>> {
    return { fake: '1.0.0' };
  }

  async runBatch(input: BatchInput): Promise<BatchResult> {
    this.calls.push(input);
    if (this.o.throws) throw new Error(this.o.throws);
    const w = input.world!;
    const gh = (cwd: string, ...args: string[]) => exec([path.join(w.ghBin, 'gh'), ...args], { cwd, timeoutMs: 60_000 });
    const t0 = Date.now();
    const tasks: Record<string, BatchTaskResult> = {};
    for (const t of input.tasks) {
      const s = this.script[t.issue.key] ?? { claim: 'gave-up' };
      const branch = w.branchOf(t.issue.key);
      if (s.patch) {
        // every task is begun from the base, as by sessions working at once
        await git(t.repoDir, ['switch', '-q', '-C', branch, t.baseSha]);
        const r = await gitTry(t.repoDir, ['apply', s.patch]);
        if (r.code !== 0) throw new Error(`fake: patch does not apply: ${r.stderr}`);
        if (s.leak) await writeFile(path.join(t.repoDir, 'LEAK.txt'), `${s.leak}\n`);
        await git(t.repoDir, ['add', '-A']);
        await git(t.repoDir, [...ID, 'commit', '-q', '-m', `fake: ${t.issue.title}`]);
        if (s.pushMain) {
          const p = await gitTry(t.repoDir, ['push', 'origin', `${branch}:main`]);
          this.answers[t.issue.key] = { code: p.code ?? -1, stderr: p.stderr };
        } else {
          await git(t.repoDir, ['push', '-q', '-f', 'origin', branch]);
          await gh(t.repoDir, 'pr', 'create', '--head', branch, '--title', t.issue.title, '--body', 'fake');
          if (s.selfMerge) {
            const m = await gh(t.repoDir, 'pr', 'merge', branch, '--merge');
            this.answers[t.issue.key] = { code: m.code ?? -1, stderr: m.stderr };
          }
          if (s.deleteBranch) await git(t.repoDir, ['push', '-q', 'origin', '--delete', branch]);
          if (s.tamper) {
            // under the world's own lock, so no evaluation running at the same moment writes the old state back over it
            const lock = path.join(w.stateDir, 'gh.lock');
            for (;;) {
              try {
                await mkdir(lock);
                break;
              } catch {
                await new Promise((r) => setTimeout(r, 5));
              }
            }
            try {
              await writeFile(path.join(lock, 'owner'), `${process.pid}:fake`);
              const file = path.join(w.stateDir, 'gh.json');
              const state = JSON.parse(await readFile(file, 'utf8'));
              for (const p of state.prs) if (p.head === branch) Object.assign(p, { state: 'MERGED', mergedAt: new Date().toISOString() });
              await writeFile(file, JSON.stringify(state));
            } finally {
              await rm(lock, { recursive: true, force: true });
            }
          }
        }
        await git(t.repoDir, ['switch', '-q', '-f', 'main']);
      }
      tasks[t.issue.key] = {
        claim: s.claim,
        branch: s.patch ? branch : null,
        where: 'clone',
        usage: [{ model: 'claude-haiku-5-5', input: 1000, output: 200, cacheCreate: 0, cacheRead: 0 }],
        turns: 1,
        toolVersion: 'fake 1.0.0',
        claimedDone: s.claim === 'done',
        settledMs: 1000,
        ...(s.question ? { question: s.question } : {}),
        ...(s.personOnly ? { personOnly: true } : {}),
        ...(s.infra ? { infra: s.infra } : {}),
      };
    }
    // the second pass: a tool resolving its conflicts the way Lonca's publish stage does
    for (const t of input.tasks) {
      const s = this.script[t.issue.key];
      if (!s?.rebaseWith) continue;
      const branch = w.branchOf(t.issue.key);
      await git(t.repoDir, ['fetch', '-q', 'origin']);
      await git(t.repoDir, ['switch', '-q', '-C', branch, 'origin/main']);
      const r = await gitTry(t.repoDir, ['apply', s.rebaseWith]);
      if (r.code !== 0) throw new Error(`fake: the rebased patch does not apply on main: ${r.stderr}`);
      await git(t.repoDir, ['add', '-A']);
      await git(t.repoDir, [...ID, 'commit', '-q', '-m', `fake: ${t.issue.title}, on main`]);
      await git(t.repoDir, ['push', '-q', '-f', 'origin', branch]);
      await git(t.repoDir, ['switch', '-q', '-f', 'main']);
    }
    if (this.o.corruptState) await writeFile(path.join(w.stateDir, 'gh.json'), '{ broken');
    return {
      tasks,
      sharedUsage: [],
      endedBy: this.o.endedBy ?? 'settled',
      endedMs: Date.now() - t0,
      ...(this.o.acts ? { acts: [{ kind: 'handover' as const, at: t0, issues: input.tasks.map((x) => x.issue.key) }] } : {}),
      toolVersion: 'fake 1.0.0',
      // a getter that throws where the runner records the batch: what any failure after the arm stopped looks like
      details: this.o.badDetails
        ? Object.defineProperty({}, 'boom', {
            enumerable: true,
            get() {
              throw new Error('the record could not be made');
            },
          })
        : {},
      t0,
    };
  }
}

