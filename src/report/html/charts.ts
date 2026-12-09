/**
 * Inline SVG charts. Horizontal positions are percentages of the chart's own
 * width, so a chart fills its column at any width while its text keeps its
 * size; heights are fixed. Every chart carries a <title> per mark and sits
 * beside a table or words that say the same, so nothing is read from a shape
 * alone.
 */
import type { Outcome } from '../../grader/outcome.js';
import type { Interval } from '../../figures/stats.js';
import { OUTCOME_FILL, OUTCOME_ORDER, outcomeState } from './format.js';
import { html, type Raw } from './html.js';

type Domain = [number, number];

const clamp = (x: number, [lo, hi]: Domain) => Math.min(hi, Math.max(lo, x));
const at = (x: number, d: Domain) => `${(((clamp(x, d) - d[0]) / (d[1] - d[0])) * 100).toFixed(3)}%`;
const span = (a: number, b: number, d: Domain) => `${(((clamp(b, d) - clamp(a, d)) / (d[1] - d[0])) * 100).toFixed(3)}%`;

/** Shared definitions: the second encodings that tell outcomes of one tone apart. */
export function patternDefs(): Raw {
  const hatch = (id: string, tone: string) =>
    html`<pattern id="${id}" width="6" height="6" patternUnits="userSpaceOnUse" patternTransform="rotate(45)"><rect width="6" height="6" class="pf ${tone}"/><rect width="2.4" height="6" class="pg"/></pattern>`;
  const dots = (id: string, tone: string) =>
    html`<pattern id="${id}" width="6" height="6" patternUnits="userSpaceOnUse"><rect width="6" height="6" class="pf ${tone}"/><circle cx="3" cy="3" r="1.4" class="pg"/></pattern>`;
  return html`<svg class="defs" aria-hidden="true" focusable="false" width="0" height="0"><defs>${[
    hatch('mk-bad-hatch', 'bad'),
    dots('mk-bad-dots', 'bad'),
    hatch('mk-warn-hatch', 'warn'),
    dots('mk-warn-dots', 'warn'),
  ]}</defs></svg>`;
}

export type RefLine = { at: number; label: string; dashed?: boolean };

/**
 * A point and its interval on a fixed domain. `axis` draws the tick labels
 * under it; without them the strip lines up with an axis drawn elsewhere.
 */
export function intervalStrip(
  o: { value: number | null; interval: Interval | null; domain: Domain; ticks: number[]; axis?: boolean; refs?: RefLine[]; title: string; size?: 'hero' | 'row'; signed?: boolean },
): Raw {
  const hero = o.size === 'hero';
  const h = hero ? 62 : o.axis ? 46 : 28;
  const mid = hero ? 28 : 14;
  const band = hero ? 16 : 10;
  const fmt = (x: number) => (o.signed && x > 0 ? `+${x}` : x < 0 ? `−${Math.abs(x)}` : String(x));
  const grid = o.ticks.map((t) => html`<line class="grid" x1="${at(t, o.domain)}" x2="${at(t, o.domain)}" y1="${mid - band}" y2="${mid + band}"/>`);
  const labels = o.axis ? o.ticks.map((t) => html`<text class="tick" x="${at(t, o.domain)}" y="${h - 4}" text-anchor="middle">${fmt(t)}</text>`) : [];
  const refs = (o.refs ?? []).map(
    (r) =>
      html`<line class="ref${r.dashed ? ' dashed' : ''}" x1="${at(r.at, o.domain)}" x2="${at(r.at, o.domain)}" y1="${mid - band - 4}" y2="${mid + band + 4}"/>${
        r.label ? html`<text class="reflabel" x="${at(r.at, o.domain)}" y="${mid - band - 7}" text-anchor="middle">${r.label}</text>` : ''
      }`,
  );
  const ci = o.interval
    ? html`<rect class="band" x="${at(o.interval.lo, o.domain)}" width="${span(o.interval.lo, o.interval.hi, o.domain)}" y="${mid - band / 2}" height="${band}" rx="${band / 2}"><title>${o.title}</title></rect>`
    : '';
  const pt = o.value === null || Number.isNaN(o.value) ? '' : html`<circle class="pt" cx="${at(o.value, o.domain)}" cy="${mid}" r="${hero ? 8 : 5}"><title>${o.title}</title></circle>`;
  return html`<svg class="strip${hero ? ' hero' : ''}" width="100%" height="${h}" role="img" aria-label="${o.title}"><line class="axis" x1="0%" x2="100%" y1="${mid}" y2="${mid}"/>${grid}${refs}${ci}${pt}${labels}</svg>`;
}

/** Only the tick labels of a domain, to head a column of strips. */
export function axisRow(domain: Domain, ticks: number[], signed = false): Raw {
  const fmt = (x: number) => (signed && x > 0 ? `+${x}` : x < 0 ? `−${Math.abs(x)}` : String(x));
  return html`<svg class="strip" width="100%" height="16" aria-hidden="true">${ticks.map((t) => html`<text class="tick" x="${at(t, domain)}" y="12" text-anchor="middle">${fmt(t)}</text>`)}</svg>`;
}

export function scoreDomain(): { domain: Domain; ticks: number[] } {
  return { domain: [0, 100], ticks: [0, 25, 50, 75, 100] };
}

/** A symmetric domain wide enough for every interval and the margin, in steps of 10. */
export function diffDomain(bounds: number[], margin: number): { domain: Domain; ticks: number[] } {
  const m = Math.min(100, Math.max(20, Math.ceil((Math.max(margin, ...bounds.map(Math.abs)) + 2) / 10) * 10));
  const step = m <= 30 ? 10 : m <= 60 ? 20 : 25;
  const ticks: number[] = [];
  for (let t = -Math.floor(m / step) * step; t <= m; t += step) ticks.push(t);
  return { domain: [-m, m], ticks };
}

/** The outcome mix of one arm as one bar, in the fixed outcome order. */
export function outcomeBar(byOutcome: Record<Outcome, number>, label: string): Raw {
  const total = OUTCOME_ORDER.reduce((s, o) => s + byOutcome[o], 0);
  if (!total) return html`<p class="quiet">No finished attempts.</p>`;
  let x = 0;
  const segs = OUTCOME_ORDER.filter((o) => byOutcome[o] > 0).map((o) => {
    const w = (byOutcome[o] / total) * 100;
    const s = outcomeState(o);
    const seg = html`<rect class="seg ${OUTCOME_FILL[o]}" x="${x.toFixed(3)}%" width="${w.toFixed(3)}%" y="2" height="20" rx="4"><title>${s.sign} ${s.word}: ${byOutcome[o]} of ${total}</title></rect>`;
    x += w;
    return seg;
  });
  return html`<svg class="bar" width="100%" height="24" role="img" aria-label="${label}">${segs}</svg>`;
}

export function outcomeLegend(): Raw {
  return html`<ul class="legend">${OUTCOME_ORDER.map((o) => {
    const s = outcomeState(o);
    return html`<li><svg width="14" height="14" aria-hidden="true"><rect class="seg ${OUTCOME_FILL[o]}" width="14" height="14" rx="3"/></svg><span class="sign" aria-hidden="true">${s.sign}</span> ${s.word}</li>`;
  })}</ul>`;
}

/** Tasks per bin of p; the bins are the figures' own. */
export function histogram(bins: { p: string; tasks: number }[], label: string): Raw {
  const max = Math.max(1, ...bins.map((b) => b.tasks));
  const H = 64;
  const w = 100 / bins.length;
  const bars = bins.map((b, i) => {
    const bh = b.tasks ? Math.max(3, (b.tasks / max) * H) : 0;
    const cx = `${(i * w + w / 2).toFixed(3)}%`;
    return html`${b.tasks ? html`<rect class="hbar" x="${(i * w + w * 0.18).toFixed(3)}%" width="${(w * 0.64).toFixed(3)}%" y="${14 + H - bh}" height="${bh}" rx="3"><title>p ${b.p}: ${b.tasks} task(s)</title></rect>` : ''}<text class="val" x="${cx}" y="${10 + H - bh}" text-anchor="middle">${b.tasks}</text><text class="tick" x="${cx}" y="${H + 30}" text-anchor="middle">${b.p}</text>`;
  });
  return html`<svg class="hist" width="100%" height="${H + 36}" role="img" aria-label="${label}"><line class="axis" x1="0%" x2="100%" y1="${14 + H}" y2="${14 + H}"/>${bars}</svg>`;
}

/** One arm's score per run over time; x is run order, y the fixed 0–100 score. */
export function historyChart(points: { score: number | null; interval: Interval | null; label: string; current: boolean }[], label: string): Raw {
  const H = 150;
  const top = 10;
  const y = (v: number) => top + H - (Math.min(100, Math.max(0, v)) / 100) * H;
  const n = points.length;
  const x = (i: number) => `${(n === 1 ? 50 : 4 + (i / (n - 1)) * 92).toFixed(3)}%`;
  const grid = [0, 25, 50, 75, 100].map(
    (t) => html`<line class="grid" x1="0%" x2="100%" y1="${y(t)}" y2="${y(t)}"/><text class="tick" x="0%" dx="-6" y="${y(t) + 4}" text-anchor="end">${t}</text>`,
  );
  const marks = points.map(
    (p, i) =>
      html`${p.interval ? html`<line class="hci" x1="${x(i)}" x2="${x(i)}" y1="${y(p.interval.hi)}" y2="${y(p.interval.lo)}"><title>${p.label}</title></line>` : ''}${
        p.score === null ? '' : html`<circle class="pt${p.current ? ' current' : ''}" cx="${x(i)}" cy="${y(p.score)}" r="${p.current ? 6 : 5}"><title>${p.label}</title></circle>`
      }<text class="tick" x="${x(i)}" y="${top + H + 18}" text-anchor="middle">${i + 1}</text>`,
  );
  return html`<svg class="histchart" width="100%" height="${H + top + 26}" role="img" aria-label="${label}">${grid}${marks}</svg>`;
}
