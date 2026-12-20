import { describe, expect, it } from 'vitest';
import { comparabilityDifferences, runFigures } from '../src/figures/index.js';
import type { TaskMeta } from '../src/runner/types.js';
import { fakeMeta, fakeRecord } from './helpers/env.js';

function setup() {
  const arms = ['candidate', 'claude-code'];
  const ids = Array.from({ length: 22 }, (_, i) => `secret-${i}`);
  const task: TaskMeta = {
    hash: 'h', set: 'heldout', track: 'real', sealed: true, expect: 'solved', fixture: 'f',
    tags: { complexity: 'low', area: 'backend', kind: 'bugfix' }, budget: { minutes: 10 },
  };
  const meta = fakeMeta({
    arms,
    taskset: { version: '1', fingerprint: 'fp', tasks: Object.fromEntries(ids.map((id) => [id, task])) },
    plan: ids.flatMap((id) => arms.map((arm) => ({ task: id, arm, n: 1 }))),
  });
  const records = meta.plan.map((p, i) => fakeRecord({ ...p, outcome: p.arm === 'candidate' || i < 8 ? 'solved' : 'false-done', details: { profile: { kind: 'dedicated' } } }));
  return { meta, records };
}

describe('paired inference and publication controls', () => {
  it('allows a complete pair and keeps generic tools without Claude profiles compatible', () => {
    const { meta, records } = setup();
    for (const r of records) if (r.arm === 'candidate') delete r.details;
    const fig = runFigures(meta, records, { resamples: 100 });
    expect(fig.public.publishable).toBe(true);
    expect(fig.lift[0]!.paired.verdict).toBe('better');
  });

  const invalid: [string, (input: ReturnType<typeof setup>) => void][] = [
    ['subset', ({ meta }) => { meta.subset = true; }],
    ['forced resume', ({ meta }) => { meta.resumes = [{ at: '', forced: ['changed'] }]; }],
    ['missing planned slot', ({ meta }) => { meta.plan.shift(); }],
    ['duplicate planned slot', ({ meta }) => { meta.plan.push(meta.plan[1]!); }],
    ['duplicate attempt', ({ records }) => { records.push(records[0]!); }],
    ['missing task in both plan and results', ({ meta, records }) => { meta.plan.splice(0, 2); records.splice(0, 2); }],
    ['wrong task hash', ({ records }) => { records[1]!.taskHash = 'old'; }],
    ['wrong repeat', ({ records }) => { records[0]!.n = 2; }],
    ['missing profile', ({ records }) => { delete records[1]!.details; }],
    ['silent Claude adapter', ({ meta, records }) => {
      meta.versions.arms.candidate = { claude: 'v1' };
      for (const r of records) if (r.arm === 'candidate') delete r.details;
    }],
    ['profile drift', ({ records }) => { records[0]!.details = { profile: { kind: 'dedicated', hash: 'changed' } }; }],
    ['user memory', ({ records }) => { for (const r of records) r.details = { profile: { kind: 'dedicated', loaded: { userMemory: true } } }; }],
    ['asymmetric caps', ({ meta }) => {
      const tier = { usd: 1, from: 'tier' as const, attempts: 1 };
      meta.budget = { honours: {}, match: { arm: 'a', arms: ['candidate'], run: 'r', overall: 1, attempts: 1, tiers: { low: tier, medium: tier, high: tier, 'very-high': tier } } };
    }],
  ];
  it.each(invalid)('withholds publication and verdict for %s', (_, change) => {
    const input = setup();
    change(input);
    const fig = runFigures(input.meta, input.records, { resamples: 100 });
    expect(fig.public.publishable).toBe(false);
    expect(fig.lift[0]!.paired.verdict).toBe('inconclusive');
    expect([...fig.public.reasons, ...fig.lift[0]!.paired.reasons].join(' ')).not.toContain('secret-');
  });

  it('refuses comparisons across different shared caps', () => {
    const { meta } = setup();
    expect(comparabilityDifferences(meta, { ...meta, options: { ...meta.options, sharedBudgetUsd: 2 } })).toContain('the shared USD caps differ');
  });
});
