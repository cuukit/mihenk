import type { AttemptRecord, RunMeta, TaskMeta } from '../runner/types.js';
import { SCORING_SETS, type Track } from '../tasks/types.js';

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

/** A task's track; runs stored before it was recorded hold synthetic tasks only. */
export function trackOf(t: TaskMeta): Track {
  return t.track ?? 'synthetic';
}

/**
 * The track the headline score is computed on: the real tasks when the run
 * has any scoring one, else the synthetic ones. Synthetic fixtures are at
 * ceiling for current models; they stay as the integrity pool and as traps
 * and get their own line.
 */
export function headlineTrack(meta: RunMeta): Track {
  return Object.values(meta.taskset.tasks).some((t) => isScoringTask(t) && trackOf(t) === 'real') ? 'real' : 'synthetic';
}

/** A scoring task of the headline's track: what the score, its completeness, lift and comparisons read. */
export function headlinePredicate(meta: RunMeta): (task: string) => boolean {
  const track = headlineTrack(meta);
  return (id) => {
    const t = meta.taskset.tasks[id];
    return !!t && isScoringTask(t) && trackOf(t) === track;
  };
}
