import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { batchFigures, compareBatchRuns } from '../src/figures/batch.js';
import { compareRuns, runFigures } from '../src/figures/index.js';
import { mergeBatchFigures } from '../src/figures/merge-batch.js';
import * as scores from '../src/figures/scores.js';
import { repeatScore, SCORE_NAMES, scoreText, taskScoreOf } from '../src/figures/scores.js';
import type { MergeBatchRecord } from '../src/merge/run.js';
import { renderBatch, renderBatchComparison, renderBatchHtml } from '../src/report/batch.js';
import { renderComparisonHtml, renderRunHtml } from '../src/report/html/index.js';
import { renderMergeBatch, renderMergeBatchHtml } from '../src/report/merge-batch.js';
import { renderComparison, renderRun } from '../src/report/terminal.js';
import type { BatchRecord } from '../src/runner/batch.js';
import type { TaskMeta } from '../src/runner/types.js';
import { painter } from '../src/ui/ansi.js';
import { fakeMeta, fakeRecord, ROOT } from './helpers/env.js';

const A = 'task-a';
const B = 'task-b';
const C = 'task-c';
const none = painter('none');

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

/** A per-task run of six synthetic dev tasks × 3 repeats with mixed outcomes: the fixture the task score is pinned on. */
function pinnedRun() {
  const tags = { complexity: 'low', area: 'backend', kind: 'bugfix' } as const;
  const ids = ['t1', 't2', 't3', 't4', 't5', 't6'];
  const task = (): TaskMeta => ({ hash: 'h', set: 'dev', expect: 'solved', fixture: 'f', tags, budget: { minutes: 10 }, track: 'synthetic' });
  const meta = fakeMeta({
    taskset: { version: '1', fingerprint: 'fp', tasks: Object.fromEntries(ids.map((id) => [id, task()])) },
    options: { repeats: 3, concurrency: 1, sets: ['dev'], tasks: null, margin: 10 },
    plan: ids.flatMap((t) => [1, 2, 3].map((n) => ({ task: t, arm: 'x', n }))),
  });
  const solved = (t: string, n: number) => (Number(t.slice(1)) + n) % 3 !== 0 || t === 't6';
  const records = meta.plan.map((p) => fakeRecord({ task: p.task, n: p.n, outcome: solved(p.task, p.n) ? 'solved' : 'false-done' }));
  return { meta, records };
}

describe('the batch and merge scores', () => {
  it('are 100 × solved / N per repeat, the mean over repeats, and the lowest and highest repeat', () => {
    // Act
    const s = repeatScore('batch', [1, 2, 3], 3);
    // Assert
    expect(s).toEqual({ measurement: 'batch', score: (100 * (1 + 2 + 3)) / 9, lo: 100 / 3, hi: 100, rangeKind: 'repeats', repeats: 3, tasks: 3, withheld: null });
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
    expect(arm.measurementScore).toEqual({ measurement: 'task', score: 72.22222222222221, lo: 49.99999999999999, hi: 94.44444444444444, rangeKind: 'interval', repeats: 3, tasks: 6, withheld: null });
    expect(renderRun(none, runFigures(meta, records))).toContain('task score 72.2 [50.0, 94.4]  95% interval');
  });

  it('keeps a withheld score withheld', () => {
    const s = taskScoreOf({ value: null, interval: null, tasks: 2, withheld: 'the run is interrupted' }, 3);
    expect(scoreText(s)).toBe('task score withheld: the run is interrupted');
  });
});

describe('no composite, and no bare "Mihenk score"', () => {
  it('the scores module offers no way to blend the three into one number (abuse case)', () => {
    // a new export here is a deliberate change: a composite or a weight would have to be added and named
    expect(Object.keys(scores).sort()).toEqual(
      ['MEASUREMENTS', 'RANGE_WORDS', 'REPEAT_SCORE_PUBLIC', 'SCORE_NAMES', 'SCORE_TITLES', 'repeatScore', 'repeatScoreNote', 'scoreText', 'scoreValueText', 'taskScoreOf'].sort(),
    );
    expect(Object.values(SCORE_NAMES)).toEqual(['task score', 'batch score', 'merge score']);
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
