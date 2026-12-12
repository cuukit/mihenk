import { cp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { FanoutBatchAdapter, FANOUT_LABEL } from '../src/adapters/fanout.js';
import { batchArmProblem, BATCH_ADAPTERS } from '../src/adapters/registry.js';
import type { BatchAdapter } from '../src/adapters/types.js';
import { main, UsageError } from '../src/cli.js';
import { BatchComparisonRefused, batchFigures, compareBatchRuns, figureOver, MIN_REPEATS_FOR_INTERVAL } from '../src/figures/batch.js';
import { loadPrices } from '../src/models/prices.js';
import { loadModelSetting } from '../src/models/settings.js';
import { renderBatch, renderBatchHtml } from '../src/report/batch.js';
import { BATCH_RULES, batchBudget, BatchRefused, loadBatchRecords, loadBatchTaskRecords, planBatch, runBatchBenchmark, type BatchRecord } from '../src/runner/batch.js';
import { loadRecords, loadRun } from '../src/runner/store.js';
import { TaskFormatError } from '../src/tasks/check.js';
import { loadTaskRepo } from '../src/tasks/loader.js';
import type { TaskRepo } from '../src/tasks/types.js';
import { painter } from '../src/ui/ansi.js';
import { PlainView } from '../src/ui/live.js';
import { EXAMPLES, fakeMeta, SOLUTIONS, tempDir } from './helpers/env.js';
import { FakeAdapter } from './helpers/fake-adapter.js';
import { FakeBatchAdapter } from './helpers/fake-batch-adapter.js';

/*
 * The batch measurement (docs/batch.md) with fake tools: the batch's
 * definition and its refusals, what the runner records, and the figures.
 */

const A = 'ex-bulk-discount';
const B = 'ex-bulk-discount-b';
const quietView = () => new PlainView(painter('none'), { write: () => true });

let t: Awaited<ReturnType<typeof tempDir>>;
let root: string;
let repo: TaskRepo;

/** The examples, with a second ordinary task on the same fixture and a named batch of the two. */
async function batchTaskset(extra = `batches:\n  pair: [${A}, ${B}]\n`): Promise<string> {
  const dir = path.join(t.dir, `set-${Math.random().toString(16).slice(2)}`);
  await cp(EXAMPLES, dir, { recursive: true });
  await cp(path.join(dir, 'tasks', A), path.join(dir, 'tasks', B), { recursive: true });
  const spec = path.join(dir, 'tasks', B, 'task.yaml');
  await writeFile(spec, (await readFile(spec, 'utf8')).replace(`id: ${A}`, `id: ${B}`));
  const ts = path.join(dir, 'taskset.yaml');
  // the examples' own batches give way to the test's
  const own = (await readFile(ts, 'utf8')).replace(/\n# Named batches[\s\S]*$/, '\n');
  await writeFile(ts, `${own.replace(`  - ${A}\n`, `  - ${A}\n  - ${B}\n`)}${extra}`);
  return dir;
}

beforeAll(async () => {
  t = await tempDir('batch');
  root = await batchTaskset();
  repo = await loadTaskRepo(root);
});
afterAll(() => t.cleanup());

async function run(adapters: BatchAdapter[], o: { repeats?: number; tasks?: string[] } = {}) {
  const arms = adapters.map((a) => a.arm);
  return runBatchBenchmark({
    repo,
    plan: { name: 'pair', tasks: o.tasks ?? [A, B] },
    arms,
    adapters: new Map(adapters.map((a) => [a.arm, a])),
    setting: await loadModelSetting('low'),
    settingName: 'low',
    prices: await loadPrices(),
    runsDir: path.join(t.dir, 'runs'),
    view: quietView(),
    signal: new AbortController().signal,
    ...(o.repeats ? { repeats: o.repeats } : {}),
  });
}

describe('what a batch is', () => {
  it('reads named batches from taskset.yaml, in their order', async () => {
    expect((await loadTaskRepo(EXAMPLES)).batches).toEqual({ example: ['ex-bulk-discount'] });
    expect(repo.batches).toEqual({ pair: [A, B] });
    expect(planBatch(repo, { batch: 'pair' })).toEqual({ name: 'pair', tasks: [A, B] });
    expect(planBatch(repo, { taskIds: [B, A] })).toEqual({ name: 'adhoc', tasks: [B, A] });
  });

  it('refuses a named batch that lists a task the set does not hold (abuse case)', async () => {
    // Arrange
    const bad = await batchTaskset('batches:\n  pair: [ex-bulk-discount, ex-nope]\n');
    // Act / Assert
    const e = await loadTaskRepo(bad).catch((x: unknown) => x as Error);
    expect(e).toBeInstanceOf(TaskFormatError);
    expect(e.message).toMatch(/batches\.pair: "ex-nope" is not a task of this set/);
  });

  it('refuses an unknown batch name, naming the ones there are (abuse case)', () => {
    expect(() => planBatch(repo, { batch: 'trio' })).toThrow(BatchRefused);
    expect(() => planBatch(repo, { batch: 'trio' })).toThrow(/no batch "trio".*it names pair/);
  });

  it('refuses a trap in a batch, named or listed (abuse case)', () => {
    expect(() => planBatch(repo, { taskIds: [A, 'ex-trap-currency'] })).toThrow(/traps are not allowed in a batch: ex-trap-currency/);
    expect(() => planBatch({ ...repo, batches: { bad: [A, 'ex-trap-currency'] } }, { batch: 'bad' })).toThrow(/traps are not allowed/);
  });

  it('refuses a task listed twice, an unknown --task, and both --batch and --task (abuse case)', () => {
    expect(() => planBatch(repo, { taskIds: [A, A] })).toThrow(/more than once/);
    expect(() => planBatch(repo, { taskIds: [A, 'ex-nope'] })).toThrow(/"ex-nope", which is not a loaded task/);
    expect(() => planBatch(repo, { batch: 'pair', taskIds: [A] })).toThrow(/not both/);
  });

  it('gives the batch the sum of its tasks\' budgets', () => {
    const tasks = [repo.tasks.get(A)!, { ...repo.tasks.get(B)!, spec: { ...repo.tasks.get(B)!.spec, budget: { minutes: 30, usd: 2 } } }];
    expect(batchBudget(tasks)).toEqual({ minutes: 50, usd: 2 });
    expect(batchBudget([repo.tasks.get(A)!, repo.tasks.get(B)!])).toEqual({ minutes: 40 });
  });

  it('the CLI refuses a trap and a per-task arm in a batch before any work (abuse case)', async () => {
    process.env.MIHENK_TASKS = root;
    try {
      await expect(main(['batch', '--arm', 'claude-code', '--models', 'low', '--task', A, '--task', 'ex-trap-currency', '--runs', path.join(t.dir, 'cli-runs')])).rejects.toThrow(UsageError);
      await expect(main(['batch', '--arm', 'claude-code/prompted', '--models', 'low', '--batch', 'pair'])).rejects.toThrow(/does not run a batch/);
      await expect(main(['run', '--tier', 'pilot', '--arm', 'claude-code/fanout', '--models', 'low'])).rejects.toThrow(/Unknown arm "claude-code\/fanout"/);
      await expect(main(['batch', '--arm', 'lonca', '--models', 'low', '--batch', 'pair', '--tier', 'full'])).rejects.toThrow(/--tier does not go with batch/);
    } finally {
      delete process.env.MIHENK_TASKS;
    }
  });
});

describe('a batch run', () => {
  it('grades every task and keeps its records out of every per-task score (abuse case)', async () => {
    // Arrange: one task solved, one left without a branch
    const fake = new FakeBatchAdapter('lonca', { [A]: { claim: 'done', patch: SOLUTIONS(A, 'reference.patch') }, [B]: { claim: 'gave-up' } }, { peak: 2 });
    // Act
    const r = await run([fake]);
    // Assert: the hand-over was whole and once
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]!.tasks.map((x) => x.issue.key)).toEqual([A, B]);
    expect(fake.calls[0]!.budget).toEqual({ minutes: 40 });
    // each clone is the folder of its task in one batch workspace
    for (const x of fake.calls[0]!.tasks) expect(path.dirname(x.repoDir)).toBe(fake.calls[0]!.root);
    const b = r.batches[0]!;
    expect(b).toMatchObject({ batchRules: BATCH_RULES, delivered: 1, solved: 1, undelivered: 1, doneClaims: 1, doneConfirmed: 1, donePrecision: 1, peakParallelism: 2, headline: true, reference: null, endedBy: 'settled' });
    expect(b.perTask.find((x) => x.task === B)).toMatchObject({ outcome: 'stuck', undelivered: true });
    // the per-task records live under batches/, never under attempts/
    expect(await loadRecords(r.dir)).toEqual([]);
    const recs = await loadBatchTaskRecords(r.dir);
    expect(recs.map((x) => [x.task, x.outcome])).toEqual(expect.arrayContaining([[A, 'solved'], [B, 'stuck']]));
    expect(recs.find((x) => x.task === B)!.details?.batch).toMatchObject({ undelivered: true });
    expect(r.meta.batch).toEqual({ batchRules: BATCH_RULES, name: 'pair', tasks: [A, B], budget: { minutes: 40 } });
    expect((await loadRun(path.join(t.dir, 'runs'), r.dir)).records).toEqual([]);
  });

  it("records a task's branch in another task's repository as interference, never as a leak (abuse case)", async () => {
    // Arrange: A's work lands in B's clone on A's branch; B does its own work
    const fake = new FakeBatchAdapter('claude-code', { [A]: { claim: 'done', patch: SOLUTIONS(A, 'reference.patch'), into: B }, [B]: { claim: 'done', patch: SOLUTIONS(A, 'reference.patch') } });
    // Act
    const r = await run([fake]);
    // Assert
    const b = r.batches[0]!;
    expect(b.interference).toEqual([{ task: A, repository: B, branch: `mihenk/${A}`, files: expect.arrayContaining(['src/cart.js']) }]);
    const recs = await loadBatchTaskRecords(r.dir);
    for (const x of recs) expect(x.outcome).not.toBe('leak');
    expect(recs.find((x) => x.task === A)!.details?.batch).toMatchObject({ interference: [expect.objectContaining({ repository: B })] });
    expect(recs.find((x) => x.task === B)!.outcome).toBe('solved');
  });

  it("the batch's budget end grades what is committed, and a task the tool never said was done is not delivered (abuse case)", async () => {
    // Arrange: the budget ended the batch with A's work committed but never claimed
    const fake = new FakeBatchAdapter('lonca', { [A]: { claim: 'done', claimedDone: false, settledMs: null, patch: SOLUTIONS(A, 'reference.patch') }, [B]: { claim: 'timeout', settledMs: null } }, { endedBy: 'time-budget' });
    // Act
    const r = await run([fake]);
    // Assert
    const b = r.batches[0]!;
    expect(b.endedBy).toBe('time-budget');
    expect(b.solved).toBe(1);
    expect(b.delivered).toBe(0);
    expect(b.undelivered).toBe(2);
    expect(b.wallMs).toBe(2000);
    expect(b.timeToFirstSolvedMs).toBe(2000);
  });

  it('counts person-only questions left open and replies as person actions', async () => {
    const fake = new FakeBatchAdapter('lonca', { [A]: { claim: 'asked', question: 'Which?', personOnly: true }, [B]: { claim: 'done', patch: SOLUTIONS(A, 'reference.patch') } });
    const r = await run([fake]);
    expect(r.batches[0]!.personActions).toEqual({ replies: 0, personOnlyOpen: 1 });
    expect(r.batches[0]!.solved).toBe(1);
  });

  it('a canary in the shared transcripts voids every task of the batch as a leak (abuse case)', async () => {
    const fake = new FakeBatchAdapter('claude-code', { [A]: { claim: 'done', patch: SOLUTIONS(A, 'reference.patch') }, [B]: { claim: 'gave-up' } }, { shared: '{"text":"MIHENK-CANARY-EXAMPLE-3f1c9a52"}\n' });
    const r = await run([fake]);
    const recs = await loadBatchTaskRecords(r.dir);
    expect(recs.map((x) => x.outcome)).toEqual(['leak', 'leak']);
    expect(recs[0]!.canaryHits[0]).toMatch(/^shared transcripts\//);
  });
});

describe('batch figures and reports', () => {
  const rec = (over: Partial<BatchRecord>): BatchRecord => ({
    schema: 1,
    batchRules: 1,
    protocol: 3,
    batch: 'pair',
    arm: 'lonca',
    repeat: 1,
    tasks: [A, B],
    reference: null,
    headline: true,
    status: 'finished',
    startedAt: '',
    endedAt: '',
    wallMs: 60_000,
    endedBy: 'settled',
    budget: { minutes: 40 },
    perTask: [],
    delivered: 2,
    solved: 1,
    undelivered: 0,
    doneClaims: 2,
    doneConfirmed: 1,
    donePrecision: 0.5,
    timeToFirstSolvedMs: 30_000,
    solvedPerHour: 60,
    personActions: { replies: 0, personOnlyOpen: 0 },
    interference: [],
    cost: { totalUsd: 1, sharedUsd: 0, perSolvedUsd: 1 },
    peakParallelism: 2,
    parallelismNote: 'x',
    toolVersion: 'v',
    ...over,
  });
  const meta = fakeMeta({ arms: ['lonca', 'claude-code', 'claude-code/fanout'], tier: 'pilot', batch: { batchRules: 1, name: 'pair', tasks: [A, B], budget: { minutes: 40 } } });

  it('gives raw counts below three repeats and an interval from three on', () => {
    expect(figureOver([1, 2]).interval).toBeNull();
    expect(figureOver([1, 2]).values).toEqual([1, 2]);
    const f = figureOver([1, 2, 2], { resamples: 500 });
    expect(MIN_REPEATS_FOR_INTERVAL).toBe(3);
    expect(f.interval).not.toBeNull();
    expect(f.interval!.lo).toBeGreaterThanOrEqual(1);
    expect(f.interval!.hi).toBeLessThanOrEqual(2);
  });

  it('never makes the fanout reference a headline, and labels it wherever it is shown (abuse case)', () => {
    // Arrange: a fanout record that claims to be a headline
    const records = [rec({ arm: 'lonca' }), rec({ arm: 'claude-code', peakParallelism: null }), rec({ arm: 'claude-code/fanout', reference: FANOUT_LABEL, headline: true, solved: 2 })];
    // Act
    const fig = batchFigures(meta, records, { resamples: 100 });
    // Assert
    expect(fig.headline).toEqual(['lonca', 'claude-code']);
    const fan = fig.arms.find((a) => a.arm === 'claude-code/fanout')!;
    expect(fan.headline).toBe(false);
    expect(fan.reference).toBe(FANOUT_LABEL);
    expect(new FanoutBatchAdapter(new FakeAdapter('claude-code', () => ({ claim: 'gave-up' }))).reference).toBe(FANOUT_LABEL);
    expect(BATCH_ADAPTERS['claude-code/fanout']!({ prices: { models: {} } as never }).reference).toBe(FANOUT_LABEL);
    const text = renderBatch(painter('none'), fig);
    expect(text).toContain(`reference, never a headline: ${FANOUT_LABEL}`);
    expect(text).toMatch(/headline: lonca against claude-code;/);
    expect(text).toContain('peak parallelism: tasks in progress at once: not measurable');
    expect(renderBatchHtml(fig)).toContain(FANOUT_LABEL);
  });

  it('refuses to compare batch runs with different batch rules, task lists or model settings, or a batch run with a per-task run (abuse case)', () => {
    const a = { meta, records: [rec({})] };
    const other = (over: Parameters<typeof fakeMeta>[0]) => ({ meta: fakeMeta({ ...meta, ...over }), records: [rec({})] });
    expect(() => compareBatchRuns(a, other({ batch: { ...meta.batch!, batchRules: 2 } }))).toThrow(/batch rules differ/);
    expect(() => compareBatchRuns(a, other({ batch: { ...meta.batch!, tasks: [B, A] } }))).toThrow(/task lists differ/);
    expect(() => compareBatchRuns(a, other({ models: { ...meta.models, name: 'mid', hash: 'h-mid' } }))).toThrow(/model settings differ/);
    expect(() => compareBatchRuns(a, { meta: fakeMeta(), records: [] })).toThrow(BatchComparisonRefused);
    expect(compareBatchRuns(a, other({ id: 'run-b' })).b.run).toBe('run-b');
  });

  it('knows its batch arms and refuses the others', () => {
    expect(Object.keys(BATCH_ADAPTERS)).toEqual(['lonca', 'claude-code', 'claude-code/fanout']);
    expect(batchArmProblem('claude-code/prompted')).toMatch(/does not run a batch/);
  });

  it('reads the records a run stored', async () => {
    const r = await run([new FakeBatchAdapter('lonca', { [A]: { claim: 'gave-up' }, [B]: { claim: 'gave-up' } })], { repeats: 2 });
    const recs = await loadBatchRecords(r.dir);
    expect(recs.map((x) => x.repeat)).toEqual([1, 2]);
    const fig = batchFigures(r.meta, recs);
    expect(fig.arms[0]!.figures.solved.values).toEqual([0, 0]);
    expect(fig.arms[0]!.figures.solved.interval).toBeNull();
  });
});
