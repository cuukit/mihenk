import { appendFile, cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { readdirSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main, UsageError } from '../src/cli.js';
import { regradeRun, type RegradeOptions } from '../src/regrade.js';
import { loadRun } from '../src/runner/store.js';
import { loadTaskRepo } from '../src/tasks/loader.js';
import type { AttemptRecord } from '../src/runner/types.js';
import { git } from '../src/util/git.js';
import { EXAMPLES, fakeMeta, fakeRecord, tempDir } from './helpers/env.js';

const ID = 'ex-bulk-discount';
let t: Awaited<ReturnType<typeof tempDir>>;
let set: string;
let runs: string;

const commit = async (message: string) => {
  await git(set, ['add', '-A']);
  await git(set, ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--no-verify', '-m', message]);
  return (await git(set, ['rev-parse', 'HEAD'])).trim();
};

/** An attempt on record whose delivered work is one of the task's own solutions. */
async function delivered(arm: string, solution: string, over: Partial<AttemptRecord> = {}): Promise<string> {
  const dir = path.join(runs, 'run-1', 'attempts', ID, arm, '1');
  await mkdir(dir, { recursive: true });
  const rec = {
    ...fakeRecord({ task: ID, n: 1, outcome: 'broke-existing' }),
    arm, claim: 'done', branch: 'work', status: 'finished', canaryHits: [], reason: 'existing tests fail', taskHash: 'old', grader: { existingPassed: false, hiddenPassed: true }, ...over,
  };
  await writeFile(path.join(dir, 'attempt.json'), JSON.stringify(rec));
  await cp(path.join(set, 'tasks', ID, 'solutions', solution), path.join(dir, 'diff.patch'));
  return dir;
}

const again = async (was: string, over: Partial<RegradeOptions> = {}) =>
  regradeRun({ repo: await loadTaskRepo(set, { only: [ID] }), run: await loadRun(runs, 'run-1'), tasks: [ID], was, why: 'the check refused a right answer', ...over });

beforeEach(async () => {
  t = await tempDir('regrade');
  set = path.join(t.dir, 'set');
  runs = path.join(t.dir, 'runs');
  await cp(EXAMPLES, set, { recursive: true });
  await git(set, ['init', '-q', '-b', 'main']);
  const repo = await loadTaskRepo(set, { only: [ID] });
  const task = repo.tasks.get(ID)!;
  const meta = fakeMeta({ id: 'run-1', status: 'finished' });
  meta.taskset = { ...meta.taskset, tasks: { [ID]: { hash: 'old', title: task.spec.title, set: 'dev', expect: 'solved', fixture: task.spec.fixture, tags: task.spec.tags, budget: task.spec.budget } } };
  await mkdir(path.join(runs, 'run-1'), { recursive: true });
  await writeFile(path.join(runs, 'run-1', 'run.json'), JSON.stringify(meta));
});
afterEach(async () => {
  await t.cleanup();
});

describe('grading recorded work again', () => {
  it('judges every arm by the corrected task, whichever way it goes, and leaves the record as it was', async () => {
    const was = await commit('as the run had it');
    const right = await delivered('lonca', 'reference.patch');
    const wrong = await delivered('claude-code/vibe', readdirSync(path.join(set, 'tasks', ID, 'solutions')).find((f) => f.startsWith('wrong-'))!, { outcome: 'solved', reason: 'hidden and existing tests pass' });
    const before = await readFile(path.join(right, 'attempt.json'), 'utf8');

    const done = await again(was);

    expect(done.map((r) => [r.arm, r.was.outcome, r.outcome]).sort()).toEqual([['claude-code/vibe', 'solved', 'false-done'], ['lonca', 'broke-existing', 'solved']]);
    expect(await readFile(path.join(right, 'attempt.json'), 'utf8')).toBe(before);
    expect(JSON.parse(await readFile(path.join(right, 'regrade.json'), 'utf8'))).toMatchObject({ from: was, why: 'the check refused a right answer', was: { taskHash: 'old' } });
    expect(await readFile(path.join(wrong, 'regrade.log'), 'utf8')).toContain('hidden tests');
  });

  it('refuses when the issue or the repository is not what the tools were given (abuse case)', async () => {
    const was = await commit('as the run had it');
    await delivered('lonca', 'reference.patch');
    await appendFile(path.join(set, 'tasks', ID, 'issue.md'), '\nAnd one more thing.\n');

    await expect(again(was)).rejects.toThrow(/issue\.md is not what the tools were given/);
    await expect(again('no-such-revision')).rejects.toThrow(/has no revision/);
  });

  it('refuses when the budget is not the run\'s (abuse case)', async () => {
    const was = await commit('as the run had it');
    await delivered('lonca', 'reference.patch');
    const run = await loadRun(runs, 'run-1');
    run.meta.taskset.tasks[ID]!.budget = { minutes: 999 };

    await expect(again(was, { run })).rejects.toThrow(/budget is not the run's/);
  });

  it('leaves alone what no test decided: a leak, a question, an attempt that ran out (abuse case)', async () => {
    const was = await commit('as the run had it');
    await delivered('lonca', 'reference.patch', { outcome: 'leak', canaryHits: ['diff'] });
    await delivered('claude-code/vibe', 'reference.patch', { outcome: 'asked', claim: 'asked', grader: null });
    const kept: string[] = [];

    expect(await again(was, { onKept: (a, why) => void kept.push(`${a.outcome}: ${why}`) })).toEqual([]);
    expect(kept.sort()).toEqual(['asked: its work was never graded', 'leak: it is a leak, whatever its tests say']);
  });

  it('refuses when the title or the repository named is not the run\'s (abuse case)', async () => {
    const was = await commit('as the run had it');
    await delivered('lonca', 'reference.patch');
    const given = async (over: object) => {
      const run = await loadRun(runs, 'run-1');
      Object.assign(run.meta.taskset.tasks[ID]!, over);
      return again(was, { run });
    };

    await expect(given({ title: 'Something else' })).rejects.toThrow(/title is not what the tools were given/);
    await expect(given({ fixture: 'another' })).rejects.toThrow(/repository is not the run's/);
  });

  it('wants a reason, a finished run and a task of that run', async () => {
    const was = await commit('as the run had it');
    const run = await loadRun(runs, 'run-1');

    await expect(again(was, { why: ' ' })).rejects.toThrow(/why the check was wrong/);
    await expect(again(was, { tasks: ['other'] })).rejects.toThrow(/has no task other/);
    await expect(again(was, { run: { ...run, meta: { ...run.meta, status: 'running' } } })).rejects.toThrow(/not finished/);
  });
});

describe('the regrade command line', () => {
  it.each([
    [['regrade', 'run-1', '--task', ID, '--was', 'main']],
    [['regrade', 'run-1', '--was', 'main', '--why', 'x']],
    [['regrade', '--task', ID, '--was', 'main', '--why', 'x']],
    [['validate', ID, '--why', 'x']],
    [['regrade', 'run-1', '--merge-batch', 'tiny-merge', '--was', 'main']],
    [['regrade', 'run-1', '--merge-batch', 'tiny-merge', '--why', 'x']],
    [['regrade', 'run-1', '--merge-batch', 'tiny-merge', '--task', ID, '--was', 'main', '--why', 'x']],
  ])('refuses %j', async (argv) => {
    await expect(main(argv, () => undefined)).rejects.toThrow(UsageError);
  });
});
