import type { RunMeta } from '../runner/types.js';
import { COMPLEXITIES, type Complexity } from '../tasks/types.js';
import { isScoringTask } from './counted.js';

/**
 * Whether an arm of a run ran under a matched budget on every complexity tier
 * the run's scoring tasks have. A tier without a cap leaves the match partial.
 */
export function budgetMatchedFor(meta: RunMeta, arm: string): { matched: boolean; uncapped: Complexity[] } {
  const b = meta.budget?.match;
  if (!b || !b.arms.includes(arm)) return { matched: false, uncapped: [] };
  const tiers = new Set(Object.values(meta.taskset.tasks).filter(isScoringTask).map((t) => t.tags.complexity));
  const uncapped = COMPLEXITIES.filter((c) => tiers.has(c) && b.tiers[c]?.usd === null);
  return { matched: uncapped.length === 0, uncapped };
}

/** What a cap from `--match-budget` is called everywhere: what it is, not a claim that the two arms spent alike. */
export function cappedLabel(arm: string): string {
  return `capped at ${arm}'s median cost per tier`;
}

const money = (x: number) => `$${x.toFixed(x < 1 ? 4 : 2)}`;

/**
 * The fairness line per arm that honours a matched budget: matched to what,
 * from which run, or that it was not.
 */
export function fairnessLines(meta: RunMeta): string[] {
  if (meta.options.sharedBudgetUsd !== undefined) {
    return [`Every arm gets $${meta.options.sharedBudgetUsd} per attempt or the lower task limit. Enforcement varies by adapter and spending can exceed the cap.`];
  }
  const honours = meta.budget?.honours ?? {};
  const b = meta.budget?.match ?? null;
  const tiersUsed = new Set(Object.values(meta.taskset.tasks).filter(isScoringTask).map((t) => t.tags.complexity));
  return Object.entries(honours).map(([arm, unmatched]) => {
    if (!b || !b.arms.includes(arm)) return `${arm}: ${unmatched}, NOT capped at another arm's median cost`;
    const caps = COMPLEXITIES.filter((c) => tiersUsed.has(c)).map((c) => {
      const t = b.tiers[c];
      return `${c} ${t.usd === null ? 'no cap' : money(t.usd)}${t.from === 'overall' ? ' (overall median)' : ''}`;
    });
    const { matched, uncapped } = budgetMatchedFor(meta, arm);
    return `${arm}: ${cappedLabel(b.arm)} from run ${b.run} (${caps.join(', ') || 'no scoring tier'})${matched ? '' : `; NOT capped on ${uncapped.join(', ')}: no cost to cap at`}`;
  });
}
