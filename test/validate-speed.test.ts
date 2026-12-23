import { chmod, cp, lstat, mkdir, readFile, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import { gradeBranch } from '../src/grader/grade.js';
import { renderValidation } from '../src/report/terminal.js';
import { TaskFormatError } from '../src/tasks/check.js';
import { loadTaskRepo } from '../src/tasks/loader.js';
import type { TaskRepo } from '../src/tasks/types.js';
import { painter } from '../src/ui/ansi.js';
import { isNoSpace, planJobs } from '../src/util/disk.js';
import { cloneDir, cloneDirAtOnce } from '../src/util/fs.js';
import { collectTimings, stepList, timed } from '../src/util/timings.js';
import { describeTimings, onBranch, pool, validateTask } from '../src/validate.js';
import { gitTry } from '../src/util/git.js';
import { prepareWorkspace } from '../src/workspace/prepare.js';
import { EXAMPLES, tempDir } from './helpers/env.js';

const GB = 1024 ** 3;
let repo: TaskRepo;
let t: Awaited<ReturnType<typeof tempDir>>;

beforeAll(async () => {
  repo = await loadTaskRepo(EXAMPLES);
  t = await tempDir('speed');
});
afterAll(async () => {
  await t.cleanup();
});

describe('the disk check', () => {
  it('keeps the asked jobs when each has its floor free', () => {
    expect(planJobs(20 * GB, 2, 5)).toMatchObject({ ok: true, jobs: 2, note: null });
  });

  it('lowers the jobs to what the free space holds, and says so', () => {
    const p = planJobs(7 * GB, 3, 5);
    expect(p).toMatchObject({ ok: true, jobs: 1 });
    expect(p.ok && p.note).toMatch(/running 1 job\(s\) instead of 3/);
  });

  it('refuses to start below one job\'s floor, naming the free space (abuse case: a nearly full disk)', () => {
    const p = planJobs(2 * GB, 2, 5);
    expect(p.ok).toBe(false);
    expect(!p.ok && p.message).toMatch(/only 2 GB free.*at least 5 GB/);
  });

  it('is off at --min-free 0', () => {
    expect(planJobs(1, 4, 0)).toMatchObject({ ok: true, jobs: 4 });
  });

  it('reports a refused task as a setup error, not as a verdict', async () => {
    // Arrange: a floor no disk has
    const task = repo.tasks.get('ex-bulk-discount')!;
    // Act
    const v = await validateTask(repo, task, { minFreeGb: 1_000_000 });
    // Assert
    expect(v.ok).toBe(false);
    expect(v.setupError).toMatch(/GB free/);
    expect(v.checks.map((c) => c.status)).toEqual(['error']);
    expect(v.checks.some((c) => c.name === 'base' || c.name === 'reference.patch')).toBe(false);
  });

  it('recognises a full disk in git\'s and node\'s words', () => {
    expect(isNoSpace('fatal: write error: No space left on device')).toBe(true);
    expect(isNoSpace("Error: ENOSPC: no space left on device, write")).toBe(true);
    expect(isNoSpace('AssertionError: expected 2 to be 3')).toBe(false);
  });
});

describe('setup errors in grading', () => {
  it('a clone that fails is a setup error with git\'s message, never a verdict (abuse case)', async () => {
    // Arrange: a branch that does not exist makes git clone exit 128
    const task = repo.tasks.get('ex-bulk-discount')!;
    const ws = await prepareWorkspace(task.fixture);
    try {
      // Act
      const g = await gradeBranch({ task, sourceDir: ws.repoDir, branch: 'no-such-branch', baseSha: ws.baseSha, whileToolsRun: true });
      // Assert
      expect(g.graderError).toMatch(/cannot clone branch no-such-branch/);
      expect(g.setupError).toMatch(/no-such-branch/);
    } finally {
      await ws.cleanup();
    }
  });

  it('a failure the branch causes is not a setup error', async () => {
    const task = repo.tasks.get('ex-bulk-discount')!;
    const ws = await prepareWorkspace(task.fixture);
    try {
      const g = await gradeBranch({ task, sourceDir: ws.repoDir, branch: 'main', baseSha: ws.baseSha, whileToolsRun: true });
      expect(g.hiddenPassed).toBe(false);
      expect(g.setupError).toBeUndefined();
    } finally {
      await ws.cleanup();
    }
  });
});

describe('parallel and quick validation', () => {
  it('runs jobs at most n at a time and every one of them', async () => {
    let now = 0;
    let peak = 0;
    const done: number[] = [];
    const jobs = Array.from({ length: 7 }, (_, i) => async () => {
      now++;
      peak = Math.max(peak, now);
      await new Promise((r) => setTimeout(r, 5));
      now--;
      done.push(i);
    });
    await pool(3, jobs);
    expect(done.sort()).toEqual([0, 1, 2, 3, 4, 5, 6]);
    expect(peak).toBe(3);
  });

  it('gives the same checks with two jobs as with one', async () => {
    const task = repo.tasks.get('ex-bulk-discount')!;
    const one = await validateTask(repo, task, { jobs: 1 });
    const two = await validateTask(repo, task, { jobs: 2 });
    const shape = (v: typeof one) => v.checks.filter((c) => c.name !== 'timing').map((c) => [c.name, c.status]);
    expect(shape(two)).toEqual(shape(one));
    expect(two.ok).toBe(true);
    expect(two.steps?.find((s) => s.step === 'validate: grade base')?.count).toBe(3);
  });

  it('quick runs the admission core only and never reads as an admission', async () => {
    // Act
    const task = repo.tasks.get('ex-bulk-discount')!;
    const v = await validateTask(repo, task, { quick: true });
    // Assert
    const names = v.checks.map((c) => c.name);
    expect(v.quick).toBe(true);
    expect(names).toEqual(expect.arrayContaining(['base', 'reference.patch']));
    expect(names.some((n) => n.startsWith('cheat:') || n.startsWith('alt-'))).toBe(false);
    expect(v.checks.find((c) => c.name === 'stable')?.status).toBe('skip');
    expect(v.steps?.find((s) => s.step === 'validate: grade reference')?.count).toBe(1);
    const text = renderValidation(painter('none'), [v]);
    expect(text).toMatch(/NOT an admission/);
    expect(text).not.toMatch(/admissible\n?$/);
  });

  it('a wrong solution that passes still fails in quick mode (abuse case)', async () => {
    const root = path.join(t.dir, 'quick-wrong');
    await cp(EXAMPLES, root, { recursive: true });
    const dir = path.join(root, 'tasks/ex-bulk-discount/solutions');
    await cp(path.join(dir, 'reference.patch'), path.join(dir, 'wrong-actually-right.patch'));
    const r = await loadTaskRepo(root, { only: ['ex-bulk-discount'] });
    const v = await validateTask(r, r.tasks.get('ex-bulk-discount')!, { quick: true });
    expect(v.ok).toBe(false);
    expect(v.checks.find((c) => c.name === 'wrong-actually-right.patch')?.status).toBe('fail');
  });
});

describe('timings', () => {
  it('collects each step into the collector of its own context', async () => {
    const a = collectTimings(async () => {
      await timed('x', async () => undefined);
      await timed('x', async () => undefined);
    });
    const b = collectTimings(() => timed('y', async () => undefined));
    const [ra, rb] = await Promise.all([a, b]);
    expect(stepList(ra.steps).map((s) => [s.step, s.count])).toEqual([['x', 2]]);
    expect(stepList(rb.steps).map((s) => [s.step, s.count])).toEqual([['y', 1]]);
  });

  it('a step outside a collector just runs', async () => {
    expect(await timed('z', async () => 7)).toBe(7);
  });
});

describe('quarantine', () => {
  async function withTaskset(extra: string): Promise<string> {
    const root = path.join(t.dir, `q-${Math.random().toString(16).slice(2)}`);
    await cp(EXAMPLES, root, { recursive: true });
    const f = path.join(root, 'taskset.yaml');
    await writeFile(f, `${await readFile(f, 'utf8')}${extra}`);
    return root;
  }

  it('lists a quarantined task with its reason and never loads it', async () => {
    // Arrange: one example task moved from tasks: to quarantine:
    const root = await withTaskset('');
    const f = path.join(root, 'taskset.yaml');
    const text = (await readFile(f, 'utf8')).replace(/\n\s*- ex-bulk-discount/, '');
    await writeFile(f, `${text}quarantine:\n  - { id: ex-bulk-discount, reason: "the reference fails its hidden tests" }\n`);
    await rm(path.join(root, 'tasks/ex-bulk-discount/task.yaml'));
    // Act
    const r = await loadTaskRepo(root);
    // Assert
    expect(r.quarantine).toEqual([{ id: 'ex-bulk-discount', reason: 'the reference fails its hidden tests' }]);
    expect(r.tasks.has('ex-bulk-discount')).toBe(false);
    await expect(loadTaskRepo(root, { only: ['ex-bulk-discount'] })).rejects.toThrow(/is quarantined \(the reference fails its hidden tests\): it is listed, never run/);
  });

  it('refuses a task both listed and quarantined (abuse case)', async () => {
    const root = await withTaskset('quarantine:\n  - { id: ex-bulk-discount, reason: flaky }\n');
    const e = await loadTaskRepo(root).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(TaskFormatError);
    expect(String((e as Error).message)).toMatch(/"ex-bulk-discount" is also listed in tasks/);
  });

  it('refuses a malformed entry', async () => {
    const root = await withTaskset('quarantine:\n  - { id: ex-bulk-discount, why: flaky }\n  - 7\n');
    const e = (await loadTaskRepo(root).catch((x: unknown) => x)) as Error;
    expect(e.message).toMatch(/quarantine\[0\]\.why: is not a quarantine key/);
    expect(e.message).toMatch(/quarantine\[1\]: must name a task id/);
  });
});

describe('the validate command line', () => {
  it.each([
    [['validate', '--jobs', '0'], /--jobs must be an integer from 1 to 16/],
    [['validate', '--min-free=-1'], /--min-free must be a number of GB/],
    [['run', '--quick'], /--quick goes with validate/],
  ])('refuses %j', async (args, message) => {
    await expect(main(args as string[], () => undefined)).rejects.toThrow(message);
  });
});

describe('cloning a dependency tree', () => {
  async function tree(root: string): Promise<void> {
    await mkdir(path.join(root, 'a/b'), { recursive: true });
    await writeFile(path.join(root, 'a/b/f.js'), 'module.exports = 1;\n');
    await writeFile(path.join(root, 'top.txt'), 'top\n');
    await symlink('a/b/f.js', path.join(root, 'link.js'));
    await chmod(path.join(root, 'top.txt'), 0o444);
  }

  it('copies files, folders, links and modes, and the copy is independent of the source', async () => {
    // Arrange
    const src = path.join(t.dir, 'clone-src');
    const dest = path.join(t.dir, 'clone-dest/nm');
    await tree(src);
    // Act
    await cloneDir(src, dest);
    await writeFile(path.join(dest, 'a/b/f.js'), 'changed\n');
    // Assert
    expect(await readFile(path.join(src, 'a/b/f.js'), 'utf8')).toBe('module.exports = 1;\n');
    expect(await readlink(path.join(dest, 'link.js'))).toBe('a/b/f.js');
    expect((await lstat(path.join(dest, 'link.js'))).isSymbolicLink()).toBe(true);
    expect((await stat(path.join(dest, 'top.txt'))).mode & 0o777).toBe(0o444);
  });

  it('never clones over something already at the destination (abuse case)', async () => {
    const src = path.join(t.dir, 'clone-src2');
    const dest = path.join(t.dir, 'clone-dest2');
    await tree(src);
    await mkdir(dest);
    await writeFile(path.join(dest, 'keep.txt'), 'mine\n');
    expect(await cloneDirAtOnce(src, dest)).toBe(false);
    expect(await readFile(path.join(dest, 'keep.txt'), 'utf8')).toBe('mine\n');
  });
});

describe('validate branches', () => {
  it('keeps what the install put in the tree out of a branch\'s commit, and commits what the change wrote (abuse case)', async () => {
    // Arrange: an installed node_modules (ignored) beside the source
    const task = repo.tasks.get('ex-bulk-discount')!;
    const ws = await prepareWorkspace(task.fixture);
    try {
      await mkdir(path.join(ws.repoDir, 'node_modules/dep'), { recursive: true });
      await writeFile(path.join(ws.repoDir, 'node_modules/dep/index.js'), 'installed\n');
      // Act
      const err = await onBranch(ws, 'validate/x', async () => {
        await writeFile(path.join(ws.repoDir, 'src/new.js'), 'export const x = 1;\n');
        await mkdir(path.join(ws.repoDir, 'node_modules/dep2'), { recursive: true });
        return null;
      });
      // Assert
      expect(err).toBeNull();
      const files = (await gitTry(ws.repoDir, ['ls-tree', '-r', '--name-only', 'validate/x'])).stdout.split('\n');
      expect(files).toContain('src/new.js');
      expect(files.some((f) => f.startsWith('node_modules/'))).toBe(false);
    } finally {
      await ws.cleanup();
    }
  });
});

describe('the timing line', () => {
  it('says why the gate did not run, and keeps a dash only where nothing says why', () => {
    const t = { installMs: 1000, testMs: 2000, hiddenMs: 500, gateMs: [] as number[] };
    expect(describeTimings({ ...t, gateSkipped: '--quick' })).toBe('install 1.0 s, test 2.0 s, hidden 0.5 s, gate not run (--quick)');
    expect(describeTimings({ ...t, gateMs: [1500, 2500] })).toBe('install 1.0 s, test 2.0 s, hidden 0.5 s, gate 1.5 s + 2.5 s');
    expect(describeTimings(t)).toBe('install 1.0 s, test 2.0 s, hidden 0.5 s, gate –');
  });
});
