import { mean, percentileInterval, rng } from '../figures/stats.js';
import { STANDARD, TRACKS, type Run, type Suite, type Trial } from './types.js';

const RESAMPLES = 10_000;
const SEED = 20261210;
const MIN_TASKS_PER_TRACK = 5;

function label(value: string, field: string) {
  if (typeof value !== 'string' || !value || value.length > 180 || value !== value.trim() || /[\x00-\x1f\x7f]/.test(value)) throw new Error('Invalid ' + field);
}

/** Materialise every required slot before computing any score. The suite, never
 * the supplied trials, determines the denominators and the track assignment. */
function population(suite: Suite, run: Run) {
  if (suite.version !== STANDARD || run.version !== STANDARD) throw new Error('Unsupported standard version');
  if (!Number.isSafeInteger(suite.repeats) || suite.repeats < 3 || suite.repeats > 100) throw new Error('Require three to 100 repeats');
  label(suite.name, 'suite name');
  if (!Array.isArray(run.trials)) throw new Error('Invalid trials');
  label(run.participant, 'participant');
  label(run.environmentId, 'environmentId');
  label(run.modelId, 'modelId');
  if (typeof run.suiteHash !== 'string' || !/^[a-f0-9]{64}$/.test(run.suiteHash)) throw new Error('Invalid suiteHash');

  const deadlines = new Map<string, number>();
  const slots = new Map<string, Map<number, Trial>>();
  for (const task of suite.tasks) {
    label(task.id, 'task id');
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(task.id) || slots.has(task.id)) throw new Error('Invalid or duplicate task id');
    if (!TRACKS.includes(task.track)) throw new Error('Unknown track');
    if (!Number.isSafeInteger(task.timeoutSeconds) || task.timeoutSeconds <= 0 || task.timeoutSeconds > 604800) throw new Error('Invalid time budget');
    deadlines.set(task.id, task.timeoutSeconds * 1000);
    slots.set(task.id, new Map());
  }
  for (const trial of run.trials) {
    const task = slots.get(trial.task);
    if (!task) throw new Error('Unknown task');
    if (!Number.isSafeInteger(trial.repeat) || trial.repeat < 1 || trial.repeat > suite.repeats) throw new Error('Invalid repeat');
    if (task.has(trial.repeat)) throw new Error('Duplicate trial');
    if (trial.outcome === 'infra') throw new Error('Unresolved infra trial');
    if (!['passed', 'failed', 'timeout'].includes(trial.outcome)) throw new Error('Invalid trial outcome');
    if (!Number.isSafeInteger(trial.help) || trial.help < 0) throw new Error('Invalid help count');
    if (!Number.isFinite(trial.elapsedMs) || trial.elapsedMs < 0) throw new Error('Invalid elapsed time');
    if (trial.outcome === 'passed' && trial.elapsedMs > deadlines.get(trial.task)!) throw new Error('Passing trial exceeded time budget');
    task.set(trial.repeat, trial);
  }
  return TRACKS.map((track) => {
    // Canonical ordering makes bootstrap draws independent of record order.
    const ids = suite.tasks.filter((task) => task.track === track).map((task) => task.id).sort();
    if (!ids.length) throw new Error('Missing track ' + track);
    return ids.map((id) => {
      const trials = slots.get(id)!;
      if (trials.size !== suite.repeats) throw new Error('Missing trial');
      const passed = [...trials.values()].filter((r) => r.outcome === 'passed' && (track !== 'autonomy' || r.help === 0)).length;
      return track === 'reliability' ? Number(passed === suite.repeats) : passed / suite.repeats;
    });
  });
}

/** Resample whole tasks within tracks. In a lift, the observations are already
 * paired task differences, so a draw always carries both participants together. */
function uncertainty(groups: number[][]) {
  const method = '95% percentile bootstrap of tasks within each track (10,000 draws, seed 20261210)';
  if (groups.some((xs) => xs.length < MIN_TASKS_PER_TRACK)) {
    return { method, interval: null, withheld: 'At least five tasks per track required' };
  }
  const random = rng(SEED);
  const samples = Array.from({ length: RESAMPLES }, () => 100 * mean(groups.map((xs) => {
    let total = 0;
    for (let i = 0; i < xs.length; i++) total += xs[Math.floor(random() * xs.length)]!;
    return total / xs.length;
  })));
  const interval = percentileInterval(samples);
  if (interval.hi - interval.lo < 1e-10) return { method, interval: null, withheld: 'Degenerate bootstrap interval' };
  return { method, interval, withheld: null };
}

function summary(suite: Suite, groups: number[][]) {
  const tasks = suite.tasks.length;
  return {
    version: STANDARD, tasks, repeats: suite.repeats, trials: tasks * suite.repeats,
    ...uncertainty(groups),
  };
}

export function score(suite: Suite, run: Run) {
  const groups = population(suite, run);
  return {
    ...summary(suite, groups),
    value: 100 * mean(groups.map(mean)),
    tracks: groups.map((xs, i) => ({
      track: TRACKS[i]!, tasks: xs.length, trials: xs.length * suite.repeats, value: 100 * mean(xs),
    })),
  };
}

/** B minus A in points. Task-level wins and losses are counts, not weights.
 * The caller checks the hash against the complete on-disk suite including budgets. */
export function lift(suite: Suite, a: Run, b: Run) {
  for (const field of ['suiteHash', 'modelId', 'environmentId'] as const) {
    if (a[field] !== b[field]) throw new Error('Cannot pair runs with different ' + field);
  }
  const left = population(suite, a);
  const right = population(suite, b);
  const groups = right.map((xs, i) => xs.map((x, j) => x - left[i]![j]!));
  const values = groups.flat();
  const wins = values.filter((d) => d > 0).length;
  const losses = values.filter((d) => d < 0).length;
  return {
    ...summary(suite, groups),
    difference: 100 * mean(groups.map(mean)),
    wins, ties: values.length - wins - losses, losses,
    tracks: groups.map((xs, i) => ({
      track: TRACKS[i]!, tasks: xs.length, trials: xs.length * suite.repeats, difference: 100 * mean(xs),
    })),
  };
}
