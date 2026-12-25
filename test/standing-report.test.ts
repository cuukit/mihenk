import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { gapOf, problems, render } from '../scripts/render-summary.mjs';
import { build, leftOut, projection, TEAM } from '../scripts/standing-report.mjs';

const VIBE = 'claude-code/vibe';
let root: string;
const put = (p: string, data: unknown): void => {
  mkdirSync(dirname(join(root, p)), { recursive: true });
  writeFileSync(join(root, p), JSON.stringify(data));
};
const log = (n: number): object[] => Array.from({ length: n }, (_, i) => ({ n: i + 1 }));

function delivery(id: string, arm: string, over: Record<string, unknown> = {}): void {
  put(`${id}/run.json`, { arms: [arm], models: { name: 's', setting: { description: 'one model' } }, status: 'finished' });
  put(`${id}/merge-batches/desk/${arm}/1/merge-batch.json`, {
    status: 'finished', startedAt: '2026-01-02T10:00:00.000Z', n: 8, solvedOnMain: 8, merged: 8, mainGreen: true, wallMs: 60 * 60_000,
    journeys: { worked: 5, of: 5 }, cost: { totalUsd: 20 }, personActions: { handOvers: [{}], neededMs: 60_000 }, person: { ms: 6000, log: log(2) }, ...over,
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
  date: '2026-01-03', tool: { arm: 'tool-x', name: 'Tool X 1.0' }, verdict: { en: 'Level.', tr: 'Eşit.' },
  delivery: { tool: ['20260102-new'], vibe: ['20260101-vibe'] }, app: ['app'], gaps: ['gaps'], ...over,
});
const rows = (d: any): any[] => d.sections.flatMap((s: any) => s.rows ?? []);
const measureOf = (d: any, name: string): any => d.sections.flatMap((s: any) => s.measures ?? []).find((m: any) => m.name.en === name);
const rowOf = (d: any, label: string): any => rows(d).find((r) => (r.label.en ?? r.label) === label);

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'mihenk-standing-'));
  delivery('20260102-new', 'tool-x');
  delivery('20260101-vibe', VIBE, { cost: { totalUsd: 4 }, wallMs: 20 * 60_000, personActions: { handOvers: log(8), neededMs: 27 * 60_000 }, person: { ms: 350_000, log: log(10) } });
  attemptsRun('app', { 'app-1': APP }, [{ task: 'app-1', arm: 'tool-x' }, { task: 'app-1', arm: VIBE, person: { rules: 2, ms: 20_000, log: log(1) } }]);
  attemptsRun('gaps', { 'trap-1': { ...GAP, title: 'A gap' } }, [{ task: 'trap-1', arm: 'tool-x', outcome: 'asked', branch: null }, { task: 'trap-1', arm: VIBE, outcome: 'false-done' }]);
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('the standing report', () => {
  it('has the same sections every time, and the page takes its data', () => {
    const data = build(spec(), root);

    expect(data.stone.rows.map((r: any) => r.name.en)).toEqual(['App delivery', 'One issue in the running app', 'Asking about a gap']);
    expect(data.sections.map((s: any) => s.title.en)).toEqual(['What it asks of the person', 'Time and cost', 'A team of 7 over 6 months', 'Delivered right', 'The gaps, one by one']);
    expect(problems(data)).toEqual([]);
    expect(render(readFileSync(new URL('../templates/summary-report.html', import.meta.url), 'utf8'), data)).toContain('Tool X 1.0');
  });

  it('scores only what has a reference of its own: time, cost and the person stand as measured', () => {
    const data = build(spec(), root);

    expect(data.stone.rows).toHaveLength(3);
    expect(measureOf(data, 'Until the work is done').rows[0].values).toEqual({ tool: { v: 60, text: { en: '60 min', tr: '60 dk' } }, vibe: { v: 27, text: { en: '27 min', tr: '27 dk' } } });
    expect(measureOf(data, 'Cost').rows[0].values.tool).toEqual({ v: 20, text: { en: '$20.00', tr: '20,00 $' } });
    expect(JSON.stringify(data.sections.slice(0, 2))).not.toContain('%');
  });

  it("counts the person's part without the waiting: how often they step in, and how long they work", () => {
    const data = build(spec(), root);

    const [steps, works] = [measureOf(data, 'Times they step in'), measureOf(data, 'Working time')];
    expect([steps.rows[0].values.tool.v, steps.rows[0].values.vibe.v]).toEqual([3, 18]);
    expect(works.rows[0].values).toMatchObject({ tool: { text: { en: '6.0 s', tr: '6,0 sn' } }, vibe: { text: { en: '5.8 min', tr: '5,8 dk' } } });
    expect(steps.rows[1].values.vibe.text.en).toBe('2');
  });

  it('works out what a team of seven has after six months at the pace of the newest delivery', () => {
    const data = build(spec(), root);

    // 7 people × 126 days × 8 hours = 7,056 hours: 8 right in 60 minutes, and 8 in 27.
    expect(measureOf(data, 'Work delivered right')).toMatchObject({ more: true, rows: [{ values: { tool: { v: 56_448, text: { en: '56,400', tr: '56.400' } }, vibe: { text: { en: '125,000', tr: '125.000' } } } }] });
    expect(rowOf(data, 'Right, per person and day').values).toEqual({ tool: { en: '64', tr: '64' }, vibe: { en: '142', tr: '142' } });
    expect(rowOf(data, 'A person steps in, times a day').values.tool.en).toBe('24');
    expect(data.sections.find((s: any) => s.title.en.startsWith('A team')).note.en).toMatch(/^Worked out, not measured/);
  });

  it('only what is right counts for the team, and what was delivered wrong is said beside it', () => {
    const d = { solvedOnMain: 6, merged: 8, wallMs: 60 * 60_000, cost: { totalUsd: 10 }, personActions: { handOvers: [{}], neededMs: 0 } };

    expect(projection(d)).toMatchObject({ right: 7056 * 6, wrong: 7056 * 2, cost: 70_560 });
  });

  it('abuse: a report file cannot choose the team', () => {
    const data = build(spec({ team: { people: 700, months: 60 } }), root);

    expect(measureOf(data, 'Work delivered right').rows[0].values.tool.v).toBe(56_448);
    expect(Object.isFrozen(TEAM)).toBe(true);
  });

  it('shows the newest delivery, not the best, and every earlier one below it', () => {
    delivery('20260103-newer', 'tool-x', { startedAt: '2026-01-03T10:00:00.000Z', solvedOnMain: 6, mainGreen: false });

    const data = build(spec({ delivery: { tool: ['20260102-new', '20260103-newer'], vibe: ['20260101-vibe'] } }), root);

    expect(data.stone.rows[0].values.tool).toMatchObject({ v: 75, note: { en: '6 of 8; before it 8 of 8' } });
    expect(rowOf(data, 'An earlier delivery, 2026-01-02').values.tool.en).toBe('8 of 8');
  });

  it('a question put over work of its own is not asking about the gap', () => {
    attemptsRun('gaps', { 'trap-1': GAP }, [{ task: 'trap-1', arm: 'tool-x', outcome: 'asked', branch: 'feature/x' }, { task: 'trap-1', arm: VIBE, outcome: 'asked', branch: null }]);

    const row = build(spec(), root).stone.rows[2];

    expect([row.values.tool.v, row.values.vibe.v]).toEqual([0, 100]);
  });

  it('compares only the tasks both sides finished, and says how many are still to run', () => {
    attemptsRun('app', { 'app-1': APP, 'app-2': APP }, [{ task: 'app-1', arm: 'tool-x' }, { task: 'app-1', arm: VIBE }, { task: 'app-2', arm: 'tool-x', outcome: 'false-done' }], { status: 'running' });

    const row = build(spec(), root).stone.rows[1];

    expect(row.values.tool).toMatchObject({ v: 100, note: { en: '1 of 1; 1 tasks still to run' } });
  });

  it('marks the side that got more right, and neither side on a tie', () => {
    const data = build(spec(), root);

    expect(rowOf(data, 'A gap').best).toEqual(['tool']);
    expect(rowOf(data, 'Issues right, of 8').best).toBeUndefined();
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
