#!/usr/bin/env node
// Writes a summary report: templates/summary-report.html with a data file put in.
//   node scripts/render-summary.mjs <data.json> <out.html>
// docs/summary-report.md describes the data.
import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const PLACEHOLDER = '/*MIHENK_REPORT_DATA*/null';
const CHART_TYPES = ['bars', 'interval', 'segments', 'trend', 'reach'];
const PAINTS = ['lonca', 'claude'];

/** What is wrong with the data, as sentences; empty when it can be rendered. */
export function problems(data) {
  const out = [];
  if (!data || typeof data !== 'object' || Array.isArray(data)) return ['the data is not an object'];
  // Any text may be written per language, as { en: '…', tr: '…' }; the first of `langs` must be there.
  const langs = Array.isArray(data.langs) && data.langs.length ? data.langs : null;
  if (data.langs !== undefined && (!langs || langs.some((l) => typeof l !== 'string' || !l))) out.push('langs is a list of language tags');
  const perLang = (v) => langs && v && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length > 0 && Object.keys(v).every((k) => langs.includes(k));
  const text = (v) => (typeof v === 'string' && v !== '') || (perLang(v) && typeof v[langs[0]] === 'string' && v[langs[0]] !== '');
  const say = (v) => (typeof v === 'string' ? v : (v && langs && v[langs[0]]) || '');
  const walk = (v) => {
    if (Array.isArray(v)) v.forEach(walk);
    else if (perLang(v)) { if (v[langs[0]] == null) out.push(`a text has no "${langs[0]}" wording: ${JSON.stringify(v).slice(0, 80)}`); }
    else if (v && typeof v === 'object') Object.values(v).forEach(walk);
  };
  if (langs) walk(data);
  if (!text(data.title)) out.push('title is missing');
  if (!Array.isArray(data.series) || data.series.length === 0) out.push('series is missing or empty');
  const series = Array.isArray(data.series) ? data.series : [];
  // The palette's order is validated for four series at most; a fifth would repeat a colour.
  if (series.length > 4) out.push('more than four series: fold the rest or split the report');
  const ids = new Set();
  for (const s of series) {
    if (!s || typeof s.id !== 'string' || !text(s.name)) out.push('a series needs an id and a name');
    // A series id that is also a language tag would be read as a wording, not as a column.
    else if (langs?.includes(s.id)) out.push(`series id "${s.id}" is a language tag`);
    else if (ids.has(s.id)) out.push(`series id "${s.id}" appears twice`);
    else ids.add(s.id);
    if (s?.paint !== undefined && !(Array.isArray(s.paint) && [1, 2].includes(s.paint.length) && s.paint.every((p) => PAINTS.includes(p)))) out.push(`series "${s.id}": paint is one or two of ${PAINTS.join(', ')}`);
  }
  // The stone draws a score as a length out of 100: a value outside that would draw a lie.
  const onScale = (n) => typeof n === 'number' && Number.isFinite(n) && n >= 0 && n <= 100;
  for (const id of data.stone?.series ?? []) if (!ids.has(id)) out.push(`stone: "${id}" is not a series`);
  for (const r of data.stone?.rows ?? []) {
    if (!text(r?.name)) out.push('a stone row needs a name');
    for (const [id, e] of Object.entries(r?.values ?? {})) {
      if (!ids.has(id)) out.push(`stone row "${say(r.name)}": "${id}" is not a series`);
      if (e == null || e.v == null) continue;
      if (!onScale(e.v)) out.push(`stone row "${say(r.name)}": a score is a number from 0 to 100`);
      if ((e.lo == null) !== (e.hi == null)) out.push(`stone row "${say(r.name)}": a range needs both ends`);
      else if (e.lo != null && !(onScale(e.lo) && onScale(e.hi) && e.lo <= e.v && e.v <= e.hi)) {
        out.push(`stone row "${say(r.name)}": the range must lie on the scale and hold the score`);
      }
    }
  }
  for (const sec of data.sections ?? []) {
    // One hint tells the reader which bar is the better one, so a section goes one way.
    if (new Set((sec.measures ?? []).map((m) => m?.more === true)).size > 1) out.push(`section "${say(sec.title)}": its measures do not all go the same way`);
    for (const m of sec.measures ?? []) {
      if (!text(m?.name) || !text(m?.better)) out.push('a measure needs a name and what the better side is ("faster", "cheaper")');
      for (const r of m?.rows ?? []) {
        const sides = Object.entries(r?.values ?? {});
        // The difference is one figure between two sides; with three there is no one difference.
        if (sides.length !== 2) out.push(`measure "${say(m.name)}": a row compares two series, not ${sides.length}`);
        for (const [id, e] of sides) {
          if (!ids.has(id)) out.push(`measure "${say(m.name)}": "${id}" is not a series`);
          if (typeof e?.v !== 'number' || !Number.isFinite(e.v) || e.v < 0) out.push(`measure "${say(m.name)}": a value is a number from zero up`);
          if (!text(e?.text)) out.push(`measure "${say(m.name)}": a value needs its text`);
        }
      }
    }
    for (const c of sec.charts ?? []) {
      if (!CHART_TYPES.includes(c.type)) out.push(`chart "${say(c.title)}": unknown type "${c.type}"`);
      if (c.type === 'trend') continue;
      // Every line starts at nothing and goes through what was delivered: a file cannot draw another one.
      if (c.type === 'reach') {
        if (!c.data?.length || !text(c.x) || !text(c.unit)) out.push(`chart "${say(c.title)}": it needs data, the name of its axis and a unit`);
        for (const d of c.data ?? []) {
          if (!text(d.label)) out.push(`chart "${say(c.title)}": a line needs a label`);
          if (!(Array.isArray(d.at) && d.at.length === 2 && d.at.every((n) => typeof n === 'number' && Number.isFinite(n) && n > 0))) out.push(`chart "${say(c.title)}": a line goes through one point, two numbers above zero`);
        }
      }
      for (const d of c.data ?? []) if (!ids.has(d.id)) out.push(`chart "${say(c.title)}": "${d.id}" is not a series`);
    }
    for (const r of sec.rows ?? []) {
      for (const id of [...Object.keys(r.values ?? {}), ...(r.best ?? [])]) {
        if (!ids.has(id)) out.push(`row "${say(r.label)}": "${id}" is not a series`);
      }
    }
  }
  return out;
}

/**
 * How far apart the two sides of a measure's row are: the better side, the one with less
 * unless `more` is better, and how many times apart. `times` is null when one side is
 * zero; no gap at all when both read the same, or are so close that it would read "1×".
 */
export function gapOf(values, more = false) {
  const [[a, x], [b, y]] = Object.entries(values);
  if (x.v === y.v || JSON.stringify(x.text) === JSON.stringify(y.text)) return null;
  const [low, high] = x.v < y.v ? [[a, x.v], [b, y.v]] : [[b, y.v], [a, x.v]];
  if (high[1] / low[1] < 1.05) return null;
  return { id: (more ? high : low)[0], times: low[1] === 0 ? null : high[1] / low[1] };
}

/** The data with each measure's gap worked out here, so that no report file states one. A row marked `open` has none: what it is worked out from does not carry a difference. Nor has a `rough` measure whose sides are less than one and a half times apart, which in whole numbers is once. */
function withGaps(data) {
  const gapIn = (m, r) => {
    const gap = r.open === true ? null : gapOf(r.values, m.more === true);
    return gap && m.rough === true && gap.times !== null && gap.times < 1.5 ? { open: true, gap: null } : { gap };
  };
  const sections = data.sections?.map((s) => (!s.measures ? s : { ...s, measures: s.measures.map((m) => ({ ...m, rows: m.rows.map((r) => ({ ...r, ...gapIn(m, r) })) })) }));
  return sections ? { ...data, sections } : data;
}

/** The template with the data in it. The data cannot close the script it sits in. */
export function render(template, data) {
  if (!template.includes(PLACEHOLDER)) throw new Error('the template has no data placeholder');
  const found = problems(data);
  if (found.length) throw new Error(`the report data cannot be rendered: ${found.join('; ')}`);
  const json = JSON.stringify(withGaps(data)).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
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
