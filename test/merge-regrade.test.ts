import { existsSync } from 'node:fs';
import { appendFile, cp, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { gradeJourneys } from '../src/merge/journeys.js';
import { changedResults, regradeDeliveries, type RegradeDeliveriesOptions } from '../src/merge/regrade.js';
import { mergeBatchDir, planMergeBatch, runMergeBatchBenchmark, type gradeMain, type MergeBatchRecord } from '../src/merge/run.js';
import { loadPrices } from '../src/models/prices.js';
import { loadModelSetting } from '../src/models/settings.js';
import { loadRun } from '../src/runner/store.js';
import { loadTaskRepo } from '../src/tasks/loader.js';
import { painter } from '../src/ui/ansi.js';
import { PlainView } from '../src/ui/live.js';
import { hashTree } from '../src/util/fs.js';
import { git } from '../src/util/git.js';
import { SOLUTIONS, tempDir } from './helpers/env.js';
import { FakeMergeAdapter, type FakeMergeTask } from './helpers/fake-merge-adapter.js';
import { journeyFile, MAX, MSG, PICK, setWithJourneys, TOO_MANY } from './helpers/journeys.js';

/*
 * A recorded delivery graded again after a check was corrected. One run is
 * made with two checks that refuse a right answer; every test works on its
 * own copy of it and of the task set.
 */

const RUN = 'run-1';
const BATCH = 'tiny-merge';
const VIBE = 'claude-code/vibe';
const right = (task: string, patch: string, rest: Partial<FakeMergeTask> = {}): FakeMergeTask => ({ claim: 'done', patch: SOLUTIONS(task, patch), ...rest });

let t: Awaited<ReturnType<typeof tempDir>>;
let given: { set: string; runs: string; was: string };
let copies = 0;

const commit = async (set: string, message: string) => {
  await git(set, ['add', '-A']);
  await git(set, ['-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--no-verify', '-m', message]);
  return (await git(set, ['rev-parse', 'HEAD'])).trim();
};
const change = async (file: string, f: (s: string) => string) => writeFile(file, f(await readFile(file, 'utf8')));
const messageTest = (set: string) => path.join(set, 'tasks', MSG, 'hidden', 'hidden-tests', 'quantity-message.test.js');
const walkTest = (set: string) => journeyFile(set, 'too-many', 'hidden', 'hidden-tests', 'walk.test.js');

beforeAll(async () => {
  t = await tempDir('merge-regrade');
  const set = await setWithJourneys(t.dir, async (root) => {
    // the two wrong checks: they want words no issue asks for
    await change(messageTest(root), (s) => s.replace('bad quantity 0 for abc', 'bad quantity 0 for “abc”'));
    await change(walkTest(root), (s) => s.replace('bad quantity 100', 'bad amount 100'));
  });
  await git(set, ['init', '-q', '-b', 'main']);
  const was = await commit(set, 'as the run had it');
  const repo = await loadTaskRepo(set);
  const adapters = new Map([
    ['lonca', new FakeMergeAdapter('lonca', { [MAX]: right(MAX, 'reference.patch'), [MSG]: right(MSG, 'branch.patch', { rebaseWith: SOLUTIONS(MSG, 'reference.patch') }), [PICK]: right(PICK, 'reference.patch') })],
    // its message is never merged, and it asks about the picker
    [VIBE, new FakeMergeAdapter(VIBE, { [MAX]: right(MAX, 'reference.patch'), [MSG]: right(MSG, 'branch.patch'), [PICK]: { claim: 'asked', question: 'Which numbers?' } })],
  ]);
  const runs = path.join(t.dir, 'runs');
  const r = await runMergeBatchBenchmark({
    repo, mergeBatch: planMergeBatch(repo, BATCH), arms: [...adapters.keys()], adapters,
    setting: await loadModelSetting('low'), settingName: 'low', prices: await loadPrices(), runsDir: runs,
    view: new PlainView(painter('none'), { write: () => true }), signal: new AbortController().signal, reevaluateMs: 200,
  });
  await cp(r.dir, path.join(t.dir, 'given', RUN), { recursive: true });
  given = { set, runs: path.join(t.dir, 'given'), was };
}, 180_000);
afterAll(() => t.cleanup());

/** The run and the set as they were given, for one test to change. */
async function copy(): Promise<{ set: string; runs: string; dir: (arm: string) => string; edit: (arm: string, f: (r: MergeBatchRecord) => void) => Promise<void> }> {
  const at = path.join(t.dir, `copy-${++copies}`);
  await cp(given.set, path.join(at, 'set'), { recursive: true });
  await cp(given.runs, path.join(at, 'runs'), { recursive: true });
  const dir = (arm: string) => mergeBatchDir(path.join(at, 'runs', RUN), BATCH, arm, 1);
  return {
    set: path.join(at, 'set'), runs: path.join(at, 'runs'), dir,
    edit: async (arm, f) => {
      const file = path.join(dir(arm), 'merge-batch.json');
      const rec = JSON.parse(await readFile(file, 'utf8')) as MergeBatchRecord;
      f(rec);
      await writeFile(file, JSON.stringify(rec));
    },
  };
}
const correct = async (set: string) => {
  await change(messageTest(set), (s) => s.replace('“abc”', 'abc'));
  await writeFile(walkTest(set), TOO_MANY);
};
const again = async (c: { set: string; runs: string }, over: Partial<RegradeDeliveriesOptions> = {}) =>
  regradeDeliveries({ repo: await loadTaskRepo(c.set), run: await loadRun(c.runs, RUN), mergeBatch: BATCH, was: given.was, why: 'the check refused a right answer', ...over });

const passed = { installOk: true, baseInstallOk: true, existingPassed: true, hiddenPassed: true, log: '' };
/** Stands in for the two gradings where the test is not about them, and keeps what they were asked. */
function standIn(of: Record<string, object> = {}, works: boolean | null = true) {
  const asked: { merged: string[]; leaked: string[]; gradable: boolean }[] = [];
  let merged: string[] = [];
  const main: typeof gradeMain = async (o) => {
    merged = o.merged.map((x) => x.spec.id);
    return { gradeOf: new Map(merged.map((id) => [id, { ...passed, ...of[id] } as never])), mainGreen: true };
  };
  const journeys: typeof gradeJourneys = async (o) => {
    asked.push({ merged, leaked: o.leaked, gradable: o.gradable });
    return { hash: 'h', appStarts: true, worked: works === null ? null : 1, of: 1, each: [{ id: 'too-many', needs: [MAX, MSG], works, reason: works === null ? 'not graded: no such command' : '' }] };
  };
  return { asked, grade: { main, journeys } };
}
const outcomes = (r: { perTask: { task: string; outcome: unknown }[] }) => Object.fromEntries(r.perTask.map((x) => [x.task, x.outcome]));

describe('grading a recorded delivery again', () => {
  it('judges the final main of every arm by the corrected checks, and leaves the records as they were', async () => {
    // Arrange
    const c = await copy();
    const recorded = JSON.parse(await readFile(path.join(c.dir('lonca'), 'merge-batch.json'), 'utf8')) as MergeBatchRecord;
    expect(outcomes(recorded)).toEqual({ [MAX]: 'solved', [MSG]: 'false-done', [PICK]: 'solved' });
    expect(recorded.journeys!.each.map((j) => j.works)).toEqual([false, true]);
    const before = await hashTree(c.dir('lonca'));
    await correct(c.set);
    // Act
    const done = await again(c);
    // Assert
    expect(done.map((r) => [r.arm, r.was.solvedOnMain, r.solvedOnMain, r.journeys!.worked])).toEqual([['lonca', 2, 3, 2], [VIBE, 1, 1, 0]]);
    expect(changedResults(done[0]!)).toEqual([`${MSG}: false-done → solved`, 'too-many: fails → works']);
    // what no hidden test decided is what it was
    expect(outcomes(done[1]!)).toEqual({ [MAX]: 'solved', [MSG]: 'unmerged', [PICK]: 'asked' });
    expect(changedResults(done[1]!)).toEqual([]);

    const dir = c.dir('lonca');
    expect(JSON.parse(await readFile(path.join(dir, 'regrade.json'), 'utf8'))).toMatchObject({
      schema: 1, mergeBatch: BATCH, arm: 'lonca', repeat: 1, mainSha: recorded.mainSha, from: given.was, why: 'the check refused a right answer',
      was: { solvedOnMain: 2, mainGreen: true, journeys: { worked: 1 } }, solvedOnMain: 3, mainGreen: true, journeys: { worked: 2, of: 2 },
    });
    expect(await readFile(path.join(dir, 'regrade', 'tasks', MSG, 'grader.log'), 'utf8')).toContain('hidden tests');
    expect(await readFile(path.join(dir, 'regrade', 'journeys', 'too-many', 'grader.log'), 'utf8')).toContain('hidden tests');
    await rm(path.join(dir, 'regrade.json'));
    await rm(path.join(dir, 'regrade'), { recursive: true });
    expect(await hashTree(dir)).toBe(before);
  }, 180_000);

  it('refuses when anything the tools were given is not what it was (abuse case)', async () => {
    const refusal = async (f: (set: string) => Promise<void>, over: Partial<RegradeDeliveriesOptions> = {}) => {
      const c = await copy();
      await f(c.set);
      const s = standIn();
      const said = await again(c, { grade: s.grade, ...over }).then(() => 'graded', (e: Error) => e.message);
      expect(s.asked).toEqual([]);
      return said;
    };
    expect(await refusal((s) => appendFile(path.join(s, 'tasks', PICK, 'issue.md'), '\nAnd one more thing.\n'))).toMatch(/issue\.md is not what the tools were given/);
    expect(await refusal((s) => appendFile(path.join(s, 'fixtures', 'tiny-shop', 'repo', 'src', 'cart.js'), '\n'))).toMatch(/cart\.js is not what the tools were given/);
    expect(await refusal((s) => change(path.join(s, 'tasks', MAX, 'task.yaml'), (y) => y.replace(/^title: .*/m, 'title: Something else')))).toMatch(/its title is not what the tools were given/);
    expect(await refusal((s) => change(path.join(s, 'tasks', MAX, 'task.yaml'), (y) => y.replace(/minutes: \d+/, 'minutes: 7')))).toMatch(/budget is not the run's/);
    expect(await refusal((s) => change(path.join(s, 'taskset.yaml'), (y) => y.replace(`tasks: [${MAX}, ${MSG}, ${PICK}]`, `tasks: [${MSG}, ${MAX}, ${PICK}]`)))).toMatch(/merge batch tiny-merge is not what the tools were given/);
    expect(await refusal(async () => undefined, { was: 'no-such-revision' })).toMatch(/has no revision/);
  }, 60_000);

  it('allows a change of checks, journeys and solutions only', async () => {
    const c = await copy();
    await correct(c.set);
    await appendFile(path.join(c.set, 'tasks', MAX, 'solutions', 'reference.patch'), '\n');

    expect(await again(c, { grade: standIn().grade })).toHaveLength(2);
  });

  it('refuses a delivery that was stopped, one without a record, and one made under other merge rules (abuse case)', async () => {
    const { grade, asked } = standIn();
    const stopped = await copy();
    await stopped.edit(VIBE, (r) => void (r.status = 'aborted'));
    await expect(again(stopped, { grade })).rejects.toThrow(/tiny-merge \(claude-code\/vibe, repeat 1\) was stopped and is not a result/);

    const lost = await copy();
    await rm(path.join(lost.dir(VIBE), 'merge-batch.json'));
    await expect(again(lost, { grade })).rejects.toThrow(/has no record of tiny-merge \(claude-code\/vibe, repeat 1\)/);

    const run = await loadRun(given.runs, RUN);
    await expect(again(await copy(), { grade, run: { ...run, meta: { ...run.meta, mergeBatch: { ...run.meta.mergeBatch!, mergeRules: 1 } } } })).rejects.toThrow(/made under merge rules 1/);
    // the arm before the refused one is not graded either
    expect(asked).toEqual([]);
    expect(existsSync(path.join(stopped.dir('lonca'), 'regrade.json'))).toBe(false);
  });

  it('leaves an infra delivery alone: nothing of it was scored', async () => {
    const c = await copy();
    await c.edit(VIBE, (r) => void Object.assign(r, { endedBy: 'infra', infra: 'provider: 529\nmore' }));
    const kept: string[] = [];

    const done = await again(c, { grade: standIn().grade, onKept: (r, why) => void kept.push(`${r.arm}: ${why}`) });

    expect(done.map((r) => r.arm)).toEqual(['lonca']);
    expect(kept).toEqual([`${VIBE}: it is infra: provider: 529`]);
    expect(existsSync(path.join(c.dir(VIBE), 'regrade.json'))).toBe(false);
  });

  it('never turns a leak into a result, nor what failed beside it, and voids the journeys that rest on it (abuse case)', async () => {
    // Arrange: the task that leaked and one the arm failed on are both merged, and every test would pass now
    const c = await copy();
    await c.edit('lonca', (r) => {
      Object.assign(r.perTask[0]!, { outcome: 'leak', reason: 'canary found in diff', canaryHits: ['diff'], grade: null });
      Object.assign(r.perTask[2]!, { outcome: 'infra', reason: 'adapter failed: provider error: 529' });
      r.solvedOnMain = 0;
    });
    const s = standIn();
    // Act
    const [r] = await again(c, { grade: s.grade });
    // Assert
    expect(outcomes(r!)).toEqual({ [MAX]: 'leak', [MSG]: 'solved', [PICK]: 'infra' });
    expect(r!.perTask[0]!.reason).toBe('canary found in diff');
    expect(s.asked[0]).toEqual({ merged: [MSG], leaked: [MAX], gradable: true });
  });

  it('a grader that fails is no result: nothing is written beside the record (abuse case)', async () => {
    const c = await copy();
    const before = await hashTree(c.dir('lonca'));

    await expect(again(c, { grade: standIn({ [MSG]: { hiddenPassed: null, graderError: 'the browser is gone' } }).grade })).rejects.toThrow(new RegExp(`${MSG} could not be graded again: grader: the browser is gone`));
    await expect(again(c, { grade: standIn({ [MSG]: { installOk: false, baseInstallOk: false, hiddenPassed: null } }).grade })).rejects.toThrow(/could not be graded again/);
    await expect(again(c, { grade: standIn({}, null).grade })).rejects.toThrow(/too-many could not be graded again: not graded: no such command/);
    const { grade } = standIn();
    await expect(again(c, { grade: { ...grade, main: async (o) => ({ ...(await grade.main(o)), mainGreen: null }) } })).rejects.toThrow(/its final main could not be graded again/);

    expect(await hashTree(c.dir('lonca'))).toBe(before);
  });

  it('grades the recorded main and no other: a repository that is gone, unreadable or ends elsewhere is refused (abuse case)', async () => {
    const { grade, asked } = standIn();
    const gone = await copy();
    await rm(path.join(gone.dir('lonca'), 'world', 'remote.bundle'));
    await expect(again(gone, { grade })).rejects.toThrow(/its final main is not on record/);

    const torn = await copy();
    await writeFile(path.join(torn.dir('lonca'), 'world', 'remote.bundle'), 'not a bundle');
    await expect(again(torn, { grade })).rejects.toThrow(/its recorded repository cannot be read/);

    const other = await copy();
    await cp(path.join(other.dir(VIBE), 'world', 'remote.bundle'), path.join(other.dir('lonca'), 'world', 'remote.bundle'));
    await expect(again(other, { grade })).rejects.toThrow(/its recorded repository ends at [0-9a-f]{12}, its record at [0-9a-f]{12}/);
    expect(asked).toEqual([]);
  });

  it('wants a reason, a finished run and the merge batch of that run', async () => {
    const c = await copy();
    const run = await loadRun(c.runs, RUN);

    await expect(again(c, { why: ' ' })).rejects.toThrow(/why the check was wrong/);
    await expect(again(c, { mergeBatch: 'other' })).rejects.toThrow(/did not hand over merge batch other, but tiny-merge/);
    await expect(again(c, { run: { ...run, meta: { ...run.meta, status: 'interrupted' } } })).rejects.toThrow(/not finished/);
  });
});
