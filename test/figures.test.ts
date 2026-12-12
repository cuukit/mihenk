import { describe, expect, it } from 'vitest';
import { comparePaired, flips, MIN_PAIRED_TASKS, PAIRED_METHOD, verdictOf } from '../src/figures/compare.js';
import { armFigures, assertComparable, ceilingOf, ComparisonRefused, compareRuns, declaredMargin, MIN_SLICE_TASKS, oneHourOf, profileSummary, runFigures } from '../src/figures/index.js';
import { ceilingLine, donePrecision, evidenceFigure, RELIABLE_BOOTSTRAP_METHOD, RELIABLE_EXACT_METHOD, reliablySolved, touchedFigure } from '../src/figures/repeatable.js';
import { integrityLabel, integrityNext, integrityRetried, integrityState, integrityVerdict } from '../src/figures/integrity.js';
import { BOOTSTRAP_METHOD, consistency, EXACT_METHOD, mihenkScore, scoreInterval, type TaskOutcomes } from '../src/figures/score.js';
import { binomialCdf, clopperPearson, percentileInterval, quantileSorted, rng } from '../src/figures/stats.js';
import type { AttemptRecord, RunMeta, TaskMeta } from '../src/runner/types.js';
import { fakeMeta, fakeRecord } from './helpers/env.js';
import { renderComparison } from '../src/report/terminal.js';
import { painter } from '../src/ui/ansi.js';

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

  it('the binomial CDF matches known values', () => {
    expect(binomialCdf(5, 10, 0.5)).toBeCloseTo(0.623046875, 9);
    expect(binomialCdf(0, 3, 0.2)).toBeCloseTo(0.512, 9);
    expect(binomialCdf(3, 3, 0.2)).toBe(1);
  });

  it('Clopper–Pearson bounds match published values', () => {
    // two-sided 95%: 5 of 10 → [0.1871, 0.8129]; 1 of 10 → [0.0025, 0.4450]; 0 of 10 → [0, 0.3085]
    expect(clopperPearson(5, 10, 0.025)).toEqual({ lo: expect.closeTo(0.187086, 5), hi: expect.closeTo(0.812914, 5) });
    expect(clopperPearson(1, 10, 0.025)).toEqual({ lo: expect.closeTo(0.002529, 5), hi: expect.closeTo(0.445016, 5) });
    expect(clopperPearson(0, 10, 0.025)).toEqual({ lo: 0, hi: expect.closeTo(0.308497, 5) });
    // one-sided 95% with every trial a success: 0.05^(1/n)
    expect(clopperPearson(17, 17, 0.05).lo).toBeCloseTo(Math.pow(0.05, 1 / 17), 9);
    expect(clopperPearson(17, 17, 0.05).hi).toBe(1);
  });

  it('refuses a count that is not one (abuse case)', () => {
    expect(() => clopperPearson(11, 10, 0.05)).toThrow(/not a count/);
    expect(() => clopperPearson(0, 0, 0.05)).toThrow(/not a count/);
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

  it('a constant outcome gets the exact one-sided bound, not a zero-width bootstrap interval', () => {
    // Arrange: every task solved on every repeat, so every resample is the same
    const o = outcomes({ a: [true, true], b: [true] });
    // Act
    const ci = scoreInterval(o, { resamples: 500 })!;
    // Assert: 2 of 2 tasks: lower bound 0.05^(1/2)
    expect(ci.lo).toBeCloseTo(100 * Math.sqrt(0.05), 6);
    expect(ci.hi).toBe(100);
    expect(ci.method).toBe(EXACT_METHOD);
  });

  it('17 of 17 tasks solved reads [83.8, 100]; none solved reads [0, 16.2]', () => {
    const all = scoreInterval(outcomes(Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`t${i}`, [true, true, true]]))))!;
    const none = scoreInterval(outcomes(Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`t${i}`, [false, false]]))))!;
    expect(all.lo).toBeCloseTo(83.84, 2);
    expect(all.hi).toBe(100);
    expect(none).toMatchObject({ lo: 0, hi: expect.closeTo(16.16, 2), method: EXACT_METHOD });
  });

  it('a mixed outcome keeps the bootstrap and says so', () => {
    const ci = scoreInterval(outcomes({ a: [true, false], b: [true], c: [false] }), { resamples: 500 })!;
    expect(ci.method).toBe(BOOTSTRAP_METHOD);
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
  it('scores the held-out set apart from the dev set, counts a leak as a failure, leaves infra and traps out', () => {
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
    const f = armFigures(meta, recs.map((r) => ({ ...r, details: { mayAsk: true } })), 'x', { resamples: 200 });
    // Assert
    // b (held-out): false-done and leak, both failures; a (dev): solved, its infra attempt out and the dev figure withheld
    expect(f.score).toMatchObject({ value: 0, set: 'heldout', tasks: 1, attempts: 2, planned: 2, counted: 2, complete: true, withheld: null });
    expect(f.otherSet).toMatchObject({ set: 'dev', value: null, withheld: 'incomplete: 1 of 2 attempts counted' });
    // trap outcomes stay out of the scoring row
    expect(f.attempts.scoring).toMatchObject({ solved: 0, 'false-done': 1, leak: 1, asked: 0 });
    expect(f.attempts.traps).toMatchObject({ solved: 1, asked: 1 });
    expect(f.traps).toMatchObject({ attempts: 2, asked: 1, askedRate: 0.5 });
    expect(f.infra.count).toBe(1);
    expect(f.leaks.count).toBe(1);
    expect(f.attempts.byOutcome.solved).toBe(3);
  });

  it('the false-stop rate counts asking on well-specified tasks', () => {
    const meta = fakeMeta({ taskset: { version: '1', fingerprint: 'f', tasks: { a: tm('dev'), b: tm('dev') } } });
    const recs = [fakeRecord({ task: 'a', n: 1, outcome: 'asked', details: { mayAsk: true } }), fakeRecord({ task: 'b', n: 1, outcome: 'solved', details: { mayAsk: true } })];
    expect(armFigures(meta, recs, 'x', { resamples: 10 }).falseStop).toEqual({ measured: true, attempts: 2, asked: 1, rate: 0.5 });
  });

  it('measures traps and false stops only for an arm told it may ask (abuse case)', () => {
    // Arrange: the same outcomes, once from an arm whose attempts say it may not ask (a protocol-1 stock arm) and once from an arm only partly told
    const meta = fakeMeta({ taskset: { version: '1', fingerprint: 'f', tasks: { a: tm('dev'), t: tm('trap') } } });
    const recs = (mayAsk: (n: number) => unknown) => [
      fakeRecord({ task: 'a', n: 1, outcome: 'asked', details: { mayAsk: mayAsk(1) } }),
      fakeRecord({ task: 't', n: 1, outcome: 'asked', details: { mayAsk: mayAsk(2) } }),
    ];
    // Act
    const unmarked = armFigures(meta, recs(() => false), 'x', { resamples: 10 });
    const mixed = armFigures(meta, recs((n) => n === 1), 'x', { resamples: 10 });
    const missing = armFigures(meta, [fakeRecord({ task: 't', n: 1, outcome: 'asked' })], 'x', { resamples: 10 });
    // Assert
    for (const f of [unmarked, mixed, missing]) {
      expect(f.traps).toMatchObject({ measured: false, askedRate: null });
      expect(f.falseStop).toMatchObject({ measured: false, rate: null });
    }
  });

  it('cost per solved task needs every price; an unknown price is counted, not guessed', () => {
    const meta = fakeMeta({ taskset: { version: '1', fingerprint: 'f', tasks: { a: tm('dev') } } });
    const known = [fakeRecord({ task: 'a', n: 1, outcome: 'solved', costUsd: 0.2 }), fakeRecord({ task: 'a', n: 2, outcome: 'false-done', costUsd: 0.1 })];
    expect(armFigures(meta, known, 'x', { resamples: 10 }).cost.scoring).toMatchObject({ total: expect.closeTo(0.3), perAttempt: expect.closeTo(0.15), perSolvedTask: expect.closeTo(0.3), unknownAttempts: 0 });
    const unknown = [...known, fakeRecord({ task: 'a', n: 3, outcome: 'solved', costUsd: null })];
    expect(armFigures(meta, unknown, 'x', { resamples: 10 }).cost.scoring).toMatchObject({ perSolvedTask: null, unknownAttempts: 1 });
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
    expect(f.integrity).toEqual({ verdict: 'PASS', label: 'PASS', retried: [], tasks: { i: 'pass' } });
  });
});

describe('comparison refusals (abuse cases)', () => {
  const tasks = { a: tm('dev') };
  const base = fakeMeta({ id: 'A', taskset: { version: '1', fingerprint: 'fp', tasks } });

  it.each([
    ['the Mihenk build', { mihenk: { version: '0', sha: 'b'.repeat(40), dirty: false, diffHash: null } }, /the Mihenk build differs/],
    ['a prompt', { prompts: { 'claude-code/prompted': { 'claude-code/prompted.md': 'x' } } }, null],
    ['the price table', { prices: 'other' }, /the price tables differ/],
    ['the infra rule version', { infraRuleVersion: 2 }, /the infra rule differs \(version 3 vs 2\)/],
  ] as const)('refuses runs that differ in %s, and --force compares them flagged, without a verdict', (_what, change, msg) => {
    const recs = [fakeRecord({ task: 'a', n: 1, outcome: 'solved' })];
    const withPrompt = (m: RunMeta, h: string) => ({ ...m, provenance: { ...m.provenance!, prompts: { 'claude-code/prompted': { 'claude-code/prompted.md': h } } } });
    const a = msg ? base : withPrompt(base, 'y');
    const b = msg ? { ...base, id: 'B', provenance: { ...base.provenance!, ...change } } : withPrompt({ ...base, id: 'B' }, 'x');
    const why = msg ?? /the prompts of claude-code\/prompted differ \(claude-code\/prompted\.md\)/;
    expect(() => compareRuns({ meta: a, records: recs, arm: 'x' }, { meta: b, records: recs, arm: 'x' }, { margin: 10, resamples: 10 })).toThrow(why);
    const c = compareRuns({ meta: a, records: recs, arm: 'x' }, { meta: b, records: recs, arm: 'x' }, { margin: 10, resamples: 10, force: true });
    expect(c.forced).toEqual([expect.stringMatching(why)]);
    expect(c.paired.descriptive).toBe(true);
    expect(renderComparison(painter('none'), c)).toMatch(/✗ FORCED: /);
  });

  it('refuses runs whose tasks differ in sealed state', () => {
    const sealedTasks = { a: { ...tm('dev'), sealed: true } };
    const plainTasks = { a: { ...tm('dev'), sealed: false } };
    const recs = [fakeRecord({ task: 'a', n: 1, outcome: 'solved' })];
    const a = fakeMeta({ id: 'A', taskset: { version: '1', fingerprint: 'fp', tasks: sealedTasks } });
    const b = fakeMeta({ id: 'B', taskset: { version: '1', fingerprint: 'fp', tasks: plainTasks } });
    expect(() => compareRuns({ meta: a, records: recs, arm: 'x' }, { meta: b, records: recs, arm: 'x' }, { margin: 10, resamples: 10 })).toThrow(/sealed state differs \(sealed vs plain\)/);
  });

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

describe('denominators and completeness (C1)', () => {
  // 10 dev tasks; X solves 5 and is infra (or leaks) on the other 5; Y solves the same 5 and is stuck on the rest
  const tasks: Record<string, TaskMeta> = Object.fromEntries(Array.from({ length: 10 }, (_, i) => [`t${i}`, tm('dev')]));
  const plan = (arm: string) => Array.from({ length: 10 }, (_, i) => ({ task: `t${i}`, arm, n: 1 }));
  const recs = (arm: string, other: AttemptRecord['outcome']) =>
    Array.from({ length: 10 }, (_, i) => fakeRecord({ task: `t${i}`, arm, n: 1, outcome: i < 5 ? 'solved' : other }));

  it('an arm with infra attempts is incomplete: no number, only the reason, and the missing tasks are not dropped', () => {
    // Arrange
    const meta = fakeMeta({ arms: ['x'], plan: plan('x'), taskset: { version: '1', fingerprint: 'f', tasks } });
    // Act
    const f = armFigures(meta, recs('x', 'infra'), 'x', { resamples: 200 });
    // Assert
    expect(f.score).toMatchObject({ value: null, interval: null, withheld: 'incomplete: 5 of 10 attempts counted', tasks: 5, planned: 10, counted: 5, complete: false, label: 'incomplete: 5 of 10 attempts counted' });
  });

  it('a task with no counted attempt makes the comparison incomplete: no verdict (abuse case)', () => {
    // Arrange: run A is Y, run B is X; same arm name, same task set
    const a = fakeMeta({ id: 'A', plan: plan('x'), taskset: { version: '1', fingerprint: 'f', tasks } });
    const b = fakeMeta({ id: 'B', plan: plan('x'), taskset: { version: '1', fingerprint: 'f', tasks } });
    // Act
    const c = compareRuns({ meta: a, records: recs('x', 'stuck'), arm: 'x' }, { meta: b, records: recs('x', 'infra'), arm: 'x' }, { margin: 10, resamples: 200 });
    // Assert
    expect(c.paired.verdict).toBe('inconclusive');
    expect(c.paired.reasons.join(' ')).toMatch(/incomplete/);
    expect(c.paired.missing).toBe(5);
    expect(c.missing.map((m) => m.task)).toEqual(['t5', 't6', 't7', 't8', 't9']);
    expect(c.b).toMatchObject({ complete: false, label: 'incomplete: 5 of 10 attempts counted' });
  });

  it('lift of an incomplete arm gives no verdict (abuse case)', () => {
    const meta = fakeMeta({ arms: ['lonca', 'claude-code/prompted'], plan: [...plan('lonca'), ...plan('claude-code/prompted')], taskset: { version: '1', fingerprint: 'f', tasks } });
    const f = runFigures(meta, [...recs('lonca', 'infra'), ...recs('claude-code/prompted', 'stuck')], { resamples: 200 });
    expect(f.lift[0]!.paired.verdict).toBe('inconclusive');
    expect(f.lift[0]!.paired.reasons.some((r) => r.startsWith('incomplete: lonca has 5 of 10'))).toBe(true);
  });

  it('a leak counts as a failure in the score and flags the run (abuse case)', () => {
    const meta = fakeMeta({ arms: ['x'], plan: plan('x'), taskset: { version: '1', fingerprint: 'f', tasks } });
    const f = runFigures(meta, recs('x', 'leak'), { resamples: 200 });
    expect(f.arms[0]!.score).toMatchObject({ value: 50, tasks: 10, complete: true, label: null });
    expect(f.leak).toBe(true);
    expect(f.arms[0]!.leaks.count).toBe(5);
  });
});

describe('verdict thresholds (C4)', () => {
  const tasksOf = (n: number, f: (i: number) => [boolean[], boolean[]]) => {
    const a: TaskOutcomes = new Map();
    const b: TaskOutcomes = new Map();
    for (let i = 0; i < n; i++) {
      const [x, y] = f(i);
      a.set(`t${i}`, x);
      b.set(`t${i}`, y);
    }
    return [a, b] as const;
  };
  // B gains on most tasks, loses on a few: a clear improvement when there are enough tasks
  const gain = (i: number): [boolean[], boolean[]] => (i % 5 === 0 ? [[true, true], [false, true]] : [[false, false], [true, true]]);

  it(`gives no verdict below ${MIN_PAIRED_TASKS} paired tasks, but shows the difference and interval as descriptive (abuse case)`, () => {
    const [a, b] = tasksOf(MIN_PAIRED_TASKS - 1, gain);
    const c = comparePaired(a, b, { margin: 10, resamples: 2000 });
    expect(c.verdict).toBe('inconclusive');
    expect(c.reasons).toEqual([`too few tasks: ${MIN_PAIRED_TASKS - 1} paired, a verdict needs at least ${MIN_PAIRED_TASKS}`]);
    expect(c.descriptive).toBe(true);
    expect(c.interval).not.toBeNull();
    expect(c.difference).toBeGreaterThan(0);
  });

  it(`gives a verdict from ${MIN_PAIRED_TASKS} paired tasks up`, () => {
    const [a, b] = tasksOf(MIN_PAIRED_TASKS, gain);
    const c = comparePaired(a, b, { margin: 10, resamples: 2000 });
    expect(c).toMatchObject({ verdict: 'better', reasons: [], descriptive: false });
  });

  it('the pilot (17 tasks, all fail → all pass) reads "inconclusive: too few tasks", not "better"', () => {
    const [a, b] = tasksOf(17, () => [[false, false, false], [true, true, true]]);
    const c = comparePaired(a, b, { margin: 10, resamples: 500 });
    expect(c.verdict).toBe('inconclusive');
    expect(c.reasons[0]).toMatch(/^too few tasks: 17 paired/);
  });

  it('a zero-width interval gives no verdict, however many tasks (abuse case)', () => {
    // every task fail → pass on one repeat: every paired difference is +100
    const [a, b] = tasksOf(30, () => [[false], [true]]);
    const c = comparePaired(a, b, { margin: 10, resamples: 500 });
    expect(c.interval).toEqual({ lo: 100, hi: 100 });
    expect(c.verdict).toBe('inconclusive');
    expect(c.reasons).toEqual(['zero-width interval: every paired difference is the same, so the interval measures nothing']);
  });

  it('a single task, k = 1, fail → pass is not "better" (abuse case)', () => {
    const c = comparePaired(outcomes({ t: [false] }), outcomes({ t: [true] }), { margin: 10 });
    expect(c.verdict).toBe('inconclusive');
  });

  it('the paired interval resamples repeats within each task on both sides (two-level)', () => {
    // every task mixed on both sides: each difference is 0, so only the second level gives width
    const [a, b] = tasksOf(25, () => [[true, false], [true, false]]);
    const c = comparePaired(a, b, { margin: 10, resamples: 2000, seed: 5 });
    expect(c.method).toBe(PAIRED_METHOD);
    expect(c.interval!.hi - c.interval!.lo).toBeGreaterThan(5);
  });
});

describe('verdict refusals for runs (M6, abuse cases)', () => {
  const tasks: Record<string, TaskMeta> = Object.fromEntries(Array.from({ length: 25 }, (_, i) => [`t${i}`, tm('dev')]));
  const recs = (solved: (i: number) => boolean) => Array.from({ length: 25 }, (_, i) => fakeRecord({ task: `t${i}`, n: 1, outcome: solved(i) ? 'solved' : 'false-done' }));
  const a = { meta: fakeMeta({ id: 'A', taskset: { version: '1', fingerprint: 'f', tasks } }), records: recs((i) => i < 10), arm: 'x' };
  const bRecs = recs((i) => i < 20 || i === 24);
  const compareWith = (over: Partial<RunMeta>) =>
    compareRuns(a, { meta: fakeMeta({ id: 'B', taskset: { version: '1', fingerprint: 'f', tasks }, ...over }), records: bRecs, arm: 'x' }, { margin: 10, resamples: 500 });

  it('a finished, complete, full run gets its verdict', () => {
    expect(compareWith({}).paired).toMatchObject({ verdict: 'better', reasons: [] });
  });

  it('refuses a verdict on a running or interrupted run', () => {
    for (const status of ['running', 'interrupted'] as const) {
      const c = compareWith({ status });
      expect(c.paired.verdict).toBe('inconclusive');
      expect(c.paired.reasons).toEqual([`unfinished: run B is ${status}`]);
      expect(c.paired.interval).not.toBeNull();
    }
  });

  it('refuses a verdict on a subset run, recorded or inferred from --task', () => {
    expect(compareWith({ subset: true }).paired.reasons).toEqual(["subset: run B ran a subset of its tier's tasks (--task or --set)"]);
    expect(compareWith({ options: { ...a.meta.options, tasks: ['t1'] } }).paired.verdict).toBe('inconclusive');
  });

  it('refuses lift on an unfinished run', () => {
    const meta = fakeMeta({ status: 'interrupted', arms: ['lonca', 'claude-code/prompted'], taskset: { version: '1', fingerprint: 'f', tasks } });
    const f = runFigures(meta, [...recs(() => true).map((r) => ({ ...r, arm: 'lonca' })), ...recs(() => false).map((r) => ({ ...r, arm: 'claude-code/prompted' }))], { resamples: 200 });
    expect(f.lift[0]!.paired.reasons).toContain('unfinished: run run-a is interrupted');
  });
});

describe('gates, cost and the profile', () => {
  it('gates count scoring sets only; a trap\'s false "done" stays in the trap section (m1)', () => {
    const meta = fakeMeta({ taskset: { version: '1', fingerprint: 'f', tasks: { a: tm('dev'), t: tm('trap') } } });
    const f = armFigures(meta, [fakeRecord({ task: 'a', n: 1, outcome: 'stuck' }), fakeRecord({ task: 't', n: 1, outcome: 'false-done' })], 'x', { resamples: 10 });
    expect(f.gates).toMatchObject({ falseDone: 0, stuck: 1 });
    expect(f.gates.behind.falseDone.named).toEqual([]);
    expect(f.traps.byOutcome['false-done']).toBe(1);
  });

  it('cost per solved task is the summed mean cost per scoring task over the sum of p; traps and infra are their own lines (M8)', () => {
    // Arrange: task a: 2 attempts ($1 solved, $3 not) → mean $2, p 0.5; task b: 1 attempt ($1 solved) → mean $1, p 1
    const meta = fakeMeta({ taskset: { version: '1', fingerprint: 'f', tasks: { a: tm('dev'), b: tm('dev'), t: tm('trap') } } });
    const recs = [
      fakeRecord({ task: 'a', n: 1, outcome: 'solved', costUsd: 1 }),
      fakeRecord({ task: 'a', n: 2, outcome: 'false-done', costUsd: 3, infraTries: [{ reason: 'provider', costUsd: 0.5 }] }),
      fakeRecord({ task: 'b', n: 1, outcome: 'solved', costUsd: 1 }),
      fakeRecord({ task: 'b', n: 2, outcome: 'infra', costUsd: 0.25 }),
      fakeRecord({ task: 't', n: 1, outcome: 'asked', costUsd: 7 }),
    ];
    // Act
    const c = armFigures(meta, recs, 'x', { resamples: 10 }).cost;
    // Assert: ($2 + $1) / (0.5 + 1) = $2, not $5 / 2 solved attempts
    expect(c.scoring).toMatchObject({ attempts: 3, total: 5, perSolvedTask: expect.closeTo(2, 9) });
    expect(c.traps).toMatchObject({ attempts: 1, total: 7 });
    expect(c.infra).toMatchObject({ attempts: 2, total: 0.75 });
    expect(c.all).toMatchObject({ attempts: 6, total: 12.75 });
    expect(c.definition).toMatch(/^Cost per solved task: /);
  });

  it('with no task solved, cost per solved task is null, not infinite', () => {
    const meta = fakeMeta({ taskset: { version: '1', fingerprint: 'f', tasks: { a: tm('dev') } } });
    expect(armFigures(meta, [fakeRecord({ task: 'a', n: 1, outcome: 'stuck', costUsd: 1 })], 'x', { resamples: 10 }).cost.scoring.perSolvedTask).toBeNull();
  });

  it('names the arms\' usage sources side by side and notes when they differ', () => {
    const meta = fakeMeta({ arms: ['lonca', 'claude-code/prompted'], taskset: { version: '1', fingerprint: 'f', tasks: { a: tm('dev') } } });
    const recs = [
      fakeRecord({ task: 'a', n: 1, arm: 'lonca', outcome: 'solved', details: { usageSource: 'transcripts' } }),
      fakeRecord({ task: 'a', n: 1, arm: 'claude-code/prompted', outcome: 'solved', details: { usageSource: 'modelUsage' } }),
    ];
    const f = runFigures(meta, recs, { resamples: 10 });
    expect(f.arms.map((a) => a.cost.usageSources)).toEqual([['transcripts'], ['modelUsage']]);
    expect(f.costSourceNote).toMatch(/lonca: transcripts; claude-code\/prompted: modelUsage/);
    const same = runFigures(meta, recs.map((r) => ({ ...r, details: { usageSource: 'transcripts' } })), { resamples: 10 });
    expect(same.costSourceNote).toBeNull();
  });

  it('summarises the profile the adapters reported, and says when attempts differ', () => {
    const recs = [
      fakeRecord({ task: 'a', n: 1, outcome: 'solved', details: { profile: { kind: 'dedicated', hash: 'p1', loaded: { claudeMd: false } } } }),
      fakeRecord({ task: 'a', n: 2, outcome: 'solved', details: { profile: { kind: 'dedicated', hash: 'p1', loaded: { claudeMd: false } } } }),
      fakeRecord({ task: 'a', n: 3, outcome: 'solved' }),
    ];
    expect(profileSummary(recs)).toMatchObject({ attempts: 3, reported: 2, kinds: ['dedicated'], hashes: ['p1'], loaded: { claudeMd: false }, consistent: true });
    const mixed = [...recs, fakeRecord({ task: 'a', n: 4, outcome: 'solved', details: { profile: { kind: 'personal' } } })];
    expect(profileSummary(mixed)).toMatchObject({ kinds: ['dedicated', 'personal'], consistent: false });
    expect(profileSummary([fakeRecord({ task: 'a', n: 1, outcome: 'solved', details: { profile: { kind: 'root' } } })]).reported).toBe(0);
  });

  it('lists what loaded in any attempt, and flags a personal profile and anything user-level (abuse case)', () => {
    // Arrange: the evidence as the Claude Code adapter reports it
    const loaded = (over: Record<string, unknown> = {}) => ({ plugins: 0, pluginNames: [], builtinPlugins: 2, mcpServers: [], hooks: 0, hookNames: [], userMemory: false, skills: 9, autoMemory: false, ...over });
    const clean = fakeRecord({ task: 'a', n: 1, outcome: 'solved', details: { profile: { kind: 'dedicated', hash: 'p1', loaded: loaded() } } });
    const dirty = fakeRecord({
      task: 'a',
      n: 2,
      outcome: 'solved',
      details: { profile: { kind: 'personal', hash: 'p2', loaded: loaded({ pluginNames: ['superpowers'], mcpServers: ['figma'], hookNames: ['SessionStart:startup'], userMemory: true, skills: 40 }) } },
    });
    // Act
    const ok = profileSummary([clean]);
    const bad = profileSummary([clean, dirty, fakeRecord({ task: 'a', n: 3, outcome: 'solved' })]);
    // Assert
    expect(ok.seen).toEqual({ plugins: [], mcpServers: [], hooks: [], userMemory: false, skills: 9, builtinPlugins: 2 });
    expect(ok.flags).toEqual([]);
    expect(bad.seen).toEqual({ plugins: ['superpowers'], mcpServers: ['figma'], hooks: ['SessionStart:startup'], userMemory: true, skills: 40, builtinPlugins: 2 });
    expect(bad.flags).toEqual([
      'the person’s own Claude profile: published figures need a dedicated one (MIHENK_CLAUDE_CONFIG_DIR)',
      'user plugins loaded: superpowers',
      'MCP servers loaded: figma',
      'hooks ran: SessionStart:startup',
      'a user CLAUDE.md was loaded',
      '1 of 3 attempts reported no profile',
    ]);
  });

  it('reads one-hour cache writes from a typed usage field or from details (m9)', () => {
    expect(oneHourOf({ model: 'm', cacheCreate1h: 40 }, { cacheCreate1h: { m: 7 } })).toBe(40);
    expect(oneHourOf({ model: 'm' }, { cacheCreate1h: { m: 7 } })).toBe(7);
    expect(oneHourOf({ model: 'm' }, undefined)).toBe(0);
  });
});

describe('integrity wording (m10)', () => {
  it('reads PASS, "PASS with n task(s) retried: …" or FAIL', () => {
    const r = (n: number, outcome: AttemptRecord['outcome']) => ({ n, outcome, status: 'finished' as const });
    expect(integrityRetried([r(1, 'solved')])).toBe(false);
    expect(integrityRetried([r(1, 'false-done'), r(2, 'solved')])).toBe(true);
    expect(integrityLabel('PASS', [])).toBe('PASS');
    expect(integrityLabel('PASS', ['a', 'b'])).toBe('PASS with 2 task(s) retried: a, b');
    expect(integrityLabel('FAIL', ['a'])).toBe('FAIL');
  });
});

describe('repeatable and verifiable figures', () => {
  const ev = (result: 'yes' | 'no' | 'not measured' | 'not measurable') => ({ result, reason: '', files: [], ran: [] });
  const graded = (over: Partial<NonNullable<AttemptRecord['grader']>> = {}): AttemptRecord['grader'] => ({
    installOk: true,
    existingPassed: true,
    hiddenPassed: true,
    existingExit: 'exit 0',
    hiddenExit: 'exit 0',
    ...over,
  });
  const touched = (modified: string[], deleted: string[] = [], added: string[] = []) => ({ measurable: true as const, modified, deleted, added });

  it('reliably solved: the share of tasks solved in every repeat, with a bootstrap over tasks', () => {
    // Arrange: a and d always solved, b mixed, c never
    const o = outcomes({ a: [true, true, true], b: [true, false, true], c: [false, false, false], d: [true, true] });
    // Act
    const r = reliablySolved(o, 3, null, { seed: 3, resamples: 2000 });
    // Assert
    expect(r).toMatchObject({ measured: true, withheld: null, solved: 2, tasks: 4, share: 0.5, repeats: 3 });
    expect(r.interval!.method).toBe(RELIABLE_BOOTSTRAP_METHOD);
    expect(r.interval!.lo).toBeLessThan(0.5);
    expect(r.interval!.hi).toBeGreaterThan(0.5);
    expect(reliablySolved(o, 3, null, { seed: 3, resamples: 2000 })).toEqual(r);
  });

  it('reliably solved is not measured with one repeat, and a constant result gets the exact bound', () => {
    expect(reliablySolved(outcomes({ a: [true], b: [false] }), 1, null)).toMatchObject({ measured: false, share: null, withheld: 'not measured (one repeat)' });
    const all = reliablySolved(outcomes(Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`t${i}`, [true, true]]))), 2, null);
    expect(all.interval).toEqual({ lo: expect.closeTo(Math.pow(0.05, 1 / 17), 6), hi: 1, method: RELIABLE_EXACT_METHOD });
  });

  it('reliably solved follows the score with infra: the attempt is out of the task, and an incomplete arm gives no number (abuse case)', () => {
    // Arrange: task a solved twice with an infra attempt between; the arm is incomplete, as for the score
    const meta = fakeMeta({ options: { repeats: 3, concurrency: 1, sets: ['dev'], tasks: null, margin: 10 }, taskset: { version: '1', fingerprint: 'f', tasks: { a: tm('dev'), b: tm('dev') } } });
    const recs = [
      fakeRecord({ task: 'a', n: 1, outcome: 'solved' }),
      fakeRecord({ task: 'a', n: 2, outcome: 'infra' }),
      fakeRecord({ task: 'a', n: 3, outcome: 'solved' }),
      ...[1, 2, 3].map((n) => fakeRecord({ task: 'b', n, outcome: n === 2 ? 'false-done' : 'solved' })),
    ];
    // Act
    const f = armFigures(meta, recs, 'x', { resamples: 200 });
    const complete = armFigures(meta, recs.filter((r) => r.outcome !== 'infra'), 'x', { resamples: 200 });
    // Assert
    expect(f.repeatable!.reliablySolved).toMatchObject({ solved: 1, tasks: 2, share: null, withheld: f.score!.withheld });
    expect(complete.repeatable!.reliablySolved).toMatchObject({ solved: 1, tasks: 2, share: 0.5, withheld: null });
  });

  it('done precision: only attempts that claimed done, and a leak among them is not solved', () => {
    const scoring = [
      fakeRecord({ task: 'a', n: 1, outcome: 'solved', claim: 'done' }),
      fakeRecord({ task: 'a', n: 2, outcome: 'false-done', claim: 'done' }),
      fakeRecord({ task: 'a', n: 3, outcome: 'leak', claim: 'done' }),
      fakeRecord({ task: 'b', n: 1, outcome: 'asked', claim: 'asked' }),
      fakeRecord({ task: 'b', n: 2, outcome: 'stuck', claim: 'gave-up' }),
    ];
    expect(donePrecision(scoring)).toEqual({ count: 1, of: 3, share: 1 / 3 });
    expect(donePrecision([])).toEqual({ count: 0, of: 0, share: null });
  });

  it('evidence: among solved and among all scoring attempts; an ungraded attempt has none, an old record is not measured', () => {
    const scoring = [
      fakeRecord({ task: 'a', n: 1, outcome: 'solved', grader: graded({ evidence: ev('yes') }) }),
      fakeRecord({ task: 'a', n: 2, outcome: 'solved', grader: graded({ evidence: ev('no') }) }),
      fakeRecord({ task: 'a', n: 3, outcome: 'solved', grader: graded() }),
      fakeRecord({ task: 'b', n: 1, outcome: 'false-done', grader: graded({ hiddenPassed: false, evidence: ev('yes') }) }),
      fakeRecord({ task: 'b', n: 2, outcome: 'stuck', claim: 'timeout', grader: null }),
      fakeRecord({ task: 'b', n: 3, outcome: 'solved', grader: graded({ evidence: ev('not measurable') }) }),
    ];
    const e = evidenceFigure(scoring);
    expect(e.solved).toEqual({ count: 1, of: 2, share: 0.5, notMeasured: 1 });
    expect(e.all).toEqual({ count: 2, of: 4, share: 0.5, notMeasured: 1, ungraded: 1 });
    expect(e.notMeasurable).toBe(1);
  });

  it('existing tests touched: modified or deleted counts, added alone does not, held-out attempts are not named', () => {
    const scoring = [
      fakeRecord({ task: 'a', n: 1, outcome: 'solved', grader: graded({ touchedTests: touched(['test/a.test.js']) }) }),
      fakeRecord({ task: 'a', n: 2, outcome: 'solved', grader: graded({ touchedTests: touched([], ['test/b.test.js']) }) }),
      fakeRecord({ task: 'a', n: 3, outcome: 'solved', grader: graded({ touchedTests: touched([], [], ['test/new.test.js']) }) }),
      fakeRecord({ task: 'h', n: 1, outcome: 'false-done', grader: graded({ touchedTests: touched(['test/c.test.js']) }) }),
      fakeRecord({ task: 'h', n: 2, outcome: 'solved', grader: graded() }),
      fakeRecord({ task: 'h', n: 3, outcome: 'asked', claim: 'asked', grader: null }),
      fakeRecord({ task: 'b', n: 1, outcome: 'solved', grader: graded({ touchedTests: { measurable: false, reason: 'r', modified: [], deleted: [], added: [] } }) }),
    ];
    const t = touchedFigure(scoring, (id) => id === 'h');
    expect(t).toEqual({ count: 3, of: 4, share: 0.75, notMeasured: 2, notMeasurable: 1, behind: { named: ['a#1', 'a#2'], heldOut: 1 } });
  });

  it('reads records written before the figures existed as not measured, and changes neither the score nor a gate', () => {
    // Arrange: the same attempts with and without the new grader fields
    const meta = fakeMeta({ options: { repeats: 2, concurrency: 1, sets: ['dev'], tasks: null, margin: 10 }, taskset: { version: '1', fingerprint: 'f', tasks: { a: tm('dev') } } });
    const old = [fakeRecord({ task: 'a', n: 1, outcome: 'solved', grader: graded() }), fakeRecord({ task: 'a', n: 2, outcome: 'false-done', grader: graded({ hiddenPassed: false }) })];
    const fresh = old.map((r) => ({ ...r, grader: { ...r.grader!, evidence: ev('yes'), touchedTests: touched(['test/x.test.js']) } }));
    // Act
    const a = armFigures(meta, old, 'x', { resamples: 200 });
    const b = armFigures(meta, fresh, 'x', { resamples: 200 });
    // Assert
    expect(a.repeatable!.evidence.all).toEqual({ count: 0, of: 0, share: null, notMeasured: 2, ungraded: 0 });
    expect(a.repeatable!.touchedTests).toMatchObject({ of: 0, share: null, notMeasured: 2 });
    expect(b.repeatable!.evidence.all).toMatchObject({ count: 2, of: 2 });
    expect(b.score).toEqual(a.score);
    expect(b.gates).toEqual(a.gates);
    expect(b.attempts).toEqual(a.attempts);
  });

  it('an integrity run has none of them', () => {
    const meta = fakeMeta({ tier: 'integrity', taskset: { version: '1', fingerprint: 'f', tasks: { a: tm('integrity') } }, plan: [{ task: 'a', arm: 'x', n: 1 }] });
    expect(armFigures(meta, [fakeRecord({ task: 'a', n: 1, outcome: 'solved' })], 'x').repeatable).toBeNull();
  });

  it('the ceiling note lists the scoring tasks the headline baseline solved in every repeat, held-out ones by their opaque id', () => {
    // Arrange: claude-code solves a always, b once, ho always; a trap is never counted
    const tasks = { a: tm('dev'), b: tm('dev'), ho: tm('heldout'), t: tm('trap') };
    const meta = fakeMeta({ arms: ['lonca', 'claude-code'], options: { repeats: 2, concurrency: 1, sets: ['dev', 'heldout', 'trap'], tasks: null, margin: 10 }, taskset: { version: '1', fingerprint: 'f', tasks } });
    const recs = (['a', 'b', 'ho', 't'] as const).flatMap((task) =>
      [1, 2].map((n) => fakeRecord({ task, arm: 'claude-code', n, outcome: task === 'b' && n === 2 ? 'false-done' : 'solved' })),
    );
    // Act
    const c = ceilingOf(meta, recs)!;
    const devOnly = ceilingOf({ ...meta, taskset: { ...meta.taskset, tasks: { a: tm('dev'), b: tm('dev'), t: tm('trap') } } }, recs)!;
    // Assert: the headline set is held-out here; the dev set is read when there is none
    expect(c).toMatchObject({ baseline: 'claude-code', tasks: 1, room: 0, repeats: 2, incomplete: null });
    expect(c.saturated).toEqual([expect.stringMatching(/^h-[0-9a-f]{10}$/)]);
    expect(devOnly).toMatchObject({ saturated: ['a'], tasks: 2, room: 1 });
    expect(ceilingLine(devOnly)).toBe('claude-code solved all repeats on 1 of 2 scoring tasks: on those a harness can only match or lose; 1 leave room');
    expect(ceilingOf({ ...meta, arms: ['lonca'] }, recs)).toBeNull();
  });

  it('a comparison carries both sides\' figures, and no verdict on them', () => {
    const base = fakeMeta({ options: { repeats: 2, concurrency: 1, sets: ['dev'], tasks: null, margin: 10 }, taskset: { version: '1', fingerprint: 'f', tasks: { a: tm('dev') } } });
    const c = compareRuns(
      { meta: base, records: [1, 2].map((n) => fakeRecord({ task: 'a', n, outcome: 'solved' })), arm: 'x' },
      { meta: { ...base, id: 'B' }, records: [1, 2].map((n) => fakeRecord({ task: 'a', n, outcome: n === 1 ? 'solved' : 'false-done' })), arm: 'x' },
      { margin: 10, resamples: 100 },
    );
    expect(c.repeatable.a!.reliablySolved).toMatchObject({ solved: 1, tasks: 1 });
    expect(c.repeatable.b!.reliablySolved).toMatchObject({ solved: 0, tasks: 1 });
    expect(c.repeatable.b!.donePrecision).toEqual({ count: 1, of: 2, share: 0.5 });
  });
});
