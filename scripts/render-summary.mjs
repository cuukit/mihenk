#!/usr/bin/env node
// Writes a summary report: templates/summary-report.html with a data file put in.
//   node scripts/render-summary.mjs <data.json> <out.html>
// docs/summary-report.md describes the data.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLACEHOLDER = '/*MIHENK_REPORT_DATA*/null';
const CHART_TYPES = ['bars', 'interval', 'segments', 'trend'];

/** What is wrong with the data, as sentences; empty when it can be rendered. */
export function problems(data) {
  const out = [];
  if (!data || typeof data !== 'object' || Array.isArray(data)) return ['the data is not an object'];
  if (typeof data.title !== 'string' || !data.title) out.push('title is missing');
  if (!Array.isArray(data.series) || data.series.length === 0) out.push('series is missing or empty');
  const series = Array.isArray(data.series) ? data.series : [];
  // The palette's order is validated for four series at most; a fifth would repeat a colour.
  if (series.length > 4) out.push('more than four series: fold the rest or split the report');
  const ids = new Set();
  for (const s of series) {
    if (!s || typeof s.id !== 'string' || typeof s.name !== 'string') out.push('a series needs an id and a name');
    else if (ids.has(s.id)) out.push(`series id "${s.id}" appears twice`);
    else ids.add(s.id);
  }
  // The stone draws a score as a length out of 100: a value outside that would draw a lie.
  const onScale = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 100;
  for (const id of data.stone?.series ?? []) if (!ids.has(id)) out.push(`stone: "${id}" is not a series`);
  for (const r of data.stone?.rows ?? []) {
    if (typeof r?.name !== 'string' || !r.name) out.push('a stone row needs a name');
    for (const [id, e] of Object.entries(r?.values ?? {})) {
      if (!ids.has(id)) out.push(`stone row "${r.name}": "${id}" is not a series`);
      if (e == null || e.v == null) continue;
      if (!onScale(e.v)) out.push(`stone row "${r.name}": a score is a number from 0 to 100`);
      if ((e.lo == null) !== (e.hi == null)) out.push(`stone row "${r.name}": a range needs both ends`);
      else if (e.lo != null && !(onScale(e.lo) && onScale(e.hi) && e.lo <= e.v && e.v <= e.hi)) {
        out.push(`stone row "${r.name}": the range must lie on the scale and hold the score`);
      }
    }
  }
  for (const sec of data.sections ?? []) {
    for (const c of sec.charts ?? []) {
      if (!CHART_TYPES.includes(c.type)) out.push(`chart "${c.title}": unknown type "${c.type}"`);
      if (c.type === 'trend') continue;
      for (const d of c.data ?? []) if (!ids.has(d.id)) out.push(`chart "${c.title}": "${d.id}" is not a series`);
    }
    for (const r of sec.rows ?? []) {
      for (const id of [...Object.keys(r.values ?? {}), ...(r.best ?? [])]) {
        if (!ids.has(id)) out.push(`row "${r.label}": "${id}" is not a series`);
      }
    }
  }
  return out;
}

/** The template with the data in it. The data cannot close the script it sits in. */
export function render(template, data) {
  if (!template.includes(PLACEHOLDER)) throw new Error('the template has no data placeholder');
  const found = problems(data);
  if (found.length) throw new Error(`the report data cannot be rendered: ${found.join('; ')}`);
  const json = JSON.stringify(data).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  // A function, so that "$&" and the like in the data are not read as replacement patterns.
  return template.replace(PLACEHOLDER, () => json);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const [dataPath, outPath] = process.argv.slice(2);
  if (!dataPath || !outPath) {
    console.error('usage: node scripts/render-summary.mjs <data.json> <out.html>');
    process.exit(2);
  }
  const template = readFileSync(join(dirname(fileURLToPath(import.meta.url)), '..', 'templates', 'summary-report.html'), 'utf8');
  writeFileSync(outPath, render(template, JSON.parse(readFileSync(dataPath, 'utf8'))));
  console.log(`wrote ${outPath}`);
}
