import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { gradeBranch } from '../src/grader/grade.js';
import { decideOutcome } from '../src/grader/outcome.js';
import { loadPrices } from '../src/models/prices.js';
import { loadModelSetting } from '../src/models/settings.js';
import { selectTasks } from '../src/runner/plan.js';
import { runBenchmark } from '../src/runner/run.js';
import { loadTaskRepo } from '../src/tasks/loader.js';
import type { TaskRepo } from '../src/tasks/types.js';
import { painter } from '../src/ui/ansi.js';
import { PlainView } from '../src/ui/live.js';
import { gitTry } from '../src/util/git.js';
import { prepareWorkspace } from '../src/workspace/prepare.js';
import { EXAMPLES, SOLUTIONS, tempDir } from './helpers/env.js';
import { FakeAdapter } from './helpers/fake-adapter.js';

/*
 * A task written for the retired checklist still loads: its keys are read by
 * nothing, so its hash stays and its whole hidden suite decides its outcome.
 */

const TASK = 'ex-bulk-discount';
/** The hash the loader gave this task while the checklist existed (commit 8376f55). */
const HASH_THEN = '19a89f4e752678ef4ad44b55c0125474bb10d4aaebb938c0a9d4e98cf749817f';
const KEYS = `items:
  - { id: i1, title: ten or more get 10% off, tests: ["hidden/hidden-tests/bulk-discount.test.js"] }
${[2, 3, 4, 5].map((n) => `  - { id: i${n}, title: part ${n}, tests: ["hidden/hidden-tests/i${n}.test.js"] }\n`).join('')}support: ["hidden/hidden-tests/helper.js"]
`;

let t: Awaited<ReturnType<typeof tempDir>>;
let repo: TaskRepo;
beforeAll(async () => {
  t = await tempDir('retired-checklist');
  await cp(EXAMPLES, t.dir, { recursive: true, verbatimSymlinks: true });
  const dir = path.join(t.dir, 'tasks', TASK);
  await writeFile(path.join(dir, 'task.yaml'), (await readFile(path.join(dir, 'task.yaml'), 'utf8')) + KEYS);
  const hidden = path.join(dir, 'hidden', 'hidden-tests');
  const canary = '// MIHENK-CANARY-EXAMPLE-3f1c9a52\n';
  for (const n of [2, 3, 4, 5]) await writeFile(path.join(hidden, `i${n}.test.js`), `${canary}import { test } from 'node:test';\ntest('part ${n}', () => {});\n`);
  await writeFile(path.join(hidden, 'helper.js'), `${canary}export const x = 1;\n`);
  await mkdir(path.join(dir, 'solutions', 'partial'));
  await cp(SOLUTIONS(TASK, 'wrong-more-than-ten.patch'), path.join(dir, 'solutions', 'partial', 'without-i1.patch'));
  repo = await loadTaskRepo(t.dir);
});
afterAll(() => t.cleanup());

async function outcomeOf(patch: string) {
  const task = repo.tasks.get(TASK)!;
  const ws = await prepareWorkspace(task.fixture);
  try {
    const git = async (...args: string[]) => expect((await gitTry(ws.repoDir, args)).code).toBe(0);
    await git('switch', '-q', '-c', 'mihenk/try');
    await git('apply', patch);
    await git('add', '-A');
    await git('commit', '-q', '--no-verify', '-m', 'try');
    const grade = await gradeBranch({ task, sourceDir: ws.repoDir, branch: 'mihenk/try', baseSha: ws.baseSha, whileToolsRun: true });
    return decideOutcome({ claim: 'done', branch: 'mihenk/try', canaryHits: [], grade }).outcome;
  } finally {
    await ws.cleanup();
  }
}

describe('a task with the retired checklist keys', () => {
  it('loads with the hash it always had, its partial solutions as wrong solutions', () => {
    const task = repo.tasks.get(TASK)!;
    expect(task.hash).toBe(HASH_THEN);
    expect(task.track).toBe('synthetic');
    expect(task.solutions.wrong.map((p) => path.basename(p))).toContain('without-i1.patch');
  });

  it('is graded by its whole hidden suite: the reference solves it, a change with one part missing does not', async () => {
    const { solutions } = repo.tasks.get(TASK)!;
    expect(await outcomeOf(solutions.reference!)).toBe('solved');
    expect(await outcomeOf(solutions.wrong.find((p) => p.endsWith('without-i1.patch'))!)).toBe('false-done');
  });

  it('is left out of the default selection, and runs when it is named', () => {
    expect(selectTasks(repo, ['dev'], null)).not.toContain(TASK);
    expect(selectTasks(repo, ['dev'], [TASK])).toEqual([TASK]);
  });

  it('does not make a tier\'s own run a subset when it is left out', async () => {
    // Act: a pilot run with nothing named, the example trap added so that something runs
    const { meta } = await runBenchmark({
      repo,
      tier: 'pilot',
      sets: ['dev', 'trap'],
      arms: ['fake'],
      adapters: new Map([['fake', new FakeAdapter('fake', () => ({ claim: 'gave-up' }))]]),
      setting: await loadModelSetting('low'),
      settingName: 'low',
      prices: await loadPrices(),
      runsDir: path.join(t.dir, 'runs'),
      view: new PlainView(painter('none'), { write: () => true }),
      signal: new AbortController().signal,
      repeats: 1,
    });
    // Assert
    expect(Object.keys(meta.taskset.tasks)).toEqual(['ex-trap-currency']);
    expect(meta.subset).toBe(false);
  });
});
