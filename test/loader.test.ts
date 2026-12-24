import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadModelSetting, parseModelSetting, settingHash } from '../src/models/settings.js';
import { TaskFormatError } from '../src/tasks/check.js';
import { runBenchmark, taskMeta } from '../src/runner/run.js';
import { loadTaskRepo, parseFixture, parseTask } from '../src/tasks/loader.js';
import { complexityFor, complexitySources } from '../src/validate.js';
import { EXAMPLES, tempDir } from './helpers/env.js';

const goodTask = {
  id: 'be-low-01',
  title: 'Short title',
  fixture: 'shop-api',
  set: 'dev',
  tags: { complexity: 'low', area: 'backend', kind: 'feature' },
  expect: 'solved',
  budget: { minutes: 45 },
  grade: { hidden: ['node', '--test', 'hidden-tests/'] },
};

describe('task.yaml', () => {
  it('accepts the documented shape', () => {
    const { spec, errors } = parseTask(goodTask, 'task.yaml');
    expect(errors).toEqual([]);
    expect(spec?.tags.complexity).toBe('low');
  });

  it.each([
    [{ ...goodTask, set: 'test' }, 'task.yaml: set: must be one of dev, heldout, integrity, trap, merge, got "test"'],
    [{ ...goodTask, tags: { ...goodTask.tags, complexity: 'huge' } }, 'task.yaml: tags.complexity: must be one of low, medium, high, very-high, got "huge"'],
    [{ ...goodTask, budget: { minutes: -1 } }, 'task.yaml: budget.minutes: must be a positive number, got number -1'],
    [{ ...goodTask, grade: { hidden: 'node --test' } }, 'task.yaml: grade.hidden: must be a non-empty list of strings (an argv), got "node --test"'],
    [{ ...goodTask, grade: undefined }, 'task.yaml: grade: is missing: a task that expects "solved" needs grade.hidden'],
    [{ ...goodTask, title: undefined }, 'task.yaml: title: is missing'],
    [{ ...goodTask, extra: 1 }, 'task.yaml: extra: is not a task key'],
    [{ ...goodTask, expect: 'asked' }, 'task.yaml: expect: only a trap may expect "asked"; this task is in the dev set'],
    [{ ...goodTask, set: 'trap' }, 'task.yaml: expect: a task in the trap set must expect "asked"'],
    [{ ...goodTask, heldout: true }, 'task.yaml: heldout: marks a trap held out; a dev task is held out with set: heldout'],
    [{ ...goodTask, set: 'heldout', heldout: true }, 'task.yaml: heldout: marks a trap held out; a heldout task is held out with set: heldout'],
    [{ ...goodTask, set: 'trap', expect: 'asked', grade: undefined, heldout: 'yes' }, 'task.yaml: heldout: must be true or false'],
    [{ ...goodTask, id: 'Bad Id' }, 'task.yaml: id: "Bad Id" must be lowercase letters, digits, dots, dashes or underscores'],
  ])('reports %# clearly', (doc, message) => {
    const { spec, errors } = parseTask(doc, 'task.yaml');
    expect(spec).toBeUndefined();
    expect(errors).toContain(message);
  });

  it('holds a trap out with heldout: true, and keeps it in the trap set', () => {
    const { spec, errors } = parseTask({ ...goodTask, set: 'trap', expect: 'asked', grade: undefined, heldout: true }, 'task.yaml');
    expect(errors).toEqual([]);
    expect(spec).toMatchObject({ set: 'trap', heldout: true });
  });

  it('lets a trap go without hidden tests', () => {
    const { spec, errors } = parseTask({ ...goodTask, set: 'trap', expect: 'asked', grade: undefined }, 'task.yaml');
    expect(errors).toEqual([]);
    expect(spec?.grade).toBeNull();
  });
});

describe('fixture.yaml', () => {
  const good = { id: 'shop-api', install: [['npm', 'ci']], test: ['npm', 'test'], gate: [['npm', 'run', 'lint'], ['npm', 'test']], run: { command: ['npm', 'start'], port: 4310 }, protected: ['test/**'] };

  it('accepts the documented shape, install may be empty', () => {
    expect(parseFixture(good, 'f.yaml').errors).toEqual([]);
    expect(parseFixture({ ...good, install: [] }, 'f.yaml').spec?.install).toEqual([]);
  });

  it.each([
    [{ ...good, install: ['npm', 'ci'] }, 'f.yaml: install[0]: must be an argv list such as [npm, test], got "npm"'],
    [{ ...good, test: 'npm test' }, 'f.yaml: test: must be a non-empty list of strings (an argv), got "npm test"'],
    [{ ...good, gate: [] }, 'f.yaml: gate: must hold at least one command'],
    [{ ...good, run: { command: ['npm', 'start'], port: 99999 } }, 'f.yaml: run.port: must be a port number, got 99999'],
    [{ ...good, browser: 'cypress' }, 'f.yaml: browser: must be playwright, got "cypress"'],
    [{ ...good, browser: true }, 'f.yaml: browser: must be playwright, got true'],
    [{ ...good, run: undefined, browser: 'playwright' }, 'f.yaml: browser: goes with run (the app the browser opens); this fixture has none'],
    [{ ...good, protected: 'test/**' }, 'f.yaml: protected: must be a list of strings, got "test/**"'],
    [{ ...good, test_files: { command: ['npx', 'jest'] } }, 'f.yaml: test_files.command: must hold exactly one element "{files}", where the test files go; it holds 0'],
    [{ ...good, test_files: { command: ['jest', '{files}', '{files}'] } }, 'f.yaml: test_files.command: must hold exactly one element "{files}", where the test files go; it holds 2'],
    [{ ...good, test_files: { command: ['jest', '{files}'], timeout: 3 } }, 'f.yaml: test_files.timeout: is not a test_files key (command, match)'],
    [{ ...good, test_files: ['jest', '{files}'] }, 'f.yaml: test_files: must be a mapping, got a list'],
    [{ ...good, test_file: ['npx', 'jest'] }, 'f.yaml: test_file: must hold "{{file}}" in an element, where the test file\'s path goes'],
    [{ ...good, test_file: ['npx', 'jest', '{files}'] }, 'f.yaml: test_file: must hold "{{file}}" in an element, where the test file\'s path goes'],
    [{ ...good, test_file: ['npx', 'jest', '{file}'] }, 'f.yaml: test_file: must hold "{{file}}" in an element, where the test file\'s path goes'],
    [{ ...good, test_file: 'npx jest {{file}}' }, 'f.yaml: test_file: must be a non-empty list of strings (an argv), got "npx jest {{file}}"'],
    [{ ...good, test_file: [] }, 'f.yaml: test_file: must be a non-empty list of strings (an argv), got a list'],
    [{ ...good, test_file: ['npx', '', 'jest', '{{file}}'] }, 'f.yaml: test_file[1]: must be 1 to 1000 characters, got 0'],
    [{ ...good, test_file: ['sh', '-c', `${'x'.repeat(1001)} {{file}}`] }, 'f.yaml: test_file[2]: must be 1 to 1000 characters, got 1010'],
    [{ ...good, test_file: [...Array.from({ length: 100 }, () => 'a'), '{{file}}'] }, 'f.yaml: test_file: must hold at most 100 arguments, got 101'],
    [{ ...good, gate: [], test_file: ['npx', 'jest', '{{file}}'] }, "f.yaml: test_file: goes with gate commands (it is written as the gate's rerun_spec); this fixture has none"],
    [{ ...good, test_prepare: ['pnpm', 'build'] }, 'f.yaml: test_prepare: goes with test_file (it readies the checkout that command runs in); this fixture has none'],
    [{ ...good, test_file: ['npx', 'jest', '{{file}}'], test_prepare: ['pnpm', 'build', '{{file}}'] }, 'f.yaml: test_prepare[2]: must hold no placeholder ({{…}}): it runs once per checkout, before any test file; got "{{file}}"'],
    [{ ...good, test_file: ['npx', 'jest', '{{file}}'], test_prepare: ['sh', '-c', 'tsc -p {{name}}'] }, 'f.yaml: test_prepare[2]: must hold no placeholder ({{…}}): it runs once per checkout, before any test file; got "tsc -p {{name}}"'],
    [{ ...good, test_file: ['npx', 'jest', '{{file}}'], test_prepare: ['make', '{{junit}}'] }, 'f.yaml: test_prepare[1]: must hold no placeholder ({{…}}): it runs once per checkout, before any test file; got "{{junit}}"'],
    [{ ...good, test_file: ['npx', 'jest', '{{file}}'], test_prepare: 'pnpm build' }, 'f.yaml: test_prepare: must be a non-empty list of strings (an argv), got "pnpm build"'],
    [{ ...good, test_file: ['npx', 'jest', '{{file}}'], test_prepare: [] }, 'f.yaml: test_prepare: must be a non-empty list of strings (an argv), got a list'],
    [{ ...good, test_file: ['npx', 'jest', '{{file}}'], test_prepare: ['pnpm', ''] }, 'f.yaml: test_prepare[1]: must be 1 to 1000 characters, got 0'],
    [{ ...good, test_file: ['npx', 'jest', '{{file}}'], test_prepare: Array.from({ length: 101 }, () => 'a') }, 'f.yaml: test_prepare: must hold at most 100 arguments, got 101'],
  ])('reports %# clearly', (doc, message) => {
    expect(parseFixture(doc, 'f.yaml').errors).toContain(message);
  });

  it('takes browser, the tool the repository itself carries to open its app with', () => {
    expect(parseFixture({ ...good, browser: 'playwright' }, 'f.yaml').spec?.browser).toBe('playwright');
    expect(parseFixture(good, 'f.yaml').spec).not.toHaveProperty('browser');
  });

  it('takes test_file, the one-file command, with {{file}} as an element or inside one', () => {
    expect(parseFixture({ ...good, test_file: ['npx', 'jest', '{{file}}'] }, 'f.yaml').spec?.testFile).toEqual(['npx', 'jest', '{{file}}']);
    expect(parseFixture({ ...good, test_file: ['sh', '-c', 'npx jest {{file}}'] }, 'f.yaml').spec?.testFile).toEqual(['sh', '-c', 'npx jest {{file}}']);
    expect(parseFixture(good, 'f.yaml').spec?.testFile).toBeUndefined();
    // Lonca's own limits are inclusive
    expect(parseFixture({ ...good, test_file: ['sh', '-c', `${'x'.repeat(991)} {{file}}`] }, 'f.yaml').errors).toEqual([]);
  });

  it('takes test_prepare, the build a fresh checkout needs before test_file, beside test_file only', () => {
    const doc = { ...good, test_file: ['npx', 'jest', '{{file}}'], test_prepare: ['pnpm', '-r', 'build'] };
    expect(parseFixture(doc, 'f.yaml').spec?.testPrepare).toEqual(['pnpm', '-r', 'build']);
    expect(parseFixture({ ...good, test_file: ['npx', 'jest', '{{file}}'] }, 'f.yaml').spec?.testPrepare).toBeUndefined();
    // a single brace is no placeholder (Lonca's are {{…}}), so a shell's own braces pass
    expect(parseFixture({ ...doc, test_prepare: ['sh', '-c', 'for p in a b; do echo ${p}; done'] }, 'f.yaml').errors).toEqual([]);
  });
});

describe('loading a task repository', () => {
  let t: Awaited<ReturnType<typeof tempDir>>;
  let root: string;
  beforeEach(async () => {
    t = await tempDir('loader');
    root = path.join(t.dir, 'tasks');
    await cp(EXAMPLES, root, { recursive: true });
  });
  afterEach(() => t.cleanup());

  it('loads the examples with stable hashes and a fingerprint', async () => {
    // Act
    const a = await loadTaskRepo(root);
    const b = await loadTaskRepo(EXAMPLES);
    // Assert: the same content in another place hashes the same
    expect(a.taskIds).toEqual(['ex-bulk-discount', 'ex-trap-currency', 'ex-merge-max-quantity', 'ex-merge-quantity-message', 'ex-merge-quantity-picker']);
    expect(a.fingerprint).toBe(b.fingerprint);
    expect(a.tasks.get('ex-bulk-discount')!.hash).toBe(b.tasks.get('ex-bulk-discount')!.hash);
    expect(a.tasks.get('ex-bulk-discount')!.solutions.alt).toHaveLength(1);
  });

  it('a change to a hidden test changes the task hash and the fingerprint', async () => {
    const before = await loadTaskRepo(root);
    const f = path.join(root, 'tasks/ex-bulk-discount/hidden/hidden-tests/bulk-discount.test.js');
    await writeFile(f, (await readFile(f, 'utf8')) + '\n// changed\n');
    const after = await loadTaskRepo(root);
    expect(after.tasks.get('ex-bulk-discount')!.hash).not.toBe(before.tasks.get('ex-bulk-discount')!.hash);
    expect(after.tasks.get('ex-trap-currency')!.hash).toBe(before.tasks.get('ex-trap-currency')!.hash);
    expect(after.fingerprint).not.toBe(before.fingerprint);
  });

  it('a partial load keeps the whole set\'s fingerprint', async () => {
    const full = await loadTaskRepo(root);
    const part = await loadTaskRepo(root, { only: ['ex-trap-currency'] });
    expect(part.taskIds).toEqual(['ex-trap-currency']);
    expect(part.fingerprint).toBe(full.fingerprint);
  });

  it('keeps test_files out of the hashes: adding it changes no task hash and no fingerprint', async () => {
    // Arrange: the examples' fixture without the key, then with it
    const file = path.join(root, 'fixtures/tiny-shop/fixture.yaml');
    const withKey = await readFile(file, 'utf8');
    await writeFile(file, withKey.replace(/^test_files:.*\n/m, ''));
    const before = await loadTaskRepo(root);
    await writeFile(file, withKey);
    // Act
    const after = await loadTaskRepo(root);
    // Assert
    expect(after.fixtures.get('tiny-shop')!.spec.testFiles).toEqual({ command: ['node', '--test', '{files}'] });
    expect(before.fixtures.get('tiny-shop')!.spec.testFiles).toBeUndefined();
    expect(after.fingerprint).toBe(before.fingerprint);
    expect(after.tasks.get('ex-bulk-discount')!.hash).toBe(before.tasks.get('ex-bulk-discount')!.hash);
  });

  it('keeps test_file in the hashes: adding it changes the task hashes and the fingerprint, so runs before and after are not mixed', async () => {
    // Arrange
    const before = await loadTaskRepo(root);
    const file = path.join(root, 'fixtures/tiny-shop/fixture.yaml');
    await writeFile(file, `${await readFile(file, 'utf8')}test_file: [node, --test, "{{file}}"]\n`);
    // Act
    const after = await loadTaskRepo(root);
    // Assert: the Lonca arm receives it, so it is part of what a run is pinned to
    expect(after.fixtures.get('tiny-shop')!.spec.testFile).toEqual(['node', '--test', '{{file}}']);
    expect(after.fixtures.get('tiny-shop')!.hash).not.toBe(before.fixtures.get('tiny-shop')!.hash);
    expect(after.tasks.get('ex-bulk-discount')!.hash).not.toBe(before.tasks.get('ex-bulk-discount')!.hash);
    expect(after.fingerprint).not.toBe(before.fingerprint);
  });

  it('refuses a browser the repository does not declare: the arms are told it is installed (abuse case)', async () => {
    const file = path.join(root, 'fixtures/tiny-shop/fixture.yaml');
    await writeFile(file, `${await readFile(file, 'utf8')}run: { command: [node, server.js], port: 4310 }\nbrowser: playwright\n`);
    await expect(loadTaskRepo(root)).rejects.toThrow(/browser: playwright is not a dependency in .*package\.json/);
    const pkgFile = path.join(root, 'fixtures/tiny-shop/repo/package.json');
    await writeFile(pkgFile, JSON.stringify({ ...(JSON.parse(await readFile(pkgFile, 'utf8')) as object), devDependencies: { playwright: '1.65.2' } }));
    const loaded = await loadTaskRepo(root);
    expect(loaded.fixtures.get('tiny-shop')!.spec.browser).toBe('playwright');
    // run.json says so of the task, for the report to read
    expect(taskMeta(loaded.tasks.get('ex-bulk-discount')!).browser).toBe(true);
  });

  it('keeps test_prepare in the hashes, as test_file is: adding it changes the task hashes and the fingerprint', async () => {
    // Arrange
    const file = path.join(root, 'fixtures/tiny-shop/fixture.yaml');
    await writeFile(file, `${await readFile(file, 'utf8')}test_file: [node, --test, "{{file}}"]\n`);
    const before = await loadTaskRepo(root);
    await writeFile(file, `${await readFile(file, 'utf8')}test_prepare: [node, build.js]\n`);
    // Act
    const after = await loadTaskRepo(root);
    // Assert: the Lonca arm receives it as gate.rerun_prepare
    expect(after.fixtures.get('tiny-shop')!.spec.testPrepare).toEqual(['node', 'build.js']);
    expect(after.fixtures.get('tiny-shop')!.hash).not.toBe(before.fixtures.get('tiny-shop')!.hash);
    expect(after.tasks.get('ex-bulk-discount')!.hash).not.toBe(before.tasks.get('ex-bulk-discount')!.hash);
    expect(after.fingerprint).not.toBe(before.fingerprint);
  });

  it('refuses test_files over several lines, so nothing else can hide outside the hash (abuse case)', async () => {
    const file = path.join(root, 'fixtures/tiny-shop/fixture.yaml');
    const text = (await readFile(file, 'utf8')).replace(/^test_files:.*\n/m, 'test_files:\n  command: [node, --test, "{files}"]\n');
    await writeFile(file, text);
    await expect(loadTaskRepo(root)).rejects.toThrow(/test_files: must be written on one line/);
  });

  it('ignores .DS_Store in the fixture tree', async () => {
    const before = await loadTaskRepo(root);
    await writeFile(path.join(root, 'fixtures/tiny-shop/repo/.DS_Store'), 'noise');
    expect((await loadTaskRepo(root)).fingerprint).toBe(before.fingerprint);
  });

  it('reports every problem at once, with the file', async () => {
    // Arrange
    await writeFile(path.join(root, 'taskset.yaml'), 'version: "1"\ncanary: short\ntasks: [ex-bulk-discount, ex-missing]\n');
    await rm(path.join(root, 'tasks/ex-bulk-discount/issue.md'));
    await mkdir(path.join(root, 'fixtures/tiny-shop/repo/.git'));
    // Act
    const err = await loadTaskRepo(root).catch((e: unknown) => e);
    // Assert
    expect(err).toBeInstanceOf(TaskFormatError);
    const problems = (err as TaskFormatError).problems;
    expect(problems).toContain(`${path.join(root, 'taskset.yaml')}: canary: must be at least 12 characters so it cannot appear by chance`);
    expect(problems).toContain(`${path.join(root, 'tasks')}: no directory for listed task "ex-missing"`);
    expect(problems).toContain(`${path.join(root, 'tasks/ex-bulk-discount/issue.md')}: the file is missing`);
    expect(problems).toContain(`${path.join(root, 'fixtures/tiny-shop/repo')}: must be a plain source tree without .git`);
  });

  describe('a set with tasks not written yet', () => {
    beforeEach(async () => {
      const f = path.join(root, 'taskset.yaml');
      await writeFile(f, (await readFile(f, 'utf8')).replace('  - ex-trap-currency\n', '  - ex-trap-currency\n  - ex-unwritten-1\n  - ex-unwritten-2\n'));
    });

    it('loads named tasks when only other listed ids have no folder, and names those', async () => {
      // Act
      const repo = await loadTaskRepo(root, { only: ['ex-trap-currency'], allowUnwritten: true });
      // Assert
      expect(repo.taskIds).toEqual(['ex-trap-currency']);
      expect(repo.unwritten).toEqual(['ex-unwritten-1', 'ex-unwritten-2']);
      expect(repo.fingerprint).toBe('');
    });

    it('still refuses a named task with no folder (abuse case)', async () => {
      const err = (await loadTaskRepo(root, { only: ['ex-trap-currency', 'ex-unwritten-1'], allowUnwritten: true }).catch((e: unknown) => e)) as TaskFormatError;
      expect(err).toBeInstanceOf(TaskFormatError);
      expect(err.problems).toContain(`${path.join(root, 'tasks')}: no directory for listed task "ex-unwritten-1"`);
    });

    it('still refuses a full load, and a partial one that did not ask to tolerate them (abuse case)', async () => {
      await expect(loadTaskRepo(root, { allowUnwritten: true })).rejects.toThrow(/no directory for listed task "ex-unwritten-1"/);
      await expect(loadTaskRepo(root, { only: ['ex-trap-currency'] })).rejects.toThrow(/no directory for listed task "ex-unwritten-1"/);
    });

    it('a run refuses a set with unwritten tasks: it has no fingerprint (abuse case)', async () => {
      const repo = await loadTaskRepo(root, { only: ['ex-trap-currency'], allowUnwritten: true });
      await expect(runBenchmark({ repo } as never)).rejects.toThrow('the task set is not complete (no folder for ex-unwritten-1, ex-unwritten-2): a run needs every listed task written');
    });
  });

  it('reports invalid YAML with the file name', async () => {
    await writeFile(path.join(root, 'tasks/ex-bulk-discount/task.yaml'), 'id: [unclosed\n');
    const err = (await loadTaskRepo(root).catch((e: unknown) => e)) as TaskFormatError;
    expect(err.problems[0]).toMatch(new RegExp(`^${path.join(root, 'tasks/ex-bulk-discount/task.yaml')}: not valid YAML`));
  });

  it('refuses a task whose id does not match its directory, and an unknown fixture', async () => {
    const f = path.join(root, 'tasks/ex-bulk-discount/task.yaml');
    await writeFile(f, (await readFile(f, 'utf8')).replace('id: ex-bulk-discount', 'id: other').replace('fixture: tiny-shop', 'fixture: nowhere'));
    const err = (await loadTaskRepo(root).catch((e: unknown) => e)) as TaskFormatError;
    expect(err.problems).toContain(`${f}: id: "other" must match the directory name "ex-bulk-discount"`);
    expect(err.problems).toContain(`${path.join(root, 'fixtures')}: no fixture named "nowhere"`);
  });

  it('a solved task needs hidden tests on disk', async () => {
    await rm(path.join(root, 'tasks/ex-bulk-discount/hidden'), { recursive: true });
    const err = (await loadTaskRepo(root).catch((e: unknown) => e)) as TaskFormatError;
    expect(err.problems).toContain(`${path.join(root, 'tasks/ex-bulk-discount')}: grade.hidden is set but there is no hidden/ or hidden.enc`);
  });

  it('reads the examples\' merge batch', async () => {
    const r = await loadTaskRepo(root);
    expect(r.mergeBatches).toEqual({
      'tiny-merge': {
        name: 'tiny-merge',
        fixture: 'tiny-shop',
        base: 'repo',
        tasks: ['ex-merge-max-quantity', 'ex-merge-quantity-message', 'ex-merge-quantity-picker'],
        conflicts: [['ex-merge-max-quantity', 'ex-merge-quantity-message']],
        needs: { 'ex-merge-quantity-picker': ['ex-merge-max-quantity'] },
      },
    });
  });

  it('still loads a taskset that names independent batches, a measurement since retired', async () => {
    const ts = path.join(root, 'taskset.yaml');
    await writeFile(ts, `${await readFile(ts, 'utf8')}batches:\n  pair: [ex-bulk-discount]\n`);
    expect((await loadTaskRepo(root)).taskIds).toContain('ex-bulk-discount');
  });

  describe('merge_batches refusals (abuse cases)', () => {
    const MB = `merge_batches:
  tiny-merge:
    fixture: tiny-shop
    base: repo
    tasks: [ex-merge-max-quantity, ex-merge-quantity-message, ex-merge-quantity-picker]
    conflicts: [[ex-merge-max-quantity, ex-merge-quantity-message]]
    needs: { ex-merge-quantity-picker: [ex-merge-max-quantity] }
`;
    const withMergeBatches = async (yaml: string) => {
      const ts = path.join(root, 'taskset.yaml');
      const text = await readFile(ts, 'utf8');
      await writeFile(ts, text.replace(/merge_batches:\n(  .*\n)+/, yaml));
    };
    const problems = async () => ((await loadTaskRepo(root).catch((e: unknown) => e)) as TaskFormatError).problems ?? [];

    it('an unknown task id', async () => {
      await withMergeBatches(MB.replace('ex-merge-quantity-picker]', 'ex-merge-quantity-picker, ex-nowhere]'));
      expect(await problems()).toContain(`${path.join(root, 'taskset.yaml')}: merge_batches.tiny-merge.tasks: "ex-nowhere" is not a task of this set`);
    });

    it('a task in two merge batches', async () => {
      await withMergeBatches(`${MB}  other:\n    fixture: tiny-shop\n    base: repo\n    tasks: [ex-merge-quantity-picker, ex-merge-max-quantity]\n`);
      expect((await problems()).join('\n')).toMatch(/"ex-merge-quantity-picker" is also in merge batch tiny-merge: a task belongs to one merge batch/);
    });

    it('a needs cycle', async () => {
      await withMergeBatches(MB.replace('needs: { ex-merge-quantity-picker: [ex-merge-max-quantity] }', 'needs: { ex-merge-quantity-picker: [ex-merge-max-quantity], ex-merge-max-quantity: [ex-merge-quantity-message], ex-merge-quantity-message: [ex-merge-quantity-picker] }'));
      expect((await problems()).join('\n')).toMatch(/needs: has a cycle \(.+ → .+\): no order of merges satisfies it/);
    });

    it('a pair or a dependency naming a task outside the list', async () => {
      await withMergeBatches(MB.replace('[[ex-merge-max-quantity, ex-merge-quantity-message]]', '[[ex-merge-max-quantity, ex-bulk-discount]]').replace('[ex-merge-max-quantity] }', '[ex-trap-currency] }'));
      const p = (await problems()).join('\n');
      expect(p).toMatch(/merge_batches\.tiny-merge\.conflicts\[0\]: "ex-bulk-discount" is not a task of this merge batch/);
      expect(p).toMatch(/merge_batches\.tiny-merge\.needs\.ex-merge-quantity-picker: "ex-trap-currency" is not a task of this merge batch/);
    });

    it('a task of another set, and a merge task in no merge batch', async () => {
      await withMergeBatches(MB.replace('ex-merge-quantity-picker]', 'ex-merge-quantity-picker, ex-bulk-discount]').replace(/needs:.*\n/, '').replace(/conflicts:.*\n/, ''));
      expect((await problems()).join('\n')).toMatch(/"ex-bulk-discount" is in the dev set; a merge batch's tasks have set: merge/);
      await withMergeBatches('');
      expect((await problems()).join('\n')).toMatch(/"ex-merge-max-quantity" is a merge task in no merge batch/);
    });

    it('a merge task without its branch.patch', async () => {
      await rm(path.join(root, 'tasks', 'ex-merge-quantity-message', 'solutions', 'branch.patch'));
      expect((await problems()).join('\n')).toMatch(/ex-merge-quantity-message\/solutions: a merge task needs solutions\/branch\.patch/);
    });

    it('a base that is neither repo nor a full sha', async () => {
      await withMergeBatches(MB.replace('base: repo', 'base: main'));
      expect((await problems()).join('\n')).toMatch(/merge_batches\.tiny-merge\.base: must be 'repo' or a full 40-character/);
    });
  });

  it('refuses to load a task that is not listed', async () => {
    const err = (await loadTaskRepo(root, { only: ['ex-nope'] }).catch((e: unknown) => e)) as TaskFormatError;
    expect(err.problems).toContain(`${path.join(root, 'taskset.yaml')}: tasks: "ex-nope" is not listed`);
  });
});

describe('model settings', () => {
  it('loads the shipped settings', async () => {
    const low = await loadModelSetting('low');
    const mid = await loadModelSetting('mid');
    expect(low.default).toEqual({ model: 'claude-haiku-5-5', effort: 'low' });
    expect(Object.keys(low.roles!)).toHaveLength(7);
    expect(mid.default.model).toBe('claude-sonnet-5-5');
    expect(settingHash(low)).not.toBe(settingHash(mid));
  });

  it('reports a bad effort and an unknown role', () => {
    expect(() => parseModelSetting({ id: 'x', description: 'd', default: { model: 'm', effort: 'huge' } }, 'x.yaml')).toThrow(/default.effort: must be one of low, medium, high, xhigh, max/);
    expect(() => parseModelSetting({ id: 'x', description: 'd', default: { model: 'm', effort: 'low' }, roles: { boss: { model: 'm', effort: 'low' } } }, 'x.yaml')).toThrow(/roles.boss: is not a role/);
  });

  it('the hash ignores key order but not content', () => {
    const a = parseModelSetting({ id: 'x', description: 'd', default: { model: 'm', effort: 'low' } }, 'a');
    const b = parseModelSetting({ default: { effort: 'low', model: 'm' }, description: 'd', id: 'x' }, 'b');
    const c = parseModelSetting({ id: 'x', description: 'd', default: { model: 'm', effort: 'high' } }, 'c');
    expect(settingHash(a)).toBe(settingHash(b));
    expect(settingHash(a)).not.toBe(settingHash(c));
  });
});

describe('the complexity rule', () => {
  it('counts only changed source files: not docs, styles or tests (abuse case: padding a reference with test and doc files)', () => {
    // Arrange: two source files, and eight files that must not raise the tier
    const files = [
      'src/cart.js',
      'src/discount.ts',
      'README.md',
      'docs/pricing.md',
      'src/app.css',
      'src/theme.scss',
      'test/cart.test.js',
      'test/helpers/fixture.js',
      'src/cart.spec.ts',
      'src/discount.test.tsx',
    ];
    // Act
    const r = complexitySources(files, ['test/**']);
    // Assert
    expect(r.counted).toEqual(['src/cart.js', 'src/discount.ts']);
    expect(r.left).toHaveLength(8);
    expect(complexityFor(r.counted.length)).toBe('low');
  });

  it('keeps the design table: 1–2 low, 3–5 medium, 6–12 high, 13+ very high', () => {
    expect([1, 2, 3, 5, 6, 12, 13].map(complexityFor)).toEqual(['low', 'low', 'medium', 'medium', 'high', 'high', 'very-high']);
  });
});
