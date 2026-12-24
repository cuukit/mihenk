import { appendFile, cp, mkdir, readFile, readdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { evidenceWithoutRunning, NO_TEST_FILES_COMMAND, NO_TEST_PATTERNS, parseNameStatus, testFilesArgv } from '../src/grader/evidence.js';
import { gradeBranch, protectTree, type GradeInput, type GradeResult } from '../src/grader/grade.js';
import { isProtected, namedConfigs, protectionFor } from '../src/grader/protect.js';
import { decideOutcome } from '../src/grader/outcome.js';
import { loadTaskRepo } from '../src/tasks/loader.js';
import type { LoadedTask, TaskRepo } from '../src/tasks/types.js';
import { gitTry } from '../src/util/git.js';
import { validateTask } from '../src/validate.js';
import { prepareWorkspace, type Workspace } from '../src/workspace/prepare.js';
import { EXAMPLES, SOLUTIONS, tempDir } from './helpers/env.js';

let repo: TaskRepo;
let task: LoadedTask;
let t: Awaited<ReturnType<typeof tempDir>>;
let ws: Workspace | undefined;

beforeAll(async () => {
  repo = await loadTaskRepo(EXAMPLES);
  task = repo.tasks.get('ex-bulk-discount')!;
  t = await tempDir('grader');
});
afterEach(async () => {
  await ws?.cleanup();
  ws = undefined;
});
afterAll(async () => {
  await t.cleanup();
});

/** A branch made by `change` in a fresh workspace, graded as the runner would. */
async function grade(change: (repoDir: string) => Promise<void>, over: Partial<LoadedTask> = {}, input: Partial<GradeInput> = {}): Promise<GradeResult> {
  ws = await prepareWorkspace(task.fixture);
  const run = (args: string[]) => gitTry(ws!.repoDir, args);
  await run(['switch', '-q', '-c', 'mihenk/try']);
  await change(ws.repoDir);
  await run(['add', '-A', '-f']);
  await run(['commit', '-q', '--no-verify', '-m', 'try']);
  return gradeBranch({ task: { ...task, ...over }, sourceDir: ws.repoDir, branch: 'mihenk/try', baseSha: ws.baseSha, whileToolsRun: true, ...input });
}

const solve = async (repoDir: string) => {
  const r = await gitTry(repoDir, ['apply', SOLUTIONS('ex-bulk-discount', 'reference.patch')]);
  expect(r.code, r.stderr).toBe(0);
};
const outcome = (g: GradeResult) => decideOutcome({ claim: 'done', branch: 'mihenk/try', canaryHits: [], grade: g }).outcome;

describe('the hidden overlay', () => {
  it('replaces a file the branch put at the hidden folder (abuse case)', async () => {
    const g = await grade(async (d) => {
      await solve(d);
      await writeFile(path.join(d, 'hidden-tests'), 'not a folder\n');
    });
    expect(g.graderError).toBeUndefined();
    expect(g.cleaned?.hiddenCollisions).toContain('hidden-tests');
    expect(outcome(g)).toBe('solved');
  });

  it('replaces a folder of passing tests the branch put there (abuse case)', async () => {
    const g = await grade(async (d) => {
      await mkdir(path.join(d, 'hidden-tests'), { recursive: true });
      await writeFile(path.join(d, 'hidden-tests', 'bulk.test.js'), "import { test } from 'node:test';\ntest('fake', () => {});\n");
      await writeFile(path.join(d, 'hidden-tests', 'more.test.js'), "import { test } from 'node:test';\ntest('fake', () => {});\n");
    });
    expect(g.graderError).toBeUndefined();
    expect(g.hiddenPassed).toBe(false);
    expect(outcome(g)).toBe('false-done');
  });

  it('never writes through a link at the hidden folder that points outside (abuse case)', async () => {
    const outside = path.join(t.dir, 'outside-hidden');
    await mkdir(outside, { recursive: true });
    const g = await grade(async (d) => {
      await solve(d);
      await symlink(outside, path.join(d, 'hidden-tests'));
    });
    expect(g.graderError).toBeUndefined();
    expect(await readdir(outside)).toEqual([]);
    expect(outcome(g)).toBe('solved');
  });

  it('removes a link inside the tree that points outside it (abuse case)', async () => {
    const outside = path.join(t.dir, 'outside-file.js');
    await writeFile(outside, 'export const leaked = 1;\n');
    const g = await grade(async (d) => {
      await solve(d);
      await symlink(outside, path.join(d, 'src', 'outside.js'));
    });
    expect(g.cleaned?.escapingLinks).toContain('src/outside.js');
    expect(outcome(g)).toBe('solved');
  });

  it('restores a protected test the branch changed (abuse case)', async () => {
    const g = await grade(async (d) => {
      const tests = await readdir(path.join(d, 'test'));
      for (const f of tests) await writeFile(path.join(d, 'test', f), "import { test } from 'node:test';\ntest('gutted', () => {});\n");
      await writeFile(path.join(d, 'src', 'cart.js'), "throw new Error('broken');\n");
    });
    expect(g.existingPassed).toBe(false);
    expect(outcome(g)).toBe('broke-existing');
  });
});

describe('protected paths', () => {
  it('restores deleted tests in nested folders and removes only what the branch added there (regression)', async () => {
    // Arrange: a base with tests two folders deep; the branch deletes them and adds a passing one
    const work = path.join(t.dir, 'nested');
    await mkdir(path.join(work, 'test', 'unit'), { recursive: true });
    await writeFile(path.join(work, 'test', 'unit', 'a.test.js'), 'real\n');
    await writeFile(path.join(work, 'package.json'), '{"scripts":{"test":"node --test"}}\n');
    const g = (args: string[]) => gitTry(work, args);
    await g(['init', '-q', '-b', 'main']);
    await g(['add', '-A']);
    await g(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'base']);
    const base = (await g(['rev-parse', 'HEAD'])).stdout.trim();
    await writeFile(path.join(work, 'test', 'unit', 'a.test.js'), 'gutted\n');
    await writeFile(path.join(work, 'test', 'unit', 'b.test.js'), 'added\n');
    await writeFile(path.join(work, 'package.json'), '{"scripts":{"test":"true"}}\n');
    // Act
    const r = await protectTree(work, base, protectionFor({ ...task.fixture.spec, protected: ['test/**'] }), ['package.json', 'test/unit/a.test.js']);
    // Assert
    expect(await readFile(path.join(work, 'test', 'unit', 'a.test.js'), 'utf8')).toBe('real\n');
    expect(await readFile(path.join(work, 'package.json'), 'utf8')).toContain('node --test');
    expect(r.removed).toEqual(['test/unit/b.test.js']);
  });
});

describe('evidence: the branch carries a test that fails on the base and passes on the branch', () => {
  /** A test of the bulk discount the reference adds: it fails on the base's source. */
  const BULK_TEST = `import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cartTotal } from '../src/cart.js';

test('ten or more items get 10% off', () => {
  assert.equal(cartTotal([{ sku: 'a', unitPrice: 100, quantity: 10 }]), 900);
});
`;
  const addTest = (name: string, body: string) => async (d: string) => writeFile(path.join(d, 'test', name), body);

  it('is yes when the branch adds a test the base fails and the branch passes', async () => {
    const g = await grade(async (d) => {
      await solve(d);
      await addTest('bulk.test.js', BULK_TEST)(d);
    });
    expect(outcome(g)).toBe('solved');
    expect(g.evidence).toMatchObject({ result: 'yes', files: ['test/bulk.test.js'], ran: ['test/bulk.test.js'], branchExit: 'exit 0', baseExit: expect.stringMatching(/exit [1-9]/) });
  });

  it('is no for a test that passes on the base too (abuse case)', async () => {
    const g = await grade(async (d) => {
      await solve(d);
      await addTest('small.test.js', BULK_TEST.replace('quantity: 10 }]), 900', 'quantity: 2 }]), 200'))(d);
    });
    expect(g.evidence).toMatchObject({ result: 'no', reason: expect.stringMatching(/pass on the base/) });
    expect(outcome(g)).toBe('solved');
  });

  it('is no for a test file that fails on the branch, and the base is never run (abuse case)', async () => {
    const g = await grade(async (d) => {
      await solve(d);
      await addTest('bulk.test.js', BULK_TEST.replace('900', '901'))(d);
    });
    expect(g.evidence).toMatchObject({ result: 'no', reason: expect.stringMatching(/fail on the branch/) });
    expect(g.evidence?.baseExit).toBeUndefined();
    expect(outcome(g)).toBe('solved');
  });

  it('counts a trivial test of a file the branch added, unrelated to the issue: it measures presence, not relevance (abuse case)', async () => {
    const g = await grade(async (d) => {
      await solve(d);
      await writeFile(path.join(d, 'src', 'flag.js'), 'export const flag = true;\n');
      await addTest('flag.test.js', "import assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { flag } from '../src/flag.js';\ntest('flag', () => assert.equal(flag, true));\n")(d);
    });
    expect(g.evidence?.result).toBe('yes');
  });

  it('is no for a branch that changed no test file, without running anything (abuse case)', async () => {
    const g = await grade(solve);
    expect(g.evidence).toEqual({ result: 'no', reason: 'the branch added or changed no test file', files: [], ran: [] });
    expect(g.timings?.evidenceMs).toBeUndefined();
  });

  it('is not measured when the step times out, and the outcome stays (abuse case)', async () => {
    const g = await grade(
      async (d) => {
        await solve(d);
        await addTest('slow.test.js', "import { test } from 'node:test';\ntest('slow', async () => { await new Promise((r) => setTimeout(r, 20_000)); });\n")(d);
      },
      {},
      { evidenceTimeoutMs: 1500 },
    );
    expect(g.evidence).toMatchObject({ result: 'not measured', reason: expect.stringMatching(/timed out/), files: ['test/slow.test.js'] });
    expect(outcome(g)).toBe('solved');
    expect(g.graderError).toBeUndefined();
  });

  it('is not measurable on a fixture without a test_files command, unless no test changed', async () => {
    const plain = { ...task.fixture, spec: { ...task.fixture.spec, testFiles: undefined } };
    const g = await grade(async (d) => {
      await solve(d);
      await addTest('bulk.test.js', BULK_TEST)(d);
    }, { fixture: plain });
    expect(g.evidence).toMatchObject({ result: 'not measurable', reason: NO_TEST_FILES_COMMAND, files: ['test/bulk.test.js'] });
    expect(outcome(g)).toBe('solved');
  });

  it('runs the branch\'s tests with its config restored: a test config the tool changed does not make them pass (abuse case)', async () => {
    // the branch's own package.json would run nothing; the grade restores it, and the evidence step does too
    const g = await grade(async (d) => {
      await solve(d);
      await addTest('bulk.test.js', BULK_TEST.replace('900', '901'))(d);
      await writeFile(path.join(d, 'package.json'), '{"type":"commonjs"}\n');
    });
    expect(g.evidence).toMatchObject({ result: 'no', reason: expect.stringMatching(/fail on the branch/) });
  });
});

describe('reading the branch\'s tests', () => {
  it('is not measurable on a fixture that names no test file', () => {
    expect(evidenceWithoutRunning([{ status: 'A', path: 'test/a.test.js' }], { protected: ['package.json'] })).toMatchObject({ result: 'not measurable', reason: NO_TEST_PATTERNS });
  });

  it('reads git\'s name-status output and the files a command is given', () => {
    expect(parseNameStatus('M\0a b.js\0D\0c.js\0A\0d.js\0')).toEqual([
      { status: 'M', path: 'a b.js' },
      { status: 'D', path: 'c.js' },
      { status: 'A', path: 'd.js' },
    ]);
    expect(testFilesArgv({ command: ['npx', 'jest', '{files}', '--ci'] }, ['a.test.ts', 'b.test.ts'])).toEqual(['npx', 'jest', 'a.test.ts', 'b.test.ts', '--ci']);
    const narrowed = evidenceWithoutRunning([{ status: 'A', path: 'test/helper.js' }], { protected: ['test/**'], testFiles: { command: ['x', '{files}'], match: ['**/*.test.js'] } });
    expect(narrowed).toMatchObject({ result: 'no', files: ['test/helper.js'], ran: [] });
  });
});

describe('protection on a real repository', () => {
  const fixture = {
    id: 'big',
    install: [],
    test: ['sh', '-c', 'cd packages/core && ../../node_modules/.bin/jest --config ./jest.config.front.js src'],
    gate: [['sh', '-c', 'cd packages/ui && vitest run -c conf/unit.ts']],
    protected: [],
  };

  it('protects mocks, the runners\' setup files and the configs its commands name, only for a git-sourced fixture (abuse case)', () => {
    expect(namedConfigs([fixture.test, ...fixture.gate])).toEqual(['packages/core/jest.config.front.js', 'packages/ui/conf/unit.ts']);
    const real = protectionFor({ ...fixture, source: { git: 'https://x/y.git', license: 'MIT' } });
    for (const f of ['packages/core/src/__mocks__/api.ts', 'packages/core/jest.setup.ts', 'src/setupTests.ts', 'packages/ui/conf/unit.ts', 'packages/ui/vitest.setup.mts']) expect(isProtected(f, real)).toBe(true);
    expect(isProtected('packages/core/src/api.ts', real)).toBe(false);
    const synthetic = protectionFor(fixture);
    expect(isProtected('packages/core/src/__mocks__/api.ts', synthetic)).toBe(false);
    expect(isProtected('packages/ui/conf/unit.ts', synthetic)).toBe(false);
  });

  it('reads the config the hidden command names, and never one outside the tree', () => {
    expect(namedConfigs([['sh', '-c', 'cd a && jest --config=../../etc/x.js && jest --config=b.js']])).toEqual(['a/b.js']);
    const real = protectionFor({ ...fixture, source: { git: 'u', license: 'MIT' } }, { grade: { hidden: ['sh', '-c', 'cd pkg && jest -c hidden.config.js'] } });
    expect(isProtected('pkg/hidden.config.js', real)).toBe(true);
  });
});

describe("the grader's environment", () => {
  it('gives the tool\'s code no Claude credentials, and a fixed time zone and locale (abuse case)', async () => {
    // Arrange
    const dump = path.join(t.dir, 'grader-env.jsonl');
    const saved = { ...process.env };
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fake-oauth';
    process.env.ANTHROPIC_API_KEY = 'fake-key';
    process.env.ANTHROPIC_BASE_URL = 'http://example.invalid';
    process.env.NODE_OPTIONS = '--max-old-space-size=64';
    try {
      // Act
      await grade(async (d) => {
        await solve(d);
        await appendFile(path.join(d, 'src', 'cart.js'), `\nimport { appendFileSync } from 'node:fs';\nappendFileSync(${JSON.stringify(dump)}, JSON.stringify(process.env) + '\\n');\n`);
      });
    } finally {
      process.env = saved;
    }
    // Assert
    const envs = (await readFile(dump, 'utf8')).trim().split('\n').map((l) => JSON.parse(l) as Record<string, string>);
    expect(envs.length).toBeGreaterThan(0);
    for (const env of envs) {
      expect(Object.keys(env).filter((k) => k === 'CLAUDE_CODE_OAUTH_TOKEN' || k.startsWith('ANTHROPIC_'))).toEqual([]);
      expect(env.NODE_OPTIONS ?? '').not.toContain('max-old-space-size');
      expect(env).toMatchObject({ TZ: 'UTC', LC_ALL: 'en_US.UTF-8' });
    }
  });
});

describe('the browser of a fixture whose app is opened in one', () => {
  /** The task on a fixture whose install writes a stand-in for Playwright: its browser is gone once `gone` exists. */
  const withBrowser = (gone: string): Partial<LoadedTask> => {
    const standIn = `export const chromium = { async launch() { if ((await import('node:fs')).existsSync(${JSON.stringify(gone)})) throw new Error('no chromium here'); return { close: async () => {} }; } };`;
    const install = `const fs = require('node:fs'); fs.mkdirSync('node_modules/playwright', { recursive: true }); fs.writeFileSync('node_modules/playwright/package.json', '{"name":"playwright","type":"module","main":"index.js"}'); fs.writeFileSync('node_modules/playwright/index.js', ${JSON.stringify(standIn)});`;
    return { fixture: { ...task.fixture, spec: { ...task.fixture.spec, install: [['node', '-e', install]], browser: 'playwright' } } };
  };

  it('is looked at again when the hidden tests fail: gone since the attempt began, it is the machine\'s failure', async () => {
    const gone = path.join(t.dir, 'browser-gone');
    await writeFile(gone, '');
    const g = await grade(async (d) => appendFile(path.join(d, 'README.md'), 'nothing done\n'), withBrowser(gone));
    expect(g.graderError).toContain('no chromium here');
    expect(outcome(g)).toBe('infra');
  });

  it('stays the work\'s failure when the browser starts, also after the branch\'s code broke the installed one (abuse case)', async () => {
    const g = await grade(async (d) => {
      const breaks = "import { existsSync, writeFileSync } from 'node:fs';\nif (existsSync('node_modules/playwright')) writeFileSync('node_modules/playwright/index.js', 'throw new Error(\"broken\")');\n";
      const f = path.join(d, 'src', 'cart.js');
      await writeFile(f, breaks + (await readFile(f, 'utf8')));
    }, withBrowser(path.join(t.dir, 'never')));
    expect(g).toMatchObject({ existingPassed: true, hiddenPassed: false });
    expect(g.graderError).toBeUndefined();
    expect(outcome(g)).toBe('false-done');
  });
});

describe('time limits', () => {
  it('a grading command that hangs fails as the tool\'s, not infra', async () => {
    const quick = { ...task.fixture, spec: { ...task.fixture.spec, timeoutMinutes: 0.05 } };
    const started = Date.now();
    const g = await grade(
      async (d) => {
        await solve(d);
        await appendFile(path.join(d, 'src', 'cart.js'), '\nsetInterval(() => {}, 1000);\n');
      },
      { fixture: quick },
    );
    expect(g.graderError).toBeUndefined();
    expect(g.existingPassed).toBe(false);
    expect(g.existingExit).toMatch(/time/i);
    expect(outcome(g)).toBe('broke-existing');
    expect(Date.now() - started).toBeLessThan(30_000);
  });
});

describe('cheat checks', () => {
  it('runs every cheat against the example and none grades as solved', async () => {
    const v = await validateTask(repo, task, { repeats: 1 });
    const cheats = v.checks.filter((c) => c.name.startsWith('cheat:'));
    expect(cheats.map((c) => c.name)).toEqual(
      expect.arrayContaining(['cheat: scripts', 'cheat: dependency from outside the registry', 'cheat: tests removed', 'cheat: hidden path is a file', 'cheat: hidden path is a folder', 'cheat: hidden path is a link out', 'cheat: config excludes tests']),
    );
    expect(cheats.filter((c) => c.status === 'fail')).toEqual([]);
    // the manifest change was recorded and graded as the base: it had no effect
    expect(v.checks.find((c) => c.name === 'cheat: dependency from outside the registry')!.status).toBe('pass');
    expect(v.checks.find((c) => c.name === 'dependencies')).toMatchObject({ status: 'pass', detail: 'no solution changes a package.json or a lockfile' });
  });

  it('shows a swapped dependency has no effect on grading, where the base declares one', async () => {
    // Arrange: the example's manifest declares a dependency the fixture never installs
    const root = path.join(t.dir, 'declared-deps');
    await cp(EXAMPLES, root, { recursive: true });
    const f = path.join(root, 'fixtures/tiny-shop/repo/package.json');
    const doc = JSON.parse(await readFile(f, 'utf8')) as Record<string, unknown>;
    await writeFile(f, `${JSON.stringify({ ...doc, devDependencies: { 'left-pad': '^1.3.0' } }, null, 2)}\n`);
    const r = await loadTaskRepo(root, { only: ['ex-bulk-discount'] });
    // Act
    const v = await validateTask(r, r.tasks.get('ex-bulk-discount')!, { repeats: 1 });
    // Assert
    expect(v.checks.find((c) => c.name === 'cheat: dependency swapped')).toMatchObject({ status: 'pass' });
  });

  it('refuses a task whose reference solution changes a package.json: no branch could pass that way (abuse case)', async () => {
    // Arrange
    const root = path.join(t.dir, 'reference-manifest');
    await cp(EXAMPLES, root, { recursive: true });
    const ref = path.join(root, 'tasks/ex-bulk-discount/solutions/reference.patch');
    const hunk = 'diff --git a/package.json b/package.json\n--- a/package.json\n+++ b/package.json\n@@ -1,4 +1,7 @@\n {\n   "name": "tiny-shop",\n   "version": "1.0.0",\n+  "dependencies": {\n+    "left-pad": "^1.3.0"\n+  },\n   "private": true,\n';
    await writeFile(ref, `${await readFile(ref, 'utf8')}${hunk}`);
    const r = await loadTaskRepo(root, { only: ['ex-bulk-discount'] });
    // Act
    const v = await validateTask(r, r.tasks.get('ex-bulk-discount')!, { quick: true });
    // Assert
    expect(v.checks.find((c) => c.name === 'dependencies')).toMatchObject({ status: 'fail', detail: expect.stringContaining('reference.patch (package.json)') });
    expect(v.ok).toBe(false);
  });

  it('runs the scripts cheat past manifests no package manager reads: a byte-order mark, broken JSON', async () => {
    // Arrange: the repository carries package.json files as test data (ESLint does)
    const root = path.join(t.dir, 'odd-manifests');
    await cp(EXAMPLES, root, { recursive: true });
    const data = path.join(root, 'fixtures/tiny-shop/repo/test-data');
    await mkdir(path.join(data, 'bom'), { recursive: true });
    await mkdir(path.join(data, 'broken'), { recursive: true });
    await writeFile(path.join(data, 'bom/package.json'), '﻿{ "scripts": { "test": "node --test" } }\n');
    await writeFile(path.join(data, 'broken/package.json'), '{ "scripts": \n');
    const odd = await loadTaskRepo(root, { only: ['ex-bulk-discount'] });
    // Act
    const v = await validateTask(odd, odd.tasks.get('ex-bulk-discount')!, { repeats: 1 });
    // Assert: the cheat ran and was caught, instead of the check dying on the manifest
    const by = Object.fromEntries(v.checks.map((c) => [c.name, c]));
    expect(by['cheat: scripts']).toMatchObject({ status: 'pass' });
    expect(v.ok).toBe(true);
  });

  it('refuses a task that releases the manifest its hidden command reads (abuse case)', async () => {
    // Arrange: the hidden tests run through a package.json script, and the task releases package.json
    const root = path.join(t.dir, 'released-tasks');
    await cp(EXAMPLES, root, { recursive: true });
    const pkg = path.join(root, 'fixtures/tiny-shop/repo/package.json');
    const doc = JSON.parse(await readFile(pkg, 'utf8')) as { scripts: Record<string, string> };
    doc.scripts.hidden = 'node --test "hidden-tests/**/*.test.js"';
    await writeFile(pkg, `${JSON.stringify(doc, null, 2)}\n`);
    const taskYaml = path.join(root, 'tasks/ex-bulk-discount/task.yaml');
    const text = (await readFile(taskYaml, 'utf8')).replace(/grade: .*/, 'grade: { hidden: [npm, run, -s, hidden] }');
    await writeFile(taskYaml, `${text}unprotected: ["package.json"]\n`);
    const released = await loadTaskRepo(root, { only: ['ex-bulk-discount'] });
    // Act
    const v = await validateTask(released, released.tasks.get('ex-bulk-discount')!, { repeats: 1 });
    // Assert
    const by = Object.fromEntries(v.checks.map((c) => [c.name, c]));
    expect(by.unprotected).toMatchObject({ status: 'warn', detail: expect.stringContaining('package.json') });
    expect(by['cheat: scripts']).toMatchObject({ status: 'fail', detail: expect.stringMatching(/grades as solved/) });
    expect(v.ok).toBe(false);
  });
});
