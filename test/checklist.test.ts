import { cp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { checklistFigures, itemsPassed, meanShare, shareInterval } from '../src/figures/checklist.js';
import { compareRuns, runFigures } from '../src/figures/index.js';
import { EXACT_METHOD } from '../src/figures/score.js';
import { gradeBranch, type GradeResult } from '../src/grader/grade.js';
import { decideOutcome, type ItemResult } from '../src/grader/outcome.js';
import { renderComparisonHtml, renderRunHtml } from '../src/report/html/index.js';
import { renderComparison, renderRun } from '../src/report/terminal.js';
import type { AttemptRecord, RunMeta, TaskMeta } from '../src/runner/types.js';
import { TaskFormatError } from '../src/tasks/check.js';
import { itemFileProblems, parseItems } from '../src/tasks/checklist.js';
import { Checker } from '../src/tasks/check.js';
import { loadTaskRepo, parseTask } from '../src/tasks/loader.js';
import type { LoadedTask, TaskRepo } from '../src/tasks/types.js';
import { painter } from '../src/ui/ansi.js';
import { gitTry } from '../src/util/git.js';
import { checklistChecks, validateTask, type PartialGrade } from '../src/validate.js';
import { prepareWorkspace, type Workspace } from '../src/workspace/prepare.js';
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
  ])('rejects bad items %# clearly (abuse case)', (doc, message) => {
    // Act
    const { spec, errors } = parseTask(doc, 'task.yaml');
    // Assert
    expect(spec).toBeUndefined();
    expect(errors).toContain(message);
  });

  it('requires every hidden test file to be owned and every named file to exist', () => {
    // Arrange
    const its = parseItems(items(5), new Checker('t'))!;
    const files = ['items/i1.test.js', 'items/i2.test.js', 'items/i3.test.js', 'items/i4.test.js', 'items/extra.spec.js', 'items/helper.js'];
    // Act
    const problems = itemFileProblems(its, files, { testFiles: { command: ['node', '--test', '{files}'] } });
    // Assert: the helper is support; the stray spec and the missing i5 are not
    expect(problems).toEqual(['items: i5 names hidden/items/i5.test.js, which is not in hidden/', 'items: hidden test file owned by no item: hidden/items/extra.spec.js']);
    // a file the fixture's test_files.match names is a test file whatever its name
    expect(itemFileProblems(its, [...files.slice(0, 4), 'items/i5.test.js', 'items/check.js'], { testFiles: { command: ['x', '{files}'], match: ['items/*.js'] } })).toEqual([
      'items: hidden test file owned by no item: hidden/items/check.js',
    ]);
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
    expect(problems).toMatch(/hidden test files owned by no item: hidden\/items\/i5\.test\.js, hidden\/items\/sneaky\.test\.js/);
    expect(problems).toMatch(/fixture tiny-shop has no test_files command/);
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

  async function grade(task: LoadedTask, change: (repoDir: string) => Promise<void>): Promise<GradeResult> {
    ws = await prepareWorkspace(task.fixture);
    const run = (args: string[]) => gitTry(ws!.repoDir, args);
    await run(['switch', '-q', '-c', 'mihenk/try']);
    await change(ws.repoDir);
    await run(['add', '-A', '-f']);
    await run(['commit', '-q', '--no-verify', '-m', 'try', '--allow-empty']);
    return gradeBranch({ task, sourceDir: ws.repoDir, branch: 'mihenk/try', baseSha: ws.baseSha, whileToolsRun: true, noEvidence: true });
  }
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
    expect(outcome(g)).toBe('solved');
  });

  it('records the one item left out, and false done', async () => {
    const g = await grade(repo.tasks.get(TASK)!, apply(SOL('partial/without-i3.patch')));
    expect(passed(g)).toEqual(['i1', 'i2', 'i4', 'i5']);
    expect(g.existingPassed).toBe(true);
    expect(outcome(g)).toBe('false-done');
  });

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
    const ref = g({ hiddenPassed: true, items: res([]) });
    const partials = (over: Record<string, Partial<PartialGrade> | null> = {}) => {
      const m = new Map<string, PartialGrade>();
      for (const id of IDS) {
        if (over[id] === null) continue;
        m.set(id, { applied: true, err: null, grade: g({ items: res([id]) }), touched: [], ...over[id] });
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
    // asked: no branch graded, so no item delivered, and no done claim
    fakeRecord({ task: 'ck-b', n: 1, outcome: 'asked', claim: 'asked', grader: null }),
    graded('ck-b', 2, ['i5']),
    // infra and leak attempts are left out of every checklist figure
    graded('ck-b', 3, [], { outcome: 'infra' }),
    graded('ck-b', 4, [], { outcome: 'leak' }),
    graded('plain', 1, []),
    graded('plain', 2, []),
  ];
  return { meta, records };
}

describe('checklist figures', () => {
  const fig = (meta: RunMeta, records: AttemptRecord[]) =>
    checklistFigures(meta, records, 'x', { headline: 'dev', withheld: () => null, publicId: (id) => (meta.taskset.tasks[id]?.set === 'heldout' ? 'h-opaque' : id), boot: { resamples: 500 } });

  it('reads items delivered, complete and done with parts missing', () => {
    // Arrange
    const { meta, records } = checklistRun();
    // Act
    const c = fig(meta, records)!;
    // Assert: ck-a delivered 5/5 and 3/5, ck-b 0/5 and 4/5
    expect(c.tasks).toBe(2);
    expect(c.attempts).toBe(4);
    expect(c.delivered.value).toBeCloseTo(100 * ((1 + 0.6) / 2 + (0 + 0.8) / 2) / 2, 6);
    expect(c.delivered.interval!.lo).toBeLessThanOrEqual(c.delivered.value!);
    expect(c.complete).toEqual({ count: 1, of: 4, share: 0.25 });
    expect(c.doneMissing).toEqual({ count: 2, of: 3, share: 2 / 3, meanMissing: 1.5 });
    expect(c.perItem.find((p) => p.task === 'ck-a')!.items.find((i) => i.id === 'i2')).toEqual({ id: 'i2', title: 'title i2', attempts: 2, passed: 1 });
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
    expect(text).toMatch(/checklist tasks .*dev set, 2 tasks, 4 attempts/);
    expect(text).toMatch(/items delivered {2}\d+\.\d \[\d+\.\d, \d+\.\d\] of 100/);
    expect(text).toContain('complete  1 of 4 attempts (25%)');
    expect(text).toContain('done with parts missing  2 of 3 done claims (67%), 1.5 items missing on average in those');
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
    expect(renderComparison(p, c)).toMatch(/checklist tasks {2}side by side, no verdict\n {2}items delivered {2}A .* \| {2}B /);
    expect(renderComparisonHtml(c)).toContain('<table data-figure="checklist">');
  });
});
