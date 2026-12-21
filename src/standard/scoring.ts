import { mean } from '../figures/stats.js';
import { studentQuantile } from './student.js';
import { GATEWAY_UNMEASURED, REVISION, STAGE_TURNS, STANDARD, TRACKS, type Run, type StageResources, type Suite, type Trial } from './types.js';

/** A floor below which no interval is shown. It is not the result of a power analysis. */
export const MIN_FAMILIES_PER_STRATUM = 5;

type Observation = { id: string; value: number; family?: string };
type SuiteTask = Suite['tasks'][number];

const RUN_FIELDS = ['version', 'revision', 'status', 'suiteHash', 'environmentId', 'modelId', 'participant', 'payload', 'trials'];
const TRIAL_FIELDS = ['task', 'repeat', 'outcome', 'help', 'clarifications', 'elapsedMs'];
const RESOURCE_FIELDS = ['stage', 'invocation', 'wallMs', 'peakMemoryBytes', 'meanCpuPercent', 'samples', 'oomKilled', 'pidsExhausted'];

function label(value: unknown, field: string) {
  if (typeof value !== 'string' || !value || value.length > 180 || value !== value.trim() || /[\x00-\x1f\x7f]/.test(value)) throw new Error('Invalid ' + field);
}

function exactObject(value: unknown, required: string[], optional: string[], what: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid ' + what);
  if (required.some(key => !Object.hasOwn(value, key)) || Object.keys(value).some(key => !required.includes(key) && !optional.includes(key))) {
    throw new Error('Invalid ' + what + ': expected fields ' + required.join(', ') + (optional.length ? ' (optional: ' + optional.join(', ') + ')' : ''));
  }
}

const count = (x: unknown): x is number => typeof x === 'number' && Number.isSafeInteger(x) && x >= 0;

/** A run without `revision` predates revision 2 and is revision 1. It is
 * refused, never re-read under the current rules. */
export function checkRevision(run: unknown) {
  const raw = run && typeof run === 'object' ? (run as { revision?: unknown }).revision : undefined;
  const revision = raw === undefined ? 1 : raw;
  if (revision === REVISION) return;
  const named = typeof revision === 'number' && Number.isSafeInteger(revision) && revision > 0
    ? 'revision ' + revision + (raw === undefined ? ' (it has no revision field)' : '')
    : 'of an invalid revision';
  throw new Error(`Run is ${named}; this build scores only revision ${REVISION}. Runs of different revisions are never scored or compared together.`);
}

/** A void attempt keeps its trials and reason for the record, and is never scored. */
export function checkComplete(run: unknown) {
  const r = (run && typeof run === 'object' ? run : {}) as { status?: unknown; voidReason?: unknown; participant?: unknown };
  if (r.status === 'complete') return;
  if (r.status === 'void') {
    throw new Error(`Run ${JSON.stringify(r.participant)} is a void attempt (${typeof r.voidReason === 'string' ? r.voidReason : 'no reason recorded'}): it has no score and cannot be compared`);
  }
  throw new Error('Run has no valid status; a scored run is "complete"');
}

function checkPayload(payload: unknown) {
  exactObject(payload, ['argv', 'files', 'imageId'], [], 'participant payload');
  const { argv, files, imageId } = payload;
  if (!Array.isArray(argv) || !argv.length || argv.length > 1000 || argv.some(a => typeof a !== 'string' || a.includes('\0'))) throw new Error('Invalid participant argv');
  if (!files || typeof files !== 'object' || Array.isArray(files) ||
    Object.entries(files).some(([file, hash]) => !(argv as string[]).includes(file) || typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash))) {
    throw new Error('Invalid participant file hashes');
  }
  if (imageId !== null && (typeof imageId !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(imageId))) throw new Error('Invalid participant image id');
}

function checkResources(trial: Trial, task: SuiteTask) {
  const passed = trial.outcome === 'passed';
  exactObject(trial.resources, ['stages'], ['gateway', 'gatewayUnmeasured'], 'resource measurements');
  const stages = trial.resources.stages;
  const { gateway, gatewayUnmeasured } = trial.resources;
  if (gateway !== undefined && gateway !== null) checkMeter(gateway);
  // An unmeasured gateway says why; a measured one, or none, says nothing.
  if ((gateway === null) !== (gatewayUnmeasured !== undefined) || (gatewayUnmeasured !== undefined && !(GATEWAY_UNMEASURED as readonly unknown[]).includes(gatewayUnmeasured))) {
    throw new Error('Invalid gateway measurement reason');
  }
  if (!Array.isArray(stages)) throw new Error('Invalid resource measurements');
  const perStage = new Map<number, Set<number>>();
  for (const resource of stages as StageResources[]) {
    exactObject(resource, RESOURCE_FIELDS, [], 'resource measurement');
    const { stage, invocation, wallMs, samples, peakMemoryBytes, meanCpuPercent, oomKilled, pidsExhausted } = resource;
    if (!Number.isSafeInteger(stage) || stage < 1 || stage > task.stages.length) throw new Error('Resource measurement for a stage the task does not have');
    if (!Number.isSafeInteger(invocation) || invocation < 1 || invocation > STAGE_TURNS) throw new Error('Invalid resource invocation');
    if (!perStage.has(stage)) perStage.set(stage, new Set());
    if (perStage.get(stage)!.has(invocation)) throw new Error('Duplicate resource measurement');
    perStage.get(stage)!.add(invocation);
    if (typeof wallMs !== 'number' || !Number.isFinite(wallMs) || wallMs < 0) throw new Error('Invalid resource wall time');
    if (!count(samples)) throw new Error('Invalid resource sample count');
    // Recorded, not judged: hitting a limit fails a trial only through its effect on the work.
    if (typeof oomKilled !== 'boolean' || typeof pidsExhausted !== 'boolean') throw new Error('Invalid resource limit flags');
    if (samples === 0 ? peakMemoryBytes !== null || meanCpuPercent !== null :
      !count(peakMemoryBytes) || typeof meanCpuPercent !== 'number' || !Number.isFinite(meanCpuPercent) || meanCpuPercent < 0) {
      throw new Error('Invalid resource samples');
    }
  }
  // Stages run in order, and each stage's invocations count from 1 without gaps.
  const ran = [...perStage.keys()].sort((x, y) => x - y);
  if (ran.some((stage, i) => stage !== i + 1)) throw new Error('Resource measurements skip a stage');
  for (const invocations of perStage.values()) {
    if ([...invocations].sort((x, y) => x - y).some((n, i) => n !== i + 1)) throw new Error('Resource measurements skip an invocation');
  }
  // A passing trial ran every stage, and every question it asked was followed by one more invocation.
  if (passed && (ran.length !== task.stages.length || stages.length !== task.stages.length + trial.help + trial.clarifications)) {
    throw new Error('Resource measurements are inconsistent with the stages and questions of a passing trial');
  }
}

function checkMeter(meter: unknown) {
  exactObject(meter, ['requests', 'refused', 'requestBytes', 'responseBytes', 'byStatus'], ['usage', 'usageUnread'], 'gateway measurement');
  const { requests, refused, requestBytes, responseBytes, byStatus, usage, usageUnread } = meter;
  if ((usage === undefined) !== (usageUnread === undefined) || (usageUnread !== undefined && !count(usageUnread))) throw new Error('Invalid gateway usage');
  if (![requests, refused, requestBytes, responseBytes].every(count)) throw new Error('Invalid gateway counts');
  if (!byStatus || typeof byStatus !== 'object' || Array.isArray(byStatus) ||
    Object.entries(byStatus).some(([code, n]) => !/^[1-5]\d\d$/.test(code) || !count(n))) throw new Error('Invalid gateway status counts');
  if (usage !== undefined && (!usage || typeof usage !== 'object' || Array.isArray(usage) ||
    Object.values(usage).some(v => v !== null && (typeof v !== 'number' || !Number.isFinite(v) || v < 0)))) throw new Error('Invalid gateway usage');
}

function checkTrial(trial: Trial, task: SuiteTask, repeats: number) {
  exactObject(trial, TRIAL_FIELDS, ['resources'], 'trial');
  if (!Number.isSafeInteger(trial.repeat) || trial.repeat < 1 || trial.repeat > repeats) throw new Error('Invalid repeat');
  if (trial.outcome === 'infra') throw new Error('Unresolved infra trial');
  if (!['passed', 'failed', 'timeout'].includes(trial.outcome)) throw new Error('Invalid trial outcome');
  // Each invocation asks at most one question.
  const turns = task.stages.length * STAGE_TURNS;
  if (!count(trial.help) || trial.help > turns) throw new Error('Invalid help count');
  const required = Object.keys(task.interaction?.required ?? {}).length;
  if (!count(trial.clarifications) || trial.clarifications > required || trial.help + trial.clarifications > turns) {
    throw new Error('Invalid clarification count');
  }
  if (typeof trial.elapsedMs !== 'number' || !Number.isFinite(trial.elapsedMs) || trial.elapsedMs < 0) throw new Error('Invalid elapsed time');
  if (trial.outcome === 'passed' && trial.elapsedMs > task.timeoutSeconds * 1000) throw new Error('Passing trial exceeded time budget');
  if (trial.resources !== undefined) checkResources(trial, task);
}

/** Validate a run against its suite and materialise every required slot. The
 * suite, never the supplied trials, determines the denominators and tracks. */
function population(suite: Suite, run: Run): Observation[][] {
  checkRevision(run);
  checkComplete(run);
  exactObject(run, RUN_FIELDS, [], 'run');
  checkPayload(run.payload);
  if (suite.version !== STANDARD || run.version !== STANDARD) throw new Error('Unsupported standard version');
  if (!Number.isSafeInteger(suite.repeats) || suite.repeats < 3 || suite.repeats > 100) throw new Error('Require three to 100 repeats');
  label(suite.name, 'suite name');
  if (!Array.isArray(run.trials)) throw new Error('Invalid trials');
  label(run.participant, 'participant');
  label(run.environmentId, 'environmentId');
  label(run.modelId, 'modelId');
  if (typeof run.suiteHash !== 'string' || !/^[a-f0-9]{64}$/.test(run.suiteHash)) throw new Error('Invalid suiteHash');

  const tasksById = new Map<string, SuiteTask>();
  const slots = new Map<string, Map<number, Trial>>();
  for (const task of suite.tasks) {
    label(task.id, 'task id');
    if (!/^[a-z0-9][a-z0-9_-]*$/.test(task.id) || slots.has(task.id)) throw new Error('Invalid or duplicate task id');
    if (!TRACKS.includes(task.track)) throw new Error('Unknown track');
    if (task.family !== undefined) label(task.family, 'task family');
    if (!Array.isArray(task.stages) || task.stages.length < 1) throw new Error('Invalid stages');
    if (!Number.isSafeInteger(task.timeoutSeconds) || task.timeoutSeconds <= 0 || task.timeoutSeconds > 604800) throw new Error('Invalid time budget');
    tasksById.set(task.id, task);
    slots.set(task.id, new Map());
  }
  for (const trial of run.trials) {
    const task = tasksById.get(trial?.task);
    if (!task) throw new Error('Unknown task');
    checkTrial(trial, task, suite.repeats);
    const slot = slots.get(task.id)!;
    if (slot.has(trial.repeat)) throw new Error('Duplicate trial');
    slot.set(trial.repeat, trial);
  }
  return TRACKS.map((track) => {
    // Canonical ordering makes sums and intervals independent of record and suite order.
    const ids = suite.tasks.filter((task) => task.track === track).map((task) => task.id).sort();
    if (!ids.length) throw new Error('Missing track ' + track);
    return ids.map((id) => {
      const trials = slots.get(id)!;
      if (trials.size !== suite.repeats) throw new Error('Missing trial');
      // Observed help removes an autonomous pass; answered declared questions (clarifications) never do.
      const passed = [...trials.values()].filter((r) => r.outcome === 'passed' && (track !== 'autonomy' || r.help === 0)).length;
      return {
        id,
        value: track === 'reliability' ? Number(passed === suite.repeats) : passed / suite.repeats,
        family: tasksById.get(id)!.family,
      };
    });
  });
}

type Family = { sums: number[][]; counts: number[] };

/** Names the decision interval in every score and lift, so figures made under the earlier percentile bootstrap are never taken for these. */
export const INTERVAL_METHOD = 'family-t' as const;
export const INTERVAL_LEVEL = 0.95;

/**
 * A stratified sum over independent families: the estimate is the sum of the
 * families' contributions, its variance Σₕ vₕ with vₕ = nₕ·sₕ² (sₕ² the
 * sample variance of the contributions in stratum h, divisor nₕ − 1). The
 * degrees of freedom are Satterthwaite's, (Σ vₕ)² / Σ vₕ²/(nₕ − 1): with
 * strata of unequal variance the plain families − strata overstates them, and
 * a stratum of five noisy families then dominates an interval that claims
 * far more freedom than it has. `dfTerms` is Σ vₕ²/(nₕ − 1), for combining
 * two such sums. A stratum of one family has no variance estimate at all, so
 * it is refused rather than counted as zero.
 */
export function familyStratifiedSum(strata: ArrayLike<number>[]) {
  let estimate = 0;
  let variance = 0;
  let dfTerms = 0;
  for (const z of strata) {
    const n = z.length;
    if (n < 2) throw new Error('A stratum of fewer than two families has no variance estimate');
    let sum = 0;
    for (let i = 0; i < n; i++) sum += z[i]!;
    const m = sum / n;
    let squares = 0;
    for (let i = 0; i < n; i++) squares += (z[i]! - m) ** 2;
    const v = n * squares / (n - 1);
    estimate += sum;
    variance += v;
    dfTerms += v * v / (n - 1);
  }
  return { estimate, variance, dfTerms, df: dfTerms > 0 ? variance * variance / dfTerms : null };
}

/**
 * The decision interval of a score and of Harness Lift: a Student t interval
 * over the families' contributions, stratified as above, with Satterthwaite
 * degrees of freedom. It replaces the percentile bootstrap of whole families,
 * which, like any percentile cluster bootstrap, is too narrow with few
 * families: by its own (F − 1)/F variance and a normal quantile where a t
 * quantile belongs, it calls a difference between identical participants
 * about 15% of the time with five families and 10% with ten, against a
 * nominal 5% (docs/standard.md, Uncertainty). Kept in one function so the
 * power analysis simulates exactly this rule. When every family of every
 * stratum contributes the same value there is no spread to estimate and no
 * interval. The df is never below the smallest nₕ − 1 that carries variance
 * (at least 4 under the five-family floor); the clamp at 1 only guards the
 * arithmetic.
 */
export function familyTInterval(strata: ArrayLike<number>[], alpha = 1 - INTERVAL_LEVEL) {
  if (!strata.length || strata.some(z => z.length < MIN_FAMILIES_PER_STRATUM)) {
    return { estimate: null, se: null, df: null, interval: null, withheld: `No interval: every stratum needs at least ${MIN_FAMILIES_PER_STRATUM} independent families` };
  }
  const { estimate, variance, df } = familyStratifiedSum(strata);
  const se = Math.sqrt(variance);
  if (se < 1e-10 || df === null) return { estimate, se, df: null, interval: null, withheld: 'No interval: within every stratum the families give the same value' };
  const half = studentQuantile(1 - alpha / 2, Math.max(1, df)) * se;
  return { estimate, se, df, interval: { lo: estimate - half, hi: estimate + half }, withheld: null };
}

/** The interval of a figure over the families. `sides` holds one run (a
 * score) or two (a lift) over the same tasks; `weights` turns the sides'
 * scores into the figure (a score: [1]; a lift: [−1, 1]), which is linear in
 * each family's task values once the tasks per track are fixed, so a family's
 * contribution is 100/6 · Σ over tracks and sides of weight · its sum / the
 * track's task count. Families are stratified by the set of tracks they
 * cover; a lift's contributions are paired differences. */
function uncertainty(sides: Observation[][][], weights: number[]) {
  const level = round(100 * INTERVAL_LEVEL);
  const base = { intervalMethod: INTERVAL_METHOD, minFamiliesPerStratum: MIN_FAMILIES_PER_STRATUM };
  const describe = (df: number | null) => `${level}% Student t interval over independent task families, stratified by the set of tracks each family covers, ` +
    `with Satterthwaite degrees of freedom over the strata${df === null ? '' : ` (${Number(df.toFixed(2))})`}`;
  const groups = sides[0]!;
  const missing = groups.flat().filter(x => x.family === undefined).length;
  if (missing) {
    return { ...base, method: describe(null), df: null, se: null, strata: null, interval: null, withheld: `No interval: ${missing} task(s) declare no family, so their independence is unknown` };
  }
  const families = new Map<string, Family>();
  for (const [track, xs] of groups.entries()) {
    for (const [j, { family }] of xs.entries()) {
      if (!families.has(family!)) families.set(family!, { sums: sides.map(() => TRACKS.map(() => 0)), counts: TRACKS.map(() => 0) });
      const f = families.get(family!)!;
      for (const [side, obs] of sides.entries()) f.sums[side]![track]! += obs[track]![j]!.value;
      f.counts[track]!++;
    }
  }
  const byKey = new Map<string, Family[]>();
  for (const name of [...families.keys()].sort()) {
    const family = families.get(name)!;
    const key = family.counts.map(n => Number(n > 0)).join('');
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key)!.push(family);
  }
  const keys = [...byKey.keys()].sort();
  const strata = keys.map(key => ({ tracks: TRACKS.filter((_, i) => key[i] === '1') as string[], families: byKey.get(key)!.length }));
  const small = strata.filter(s => s.families < MIN_FAMILIES_PER_STRATUM);
  if (small.length) {
    const named = small.map(s => `[${s.tracks.join(', ')}] has ${s.families}`).join('; ');
    return { ...base, method: describe(null), df: null, se: null, strata, interval: null, withheld: `No interval: every stratum needs at least ${MIN_FAMILIES_PER_STRATUM} independent families; ${named}` };
  }
  const tasksPerTrack = TRACKS.map((_, t) => groups[t]!.length);
  const contribution = (f: Family) => {
    let z = 0;
    for (let t = 0; t < TRACKS.length; t++) {
      for (let side = 0; side < sides.length; side++) z += weights[side]! * f.sums[side]![t]! / tasksPerTrack[t]!;
    }
    return 100 * z / TRACKS.length;
  };
  const result = familyTInterval(keys.map(key => byKey.get(key)!.map(contribution)));
  return { ...base, method: describe(result.df), df: result.df, se: result.se, strata, interval: result.interval, withheld: result.withheld };
}

const round = (x: number) => Number(x.toFixed(4));

function summary(suite: Suite) {
  const tasks = suite.tasks.length;
  const families = suite.tasks.every(t => t.family !== undefined)
    ? new Set(suite.tasks.map(t => t.family)).size : null;
  return { version: STANDARD, revision: REVISION, tasks, families, repeats: suite.repeats, trials: tasks * suite.repeats };
}

function trackMean(xs: Observation[]) {
  return mean(xs.map(x => x.value));
}

const overall = (groups: Observation[][]) => 100 * mean(groups.map(trackMean));

export function score(suite: Suite, run: Run) {
  const groups = population(suite, run);
  return {
    ...summary(suite),
    ...uncertainty([groups], [1]),
    value: overall(groups),
    tracks: groups.map((xs, i) => ({
      track: TRACKS[i]!, tasks: xs.length, trials: xs.length * suite.repeats, value: 100 * trackMean(xs),
    })),
  };
}

/** Why two runs cannot be compared, or an empty list. The environment
 * identity is not part of a run record: the caller compares it. The
 * participant payload is what a lift compares, so it may differ. */
export function incompatibility(a: Run, b: Run): string[] {
  const reasons: string[] = [];
  const revision = (r: Run) => (r as { revision?: unknown }).revision ?? 1;
  if (revision(a) !== revision(b)) reasons.push(`revision differs (${String(revision(a))} and ${String(revision(b))})`);
  for (const field of ['suiteHash', 'modelId', 'environmentId'] as const) {
    if (a[field] !== b[field]) reasons.push(field + ' differs');
  }
  return reasons;
}

/** Y against X, every figure computed once from the same numbers. */
function contrast(suite: Suite, x: Observation[][], y: Observation[][]) {
  const xScore = overall(x);
  const yScore = overall(y);
  const deltas = y.flatMap((ys, i) => ys.map((obs, j) => obs.value - x[i]![j]!.value));
  return {
    xScore, yScore, difference: yScore - xScore,
    wins: deltas.filter(d => d > 0).length, losses: deltas.filter(d => d < 0).length, ties: deltas.filter(d => d === 0).length,
    tracks: y.map((ys, i) => ({ track: TRACKS[i]!, tasks: ys.length, trials: ys.length * suite.repeats, difference: 100 * trackMean(ys) - 100 * trackMean(x[i]!) })),
    ...uncertainty([x, y], [-1, 1]),
  };
}

/** A canonical order of two runs that does not depend on argument order. */
function canonical(run: Run) {
  const trials = [...run.trials].sort((p, q) => p.task < q.task ? -1 : p.task > q.task ? 1 : p.repeat - q.repeat);
  return JSON.stringify([run.participant, run.payload, trials]);
}

const plain = (x: number) => x === 0 ? 0 : x;

/** B minus A in points, against a reference A the evaluator chose. The pair
 * is computed once in a canonical order; the other order negates and swaps
 * those figures, so swapping A and B flips every sign exactly. Task-level
 * wins and losses are counts, not weights. The caller checks the hash
 * against the complete on-disk suite including budgets. */
export function lift(suite: Suite, a: Run, b: Run) {
  checkRevision(a);
  checkRevision(b);
  checkComplete(a);
  checkComplete(b);
  const reasons = incompatibility(a, b);
  if (reasons.length) throw new Error('No Harness Lift, the runs are not comparable: ' + reasons.join('; '));
  const left = population(suite, a);
  const right = population(suite, b);
  const flip = canonical(a) > canonical(b);
  const c = flip ? contrast(suite, right, left) : contrast(suite, left, right);
  const sign = flip ? -1 : 1;
  return {
    ...summary(suite),
    method: c.method, intervalMethod: c.intervalMethod, df: c.df, se: c.se, minFamiliesPerStratum: c.minFamiliesPerStratum, strata: c.strata, withheld: c.withheld,
    interval: c.interval && (flip ? { lo: plain(-c.interval.hi), hi: plain(-c.interval.lo) } : { lo: plain(c.interval.lo), hi: plain(c.interval.hi) }),
    referenceScore: flip ? c.yScore : c.xScore,
    participantScore: flip ? c.xScore : c.yScore,
    difference: plain(sign * c.difference),
    wins: flip ? c.losses : c.wins, ties: c.ties, losses: flip ? c.wins : c.losses,
    tracks: c.tracks.map(t => ({ ...t, difference: plain(sign * t.difference) })),
  };
}

/** Descriptive observations across all required trials, failures and
 * timeouts included. They never enter the score. A measure that was not
 * taken is null, never zero. */
export function operationalMetrics(suite: Suite, run: Run) {
  population(suite, run);
  const trials = run.trials;
  const n = trials.length;
  const measured = trials.filter(t => t.resources !== undefined).length;
  if (measured !== 0 && measured !== n) throw new Error('Resource measurements are present for some trials only');
  const timeouts = trials.filter(t => t.outcome === 'timeout').length;
  const help = trials.reduce((sum, t) => sum + t.help, 0);
  const clarifications = trials.reduce((sum, t) => sum + t.clarifications, 0);
  const stages = trials.flatMap(t => t.resources?.stages ?? []);
  const sampled = stages.filter(s => s.samples > 0);
  const samples = sampled.reduce((sum, s) => sum + s.samples, 0);
  return {
    trials: n,
    meanElapsedMs: mean(trials.map(t => t.elapsedMs)),
    totalElapsedMs: trials.reduce((sum, t) => sum + t.elapsedMs, 0),
    timeouts, timeoutRate: timeouts / n,
    help, meanHelp: help / n, trialsWithHelp: trials.filter(t => t.help > 0).length,
    clarifications, meanClarifications: clarifications / n,
    resources: measured ? {
      invocations: stages.length,
      totalWallMs: stages.reduce((sum, s) => sum + s.wallMs, 0),
      sampledInvocations: sampled.length, samples,
      peakMemoryBytes: samples ? sampled.reduce((peak, s) => Math.max(peak, s.peakMemoryBytes!), 0) : null,
      meanCpuPercent: samples ? sampled.reduce((sum, s) => sum + s.meanCpuPercent! * s.samples, 0) / samples : null,
      oomKilled: stages.filter(s => s.oomKilled).length,
      pidsExhausted: stages.filter(s => s.pidsExhausted).length,
      ...(trials.some(t => t.resources?.gateway !== undefined) ? { gateway: gatewayTotals(trials) } : {}),
    } : null,
  };
}

/**
 * Gateway traffic over the measured trials, with how many were not measured
 * and how many answers' usage went unread. `complete` is false whenever
 * either is non-zero: the sums are then lower bounds, never shown as whole.
 */
function gatewayTotals(trials: Trial[]) {
  const meters = trials.map(t => t.resources?.gateway).filter((m): m is NonNullable<typeof m> => !!m);
  const unmeasuredTrials = trials.length - meters.length;
  const sum = (key: 'requests' | 'refused' | 'requestBytes' | 'responseBytes') => meters.reduce((total, m) => total + m[key], 0);
  const labels = [...new Set(meters.flatMap(m => Object.keys(m.usage ?? {})))];
  const usage = labels.length ? Object.fromEntries(labels.map(label => {
    const found = meters.map(m => m.usage?.[label]).filter((v): v is number => typeof v === 'number');
    return [label, found.length ? found.reduce((a, b) => a + b, 0) : null];
  })) : undefined;
  const usageUnread = meters.reduce((total, m) => total + (m.usageUnread ?? 0), 0);
  return {
    measuredTrials: meters.length, unmeasuredTrials,
    requests: sum('requests'), refused: sum('refused'), requestBytes: sum('requestBytes'), responseBytes: sum('responseBytes'),
    ...(usage ? { usage, usageUnread } : {}),
    complete: unmeasuredTrials === 0 && usageUnread === 0,
    ...(unmeasuredTrials ? { note: `${unmeasuredTrials} trials unmeasured: totals are lower bounds` } : usageUnread ? { note: `${usageUnread} answers' usage unread: usage is a lower bound` } : {}),
  };
}

export type OperationalMetrics = ReturnType<typeof operationalMetrics>;

const minus = (a: number | null | undefined, b: number | null | undefined) =>
  a === null || a === undefined || b === null || b === undefined ? null : b - a;

/** B minus A. Rates in percentage points, durations in ms. A measure missing on either side gives null. */
export function operationalDelta(a: OperationalMetrics, b: OperationalMetrics) {
  return {
    meanElapsedMs: minus(a.meanElapsedMs, b.meanElapsedMs),
    timeoutRatePoints: minus(100 * a.timeoutRate, 100 * b.timeoutRate),
    meanHelp: minus(a.meanHelp, b.meanHelp),
    meanClarifications: minus(a.meanClarifications, b.meanClarifications),
    totalWallMs: minus(a.resources?.totalWallMs, b.resources?.totalWallMs),
    peakMemoryBytes: minus(a.resources?.peakMemoryBytes, b.resources?.peakMemoryBytes),
    meanCpuPercent: minus(a.resources?.meanCpuPercent, b.resources?.meanCpuPercent),
  };
}
