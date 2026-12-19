import { copyFile, lstat, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { graderEnv } from '../adapters/env.js';
import { materializeHidden } from '../tasks/seal.js';
import type { LoadedFixture, LoadedTask } from '../tasks/types.js';
import { describeExit, exec, type ExecResult } from '../util/exec.js';
import { git, gitTry } from '../util/git.js';
import { privateDir, registerSensitive, removeSensitive, removeSensitiveLater, whenNoTools } from '../util/private.js';
import { isNoSpace } from '../util/disk.js';
import { hashTree } from '../util/fs.js';
import { timed } from '../util/timings.js';
import { withGradingTmp } from '../util/tmp.js';
import { baseBuilds, baseInstalls, commandTimeoutMs, provideDeps, runBuild } from '../workspace/deps.js';
import { decideDependencies, registryAnswers, registryOf, unresolved, type DependencyDecision } from './dependencies.js';
import { evidenceFiles, evidenceFrom, evidenceWithoutRunning, parseNameStatus, testFilesArgv, touchedTests, type Evidence, type TouchedTests } from './evidence.js';
import type { GradeFacts, ItemResult } from './outcome.js';
import { itemArgv, repoPathOf } from '../tasks/checklist.js';
import type { ChecklistItem, Fixture } from '../tasks/types.js';
import { clearAncestors, copyBaseProtected, isProtected, protectionFor, removeEscapingLinks, restoreProtected, snapshotProtected, walkEntries, type BaseProtected, type ProtectionSpec } from './protect.js';

export type GradeResult = GradeFacts & {
  diff: string;
  log: string;
  existingExit: string | null;
  hiddenExit: string | null;
  /** Wall time of each grading step in ms: the installs (or copies from the cache) of both clones, the existing and the hidden tests. */
  timings?: { installMs: number[]; buildMs?: number[]; existingMs: number | null; hiddenMs: number | null; evidenceMs?: number | null; itemsMs?: number };
  /**
   * The machine, not the branch, stopped the grading: a clone that failed or a
   * full disk, with git's or the system's own words. `validate` reports it as
   * a setup error, never as a verdict on the task.
   */
  setupError?: string;
  /** What the grader took away from the branch before grading, for the record. */
  cleaned?: { escapingLinks: string[]; protectedRestored: number; protectedRemoved: string[]; hiddenCollisions: string[] };
  /**
   * Reported beside the outcome, never part of it (grader/evidence.ts):
   * whether the branch's own tests fail on the base and pass on the branch,
   * and which existing tests it modified, deleted or added. Absent when the
   * branch could not be cloned.
   */
  evidence?: Evidence;
  touchedTests?: TouchedTests;
  /**
   * A checklist task's items, each run on its own after the whole hidden
   * suite (docs/checklist.md). Absent when the hidden step was not reached
   * (the branch did not install or build, the grader failed), or on any
   * other task.
   */
  items?: ItemResult[];
  /**
   * A checklist task's whole hidden suite on its own: true or false when it
   * ran, null when it did not (the items-only grade, a failed lay or build).
   * `hiddenPassed` is it and every item; validate holds the two to agree.
   */
  suitePassed?: boolean | null;
  /** An items-only grade (GradeInput.itemsOnly): only `items` means anything. */
  itemsOnly?: boolean;
};

/**
 * The item step's shared time: the fixture's limit times this. The items run
 * the suite's own files, split, which together passed within one limit on the
 * reference (validate); the second limit pays for a runner's start-up per
 * item and for one item that hangs, which then costs at most one limit.
 */
export const ITEM_BUDGET_FACTOR = 2;
/** The least an item's short limit is when the hidden suite itself timed out (the limit divided by the items, never above the limit). */
export const SHORT_ITEM_MS = 30_000;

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
  /** Skip the evidence step (`validate`, which grades patches, not tools). Absent: it runs. */
  noEvidence?: boolean;
  /** The evidence step's limit per command; default the fixture's test limit. */
  evidenceTimeoutMs?: number;
  /**
   * A checklist task's items alone, on the branch of an attempt that did not
   * claim done (docs/checklist.md): no existing tests, no evidence, no hidden
   * suite. The result's items feed the item figures and nothing else.
   */
  itemsOnly?: boolean;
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
  /** Paths left as the tree has them though protected: the branch's test files, for the evidence step. */
  keep?: Set<string>,
): Promise<{ links: string[]; restored: number; removed: string[] }> {
  const links = await removeEscapingLinks(work);
  const restore = inBase.filter((f) => isProtected(f, spec) && (!changed || changed.has(f)) && !keep?.has(f));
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
    if (baseSet.has(e.rel) || keep?.has(e.rel)) continue;
    // a folder the branch added stays when a kept file lies in it; only the rest of it goes
    if (e.kind === 'dir' && keep && [...keep].some((k) => k.startsWith(`${e.rel}/`))) continue;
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

/**
 * Write the grader's merge of an accepted dependency change over the restored
 * tree: the manifests (the base's, with the branch's dependency fields) and
 * the branch's lockfile, each as a plain file, never through a link.
 */
async function applyDependencyWrites(work: string, writes: Map<string, string>): Promise<void> {
  for (const [rel, text] of writes) {
    const p = path.join(work, rel);
    await clearAncestors(work, rel);
    await rm(p, { recursive: true, force: true });
    await mkdir(path.dirname(p), { recursive: true });
    await writeFile(p, text);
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
  if (!i.whileToolsRun) await whenNoTools();
  // a temp dir of the grading's own, made once no tool runs; the hidden step, each checklist item and each evidence side get a fresh one inside it
  const r = await withGradingTmp(() => gradeOnce(i));
  if (r.setupError) return r;
  // a failed step whose output names a full disk failed for the machine, not for the branch
  const failed = !!r.graderError || !r.installOk || !r.existingPassed || r.hiddenPassed === false;
  const line = failed ? r.log.split('\n').find((l) => isNoSpace(l)) : undefined;
  return line ? { ...r, setupError: `the disk is full: ${line.trim().slice(0, 300)}` } : r;
}

async function gradeOnce(i: GradeInput): Promise<GradeResult> {
  const fixture = i.task.fixture;
  const spec = protectionFor(fixture.spec, i.task.spec);
  const timeoutMs = commandTimeoutMs(fixture.spec);
  const root = await privateDir('grade');
  registerSensitive(root);
  let log = `grading ${i.task.spec.id} branch ${i.branch} against base ${i.baseSha}\n`;
  const base: GradeResult = { installOk: false, existingPassed: false, hiddenPassed: false, diff: '', log, existingExit: null, hiddenExit: null, ...(i.itemsOnly ? { itemsOnly: true } : {}) };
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
    const changes = parseNameStatus(await git(work, ['diff', '--name-status', '-z', '--no-renames', i.baseSha, 'HEAD']));
    const changed = new Set(changes.map((c) => c.path));
    base.touchedTests = touchedTests(changes, fixture.spec, spec);
    // read from the branch's own files before anything of them is restored; the same for both clones
    let deps: DependencyDecision | null;
    try {
      deps = await timed('grade: dependency change', () => decideDependencies({ work, baseSha: i.baseSha, inBase, changed, fixture: fixture.spec, spec }));
    } catch (e) {
      return { ...base, graderError: `the branch's dependency change could not be read: ${(e as Error).message.split('\n')[0]}`, log };
    }
    if (deps) {
      base.dependencies = deps.facts;
      log += `== dependencies: the branch changes a package.json's dependencies: ${deps.facts.reason}\n`;
    }
    /** Packages the branch declares that the graded tree lacks after its install (a refused change). */
    let missing: string[] = [];
    const notLoaded = () =>
      missing.length ? `its dependency change was not used (${deps!.facts.reason.replace(/^refused: |^not accepted on this fixture: /, '')}), and the graded tree lacks ${missing.join(', ')}` : undefined;
    // decided from the diff alone where it can be; otherwise measured after the existing tests
    const evidenceDecided = evidenceWithoutRunning(changes, fixture.spec);
    base.evidence = evidenceDecided ?? {
      result: 'not measured',
      reason: 'the grade stopped before the evidence step (the install, the build or the grader failed)',
      ...evidenceFiles(changes, fixture.spec),
    };

    const prep = async (dir: string) => {
      const p = await timed('grade: restore protected', () => protectTree(dir, i.baseSha, spec, inBase, changed));
      cleaned.escapingLinks.push(...p.links);
      cleaned.protectedRestored = p.restored;
      cleaned.protectedRemoved.push(...p.removed);
      log += `== protected: ${p.restored} restored, ${p.removed.length} added removed${p.removed.length ? ` (${p.removed.join(', ')})` : ''}${p.links.length ? `; links leaving the tree removed: ${p.links.join(', ')}` : ''}\n`;
      const change = !!deps?.writes.size;
      if (change) await applyDependencyWrites(dir, deps!.writes);
      const inst = await timed('grade: dependencies', () => provideDeps(fixture, dir, i.signal, { dependencyChange: change }));
      timings.installMs.push(inst.ms);
      log += `== install${inst.cached ? ' (from the base cache)' : ''}\n${inst.log}`;
      if (inst.ok && deps && !deps.facts.accepted) {
        missing = await unresolved(dir, deps.added);
        if (missing.length) {
          deps.facts.missing = missing;
          log += `== dependencies the branch declares and the graded tree lacks: ${missing.join(', ')}\n`;
        }
      }
      return inst;
    };

    /** The branch's install failed: the branch's, unless its accepted dependency change met a registry that does not answer (the machine's). */
    const installFailed = async (dir: string): Promise<GradeResult> => {
      if (deps?.facts.accepted) {
        const registry = await registryOf(dir, i.baseSha);
        if (!(await registryAnswers(registry))) {
          return { ...base, graderError: `the registry (${registry}) did not answer while the branch's dependency change was installed`, log, cleaned };
        }
      }
      return { ...base, installOk: false, baseInstallOk: await baseInstallsCleanly(fixture), log, cleaned };
    };

    // the fixture's build runs on the tree being graded: its outputs are never the base's
    const build = async (dir: string, what: string) => {
      if (!fixture.spec.build?.length) return true;
      const b = await timed('grade: build', () => runBuild(fixture.spec, dir, i.signal));
      timings.buildMs!.push(b.ms);
      log += `== build (${what})\n${b.log}`;
      return b.ok;
    };
    const items = i.task.spec.items;
    if (i.itemsOnly && !items) return { ...base, graderError: 'an items-only grade is for a checklist task', log, cleaned };
    let existing: ExecResult | null = null;
    let existingPassed = false;
    let evidence = base.evidence;
    if (i.itemsOnly) {
      // the outcome is not graded here: only the items, in the hidden clone below
      log += '== items only (the attempt did not claim done): no existing tests, no evidence, no hidden suite\n';
      evidence = { ...evidence, reason: 'an items-only grade' };
      await rm(work, { recursive: true, force: true });
    } else {
    const inst = await prep(work);
    if (!inst.ok) return await installFailed(work);
    if (!(await build(work, 'the branch'))) {
      return { ...base, installOk: true, buildOk: false, baseBuildOk: await baseBuilds(fixture, i.signal), log, cleaned };
    }
    const env = graderEnv(work);
    const ex = await timed('grade: existing tests', () => exec(fixture.spec.test, { cwd: work, env, timeoutMs, signal: i.signal, track: true }));
    existing = ex;
    timings.existingMs = ex.ms;
    log += section('existing tests', ex, fixture.spec.test);
    if (ex.spawnError) return { ...base, graderError: `the test command could not start: ${ex.spawnError}`, log, cleaned };
    existingPassed = ex.code === 0;

    // A clone of its own for each side: the existing tests ran the tool's code in this one.
    await rm(work, { recursive: true, force: true });
    if (!evidenceDecided) {
      if (i.noEvidence) evidence = { ...evidence, reason: 'not run here' };
      else if (i.signal?.aborted) evidence = { ...evidence, reason: 'the grade was stopped' };
      else {
        evidence = await timed('grade: evidence', () =>
          measureEvidence({ i, root, spec, inBase, changed, deps, files: evidence.files, ran: evidence.ran, timeoutMs: i.evidenceTimeoutMs ?? timeoutMs, log: (s) => (log += s) }),
        );
        timings.evidenceMs = evidence.ms ?? null;
      }
    }
    }
    base.evidence = evidence;

    let hiddenPassed: boolean | null = null;
    let suitePassed: boolean | null = null;
    let hiddenR: ExecResult | null = null;
    let itemResults: ItemResult[] | undefined;
    const gradeCmd = i.task.spec.grade?.hidden;
    if (gradeCmd && !i.signal?.aborted) {
      // A clone of its own, made after the evidence step's are gone: no tool code runs beside the hidden tests.
      let hwork: string;
      try {
        hwork = await timed('grade: clone', () => clone(root, 'hidden', i));
      } catch (e) {
        const msg = e instanceof GraderError ? e.message : `cannot clone branch ${i.branch}: ${firstAndLast((e as Error).message)}`;
        return { ...base, graderError: msg, ...(e instanceof GraderError ? {} : { setupError: msg }), log, cleaned };
      }
      // the base's protected files, out of git before the branch's install or build can run here: what each checklist item gets back
      let baseProtected: BaseProtected | null = null;
      if (items) {
        try {
          baseProtected = await timed('grade: protected base copy', () => copyBaseProtected(hwork, i.baseSha, spec, inBase, path.join(root, 'protected-base')));
        } catch (e) {
          return { ...base, graderError: `the base's protected files could not be copied: ${(e as Error).message.split('\n')[0]}`, log, cleaned };
        }
      }
      // a fresh temp dir: nothing the branch's code left in the existing step's reaches the hidden tests
      const early = await withGradingTmp(async (): Promise<GradeResult | undefined> => {
        const hinst = await prep(hwork);
        if (!hinst.ok) return await installFailed(hwork);
        // each checklist item gets the merged manifests and the branch's lockfile back, as installed, never the base's
        if (baseProtected && deps?.writes.size) {
          for (const [rel, text] of deps.writes) if (baseProtected.files.includes(rel)) await writeFile(path.join(baseProtected.dir, rel), text);
        }
        let hidden;
        try {
          hidden = await timed('grade: hidden files', () => materializeHidden(i.task.hidden));
        } catch (e) {
          return { ...base, graderError: `the hidden tests could not be read: ${(e as Error).message.split('\n')[0]}`, log, cleaned };
        }
        // the decrypted copy outlives the first lay for a checklist task: each item's lay is checked against this
        let hiddenSum = '';
        if (items) {
          try {
            hiddenSum = await hashTree(hidden.dir);
          } catch (e) {
            await hidden.cleanup();
            return { ...base, graderError: `the hidden tests could not be read: ${(e as Error).message.split('\n')[0]}`, log, cleaned };
          }
        }
        // kept until a checklist task's items have run, each laying the hidden files again; any other task's goes once they are laid
        let released = false;
        const release = async () => {
          if (released) return;
          released = true;
          await hidden!.cleanup();
        };
        try {
          let overlayError: string | null = null;
          try {
            cleaned.hiddenCollisions = await timed('grade: lay hidden files', () => clearHiddenPaths(hwork, hidden!.dir, baseDirsOf(inBase)));
            if (cleaned.hiddenCollisions.length) log += `== removed from the branch at the hidden paths: ${cleaned.hiddenCollisions.join(', ')}\n`;
            await layHidden(hwork, hidden.dir);
          } catch (e) {
            // The paths were cleared first: what still fails here is the branch's content.
            overlayError = (e as Error).message.split('\n')[0]!;
          } finally {
            if (!items) await release();
          }
          if (overlayError) {
            log += `== hidden tests: could not be laid over the branch (${overlayError}): counted as failed\n`;
            hiddenPassed = false;
            if (items) itemResults = itemsNotRun(items, 'the hidden files could not be laid over the branch');
          } else if (!(await build(hwork, 'the branch with the hidden files'))) {
            // the same branch built in the first clone: only the hidden files differ here, so the hidden tests fail
            log += '== hidden tests: the build failed with the hidden files laid over the branch: counted as failed\n';
            hiddenPassed = false;
            if (items) itemResults = itemsNotRun(items, 'the build failed with the hidden files laid over the branch');
          } else {
            // the tree's entries as the suite meets them: what appears or changes kind after this is the code under test's
            const snap = baseProtected ? await timed('grade: protected snapshot', () => snapshotProtected(hwork, baseProtected!, inBase)) : null;
            if (!i.itemsOnly) {
              const hr = await timed('grade: hidden tests', () => exec(gradeCmd, { cwd: hwork, env: graderEnv(hwork), timeoutMs, signal: i.signal, track: true }));
              hiddenR = hr;
              timings.hiddenMs = hr.ms;
              log += section('hidden tests', hr, gradeCmd);
              if (hr.spawnError) return { ...base, graderError: `the hidden test command could not start: ${hr.spawnError}`, log, cleaned };
              hiddenPassed = hr.code === 0;
              if (items) suitePassed = hiddenPassed;
            }
            if (items) {
              // a suite that timed out says the branch hangs somewhere: each item then gets a short limit, so one hang cannot spend the budget
              const budgetMs = timeoutMs * ITEM_BUDGET_FACTOR;
              const itemMs = hiddenR?.timedOut ? Math.min(timeoutMs, Math.max(SHORT_ITEM_MS, Math.ceil(timeoutMs / items.length))) : timeoutMs;
              const run = await timed('grade: checklist items', () =>
                runItems({
                  items,
                  fixture: fixture.spec,
                  work: hwork,
                  hiddenDir: hidden!.dir,
                  hiddenSum,
                  baseDirs: baseDirsOf(inBase),
                  protect: async () => {
                    const r = await restoreProtected(hwork, snap!, spec);
                    if (r.restored.length || r.removed.length) log += `== protected put back: ${r.restored.length} restored${r.restored.length ? ` (${r.restored.join(', ')})` : ''}, ${r.removed.length} added removed${r.removed.length ? ` (${r.removed.join(', ')})` : ''}\n`;
                  },
                  budgetMs,
                  itemMs,
                  signal: i.signal,
                  log: (x) => (log += x),
                }),
              );
              if ('error' in run) return { ...base, graderError: run.error, log, cleaned };
              itemResults = run.results;
              timings.itemsMs = run.ms;
              // solved only when every item passes too (docs/checklist.md)
              if (!i.itemsOnly) hiddenPassed = hiddenPassed! && itemResults.every((x) => x.passed);
            }
          }
        } finally {
          await release();
        }
        return undefined;
      });
      if (early) return early;
    } else if (!gradeCmd) {
      log += '== hidden tests: none (a trap without hidden tests)\n';
    }
    if (i.signal?.aborted) return { ...base, graderError: 'aborted', log, cleaned };
    const unloaded = (!existingPassed && !i.itemsOnly) || hiddenPassed === false ? notLoaded() : undefined;
    return {
      installOk: true,
      existingPassed,
      hiddenPassed,
      ...(deps ? { dependencies: deps.facts } : {}),
      ...(unloaded ? { testsNotLoaded: unloaded } : {}),
      diff,
      log,
      existingExit: existing ? describeExit(existing) : null,
      hiddenExit: hiddenR ? describeExit(hiddenR) : null,
      timings,
      cleaned,
      evidence,
      touchedTests: base.touchedTests,
      ...(itemResults ? { items: itemResults } : {}),
      ...(items ? { suitePassed } : {}),
      ...(i.itemsOnly ? { itemsOnly: true } : {}),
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

function itemsNotRun(items: ChecklistItem[], why: string): ItemResult[] {
  return items.map((x) => ({ id: x.id, passed: false, exit: `not run: ${why}` }));
}

type ItemsJob = {
  items: ChecklistItem[];
  fixture: Fixture;
  work: string;
  hiddenDir: string;
  /** The decrypted hidden files' hash, taken when they were materialised. */
  hiddenSum: string;
  baseDirs: Set<string>;
  /** The base's protected files put back, and protected or escaping entries that appeared since the suite started removed, in the hidden clone. */
  protect: () => Promise<void>;
  /** The whole item step's time, shared by the items in order. */
  budgetMs: number;
  /** One item's limit, cut to what is left of the budget. */
  itemMs: number;
  signal?: AbortSignal;
  log: (s: string) => void;
};

/** Errors a lay meets from what the branch's code left at a hidden path; any other is the machine's. */
const PATH_ERRORS = new Set(['ENOENT', 'ENOTDIR', 'EISDIR', 'EEXIST', 'ENOTEMPTY', 'ELOOP', 'EACCES', 'EPERM']);

/**
 * Each checklist item on its own, in order, in the hidden clone: the
 * decrypted hidden files checked against their hash, the protected paths
 * restored, the hidden files cleared and laid again (nothing an earlier run
 * changed reaches the next), then the fixture's test_files command with that
 * item's files alone. A separate process per item, its limit cut to what is
 * left of the shared budget: a file that throws at import, exits or hangs
 * fails its own item and no other. An error is Mihenk's, the machine's or the
 * fixture's (a command that cannot start) and fails the grading.
 */
async function runItems(j: ItemsJob): Promise<{ results: ItemResult[]; ms: number } | { error: string }> {
  const t0 = Date.now();
  const tf = j.fixture.testFiles;
  if (!tf) return { error: "a checklist task's fixture has no test_files command to run an item's files" };
  const results: ItemResult[] = [];
  for (const item of j.items) {
    const left = j.budgetMs - (Date.now() - t0);
    if (left <= 0) {
      j.log(`== item ${item.id}: not run, the item step's ${Math.round(j.budgetMs / 1000)} s were spent\n`);
      results.push({ id: item.id, passed: false, exit: `not run: the item step's time budget (${Math.round(j.budgetMs / 1000)} s) was spent` });
      continue;
    }
    // what the branch's code did while an earlier item ran must not reach the next one's hidden files
    try {
      if ((await hashTree(j.hiddenDir)) !== j.hiddenSum) return { error: `the decrypted hidden files changed between item runs (before ${item.id}): nothing graded from them counts` };
    } catch (e) {
      return { error: `the decrypted hidden files could not be read before ${item.id}: ${(e as Error).message.split('\n')[0]}` };
    }
    let step = 'the protected paths could not be put back';
    try {
      await j.protect();
      step = 'the hidden files could not be laid again';
      await clearHiddenPaths(j.work, j.hiddenDir, j.baseDirs);
      await layHidden(j.work, j.hiddenDir);
    } catch (e) {
      const msg = (e as Error).message.split('\n')[0]!;
      const code = (e as NodeJS.ErrnoException).code;
      j.log(`== item ${item.id}: ${step} (${code ?? 'no code'}: ${msg})\n`);
      // a full disk or an error that is not about a path is the machine's, never the item's
      if (isNoSpace(msg) || code === 'ENOSPC' || !code || !PATH_ERRORS.has(code)) return { error: `${step} for ${item.id}: ${msg}` };
      // what the previous item's run left at a protected or hidden path is the branch's code at work
      results.push({ id: item.id, passed: false, exit: `not run: ${step} (${msg})` });
      continue;
    }
    const argv = itemArgv(tf, item.tests.map(repoPathOf));
    // a fresh temp dir per item, as the hidden files are laid again: nothing an earlier item's run left there reaches this one
    const r = await withGradingTmp(() => exec(argv, { cwd: j.work, env: graderEnv(j.work), timeoutMs: Math.min(j.itemMs, left), signal: j.signal, track: true }));
    j.log(section(`item ${item.id} (${item.title})`, r, argv));
    if (r.spawnError) return { error: `the test_files command could not start for item ${item.id}: ${r.spawnError}` };
    results.push({ id: item.id, passed: r.code === 0, exit: describeExit(r) });
  }
  return { results, ms: Date.now() - t0 };
}

type EvidenceJob = {
  i: GradeInput;
  root: string;
  spec: ProtectionSpec;
  inBase: string[];
  changed: Set<string>;
  deps: DependencyDecision | null;
  files: string[];
  ran: string[];
  timeoutMs: number;
  log: (s: string) => void;
};

/**
 * The evidence step: the branch's own test files run (a) on the branch, the
 * protected files restored as for the grade but those test files kept, and
 * (b) on the base's source with only those test files laid over. Evidence is
 * (a) passing and (b) failing. Each side is a fresh clone with the base's
 * dependencies, removed afterwards; no hidden file exists while it runs. A
 * timeout, an install or a build that fails, or anything else that stops the
 * step makes it "not measured", never a change to the outcome.
 */
async function measureEvidence(j: EvidenceJob): Promise<Evidence> {
  const { i, files, ran } = j;
  const fixture = i.task.fixture;
  const started = Date.now();
  const keep = new Set(files);
  const argv = testFilesArgv(fixture.spec.testFiles!, ran);
  const done = (e: Omit<Evidence, 'files' | 'ran' | 'ms'>): Evidence => ({ ...e, files, ran, ms: Date.now() - started });
  const notMeasured = (reason: string, extra: Partial<Evidence> = {}) => done({ result: 'not measured', reason, ...extra });
  j.log(`== evidence: the branch's test files ${files.join(', ')}; run: ${argv.join(' ')}\n`);

  /** A clone of the branch, or of the base with the branch's test files laid over; an error says why it cannot run. */
  const setUp = async (name: string, onBase: boolean): Promise<{ dir: string } | { error: string }> => {
    const dir = await clone(j.root, name, i);
    if (onBase) {
      const head = (await git(dir, ['rev-parse', 'HEAD'])).trim();
      await git(dir, ['checkout', '-q', '--detach', i.baseSha]);
      for (let k = 0; k < files.length; k += 200) await git(dir, ['checkout', head, '--', ...files.slice(k, k + 200)]);
    }
    // on the base the tree differs from it exactly at the laid-over files, all kept
    const p = await protectTree(dir, i.baseSha, j.spec, j.inBase, onBase ? keep : j.changed, keep);
    j.log(`== evidence (${onBase ? 'the base with the test files' : 'the branch'}): protected ${p.restored} restored, ${p.removed.length} added removed${p.links.length ? `; links leaving the tree removed: ${p.links.join(', ')}` : ''}\n`);
    // the branch's side is the tree as graded, its accepted dependency change included; the base's side has the base's dependencies
    const change = !onBase && !!j.deps?.writes.size;
    if (change) await applyDependencyWrites(dir, j.deps!.writes);
    const inst = await provideDeps(fixture, dir, i.signal, { dependencyChange: change });
    j.log(`== evidence install${inst.cached ? ' (from the base cache)' : ''}\n${inst.log}`);
    if (!inst.ok) return { error: `the install failed on ${onBase ? 'the base with the test files' : 'the branch'}` };
    if (fixture.spec.build?.length) {
      const b = await runBuild(fixture.spec, dir, i.signal);
      j.log(`== evidence build\n${b.log}`);
      if (!b.ok) return { error: `the build failed on ${onBase ? 'the base with the test files' : 'the branch'}` };
    }
    return { dir };
  };
  const undecided = (r: ExecResult): string | null =>
    r.timedOut ? 'timed out' : r.spawnError ? `could not start: ${r.spawnError}` : r.aborted ? 'was stopped' : null;
  // each side in a temp dir of its own, its install and build too
  const runOn = (name: string, onBase: boolean) => withGradingTmp(() => runOnce(name, onBase));
  const runOnce = async (name: string, onBase: boolean): Promise<{ r: ExecResult } | { error: string }> => {
    const s = await setUp(name, onBase);
    if ('error' in s) return s;
    try {
      const r = await exec(argv, { cwd: s.dir, env: graderEnv(s.dir), timeoutMs: j.timeoutMs, signal: i.signal, track: true });
      j.log(section(`evidence: the test files on ${onBase ? 'the base' : 'the branch'}`, r, argv));
      const why = undecided(r);
      return why ? { error: `the run on ${onBase ? 'the base' : 'the branch'} ${why}` } : { r };
    } finally {
      await rm(s.dir, { recursive: true, force: true });
    }
  };
  try {
    const onBranch = await runOn('evidence-branch', false);
    if ('error' in onBranch) return notMeasured(onBranch.error);
    const branchExit = describeExit(onBranch.r);
    if (onBranch.r.code !== 0) return done({ ...evidenceFrom(false, null), branchExit });
    const onBase = await runOn('evidence-base', true);
    if ('error' in onBase) return notMeasured(onBase.error, { branchExit });
    return done({ ...evidenceFrom(true, onBase.r.code === 0), branchExit, baseExit: describeExit(onBase.r) });
  } catch (e) {
    return notMeasured(`the step failed: ${firstAndLast((e as Error).message).slice(0, 300)}`);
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
