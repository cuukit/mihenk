import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { LoadedFixture } from '../tasks/types.js';
import { copyTree } from '../util/fs.js';
import { BASE_IDENTITY, git } from '../util/git.js';
import { installDeps } from './deps.js';
import { toolEnv } from '../adapters/env.js';

export type Workspace = {
  /** Everything of the attempt lives here; nothing of the task repository does. */
  root: string;
  repoDir: string;
  remoteDir: string;
  attemptDir: string;
  baseSha: string;
  installLog: string;
  installCached: boolean;
  cleanup(): Promise<void>;
};

export class InfraError extends Error {
  constructor(message: string, readonly log = '') {
    super(message);
    this.name = 'InfraError';
  }
}

/**
 * Build the base commit of a fixture in `dir`: a fresh repository on main with
 * a fixed identity and date, so the sha depends on the tree alone.
 */
export async function makeBaseRepo(fixture: LoadedFixture, dir: string): Promise<string> {
  await copyTree(fixture.repoDir, dir);
  await git(dir, ['init', '-q', '-b', 'main']);
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-q', '--no-verify', '-m', `Base of ${fixture.spec.id}`], BASE_IDENTITY);
  return (await git(dir, ['rev-parse', 'HEAD'])).trim();
}

/**
 * A fresh attempt: the fixture's tree as a base commit, pushed to a bare
 * remote, dependencies installed. The tool's git identity lives in the clone's
 * own config so the person's global config (signing, hooks) does not apply.
 */
export async function prepareWorkspace(fixture: LoadedFixture, signal?: AbortSignal): Promise<Workspace> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mihenk-attempt-'));
  const cleanup = () => rm(root, { recursive: true, force: true });
  const repoDir = path.join(root, 'repo');
  const remoteDir = path.join(root, 'remote.git');
  const attemptDir = path.join(root, 'adapter');
  try {
    await mkdir(attemptDir);
    const baseSha = await makeBaseRepo(fixture, repoDir);
    await git(root, ['init', '-q', '--bare', '-b', 'main', remoteDir]);
    await git(repoDir, ['remote', 'add', 'origin', remoteDir]);
    await git(repoDir, ['push', '-q', '-u', 'origin', 'main']);
    const hooks = path.join(root, 'no-hooks');
    await mkdir(hooks);
    for (const [k, v] of [
      ['user.name', 'Mihenk Agent'],
      ['user.email', 'agent@mihenk.invalid'],
      ['commit.gpgsign', 'false'],
      ['tag.gpgsign', 'false'],
      ['core.hooksPath', hooks],
    ] as const) {
      await git(repoDir, ['config', k, v]);
    }
    const inst = await installDeps(fixture.spec, repoDir, toolEnv(repoDir), signal);
    if (!inst.ok) throw new InfraError(`install failed for fixture ${fixture.spec.id}`, inst.log);
    return { root, repoDir, remoteDir, attemptDir, baseSha, installLog: inst.log, installCached: inst.cached, cleanup };
  } catch (e) {
    await cleanup();
    if (e instanceof InfraError) throw e;
    throw new InfraError(`workspace preparation failed: ${(e as Error).message}`);
  }
}
