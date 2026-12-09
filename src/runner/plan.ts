import { SCORING_SETS, type TaskRepo, type TaskSet } from '../tasks/types.js';
import type { PlannedAttempt, Tier } from './types.js';

export const TIER_DEFAULTS: Record<Tier, { sets: TaskSet[]; repeats: number }> = {
  integrity: { sets: ['integrity'], repeats: 1 },
  pilot: { sets: ['dev'], repeats: 3 },
  full: { sets: [...SCORING_SETS, 'trap'], repeats: 2 },
};

export function selectTasks(repo: TaskRepo, sets: TaskSet[], ids: string[] | null): string[] {
  if (ids?.length) {
    for (const id of ids) if (!repo.tasks.has(id)) throw new Error(`No task "${id}" in ${repo.root}`);
    return ids;
  }
  return repo.taskIds.filter((id) => sets.includes(repo.tasks.get(id)!.spec.set));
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
