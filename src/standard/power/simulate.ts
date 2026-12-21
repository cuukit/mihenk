import { familyStratifiedSum, familyTInterval, INTERVAL_METHOD, MIN_FAMILIES_PER_STRATUM } from '../scoring.js';
import { studentQuantile } from '../student.js';
import { TRACKS } from '../types.js';
import { expectedScore, expit, normalCdf, normalQuantile } from './model.js';
import { stream } from './random.js';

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
  /**
   * Optional: one factor per stratum (in the layout's stratum order) on every
   * between-task standard deviation of that stratum's families, so strata can
   * differ in variance as families covering different tracks may. The median
   * task stays where it is.
   */
  stratumScale?: number[];
};

export type RuleOptions = { alpha: number };

/**
 * The decision rule a simulation applies to each simulated pair of runs.
 * Paired, it is the rule `standard lift` reports, called through the same
 * function (`familyTInterval` in src/standard/scoring.ts): a Student t
 * interval over the families' paired contributions, stratified by track set,
 * Satterthwaite degrees of freedom, withheld when a stratum has fewer
 * than five families. A difference is called when the interval excludes
 * zero. Unpaired is a proposal: the standard never compares runs over
 * different tasks.
 */
export function ruleName(paired: boolean) {
  return paired ? `paired-${INTERVAL_METHOD}` : `unpaired-${INTERVAL_METHOD}`;
}

export function ruleDescription(paired: boolean, options: RuleOptions) {
  const level = round4(100 * (1 - options.alpha));
  const base = `${level}% Student t interval of B minus A over task families, stratified by the set of tracks each family covers; ` +
    `no interval, and so no call, when a stratum has fewer than ${MIN_FAMILIES_PER_STRATUM} families or the families do not vary; a difference is called when the interval excludes zero`;
  return paired
    ? { name: ruleName(true), inStandard: true, description: base + '; Satterthwaite degrees of freedom over the strata. This is the rule `standard lift` reports' +
      (options.alpha === 0.05 ? '' : ', which uses 95%; this analysis used another level') }
    : { name: ruleName(false), inStandard: false, description: base + '; each side\'s variance estimated on its own, Satterthwaite degrees of freedom over the strata of both sides. A proposal: the standard compares only runs over the same tasks' };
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

export type Interval = { lo: number; hi: number } | null;

/** Each family's contribution to a side's score (or, given differences, to B − A): 100/6 · Σ over tracks of its sum / the track's task count. */
function contributions(l: Layout, sums: Float64Array, inverseTrackCounts: Float64Array, out: Float64Array[]) {
  for (const [h, stratum] of l.strata.entries()) {
    const z = out[h]!;
    for (let i = 0; i < stratum.length; i++) {
      const base = stratum[i]! * K;
      let s = 0;
      for (let t = 0; t < K; t++) s += sums[base + t]! * inverseTrackCounts[t]!;
      z[i] = 100 * s / K;
    }
  }
  return out;
}

/** 1 / the number of tasks on each track. */
export function inverseTrackCounts(l: Layout) {
  const out = new Float64Array(K);
  for (let f = 0; f < l.families; f++) for (let t = 0; t < K; t++) out[t]! += l.counts[f * K + t]!;
  for (let t = 0; t < K; t++) out[t] = 1 / out[t]!;
  return out;
}

/**
 * The decision rule on one pair of runs, given as per-family, per-track sums
 * of task values (`a`, `b`). Paired: the standard's own interval over the
 * paired differences. Unpaired: the proposal described in `ruleDescription`.
 */
const scratch = new WeakMap<Layout, { inverse: Float64Array; diff: Float64Array; x: Float64Array[]; y: Float64Array[] }>();

export function decide(l: Layout, a: Float64Array, b: Float64Array, paired: boolean, options: RuleOptions): Interval {
  if (l.withheld) return null;
  if (!scratch.has(l)) {
    const buffers = () => l.strata.map(s => new Float64Array(s.length));
    scratch.set(l, { inverse: inverseTrackCounts(l), diff: new Float64Array(l.families * K), x: buffers(), y: buffers() });
  }
  const { inverse, diff, x: bx, y: by } = scratch.get(l)!;
  if (paired) {
    for (let i = 0; i < a.length; i++) diff[i] = b[i]! - a[i]!;
    return familyTInterval(contributions(l, diff, inverse, bx), options.alpha).interval;
  }
  const x = familyStratifiedSum(contributions(l, a, inverse, bx));
  const y = familyStratifiedSum(contributions(l, b, inverse, by));
  const variance = x.variance + y.variance;
  if (Math.sqrt(variance) < 1e-10) return null;
  // Satterthwaite over every stratum of both sides.
  const df = variance ** 2 / (x.dfTerms + y.dfTerms);
  const half = studentQuantile(1 - options.alpha / 2, Math.max(1, df)) * Math.sqrt(variance);
  const estimate = y.estimate - x.estimate;
  return { lo: estimate - half, hi: estimate + half };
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

/** A design's layout, shared by every scenario on it. */
export type Prepared = { layout: Layout };

export function prepare(cell: Cell): Prepared {
  return { layout: layout(cell.families, cell.tasksPerFamily) };
}

/** Simulate `simulations` pairs of runs of one design under `model` and apply the decision rule to each. */
export function simulateCell(model: Model, cell: Cell, options: RuleOptions & { simulations: number; seed: number }, prepared?: Prepared): CellResult {
  const { families: F, tasksPerFamily: T, repeats: R } = cell;
  const l = (prepared ?? prepare(cell)).layout;
  const scenario = [F, T, R, (model.stratumScale ?? []).join(','), model.mu0, model.familyVariance, model.taskVariance, model.heterogeneityVariance, model.heterogeneityFamilyShare, model.effect, String(model.paired)].join('|');
  // Effects and trial outcomes draw from separate streams, each fixed by the seed and the scenario.
  const gauss = gaussian(stream(options.seed, 'effects|' + scenario));
  const uniform = stream(options.seed, 'trials|' + scenario);
  const sdF = Math.sqrt(model.familyVariance);
  const sdT = Math.sqrt(model.taskVariance);
  const sdHF = Math.sqrt(model.heterogeneityFamilyShare * model.heterogeneityVariance);
  const sdHT = Math.sqrt((1 - model.heterogeneityFamilyShare) * model.heterogeneityVariance);
  const scaleOf = new Float64Array(F).fill(1);
  if (model.stratumScale) {
    if (model.stratumScale.length !== l.strata.length) {
      throw new Error(`--stratum-scale has ${model.stratumScale.length} values; the design ${F}×${T} has ${l.strata.length} strata`);
    }
    for (const [h, stratum] of l.strata.entries()) for (const f of stratum) scaleOf[f] = model.stratumScale[h]!;
  }
  // A binomial count by inversion: one uniform per task and side, not one per repeat.
  const passes = (prob: number) => {
    if (prob >= 1) return R;
    if (prob <= 0) return 0;
    const u = uniform();
    const odds = prob / (1 - prob);
    let term = (1 - prob) ** R;
    let cdf = term;
    let k = 0;
    while (u >= cdf && k < R) {
      term *= (R - k) / (k + 1) * odds;
      k++;
      cdf += term;
    }
    return k;
  };
  const value = (t: number, k: number) => t === RELIABILITY ? Number(k === R) : k / R;
  const a = new Float64Array(F * K);
  const b = new Float64Array(F * K);
  let detected = 0, wrongSign = 0, withheld = 0;
  for (let s = 0; s < options.simulations; s++) {
    a.fill(0);
    b.fill(0);
    for (let f = 0; f < F; f++) {
      const k = scaleOf[f]!;
      const u = k * sdF * gauss();
      const uB = model.paired ? u : k * sdF * gauss();
      const wF = sdHF ? k * sdHF * gauss() : 0;
      for (let j = 0; j < T; j++) {
        const t = l.track[f * T + j]!;
        const v = k * sdT * gauss();
        const vB = model.paired ? v : k * sdT * gauss();
        const w = wF + (sdHT ? k * sdHT * gauss() : 0);
        a[f * K + t]! += value(t, passes(expit(model.mu0 + u + v)));
        b[f * K + t]! += value(t, passes(expit(model.mu0 + uB + vB + model.effect + w)));
      }
    }
    const interval = l.withheld ? null : decide(l, a, b, model.paired, options);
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
