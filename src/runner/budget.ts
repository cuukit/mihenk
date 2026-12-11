import { costOf, oneHourWrites, type PriceTable } from '../models/prices.js';
import { counted, isScoringTask } from '../figures/counted.js';
import { median } from '../figures/stats.js';
import { COMPLEXITIES, type Complexity } from '../tasks/types.js';
import type { AttemptRecord, BudgetMatch, RunMeta } from './types.js';

/*
 * Budget matching for the prompted reference arm (docs/design.md, "Arms"; docs/fairness.md,
 * "Matching the money"): an arm whose adapter honours a matched budget gets, as its
 * money cap on a task, the median recomputed cost of an earlier run's arm (Lonca)
 * on the task's complexity tier. The cap is fixed when the run starts and kept in
 * run.json, so a resume and the report read the same caps.
 */

export class BudgetMatchRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BudgetMatchRefused';
  }
}

/** `<run>[:<arm>]`; the arm defaults to lonca. */
export function parseMatchBudget(v: string): { run: string; arm: string } {
  const i = v.lastIndexOf(':');
  const run = (i >= 0 ? v.slice(0, i) : v).trim();
  const arm = (i >= 0 ? v.slice(i + 1) : 'lonca').trim();
  if (!run || !arm) throw new BudgetMatchRefused(`--match-budget wants <run>[:<arm>], not "${v}"`);
  return { run, arm };
}

export type MatchTarget = {
  /** The task set and model setting of the run about to start. */
  fingerprint: string;
  version: string;
  settingName: string;
  settingHash: string;
  /** The arms of the new run whose adapters honour a matched budget. */
  arms: string[];
  prices: PriceTable;
};

/**
 * The caps per complexity tier from an earlier run. Refused across task sets or
 * model settings: a cost measured on other tasks or other models is not a match.
 * A tier with no counted scoring attempt takes the overall median; with no
 * counted attempt at all there is no cap.
 */
export function matchBudget(source: { meta: RunMeta; records: AttemptRecord[] }, arm: string, to: MatchTarget): BudgetMatch {
  const m = source.meta;
  if (!to.arms.length) throw new BudgetMatchRefused('refused --match-budget: no arm of this run honours a matched budget (claude-code/prompted does)');
  if (m.taskset.fingerprint !== to.fingerprint || m.taskset.version !== to.version) {
    throw new BudgetMatchRefused(
      `refused --match-budget: run ${m.id} used another task set (version ${m.taskset.version}, ${m.taskset.fingerprint.slice(0, 12)}; this run: version ${to.version}, ${to.fingerprint.slice(0, 12)})`,
    );
  }
  if (m.models.hash !== to.settingHash || m.models.name !== to.settingName) {
    throw new BudgetMatchRefused(`refused --match-budget: run ${m.id} used another model setting (${m.models.name}; this run: ${to.settingName})`);
  }
  if (!m.arms.includes(arm)) throw new BudgetMatchRefused(`refused --match-budget: run ${m.id} has no arm "${arm}" (it has ${m.arms.join(', ')})`);

  const byTier = new Map<Complexity, number[]>();
  for (const r of source.records) {
    const t = m.taskset.tasks[r.task];
    if (r.arm !== arm || !t || !isScoringTask(t) || !counted(r)) continue;
    // recomputed from the tokens at today's list price, as every cost in this run will be
    const usd = costOf(r.usage, to.prices, oneHourWrites(r.details));
    if (usd === null) continue;
    const list = byTier.get(t.tags.complexity) ?? [];
    list.push(usd);
    byTier.set(t.tags.complexity, list);
  }
  const all = [...byTier.values()].flat();
  const overall = all.length ? median(all) : null;
  const tiers = Object.fromEntries(
    COMPLEXITIES.map((c) => {
      const xs = byTier.get(c) ?? [];
      if (xs.length) return [c, { usd: median(xs), from: 'tier' as const, attempts: xs.length }];
      return [c, { usd: overall, from: overall === null ? ('none' as const) : ('overall' as const), attempts: 0 }];
    }),
  ) as BudgetMatch['tiers'];
  return { run: m.id, arm, arms: [...to.arms], overall, attempts: all.length, tiers };
}

/** Per arm the run caps, the cap per complexity tier (null: no cap). */
export function capsOf(b: BudgetMatch): Record<string, Partial<Record<string, number | null>>> {
  const per: Partial<Record<string, number | null>> = {};
  for (const c of COMPLEXITIES) per[c] = b.tiers[c]?.usd ?? null;
  return Object.fromEntries(b.arms.map((a: string) => [a, per]));
}
