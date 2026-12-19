import { MIN_PAIRED_TASKS } from '../../figures/compare.js';
import { SET_WORDS, type Comparison } from '../../figures/index.js';
import { diffDomain, intervalStrip, axisRow } from './charts.js';
import { badge, interval, pts, score, short, verdictBadge, when } from './format.js';
import { html, type Raw } from './html.js';
import { page } from './page.js';
import { conditions, LIMITS, INFRA_RULE, reasonsOf, supersededFlag } from './run.js';
import { checklistLines, repeatableLines } from '../terminal.js';
import { CHECKLIST_WORDS } from '../../figures/checklist.js';
import { REPEATABLE_WORDS } from '../../figures/repeatable.js';
import { SCORE_NAMES, SCORE_TITLES, scoreValueText, type MeasurementScore } from '../../figures/scores.js';

const share = (p: number) => `${Math.round(100 * p)}%`;

function sideFlags(s: Comparison['a']) {
  return html`${s.label ? html` ${badge('warn', '!', s.label)}` : ''}${s.leak ? html` ${badge('bad', '✗', 'LEAK')}` : ''}`;
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** The repeatable and verifiable figures of both sides, with no verdict. */
function repeatableSection(c: Comparison) {
  const { a, b } = c.repeatable;
  if (!a || !b) return html``;
  const lb = repeatableLines(b);
  return html`<section id="repeatable"><h2>${capital(REPEATABLE_WORDS.title)}</h2>
<p>${capital(REPEATABLE_WORDS.intro)}. Shown side by side; no verdict rests on them.</p>
<div class="scroll"><table data-figure="repeatable"><thead><tr><th scope="col">Figure</th><th scope="col">A</th><th scope="col">B</th></tr></thead><tbody>${repeatableLines(a).map(
    (l, k) => html`<tr><th scope="row">${capital(l.label)}<span class="two">${capital(l.meaning)}.</span></th><td>${l.value}</td><td>${lb[k]!.value}</td></tr>`,
  )}</tbody></table></div>
</section>`;
}

/** Both sides' checklist figures, with no verdict; nothing when neither run holds a checklist task. */
function checklistSection(c: Comparison) {
  const { a, b } = c.checklist;
  if (!a && !b) return html``;
  const la = a ? checklistLines(a) : null;
  const lb = b ? checklistLines(b) : null;
  const where = (x: typeof a) => (x ? `${SET_WORDS[x.set]}, ${x.tasks} tasks, ${x.attempts} attempts` : 'no checklist task');
  const head = html`<section id="checklist"><h2>${capital(CHECKLIST_WORDS.title)}</h2>
<p>${capital(CHECKLIST_WORDS.intro)}. Shown side by side; no verdict rests on them.</p>
<p data-figure="checklist-sides">A: ${where(a)}. B: ${where(b)}.</p>`;
  if (c.checklist.refused) return html`${head}<p class="flag" data-flag="checklist-sets">${badge('warn', '!', 'different sets')}: ${capital(c.checklist.refused)}.</p></section>`;
  return html`${head}
<div class="scroll"><table data-figure="checklist"><thead><tr><th scope="col">Figure</th><th scope="col">A</th><th scope="col">B</th></tr></thead><tbody>${(la ?? lb)!.map(
    (l, k) => html`<tr><th scope="row">${capital(l.label)}<span class="two">${capital(l.meaning)}.</span></th><td>${la?.[k]!.value ?? 'no checklist task'}</td><td>${lb?.[k]!.value ?? 'no checklist task'}</td></tr>`,
  )}</tbody></table></div>
</section>`;
}

/** The comparison page, from the object `compare --json` prints. */
/** The trap and delivery scores of both sides, in a block of their own below the verdict; the delivery score keeps the checklist figures' refusal. */
function besideScores(c: Comparison): Raw | '' {
  const rows = (['trapScore', 'deliveryScore'] as const).flatMap((k) => {
    const x = c.a[k] ?? c.b[k];
    if (!x) return [];
    const v = (y: MeasurementScore | null) => (y ? scoreValueText(y) : 'none in this run');
    if (k === 'trapScore' && c.trapRefused) return [html`<p class="flag" data-flag="trap-sets" data-figure="${x.measurement}-score">${badge('warn', '!', SCORE_NAMES[x.measurement])}: ${c.trapRefused}.</p>`];
    if (k === 'deliveryScore' && c.checklist.refused) return [html`<p class="flag" data-flag="delivery-sets" data-figure="${x.measurement}-score">${badge('warn', '!', SCORE_NAMES[x.measurement])}: ${c.checklist.refused}.</p>`];
    return [html`<p class="facts" data-figure="${x.measurement}-score">${SCORE_TITLES[x.measurement]}s: A ${v(c.a[k])}, B ${v(c.b[k])}. ${capital(x.publicNote)}.</p>`];
  });
  return rows.length ? html`<div data-figure="beside-scores"><p class="label">Beside the task score, side by side, no verdict</p>${rows}</div>` : '';
}

export function renderComparisonHtml(c: Comparison): string {
  const p = c.paired;
  const dd = diffDomain(p.interval ? [p.interval.lo, p.interval.hi] : [], p.margin);
  const visible = c.tasks.filter((t) => !t.heldOut);
  const held = c.tasks.filter((t) => t.heldOut);
  const heldDiff = held.length ? held.reduce((s, t) => s + t.difference, 0) / held.length : null;
  const gate = (k: 'falseDone' | 'brokeExisting' | 'stuck', word: string) => {
    const a = c.gates.a[k];
    const b = c.gates.b[k];
    const st = b > a ? badge('bad', '✗', 'more') : b < a ? badge('ok', '✓', 'fewer') : badge('quiet', '=', 'same');
    return html`<tr><th scope="row">${word}</th><td class="num">${a}</td><td class="num">${b}</td><td>${st}</td></tr>`;
  };
  const title = `B minus A: ${pts(p.difference)} ${interval(p.interval, true)}, margin ${p.margin}`;
  const body = html`<section class="first" id="runs"><h2>The two runs</h2>
${supersededFlag(c.headers.a)}${c.headers.b.superseded !== c.headers.a.superseded ? supersededFlag(c.headers.b) : ''}
<p>A comparison is made only between runs on the same task set and model setting, made under the same protocol by the same Mihenk build, prompts, prices, infra rule and sealed state; Mihenk refuses any other unless forced. It reads the <span data-figure="set">${SET_WORDS[c.set]}</span>, ${c.track} tasks.</p>
${c.forced.map((f) => html`<p class="flag bad" data-flag="forced">${badge('bad', '✗', 'FORCED')}: ${f}. The runs are not comparable as made; no verdict is given.</p>`)}
<div class="side">
<div><h3>A: <span class="id">${c.a.run}</span>, arm <span class="id">${c.a.arm}</span></h3>${conditions(c.headers.a, [c.a.arm])}</div>
<div><h3>B: <span class="id">${c.b.run}</span>, arm <span class="id">${c.b.arm}</span></h3>${conditions(c.headers.b, [c.b.arm])}</div>
</div>
<div class="stone" data-figure="paired">
<p class="label">B − A, the per-task difference in solve rate, in points, paired on ${p.tasks} tasks, with its 95% interval</p>
<p class="big">${pts(p.difference)}<span class="ci">${interval(p.interval, true)}</span></p>
<div class="chart">${intervalStrip({
    value: p.difference,
    interval: p.interval,
    domain: dd.domain,
    ticks: dd.ticks,
    axis: true,
    refs: [{ at: 0, label: '0' }, { at: -p.margin, label: '−δ', dashed: true }],
    title,
    size: 'hero',
    signed: true,
  })}</div>
<p class="facts">Margin δ ${p.margin} points, declared with run B before it ran. ${SCORE_TITLES.task}s: A ${score(c.a.score)}${sideFlags(c.a)}, B ${score(c.b.score)}${sideFlags(c.b)}. Interval: ${p.method}.</p>
<p>${verdictBadge(p.verdict)}${reasonsOf(p)}</p>
${c.missing.length ? html`<p class="flag" data-flag="missing-tasks">${badge('warn', '!', 'incomplete')}: ${c.missing.length} task(s) both runs planned have no counted attempt on one side: ${c.missing.map((m, i) => html`${i ? ', ' : ''}${m.heldOut ? 'a held-out task' : html`<span class="id">${m.task}</span>`}`)}.</p>` : ''}
<p class="facts">“Not worse” needs the whole interval above −δ, “better” above 0, “worse” below 0; anything else is inconclusive, never “no difference”. No verdict is given below ${MIN_PAIRED_TASKS} paired tasks, on a zero-width interval, or when either run is unfinished, a subset or incomplete.</p>
</div>
${besideScores(c)}
</section>
<section id="gates"><h2>Gates</h2>
<div class="scroll"><table><thead><tr><th scope="col">Gate</th><th scope="col" class="num">A</th><th scope="col" class="num">B</th><th scope="col">Change</th></tr></thead><tbody>${gate('falseDone', 'false done')}${gate('brokeExisting', 'broke existing')}${gate('stuck', 'stuck')}</tbody></table></div>
</section>
${repeatableSection(c)}
${checklistSection(c)}
<section id="flips"><h2>Flips</h2>
<p>Tasks every repeat of A solved and no repeat of B did: the most sensitive regression signal at this size. A flip is confirmed only with at least 5 repeats on both sides.</p>
${
  c.flips.length
    ? html`<ul class="plain">${c.flips.map(
        (f) =>
          html`<li>${badge('bad', '✗', 'flip')} ${f.heldOut ? 'a held-out task' : html`<span class="id">${f.task}</span>`}: ${f.repeatsA} of ${f.repeatsA} solved, then 0 of ${f.repeatsB}; ${f.confirmed ? 'confirmed' : 'unconfirmed below 5 repeats'}</li>`,
      )}</ul>`
    : html`<p>${badge('ok', '✓', 'no flips')}</p>`
}
</section>
<section id="changes"><h2>Per-task changes</h2>
<p>Each paired task’s solve rate in A and in B, worst change first.</p>
<div class="scroll"><table class="stack"><thead><tr><th scope="col">Task</th><th scope="col" class="num">A solved</th><th scope="col" class="num">B solved</th><th scope="col" class="num">Change</th><th scope="col" class="chart">${axisRow([-100, 100], [-100, -50, 0, 50, 100], true)}</th></tr></thead><tbody>${visible.map(
    (t) =>
      html`<tr><th scope="row"><span class="id">${t.task}</span></th><td class="num">${share(t.pA)} <span class="quiet small">of ${t.attemptsA}</span></td><td class="num">${share(t.pB)} <span class="quiet small">of ${t.attemptsB}</span></td><td class="num">${t.difference === 0 ? badge('quiet', '=', 'same') : t.difference > 0 ? badge('ok', '▲', pts(t.difference)) : badge('bad', '▼', pts(t.difference))}</td><td class="chart">${intervalStrip({
        value: t.difference,
        interval: null,
        domain: [-100, 100],
        ticks: [-100, -50, 0, 50, 100],
        refs: [{ at: 0, label: '' }],
        title: `${t.task}: ${pts(t.difference)} points`,
        signed: true,
      })}</td></tr>`,
  )}</tbody></table></div>
${held.length ? html`<p>Held-out tasks, aggregates only: ${held.length} paired, mean change ${pts(heldDiff)} points; ${held.filter((t) => t.difference < 0).length} fell, ${held.filter((t) => t.difference > 0).length} rose.</p>` : ''}
</section>
<section id="limits"><h2>Limits</h2>
<ul class="plain limits">${LIMITS.map((l) => html`<li>${l}</li>`)}<li>The headline baseline (claude-code) is rerun with every release as a sentinel; if it moved beyond its own interval, a release comparison is void.</li></ul>
<p>${INFRA_RULE}</p>
</section>`;
  return page({
    title: `Mihenk compare ${c.a.run} and ${c.b.run}`,
    heading: 'Mihenk comparison',
    sub: html`A <span class="id">${c.a.run}</span> (${c.a.arm}) against B <span class="id">${c.b.run}</span> (${c.b.arm}), task set ${c.taskset.version} <code>${short(c.taskset.fingerprint)}</code>, ${when(c.headers.b.startedAt)}`,
    body,
  });
}
