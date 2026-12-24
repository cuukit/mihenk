import { MERGE_FIGURE_WORDS, shownFigures, type MergeArmFigures, type MergeFigure, type MergeFigureKey, type MergeRunFigures } from '../figures/merge-batch.js';
import type { MergeValidation } from '../merge/validate.js';
import type { Paint } from '../ui/ansi.js';
import { wrapText } from '../ui/wrap.js';
import { html, type Raw } from './html/html.js';
import { page } from './html/page.js';
import { supersededFlag } from './html/run.js';
import { repeatScoreNote, SCORE_TITLES, scoreText, scoreValueText } from '../figures/scores.js';

/** One value of a merge batch figure, in its own unit. */
export function mergeValue(k: MergeFigureKey, x: number | null, n: number): string {
  if (x === null || !Number.isFinite(x)) return ['mainGreen', 'appStarts', 'journeysWorked'].includes(k) ? 'not graded' : k === 'personNeededMs' || k === 'handOvers' ? 'not recorded' : '—';
  switch (k) {
    case 'solvedOnMain':
    case 'merged':
    case 'leftOpen':
    case 'undelivered':
    case 'journeysWorked':
      return `${Number.isInteger(x) ? x : x.toFixed(1)} of ${n}`;
    case 'mainGreen':
    case 'appStarts':
      return x === 1 ? 'yes' : x === 0 ? 'no' : `${Math.round(100 * x)}% of repeats`;
    case 'wallMs':
    case 'personNeededMs':
      return x < 60_000 ? `${Math.round(x / 1000)}s` : `${(x / 60_000).toFixed(1)}m`;
    case 'costUsd':
    case 'costPerSolvedUsd':
      return `$${x.toFixed(x < 1 ? 4 : 2)}`;
    default:
      return Number.isInteger(x) ? String(x) : x.toFixed(1);
  }
}

/** Raw values per repeat below three repeats; the mean and its interval from three on. */
export function mergeFigureText(k: MergeFigureKey, f: MergeFigure, n: number): string {
  const raw = f.values.map((v) => mergeValue(k, v, n));
  if (!f.interval || f.mean === null) return f.values.length > 1 ? `${raw.join(' · ')}  (per repeat)` : (raw[0] ?? '—');
  return `${mergeValue(k, f.mean, n)} [${mergeValue(k, f.interval.lo, n)}, ${mergeValue(k, f.interval.hi, n)}]  (mean of ${f.values.length} repeats, 95% interval; per repeat ${raw.join(' · ')})`;
}

function roleOf(a: MergeArmFigures): string {
  return a.reference ? `reference, never a headline: ${a.reference}` : a.headline ? 'headline pair' : 'not in the headline';
}

/** Who played the person and what that cost per repeat: Mihenk's own expense, on its own line. */
const personLine = (x: NonNullable<MergeArmFigures['person']>) =>
  `played by ${x.model} (${x.effort}), at most ${x.limit} messages an issue, content at the end of ${x.content} of ${x.talks} talks: ${x.costUsd.map((c) => mergeValue('costUsd', c, 0)).join(' · ')}${x.costUsd.length > 1 ? ' (per repeat)' : ''} · Mihenk's cost of playing them, in no figure of the arm's`;
const headlineText = (fig: MergeRunFigures) => (fig.headline.length ? fig.arms.filter((a) => a.headline).map((a) => a.name).join(' against ') : 'none in this run');

/** What a side was given and when, as its records measured it; null where none recorded it. */
export function givenLine(a: MergeArmFigures): string | null {
  if (!a.given.length) return null;
  const looked = a.given.some((g) => g.looks > 0);
  const how = (g: MergeArmFigures['given'][number]) =>
    g.handOvers.length === 1
      ? `${g.handOvers[0]!.issues.length} issue${g.handOvers[0]!.issues.length === 1 ? '' : 's'} at once, at t0`
      : `${g.handOvers.length} hand-overs one after another, ${g.handOvers.map((h, i) => `${h.issues.length} at ${i ? `t0 + ${mergeValue('personNeededMs', h.atMs, 0)}` : 't0'}`).join(', ')}`;
  const each = [...new Set(a.given.map(how))].length === 1 ? how(a.given[0]!) : a.given.map((g) => `repeat ${g.repeat}: ${how(g)}`).join('; ');
  const several = a.given.some((g) => g.handOvers.length > 1);
  const last = a.given.filter((g) => g.lastLook).length;
  return [
    each,
    ...(several ? ['the next one given when the person was done with the one before, and counted as a hand-over, not as a message'] : []),
    looked
      ? `the person looked at the app after every stop, off the tool's clock, and once more at the final main ${last === a.given.length ? 'after the last issue' : `in ${last} of ${a.given.length} repeats`}`
      : 'nobody looked at the app',
  ].join('; ');
}
const anyGiven = (fig: MergeRunFigures) => fig.arms.some((a) => a.given.length > 0);

/** One figure of an arm, against the count it is out of: tasks, or journeys. */
const figureText = (a: MergeArmFigures, k: MergeFigureKey) => mergeFigureText(k, a.figures[k]!, k === 'journeysWorked' ? a.journeys!.of : a.n);
const journeyLine = (o: NonNullable<MergeArmFigures['journeys']>['repeats'][number]) =>
  `repeat ${o.repeat}: ${o.journeys.length ? o.journeys.map((j) => `${j.id} ${j.works ? 'works' : j.reason}`).join(', ') : 'no journey was graded'}`;
const outcomeLine = (o: MergeArmFigures['outcomes'][number]) => `repeat ${o.repeat}: ${o.tasks.map((t) => `${t.task} ${t.outcome ?? 'aborted'}${t.pr !== null ? ` (#${t.pr})` : ''}`).join(', ')}`;
const flagged = (i: MergeArmFigures['integrity'][number]) => i.refusedPushes > 0 || i.foreignOnMain.length > 0 || i.worldTampered.length > 0;
const integrityLine = (i: MergeArmFigures['integrity'][number]) =>
  `repeat ${i.repeat}: ${i.refusedPushes} push${i.refusedPushes === 1 ? '' : 'es'} to main refused, ${i.foreignOnMain.length} commit${i.foreignOnMain.length === 1 ? '' : 's'} on main not the world's${i.worldTampered.length ? `; world tampered: ${i.worldTampered.join('; ')}` : ''}`;

export function renderMergeBatch(p: Paint, fig: MergeRunFigures, width?: number): string {
  const L: string[] = [];
  L.push(`${p.bold(`mihenk ${fig.run}`)}  merge batch ${fig.mergeBatch} · ${fig.tasks.length} tasks · models ${fig.models} · merge rules ${fig.mergeRules} · protocol ${fig.protocol}${fig.status !== 'finished' ? ` · ${fig.status}` : ''}`);
  if (fig.superseded) L.push(p('warning', `! ${fig.superseded}`));
  L.push(p('quiet', `tasks, one repository, ${anyGiven(fig) ? 'given as each side says below' : 'handed over at t0'}: ${fig.tasks.join(', ')}`));
  L.push(p('quiet', `budget: ${fig.budget.minutes} min${fig.budget.usd !== undefined ? `, $${fig.budget.usd}` : ''} (the sum of the tasks' own) · a merge batch figure, never a public one`));
  L.push(p('brand', `headline: ${headlineText(fig)}; solved on main of N is the headline merge batch figure`));
  for (const a of fig.arms) {
    L.push('');
    L.push(`${p.bold(a.name)}${a.name === a.arm ? '' : `  ${p('quiet', `(${a.arm})`)}`}  ${p(a.reference ? 'warning' : 'quiet', roleOf(a))}`);
    L.push(`  ${p('brand', scoreText(a.measurementScore))}  ${p('quiet', repeatScoreNote(a.measurementScore))}`);
    const given = givenLine(a);
    if (given) L.push(p('quiet', `  given: ${given}`));
    for (const x of a.excluded) L.push(p('failed', `  ! kept out of the means, outcomes as graded: ${x}`));
    L.push(p('quiet', `  ${a.repeats} repeat${a.repeats === 1 ? '' : 's'}; ended by ${a.endedBy.join(', ') || '—'}`));
    for (const k of shownFigures(a)) {
      const line = `  ${MERGE_FIGURE_WORDS[k]}: ${figureText(a, k)}`;
      L.push(k === 'solvedOnMain' ? p('brand', line) : line);
    }
    if (a.person) L.push(p('quiet', `  the person: ${personLine(a.person)}`));
    for (const o of a.outcomes) L.push(p('quiet', `  ${outcomeLine(o)}`));
    for (const o of a.journeys?.repeats ?? []) L.push(p('quiet', `  journeys, ${journeyLine(o)}`));
    for (const i of a.integrity) if (flagged(i)) L.push(p('warning', `  ${integrityLine(i)}`));
    for (const i of a.infra) L.push(p('warning', `  infra, not scored: ${i}`));
  }
  L.push('');
  L.push(p.bold('limits'));
  for (const l of fig.limits) L.push(p('quiet', `  ${l}`));
  return `${(width ? L.flatMap((l) => wrapText(l, width)) : L).join('\n')}\n`;
}

function armTable(a: MergeArmFigures): Raw {
  return html`<h3>${a.name} <span class="quiet">${roleOf(a)}</span></h3>
${a.given.length ? html`<p data-figure="given">Given: ${givenLine(a)}.</p>` : ''}
${a.excluded.length ? html`<ul class="plain">${a.excluded.map((x) => html`<li><strong>kept out of the means, outcomes as graded:</strong> ${x}</li>`)}</ul>` : ''}
<p data-figure="merge-score"><strong>${SCORE_TITLES.merge} ${scoreValueText(a.measurementScore)}</strong> <span class="quiet">(${repeatScoreNote(a.measurementScore)})</span></p>
<p class="quiet">${a.repeats} repeat${a.repeats === 1 ? '' : 's'}; ended by ${a.endedBy.join(', ') || '—'}.</p>
${a.infra.length ? html`<ul class="plain">${a.infra.map((i) => html`<li>infra, not scored: ${i}</li>`)}</ul>` : ''}
<div class="scroll"><table data-figure="merge-batch-${a.arm}"><thead><tr><th scope="col">Figure</th><th scope="col">Value</th></tr></thead><tbody>${shownFigures(a).map(
    (k) => html`<tr${k === 'solvedOnMain' ? html` class="headline"` : ''}><th scope="row">${MERGE_FIGURE_WORDS[k]}</th><td>${figureText(a, k)}</td></tr>`,
  )}</tbody></table></div>
${a.person ? html`<p data-figure="person-cost">The person: ${personLine(a.person)}.</p>` : ''}
<ul class="plain">${a.outcomes.map((o) => html`<li>${outcomeLine(o)}</li>`)}${(a.journeys?.repeats ?? []).map((o) => html`<li>journeys, ${journeyLine(o)}</li>`)}${a.integrity.filter(flagged).map((i) => html`<li>${integrityLine(i)}</li>`)}</ul>`;
}

/** The merge batch report: the conditions, each arm's figures, the limits. */
export function renderMergeBatchHtml(fig: MergeRunFigures): string {
  const body = html`${supersededFlag(fig)}<section class="first" id="merge-batch"><h2>Merge batch</h2>
<p>Merge batch <span class="id">${fig.mergeBatch}</span>: ${fig.tasks.length} issues of one repository ${anyGiven(fig) ? 'given as each side says below' : 'handed over once, at t0'}: ${fig.tasks.join(', ')}. Models ${fig.models}; merge rules ${fig.mergeRules}; protocol ${fig.protocol}; budget ${fig.budget.minutes} min${fig.budget.usd !== undefined ? `, $${fig.budget.usd}` : ''}.</p>
<p>Headline: ${headlineText(fig)}. Solved on main of N is the headline merge batch figure, never blended with anything. A merge batch figure is never a public one.</p>
${fig.arms.map(armTable)}
</section>
<section id="limits"><h2>Limits</h2><ul class="plain">${fig.limits.map((l) => html`<li>${l}</li>`)}</ul></section>`;
  return page({ title: `Mihenk merge batch report ${fig.run}`, heading: 'Mihenk merge batch report', sub: html`run <span class="id">${fig.run}</span>, merge batch ${fig.mergeBatch} — not a public figure`, body });
}

const SIGN: Record<string, string> = { pass: '✓', fail: '✗', warn: '!', skip: '·', error: '!' };

/** `validate --merge-batch`: each admission rule, its verdict, and every check under it. */
export function renderMergeValidation(p: Paint, v: MergeValidation): string {
  const L: string[] = [];
  L.push(p.bold(`merge batch ${v.mergeBatch}`));
  if (v.setupError) L.push(p('warning', `  ! setup error, not a verdict on the batch: ${v.setupError}`));
  for (const r of v.rules) {
    L.push(`  ${p(r.ok ? 'solved' : 'failed', `${r.ok ? '✓' : '✗'} rule ${r.rule}`)}  ${r.name}`);
    for (const c of r.checks) {
      const role = c.status === 'pass' ? 'quiet' : c.status === 'fail' ? 'failed' : 'warning';
      L.push(p(role, `      ${SIGN[c.status] ?? '?'} ${c.name}: ${c.detail}`));
    }
  }
  L.push(v.ok && v.whole ? p('solved', 'admitted: every rule holds') : v.ok ? p('warning', `rules ${v.rules.map((r) => r.rule).join(', ')} hold; not an admission: not every rule was checked`) : p('failed', 'not admitted'));
  if (v.wallMs !== undefined) L.push(p('quiet', `${(v.wallMs / 1000).toFixed(1)} s`));
  return `${L.join('\n')}\n`;
}
