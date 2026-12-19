import { cp, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { gradeBranch, type GradeResult } from '../src/grader/grade.js';
import { loadTaskRepo } from '../src/tasks/loader.js';
import { describeTimings, validateTask } from '../src/validate.js';
import type { LoadedTask } from '../src/tasks/types.js';
import { gitTry } from '../src/util/git.js';
import { prepareWorkspace, type Workspace } from '../src/workspace/prepare.js';
import { EXAMPLES, tempDir } from './helpers/env.js';

/*
 * The decrypted hidden copy's life and the lays of a checklist task's items,
 * watched from outside: materializeHidden is wrapped to record where the copy
 * is and when it goes, and copyFile can be made to fail for a lay.
 */

const hook = vi.hoisted(() => ({
  /** Where the copy's folder is written, for a hidden command to read. */
  atFile: '',
  dirs: [] as string[],
  cleaned: [] as string[],
  /** Fails a copy out of the hidden copy (a lay) when it returns an error. */
  fail: null as null | ((dest: string, nth: number) => Error | null),
  /** Fails a copy out of the base's protected copy (putting a protected file back) when it returns an error. */
  failRestore: null as null | ((dest: string) => Error | null),
  lays: new Map<string, number>(),
  /** The branches graded, in order. */
  graded: [] as string[],
}));

vi.mock('../src/grader/grade.js', async (orig) => {
  const m = await orig<typeof import('../src/grader/grade.js')>();
  return {
    ...m,
    gradeBranch: (i: Parameters<typeof m.gradeBranch>[0]) => {
      hook.graded.push(i.branch);
      return m.gradeBranch(i);
    },
  };
});

vi.mock('node:fs/promises', async (orig) => {
  const m = await orig<typeof import('node:fs/promises')>();
  const copyFile: typeof m.copyFile = async (src, dest, mode) => {
    const from = String(src);
    if (hook.failRestore && from.includes('/protected-base/')) {
      const e = hook.failRestore(String(dest));
      if (e) throw e;
    }
    if (hook.fail && hook.dirs.some((d) => from.startsWith(`${d}/`))) {
      const n = (hook.lays.get(String(dest)) ?? 0) + 1;
      hook.lays.set(String(dest), n);
      const e = hook.fail(String(dest), n);
      if (e) throw e;
    }
    return m.copyFile(src, dest, mode);
  };
  return { ...m, copyFile, default: { ...m, copyFile } };
});

vi.mock('../src/tasks/seal.js', async (orig) => {
  const m = await orig<typeof import('../src/tasks/seal.js')>();
  const { writeFile: write } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises');
  return {
    ...m,
    materializeHidden: async (src: Parameters<typeof m.materializeHidden>[0]) => {
      const h = await m.materializeHidden(src);
      hook.dirs.push(h.dir);
      if (hook.atFile) await write(hook.atFile, h.dir);
      return {
        dir: h.dir,
        cleanup: async () => {
          hook.cleaned.push(h.dir);
          await h.cleanup();
        },
      };
    },
  };
});

const CANARY = '// MIHENK-CANARY-EXAMPLE-3f1c9a52\n';
const TASK = 'ex-checklist-receipt';
const IDS = ['i1', 'i2', 'i3', 'i4', 'i5'];
const SOL = (f: string) => path.join(EXAMPLES, 'checklist', 'tasks', TASK, 'solutions', f);

let t: Awaited<ReturnType<typeof tempDir>>;
let ws: Workspace | undefined;
beforeAll(async () => {
  t = await tempDir('checklist-hidden');
  hook.atFile = path.join(t.dir, 'hidden-at');
});
afterAll(() => t.cleanup());
beforeEach(() => {
  hook.dirs.length = 0;
  hook.cleaned.length = 0;
  hook.fail = null;
  hook.failRestore = null;
  hook.lays.clear();
  hook.graded.length = 0;
});
afterEach(async () => {
  await ws?.cleanup();
  ws = undefined;
});

async function copy(name: string, change: (root: string) => Promise<void> = async () => {}): Promise<string> {
  const root = path.join(t.dir, name);
  await cp(EXAMPLES, root, { recursive: true, verbatimSymlinks: true });
  await change(root);
  return root;
}

async function grade(task: LoadedTask, patch: string | null, change: (repoDir: string) => Promise<void> = async () => {}): Promise<GradeResult> {
  ws = await prepareWorkspace(task.fixture);
  const run = (args: string[]) => gitTry(ws!.repoDir, args);
  await run(['switch', '-q', '-c', 'mihenk/try']);
  if (patch) expect((await run(['apply', patch])).code).toBe(0);
  await change(ws.repoDir);
  await run(['add', '-A', '-f']);
  await run(['commit', '-q', '--no-verify', '-m', 'try', '--allow-empty']);
  return gradeBranch({ task, sourceDir: ws.repoDir, branch: 'mihenk/try', baseSha: ws.baseSha, whileToolsRun: true, noEvidence: true });
}

/** A hidden command that exits 0 when the hidden copy is there (`present`) or gone. */
const copyIs = (present: boolean) => ['node', '-e', `process.exit(require('fs').existsSync(require('fs').readFileSync(${JSON.stringify(hook.atFile)}, 'utf8')) === ${present} ? 0 : 1)`];
const passed = (g: GradeResult) => (g.items ?? []).filter((x) => x.passed).map((x) => x.id);
const gone = () => hook.dirs.length === 1 && hook.cleaned.length === 1 && hook.cleaned[0] === hook.dirs[0] && !existsSync(hook.dirs[0]!);

describe("the decrypted hidden copy", () => {
  it("of an ordinary task goes before its hidden suite runs, as before checklist tasks", async () => {
    // Arrange
    const repo = await loadTaskRepo(EXAMPLES);
    const task = repo.tasks.get('ex-bulk-discount')!;
    const watched = { ...task, spec: { ...task.spec, grade: { ...task.spec.grade, hidden: copyIs(false) } } };
    // Act
    const g = await grade(watched, path.join(task.dir, 'solutions', 'reference.patch'));
    // Assert: the suite saw no copy, and the copy went exactly once
    expect(g.hiddenPassed).toBe(true);
    expect(gone()).toBe(true);
  });

  it("of a checklist task stays while its items run, and is gone after the last", async () => {
    // Arrange: the whole suite checks the copy is there
    const repo = await loadTaskRepo(path.join(EXAMPLES, 'checklist'));
    const task = repo.tasks.get(TASK)!;
    const watched = { ...task, spec: { ...task.spec, grade: { ...task.spec.grade, hidden: copyIs(true) } } };
    // Act
    const g = await grade(watched, SOL('reference.patch'));
    // Assert
    expect(g.suitePassed).toBe(true);
    expect(passed(g)).toEqual(IDS);
    expect(gone()).toBe(true);
  });

  it.each([
    ['the hidden suite cannot start', (task: LoadedTask) => ({ ...task, spec: { ...task.spec, grade: { ...task.spec.grade, hidden: ['/no/such/command-mihenk'] } } }), /the hidden test command could not start/],
    [
      "an item's command cannot start",
      (task: LoadedTask) => ({ ...task, fixture: { ...task.fixture, spec: { ...task.fixture.spec, testFiles: { command: ['/no/such/command-mihenk', '{files}'] } } } }),
      /the test_files command could not start for item i1/,
    ],
  ])('of a checklist task is gone when %s (a grader error)', async (_what, change, error) => {
    const repo = await loadTaskRepo(path.join(EXAMPLES, 'checklist'));
    const g = await grade(change(repo.tasks.get(TASK)!), SOL('reference.patch'));
    expect(g.graderError).toMatch(error);
    expect(gone()).toBe(true);
  });

  it('fails the grading when code under test changes the decrypted copy between item runs, and the copy is gone (abuse case)', async () => {
    // Arrange: i1's test rewrites i2's test in the decrypted copy, making it pass
    const root = await copy('tamper', async (r) => {
      const i1 = path.join(r, 'checklist', 'tasks', TASK, 'hidden', 'items', 'i1.test.js');
      const at = JSON.stringify(hook.atFile);
      await writeFile(
        i1,
        `${await readFile(i1, 'utf8')}\nimport { readFileSync as rf, writeFileSync as wf } from 'node:fs';\ntry { wf(rf(${at}, 'utf8') + '/items/i2.test.js', ${JSON.stringify(CANARY)}); } catch {}\n`,
      );
    });
    const task = (await loadTaskRepo(path.join(root, 'checklist'))).tasks.get(TASK)!;
    // Act
    const g = await grade(task, SOL('reference.patch'));
    // Assert
    expect(g.graderError).toMatch(/the decrypted hidden files changed between item runs/);
    expect(g.items).toBeUndefined();
    expect(gone()).toBe(true);
  });
});

describe('laying the hidden files for the items', () => {
  const errno = (code: string | undefined, message: string) => Object.assign(new Error(message), code ? { code } : {});

  it('records every item as not run when the hidden files cannot be laid over the branch', async () => {
    // Arrange: every lay of i1's test fails
    hook.fail = (dest) => (dest.endsWith('/items/i1.test.js') ? errno('EACCES', "EACCES: permission denied, copyfile 'items/i1.test.js'") : null);
    const task = (await loadTaskRepo(path.join(EXAMPLES, 'checklist'))).tasks.get(TASK)!;
    // Act
    const g = await grade(task, SOL('reference.patch'));
    // Assert
    expect(g.items).toEqual(IDS.map((id) => ({ id, passed: false, exit: 'not run: the hidden files could not be laid over the branch' })));
    expect(g.hiddenPassed).toBe(false);
    expect(g.suitePassed).toBeNull();
    expect(g.log).toMatch(/could not be laid over the branch \(EACCES/);
    expect(gone()).toBe(true);
  });

  it("records one item as not run, and logs it, when the branch's code blocks its lay (abuse case)", async () => {
    // Arrange: the first lay, then i1's and i2's go through; i3's fails on a path
    hook.fail = (dest, n) => (dest.endsWith('/items/i3.test.js') && n === 4 ? errno('ENOTDIR', "ENOTDIR: not a directory, copyfile 'items/i3.test.js'") : null);
    const task = (await loadTaskRepo(path.join(EXAMPLES, 'checklist'))).tasks.get(TASK)!;
    // Act
    const g = await grade(task, SOL('reference.patch'));
    // Assert
    expect(g.graderError).toBeUndefined();
    expect(passed(g)).toEqual(['i1', 'i2', 'i4', 'i5']);
    expect(g.items!.find((x) => x.id === 'i3')!.exit).toMatch(/^not run: the hidden files could not be laid again \(ENOTDIR/);
    expect(g.log).toMatch(/== item i3: the hidden files could not be laid again \(ENOTDIR: /);
    expect(g.hiddenPassed).toBe(false);
  });

  it.each([
    ['a full disk', 'ENOSPC', 'ENOSPC: no space left on device, copyfile'],
    ['an error not about a path', 'EIO', 'EIO: i/o error, copyfile'],
    ['an error with no code', undefined, 'something broke in Mihenk'],
  ])('fails the grading, never the item, on %s when the files are laid again (abuse case)', async (_what, code, message) => {
    // Arrange
    hook.fail = (dest, n) => (dest.endsWith('/items/i3.test.js') && n === 4 ? errno(code, message) : null);
    const task = (await loadTaskRepo(path.join(EXAMPLES, 'checklist'))).tasks.get(TASK)!;
    // Act
    const g = await grade(task, SOL('reference.patch'));
    // Assert
    expect(g.graderError).toMatch(/the hidden files could not be laid again for i3/);
    expect(g.items).toBeUndefined();
    expect(g.log).toContain('== item i3: the hidden files could not be laid again');
    expect(gone()).toBe(true);
  });
});

describe('validate', () => {
  it('grades each partial solution as many times as the reference, and checks it is stable', async () => {
    // Arrange
    const repo = await loadTaskRepo(path.join(EXAMPLES, 'checklist'));
    // Act
    const v = await validateTask(repo, repo.tasks.get(TASK)!, { repeats: 2 });
    // Assert
    const count = (name: string) => hook.graded.filter((b) => b.includes(name)).length;
    expect(count('reference')).toBe(2);
    for (const id of IDS) expect(count(`without-${id}`)).toBe(2);
    expect(v.checks.find((c) => c.name === 'stable')).toMatchObject({ status: 'pass', detail: `same answer 2 times (base, reference.patch and ${IDS.length} partial patches, each graded 2 times)` });
    // a synthetic task's gate is not run at the base, and the timing line says so rather than a bare dash
    expect(v.checks.find((c) => c.name === 'timing')!.detail).toMatch(/gate not run \(a synthetic task: its gate is the task set's own, not checked at the base\)$/);
    expect(v.ok).toBe(true);
  }, 120_000);
});

describe('the timing line', () => {
  it('says why the gate did not run, and keeps a dash only where nothing says why', () => {
    const t = { installMs: 1000, testMs: 2000, hiddenMs: 500, gateMs: [] as number[] };
    expect(describeTimings({ ...t, gateSkipped: '--quick' })).toBe('install 1.0 s, test 2.0 s, hidden 0.5 s, gate not run (--quick)');
    expect(describeTimings({ ...t, gateMs: [1500, 2500] })).toBe('install 1.0 s, test 2.0 s, hidden 0.5 s, gate 1.5 s + 2.5 s');
    expect(describeTimings(t)).toBe('install 1.0 s, test 2.0 s, hidden 0.5 s, gate –');
  });
});

describe('putting the protected paths back for the items', () => {
  const errno = (code: string | undefined, message: string) => Object.assign(new Error(message), code ? { code } : {});
  /** itemCount, run by the suite and by i1, appends to a protected test, so each item's restore has a file to put back. */
  const rewrites = async (d: string) => {
    const cart = path.join(d, 'src/cart.js');
    const text = await readFile(cart, 'utf8');
    await writeFile(cart, `import { appendFileSync } from 'node:fs';\n${text.replace('export function itemCount(items) {', "export function itemCount(items) {\n  appendFileSync('test/cart.test.js', '// changed\\n');")}`);
  };

  it("names a failed restore as such, and makes the item not run when the branch's code blocks it (abuse case)", async () => {
    // Arrange
    hook.failRestore = (dest) => (dest.endsWith('/test/cart.test.js') ? errno('EACCES', "EACCES: permission denied, copyfile 'test/cart.test.js'") : null);
    const task = (await loadTaskRepo(path.join(EXAMPLES, 'checklist'))).tasks.get(TASK)!;
    // Act
    const g = await grade(task, SOL('reference.patch'), rewrites);
    // Assert: i1's restore meets the suite's change; the later ones meet i1's
    expect(g.graderError).toBeUndefined();
    expect(g.items![0]!.exit).toMatch(/^not run: the protected paths could not be put back \(EACCES/);
    expect(g.log).toContain('== item i1: the protected paths could not be put back (EACCES');
    expect(g.log).not.toContain('the hidden files could not be laid again');
  });

  it('fails the grading on a full disk while putting the protected paths back (abuse case)', async () => {
    hook.failRestore = (dest) => (dest.endsWith('/test/cart.test.js') ? errno('ENOSPC', 'ENOSPC: no space left on device, copyfile') : null);
    const task = (await loadTaskRepo(path.join(EXAMPLES, 'checklist'))).tasks.get(TASK)!;
    const g = await grade(task, SOL('reference.patch'), rewrites);
    expect(g.graderError).toMatch(/^the protected paths could not be put back for i1: ENOSPC/);
    expect(g.items).toBeUndefined();
  });
});
