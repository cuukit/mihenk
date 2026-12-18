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

  it('refuses a template that has no place for the data', () => {
    expect(() => render('<html></html>', sample())).toThrow(/no data placeholder/);
  });

  it('the template itself loads nothing from the network', () => {
    expect(template).not.toMatch(/(src|href)="https?:/);
    expect(template).not.toMatch(/@import|fetch\(|XMLHttpRequest/);
  });
});
