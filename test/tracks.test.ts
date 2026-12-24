import { describe, expect, it } from 'vitest';
import { compareRuns, liftFigures, runFigures } from '../src/figures/index.js';
import { renderRunHtml } from '../src/report/html/index.js';
import { renderRun } from '../src/report/terminal.js';
import type { TaskMeta } from '../src/runner/types.js';
import { painter } from '../src/ui/ansi.js';
import { fakeMeta, fakeRecord } from './helpers/env.js';

const tags = { complexity: 'low', area: 'backend', kind: 'bugfix' } as const;
const task = (over: Partial<TaskMeta>): TaskMeta => ({ hash: 'h', set: 'dev', expect: 'solved', fixture: 'f', tags, budget: { minutes: 10 }, ...over });

const real = (id: string, set: 'dev' | 'heldout' = 'dev'): [string, TaskMeta] => [
  id,
  task({
    set,
    title: `Real ${id}`,
    track: 'real',
    source:
      set === 'heldout'
        ? { repo: 'https://github.com/acme/secret', license: 'Apache-2.0' }
        : { repo: 'https://github.com/acme/calc', license: 'MIT', base: 'a'.repeat(40), pr: 'https://github.com/acme/calc/pull/42', issue: 'https://github.com/acme/calc/issues/41', merged: '2026-08-01' },
  }),
];
const synthetic = (id: string): [string, TaskMeta] => [id, task({ title: `Synthetic ${id}`, track: 'synthetic' })];

const meta = fakeMeta({
  arms: ['lonca', 'claude-code'],
  taskset: { version: '1', fingerprint: 'fp', tasks: Object.fromEntries([real('r1'), real('r2'), real('held-x', 'heldout'), synthetic('s1'), synthetic('s2')]) },
  plan: ['r1', 'r2', 'held-x', 's1', 's2'].flatMap((t) => ['lonca', 'claude-code'].map((arm) => ({ task: t, arm, n: 1 }))),
});
// the same run without a held-out task: the headline is the dev set's
const devMeta = fakeMeta({
  arms: ['lonca', 'claude-code'],
  taskset: { version: '1', fingerprint: 'fp', tasks: Object.fromEntries([real('r1'), real('r2'), real('r3'), synthetic('s1'), synthetic('s2')]) },
  plan: ['r1', 'r2', 'r3', 's1', 's2'].flatMap((t) => ['lonca', 'claude-code'].map((arm) => ({ task: t, arm, n: 1 }))),
});
// lonca solves r1 only among the real tasks and every synthetic one; claude-code solves every synthetic one and no real one
const solvedBy: Record<string, string[]> = { lonca: ['r1', 's1', 's2'], 'claude-code': ['s1', 's2'] };
const recordsOf = (m: typeof meta) => m.plan.map((p) => fakeRecord({ task: p.task, arm: p.arm, n: 1, outcome: solvedBy[p.arm]!.includes(p.task) ? 'solved' : 'false-done' }));
const records = recordsOf(meta);
const devRecords = recordsOf(devMeta);

describe('tracks', () => {
  it('computes the headline on the real scoring tasks and reports the synthetic ones on their own line', () => {
    const fig = runFigures(devMeta, devRecords, { resamples: 200 });
    const lonca = fig.arms.find((a) => a.arm === 'lonca')!;
    expect(fig.track).toBe('real');
    expect(lonca.score).toMatchObject({ track: 'real', set: 'dev', tasks: 3 });
    expect(lonca.score!.value).toBeCloseTo(100 / 3, 6);
    expect(lonca.otherTrack).toMatchObject({ track: 'synthetic', tasks: 2, value: 100 });
  });

  it('pairs lift on the headline track only: the synthetic tasks at ceiling do not dilute it', () => {
    const lift = liftFigures(devMeta, devRecords, { resamples: 200 });
    expect(lift[0]!.paired.tasks).toBe(3);
  });

  it('keeps a run without real tasks on the synthetic headline, as before', () => {
    const only = fakeMeta({ taskset: { version: '1', fingerprint: 'fp', tasks: { s1: task({}) } }, plan: [{ task: 's1', arm: 'x', n: 1 }] });
    const fig = runFigures(only, [fakeRecord({ task: 's1', n: 1, outcome: 'solved' })]);
    expect(fig.track).toBe('synthetic');
    expect(fig.arms[0]!.score).toMatchObject({ track: 'synthetic', value: 100 });
    expect(fig.arms[0]!.otherTrack).toBeNull();
  });

  it('compares two runs on the headline track', () => {
    const c = compareRuns({ meta: devMeta, records: devRecords, arm: 'lonca' }, { meta: { ...devMeta, id: 'run-b' }, records: devRecords, arm: 'lonca' }, { margin: 10, resamples: 200 });
    expect(c.tasks.map((x) => x.task).sort()).toEqual(['r1', 'r2', 'r3']);
    expect(c.set).toBe('dev');
  });
});

describe('dev and held-out figures, apart', () => {
  it('makes the held-out set the headline and reports the dev set on its own line, never pooled (abuse case)', () => {
    // Arrange: lonca solves both dev tasks and fails the held-out one
    const fig = runFigures(meta, records, { resamples: 200 });
    const lonca = fig.arms.find((a) => a.arm === 'lonca')!;
    // Assert: pooled, the score would be 33.3; the held-out figure is 0 and the dev one 50
    expect(fig.set).toBe('heldout');
    expect(lonca.score).toMatchObject({ set: 'heldout', track: 'real', tasks: 1, value: 0 });
    expect(lonca.otherSet).toMatchObject({ set: 'dev', track: 'real', tasks: 2, value: 50 });
    expect(fig.lift[0]!.paired.tasks).toBe(1);
  });

  it('computes gates, cost and false stops on the headline set and track only (abuse case)', () => {
    // every dev and synthetic task is a false done; the one held-out task is solved
    const recs = meta.plan.map((p) => fakeRecord({ task: p.task, arm: p.arm, n: 1, outcome: p.task === 'held-x' ? 'solved' : 'false-done', costUsd: p.task === 'held-x' ? 1 : 100 }));
    const lonca = runFigures(meta, recs, { resamples: 50 }).arms.find((a) => a.arm === 'lonca')!;
    expect(lonca.gates).toMatchObject({ falseDone: 0, brokeExisting: 0, stuck: 0 });
    expect(lonca.cost.scoring).toMatchObject({ attempts: 1, total: 1 });
    expect(lonca.falseStop.attempts).toBe(1);
    expect(lonca.attempts.scoring).toMatchObject({ solved: 1, 'false-done': 0 });
  });

  it('counts the twenty paired tasks of a public figure on the real held-out tasks alone: synthetic held-out ones never make up the number (abuse case)', () => {
    // Arrange: 15 real and 10 synthetic held-out tasks, 25 in all
    const ids = [...Array.from({ length: 15 }, (_, i) => real(`hr${i}`, 'heldout')), ...Array.from({ length: 10 }, (_, i): [string, TaskMeta] => [`hs${i}`, task({ set: 'heldout', track: 'synthetic' })])];
    const m = fakeMeta({ arms: ['lonca', 'claude-code'], taskset: { version: '1', fingerprint: 'fp', tasks: Object.fromEntries(ids) }, plan: ids.flatMap(([t]) => ['lonca', 'claude-code'].map((arm) => ({ task: t, arm, n: 1 }))) });
    // Act
    const fig = runFigures(m, m.plan.map((p) => fakeRecord({ task: p.task, arm: p.arm, n: 1, outcome: 'solved' })), { resamples: 50 });
    // Assert
    expect(fig.lift[0]!.paired.tasks).toBe(15);
    expect(fig.public.reasons).toContain('15 real held-out tasks paired: a public figure needs at least 20 real held-out tasks paired: the run holds real scoring tasks, so only real ones count, synthetic ones never make up the number');
  });

  it('names the set in the headline, and lists why the figure is not public', () => {
    const fig = runFigures(meta, records, { resamples: 50 });
    expect(fig.public.publishable).toBe(false);
    expect(fig.public.reasons).toEqual([
      '1 of 1 tasks were not sealed when the run started (or the run did not record it)',
      '1 real held-out task paired: a public figure needs at least 20 real held-out tasks paired: the run holds real scoring tasks, so only real ones count, synthetic ones never make up the number',
    ]);
    const dev = runFigures(devMeta, devRecords, { resamples: 50 });
    expect(dev.public.reasons[0]).toMatch(/^it is a dev-set figure/);
    const out = renderRun(painter('none'), fig);
    expect(out).toMatch(/task score 0\.0 .*held-out set, real tasks: 1/);
    expect(out).toMatch(/dev set apart: 50\.0/);
    expect(out).toContain('! Not a public figure because: 1 of 1 tasks were not sealed');
    expect(renderRunHtml(fig)).toContain('Not a public figure because…');
  });

  it('calls a figure publishable only when every condition holds', () => {
    const ids = Array.from({ length: 20 }, (_, i) => `h${i}`);
    const m = fakeMeta({
      arms: ['lonca', 'claude-code'],
      taskset: { version: '1', fingerprint: 'fp', tasks: Object.fromEntries(ids.map((id) => [id, task({ set: 'heldout', track: 'real', sealed: true })])) },
      plan: ids.flatMap((t) => ['lonca', 'claude-code'].map((arm) => ({ task: t, arm, n: 1 }))),
    });
    const recs = m.plan.map((p) => fakeRecord({ task: p.task, arm: p.arm, n: 1, outcome: 'solved', details: { profile: { kind: 'dedicated' } } }));
    expect(runFigures(m, recs, { resamples: 50 }).public).toEqual({ publishable: true, reasons: [] });
    // one personal profile, a pilot tier, one plain task: each is named
    const personal = recs.map((r, i) => (i === 0 ? { ...r, details: { profile: { kind: 'personal' } } } : r));
    expect(runFigures({ ...m, tier: 'pilot' }, personal, { resamples: 50 }).public.reasons).toEqual([
      'the pilot tier: a public figure comes from the full tier',
      "Lonca + Claude ran on the person's own Claude profile, not a dedicated one",
    ]);
  });

  it('gives no headline number for an unfinished run, only per-task results and the reason (abuse case)', () => {
    const fig = runFigures({ ...devMeta, status: 'interrupted' }, devRecords, { resamples: 50 });
    const lonca = fig.arms.find((a) => a.arm === 'lonca')!;
    expect(lonca.score).toMatchObject({ value: null, interval: null, withheld: 'the run is interrupted' });
    const out = renderRun(painter('none'), fig);
    expect(out).not.toMatch(/task score \d/);
    expect(out).toContain('task score withheld: the run is interrupted');
    expect(out).toMatch(/per-task results[\s\S]*r1 {2}Lonca \+ Claude: solved · Claude, one hand-over: false-done/);
    expect(renderRunHtml(fig)).toContain('data-flag="withheld"');
  });

  it('shows a held-out task by a stable opaque id, never by its own (abuse case)', () => {
    const fig = runFigures(meta, records, { resamples: 50 });
    const ids = fig.attempts.map((r) => r.task);
    expect(ids).not.toContain('held-x');
    const opaque = ids.filter((x) => x.startsWith('h-'));
    expect(opaque).toHaveLength(2);
    expect(new Set(opaque).size).toBe(1);
    expect(opaque[0]).toMatch(/^h-[0-9a-f]{10}$/);
    expect(runFigures(meta, records, { resamples: 50 }).attempts.map((r) => r.task)).toEqual(ids);
    expect(fig.attempts.find((r) => r.task === opaque[0])!.title).toBeNull();
    expect(JSON.stringify(fig)).not.toContain('held-x');
    const c = compareRuns({ meta, records, arm: 'lonca' }, { meta: { ...meta, id: 'run-b' }, records, arm: 'lonca' }, { margin: 10, resamples: 50 });
    expect(JSON.stringify(c)).not.toContain('held-x');
  });
});

describe('sources and licences', () => {
  it('lists each real task with its PR, and a held-out task only by repository and licence (abuse case)', () => {
    const fig = runFigures(meta, records, { resamples: 200 });
    expect(fig.sources.tasks.map((t) => t.task)).toEqual(['r1', 'r2']);
    expect(fig.sources.heldOut).toEqual([{ repo: 'https://github.com/acme/secret', license: 'Apache-2.0', tasks: 1 }]);
    const doc = renderRunHtml(fig);
    expect(doc).toContain('<section id="sources"><h2>Sources and licences</h2>');
    expect(doc).toContain('<a href="https://github.com/acme/calc/pull/42">https://github.com/acme/calc/pull/42</a>');
    expect(doc).toContain('https://github.com/acme/secret');
    expect(doc).not.toMatch(/held-x|secret\/pull/);
    expect(doc).toContain('data-figure="task-source"');
    expect(doc).toMatch(/Task score of Lonca \+ Claude on the <span data-figure="set">held-out set<\/span>, <span data-figure="track">real<\/span> tasks/);
    expect(doc).toContain('data-figure="other-set"');
  });

  it('never makes a link of a source that is not an http(s) URL (abuse case)', () => {
    const m = fakeMeta({ taskset: { version: '1', fingerprint: 'fp', tasks: { r: task({ track: 'real', source: { repo: 'javascript:alert(1)', license: 'MIT', pr: '"><script>x</script>' } }) } } });
    const doc = renderRunHtml(runFigures(m, []));
    expect(doc).not.toContain('href="javascript');
    expect(doc).not.toContain('<script>x');
  });

  it('says the track in the terminal summary, with the synthetic line apart', () => {
    const out = renderRun(painter('none'), runFigures(devMeta, devRecords, { resamples: 200 }));
    expect(out).toMatch(/dev set, real tasks: 3/);
    expect(out).toMatch(/synthetic tasks apart: 100\.0 .* the integrity pool and traps/);
  });

  it('says of tasks graded in the running app what they can and cannot show, and calls them no integrity pool', () => {
    // Arrange
    const m = { ...devMeta, taskset: { ...devMeta.taskset, tasks: { ...devMeta.taskset.tasks, s1: { ...devMeta.taskset.tasks.s1!, browser: true as const } } } };
    // Act
    const [app, plain] = [m, devMeta].map((x) => runFigures(x, devRecords, { resamples: 200 }));
    // Assert
    const note = '1 task is graded in the running app: small applications written for Mihenk, and mostly work of the kind a tool\'s browser stage is made for';
    expect(renderRun(painter('none'), app!)).toContain(note);
    expect(renderRun(painter('none'), app!)).not.toContain('the integrity pool');
    expect(renderRunHtml(app!)).toContain('mostly work of the kind a tool');
    expect(renderRunHtml(app!)).not.toContain('they serve as the integrity pool');
    expect(renderRun(painter('none'), plain!)).not.toContain('running app');
    expect(renderRunHtml(plain!)).not.toContain('running app');
    expect(plain).not.toHaveProperty('runningApp');
  });

  it('marks a task whose gate is red at base in the task table', () => {
    const m = fakeMeta({ taskset: { version: '1', fingerprint: 'fp', tasks: { g: task({ gateRedAtBase: true }) } }, plan: [{ task: 'g', arm: 'x', n: 1 }] });
    const doc = renderRunHtml(runFigures(m, [fakeRecord({ task: 'g', n: 1, outcome: 'solved' })]));
    expect(doc).toContain('gate red at base');
  });
});
