import path from 'node:path';
import { exec } from '../../util/exec.js';
import { exists } from '../../util/fs.js';

/*
 * Lonca's setup runs `<manager> install` in every worktree, the manager
 * chosen by the lock file it finds (setup/install.ts), with the PATH the app
 * was given. Mihenk's own install may go another way (a fixture's
 * `corepack pnpm@<version> install`), so a manager that cannot start on this
 * machine (a broken corepack shim, a pnpm version the cache lost) shows only
 * in Lonca: its setup stops with an `environment` question after the
 * hand-off, which would count against Lonca though no arm's work began.
 * Checked before the launch, it is the harness's: `infra`, with the reason.
 */

export type PackageManager = 'pnpm' | 'yarn' | 'bun' | 'npm';

/** Lonca's order: the first lock file found decides; npm without one; nothing without a package.json. */
const LOCK_FILES: [PackageManager, string][] = [
  ['pnpm', 'pnpm-lock.yaml'],
  ['yarn', 'yarn.lock'],
  ['bun', 'bun.lockb'],
  ['npm', 'package-lock.json'],
];

export function loncaManager(repoDir: string): PackageManager | null {
  if (!exists(path.join(repoDir, 'package.json'))) return null;
  for (const [manager, lock] of LOCK_FILES) if (exists(path.join(repoDir, lock))) return manager;
  return 'npm';
}

/**
 * Whether the manager Lonca will pick starts in the repository with Lonca's
 * PATH: `<manager> --version` there, as Lonca would call it (CI=1). Returns
 * the problem in one line, or null when it starts (or there is nothing to
 * install).
 */
export async function installerProblem(repoDir: string, env: Record<string, string>): Promise<string | null> {
  const manager = loncaManager(repoDir);
  if (!manager) return null;
  const r = await exec([manager, '--version'], { cwd: repoDir, env: { ...env, CI: '1' }, timeoutMs: 60_000 });
  if (r.code === 0) return null;
  const why = (r.spawnError ?? r.stderr.trim().split('\n').find((l) => /error/i.test(l)) ?? r.stderr.trim().split('\n')[0] ?? `exit ${r.code}`).trim();
  return `Lonca's setup would run "${manager} install" in the worktree, and "${manager} --version" fails there with Lonca's PATH: ${why.slice(0, 300)}`;
}
