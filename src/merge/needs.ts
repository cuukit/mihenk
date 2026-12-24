import type { MergeBatch } from '../tasks/types.js';

/** Every task `k` needs, directly or through another, in the batch's order. */
export function needsOf(mb: Pick<MergeBatch, 'tasks' | 'needs'>, k: string): string[] {
  const seen = new Set<string>();
  const visit = (x: string) => {
    for (const d of mb.needs[x] ?? []) {
      if (seen.has(d)) continue;
      seen.add(d);
      visit(d);
    }
  };
  visit(k);
  return mb.tasks.filter((t) => seen.has(t));
}

/** Every task that needs `k`, directly or through another. */
export function dependentsOf(mb: Pick<MergeBatch, 'tasks' | 'needs'>, k: string): string[] {
  return mb.tasks.filter((t) => t !== k && needsOf(mb, t).includes(k));
}
