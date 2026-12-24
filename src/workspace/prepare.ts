import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { LoadedFixture } from '../tasks/types.js';
import { removeTree } from '../util/fs.js';
import { BASE_IDENTITY, git } from '../util/git.js';
import { privateDir } from '../util/private.js';
import { browserProblem } from './browser.js';
import { provideDeps, runBuild } from './deps.js';
import { materializeBase, SourceError } from './source.js';

export type Workspace = {
  /** Everything of the attempt lives here; nothing of the task repository does. */
  root: string;
  repoDir: string;
  remoteDir: string;
  attemptDir: string;
  baseSha: string;
  installLog: string;
  installCached: boolean;
  /** Wall time of the install (or of the copy from the dependency cache). */
  installMs: number;
  /** A real task: the upstream commit the base commit was exported from. */
  upstreamSha: string | null;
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
 * a fixed identity and date, so the sha depends on the tree alone. For a real
 * task the tree is a history-free export of the upstream base commit: one
 * commit, so the future fix is not in the object store, and no remote that
 * points upstream. Every exported file is committed, even one the
 * repository's .gitignore would ignore (it was tracked upstream).
 */
export async function makeBaseRepo(fixture: LoadedFixture, dir: string): Promise<string> {
  await materializeBase(fixture, dir);
  await git(dir, ['init', '-q', '-b', 'main']);
  if (!fixture.repoDir) {
    // the bytes as upstream committed them: no end-of-line or filter conversion by the tree's .gitattributes
    await writeFile(path.join(dir, '.git', 'info', 'attributes'), '* -text -eol -filter -ident -working-tree-encoding\n');
  }
  await git(dir, ['add', '-A', ...(fixture.repoDir ? [] : ['-f'])]);
  await git(dir, ['commit', '-q', '--no-verify', '-m', `Base of ${fixture.spec.id}`], BASE_IDENTITY);
  return (await git(dir, ['rev-parse', 'HEAD'])).trim();
}

/**
 * A fresh attempt: the fixture's tree as a base commit, pushed to a bare
 * remote, dependencies copied from the base's cache. The tool's git identity
 * lives in the clone's own config so the person's global config (signing,
 * hooks) does not apply. The folder is a private one below the run's parent
 * (util/private.ts), with an unguessable name.
 */
export async function prepareWorkspace(fixture: LoadedFixture, signal?: AbortSignal): Promise<Workspace> {
  const root = await privateDir('attempt');
  const repoDir = path.join(root, 'repo');
  // whatever modes the tool left in its clone: a folder that will not go is no attempt's failure, and the run's parent goes at the end
  const cleanup = async () => void (await removeTree(root));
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
    const inst = await provideDeps(fixture, repoDir, signal);
    if (!inst.ok) throw new InfraError(`install failed for fixture ${fixture.spec.id}`, inst.log);
    // the tool starts from a built base, as a developer would; the grader builds the branch again
    const built = await runBuild(fixture.spec, repoDir, signal);
    if (!built.ok) throw new InfraError(`the build failed on the untouched base of fixture ${fixture.spec.id}`, built.log);
    const noBrowser = await browserProblem(fixture.spec, repoDir);
    if (noBrowser) throw new InfraError(noBrowser);
    const installLog = fixture.spec.build?.length ? `${inst.log}== build\n${built.log}` : inst.log;
    return { root, repoDir, remoteDir, attemptDir, baseSha, installLog, installCached: inst.cached, installMs: inst.ms, upstreamSha: fixture.base ?? null, cleanup };
  } catch (e) {
    await cleanup();
    if (e instanceof InfraError) throw e;
    if (e instanceof SourceError) throw new InfraError(`the base of fixture ${fixture.spec.id} could not be provided: ${e.message}`);
    throw new InfraError(`workspace preparation failed: ${(e as Error).message}`);
  }
}
