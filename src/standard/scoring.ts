import { mean, percentileInterval, rng } from '../figures/stats.js';
import { STANDARD, TRACKS, type Run, type Suite, type Trial } from './types.js';

const RESAMPLES = 10_000;
const SEED = 20261210;
const MIN_FAMILIES_PER_STRATUM = 5;

type Observation = { value: number; family?: string };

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
  const tasksById = new Map<string, Suite['tasks'][number]>();
  const slots = new Map<string, Map<number, Trial>>();
  for (const task of suite.tasks) {
    label(task.id, 'task id');
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(task.id) || slots.has(task.id)) throw new Error('Invalid or duplicate task id');
    if (!TRACKS.includes(task.track)) throw new Error('Unknown track');
    if (task.family !== undefined) label(task.family, 'task family');
    if (!Number.isSafeInteger(task.timeoutSeconds) || task.timeoutSeconds <= 0 || task.timeoutSeconds > 604800) throw new Error('Invalid time budget');
    deadlines.set(task.id, task.timeoutSeconds * 1000);
    tasksById.set(task.id, task);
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
    const clarification = trial.clarifications === undefined ? 0 : trial.clarifications;
    const interactive = tasksById.get(trial.task)!.interaction !== undefined;
    if (!Number.isSafeInteger(clarification) || clarification < 0 || clarification > Number(interactive)) throw new Error('Invalid clarification count');
    if (trial.outcome === 'passed' && clarification !== Number(interactive)) throw new Error('Missing required clarification');
    if (!Number.isFinite(trial.elapsedMs) || trial.elapsedMs < 0) throw new Error('Invalid elapsed time');
    if (trial.outcome === 'passed' && trial.elapsedMs > deadlines.get(trial.task)!) throw new Error('Passing trial exceeded time budget');
    if (trial.resources !== undefined) {
      if (!Array.isArray(trial.resources?.stages)) throw new Error('Invalid resource measurements');
      const seen = new Set<string>();
      const currentTask = tasksById.get(trial.task)!;
      for (const resource of trial.resources.stages) {
        const { stage, invocation, wallMs, samples, peakMemoryBytes, meanCpuPercent, oomKilled } = resource;
        const key = stage + ':' + invocation;
        if (!Number.isSafeInteger(stage) || stage < 1 || stage > currentTask.stages.length ||
          !Number.isSafeInteger(invocation) || invocation < 1 || invocation > (stage === currentTask.interaction?.stage ? 2 : 1) || seen.has(key) ||
          !Number.isFinite(wallMs) || wallMs < 0 || !Number.isSafeInteger(samples) || samples < 0 ||
          typeof oomKilled !== 'boolean' || (oomKilled && trial.outcome === 'passed')) throw new Error('Invalid resource measurements');
        if (samples === 0 ? peakMemoryBytes !== null || meanCpuPercent !== null :
          !Number.isSafeInteger(peakMemoryBytes) || peakMemoryBytes! < 0 || !Number.isFinite(meanCpuPercent) || meanCpuPercent! < 0) {
          throw new Error('Invalid resource samples');
        }
        seen.add(key);
      }
      if (trial.outcome === 'passed' && seen.size !== currentTask.stages.length + Number(interactive)) {
        throw new Error('Missing resource measurement');
      }
    }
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
      return {
        value: track === 'reliability' ? Number(passed === suite.repeats) : passed / suite.repeats,
        family: tasksById.get(id)!.family,
      };
    });
  });
}

/** Resample whole task families. Families covering the same set of tracks are
 * sampled together, preserving cross-track dependence and every track's weight.
 * Differences already carry both participants, including all their repeats. */
function uncertainty(groups: Observation[][]) {
  const method = '95% percentile bootstrap of task families, stratified by track membership (10,000 draws, seed 20261210)';
  if (groups.some(xs => xs.some(x => x.family === undefined))) {
    return { method, interval: null, withheld: 'Require explicit family metadata for every task' };
  }
  type Family = { sums: number[]; counts: number[] };
  const families = new Map<string, Family>();
  for (const [track, xs] of groups.entries()) {
    for (const { family, value } of xs) {
      if (!families.has(family!)) families.set(family!, { sums: TRACKS.map(() => 0), counts: TRACKS.map(() => 0) });
      const f = families.get(family!)!;
      f.sums[track]! += value;
      f.counts[track]!++;
    }
  }
  const strata = new Map<string, Family[]>();
  for (const name of [...families.keys()].sort()) {
    const family = families.get(name)!;
    const key = family.counts.map(n => Number(n > 0)).join('');
    if (!strata.has(key)) strata.set(key, []);
    strata.get(key)!.push(family);
  }
  if ([...strata.values()].some(xs => xs.length < MIN_FAMILIES_PER_STRATUM)) {
    return { method, interval: null, withheld: 'At least five independent families per track-membership stratum required' };
  }
  const orderedStrata = [...strata.keys()].sort().map(key => strata.get(key)!);
  const random = rng(SEED);
  const samples = Array.from({ length: RESAMPLES }, () => {
    const sums = TRACKS.map(() => 0);
    const counts = TRACKS.map(() => 0);
    for (const stratum of orderedStrata) {
      for (let i = 0; i < stratum.length; i++) {
        const family = stratum[Math.floor(random() * stratum.length)]!;
        for (let track = 0; track < TRACKS.length; track++) {
          sums[track]! += family.sums[track]!;
          counts[track]! += family.counts[track]!;
        }
      }
    }
    return 100 * mean(sums.map((sum, i) => sum / counts[i]!));
  });
  const interval = percentileInterval(samples);
  if (interval.hi - interval.lo < 1e-10) return { method, interval: null, withheld: 'Degenerate bootstrap interval' };
  return { method, interval, withheld: null };
}

function summary(suite: Suite, groups: Observation[][]) {
  const tasks = suite.tasks.length;
  const families = suite.tasks.every(t => t.family !== undefined)
    ? new Set(suite.tasks.map(t => t.family)).size : null;
  return {
    version: STANDARD, tasks, families, repeats: suite.repeats, trials: tasks * suite.repeats,
    ...uncertainty(groups),
  };
}

function trackMean(xs: Observation[]) {
  return mean(xs.map(x => x.value));
}

export function score(suite: Suite, run: Run) {
  const groups = population(suite, run);
  return {
    ...summary(suite, groups),
    value: 100 * mean(groups.map(trackMean)),
    tracks: groups.map((xs, i) => ({
      track: TRACKS[i]!, tasks: xs.length, trials: xs.length * suite.repeats, value: 100 * trackMean(xs),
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
  const groups = right.map((xs, i) => xs.map((x, j) => ({ ...x, value: x.value - left[i]![j]!.value })));
  const values = groups.flat().map(x => x.value);
  const wins = values.filter((d) => d > 0).length;
  const losses = values.filter((d) => d < 0).length;
  return {
    ...summary(suite, groups),
    difference: 100 * mean(groups.map(trackMean)),
    wins, ties: values.length - wins - losses, losses,
    tracks: groups.map((xs, i) => ({
      track: TRACKS[i]!, tasks: xs.length, trials: xs.length * suite.repeats, difference: 100 * trackMean(xs),
    })),
  };
}

/** Descriptive observations across all required trials, including failures and
 * timeouts. These measures do not affect the six track weights or score. */
export function operationalMetrics(run: Run) {
  const trials = run.trials;
  const timeouts = trials.filter(t => t.outcome === 'timeout').length;
  const interventions = trials.reduce((sum, t) => sum + t.help, 0);
  const clarifications = trials.reduce((sum, t) => sum + (t.clarifications ?? 0), 0);
  const stages = trials.flatMap(t => t.resources?.stages ?? []);
  const sampled = stages.filter(s => s.samples > 0);
  const samples = sampled.reduce((sum, s) => sum + s.samples, 0);
  return {
    meanElapsedMs: mean(trials.map(t => t.elapsedMs)),
    totalElapsedMs: trials.reduce((sum, t) => sum + t.elapsedMs, 0),
    interventions,
    meanInterventions: interventions / trials.length,
    trialsWithInterventions: trials.filter(t => t.help > 0).length,
    clarifications,
    meanClarifications: clarifications / trials.length,
    timeouts, timeoutRate: timeouts / trials.length,
    resources: stages.length ? {
      invocations: stages.length, sampledInvocations: sampled.length, samples,
      peakSampledMemoryBytes: samples ? sampled.reduce((peak, s) => Math.max(peak, s.peakMemoryBytes!), 0) : null,
      meanSampledCpuPercent: samples ? sampled.reduce((sum, s) => sum + s.meanCpuPercent! * s.samples, 0) / samples : null,
      oomKilled: stages.filter(s => s.oomKilled).length,
    } : null,
  };
}

/** B minus A. Rates are expressed as percentage points and durations as ms. */
export function operationalDelta(a: ReturnType<typeof operationalMetrics>, b: ReturnType<typeof operationalMetrics>) {
  return {
    meanElapsedMs: b.meanElapsedMs - a.meanElapsedMs,
    meanInterventions: b.meanInterventions - a.meanInterventions,
    meanClarifications: b.meanClarifications - a.meanClarifications,
    timeoutRatePoints: 100 * (b.timeoutRate - a.timeoutRate),
  };
}
