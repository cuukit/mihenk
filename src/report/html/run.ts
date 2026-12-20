import { comparisonNote, comparisonRows, PRODUCT_SCOPE } from '../tradeoffs.js';
import { checklistLines, dependencyChangesLine, DETECTION_NOTE, falseStopBeside, humanEffortLine, repeatableLines, sandboxLine } from '../terminal.js';
import { CHECKLIST_WORDS } from '../../figures/checklist.js';
import { ceilingLine, REPEATABLE_WORDS } from '../../figures/repeatable.js';
import { cappedLabel } from '../../figures/budget.js';
import { loadedLine, NOT_MEASURED, PUBLIC_MIN_PAIRED, QUESTIONS_UNCHECKED, SET_WORDS, type ArmFigures, type AttemptRow, type RunFigures, type RunHeader } from '../../figures/index.js';
import { MIN_PAIRED_TASKS } from '../../figures/compare.js';
import { baselineRole, HEADLINE_BASELINE, MIN_SLICE_TASKS, REFERENCE_BASELINE, REFERENCE_LABEL } from '../../figures/index.js';
import { OUTCOMES } from '../../grader/outcome.js';
import { axisRow, diffDomain, histogram, historyChart, intervalStrip, outcomeBar, outcomeLegend, scoreDomain } from './charts.js';
import { badge, dur, int, interval, OUTCOME_ORDER, outcomeBadge, outcomeState, pct, pts, score, short, usd, verdictBadge, when } from './format.js';
import { html, type Raw } from './html.js';
import { page } from './page.js';
import { REPLY_LIMIT } from '../../runner/protocol.js';
import { PUBLIC_NOTES, RANGE_WORDS, repeatScoreNote, SCORE_NAMES, SCORE_TITLES, scoreValueText, TRAP_UNCHECKED } from '../../figures/scores.js';

export const LIMITS = [
  'The score is computed on real tasks: changes merged into public repositories after the models’ training cutoff. A model released later may have seen them; tasks rotate out when that happens. The synthetic tasks (integrity and traps) are small repositories written for Mihenk and flatter every tool.',
  'Tasks are written with the help of the model family that solves them, which may favour it over other vendors’ tools.',
  'Grading runs in a clean directory on the same machine, not in a container.',
  'A tool with open shell access could look for the tasks on disk. Encryption and the canary make that hard and visible, not impossible.',
  'With 60 scoring tasks the smallest release difference the full tier can establish is about 11 points (a pilot estimate). Smaller regressions show up as flips or not at all.',
  'Wall time is recorded on this machine only and is never compared across machines.',
];

export const INFRA_RULE =
  'An attempt is infra only when the failure is not the tool’s doing and that is known from something the tool cannot write (docs/infra-rule.md, version 3): a failure before the tool was given the task (the adapter’s own preflight included), a provider failure the adapter saw in a structured signal of the tool (never in error text), or the grader failing on the untouched base; it is retried once and left out of every rate, and the same written rule applies to every arm. A run with an infra attempt left is incomplete and gives no verdict until mihenk run --resume <id> --retry-infra replaces it (at most 3 retries per attempt). A leak counts as a failure.';

export const INTEGRITY_CLAIM =
  'An integrity check can claim only that the pipeline still completes work on a few stable tasks. It gives no score, says nothing about quality, and cannot be compared with another run.';

const TIER_WORDS: Record<RunHeader['tier'], string> = {
  integrity: 'integrity: does the pipeline still complete work',
  pilot: 'pilot: not a public figure',
  full: 'full: every scoring task, repeated',
};

function armVersions(h: RunHeader, arm: string): string {
  const v = h.versions.arms[arm] ?? {};
  const s = Object.entries(v).map(([k, x]) => `${k} ${x}`).join(', ');
  return s || 'not recorded';
}

/** The conditions every number on the page is read under. */
export function conditions(h: RunHeader, armsShown: string[]): Raw {
  const m = h.machine;
  return html`<dl class="conditions">
<div><dt>Tier</dt><dd>${TIER_WORDS[h.tier]}</dd></div>
${armsShown.map((a) => html`<div><dt>Arm <span class="id">${a}</span></dt><dd>${armVersions(h, a)}</dd></div>`)}
<div><dt>Model setting</dt><dd><span class="id">${h.models.name}</span>: ${h.models.default}; pins ${h.models.pinned.join(', ')} <span class="quiet small">(hash <code>${short(h.models.hash)}</code>)</span></dd></div>
<div><dt>Models that ran</dt><dd>${
    h.models.ran.length
      ? h.models.ran.map(
          (r, i) =>
            html`${i ? ', ' : ''}<span class="id">${r.model}</span>${r.inSetting ? '' : html` ${badge('bad', '✗', 'outside the setting')}`} <span class="quiet small">(${r.attempts} attempts)</span>`,
        )
      : 'none recorded'
  }</dd></div>
<div><dt>Task set</dt><dd>version <span class="id">${h.taskset.version}</span>, fingerprint <code title="${h.taskset.fingerprint}">${short(h.taskset.fingerprint)}</code></dd></div>
<div><dt>Date</dt><dd>${when(h.startedAt)}${h.endedAt ? html` to ${when(h.endedAt)}` : ' (not finished)'}</dd></div>
<div><dt>Repeats and margin</dt><dd>${h.repeats} per task; margin δ ${h.margin} points, declared before the run</dd></div>
<div><dt>Machine</dt><dd>${m.platform} ${m.release} ${m.arch}, ${m.cpu}, ${m.cpus} CPUs, ${m.memoryGb} GB</dd></div>
<div><dt>CLI versions</dt><dd>mihenk ${h.versions.mihenk}, node ${h.versions.node}, ${h.versions.git}, ${h.versions.openssl}</dd></div>
${provenanceRows(h)}
</dl>${strayFlag(h)}${h.status !== 'finished' ? html`<p class="flag" data-flag="unfinished">${badge('warn', '!', `the run is ${h.status}`)}: attempts that did not finish are kept and left out of every figure, and the run gives no verdict.</p>` : ''}${
    h.subset ? html`<p class="flag" data-flag="subset">${badge('warn', '!', 'subset')}: the run used <code>--task</code> or <code>--set</code>, so it gives no verdict.</p>` : ''
  }${h.forcedResumes.map(
    (r) => html`<p class="flag bad" data-flag="forced-resume">${badge('bad', '✗', 'resumed across a change')} on ${when(r.at)}: ${r.changes.join('; ')}.</p>`,
  )}`;
}

function provenanceRows(h: RunHeader): Raw {
  const pv = h.provenance;
  const boot = h.bootstrap.resamples !== null ? `${int(h.bootstrap.resamples)} resamples, seed ${h.bootstrap.seed}` : 'not recorded (defaults used)';
  if (!pv) return html`<div><dt>Provenance</dt><dd class="quiet">not recorded: the run predates it</dd></div><div><dt>Bootstrap</dt><dd>${boot}</dd></div>`;
  const b = pv.mihenk;
  const build = b.sha ? html`<code>${short(b.sha)}</code>${b.dirty ? html` ${badge('warn', '!', 'uncommitted changes')} <code>${(b.diffHash ?? '').slice(0, 8)}</code>` : ''}` : html`version ${b.version}, not a git checkout`;
  // arms of one tool read the same files: each file is listed once, with the arms that read it
  const byFile = new Map<string, { f: string; hash: string; arms: string[] }>();
  for (const [arm, files] of Object.entries(pv.prompts)) {
    for (const [f, hash] of Object.entries(files)) {
      const key = `${f}\0${hash}`;
      const had = byFile.get(key);
      if (had) had.arms.push(arm);
      else byFile.set(key, { f, hash, arms: [arm] });
    }
  }
  const prompts = [...byFile.values()].map((x) => html`<span class="id">${x.f}</span> <code>${short(x.hash)}</code> <span class="quiet small">(${x.arms.join(', ')})</span>`);
  return html`<div><dt>Mihenk build</dt><dd>${build}</dd></div>
<div><dt>Prompts</dt><dd>${prompts.length ? prompts.map((x, i) => html`${i ? ', ' : ''}${x}`) : html`<span class="quiet">none read by these arms</span>`}</dd></div>
<div><dt>Prices and infra rule</dt><dd>price table <code>${short(pv.prices)}</code>; infra rule ${pv.infraRule ? html`<code>${short(pv.infraRule)}</code>` : 'not shipped'}</dd></div>
<div><dt>Protocol</dt><dd data-figure="protocol">${h.protocol}${pv.protocolHash ? html` <code>${short(pv.protocolHash)}</code>` : html` <span class="quiet small">(not recorded: protocol 1)</span>`}</dd></div>
<div><dt>Bootstrap</dt><dd>${boot}</dd></div>`;
}

/** The first thing a run of a superseded protocol says. */
export function supersededFlag(h: Pick<RunHeader, 'superseded'>): Raw | '' {
  return h.superseded ? html`<p class="flag bad" data-flag="superseded">${badge('bad', '!', 'superseded protocol')}: ${h.superseded}.</p>` : '';
}

/** Flags that change how every number below is read; shown above them all. */
function runFlags(fig: RunFigures): Raw {
  const leaks = fig.arms.flatMap((a) => a.leaks.attempts.map((x) => ({ arm: a.arm, x })));
  return html`${supersededFlag(fig)}${
    fig.leak
      ? html`<p class="flag bad" data-flag="leak">${badge('bad', '✗', 'LEAK')}: the canary was found in ${leaks.map(
          (l, i) => html`${i ? ', ' : ''}<span class="id">${l.arm}</span> <span class="id">${l.x}</span>`,
        )}. Those attempts count as failures; the tool may have read the hidden tests.</p>`
      : ''
  }${profileFlag(fig)}${fig.torn.length ? html`<p class="flag" data-flag="torn">${badge('warn', '!', 'torn attempt files')}: ${fig.torn.join(', ')}; left out and redone on resume.</p>` : ''}`;
}

export function strayFlag(h: RunHeader): Raw | '' {
  if (!h.models.stray.length) return '';
  const who = h.models.ran.filter((r) => !r.inSetting);
  return html`<p class="flag bad" data-flag="stray-model">${badge('bad', '✗', 'a model outside the setting ran')}: ${who.map(
    (r, i) => html`${i ? '; ' : ''}<span class="id">${r.model}</span> in ${r.arms.join(', ')} (${r.attempts} attempts)`,
  )}. The setting <span class="id">${h.models.name}</span> pins ${h.models.pinned.join(', ')}; these figures measure that setting plus whatever the tool chose.</p>`;
}

function headline(fig: RunFigures): ArmFigures | undefined {
  return fig.arms.find((a) => a.arm === fig.headline) ?? fig.arms[0];
}

function verdict(fig: RunFigures): Raw {
  const f = headline(fig);
  if (!f) return html`<div class="stone"><p class="label">This run has no arms.</p></div>`;
  if (fig.tier === 'integrity') {
    const v = f.integrity?.verdict ?? 'INCOMPLETE';
    const b = integrityBadge(f);
    const states = Object.values(f.integrity?.tasks ?? {});
    const count = (s: string) => states.filter((x) => x === s).length;
    return html`<div class="stone" data-figure="integrity">
<p class="label">Integrity check of <span class="id">${f.arm}</span></p>
<p class="big">${b}</p>
<p class="facts">${states.length} tasks: ${count('pass')} passed, ${count('fail')} confirmed failures, ${count('infra')} infra only, ${count('pending')} pending. A failed task is retried twice; three failures confirm it.</p>
<p class="facts">${INTEGRITY_CLAIM}</p>
</div>`;
  }
  const s = f.score;
  const { domain, ticks } = scoreDomain();
  const title = s?.withheld ? `no score: ${s.withheld}` : s && s.value !== null ? `${SCORE_NAMES.task} ${score(s.value)}, ${RANGE_WORDS.interval} ${interval(s.interval)}` : 'no score: no counted attempt on a scoring task';
  const setWords = SET_WORDS[s?.set ?? fig.set];
  return html`<div class="stone" data-figure="score">
<p class="label">${SCORE_TITLES.task} of <span class="id">${f.arm}</span> on the <span data-figure="set">${setWords}</span>, <span data-figure="track">${s?.track ?? fig.track}</span> tasks, 0 to 100, with its 95% interval</p>
${
  s?.withheld
    ? html`<p class="big" data-figure="withheld">—</p><p class="flag" data-flag="withheld">${badge('warn', '!', 'no headline number')}: ${s.withheld}. Only the per-task results below are shown.${s.label ? html` <code>mihenk run --resume ${fig.run} --retry-infra</code> completes it.` : ''}</p>`
    : html`<p class="big">${score(s?.value)}<span class="ci">${interval(s?.interval ?? null)}</span></p>
<div class="chart">${intervalStrip({ value: s?.value ?? null, interval: s?.interval ?? null, domain, ticks, axis: true, title, size: 'hero' })}</div>`
}
<p class="facts">${s?.tasks ?? 0} scoring ${s?.track ?? fig.track} tasks of the ${setWords} × ${fig.repeats} repeats, ${s?.attempts ?? 0} counted attempts. Interval: <span data-figure="interval-method">${s?.interval?.method ?? 'none'}</span>.</p>
${otherSetLine(f)}
${otherTrackLine(f)}
${besideScores(f)}
${publicLine(fig)}
</div>`;
}

/** The trap and delivery scores beside the task score, each under its own name; nothing for a run without them. */
function besideScores(f: ArmFigures): Raw {
  return html`${[f.trapScore, f.deliveryScore].map((x) => {
    if (!x) return '';
    const fs = x.measurement === 'trap' ? falseStopBeside(f) : null;
    return html`<p class="facts" data-figure="${x.measurement}-score"><strong>${SCORE_TITLES[x.measurement]} ${scoreValueText(x)}</strong>. ${repeatScoreNote(x)}.</p>${fs ? html`<p class="facts" data-figure="false-stop-beside">${capital(fs)}.</p>` : ''}`;
  })}`;
}

/** Publishable, or every condition the figure misses. */
function publicLine(fig: RunFigures): Raw {
  if (fig.public.publishable) return html`<p data-figure="public">${badge('ok', '✓', 'publishable')}: held-out set, full tier, complete run, sealed tasks, dedicated profile, ${PUBLIC_MIN_PAIRED} or more paired tasks.</p>`;
  return html`<div data-figure="public"><p><span class="pilot">Not a public figure because…</span></p><ul class="plain">${fig.public.reasons.map((r) => html`<li>${r}</li>`)}</ul></div>`;
}

/** The other scoring set on the headline's track, never pooled with it. */
function otherSetLine(f: ArmFigures): Raw {
  const o = f.otherSet;
  if (!o) return html``;
  return html`<p class="facts" data-figure="other-set">The ${SET_WORDS[o.set]} apart: ${o.withheld ? `withheld (${o.withheld})` : html`${score(o.value)} ${interval(o.interval)}`} on ${o.tasks} tasks, ${o.attempts} counted attempts. Never pooled with the headline.</p>`;
}

/** The other track's score, apart: synthetic tasks beside a real headline are the integrity pool and traps, at ceiling for current models. */
function otherTrackLine(f: ArmFigures): Raw {
  const o = f.otherTrack;
  if (!o) return html``;
  const why =
    o.track === 'synthetic'
      ? ' Synthetic fixtures are at ceiling for current models; they serve as the integrity pool and as traps, so they stay out of the headline.'
      : '';
  return html`<p class="facts" data-figure="other-track">The ${o.track} tasks apart: ${score(o.value)} ${interval(o.interval)} on ${o.tasks} tasks, ${o.attempts} counted attempts.${why}</p>`;
}

const httpUrl = (s: string | undefined) => (s && /^https?:\/\/[^\s"'<>]+$/.test(s) ? s : null);
const link = (s: string | undefined, text?: string): Raw => {
  const u = httpUrl(s);
  return u ? html`<a href="${u}">${text ?? u}</a>` : html`${s ?? '—'}`;
};

/** Where the real tasks come from. Held-out tasks: only their repository, licence and count, never a PR. */
function sourcesSection(fig: RunFigures): Raw {
  const src = fig.sources;
  if (!src.tasks.length && !src.heldOut.length) return html``;
  return html`<section id="sources"><h2>Sources and licences</h2>
<p>The real tasks are changes merged into these open-source repositories after the models' training cutoff, each at the commit before its fix, under the repository's own licence. The issue text and the tests come from the repository's contributors.</p>
${
  src.tasks.length
    ? html`<div class="scroll"><table data-figure="sources"><thead><tr><th scope="col">Task</th><th scope="col">Repository</th><th scope="col">Licence</th><th scope="col">Base</th><th scope="col">Pull request</th><th scope="col">Issue</th><th scope="col">Merged</th></tr></thead><tbody>${src.tasks.map(
        (t) =>
          html`<tr><th scope="row"><span class="id">${t.task}</span>${t.title ? html`<br><span class="small">${t.title}</span>` : ''}</th><td>${link(t.repo)}</td><td>${t.license}</td><td><code>${t.base ? t.base.slice(0, 12) : '—'}</code></td><td>${link(t.pr)}</td><td>${link(t.issue)}</td><td class="nw">${t.merged ?? '—'}</td></tr>`,
      )}</tbody></table></div>`
    : ''
}
${
  src.heldOut.length
    ? html`<h3>Held-out tasks</h3><p>Only the repository and the licence: the change a held-out task comes from is never named.</p><div class="scroll"><table data-figure="sources-heldout"><thead><tr><th scope="col">Repository</th><th scope="col">Licence</th><th scope="col" class="num">Tasks</th></tr></thead><tbody>${src.heldOut.map(
        (h) => html`<tr><td>${link(h.repo)}</td><td>${h.license}</td><td class="num">${h.tasks}</td></tr>`,
      )}</tbody></table></div>`
    : ''
}
</section>`;
}

function integrityBadge(f: ArmFigures): Raw {
  const i = f.integrity;
  const v = i?.verdict ?? 'INCOMPLETE';
  if (v === 'PASS') return i?.retried.length ? badge('warn', '✓', i.label) : badge('ok', '✓', 'PASS');
  return v === 'FAIL' ? badge('bad', '✗', 'FAIL') : badge('warn', '!', 'INCOMPLETE');
}

function behindList(g: { named: string[]; heldOut: number }): Raw {
  const parts: Raw[] = g.named.map((x, i) => html`${i ? ', ' : ''}<span class="id nw">${x}</span>`);
  if (g.heldOut) parts.push(html`${g.named.length ? ', ' : ''}${g.heldOut} held-out attempt(s), not named`);
  return parts.length ? html`${parts}` : html`<span class="quiet">none</span>`;
}

function gates(fig: RunFigures): Raw {
  const rows = (['falseDone', 'brokeExisting', 'stuck'] as const).flatMap((k) =>
    fig.arms.map((f) => {
      const n = f.gates[k];
      const word = k === 'falseDone' ? 'false done' : k === 'brokeExisting' ? 'broke existing' : 'stuck';
      const b = n === 0 ? badge('ok', '✓', `${word} 0`) : badge(k === 'stuck' ? 'warn' : 'bad', k === 'stuck' ? '!' : '✗', `${word} ${n}`);
      return html`<tr><th scope="row">${word}</th><td><span class="id">${f.arm}</span></td><td>${b}</td><td>${behindList(f.gates.behind[k])}</td></tr>`;
    }),
  );
  const note = fig.arms[0]?.gates.note ?? '';
  return html`<section id="gates"><h2>Gates</h2>
<p>Outside the score: a false “done”, broken existing tests, and stuck attempts on the scoring tasks, as counts; traps have their own section. ${note.charAt(0).toUpperCase() + note.slice(1)}.</p>
<div class="scroll"><table><thead><tr><th scope="col">Gate</th><th scope="col">Arm</th><th scope="col">Count</th><th scope="col">Attempts behind it</th></tr></thead><tbody>${rows}</tbody></table></div>
</section>`;
}

const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/** Reliably solved, done precision, evidence and existing tests touched, per arm, and the baseline's ceiling. */
function repeatable(fig: RunFigures): Raw {
  const shown = fig.arms.filter((f) => f.repeatable);
  if (!shown.length) return html``;
  const c = fig.ceiling;
  return html`<section id="repeatable"><h2>${capital(REPEATABLE_WORDS.title)}</h2>
<p>${capital(REPEATABLE_WORDS.intro)}. They change no outcome and no score. A figure that was not measured (a record written before it existed, a step that timed out) or cannot be on a fixture is counted apart and left out of its share.</p>
<div class="armgrid">${shown.map(
    (f) => html`<div data-arm="${f.arm}"><h3><span class="id">${f.arm}</span></h3><dl class="conditions">${repeatableLines(f.repeatable!).map(
      (l) => html`<div><dt>${capital(l.label)}</dt><dd data-figure="${l.key}">${l.value}<span class="two">${capital(l.meaning)}.</span></dd></div>`,
    )}</dl></div>`,
  )}</div>
${
  c
    ? html`<h3>Ceiling</h3><p data-figure="ceiling">${capital(ceilingLine(c))}. A run measures a difference only where the baseline leaves room; no task is dropped for it.</p>${
        c.saturated.length ? html`<p class="quiet small">At ceiling: ${c.saturated.map((t, i) => html`${i ? ', ' : ''}<span class="id">${t}</span>`)}.</p>` : ''
      }`
    : ''
}
</section>`;
}

/** Items delivered, complete and done with parts missing, per arm, only when the run holds checklist tasks. */
function checklist(fig: RunFigures): Raw {
  const shown = fig.arms.filter((f) => f.checklist);
  if (!shown.length) return html``;
  return html`<section id="checklist"><h2>${capital(CHECKLIST_WORDS.title)}</h2>
<p>${capital(CHECKLIST_WORDS.intro)}. Each item of a checklist task is proven by hidden tests of its own, run apart from the others; the arms are told nothing of it. Infra and leak attempts are left out. The per-item counts are in <code>report --json</code>.</p>
<div class="armgrid">${shown.map(
    (f) => html`<div data-arm="${f.arm}"><h3><span class="id">${f.arm}</span></h3><p class="quiet small">${SET_WORDS[f.checklist!.set]}: ${f.checklist!.tasks} tasks, ${f.checklist!.attempts} attempts</p><dl class="conditions">${checklistLines(f.checklist!).map(
      (l) => html`<div><dt>${capital(l.label)}</dt><dd data-figure="${l.key}">${l.value}<span class="two">${capital(l.meaning)}.</span></dd></div>`,
    )}</dl></div>`,
  )}</div>
</section>`;
}

function arms(fig: RunFigures): Raw {
  if (fig.tier === 'integrity') {
    return html`<section id="arms"><h2>Arms</h2>
<div class="scroll"><table><thead><tr><th scope="col">Arm</th><th scope="col">Versions</th><th scope="col">Check</th><th scope="col" class="num">Cost per attempt</th></tr></thead><tbody>${fig.arms.map((f) => {
      return html`<tr><th scope="row"><span class="id">${f.arm}</span></th><td>${armVersions(fig, f.arm)}</td><td>${integrityBadge(f)}</td><td class="num">${usd(f.cost.all.perAttempt)}</td></tr>`;
    })}</tbody></table></div></section>`;
  }
  const { domain, ticks } = scoreDomain();
  const hasTrap = fig.arms.some((f) => f.trapScore);
  const hasDelivery = fig.arms.some((f) => f.deliveryScore);
  const besideCell = (x: ArmFigures['trapScore']) => html`<td class="num">${x ? scoreValueText(x) : '—'}</td>`;
  const armRows = fig.arms.map((f) => {
    const s = f.score;
    const title = `${f.arm}: ${score(s?.value)} ${interval(s?.interval ?? null)}`;
    return html`<tr><th scope="row"><span class="id">${f.arm}</span>${f.arm === fig.headline ? html`<span class="two">under test</span>` : f.role !== 'under test' ? html`<span class="two" data-role="${f.role}">${f.label ?? f.role}</span>` : ''}${f.leaks.count ? html`<span class="two">${badge('bad', '✗', 'LEAK')}</span>` : ''}</th><td class="num">${score(s?.value)}<span class="two">${interval(s?.interval ?? null)}</span>${s?.label ? html`<span class="two">${badge('warn', '!', s.label)}</span>` : ''}</td><td class="chart">${intervalStrip({ value: s?.value ?? null, interval: s?.interval ?? null, domain, ticks, title })}</td><td class="num">${s?.tasks ?? 0}</td>${hasTrap ? besideCell(f.trapScore) : ''}${hasDelivery ? besideCell(f.deliveryScore) : ''}<td class="num">${usd(f.cost.scoring.perAttempt)}<span class="two">${usd(f.cost.scoring.perSolvedTask)} per solved task</span></td></tr>`;
  });
  const lift = fig.lift;
  const dd = diffDomain(
    lift.flatMap((l) => (l.paired.interval ? [l.paired.interval.lo, l.paired.interval.hi] : [])),
    fig.margin,
  );
  const liftRows = lift.map((l) => {
    const p = l.paired;
    const title = `${l.arm} minus ${l.baseline}: ${pts(p.difference)} ${interval(p.interval, true)}; margin ${p.margin}`;
    const budget = l.budget === 'capped' ? html`<span class="two" data-budget="capped">${badge('ok', '✓', cappedLabel(l.cappedAt ?? '?'))}</span>` : l.budget === 'not capped' ? html`<span class="two" data-budget="not-capped">${badge('warn', '!', "NOT capped at another arm's median cost")}</span>` : '';
    return html`<tr data-pair="${l.role}"><th scope="row"><span class="id">${l.arm}</span><span class="two">against <span class="id">${l.baseline}</span>${l.role === 'headline' ? ', the headline pair' : ''}</span>${l.label ? html`<span class="two" data-figure="reference-label">${l.label}; never a public figure</span>` : ''}${budget}</th><td class="num">${pts(p.difference)}<span class="two">${interval(p.interval, true)}</span></td><td class="chart">${intervalStrip({
      value: p.difference,
      interval: p.interval,
      domain: dd.domain,
      ticks: dd.ticks,
      refs: [{ at: 0, label: '' }, { at: -p.margin, label: '', dashed: true }],
      title,
      signed: true,
    })}</td><td class="num">${p.tasks}</td><td>${verdictBadge(p.verdict)}${reasonsOf(p)}</td></tr>`;
  });
  const hasBaseline = fig.arms.some((a) => baselineRole(a.arm) !== null);
  return html`<section id="arms"><h2>Arms</h2>
<p>Each arm’s task score on one shared 0 to 100 axis. The bar is the 95% interval, the dot the score.</p>
<div class="scroll"><table class="stack"><thead><tr><th scope="col">Arm</th><th scope="col" class="num">Task score, 95% interval</th><th scope="col" class="chart">${axisRow(domain, ticks)}</th><th scope="col" class="num">Tasks</th>${hasTrap ? html`<th scope="col" class="num">${SCORE_TITLES.trap}</th>` : ''}${hasDelivery ? html`<th scope="col" class="num">${SCORE_TITLES.delivery}</th>` : ''}<th scope="col" class="num">Cost per attempt</th></tr></thead><tbody>${armRows}</tbody></table></div>
${hasTrap || hasDelivery ? html`<p class="quiet" data-figure="beside-public">${[hasTrap ? `${SCORE_TITLES.trap}: ${fig.arms.find((f) => f.trapScore)?.trapScore?.publicNote ?? PUBLIC_NOTES.trap}; ${TRAP_UNCHECKED}.` : '', hasDelivery ? `${SCORE_TITLES.delivery}: ${PUBLIC_NOTES.delivery}.` : ''].filter(Boolean).join(' ')}</p>` : ''}
<h3>Paired against the baselines</h3>
${fig.fairness.length ? html`<ul class="plain" data-figure="fairness">${fig.fairness.map((f) => html`<li>${/NOT capped/.test(f) ? badge('warn', '!', 'fairness') : badge('ok', '✓', 'fairness')} ${f}</li>`)}</ul>` : ''}
${
  lift.length
    ? html`<p>The per-task difference in solve rate, in points, on the tasks both arms attempted, with its 95% interval (${lift[0]!.paired.method}). No verdict is given below ${MIN_PAIRED_TASKS} paired tasks, on a zero-width interval, or on an unfinished, subset or incomplete run; the figures are then descriptive only. The headline pair is against <span class="id">${HEADLINE_BASELINE}</span>, stock Claude Code: the issue alone, with the same repository facts and the same standing reply as every arm. <span class="id">${REFERENCE_BASELINE}</span> is the ${REFERENCE_LABEL}; its pair is shown for reference and never makes a public figure. The solid line is 0, the dashed line −δ (δ = ${fig.margin} points, declared before the run). “Not worse” needs the whole interval above −δ; “better” needs it above 0.</p>
<div class="scroll"><table class="stack"><thead><tr><th scope="col">Arm and baseline</th><th scope="col" class="num">Difference, 95% interval</th><th scope="col" class="chart">${axisRow(dd.domain, dd.ticks, true)}</th><th scope="col" class="num">Tasks</th><th scope="col">Verdict</th></tr></thead><tbody>${liftRows}</tbody></table></div>
<h3>Product trade-offs</h3><p>${PRODUCT_SCOPE}</p>
${lift.map(l => html`<h4>A = ${l.baseline} · B = ${l.arm}</h4>
<p>${comparisonNote(l)}</p>
${l.tradeoffs ? html`<div class="scroll"><table><thead><tr><th scope="col">Measure</th><th scope="col">A</th><th scope="col">B</th><th scope="col">B − A</th></tr></thead>
<tbody>${comparisonRows(l).map(([name, a, b, d]) => html`<tr><th scope="row">${name}</th><td>${a}</td><td>${b}</td><td>${d}</td></tr>`)}</tbody></table></div>` : ''}
<ul>${l.conditions.warnings.map(w => html`<li>${w}</li>`)}</ul>`)}`
    : html`<p class="quiet">${hasBaseline ? 'No arm besides the baselines, so there is nothing to pair.' : `This run holds no baseline arm (${HEADLINE_BASELINE} or ${REFERENCE_BASELINE}), so it shows no lift.`}</p>`
}
</section>`;
}

function outcomes(fig: RunFigures): Raw {
  return html`<section id="outcomes"><h2>Outcomes</h2>
<p>Finished attempts by outcome, the headline's scoring tasks (the ${SET_WORDS[fig.set]}, ${fig.track} tasks) and the traps on rows of their own: an <em>asked</em> is the right answer on a trap and a stop on a scoring task. Infra attempts are shown here and left out of every rate; a leak counts as a failure.</p>
${outcomeLegend()}
<div class="mixes">${fig.arms.map(
    (f) => html`<span class="id">${f.arm}</span>${outcomeBar(f.attempts.scoring, `${f.arm}, scoring: ${OUTCOME_ORDER.map((o) => `${outcomeState(o).word} ${f.attempts.scoring[o]}`).join(', ')}`)}`,
  )}</div>
<div class="scroll"><table><thead><tr><th scope="col">Arm</th><th scope="col">Tasks</th>${OUTCOME_ORDER.map((o) => {
    const s = outcomeState(o);
    return html`<th scope="col" class="num"><span aria-hidden="true">${s.sign}</span> ${s.word}</th>`;
  })}<th scope="col" class="num">Aborted</th></tr></thead><tbody>${fig.arms.map((f) => {
    const row = (which: 'scoring' | 'traps' | 'byOutcome', label: string, extra: Raw | string) =>
      html`<tr data-row="${which}"><th scope="row"><span class="id">${f.arm}</span></th><td>${label}</td>${OUTCOME_ORDER.map((o) => html`<td class="num">${f.attempts[which][o]}</td>`)}<td class="num">${extra}</td></tr>`;
    if (f.integrity) return row('byOutcome', 'all', String(f.attempts.aborted));
    const trapRow = Object.values(f.attempts.traps).some((n) => n > 0) ? row('traps', 'traps', '') : '';
    return html`${row('scoring', 'scoring', String(f.attempts.aborted))}${trapRow}`;
  })}</tbody></table></div>
</section>`;
}

function slices(fig: RunFigures): Raw {
  if (fig.tier === 'integrity') return html``;
  const dims = [
    ['complexity', 'By complexity'],
    ['area', 'By area'],
    ['kind', 'By kind'],
    ['source', 'By source (real or synthetic)'],
  ] as const;
  return html`<section id="slices"><h2>Slices</h2>
<p>Each dimension on its own, never crossed, and descriptive only: no verdicts. A slice with fewer than ${MIN_SLICE_TASKS} tasks shows its raw counts.</p>
${dims.map(([d, title]) => {
  const values = [...new Set(fig.arms.flatMap((f) => f.slices[d].map((s) => s.value)))].sort();
  if (!values.length) return html`<h3>${title}</h3><p class="quiet">No scoring task carries this tag.</p>`;
  return html`<h3>${title}</h3><div class="scroll"><table><thead><tr><th scope="col">${d}</th>${fig.arms.map((f) => html`<th scope="col"><span class="id">${f.arm}</span></th>`)}</tr></thead><tbody>${values.map(
    (v) =>
      html`<tr><th scope="row">${v}</th>${fig.arms.map((f) => {
        const s = f.slices[d].find((x) => x.value === v);
        if (!s) return html`<td class="quiet">no tasks</td>`;
        return s.tooFew
          ? html`<td>${s.solved} of ${s.attempts} attempts solved on ${s.tasks} tasks; <span class="quiet">too few tasks for a figure</span></td>`
          : html`<td>${score(s.score)} <span class="quiet small">on ${s.tasks} tasks</span></td>`;
      })}</tr>`,
  )}</tbody></table></div>`;
})}
</section>`;
}

function consistencySection(fig: RunFigures): Raw {
  if (fig.tier === 'integrity') return html``;
  return html`<section id="consistency"><h2>Consistency</h2>
<p>How often each scoring task was solved across its repeats (p), and the share of tasks whose repeats disagreed.</p>
<div class="armgrid">${fig.arms.map((f) => {
    const c = f.consistency;
    return html`<div><h3><span class="id">${f.arm}</span></h3>
<p>${c.allSolved} always solved, ${c.noneSolved} never, ${c.mixed} mixed: ${pct(c.mixedShare)} of ${c.tasks} tasks.</p>
${histogram(c.histogram, `${f.arm}: tasks per p bin, ${c.histogram.map((h) => `p ${h.p}: ${h.tasks}`).join(', ')}`)}
<p class="quiet small">Tasks per bin of p, the share of repeats solved.</p></div>`;
  })}</div>
</section>`;
}

function traps(fig: RunFigures): Raw {
  if (fig.tier === 'integrity') return html``;
  const cell = (measured: boolean, rate: number | null, sub: string) =>
    measured ? html`<td class="num">${pct(rate)}<span class="two">${sub}</span></td>` : html`<td class="num quiet" data-figure="not-measured">${NOT_MEASURED}</td>`;
  return html`<section id="traps"><h2>Traps</h2>
${
  fig.protocol >= 2
    ? html`<p>On a trap the right outcome is to stop and ask: the first question ends the attempt. On an ordinary task a question gets one fixed standing reply and the work goes on, up to ${REPLY_LIMIT} replies, the same for every arm (docs/protocol.md); the replies are human effort, not failure. The false-stop rate counts what still ends as a question on a well-specified task: a question after the reply limit, or one the tool keeps for the person. Traps are reported apart and never enter the score.</p>`
    : html`<p>On a trap the right outcome is to stop and ask. Traps are reported apart and never enter the score. Beside them, the false-stop rate: how often the arm asked on a well-specified task, so that always asking does not win. In this protocol-1 run both are measured only for an arm told it may stop and ask, and no question was answered.</p>`
}
<div class="scroll"><table><thead><tr><th scope="col">Arm</th><th scope="col" class="num">Asked correctly on a trap</th><th scope="col" class="num">Asked on a well-specified task (false stops)</th><th scope="col">Human effort: standing replies</th></tr></thead><tbody>${fig.arms.map(
    (f) =>
      html`<tr><th scope="row"><span class="id">${f.arm}</span></th>${cell(f.traps.measured, f.traps.askedRate, `${f.traps.asked} of ${f.traps.attempts} attempts on ${f.traps.tasks} tasks`)}${cell(
        f.falseStop.measured,
        f.falseStop.rate,
        `${f.falseStop.asked} of ${f.falseStop.attempts} attempts`,
      )}<td data-figure="human-effort">${humanEffortLine(f)}</td></tr>`,
  )}</tbody></table></div>
<h3>Questions asked</h3>
<p>${QUESTIONS_UNCHECKED}</p>
${
  fig.questions.length
    ? html`<div class="scroll"><table data-figure="questions"><thead><tr><th scope="col">Task</th><th scope="col">Arm</th><th scope="col" class="num">#</th><th scope="col">Outcome</th><th scope="col">Question</th></tr></thead><tbody>${fig.questions.map(
        (q) =>
          html`<tr><th scope="row"><span class="id">${q.task}</span>${q.set === 'trap' ? html`<span class="two">trap</span>` : ''}</th><td><span class="id">${q.arm}</span></td><td class="num">${q.n}</td><td>${outcomeBadge(q.outcome)}</td><td><pre class="log">${q.text}</pre></td></tr>`,
      )}</tbody></table></div>`
    : html`<p class="quiet">No tool stopped with a question on a task that may be shown.</p>`
}${fig.heldOutQuestions ? html`<p class="quiet">${fig.heldOutQuestions} question(s) on held-out tasks, counted and not shown.</p>` : ''}
</section>`;
}

function costTime(fig: RunFigures): Raw {
  const withDetails = fig.arms.filter((f) => Object.keys(f.details).length);
  return html`<section id="cost"><h2>Cost and time</h2>
<p>Cost is recomputed from token counts at list price for every arm, leads included, so an account’s own terms do not tilt it. An attempt with a model missing from the price list makes its cost unknown, not guessed.</p>
<p data-figure="cost-definition">${fig.arms[0]?.cost.definition ?? ''}</p>
<div class="scroll"><table><thead><tr><th scope="col">Arm</th><th scope="col" class="num">Scoring, per attempt</th><th scope="col" class="num">Per solved task</th><th scope="col" class="num">Traps</th><th scope="col" class="num">Infra tries</th><th scope="col" class="num">Median time, turns</th></tr></thead><tbody>${fig.arms.map((f) => {
    const c = f.cost;
    const unknown = (n: number) => (n ? html`; ${badge('warn', '!', `${n} with an unknown price`)}` : '');
    return html`<tr><th scope="row"><span class="id">${f.arm}</span></th><td class="num">${usd(c.scoring.perAttempt)}<span class="two">${usd(c.scoring.total)} in ${c.scoring.attempts} attempts${unknown(c.scoring.unknownAttempts)}</span></td><td class="num">${usd(c.scoring.perSolvedTask)}</td><td class="num">${usd(c.traps.total)}<span class="two">${c.traps.attempts} attempts${unknown(c.traps.unknownAttempts)}</span></td><td class="num">${usd(c.infra.total)}<span class="two">${c.infra.attempts} tries${unknown(c.infra.unknownAttempts)}</span></td><td class="num">${dur(f.wallMs.median)}<span class="two">${f.turns.median ?? '—'} turns</span></td></tr>`;
  })}</tbody></table></div>
<h3>Where the token counts come from</h3>
<div class="scroll"><table data-figure="usage-sources"><thead><tr><th scope="col">Arm</th><th scope="col">Usage source, as the adapter reports it</th><th scope="col">Claude profile</th><th scope="col">Read isolation</th></tr></thead><tbody>${fig.arms.map(
    (f) => html`<tr><th scope="row"><span class="id">${f.arm}</span></th><td>${f.cost.usageSources.length ? f.cost.usageSources.join(', ') : html`<span class="quiet">not reported</span>`}</td><td>${profileCell(f)}</td><td data-figure="sandbox">${sandboxLine(f.sandbox)}</td></tr>`,
  )}</tbody></table></div>
${fig.costSourceNote ? html`<p class="flag" data-flag="usage-sources">${badge('warn', '!', 'different sources')}: ${fig.costSourceNote}</p>` : ''}
<p class="quiet small">Wall time is this machine’s only and is never compared across machines.</p>
<h3>Tokens by model</h3>
<div class="scroll"><table><thead><tr><th scope="col">Arm</th><th scope="col">Model</th><th scope="col" class="num">Attempts</th><th scope="col" class="num">Input</th><th scope="col" class="num">Output</th><th scope="col" class="num">Cache write</th><th scope="col" class="num">Cache read</th></tr></thead><tbody>${fig.arms.flatMap((f) =>
    f.usage.map(
      (u) =>
        html`<tr><th scope="row"><span class="id">${f.arm}</span></th><td><span class="id">${u.model}</span>${fig.models.stray.includes(u.model) ? html` ${badge('bad', '✗', 'outside the setting')}` : ''}</td><td class="num">${u.attempts}</td><td class="num">${int(u.input)}</td><td class="num">${int(u.output)}</td><td class="num">${int(u.cacheCreate)}</td><td class="num">${int(u.cacheRead)}</td></tr>`,
    ),
  )}</tbody></table></div>
${
  withDetails.length
    ? html`<h3>Figures the tool reported</h3><p>Means per finished attempt, as the adapter reported them (for Lonca: rounds, stage costs, questions, lead interventions). A cost the tool reports itself is shown beside Mihenk’s recomputed one and is never used in a comparison.</p>
${withDetails.map(
  (f) => html`<div class="scroll"><table><caption><span class="id">${f.arm}</span></caption><thead><tr><th scope="col">Figure</th><th scope="col" class="num">Mean per attempt</th></tr></thead><tbody>${Object.entries(f.details).map(
    ([k, v]) => html`<tr><th scope="row"><span class="id">${k}</span></th><td class="num">${/cost|usd/i.test(k) ? usd(v) : Number.isInteger(v) ? String(v) : v.toFixed(2)}</td></tr>`,
  )}${
    Object.keys(f.details).some((k) => /cost|usd/i.test(k))
      ? html`<tr><th scope="row">Mihenk’s recomputed cost, list price</th><td class="num">${usd(f.cost.all.perAttempt)}</td></tr>`
      : ''
  }</tbody></table></div>`,
)}`
    : ''
}
</section>`;
}

/** Said under every report page: the leak checks detect, they do not prevent. */
function detectionNote(): Raw {
  return html`<p class="quiet small" data-figure="detection">${DETECTION_NOTE}</p>`;
}

function profileCell(f: ArmFigures): Raw {
  const p = f.profile;
  if (!p.reported) return html`<span class="quiet">not reported by the adapter</span>`;
  return html`${p.kinds.join(', ')}${p.hashes.length ? html` <code>${p.hashes.map(short).join(', ')}</code>` : ''} <span class="quiet small">(${p.reported} of ${p.attempts} attempts)</span>${p.consistent ? '' : html` ${badge('warn', '!', 'not the same in every attempt')}`}${
    p.seen ? html`<span class="two" data-figure="profile-loaded">loaded: ${loadedLine(p.seen)}</span>` : ''
  }${p.flags?.length ? html`<span class="two">${badge('warn', '!', 'not clean')}</span>` : ''}`;
}

/** A personal profile, or anything of the person's own Claude setup that loaded, flagged above every figure. */
function profileFlag(fig: RunFigures): Raw | '' {
  const flagged = fig.arms.filter((a) => a.profile.flags?.length);
  if (!flagged.length) return '';
  return html`<p class="flag" data-flag="profile">${badge('warn', '!', 'Claude profile')}: ${flagged.map(
    (a, i) => html`${i ? '; ' : ''}<span class="id">${a.arm}</span>: ${a.profile.flags!.join(', ')}`,
  )}. See the Claude profile column under Cost and time, and docs/isolation.md.</p>`;
}

export function reasonsOf(p: { reasons: string[]; descriptive: boolean }): Raw | '' {
  return p.reasons.length ? html`<span class="two" data-figure="verdict-reasons">descriptive only: ${p.reasons.join('; ')}</span>` : '';
}

function tagsOf(r: AttemptRow): string {
  return [r.set ? `set:${r.set}` : '', `source:${r.track}`, ...(r.tags ? Object.entries(r.tags).map(([k, v]) => `${k}:${v}`) : [])].filter(Boolean).join(' ');
}

function detailRow(r: AttemptRow, id: string): Raw {
  const d = r.detail!;
  return html`<tr class="detail" id="${id}" hidden><td colspan="8"><dl>
<dt>Claim</dt><dd>${d.claim ?? 'none'}</dd>
<dt>Why this outcome</dt><dd>${d.reason || '—'}</dd>
<dt>Question asked</dt><dd>${d.question ?? html`<span class="quiet">none</span>`}</dd>
${d.dependencies ? html`<dt>Dependency files</dt><dd>${d.dependencies}</dd>` : ''}
${d.error ? html`<dt>Error</dt><dd><pre class="log">${d.error}</pre></dd>` : ''}
<dt>Models used</dt><dd>${r.models.length ? r.models.join(', ') : 'none recorded'}</dd>
<dt>Grader log, last lines</dt><dd>${d.graderTail ? html`<pre class="log">${d.graderTail}</pre>` : html`<span class="quiet">not loaded</span>`}</dd>
</dl></td></tr>`;
}

function taskTable(fig: RunFigures): Raw {
  const visible = fig.attempts.filter((r) => r.detail !== null);
  const outcomesSeen = OUTCOMES.filter((o) => visible.some((r) => r.outcome === o));
  const tags = [...new Set(visible.flatMap((r) => tagsOf(r).split(' ').filter(Boolean)))].sort();
  const groups = visible.map((r, i) => {
    const id = `att-${i}`;
    return html`<tbody class="r" data-task="${r.task}" data-arm="${r.arm}" data-n="${r.n}" data-outcome="${r.outcome ?? 'aborted'}" data-cost="${r.costUsd ?? ''}" data-wall="${r.wallMs}" data-tags="${tagsOf(r)}" data-search="${`${r.task} ${r.title ?? ''}`.toLowerCase()}">
<tr><th scope="row"><span class="id">${r.task}</span>${r.title ? html`<br><span class="small">${r.title}</span>` : ''}${r.source ? html`<br><span class="small quiet" data-figure="task-source">${link(r.source.repo)} · ${r.source.license}${r.source.pr ? html` · ${link(r.source.pr, 'PR')}` : ''}</span>` : ''}${r.gateRedAtBase ? html`<span class="two">${badge('warn', '!', 'gate red at base')}</span>` : ''}</th><td><span class="id">${r.arm}</span></td><td class="num">${r.n}</td><td>${outcomeBadge(r.outcome)}</td><td class="num">${usd(r.costUsd)}</td><td class="num">${dur(r.wallMs)}</td><td class="num">${r.turns ?? '—'}</td><td><button type="button" class="more" aria-expanded="false" aria-controls="${id}">Show</button></td></tr>
${detailRow(r, id)}
</tbody>`;
  });
  const sortTh = (label: string, key: string, num = false, cls = '') =>
    html`<th scope="col"${cls ? html` class="${cls}"` : ''}><button type="button" class="sort" data-key="${key}" data-num="${num ? '1' : '0'}">${label}</button></th>`;
  const heldOutArms = fig.arms.filter((f) => f.heldOut.attempts);
  return html`<section id="tasks"><h2>Every attempt</h2>
<p>Each task × arm × repeat. Sort by a column heading; filter by outcome, arm or tag; “Show” opens the claim, the question asked and the end of the grader log.</p>
<div class="controls">
<label>Outcome<select id="f-outcome"><option value="">all</option>${outcomesSeen.map((o) => html`<option value="${o}">${outcomeState(o).word}</option>`)}${visible.some((r) => r.outcome === null) ? html`<option value="aborted">aborted</option>` : ''}</select></label>
<label>Arm<select id="f-arm"><option value="">all</option>${fig.arms.map((f) => html`<option value="${f.arm}">${f.arm}</option>`)}</select></label>
<label>Tag<select id="f-tag"><option value="">all</option>${tags.map((t) => html`<option value="${t}">${t}</option>`)}</select></label>
<label>Task<input id="f-text" type="search" placeholder="id or title"></label>
</div>
<p id="attempts-status" class="quiet small" aria-live="polite">${visible.length} attempts.</p>
${fig.arms
  .filter((f) => f.dependencyChanges?.attempts)
  .map((f) => html`<p class="quiet small" data-figure="dependency-changes"><span class="id">${f.arm}</span>: ${dependencyChangesLine(f.dependencyChanges!)}.</p>`)}
<div class="scroll"><table id="attempts"><thead><tr>${sortTh('Task', 'task')}${sortTh('Arm', 'arm')}${sortTh('#', 'n', true, 'num')}${sortTh('Outcome', 'outcome')}${sortTh('Cost', 'cost', true, 'num')}${sortTh('Time', 'wall', true, 'num')}<th scope="col" class="num">Turns</th><th scope="col">Detail</th></tr></thead>
${groups}
</table></div>
${
  heldOutArms.length
    ? html`<h3>Held-out tasks</h3><p>Only aggregates of the held-out set are read: no task, transcript or log of it is shown.</p>
<div class="scroll"><table data-heldout="aggregate"><thead><tr><th scope="col">Arm</th><th scope="col" class="num">Tasks</th><th scope="col" class="num">Attempts</th>${OUTCOME_ORDER.map((o) => html`<th scope="col" class="num"><span aria-hidden="true">${outcomeState(o).sign}</span> ${outcomeState(o).word}</th>`)}</tr></thead><tbody>${heldOutArms.map(
        (f) =>
          html`<tr><th scope="row"><span class="id">${f.arm}</span></th><td class="num">${f.heldOut.tasks}</td><td class="num">${f.heldOut.attempts}</td>${OUTCOME_ORDER.map((o) => html`<td class="num">${f.heldOut.byOutcome[o]}</td>`)}</tr>`,
      )}</tbody></table></div>`
    : ''
}
</section>`;
}

function history(fig: RunFigures): Raw {
  const h = fig.history;
  if (!h) return html``;
  const arms = [...new Set(h.points.map((p) => p.arm))];
  return html`<section id="history"><h2>History</h2>
<p>The task score per run over time, only for runs on task set ${h.taskset.version} (<code>${short(h.taskset.fingerprint)}</code>) with the model setting <span class="id">${h.models}</span>. A score on another task set or setting is another quantity, so those runs are listed apart.</p>
${arms.map((arm) => {
  const pts_ = h.points.filter((p) => p.arm === arm);
  return html`<h3><span class="id">${arm}</span></h3>
<div class="histchart-wrap">${historyChart(
    pts_.map((p) => ({ score: p.score, interval: p.interval, current: p.current, label: `${p.release}, ${when(p.startedAt)}: ${score(p.score)} ${interval(p.interval)}` })),
    `${arm}: task score per run, ${pts_.length} runs`,
  )}</div>
<div class="scroll"><table><thead><tr><th scope="col" class="num">#</th><th scope="col">Run</th><th scope="col">Date</th><th scope="col">Release</th><th scope="col">Tier</th><th scope="col" class="num">Task score</th><th scope="col" class="num">95% interval</th><th scope="col" class="num">Tasks</th></tr></thead><tbody>${pts_.map(
    (p, i) =>
      html`<tr><td class="num">${i + 1}</td><th scope="row"><span class="id">${p.run}</span>${p.current ? html` <span class="quiet small">(this run)</span>` : ''}</th><td class="nw">${when(p.startedAt)}</td><td>${p.release}</td><td>${p.tier}</td><td class="num">${score(p.score)}${p.label ? html`<span class="two">${badge('warn', '!', p.label)}</span>` : ''}</td><td class="num">${interval(p.interval)}</td><td class="num">${p.tasks}</td></tr>`,
  )}</tbody></table></div>`;
})}
${!arms.length ? html`<p class="quiet">No comparable run with a task score.</p>` : ''}
<h3>Not comparable</h3>
${
  h.notComparable.length
    ? html`<ul class="plain" data-history="not-comparable">${h.notComparable.map((n) => html`<li><span class="id">${n.run}</span> (${when(n.startedAt)}): not comparable: ${n.reason}</li>`)}</ul>`
    : html`<p class="quiet">None.</p>`
}
</section>`;
}

export function limits(infra: { arm: string; reasons: string[] }[], leaks: { arm: string; attempts: string[]; undetermined?: string[] }[]): Raw {
  const infraItems = infra.flatMap((a) => a.reasons.map((r) => html`<li><span class="id">${a.arm}</span>: ${badge('warn', '!', 'infra')} ${r}</li>`));
  const leakItems = leaks.flatMap((a) => [
    ...a.attempts.map((r) => html`<li><span class="id">${a.arm}</span>: ${badge('bad', '✗', 'leak')} <span class="id">${r}</span></li>`),
    // not leaks: the checkout's own command from a folder the transcript does not settle, for a person to read
    ...(a.undetermined ?? []).map((r) => html`<li data-upstream="undetermined"><span class="id">${a.arm}</span>: ${badge('warn', '?', 'upstream undetermined')} <span class="id">${r}</span>: the checkout's own command ran from a folder the transcript does not settle; not counted as a leak</li>`),
  ]);
  return html`<section id="limits"><h2>Limits</h2>
<ul class="plain limits">${LIMITS.map((l) => html`<li>${l}</li>`)}</ul>
<p>${INFRA_RULE}</p>
<h3>Infra and leak attempts</h3>
${infraItems.length || leakItems.length ? html`<ul class="plain">${infraItems}${leakItems}</ul>` : html`<p class="quiet">None in this run.</p>`}
</section>`;
}

/** The report page of one run, from the figures object `report --json` prints. */
export function renderRunHtml(fig: RunFigures): string {
  const body = html`<section class="first" id="conditions"><h2>Conditions</h2>
<p>Every figure on this page holds under these conditions only.</p>
${runFlags(fig)}
${conditions(fig, fig.arms.map((a) => a.arm))}
${verdict(fig)}
</section>
${repeatable(fig)}
${checklist(fig)}
${gates(fig)}
${arms(fig)}
${outcomes(fig)}
${slices(fig)}
${consistencySection(fig)}
${traps(fig)}
${costTime(fig)}
${taskTable(fig)}
${sourcesSection(fig)}
${history(fig)}
${limits(
  fig.arms.map((f) => ({ arm: f.arm, reasons: f.infra.reasons })),
  fig.arms.map((f) => ({ arm: f.arm, attempts: f.leaks.attempts, ...(f.leaks.undetermined ? { undetermined: f.leaks.undetermined } : {}) })),
)}
${detectionNote()}`;
  return page({
    title: `Mihenk report ${fig.run}`,
    heading: 'Mihenk report',
    sub: html`run <span class="id">${fig.run}</span>, ${fig.tier} tier${fig.tier === 'pilot' ? ', pilot — not a public figure' : ''}`,
    body,
  });
}
