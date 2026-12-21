import { parseArgs } from 'node:util';
import { INTERVAL_METHOD, MIN_FAMILIES_PER_STRATUM } from '../scoring.js';
import { incompleteBeta } from '../student.js';
import { loadSuite } from '../suite.js';
import { REVISION, STANDARD } from '../types.js';
import { estimateFrom, type Estimate } from './estimate.js';
import { effectLogit, iccs, marginal, medianLogit, round, variancesFromIccs } from './model.js';
import {
  expectedDifference, layout, prepare, ruleDescription, simulateCell, type Cell, type CellResult, type Model, type Prepared,
} from './simulate.js';

export const powerHelp = `mihenk standard power (experimental): how many families, tasks and repeats a comparison needs
  standard power --baseline P (--family-var V | --family-icc X) (--task-var V | --task-icc X)
                 (--effect POINTS | --effect-logit D) [options]
  standard power --from RESULT... --suite DIR (--family-share S | --family-var V)
                 (--effect POINTS | --effect-logit D) [options]
Model: logit of a task = median + family effect + task effect; trials pass or fail
  around it. --baseline is the reference's mean success rate per trial;
  --effect is the participant's mean change in it, in points (or a logit shift).
  Variances are on the logit scale; an ICC is a share of the latent total
  (family + task + π²/3). --from estimates the baseline and the between-task
  variance from result files of \`standard run\` or \`pair\` (the first run is
  used); the family share of that variance cannot be estimated and is required.
Options:
  --heterogeneity-var V   variance of the effect across tasks (default 0)
  --heterogeneity-family-share S   its share that a family's tasks share
                          (default: the family share of the difficulty variance)
  --unpaired              the two sides run different tasks (default: paired)
  --stratum-scale LIST    a factor per stratum on its families' standard
                          deviations (families of fewer than six tasks fall
                          into strata by the tracks they cover)
  --families LIST  --tasks-per-family LIST  --repeats LIST   the grid
                          (defaults 10,20,40,80 / 1,3,6,12 / 3,5)
  --solve                 the cheapest design on the grid reaching --power
                          (default 0.8), with a sensitivity view
  --sensitivity-family-share LIST  --sensitivity-heterogeneity LIST  --no-sensitivity
  --alpha A (default 0.05)  --simulations N (default 1000)
  --null-simulations N    simulations between identical participants per
                          design (default 10000)
  --fpr-margin M          --solve takes only designs whose false-positive
                          rate is, at 95% confidence, at most alpha + M
                          (default 0.01)
  --seed N (default 1)  --cost-per-trial X  --minutes-per-trial X  --json
Nothing here is a result: every figure assumes the model.\n`;

const DEFAULTS = { families: [10, 20, 40, 80], tasksPerFamily: [1, 3, 6, 12], repeats: [3, 5] };
const LIMITS = { families: 2000, tasksPerFamily: 200, repeatsMin: 3, repeatsMax: 100, list: 20, cells: 200, variance: 25 };
/** Inner-loop steps a command may plan: about a minute or two on a laptop. */
export const WORK_LIMIT = 2e10;
const STEPS_PER_SECOND = 1e8;

function number(raw: string | undefined, flag: string, check: (x: number) => boolean, rule: string) {
  if (raw === undefined) return undefined;
  const x = Number(raw);
  if (!raw.trim() || !Number.isFinite(x) || !check(x)) throw new Error(`--${flag} ${raw}: ${rule}`);
  return x;
}

function integers(raw: string | undefined, flag: string, min: number, max: number, fallback: number[]) {
  if (raw === undefined) return fallback;
  const parts = raw.split(',');
  if (parts.length > LIMITS.list) throw new Error(`--${flag}: at most ${LIMITS.list} values`);
  const values = parts.map(p => number(p, flag, x => Number.isSafeInteger(x) && x >= min && x <= max, `each value must be a whole number from ${min} to ${max}`)!);
  return [...new Set(values)].sort((a, b) => a - b);
}

function reals(raw: string | undefined, flag: string, min: number, max: number, fallback: number[]) {
  if (raw === undefined) return fallback;
  const parts = raw.split(',');
  if (parts.length > LIMITS.list) throw new Error(`--${flag}: at most ${LIMITS.list} values`);
  return [...new Set(parts.map(p => number(p, flag, x => x >= min && x <= max, `each value must lie in [${min}, ${max}]`)!))].sort((a, b) => a - b);
}

const options = {
  baseline: { type: 'string' }, 'family-var': { type: 'string' }, 'family-icc': { type: 'string' }, 'family-share': { type: 'string' },
  'task-var': { type: 'string' }, 'task-icc': { type: 'string' }, effect: { type: 'string' }, 'effect-logit': { type: 'string' },
  'stratum-scale': { type: 'string' }, 'heterogeneity-var': { type: 'string' }, 'heterogeneity-family-share': { type: 'string' }, unpaired: { type: 'boolean' },
  families: { type: 'string' }, 'tasks-per-family': { type: 'string' }, repeats: { type: 'string' },
  solve: { type: 'boolean' }, power: { type: 'string' }, alpha: { type: 'string' },
  simulations: { type: 'string' }, 'null-simulations': { type: 'string' }, 'fpr-margin': { type: 'string' }, seed: { type: 'string' },
  'cost-per-trial': { type: 'string' }, 'minutes-per-trial': { type: 'string' },
  'sensitivity-family-share': { type: 'string' }, 'sensitivity-heterogeneity': { type: 'string' }, 'no-sensitivity': { type: 'boolean' },
  from: { type: 'string', multiple: true }, suite: { type: 'string' }, json: { type: 'boolean' }, help: { type: 'boolean' },
} as const;

type Parameters = { baseline: number; familyVariance: number; taskVariance: number; heterogeneityVariance: number; heterogeneityFamilyShare: number; stratumScale?: number[]; effect: { points: number } | { logit: number }; paired: boolean };

/** The simulation model for a set of parameters: the median logit and the effect's logit shift. */
export function buildModel(p: Parameters): Model & { effectPoints: number } {
  const v = p.familyVariance + p.taskVariance;
  const mu0 = medianLogit(p.baseline, v);
  const participantVariance = v + p.heterogeneityVariance;
  const effect = 'points' in p.effect ? effectLogit(p.baseline, p.effect.points / 100, mu0, participantVariance) : p.effect.logit;
  const effectPoints = 100 * (marginal(mu0 + effect, participantVariance) - p.baseline);
  if (Math.abs(effectPoints) < 0.05) throw new Error('The effect moves the success rate by less than 0.05 points: there is nothing to detect');
  return { mu0, familyVariance: p.familyVariance, taskVariance: p.taskVariance, heterogeneityVariance: p.heterogeneityVariance, heterogeneityFamilyShare: p.heterogeneityFamilyShare, ...(p.stratumScale ? { stratumScale: p.stratumScale } : {}), effect, paired: p.paired, effectPoints };
}

export async function powerMain(args: string[], write: (s: string) => unknown): Promise<number> {
  const { values: v, positionals } = parseArgs({ args, options, allowPositionals: true, strict: true });
  if (v.help) { write(powerHelp); return 0; }
  const from = [...(v.from ?? []), ...(v.from ? positionals : [])];
  if (!v.from && positionals.length) throw new Error(`Unexpected argument ${positionals[0]}\n\n${powerHelp}`);

  const seed = number(v.seed, 'seed', x => Number.isSafeInteger(x) && x >= 0 && x < 2 ** 32, 'a whole number from 0 to 4294967295') ?? 1;
  const simulations = number(v.simulations, 'simulations', x => Number.isSafeInteger(x) && x >= 20 && x <= 100000, 'a whole number from 20 to 100000') ?? 1000;
  const nullSimulations = number(v['null-simulations'], 'null-simulations', x => Number.isSafeInteger(x) && x >= 20 && x <= 200000, 'a whole number from 20 to 200000') ?? 10000;
  const fprMargin = number(v['fpr-margin'], 'fpr-margin', x => x > 0 && x < 0.5, 'a margin in (0, 0.5)') ?? 0.01;
  const alpha = number(v.alpha, 'alpha', x => x > 0 && x <= 0.5, 'a probability in (0, 0.5]') ?? 0.05;
  const target = number(v.power, 'power', x => x > 0 && x < 1, 'a probability in (0, 1)') ?? 0.8;
  const costPerTrial = number(v['cost-per-trial'], 'cost-per-trial', x => x >= 0, 'zero or more');
  const minutesPerTrial = number(v['minutes-per-trial'], 'minutes-per-trial', x => x >= 0, 'zero or more');
  const variance = (flag: 'family-var' | 'task-var' | 'heterogeneity-var') =>
    number(v[flag], flag, x => x >= 0 && x <= LIMITS.variance, `a variance on the logit scale, from 0 to ${LIMITS.variance}`);
  const icc = (flag: 'family-icc' | 'task-icc') => number(v[flag], flag, x => x >= 0 && x < 1, 'an ICC in [0, 1)');
  const heterogeneityVariance = variance('heterogeneity-var') ?? 0;
  const paired = !v.unpaired;

  const families = integers(v.families, 'families', 0, LIMITS.families, DEFAULTS.families);
  if (families.includes(0)) throw new Error('--families: a design needs at least one family');
  const tasksPerFamily = integers(v['tasks-per-family'], 'tasks-per-family', 1, LIMITS.tasksPerFamily, DEFAULTS.tasksPerFamily);
  const repeats = integers(v.repeats, 'repeats', LIMITS.repeatsMin, LIMITS.repeatsMax, DEFAULTS.repeats);
  const cells: Cell[] = families.flatMap(F => tasksPerFamily.flatMap(T => repeats.map(R => ({ families: F, tasksPerFamily: T, repeats: R }))));
  if (cells.length > LIMITS.cells) throw new Error(`The grid has ${cells.length} designs; at most ${LIMITS.cells}`);
  if (families[0]! * tasksPerFamily[0]! < 6) {
    throw new Error(`The smallest design has ${families[0]! * tasksPerFamily[0]!} tasks: a suite needs at least six, one per track. Raise --families or --tasks-per-family`);
  }

  if ((v.effect === undefined) === (v['effect-logit'] === undefined)) throw new Error('Give exactly one of --effect (points) and --effect-logit');
  const effect = v.effect !== undefined
    ? { points: number(v.effect, 'effect', x => x !== 0 && x > -100 && x < 100, 'a non-zero difference in points, between -100 and 100')! }
    : { logit: number(v['effect-logit'], 'effect-logit', x => x !== 0 && Math.abs(x) <= 10, 'a non-zero logit shift no larger than 10 in size')! };

  let baseline: number, familyVariance: number, taskVariance: number;
  let estimates: Estimate[] | null = null;
  if (from.length) {
    for (const flag of ['baseline', 'task-var', 'task-icc', 'family-icc'] as const) {
      if (v[flag] !== undefined) throw new Error(`--${flag} cannot be combined with --from, which estimates it`);
    }
    if (!v.suite) throw new Error('--from needs --suite DIR: the suite the runs were made on');
    if ((v['family-share'] === undefined) === (v['family-var'] === undefined)) {
      throw new Error('--from cannot estimate the family variance: give exactly one of --family-share (its share of the estimated between-task variance) and --family-var');
    }
    estimates = await estimateFrom(await loadSuite(v.suite), from, seed);
    const first = estimates[0]!;
    baseline = first.baseline;
    const total = first.betweenTaskVarianceLogit;
    if (v['family-share'] !== undefined) {
      const share = number(v['family-share'], 'family-share', x => x >= 0 && x <= 1, 'a share in [0, 1]')!;
      familyVariance = share * total;
      taskVariance = total - familyVariance;
    } else {
      familyVariance = variance('family-var')!;
      if (familyVariance > total) throw new Error(`--family-var ${familyVariance} exceeds the estimated between-task variance ${total}`);
      taskVariance = total - familyVariance;
    }
  } else {
    if (v['family-share'] !== undefined) throw new Error('--family-share applies to --from only; give --family-var or --family-icc');
    if (v.suite !== undefined) throw new Error('--suite applies to --from only');
    baseline = number(v.baseline, 'baseline', x => x > 0 && x < 1, 'a success probability strictly between 0 and 1') ??
      (() => { throw new Error('Give --baseline (or --from)'); })();
    if ((v['family-var'] === undefined) === (v['family-icc'] === undefined)) throw new Error('Give exactly one of --family-var and --family-icc');
    if ((v['task-var'] === undefined) === (v['task-icc'] === undefined)) throw new Error('Give exactly one of --task-var and --task-icc');
    const solved = variancesFromIccs({ icc: icc('family-icc'), variance: variance('family-var') }, { icc: icc('task-icc'), variance: variance('task-var') });
    familyVariance = solved.family;
    taskVariance = solved.task;
    if (familyVariance > LIMITS.variance || taskVariance > LIMITS.variance) throw new Error('The ICCs imply a variance above ' + LIMITS.variance + ' on the logit scale');
  }

  const heterogeneityFamilyShare = number(v['heterogeneity-family-share'], 'heterogeneity-family-share', x => x >= 0 && x <= 1, 'a share in [0, 1]') ??
    (familyVariance + taskVariance > 0 ? familyVariance / (familyVariance + taskVariance) : 0);
  const stratumScale = v['stratum-scale'] === undefined ? undefined
    : v['stratum-scale'].split(',').map(x => number(x, 'stratum-scale', y => y > 0 && y <= 10, 'each factor must lie in (0, 10]')!);
  if (stratumScale) {
    if (stratumScale.length > 6) throw new Error('--stratum-scale: at most six strata');
    const wrong = cells.filter(c => layout(c.families, c.tasksPerFamily).strata.length !== stratumScale.length);
    if (wrong.length) throw new Error(`--stratum-scale has ${stratumScale.length} values, but ${wrong.map(c => `${c.families}×${c.tasksPerFamily} has ${layout(c.families, c.tasksPerFamily).strata.length}`).slice(0, 3).join(', ')} strata: every design on the grid needs one value per stratum`);
  }
  const parameters: Parameters = { baseline, familyVariance, taskVariance, heterogeneityVariance, heterogeneityFamilyShare, ...(stratumScale ? { stratumScale } : {}), effect, paired };
  const model = buildModel(parameters);

  const sensitivity = v.solve && !v['no-sensitivity'];
  const shares = reals(v['sensitivity-family-share'], 'sensitivity-family-share', 0, 1, [0, 0.25, 0.5, 0.75, 1]);
  const heterogeneities = reals(v['sensitivity-heterogeneity'], 'sensitivity-heterogeneity', 0, LIMITS.variance, [0, 0.1, 0.25, 0.5]);
  const runs = 1 + (sensitivity ? shares.length + heterogeneities.length : 0);
  // Each simulation draws every trial of both sides, then one pass over the families.
  const perSimulation = (c: Cell) => 2 * c.families * c.tasksPerFamily * (c.repeats + 5) + 20 * c.families;
  const work = cells.reduce((sum, c) => sum + perSimulation(c) * (runs * simulations + (sensitivity ? 1 + shares.length : 1) * nullSimulations), 0);
  if (work > WORK_LIMIT) {
    throw new Error(`This analysis would take about ${Math.ceil(work / STEPS_PER_SECOND / 60)} minutes (${(work / 1e9).toFixed(0)} billion steps; the limit is ${WORK_LIMIT / 1e9} billion). Lower --simulations, --null-simulations or the grid${sensitivity ? ', or add --no-sensitivity' : ''}`);
  }
  // A design is eligible when the one-sided 95% upper bound of its false-positive rate is at most alpha + margin.
  // With too few null simulations a calibrated design (rate exactly alpha) would fail that by chance too
  // often: require that it passes at its 99th-percentile count, so it is excluded by chance at most 1% of the time.
  const bound = clopperPearson;
  const calibratedHigh = Math.ceil(alpha * nullSimulations + 2.326 * Math.sqrt(nullSimulations * alpha * (1 - alpha)));
  if (v.solve && bound(Math.min(calibratedHigh, nullSimulations), nullSimulations, 0.05).hi > alpha + fprMargin) {
    throw new Error(`With ${nullSimulations} null simulations a design whose false-positive rate is exactly alpha would be excluded by chance more than 1% of the time: increase --null-simulations or --fpr-margin`);
  }

  const rule = { alpha };
  const sim = { ...rule, simulations, seed };
  const preparedCache = new Map<string, Prepared>();
  const prepared = (c: Cell) => {
    const key = c.families + 'x' + c.tasksPerFamily;
    if (!preparedCache.has(key)) preparedCache.set(key, prepare(c));
    return preparedCache.get(key)!;
  };
  // The over-detection flag is descriptive: a Bonferroni bound over the designs shown, so a calibrated grid is flagged by chance in under 5% of analyses.
  const flagTail = 0.05 / cells.length;
  const row = (m: Model, c: Cell, power: CellResult, fpr: CellResult | null) => {
    const tasks = c.families * c.tasksPerFamily;
    const trials = 2 * tasks * c.repeats;
    return {
      families: c.families, tasksPerFamily: c.tasksPerFamily, repeats: c.repeats, tasks, trials,
      expectedScoreDifference: round(expectedDifference(m, c.repeats), 2),
      power: round(power.rate, 3), powerSe: round(power.se, 3),
      wrongSign: round(power.wrongSign / power.simulations, 3),
      withheld: round(power.withheld / power.simulations, 3),
      falsePositiveRate: fpr ? round(fpr.rate, 4) : null, falsePositiveSe: fpr ? round(fpr.se, 4) : null,
      falsePositiveUpper: fpr ? round(bound(fpr.detected, fpr.simulations, 0.05).hi, 4) : null,
      overDetects: fpr ? bound(fpr.detected, fpr.simulations, flagTail).lo > alpha : null,
      eligible: fpr ? bound(fpr.detected, fpr.simulations, 0.05).hi <= alpha + fprMargin : null,
      cost: costPerTrial !== undefined ? round(trials * costPerTrial, 2) : null,
      hours: minutesPerTrial !== undefined ? round(trials * minutesPerTrial / 60, 1) : null,
    };
  };
  const nullOf = (m: Model): Model => ({ ...m, effect: 0, heterogeneityVariance: 0, heterogeneityFamilyShare: 0 });
  const nullCache = new Map<string, CellResult>();
  const nullRun = (m: Model, c: Cell) => {
    const n = nullOf(m);
    const key = JSON.stringify([n, c]);
    if (!nullCache.has(key)) nullCache.set(key, simulateCell(n, c, { ...sim, simulations: nullSimulations }, prepared(c)));
    return nullCache.get(key)!;
  };
  const evaluate = (m: Model, c: Cell) => row(m, c, simulateCell(m, c, sim, prepared(c)), nullRun(m, c));

  const order = [...cells].sort((a, b) => 2 * a.families * a.tasksPerFamily * a.repeats - 2 * b.families * b.tasksPerFamily * b.repeats ||
    b.families - a.families || a.repeats - b.repeats);
  const solve = (m: Model) => {
    const rejected: ReturnType<typeof row>[] = [];
    let best: ReturnType<typeof row> | null = null;
    let examined = 0;
    for (const c of order) {
      examined++;
      const power = simulateCell(m, c, sim, prepared(c));
      if (power.rate < target) { if (!best || power.rate > best.power) best = row(m, c, power, null); continue; }
      const r = row(m, c, power, nullRun(m, c));
      if (!r.eligible) { rejected.push(r); continue; }
      return { design: r, examined, rejectedForFalsePositives: rejected, bestBelowTarget: null };
    }
    return { design: null, examined, rejectedForFalsePositives: rejected, bestBelowTarget: best };
  };

  const ic = iccs(familyVariance, taskVariance);
  const result: Record<string, unknown> = {
    tool: 'standard power', standard: STANDARD, revision: REVISION, status: 'experimental', publishable: false,
    assumptions: {
      seed, simulations, nullSimulations, alpha, targetPower: target, fprMargin, intervalMethod: INTERVAL_METHOD,
      eligibility: `--solve takes a design only if the one-sided 95% Clopper–Pearson upper bound of its false-positive rate is at most alpha + ${fprMargin}`,
      overDetectionFlag: `"!" (overDetects) marks a design whose false-positive rate is above alpha at one-sided ${round(100 * (1 - flagTail), 3)}% confidence (Bonferroni over the ${cells.length} designs); descriptive only`,
      design: paired ? 'paired' : 'unpaired',
      decisionRule: ruleDescription(paired, rule),
      falsePositives: 'every power figure is paired with the rate at which the same rule calls a difference between two identical participants (zero effect, no heterogeneity)',
      model: {
        structure: 'logit(p) = median + family effect + task effect, plus for the participant the mean effect and a deviation per family and per task; each trial passes with p; a task is scored as the standard scores it (pass rate, or all repeats for reliability) and the six tracks weigh equally',
        layout: 'task i of the suite is on track i mod 6; a family of six or more tasks covers every track',
        baseline: round(baseline, 4), medianLogit: round(model.mu0, 4),
        familyVariance: round(familyVariance, 4), taskVariance: round(taskVariance, 4),
        familyIcc: round(ic.family, 4), taskIcc: round(ic.task, 4),
        heterogeneityVariance, heterogeneityFamilyShare: round(heterogeneityFamilyShare, 4), effectPoints: round(model.effectPoints, 2), effectLogit: round(model.effect, 4),
        minFamiliesPerStratum: MIN_FAMILIES_PER_STRATUM,
        stratumScale: stratumScale ?? null,
      },
      source: estimates ? { from: estimates } : 'parameters',
      costPerTrial: costPerTrial ?? null, minutesPerTrial: minutesPerTrial ?? null,
      trials: 'both participants, every task and repeat',
    },
  };
  const started = Date.now();
  if (v.solve) {
    result.solve = { targetPower: target, ...solve(model) };
    if (sensitivity) {
      const total = familyVariance + taskVariance;
      const familyRows = total === 0 && heterogeneityVariance === 0 ? null : shares.map(share => {
        const m = buildModel({ ...parameters, familyVariance: share * total, taskVariance: (1 - share) * total, heterogeneityFamilyShare: share });
        const s = solve(m);
        return { familyShare: share, familyIcc: round(iccs(share * total, (1 - share) * total).family, 4), design: s.design, bestBelowTarget: s.bestBelowTarget };
      });
      const heterogeneityRows = heterogeneities.map(h => {
        const m = buildModel({ ...parameters, heterogeneityVariance: h });
        const s = solve(m);
        return { heterogeneityVariance: h, effectLogit: round(m.effect, 4), design: s.design, bestBelowTarget: s.bestBelowTarget };
      });
      result.sensitivity = {
        familyShare: familyRows ?? 'not shown: the difficulty and the effect do not vary across tasks, so there is nothing to move between families and tasks',
        familyShareNote: 'the share of both between-task variances, of difficulty and of the effect, that lies between families, the totals held fixed',
        heterogeneity: heterogeneityRows,
        heterogeneityNote: 'the effect logit is re-solved for each value, so the mean effect in points stays the same',
      };
    }
  } else {
    result.grid = cells.map(c => evaluate(model, c));
  }
  result.seconds = round((Date.now() - started) / 1000, 1);
  result.notes = [
    'Every figure assumes the model: real outcomes may be bimodal per task, tracks may differ in difficulty, and effects may cluster by family.',
    'Power is the share of simulations in which the rule calls the true direction; wrongSign the share calling the opposite one; withheld the share with no interval.',
    `Monte Carlo error: each rate carries its standard error; with ${simulations} simulations a power near 0.8 is known to about ±${round(2 * Math.sqrt(0.16 / simulations), 3)}.`,
    'A false-positive rate above alpha means the rule over-detects at that design; its power there is not to be trusted.',
    ...(estimates ? ['The --from intervals treat tasks as independent: with correlated families they are too narrow. With about 30 tasks the variance estimate runs high on average (it is right-skewed).'] : []),
  ];
  write(v.json ? JSON.stringify(result, null, 2) + '\n' : render(result));
  return 0;
}

/** Clopper–Pearson bounds for x of n, each leaving `tail` outside, from beta quantiles found by bisection. */
export function clopperPearson(x: number, n: number, tail: number) {
  const betaQuantile = (q: number, a: number, b: number) => {
    let lo = 0, hi = 1;
    for (let i = 0; i < 60; i++) {
      const mid = (lo + hi) / 2;
      if (incompleteBeta(mid, a, b) < q) lo = mid;
      else hi = mid;
    }
    return (lo + hi) / 2;
  };
  return { lo: x === 0 ? 0 : betaQuantile(tail, x, n - x + 1), hi: x === n ? 1 : betaQuantile(1 - tail, x + 1, n - x) };
}

type Row = { families: number; tasksPerFamily: number; repeats: number; tasks: number; trials: number; expectedScoreDifference: number; power: number; powerSe: number; wrongSign: number; withheld: number; falsePositiveRate: number | null; falsePositiveSe: number | null; falsePositiveUpper: number | null; overDetects: boolean | null; eligible: boolean | null; cost: number | null; hours: number | null };

function table(rows: Row[]) {
  const head = ['families', 'tasks/fam', 'repeats', 'tasks', 'trials', 'E[diff]', 'power', 'false+', 'withheld', 'cost', 'hours'];
  const lines = rows.map(r => [
    r.families, r.tasksPerFamily, r.repeats, r.tasks, r.trials, r.expectedScoreDifference.toFixed(2),
    `${r.power.toFixed(3)}±${r.powerSe.toFixed(3)}`,
    r.falsePositiveRate === null ? '-' : `${r.falsePositiveRate.toFixed(3)}±${r.falsePositiveSe!.toFixed(3)}${r.overDetects ? '!' : ''}`,
    r.withheld.toFixed(2), r.cost ?? '-', r.hours ?? '-',
  ].map(String));
  const widths = head.map((h, i) => Math.max(h.length, ...lines.map(l => l[i]!.length)));
  return [head, ...lines].map(l => l.map((c, i) => c.padStart(widths[i]!)).join('  ')).join('\n') + '\n';
}

function render(result: Record<string, any>) {
  const a = result.assumptions;
  const m = a.model;
  let out = `Mihenk standard power: experimental, not publishable. Every figure assumes the model below.\n` +
    `Model: baseline ${m.baseline} (median logit ${m.medianLogit}), family variance ${m.familyVariance} (ICC ${m.familyIcc}), task variance ${m.taskVariance} (ICC ${m.taskIcc}), ` +
    `effect ${m.effectPoints} points (logit ${m.effectLogit}), heterogeneity variance ${m.heterogeneityVariance} (family share ${m.heterogeneityFamilyShare}), ${a.design}.\n` +
    `Rule: ${a.decisionRule.name}${a.decisionRule.inStandard ? ' (as the standard reports Harness Lift)' : ' (a proposal; not in the standard)'}; alpha ${a.alpha}; ${a.simulations} simulations, ${a.nullSimulations} between identical participants, seed ${a.seed}.\n`;
  if (a.source !== 'parameters') {
    for (const e of a.source.from as Estimate[]) {
      out += `From ${e.participant} (${e.source}): ${e.tasks} tasks × ${e.repeats} repeats, ${e.strength}; baseline ${e.baseline} [${e.baselineInterval.lo}, ${e.baselineInterval.hi}], ` +
        `between-task logit variance ${e.betweenTaskVarianceLogit} [${e.betweenTaskVarianceLogitInterval.lo}, ${e.betweenTaskVarianceLogitInterval.hi}] ` +
        `(95% intervals over tasks that ignore families: too narrow if families are correlated).\n`;
      for (const note of e.notes) out += `  ${note}\n`;
    }
  }
  out += '\n';
  if (result.grid) out += table(result.grid);
  if (result.solve) {
    const s = result.solve;
    if (s.design) out += `Cheapest design reaching power ${s.targetPower} (${s.examined} examined):\n` + table([s.design]);
    else out += `No design on the grid reaches power ${s.targetPower}${s.bestBelowTarget ? `; the best was ${s.bestBelowTarget.power} at ${s.bestBelowTarget.families}×${s.bestBelowTarget.tasksPerFamily}×${s.bestBelowTarget.repeats}` : ''}.\n`;
    for (const r of s.rejectedForFalsePositives) out += `  passed over ${r.families}×${r.tasksPerFamily}×${r.repeats}: false-positive rate ${r.falsePositiveRate} (upper bound ${r.falsePositiveUpper}) not shown to be within alpha + the margin\n`;
    if (result.sensitivity) {
      const fmt = (d: Row | null, below: Row | null) => d ? `${d.families}×${d.tasksPerFamily}×${d.repeats} (${d.trials} trials, power ${d.power}, false+ ${d.falsePositiveRate})` : `none on the grid${below ? ` (best power ${below.power})` : ''}`;
      out += '\nSensitivity, family share of the between-task variances of difficulty and effect (totals fixed):\n';
      if (typeof result.sensitivity.familyShare === 'string') out += `  ${result.sensitivity.familyShare}\n`;
      else for (const r of result.sensitivity.familyShare) out += `  share ${r.familyShare} (ICC ${r.familyIcc}): ${fmt(r.design, r.bestBelowTarget)}\n`;
      out += 'Sensitivity, effect heterogeneity (mean effect fixed):\n';
      for (const r of result.sensitivity.heterogeneity) out += `  variance ${r.heterogeneityVariance}: ${fmt(r.design, r.bestBelowTarget)}\n`;
    }
  }
  out += `\nfalse+ is the rate of calls between identical participants ("!": significantly above alpha, Bonferroni over the designs shown). ${result.seconds}s.\n`;
  for (const note of result.notes) out += `- ${note}\n`;
  return out;
}
