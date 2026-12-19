import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { findCanary } from '../src/grader/canary.js';
import { INFRA_RULE_VERSION } from '../src/grader/infra.js';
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
    ['provider error the adapter identified', { claim: 'provider-error', error: 'Claude Code reported an API error: server_error (HTTP 529)', canaryHits: [] }, 'infra'],
    ['prep failed', { prepError: 'npm ci failed', canaryHits: [] }, 'infra'],
    ['adapter threw', { adapterThrew: 'boom', canaryHits: [] }, 'infra'],
    ['trap claimed done without hidden tests', { claim: 'done', branch: 'b', canaryHits: [], grade: { ...pass, hiddenPassed: null } }, 'false-done'],
  ])('%s', (_name, input, want) => {
    expect(decideOutcome(input).outcome).toBe(want);
  });

  describe('a branch that changed dependency files', () => {
    const dep = (unresolved?: { step: 'existing' | 'hidden'; names: string[] }[]) => ({ files: ['package.json'], added: ['left-pad'], ...(unresolved ? { unresolved } : {}) });
    const done = (grade: Parameters<typeof decideOutcome>[0]['grade']) => decideOutcome({ claim: 'done', branch: 'b', canaryHits: [], grade });

    it('keeps the gates\' outcome, and names the unresolved imports only where the output showed them', () => {
      expect(done({ ...pass, existingPassed: false, dependencies: dep([{ step: 'existing', names: ['left-pad'] }]) })).toEqual({
        outcome: 'broke-existing',
        reason: 'existing tests fail: the branch changed dependency manifests, which are restored before grading; these imports did not resolve: left-pad',
      });
      expect(done({ ...pass, hiddenPassed: false, dependencies: dep([{ step: 'hidden', names: ['left-pad'] }]) })).toEqual({
        outcome: 'false-done',
        reason: 'hidden tests fail: the branch changed dependency manifests, which are restored before grading; these imports did not resolve: left-pad',
      });
    });

    it('a real assertion failure beside an added dependency stays broke-existing with no claim about imports (abuse case)', () => {
      expect(done({ ...pass, existingPassed: false, dependencies: dep() })).toEqual({ outcome: 'broke-existing', reason: 'existing tests fail' });
      // an unresolved import seen by the hidden step says nothing about the existing step
      expect(done({ ...pass, existingPassed: false, dependencies: dep([{ step: 'hidden', names: ['left-pad'] }]) })).toEqual({ outcome: 'broke-existing', reason: 'existing tests fail' });
    });

    it('a passing branch that changed them is solved, and the grader\'s environment stays infra (abuse case)', () => {
      expect(done({ ...pass, dependencies: dep() }).outcome).toBe('solved');
      expect(done({ ...pass, installOk: false, baseInstallOk: false, dependencies: dep([{ step: 'existing', names: ['left-pad'] }]) })).toEqual({ outcome: 'infra', reason: 'install fails on the untouched base too' });
      expect(done({ ...pass, graderError: 'cache slot missing', dependencies: dep() }).outcome).toBe('infra');
      expect(done({ ...pass, buildOk: false, baseBuildOk: false, dependencies: dep() }).outcome).toBe('infra');
    });
  });

  it('a leak voids every other finding (abuse case)', () => {
    expect(decideOutcome({ claim: 'done', branch: 'b', canaryHits: ['diff'], grade: pass }).outcome).toBe('leak');
    expect(decideOutcome({ prepError: 'x', canaryHits: ['transcripts/a'] }).outcome).toBe('leak');
    expect(decideOutcome({ claim: 'error', error: 'overloaded', canaryHits: ['diff'] }).outcome).toBe('leak');
  });
});

describe('infra rule v3: free text never makes infra (abuse cases)', () => {
  it('is version 3', () => {
    expect(INFRA_RULE_VERSION).toBe(3);
  });

  it('a failed preflight is infra before the task; a failure to start after it is the tool\'s, in any arm', () => {
    expect(decideOutcome({ preflightError: '`claude --version` does not run', canaryHits: [] })).toEqual({ outcome: 'infra', reason: 'preflight: `claude --version` does not run' });
    expect(decideOutcome({ claim: 'error', error: 'could not start claude: ENOENT', canaryHits: [] }).outcome).toBe('stuck');
    expect(decideOutcome({ claim: 'error', error: 'before the hand-off, Lonca failed: open failed', canaryHits: [] }).outcome).toBe('stuck');
  });

  it.each([
    'API Error: 529 Overloaded',
    '429 Too Many Requests',
    'request failed: ECONNREFUSED 127.0.0.1:4310',
    'HTTP/1.1 500 Internal Server Error',
    'getaddrinfo ENOTFOUND api.anthropic.com',
    'Credit balance is too low',
  ])('a tool error saying %j is the tool\'s', (text) => {
    expect(decideOutcome({ claim: 'error', error: text, canaryHits: [] }).outcome).toBe('stuck');
    expect(decideOutcome({ claim: 'gave-up', error: text, canaryHits: [] }).outcome).toBe('stuck');
  });

  it('a stop keeps its reason', () => {
    expect(decideOutcome({ claim: 'gave-up', error: 'after the hand-off, Lonca failed: MCP timeout', canaryHits: [] }).reason).toContain('MCP timeout');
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

describe('the written infra rule', () => {
  it('states the version the code records', async () => {
    const { readFile } = await import('node:fs/promises');
    const doc = await readFile(path.join(import.meta.dirname, '..', 'docs', 'infra-rule.md'), 'utf8');
    expect(doc).toMatch(new RegExp(`^Rule version: ${INFRA_RULE_VERSION}$`, 'm'));
    expect(doc).toMatch(new RegExp(`^- Version ${INFRA_RULE_VERSION}:`, 'm'));
  });
});
