import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { problems, render } from '../scripts/render-summary.mjs';
import { build, leftOut } from '../scripts/standing-report.mjs';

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
    status: 'finished', startedAt: '2026-01-02T10:00:00.000Z', n: 8, solvedOnMain: 8, mainGreen: true, wallMs: 60 * 60_000,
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
const rows = (d: any): any[] => d.sections.flatMap((s: any) => s.rows);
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
    expect(data.sections.map((s: any) => s.title.en)).toEqual(['Delivered right', 'What it asks of the person', 'Time and cost', 'The gaps, one by one']);
    expect(problems(data)).toEqual([]);
    expect(render(readFileSync(new URL('../templates/summary-report.html', import.meta.url), 'utf8'), data)).toContain('Tool X 1.0');
  });

  it('scores only what has a reference of its own: time, cost and the person stand as measured', () => {
    const data = build(spec(), root);

    expect(data.stone.rows).toHaveLength(3);
    expect(rowOf(data, 'Until the work is done, 8 issues').values).toEqual({ tool: { en: '60 min', tr: '60 dk' }, vibe: { en: '27 min', tr: '27 dk' } });
    expect(rowOf(data, 'Cost, 8 issues').values.tool).toEqual({ en: '$20.00', tr: '20,00 $' });
    expect(JSON.stringify(data.sections.slice(1, 3).map((s: any) => s.rows))).not.toContain('%');
  });

  it("counts the person's part without the waiting: how often they step in, and how long they work", () => {
    const data = build(spec(), root);

    expect(rowOf(data, 'Times they step in, 8 issues').values).toEqual({ tool: { en: '3', tr: '3' }, vibe: { en: '18', tr: '18' } });
    expect(rowOf(data, 'Working time, 8 issues').values).toEqual({ tool: { en: '6 s', tr: '6 sn' }, vibe: { en: '5.8 min', tr: '5,8 dk' } });
    expect(rowOf(data, 'Times they step in, one issue').values.vibe.en).toBe('2.0');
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

  it('marks the better value, and neither side on a tie', () => {
    const data = build(spec(), root);

    expect(rowOf(data, 'Cost, 8 issues').best).toEqual(['vibe']);
    expect(rowOf(data, 'Cost, one issue').best).toBeUndefined();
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
