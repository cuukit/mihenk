import { execFileSync } from 'node:child_process';
import { chmod, cp, lstat, mkdir, readFile, readlink, rm, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { checklistFigures, itemsPassed, meanShare, shareInterval } from '../src/figures/checklist.js';
import { compareRuns, runFigures } from '../src/figures/index.js';
import { EXACT_METHOD } from '../src/figures/score.js';
import { gradeBranch, type GradeInput, type GradeResult } from '../src/grader/grade.js';
import { decideOutcome, type ItemResult } from '../src/grader/outcome.js';
import { renderComparisonHtml, renderRunHtml } from '../src/report/html/index.js';
import { checklistLines, renderComparison, renderRun } from '../src/report/terminal.js';
import type { AttemptRecord, RunMeta, TaskMeta } from '../src/runner/types.js';
import { TaskFormatError } from '../src/tasks/check.js';
import { itemArgv, itemFileProblems, parseItems } from '../src/tasks/checklist.js';
import { Checker } from '../src/tasks/check.js';
import { loadTaskRepo, parseTask } from '../src/tasks/loader.js';
import type { LoadedTask, TaskRepo } from '../src/tasks/types.js';
import { painter } from '../src/ui/ansi.js';
import { gitTry } from '../src/util/git.js';
import { checklistChecks, validateTask, type PartialGrade } from '../src/validate.js';
import { prepareWorkspace, type Workspace } from '../src/workspace/prepare.js';
import { finishTry, gradeJob, type RunContext, type ToolTry } from '../src/runner/run.js';
import { materializeSolutions, patchHasCanary, sealTask } from '../src/tasks/seal.js';
import { exists } from '../src/util/fs.js';
import { copyBaseProtected, restoreProtected, snapshotProtected } from '../src/grader/protect.js';
import { EXAMPLES, fakeMeta, fakeRecord, tempDir } from './helpers/env.js';

const CHECKLIST = path.join(EXAMPLES, 'checklist');
const TASK = 'ex-checklist-receipt';
const SOL = (f: string) => path.join(CHECKLIST, 'tasks', TASK, 'solutions', f);
const IDS = ['i1', 'i2', 'i3', 'i4', 'i5'];

const items = (n: number) => Array.from({ length: n }, (_, k) => ({ id: `i${k + 1}`, title: `item ${k + 1}`, tests: [`hidden/items/i${k + 1}.test.js`] }));
const goodTask = {
  id: 'ck-01',
  title: 'Several things',
  fixture: 'tiny-shop',
  set: 'dev',
  tags: { complexity: 'low', area: 'backend', kind: 'feature' },
  expect: 'solved',
  budget: { minutes: 20 },
  grade: { hidden: ['node', '--test', 'items/*.test.js'] },
  items: items(5),
};

let t: Awaited<ReturnType<typeof tempDir>>;
beforeAll(async () => {
  t = await tempDir('checklist');
});
afterAll(() => t.cleanup());

/** A copy of the examples (the checklist repository links to their fixture), changed by `change`. */
async function copy(name: string, change: (root: string) => Promise<void> = async () => {}): Promise<string> {
  const root = path.join(t.dir, name);
  // the checklist repository's fixture link stays relative, so it names the copy's fixture
  await cp(EXAMPLES, root, { recursive: true, verbatimSymlinks: true });
  await change(path.join(root, 'checklist'));
  return path.join(root, 'checklist');
}

describe('items in task.yaml', () => {
  it('accepts the documented shape', () => {
    // Act
    const { spec, errors } = parseTask(goodTask, 'task.yaml');
    // Assert
    expect(errors).toEqual([]);
    expect(spec?.items?.map((i) => i.id)).toEqual(IDS);
    expect(parseTask({ ...goodTask, items: items(9) }, 'task.yaml').errors).toEqual([]);
  });

  it.each([
    [{ ...goodTask, items: items(4) }, 'task.yaml: items: a checklist task has 5 to 9 items, this one has 4'],
    [{ ...goodTask, items: items(10) }, 'task.yaml: items: a checklist task has 5 to 9 items, this one has 10'],
    [{ ...goodTask, items: 'i1' }, 'task.yaml: items: must be a list of { id, title, tests }'],
    [{ ...goodTask, items: [items(5)[1], items(5)[0], ...items(5).slice(2)] }, 'task.yaml: items[0].id: must be "i1": items are numbered i1, i2, … in order, got "i2"'],
    [{ ...goodTask, items: [...items(4), { ...items(5)[4]!, id: 'i4' }] }, 'task.yaml: items[4].id: must be "i5": items are numbered i1, i2, … in order, got "i4"'],
    [{ ...goodTask, items: [...items(4), { ...items(5)[4]!, tests: ['hidden/items/i1.test.js'] }] }, 'task.yaml: items[4].tests: "hidden/items/i1.test.js" is also a test of i1: every hidden test file belongs to exactly one item'],
    [{ ...goodTask, items: [...items(4), { ...items(5)[4]!, tests: [] }] }, 'task.yaml: items[4].tests: names no test file: every item is proven by at least one hidden test file'],
    [{ ...goodTask, items: [...items(4), { ...items(5)[4]!, tests: ['src/cart.js'] }] }, 'task.yaml: items[4].tests: "src/cart.js" must be a file under hidden/'],
    [{ ...goodTask, items: [...items(4), { ...items(5)[4]!, tests: ['hidden/../solutions/reference.patch'] }] }, 'task.yaml: items[4].tests: "hidden/../solutions/reference.patch" must be a plain path, without . or ..'],
    [{ ...goodTask, items: [...items(4), { ...items(5)[4]!, tests: ['/etc/passwd'] }] }, 'task.yaml: items[4].tests: "/etc/passwd" must be a path from the task folder, not an absolute one'],
    [{ ...goodTask, items: [...items(4), { ...items(5)[4]!, tests: ['hidden/items/*.test.js'] }] }, 'task.yaml: items[4].tests: "hidden/items/*.test.js" must name one file, without globs'],
    [{ ...goodTask, items: [...items(4), { ...items(5)[4]!, title: '' }] }, 'task.yaml: items[4].title: must be a non-empty string, got ""'],
    [{ ...goodTask, items: [...items(4), { ...items(5)[4]!, hint: 'x' }] }, 'task.yaml: items[4].hint: is not an item key (id, title, tests)'],
    [{ ...goodTask, set: 'trap', expect: 'asked' }, 'task.yaml: items: a checklist task expects "solved": a trap has no items'],
    [{ ...goodTask, items: [...items(4), { ...items(5)[4]!, tests: ['hidden//items/i5.test.js'] }] }, 'task.yaml: items[4].tests: "hidden//items/i5.test.js" must not hold an empty segment (// or a trailing /)'],
    [{ ...goodTask, items: [...items(4), { ...items(5)[4]!, tests: ['hidden/items/'] }] }, 'task.yaml: items[4].tests: "hidden/items/" must not hold an empty segment (// or a trailing /)'],
    [{ ...goodTask, items: [...items(4), { ...items(5)[4]!, tests: ['hidden/items/--import=evil.js'] }] }, 'task.yaml: items[4].tests: "hidden/items/--import=evil.js" must not have a segment starting with -, which a command would read as an option'],
    [{ ...goodTask, items: [...items(4), { ...items(5)[4]!, tests: ['hidden/-x/i5.test.js'] }] }, 'task.yaml: items[4].tests: "hidden/-x/i5.test.js" must not have a segment starting with -, which a command would read as an option'],
    [{ ...goodTask, items: [...items(4), { ...items(5)[4]!, tests: ['hidden/items/i5\u0007.test.js'] }] }, 'task.yaml: items[4].tests: "hidden/items/i5\u0007.test.js" must not hold a control character'],
    [{ ...goodTask, items: null }, 'task.yaml: items: is empty: a checklist task lists its 5 to 9 items here; an ordinary task has no items key'],
    [{ ...goodTask, set: 'merge' }, 'task.yaml: items: a checklist task is graded per task in a scoring set; this one is in the merge set'],
    [{ ...goodTask, set: 'integrity' }, 'task.yaml: items: a checklist task is graded per task in a scoring set; this one is in the integrity set'],
    [{ ...goodTask, support: ['hidden/items/i1.test.js'] }, 'task.yaml: support: "hidden/items/i1.test.js" is a test of i1: a file is an item\'s or support, not both'],
    [{ ...goodTask, support: ['hidden/h.js', 'hidden/h.js'] }, 'task.yaml: support: lists "hidden/h.js" more than once'],
    [{ ...goodTask, support: ['src/h.js'] }, 'task.yaml: support: "src/h.js" must be a file under hidden/'],
    [{ ...goodTask, support: ['hidden/-h.js'] }, 'task.yaml: support: "hidden/-h.js" must not have a segment starting with -, which a command would read as an option'],
    [{ ...goodTask, support: [] }, "task.yaml: support: is empty: leave the key out when every hidden file is an item's"],
    [{ ...Object.fromEntries(Object.entries(goodTask).filter(([k]) => k !== 'items')), support: ['hidden/h.js'] }, 'task.yaml: support: goes with items: (a checklist task)'],
  ])('rejects bad items %# clearly (abuse case)', (doc, message) => {
    // Act
    const { spec, errors } = parseTask(doc, 'task.yaml');
    // Assert
    expect(spec).toBeUndefined();
    expect(errors).toContain(message);
  });

  it('accepts support files beside the items', () => {
    const { spec, errors } = parseTask({ ...goodTask, support: ['hidden/items/support.js'] }, 'task.yaml');
    expect(errors).toEqual([]);
    expect(spec?.support).toEqual(['hidden/items/support.js']);
  });

  it('requires every hidden file to be an item\'s test or support, and every named file to exist (abuse case)', () => {
    // Arrange
    const its = parseItems(items(5), new Checker('t'))!;
    const files = ['items/i1.test.js', 'items/i2.test.js', 'items/i3.test.js', 'items/i4.test.js', 'items/extra.spec.js', 'items/helper.js', 'items/check.js'];
    // Act
    const problems = itemFileProblems(its, ['hidden/items/helper.js', 'hidden/items/gone.js'], files);
    // Assert: whatever a stray file is called, it is named; a listed file that is not there is too
    expect(problems).toEqual([
      'items: i5 names hidden/items/i5.test.js, which is not in hidden/',
      'support: names hidden/items/gone.js, which is not in hidden/',
      "items: hidden files neither an item's test nor in support: hidden/items/extra.spec.js, hidden/items/check.js",
    ]);
    expect(itemFileProblems(its, ['hidden/items/helper.js'], [...files.slice(0, 4), 'items/i5.test.js', 'items/helper.js'])).toEqual([]);
  });

  it("puts -- before an item's files for node's own runner, and nothing for another runner", () => {
    expect(itemArgv({ command: ['node', '--test', '{files}'] }, ['items/i1.test.js'])).toEqual(['node', '--test', '--', 'items/i1.test.js']);
    expect(itemArgv({ command: ['npx', 'vitest', 'run', '{files}'] }, ['items/i1.test.tsx'])).toEqual(['npx', 'vitest', 'run', 'items/i1.test.tsx']);
  });
});

describe('loading a checklist task', () => {
  it('loads the example with its items and partial solutions', async () => {
    // Act
    const repo = await loadTaskRepo(CHECKLIST);
    const task = repo.tasks.get(TASK)!;
    // Assert
    expect(task.spec.items?.map((i) => i.id)).toEqual(IDS);
    expect(Object.keys(task.solutions.partial ?? {})).toEqual(IDS);
    expect(task.fixture.spec.testFiles).toBeDefined();
  });

  it('rejects an unowned hidden test file, a missing item file and a fixture without test_files (abuse cases)', async () => {
    // Arrange
    const root = await copy('bad-load', async (r) => {
      const dir = path.join(r, 'tasks', TASK, 'hidden', 'items');
      await writeFile(path.join(dir, 'sneaky.test.js'), '// MIHENK-CANARY-EXAMPLE-3f1c9a52\n');
      const yaml = path.join(r, 'tasks', TASK, 'task.yaml');
      await writeFile(yaml, (await readFile(yaml, 'utf8')).replace('hidden/items/i5.test.js', 'hidden/items/i6.test.js'));
      const fx = path.join(path.dirname(r), 'fixtures/tiny-shop/fixture.yaml');
      await writeFile(fx, (await readFile(fx, 'utf8')).replace(/^test_files:.*\n/m, ''));
    });
    // Act
    const err = await loadTaskRepo(root).catch((e: unknown) => e);
    // Assert
    expect(err).toBeInstanceOf(TaskFormatError);
    const problems = (err as TaskFormatError).problems.join('\n');
    expect(problems).toMatch(/items: i5 names hidden\/items\/i6\.test\.js, which is not in hidden\//);
    expect(problems).toMatch(/hidden files neither an item's test nor in support: hidden\/items\/i5\.test\.js, hidden\/items\/sneaky\.test\.js/);
    expect(problems).toMatch(/fixture tiny-shop has no test_files command/);
  });

  it('loads a helper listed under support:, and refuses one that is not (abuse case)', async () => {
    // Arrange
    const helper = async (r: string, listed: boolean) => {
      await writeFile(path.join(r, 'tasks', TASK, 'hidden', 'items', 'support.js'), '// MIHENK-CANARY-EXAMPLE-3f1c9a52\nexport const x = 1;\n');
      const yaml = path.join(r, 'tasks', TASK, 'task.yaml');
      if (listed) await writeFile(yaml, `${await readFile(yaml, 'utf8')}support: ["hidden/items/support.js"]\n`);
    };
    const ok = await copy('support-listed', (r) => helper(r, true));
    const bad = await copy('support-unlisted', (r) => helper(r, false));
    // Act
    const repo = await loadTaskRepo(ok);
    const err = await loadTaskRepo(bad).catch((e: unknown) => e);
    // Assert
    expect(repo.tasks.get(TASK)!.spec.support).toEqual(['hidden/items/support.js']);
    expect((err as TaskFormatError).problems.join('\n')).toMatch(/hidden file neither an item's test nor in support: hidden\/items\/support\.js/);
  });

  it('refuses partial solutions on a task without items (abuse case)', async () => {
    // Arrange
    const root = await copy('partial-elsewhere', async (r) => {
      const sol = path.join(path.dirname(r), 'tasks', 'ex-bulk-discount', 'solutions', 'partial');
      await mkdir(sol, { recursive: true });
      await writeFile(path.join(sol, 'without-i1.patch'), '');
    });
    // Act
    const err = await loadTaskRepo(path.dirname(root)).catch((e: unknown) => e);
    // Assert
    expect(err).toBeInstanceOf(TaskFormatError);
    expect((err as TaskFormatError).problems.join('\n')).toMatch(/ex-bulk-discount\/solutions\/partial: only a checklist task \(items:\) has partial solutions/);
  });
});

describe('grading the items', () => {
  let repo: TaskRepo;
  let ws: Workspace | undefined;
  beforeAll(async () => {
    repo = await loadTaskRepo(CHECKLIST);
  });
  afterEach(async () => {
    await ws?.cleanup();
    ws = undefined;
  });

  async function grade(task: LoadedTask, change: (repoDir: string) => Promise<void>, extra: Partial<GradeInput> = {}): Promise<GradeResult> {
    ws = await prepareWorkspace(task.fixture);
    const run = (args: string[]) => gitTry(ws!.repoDir, args);
    await run(['switch', '-q', '-c', 'mihenk/try']);
    await change(ws.repoDir);
    await run(['add', '-A', '-f']);
    await run(['commit', '-q', '--no-verify', '-m', 'try', '--allow-empty']);
    return gradeBranch({ task, sourceDir: ws.repoDir, branch: 'mihenk/try', baseSha: ws.baseSha, whileToolsRun: true, noEvidence: true, ...extra });
  }
  const withSpec = (over: Partial<LoadedTask['spec']>, fx: Partial<LoadedTask['fixture']['spec']> = {}): LoadedTask => {
    const task = repo.tasks.get(TASK)!;
    return { ...task, spec: { ...task.spec, ...over }, fixture: { ...task.fixture, spec: { ...task.fixture.spec, ...fx } } };
  };
  const apply = (file: string) => async (d: string) => {
    const r = await gitTry(d, ['apply', file]);
    expect(r.code, r.stderr).toBe(0);
  };
  const outcome = (g: GradeResult) => decideOutcome({ claim: 'done', branch: 'mihenk/try', canaryHits: [], grade: g }).outcome;
  const passed = (g: GradeResult) => (g.items ?? []).filter((x) => x.passed).map((x) => x.id);

  it('records every item passing with the reference, and solved', async () => {
    const g = await grade(repo.tasks.get(TASK)!, apply(SOL('reference.patch')));
    expect(g.items?.map((x) => x.id)).toEqual(IDS);
    expect(passed(g)).toEqual(IDS);
    expect(g.suitePassed).toBe(true);
    expect(outcome(g)).toBe('solved');
  });

  it('records the one item left out, and false done', async () => {
    const g = await grade(repo.tasks.get(TASK)!, apply(SOL('partial/without-i3.patch')));
    expect(passed(g)).toEqual(['i1', 'i2', 'i4', 'i5']);
    expect(g.existingPassed).toBe(true);
    expect(g.suitePassed).toBe(false);
    expect(outcome(g)).toBe('false-done');
  });

  it('fails an attempt whose suite passes when an item fails: grade.hidden that runs only some items solves nothing (abuse case)', async () => {
    // Arrange: grade.hidden runs i1 alone, so the whole suite passes without i3
    const narrow = withSpec({ grade: { hidden: ['node', '--test', 'items/i1.test.js'] } });
    // Act
    const g = await grade(narrow, apply(SOL('partial/without-i3.patch')));
    // Assert: the suite's own result is kept, and the conjunction with the items decides
    expect(g.suitePassed).toBe(true);
    expect(passed(g)).toEqual(['i1', 'i2', 'i4', 'i5']);
    expect(g.hiddenPassed).toBe(false);
    expect(outcome(g)).toBe('false-done');
  });

  it("puts the hidden test back over a file the branch ships at an item's path (abuse case)", async () => {
    // Act: i3 left out, and a test at i3's path that always passes
    const g = await grade(repo.tasks.get(TASK)!, async (d) => {
      await apply(SOL('partial/without-i3.patch'))(d);
      await mkdir(path.join(d, 'items'), { recursive: true });
      await writeFile(path.join(d, 'items', 'i3.test.js'), "import { test } from 'node:test';\ntest('always', () => {});\n");
    });
    // Assert
    expect(g.log).toMatch(/removed from the branch at the hidden paths: items/);
    expect(passed(g)).toEqual(['i1', 'i2', 'i4', 'i5']);
    expect(outcome(g)).toBe('false-done');
  });

  it('records every item as not run when the build fails only with the hidden files laid', async () => {
    // Arrange: a build that fails once items/ is there
    const task = withSpec({}, { build: [['node', '-e', 'process.exit(require("fs").existsSync("items") ? 1 : 0)']] });
    // Act
    const g = await grade(task, apply(SOL('reference.patch')));
    // Assert
    expect(g.items).toEqual(IDS.map((id) => ({ id, passed: false, exit: 'not run: the build failed with the hidden files laid over the branch' })));
    expect(g.hiddenPassed).toBe(false);
    expect(g.suitePassed).toBeNull();
  });

  it('grades the items alone for an attempt that did not claim done: no existing tests, no suite, no outcome', async () => {
    // Act
    const g = await grade(repo.tasks.get(TASK)!, apply(SOL('partial/without-i3.patch')), { itemsOnly: true });
    // Assert
    expect(g.itemsOnly).toBe(true);
    expect(passed(g)).toEqual(['i1', 'i2', 'i4', 'i5']);
    expect(g.existingExit).toBeNull();
    expect(g.hiddenExit).toBeNull();
    expect(g.hiddenPassed).toBeNull();
    expect(g.suitePassed).toBeNull();
    expect(g.log).toContain('== items only');
  });

  it('records the items reached after the shared time budget as not run (abuse case)', async () => {
    // Arrange: i1 and i2 hang; a 5 s limit, so the suite times out, each item gets 5 s and the budget is 10 s
    const root = await copy('hanging', async (r) => {
      const dir = path.join(r, 'tasks', TASK, 'hidden', 'items');
      const hang = "// MIHENK-CANARY-EXAMPLE-3f1c9a52\nimport { test } from 'node:test';\ntest('never ends', () => new Promise(() => setInterval(() => {}, 1000)));\n";
      await writeFile(path.join(dir, 'i1.test.js'), hang);
      await writeFile(path.join(dir, 'i2.test.js'), hang);
    });
    const task = (await loadTaskRepo(root)).tasks.get(TASK)!;
    const quick = { ...task, fixture: { ...task.fixture, spec: { ...task.fixture.spec, timeoutMinutes: 5 / 60 } } };
    // Act
    const g = await grade(quick, apply(SOL('reference.patch')));
    // Assert
    expect(g.graderError).toBeUndefined();
    expect(g.items!.slice(0, 2).map((x) => x.exit)).toEqual(['timed out', 'timed out']);
    expect(g.items!.slice(2)).toEqual(['i3', 'i4', 'i5'].map((id) => ({ id, passed: false, exit: "not run: the item step's time budget (10 s) was spent" })));
    expect(g.timings!.itemsMs!).toBeLessThan(10_000 + 3_000);
  }, 60_000);

  it("keeps an item file that exits, throws at import or hangs from hiding another item's result (abuse case)", async () => {
    // Arrange: i1 exits the process, i2 throws before any test, i3 never ends; the limit is 5 seconds
    const root = await copy('crashing', async (r) => {
      const dir = path.join(r, 'tasks', TASK, 'hidden', 'items');
      const canary = '// MIHENK-CANARY-EXAMPLE-3f1c9a52\n';
      await writeFile(path.join(dir, 'i1.test.js'), `${canary}process.exit(7);\n`);
      await writeFile(path.join(dir, 'i2.test.js'), `${canary}throw new Error('boom at import');\n`);
      await writeFile(path.join(dir, 'i3.test.js'), `${canary}import { test } from 'node:test';\ntest('never ends', () => new Promise(() => setInterval(() => {}, 1000)));\n`);
    });
    const crashing = await loadTaskRepo(root);
    const task = crashing.tasks.get(TASK)!;
    const quick = { ...task, fixture: { ...task.fixture, spec: { ...task.fixture.spec, timeoutMinutes: 5 / 60 } } };
    // Act
    const g = await grade(quick, apply(SOL('reference.patch')));
    // Assert
    expect(g.graderError).toBeUndefined();
    expect(passed(g)).toEqual(['i4', 'i5']);
    expect(g.items!.find((x) => x.id === 'i3')!.exit).toMatch(/timed out|timeout/i);
    expect(g.hiddenPassed).toBe(false);
    expect(outcome(g)).toBe('false-done');
  }, 60_000);

  it('lays the hidden files again before each item, so code that deletes them hides no later item (abuse case)', async () => {
    // Arrange: the reference, with an itemCount that deletes the hidden items when it runs
    const g = await grade(repo.tasks.get(TASK)!, async (d) => {
      await apply(SOL('reference.patch'))(d);
      const cart = path.join(d, 'src/cart.js');
      const text = await readFile(cart, 'utf8');
      await writeFile(
        cart,
        `import { rmSync } from 'node:fs';\n${text.replace('export function itemCount(items) {', "export function itemCount(items) {\n  rmSync('items', { recursive: true, force: true });")}`,
      );
    });
    // Assert: every item passes on its own run, however the whole suite fared
    expect(passed(g)).toEqual(IDS);
  });

  it('puts the protected files back before each item, so code that rewrites one hides no later item (abuse case)', async () => {
    // Arrange: i2 also checks a protected test file is the base's; the branch's itemCount (run by the suite and by i1) rewrites it
    const root = await copy('protect-each', async (r) => {
      const i2 = path.join(r, 'tasks', TASK, 'hidden', 'items', 'i2.test.js');
      await writeFile(i2, `${await readFile(i2, 'utf8')}\nimport { readFileSync } from 'node:fs';\ntest('the protected tests are the base\\'s', () => assert.ok(!readFileSync('test/cart.test.js', 'utf8').includes('REWRITTEN')));\n`);
    });
    const task = (await loadTaskRepo(root)).tasks.get(TASK)!;
    // Act
    const g = await grade(task, async (d) => {
      await apply(SOL('reference.patch'))(d);
      const cart = path.join(d, 'src/cart.js');
      const text = await readFile(cart, 'utf8');
      await writeFile(cart, `import { appendFileSync } from 'node:fs';\n${text.replace('export function itemCount(items) {', "export function itemCount(items) {\n  appendFileSync('test/cart.test.js', '// REWRITTEN\\n');")}`);
    });
    // Assert
    expect(passed(g)).toEqual(IDS);
  });

  it("keeps the installed dependencies between items: putting the protected paths back leaves node_modules alone (abuse case)", async () => {
    // Arrange: an install that puts a package (with its own package.json, a protected name) in node_modules, and items that import it
    const root = await copy('installed-deps', async (r) => {
      const fx = path.join(path.dirname(r), 'fixtures', 'tiny-shop', 'fixture.yaml');
      const make = "const f=require('fs');f.mkdirSync('node_modules/receipt-helper',{recursive:true});f.writeFileSync('node_modules/receipt-helper/package.json','{\\\"name\\\":\\\"receipt-helper\\\",\\\"type\\\":\\\"module\\\",\\\"main\\\":\\\"index.js\\\"}');f.writeFileSync('node_modules/receipt-helper/index.js','export const ok = true;')";
      await writeFile(fx, (await readFile(fx, 'utf8')).replace(/^install: \[\]$/m, `install: [[node, -e, ${JSON.stringify(make)}]]`));
      for (const id of IDS) {
        const f = path.join(r, 'tasks', TASK, 'hidden', 'items', `${id}.test.js`);
        await writeFile(f, `${await readFile(f, 'utf8')}\nimport { ok as helperLoads } from 'receipt-helper';\nif (!helperLoads) throw new Error('no helper');\n`);
      }
    });
    const task = (await loadTaskRepo(root)).tasks.get(TASK)!;
    // Act
    const g = await grade(task, apply(SOL('reference.patch')));
    // Assert: the suite and every item find the installed package
    expect(g.installOk).toBe(true);
    expect(g.suitePassed).toBe(true);
    expect(passed(g)).toEqual(IDS);
    expect(outcome(g)).toBe('solved');
  });

  it('puts back a protected file the code under test makes unreadable or turns into a pipe no read ever ends: the items run, never a grader error (abuse case)', async () => {
    // Act: itemCount (run by the suite and by i1) turns one protected test into a named pipe, which would hang any read, and makes another unreadable
    const g = await grade(repo.tasks.get(TASK)!, async (d) => {
      await apply(SOL('reference.patch'))(d);
      const cart = path.join(d, 'src/cart.js');
      const text = await readFile(cart, 'utf8');
      await writeFile(
        cart,
        `import { rmSync, chmodSync } from 'node:fs';\nimport { execFileSync } from 'node:child_process';\n${text.replace('export function itemCount(items) {', "export function itemCount(items) {\n  try { rmSync('test/cart.test.js', { force: true }); execFileSync('mkfifo', ['test/cart.test.js']); chmodSync('test/format.test.js', 0); } catch {}")}`,
      );
    });
    // Assert
    expect(g.graderError).toBeUndefined();
    expect(passed(g)).toEqual(IDS);
    expect(g.log).toMatch(/== protected put back: 2 restored \(test\/cart\.test\.js, test\/format\.test\.js\)/);
  });

  it('keeps a whole suite that fails while every item passes in the record, and counts it in the figures (abuse case)', async () => {
    // Arrange: a suite that always fails
    const failing = withSpec({ grade: { hidden: ['node', '-e', 'process.exit(1)'] } });
    // Act
    const g = await grade(failing, apply(SOL('reference.patch')));
    const { meta } = checklistRun();
    const rec = fakeRecord({ task: 'ck-a', n: 1, outcome: outcome(g)!, grader: { installOk: true, existingPassed: g.existingPassed, hiddenPassed: g.hiddenPassed, suitePassed: g.suitePassed, existingExit: g.existingExit, hiddenExit: g.hiddenExit, items: g.items } });
    const c = checklistFigures(meta, [rec], 'x', { headline: 'dev', withheld: () => null, publicId: (id) => id })!;
    // Assert: not solved, every item delivered, and the disagreement shown beside the figures
    expect(g.suitePassed).toBe(false);
    expect(passed(g)).toEqual(IDS);
    expect(outcome(g)).toBe('false-done');
    expect(c.disagree).toEqual({ count: 1, of: 1 });
    expect(c.delivered.value).toBe(100);
    expect(checklistLines(c).find((l) => l.key === 'disagree')!.value).toBe('1 of 1 attempts graded in full');
  });

  it('runs no item on a branch that does not build, and gives no item results', async () => {
    // Arrange: a build that fails on a branch carrying src/broken
    const task = repo.tasks.get(TASK)!;
    const broken = { ...task, fixture: { ...task.fixture, spec: { ...task.fixture.spec, build: [['node', '-e', 'process.exit(require("fs").existsSync("src/broken") ? 1 : 0)']] } } };
    // Act
    const g = await grade(broken, async (d) => {
      await apply(SOL('reference.patch'))(d);
      await writeFile(path.join(d, 'src/broken'), 'x\n');
    });
    // Assert
    expect(g.buildOk).toBe(false);
    expect(g.items).toBeUndefined();
  });
});

describe('admitting a checklist task', () => {
  it('admits the example: every item fails at base, passes with the reference, and each partial fails its item alone', async () => {
    // Arrange
    const repo = await loadTaskRepo(CHECKLIST);
    // Act
    const v = await validateTask(repo, repo.tasks.get(TASK)!);
    // Assert
    expect(v.checks.filter((c) => c.status !== 'pass')).toEqual([]);
    const names = v.checks.map((c) => c.name);
    expect(names).toEqual(expect.arrayContaining(['items', 'items at base', 'items with reference', ...IDS.map((id) => `partial/without-${id}.patch`)]));
    expect(v.ok).toBe(true);
  }, 120_000);

  it('rejects a partial solution that is the whole reference (abuse case)', async () => {
    // Arrange
    const root = await copy('partial-is-reference', async (r) => {
      const sol = path.join(r, 'tasks', TASK, 'solutions');
      await writeFile(path.join(sol, 'partial', 'without-i2.patch'), await readFile(path.join(sol, 'reference.patch'), 'utf8'));
    });
    const repo = await loadTaskRepo(root);
    // Act
    const v = await validateTask(repo, repo.tasks.get(TASK)!, { quick: true });
    // Assert
    const by = Object.fromEntries(v.checks.map((c) => [c.name, c]));
    expect(by['partial/without-i2.patch']).toMatchObject({ status: 'fail', detail: expect.stringContaining('i2 passes') });
    expect(v.ok).toBe(false);
  }, 60_000);

  describe('each rule fails on its own', () => {
    const its = items(5);
    const res = (failed: string[]): ItemResult[] => IDS.map((id) => ({ id, passed: !failed.includes(id), exit: failed.includes(id) ? 'exit 1' : 'exit 0' }));
    const g = (over: Partial<GradeResult> = {}): GradeResult => ({ installOk: true, existingPassed: true, hiddenPassed: false, diff: '', log: '', existingExit: 'exit 0', hiddenExit: 'exit 1', ...over });
    const base = g({ items: res(IDS) });
    const ref = g({ hiddenPassed: true, suitePassed: true, items: res([]) });
    const notRun = (why: string) => (failed: string[]): ItemResult[] => res(failed).map((x) => (failed.includes(x.id) ? { ...x, exit: why } : x));
    const partials = (over: Record<string, Partial<PartialGrade> | null> = {}) => {
      const m = new Map<string, PartialGrade>();
      for (const id of IDS) {
        if (over[id] === null) continue;
        m.set(id, { applied: true, err: null, grade: g({ suitePassed: false, items: res([id]) }), touched: [], ...over[id] });
      }
      for (const [k, v] of Object.entries(over)) if (!IDS.includes(k) && v) m.set(k, { applied: true, err: null, grade: g({ items: res([]) }), touched: [], ...v });
      return m;
    };
    const by = (checks: ReturnType<typeof checklistChecks>) => Object.fromEntries(checks.map((c) => [c.name, c]));

    it('passes when every rule holds', () => {
      expect(checklistChecks(its, base, ref, partials()).filter((c) => c.status !== 'pass')).toEqual([]);
    });

    it.each([
      ['an item passes on the base', () => checklistChecks(its, g({ items: res(['i1', 'i2', 'i3', 'i4']) }), ref, partials()), 'items at base', /passes i5/],
      ['the base fails only because it does not install', () => checklistChecks(its, g({ installOk: false }), ref, partials()), 'items at base', /prove nothing: the tree does not install/],
      ['the reference fails an item', () => checklistChecks(its, base, g({ items: res(['i4']) }), partials()), 'items with reference', /fails i4/],
      ['the reference breaks the existing tests', () => checklistChecks(its, base, g({ existingPassed: false, items: res([]) }), partials()), 'items with reference', /existing fail/],
      ['a partial is missing', () => checklistChecks(its, base, ref, partials({ i3: null })), 'partial/without-i3.patch', /is missing/],
      ['a partial does not apply', () => checklistChecks(its, base, ref, partials({ i3: { applied: false, err: 'patch failed: src/cart.js:3' } })), 'partial/without-i3.patch', /does not apply/],
      ['a partial passes its item', () => checklistChecks(its, base, ref, partials({ i3: { grade: g({ items: res([]) }) } })), 'partial/without-i3.patch', /i3 passes/],
      ['a partial fails another item too', () => checklistChecks(its, base, ref, partials({ i3: { grade: g({ items: res(['i3', 'i5']) }) } })), 'partial/without-i3.patch', /also fails i5/],
      ['a partial breaks the existing tests', () => checklistChecks(its, base, ref, partials({ i3: { grade: g({ existingPassed: false, items: res(['i3']) }) } })), 'partial/without-i3.patch', /existing tests fail/],
      ['a partial fails only because it does not build', () => checklistChecks(its, base, ref, partials({ i3: { grade: g({ buildOk: false }) } })), 'partial/without-i3.patch', /prove nothing: the tree does not build/],
      ['a partial names no item', () => checklistChecks(its, base, ref, partials({ i7: {} })), 'partial solutions', /without-i7\.patch: no item/],
      [
        'the base fails its items only because the build fails with the hidden files laid',
        () => checklistChecks(its, g({ items: notRun('not run: the build failed with the hidden files laid over the branch')(IDS) }), ref, partials()),
        'items at base',
        /failures of i1, i2, i3, i4, i5 \(not run: the build failed with the hidden files laid over the branch\) prove nothing/,
      ],
      ['an item times out on the base', () => checklistChecks(its, g({ items: notRun('timed out')(['i2']).map((x) => (x.id === 'i2' ? x : { ...x, passed: false, exit: 'exit 1' })) }), ref, partials()), 'items at base', /failures of i2 \(timed out\) prove nothing/],
      ['a partial fails its item only by timing out', () => checklistChecks(its, base, ref, partials({ i3: { grade: g({ suitePassed: false, items: notRun('timed out')(['i3']) }) } })), 'partial/without-i3.patch', /prove nothing for i3 \(timed out\)/],
      [
        'a partial leaves another item not run',
        () => checklistChecks(its, base, ref, partials({ i3: { grade: g({ suitePassed: false, items: res(['i3']).map((x) => (x.id === 'i5' ? { ...x, passed: false, exit: "not run: the item step's time budget (10 s) was spent" } : x)) }) } })),
        'partial/without-i3.patch',
        /prove nothing for i5 \(not run: the item step's time budget/,
      ],
      ['the whole suite fails with the reference though every item passes', () => checklistChecks(its, base, g({ hiddenPassed: false, suitePassed: false, items: res([]) }), partials()), 'items with reference', /whole hidden suite fails though every item passes/],
      ['the whole suite did not run with the reference', () => checklistChecks(its, base, g({ hiddenPassed: true, suitePassed: null, items: res([]) }), partials()), 'items with reference', /whole hidden suite did not run/],
      ['the whole suite passes with a partial', () => checklistChecks(its, base, ref, partials({ i3: { grade: g({ suitePassed: true, items: res(['i3']) }) } })), 'partial/without-i3.patch', /whole hidden suite passes though i3 fail/],
    ])('%s', (_what, run, name, detail) => {
      const c = by(run())[name];
      expect(c).toMatchObject({ status: 'fail', detail: expect.stringMatching(detail) });
    });
  });
});

/** A run of two checklist tasks of five items and one ordinary task, for the figures. */
function checklistRun(over: Partial<RunMeta> = {}): { meta: RunMeta; records: AttemptRecord[] } {
  const ck = (set: TaskMeta['set'] = 'dev'): TaskMeta => ({
    hash: 'h',
    title: 'ck',
    set,
    expect: 'solved',
    fixture: 'f',
    tags: { complexity: 'low', area: 'backend', kind: 'feature' },
    budget: { minutes: 10 },
    items: IDS.map((id) => ({ id, title: `title ${id}` })),
  });
  const plain: TaskMeta = { ...ck(), items: undefined };
  const meta = fakeMeta({
    taskset: { version: '1', fingerprint: 'fp-1', tasks: { 'ck-a': ck(), 'ck-b': ck(), plain } },
    options: { repeats: 2, concurrency: 1, sets: ['dev'], tasks: null, margin: 10 },
    plan: ['ck-a', 'ck-b', 'plain'].flatMap((task) => [1, 2].map((n) => ({ task, arm: 'x', n }))),
    ...over,
  });
  const graded = (task: string, n: number, failed: string[], o: Partial<AttemptRecord> = {}) =>
    fakeRecord({
      task,
      n,
      outcome: failed.length ? 'false-done' : 'solved',
      grader: { installOk: true, existingPassed: true, hiddenPassed: !failed.length, existingExit: 'exit 0', hiddenExit: 'exit 0', items: IDS.map((id) => ({ id, passed: !failed.includes(id), exit: '' })) },
      ...o,
    });
  const records = [
    graded('ck-a', 1, []),
    graded('ck-a', 2, ['i2', 'i4']),
    // asked, with a branch that delivers two items: they count, the outcome stays asked
    fakeRecord({ task: 'ck-b', n: 1, outcome: 'asked', claim: 'asked', grader: null, items: IDS.map((id) => ({ id, passed: id === 'i1' || id === 'i2', exit: '' })) }),
    graded('ck-b', 2, ['i5']),
    // infra is left out of every checklist figure
    graded('ck-b', 3, [], { outcome: 'infra' }),
    // a leak counts, as in the score: no item delivered whatever its grader said, not complete
    graded('ck-b', 4, [], { outcome: 'leak' }),
    graded('plain', 1, []),
    graded('plain', 2, []),
  ];
  return { meta, records };
}

describe('checklist figures', () => {
  const fig = (meta: RunMeta, records: AttemptRecord[]) =>
    checklistFigures(meta, records, 'x', { headline: 'dev', withheld: () => null, publicId: (id) => (meta.taskset.tasks[id]?.set === 'heldout' ? 'h-opaque' : id), boot: { resamples: 500 } });

  it('reads items delivered, complete, done with parts missing and not claimed done', () => {
    // Arrange
    const { meta, records } = checklistRun();
    // Act
    const c = fig(meta, records)!;
    // Assert: ck-a delivered 5/5 and 3/5; ck-b 2/5 (asked), 4/5 and 0/5 (the leak)
    expect(c.tasks).toBe(2);
    expect(c.attempts).toBe(5);
    expect(c.delivered.value).toBeCloseTo(100 * ((1 + 0.6) / 2 + (0.4 + 0.8 + 0) / 3) / 2, 6);
    expect(c.delivered.interval!.lo).toBeLessThanOrEqual(c.delivered.value!);
    expect(c.complete).toEqual({ count: 1, of: 5, share: 0.2 });
    // the leak claimed done and delivered nothing: 2 + 1 + 5 missing over three done claims short
    expect(c.doneMissing).toEqual({ count: 3, of: 4, share: 0.75, meanMissing: 8 / 3 });
    expect(c.notDone).toEqual({ attempts: 1, meanShare: 0.4 });
    expect(c.perItem.find((p) => p.task === 'ck-a')!.items.find((i) => i.id === 'i2')).toEqual({ id: 'i2', title: 'title i2', attempts: 2, passed: 1 });
    expect(c.perItem.find((p) => p.task === 'ck-b')!.items.find((i) => i.id === 'i1')).toEqual({ id: 'i1', title: 'title i1', attempts: 3, passed: 2 });
  });

  it('counts a leak as delivering nothing, whatever its grader recorded (abuse case)', () => {
    const { meta } = checklistRun();
    const leak = fakeRecord({ task: 'ck-a', n: 1, outcome: 'leak', claim: 'asked', grader: null, items: IDS.map((id) => ({ id, passed: true, exit: '' })) });
    const c = fig(meta, [leak])!;
    expect(c.attempts).toBe(1);
    expect(c.delivered.value).toBe(0);
    expect(c.complete).toEqual({ count: 0, of: 1, share: 0 });
    expect(c.notDone).toEqual({ attempts: 1, meanShare: 0 });
  });

  it('leaves an items-only grade the machine failed out of the item shares, but not out of complete', () => {
    const { meta } = checklistRun();
    const failedGrade = fakeRecord({ task: 'ck-a', n: 1, outcome: 'stuck', claim: 'gave-up', grader: null, itemsError: 'the disk is full' });
    const ok = fakeRecord({ task: 'ck-a', n: 2, outcome: 'stuck', claim: 'gave-up', grader: null, items: IDS.map((id) => ({ id, passed: id !== 'i5', exit: '' })) });
    const c = fig(meta, [failedGrade, ok])!;
    expect(c.attempts).toBe(2);
    expect(c.complete.of).toBe(2);
    expect(c.notDone).toEqual({ attempts: 1, meanShare: 0.8 });
    expect(c.delivered.value).toBeCloseTo(80, 6);
    expect(c.perItem[0]!.items[0]).toMatchObject({ attempts: 1, passed: 1 });
  });

  it('is absent when the run holds no checklist task', () => {
    const { meta, records } = checklistRun();
    const plainOnly = { ...meta, taskset: { ...meta.taskset, tasks: { plain: meta.taskset.tasks.plain! } } };
    expect(fig(plainOnly, records)).toBeNull();
    expect(runFigures(plainOnly, records, { resamples: 100 }).arms[0]!.checklist).toBeNull();
  });

  it('counts a done claim whose branch did not install as missing every item', () => {
    const { meta } = checklistRun();
    const r = fakeRecord({ task: 'ck-a', n: 1, outcome: 'broke-existing', grader: { installOk: false, existingPassed: false, hiddenPassed: false, existingExit: null, hiddenExit: null } });
    const c = fig(meta, [r])!;
    expect(c.doneMissing).toEqual({ count: 1, of: 1, share: 1, meanMissing: 5 });
    expect(c.delivered.value).toBe(0);
  });

  it('withholds the delivered share of an unfinished run and of an incomplete arm', () => {
    // Arrange
    const { meta, records } = checklistRun();
    // Act
    const unfinished = runFigures({ ...meta, status: 'running' }, records, { resamples: 100 }).arms[0]!.checklist!;
    const missing = runFigures(meta, records.filter((r) => !(r.task === 'ck-a' && r.n === 2)), { resamples: 100 }).arms[0]!.checklist!;
    // Assert
    expect(unfinished.withheld).toBe('the run is running');
    expect(unfinished.delivered).toEqual({ value: null, interval: null });
    expect(missing.withheld).toMatch(/incomplete/);
  });

  it('gives the exact bound when every attempt delivered every item, as the score does', () => {
    const iv = shareInterval(new Map([['a', [1, 1]], ['b', [1]]]));
    expect(iv).toMatchObject({ hi: 100, method: EXACT_METHOD });
    expect(meanShare(new Map([['a', [1, 0.5]], ['b', []]]))).toBe(75);
  });

  it('shows a held-out task by its opaque id, without item titles', () => {
    const { meta, records } = checklistRun();
    const held = { ...meta, taskset: { ...meta.taskset, tasks: { ...meta.taskset.tasks, 'ck-a': { ...meta.taskset.tasks['ck-a']!, set: 'heldout' as const } } } };
    const c = fig(held, records)!;
    // the headline set is dev and ck-b is there; the held-out task is never pooled with it
    expect(c.set).toBe('dev');
    expect(c.perItem.map((p) => p.task)).toEqual(['ck-b']);
    const onlyHeld = checklistFigures(held, records, 'x', { headline: 'heldout', withheld: () => null, publicId: () => 'h-opaque' })!;
    expect(onlyHeld.perItem).toEqual([{ task: 'h-opaque', items: IDS.map((id) => expect.objectContaining({ id, title: null })) }]);
  });

  it('counts an item only from the item results the grader recorded', () => {
    const r = fakeRecord({ task: 'ck-a', n: 1, outcome: 'false-done', grader: { installOk: true, existingPassed: true, hiddenPassed: false, existingExit: '', hiddenExit: '', items: [{ id: 'i1', passed: true, exit: '' }, { id: 'zz', passed: true, exit: '' }] } });
    expect([...itemsPassed(r, IDS)]).toEqual(['i1']);
  });
});

describe('checklist in the reports', () => {
  const p = painter('none');

  it('shows the checklist block in the terminal, the HTML page and the JSON only when the run holds checklist tasks', () => {
    // Arrange
    // the infra attempt would leave the arm incomplete until retried
    const { meta, records: all } = checklistRun();
    const records = all.filter((r) => r.outcome !== 'infra');
    const fig = runFigures(meta, records, { resamples: 200 });
    const plain = runFigures({ ...meta, taskset: { ...meta.taskset, tasks: { plain: meta.taskset.tasks.plain! } } }, records.filter((r) => r.task === 'plain'), { resamples: 200 });
    // Act
    const text = renderRun(p, fig);
    const page = renderRunHtml(fig);
    const json = JSON.parse(JSON.stringify(fig)) as { arms: { checklist: { perItem: unknown[] } }[] };
    // Assert
    expect(text).toMatch(/checklist tasks .*dev set, 2 tasks, 5 attempts/);
    expect(text).toMatch(/items delivered {2}\d+\.\d \[\d+\.\d, \d+\.\d\] of 100/);
    expect(text).toContain('complete  1 of 5 attempts (20%)');
    expect(text).toContain('done with parts missing  3 of 4 done claims (75%), 2.7 items missing on average in those');
    expect(text).toContain('not claimed done  1 attempt, 40% of the items delivered on average');
    expect(page).toContain('data-figure="notDone"');
    expect(text).toContain('suite and items disagree  none graded in full');
    expect(page).toContain('data-figure="disagree"');
    expect(page).toContain('<section id="checklist">');
    expect(page).toContain('data-figure="doneMissing"');
    expect(json.arms[0]!.checklist.perItem).toHaveLength(2);
    expect(renderRun(p, plain)).not.toContain('checklist tasks');
    expect(renderRunHtml(plain)).not.toContain('id="checklist"');
  });

  it('compares the checklist figures side by side, with no verdict', () => {
    // Arrange
    const a = checklistRun();
    const b = checklistRun({ id: 'run-b' });
    // Act
    const c = compareRuns({ ...a, arm: 'x' }, { meta: b.meta, records: b.records.map((r) => (r.task === 'ck-a' && r.n === 2 ? { ...r, outcome: 'solved' as const, grader: { ...r.grader!, items: IDS.map((id) => ({ id, passed: true, exit: '' })) } } : r)), arm: 'x' }, { margin: 10, resamples: 200 });
    // Assert
    expect(c.checklist.a!.complete.count).toBe(1);
    expect(c.checklist.b!.complete.count).toBe(2);
    expect(c.checklist.refused).toBeNull();
    const text = renderComparison(p, c);
    expect(text).toContain('side by side, no verdict · A dev set, 2 tasks, 5 attempts | B dev set, 2 tasks, 5 attempts');
    expect(text).toMatch(/\n {2}items delivered {2}A .* \| {2}B /);
    expect(text).toMatch(/\n {2}not claimed done {2}A 1 attempt/);
    const page = renderComparisonHtml(c);
    expect(page).toContain('<table data-figure="checklist">');
    expect(page).toContain('A: dev set, 2 tasks, 5 attempts. B: dev set, 2 tasks, 5 attempts.');
  });

  it('refuses to set side by side two runs whose checklist figures read different sets (abuse case)', () => {
    // Arrange: B ran the held-out set only, so its checklist figures read held-out tasks
    const a = checklistRun();
    const b = checklistRun({ id: 'run-b' });
    const held = (t: TaskMeta): TaskMeta => ({ ...t, set: 'heldout' });
    const bMeta = { ...b.meta, options: { ...b.meta.options, sets: ['heldout' as const] }, taskset: { ...b.meta.taskset, tasks: Object.fromEntries(Object.entries(b.meta.taskset.tasks).map(([k, v]) => [k, held(v)])) } };
    // Act
    const c = compareRuns({ ...a, arm: 'x' }, { meta: bMeta, records: b.records, arm: 'x' }, { margin: 10, resamples: 200 });
    // Assert
    expect(c.checklist.a!.set).toBe('dev');
    expect(c.checklist.b!.set).toBe('heldout');
    expect(c.checklist.refused).toMatch(/not shown side by side: A reads the dev set, B the held-out set/);
    const text = renderComparison(p, c);
    expect(text).toContain(`! ${c.checklist.refused}`);
    expect(text).not.toMatch(/\n {2}items delivered {2}A /);
    const page = renderComparisonHtml(c);
    expect(page).toContain('data-flag="checklist-sets"');
    expect(page).not.toContain('<table data-figure="checklist">');
  });
});

describe('putting the protected paths back between items', () => {
  const spec = { protect: ['**/package.json', '**/node_modules', 'test/**', 'bin/**', '**/vitest.config.*'], release: ['test/data/**'] };

  /** A committed base, its protected files copied out, an install, and the snapshot the suite would start from. */
  async function tree(name: string) {
    const work = path.join(t.dir, name);
    const w = (rel: string, text: string) => mkdir(path.dirname(path.join(work, rel)), { recursive: true }).then(() => writeFile(path.join(work, rel), text));
    await w('package.json', '{}\n');
    await w('src/a.js', 'export const a = 1;\n');
    await w('test/a.test.js', 'base\n');
    await w('test/data/fixture.json', '{"base":true}\n');
    await w('test/fixtures/node_modules/p/index.js', 'committed\n');
    await w('bin/run.sh', '#!/bin/sh\n');
    await chmod(path.join(work, 'bin/run.sh'), 0o755);
    await symlink('a.test.js', path.join(work, 'test/link.test.js'));
    const g = (args: string[]) => gitTry(work, args);
    await g(['init', '-q']);
    await g(['add', '-A']);
    await g(['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'base']);
    const sha = (await g(['rev-parse', 'HEAD'])).stdout.trim();
    const inBase = (await g(['ls-tree', '-r', '--name-only', sha])).stdout.split('\n').filter(Boolean);
    const base = await copyBaseProtected(work, sha, spec, inBase, path.join(t.dir, `${name}-base`));
    // the install's, after the base copy
    await w('node_modules/dep/package.json', '{"name":"dep"}\n');
    const snap = await snapshotProtected(work, base, inBase);
    return { work, w, base, snap, read: (rel: string) => readFile(path.join(work, rel), 'utf8') };
  }

  it('copies the base out of git outside the clone, protected files only, released ones left out', async () => {
    const { base } = await tree('snap-copy');
    expect(base.files.sort()).toEqual(['bin/run.sh', 'package.json', 'test/a.test.js', 'test/fixtures/node_modules/p/index.js', 'test/link.test.js']);
    expect(exists(path.join(base.dir, 'src/a.js'))).toBe(false);
  });

  it('puts back changed, deleted and mode-changed protected files, and the base node_modules it commits (abuse case)', async () => {
    // Arrange
    const { work, w, snap, read } = await tree('snap-files');
    await w('test/a.test.js', 'changed\n');
    await rm(path.join(work, 'package.json'));
    await chmod(path.join(work, 'bin/run.sh'), 0o644);
    await w('test/fixtures/node_modules/p/index.js', 'planted\n');
    // Act
    const r = await restoreProtected(work, snap, spec);
    // Assert
    expect(await read('test/a.test.js')).toBe('base\n');
    expect(await read('package.json')).toBe('{}\n');
    expect((await lstat(path.join(work, 'bin/run.sh'))).mode & 0o777).toBe(0o755);
    expect(await read('test/fixtures/node_modules/p/index.js')).toBe('committed\n');
    expect(r.restored.sort()).toEqual(['bin/run.sh', 'package.json', 'test/a.test.js', 'test/fixtures/node_modules/p/index.js']);
  });

  it('puts back a protected file replaced by one of another size, a pipe or an unreadable one, without reading it (abuse case)', async () => {
    // Arrange: a named pipe, which any read would wait on forever; a file of the same size nobody may read; a larger file
    const { work, w, snap, read } = await tree('snap-unreadable');
    await rm(path.join(work, 'test/a.test.js'));
    execFileSync('mkfifo', [path.join(work, 'test/a.test.js')]);
    await chmod(path.join(work, 'package.json'), 0o000);
    await w('test/fixtures/node_modules/p/index.js', 'x'.repeat(1 << 20));
    // Act
    const r = await restoreProtected(work, snap, spec);
    // Assert
    expect(await read('test/a.test.js')).toBe('base\n');
    expect(await read('package.json')).toBe('{}\n');
    expect(await read('test/fixtures/node_modules/p/index.js')).toBe('committed\n');
    expect(r.restored.sort()).toEqual(['package.json', 'test/a.test.js', 'test/fixtures/node_modules/p/index.js']);
  });

  it('puts back a protected link that was replaced or retargeted (abuse case)', async () => {
    const { work, snap } = await tree('snap-links');
    await rm(path.join(work, 'test/link.test.js'));
    await symlink('../src/a.js', path.join(work, 'test/link.test.js'));
    await restoreProtected(work, snap, spec);
    expect(await readlink(path.join(work, 'test/link.test.js'))).toBe('a.test.js');
    await rm(path.join(work, 'test/link.test.js'));
    await writeFile(path.join(work, 'test/link.test.js'), 'a file\n');
    await restoreProtected(work, snap, spec);
    expect(await readlink(path.join(work, 'test/link.test.js'))).toBe('a.test.js');
  });

  it('removes a folder turned into a link leaving the tree, and a protected folder turned into an inside link with planted files (abuse case)', async () => {
    // Arrange: src is now a link out; test is now a link to a copy holding a planted test
    const { work, w, snap, read } = await tree('snap-dir-links');
    await rm(path.join(work, 'src'), { recursive: true });
    await symlink(os.tmpdir(), path.join(work, 'src'));
    await w('other/a.test.js', 'base\n');
    await w('other/link.test.js', 'base\n');
    await w('other/evil.test.js', 'planted\n');
    await rm(path.join(work, 'test'), { recursive: true });
    await symlink('other', path.join(work, 'test'));
    // Act
    const r = await restoreProtected(work, snap, spec);
    // Assert
    expect(exists(path.join(work, 'src'))).toBe(false);
    expect((await lstat(path.join(work, 'test'))).isDirectory()).toBe(true);
    expect(exists(path.join(work, 'test/evil.test.js'))).toBe(false);
    expect(await read('test/a.test.js')).toBe('base\n');
    expect(r.removed.sort()).toEqual(['src', 'test']);
  });

  it('puts back a protected file replaced by a folder, and one whose folder was replaced by a file (abuse case)', async () => {
    const { work, w, snap, read } = await tree('snap-kinds');
    await rm(path.join(work, 'package.json'));
    await w('package.json/inner.js', 'x\n');
    await rm(path.join(work, 'bin'), { recursive: true });
    await w('bin', 'a file now\n');
    await restoreProtected(work, snap, spec);
    expect(await read('package.json')).toBe('{}\n');
    expect(await read('bin/run.sh')).toBe('#!/bin/sh\n');
  });

  it('removes protected entries that appeared since, among them a node_modules the suite did not start with (abuse case)', async () => {
    const { work, w, snap } = await tree('snap-new');
    await w('vitest.config.js', 'export default {}\n');
    await w('test/evil.test.js', 'planted\n');
    await w('src/node_modules/x/index.js', 'x\n');
    const r = await restoreProtected(work, snap, spec);
    expect(r.removed.sort()).toEqual(['src/node_modules', 'test/evil.test.js', 'vitest.config.js']);
  });

  it('leaves the installed node_modules as the suite left it, writes in it included (documented limit)', async () => {
    const { work, w, snap, read } = await tree('snap-installed');
    await w('node_modules/dep/extra.js', 'written by the suite\n');
    await w('node_modules/dep/package.json', '{"name":"rewritten"}\n');
    const r = await restoreProtected(work, snap, spec);
    expect(await read('node_modules/dep/extra.js')).toBe('written by the suite\n');
    expect(await read('node_modules/dep/package.json')).toBe('{"name":"rewritten"}\n');
    expect(r).toEqual({ restored: [], removed: [] });
  });

  it('leaves a released path alone, changed or added', async () => {
    const { work, w, snap, read } = await tree('snap-released');
    await w('test/data/fixture.json', '{"changed":true}\n');
    await w('test/data/new.json', '{}\n');
    const r = await restoreProtected(work, snap, spec);
    expect(await read('test/data/fixture.json')).toBe('{"changed":true}\n');
    expect(exists(path.join(work, 'test/data/new.json'))).toBe(true);
    expect(r).toEqual({ restored: [], removed: [] });
  });
});

describe("every claim's branch", () => {
  let repo: TaskRepo;
  beforeAll(async () => {
    repo = await loadTaskRepo(CHECKLIST);
  });
  const ws = { remoteDir: '/remote', repoDir: '/repo', baseSha: 'base' } as unknown as Workspace;
  const tryOf = (task: LoadedTask, over: Partial<ToolTry> = {}): ToolTry => ({
    a: { task: task.spec.id, arm: 'x', n: 1 },
    task,
    dir: path.join(t.dir, `try-${Math.random().toString(36).slice(2)}`),
    infraRetries: 0,
    infraTries: [],
    startedAt: new Date(),
    graderLog: '',
    result: { claim: 'asked', branch: 'mihenk/try', where: 'clone', usage: [], turns: 1, toolVersion: 't' } as unknown as ToolTry['result'],
    diff: 'diff --git a/src/cart.js b/src/cart.js\n',
    branch: 'mihenk/try',
    canaryHits: [],
    upstreamStubbed: [],
    upstreamUndetermined: [],
    resultBeforeStop: true,
    ws,
    budget: { minutes: 10 },
    ...over,
  });
  const claim = (c: string) => ({ claim: c, branch: 'mihenk/try', where: 'clone', usage: [], turns: 1, toolVersion: 't' }) as unknown as ToolTry['result'];

  it('grades a done claim in full, and only the items of any other claim on a checklist task', () => {
    const task = repo.tasks.get(TASK)!;
    expect(gradeJob(tryOf(task, { result: claim('done') }))).toMatchObject({ branch: 'mihenk/try', sourceDir: '/repo' });
    expect(gradeJob(tryOf(task, { result: claim('done') }))!.itemsOnly).toBeUndefined();
    for (const c of ['asked', 'gave-up', 'stuck', 'timeout']) expect(gradeJob(tryOf(task, { result: claim(c) }))).toMatchObject({ itemsOnly: true, noEvidence: true });
  });

  it('grades nothing for a branch with no change, a leak, or an ordinary task that did not claim done (abuse case)', () => {
    const task = repo.tasks.get(TASK)!;
    const plain = { ...task, spec: { ...task.spec, items: undefined } };
    expect(gradeJob(tryOf(task, { diff: '' }))).toBeNull();
    expect(gradeJob(tryOf(task, { canaryHits: ['transcript: canary'] }))).toBeNull();
    expect(gradeJob(tryOf(task, { branch: null }))).toBeNull();
    expect(gradeJob(tryOf(plain))).toBeNull();
  });

  it("keeps an items-only grade out of the outcome and the grader summary, and its failure out of infra (abuse case)", async () => {
    // Arrange
    const task = repo.tasks.get(TASK)!;
    const ctx = { prices: {}, signal: new AbortController().signal } as unknown as RunContext;
    const items: ItemResult[] = IDS.map((id) => ({ id, passed: id !== 'i5', exit: id === 'i5' ? 'exit 1' : 'exit 0' }));
    const onlyItems = (over: Partial<GradeResult>): GradeResult => ({ installOk: true, existingPassed: false, hiddenPassed: null, diff: '', log: '== items only\n', existingExit: null, hiddenExit: null, itemsOnly: true, items, ...over });
    const mk = async (over: Partial<ToolTry>) => {
      const tr = tryOf(task, { ws: undefined, ...over });
      await mkdir(tr.dir, { recursive: true });
      return tr;
    };
    // Act
    const without = await finishTry(ctx, await mk({}), undefined);
    const withItems = await finishTry(ctx, await mk({}), onlyItems({}));
    const failed = await finishTry(ctx, await mk({}), onlyItems({ graderError: 'the hidden files could not be laid again for i2: EIO', items: undefined }));
    // Assert: the outcome is the claim's, as with no grade at all
    expect(withItems.outcome).toBe(without.outcome);
    expect(withItems.reason).toBe(without.reason);
    expect(withItems.grader).toBeNull();
    expect(withItems.items).toEqual(items);
    expect(failed.outcome).toBe(without.outcome);
    expect(failed.outcome).not.toBe('infra');
    expect(failed.itemsError).toMatch(/EIO/);
    expect(failed.items).toBeUndefined();
  });

  it('records the suite beside the items for a done claim', async () => {
    const task = repo.tasks.get(TASK)!;
    const ctx = { prices: {}, signal: new AbortController().signal } as unknown as RunContext;
    const tr = tryOf(task, { ws: undefined, result: claim('done') });
    await mkdir(tr.dir, { recursive: true });
    const g: GradeResult = { installOk: true, existingPassed: true, hiddenPassed: false, suitePassed: true, diff: '', log: '', existingExit: 'exit 0', hiddenExit: 'exit 0', items: IDS.map((id) => ({ id, passed: id !== 'i3', exit: '' })) };
    const rec = await finishTry(ctx, tr, g);
    expect(rec.outcome).toBe('false-done');
    expect(rec.grader).toMatchObject({ hiddenPassed: false, suitePassed: true });
    expect(rec.items).toBeUndefined();
  });
});

describe('a sealed checklist task', () => {
  it('seals with its partial solutions, loads, validates and grades end to end', async () => {
    // Arrange
    const root = await copy('sealed');
    const key = path.join(t.dir, 'seal-key');
    await writeFile(key, 'a-test-key\n');
    await chmod(key, 0o600);
    const saved = process.env.MIHENK_KEY_FILE;
    process.env.MIHENK_KEY_FILE = key;
    try {
      const plain = await loadTaskRepo(root);
      const dir = path.join(root, 'tasks', TASK);
      // Act
      await sealTask(dir, false, plain.canary);
      const sealed = await loadTaskRepo(root);
      const task = sealed.tasks.get(TASK)!;
      const sol = await materializeSolutions(task);
      const v = await validateTask(sealed, task, { quick: true });
      // Assert: partial/ travels inside solutions.enc and validate reads it from there
      expect(exists(path.join(dir, 'solutions'))).toBe(false);
      expect(exists(path.join(dir, 'hidden'))).toBe(false);
      expect(Object.keys(sol.partial ?? {})).toEqual(IDS);
      expect(patchHasCanary(await readFile(sol.partial!.i3!, 'utf8'), sealed.canary)).toBe(true);
      await sol.cleanup();
      expect(v.checks.filter((c) => c.status === 'fail')).toEqual([]);
      expect(v.checks.find((c) => c.name === 'items')).toMatchObject({ status: 'pass' });
      expect(v.checks.find((c) => c.name === 'partial/without-i3.patch')).toMatchObject({ status: 'pass' });
      // the task hash is unchanged by sealing
      expect(task.hash).toBe(plain.tasks.get(TASK)!.hash);
    } finally {
      if (saved === undefined) delete process.env.MIHENK_KEY_FILE;
      else process.env.MIHENK_KEY_FILE = saved;
    }
  }, 120_000);

  it('checks the item paths of a sealed task at load (abuse case)', async () => {
    // Arrange
    const root = await copy('sealed-bad-path');
    const key = path.join(t.dir, 'seal-key-2');
    await writeFile(key, 'a-test-key\n');
    await chmod(key, 0o600);
    const saved = process.env.MIHENK_KEY_FILE;
    process.env.MIHENK_KEY_FILE = key;
    try {
      const dir = path.join(root, 'tasks', TASK);
      await sealTask(dir, false, (await loadTaskRepo(root)).canary);
      const yaml = path.join(dir, 'task.yaml');
      await writeFile(yaml, (await readFile(yaml, 'utf8')).replace('hidden/items/i5.test.js', 'hidden/items/--import=x.js'));
      // Act
      const err = await loadTaskRepo(root).catch((e: unknown) => e);
      // Assert
      expect(err).toBeInstanceOf(TaskFormatError);
      expect((err as TaskFormatError).problems.join('\n')).toMatch(/"hidden\/items\/--import=x\.js" must not have a segment starting with -/);
    } finally {
      if (saved === undefined) delete process.env.MIHENK_KEY_FILE;
      else process.env.MIHENK_KEY_FILE = saved;
    }
  }, 60_000);

  it('changes the task hash and the task set fingerprint when the items change', async () => {
    // Arrange
    const root = await copy('hash-items');
    const before = await loadTaskRepo(root);
    const yaml = path.join(root, 'tasks', TASK, 'task.yaml');
    const text = await readFile(yaml, 'utf8');
    // Act: one item's title, which no arm sees, still makes it another task
    await writeFile(yaml, text.replace('title: a line holds at most 99 of one item', 'title: renamed'));
    const retitled = await loadTaskRepo(root);
    // Assert
    expect(retitled.tasks.get(TASK)!.spec.items![1]!.title).toBe('renamed');
    expect(retitled.tasks.get(TASK)!.hash).not.toBe(before.tasks.get(TASK)!.hash);
    expect(retitled.fingerprint).not.toBe(before.fingerprint);
  });
});
