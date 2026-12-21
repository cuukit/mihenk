import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import { rng } from '../src/figures/stats.js';
import { clopperPearson, powerMain } from '../src/standard/power/command.js';
import { clopperPearson as referenceBounds } from '../src/figures/stats.js';
import { estimateFromPasses, MIN_TASKS, taskPasses, WEAK_BELOW } from '../src/standard/power/estimate.js';
import { effectLogit, expit, iccs, logit, marginal, medianLogit, variancesFromIccs } from '../src/standard/power/model.js';
import { closedFormPower, decide, layout, simulateCell, type Cell, type Model } from '../src/standard/power/simulate.js';
import { familyTInterval, lift } from '../src/standard/scoring.js';
import { stream } from '../src/standard/power/random.js';
import { studentCdf, studentQuantile } from '../src/standard/student.js';
import { loadSuite } from '../src/standard/suite.js';
import { REVISION, STANDARD, TRACKS, type Run, type Suite, type Trial } from '../src/standard/types.js';
import { tempDir } from './helpers/env.js';

const RULE = { alpha: 0.05 };
const model = (over: Partial<Model> & { baseline?: number } = {}): Model => {
  const { baseline = 0.5, ...rest } = over;
  const familyVariance = rest.familyVariance ?? 0;
  const taskVariance = rest.taskVariance ?? 0;
  return { mu0: medianLogit(baseline, familyVariance + taskVariance), familyVariance, taskVariance, heterogeneityVariance: 0, heterogeneityFamilyShare: 0, effect: 0, paired: true, ...rest };
};
/** An effect of `points` on the marginal success rate, for a model's variances. */
const withEffect = (m: Model, baseline: number, points: number): Model =>
  ({ ...m, effect: effectLogit(baseline, points / 100, m.mu0, m.familyVariance + m.taskVariance + m.heterogeneityVariance) });
const run = (m: Model, cell: Cell, simulations: number, seed = 11) => simulateCell(m, cell, { ...RULE, simulations, seed });
/** Two rates from independent simulations differ by more than z combined standard errors. */
const apart = (a: { rate: number; se: number }, b: { rate: number; se: number }, z = 3) => Math.abs(a.rate - b.rate) > z * Math.hypot(a.se, b.se);

async function power(...args: string[]) {
  let out = '';
  await powerMain([...args, '--json'], s => out += s);
  const result = JSON.parse(out);
  delete result.seconds;
  return result;
}

const SMALL = ['--baseline', '0.5', '--family-icc', '0.1', '--task-icc', '0.2', '--effect', '10', '--families', '10,20', '--tasks-per-family', '6', '--repeats', '3', '--simulations', '60', '--null-simulations', '200'];

describe('power model', () => {
  it('converts ICCs to variances and back', () => {
    const v = variancesFromIccs({ icc: 0.1 }, { icc: 0.2 });
    const back = iccs(v.family, v.task);
    expect(back.family).toBeCloseTo(0.1, 10);
    expect(back.task).toBeCloseTo(0.2, 10);
    const mixed = variancesFromIccs({ icc: 0.1 }, { variance: 1 });
    expect(iccs(mixed.family, 1).family).toBeCloseTo(0.1, 10);
  });

  it('places the baseline and the effect on the marginal success rate', () => {
    const mu = medianLogit(0.3, 1.5);
    expect(marginal(mu, 1.5)).toBeCloseTo(0.3, 8);
    const d = effectLogit(0.3, 0.1, mu, 2);
    expect(marginal(mu + d, 2)).toBeCloseTo(0.4, 8);
    // With no variance the logit effect is the plain logit difference.
    expect(effectLogit(0.5, 0.1, 0, 0)).toBeCloseTo(logit(0.6), 8);
  });
});

describe('Student t', () => {
  it('matches published 97.5% quantiles to 1e-6', () => {
    const table: [number, number][] = [[1, 12.706204736], [2, 4.302652730], [4, 2.776445105], [9, 2.262157163], [30, 2.042272456], [120, 1.979930405]];
    for (const [df, q] of table) expect(Math.abs(studentQuantile(0.975, df) - q)).toBeLessThan(1e-6);
    expect(studentQuantile(0.025, 9)).toBeCloseTo(-2.262157163, 6);
    expect(studentCdf(2.776445105, 4)).toBeCloseTo(0.975, 8);
    // Fractional df, as Welch–Satterthwaite gives, lies between its neighbours.
    const q = studentQuantile(0.975, 9.5);
    expect(q).toBeLessThan(studentQuantile(0.975, 9));
    expect(q).toBeGreaterThan(studentQuantile(0.975, 10));
  });

  it('refuses what is not a quantile or a df (abuse case)', () => {
    for (const p of [0, 1, -1, NaN]) expect(() => studentQuantile(p, 5)).toThrow(/0 < p < 1/);
    for (const df of [0, 0.5, -3, Infinity, NaN]) expect(() => studentQuantile(0.975, df)).toThrow(/df/);
  });
});

describe('the decision rule', () => {
  it('is the interval standard lift reports, through the same function', () => {
    // A suite in the simulation's own layout: 12 families of 6 tasks, task i on track i mod 6.
    const F = 12, T = 6, R = 3;
    const l = layout(F, T);
    const suite: Suite = { version: STANDARD, name: 'power', repeats: R, tasks: [] };
    for (let f = 0; f < F; f++) for (let j = 0; j < T; j++) {
      suite.tasks.push({ id: `t${String(f * T + j).padStart(4, '0')}`, track: TRACKS[l.track[f * T + j]!]!, stages: ['issue'], timeoutSeconds: 10, family: `f${String(f).padStart(4, '0')}` });
    }
    const random = rng(5);
    const runOf = (participant: string, p: number): Run => ({
      version: STANDARD, revision: REVISION, status: 'complete', suiteHash: 'e'.repeat(64), environmentId: 'env', modelId: 'model', participant,
      payload: { argv: ['/bin/' + participant], files: {}, imageId: null },
      trials: suite.tasks.flatMap(t => [1, 2, 3].map((repeat): Trial => ({ task: t.id, repeat, outcome: random() < p ? 'passed' : 'failed', help: 0, clarifications: 0, elapsedMs: 1 }))),
    });
    const a = runOf('reference', 0.5);
    const b = runOf('participant', 0.65);
    const sums = (r: Run) => {
      const out = new Float64Array(F * 6);
      for (const [i, task] of suite.tasks.entries()) {
        const k = r.trials.filter(x => x.task === task.id && x.outcome === 'passed').length;
        const t = l.track[i]!;
        out[Math.floor(i / T) * 6 + t]! += task.track === 'reliability' ? Number(k === R) : k / R;
      }
      return out;
    };
    const ours = decide(l, sums(a), sums(b), true, { alpha: 0.05 });
    const theirs = lift(suite, a, b).interval;
    expect(theirs).not.toBeNull();
    expect(ours!.lo).toBeCloseTo(theirs!.lo, 9);
    expect(ours!.hi).toBeCloseTo(theirs!.hi, 9);
  });

  it('withholds every call when a stratum has fewer than five families, as the standard does', () => {
    // One task per family: six strata, three families each.
    const result = run(withEffect(model(), 0.5, 30), { families: 18, tasksPerFamily: 1, repeats: 3 }, 30);
    expect(result.withheld).toBe(30);
    expect(result.rate).toBe(0);
  });
});

describe('statistical correctness', () => {
  it('matches the closed-form power with independent, identical tasks', () => {
    // No family, task or heterogeneity variance: task values are binomial, and with 60 families of six tasks
    // the t interval (59 df) is close to the normal one. Tolerance: three Monte Carlo standard errors
    // (1500 simulations: about 0.013 each) plus 0.02 for the t quantile (2.00 against 1.96) and the
    // variance estimated from 60 families rather than known.
    const cell = { families: 60, tasksPerFamily: 6, repeats: 3 };
    const expected = closedFormPower(0.5, 0.56, cell, 0.05);
    const simulated = run({ ...model(), effect: logit(0.56) }, cell, 1500);
    expect(expected.power).toBeGreaterThan(0.4);
    expect(expected.power).toBeLessThan(0.8);
    expect(Math.abs(simulated.rate - expected.power)).toBeLessThan(3 * simulated.se + 0.02);
  });

  it.each([5, 10, 20, 40, 160])('keeps the false-positive rate at alpha with %i families', (families) => {
    // 4000 simulations: a 5% rate is known to about ±0.0034; the tolerance is three of those. Not tuned: a miss is a finding about the rule.
    const result = run(model({ familyVariance: 0.5, taskVariance: 1 }), { families, tasksPerFamily: 6, repeats: 3 }, 4000);
    expect(Math.abs(result.rate - 0.05)).toBeLessThan(3 * Math.sqrt(0.05 * 0.95 / 4000));
  });

  /** The standard's interval on normal contributions: strata given as [families, standard deviation]. */
  function nullRate(name: string, strata: [number, number][], runs = 20000) {
    const random = stream(7, name);
    const gauss = () => Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
    let calls = 0;
    for (let i = 0; i < runs; i++) {
      const { interval } = familyTInterval(strata.map(([n, sd]) => Array.from({ length: n }, () => sd * gauss())));
      if (interval && (interval.lo > 0 || interval.hi < 0)) calls++;
    }
    return calls / runs;
  }
  // 20,000 runs: a 5% rate is known to about ±0.0015; the tolerance is three of those.
  const tolerance = 3 * Math.sqrt(0.05 * 0.95 / 20000);

  it.each([
    ['[5,5] equal', [[5, 1], [5, 1]]],
    ['[5,5] sd 1 and 10', [[5, 1], [5, 10]]],
    ['[5,5,5,5] one at 10', [[5, 1], [5, 1], [5, 1], [5, 10]]],
  ] as [string, [number, number][]][])('keeps alpha across strata of unequal variance: %s', (name, strata) => {
    expect(Math.abs(nullRate(name, strata) - 0.05)).toBeLessThan(tolerance);
  });

  it.each([
    ['[5,20] the 5 at 10', [[5, 10], [20, 1]]],
    ['six strata of 5, one at 10', [[5, 10], [5, 1], [5, 1], [5, 1], [5, 1], [5, 1]]],
  ] as [string, [number, number][]][])('records a slightly liberal rate when one small stratum dominates: %s (docs/power.md)', (name, strata) => {
    // A finding, not a tolerance: Satterthwaite can be a little liberal here (measured 0.053–0.058
    // over 20,000 runs, docs/power.md), against about 0.10 under families − strata degrees of freedom.
    const rate = nullRate(name, strata);
    expect(rate).toBeGreaterThan(0.045);
    expect(rate).toBeLessThan(0.065);
  });

  it('simulates strata of unequal variance in the model and keeps alpha there', () => {
    // Three tasks per family: two strata of ten families; the second stratum's spread four times the first's.
    const m = { ...model({ familyVariance: 0.5, taskVariance: 1 }), stratumScale: [1, 4] };
    const result = run(m, { families: 20, tasksPerFamily: 3, repeats: 3 }, 4000);
    expect(Math.abs(result.rate - 0.05)).toBeLessThan(3 * Math.sqrt(0.05 * 0.95 / 4000));
    expect(() => run({ ...m, stratumScale: [1, 2, 3] }, { families: 20, tasksPerFamily: 3, repeats: 3 }, 10)).toThrow(/has 2 strata/);
  });

  it('gains power with effect size, families, tasks and repeats', () => {
    const base = model({ familyVariance: 0.3, taskVariance: 0.6 });
    const sims = 300;
    const series = (xs: { rate: number; se: number }[]) => {
      for (let i = 1; i < xs.length; i++) expect(xs[i]!.rate).toBeGreaterThanOrEqual(xs[i - 1]!.rate - 2 * Math.hypot(xs[i]!.se, xs[i - 1]!.se) - 0.01);
      expect(apart(xs[0]!, xs[xs.length - 1]!)).toBe(true);
    };
    const cell = { families: 20, tasksPerFamily: 6, repeats: 3 };
    series([3, 6, 10, 15].map(points => run(withEffect(base, 0.5, points), cell, sims)));
    const m = withEffect(base, 0.5, 8);
    series([10, 20, 40].map(families => run(m, { ...cell, families }, sims)));
    series([3, 6, 12].map(tasksPerFamily => run(m, { ...cell, tasksPerFamily }, sims)));
    series([3, 6, 12].map(repeats => run(m, { ...cell, repeats }, sims)));
  });

  it('loses power as variance moves into families, and then favours families over tasks at equal trials', () => {
    // Paired, the family's share of difficulty mostly cancels; what hurts is a gain that clusters by family.
    const at = (share: number, paired: boolean) => {
      const m = model({ familyVariance: share, taskVariance: 1 - share, heterogeneityVariance: paired ? 1.5 : 0, heterogeneityFamilyShare: share, paired });
      return withEffect(m, 0.5, 10);
    };
    const cell = { families: 24, tasksPerFamily: 6, repeats: 3 };
    // Same 432 trials per side: twice the families with half the tasks each.
    const wideCell = { families: 48, tasksPerFamily: 3, repeats: 3 };
    for (const paired of [true, false]) {
      const low = run(at(0, paired), cell, 500);
      const high = run(at(0.9, paired), cell, 500);
      expect(high.rate).toBeLessThan(low.rate);
      expect(apart(low, high)).toBe(true);
      const wide = run(at(0.9, paired), wideCell, 500);
      expect(wide.rate).toBeGreaterThan(high.rate);
      expect(apart(wide, high, 2.5)).toBe(true);
    }
  });

  it('gives the same figures for the same seed, and close ones for another', async () => {
    const one = await power(...SMALL, '--seed', '3');
    expect(await power(...SMALL, '--seed', '3')).toEqual(one);
    const cell = { families: 20, tasksPerFamily: 6, repeats: 3 };
    const m = withEffect(model({ familyVariance: 0.3, taskVariance: 0.6 }), 0.5, 10);
    const others = [1, 2, 3].map(seed => run(m, cell, 400, seed));
    expect(new Set(others.map(r => r.detected)).size).toBeGreaterThan(1);
    // Each against a large reference run rather than against each other: two small runs differ by three
    // combined standard errors more often than one small run differs that much from a precise one.
    const reference = run(m, cell, 4000, 99);
    for (const r of others) expect(apart(reference, r)).toBe(false);
  });
});

/** Pass counts of `n` independent tasks under a logit-normal with the given marginal rate and variance. */
function passes(n: number, baseline: number, variance: number, repeats: number, seed: number) {
  const random = rng(seed);
  const mu = medianLogit(baseline, variance);
  return Array.from({ length: n }, () => {
    const z = Math.sqrt(-2 * Math.log(1 - random())) * Math.cos(2 * Math.PI * random());
    const p = expit(mu + Math.sqrt(variance) * z);
    let k = 0;
    for (let r = 0; r < repeats; r++) if (random() < p) k++;
    return k;
  });
}

describe('estimates from runs', () => {
  it('recovers a known baseline and between-task variance', () => {
    // 3000 tasks of 5 repeats: the baseline to ±0.015 and the logit variance to ±25% (about three standard errors each).
    for (const seed of [1, 2, 3]) {
      const e = estimateFromPasses(passes(3000, 0.4, 1.5, 5, seed), 5, 9);
      expect(Math.abs(e.baseline - 0.4)).toBeLessThan(0.015);
      expect(Math.abs(e.betweenTaskVarianceLogit - 1.5) / 1.5).toBeLessThan(0.25);
      expect(e.betweenTaskVarianceLogitInterval.lo).toBeLessThan(1.5);
      expect(e.betweenTaskVarianceLogitInterval.hi).toBeGreaterThan(1.5);
      expect(e.strength).toBe('moderate');
    }
  });

  it('refuses below the minimum and labels a small sample weak', () => {
    expect(() => estimateFromPasses(passes(MIN_TASKS - 1, 0.5, 1, 3, 1), 3, 1)).toThrow(/too unreliable/);
    const weak = estimateFromPasses(passes(WEAK_BELOW - 1, 0.5, 1, 3, 1), 3, 1);
    expect(weak.strength).toBe('weak');
    expect(weak.notes[0]).toMatch(/^Weak/);
    expect(() => estimateFromPasses(Array(20).fill(3), 3, 1)).toThrow(/Every trial passed/);
  });

  it('counts passes as the standard does, autonomy help included', () => {
    const suite: Suite = { version: STANDARD, name: 's', repeats: 3, tasks: TRACKS.map(track => ({ id: track, track, stages: ['x'], timeoutSeconds: 10 })) };
    const r: Run = {
      version: STANDARD, revision: REVISION, status: 'complete', suiteHash: 'e'.repeat(64), environmentId: 'env', modelId: 'm', participant: 'p',
      payload: { argv: ['/bin/p'], files: {}, imageId: null },
      trials: suite.tasks.flatMap(t => [1, 2, 3].map((repeat): Trial => ({ task: t.id, repeat, outcome: 'passed', help: t.track === 'autonomy' && repeat === 1 ? 1 : 0, clarifications: 0, elapsedMs: 1 }))),
    };
    expect(taskPasses(suite, r)).toEqual([2, 3, 3, 3, 3, 3]);
  });

  it('reads result files and refuses what is not one', async () => {
    const { dir, cleanup } = await tempDir('power');
    try {
      const example = path.resolve('standard/example');
      const { suite, suiteHash } = await loadSuite(example);
      const runRecord: Run = {
        version: STANDARD, revision: REVISION, status: 'complete', suiteHash, environmentId: 'env', modelId: 'm', participant: 'p',
        payload: { argv: ['/bin/p'], files: {}, imageId: null },
        trials: suite.tasks.flatMap(t => [1, 2, 3].map((repeat): Trial => ({ task: t.id, repeat, outcome: repeat === 1 ? 'failed' : 'passed', help: 0, clarifications: 0, elapsedMs: 1 }))),
      };
      const results = path.join(dir, 'results');
      await mkdir(results);
      await writeFile(path.join(results, 'a.json'), JSON.stringify({ runs: [runRecord] }));
      const empty = path.join(dir, 'empty');
      await mkdir(empty);
      await writeFile(path.join(empty, 'notes.json'), '{"hello": 1}');
      const args = ['--suite', example, '--family-share', '0.5', '--effect', '10'];
      // The example suite has six tasks: too few to estimate from.
      await expect(power('--from', results, ...args)).rejects.toThrow(/6 tasks.*too unreliable/);
      await expect(power('--from', empty, ...args)).rejects.toThrow(/holds no standard result file/);
      await expect(power('--from', path.join(empty, 'notes.json'), ...args)).rejects.toThrow(/is not a standard result file/);
      await expect(power('--from', path.join(dir, 'missing'), ...args)).rejects.toThrow(/does not exist/);
      await expect(power('--from', results, '--suite', example, '--effect', '10')).rejects.toThrow(/cannot estimate the family variance/);
      await expect(power('--from', results, ...args, '--baseline', '0.5')).rejects.toThrow(/cannot be combined with --from/);
      const other = { ...runRecord, suiteHash: 'f'.repeat(64) };
      await writeFile(path.join(results, 'a.json'), JSON.stringify({ runs: [other] }));
      await expect(power('--from', results, ...args)).rejects.toThrow(/suite fingerprint/);
    } finally {
      await cleanup();
    }
  });
  it('plans from a result file over a suite of enough tasks, and says the estimate is weak', async () => {
    const { dir, cleanup } = await tempDir('power-from');
    try {
      const suiteDir = path.join(dir, 'suite');
      const tasks = TRACKS.flatMap(track => [0, 1, 2, 3].map(i => ({
        id: `${track}-${i}`, track, timeoutSeconds: 10, family: `fam-${i}`,
        stages: ['long-horizon', 'recovery', 'coordination'].includes(track) ? ['one', 'two'] : ['one'],
        ...(track === 'recovery' ? { rollback: true } : {}),
      })));
      for (const task of tasks) {
        await mkdir(path.join(suiteDir, task.id, 'base'), { recursive: true });
        await writeFile(path.join(suiteDir, task.id, 'base', 'index.cjs'), 'module.exports = 1;\n');
        await writeFile(path.join(suiteDir, task.id, 'grade.cjs'), 'process.exit(1);\n');
      }
      await writeFile(path.join(suiteDir, 'suite.json'), JSON.stringify({ version: STANDARD, name: 'synthetic', repeats: 3, tasks }));
      const { suite, suiteHash } = await loadSuite(suiteDir);
      const counts = passes(suite.tasks.length, 0.5, 1, 3, 4);
      const record: Run = {
        version: STANDARD, revision: REVISION, status: 'complete', suiteHash, environmentId: 'env', modelId: 'm', participant: 'reference',
        payload: { argv: ['/bin/p'], files: {}, imageId: null },
        trials: suite.tasks.flatMap((t, i) => [1, 2, 3].map((repeat): Trial => ({ task: t.id, repeat, outcome: repeat <= counts[i]! ? 'passed' : 'failed', help: 0, clarifications: 0, elapsedMs: 1 }))),
      };
      const file = path.join(dir, 'result.json');
      await writeFile(file, JSON.stringify({ runs: [record] }));
      const result = await power('--from', file, '--suite', suiteDir, '--family-share', '0.5', '--effect', '10',
        '--families', '10', '--tasks-per-family', '6', '--repeats', '3', '--simulations', '40', '--null-simulations', '200');
      const [estimate] = result.assumptions.source.from;
      expect(estimate).toMatchObject({ participant: 'reference', tasks: 24, repeats: 3, strength: 'weak' });
      expect(result.assumptions.model.baseline).toBe(estimate.baseline);
      expect(result.assumptions.model.familyVariance + result.assumptions.model.taskVariance).toBeCloseTo(estimate.betweenTaskVarianceLogit, 3);
      expect(result.grid).toHaveLength(1);
    } finally {
      await cleanup();
    }
  });
});

describe('the command', () => {
  it('bounds false-positive rates as Clopper–Pearson does', () => {
    for (const [x, n] of [[0, 100], [5, 100], [500, 10000], [100, 100]] as const) {
      const ours = clopperPearson(x, n, 0.05);
      const theirs = referenceBounds(x, n, 0.05);
      expect(ours.lo).toBeCloseTo(theirs.lo, 8);
      expect(ours.hi).toBeCloseTo(theirs.hi, 8);
    }
  });


  it('is reachable from mihenk standard and marks its output experimental', async () => {
    let out = '';
    await main(['standard', 'power', ...SMALL, '--json', '--cost-per-trial', '0.5', '--minutes-per-trial', '3'], s => out += s);
    const result = JSON.parse(out);
    expect(result).toMatchObject({ status: 'experimental', publishable: false });
    expect(result.assumptions).toMatchObject({ seed: 1, simulations: 60, nullSimulations: 200, alpha: 0.05, design: 'paired', intervalMethod: 'family-t' });
    expect(result.assumptions.decisionRule).toMatchObject({ name: 'paired-family-t', inStandard: true });
    expect(result.grid).toHaveLength(2);
    for (const row of result.grid) {
      expect(row.falsePositiveRate).not.toBeNull();
      expect(row.trials).toBe(2 * row.tasks * row.repeats);
      expect(row.cost).toBe(row.trials * 0.5);
      expect(row.hours).toBeCloseTo(row.trials * 3 / 60, 1);
    }
  });

  it('solves for the cheapest design and shows how it moves', async () => {
    const result = await power('--baseline', '0.5', '--family-var', '0.5', '--task-var', '1', '--effect', '15', '--families', '10,20,40', '--tasks-per-family', '6',
      '--repeats', '3', '--solve', '--simulations', '100', '--sensitivity-family-share', '0,1', '--sensitivity-heterogeneity', '0,1');
    expect(result.grid).toBeUndefined();
    expect(result.solve.design).not.toBeNull();
    expect(result.solve.design.power).toBeGreaterThanOrEqual(0.8);
    expect(result.solve.design.eligible).toBe(true);
    expect(result.solve.design.falsePositiveUpper).toBeLessThanOrEqual(0.06);
    expect(result.sensitivity.familyShare.map((r: { familyShare: number }) => r.familyShare)).toEqual([0, 1]);
    expect(result.sensitivity.heterogeneity).toHaveLength(2);
    const unpaired = await power(...SMALL, '--unpaired');
    expect(unpaired.assumptions.decisionRule).toMatchObject({ name: 'unpaired-family-t', inStandard: false });
  });

  it('refuses parameters outside the model', async () => {
    const base = SMALL.filter((_, i) => i < 8);
    const grid = ['--families', '10', '--tasks-per-family', '6', '--repeats', '3', '--simulations', '20', '--null-simulations', '100'];
    const with_ = (flag: string, value: string) => {
      const args = [...base];
      const i = args.indexOf(flag);
      if (i >= 0) args[i + 1] = value; else args.push(flag, value);
      return power(...args, ...grid);
    };
    for (const p of ['0', '1', '1.5', '-0.2', 'nan']) await expect(with_('--baseline', p)).rejects.toThrow(/--baseline/);
    await expect(power(...base, ...grid, '--families', '0')).rejects.toThrow(/at least one family/);
    await expect(power('--baseline', '0.5', '--family-var=-1', '--task-var', '1', '--effect', '10', ...grid)).rejects.toThrow(/--family-var -1/);
    await expect(power('--baseline', '0.5', '--family-icc', '0.6', '--task-icc', '0.5', '--effect', '10', ...grid)).rejects.toThrow(/sum to less than 1/);
    await expect(with_('--baseline', '0.95')).rejects.toThrow(/outside \(0, 100\)/);
    await expect(with_('--effect', '0')).rejects.toThrow(/non-zero/);
    await expect(with_('--effect', '150')).rejects.toThrow(/--effect/);
    await expect(power(...base, '--families', '1', '--tasks-per-family', '1', '--repeats', '3')).rejects.toThrow(/at least six/);
    await expect(power(...base, '--families', '10', '--tasks-per-family', '6', '--repeats', '2')).rejects.toThrow(/--repeats/);
    await expect(power(...base, '--families', '1000,2000', '--tasks-per-family', '100,200', '--repeats', '50,100', '--simulations', '100000'))
      .rejects.toThrow(/would take about \d+ minutes/);
    await expect(power(...base, '--families', '6,7,8,9,10,11,12', '--tasks-per-family', '6,7,8,9,10,11,12', '--repeats', '3,4,5,6,7')).rejects.toThrow(/at most 200/);
    await expect(power(...base, '--families', '999999')).rejects.toThrow(/--families/);
    await expect(power(...base, ...grid, '--simulations', '1e9')).rejects.toThrow(/--simulations/);
    await expect(power(...base, ...grid, '--solve', '--no-sensitivity')).rejects.toThrow(/increase --null-simulations/);
    await expect(power(...base, ...grid, '--stratum-scale', '1,2')).rejects.toThrow(/one value per stratum/);
    await expect(power(...base, ...grid, '--stratum-scale', '0,1')).rejects.toThrow(/--stratum-scale/);
    await expect(power(...base, ...grid, 'stray')).rejects.toThrow(/Unexpected argument/);
    await expect(power(...base.filter(x => x !== '--effect' && x !== '10'), ...grid)).rejects.toThrow(/exactly one of --effect/);
  });
});
