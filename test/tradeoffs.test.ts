import { describe, expect, it } from 'vitest';
import { headlinePredicate } from '../src/figures/counted.js';
import type { LiftFigure } from '../src/figures/index.js';
import { tradeoffs } from '../src/figures/tradeoffs.js';
import { comparisonRows } from '../src/report/tradeoffs.js';
import { planAttempts } from '../src/runner/plan.js';
import type { AttemptRecord, TaskMeta } from '../src/runner/types.js';
import { fakeMeta, fakeRecord } from './helpers/env.js';

function run(repeats = 2) {
  const task: TaskMeta = { hash: 'h', set: 'heldout', expect: 'solved', fixture: 'f', track: 'real', budget: { minutes: 1 },
    tags: { complexity: 'low', area: 'backend', kind: 'bugfix' } };
  const arms = ['left', 'right'];
  const tasks = { secret1: task, secret2: task, trap: { ...task, set: 'trap' as const } };
  const meta = fakeMeta({ arms, plan: planAttempts(Object.keys(tasks), arms, repeats), taskset: { version: '1', fingerprint: 'f', tasks } });
  meta.options.repeats = repeats;
  const records = meta.plan.map((p) => {
    const left = p.arm === 'left';
    return fakeRecord({ ...p, outcome: p.task === 'trap' ? 'infra' : p.task === 'secret1' && left ? 'false-done' :
      p.task === 'secret2' && p.n === 2 ? 'broke-existing' : 'solved',
      replies: left ? [{ question: '?', answer: 'yes' }] : undefined,
      toolMs: left ? 100 : 120, costUsd: left ? 1 : 2, budgetUsd: p.task === 'secret1' ? 2 : 1,
      usage: [{ model: 'm', input: 1, output: 1, cacheCreate: 0, cacheRead: 0 }],
    });
  });
  return { meta, records, read: (a = 'left', b = 'right') => tradeoffs(meta, records, a, b, headlinePredicate(meta)) };
}

describe('paired tradeoffs', () => {
  it('contrasts the same tasks, excludes traps and counts an over-cap solution only in the unconstrained figures', () => {
    const { read } = run();
    expect(read()).toEqual({
      tasks: 2, wins: 1, ties: 1, losses: 0,
      autonomous: { a: 0, b: 75, delta: 75 },
      falseDone: { a: 50, b: 0, delta: -50 },
      brokeExisting: { a: 25, b: 25, delta: 0 },
      reliable: { a: 0, b: 50, delta: 50 },
      durationMs: { a: 100, b: 120, delta: 20 },
      costUsd: { a: 1, b: 2, delta: 1 },
      withinBudget: { a: 25, b: 50, delta: 25 },
      replies: { a: 1, b: 0, delta: -1 },
      looks: { a: 0, b: 0, delta: 0 },
      // the left side's record says it was answered and not when: nothing is made up for it
      neededMs: null,
    });
    const reverse = read('right', 'left')!;
    expect(reverse).toMatchObject({ wins: 0, ties: 1, losses: 1 });
    for (const k of ['autonomous','falseDone','brokeExisting','reliable','durationMs','costUsd','withinBudget','replies'] as const) {
      const { a, b, delta } = read()![k]!;
      expect(reverse[k]).toEqual({ a: b, b: a, delta: 0 - delta });
    }
  });

  it('compares how long a person was needed where every attempt says it, and shows the row only where one was', () => {
    const { records, read } = run();
    const rows = () => comparisonRows({ tradeoffs: read() } as LiftFigure).map((r) => r.join('  '));
    for (const r of records) if (r.arm === 'left') r.neededMs = 90_000;
    expect(read()!.neededMs).toEqual({ a: 90_000, b: 0, delta: -90_000 });
    expect(rows()).toContain('Time a person was needed per attempt  90.0 s  0.0 s  -90.0 s');
    for (const r of records) Object.assign(r, { neededMs: 0, replies: undefined });
    expect(rows().join()).not.toContain('a person was needed');
  });

  it.each<Partial<AttemptRecord>>([{ outcome: 'infra' }, { status: 'aborted' }, { n: 2 }, { n: 3 }, { taskHash: 'other' }])(
    'withholds for an invalid record %j', (change) => {
      const { records, read } = run();
      Object.assign(records[0]!, change);
      expect(read()).toBeNull();
    });

  it('cannot lose a task from both plans and both arms unnoticed', () => {
    const { meta, records, read } = run();
    meta.plan = meta.plan.filter((p) => p.task !== 'secret1');
    records.splice(0, records.length, ...records.filter((r) => r.task !== 'secret1'));
    expect(read()).toBeNull();
  });

  it.each<Partial<AttemptRecord>>([{ usage: [] }, { costUsd: null }, { costUsd: -1 }])('withholds both price metrics with %j', (change) => {
    const { records, read } = run();
    Object.assign(records[0]!, change);
    expect(read()).toMatchObject({ costUsd: null, withinBudget: null, wins: 1 });
  });

  it.each([undefined, 0, 1, Infinity])('withholds only the capped rate for an absent, invalid or unequal cap %s', (cap) => {
    const { records, read } = run();
    records[0]!.budgetUsd = cap;
    expect(read()).toMatchObject({ costUsd: { delta: 1 }, withinBudget: null });
  });

  it('leaves unavailable observations unknown', () => {
    const { meta, records, read } = run(1);
    meta.provenance = undefined;
    delete records[0]!.toolMs;
    expect(read()).toMatchObject({ autonomous: null, replies: null, reliable: null, durationMs: null });
  });
});
