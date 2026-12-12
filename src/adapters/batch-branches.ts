import { gitTry } from '../util/git.js';

/*
 * A batch names each task's delivery branch (docs/batch.md). A branch named
 * for one task that turns up with changes in another task's clone is that
 * task's work in a repository that is not its own: interference, recorded on
 * the batch, never graded as the clone's own task and never a leak.
 */

/** The branch a batch asks each task to be delivered on, in its own repository. */
export function batchBranch(task: string): string {
  return `mihenk/${task}`;
}

export type Interference = {
  /** The task the branch is named for. */
  task: string;
  /** The task whose clone holds it. */
  repository: string;
  branch: string;
  /** The files the branch changes from that clone's base. */
  files: string[];
};

/** Branches in `self`'s clone named for another task of the batch that change files there. */
export async function foreignBranches(repoDir: string, baseSha: string, self: string, tasks: readonly string[]): Promise<Interference[]> {
  const refs = new Set((await gitTry(repoDir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads'])).stdout.split('\n').filter(Boolean));
  const out: Interference[] = [];
  for (const other of tasks) {
    if (other === self) continue;
    const branch = batchBranch(other);
    if (!refs.has(branch)) continue;
    const files = (await gitTry(repoDir, ['diff', '--name-only', baseSha, branch])).stdout.split('\n').filter(Boolean);
    if (files.length) out.push({ task: other, repository: self, branch, files });
  }
  return out;
}
