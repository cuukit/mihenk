import path from 'node:path';
import { gitTry } from '../../util/git.js';
import { LOCAL_PREFIX } from './config.js';

const STORY = new RegExp(`(?:^|[^a-z0-9])(${LOCAL_PREFIX}-\\d+)(?![a-z0-9])`, 'i');

/** The story a path or a branch is named after, or null: Lonca names a task's worktree, branch and story folder after the key. */
export function storyIn(name: string): string | null {
  for (const part of name.split(path.sep)) {
    const found = STORY.exec(part)?.[1];
    if (found) return found.toUpperCase();
  }
  return null;
}

/**
 * Whether a Lonca task left nothing of its own: no branch that differs from
 * the main it was cut from, and no file changed or left in its worktree. It is
 * what `hasWorkIn` asks of a Claude Code clone, and read with git alone.
 * `story`: the task's key in a merge batch, where the clone holds every
 * task's branch; null for an attempt, whose every branch is the one task's.
 * What git cannot answer counts as a change, and so does a branch cut from
 * another task's unmerged work: neither may turn a give-up into a question.
 */
export async function nothingChanged(repoDir: string, baseSha: string, story: string | null): Promise<boolean> {
  return (await changedAnything(repoDir, baseSha, story)) === false;
}

/** The same question for who must tell a change from git not answering, which is null here. */
export async function changedAnything(repoDir: string, baseSha: string, story: string | null): Promise<boolean | null> {
  const mine = (name: string) => story === null || storyIn(name) === story;
  const [refs, trees] = [
    await gitTry(repoDir, ['for-each-ref', '--format=%(refname:short)', 'refs/heads']),
    await gitTry(repoDir, ['worktree', 'list', '--porcelain']),
  ];
  if (refs.code !== 0 || trees.code !== 0) return null;
  const branches = refs.stdout.split('\n').filter((b) => b && b !== 'main' && mine(b));
  // the first one listed is the clone itself, which is no task's
  const worktrees = trees.stdout
    .split('\n\n')
    .slice(1)
    .map((block) => ({ dir: /^worktree (.+)$/m.exec(block)?.[1], branch: /^branch refs\/heads\/(.+)$/m.exec(block)?.[1] ?? '' }))
    .filter((w): w is { dir: string; branch: string } => !!w.dir && (mine(path.basename(w.dir)) || mine(w.branch)));
  const main = (await gitTry(repoDir, ['rev-parse', '--verify', '-q', 'refs/remotes/origin/main^{commit}'])).stdout.trim() || baseSha;
  const differs = async (dir: string, ref: string): Promise<boolean | null> => {
    const from = (await gitTry(dir, ['merge-base', main, ref])).stdout.trim();
    if (!from) return null;
    const { code } = await gitTry(dir, ['diff', '--quiet', from, ref]);
    return code === 0 ? false : code === 1 ? true : null;
  };
  const found: (boolean | null)[] = [];
  for (const b of branches) found.push(await differs(repoDir, b));
  for (const w of worktrees) {
    const status = await gitTry(w.dir, ['--no-optional-locks', 'status', '--porcelain']);
    found.push(status.code !== 0 ? null : status.stdout.trim() ? true : await differs(w.dir, 'HEAD'));
  }
  return found.includes(true) ? true : found.includes(null) ? null : false;
}
