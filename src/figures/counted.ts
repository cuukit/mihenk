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

export type ScoringSet = 'dev' | 'heldout';

/**
 * The set the headline is computed on: the held-out set when the run has a
 * scoring task of the headline's track in it, else the dev set. The two are
 * never pooled: a dev figure, on tasks the tools may have been tuned on, is
 * never read as a held-out one (docs/design.md, "Task sets").
 */
export function headlineSet(meta: RunMeta): ScoringSet {
  const track = headlineTrack(meta);
  return Object.values(meta.taskset.tasks).some((t) => isScoringTask(t) && trackOf(t) === track && t.set === 'heldout') ? 'heldout' : 'dev';
}

/** The scoring tasks of one set on one track. */
export function setPredicate(meta: RunMeta, set: ScoringSet, track: Track = headlineTrack(meta)): (task: string) => boolean {
  return (id) => {
    const t = meta.taskset.tasks[id];
    return !!t && isScoringTask(t) && trackOf(t) === track && t.set === set;
  };
}

/** A scoring task of the headline's track and set: what the score, its completeness, gates, cost, lift and comparisons read. */
export function headlinePredicate(meta: RunMeta): (task: string) => boolean {
  return setPredicate(meta, headlineSet(meta));
}

export const SET_WORDS: Record<ScoringSet, string> = { dev: 'dev set', heldout: 'held-out set' };

/**
 * The traps the trap figures read: the held-out ones (a trap marked
 * `heldout: true`) when the run holds any, else the dev ones. The two are
 * never pooled, as the scoring sets are not: a trap score on dev traps, which
 * a tool may have been tuned on, is never read as a held-out one.
 */
export function trapSet(meta: RunMeta): ScoringSet {
  return Object.values(meta.taskset.tasks).some((t) => t.set === 'trap' && t.heldout === true) ? 'heldout' : 'dev';
}

/** A trap of the given trap set (default: the one the run's trap figures read). */
export function trapPredicate(meta: RunMeta, set: ScoringSet = trapSet(meta)): (task: string) => boolean {
  return (id) => {
    const t = meta.taskset.tasks[id];
    return !!t && t.set === 'trap' && (t.heldout === true) === (set === 'heldout');
  };
}
