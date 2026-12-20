import { describe, expect, it } from 'vitest';
import { lift, score } from '../src/standard/scoring.js';
import { STANDARD, TRACKS, type Run, type Suite, type Trial } from '../src/standard/types.js';

function sample(n = 1) {
  const suite: Suite = {
    version: STANDARD, name: 'suite', repeats: 3,
    tasks: TRACKS.flatMap((track) => Array.from({ length: n + Number(track === 'autonomy') }, (_, i) => ({
      id: track + '-' + i, track, timeoutSeconds: 10, stages: ['issue', 'follow-up'],
    }))),
  };
  const a: Run = {
    version: STANDARD, suiteHash: 'e'.repeat(64), environmentId: 'host', participant: 'one', modelId: 'any/model:v2',
    trials: suite.tasks.flatMap(({ id }) => [1, 2, 3].map((repeat): Trial => ({
      task: id, repeat, outcome: 'passed', help: 0, elapsedMs: 100,
    }))),
  };
  const b = structuredClone(a);
  b.participant = 'two';
  return { suite, a, b };
}

describe('1.0 standard', () => {
  it('weights six tracks equally despite different sizes, handles help, timeout and all-repeat reliability', () => {
    const { suite, a } = sample();
    a.trials[0]!.help++;
    a.trials[6]!.outcome = 'failed';
    a.trials[9]!.outcome = 'timeout';
    a.trials[12]!.help++;
    const result = score(suite, a);
    expect(result).toMatchObject({ version: '1.0', tasks: 7, trials: 21, repeats: 3, interval: null });
    expect(result.tracks.map((t) => t.track)).toEqual(TRACKS);
    expect(result.tracks[0]!.value).toBeCloseTo(100 * 5 / 6);
    expect(result.tracks[1]!.value).toBe(0);
    expect(result.tracks[2]!.value).toBeCloseTo(100 * 2 / 3);
    expect(result.value).toBeCloseTo(75);
  });

  it.each<Partial<Trial>>([
    { task: 'unknown' }, { repeat: 0 }, { repeat: 4 }, { repeat: 2 }, { repeat: 1.5 },
    { outcome: 'infra' }, { outcome: 'pretend' as Trial['outcome'] }, { help: -1 }, { help: 0.2 },
    { elapsedMs: -1 }, { elapsedMs: NaN }, { elapsedMs: 10001 },
  ])('rejects invalid or duplicate evidence %j', (bad) => {
    const { suite, a } = sample();
    Object.assign(a.trials[0]!, bad);
    expect(() => score(suite, a)).toThrow();
  });

  it('rejects missing observations, duplicate tasks and entire missing tracks', () => {
    const { suite, a } = sample();
    a.trials.pop();
    expect(() => score(suite, a)).toThrow(/Missing trial/);
    a.trials.splice(-2);
    suite.tasks.pop();
    expect(() => score(suite, a)).toThrow(/Missing track/);
    suite.tasks.push(suite.tasks[0]!);
    expect(() => score(suite, a)).toThrow(/duplicate task/);
  });

  it.each(['suiteHash','modelId','environmentId'] as const)('requires equal and nonempty %s', (key) => {
    const { suite, a, b } = sample();
    b[key] = 'f'.repeat(64);
    expect(() => lift(suite, a, b)).toThrow(key);
    a[key] = b[key] = '';
    expect(() => lift(suite, a, b)).toThrow(key);
  });

  it('rejects short runs, invalid participants and mixed versions', () => {
    const { suite, a } = sample();
    expect(() => score({ ...suite, repeats: 2 }, a)).toThrow(/three/);
    expect(() => score(suite, { ...a, participant: ' ' })).toThrow(/participant/);
    expect(() => score(suite, { ...a, version: '0' as '1.0' })).toThrow(/version/);
  });

  it('pairs by task and is symmetric and deterministic, even across shuffled trials and suite order', () => {
    const { suite, a, b } = sample(5);
    a.trials[0]!.outcome = 'failed';
    a.trials[6]!.help++;
    b.trials[18]!.outcome = 'timeout';
    const forward = lift(suite, a, b);
    expect(forward).toMatchObject({ wins: 2, ties: 28, losses: 1 });
    expect(forward.difference).toBeCloseTo(score(suite, b).value - score(suite, a).value);
    expect(forward.interval).not.toBeNull();
    suite.tasks.reverse();
    a.trials.reverse();
    expect(lift(suite, a, b)).toEqual(forward);
    const reverse = lift(suite, b, a);
    expect(reverse).toMatchObject({ wins: 1, ties: 28, losses: 2 });
    expect(reverse.difference).toBeCloseTo(-forward.difference);
    expect(reverse.interval!.lo).toBeCloseTo(-forward.interval!.hi);
    expect(reverse.interval!.hi).toBeCloseTo(-forward.interval!.lo);
    expect(lift(suite, a, { ...a, participant: 'other' })).toMatchObject({ difference: 0, interval: null });
  });
});
