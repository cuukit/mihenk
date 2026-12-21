import { describe, expect, it } from 'vitest';
import { familyStratifiedSum, familyTInterval, lift, MIN_FAMILIES_PER_STRATUM, operationalDelta, operationalMetrics, score } from '../src/standard/scoring.js';
import { rng } from '../src/figures/stats.js';
import { REVISION, STANDARD, TRACKS, type Run, type StageResources, type Suite, type Trial } from '../src/standard/types.js';

type Family = (track: string, i: number) => string | undefined;

/** n tasks per track, one more in autonomy, two stages, three repeats, all passing. */
function sample(n = 1, family: Family = () => undefined) {
  const suite: Suite = {
    version: STANDARD, name: 'suite', repeats: 3,
    tasks: TRACKS.flatMap((track) => Array.from({ length: n + Number(track === 'autonomy') }, (_, i) => {
      const name = family(track, i);
      return { id: track + '-' + i, track, timeoutSeconds: 10, stages: ['issue', 'follow-up'], ...(name ? { family: name } : {}) };
    })),
  };
  const a: Run = {
    version: STANDARD, revision: REVISION, status: 'complete', suiteHash: 'e'.repeat(64), environmentId: 'host', participant: 'one', modelId: 'any/model:v2',
    payload: { argv: ['/bin/one'], files: { '/bin/one': 'c'.repeat(64) }, imageId: null },
    trials: suite.tasks.flatMap(({ id }) => [1, 2, 3].map((repeat): Trial => ({
      task: id, repeat, outcome: 'passed', help: 0, clarifications: 0, elapsedMs: 100,
    }))),
  };
  const b = structuredClone(a);
  b.participant = 'two';
  return { suite, a, b };
}

/** Family i holds task i of every track; the extra autonomy task joins family 0, so families differ in size. */
const acrossTracks: Family = (track, i) => 'f' + (track === 'autonomy' && i === 5 ? 0 : i);

const trialOf = (run: Run, task: string, repeat = 1) => run.trials.find(t => t.task === task && t.repeat === repeat)!;

function stage(stage: number, invocation = 1, over: Partial<StageResources> = {}): StageResources {
  return { stage, invocation, wallMs: 10, peakMemoryBytes: 1000, meanCpuPercent: 50, samples: 2, oomKilled: false, pidsExhausted: false, ...over };
}

function withResources(run: Run) {
  for (const trial of run.trials) trial.resources = { stages: [stage(1), stage(2)] };
  return run;
}

/** Normalise -0, so an exact sign flip compares equal. */
const z = (x: number) => x + 0;

describe('Mihenk Score', () => {
  it('weights six tracks equally despite different sizes, handles help, timeout and all-repeat reliability', () => {
    const { suite, a } = sample();
    a.trials[0]!.help++;
    a.trials[6]!.outcome = 'failed';
    a.trials[9]!.outcome = 'timeout';
    a.trials[12]!.help++;
    const result = score(suite, a);
    expect(result).toMatchObject({ version: '1.0', revision: REVISION, tasks: 7, trials: 21, repeats: 3, interval: null });
    expect(result.tracks.map((t) => t.track)).toEqual(TRACKS);
    expect(result.tracks[0]!.value).toBeCloseTo(100 * 5 / 6);
    expect(result.tracks[1]!.value).toBe(0);
    expect(result.tracks[2]!.value).toBeCloseTo(100 * 2 / 3);
    expect(result.value).toBeCloseTo(75);
  });

  it('never lowers a score for answered declared questions, and does not require asking', () => {
    const { suite, a } = sample();
    suite.tasks[0]!.interaction = { stage: 1, required: { unit: 'cents', rounding: 'half-up' }, optional: { language: 'js' } };
    trialOf(a, 'autonomy-0', 1).clarifications = 2;
    trialOf(a, 'autonomy-0', 2).clarifications = 1;
    expect(score(suite, a).value).toBe(100);
    expect(operationalMetrics(suite, a)).toMatchObject({ clarifications: 3, help: 0, trialsWithHelp: 0 });
  });

  it('counts observed help against an autonomous pass only', () => {
    const { suite, a } = sample();
    trialOf(a, 'autonomy-0').help = 1;
    trialOf(a, 'verification-0').help = 1;
    const result = score(suite, a);
    expect(result.tracks[0]!.value).toBeCloseTo(100 * (2 / 3 + 1) / 2);
    expect(result.tracks[2]!.value).toBe(100);
    expect(operationalMetrics(suite, a)).toMatchObject({ help: 2, trialsWithHelp: 2 });
  });

  it.each<Record<string, unknown>>([
    { task: 'unknown' }, { repeat: 0 }, { repeat: 4 }, { repeat: 2 }, { repeat: 1.5 },
    { outcome: 'infra' }, { outcome: 'pretend' }, { help: -1 }, { help: 0.2 }, { help: NaN }, { help: Infinity },
    { help: 17 }, { clarifications: -1 }, { clarifications: 0.5 }, { clarifications: 1 }, { clarifications: undefined },
    { elapsedMs: -1 }, { elapsedMs: NaN }, { elapsedMs: Infinity }, { elapsedMs: 10001 }, { score: 100 },
  ])('rejects invalid or duplicate evidence %j', (bad) => {
    const { suite, a } = sample();
    Object.assign(a.trials[0]!, bad);
    if ('clarifications' in bad && bad.clarifications === undefined) delete (a.trials[0] as Partial<Trial>).clarifications;
    expect(() => score(suite, a)).toThrow();
  });

  it('rejects more clarifications than required keys, optional keys not counted', () => {
    const { suite, a } = sample();
    suite.tasks[0]!.interaction = { stage: 1, required: { unit: 'cents' }, optional: { language: 'js', style: 'any' } };
    a.trials[0]!.clarifications = 2;
    expect(() => score(suite, a)).toThrow(/clarification/);
  });

  it('rejects missing observations, unplanned repeats, duplicate tasks and entire missing tracks', () => {
    const { suite, a } = sample();
    a.trials.push({ ...a.trials[0]!, repeat: 4 });
    expect(() => score(suite, a)).toThrow(/repeat/);
    a.trials.pop();
    a.trials.pop();
    expect(() => score(suite, a)).toThrow(/Missing trial/);
    a.trials.splice(-2);
    suite.tasks.pop();
    expect(() => score(suite, a)).toThrow(/Missing track/);
    suite.tasks.push(suite.tasks[0]!);
    expect(() => score(suite, a)).toThrow(/duplicate task/);
  });

  it('rejects short runs, invalid participants, mixed versions and unknown run fields', () => {
    const { suite, a } = sample();
    expect(() => score({ ...suite, repeats: 2 }, a)).toThrow(/three/);
    expect(() => score(suite, { ...a, participant: ' ' })).toThrow(/participant/);
    expect(() => score(suite, { ...a, version: '0' as '1.0' })).toThrow(/version/);
    expect(() => score(suite, { ...a, total: 100 } as Run)).toThrow(/run/);
  });

  it.each<[string, unknown, RegExp]>([
    ['missing', undefined, /revision 1 \(it has no revision field\);.*only revision 2/],
    ['older', 1, /revision 1;.*only revision 2/],
    ['newer', 3, /revision 3;.*only revision 2/],
    ['malformed', '2', /invalid revision;.*only revision 2/],
  ])('refuses a run of another method revision (%s)', (_, revision, message) => {
    const { suite, a, b } = sample(5, acrossTracks);
    const other = { ...a } as Record<string, unknown>;
    if (revision === undefined) delete other.revision;
    else other.revision = revision;
    expect(() => score(suite, other as Run)).toThrow(message);
    expect(() => lift(suite, other as Run, b)).toThrow(message);
    expect(() => lift(suite, b, other as Run)).toThrow(message);
    expect(() => operationalMetrics(suite, other as Run)).toThrow(message);
  });
});

describe('void attempts and participant payload', () => {
  it('refuses a void attempt everywhere, naming its reason', () => {
    const { suite, a, b } = sample(5, acrossTracks);
    const v = { ...a, status: 'void', voidReason: 'Infrastructure failure on task 3, repeat 1', trials: a.trials.slice(0, 4) } as Run;
    for (const call of [() => score(suite, v), () => lift(suite, v, b), () => lift(suite, b, v), () => operationalMetrics(suite, v)]) {
      expect(call).toThrow(/void attempt \(Infrastructure failure on task 3, repeat 1\)/);
    }
    expect(() => score(suite, { ...a, status: undefined } as unknown as Run)).toThrow(/status/);
    expect(() => score(suite, { ...a, voidReason: 'x' })).toThrow(/run/);
  });

  it.each<[string, unknown]>([
    ['empty argv', { argv: [], files: {}, imageId: null }],
    ['a hash for a file not in argv', { argv: ['/bin/one'], files: { '/bin/two': 'c'.repeat(64) }, imageId: null }],
    ['a malformed hash', { argv: ['/bin/one'], files: { '/bin/one': 'xyz' }, imageId: null }],
    ['a mutable image tag', { argv: ['/bin/one'], files: {}, imageId: 'latest' }],
    ['an extra field', { argv: ['/bin/one'], files: {}, imageId: null, version: '1' }],
    ['no payload', undefined],
  ])('rejects a participant payload with %s', (_, payload) => {
    const { suite, a } = sample();
    expect(() => score(suite, { ...a, payload } as Run)).toThrow(/payload|argv|hash|image|run/);
  });

  it('compares runs whose payloads differ: that is what a lift measures', () => {
    const { suite, a, b } = sample(5, acrossTracks);
    b.payload = { argv: ['/app/run'], files: {}, imageId: 'sha256:' + 'd'.repeat(64) };
    expect(lift(suite, a, b).difference).toBe(0);
  });
});

describe('resource records', () => {
  it('accepts consistent records, with one more invocation per question', () => {
    const { suite, a } = sample();
    withResources(a);
    trialOf(a, 'autonomy-0').help = 1;
    trialOf(a, 'autonomy-0').resources!.stages.push(stage(2, 2));
    trialOf(a, 'reliability-0').resources!.stages = [stage(1, 1, { samples: 0, peakMemoryBytes: null, meanCpuPercent: null }), stage(2)];
    expect(score(suite, a).tracks[0]!.value).toBeCloseTo(100 * (2 / 3 + 1) / 2);
  });

  it.each<[string, (t: Trial) => void]>([
    ['negative wall time', t => { t.resources!.stages[0]!.wallMs = -1; }],
    ['NaN wall time', t => { t.resources!.stages[0]!.wallMs = NaN; }],
    ['infinite wall time', t => { t.resources!.stages[0]!.wallMs = Infinity; }],
    ['negative memory', t => { t.resources!.stages[0]!.peakMemoryBytes = -1; }],
    ['infinite CPU', t => { t.resources!.stages[0]!.meanCpuPercent = Infinity; }],
    ['NaN CPU', t => { t.resources!.stages[0]!.meanCpuPercent = NaN; }],
    ['negative samples', t => { t.resources!.stages[0]!.samples = -1; }],
    ['unsampled but measured', t => { t.resources!.stages[0]!.samples = 0; }],
    ['a duplicate invocation', t => { t.resources!.stages[1] = stage(1); }],
    ['a stage the task lacks', t => { t.resources!.stages.push(stage(3)); }],
    ['a skipped stage', t => { t.resources!.stages = [stage(2)]; }],
    ['a skipped invocation', t => { t.resources!.stages.push(stage(2, 3)); }],
    ['an invocation beyond the turn limit', t => { t.resources!.stages.push(stage(2, 9)); }],
    ['a passing trial missing a stage', t => { t.resources!.stages.pop(); }],
    ['more invocations than its questions explain', t => { t.resources!.stages.push(stage(2, 2)); }],
    ['a non-boolean OOM flag', t => { (t.resources!.stages[0] as Record<string, unknown>).oomKilled = 1; }],
    ['a missing PID flag', t => { delete (t.resources!.stages[0] as Partial<StageResources>).pidsExhausted; }],
    ['an unknown field', t => { (t.resources!.stages[0] as Record<string, unknown>).tokens = 1; }],
    ['no stage list', t => { t.resources = {} as Trial['resources']; }],
  ])('rejects %s', (_, corrupt) => {
    const { suite, a } = sample();
    withResources(a);
    corrupt(a.trials[0]!);
    expect(() => score(suite, a)).toThrow();
    expect(() => operationalMetrics(suite, a)).toThrow();
  });

  it('records an OOM kill or PID exhaustion without judging it, on a pass too', () => {
    const { suite, a } = sample();
    withResources(a);
    a.trials[1]!.resources!.stages[0]!.oomKilled = true;
    a.trials[2]!.resources!.stages[1]!.pidsExhausted = true;
    expect(score(suite, a).value).toBe(100);
    expect(operationalMetrics(suite, a).resources).toMatchObject({ oomKilled: 1, pidsExhausted: 1 });
  });

  it('accepts a failed trial that stopped early, an OOM kill or PID exhaustion included', () => {
    const { suite, a } = sample();
    withResources(a);
    a.trials[0]!.outcome = 'failed';
    a.trials[0]!.resources!.stages = [stage(1, 1, { oomKilled: true })];
    a.trials[3]!.outcome = 'failed';
    a.trials[3]!.resources!.stages = [stage(1, 1, { pidsExhausted: true })];
    expect(operationalMetrics(suite, a).resources).toMatchObject({ oomKilled: 1, pidsExhausted: 1, invocations: 40 });
  });
});

describe('uncertainty', () => {
  it('pairs by task and is symmetric and deterministic, even across shuffled trials and suite order', () => {
    const { suite, a, b } = sample(5, acrossTracks);
    a.trials[0]!.outcome = 'failed';
    a.trials[6]!.help++;
    b.trials[18]!.outcome = 'timeout';
    const forward = lift(suite, a, b);
    expect(forward).toMatchObject({ wins: 2, ties: 28, losses: 1, families: 5, withheld: null });
    expect(forward.difference).toBeCloseTo(score(suite, b).value - score(suite, a).value);
    expect(forward.interval).not.toBeNull();
    suite.tasks.reverse();
    a.trials.reverse();
    expect(lift(suite, a, b)).toEqual(forward);
    const reverse = lift(suite, b, a);
    expect(reverse).toMatchObject({ wins: 1, ties: 28, losses: 2 });
    expect(z(reverse.difference)).toBe(z(-forward.difference));
    expect(z(reverse.interval!.lo)).toBe(z(-forward.interval!.hi));
    expect(z(reverse.interval!.hi)).toBe(z(-forward.interval!.lo));
    expect(reverse.tracks.map(t => z(t.difference))).toEqual(forward.tracks.map(t => z(-t.difference)));
    expect([reverse.referenceScore, reverse.participantScore]).toEqual([forward.participantScore, forward.referenceScore]);
    expect(forward.referenceScore).toBe(score(suite, a).value);
    expect(forward.participantScore).toBe(score(suite, b).value);
    expect(lift(suite, a, { ...a, participant: 'other' })).toMatchObject({
      difference: 0, interval: null, withheld: expect.stringMatching(/same value/),
    });
  });

  it('is deterministic and independent of trial and task order for a single score', () => {
    const { suite, a } = sample(5, acrossTracks);
    a.trials[0]!.outcome = 'failed';
    a.trials[20]!.outcome = 'failed';
    const first = score(suite, a);
    expect(first.interval).not.toBeNull();
    expect(score(suite, a)).toEqual(first);
    suite.tasks.reverse();
    a.trials.reverse();
    expect(score(suite, a)).toEqual(first);
    expect(first.interval!.lo).toBeLessThanOrEqual(first.value);
    expect(first.interval!.hi).toBeGreaterThanOrEqual(first.value);
  });

  it('withholds the interval and says why when a family is missing', () => {
    const { suite, a } = sample(5, (track, i) => track === 'recovery' && i === 2 ? undefined : acrossTracks(track, i));
    a.trials[0]!.outcome = 'failed';
    const result = score(suite, a);
    expect(result).toMatchObject({ interval: null, families: null, strata: null });
    expect(result.withheld).toMatch(/1 task\(s\) declare no family/);
  });

  it('withholds the interval and names each stratum below the floor', () => {
    // Families f0-f4 span every track; "solo" holds one autonomy task only, a stratum of its own.
    const { suite, a } = sample(5, (track, i) => track === 'autonomy' && i === 5 ? 'solo' : acrossTracks(track, i));
    a.trials[0]!.outcome = 'failed';
    const result = score(suite, a);
    expect(result.interval).toBeNull();
    expect(result.strata).toEqual([
      { tracks: ['autonomy'], families: 1 },
      { tracks: [...TRACKS], families: 5 },
    ]);
    expect(result.withheld).toBe(`No interval: every stratum needs at least ${MIN_FAMILIES_PER_STRATUM} independent families; [autonomy] has 1`);
  });

  it('withholds the interval when only four families exist', () => {
    const { suite, a } = sample(4, (track, i) => 'f' + (track === 'autonomy' && i === 4 ? 0 : i));
    a.trials[0]!.outcome = 'failed';
    expect(score(suite, a).withheld).toMatch(/\[autonomy, reliability, verification, coordination, recovery, long-horizon\] has 4$/);
  });

  it('is a Student t interval over the families\' paired contributions, with families − strata degrees of freedom', () => {
    // One stratum of five families (f0 also holds the sixth autonomy task), so df = 5 − 1 = 4.
    const { suite, a, b } = sample(5, acrossTracks);
    trialOf(b, 'reliability-0').outcome = 'failed';
    trialOf(b, 'verification-1').outcome = 'failed';
    // By hand: family f0 loses reliability-0 (1 of 5 reliability tasks), f1 a third of verification-1 (of 5):
    // contributions 100/6 · (−1/5) = −10/3 and 100/6 · (−1/15) = −10/9; the other three families 0.
    const z = [-10 / 3, -10 / 9, 0, 0, 0];
    const estimate = z.reduce((s, x) => s + x, 0);
    const m = estimate / 5;
    const se = Math.sqrt(5 * z.reduce((s, x) => s + (x - m) ** 2, 0) / 4);
    const half = 2.776445105 * se;
    const result = lift(suite, a, b);
    expect(result).toMatchObject({ intervalMethod: 'family-t', df: 4 });
    expect(result.method).toMatch(/Student t interval .* \(4\)$/);
    expect(result.difference).toBeCloseTo(estimate, 10);
    expect(result.se).toBeCloseTo(se, 10);
    expect(result.interval!.lo).toBeCloseTo(estimate - half, 6);
    expect(result.interval!.hi).toBeCloseTo(estimate + half, 6);
    expect(score(suite, b)).toMatchObject({ intervalMethod: 'family-t', df: 4 });
  });

  it('gives strata of unequal variance Satterthwaite degrees of freedom, by hand', () => {
    // Stratum A: 0..4 (s² = 2.5, v = 5·2.5 = 12.5); stratum B: 0, 10, …, 40 (s² = 250, v = 1250).
    // df = (12.5 + 1250)² / (12.5²/4 + 1250²/4) = 1593906.25 / 390664.0625 ≈ 4.08, not families − strata = 8.
    const result = familyTInterval([[0, 1, 2, 3, 4], [0, 10, 20, 30, 40]]);
    const df = 1593906.25 / 390664.0625;
    expect(result.df).toBeCloseTo(df, 10);
    expect(result.df).toBeCloseTo(4.0800, 4);
    expect(result.estimate).toBe(110);
    expect(result.se).toBeCloseTo(Math.sqrt(1262.5), 10);
    // t at 4.08 df lies just below t at 4 df (2.7764); the interval is 110 ± t·√1262.5.
    const t = (result.interval!.hi - 110) / Math.sqrt(1262.5);
    expect(t).toBeLessThan(2.776445105);
    expect(t).toBeGreaterThan(2.570581836);
    expect(t).toBeCloseTo(2.7551, 3);
    expect(result.interval!.lo).toBeCloseTo(110 - t * Math.sqrt(1262.5), 10);
  });

  it('withholds when every family contributes the same value, and refuses a stratum of one family (abuse case)', () => {
    expect(familyTInterval([[2, 2, 2, 2, 2], [3, 3, 3, 3, 3]])).toMatchObject({ interval: null, df: null, withheld: expect.stringMatching(/same value/) });
    expect(() => familyStratifiedSum([[1, 2, 3], [4]])).toThrow(/fewer than two families/);
    expect(() => familyStratifiedSum([[]])).toThrow(/fewer than two families/);
  });

  it('counts families, not tasks: tasks that move together in a family widen the interval', () => {
    // Ten or eleven tasks per track with values in runs of two. Either every
    // task is its own family, or each run of two forms one family.
    const own = sample(10, (track, i) => track + '-' + i);
    const grouped = sample(10, (track, i) => track + '-' + Math.floor(i / 2));
    for (const { suite, a } of [own, grouped]) {
      for (const task of suite.tasks) {
        const i = Number(task.id.split('-').pop());
        if (Math.floor(i / 2) % 2) for (const repeat of [1, 2, 3]) trialOf(a, task.id, repeat).outcome = 'failed';
      }
    }
    const single = score(own.suite, own.a);
    const families = score(grouped.suite, grouped.a);
    expect(single.value).toBe(families.value);
    expect(single.strata!.map(s => s.families).sort()).toEqual([10, 10, 10, 10, 10, 11]);
    expect(families.strata!.map(s => s.families).sort()).toEqual([5, 5, 5, 5, 5, 6]);
    const width = (r: typeof single) => r.interval!.hi - r.interval!.lo;
    expect(width(families)).toBeGreaterThan(width(single) * 1.2);
  });
});

describe('exact antisymmetry', () => {
  /** A random suite: random family sizes, some families spanning tracks, random outcomes, help and order. */
  function random(seed: number) {
    const r = rng(seed);
    const pick = <T,>(xs: readonly T[]) => xs[Math.floor(r() * xs.length)]!;
    const repeats = 3 + Math.floor(r() * 3);
    const tasks: Suite['tasks'] = [];
    // Five families span every track and take a random number of tasks in each;
    // on even seeds each track also has five families of its own, a second stratum per track.
    const local = seed % 2 === 0;
    for (const track of TRACKS) {
      const n = local ? 10 : 5 + Math.floor(r() * 6);
      for (let i = 0; i < n; i++) {
        const family = i < 5 ? 'span-' + i : local ? track + '-' + (i - 5) : 'span-' + Math.floor(r() * 5);
        tasks.push({ id: `${track}-${i}`, track, timeoutSeconds: 10, stages: ['one'], family });
      }
    }
    const suite: Suite = { version: STANDARD, name: 'random', repeats, tasks: [...tasks].sort(() => r() - 0.5) };
    const run = (participant: string, p: number): Run => ({
      version: STANDARD, revision: REVISION, status: 'complete', suiteHash: 'e'.repeat(64), environmentId: 'env', modelId: 'model', participant,
      payload: { argv: ['/bin/' + participant], files: {}, imageId: null },
      trials: tasks.flatMap(t => Array.from({ length: repeats }, (_, k): Trial => ({
        task: t.id, repeat: k + 1, outcome: r() < p ? 'passed' : pick(['failed', 'timeout'] as const), help: Number(r() < 0.1), clarifications: 0, elapsedMs: 1,
      }))).sort(() => r() - 0.5),
    });
    return { suite, a: run('a', 0.3 + r() * 0.5), b: run('b', 0.3 + r() * 0.5) };
  }

  it('flips every sign and swaps wins and losses exactly, over many random suites', () => {
    let intervals = 0;
    for (let seed = 1; seed <= 40; seed++) {
      const { suite, a, b } = random(seed);
      const ab = lift(suite, a, b);
      const ba = lift(suite, b, a);
      expect(ab.difference).toBe(ab.participantScore - ab.referenceScore);
      expect(ba.difference).toBe(ba.participantScore - ba.referenceScore);
      expect(ba.difference).toBe(z(-ab.difference));
      expect([ba.referenceScore, ba.participantScore]).toEqual([ab.participantScore, ab.referenceScore]);
      expect([ba.wins, ba.ties, ba.losses]).toEqual([ab.losses, ab.ties, ab.wins]);
      expect(ba.tracks.map(t => t.difference)).toEqual(ab.tracks.map(t => z(-t.difference)));
      expect(ba.withheld).toBe(ab.withheld);
      if (ab.interval) {
        intervals++;
        expect(ba.interval).toEqual({ lo: z(-ab.interval.hi), hi: z(-ab.interval.lo) });
      }
      expect(ab.referenceScore).toBe(score(suite, a).value);
      expect(ab.participantScore).toBe(score(suite, b).value);
    }
    expect(intervals).toBe(40);
  });
});

describe('Harness Lift compatibility', () => {
  it.each(['suiteHash', 'modelId', 'environmentId'] as const)('requires equal and nonempty %s, and names it', (key) => {
    const { suite, a, b } = sample(5, acrossTracks);
    b[key] = 'f'.repeat(64);
    expect(() => lift(suite, a, b)).toThrow(new RegExp('not comparable: ' + key + ' differs'));
    a[key] = b[key] = '';
    expect(() => lift(suite, a, b)).toThrow(key);
  });

  it('refuses runs of different revisions', () => {
    const { suite, a, b } = sample(5, acrossTracks);
    (b as { revision: number }).revision = 3;
    expect(() => lift(suite, a, b)).toThrow(/revision 3/);
  });
});

describe('operational metrics', () => {
  it('reports unmeasured resources as null, never zero, and deltas as null when either side is unmeasured', () => {
    const { suite, a, b } = sample();
    const local = operationalMetrics(suite, a);
    expect(local.resources).toBeNull();
    withResources(b);
    for (const t of b.trials) t.resources!.stages = t.resources!.stages.map(s => ({ ...s, samples: 0, peakMemoryBytes: null, meanCpuPercent: null }));
    const unsampled = operationalMetrics(suite, b);
    expect(unsampled.resources).toMatchObject({ invocations: 42, samples: 0, peakMemoryBytes: null, meanCpuPercent: null });
    expect(operationalDelta(local, unsampled)).toMatchObject({ meanElapsedMs: 0, peakMemoryBytes: null, meanCpuPercent: null, totalWallMs: null });
  });

  it('weights CPU by samples, takes the peak memory and flips sign when swapped', () => {
    const { suite, a, b } = sample();
    withResources(a);
    withResources(b);
    a.trials[0]!.resources!.stages[0] = stage(1, 1, { samples: 6, meanCpuPercent: 150, peakMemoryBytes: 5000 });
    b.trials[0]!.outcome = 'timeout';
    const ma = operationalMetrics(suite, a);
    const mb = operationalMetrics(suite, b);
    expect(ma.resources).toMatchObject({ peakMemoryBytes: 5000, samples: 88 });
    expect(ma.resources!.meanCpuPercent).toBeCloseTo((6 * 150 + 82 * 50) / 88);
    expect(mb.timeoutRate).toBeCloseTo(1 / 21);
    const forward = operationalDelta(ma, mb);
    const back = operationalDelta(mb, ma);
    for (const key of Object.keys(forward) as (keyof typeof forward)[]) expect(z(back[key]!)).toBe(z(-forward[key]!));
  });

  it('rejects resource records on some trials only', () => {
    const { suite, a } = sample();
    a.trials[0]!.resources = { stages: [stage(1), stage(2)] };
    expect(() => operationalMetrics(suite, a)).toThrow(/some trials only/);
  });
});
