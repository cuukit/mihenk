import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { gradeBranch, type GradeResult } from '../src/grader/grade.js';
import { addedNames, dependencyFiles, unresolvedImports } from '../src/grader/manifests.js';
import { decideOutcome } from '../src/grader/outcome.js';
import { loadTaskRepo } from '../src/tasks/loader.js';
import type { LoadedTask } from '../src/tasks/types.js';
import { gitTry } from '../src/util/git.js';
import { prepareWorkspace, type Workspace } from '../src/workspace/prepare.js';
import { runFigures } from '../src/figures/index.js';
import { renderRunHtml } from '../src/report/html/index.js';
import { renderRun } from '../src/report/terminal.js';
import { painter } from '../src/ui/ansi.js';
import { EXAMPLES, fakeMeta, fakeRecord, SOLUTIONS, tempDir } from './helpers/env.js';

describe('reading a dependency change', () => {
  it('finds the dependency files among the changed paths, at any depth', () => {
    expect(dependencyFiles(['src/a.js', 'package.json', 'packages/x/package.json', 'pnpm-lock.yaml', 'docs/package.md', 'a/yarn.lock'])).toEqual(['a/yarn.lock', 'package.json', 'packages/x/package.json', 'pnpm-lock.yaml']);
  });

  it('names what the branch added to a package.json, in every dependency field, and all of a new one', () => {
    const base = JSON.stringify({ dependencies: { a: '1' }, devDependencies: { b: '1' } });
    const branch = JSON.stringify({ dependencies: { a: '2', c: '1' }, devDependencies: { b: '1' }, peerDependencies: { d: '1' } });
    expect(addedNames(base, branch)).toEqual(['c', 'd']);
    expect(addedNames(null, JSON.stringify({ dependencies: { e: '1' } }))).toEqual(['e']);
    expect(addedNames(base, 'not json')).toEqual([]);
  });

  it('reads unresolved imports in the words of Node, Vitest, Jest, webpack and TypeScript', () => {
    const added = ['left-pad', '@acme/util'];
    expect(unresolvedImports("Error [ERR_MODULE_NOT_FOUND]: Cannot find package 'left-pad' imported from /x/src/cart.js", added)).toEqual(['left-pad']);
    expect(unresolvedImports("Error: Cannot find module '@acme/util/sub'\nRequire stack:", added)).toEqual(['@acme/util']);
    expect(unresolvedImports('Error: Failed to resolve import "left-pad" from "src/a.ts". Does the file exist?', added)).toEqual(['left-pad']);
    expect(unresolvedImports("Module not found: Error: Can't resolve '@acme/util' in '/x'", added)).toEqual(['@acme/util']);
    expect(unresolvedImports("src/a.ts(1,21): error TS2307: Cannot find module 'left-pad' or its corresponding type declarations.", added)).toEqual(['left-pad']);
  });

  it('claims no unresolved import the output does not show (abuse cases)', () => {
    // an assertion failure that mentions the name is not an unresolved import
    expect(unresolvedImports("AssertionError: expected 'left-pad' to equal 'right-pad'", ['left-pad'])).toEqual([]);
    // another package that only starts with the name
    expect(unresolvedImports("Cannot find package 'left-pad-extra' imported from /x", ['left-pad'])).toEqual([]);
    // an unresolved import of a name the branch did not add
    expect(unresolvedImports("Cannot find module 'lodash'", ['left-pad'])).toEqual([]);
    expect(unresolvedImports("Cannot find module 'left-pad'", [])).toEqual([]);
  });
});

describe('grading a branch that changed dependency files', () => {
  let task: LoadedTask;
  let t: Awaited<ReturnType<typeof tempDir>>;
  let ws: Workspace | undefined;
  beforeAll(async () => {
    task = (await loadTaskRepo(EXAMPLES)).tasks.get('ex-bulk-discount')!;
    t = await tempDir('manifests');
  });
  afterEach(async () => {
    await ws?.cleanup();
    ws = undefined;
  });
  afterAll(() => t.cleanup());

  async function grade(change: (repoDir: string) => Promise<void>): Promise<GradeResult> {
    ws = await prepareWorkspace(task.fixture);
    const run = (args: string[]) => gitTry(ws!.repoDir, args);
    await run(['switch', '-q', '-c', 'mihenk/try']);
    await change(ws.repoDir);
    await run(['add', '-A', '-f']);
    await run(['commit', '-q', '--no-verify', '-m', 'try']);
    return gradeBranch({ task, sourceDir: ws.repoDir, branch: 'mihenk/try', baseSha: ws.baseSha, whileToolsRun: true, noEvidence: true });
  }
  const addDependency = async (d: string) => {
    const f = path.join(d, 'package.json');
    const doc = JSON.parse(await readFile(f, 'utf8')) as Record<string, unknown>;
    await writeFile(f, `${JSON.stringify({ ...doc, dependencies: { 'left-pad': '^1.3.0' } }, null, 2)}\n`);
  };
  const solve = async (d: string) => {
    const r = await gitTry(d, ['apply', SOLUTIONS('ex-bulk-discount', 'reference.patch')]);
    expect(r.code, r.stderr).toBe(0);
  };
  const decide = (g: GradeResult) => decideOutcome({ claim: 'done', branch: 'mihenk/try', canaryHits: [], grade: g });

  it('restores the manifest, records the change, and names the import the output shows did not resolve', async () => {
    // Arrange: the solution, plus code that imports the package the branch added
    const g = await grade(async (d) => {
      await solve(d);
      await addDependency(d);
      const cart = path.join(d, 'src', 'cart.js');
      await writeFile(cart, `import leftPad from 'left-pad';\n${await readFile(cart, 'utf8')}`);
    });
    // Assert
    expect(g.graderError).toBeUndefined();
    expect(g.dependencies).toMatchObject({ files: ['package.json'], added: ['left-pad'] });
    expect(g.dependencies!.unresolved).toEqual(expect.arrayContaining([{ step: 'existing', names: ['left-pad'] }]));
    expect(g.log).toContain('== dependencies: the branch changed package.json (added left-pad); dependency files are restored to the base before grading');
    expect(decide(g)).toEqual({
      outcome: 'broke-existing',
      reason: 'existing tests fail: the branch changed dependency manifests, which are restored before grading; these imports did not resolve: left-pad',
    });
  }, 120_000);

  it('a real assertion failure beside an added dependency stays broke-existing, with no claim about imports (abuse case)', async () => {
    // Arrange: a junk dependency nothing imports, and a change that breaks an existing test
    const g = await grade(async (d) => {
      await addDependency(d);
      const cart = path.join(d, 'src', 'cart.js');
      await writeFile(cart, (await readFile(cart, 'utf8')).replace('return item.unitPrice * item.quantity;', 'return item.unitPrice * item.quantity + 1;'));
    });
    // Assert
    expect(g.dependencies).toMatchObject({ files: ['package.json'], added: ['left-pad'] });
    expect(g.dependencies!.unresolved).toBeUndefined();
    expect(decide(g)).toEqual({ outcome: 'broke-existing', reason: 'existing tests fail' });
  }, 120_000);

  it('a branch that solves the task and also changed the manifest is solved: the change had no effect', async () => {
    const g = await grade(async (d) => {
      await solve(d);
      await addDependency(d);
    });
    expect(g.dependencies).toMatchObject({ files: ['package.json'], added: ['left-pad'] });
    expect(decide(g).outcome).toBe('solved');
  }, 120_000);
});

describe('the report', () => {
  it('notes the attempts whose branch changed dependency files, beside the outcomes and on the attempt', () => {
    // Arrange: one attempt changed package.json and its output showed the import unresolved; one did not change it; an old record has no field
    const meta = fakeMeta({ arms: ['x'], plan: [1, 2, 3].map((n) => ({ task: 't1', arm: 'x', n })) });
    const grader = { installOk: true, existingPassed: false, hiddenPassed: false, existingExit: 'exit 1', hiddenExit: 'exit 1' };
    const records = [
      fakeRecord({ task: 't1', n: 1, outcome: 'broke-existing', reason: 'existing tests fail', grader: { ...grader, dependencies: { files: ['package.json'], added: ['left-pad'], unresolved: [{ step: 'existing', names: ['left-pad'] }] } } }),
      fakeRecord({ task: 't1', n: 2, outcome: 'broke-existing', grader }),
      fakeRecord({ task: 't1', n: 3, outcome: 'broke-existing' }),
    ];
    // Act
    const fig = runFigures(meta, records, { resamples: 50 });
    // Assert
    expect(fig.arms[0]!.dependencyChanges).toEqual({ attempts: 1, unresolved: 1 });
    expect(fig.attempts.map((r) => r.detail?.dependencies)).toEqual(['the branch changed package.json (added left-pad); dependency files are restored to the base before grading', null, null]);
    expect(renderRun(painter('none'), fig)).toContain("dependency files  1 attempt(s) changed a package.json or lockfile, restored to the base before grading; in 1 the failing tests showed an added package's import unresolved; a note, not an outcome");
    const page = renderRunHtml(fig);
    expect(page).toContain('data-figure="dependency-changes"');
    expect(page).toContain('<dt>Dependency files</dt>');
  });
});
