import { quantileSorted, rng } from '../../figures/stats.js';
import { MIN_FAMILIES_PER_STRATUM, RESAMPLES, SEED } from '../scoring.js';
import { TRACKS } from '../types.js';
import { expectedScore, expit, normalCdf, normalQuantile } from './model.js';

const K = TRACKS.length;
const RELIABILITY = TRACKS.indexOf('reliability');

/** One design: how many families, tasks in each, repeats of each task. */
export type Cell = { families: number; tasksPerFamily: number; repeats: number };

/** Everything the simulation needs, on the logit scale. */
export type Model = {
  /** Logit of the reference's median task. */
  mu0: number;
  familyVariance: number;
  taskVariance: number;
  /** Variance of each task's deviation from the mean effect (0: the effect is constant). */
  heterogeneityVariance: number;
  /** The share of that variance shared by a family's tasks: how far a participant's gain clusters by family. */
  heterogeneityFamilyShare: number;
  /** Mean shift of the participant's logit. */
  effect: number;
  paired: boolean;
};

export type RuleOptions = { resamples: number; alpha: number };

/**
 * The decision rule a simulation applies to each simulated pair of runs.
 * `paired-family-bootstrap` is the one the standard reports for Harness Lift
 * today (src/standard/scoring.ts, `uncertainty`): a percentile interval of the
 * difference from a stratified bootstrap of whole families, withheld when a
 * stratum has fewer than five families; a difference is called when the
 * interval excludes zero. `unpaired-family-bootstrap` is a proposal: the
 * standard never compares runs over different tasks.
 */
export function ruleName(paired: boolean) {
  return paired ? 'paired-family-bootstrap' : 'unpaired-family-bootstrap';
}

export function ruleDescription(paired: boolean, options: RuleOptions) {
  const level = round4(100 * (1 - options.alpha));
  const base = `${level}% percentile interval of B minus A from a bootstrap of whole families, stratified by the set of tracks each family covers ` +
    `(${options.resamples} draws, seed ${SEED}); no interval, and so no call, when a stratum has fewer than ${MIN_FAMILIES_PER_STRATUM} families or every draw is equal; a difference is called when the interval excludes zero`;
  return paired
    ? { name: ruleName(true), inStandard: true, description: base + '. This is the rule `standard lift` reports' +
      (options.resamples === RESAMPLES && options.alpha === 0.05 ? '' : `, which uses ${RESAMPLES} draws at 95%; this analysis used other settings`) }
    : { name: ruleName(false), inStandard: false, description: base + '; each side resampled on its own. A proposal: the standard compares only runs over the same tasks' };
}

const round4 = (x: number) => Number(x.toFixed(4));

/**
 * The simulated suite: family f holds tasks f·T … f·T+T−1, and task i is on
 * track i mod 6, so the tracks stay balanced and a family covers every track
 * once it has six tasks. Families are named so that their name order is their
 * index order, as the standard sorts them by name.
 */
export type Layout = {
  families: number; tasksPerFamily: number;
  track: Int8Array; counts: Float64Array;
  strata: number[][]; withheld: string | null;
};

export function layout(families: number, tasksPerFamily: number): Layout {
  const track = new Int8Array(families * tasksPerFamily);
  const counts = new Float64Array(families * K);
  for (let f = 0; f < families; f++) {
    for (let j = 0; j < tasksPerFamily; j++) {
      const t = (f * tasksPerFamily + j) % K;
      track[f * tasksPerFamily + j] = t;
      counts[f * K + t]!++;
    }
  }
  const byKey = new Map<string, number[]>();
  for (let f = 0; f < families; f++) {
    let key = '';
    for (let t = 0; t < K; t++) key += counts[f * K + t]! > 0 ? '1' : '0';
    if (!byKey.has(key)) byKey.set(key, []);
    byKey.get(key)!.push(f);
  }
  const keys = [...byKey.keys()].sort();
  const strata = keys.map(key => byKey.get(key)!);
  const small = strata.filter(s => s.length < MIN_FAMILIES_PER_STRATUM);
  const withheld = small.length
    ? `a stratum has fewer than ${MIN_FAMILIES_PER_STRATUM} families (${strata.map(s => s.length).join(', ')} families in ${strata.length} strata): the standard shows no interval`
    : null;
  return { families, tasksPerFamily, track, counts, strata, withheld };
}

/** Family indices drawn by the standard's bootstrap, draw by draw, and each draw's 1 / (tasks per track). */
type Draws = { picks: Int32Array; inverse: Float64Array };

function draws(l: Layout, resamples: number, sides: number): Draws[] {
  const random = rng(SEED);
  const F = l.families;
  const out = Array.from({ length: sides }, () => ({ picks: new Int32Array(resamples * F), inverse: new Float64Array(resamples * K) }));
  const counts = new Float64Array(K);
  for (let b = 0; b < resamples; b++) {
    for (const side of out) {
      counts.fill(0);
      let i = 0;
      for (const stratum of l.strata) {
        for (let n = 0; n < stratum.length; n++) {
          const f = stratum[Math.floor(random() * stratum.length)]!;
          side.picks[b * F + i++] = f;
          for (let t = 0; t < K; t++) counts[t]! += l.counts[f * K + t]!;
        }
      }
      for (let t = 0; t < K; t++) side.inverse[b * K + t] = 1 / counts[t]!;
    }
  }
  return out;
}

/** Score samples of one side, or of the difference when `sums` holds per-family differences: 100 × the mean over tracks of the drawn mean. */
function bootstrapScores(sums: Float64Array, d: Draws, F: number, resamples: number, out: Float64Array, sign: number) {
  const acc = new Float64Array(K);
  for (let b = 0; b < resamples; b++) {
    acc.fill(0);
    const offset = b * F;
    for (let i = 0; i < F; i++) {
      const base = d.picks[offset + i]! * K;
      for (let t = 0; t < K; t++) acc[t]! += sums[base + t]!;
    }
    let s = 0;
    for (let t = 0; t < K; t++) s += acc[t]! * d.inverse[b * K + t]!;
    out[b]! += sign * 100 * s / K;
  }
}

export type Interval = { lo: number; hi: number } | null;

/**
 * The decision rule on one pair of runs, given as per-family, per-track sums
 * of task values (`a`, `b`). Paired: one draw of families serves both sides.
 * Unpaired: each side draws its own. Kept in one place so it can be replaced.
 */
export function decide(l: Layout, a: Float64Array, b: Float64Array, paired: boolean, options: RuleOptions, cached?: Draws[]): Interval {
  if (l.withheld) return null;
  const d = cached ?? draws(l, options.resamples, paired ? 1 : 2);
  const samples = new Float64Array(options.resamples);
  if (paired) {
    const diff = new Float64Array(a.length);
    for (let i = 0; i < a.length; i++) diff[i] = b[i]! - a[i]!;
    bootstrapScores(diff, d[0]!, l.families, options.resamples, samples, 1);
  } else {
    bootstrapScores(a, d[0]!, l.families, options.resamples, samples, -1);
    bootstrapScores(b, d[1]!, l.families, options.resamples, samples, 1);
  }
  samples.sort();
  const sorted = samples as unknown as number[];
  const lo = quantileSorted(sorted, options.alpha / 2);
  const hi = quantileSorted(sorted, 1 - options.alpha / 2);
  if (hi - lo < 1e-10) return null;
  return { lo, hi };
}

/** A deterministic seed per scenario, so a cell gives the same figures whatever else is evaluated with it. */
export function scenarioSeed(seed: number, parts: (string | number)[]) {
  let h = 0x811c9dc5;
  for (const ch of seed + '|' + parts.join('|')) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h >>> 0;
}

function gaussian(random: () => number) {
  let spare: number | null = null;
  return () => {
    if (spare !== null) { const s = spare; spare = null; return s; }
    const u = 1 - random();
    const v = random();
    const r = Math.sqrt(-2 * Math.log(u));
    spare = r * Math.sin(2 * Math.PI * v);
    return r * Math.cos(2 * Math.PI * v);
  };
}

export type CellResult = {
  simulations: number;
  /** Calls in the direction of the true effect (with a zero effect: calls in either direction). */
  detected: number;
  /** Calls against the direction of the true effect. */
  wrongSign: number;
  /** Simulations with no interval (too few families per stratum, or equal draws). */
  withheld: number;
  rate: number;
  se: number;
};

/** Precomputed per design: the layout and the standard's bootstrap draws, shared by every scenario on it. */
export type Prepared = { layout: Layout; draws: Draws[] | null };

export function prepare(cell: Cell, resamples: number, paired: boolean): Prepared {
  const l = layout(cell.families, cell.tasksPerFamily);
  return { layout: l, draws: l.withheld ? null : draws(l, resamples, paired ? 1 : 2) };
}

/** Simulate `simulations` pairs of runs of one design under `model` and apply the decision rule to each. */
export function simulateCell(model: Model, cell: Cell, options: RuleOptions & { simulations: number; seed: number }, prepared?: Prepared): CellResult {
  const { families: F, tasksPerFamily: T, repeats: R } = cell;
  const p = prepared ?? prepare(cell, options.resamples, model.paired);
  const l = p.layout;
  const gauss = gaussian(rng(scenarioSeed(options.seed, [F, T, R, model.mu0, model.familyVariance, model.taskVariance, model.heterogeneityVariance, model.heterogeneityFamilyShare, model.effect, String(model.paired)])));
  const sdF = Math.sqrt(model.familyVariance);
  const sdT = Math.sqrt(model.taskVariance);
  const sdHF = Math.sqrt(model.heterogeneityFamilyShare * model.heterogeneityVariance);
  const sdHT = Math.sqrt((1 - model.heterogeneityFamilyShare) * model.heterogeneityVariance);
  // Effects and trial outcomes draw from separate streams, each fixed by the seed and the scenario.
  const uniform = rng(scenarioSeed(options.seed, ['bernoulli', F, T, R, model.mu0, model.familyVariance, model.taskVariance, model.heterogeneityVariance, model.heterogeneityFamilyShare, model.effect, String(model.paired)]));
  const passes = (prob: number) => { let k = 0; for (let r = 0; r < R; r++) if (uniform() < prob) k++; return k; };
  const value = (t: number, k: number) => t === RELIABILITY ? Number(k === R) : k / R;
  const a = new Float64Array(F * K);
  const b = new Float64Array(F * K);
  let detected = 0, wrongSign = 0, withheld = 0;
  for (let s = 0; s < options.simulations; s++) {
    a.fill(0);
    b.fill(0);
    for (let f = 0; f < F; f++) {
      const u = sdF * gauss();
      const uB = model.paired ? u : sdF * gauss();
      const wF = sdHF ? sdHF * gauss() : 0;
      for (let j = 0; j < T; j++) {
        const t = l.track[f * T + j]!;
        const v = sdT * gauss();
        const vB = model.paired ? v : sdT * gauss();
        const w = wF + (sdHT ? sdHT * gauss() : 0);
        a[f * K + t]! += value(t, passes(expit(model.mu0 + u + v)));
        b[f * K + t]! += value(t, passes(expit(model.mu0 + uB + vB + model.effect + w)));
      }
    }
    const interval = l.withheld ? null : decide(l, a, b, model.paired, options, p.draws ?? undefined);
    if (!interval) { withheld++; continue; }
    const up = interval.lo > 0;
    const down = interval.hi < 0;
    if (model.effect === 0 && model.heterogeneityVariance === 0) { if (up || down) detected++; continue; }
    if (model.effect >= 0 ? up : down) detected++;
    else if (up || down) wrongSign++;
  }
  const rate = detected / options.simulations;
  return { simulations: options.simulations, detected, wrongSign, withheld, rate, se: Math.sqrt(Math.max(rate * (1 - rate), 1e-12) / options.simulations) };
}

/** The expected difference in the standard score, B minus A, for a design's repeats under the model. */
export function expectedDifference(model: Model, repeats: number) {
  const v = model.familyVariance + model.taskVariance;
  return expectedScore(model.mu0 + model.effect, v + model.heterogeneityVariance, repeats) - expectedScore(model.mu0, v, repeats);
}

/**
 * Normal-approximation power of the standard score difference when tasks are
 * independent and identical (no family, task or heterogeneity variance), so
 * that every task value is a binomial pass rate (or, for reliability, an
 * all-pass indicator). The reference a simulation is checked against.
 */
export function closedFormPower(p0: number, p1: number, cell: Cell, alpha: number) {
  const { families: F, tasksPerFamily: T, repeats: R } = cell;
  const tasks = F * T;
  if (tasks % K) throw new Error('closedFormPower needs a multiple of six tasks');
  const perTrack = tasks / K;
  const side = (p: number) => {
    const rate = p * (1 - p) / R;
    const all = p ** R * (1 - p ** R);
    return { mean: 100 * (5 * p + p ** R) / 6, variance: 100 ** 2 * (5 * rate + all) / (K * K * perTrack) };
  };
  const x = side(p0);
  const y = side(p1);
  const sd = Math.sqrt(x.variance + y.variance);
  const z = normalQuantile(1 - alpha / 2);
  const shift = (y.mean - x.mean) / sd;
  return { difference: y.mean - x.mean, sd, power: normalCdf(Math.abs(shift) - z), wrongSign: normalCdf(-Math.abs(shift) - z) };
}
