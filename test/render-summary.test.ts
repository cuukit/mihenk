import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { problems, render } from '../scripts/render-summary.mjs';

const template = readFileSync(new URL('../templates/summary-report.html', import.meta.url), 'utf8');
const sample = (): Record<string, any> => JSON.parse(readFileSync(new URL('../examples/summary-report.sample.json', import.meta.url), 'utf8'));

/** The data as the page will read it back. */
function dataIn(html: string): unknown {
  const m = /const DATA = (.*);\n<\/script>/.exec(html);
  return JSON.parse(m![1]!);
}

describe('the summary report', () => {
  it('writes the sample into the template, and the page reads the same data back', () => {
    const data = sample();

    const html = render(template, data);

    expect(problems(data)).toEqual([]);
    expect(html).not.toContain('/*MIHENK_REPORT_DATA*/null');
    expect(dataIn(html)).toEqual(data);
  });

  it('abuse: text in the data cannot close the script it sits in', () => {
    const data = sample();
    data.title = '</script><script>alert(1)</script>';

    const html = render(template, data);

    expect(html.match(/<\/script>/g)!.length).toBe(template.match(/<\/script>/g)!.length);
    expect(html).not.toContain('<script>alert(1)');
    expect((dataIn(html) as { title: string }).title).toBe(data.title);
  });

  it('abuse: a replacement pattern in the data is kept as text', () => {
    const data = sample();
    data.subtitle = "cost $& and $' and $1";

    expect((dataIn(render(template, data)) as { subtitle: string }).subtitle).toBe(data.subtitle);
  });

  it('refuses a chart or a row that names a series the report does not have', () => {
    const chart = sample();
    chart.sections[0].charts[0].data[0].id = 'nobody';
    const row = sample();
    row.sections[0].rows[0].best = ['nobody'];

    expect(() => render(template, chart)).toThrow(/"nobody" is not a series/);
    expect(() => render(template, row)).toThrow(/"nobody" is not a series/);
  });

  it('abuse: a line of the reach chart goes through one delivered point above zero, and nothing else', () => {
    const withLine = (d: object): string[] => problems({ title: 't', series: [{ id: 'a', name: 'A' }], sections: [{ title: 's', charts: [{ type: 'reach', title: 'Tasks', x: 'Minutes', unit: 'min', data: [{ id: 'a', label: 'A', at: [4, 8], ...d }] }] }] });

    expect(withLine({})).toEqual([]);
    for (const at of [[0, 8], [4, 0], [4], [4, 8, 12], [4, Infinity], ['4', 8], undefined]) expect(withLine({ at }).join()).toContain('goes through one point');
    expect(withLine({ label: '' }).join()).toContain('needs a label');
    expect(withLine({ id: 'nobody' }).join()).toContain('"nobody" is not a series');
  });

  it('abuse: a paint the page does not know is refused, so no file can put its own style in', () => {
    const painted = (paint: unknown): string[] => problems({ title: 't', series: [{ id: 'a', name: 'A', paint }] });

    expect(painted(['lonca', 'claude'])).toEqual([]);
    for (const paint of [[], ['red'], ['claude;}'], 'claude', ['lonca', 'claude', 'lonca']]) expect(painted(paint).join()).toContain('paint is one or two of');
  });

  it('refuses a fifth series, which would repeat a colour', () => {
    const data = sample();
    data.series.push({ id: 'd', name: 'D' }, { id: 'e', name: 'E' });

    expect(problems(data)).toContain('more than four series: fold the rest or split the report');
  });

  it('refuses data with no title, no series, a repeated id or an unknown chart type', () => {
    const twice = sample();
    twice.series[1].id = twice.series[0].id;
    const type = sample();
    type.sections[0].charts[0].type = 'pie';

    expect(problems(null)).toEqual(['the data is not an object']);
    expect(problems({ series: [] })).toEqual(['title is missing', 'series is missing or empty']);
    expect(problems(twice).join()).toContain('appears twice');
    expect(problems(type).join()).toContain('unknown type "pie"');
  });

  it('abuse: a stone score off the 0 to 100 scale, or outside its own range, is refused', () => {
    const base = { title: 't', series: [{ id: 'a', name: 'A' }] };
    const stone = (values: unknown) => ({ ...base, stone: { rows: [{ name: 'Task score', values }] } });

    expect(problems(stone({ a: { v: 70, lo: 55, hi: 85 } }))).toEqual([]);
    expect(problems(stone({ a: { v: null } }))).toEqual([]);
    expect(problems(stone({ a: { v: 140 } })).join()).toMatch(/0 to 100/);
    expect(problems(stone({ a: { v: -1 } })).join()).toMatch(/0 to 100/);
    expect(problems(stone({ a: { v: 70, lo: 80, hi: 90 } })).join()).toMatch(/hold the score/);
    expect(problems(stone({ a: { v: 70, lo: 55 } })).join()).toMatch(/both ends/);
    expect(problems(stone({ ghost: { v: 70 } })).join()).toMatch(/not a series/);
    expect(problems({ ...base, stone: { series: ['ghost'], rows: [] } }).join()).toMatch(/not a series/);
  });

  it('takes a text per language, and refuses one that lacks the default language', () => {
    const base = { langs: ['en', 'tr'], series: [{ id: 'a', name: 'A', sub: { en: 'single session', tr: 'tek oturum' } }] };

    expect(problems({ ...base, title: { en: 'Report', tr: 'Rapor' } })).toEqual([]);
    expect(problems({ ...base, title: 'Report', notes: [{ en: 'A note', tr: 'Bir not' }] })).toEqual([]);
    expect(problems({ ...base, title: { tr: 'Rapor' } }).join()).toMatch(/no "en" wording/);
    expect(problems({ ...base, title: 'Report', sections: [{ rows: [{ label: 'Cost', values: { a: { tr: '2,1 dk' } } }] }] }).join()).toMatch(/no "en" wording/);
  });

  it('abuse: a series named like a language would be read as a wording, so it is refused', () => {
    const data = { langs: ['en', 'tr'], title: 'Report', series: [{ id: 'tr', name: 'Tool' }] };

    expect(problems(data).join()).toMatch(/is a language tag/);
    expect(problems({ ...data, langs: 'en' }).join()).toMatch(/langs is a list/);
  });

  it('the page starts in the first language and keeps the fixed words in both', () => {
    expect(template).toContain('let lang = LANGS[0];');
    expect(template).toMatch(/tr: \{ theme: 'Tema'/);
    expect(template).toMatch(/en: \{ theme: 'Theme'/);
  });

  it('refuses a template that has no place for the data', () => {
    expect(() => render('<html></html>', sample())).toThrow(/no data placeholder/);
  });

  it('the template itself loads nothing from the network', () => {
    expect(template).not.toMatch(/(src|href)="https?:/);
    expect(template).not.toMatch(/@import|fetch\(|XMLHttpRequest/);
  });
});
