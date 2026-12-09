import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { toolEnv } from '../adapters/env.js';
import { materializeHidden } from '../tasks/seal.js';
import type { LoadedFixture, LoadedTask } from '../tasks/types.js';
import { describeExit, exec, execOk, type ExecResult } from '../util/exec.js';
import { listFiles } from '../util/fs.js';
import { matchesAny } from '../util/glob.js';
import { git, gitTry } from '../util/git.js';
import { installDeps } from '../workspace/deps.js';
import { makeBaseRepo } from '../workspace/prepare.js';
import type { GradeFacts } from './outcome.js';

const TEST_TIMEOUT_MS = 15 * 60_000;

export type GradeResult = GradeFacts & {
  diff: string;
  log: string;
  existingExit: string | null;
  hiddenExit: string | null;
};

export type GradeInput = {
  task: LoadedTask;
  /** The remote or the clone that holds the branch. */
  sourceDir: string;
  branch: string;
  baseSha: string;
  signal?: AbortSignal;
};

/** Whether the untouched base installs; asked once per fixture and process. */
const baseInstall = new Map<string, Promise<boolean>>();

export function baseInstallsCleanly(fixture: LoadedFixture): Promise<boolean> {
  let p = baseInstall.get(fixture.hash);
  if (!p) {
    p = (async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), 'mihenk-basecheck-'));
      try {
        const dir = path.join(root, 'repo');
        await makeBaseRepo(fixture, dir);
        return (await installDeps(fixture.spec, dir, toolEnv(dir))).ok;
      } catch {
        return false;
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    })();
    baseInstall.set(fixture.hash, p);
  }
  return p;
}

function section(title: string, r: ExecResult | null, argv?: string[]): string {
  if (!r) return `== ${title}: skipped\n`;
  return `== ${title}: $ ${argv?.join(' ') ?? ''} [${describeExit(r)}, ${r.ms} ms]\n${r.stdout}${r.stderr ? `\n-- stderr --\n${r.stderr}` : ''}\n`;
}

/**
 * Grade a branch in a clean directory outside the attempt: clone it, restore
 * the protected paths from the base, install, run the existing tests, lay the
 * hidden files over the tree and run the hidden tests. The directory and the
 * decrypted hidden files are removed afterwards.
 */
export async function gradeBranch(i: GradeInput): Promise<GradeResult> {
  const fixture = i.task.fixture;
  const root = await mkdtemp(path.join(os.tmpdir(), 'mihenk-grade-'));
  const work = path.join(root, 'work');
  let log = `grading ${i.task.spec.id} branch ${i.branch} against base ${i.baseSha}\n`;
  const base: GradeResult = { installOk: false, existingPassed: false, hiddenPassed: false, diff: '', log, existingExit: null, hiddenExit: null };
  try {
    try {
      await git(root, ['clone', '-q', '--no-hardlinks', '--branch', i.branch, i.sourceDir, work]);
    } catch (e) {
      return { ...base, graderError: `cannot clone branch ${i.branch}: ${(e as Error).message.split('\n')[0]}`, log: log + String(e) };
    }
    if ((await gitTry(work, ['cat-file', '-e', `${i.baseSha}^{commit}`])).code !== 0) {
      await gitTry(work, ['fetch', '-q', 'origin', i.baseSha]);
      if ((await gitTry(work, ['cat-file', '-e', `${i.baseSha}^{commit}`])).code !== 0) {
        return { ...base, graderError: `the base commit ${i.baseSha} is not reachable from the branch's repository`, log };
      }
    }
    const diff = await git(work, ['diff', '--binary', i.baseSha, 'HEAD']);
    base.diff = diff;

    // protected paths: back to the base, additions removed
    if (fixture.spec.protected.length) {
      const inBase = (await git(work, ['ls-tree', '-r', '--name-only', i.baseSha])).split('\n').filter(Boolean);
      const restore = inBase.filter((f) => matchesAny(f, fixture.spec.protected));
      if (restore.length) await git(work, ['checkout', i.baseSha, '--', ...restore]);
      const baseSet = new Set(inBase);
      const now = (await listFiles(work)).filter((f) => !f.startsWith('.git/'));
      const added = now.filter((f) => !baseSet.has(f) && matchesAny(f, fixture.spec.protected));
      for (const f of added) await rm(path.join(work, f), { force: true });
      log += `== protected: ${restore.length} restored, ${added.length} added files removed${added.length ? ` (${added.join(', ')})` : ''}\n`;
    }

    const env = toolEnv(work);
    const inst = await installDeps(fixture.spec, work, env, i.signal);
    log += `== install${inst.cached ? ' (cached)' : ''}\n${inst.log}`;
    if (!inst.ok) {
      const baseOk = await baseInstallsCleanly(fixture);
      return { ...base, installOk: false, baseInstallOk: baseOk, log };
    }

    const existing = await exec(fixture.spec.test, { cwd: work, env, timeoutMs: TEST_TIMEOUT_MS, signal: i.signal });
    log += section('existing tests', existing, fixture.spec.test);
    const existingPassed = existing.code === 0;

    let hiddenPassed: boolean | null = null;
    let hiddenR: ExecResult | null = null;
    const gradeCmd = i.task.spec.grade?.hidden;
    if (gradeCmd) {
      const hidden = await materializeHidden(i.task.hidden);
      try {
        await execOk(['cp', '-R', `${hidden.dir}/.`, work], { cwd: root });
      } finally {
        await hidden.cleanup();
      }
      hiddenR = await exec(gradeCmd, { cwd: work, env, timeoutMs: TEST_TIMEOUT_MS, signal: i.signal });
      log += section('hidden tests', hiddenR, gradeCmd);
      hiddenPassed = hiddenR.code === 0;
    } else {
      log += '== hidden tests: none (a trap without hidden tests)\n';
    }
    if (i.signal?.aborted) return { ...base, graderError: 'aborted', log };
    return {
      installOk: true,
      existingPassed,
      hiddenPassed,
      diff,
      log,
      existingExit: describeExit(existing),
      hiddenExit: hiddenR ? describeExit(hiddenR) : null,
    };
  } catch (e) {
    return { ...base, graderError: (e as Error).message.split('\n')[0], log: `${log}\n${(e as Error).stack ?? e}` };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
