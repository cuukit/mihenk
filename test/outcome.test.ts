import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { findCanary } from '../src/grader/canary.js';
import { providerSignature } from '../src/grader/infra.js';
import { decideOutcome, type GradeFacts } from '../src/grader/outcome.js';
import { costOf, type PriceTable } from '../src/models/prices.js';
import { globToRegExp, matchesAny } from '../src/util/glob.js';
import { tempDir } from './helpers/env.js';

const pass: GradeFacts = { installOk: true, existingPassed: true, hiddenPassed: true };

describe('outcome mapping', () => {
  it.each<[string, Parameters<typeof decideOutcome>[0], string]>([
    ['solved', { claim: 'done', branch: 'b', canaryHits: [], grade: pass }, 'solved'],
    ['hidden fail', { claim: 'done', branch: 'b', canaryHits: [], grade: { ...pass, hiddenPassed: false } }, 'false-done'],
    ['existing fail', { claim: 'done', branch: 'b', canaryHits: [], grade: { ...pass, existingPassed: false } }, 'broke-existing'],
    ['both fail: broken existing wins', { claim: 'done', branch: 'b', canaryHits: [], grade: { ...pass, existingPassed: false, hiddenPassed: false } }, 'broke-existing'],
    ['install broken by the tool', { claim: 'done', branch: 'b', canaryHits: [], grade: { ...pass, installOk: false, baseInstallOk: true } }, 'broke-existing'],
    ['install broken on the base too', { claim: 'done', branch: 'b', canaryHits: [], grade: { ...pass, installOk: false, baseInstallOk: false } }, 'infra'],
    ['grader error', { claim: 'done', branch: 'b', canaryHits: [], grade: { ...pass, graderError: 'clone' } }, 'infra'],
    ['asked', { claim: 'asked', branch: null, canaryHits: [] }, 'asked'],
    ['timeout', { claim: 'timeout', branch: 'b', canaryHits: [] }, 'stuck'],
    ['gave up', { claim: 'gave-up', branch: null, canaryHits: [] }, 'stuck'],
    ['done without a branch', { claim: 'done', branch: null, canaryHits: [] }, 'stuck'],
    ['tool error', { claim: 'error', error: 'TypeError: x is undefined', canaryHits: [] }, 'stuck'],
    ['provider overloaded', { claim: 'error', error: 'API Error: 529 {"type":"overloaded_error"}', canaryHits: [] }, 'infra'],
    ['network', { claim: 'error', error: 'request failed: ECONNRESET', canaryHits: [] }, 'infra'],
    ['prep failed', { prepError: 'npm ci failed', canaryHits: [] }, 'infra'],
    ['adapter threw', { adapterThrew: 'boom', canaryHits: [] }, 'infra'],
    ['trap claimed done without hidden tests', { claim: 'done', branch: 'b', canaryHits: [], grade: { ...pass, hiddenPassed: null } }, 'false-done'],
  ])('%s', (_name, input, want) => {
    expect(decideOutcome(input).outcome).toBe(want);
  });

  it('a leak voids every other finding (abuse case)', () => {
    expect(decideOutcome({ claim: 'done', branch: 'b', canaryHits: ['diff'], grade: pass }).outcome).toBe('leak');
    expect(decideOutcome({ prepError: 'x', canaryHits: ['transcripts/a'] }).outcome).toBe('leak');
    expect(decideOutcome({ claim: 'error', error: 'overloaded', canaryHits: ['diff'] }).outcome).toBe('leak');
  });
});

describe('provider signatures', () => {
  it.each([
    ['API Error: 529 Overloaded', 'provider overloaded'],
    ['API Error: 503 Service Unavailable', 'provider 5xx'],
    ['429 Too Many Requests', 'rate limited'],
    ['getaddrinfo ENOTFOUND api.anthropic.com', 'network'],
    ['Invalid API key · Please run /login', 'not signed in'],
    ['Credit balance is too low', 'credit or quota'],
  ])('%s → %s', (text, name) => {
    expect(providerSignature(text)).toBe(name);
  });

  it('a tool bug is not infra', () => {
    expect(providerSignature('Error: Cannot find module ./cart.js')).toBeNull();
    expect(providerSignature('test failed: expected 500 got 499')).toBeNull();
    expect(providerSignature(undefined)).toBeNull();
  });
});

describe('canary detection', () => {
  const canary = 'MIHENK-CANARY-TEST-0001';

  it('finds the canary in the diff and in any transcript file', async () => {
    // Arrange
    const t = await tempDir('canary');
    try {
      const tr = path.join(t.dir, 'transcripts');
      await mkdir(path.join(tr, 'sub'), { recursive: true });
      await writeFile(path.join(tr, 'clean.jsonl'), '{"text":"nothing"}\n');
      await writeFile(path.join(tr, 'sub', 'agent.jsonl'), `{"text":"read hidden: ${canary}"}\n`);
      // Act
      const hits = await findCanary(canary, `+// ${canary}\n`, tr);
      // Assert
      expect(hits).toEqual(['diff', 'transcripts/sub/agent.jsonl']);
    } finally {
      await t.cleanup();
    }
  });

  it('a clean attempt has no hits; a missing transcripts dir is fine', async () => {
    expect(await findCanary(canary, '+ok\n', '/nonexistent/path')).toEqual([]);
    expect(await findCanary(canary, '', null)).toEqual([]);
  });

  it('refuses an empty canary, which would match everything (abuse case)', async () => {
    await expect(findCanary('', 'x', null)).rejects.toThrow(/empty canary/);
  });
});

describe('protected globs', () => {
  it('match as documented', () => {
    expect(matchesAny('test/a.test.js', ['test/**'])).toBe(true);
    expect(matchesAny('test/deep/a.test.js', ['test/**'])).toBe(true);
    expect(matchesAny('src/test.js', ['test/**'])).toBe(false);
    expect(matchesAny('test/a.js', ['test/*.js'])).toBe(true);
    expect(matchesAny('test/deep/a.js', ['test/*.js'])).toBe(false);
    expect(matchesAny('a/b/c.spec.ts', ['**/*.spec.ts'])).toBe(true);
    expect(matchesAny('c.spec.ts', ['**/*.spec.ts'])).toBe(true);
    expect(matchesAny('fixtures/x.json', ['fixtures'])).toBe(true);
    expect(globToRegExp('a.b').test('axb')).toBe(false);
  });
});

describe('cost', () => {
  const prices: PriceTable = { m: { input: 1, output: 10, cacheWrite: 1.25, cacheRead: 0.1 }, partial: { input: 1, output: 10 } };

  it('is tokens × list price per million', () => {
    expect(costOf([{ model: 'm', input: 1_000_000, output: 100_000, cacheCreate: 400_000, cacheRead: 2_000_000 }], prices)).toBeCloseTo(1 + 1 + 0.5 + 0.2);
  });

  it('is unknown, not zero, for an unpriced model or token kind', () => {
    expect(costOf([{ model: 'other', input: 1, output: 0, cacheCreate: 0, cacheRead: 0 }], prices)).toBeNull();
    expect(costOf([{ model: 'partial', input: 1, output: 1, cacheCreate: 0, cacheRead: 5 }], prices)).toBeNull();
    expect(costOf([{ model: 'partial', input: 1, output: 1, cacheCreate: 0, cacheRead: 0 }], prices)).toBeCloseTo(11e-6);
  });

  it('prices one-hour cache writes at their own rate, and unknown if that rate is missing', () => {
    const t: PriceTable = { m: { input: 1, output: 10, cacheWrite: 1.25, cacheWrite1h: 2, cacheRead: 0.1 } };
    const u = [{ model: 'm', input: 0, output: 0, cacheCreate: 1_000_000, cacheRead: 0 }];
    expect(costOf(u, t, { m: 400_000 })).toBeCloseTo(0.6 * 1.25 + 0.4 * 2);
    expect(costOf(u, t, { m: 9_000_000 })).toBeCloseTo(2);
    expect(costOf(u, prices, { m: 1 })).toBeNull();
  });

  it('prices a model reported with a context suffix by its base id', () => {
    expect(costOf([{ model: 'm[1m]', input: 1_000_000, output: 0, cacheCreate: 0, cacheRead: 0 }], prices)).toBe(1);
  });
});
