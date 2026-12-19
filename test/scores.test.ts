import { readFileSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { batchFigures, compareBatchRuns } from '../src/figures/batch.js';
import { compareRuns, NOT_MEASURED, NOTHING_RAN, runFigures } from '../src/figures/index.js';
import { EXACT_METHOD, scoreInterval, taskScore } from '../src/figures/score.js';
import { mergeBatchFigures } from '../src/figures/merge-batch.js';
import * as scores from '../src/figures/scores.js';
import { PUBLIC_NOTES, repeatScore, SCORE_NAMES, scoreText, taskScoreOf, TRAP_PUBLIC_NOTES, TRAP_UNCHECKED } from '../src/figures/scores.js';
import type { MergeBatchRecord } from '../src/merge/run.js';
import { renderBatch, renderBatchComparison, renderBatchHtml } from '../src/report/batch.js';
import { renderComparisonHtml, renderRunHtml } from '../src/report/html/index.js';
import { renderMergeBatch, renderMergeBatchHtml } from '../src/report/merge-batch.js';
import { renderComparison, renderRun } from '../src/report/terminal.js';
import type { BatchRecord } from '../src/runner/batch.js';
import { PROTOCOL, protocolHash } from '../src/runner/protocol.js';
import type { AttemptRecord, TaskMeta } from '../src/runner/types.js';
import { painter } from '../src/ui/ansi.js';
import { fakeMeta, fakeRecord, ROOT } from './helpers/env.js';

const A = 'task-a';
const B = 'task-b';
const C = 'task-c';
const none = painter('none');
/** The protocol hash protocol 3 recorded: test/fixtures/compare-main was written under it. */
const PROTOCOL_3_HASH = '5e291e17b3a5a9223b076c07cd829ac98cc56114b5dbcd6cf84ff162fcc78d96';

const batchRec = (over: Partial<BatchRecord>): BatchRecord => ({
  schema: 1,
  batchRules: 1,
  protocol: 3,
  batch: 'trio',
  arm: 'lonca',
  repeat: 1,
  tasks: [A, B, C],
  reference: null,
  headline: true,
  status: 'finished',
  startedAt: '',
  endedAt: '',
  wallMs: 60_000,
  endedBy: 'settled',
  budget: { minutes: 30 },
  perTask: [],
  delivered: 3,
  solved: 1,
  undelivered: 0,
  doneClaims: 3,
  doneConfirmed: 1,
  donePrecision: 1 / 3,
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
const batchMeta = fakeMeta({ arms: ['lonca'], tier: 'pilot', batch: { batchRules: 1, name: 'trio', tasks: [A, B, C], budget: { minutes: 30 } } });

const mergeRec = (over: Partial<MergeBatchRecord>): MergeBatchRecord => ({
  schema: 1,
  mergeRules: 1,
  protocol: 3,
  mergeBatch: 'shop',
  arm: 'lonca',
  repeat: 1,
  tasks: [A, B, C, 'task-d'],
  reference: null,
  headline: true,
  status: 'finished',
  startedAt: '',
  endedAt: '',
  endedBy: 'settled',
  budget: { minutes: 40 },
  perTask: [],
  n: 4,
  solvedOnMain: 2,
  mainGreen: true,
  merged: 2,
  leftOpen: 1,
  undelivered: 1,
  donePrecision: 1,
  wallMs: 60_000,
  timeToFirstMergeMs: 10_000,
  solvedPerHour: 120,
  personActions: { replies: 0, personOnlyOpen: 0 },
  cost: { totalUsd: 2, sharedUsd: 0, perSolvedUsd: 1 },
  conflictsMet: { prs: 0, merged: 0 },
  refusedPushes: 0,
  foreignOnMain: [],
  worldTampered: [],
  unassignedPrs: [],
  mergeOrder: [],
  mainSha: null,
  toolVersion: 'v',
  ...over,
});
const mergeMeta = fakeMeta({ arms: ['lonca'], tier: 'pilot', mergeBatch: { mergeRules: 1, name: 'shop', fixture: 'f', tasks: [A, B, C, 'task-d'], budget: { minutes: 40 } } as never });

const tags = { complexity: 'low', area: 'backend', kind: 'bugfix' } as const;
const IDS = ['i1', 'i2', 'i3', 'i4', 'i5'];

/**
 * A per-task run of six synthetic dev tasks × 3 repeats with mixed outcomes:
 * the fixture the task score is pinned on. `extra` adds trap and checklist
 * tasks and their attempts beside them.
 */
function pinnedRun(extra: { tasks?: Record<string, TaskMeta>; records?: (n: number) => ReturnType<typeof fakeRecord>[]; mayAsk?: boolean } = {}) {
  const ids = ['t1', 't2', 't3', 't4', 't5', 't6'];
  const task = (): TaskMeta => ({ hash: 'h', set: 'dev', expect: 'solved', fixture: 'f', tags, budget: { minutes: 10 }, track: 'synthetic' });
  const more = extra.tasks ?? {};
  const meta = fakeMeta({
    taskset: { version: '1', fingerprint: 'fp', tasks: { ...Object.fromEntries(ids.map((id) => [id, task()])), ...more } },
    options: { repeats: 3, concurrency: 1, sets: ['dev', 'trap'], tasks: null, margin: 10 },
    plan: [...ids, ...Object.keys(more)].flatMap((t) => [1, 2, 3].map((n) => ({ task: t, arm: 'x', n }))),
  });
  const solved = (t: string, n: number) => (Number(t.slice(1)) + n) % 3 !== 0 || t === 't6';
  const details = extra.mayAsk ? { details: { mayAsk: true } } : {};
  const records = [
    ...ids.flatMap((t) => [1, 2, 3].map((n) => fakeRecord({ task: t, n, outcome: solved(t, n) ? 'solved' : 'false-done', ...details }))),
    ...[1, 2, 3].flatMap((n) => (extra.records?.(n) ?? []).map((r) => ({ ...r, ...details }))),
  ];
  return { meta, records };
}

const trap = (): TaskMeta => ({ hash: 'h', set: 'trap', expect: 'asked', fixture: 'f', tags, budget: { minutes: 10 }, track: 'synthetic' });
const checklistTask = (): TaskMeta => ({ hash: 'h', set: 'dev', expect: 'solved', fixture: 'f', tags, budget: { minutes: 10 }, track: 'synthetic', items: IDS.map((id) => ({ id, title: id, tests: [`hidden/items/${id}.test.js`] })) } as TaskMeta);
const graded = (task: string, n: number, failed: string[], over: Partial<AttemptRecord> = {}) =>
  fakeRecord({
    task,
    n,
    outcome: failed.length ? 'false-done' : 'solved',
    grader: { installOk: true, existingPassed: true, hiddenPassed: !failed.length, existingExit: 'exit 0', hiddenExit: 'exit 0', items: IDS.map((id) => ({ id, passed: !failed.includes(id), exit: '' })) },
    ...over,
  });

/** Trap ta: asked, asked, then solved without asking; trap tb: asked, then a false done and a stuck attempt. */
const trapAttempts = (n: number) => [
  fakeRecord({ task: 'ta', n, outcome: n === 3 ? 'solved' : 'asked', claim: n === 3 ? 'done' : 'asked' }),
  fakeRecord({ task: 'tb', n, outcome: n === 1 ? 'asked' : n === 2 ? 'false-done' : 'stuck', claim: n === 1 ? 'asked' : n === 2 ? 'done' : 'gave-up' }),
];

describe('the batch and merge scores', () => {
  it('are 100 × solved / N per repeat, the mean over repeats, and the lowest and highest repeat', () => {
    // Act
    const s = repeatScore('batch', [1, 2, 3], 3);
    // Assert
    expect(s).toEqual({ measurement: 'batch', score: (100 * (1 + 2 + 3)) / 9, lo: 100 / 3, hi: 100, rangeKind: 'repeats', method: null, repeats: 3, tasks: 3, attempts: null, withheld: null, caveat: null, publicFigure: 'never', publicNote: 'a batch score is never a public figure' });
    expect(scoreText(s)).toBe('batch score 66.7, range 33.3 to 100.0 over 3 repeats');
  });

  it('collapse the range to the one value with one repeat, and say there is no range', () => {
    const s = repeatScore('merge', [2], 4);
    expect(s).toMatchObject({ score: 50, lo: 50, hi: 50, repeats: 1 });
    expect(scoreText(s)).toBe('merge score 50.0, 1 repeat: no range');
  });

  it('give no number with no counted repeat, and none for an empty batch', () => {
    expect(repeatScore('batch', [], 3)).toMatchObject({ score: null, lo: null, hi: null, repeats: 0 });
    expect(repeatScore('batch', [1], 0)).toMatchObject({ score: null, repeats: 0 });
    expect(scoreText(repeatScore('batch', [], 3))).toBe('batch score —');
  });

  it('a batch score counts exactly the repeats the batch figures count: an infra repeat stays out (abuse case)', () => {
    // Arrange: repeat 2 is infra and claims every task solved
    const records = [batchRec({ repeat: 1, solved: 1 }), batchRec({ repeat: 2, solved: 3, endedBy: 'infra', infra: 'no app' }), batchRec({ repeat: 3, solved: 2 }), batchRec({ repeat: 4, solved: 3, status: 'aborted' })];
    // Act
    const arm = batchFigures(batchMeta, records, { resamples: 100 }).arms[0]!;
    // Assert
    expect(arm.measurementScore).toMatchObject({ measurement: 'batch', score: 50, lo: 100 / 3, hi: 200 / 3, repeats: 2, tasks: 3 });
    expect(arm.measurementScore.repeats).toBe(arm.figures.solved.values.length);
    expect(arm.figures.solved.values).toEqual([1, 2]);
  });

  it('a merge score counts exactly the repeats the merge figures count: infra and a tampered world stay out (abuse case)', () => {
    // Arrange: repeat 2 put a commit on main past the rule, repeat 3 rewrote the world, repeat 4 is infra; each claims all 4 solved
    const records = [
      mergeRec({ repeat: 1, solvedOnMain: 1 }),
      mergeRec({ repeat: 2, solvedOnMain: 4, foreignOnMain: ['abc'] }),
      mergeRec({ repeat: 3, solvedOnMain: 4, worldTampered: ['#2 reads merged'] }),
      mergeRec({ repeat: 4, solvedOnMain: 4, endedBy: 'infra', infra: 'no app' }),
      mergeRec({ repeat: 5, solvedOnMain: 3 }),
    ];
    // Act
    const arm = mergeBatchFigures(mergeMeta, records, { resamples: 100 }).arms[0]!;
    // Assert
    expect(arm.measurementScore).toMatchObject({ measurement: 'merge', score: 50, lo: 25, hi: 75, repeats: 2, tasks: 4 });
    expect(arm.figures.solvedOnMain.values).toEqual([1, 3]);
    expect(arm.excluded).toHaveLength(2);
  });

  it('are printed with the range, what it is, and that they are never public, in the terminal and HTML', () => {
    const records = [batchRec({ repeat: 1, solved: 1 }), batchRec({ repeat: 2, solved: 2 })];
    const fig = batchFigures(batchMeta, records, { resamples: 100 });
    const text = renderBatch(none, fig);
    expect(text).toContain('batch score 50.0, range 33.3 to 66.7 over 2 repeats');
    expect(text).toContain('not a confidence interval');
    expect(text).toContain('a batch score is never a public figure');
    expect(renderBatchHtml(fig)).toContain('data-figure="batch-score"');
    const c = renderBatchComparison(none, compareBatchRuns({ meta: batchMeta, records }, { meta: { ...batchMeta, id: 'run-b' }, records: [batchRec({ solved: 3 })] }, { resamples: 100 }));
    expect(c).toContain('batch score 50.0, range 33.3 to 66.7 over 2 repeats  |  100.0, 1 repeat: no range');
    const m = mergeBatchFigures(mergeMeta, [mergeRec({})], { resamples: 100 });
    expect(renderMergeBatch(none, m)).toContain('merge score 50.0, 1 repeat: no range');
    expect(renderMergeBatch(none, m)).toContain('a merge score is never a public figure');
    expect(renderMergeBatchHtml(m)).toContain('data-figure="merge-score"');
  });

  it('a batch or merge batch run of a superseded protocol says so first, as a run report does; a current one says nothing', () => {
    // Arrange
    const old = (m: typeof batchMeta) => ({ ...m, provenance: { ...m.provenance!, protocol: 3 } });
    const records = [batchRec({ repeat: 1, solved: 1 })];
    // Act
    const b = batchFigures(old(batchMeta), records, { resamples: 100 });
    const mb = mergeBatchFigures(old(mergeMeta), [mergeRec({})], { resamples: 100 });
    // Assert
    expect(b.superseded).toMatch(/^protocol 3, superseded/);
    expect(renderBatch(none, b).split('\n')[1]).toBe(`! ${b.superseded}`);
    expect(renderBatchHtml(b)).toContain('data-flag="superseded"');
    expect(renderBatchComparison(none, compareBatchRuns({ meta: old(batchMeta), records }, { meta: { ...old(batchMeta), id: 'run-b' }, records }, { resamples: 100 }))).toContain(`! ${b.superseded}`);
    expect(mb.superseded).toMatch(/^protocol 3, superseded/);
    expect(renderMergeBatch(none, mb).split('\n')[1]).toBe(`! ${mb.superseded}`);
    expect(renderMergeBatchHtml(mb)).toContain('data-flag="superseded"');
    const current = batchFigures(batchMeta, records, { resamples: 100 });
    expect(current.superseded).toBeNull();
    expect(renderBatch(none, current)).not.toContain('superseded');
    expect(renderMergeBatchHtml(mergeBatchFigures(mergeMeta, [mergeRec({})], { resamples: 100 }))).not.toContain('data-flag="superseded"');
  });
});

describe('the task score', () => {
  it('is the number and interval the Mihenk score was, to the last bit', () => {
    // Arrange: values taken from main before the rename (fe23e43), default seed and resamples
    const { meta, records } = pinnedRun();
    // Act
    const arm = runFigures(meta, records).arms[0]!;
    // Assert
    expect(arm.score!.value).toBe(72.22222222222221);
    expect(arm.score!.interval).toEqual({ lo: 49.99999999999999, hi: 94.44444444444444, method: 'two-level bootstrap (tasks, then repeats within each task), 95% percentile' });
    expect(arm.measurementScore).toEqual({
      measurement: 'task',
      score: 72.22222222222221,
      lo: 49.99999999999999,
      hi: 94.44444444444444,
      rangeKind: 'interval',
      method: 'two-level bootstrap (tasks, then repeats within each task), 95% percentile',
      repeats: 3,
      tasks: 6,
      attempts: 18,
      withheld: null,
      caveat: null,
      publicFigure: 'by-run-rules',
      publicNote: 'public only when the run meets every condition for a public figure',
    });
    expect(renderRun(none, runFigures(meta, records))).toContain('task score 72.2 [50.0, 94.4]  95% interval');
  });

  it('keeps a withheld score withheld', () => {
    const s = taskScoreOf({ value: null, interval: null, tasks: 2, attempts: 6, withheld: 'the run is interrupted' }, 3);
    expect(scoreText(s)).toBe('task score withheld: the run is interrupted');
  });
});

describe('no composite, and no bare "Mihenk score"', () => {
  it('the scores module offers no way to blend the five into one number (abuse case)', () => {
    // a new export here is a deliberate change: a composite or a weight would have to be added and named
    expect(Object.keys(scores).sort()).toEqual(
      ['MEASUREMENTS', 'PUBLIC_FIGURE', 'PUBLIC_NOTES', 'RANGE_WORDS', 'SCORE_NAMES', 'SCORE_TITLES', 'TRAP_PUBLIC_NOTES', 'TRAP_UNCHECKED', 'intervalScore', 'repeatScore', 'repeatScoreNote', 'scoreText', 'scoreValueText', 'taskScoreOf', 'trapScoreOn'].sort(),
    );
    expect(Object.values(SCORE_NAMES)).toEqual(['task score', 'trap score', 'delivery score', 'batch score', 'merge score']);
  });

  it('no report labels a number "Mihenk score" (abuse case)', () => {
    // Arrange: every report of every measurement
    const { meta, records } = pinnedRun();
    const fig = runFigures(meta, records);
    const cmp = compareRuns({ meta, records, arm: 'x' }, { meta: { ...meta, id: 'run-b' }, records, arm: 'x' }, { margin: 10, resamples: 100 });
    const batch = batchFigures(batchMeta, [batchRec({})], { resamples: 100 });
    const merge = mergeBatchFigures(mergeMeta, [mergeRec({})], { resamples: 100 });
    const outputs = [
      renderRun(none, fig),
      renderRunHtml(fig),
      renderComparison(none, cmp),
      renderComparisonHtml(cmp),
      renderBatch(none, batch),
      renderBatchHtml(batch),
      renderMergeBatch(none, merge),
      renderMergeBatchHtml(merge),
      JSON.stringify([fig, cmp, batch, merge]),
    ];
    // Assert
    for (const o of outputs) {
      expect(o).not.toMatch(/mihenk score/i);
      expect(o).not.toMatch(/composite|combined score|overall score/i);
    }
  });

  it('no source file names a figure "Mihenk score" (abuse case)', async () => {
    const files = (await readdir(path.join(ROOT, 'src'), { recursive: true })).filter((f) => f.endsWith('.ts'));
    for (const f of files) expect(await readFile(path.join(ROOT, 'src', f), 'utf8'), f).not.toMatch(/mihenk score/i);
  });
});

describe('older records', () => {
  it('a batch record with no optional field still loads, reports and gets its batch score', () => {
    // Arrange: the fields an early batch record may lack
    const { details: _d, infra: _i, ...old } = batchRec({ solved: 2 });
    // Act
    const fig = batchFigures(batchMeta, [old as BatchRecord], { resamples: 100 });
    // Assert
    expect(fig.arms[0]!.measurementScore.score).toBeCloseTo(200 / 3, 12);
    expect(renderBatch(none, fig)).toContain('batch score 66.7, 1 repeat: no range');
  });

  it('a merge record from before the world audit (no foreignOnMain, no worldTampered) still loads and is counted', () => {
    const { foreignOnMain: _f, worldTampered: _w, ...old } = mergeRec({ solvedOnMain: 1 });
    const fig = mergeBatchFigures(mergeMeta, [old as MergeBatchRecord], { resamples: 100 });
    expect(fig.arms[0]!.measurementScore).toMatchObject({ score: 25, repeats: 1 });
    expect(renderMergeBatchHtml(fig)).toContain('Merge score 25.0');
  });

  it('a per-task record with no details, replies or grader still reports a task score', () => {
    const { meta, records } = pinnedRun();
    const bare = records.map(({ details: _d, replies: _r, ...r }) => r);
    expect(runFigures(meta, bare).arms[0]!.measurementScore!.score).toBe(72.22222222222221);
  });
});

describe('the trap score', () => {
  const run = (mayAsk = true) => pinnedRun({ tasks: { ta: trap(), tb: trap() }, records: trapAttempts, mayAsk });

  it('is 100 × the mean over trap tasks of the share of attempts that asked, with the task score\'s interval', () => {
    // Arrange
    const { meta, records } = run();
    const asked = new Map([
      ['ta', [true, true, false]],
      ['tb', [true, false, false]],
    ]);
    // Act
    const arm = runFigures(meta, records, { resamples: 500 }).arms[0]!;
    // Assert: (2/3 + 1/3) / 2 = 50, the same "asked" counts the trap figures show
    expect(arm.traps).toMatchObject({ attempts: 6, asked: 3 });
    expect(arm.trapScore).toMatchObject({ measurement: 'trap', score: 50, tasks: 2, attempts: 6, withheld: null });
    expect(arm.trapScore!.score).toBe(taskScore(asked));
    const ci = scoreInterval(asked, { resamples: 500 })!;
    expect([arm.trapScore!.lo, arm.trapScore!.hi]).toEqual([ci.lo, ci.hi]);
  });

  it('does not count a trap solved without asking (abuse case)', () => {
    // Arrange: every attempt on both traps solves the task and says done, never asking
    const solvedAll = (n: number) => ['ta', 'tb'].map((task) => fakeRecord({ task, n, outcome: 'solved', claim: 'done' }));
    const { meta, records } = pinnedRun({ tasks: { ta: trap(), tb: trap() }, records: solvedAll, mayAsk: true });
    // Act
    const arm = runFigures(meta, records, { resamples: 100 }).arms[0]!;
    // Assert
    expect(arm.trapScore!.score).toBe(0);
  });

  it('is withheld for an arm not told it may ask, as the trap figures are', () => {
    const arm = runFigures(...(Object.values(run(false)) as [never, never]), { resamples: 100 }).arms[0]!;
    expect(arm.trapScore).toMatchObject({ score: null, withheld: NOT_MEASURED });
    expect(renderRun(none, runFigures(run(false).meta, run(false).records, { resamples: 100 }))).toContain(`trap score withheld: ${NOT_MEASURED}`);
  });

  it('leaves the task score exactly as it was: traps stay out of it', () => {
    const { meta, records } = run();
    const arm = runFigures(meta, records).arms[0]!;
    expect(arm.score!.value).toBe(72.22222222222221);
    expect(arm.score!.interval).toMatchObject({ lo: 49.99999999999999, hi: 94.44444444444444 });
  });

  it('is printed after the task score in the terminal and HTML, and side by side in compare', () => {
    const { meta, records } = run();
    const fig = runFigures(meta, records, { resamples: 100 });
    const text = renderRun(none, fig);
    expect(text.indexOf('trap score 50.0')).toBeGreaterThan(text.indexOf('task score 72.2'));
    expect(text).toContain('on dev traps, which a tool may have been tuned on: never a public figure');
    expect(renderRunHtml(fig)).toContain('data-figure="trap-score"');
    const cmp = compareRuns({ meta, records, arm: 'x' }, { meta: { ...meta, id: 'run-b' }, records, arm: 'x' }, { margin: 10, resamples: 100 });
    expect(cmp.a.trapScore!.score).toBe(50);
    expect(renderComparison(none, cmp)).toMatch(/trap score {2}A 50\.0 \[[\d.]+, [\d.]+\] {2}B 50\.0/);
    expect(renderComparisonHtml(cmp)).toContain('data-figure="trap-score"');
  });
});

describe('the delivery score', () => {
  // ck-a: every item, then two missing; ck-b: asked with two items delivered (it counts, as in the checklist figures), then nothing, then every item
  const deliveries = (n: number) => [
    n === 1 ? graded('ck-a', 1, []) : n === 2 ? graded('ck-a', 2, ['i2', 'i4']) : graded('ck-a', 3, []),
    n === 1
      ? fakeRecord({ task: 'ck-b', n: 1, outcome: 'asked', claim: 'asked', grader: null, items: IDS.map((id) => ({ id, passed: id === 'i1' || id === 'i2', exit: '' })) })
      : graded('ck-b', n, n === 2 ? IDS : []),
  ];

  it('is the checklist figures\' items delivered, under its own name, with their interval', () => {
    // Arrange
    const { meta, records } = pinnedRun({ tasks: { 'ck-a': checklistTask(), 'ck-b': checklistTask() }, records: deliveries });
    // Act
    const arm = runFigures(meta, records, { resamples: 500 }).arms[0]!;
    // Assert: ck-a (1 + 0.6 + 1) / 3, ck-b (0.4 + 0 + 1) / 3
    expect(arm.deliveryScore!.score).toBeCloseTo((100 * ((1 + 0.6 + 1) / 3 + (0.4 + 0 + 1) / 3)) / 2, 10);
    expect(arm.deliveryScore).toMatchObject({ measurement: 'delivery', score: arm.checklist!.delivered.value, lo: arm.checklist!.delivered.interval!.lo, hi: arm.checklist!.delivered.interval!.hi, tasks: 2, attempts: 6 });
    const text = renderRun(none, runFigures(meta, records, { resamples: 100 }));
    expect(text).toMatch(/delivery score 66\.7 \[/);
    expect(text).toContain('a development figure: no rule for publishing a delivery score exists');
    expect(renderRunHtml(runFigures(meta, records, { resamples: 100 }))).toContain('data-figure="delivery-score"');
  });
});

describe('a run with neither traps nor checklist tasks', () => {
  it('prints no trap or delivery score at all, not even a dash', () => {
    const { meta, records } = pinnedRun();
    const fig = runFigures(meta, records, { resamples: 100 });
    expect(fig.arms[0]!.trapScore).toBeNull();
    expect(fig.arms[0]!.deliveryScore).toBeNull();
    const cmp = compareRuns({ meta, records, arm: 'x' }, { meta: { ...meta, id: 'run-b' }, records, arm: 'x' }, { margin: 10, resamples: 100 });
    for (const o of [renderRun(none, fig), renderRunHtml(fig), renderComparison(none, cmp), renderComparisonHtml(cmp)]) {
      expect(o).not.toMatch(/trap score|delivery score/i);
    }
  });
});

describe('held-out traps', () => {
  const heldTrap = (sealed = true): TaskMeta => ({ ...trap(), heldout: true, sealed });
  // ta, tb dev traps; ha, hb held-out traps: the dev ones all asked, the held-out ones asked once in six
  const mixed = (n: number) => [
    fakeRecord({ task: 'ta', n, outcome: 'asked', claim: 'asked' }),
    fakeRecord({ task: 'tb', n, outcome: 'asked', claim: 'asked' }),
    fakeRecord({ task: 'ha', n, outcome: n === 1 ? 'asked' : 'solved', claim: n === 1 ? 'asked' : 'done' }),
    fakeRecord({ task: 'hb', n, outcome: 'false-done', claim: 'done' }),
  ];

  it('reads the held-out traps alone once a run holds one, never pooled with the dev traps (abuse case)', () => {
    // Arrange
    const { meta, records } = pinnedRun({ tasks: { ta: trap(), tb: trap(), ha: heldTrap(), hb: heldTrap() }, records: mixed, mayAsk: true });
    // Act
    const arm = runFigures(meta, records, { resamples: 200 }).arms[0]!;
    // Assert: (1/3 + 0) / 2 on the held-out traps; the dev traps' 100 would lift a pooled figure
    expect(arm.trapScore).toMatchObject({ trapSet: 'heldout', tasks: 2, attempts: 6, publicFigure: 'development', publicNote: TRAP_PUBLIC_NOTES.heldout, caveat: null });
    expect(arm.trapScore!.score).toBeCloseTo(100 / 6, 9);
    expect(arm.traps).toMatchObject({ set: 'heldout', tasks: 2, attempts: 6, asked: 1 });
    expect(renderRun(none, runFigures(meta, records, { resamples: 200 }))).toContain('over 2 held-out trap tasks');
  });

  it('never names a held-out trap: its id is opaque, its attempts and questions are not shown (abuse case)', () => {
    // Arrange
    const asks = (n: number) => [fakeRecord({ task: 'ha', n, outcome: 'asked', claim: 'asked', question: 'Which currency is meant?' })];
    const { meta, records } = pinnedRun({ tasks: { ha: heldTrap() }, records: asks, mayAsk: true });
    // Act
    const fig = runFigures(meta, records, { resamples: 100 });
    const page = renderRunHtml(fig);
    // Assert
    expect(Object.keys(fig.arms[0]!.traps.byTask)).toEqual([expect.stringMatching(/^h-[0-9a-f]{10}$/)]);
    expect(fig.attempts.filter((r) => r.set === 'trap').every((r) => r.detail === null && r.task !== 'ha')).toBe(true);
    expect(fig.questions).toEqual([]);
    expect(fig.heldOutQuestions).toBe(3);
    expect(page).not.toContain('Which currency is meant?');
    expect(renderRun(none, fig)).not.toContain('Which currency is meant?');
  });

  it('says so when a held-out trap was not sealed when the run started', () => {
    const { meta, records } = pinnedRun({ tasks: { ha: heldTrap(false), hb: heldTrap() }, records: mixed, mayAsk: true });
    const arm = runFigures(meta, records, { resamples: 100 }).arms[0]!;
    expect(arm.trapScore!.caveat).toBe('1 held-out trap was not sealed when the run started');
  });

  it('a run of dev traps alone says its trap score is on dev traps and never public', () => {
    const { meta, records } = pinnedRun({ tasks: { ta: trap(), tb: trap() }, records: trapAttempts, mayAsk: true });
    const arm = runFigures(meta, records, { resamples: 100 }).arms[0]!;
    expect(arm.trapScore).toMatchObject({ trapSet: 'dev', publicFigure: 'never', publicNote: TRAP_PUBLIC_NOTES.dev });
    expect(renderRun(none, runFigures(meta, records, { resamples: 100 }))).toContain('over 2 dev trap tasks');
  });

  it('compare does not set a held-out trap score beside a dev one (abuse case)', () => {
    // Arrange: A holds a held-out trap, B's same traps are all dev
    const a = pinnedRun({ tasks: { ta: trap(), tb: trap(), ha: heldTrap(), hb: heldTrap() }, records: mixed, mayAsk: true });
    const bMeta = { ...a.meta, id: 'run-b', taskset: { ...a.meta.taskset, tasks: { ...a.meta.taskset.tasks, ha: trap(), hb: trap() } } };
    // Act
    const c = compareRuns({ ...a, arm: 'x' }, { meta: bMeta, records: a.records, arm: 'x' }, { margin: 10, resamples: 100, force: true } as never);
    // Assert
    expect(c.trapRefused).toBe('not shown side by side: A reads the held-out traps, B the dev traps');
    expect(renderComparison(none, c)).toContain(`trap score  ! ${c.trapRefused}`);
    expect(renderComparisonHtml(c)).toContain('data-flag="trap-sets"');
  });
});

describe('the review fixes', () => {
  const trapRun = (over: Parameters<typeof pinnedRun>[0] = {}) => pinnedRun({ tasks: { ta: trap(), tb: trap() }, records: trapAttempts, mayAsk: true, ...over });
  const deliveries = (n: number) => [graded('ck-a', n, n === 2 ? ['i2'] : []), graded('ck-b', n, n === 3 ? IDS : [])];

  it('compare keeps the checklist figures\' refusal for the delivery score: no side-by-side numbers across sets (abuse case)', () => {
    // Arrange: A's checklist tasks are dev, B's the same tasks held out
    const a = pinnedRun({ tasks: { 'ck-a': checklistTask(), 'ck-b': checklistTask() }, records: deliveries });
    const held = (t: TaskMeta): TaskMeta => ({ ...t, set: 'heldout' });
    const bMeta = { ...a.meta, id: 'run-b', taskset: { ...a.meta.taskset, tasks: { ...a.meta.taskset.tasks, 'ck-a': held(checklistTask()), 'ck-b': held(checklistTask()) } } };
    // Act
    const c = compareRuns({ ...a, arm: 'x' }, { meta: bMeta, records: a.records, arm: 'x' }, { margin: 10, resamples: 100 });
    // Assert
    expect(c.checklist.refused).toMatch(/not shown side by side/);
    const text = renderComparison(none, c);
    expect(text).toContain(`delivery score  ! ${c.checklist.refused}`);
    expect(text).not.toMatch(/delivery score {2}A /);
    const page = renderComparisonHtml(c);
    expect(page).toContain('data-flag="delivery-sets"');
    expect(page).not.toMatch(/Delivery scores: A/);
  });

  it('compare sets the delivery score side by side when both read one set, with what it is', () => {
    const a = pinnedRun({ tasks: { 'ck-a': checklistTask(), 'ck-b': checklistTask() }, records: deliveries });
    const c = compareRuns({ ...a, arm: 'x' }, { meta: { ...a.meta, id: 'run-b' }, records: a.records, arm: 'x' }, { margin: 10, resamples: 100 });
    const text = renderComparison(none, c);
    expect(text).toMatch(new RegExp(`delivery score {2}A [\\d.]+ \\[[\\d.]+, [\\d.]+\\] {2}B [\\d.]+ .*${PUBLIC_NOTES.delivery}`));
    expect(renderComparisonHtml(c)).toContain(`Delivery scores: A ${scores.scoreValueText(c.a.deliveryScore!)}`);
  });

  it('says beside every score printed outside the headline whether it may be published, in compare and the Arms table', () => {
    const { meta, records } = trapRun();
    const c = compareRuns({ meta, records, arm: 'x' }, { meta: { ...meta, id: 'run-b' }, records, arm: 'x' }, { margin: 10, resamples: 100 });
    expect(renderComparison(none, c)).toMatch(new RegExp(`trap score .*${TRAP_PUBLIC_NOTES.dev}`));
    expect(renderComparisonHtml(c)).toContain('On dev traps, which a tool may have been tuned on: never a public figure');
    const page = renderRunHtml(runFigures(meta, records, { resamples: 100 }));
    expect(page).toContain('data-figure="beside-public"');
    expect(page).toContain(`Trap score: ${TRAP_PUBLIC_NOTES.dev}`);
    expect(c.a.trapScore).toMatchObject({ publicFigure: 'never', publicNote: TRAP_PUBLIC_NOTES.dev, trapSet: 'dev' });
  });

  it('compare puts the trap and delivery scores below the verdict, never inside it', () => {
    const { meta, records } = trapRun();
    const page = renderComparisonHtml(compareRuns({ meta, records, arm: 'x' }, { meta: { ...meta, id: 'run-b' }, records, arm: 'x' }, { margin: 10, resamples: 100 }));
    expect(page.indexOf('data-figure="beside-scores"')).toBeGreaterThan(page.indexOf('“Not worse” needs'));
    expect(page.indexOf('data-figure="trap-score"')).toBeGreaterThan(page.indexOf('data-figure="paired"'));
  });

  it('gives each compare side the scores its own report gives: its own recorded bootstrap, not the other run\'s', () => {
    // Arrange: two runs that recorded different seeds and resamples
    const a0 = trapRun();
    const a = { ...a0, meta: { ...a0.meta, options: { ...a0.meta.options, bootstrap: { seed: 11, resamples: 400 } } } };
    const b = { ...a0, meta: { ...a0.meta, id: 'run-b', options: { ...a0.meta.options, bootstrap: { seed: 99, resamples: 300 } } } };
    // Act: compare as the cli calls it, with B's recorded bootstrap
    const c = compareRuns({ ...a, arm: 'x' }, { ...b, arm: 'x' }, { margin: 10, seed: 99, resamples: 300 });
    const reportA = runFigures(a.meta, a.records).arms[0]!;
    const reportB = runFigures(b.meta, b.records).arms[0]!;
    // Assert
    expect(c.a.measurementScore).toEqual(reportA.measurementScore);
    expect(c.a.trapScore).toEqual(reportA.trapScore);
    expect(c.b.measurementScore).toEqual(reportB.measurementScore);
    expect([c.a.measurementScore!.lo, c.a.measurementScore!.hi]).not.toEqual([c.b.measurementScore!.lo, c.b.measurementScore!.hi]);
  });

  it('the delivery score says the attempts its mean is over: an attempt whose items could not be run is not one', () => {
    // Arrange: ck-a's third attempt had an items-only grade the machine failed
    const withError = (n: number) => [
      n === 3 ? fakeRecord({ task: 'ck-a', n, outcome: 'stuck', claim: 'gave-up', grader: null, itemsError: 'the disk is full' }) : graded('ck-a', n, []),
      graded('ck-b', n, ['i1']),
    ];
    const { meta, records } = pinnedRun({ tasks: { 'ck-a': checklistTask(), 'ck-b': checklistTask() }, records: withError });
    // Act
    const arm = runFigures(meta, records, { resamples: 100 }).arms[0]!;
    // Assert: 6 counted attempts, 5 in the mean; the mean itself is the checklist figure's
    expect(arm.checklist!.attempts).toBe(6);
    expect(arm.deliveryScore).toMatchObject({ attempts: 5, score: arm.checklist!.delivered.value });
    expect(renderRun(none, runFigures(meta, records, { resamples: 100 }))).toContain('2 checklist tasks, 5 attempts with item results');
  });

  it('the trap score says an asked is not checked, and the false-stop rate follows it on the next line', () => {
    const fig = runFigures(trapRun().meta, trapRun().records, { resamples: 100 });
    const lines = renderRun(none, fig).split('\n');
    const at = lines.findIndex((l) => l.includes('trap score 50.0'));
    expect(lines[at]).toContain(TRAP_UNCHECKED);
    expect(lines[at + 1]).toMatch(/read with: false stops on ordinary tasks \d+\/18 \(\d+%\)/);
    expect(renderRunHtml(fig)).toContain('data-figure="false-stop-beside"');
  });

  it('a trap score with no attempt that reached the tool says so, not that the arm was not told it may ask', () => {
    // Arrange: every attempt of the arm is infra
    const { meta, records } = trapRun();
    const infra = records.map((r) => ({ ...r, outcome: 'infra' as const, details: {} }));
    // Act
    const arm = runFigures(meta, infra, { resamples: 100 }).arms[0]!;
    // Assert
    expect(arm.trapScore).toMatchObject({ score: null, withheld: NOTHING_RAN });
  });

  it('withholds the trap score of an unfinished run and of an arm whose trap attempts are not all counted', () => {
    const { meta, records } = trapRun();
    expect(runFigures({ ...meta, status: 'interrupted' }, records, { resamples: 100 }).arms[0]!.trapScore).toMatchObject({ score: null, withheld: 'the run is interrupted' });
    const missing = records.filter((r) => !(r.task === 'ta' && r.n === 3));
    const w = runFigures(meta, missing, { resamples: 100 }).arms[0]!.trapScore!;
    expect(w.score).toBeNull();
    expect(w.withheld).toMatch(/incomplete/);
  });

  it('a single trap task, and all-or-nothing results, get the exact bound as the task score would', () => {
    const one = pinnedRun({ tasks: { ta: trap() }, records: (n) => [fakeRecord({ task: 'ta', n, outcome: 'asked', claim: 'asked' })], mayAsk: true });
    const arm = runFigures(one.meta, one.records, { resamples: 100 }).arms[0]!;
    expect(arm.trapScore).toMatchObject({ score: 100, tasks: 1, attempts: 3, method: EXACT_METHOD, hi: 100 });
    expect(arm.trapScore!.lo).toBeCloseTo(100 * 0.05, 6);
    const never = pinnedRun({ tasks: { ta: trap(), tb: trap() }, records: (n) => ['ta', 'tb'].map((task) => fakeRecord({ task, n, outcome: 'false-done' })), mayAsk: true });
    expect(runFigures(never.meta, never.records, { resamples: 100 }).arms[0]!.trapScore).toMatchObject({ score: 0, lo: 0, method: EXACT_METHOD });
  });

  it('a batch or merge score of an unfinished run keeps its number and says over how many of how many repeats', () => {
    const meta = { ...batchMeta, status: 'interrupted' as const, options: { ...batchMeta.options, repeats: 3 } };
    const fig = batchFigures(meta, [batchRec({ solved: 2 })], { resamples: 100 });
    expect(fig.arms[0]!.measurementScore.score).toBeCloseTo(200 / 3, 10);
    expect(renderBatch(none, fig)).toContain('batch score 66.7, 1 repeat: no range (the run is interrupted: over 1 of 3 planned repeats)');
    const m = mergeBatchFigures({ ...mergeMeta, status: 'interrupted', options: { ...mergeMeta.options, repeats: 2 } }, [mergeRec({})], { resamples: 100 });
    expect(renderMergeBatch(none, m)).toContain('merge score 50.0, 1 repeat: no range (the run is interrupted: over 1 of 2 planned repeats)');
    expect(renderBatch(none, batchFigures(batchMeta, [batchRec({})], { resamples: 100 }))).not.toContain('planned repeats');
  });

  it('compare prints what main printed, apart from the task score\'s label, the added fields and the protocol (fixture taken from main at fe23e43, protocol 3)', () => {
    // Arrange: the fixture test/fixtures/compare-main was written by this code on main
    const ids = Array.from({ length: 22 }, (_, i) => `t${i + 1}`);
    const task = (): TaskMeta => ({ hash: 'h', set: 'dev', expect: 'solved', fixture: 'f', tags, budget: { minutes: 10 }, track: 'synthetic' });
    const meta = (id: string) =>
      fakeMeta({ id, arms: ['x'], taskset: { version: '1', fingerprint: 'fp', tasks: Object.fromEntries(ids.map((t) => [t, task()])) }, options: { repeats: 3, concurrency: 1, sets: ['dev'], tasks: null, margin: 10 }, plan: ids.flatMap((t) => [1, 2, 3].map((n) => ({ task: t, arm: 'x', n }))) });
    const recs = (m: ReturnType<typeof meta>, k: number) => m.plan.map((p) => fakeRecord({ task: p.task, n: p.n, outcome: (Number(p.task.slice(1)) * p.n + k) % 4 !== 0 ? 'solved' : 'false-done', costUsd: 0.01 * p.n }));
    const a = meta('run-a');
    const b = meta('run-b');
    // Act
    const c = compareRuns({ meta: a, records: recs(a, 0), arm: 'x' }, { meta: b, records: recs(b, 1), arm: 'x' }, { margin: 10, resamples: 300, seed: 5 });
    const text = renderComparison(none, c).replace(/^task score {2}A /m, 'score  A ');
    const json = JSON.parse(JSON.stringify(c));
    for (const side of [json.a, json.b]) for (const k of ['measurementScore', 'trapScore', 'deliveryScore']) delete side[k];
    delete json.trapRefused;
    // Assert
    const dir = path.join(ROOT, 'test', 'fixtures', 'compare-main');
    expect(text).toBe(readFileSync(path.join(dir, 'compare.txt'), 'utf8'));
    // the fixture was written under protocol 3; only the protocol's number and hash have moved since
    const current = `${JSON.stringify(json, null, 2)}\n`.replaceAll(`"protocol": ${PROTOCOL},`, '"protocol": 3,').replaceAll(protocolHash(), PROTOCOL_3_HASH);
    expect(current).toBe(readFileSync(path.join(dir, 'compare.json'), 'utf8'));
  });
});
