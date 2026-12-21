import { readdir, readFile, stat } from 'node:fs/promises';
import path from 'node:path';
import { percentileInterval, rng } from '../../figures/stats.js';
import { checkComplete, checkRevision, score } from '../scoring.js';
import type { LoadedSuite } from '../suite.js';
import type { Run, Suite } from '../types.js';
import { expit, logit, marginal, medianLogit, normalExpectation } from './model.js';

/** Below this many tasks no between-task variance is estimated at all. */
export const MIN_TASKS = 10;
/** Below this many tasks an estimate is labelled weak. */
export const WEAK_BELOW = 30;
const DRAWS = 2000;
const MAX_SD = 10;

/** Passes per task, counted as the standard counts them: an autonomy trial with help is not a pass. */
export function taskPasses(suite: Suite, run: Run) {
  // The scoring engine validates the run against the suite, every slot included.
  score(suite, run);
  const tracks = new Map(suite.tasks.map(t => [t.id, t.track]));
  const passes = new Map(suite.tasks.map(t => [t.id, 0]));
  for (const trial of run.trials) {
    if (trial.outcome === 'passed' && (tracks.get(trial.task) !== 'autonomy' || trial.help === 0)) passes.set(trial.task, passes.get(trial.task)! + 1);
  }
  return [...passes.values()];
}

/**
 * Method of moments on the proportion scale. With p̂ᵢ = kᵢ/R,
 * E[p̂(1−p̂)] = p(1−p)(1−1/R), so the between-task variance of the true pass
 * rates is the sample variance of p̂ less mean(p̂(1−p̂))/(R−1), floored at 0.
 */
export function moments(passes: number[], repeats: number) {
  const n = passes.length;
  const rates = passes.map(k => k / repeats);
  const mean = rates.reduce((s, x) => s + x, 0) / n;
  const sampleVariance = rates.reduce((s, x) => s + (x - mean) ** 2, 0) / (n - 1);
  const withinTerm = rates.reduce((s, x) => s + x * (1 - x), 0) / n / (repeats - 1);
  const between = Math.max(0, sampleVariance - withinTerm);
  // E[p(1−p)]: the variance of one trial around its task's rate.
  const within = withinTerm * repeats;
  const allOrNothing = passes.filter(k => k === 0 || k === repeats).length / n;
  return { mean, between, within, allOrNothing };
}

/** The logit-normal (μ, σ²) whose pass rates have the given mean and variance; σ is capped at 10. */
export function logitNormalFit(mean: number, between: number) {
  const varianceAt = (sd: number) => {
    const mu = medianLogit(mean, sd * sd);
    return { mu, variance: normalExpectation(x => expit(x) ** 2, mu, sd * sd) - mean * mean };
  };
  if (between <= 0) return { mu: logit(mean), variance: 0, capped: false };
  if (varianceAt(MAX_SD).variance <= between) return { mu: varianceAt(MAX_SD).mu, variance: MAX_SD ** 2, capped: true };
  let lo = 0, hi = MAX_SD;
  for (let i = 0; i < 60; i++) {
    const mid = (lo + hi) / 2;
    if (varianceAt(mid).variance < between) lo = mid;
    else hi = mid;
  }
  const sd = (lo + hi) / 2;
  return { mu: medianLogit(mean, sd * sd), variance: sd * sd, capped: false };
}

const r4 = (x: number) => Number(x.toFixed(4));

export function estimateFromPasses(passes: number[], repeats: number, seed: number) {
  const n = passes.length;
  if (n < MIN_TASKS) {
    throw new Error(`The run has ${n} tasks; a between-task variance from fewer than ${MIN_TASKS} tasks is too unreliable to plan with (its interval spans almost any value). Give --baseline and --task-var instead, and vary them.`);
  }
  const m = moments(passes, repeats);
  if (m.mean === 0 || m.mean === 1) {
    throw new Error(`Every trial ${m.mean ? 'passed' : 'failed'}: a baseline at a bound cannot be placed on a logit scale. Give --baseline and --task-var instead.`);
  }
  const fit = logitNormalFit(m.mean, m.between);
  // Tasks resampled with replacement: the interval assumes independent tasks, so with correlated families it is too narrow.
  // The variance interval is taken on the proportion scale and converted at the point baseline.
  const random = rng(seed);
  const baselines: number[] = [];
  const betweens: number[] = [];
  for (let d = 0; d < DRAWS; d++) {
    const dm = moments(Array.from({ length: n }, () => passes[Math.floor(random() * n)]!), repeats);
    baselines.push(dm.mean);
    betweens.push(dm.between);
  }
  const bi = percentileInterval(baselines);
  const pi = percentileInterval(betweens);
  const vi = { lo: logitNormalFit(m.mean, pi.lo).variance, hi: logitNormalFit(m.mean, pi.hi).variance };
  // Under the fitted model, the share of tasks that pass every repeat or none.
  const sd2 = fit.variance;
  const implied = normalExpectation(x => expit(x) ** repeats + (1 - expit(x)) ** repeats, fit.mu, sd2);
  const allOrNothingSe = Math.sqrt(implied * (1 - implied) / n);
  const notes: string[] = [
    `Family variance cannot be estimated here: tasks are treated as independent, so the between-task variance holds family and task variance together, and these intervals ignore families: too narrow if families are correlated.`,
    `One baseline is fitted across all tracks; tracks that differ in difficulty add to the between-task variance.`,
  ];
  if (n < WEAK_BELOW) notes.unshift(`Weak: ${n} tasks (fewer than ${WEAK_BELOW}). Plan over the whole interval, not the point estimate.`);
  if (n < 2 * WEAK_BELOW) notes.push(`With few tasks the variance estimate is right-skewed: at 30 tasks of three repeats it averaged about 30% above the true value while its median was close, and about 8% of estimates were zero (docs/power.md).`);
  if (fit.capped) notes.push(`The pass rates vary as much as they can (all-or-nothing tasks): the logit variance is capped at ${MAX_SD ** 2}, and a logit-normal model fits poorly.`);
  if (m.allOrNothing > implied + 2 * allOrNothingSe) {
    notes.push(`${r4(100 * m.allOrNothing)}% of tasks passed every repeat or none, against ${r4(100 * implied)}% under the fitted model: outcomes look bimodal per task, which the model does not describe.`);
  }
  return {
    tasks: n, repeats,
    strength: n < WEAK_BELOW ? 'weak' as const : 'moderate' as const,
    baseline: r4(m.mean),
    baselineInterval: { lo: r4(bi.lo), hi: r4(bi.hi) },
    betweenTaskVarianceProportion: r4(m.between),
    betweenTaskVarianceProportionInterval: { lo: r4(pi.lo), hi: r4(pi.hi) },
    withinTaskTrialVariance: r4(m.within),
    proportionScaleIcc: m.between + m.within > 0 ? r4(m.between / (m.between + m.within)) : 0,
    betweenTaskVarianceLogit: r4(fit.variance),
    betweenTaskVarianceLogitInterval: { lo: r4(vi.lo), hi: r4(vi.hi) },
    medianLogit: r4(fit.mu),
    allOrNothing: { observed: r4(m.allOrNothing), implied: r4(implied) },
    check: r4(marginal(fit.mu, fit.variance)),
    notes,
  };
}

export type Estimate = ReturnType<typeof estimateFromPasses> & { participant: string; source: string };

/** Standard result files (written by `run` or `pair`) at the given paths; a directory contributes its top-level `.json` result files. */
export async function loadRunFiles(paths: string[]) {
  const found: { file: string; runs: Run[] }[] = [];
  for (const p of paths) {
    const info = await stat(p).catch(() => undefined);
    if (!info) throw new Error(`--from: ${p} does not exist`);
    if (info.isDirectory()) {
      let any = false;
      for (const name of (await readdir(p)).sort()) {
        if (!name.endsWith('.json')) continue;
        const file = path.join(p, name);
        const record = await readRecord(file).catch(() => null);
        if (record) { found.push({ file, runs: record }); any = true; }
      }
      if (!any) throw new Error(`--from: ${p} holds no standard result file (a JSON file with a "runs" array, written by \`standard run\` or \`pair\`)`);
    } else {
      const record = await readRecord(p).catch((e: Error) => { throw new Error(`--from: ${p} is not a standard result file (${e.message})`); });
      found.push({ file: p, runs: record });
    }
  }
  return found;
}

async function readRecord(file: string): Promise<Run[]> {
  const data = JSON.parse(await readFile(file, 'utf8'));
  if (!data || typeof data !== 'object' || !Array.isArray(data.runs) || !data.runs.length) throw new Error('no "runs" array');
  return data.runs as Run[];
}

/** One estimate per run, each validated as the scoring engine validates it, against the suite it names. */
export async function estimateFrom(set: LoadedSuite, paths: string[], seed: number): Promise<Estimate[]> {
  const files = await loadRunFiles(paths);
  const out: Estimate[] = [];
  for (const { file, runs } of files) {
    for (const run of runs) {
      try {
        checkRevision(run);
        checkComplete(run);
        if (run.suiteHash !== set.suiteHash) throw new Error('its suite fingerprint is not the suite given with --suite');
        out.push({ participant: run.participant, source: file, ...estimateFromPasses(taskPasses(set.suite, run), set.suite.repeats, seed) });
      } catch (e) {
        throw new Error(`--from ${file}: ${(e as Error).message}`);
      }
    }
  }
  return out;
}
