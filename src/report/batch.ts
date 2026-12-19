import { BATCH_FIGURE_WORDS, BATCH_FIGURES, type BatchArmFigures, type BatchFigure, type BatchFigureKey, type BatchRunFigures } from '../figures/batch.js';
import type { Paint } from '../ui/ansi.js';
import { wrapText } from '../ui/wrap.js';
import { html, type Raw } from './html/html.js';
import { page } from './html/page.js';
import { supersededFlag } from './html/run.js';
import { repeatScoreNote, SCORE_TITLES, scoreText, scoreValueText } from '../figures/scores.js';

/** One value of a figure, in its own unit. */
export function batchValue(k: BatchFigureKey, x: number | null, n: number): string {
  if (x === null || !Number.isFinite(x)) return k === 'peakParallelism' ? 'not measurable' : '—';
  switch (k) {
    case 'solved':
    case 'delivered':
    case 'undelivered':
      return `${Number.isInteger(x) ? x : x.toFixed(1)} of ${n}`;
    case 'donePrecision':
      return `${Math.round(100 * x)}%`;
    case 'wallMs':
    case 'timeToFirstSolvedMs':
      return x < 60_000 ? `${Math.round(x / 1000)}s` : `${(x / 60_000).toFixed(1)}m`;
    case 'solvedPerHour':
      return x.toFixed(2);
    case 'costUsd':
    case 'costPerSolvedUsd':
      return `$${x.toFixed(x < 1 ? 4 : 2)}`;
    default:
      return Number.isInteger(x) ? String(x) : x.toFixed(1);
  }
}

/** Raw counts per repeat below three repeats; the mean and its interval from three on. */
export function batchFigureText(k: BatchFigureKey, f: BatchFigure, n: number): string {
  const raw = f.values.map((v) => batchValue(k, v, n));
  if (!f.interval || f.mean === null) return f.values.length > 1 ? `${raw.join(' · ')}  (per repeat)` : (raw[0] ?? '—');
  return `${batchValue(k, f.mean, n)} [${batchValue(k, f.interval.lo, n)}, ${batchValue(k, f.interval.hi, n)}]  (mean of ${f.values.length} repeats, 95% interval; per repeat ${raw.join(' · ')})`;
}

function roleOf(a: BatchArmFigures): string {
  return a.reference ? `reference, never a headline: ${a.reference}` : a.headline ? 'headline pair' : 'not in the headline';
}

export function renderBatch(p: Paint, fig: BatchRunFigures, width?: number): string {
  const L: string[] = [];
  L.push(`${p.bold(`mihenk ${fig.run}`)}  batch ${fig.batch} · ${fig.tasks.length} tasks · models ${fig.models} · batch rules ${fig.batchRules} · protocol ${fig.protocol}${fig.status !== 'finished' ? ` · ${fig.status}` : ''}`);
  if (fig.superseded) L.push(p('warning', `! ${fig.superseded}`));
  L.push(p('quiet', `tasks, in the order handed over: ${fig.tasks.join(', ')}`));
  L.push(p('quiet', `budget: ${fig.budget.minutes} min${fig.budget.usd !== undefined ? `, $${fig.budget.usd}` : ''} (the sum of the tasks' own) · a batch figure, never a public one`));
  L.push(p('brand', `headline: ${fig.headline.length ? fig.headline.join(' against ') : 'none in this run'}; solved of N is the headline batch figure`));
  for (const a of fig.arms) {
    L.push('');
    L.push(`${p.bold(a.arm)}  ${p(a.reference ? 'warning' : 'quiet', roleOf(a))}`);
    L.push(`  ${p('brand', scoreText(a.measurementScore))}  ${p('quiet', repeatScoreNote(a.measurementScore))}`);
    L.push(p('quiet', `  ${a.repeats} repeat${a.repeats === 1 ? '' : 's'}; ended by ${a.endedBy.join(', ') || '—'}`));
    for (const k of BATCH_FIGURES) {
      const f = a.figures[k];
      const line = `  ${BATCH_FIGURE_WORDS[k]}: ${batchFigureText(k, f, a.n)}`;
      L.push(k === 'solved' ? p('brand', line) : line);
    }
    L.push(p('quiet', `  parallelism: ${a.parallelismNote}`));
    if (a.concurrency !== undefined) L.push(p('quiet', `  concurrency: ${JSON.stringify(a.concurrency)}`));
    for (const i of a.infra) L.push(p('warning', `  infra, not scored: ${i}`));
  }
  L.push('');
  L.push(p.bold('limits'));
  for (const l of fig.limits) L.push(p('quiet', `  ${l}`));
  return `${(width ? L.flatMap((l) => wrapText(l, width)) : L).join('\n')}\n`;
}

export function renderBatchComparison(p: Paint, c: { a: BatchRunFigures; b: BatchRunFigures }, width?: number): string {
  const L: string[] = [];
  L.push(`${p.bold('mihenk compare')}  batch ${c.a.batch} · ${c.a.tasks.length} tasks · models ${c.a.models} · batch rules ${c.a.batchRules}`);
  L.push(p('quiet', `${c.a.run} beside ${c.b.run}: the figures side by side, no verdict`));
  for (const banner of new Set([c.a.superseded, c.b.superseded].filter((x): x is string => !!x))) L.push(p('warning', `! ${banner}`));
  const arms = c.a.arms.filter((x) => c.b.arms.some((y) => y.arm === x.arm));
  for (const a of arms) {
    const b = c.b.arms.find((y) => y.arm === a.arm)!;
    L.push('');
    L.push(`${p.bold(a.arm)}  ${p(a.reference ? 'warning' : 'quiet', roleOf(a))}`);
    L.push(`  ${scoreText(a.measurementScore)}  |  ${scoreValueText(b.measurementScore)}  ${p('quiet', repeatScoreNote(a.measurementScore))}`);
    for (const k of BATCH_FIGURES) L.push(`  ${BATCH_FIGURE_WORDS[k]}: ${batchFigureText(k, a.figures[k], a.n)}  |  ${batchFigureText(k, b.figures[k], b.n)}`);
  }
  return `${(width ? L.flatMap((l) => wrapText(l, width)) : L).join('\n')}\n`;
}

function armTable(a: BatchArmFigures): Raw {
  return html`<h3>${a.arm} <span class="quiet">${roleOf(a)}</span></h3>
<p data-figure="batch-score"><strong>${SCORE_TITLES.batch} ${scoreValueText(a.measurementScore)}</strong> <span class="quiet">(${repeatScoreNote(a.measurementScore)})</span></p>
<p class="quiet">${a.repeats} repeat${a.repeats === 1 ? '' : 's'}; ended by ${a.endedBy.join(', ') || '—'}. Parallelism: ${a.parallelismNote}.${a.concurrency !== undefined ? ` Concurrency: ${JSON.stringify(a.concurrency)}.` : ''}</p>
${a.infra.length ? html`<ul class="plain">${a.infra.map((i) => html`<li>infra, not scored: ${i}</li>`)}</ul>` : ''}
<div class="scroll"><table data-figure="batch-${a.arm}"><thead><tr><th scope="col">Figure</th><th scope="col">Value</th></tr></thead><tbody>${BATCH_FIGURES.map(
    (k) => html`<tr${k === 'solved' ? html` class="headline"` : ''}><th scope="row">${BATCH_FIGURE_WORDS[k]}</th><td>${batchFigureText(k, a.figures[k], a.n)}</td></tr>`,
  )}</tbody></table></div>`;
}

/** The batch section of the HTML report: the conditions, each arm's figures, the limits. */
export function renderBatchHtml(fig: BatchRunFigures): string {
  const body = html`${supersededFlag(fig)}<section class="first" id="batch"><h2>Batch</h2>
<p>Batch <span class="id">${fig.batch}</span>: ${fig.tasks.length} tasks handed over once, at t0, in this order: ${fig.tasks.join(', ')}. Models ${fig.models}; batch rules ${fig.batchRules}; protocol ${fig.protocol}; budget ${fig.budget.minutes} min${fig.budget.usd !== undefined ? `, $${fig.budget.usd}` : ''}.</p>
<p>Headline: ${fig.headline.length ? fig.headline.join(' against ') : 'none in this run'}. Solved of N is the headline batch figure, never blended with anything. A batch figure is never a public one.</p>
${fig.arms.map(armTable)}
</section>
<section id="limits"><h2>Limits</h2><ul class="plain">${fig.limits.map((l) => html`<li>${l}</li>`)}</ul></section>`;
  return page({ title: `Mihenk batch report ${fig.run}`, heading: 'Mihenk batch report', sub: html`run <span class="id">${fig.run}</span>, batch ${fig.batch} — not a public figure`, body });
}
