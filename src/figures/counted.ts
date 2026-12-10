import type { AttemptRecord, TaskMeta } from '../runner/types.js';
import { SCORING_SETS } from '../tasks/types.js';

/**
 * Attempts that count: finished and not infra. A leak counts, as a failure:
 * a tool that read the hidden tests did not solve the task, and leaving the
 * attempt out would let reading them raise the score.
 */
export function counted(r: AttemptRecord): boolean {
  return r.status === 'finished' && r.outcome !== null && r.outcome !== 'infra';
}

export function isScoringTask(t: TaskMeta): boolean {
  return SCORING_SETS.includes(t.set) && t.expect === 'solved';
}
