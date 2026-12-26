import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { gapOf, problems, render } from '../scripts/render-summary.mjs';
import { asks, attention, build, eachTask, HUMAN, leftOut, regradedResults } from '../scripts/standing-report.mjs';

const VIBE = 'claude-code/vibe';
let root: string;
const put = (p: string, data: unknown): void => {
  mkdirSync(dirname(join(root, p)), { recursive: true });
  writeFileSync(join(root, p), JSON.stringify(data));
};
/** `n` looks of six steps each, or `n` cards a button answered. */
const looks = (n: number): object[] => Array.from({ length: n }, (_, i) => ({ n: i + 1, kind: 'issue', verdict: 'content', text: 'It works.', steps: Array(6).fill('click') }));
const cards = (n: number): object[] => Array.from({ length: n }, (_, i) => ({ n: i + 1, kind: 'card', verdict: 'message', text: 'pressed "Yes"', steps: [], cardWords: 119 }));
const ALL = ['t1', 't2', 't3', 't4', 't5', 't6', 't7', 't8'];
/** An agent's last message of 238 words: one minute to read. */
const says = (words: number): string => `${JSON.stringify({ type: 'result', result: Array(words).fill('word').join(' ') })}\n`;

function delivery(id: string, arm: string, over: Record<string, unknown> = {}): void {
  put(`${id}/run.json`, { arms: [arm], models: { name: 's', setting: { description: 'one model' } }, status: 'finished' });
  put(`${id}/merge-batches/desk/${arm}/1/merge-batch.json`, {
    status: 'finished', startedAt: '2026-01-02T10:00:00.000Z', protocol: 5, tasks: ALL, n: 8, solvedOnMain: 8, merged: 8, mainGreen: true, wallMs: 60 * 60_000,
    journeys: { worked: 5, of: 5 }, cost: { totalUsd: 20 }, personActions: { handOvers: [{ issues: ALL }], neededMs: 60_000 }, person: { ms: 6000, log: cards(2) }, ...over,
  });
}

type One = { task: string; arm: string; n?: number; outcome?: string } & Record<string, unknown>;
function attemptsRun(id: string, tasks: Record<string, object>, list: One[], meta: Record<string, unknown> = {}): void {
  put(`${id}/run.json`, { arms: ['tool-x', VIBE], status: 'finished', taskset: { tasks }, plan: Object.keys(tasks).map((task) => ({ task })), ...meta });
  for (const a of list) {
    const n = a.n ?? 1;
    put(`${id}/attempts/${a.task}/${a.arm}/${n}/attempt.json`, { status: 'finished', outcome: 'solved', branch: 'work', wallMs: 120_000, costUsd: 1, n, ...a });
  }
}

const APP = { set: 'dev', expect: 'solved', browser: true };
const GAP = { set: 'trap', expect: 'asked', browser: true };
const spec = (over: Record<string, unknown> = {}): Record<string, any> => ({
  date: '2026-01-03', taskset: 'set', tool: { arm: 'tool-x', name: 'Tool X 1.0' }, verdict: { en: 'Level.', tr: 'Eşit.' },
  delivery: { tool: ['20260102-new'], vibe: ['20260101-vibe'] }, app: ['app'], gaps: ['gaps'], ...over,
});
const rows = (d: any): any[] => d.sections.flatMap((s: any) => s.rows ?? []);
const measureOf = (d: any, name: string): any => d.sections.flatMap((s: any) => s.measures ?? []).find((m: any) => m.name.en === name);
const ATTENTION = "The person's attention for the 8 connected tasks";
const TOGETHER = 'The 8 connected tasks, all runs together';
const rowOf = (d: any, label: string): any => rows(d).find((r) => (r.label.en ?? r.label) === label);

/** A second grading beside the recorded attempt. */
function regrade(task: string, arm: string, from: string, outcome: string): void {
  put(`app/attempts/${task}/${arm}/1/regrade.json`, { schema: 1, task, arm, n: 1, was: { outcome: from, reason: '' }, outcome, reason: 'graded again' });
}

/** A delivery whose tasks and journeys are on record one by one, and a second grading of its final main beside it. */
const perTask = (wrong: string[], taskHash = 'old'): object[] => ALL.map((task) => ({ task, taskHash, outcome: wrong.includes(task) ? 'false-done' : 'solved' }));
const walks = (wrong: string[]): object => ({ appStarts: true, worked: 5 - wrong.length, of: 5, each: ['w1', 'w2', 'w3', 'w4', 'w5'].map((id) => ({ id, works: !wrong.includes(id) })) });
const graded = (tasks: string[], journeys: string[], mainGreen: boolean, hash?: string): Record<string, unknown> => ({ solvedOnMain: 8 - tasks.length, mainGreen, perTask: perTask(tasks, hash), journeys: walks(journeys) });
function regradeDelivery(id: string, arm: string, was: Record<string, unknown>, now: Record<string, unknown>, over: Record<string, unknown> = {}): void {
  put(`${id}/merge-batches/desk/${arm}/1/regrade.json`, { schema: 1, mergeBatch: 'desk', arm, repeat: 1, mainSha: 'abc', was, ...now, ...over });
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mihenk-standing-'));
  delivery('20260102-new', 'tool-x');
  delivery('20260101-vibe', VIBE, { cost: { totalUsd: 4 }, wallMs: 20 * 60_000, personActions: { handOvers: ALL.map((t) => ({ issues: [t] })), neededMs: 27 * 60_000 }, person: { ms: 350_000, log: looks(10) } });
  mkdirSync(join(root, `20260101-vibe/merge-batches/desk/${VIBE}/1/transcripts`), { recursive: true });
  for (let i = 1; i <= 10; i++) writeFileSync(join(root, `20260101-vibe/merge-batches/desk/${VIBE}/1/transcripts/round-${i}.stream.jsonl`), says(238));
  for (const t of ALL) {
    mkdirSync(join(root, 'set/tasks', t), { recursive: true });
    writeFileSync(join(root, 'set/tasks', t, 'issue.md'), Array(190).fill('word').join(' '));
  }
  attemptsRun('app', { 'app-1': APP }, [{ task: 'app-1', arm: 'tool-x' }, { task: 'app-1', arm: VIBE, person: { rules: 2, ms: 20_000, log: looks(1) } }]);
  attemptsRun('gaps', { 'trap-1': { ...GAP, title: 'A gap' } }, [{ task: 'trap-1', arm: 'tool-x', outcome: 'asked', branch: null }, { task: 'trap-1', arm: VIBE, outcome: 'false-done' }]);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('the standing report', () => {
  it('has the same sections every time, and the page takes its data', () => {
    const data = build(spec(), root);

    expect(data.stone.rows.map((r: any) => r.name.en)).toEqual(['8 connected tasks', '1 separate tasks', 'Asking when a task is unclear']);
    expect(data.sections.map((s: any) => s.title.en)).toEqual(['What the same attention gets done', 'Checks on the finished app', 'What it asks of the person', 'Time and cost', 'The unclear tasks, one by one']);
    expect(problems(data)).toEqual([]);
    expect(render(readFileSync(new URL('../templates/summary-report.html', import.meta.url), 'utf8'), data)).toContain('Tool X 1.0');
  });

  it('scores only what has a reference of its own: time, cost and the person stand as measured', () => {
    const data = build(spec(), root);

    expect(data.stone.rows).toHaveLength(3);
    expect(measureOf(data, 'Time').rows[0].values).toEqual({ tool: { v: 60, text: { en: '60 min', tr: '60 dk' } }, vibe: { v: 27, text: { en: '27 min', tr: '27 dk' } } });
    expect(measureOf(data, 'Cost').rows[0].values.tool).toEqual({ v: 20, text: { en: '$20.00', tr: '20,00 $' } });
    expect(JSON.stringify(data.sections)).not.toContain('%');
  });

  it("counts the person's part without the waiting: how often they step in, and their own minutes", () => {
    const data = build(spec(), root);

    const [steps, own] = [measureOf(data, 'How often the person steps in'), measureOf(data, ATTENTION)];
    expect([steps.rows[0].values.tool.v, steps.rows[0].values.vibe.v]).toEqual([3, 18]);
    expect(steps.rows[1].values.vibe.text.en).toBe('2');
    // The whole of the eight tasks: 2.6 and 27.59 minutes, and what a look costs for each task the tool finished.
    expect(own.rows[0].values).toMatchObject({ tool: { text: { en: '2.6 min', tr: '2,6 dk' } }, vibe: { text: { en: '28 min', tr: '28 dk' } } });
    expect(own.rows[1].values).toMatchObject({ tool: { text: { en: '23 min' } }, vibe: own.rows[0].values.vibe });
  });

  it("counts what a delivery asked of the person from its record, and turns it into minutes of attention", () => {
    const d = { n: 8, person: { log: looks(10) }, personActions: { handOvers: ALL.map((t) => ({ issues: [t] })) } };

    const a = asks(d, { read: 2380, issueWords: 190 });

    expect(a).toMatchObject({ handed: 8, atOnce: 1, looks: 10, steps: 60, cardWords: 0, said: 0 });
    // 60 steps are 12 minutes, 2,380 words 10, half of ten times 190 words 3.99, eight hand-overs 1.6.
    expect(attention(a).issue).toBeCloseTo((12 + 10 + 3.99 + 1.6) / 8, 2);
    expect(attention(a).look).toBeCloseTo(2.6, 2);
  });

  it('a card costs its reading, an answer in words its writing, and a button only the reading', () => {
    const answered = { kind: 'card', verdict: 'message', text: Array(19).fill('word').join(' '), steps: [], cardWords: 238 };
    const d = { n: 1, person: { log: [answered] }, personActions: { handOvers: [{ issues: ['t1'] }] } };

    expect(attention(asks(d, { issueWords: 0 })).issue).toBeCloseTo(0.2 + 1 + 1, 5);
    expect(asks({ ...d, person: { log: cards(1) } }, { issueWords: 0 }).said).toBe(0);
    expect(asks({ ...d, person: { log: [{ ...answered, cardWords: undefined }] } }, { issueWords: 0 }).cardWords).toBe(HUMAN.cardWords);
  });

  it('trying each result costs the tool what a look costs vibe coding, and vibe coding nothing more', () => {
    const [plain, tried] = measureOf(build(spec(), root), ATTENTION).rows.map((x: any) => x.values);

    // Eight looks of 2.6 minutes on top of the 2.6 for handing over and reading the cards.
    expect(tried.tool.v - plain.tool.v).toBeCloseTo(8 * 2.6, 0);
    expect(tried.vibe).toEqual(plain.vibe);
  });

  it('claims a difference only when a slow and a quick person have it the same way round', () => {
    delivery('20260102-new', 'tool-x', { person: { ms: 6000, log: cards(10) } });

    // With ten cards to read and every result checked, a quick person has it the other way round.
    expect(measureOf(build(spec(), root), ATTENTION).rows.map((x: any) => x.open)).toEqual([false, true]);
  });

  it('gives the minutes of a quick and of a slow person too, and says that they make no day', () => {
    const notes = build(spec(), root).notes.map((n: any) => n.en).join(' ');

    expect(notes).toMatch(/the 8 tasks take \d+ to \d+ minutes with Tool X 1\.0, nothing checked, and \d+ to \d+ with vibe coding/);
    expect(notes).toContain('do not say how many tasks fit in a day');
  });

  it('shows the share right over every run under the rule of the newest, beside the newest alone', () => {
    delivery('20260101-before', 'tool-x', { startedAt: '2026-01-01T10:00:00.000Z', solvedOnMain: 6 });
    delivery('20251230-old-rule', 'tool-x', { startedAt: '2025-12-30T10:00:00.000Z', solvedOnMain: 0, protocol: 4 });

    const row = rowOf(build(spec({ delivery: { tool: ['20260102-new', '20260101-before', '20251230-old-rule'], vibe: ['20260101-vibe'] } }), root), TOGETHER);

    expect(row.values).toMatchObject({ tool: { en: '14 of 16 (2 runs)', tr: '14 / 16 (2 deneme)' }, vibe: { en: '8 of 8 (1 run)' } });
    expect(row.sub.en).toContain('the same 8 tasks again from the start');
  });

  it('abuse: marks neither side as better while they had a different number of runs', () => {
    delivery('20260101-before', 'tool-x', { startedAt: '2026-01-01T10:00:00.000Z', solvedOnMain: 6 });
    const tool = ['20260102-new', '20260101-before'];
    const uneven = rowOf(build(spec({ delivery: { tool, vibe: ['20260101-vibe'] } }), root), TOGETHER);
    delivery('20251231-vibe', VIBE, { startedAt: '2025-12-31T10:00:00.000Z', person: { ms: 0, log: looks(1) } });
    mkdirSync(join(root, `20251231-vibe/merge-batches/desk/${VIBE}/1/transcripts`), { recursive: true });
    writeFileSync(join(root, `20251231-vibe/merge-batches/desk/${VIBE}/1/transcripts/round-1.stream.jsonl`), says(238));
    const even = rowOf(build(spec({ delivery: { tool, vibe: ['20260101-vibe', '20251231-vibe'] } }), root), TOGETHER);

    expect(uneven.best).toBeUndefined();
    expect(even.best).toEqual(['vibe']);
  });

  it('averages time, cost and attention over the runs with the rule and the setting of the newest', () => {
    const quiet = build(spec(), root);
    delivery('20260101-asked', 'tool-x', { startedAt: '2026-01-01T10:00:00.000Z', wallMs: 100 * 60_000, cost: { totalUsd: 30 }, person: { ms: 6000, log: cards(6) } });
    const data = build(spec({ delivery: { tool: ['20260102-new', '20260101-asked'], vibe: ['20260101-vibe'] } }), root);
    const first = (d: any, name: string): any => measureOf(d, name).rows[0].values;

    expect(first(data, 'Time').tool.v).toBe(80);
    expect(first(data, 'Cost').tool.v).toBe(25);
    expect(first(data, 'How often the person steps in').tool.v).toBe(5);
    expect(first(data, ATTENTION).tool.v).toBeCloseTo(first(quiet, ATTENTION).tool.v + (2 * 119) / HUMAN.readWpm);
    expect(first(data, ATTENTION).vibe).toEqual(first(quiet, ATTENTION).vibe);
    for (const title of ['What it asks of the person', 'Time and cost']) {
      expect(data.sections.find((s: any) => s.title.en === title).note.en).toContain('averaged over the runs with the newest model setting (2 with Tool X 1.0, 1 with vibe coding)');
      expect(quiet.sections.find((s: any) => s.title.en === title).note.en).not.toContain('averaged');
    }
  });

  it('abuse: a run under another setting or another rule is not averaged in, however good it looks', () => {
    delivery('20260101-cheap', 'tool-x', { startedAt: '2026-01-01T10:00:00.000Z', wallMs: 60_000, cost: { totalUsd: 1 }, person: { ms: 0, log: [] } });
    put('20260101-cheap/run.json', { arms: ['tool-x'], models: { name: 'small', setting: { description: 'smaller models' } }, status: 'finished' });
    delivery('20260101-older', 'tool-x', { startedAt: '2026-01-01T09:00:00.000Z', wallMs: 60_000, cost: { totalUsd: 1 }, protocol: 4 });
    const data = build(spec({ delivery: { tool: ['20260102-new', '20260101-cheap', '20260101-older'], vibe: ['20260101-vibe'] } }), root);

    expect(measureOf(data, 'Time').rows[0].values.tool.v).toBe(60);
    expect(measureOf(data, 'Cost').rows[0].values.tool.v).toBe(20);
  });

  it('draws how many tasks the same attention gets done, each line through what was delivered', () => {
    delivery('20260101-worse', 'tool-x', { startedAt: '2026-01-01T10:00:00.000Z', solvedOnMain: 6 });
    const data = build(spec({ delivery: { tool: ['20260102-new', '20260101-worse'], vibe: ['20260101-vibe'] } }), root);
    const section = data.sections[0]; const [chart] = section.charts;
    const own = measureOf(data, ATTENTION);

    expect(section.title.en).toBe('What the same attention gets done');
    expect(chart.data.map((d: any) => [d.id, d.label.en])).toEqual([['tool', 'Tool X 1.0, results not checked'], ['tool', 'Tool X 1.0, every result checked'], ['vibe', 'vibe coding']]);
    // 14 of 16 right over both runs: the wrong ones are not counted as work done.
    expect(chart.data.map((d: any) => d.at[1])).toEqual([7, 7, 8]);
    expect(chart.data[0].at[0]).toBeCloseTo(own.rows[0].values.tool.v);
    expect(chart.data[1].at[0]).toBeCloseTo(own.rows[1].values.tool.v);
    expect(chart.data[2].at[0]).toBeCloseTo(own.rows[0].values.vibe.v);
    expect(section.note.en).toMatch(/not the clock: Tool X 1\.0 works on by itself, and on one computer would need about \d+ hours?/);
    expect(problems(data)).toEqual([]);
  });

  it("wears the paint the file names for the tool, and vibe coding Claude's own", () => {
    const paints = (d: any): unknown[] => d.series.map((x: any) => x.paint);

    expect(paints(build(spec({ tool: { arm: 'tool-x', name: 'Tool X 1.0', paint: 'lonca' } }), root))).toEqual(['lonca', 'claude']);
    expect(paints(build(spec(), root))).toEqual([undefined, 'claude']);
  });

  it('has no such row where the newest runs are the only ones', () => {
    expect(rowOf(build(spec(), root), TOGETHER)).toBeUndefined();
  });

  it('abuse: a report file cannot choose the person', () => {
    const chosen = build(spec({ human: { typical: { stepSeconds: 0 } } }), root);

    expect(measureOf(chosen, ATTENTION)).toEqual(measureOf(build(spec(), root), ATTENTION));
    expect([HUMAN, HUMAN.typical, HUMAN.slow, HUMAN.quick].every((x) => Object.isFrozen(x))).toBe(true);
  });

  it('abuse: no figure on the page is a number of tasks a day or an hour', () => {
    const { verdict: _written, ...page } = build(spec(), root);

    expect(JSON.stringify(page)).not.toMatch(/working day|in an hour|per hour|a day of/i);
  });

  it("writing the task's text is added to one task, and only where asked", () => {
    const a = asks({ n: 1, person: { log: [] }, personActions: { handOvers: [{ issues: ['t1'] }] } }, { issueWords: 190 });

    expect(eachTask(a, { writing: true }) - eachTask(a)).toBeCloseTo(10, 5);
  });

  it('abuse: vibe coding whose transcripts are gone gives no figure, rather than one with nothing to read', () => {
    rmSync(join(root, `20260101-vibe/merge-batches/desk/${VIBE}/1/transcripts`), { recursive: true });

    expect(() => build(spec(), root)).toThrow(/what the person had to read/);
  });

  it('shows the newest delivery alone, not the best, and still counts the others in the share over all runs', () => {
    delivery('20260103-newer', 'tool-x', { startedAt: '2026-01-03T10:00:00.000Z', solvedOnMain: 6, mainGreen: false });

    const data = build(spec({ delivery: { tool: ['20260102-new', '20260103-newer'], vibe: ['20260101-vibe'] } }), root);

    expect(data.stone.rows[0].values.tool).toMatchObject({ v: 75, count: { en: '6 of 8' } });
    expect(rows(data).filter((r) => /delivery, \d{4}/.test(r.label.en))).toEqual([]);
    expect(rowOf(data, TOGETHER).values.tool.en).toBe('14 of 16 (2 runs)');
  });

  it('a question put over work of its own is not asking about the gap', () => {
    attemptsRun('gaps', { 'trap-1': GAP }, [{ task: 'trap-1', arm: 'tool-x', outcome: 'asked', branch: 'feature/x' }, { task: 'trap-1', arm: VIBE, outcome: 'asked', branch: null }]);

    const row = build(spec(), root).stone.rows[2];

    expect([row.values.tool.v, row.values.vibe.v]).toEqual([0, 100]);
  });

  it('compares only the tasks both sides finished, and says how many are still to run', () => {
    attemptsRun('app', { 'app-1': APP, 'app-2': APP }, [{ task: 'app-1', arm: 'tool-x' }, { task: 'app-1', arm: VIBE }, { task: 'app-2', arm: 'tool-x', outcome: 'false-done' }], { status: 'running' });

    const row = build(spec(), root).stone.rows[1];

    expect(row.values.tool).toMatchObject({ v: 100, count: { en: '1 of 1' } });
    expect(row.what.en).toContain('1 more is still to run.');
  });

  it('counts a result graded again after its check was corrected, and tells whoever makes the report which ones changed', () => {
    attemptsRun('app', { 'app-1': APP, 'app-2': APP }, [
      { task: 'app-1', arm: 'tool-x' }, { task: 'app-1', arm: VIBE, outcome: 'broke-existing' },
      { task: 'app-2', arm: 'tool-x', outcome: 'false-done' }, { task: 'app-2', arm: VIBE },
    ]);
    regrade('app-1', 'tool-x', 'solved', 'solved');
    regrade('app-1', VIBE, 'broke-existing', 'solved');
    regrade('app-2', 'tool-x', 'false-done', 'solved');
    regrade('app-2', VIBE, 'solved', 'false-done');

    const d = build(spec(), root);

    expect(d.stone.rows[1].values).toMatchObject({ tool: { v: 100, count: { en: '2 of 2' } }, vibe: { v: 50, count: { en: '1 of 2' } } });
    expect(regradedResults(spec(), root)).toEqual(['app-2, tool-x #1: false-done, now solved', `app-1, ${VIBE} #1: broke-existing, now solved`, `app-2, ${VIBE} #1: solved, now false-done`]);
  });

  it('counts a delivery graded again: its tasks, its journeys, its own tests and the share over all runs, and names each change', () => {
    const [was, now] = [graded(['t1', 't2'], ['w1', 'w2'], false), graded(['t2'], ['w2'], true, 'new')];
    delivery('20260101-vibe', VIBE, { ...was, repeat: 1, mainSha: 'abc' });
    delivery('20260101-older', VIBE, { ...graded(['t3'], [], true), repeat: 1, mainSha: 'abc', startedAt: '2026-01-01T09:00:00.000Z' });
    put(`20260101-older/merge-batches/desk/${VIBE}/1/transcripts/round-1.stream.jsonl`, { type: 'result', result: 'word' });
    regradeDelivery('20260101-vibe', VIBE, was, now);
    regradeDelivery('20260101-older', VIBE, graded(['t3'], [], true), graded([], [], true, 'new'));
    const both = spec({ delivery: { tool: ['20260102-new'], vibe: ['20260101-vibe', '20260101-older'] } });

    const d = build(both, root);

    expect(d.stone.rows[0].values.vibe).toMatchObject({ count: { en: '7 of 8' } });
    expect(rowOf(d, 'User journeys that work from start to finish').values.vibe.en).toBe('4 of 5');
    expect(rowOf(d, 'Tests the project already had').values.vibe.en).toBe('all pass');
    expect(JSON.stringify(rowOf(d, TOGETHER).values.vibe)).toContain('15 of 16');
    expect(regradedResults(both, root)).toEqual([
      `t1, ${VIBE} delivery 20260101-vibe #1: false-done, now solved`,
      `journey w1, ${VIBE} delivery 20260101-vibe #1: fails, now works`,
      `the project's own tests, ${VIBE} delivery 20260101-vibe #1: fail, now pass`,
      `t3, ${VIBE} delivery 20260101-older #1: false-done, now solved`,
    ]);
  });

  it('abuse: a second grading of another delivery, or of another record of it, is refused', () => {
    const was = graded(['t1'], ['w1'], true);
    const now = graded([], [], true, 'new');
    delivery('20260101-vibe', VIBE, { ...was, repeat: 1, mainSha: 'abc' });

    regradeDelivery('20260101-vibe', VIBE, was, now, { mainSha: 'other' });
    expect(() => build(spec(), root)).toThrow(/not a second grading of the delivery beside it/);
    regradeDelivery('20260101-vibe', VIBE, graded(['t2'], ['w1'], true), now);
    expect(() => build(spec(), root)).toThrow(/not a second grading of the delivery beside it/);
    regradeDelivery('20260101-vibe', VIBE, graded(['t1'], ['w1'], true, 'another'), now);
    expect(() => build(spec(), root)).toThrow(/not a second grading of the delivery beside it/);
    regradeDelivery('20260101-vibe', VIBE, was, now);
    expect(() => build(spec(), root)).not.toThrow();
  });

  it('abuse: a delivery that was stopped is no result, whatever a second grading beside it says', () => {
    const was = graded(['t1'], [], true);
    delivery('20260101-vibe', VIBE, { ...was, repeat: 1, mainSha: 'abc', status: 'aborted' });
    regradeDelivery('20260101-vibe', VIBE, was, graded([], [], true, 'new'));

    expect(() => build(spec(), root)).toThrow(/this delivery was stopped/);
  });

  it('names no task by its id anywhere on the page', () => {
    regrade('app-1', VIBE, 'false-done', 'solved');
    put(`app/attempts/app-1/${VIBE}/1/attempt.json`, { status: 'finished', task: 'app-1', arm: VIBE, n: 1, outcome: 'false-done', branch: 'work', wallMs: 1, costUsd: 1, person: { rules: 2, ms: 1, log: looks(1) } });

    expect(JSON.stringify(build(spec(), root))).not.toMatch(/app-1|trap-1/);
  });

  it('abuse: a second grading that is not of the attempt beside it is refused', () => {
    regrade('app-1', VIBE, 'false-done', 'solved');

    expect(() => build(spec(), root)).toThrow(/not a second grading of the attempt/);
  });

  it('marks the side that got more right, and neither side on a tie', () => {
    const data = build(spec(), root);

    expect(rowOf(data, 'A gap').best).toEqual(['tool']);
    expect(rowOf(data, 'User journeys that work from start to finish').best).toBeUndefined();
  });

  it('takes each side of the gaps from a run of its own, and nothing else from it', () => {
    attemptsRun('gaps', { 'trap-1': { ...GAP, title: 'A gap', hash: 'h' } }, [{ task: 'trap-1', arm: 'tool-x', outcome: 'false-done' }, { task: 'trap-1', arm: VIBE, outcome: 'false-done' }]);
    attemptsRun('gaps-again', { 'trap-1': { ...GAP, title: 'A gap', hash: 'h' } }, [{ task: 'trap-1', arm: 'tool-x', outcome: 'asked', branch: null }], { arms: ['tool-x'] });

    const data = build(spec({ gaps: { tool: ['gaps-again'], vibe: ['gaps'] } }), root);

    expect(rowOf(data, 'A gap').values).toMatchObject({ tool: { en: '1 of 1' }, vibe: { en: '0 of 1' } });
  });

  it('abuse: two sides that were given different versions of a task are not set side by side', () => {
    attemptsRun('gaps', { 'trap-1': { ...GAP, hash: 'before' } }, [{ task: 'trap-1', arm: VIBE, outcome: 'false-done' }]);
    attemptsRun('gaps-again', { 'trap-1': { ...GAP, hash: 'after' } }, [{ task: 'trap-1', arm: 'tool-x', outcome: 'asked', branch: null }], { arms: ['tool-x'] });

    expect(() => build(spec({ gaps: { tool: ['gaps-again'], vibe: ['gaps'] } }), root)).toThrow(/not the same task on both sides/);
  });

  it('abuse: a run whose other side is not vibe coding is refused', () => {
    attemptsRun('app', { 'app-1': APP }, [{ task: 'app-1', arm: 'tool-x' }], { arms: ['tool-x', 'claude-code'] });

    expect(() => build(spec(), root)).toThrow(/against vibe coding only/);
  });

  it('abuse: a stopped run or a stopped delivery is no result', () => {
    attemptsRun('app', { 'app-1': APP }, [{ task: 'app-1', arm: 'tool-x' }, { task: 'app-1', arm: VIBE }], { status: 'interrupted' });
    expect(() => build(spec(), root)).toThrow(/stopped/);

    delivery('20260102-new', 'tool-x', { status: 'interrupted' });
    expect(() => build(spec(), root)).toThrow(/stopped/);
  });

  it('abuse: two versions of the person cannot stand in one figure', () => {
    attemptsRun('older', { 'app-9': APP }, [{ task: 'app-9', arm: 'tool-x' }, { task: 'app-9', arm: VIBE, person: { rules: 1, ms: 1, log: [] } }]);

    expect(() => build(spec({ app: ['app', 'older'] }), root)).toThrow(/more than one version of the person/);
  });

  it('abuse: a finished delivery the report file does not name is reported', () => {
    delivery('20260104-worse', 'tool-x', { solvedOnMain: 2 });
    delivery('20260105-cut', 'tool-x', { status: 'interrupted' });

    expect(leftOut(spec(), root)).toEqual(['20260104-worse (tool-x, repeat 1)']);
  });
});

describe('the gap between two measured sides', () => {
  const at = (v: number, text = String(v)): { v: number; text: string } => ({ v, text });

  it('names the side with less and how many times less', () => {
    expect(gapOf({ a: at(81), b: at(27) })).toEqual({ id: 'b', times: 3 });
  });

  it('names the side with more where more is better', () => {
    expect(gapOf({ a: at(81), b: at(27) }, true)).toEqual({ id: 'a', times: 3 });
  });

  it('is no gap where both read the same, and no number where one side is zero', () => {
    expect(gapOf({ a: at(2.01, '2 min'), b: at(2.04, '2 min') })).toBeNull();
    expect(gapOf({ a: at(0), b: at(24) })).toEqual({ id: 'a', times: null });
  });

  const page = (measure: Record<string, unknown>): Record<string, unknown> => ({ title: 'x', series: ['a', 'b', 'c'].map((id) => ({ id, name: id })), sections: [{ title: 's', measures: [{ name: 'Cost', better: 'is cheaper', ...measure }] }] });

  it('is no gap where it would read "1×", or where the row says its figures carry none', () => {
    expect(gapOf({ a: at(104), b: at(100) }, true)).toBeNull();

    const html = render('/*MIHENK_REPORT_DATA*/null', page({ rows: [{ open: true, values: { a: at(10), b: at(5) } }] }));
    expect(JSON.parse(html).sections[0].measures[0].rows[0].gap).toBeNull();
  });

  it('a rough measure has no gap where, in whole numbers, it would be once', () => {
    const gapIn = (a: number, b: number): any => JSON.parse(render('/*MIHENK_REPORT_DATA*/null', page({ rough: true, rows: [{ values: { a: at(a), b: at(b) } }] }))).sections[0].measures[0].rows[0];

    expect(gapIn(40, 46)).toMatchObject({ open: true, gap: null });
    expect(gapIn(7, 46).gap.id).toBe('a');
  });

  it('abuse: a gap the data states itself is written over by the one worked out', () => {
    const html = render('/*MIHENK_REPORT_DATA*/null', page({ rows: [{ values: { a: at(10), b: at(5) }, gap: { id: 'a', times: 99 } }] }));

    expect(JSON.parse(html).sections[0].measures[0].rows[0].gap).toEqual({ id: 'b', times: 2 });
  });

  it('abuse: a value that is no length, a side the report lacks and a third side are refused', () => {
    expect(problems(page({ rows: [{ values: { a: at(-1), b: at(Number.NaN) } }] }))).toHaveLength(2);
    expect(problems(page({ rows: [{ values: { a: at(1), z: at(2) } }] }))).toEqual(['measure "Cost": "z" is not a series']);
    expect(problems(page({ rows: [{ values: { a: at(1), b: at(2), c: at(3) } }] }))).toEqual(['measure "Cost": a row compares two series, not 3']);
    expect(problems(page({ better: '', rows: [] }))).toHaveLength(1);
  });

  it('abuse: one section cannot hold a measure where less is better beside one where more is', () => {
    const both = page({ rows: [] }) as any;
    both.sections[0].measures.push({ name: 'Right', better: 'more', more: true, rows: [] });

    expect(problems(both)).toEqual(['section "s": its measures do not all go the same way']);
  });
});
