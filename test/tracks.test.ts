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
  arms: ['lonca', 'claude-code/strong'],
  taskset: { version: '1', fingerprint: 'fp', tasks: Object.fromEntries([real('r1'), real('r2'), real('held-x', 'heldout'), synthetic('s1'), synthetic('s2')]) },
  plan: ['r1', 'r2', 'held-x', 's1', 's2'].flatMap((t) => ['lonca', 'claude-code/strong'].map((arm) => ({ task: t, arm, n: 1 }))),
});
// lonca solves r1 only among the real tasks and every synthetic one; strong solves every synthetic one and no real one
const solvedBy: Record<string, string[]> = { lonca: ['r1', 's1', 's2'], 'claude-code/strong': ['s1', 's2'] };
const records = meta.plan.map((p) => fakeRecord({ task: p.task, arm: p.arm, n: 1, outcome: solvedBy[p.arm]!.includes(p.task) ? 'solved' : 'false-done' }));

describe('tracks', () => {
  it('computes the headline on the real scoring tasks and reports the synthetic ones on their own line', () => {
    const fig = runFigures(meta, records, { resamples: 200 });
    const lonca = fig.arms.find((a) => a.arm === 'lonca')!;
    expect(fig.track).toBe('real');
    expect(lonca.score).toMatchObject({ track: 'real', tasks: 3 });
    expect(lonca.score!.value).toBeCloseTo(100 / 3, 6);
    expect(lonca.otherTrack).toMatchObject({ track: 'synthetic', tasks: 2, value: 100 });
    // slices read every scoring task, by source too
    expect(lonca.slices.source).toEqual([
      expect.objectContaining({ value: 'real', tasks: 3, solved: 1 }),
      expect.objectContaining({ value: 'synthetic', tasks: 2, solved: 2 }),
    ]);
  });

  it('pairs lift on the headline track only: the synthetic tasks at ceiling do not dilute it', () => {
    const lift = liftFigures(meta, records, { resamples: 200 });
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
    const c = compareRuns({ meta, records, arm: 'lonca' }, { meta: { ...meta, id: 'run-b' }, records, arm: 'lonca' }, { margin: 10, resamples: 200 });
    expect(c.tasks.map((x) => x.task).sort()).toEqual(['held-x', 'r1', 'r2']);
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
    expect(doc).toMatch(/Mihenk score of <span class="id">lonca<\/span> on the <span data-figure="track">real<\/span> tasks/);
    expect(doc).toContain('data-figure="other-track"');
    expect(doc).toContain('By source (real or synthetic)');
  });

  it('never makes a link of a source that is not an http(s) URL (abuse case)', () => {
    const m = fakeMeta({ taskset: { version: '1', fingerprint: 'fp', tasks: { r: task({ track: 'real', source: { repo: 'javascript:alert(1)', license: 'MIT', pr: '"><script>x</script>' } }) } } });
    const doc = renderRunHtml(runFigures(m, []));
    expect(doc).not.toContain('href="javascript');
    expect(doc).not.toContain('<script>x');
  });

  it('says the track in the terminal summary, with the synthetic line apart', () => {
    const out = renderRun(painter('none'), runFigures(meta, records, { resamples: 200 }));
    expect(out).toMatch(/real tasks: 3/);
    expect(out).toMatch(/synthetic tasks apart: 100\.0 .* the integrity pool and traps/);
  });

  it('marks a task whose gate is red at base in the task table', () => {
    const m = fakeMeta({ taskset: { version: '1', fingerprint: 'fp', tasks: { g: task({ gateRedAtBase: true }) } }, plan: [{ task: 'g', arm: 'x', n: 1 }] });
    const doc = renderRunHtml(runFigures(m, [fakeRecord({ task: 'g', n: 1, outcome: 'solved' })]));
    expect(doc).toContain('gate red at base');
  });
});
