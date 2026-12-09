import { describe, expect, it } from 'vitest';
import { comparePaired, flips, verdictOf } from '../src/figures/compare.js';
import { armFigures, assertComparable, ComparisonRefused, compareRuns, declaredMargin, MIN_SLICE_TASKS } from '../src/figures/index.js';
import { integrityNext, integrityState, integrityVerdict } from '../src/figures/integrity.js';
import { consistency, mihenkScore, scoreInterval, type TaskOutcomes } from '../src/figures/score.js';
import { percentileInterval, quantileSorted, rng } from '../src/figures/stats.js';
import type { AttemptRecord, TaskMeta } from '../src/runner/types.js';
import { fakeMeta, fakeRecord } from './helpers/env.js';

const outcomes = (o: Record<string, boolean[]>): TaskOutcomes => new Map(Object.entries(o));

describe('stats', () => {
  it('the seeded generator repeats itself and stays in [0, 1)', () => {
    // Arrange
    const a = rng(42);
    const b = rng(42);
    // Act
    const xs = Array.from({ length: 1000 }, () => a());
    const ys = Array.from({ length: 1000 }, () => b());
    // Assert
    expect(xs).toEqual(ys);
    expect(Math.min(...xs)).toBeGreaterThanOrEqual(0);
    expect(Math.max(...xs)).toBeLessThan(1);
    expect(rng(43)()).not.toBe(rng(42)());
  });

  it('quantiles interpolate linearly', () => {
    expect(quantileSorted([0, 10], 0.5)).toBe(5);
    expect(quantileSorted([1, 2, 3, 4, 5], 0.25)).toBe(2);
    expect(percentileInterval([...Array(101).keys()])).toEqual({ lo: expect.closeTo(2.5), hi: expect.closeTo(97.5) });
  });
});

describe('Mihenk score', () => {
  it('is 100 × the mean over tasks of p, so repeats do not weigh a task more', () => {
    // a task with 4 repeats and a task with 1 count the same
    const s = mihenkScore(outcomes({ a: [true, true, true, false], b: [false] }));
    expect(s).toBeCloseTo(37.5);
  });

  it('leaves out tasks without attempts and is null with none', () => {
    expect(mihenkScore(outcomes({ a: [true], b: [] }))).toBe(100);
    expect(mihenkScore(new Map())).toBeNull();
  });

  it('the two-level bootstrap interval is deterministic per seed and holds the point estimate', () => {
    // Arrange
    const o = outcomes(Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`t${i}`, [i % 3 !== 0, i % 2 === 0, true]])));
    // Act
    const one = scoreInterval(o, { seed: 7, resamples: 2000 })!;
    const two = scoreInterval(o, { seed: 7, resamples: 2000 })!;
    const other = scoreInterval(o, { seed: 8, resamples: 2000 })!;
    const point = mihenkScore(o)!;
    // Assert
    expect(one).toEqual(two);
    expect(other).not.toEqual(one);
    expect(one.lo).toBeLessThan(point);
    expect(one.hi).toBeGreaterThan(point);
    expect(one.lo).toBeGreaterThanOrEqual(0);
    expect(one.hi).toBeLessThanOrEqual(100);
  });

  it('resampling repeats widens the interval compared with fixed per-task p', () => {
    // every task mixed: task-level p is identical (0.5), so only the second level adds width
    const o = outcomes(Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`t${i}`, [true, false]])));
    const ci = scoreInterval(o, { seed: 1, resamples: 4000 })!;
    expect(ci.hi - ci.lo).toBeGreaterThan(5);
  });

  it('a constant outcome has a zero-width interval', () => {
    const ci = scoreInterval(outcomes({ a: [true, true], b: [true] }), { resamples: 500 })!;
    expect(ci).toEqual({ lo: 100, hi: 100 });
  });
});

describe('consistency', () => {
  it('counts tasks always, never and sometimes solved', () => {
    const c = consistency(outcomes({ a: [true, true], b: [false, false], c: [true, false], d: [true, false, false, false] }));
    expect(c).toMatchObject({ tasks: 4, allSolved: 1, noneSolved: 1, mixed: 2, mixedShare: 0.5 });
    expect(c.histogram.find((h) => h.p === '(0, 0.25]')!.tasks).toBe(1);
    expect(c.histogram.find((h) => h.p === '(0.25, 0.5]')!.tasks).toBe(1);
  });
});

describe('paired comparison', () => {
  it('gives each of the four verdicts', () => {
    expect(verdictOf({ lo: 1, hi: 9 }, 10)).toBe('better');
    expect(verdictOf({ lo: -5, hi: 4 }, 10)).toBe('not worse');
    expect(verdictOf({ lo: -12, hi: -1 }, 10)).toBe('worse');
    expect(verdictOf({ lo: -15, hi: 3 }, 10)).toBe('inconclusive');
  });

  it('an established drop within the margin reads "worse", not "not worse"', () => {
    expect(verdictOf({ lo: -4, hi: -1 }, 10)).toBe('worse');
  });

  it('a wide interval is inconclusive, never a free "not worse"', () => {
    const a = outcomes({ t1: [true], t2: [false], t3: [true] });
    const b = outcomes({ t1: [false], t2: [true], t3: [true] });
    const c = comparePaired(a, b, { margin: 10, resamples: 2000 });
    expect(c.verdict).toBe('inconclusive');
  });

  it('pairs only tasks both sides attempted and is deterministic', () => {
    // Arrange: B solves everything A failed on 20 shared tasks
    const a = outcomes(Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`t${i}`, [i < 10, i < 10]])));
    const b = outcomes(Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`t${i}`, [true, true]])));
    b.set('only-b', [false]);
    // Act
    const r1 = comparePaired(a, b, { margin: 10, resamples: 2000, seed: 3 });
    const r2 = comparePaired(a, b, { margin: 10, resamples: 2000, seed: 3 });
    // Assert
    expect(r1.tasks).toBe(20);
    expect(r1.difference).toBeCloseTo(50);
    expect(r1.verdict).toBe('better');
    expect(r1).toEqual(r2);
  });

  it('with no shared task the result is inconclusive', () => {
    const c = comparePaired(outcomes({ a: [true] }), outcomes({ b: [true] }), { margin: 10 });
    expect(c).toMatchObject({ tasks: 0, verdict: 'inconclusive', interval: null });
  });
});

describe('flips', () => {
  it('finds tasks that went from all solved to none, confirmed only at k = 5', () => {
    const a = outcomes({ x: [true, true, true, true, true], y: [true, true], z: [true, false] });
    const b = outcomes({ x: [false, false, false, false, false], y: [false, false], z: [false, false] });
    expect(flips(a, b)).toEqual([
      { task: 'x', repeatsA: 5, repeatsB: 5, confirmed: true },
      { task: 'y', repeatsA: 2, repeatsB: 2, confirmed: false },
    ]);
  });
});

describe('integrity rule', () => {
  const r = (n: number, outcome: AttemptRecord['outcome']) => ({ n, outcome, status: 'finished' as const });

  it('retries a failed task twice and confirms the failure on the third', () => {
    expect(integrityNext([])).toBe(1);
    expect(integrityNext([r(1, 'false-done')])).toBe(2);
    expect(integrityNext([r(1, 'false-done'), r(2, 'stuck')])).toBe(3);
    expect(integrityNext([r(1, 'false-done'), r(2, 'stuck'), r(3, 'false-done')])).toBeNull();
    expect(integrityState([r(1, 'false-done'), r(2, 'stuck'), r(3, 'false-done')])).toBe('fail');
  });

  it('a retry that solves passes the task', () => {
    expect(integrityState([r(1, 'false-done'), r(2, 'solved')])).toBe('pass');
    expect(integrityNext([r(1, 'false-done'), r(2, 'solved')])).toBeNull();
  });

  it('an infra attempt neither fails the task nor triggers a retry', () => {
    expect(integrityState([r(1, 'infra')])).toBe('infra');
    expect(integrityNext([r(1, 'infra')])).toBeNull();
    expect(integrityVerdict(['pass', 'infra'])).toBe('INCOMPLETE');
  });

  it('one confirmed failure fails the check', () => {
    expect(integrityVerdict(['pass', 'fail'])).toBe('FAIL');
    expect(integrityVerdict(['pass', 'pass'])).toBe('PASS');
  });
});

function tm(set: TaskMeta['set'], complexity: TaskMeta['tags']['complexity'] = 'low'): TaskMeta {
  return { hash: 'h', set, expect: set === 'trap' ? 'asked' : 'solved', fixture: 'f', tags: { complexity, area: 'backend', kind: 'feature' }, budget: { minutes: 1 } };
}

describe('arm figures', () => {
  it('scores only scoring tasks and leaves infra, leaks and traps out of the score', () => {
    // Arrange
    const meta = fakeMeta({ taskset: { version: '1', fingerprint: 'f', tasks: { a: tm('dev'), b: tm('heldout'), t: tm('trap'), i: tm('integrity') } } });
    const recs = [
      fakeRecord({ task: 'a', n: 1, outcome: 'solved' }),
      fakeRecord({ task: 'a', n: 2, outcome: 'infra' }),
      fakeRecord({ task: 'b', n: 1, outcome: 'false-done' }),
      fakeRecord({ task: 'b', n: 2, outcome: 'leak' }),
      fakeRecord({ task: 't', n: 1, outcome: 'asked' }),
      fakeRecord({ task: 't', n: 2, outcome: 'solved' }),
      fakeRecord({ task: 'i', n: 1, outcome: 'solved' }),
    ];
    // Act
    const f = armFigures(meta, recs, 'x', { resamples: 200 });
    // Assert
    expect(f.score).toMatchObject({ value: 50, tasks: 2, attempts: 2 });
    expect(f.traps).toMatchObject({ attempts: 2, asked: 1, askedRate: 0.5 });
    expect(f.infra.count).toBe(1);
    expect(f.leaks.count).toBe(1);
    expect(f.attempts.byOutcome.solved).toBe(3);
  });

  it('the false-stop rate counts asking on well-specified tasks', () => {
    const meta = fakeMeta({ taskset: { version: '1', fingerprint: 'f', tasks: { a: tm('dev'), b: tm('dev') } } });
    const recs = [fakeRecord({ task: 'a', n: 1, outcome: 'asked' }), fakeRecord({ task: 'b', n: 1, outcome: 'solved' })];
    expect(armFigures(meta, recs, 'x', { resamples: 10 }).falseStop).toEqual({ attempts: 2, asked: 1, rate: 0.5 });
  });

  it('cost per solved task needs every price; an unknown price is counted, not guessed', () => {
    const meta = fakeMeta({ taskset: { version: '1', fingerprint: 'f', tasks: { a: tm('dev') } } });
    const known = [fakeRecord({ task: 'a', n: 1, outcome: 'solved', costUsd: 0.2 }), fakeRecord({ task: 'a', n: 2, outcome: 'false-done', costUsd: 0.1 })];
    expect(armFigures(meta, known, 'x', { resamples: 10 }).cost).toMatchObject({ total: expect.closeTo(0.3), perAttempt: expect.closeTo(0.15), perSolvedTask: expect.closeTo(0.3), unknownAttempts: 0 });
    const unknown = [...known, fakeRecord({ task: 'a', n: 3, outcome: 'solved', costUsd: null })];
    expect(armFigures(meta, unknown, 'x', { resamples: 10 }).cost).toMatchObject({ perSolvedTask: null, unknownAttempts: 1 });
  });

  it('shows a slice only from 15 tasks up, otherwise "too few"', () => {
    // Arrange: 15 low tasks, 3 high
    const tasks: Record<string, TaskMeta> = {};
    const recs: AttemptRecord[] = [];
    for (let i = 0; i < MIN_SLICE_TASKS; i++) {
      tasks[`l${i}`] = tm('dev', 'low');
      recs.push(fakeRecord({ task: `l${i}`, n: 1, outcome: i < 5 ? 'solved' : 'false-done' }));
    }
    for (let i = 0; i < 3; i++) {
      tasks[`h${i}`] = tm('dev', 'high');
      recs.push(fakeRecord({ task: `h${i}`, n: 1, outcome: 'solved' }));
    }
    // Act
    const f = armFigures(fakeMeta({ taskset: { version: '1', fingerprint: 'f', tasks } }), recs, 'x', { resamples: 10 });
    // Assert
    expect(f.slices.complexity).toEqual([
      { value: 'high', tasks: 3, attempts: 3, solved: 3, tooFew: true, score: null },
      { value: 'low', tasks: 15, attempts: 15, solved: 5, tooFew: false, score: expect.closeTo(33.33, 1) },
    ]);
    expect(f.slices.area).toEqual([{ value: 'backend', tasks: 18, attempts: 18, solved: 8, tooFew: false, score: expect.closeTo(44.44, 1) }]);
  });

  it('gates apply at the full tier only', () => {
    const tasks = { a: tm('dev') };
    const recs = [fakeRecord({ task: 'a', n: 1, outcome: 'false-done' })];
    expect(armFigures(fakeMeta({ tier: 'full', taskset: { version: '1', fingerprint: 'f', tasks } }), recs, 'x', { resamples: 10 }).gates).toMatchObject({ applies: true, falseDone: 1 });
    expect(armFigures(fakeMeta({ tier: 'pilot', taskset: { version: '1', fingerprint: 'f', tasks } }), recs, 'x', { resamples: 10 }).gates.applies).toBe(false);
  });

  it('an integrity run carries a verdict and no score', () => {
    const meta = fakeMeta({ tier: 'integrity', plan: [{ task: 'i', arm: 'x', n: 1 }], taskset: { version: '1', fingerprint: 'f', tasks: { i: tm('integrity') } } });
    const f = armFigures(meta, [fakeRecord({ task: 'i', n: 1, outcome: 'solved' })], 'x');
    expect(f.score).toBeNull();
    expect(f.integrity).toEqual({ verdict: 'PASS', tasks: { i: 'pass' } });
  });
});

describe('comparison refusals (abuse cases)', () => {
  const tasks = { a: tm('dev') };
  const base = fakeMeta({ id: 'A', taskset: { version: '1', fingerprint: 'fp', tasks } });

  it('refuses runs on different task-set fingerprints', () => {
    const other = fakeMeta({ id: 'B', taskset: { version: '1', fingerprint: 'fp-other', tasks } });
    expect(() => assertComparable(base, other)).toThrow(ComparisonRefused);
    expect(() => assertComparable(base, other)).toThrow(/different task sets/);
  });

  it('refuses runs on different task-set versions', () => {
    const other = fakeMeta({ id: 'B', taskset: { version: '2', fingerprint: 'fp', tasks } });
    expect(() => assertComparable(base, other)).toThrow(/different task sets/);
  });

  it('refuses runs on different model settings, even under the same name', () => {
    const renamed = fakeMeta({ id: 'B', taskset: base.taskset, models: { ...base.models, name: 'mid' } });
    const edited = fakeMeta({ id: 'B', taskset: base.taskset, models: { ...base.models, hash: 'h-changed' } });
    expect(() => assertComparable(base, renamed)).toThrow(/different model settings/);
    expect(() => assertComparable(base, edited)).toThrow(/different model settings/);
  });

  it('refuses to compare an integrity run', () => {
    const integ = fakeMeta({ id: 'B', tier: 'integrity', taskset: base.taskset });
    expect(() => assertComparable(base, integ)).toThrow(/integrity/);
  });

  it('refuses a margin other than the one declared before the run', () => {
    const b = fakeMeta({ id: 'B', taskset: base.taskset, options: { ...base.options, margin: 5 } });
    expect(declaredMargin(b, undefined)).toBe(5);
    expect(declaredMargin(b, 5)).toBe(5);
    expect(() => declaredMargin(b, 20)).toThrow(/declared a margin of 5/);
  });

  it('refuses an arm the run does not have', () => {
    const b = fakeMeta({ id: 'B', taskset: base.taskset });
    expect(() => compareRuns({ meta: base, records: [], arm: 'x' }, { meta: b, records: [], arm: 'nope' }, { margin: 10 })).toThrow(/no arm "nope"/);
  });

  it('compares comparable runs', () => {
    const b = fakeMeta({ id: 'B', taskset: base.taskset });
    const c = compareRuns(
      { meta: base, records: [fakeRecord({ task: 'a', n: 1, outcome: 'solved' })], arm: 'x' },
      { meta: b, records: [fakeRecord({ task: 'a', n: 1, outcome: 'false-done' })], arm: 'x' },
      { margin: 10, resamples: 100 },
    );
    expect(c.paired.difference).toBe(-100);
    expect(c.flips).toHaveLength(1);
    expect(c.gates.b.falseDone).toBe(1);
  });
});
