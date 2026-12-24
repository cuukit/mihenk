import { describe, expect, it } from 'vitest';
import { armProblem, makeAdapters } from '../src/adapters/registry.js';
import { attemptRows, compareRuns, runFigures } from '../src/figures/index.js';
import { mergeBatchFigures } from '../src/figures/merge-batch.js';
import { armName, HANDOVER_NOTE, headlineBaseline } from '../src/figures/names.js';
import type { MergeBatchRecord } from '../src/merge/run.js';
import { loadPrices } from '../src/models/prices.js';
import type { PersonReport } from '../src/person/person.js';
import { renderComparisonHtml } from '../src/report/html/compare.js';
import { renderRunHtml } from '../src/report/html/run.js';
import { givenLine, renderMergeBatch, renderMergeBatchHtml } from '../src/report/merge-batch.js';
import { renderComparison, renderRun } from '../src/report/terminal.js';
import type { AttemptRecord, RunMeta, TaskMeta } from '../src/runner/types.js';
import { painter } from '../src/ui/ansi.js';
import { fakeMeta, fakeRecord } from './helpers/env.js';

/* What the arms are called, which of them the headline is read against, and what a run made before vibe coding still says. */

const none = painter('none');
const BOOT = { resamples: 50 };
const tags = { complexity: 'low', area: 'frontend', kind: 'feature' } as const;
const task = (): TaskMeta => ({ hash: 'h', set: 'heldout', expect: 'solved', fixture: 'f', tags, budget: { minutes: 10 }, track: 'real', sealed: true });
const ids = Array.from({ length: 20 }, (_, i) => `h${i}`);
const VERSIONS = { lonca: { lonca: '12.6.0', claude: '2.3.1' }, 'claude-code': { claude: '2.3.1' }, 'claude-code/vibe': { claude: '2.3.1' }, 'claude-code/prompted': { claude: '2.3.1' } };

/** Two messages and three looks per attempt; $2 at the price the record carries. */
const PERSON: PersonReport & { costUsd: number | null } = {
  rules: 1, hash: 'h', model: 'claude-sonnet-5-5', effort: 'medium', limit: 5, messages: 2, looks: 3, usage: [{ model: 'claude-sonnet-5-5', input: 1_000_000, output: 0, cacheCreate: 0, cacheRead: 0 }],
  ms: 1, log: [], ends: [{ about: 'x', content: true, stop: 'content' }], sandbox: { kind: 'none', reason: 'test' }, costUsd: 2,
};
const said = { question: 'Done.', answer: 'The page still says "Hello".' };

function runOf(arms: string[], over: Partial<RunMeta> = {}): { meta: RunMeta; records: AttemptRecord[] } {
  const meta = fakeMeta({
    arms, versions: { mihenk: '0', node: 'v22', git: 'g', openssl: 'o', arms: Object.fromEntries(arms.map((a) => [a, VERSIONS[a as keyof typeof VERSIONS] ?? {}])) },
    taskset: { version: '1', fingerprint: 'fp', tasks: Object.fromEntries(ids.map((id) => [id, task()])) },
    plan: ids.flatMap((t) => arms.map((arm) => ({ task: t, arm, n: 1 }))), ...over,
  });
  const records = meta.plan.map((p) =>
    fakeRecord({ task: p.task, arm: p.arm, n: 1, outcome: 'solved', costUsd: 0.5, details: { profile: { kind: 'dedicated' }, mayAsk: true }, ...(p.arm === 'claude-code/vibe' ? { person: PERSON, replies: [said, said], neededMs: 720_000 } : { neededMs: 0 }) }),
  );
  return { meta, records };
}

function mergeRun(arms: string[]): { meta: RunMeta; records: MergeBatchRecord[] } {
  const meta = fakeMeta({ arms, versions: { ...fakeMeta().versions, arms: Object.fromEntries(arms.map((a) => [a, VERSIONS[a as keyof typeof VERSIONS] ?? {}])) }, mergeBatch: { mergeRules: 3, name: 'mb', tasks: ['a', 'b'], budget: { minutes: 5 } } });
  const records = arms.map((arm) => {
    const vibe = arm === 'claude-code/vibe';
    return {
      schema: 1, mergeRules: 3, protocol: 4, mergeBatch: 'mb', arm, repeat: 1, tasks: ['a', 'b'], reference: null, headline: true, status: 'finished', startedAt: '', endedAt: '', endedBy: 'tool-stopped', budget: { minutes: 5 }, perTask: [], n: 2, solvedOnMain: 1,
      mainGreen: true, merged: 1, leftOpen: 0, undelivered: 1, wallMs: 1000, personActions: { replies: vibe ? 2 : 0, personOnlyOpen: 0, ...(vibe ? { looks: 3 } : {}) }, ...(vibe ? { person: PERSON } : {}), cost: { totalUsd: 1, sharedUsd: 1, perSolvedUsd: 1 },
      conflictsMet: { prs: 0, merged: 0 }, refusedPushes: 0, foreignOnMain: [], worldTampered: [], unassignedPrs: [], mergeOrder: [], mainSha: null, toolVersion: null,
    } satisfies MergeBatchRecord;
  });
  return { meta, records };
}

/** Everything a person or a program reads of a run: the report, its page and JSON, a comparison of it, and a merge batch of the same arms. */
function outputs(arms: string[]): Record<string, string> {
  const a = runOf(arms);
  const fig = runFigures(a.meta, a.records, BOOT);
  const cmp = compareRuns({ ...a, arm: arms[0]! }, { ...runOf(arms, { id: 'run-b' }), arm: arms.at(-1)! }, { margin: 10, ...BOOT });
  const m = mergeRun(arms);
  const mf = mergeBatchFigures(m.meta, m.records);
  return {
    terminal: renderRun(none, fig), page: renderRunHtml(fig), json: JSON.stringify(fig), compare: renderComparison(none, cmp), comparePage: renderComparisonHtml(cmp), compareJson: JSON.stringify(cmp),
    merge: renderMergeBatch(none, mf), mergePage: renderMergeBatchHtml(mf), mergeJson: JSON.stringify(mf),
  };
}

describe('the names of the arms', () => {
  it('names Lonca with the version the run measured, and each Claude side by what a person did in it', async () => {
    expect(armName('lonca', { lonca: '12.6.0' })).toBe('Lonca 12.6.0 + Claude');
    expect(armName('lonca')).toBe('Lonca + Claude');
    expect(armName('claude-code/vibe', { claude: '2.3.1' })).toBe('Claude vibe coding');
    expect(armName('claude-code')).toBe('Claude, one hand-over');
    expect(armName('claude-code/prompted')).toBe('claude-code/prompted');
    expect(armProblem('claude-code/vibe')).toBeNull();
    expect(makeAdapters(['claude-code/vibe'], await loadPrices()).get('claude-code/vibe')!.arm).toBe('claude-code/vibe');
  });

  it('are what every report and comparison shows; the id stays in the JSON and once beside the name', () => {
    const o = outputs(['lonca', 'claude-code/vibe', 'claude-code']);
    for (const k of ['terminal', 'page', 'merge', 'mergePage'] as const) for (const name of ['Lonca 12.6.0 + Claude', 'Claude vibe coding', 'Claude, one hand-over']) expect(o[k], k).toContain(name);
    expect(o.terminal).toContain('Lonca 12.6.0 + Claude − Claude vibe coding');
    expect(o.terminal!.match(/claude-code\/vibe/g)).toHaveLength(1);
    expect(o.compare).toContain('A run-a Lonca 12.6.0 + Claude  →  B run-b Claude, one hand-over');
    expect(o.comparePage).toContain('Lonca 12.6.0 + Claude');
    expect(o.merge).toContain('headline: Lonca 12.6.0 + Claude against Claude vibe coding;');
    expect(JSON.parse(o.json!).arms.map((a: { arm: string }) => a.arm)).toEqual(['lonca', 'claude-code/vibe', 'claude-code']);
  });
});

describe('the headline baseline', () => {
  it('is vibe coding where the run holds it, and the one hand-over is then a reference that makes no public figure', () => {
    const { meta, records } = runOf(['lonca', 'claude-code/vibe', 'claude-code']);
    const fig = runFigures(meta, records, BOOT);
    expect(headlineBaseline(meta.arms)).toBe('claude-code/vibe');
    expect(fig.headline).toBe('lonca');
    expect(fig.lift.map((l) => [l.baseline, l.role, l.public.publishable])).toEqual([['claude-code/vibe', 'headline', true], ['claude-code', 'reference', false]]);
    expect(fig.lift[1]!.label).toBe(`reference: ${HANDOVER_NOTE}`);
    expect(fig.lift[1]!.public.reasons.join()).toContain('only the pair against Claude vibe coding makes a public figure');
    expect(fig.public).toEqual({ publishable: true, reasons: [] });
    expect(fig.ceiling).toMatchObject({ baseline: 'claude-code/vibe', name: 'Claude vibe coding' });
    const m = mergeRun(meta.arms);
    const mf = mergeBatchFigures(m.meta, m.records);
    expect(mf.headline).toEqual(['lonca', 'claude-code/vibe']);
    expect(mf.arms[2]).toMatchObject({ headline: false, reference: HANDOVER_NOTE });
  });

  it('a run made before vibe coding keeps its baseline and its figures, and is told of vibe coding nowhere (abuse case)', () => {
    for (const arms of [['lonca', 'claude-code'], ['lonca', 'claude-code', 'claude-code/prompted'], ['lonca', 'claude-code/prompted'], ['lonca']]) {
      for (const [where, text] of Object.entries(outputs(arms))) expect(/vibe|simulated|plays the person|looks? at the running app/i.exec(text)?.[0], `${arms.join()} ${where}`).toBeUndefined();
    }
    const { meta, records } = runOf(['lonca', 'claude-code']);
    const fig = runFigures(meta, records, BOOT);
    expect(fig.lift.map((l) => [l.baseline, l.role, l.label, l.public.publishable])).toEqual([['claude-code', 'headline', null, true]]);
    expect(fig.arms[1]).toMatchObject({ role: 'headline baseline', label: null, person: null });
    const m = mergeRun(meta.arms);
    expect(mergeBatchFigures(m.meta, m.records)).toMatchObject({ headline: ['lonca', 'claude-code'], arms: [{ person: null }, { reference: null, headline: true, person: null }] });
  });
});

describe('what a person did, and what playing them cost', () => {
  it('counts messages and looks by one definition for every arm, beside every score', () => {
    const { meta, records } = runOf(['lonca', 'claude-code/vibe', 'claude-code']);
    // Lonca asked twice on one task and got the standing reply, and stopped with a question on another
    const answered = records.map((r) => (r.arm !== 'lonca' ? r : r.task === 'h0' ? { ...r, replies: [said, said], neededMs: 1_200_000 } : r.task === 'h1' ? { ...r, outcome: 'asked' as const, claim: 'asked' as const } : r));
    const fig = runFigures(meta, answered, BOOT);
    expect(fig.arms.map((a) => a.humanEffort)).toMatchObject([
      { attempts: 20, replies: 2, looks: 0, waiting: 1, withReply: 1 },
      { attempts: 20, replies: 40, looks: 60, waiting: 0, perAttempt: 2, looksPerAttempt: 3 },
      { attempts: 20, replies: 0, looks: 0, waiting: 0 },
    ]);
    const text = renderRun(none, fig);
    expect(text.match(/^ {2}person effort {2}/gm)).toHaveLength(3);
    expect(text).toContain('0.10 messages and 0.00 looks at the app per scoring attempt after the hand-over · a person was needed for 1.0m (mean, from the hand-over to the last thing they had to do) · 1/20 attempts needed a message (5%) · 1 question left waiting for them · effort, not failure');
    expect(text).toContain('2.00 messages and 3.00 looks at the app per scoring attempt after the hand-over · a person was needed for 12.0m');
    expect(text).toContain('0.00 messages and 0.00 looks at the app per scoring attempt after the hand-over · a person was needed for 0s');
    expect(text).toMatch(/Time a person was needed per attempt {2}720\.0 s → 60\.0 s/);
    expect(renderRunHtml(fig).match(/data-figure="human-effort"/g)).toHaveLength(3);
    expect(fig.lift.map((l) => l.conditions.warnings.filter((w) => /person/.test(w)))).toEqual([['Only A had a person who looked at the app and wrote to the agent. Read person effort beside the difference.'], []]);
    // the pair says it too, with no message on Lonca's side counted as solved without help
    expect(text).toMatch(/Messages from the person per attempt {2}2\.00 → 0\.10/);
    expect(text).toMatch(/Times the person looked at the app per attempt {2}3\.00 → 0\.00/);
    expect(text).toMatch(/Solved with no message from the person {2}0\.0% → 90\.0%/);
  });

  it('the cost of playing the person is a line of its own and in no cost of the arm (abuse case)', () => {
    const { meta, records } = runOf(['lonca', 'claude-code/vibe']);
    const tried = records.map((r) => (r.arm === 'claude-code/vibe' && r.task === 'h0' ? { ...r, infraTries: [{ reason: 'x', costUsd: 0.5, personCostUsd: 2 }] } : r));
    const fig = runFigures(meta, tried, BOOT);
    const vibe = fig.arms[1]!;
    expect(vibe.person).toEqual({ model: 'claude-sonnet-5-5', effort: 'medium', limit: 5, attempts: 20, talks: 20, content: 20, total: 42, perAttempt: 2.1, unknownAttempts: 0 });
    expect(vibe.cost.scoring).toMatchObject({ total: 10, perAttempt: 0.5, perSolvedTask: 0.5 });
    expect(vibe.cost.all.total).toBe(10.5);
    expect(JSON.stringify([vibe.usage, fig.models.ran, fig.models.stray])).not.toContain('sonnet');
    expect(fig.arms[0]!.person).toBeNull();
    const text = renderRun(none, fig);
    expect(text.match(/^ {2}person's cost .*$/gm)).toEqual(["  person's cost  played by claude-sonnet-5-5 (medium), at most 5 messages an issue, content at the end of 20 of 20 talks: $2.10 per attempt · $42.00 in 20 attempts · Mihenk's cost of playing them, in no figure of the arm's"]);
    expect(renderRunHtml(fig).match(/data-figure="person-cost"/g)).toHaveLength(1);
    expect(renderRunHtml(fig)).toContain('hangs or crashes is what the person sees, never infra');
    // a merge batch keeps them apart in the same way
    const m = mergeRun(meta.arms);
    const mf = mergeBatchFigures(m.meta, m.records);
    expect(mf.arms[1]).toMatchObject({ person: { costUsd: [2] }, figures: { costUsd: { values: [1] }, personReplies: { values: [2] }, personLooks: { values: [3] } } });
    expect(mf.arms[0]!.figures.personLooks.values).toEqual([0]);
    expect(renderMergeBatch(none, mf)).toContain("the person: played by claude-sonnet-5-5 (medium), at most 5 messages an issue, content at the end of 1 of 1 talks: $2.00 · Mihenk's cost");
    expect(renderMergeBatchHtml(mf).match(/data-figure="person-cost"/g)).toHaveLength(1);
  });

  it('a merge batch says what each side was given and when, as measured, and that nobody looked for the one handed over once', () => {
    const { meta, records } = mergeRun(['lonca', 'claude-code/vibe']);
    const [lonca, vibe] = records;
    Object.assign(lonca!.personActions, { neededMs: 0, handOvers: [{ atMs: 0, issues: ['a', 'b'] }] });
    Object.assign(vibe!.personActions, { neededMs: 1_800_000, handOvers: [{ atMs: 0, issues: ['a'] }, { atMs: 600_000, issues: ['b'] }] });
    vibe!.person = { ...PERSON, log: [{ about: 'main', looked: true }] as never };
    const fig = mergeBatchFigures(meta, records);
    expect(fig.arms.map((a) => [a.figures.personNeededMs.values, a.figures.handOvers.values])).toEqual([[[0], [1]], [[1_800_000], [2]]]);
    expect(fig.arms.map(givenLine)).toEqual([
      '2 issues at once, at t0; nobody looked at the app',
      "2 hand-overs one after another, 1 at t0, 1 at t0 + 10.0m; the next one given when the person was done with the one before, and counted as a hand-over, not as a message; the person looked at the app after every stop, off the tool's clock, and once more at the final main after the last issue",
    ]);
    const [text, page] = [renderMergeBatch(none, fig), renderMergeBatchHtml(fig)];
    for (const o of [text, page]) {
      expect(o).toContain('given as each side says below');
      expect(o).not.toContain('at t0:');
      expect(o).not.toContain('handed over once');
      expect(o).toContain('person effort: how long a person was needed, from t0 to the last thing they had to do (looks included)');
    }
    expect(text).toContain('30.0m');
    expect(page.match(/data-figure="given"/g)).toHaveLength(2);
    // a look at main that never took place is not claimed
    vibe!.person = PERSON;
    expect(givenLine(mergeBatchFigures(meta, records).arms[1]!)).toContain('once more at the final main in 0 of 1 repeats');
  });

  it('an earlier merge batch says "not recorded" where nobody wrote it down, and 0 only where nobody was asked anything (abuse case)', () => {
    const { meta, records } = mergeRun(['lonca', 'claude-code']);
    records[0]!.personActions.replies = 2;
    const fig = mergeBatchFigures(meta, records);
    expect(fig.arms.map((a) => a.figures.personNeededMs.values)).toEqual([[null], [0]]);
    expect(fig.arms.map((a) => [a.figures.handOvers.values, a.given])).toEqual([[[null], []], [[null], []]]);
    // nor is a mean made of the repeats left, which are zeros by that very rule
    const three = mergeBatchFigures(meta, [1, 2, 3, 4].map((repeat) => ({ ...records[0]!, repeat, personActions: { replies: repeat === 1 ? 2 : 0, personOnlyOpen: 0 } })));
    expect(three.arms[0]!.figures.personNeededMs).toEqual({ values: [null, 0, 0, 0], mean: null, interval: null });
    const text = renderMergeBatch(none, fig);
    expect(text).toMatch(/how long a person was needed[^\n]*: not recorded/);
    expect(text).toMatch(/times they handed issues over[^\n]*: not recorded/);
    expect(text).toContain('handed over at t0: a, b');
  });

  it("shows the tool's own time with the looks out of it, and the wall time only for a run that did not record it", () => {
    const { meta, records } = runOf(['lonca', 'claude-code/vibe']);
    const old = runFigures(meta, records, BOOT);
    expect(old.arms[1]!.toolMs).toEqual({ median: 1000, from: 'wall' });
    expect(renderRun(none, old)).toContain('time  1s median wall time (this machine only)');
    expect(renderRunHtml(old)).toContain('Median wall time');
    const now = runFigures(meta, records.map((r) => ({ ...r, wallMs: 900_000, toolMs: 60_000 })), BOOT);
    expect(now.arms[1]!.toolMs).toEqual({ median: 60_000, from: 'tool' });
    expect(renderRun(none, now)).toContain("time  1.0m median tool time: preparation, grading and a person's looks not in it (this machine only)");
    const page = renderRunHtml(now);
    expect(page).toContain('Median tool time');
    expect(page).not.toMatch(/median wall|15\.0 min/i);
    expect(attemptRows({ ...meta, taskset: { ...meta.taskset, tasks: {} } }, [{ toolMs: 60_000 }, {}].map((o) => fakeRecord({ task: 'a', n: 1, outcome: 'solved', wallMs: 900_000, ...o }))).map((r) => [r.wallMs, r.toolMs])).toEqual([[900_000, 60_000], [900_000, null]]);
    const half = runFigures(meta, records.map((r, i) => (i < 2 ? { ...r, toolMs: 500 } : r)), BOOT);
    expect(half.arms[0]!.toolMs.from).toBe('mixed');
    expect(renderRun(none, half)).toContain('median tool time, or wall time for the attempts that did not record it');
  });
});
