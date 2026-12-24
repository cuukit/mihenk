import { describe, expect, it } from 'vitest';
import { neededOf, personTime } from '../src/runner/person-time.js';
import type { AttemptRecord } from '../src/runner/types.js';
import { fakeRecord } from './helpers/env.js';

/* How long a person was needed: one computation for every arm (docs/figures.md, "Person effort"). */

describe('how long a person was needed', () => {
  it('runs from the hand-over to the last thing asked of them, whatever it was', () => {
    for (const kind of ['message', 'answer', 'look', 'question', 'handover'] as const) {
      const last = { kind, at: 61_000, ...(kind === 'handover' ? { issues: ['b'] } : {}) };
      expect(personTime([{ kind: 'handover', at: 1_000, issues: ['a'] }, { kind: 'look', at: 31_000 }, last])!.neededMs, kind).toBe(60_000);
    }
  });

  it('is zero for a side nobody had to come back to, and counts what was handed over, in order', () => {
    expect(personTime([{ kind: 'handover', at: 5, issues: ['a', 'b'] }])).toEqual({ neededMs: 0, handOvers: [{ atMs: 0, issues: ['a', 'b'] }] });
    expect(personTime([{ kind: 'handover', at: 50, issues: ['b'] }, { kind: 'handover', at: 5, issues: ['a'] }])!.handOvers).toEqual([{ atMs: 0, issues: ['a'] }, { atMs: 45, issues: ['b'] }]);
  });

  it('is not known where nothing was handed over or nobody wrote it down, and never negative (abuse case)', () => {
    expect(personTime(undefined)).toBeNull();
    expect(personTime([])).toBeNull();
    expect(personTime([{ kind: 'look', at: 9 }])).toBeNull();
    expect(personTime([{ kind: 'handover', at: 100 }, { kind: 'look', at: 40 }])).toEqual({ neededMs: 0, handOvers: [{ atMs: 0, issues: [] }] });
  });

  it('reads an earlier record as zero only where nothing was asked of a person (abuse case)', () => {
    const of = (o: Partial<AttemptRecord>) => neededOf(fakeRecord({ task: 'a', n: 1, outcome: 'solved', ...o }));
    expect(of({})).toBe(0);
    expect(of({ replies: [{ question: 'q', answer: 'a' }] })).toBeNull();
    expect(of({ outcome: 'asked' })).toBeNull();
    expect(of({ outcome: 'asked', neededMs: 9 })).toBe(9);
  });
});
