import { copyFile, lstat, mkdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { graderEnv } from '../adapters/env.js';
import { materializeHidden } from '../tasks/seal.js';
import type { LoadedFixture, LoadedTask } from '../tasks/types.js';
import { describeExit, exec, type ExecResult } from '../util/exec.js';
import { git, gitTry } from '../util/git.js';
import { privateDir, registerSensitive, removeSensitive, removeSensitiveLater, whenNoTools } from '../util/private.js';
import { isNoSpace } from '../util/disk.js';
import { timed } from '../util/timings.js';
import { baseBuilds, baseInstalls, commandTimeoutMs, provideDeps, runBuild } from '../workspace/deps.js';
import type { GradeFacts } from './outcome.js';
import { clearAncestors, isProtected, protectionFor, removeEscapingLinks, walkEntries, type ProtectionSpec } from './protect.js';

export type GradeResult = GradeFacts & {
  diff: string;
  log: string;
  existingExit: string | null;
  hiddenExit: string | null;
  /** Wall time of each grading step in ms: the installs (or copies from the cache) of both clones, the existing and the hidden tests. */
  timings?: { installMs: number[]; buildMs?: number[]; existingMs: number | null; hiddenMs: number | null };
  /**
   * The machine, not the branch, stopped the grading: a clone that failed or a
   * full disk, with git's or the system's own words. `validate` reports it as
   * a setup error, never as a verdict on the task.
   */
  setupError?: string;
  /** What the grader took away from the branch before grading, for the record. */
  cleaned?: { escapingLinks: string[]; protectedRestored: number; protectedRemoved: string[]; hiddenCollisions: string[] };
};

export type GradeInput = {
  task: LoadedTask;
  /** The remote or the clone that holds the branch. */
  sourceDir: string;
  branch: string;
  baseSha: string;
  signal?: AbortSignal;
  /**
   * Grade even while a tool process of this Mihenk is alive. Only `validate`,
   * which runs no tool, sets it; otherwise grading waits (see `whenNoTools`).
   */
  whileToolsRun?: boolean;
};

/** Whether the untouched base installs; asked once per fixture and process. */
const baseInstall = new Map<string, Promise<boolean>>();

export function baseInstallsCleanly(fixture: LoadedFixture): Promise<boolean> {
  let p = baseInstall.get(fixture.hash);
  if (!p) {
    p = baseInstalls(fixture).catch(() => false);
    baseInstall.set(fixture.hash, p);
  }
  return p;
}

function section(title: string, r: ExecResult | null, argv?: string[]): string {
  if (!r) return `== ${title}: skipped\n`;
  const left = r.leftovers?.length ? `\n-- ${r.leftovers.length} process(es) left running were killed --` : '';
  return `== ${title}: $ ${argv?.join(' ') ?? ''} [${describeExit(r)}, ${r.ms} ms]\n${r.stdout}${r.stderr ? `\n-- stderr --\n${r.stderr}` : ''}${left}\n`;
}

async function clone(root: string, name: string, i: GradeInput): Promise<string> {
  const work = path.join(root, name);
  // An empty template: no hooks copied into the clone, so none can run.
  await git(root, ['clone', '-q', '--no-hardlinks', '--template=', '--branch', i.branch, i.sourceDir, work]);
  if ((await gitTry(work, ['cat-file', '-e', `${i.baseSha}^{commit}`])).code !== 0) {
    await gitTry(work, ['fetch', '-q', 'origin', i.baseSha]);
    if ((await gitTry(work, ['cat-file', '-e', `${i.baseSha}^{commit}`])).code !== 0) {
      throw new GraderError(`the base commit ${i.baseSha} is not reachable from the branch's repository`);
    }
  }
  return work;
}

/** Mihenk's own failure while grading: `infra`. Anything the branch's content causes is not one. */
class GraderError extends Error {}

/**
 * Put every protected path back as the base has it: escaping links removed,
 * protected files restored (whatever is now at their place or above it),
 * protected paths the branch added removed.
 */
export async function protectTree(
  work: string,
  baseSha: string,
  spec: ProtectionSpec,
  inBase: string[],
  /**
   * The paths where the tree differs from the base, when the caller knows the
   * tree is a clean checkout of a commit (`git diff --name-only base HEAD`):
   * a protected file outside them is already the base's, so only these are
   * restored. Absent: every protected file is.
   */
  changed?: Set<string>,
): Promise<{ links: string[]; restored: number; removed: string[] }> {
  const links = await removeEscapingLinks(work);
  const restore = inBase.filter((f) => isProtected(f, spec) && (!changed || changed.has(f)));
  for (const f of restore) {
    await clearAncestors(work, f);
    await rm(path.join(work, f), { recursive: true, force: true });
  }
  for (let k = 0; k < restore.length; k += 200) await git(work, ['checkout', baseSha, '--', ...restore.slice(k, k + 200)]);
  const baseSet = new Set(inBase);
  const baseDirs = baseDirsOf(inBase);
  const removed: string[] = [];
  for (const e of await walkEntries(work)) {
    if (removed.some((r) => e.rel.startsWith(`${r}/`))) continue;
    if (baseSet.has(e.rel)) continue;
    // a folder the base has stays: only what the branch added inside it goes
    if (e.kind === 'dir' && (baseDirs.has(e.rel) || !isProtected(e.rel, spec))) continue;
    if (!isProtected(e.rel, spec)) continue;
    await rm(path.join(work, e.rel), { recursive: true, force: true });
    removed.push(e.rel);
  }
  return { links, restored: restore.length, removed };
}

/**
 * Clear the way for the hidden files: whatever the branch has at a hidden
 * file's path or above it (a file, a link, a folder) is removed, and a hidden
 * folder the base does not have is replaced whole, so nothing the tool put
 * next to the hidden tests runs with them.
 */
async function clearHiddenPaths(work: string, hiddenDir: string, baseDirs: Set<string>): Promise<string[]> {
  const removed: string[] = [];
  const entries = await walkEntries(hiddenDir);
  const tops = new Set<string>();
  for (const e of entries) {
    if (e.kind !== 'dir') continue;
    // the outermost hidden folder that the base does not have
    const parts = e.rel.split('/');
    for (let k = 1; k <= parts.length; k++) {
      const pre = parts.slice(0, k).join('/');
      if (!baseDirs.has(pre)) {
        tops.add(pre);
        break;
      }
    }
  }
  for (const t of tops) {
    removed.push(...(await clearAncestors(work, `${t}/x`)));
    if (await lstat(path.join(work, t)).then(() => true, () => false)) {
      await rm(path.join(work, t), { recursive: true, force: true });
      removed.push(t);
    }
  }
  for (const e of entries) {
    if (e.kind === 'dir') continue;
    removed.push(...(await clearAncestors(work, e.rel)));
    const p = path.join(work, e.rel);
    if (await lstat(p).then(() => true, () => false)) {
      await rm(p, { recursive: true, force: true });
      removed.push(e.rel);
    }
  }
  return [...new Set(removed)];
}

/** Copy the hidden files in, entry by entry, never through a link. */
async function layHidden(work: string, hiddenDir: string): Promise<void> {
  for (const e of await walkEntries(hiddenDir)) {
    const dest = path.join(work, e.rel);
    if (e.kind === 'dir') await mkdir(dest, { recursive: true });
    else if (e.kind === 'file') {
      await clearAncestors(work, e.rel);
      await mkdir(path.dirname(dest), { recursive: true });
      await copyFile(path.join(hiddenDir, e.rel), dest);
    }
  }
}

function baseDirsOf(inBase: string[]): Set<string> {
  const dirs = new Set<string>();
  for (const f of inBase) {
    const parts = f.split('/');
    for (let k = 1; k < parts.length; k++) dirs.add(parts.slice(0, k).join('/'));
  }
  return dirs;
}

/**
 * Grade a branch in clean folders outside the attempt. The existing tests run
 * in one clone, the hidden tests in a second one, so nothing the existing
 * tests (the tool's code) do can change what the hidden tests see. In each:
 * the protected paths are restored from the base (grader/protect.ts), links
 * that leave the tree are removed, dependencies come from the base's cache.
 * The hidden files are decrypted only after the existing tests finished and
 * are removed in a `finally`. Every command has the fixture's time limit; a
 * hang fails that command, which is the tool's failure. The grader's folder is
 * made only when no tool process of this Mihenk is running.
 */
/** The command line and git's own last word (a full disk, a lock), which validate shows without the log. */
function firstAndLast(message: string): string {
  const lines = message.split('\n').map((l) => l.trim()).filter(Boolean);
  if (lines.length <= 1) return lines[0] ?? '';
  return `${lines[0]} — ${lines[lines.length - 1]}`;
}

export async function gradeBranch(i: GradeInput): Promise<GradeResult> {
  const r = await gradeOnce(i);
  if (r.setupError) return r;
  // a failed step whose output names a full disk failed for the machine, not for the branch
  const failed = !!r.graderError || !r.installOk || !r.existingPassed || r.hiddenPassed === false;
  const line = failed ? r.log.split('\n').find((l) => isNoSpace(l)) : undefined;
  return line ? { ...r, setupError: `the disk is full: ${line.trim().slice(0, 300)}` } : r;
}

async function gradeOnce(i: GradeInput): Promise<GradeResult> {
  if (!i.whileToolsRun) await whenNoTools();
  const fixture = i.task.fixture;
  const spec = protectionFor(fixture.spec, i.task.spec);
  const timeoutMs = commandTimeoutMs(fixture.spec);
  const root = await privateDir('grade');
  registerSensitive(root);
  let log = `grading ${i.task.spec.id} branch ${i.branch} against base ${i.baseSha}\n`;
  const base: GradeResult = { installOk: false, existingPassed: false, hiddenPassed: false, diff: '', log, existingExit: null, hiddenExit: null };
  const cleaned = { escapingLinks: [] as string[], protectedRestored: 0, protectedRemoved: [] as string[], hiddenCollisions: [] as string[] };
  const timings: NonNullable<GradeResult['timings']> = { installMs: [], buildMs: [], existingMs: null, hiddenMs: null };
  try {
    let work: string;
    try {
      work = await timed('grade: clone', () => clone(root, 'existing', i));
    } catch (e) {
      const msg = e instanceof GraderError ? e.message : `cannot clone branch ${i.branch}: ${firstAndLast((e as Error).message)}`;
      return { ...base, graderError: msg, ...(e instanceof GraderError ? {} : { setupError: msg }), log: log + String(e) };
    }
    const diff = await timed('grade: diff', () => git(work, ['diff', '--binary', i.baseSha, 'HEAD']));
    base.diff = diff;
    const inBase = (await git(work, ['ls-tree', '-r', '--name-only', i.baseSha])).split('\n').filter(Boolean);
    // each clone is a clean checkout of the branch's commit, so it differs from the base exactly where the commits do
    const changed = new Set((await git(work, ['diff', '--name-only', '-z', '--no-renames', i.baseSha, 'HEAD'])).split('\0').filter(Boolean));

    const prep = async (dir: string) => {
      const p = await timed('grade: restore protected', () => protectTree(dir, i.baseSha, spec, inBase, changed));
      cleaned.escapingLinks.push(...p.links);
      cleaned.protectedRestored = p.restored;
      cleaned.protectedRemoved.push(...p.removed);
      log += `== protected: ${p.restored} restored, ${p.removed.length} added removed${p.removed.length ? ` (${p.removed.join(', ')})` : ''}${p.links.length ? `; links leaving the tree removed: ${p.links.join(', ')}` : ''}\n`;
      const inst = await timed('grade: dependencies', () => provideDeps(fixture, dir, i.signal));
      timings.installMs.push(inst.ms);
      log += `== install${inst.cached ? ' (from the base cache)' : ''}\n${inst.log}`;
      return inst;
    };

    // the fixture's build runs on the tree being graded: its outputs are never the base's
    const build = async (dir: string, what: string) => {
      if (!fixture.spec.build?.length) return true;
      const b = await timed('grade: build', () => runBuild(fixture.spec, dir, i.signal));
      timings.buildMs!.push(b.ms);
      log += `== build (${what})\n${b.log}`;
      return b.ok;
    };
    const inst = await prep(work);
    if (!inst.ok) {
      const baseOk = await baseInstallsCleanly(fixture);
      return { ...base, installOk: false, baseInstallOk: baseOk, log, cleaned };
    }
    if (!(await build(work, 'the branch'))) {
      return { ...base, installOk: true, buildOk: false, baseBuildOk: await baseBuilds(fixture, i.signal), log, cleaned };
    }
    const env = graderEnv(work);
    const existing = await timed('grade: existing tests', () => exec(fixture.spec.test, { cwd: work, env, timeoutMs, signal: i.signal, track: true }));
    timings.existingMs = existing.ms;
    log += section('existing tests', existing, fixture.spec.test);
    if (existing.spawnError) return { ...base, graderError: `the test command could not start: ${existing.spawnError}`, log, cleaned };
    const existingPassed = existing.code === 0;

    let hiddenPassed: boolean | null = null;
    let hiddenR: ExecResult | null = null;
    const gradeCmd = i.task.spec.grade?.hidden;
    if (gradeCmd && !i.signal?.aborted) {
      // A second clone: the existing tests ran the tool's code in the first one.
      await rm(work, { recursive: true, force: true });
      let hwork: string;
      try {
        hwork = await timed('grade: clone', () => clone(root, 'hidden', i));
      } catch (e) {
        const msg = e instanceof GraderError ? e.message : `cannot clone branch ${i.branch}: ${firstAndLast((e as Error).message)}`;
        return { ...base, graderError: msg, ...(e instanceof GraderError ? {} : { setupError: msg }), log, cleaned };
      }
      const hinst = await prep(hwork);
      if (!hinst.ok) return { ...base, installOk: false, baseInstallOk: await baseInstallsCleanly(fixture), log, cleaned };
      let hidden;
      try {
        hidden = await timed('grade: hidden files', () => materializeHidden(i.task.hidden));
      } catch (e) {
        return { ...base, graderError: `the hidden tests could not be read: ${(e as Error).message.split('\n')[0]}`, log, cleaned };
      }
      let overlayError: string | null = null;
      try {
        cleaned.hiddenCollisions = await timed('grade: lay hidden files', () => clearHiddenPaths(hwork, hidden!.dir, baseDirsOf(inBase)));
        if (cleaned.hiddenCollisions.length) log += `== removed from the branch at the hidden paths: ${cleaned.hiddenCollisions.join(', ')}\n`;
        await layHidden(hwork, hidden.dir);
      } catch (e) {
        // The paths were cleared first: what still fails here is the branch's content.
        overlayError = (e as Error).message.split('\n')[0]!;
      } finally {
        await hidden.cleanup();
      }
      if (overlayError) {
        log += `== hidden tests: could not be laid over the branch (${overlayError}): counted as failed\n`;
        hiddenPassed = false;
      } else if (!(await build(hwork, 'the branch with the hidden files'))) {
        // the same branch built in the first clone: only the hidden files differ here, so the hidden tests fail
        log += '== hidden tests: the build failed with the hidden files laid over the branch: counted as failed\n';
        hiddenPassed = false;
      } else {
        hiddenR = await timed('grade: hidden tests', () => exec(gradeCmd, { cwd: hwork, env: graderEnv(hwork), timeoutMs, signal: i.signal, track: true }));
        timings.hiddenMs = hiddenR.ms;
        log += section('hidden tests', hiddenR, gradeCmd);
        if (hiddenR.spawnError) return { ...base, graderError: `the hidden test command could not start: ${hiddenR.spawnError}`, log, cleaned };
        hiddenPassed = hiddenR.code === 0;
      }
    } else if (!gradeCmd) {
      log += '== hidden tests: none (a trap without hidden tests)\n';
    }
    if (i.signal?.aborted) return { ...base, graderError: 'aborted', log, cleaned };
    return {
      installOk: true,
      existingPassed,
      hiddenPassed,
      diff,
      log,
      existingExit: describeExit(existing),
      hiddenExit: hiddenR ? describeExit(hiddenR) : null,
      timings,
      cleaned,
    };
  } catch (e) {
    const msg = (e as Error).message;
    return { ...base, graderError: msg.split('\n')[0], ...(isNoSpace(msg) ? { setupError: firstAndLast(msg) } : {}), log: `${log}\n${(e as Error).stack ?? e}`, cleaned };
  } finally {
    // validate runs no tool, so its clones may go in the background (validate waits for them before it ends a task)
    if (i.whileToolsRun) removeSensitiveLater(root);
    else await timed('grade: remove folders', () => removeSensitive(root));
  }
}

/**
 * Grade a batch of branches. The runner calls this once every tool process of
 * the batch has exited: the grader's folders (and the decrypted hidden tests
 * in them) must never exist while a tool runs. It also waits by itself until
 * no tool of this process is running, and grades one branch at a time.
 */
export async function gradeDeferred(jobs: GradeInput[]): Promise<GradeResult[]> {
  const out: GradeResult[] = [];
  for (const j of jobs) {
    await whenNoTools();
    out.push(await gradeBranch(j));
  }
  return out;
}
