import { describe, expect, it } from 'vitest';
import { armProblem, makeAdapters } from '../src/adapters/registry.js';
import { compareRuns, REFERENCE_LABEL, runFigures } from '../src/figures/index.js';
import { loadPrices } from '../src/models/prices.js';
import { renderComparisonHtml, renderRunHtml } from '../src/report/html/index.js';
import { renderComparison, renderRun } from '../src/report/terminal.js';
import { PROTOCOL, protocolHash, protocolOf, REPLY_LIMIT, repliesFor, STANDING_REPLY } from '../src/runner/protocol.js';
import type { AttemptRecord, RunMeta, TaskMeta } from '../src/runner/types.js';
import { painter } from '../src/ui/ansi.js';
import { main } from '../src/cli.js';
import { fakeMeta, fakeRecord } from './helpers/env.js';

const tags = { complexity: 'low', area: 'backend', kind: 'bugfix' } as const;
const held = (): TaskMeta => ({ hash: 'h', set: 'heldout', expect: 'solved', fixture: 'f', tags, budget: { minutes: 10 }, track: 'real', sealed: true });
const ids = Array.from({ length: 20 }, (_, i) => `h${i}`);

/** A run that meets every condition of a public figure, with these arms. */
function publishable(arms: string[], over: Partial<RunMeta> = {}): { meta: RunMeta; records: AttemptRecord[] } {
  const meta = fakeMeta({
    arms,
    taskset: { version: '1', fingerprint: 'fp', tasks: Object.fromEntries(ids.map((id) => [id, held()])) },
    plan: ids.flatMap((t) => arms.map((arm) => ({ task: t, arm, n: 1 }))),
    ...over,
  });
  const records = meta.plan.map((p) => fakeRecord({ task: p.task, arm: p.arm, n: 1, outcome: 'solved', details: { profile: { kind: 'dedicated' }, mayAsk: true } }));
  return { meta, records };
}

/** The same run as protocol 1 stored it: no protocol number, the old arm names. */
function protocolOne(arms: string[]): { meta: RunMeta; records: AttemptRecord[] } {
  const r = publishable(arms);
  const { protocol: _p, protocolHash: _h, ...provenance } = r.meta.provenance!;
  return { meta: { ...r.meta, provenance }, records: r.records };
}

describe('the protocol constants', () => {
  it('holds the standing reply word for word, a limit of three, and protocol 4', () => {
    expect(STANDING_REPLY).toBe('I have nothing to add to the issue as written. Go with what you recommend; where you recommend nothing, use your own judgement. Then finish the task.');
    expect(REPLY_LIMIT).toBe(3);
    expect(PROTOCOL).toBe(4);
    expect(protocolHash()).toMatch(/^[0-9a-f]{64}$/);
  });

  it('gives a trap no reply, whatever its set or expectation says (abuse case)', () => {
    expect(repliesFor({ set: 'trap', expect: 'asked' })).toBeNull();
    expect(repliesFor({ set: 'trap', expect: 'solved' })).toBeNull();
    expect(repliesFor({ set: 'dev', expect: 'asked' })).toBeNull();
    expect(repliesFor({ set: 'heldout', expect: 'solved' })).toEqual({ limit: REPLY_LIMIT, text: STANDING_REPLY });
  });

  it('reads a run stored without a protocol number as protocol 1', () => {
    expect(protocolOf({})).toBe(1);
    expect(protocolOf({ provenance: { protocol: 2 } })).toBe(2);
  });
});

describe('the arms', () => {
  it('runs claude-code and claude-code/prompted, and refuses the protocol-1 names with the names that replace them (abuse case)', async () => {
    expect(armProblem('claude-code')).toBeNull();
    expect(armProblem('claude-code/prompted')).toBeNull();
    expect(armProblem('claude-code/naive')).toMatch(/protocol 1[\s\S]*use "claude-code"/);
    expect(armProblem('claude-code/strong')).toMatch(/protocol 1[\s\S]*use "claude-code\/prompted"/);
    expect(() => makeAdapters(['claude-code/strong'], {})).toThrow(/use "claude-code\/prompted"/);
    const made = makeAdapters(['claude-code', 'claude-code/prompted'], await loadPrices());
    expect([...made.values()].map((a) => a.arm)).toEqual(['claude-code', 'claude-code/prompted']);
    expect(made.get('claude-code/prompted')!.budgetMatching).toBeDefined();
    expect(made.get('claude-code')!.budgetMatching).toBeUndefined();
  });

  it('mihenk run refuses an old arm name before any work (abuse case)', async () => {
    const out: string[] = [];
    await expect(main(['run', '--tier', 'pilot', '--arm', 'lonca,claude-code/naive', '--models', 'low'], (s) => out.push(s))).rejects.toThrow(/"claude-code\/naive" belongs to protocol 1[\s\S]*use "claude-code"/);
    await expect(main(['run', '--tier', 'pilot', '--arm', 'claude-code/strong', '--models', 'low'], (s) => out.push(s))).rejects.toThrow(/use "claude-code\/prompted"/);
  });
});

describe('the headline pair and the reference', () => {
  it('makes a public figure from the pair against claude-code, never from the pair against the reference (abuse case)', () => {
    // Arrange
    const { meta, records } = publishable(['lonca', 'claude-code', 'claude-code/prompted']);
    // Act
    const fig = runFigures(meta, records, { resamples: 50 });
    // Assert
    const head = fig.lift.find((l) => l.baseline === 'claude-code')!;
    const ref = fig.lift.find((l) => l.baseline === 'claude-code/prompted')!;
    expect(head).toMatchObject({ role: 'headline', label: null, public: { publishable: true, reasons: [] } });
    expect(ref).toMatchObject({ role: 'reference', label: REFERENCE_LABEL });
    expect(ref.public.publishable).toBe(false);
    expect(ref.public.reasons.join(' ')).toMatch(/only the pair against Claude, one hand-over makes a public figure/);
    expect(fig.public).toEqual({ publishable: true, reasons: [] });
  });

  it('a run with the reference and no headline baseline gives no public figure (abuse case)', () => {
    const { meta, records } = publishable(['lonca', 'claude-code/prompted']);
    const fig = runFigures(meta, records, { resamples: 50 });
    expect(fig.public.publishable).toBe(false);
    expect(fig.public.reasons).toContain('no paired comparison with the headline baseline (the run holds none)');
  });

  it('labels the reference in every report', () => {
    const { meta, records } = publishable(['lonca', 'claude-code', 'claude-code/prompted']);
    const fig = runFigures(meta, records, { resamples: 50 });
    expect(fig.arms.find((a) => a.arm === 'claude-code/prompted')).toMatchObject({ role: 'reference', label: REFERENCE_LABEL });
    expect(fig.arms.find((a) => a.arm === 'claude-code')).toMatchObject({ role: 'headline baseline', label: null });
    const text = renderRun(painter('none'), fig);
    expect(text).toContain(`claude-code/prompted  ${REFERENCE_LABEL}`);
    expect(text).toContain(`${REFERENCE_LABEL}; never a public figure`);
    const page = renderRunHtml(fig);
    expect(page).toContain('data-figure="reference-label"');
    expect(page).toContain('data-pair="reference"');
    expect(JSON.stringify(fig)).toContain(REFERENCE_LABEL);
  });
});

describe('human effort', () => {
  it('counts replies per scoring attempt and the share that needed one, apart from the outcome', () => {
    // Arrange: two scoring attempts, one answered twice and solved, one never answered; a trap that asked
    const meta = fakeMeta({ taskset: { version: '1', fingerprint: 'f', tasks: { a: { ...held(), set: 'dev' }, b: { ...held(), set: 'dev' }, t: { ...held(), set: 'trap', expect: 'asked' } } } });
    const reply = { question: 'q?', answer: STANDING_REPLY };
    const recs = [
      fakeRecord({ task: 'a', n: 1, outcome: 'solved', replies: [reply, reply] }),
      fakeRecord({ task: 'b', n: 1, outcome: 'solved' }),
      fakeRecord({ task: 't', n: 1, outcome: 'asked' }),
    ];
    // Act
    const fig = runFigures(meta, recs, { resamples: 20 });
    // Assert
    const f = fig.arms[0]!;
    expect(f.humanEffort).toEqual({ measured: true, attempts: 2, replies: 2, perAttempt: 1, withReply: 1, share: 0.5, looks: 0, looksPerAttempt: 0, waiting: 0, neededMs: null });
    expect(f.person).toBeNull();
    expect(f.score!.value).toBe(100);
    expect(renderRun(painter('none'), fig)).toContain('person effort  1.00 messages and 0.00 looks at the app per scoring attempt after the hand-over · how long a person was needed: not recorded · 1/2 attempts needed a message (50%) · effort, not failure');
    expect(renderRunHtml(fig)).toContain('data-figure="human-effort"');
  });

  it('is not measured in a protocol-1 run', () => {
    const { meta, records } = protocolOne(['lonca', 'claude-code/strong']);
    const f = runFigures(meta, records, { resamples: 20 }).arms[0]!;
    expect(f.humanEffort).toMatchObject({ measured: false, perAttempt: null, share: null });
  });
});

describe('protocol 1 runs', () => {
  it('still load for report, with the old names as baselines, under a first-line banner, and never public (abuse case)', () => {
    // Arrange
    const { meta, records } = protocolOne(['lonca', 'claude-code/strong', 'claude-code/naive']);
    // Act
    const fig = runFigures(meta, records, { resamples: 50 });
    // Assert
    expect(fig.protocol).toBe(1);
    expect(fig.lift.map((l) => [l.baseline, l.role])).toEqual([
      ['claude-code/strong', 'legacy'],
      ['claude-code/naive', 'legacy'],
    ]);
    expect(fig.public.publishable).toBe(false);
    expect(fig.public.reasons[0]).toBe('the run was made under protocol 1, superseded by protocol 4');
    const text = renderRun(painter('none'), fig);
    expect(text.split('\n')[0]).toMatch(/^! protocol 1, superseded: this run's arms and comparisons were made under an earlier protocol/);
    expect(renderRunHtml(fig)).toContain('data-flag="superseded"');
    // a run of the current protocol carries no banner
    const now = runFigures(publishable(['lonca', 'claude-code']).meta, publishable(['lonca', 'claude-code']).records, { resamples: 20 });
    expect(now.superseded).toBeNull();
    expect(renderRun(painter('none'), now)).not.toContain('superseded');
  });
});

describe('protocol 2 runs', () => {
  it('carry the same first-line banner, are never public, and are not compared with the current protocol (abuse case)', () => {
    // Arrange: a run as protocol 2 stored it (the person's own gh on the Claude Code arms' PATH)
    const r = publishable(['lonca', 'claude-code']);
    const two = { ...r.meta, provenance: { ...r.meta.provenance!, protocol: 2 } };
    // Act
    const fig = runFigures(two, r.records, { resamples: 20 });
    // Assert
    expect(fig.protocol).toBe(2);
    expect(fig.superseded).toMatch(/^protocol 2, superseded: this run's arms and comparisons were made under an earlier protocol \(protocol 4 is current/);
    expect(renderRun(painter('none'), fig).split('\n')[0]).toMatch(/^! protocol 2, superseded/);
    expect(fig.public.reasons[0]).toBe('the run was made under protocol 2, superseded by protocol 4');
    // human effort is measured from protocol 2 on
    expect(fig.arms[0]!.humanEffort.measured).toBe(true);
    const side = (meta: RunMeta) => ({ meta, records: r.records, arm: 'lonca' });
    expect(() => compareRuns(side(two), side(publishable(['lonca', 'claude-code']).meta), { margin: 10, resamples: 50 })).toThrow(/the protocols differ \(run-a: protocol 2; run-a: protocol 4\)/);
  });
});

describe('compare across protocols', () => {
  it('refuses runs of different protocols; --force compares them flagged and without a verdict (abuse case)', () => {
    // Arrange
    const a = protocolOne(['lonca']);
    const b = publishable(['lonca']);
    const side = (r: typeof a) => ({ meta: r.meta, records: r.records, arm: 'lonca' });
    // Act and assert
    expect(() => compareRuns(side(a), side(b), { margin: 10, resamples: 50 })).toThrow(/the protocols differ \(run-a: protocol 1; run-a: protocol 4\)/);
    const c = compareRuns(side(a), side(b), { margin: 10, resamples: 50, force: true });
    expect(c.forced).toContain('the protocols differ (run-a: protocol 1; run-a: protocol 4)');
    expect(c.paired.descriptive).toBe(true);
    expect(c.paired.reasons.join(' ')).toMatch(/forced across a difference: the protocols differ/);
    expect(renderComparison(painter('none'), c)).toMatch(/FORCED: the protocols differ/);
    expect(renderComparisonHtml(c)).toContain('data-flag="superseded"');
  });

  it('refuses two runs of the current protocol whose standing reply, limit or facts format differ (abuse case)', () => {
    const a = publishable(['lonca']);
    const b = publishable(['lonca']);
    const doctored = { ...b.meta, provenance: { ...b.meta.provenance!, protocolHash: '0'.repeat(64) } };
    expect(() => compareRuns({ ...a, arm: 'lonca' }, { meta: doctored, records: b.records, arm: 'lonca' }, { margin: 10, resamples: 50 })).toThrow(
      /the protocol's standing reply, reply limit or repository facts differ/,
    );
    expect(() => compareRuns({ ...a, arm: 'lonca' }, { ...b, arm: 'lonca' }, { margin: 10, resamples: 50 })).not.toThrow();
  });
});
