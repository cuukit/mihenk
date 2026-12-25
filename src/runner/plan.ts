import { SCORING_SETS, type TaskRepo, type TaskSet } from '../tasks/types.js';
import type { PlannedAttempt, Tier } from './types.js';

export const TIER_DEFAULTS: Record<Tier, { sets: TaskSet[]; repeats: number }> = {
  integrity: { sets: ['integrity'], repeats: 1 },
  pilot: { sets: ['dev'], repeats: 3 },
  full: { sets: [...SCORING_SETS, 'trap'], repeats: 2 },
};

export function selectTasks(repo: TaskRepo, sets: TaskSet[], ids: string[] | null): string[] {
  // a merge task alone means nothing: only its merge batch runs it (docs/merge-batch.md)
  if (sets.includes('merge')) throw new Error('the merge set is run only by `mihenk merge-batch` (docs/merge-batch.md)');
  if (ids?.length) {
    for (const id of ids) if (!repo.tasks.has(id)) throw new Error(`No task "${id}" in ${repo.root}`);
    const merge = ids.filter((id) => repo.tasks.get(id)!.spec.set === 'merge');
    if (merge.length) throw new Error(`merge tasks run only in their merge batch (\`mihenk merge-batch\`, docs/merge-batch.md): ${merge.join(', ')}`);
    return ids;
  }
  // a retired checklist task runs only when it is named (docs/design.md, "Retired measurements")
  return repo.taskIds.filter((id) => sets.includes(repo.tasks.get(id)!.spec.set) && !repo.tasks.get(id)!.spec.retiredChecklist);
}

/** The tasks whose cached dependencies `mihenk cache prune` keeps. A selection of nothing would empty the cache, so it is refused. */
export function pruneSelection(repo: Pick<TaskRepo, 'root' | 'taskIds' | 'tasks'>, sets: string[] = [], ids: string[] = []): string[] {
  const wanted = sets.flatMap((s) => s.split(','));
  for (const id of ids) if (!repo.tasks.has(id)) throw new Error(`No task "${id}" in ${repo.root}`);
  const keep = repo.taskIds.filter((id) => (!ids.length || ids.includes(id)) && (!wanted.length || wanted.includes(repo.tasks.get(id)!.spec.set)));
  if (!keep.length) throw new Error('no task matches that selection, and the whole cache would go: nothing was removed');
  return keep;
}

/**
 * Interleaved order: repeat by repeat, task by task, every arm of a task next
 * to each other, and the arms' order rotated per task, so neither arm runs in
 * a systematically earlier window (provider load, cache warmth).
 */
export function planAttempts(tasks: string[], arms: string[], repeats: number): PlannedAttempt[] {
  const out: PlannedAttempt[] = [];
  for (let n = 1; n <= repeats; n++) {
    tasks.forEach((task, ti) => {
      for (let k = 0; k < arms.length; k++) out.push({ task, arm: arms[(ti + n - 1 + k) % arms.length]!, n });
    });
  }
  return out;
}
