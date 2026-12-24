import { describe, expect, it } from 'vitest';
import { runFigures } from '../src/figures/index.js';
import { fairnessLines } from '../src/figures/budget.js';
import type { PriceTable } from '../src/models/prices.js';
import { renderRunHtml } from '../src/report/html/index.js';
import { renderRun } from '../src/report/terminal.js';
import { BudgetMatchRefused, capsOf, matchBudget, parseMatchBudget, type MatchTarget } from '../src/runner/budget.js';
import type { AttemptRecord, RunMeta, TaskMeta } from '../src/runner/types.js';
import { painter } from '../src/ui/ansi.js';
import { fakeMeta, fakeRecord } from './helpers/env.js';

/** One dollar per million input tokens: a usage of n million input tokens costs $n. */
const PRICES: PriceTable = { m: { input: 1, output: 1, cacheWrite: 1, cacheWrite1h: 2, cacheRead: 0.1 } };
const usd = (x: number) => [{ model: 'm', input: x * 1_000_000, output: 0, cacheCreate: 0, cacheRead: 0 }];

function task(set: TaskMeta['set'], complexity: TaskMeta['tags']['complexity']): TaskMeta {
  return { hash: 'h', set, expect: set === 'trap' ? 'asked' : 'solved', fixture: 'f', tags: { complexity, area: 'backend', kind: 'feature' }, budget: { minutes: 20 } };
}

const TASKS: Record<string, TaskMeta> = { l1: task('dev', 'low'), l2: task('dev', 'low'), m1: task('dev', 'medium'), h1: task('dev', 'high'), t1: task('trap', 'high') };

/** An earlier run of lonca: low costs 1, 3 and (infra, left out) 100; medium 2; the trap 50 (not scoring); high nothing. */
function source(over: Partial<RunMeta> = {}): { meta: RunMeta; records: AttemptRecord[] } {
  const meta = fakeMeta({ id: 'run-lonca', arms: ['lonca'], taskset: { version: '1', fingerprint: 'fp-1', tasks: TASKS }, ...over });
  const r = (t: string, n: number, cost: number, outcome: AttemptRecord['outcome'] = 'solved') => fakeRecord({ task: t, n, arm: 'lonca', outcome, usage: usd(cost), costUsd: 999 });
  return { meta, records: [r('l1', 1, 1), r('l2', 1, 3), r('l1', 2, 100, 'infra'), r('m1', 1, 2, 'stuck'), r('t1', 1, 50, 'asked')] };
}

const TO: MatchTarget = { fingerprint: 'fp-1', version: '1', settingName: 'low', settingHash: 'h-low', arms: ['claude-code/prompted'], prices: PRICES };

describe('--match-budget', () => {
  it('reads <run>[:<arm>], the arm lonca by default', () => {
    expect(parseMatchBudget('20261210-1200-ab12')).toEqual({ run: '20261210-1200-ab12', arm: 'lonca' });
    expect(parseMatchBudget('20261210-1200-ab12:claude-code/prompted')).toEqual({ run: '20261210-1200-ab12', arm: 'claude-code/prompted' });
    expect(() => parseMatchBudget(':lonca')).toThrow(BudgetMatchRefused);
  });

  it('caps each tier at the median recomputed cost of the counted scoring attempts, else the overall median, else nothing', () => {
    // Act
    const m = matchBudget(source(), 'lonca', TO);
    // Assert: the infra attempt and the trap stay out; costs are recomputed from tokens, not read
    expect(m).toMatchObject({ run: 'run-lonca', arm: 'lonca', arms: ['claude-code/prompted'], overall: 2, attempts: 3 });
    expect(m.tiers.low).toEqual({ usd: 2, from: 'tier', attempts: 2 });
    expect(m.tiers.medium).toEqual({ usd: 2, from: 'tier', attempts: 1 });
    expect(m.tiers.high).toEqual({ usd: 2, from: 'overall', attempts: 0 });
    expect(capsOf(m)).toEqual({ 'claude-code/prompted': { low: 2, medium: 2, high: 2, 'very-high': 2 } });
    const empty = matchBudget({ ...source(), records: [] }, 'lonca', TO);
    expect(empty.overall).toBeNull();
    expect(empty.tiers.low).toEqual({ usd: null, from: 'none', attempts: 0 });
  });

  it('refuses another task set, another model setting, an arm the run lacks, and a run with no arm to cap (abuse cases)', () => {
    const s = source();
    expect(() => matchBudget(s, 'lonca', { ...TO, fingerprint: 'fp-2' })).toThrow(/another task set/);
    expect(() => matchBudget(s, 'lonca', { ...TO, version: '2' })).toThrow(/another task set/);
    expect(() => matchBudget(s, 'lonca', { ...TO, settingHash: 'h-other' })).toThrow(/another model setting/);
    expect(() => matchBudget(s, 'lonca', { ...TO, settingName: 'high' })).toThrow(/another model setting/);
    expect(() => matchBudget(s, 'claude-code/prompted', TO)).toThrow(/has no arm "claude-code\/prompted"/);
    expect(() => matchBudget(s, 'lonca', { ...TO, arms: [] })).toThrow(/no arm of this run honours a matched budget/);
  });
});

describe('the fairness line and the lift label', () => {
  /** A run of lonca against the headline baseline and the prompted reference on the five tasks. */
  function run(budget: RunMeta['budget']): { meta: RunMeta; records: AttemptRecord[] } {
    const arms = ['lonca', 'claude-code/prompted', 'claude-code'];
    const meta = fakeMeta({ id: 'run-b', arms, taskset: { version: '1', fingerprint: 'fp-1', tasks: TASKS }, ...(budget ? { budget } : {}) });
    const records = arms.flatMap((arm) => Object.keys(TASKS).map((t) => fakeRecord({ task: t, n: 1, arm, outcome: TASKS[t]!.set === 'trap' ? 'asked' : 'solved' })));
    return { meta, records };
  }
  const honours = { 'claude-code/prompted': 'fixed 2 review rounds' };

  it('says when the prompted arm ran without a cap, and the lift is not labelled capped', () => {
    const { meta, records } = run({ honours, match: null });
    const fig = runFigures(meta, records, { resamples: 20 });
    expect(fig.fairness).toEqual(["claude-code/prompted: fixed 2 review rounds, NOT capped at another arm's median cost"]);
    // the HTML report marks an uncapped arm as a warning, not as fair
    expect(renderRunHtml(fig)).toContain('<span class="st warn"><span class="sign" aria-hidden="true">!</span> fairness</span> claude-code/prompted: fixed 2 review rounds');
    expect(fig.lift.map((l) => [l.baseline, l.budget])).toEqual([
      ['claude-code', null],
      ['claude-code/prompted', 'not capped'],
    ]);
    expect(renderRun(painter('none'), fig)).toMatch(/Lonca \+ Claude − claude-code\/prompted {2}\[NOT capped at another arm's median cost\]/);
    expect(renderRunHtml(fig)).toContain('data-budget="not-capped"');
    // the old wording, which read as a claim that both arms spent alike, is gone (abuse case)
    expect(renderRun(painter('none'), fig)).not.toMatch(/budget-matched|budget NOT matched/);
  });

  it("names the run, the arm and the cap per tier, and labels the lift capped at that arm's median cost per tier", () => {
    const match = matchBudget(source(), 'lonca', TO);
    const { meta, records } = run({ honours, match });
    const fig = runFigures(meta, records, { resamples: 20 });
    expect(fig.fairness).toEqual(["claude-code/prompted: capped at lonca's median cost per tier from run run-lonca (low $2.00, medium $2.00, high $2.00 (overall median))"]);
    expect(fig.lift.find((l) => l.baseline === 'claude-code/prompted')!.budget).toBe('capped');
    const text = renderRun(painter('none'), fig);
    expect(text).toMatch(/Lonca \+ Claude − claude-code\/prompted {2}\[capped at lonca's median cost per tier\]/);
    expect(text).toContain("fairness  claude-code/prompted: capped at lonca's median cost per tier from run run-lonca");
    const page = renderRunHtml(fig);
    expect(page).toContain('data-budget="capped"');
    expect(page).toContain('data-figure="fairness"');
  });

  it('does not call a run with an uncapped tier capped (abuse case)', () => {
    const match = matchBudget({ ...source(), records: [] }, 'lonca', TO);
    const { meta, records } = run({ honours, match });
    const fig = runFigures(meta, records, { resamples: 20 });
    expect(fig.lift.find((l) => l.baseline === 'claude-code/prompted')!.budget).toBe('not capped');
    expect(fig.fairness[0]).toMatch(/low no cap, medium no cap, high no cap\); NOT capped on low, medium, high: no cost to cap at$/);
  });

  it('shows no fairness line for a run stored before it was recorded', () => {
    const { meta, records } = run(undefined);
    expect(fairnessLines(meta)).toEqual([]);
    expect(runFigures(meta, records, { resamples: 20 }).lift.find((l) => l.baseline === 'claude-code/prompted')!.budget).toBeNull();
  });
});
