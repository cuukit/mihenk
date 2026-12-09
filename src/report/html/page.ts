import { readFileSync } from 'node:fs';
import path from 'node:path';
import { packageDir } from '../../models/settings.js';
import { patternDefs } from './charts.js';
import { html, trusted, type Raw } from './html.js';

let logoCache: string | null = null;

/**
 * assets/logo.svg made fit to inline: no namespace URL (the page names no
 * outside resource at all), ids prefixed so they cannot collide, a size set
 * by CSS and an accessible name.
 */
export function logoSvg(): Raw {
  if (logoCache === null) {
    const src = readFileSync(path.join(packageDir(), 'assets', 'logo.svg'), 'utf8');
    logoCache = src
      .replace(/<\?xml[^>]*>/, '')
      .replace(/\sxmlns(:\w+)?="[^"]*"/g, '')
      .replace(/<svg[^>]*>/, (root) => root.replace(/\s(width|height)="[^"]*"/g, ''))
      .replace(/<title>[\s\S]*?<\/title>/, '<title>Mihenk</title>')
      .replace(/<desc>[\s\S]*?<\/desc>/, '')
      .replace(/id="(\w+)"/g, 'id="mk-logo-$1"')
      .replace(/url\(#(\w+)\)/g, 'url(#mk-logo-$1)')
      .replace('<svg', '<svg class="logo" role="img" aria-label="Mihenk"')
      .trim();
  }
  return trusted(logoCache);
}

const CSS = `
:root {
  color-scheme: light dark;
  --font: "Avenir Next", Avenir, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif;
  --mono: ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, monospace;
  --bg: #F3F4F2; --surface: #FFFFFF; --text: #2C2E33; --quiet: #6B6F76; --rule: #DCDEE3; --rule-strong: #B9BCC4;
  --brand: #5B34D9; --ok: #2F7D4F; --bad: #B91C1C; --warn: #B45309;
  --band: rgba(91, 52, 217, 0.26); --hbar: #8C73E6;
  --indigo-1: #754CFF; --indigo-2: #5B34D9; --pearl: #FFFCF5; --pearl-2: #D8E3EF;
  --stone: #211D2E; --stone-text: #F1F0F6; --stone-quiet: #B7B3C7;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #131218; --surface: #1C1B23; --text: #E7E5EE; --quiet: #8B9098; --rule: #2E2C38; --rule-strong: #45424F;
    --brand: #9D82FA; --ok: #5CB87A; --bad: #F87171; --warn: #E0A33C;
    --band: rgba(157, 130, 250, 0.32); --hbar: #9D82FA;
    --stone: #0C0B10; --stone-text: #F1F0F6; --stone-quiet: #A9A5B9;
  }
}
* { box-sizing: border-box; }
html { -webkit-text-size-adjust: 100%; }
body { margin: 0; background: var(--bg); color: var(--text); font: 400 15px/1.55 var(--font); font-variant-numeric: tabular-nums; }
.defs { position: absolute; width: 0; height: 0; overflow: hidden; }
a { color: var(--brand); }
code, .id, pre { font-family: var(--mono); font-size: 0.86em; }
.id { overflow-wrap: break-word; }
.nw { white-space: nowrap; }
h1, h2, h3 { line-height: 1.2; font-weight: 600; }
h2 { font-size: 1.3rem; margin: 0 0 0.75rem; }
h3 { font-size: 1.02rem; margin: 1.4rem 0 0.5rem; }
p { margin: 0.4rem 0 0.8rem; max-width: 46rem; }
.quiet { color: var(--quiet); }
.small { font-size: 0.86rem; }

.band-top { background: linear-gradient(180deg, var(--indigo-1), var(--indigo-2)); color: var(--pearl); print-color-adjust: exact; -webkit-print-color-adjust: exact; }
.band-top .in { max-width: 68rem; margin: 0 auto; padding: 1.25rem 1rem 1.1rem; display: flex; gap: 1rem; align-items: center; }
.logo { width: 3.2rem; height: 3.2rem; flex: none; border-radius: 0.7rem; box-shadow: 0 0 0 1px rgba(255, 252, 245, 0.35); }
.band-top h1 { font-size: 1.5rem; margin: 0; letter-spacing: 0.01em; }
.band-top .sub { margin: 0.15rem 0 0; color: var(--pearl-2); font-size: 0.92rem; overflow-wrap: anywhere; }

main { max-width: 68rem; margin: 0 auto; padding: 0 1rem 3rem; }
section { padding: 1.6rem 0 0.4rem; border-top: 1px solid var(--rule); }
section.first { border-top: 0; }

dl.conditions { display: grid; grid-template-columns: repeat(auto-fill, minmax(14.5rem, 1fr)); gap: 0.2rem 1.5rem; margin: 1rem 0 0; }
dl.conditions div { padding: 0.45rem 0; border-bottom: 1px solid var(--rule); min-width: 0; }
dl.conditions dt { color: var(--quiet); font-size: 0.82rem; }
dl.conditions dd { margin: 0; overflow-wrap: anywhere; }
.side { display: grid; grid-template-columns: 1fr 1fr; gap: 1.5rem; }
.side > div { min-width: 0; }
.side dl.conditions { grid-template-columns: 1fr; }

.flag { display: block; margin: 0.6rem 0; padding: 0.55rem 0.75rem; border-left: 4px solid var(--warn); background: var(--surface); }
.flag.bad { border-left-color: var(--bad); }

.stone { background: var(--stone); color: var(--stone-text); border: 1px solid rgba(241, 240, 246, 0.08); border-radius: 1.1rem; padding: 1.25rem 1.4rem 1rem; margin: 1.25rem 0 0.5rem; print-color-adjust: exact; -webkit-print-color-adjust: exact; }
.stone .label { color: var(--stone-quiet); margin: 0; font-size: 0.92rem; }
.stone .big { font-size: 3rem; line-height: 1.05; font-weight: 600; margin: 0.15rem 0 0; }
.stone .big .ci { font-size: 1.25rem; font-weight: 500; color: var(--stone-quiet); margin-left: 0.4rem; }
.stone .facts { color: var(--stone-quiet); margin: 0.3rem 0 0; font-size: 0.92rem; }
.stone .chart { padding: 0 0.9rem; margin-top: 0.4rem; }
.stone .strip .axis, .stone .strip .grid { stroke: rgba(241, 240, 246, 0.28); }
.stone .strip .tick { fill: var(--stone-quiet); }
.stone .strip .band { fill: rgba(216, 227, 239, 0.42); }
.stone .strip .pt { fill: var(--pearl); stroke: var(--stone); }
.stone .strip .ref { stroke: var(--stone-text); }
.stone .strip .ref.dashed { stroke: #F0BB5C; }
.stone .strip .reflabel { fill: var(--stone-quiet); }
.stone .st { font-size: 1.6rem; font-weight: 600; }
.stone .st.ok { color: #7ED39A; } .stone .st.bad { color: #FF8E8E; } .stone .st.warn { color: #F0BB5C; }
.stone .pilot { display: inline-block; margin-top: 0.5rem; padding: 0.15rem 0.6rem; border: 1px solid #F0BB5C; color: #F0BB5C; border-radius: 999px; font-size: 0.9rem; }

.st { white-space: nowrap; font-weight: 500; }
.st .sign { display: inline-block; min-width: 0.9em; text-align: center; }
.st.ok { color: var(--ok); } .st.bad { color: var(--bad); } .st.warn { color: var(--warn); } .st.quiet { color: var(--quiet); } .st.brand { color: var(--brand); }

.scroll { overflow-x: auto; -webkit-overflow-scrolling: touch; margin: 0.4rem 0 0.8rem; }
table { border-collapse: collapse; width: 100%; background: var(--surface); }
caption { text-align: left; color: var(--quiet); font-size: 0.86rem; padding: 0 0 0.35rem; caption-side: top; }
th, td { text-align: left; padding: 0.42rem 0.6rem; border-bottom: 1px solid var(--rule); vertical-align: middle; }
thead th { font-size: 0.82rem; font-weight: 600; color: var(--quiet); border-bottom: 1px solid var(--rule-strong); }
td.num .two { white-space: normal; }
.mixes { display: grid; grid-template-columns: max-content 1fr; gap: 0.5rem 1rem; align-items: center; margin: 0.6rem 0 1rem; }
.mixes .id { white-space: nowrap; }
@media (max-width: 480px) { .mixes { grid-template-columns: 1fr; gap: 0.15rem; } .mixes svg { margin-bottom: 0.5rem; } }
td.num, th.num { text-align: right; white-space: nowrap; }
td.chart { min-width: 11rem; width: 38%; padding-left: 1rem; padding-right: 1rem; }
tbody th { font-weight: 500; }
th .id, td > .id { white-space: nowrap; }
.two { display: block; color: var(--quiet); font-size: 0.86rem; }

svg text { font-family: var(--font); }
.strip { display: block; overflow: visible; }
.strip .axis { stroke: var(--rule-strong); stroke-width: 1; }
.strip .grid { stroke: var(--rule); stroke-width: 1; }
.strip .tick, .hist .tick, .histchart .tick { fill: var(--quiet); font-size: 11px; }
.strip .band { fill: var(--band); }
.strip .pt, .histchart .pt { fill: var(--brand); stroke: var(--surface); stroke-width: 2; }
.histchart .pt.current { stroke: var(--text); stroke-width: 2; }
.strip .ref { stroke: var(--text); stroke-width: 1.5; }
.strip .ref.dashed { stroke: var(--warn); stroke-dasharray: 4 3; }
.strip .reflabel { fill: var(--quiet); font-size: 11px; }
.hist, .histchart { display: block; overflow: visible; }
.hist .axis { stroke: var(--rule-strong); }
.hist .hbar { fill: var(--hbar); }
.hist .val { fill: var(--text); font-size: 11px; }
.histchart .grid { stroke: var(--rule); }
.histchart .hci { stroke: var(--brand); stroke-width: 2; stroke-linecap: round; opacity: 0.55; }
.histchart-wrap { padding-left: 2rem; padding-right: 0.5rem; }

.bar { display: block; }
.seg { stroke: var(--surface); stroke-width: 2; }
.f-ok { fill: var(--ok); } .f-bad { fill: var(--bad); } .f-warn { fill: var(--warn); }
.f-bad-hatch { fill: url(#mk-bad-hatch); } .f-bad-dots { fill: url(#mk-bad-dots); }
.f-warn-hatch { fill: url(#mk-warn-hatch); } .f-warn-dots { fill: url(#mk-warn-dots); }
.pf.bad { fill: var(--bad); } .pf.warn { fill: var(--warn); } .pg { fill: var(--surface); }
ul.legend { list-style: none; display: flex; flex-wrap: wrap; gap: 0.3rem 1rem; padding: 0; margin: 0.4rem 0 0.8rem; font-size: 0.88rem; }
ul.legend li { display: flex; align-items: center; gap: 0.35rem; }

.armgrid { display: grid; grid-template-columns: repeat(auto-fill, minmax(17rem, 1fr)); gap: 0.5rem 2rem; }
.armgrid > div { min-width: 0; }

.controls { display: flex; flex-wrap: wrap; gap: 0.5rem 1rem; align-items: end; margin: 0.6rem 0; }
.controls label { display: flex; flex-direction: column; font-size: 0.82rem; color: var(--quiet); gap: 0.15rem; }
.controls select, .controls input { font: inherit; font-size: 0.92rem; color: var(--text); background: var(--surface); border: 1px solid var(--rule-strong); border-radius: 0.4rem; padding: 0.3rem 0.45rem; min-width: 8rem; }
button.sort { font: inherit; font-weight: 600; color: inherit; background: none; border: 0; padding: 0; cursor: pointer; }
button.sort::after { content: " ↕"; color: var(--rule-strong); }
th[aria-sort="ascending"] button.sort::after { content: " ↑"; color: var(--brand); }
th[aria-sort="descending"] button.sort::after { content: " ↓"; color: var(--brand); }
button.more { font: inherit; font-size: 0.86rem; color: var(--brand); background: none; border: 1px solid var(--rule-strong); border-radius: 0.4rem; padding: 0.1rem 0.5rem; cursor: pointer; white-space: nowrap; }
button:focus-visible, select:focus-visible, input:focus-visible { outline: 2px solid var(--brand); outline-offset: 2px; }
tr.detail td { background: var(--bg); padding: 0.6rem 0.8rem 0.9rem; }
tr.detail dl { margin: 0; display: grid; grid-template-columns: max-content 1fr; gap: 0.3rem 1rem; }
tr.detail dt { color: var(--quiet); }
tr.detail dd { margin: 0; min-width: 0; overflow-wrap: anywhere; }
pre.log { margin: 0; max-height: 18rem; overflow: auto; white-space: pre-wrap; overflow-wrap: anywhere; background: var(--surface); border: 1px solid var(--rule); border-radius: 0.4rem; padding: 0.5rem 0.6rem; }
ul.plain { padding-left: 1.1rem; margin: 0.3rem 0 0.8rem; }
ul.plain li { margin: 0.15rem 0; }
.limits li { max-width: 46rem; }

@media (max-width: 640px) {
  body { font-size: 14px; }
  table.stack tr { display: grid; grid-template-columns: minmax(0, 1.3fr) minmax(0, 1fr) minmax(0, 0.7fr) minmax(0, 1fr); border-bottom: 1px solid var(--rule); }
  table.stack th, table.stack td { border-bottom: 0; white-space: normal; }
  table.stack thead tr { border-bottom: 1px solid var(--rule-strong); }
  table.stack .chart { grid-column: 1 / -1; order: 9; width: auto; min-width: 0; padding-top: 0; }
  table.stack .id { white-space: normal; overflow-wrap: anywhere; }
  .side { grid-template-columns: 1fr; }
  .stone .big { font-size: 2.4rem; }
  td.chart { min-width: 9rem; }
  th, td { padding: 0.38rem 0.45rem; }
}
@media print {
  body { background: #fff; color: #000; font-size: 10.5pt; }
  .controls, button.more { display: none; }
  section { break-inside: auto; }
  table, .stone, figure { break-inside: avoid; }
  .scroll { overflow: visible; }
}
@media (prefers-reduced-motion: reduce) { * { scroll-behavior: auto; } }
`;

/** Sorting, filtering and expanding the task table: plain DOM, nothing fetched. */
const SCRIPT = `
(function () {
  var table = document.getElementById('attempts');
  if (!table) return;
  var groups = Array.prototype.slice.call(table.querySelectorAll('tbody.r'));
  var status = document.getElementById('attempts-status');
  var f = { outcome: document.getElementById('f-outcome'), arm: document.getElementById('f-arm'), tag: document.getElementById('f-tag'), text: document.getElementById('f-text') };
  function apply() {
    var o = f.outcome.value, a = f.arm.value, t = f.tag.value, q = f.text.value.trim().toLowerCase(), shown = 0;
    groups.forEach(function (g) {
      var ok = (!o || g.dataset.outcome === o) && (!a || g.dataset.arm === a) && (!t || (' ' + g.dataset.tags + ' ').indexOf(' ' + t + ' ') >= 0) && (!q || g.dataset.search.indexOf(q) >= 0);
      g.hidden = !ok;
      if (ok) shown++;
    });
    status.textContent = 'Showing ' + shown + ' of ' + groups.length + ' attempts.';
  }
  ['outcome', 'arm', 'tag'].forEach(function (k) { f[k].addEventListener('change', apply); });
  f.text.addEventListener('input', apply);
  table.querySelectorAll('button.sort').forEach(function (b) {
    b.addEventListener('click', function () {
      var th = b.parentNode, key = b.dataset.key, num = b.dataset.num === '1';
      var dir = th.getAttribute('aria-sort') === 'ascending' ? -1 : 1;
      table.querySelectorAll('thead th').forEach(function (x) { x.removeAttribute('aria-sort'); });
      th.setAttribute('aria-sort', dir === 1 ? 'ascending' : 'descending');
      groups.sort(function (x, y) {
        var u = x.dataset[key], v = y.dataset[key];
        if (num) { u = u === '' ? Infinity : +u; v = v === '' ? Infinity : +v; return (u - v) * dir; }
        return u.localeCompare(v) * dir;
      });
      groups.forEach(function (g) { table.appendChild(g); });
    });
  });
  table.querySelectorAll('button.more').forEach(function (b) {
    b.addEventListener('click', function () {
      var row = document.getElementById(b.getAttribute('aria-controls'));
      var open = b.getAttribute('aria-expanded') === 'true';
      row.hidden = open;
      b.setAttribute('aria-expanded', open ? 'false' : 'true');
      b.textContent = open ? 'Show' : 'Hide';
    });
  });
  apply();
})();
`;

/**
 * The whole document. The policy forbids every outside resource, so even a
 * markup mistake elsewhere could not make the page reach the network.
 */
export function page(o: { title: string; heading: Raw | string; sub: Raw | string; body: Raw }): string {
  return html`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; img-src data:">
<meta name="color-scheme" content="light dark">
<meta name="generator" content="mihenk">
<title>${o.title}</title>
<style>${trusted(CSS)}</style>
</head>
<body>
${patternDefs()}
<header class="band-top"><div class="in">${logoSvg()}<div><h1>${o.heading}</h1><p class="sub">${o.sub}</p></div></div></header>
<main>
${o.body}
</main>
<script>${trusted(SCRIPT)}</script>
</body>
</html>
`.value;
}
