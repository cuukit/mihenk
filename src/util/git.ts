import { exec, execOk, type ExecResult } from './exec.js';

/**
 * Mihenk's own git calls ignore the person's global and system git config, so
 * signing, hooks, templates or a default branch name there cannot change a base
 * commit's sha or make a step hang.
 */
export function gitEnv(extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    ...extra,
  };
}

/** The fixed identity and date of every base commit: same tree, same sha. */
export const BASE_IDENTITY = {
  GIT_AUTHOR_NAME: 'Mihenk',
  GIT_AUTHOR_EMAIL: 'base@mihenk.invalid',
  GIT_AUTHOR_DATE: '2026-01-01T00:00:00Z',
  GIT_COMMITTER_NAME: 'Mihenk',
  GIT_COMMITTER_EMAIL: 'base@mihenk.invalid',
  GIT_COMMITTER_DATE: '2026-01-01T00:00:00Z',
};

export async function git(cwd: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<string> {
  const r = await execOk(['git', ...args], { cwd, env: gitEnv(extraEnv) });
  return r.stdout;
}

export async function gitTry(cwd: string, args: string[], extraEnv: NodeJS.ProcessEnv = {}): Promise<ExecResult> {
  return exec(['git', ...args], { cwd, env: gitEnv(extraEnv) });
}
