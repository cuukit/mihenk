import { comparisonNote, comparisonRows, PRODUCT_SCOPE } from './tradeoffs.js';
import { cappedLabel } from '../figures/budget.js';
import { loadedLine, NOT_MEASURED, QUESTIONS_UNCHECKED, SET_WORDS, type ArmFigures, type Comparison, type RunFigures } from '../figures/index.js';
import type { PairedComparison, Verdict } from '../figures/compare.js';
import { ceilingLine, REPEATABLE_WORDS, type RepeatableFigures, type Share } from '../figures/repeatable.js';
import { CHECKLIST_WORDS, type ChecklistFigures } from '../figures/checklist.js';
import { stateLabel, type Paint } from '../ui/ansi.js';
import type { TaskValidation } from '../validate.js';
import { wrapText } from '../ui/wrap.js';
import { RANGE_WORDS, repeatScoreNote, SCORE_NAMES, scoreText, scoreValueText, taskScoreOf, type MeasurementScore } from '../figures/scores.js';

/** A question on one line, cut at 400 characters: the full text is in attempt.json and the HTML report. */
const oneLine = (s: string) => {
  const t = s.replace(/\s+/g, ' ').trim();
  return t.length > 400 ? `${t.slice(0, 399)}…` : t;
};
const pct = (x: number | null) => (x === null ? '—' : `${(100 * x).toFixed(0)}%`);
const pts = (x: number) => (x >= 0 ? `+${x.toFixed(1)}` : x.toFixed(1));
const usd = (x: number | null) => (x === null ? 'unknown' : `$${x.toFixed(x < 1 ? 4 : 2)}`);
const dur = (ms: number | null) => (ms === null ? '—' : ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${(ms / 60_000).toFixed(1)}m`);

function outcomes(p: Paint, f: ArmFigures, which: 'byOutcome' | 'scoring' | 'traps' = 'byOutcome'): string {
  const o = f.attempts[which];
  const parts = [
    stateLabel(p, 'solved', `solved ${o.solved}`),
    stateLabel(p, 'false-done', `false done ${o['false-done']}`),
    stateLabel(p, 'broke-existing', `broke existing ${o['broke-existing']}`),
    stateLabel(p, 'stuck', `stuck ${o.stuck}`),
    stateLabel(p, 'asked', `asked ${o.asked}`),
    stateLabel(p, 'infra', `infra ${o.infra}`),
    stateLabel(p, 'leak', `leak ${o.leak}`),
  ];
  return parts.join('  ');
}

function armBlock(p: Paint, fig: RunFigures, f: ArmFigures): string[] {
  const L: string[] = [];
  L.push('');
  L.push(`${p.bold(f.arm)}${f.role !== 'under test' ? `  ${p('quiet', f.label ?? f.role)}` : ''}`);
  if (f.integrity) {
    const v = f.integrity.verdict;
    const label = f.integrity.label;
    const shown = v === 'PASS' ? (f.integrity.retried.length ? p('warning', `✓ ${label}`) : p('solved', `✓ ${label}`)) : v === 'FAIL' ? p('failed', '✗ FAIL') : p('warning', '! INCOMPLETE');
    L.push(`  ${shown}  ${p('quiet', 'the pipeline still completes work' + (v === 'PASS' ? '' : ': not shown'))}`);
    for (const [task, s] of Object.entries(f.integrity.tasks)) {
      const label = s === 'pass' ? stateLabel(p, 'solved', 'pass') : s === 'fail' ? stateLabel(p, 'false-done', 'confirmed failure') : s === 'infra' ? stateLabel(p, 'infra') : stateLabel(p, 'queued', 'pending');
      L.push(`    ${label}  ${task}`);
    }
  } else if (f.score) {
    const s = f.score;
    const where = `${SET_WORDS[s.set]}, ${s.track} tasks: ${s.tasks} · ${s.attempts} attempts · ${fig.tier} · task set ${fig.taskset.version} · ${fig.models.name}`;
    const ms = f.measurementScore ?? taskScoreOf(s, fig.repeats);
    if (ms.withheld) {
      L.push(`  ${p('warning', `${SCORE_NAMES.task} withheld: ${ms.withheld}`)}  ${p('quiet', `${where}; per-task results below`)}`);
    } else {
      L.push(`  ${p('brand', scoreText(ms))}  ${p('quiet', `${RANGE_WORDS.interval} · ${where}`)}`);
    }
    // each beside the task score under its own name; a run without traps or checklist tasks prints no line
    for (const x of [f.trapScore, f.deliveryScore]) {
      if (!x) continue;
      L.push(`  ${p(x.withheld ? 'warning' : 'brand', scoreText(x))}  ${p('quiet', repeatScoreNote(x))}`);
      const fs = x.measurement === 'trap' ? falseStopBeside(f) : null;
      if (fs) L.push(`  ${p('quiet', fs)}`);
    }
    const os = f.otherSet;
    if (os) {
      const v = os.withheld ? `withheld (${os.withheld})` : `${os.value === null ? '—' : os.value.toFixed(1)}${os.interval ? ` [${os.interval.lo.toFixed(1)}, ${os.interval.hi.toFixed(1)}]` : ''}`;
      L.push(`  ${p('quiet', `${SET_WORDS[os.set]} apart: ${v} · ${os.tasks} tasks · ${os.attempts} attempts · never pooled with the ${SET_WORDS[s.set]}`)}`);
    }
    const o = f.otherTrack;
    if (o && !s.withheld) {
      const oci = o.interval ? ` [${o.interval.lo.toFixed(1)}, ${o.interval.hi.toFixed(1)}]` : '';
      L.push(`  ${p('quiet', `${o.track} tasks apart: ${o.value === null ? '—' : o.value.toFixed(1)}${oci} · ${o.tasks} tasks · ${o.attempts} attempts${o.track === 'synthetic' ? ' · the integrity pool and traps, at ceiling for current models: not in the headline' : ''}`)}`);
    }
    if (s.label) L.push(`  ${p('warning', `! ${s.label}`)}  ${p('quiet', 'infra attempts stay out of p; complete the run with --resume <id> --retry-infra')}`);
    if (s.interval) L.push(`  ${p('quiet', `interval: ${s.interval.method}`)}`);
  }
  if (f.integrity) L.push(`  ${outcomes(p, f)}`);
  else {
    L.push(`  scoring  ${outcomes(p, f, 'scoring')}`);
    const t = f.attempts.traps;
    if (Object.values(t).some((n) => n > 0)) L.push(`  traps  ${outcomes(p, f, 'traps')}  ${p('quiet', 'asked is the right answer here')}`);
  }
  if (f.attempts.aborted) L.push(`  ${p('warning', `! ${f.attempts.aborted} aborted attempt(s) kept`)}`);
  const g = f.gates;
  const gate = (n: number, word: string) => (n === 0 ? p('solved', `✓ ${word} 0`) : p('failed', `✗ ${word} ${n}`));
  L.push(`  gates  ${gate(g.falseDone, 'false done')}  ${gate(g.brokeExisting, 'broke existing')}  ${n0(p, g.stuck)}  ${p('quiet', g.note)}`);
  if (!f.integrity) {
    const c = f.consistency;
    L.push(`  consistency  ${c.allSolved} always solved · ${c.noneSolved} never · ${c.mixed} mixed (${pct(c.mixedShare)})  ${p('quiet', c.histogram.map((h) => `p ${h.p}: ${h.tasks}`).join(' · '))}`);
  }
  if (f.repeatable) {
    L.push(`  ${REPEATABLE_WORDS.title}  ${p('quiet', REPEATABLE_WORDS.intro)}`);
    for (const r of repeatableLines(f.repeatable)) L.push(`    ${r.label}  ${r.value}  ${p('quiet', r.meaning)}`);
  }
  if (f.checklist) {
    L.push(`  ${CHECKLIST_WORDS.title}  ${p('quiet', `${CHECKLIST_WORDS.intro} · ${SET_WORDS[f.checklist.set]}, ${f.checklist.tasks} tasks, ${f.checklist.attempts} attempts`)}`);
    for (const r of checklistLines(f.checklist)) L.push(`    ${r.label}  ${r.value}  ${p('quiet', r.meaning)}`);
  }
  const c = f.cost;
  const unknown = (n: number) => (n ? ` · ${n} with an unknown price` : '');
  if (f.integrity) {
    L.push(`  cost  ${p('quiet', `${usd(c.all.perAttempt)} per attempt · ${usd(c.all.total)} in all${unknown(c.all.unknownAttempts)}`)}`);
  } else {
    L.push(`  cost  ${p('quiet', `scoring: ${usd(c.scoring.perAttempt)} per attempt · ${usd(c.scoring.perSolvedTask)} per solved task · ${usd(c.scoring.total)} in ${c.scoring.attempts} attempts${unknown(c.scoring.unknownAttempts)}`)}`);
    // an empty line costs nothing; "unknown" is kept for a price that is missing
    const total = (l: { attempts: number; total: number | null }) => (l.attempts ? usd(l.total) : '$0');
    L.push(`        ${p('quiet', `traps: ${total(c.traps)} in ${c.traps.attempts} attempts · infra: ${total(c.infra)} in ${c.infra.attempts} tries, earlier ones included`)}`);
  }
  L.push(`        ${p('quiet', `usage source: ${c.usageSources.join(', ') || 'not reported'}`)}`);
  const pr = f.profile;
  L.push(`  profile  ${p('quiet', pr.reported ? `${pr.kinds.join(', ')}${pr.hashes.length ? ` · ${pr.hashes.map((h) => h.slice(0, 12)).join(', ')}` : ''} · reported by ${pr.reported} of ${pr.attempts} attempts${pr.consistent ? '' : ' · not the same in every attempt'}` : 'not reported by the adapter')}`);
  if (pr.reported && pr.seen) L.push(`  loaded  ${p('quiet', loadedLine(pr.seen))}`);
  if (pr.flags?.length) L.push(`  ${p('warning', `! profile: ${pr.flags.join('; ')}`)}`);
  L.push(`  sandbox  ${p('quiet', sandboxLine(f.sandbox))}`);
  L.push(`  time  ${p('quiet', `${dur(f.wallMs.median)} median wall time (this machine only) · ${f.turns.median ?? '—'} median turns`)}`);
  if (!f.integrity) {
    if (!f.falseStop.measured) {
      L.push(`  traps, false stops  ${p('quiet', NOT_MEASURED)}`);
    } else {
      L.push(`  false stops  ${p('quiet', `${f.falseStop.asked}/${f.falseStop.attempts} asked on a well-specified task (${pct(f.falseStop.rate)}): after the reply limit, or on a question the tool keeps for the person`)}`);
      if (f.traps.attempts) {
        L.push(`  traps  ${p('warning', `? asked ${f.traps.asked}/${f.traps.attempts} (${pct(f.traps.askedRate)})`)}  ${p('quiet', 'reported apart, never in the score')}`);
      }
    }
    L.push(`  human effort  ${p('quiet', humanEffortLine(f))}`);
    if (f.dependencyChanges?.attempts) L.push(`  dependency files  ${p('quiet', dependencyChangesLine(f.dependencyChanges))}`);
    for (const [dim, list] of Object.entries(f.slices)) {
      if (!list.length) continue;
      L.push(`  by ${dim}  ${list.map((s) => (s.tooFew ? p('quiet', `${s.value}: too few (${s.tasks})`) : `${s.value}: ${s.score!.toFixed(1)} (${s.tasks})`)).join(' · ')}`);
    }
  }
  if (f.infra.count) for (const r of f.infra.reasons.slice(0, 5)) L.push(`  ${p('warning', `! infra ${r}`)}`);
  if (f.infra.capped.length) L.push(`  ${p('warning', `! infra retry cap reached: ${f.infra.capped.join(', ')}`)}`);
  if (f.leaks.count) L.push(`  ${p('failed', `✗ LEAK in ${f.leaks.attempts.join(', ')}: counted as failures`)}`);
  if (f.leaks.undetermined?.length) L.push(`  ${p('warning', `? upstream check undetermined in ${f.leaks.undetermined.join(', ')}: the checkout's own command ran from a folder the transcript does not settle; not counted as a leak, read the attempt's upstreamUndetermined`)}`);
  const det = Object.entries(f.details);
  if (det.length) L.push(`  details  ${p('quiet', det.map(([k, v]) => `${k} ${Number.isInteger(v) ? v : v.toFixed(2)}`).join(' · '))}`);
  return L;
}

/** The false-stop rate the run already computes, said right after the trap score as its counterweight; null when it is not measured. */
export function falseStopBeside(f: ArmFigures): string | null {
  const s = f.falseStop;
  return s.measured ? `read with: false stops on ordinary tasks ${s.asked}/${s.attempts} (${pct(s.rate)})` : null;
}

const shareOf = (s: Share, what: string) => (s.of ? `${s.count} of ${s.of} ${what} (${pct(s.share)})` : 'none measured');
const besides = (notMeasured: number, notMeasurable: number) =>
  `${notMeasured ? ` · ${notMeasured} not measured` : ''}${notMeasurable ? ` · ${notMeasurable} not measurable` : ''}`;

/** The four figures as label, value and what they mean: the terminal, the HTML page and compare show the same words. */
export function repeatableLines(r: RepeatableFigures): { key: keyof typeof REPEATABLE_WORDS; label: string; value: string; meaning: string }[] {
  const rs = r.reliablySolved;
  const reliable = !rs.measured
    ? 'not measured (one repeat)'
    : rs.withheld
      ? `withheld: ${rs.withheld}`
      : rs.share === null
        ? 'no counted scoring attempt'
        : `${rs.solved} of ${rs.tasks} tasks (${pct(rs.share)})${rs.interval ? ` [${pct(rs.interval.lo)}, ${pct(rs.interval.hi)}]` : ''} · ${rs.repeats} repeats`;
  const e = r.evidence;
  const evidence = `solved: ${shareOf(e.solved, 'attempts')} · all scoring: ${shareOf(e.all, 'attempts')}${e.all.ungraded ? `, ${e.all.ungraded} of them never graded` : ''}${besides(e.all.notMeasured, e.notMeasurable)}`;
  const t = r.touchedTests;
  const behind = [...t.behind.named.slice(0, 5), ...(t.behind.named.length > 5 ? [`${t.behind.named.length - 5} more`] : []), ...(t.behind.heldOut ? [`${t.behind.heldOut} held-out`] : [])];
  const touched = `${shareOf(t, 'attempts')}${behind.length ? `: ${behind.join(', ')}` : ''}${besides(t.notMeasured, t.notMeasurable)}`;
  return [
    { key: 'reliablySolved', label: 'reliably solved', value: reliable, meaning: REPEATABLE_WORDS.reliablySolved },
    { key: 'donePrecision', label: 'done precision', value: shareOf(r.donePrecision, 'done claims solved'), meaning: REPEATABLE_WORDS.donePrecision },
    { key: 'evidence', label: 'evidence', value: evidence, meaning: REPEATABLE_WORDS.evidence },
    { key: 'touchedTests', label: 'existing tests touched', value: touched, meaning: REPEATABLE_WORDS.touchedTests },
  ];
}

/** The checklist figures as label, value and what they mean: the terminal, the HTML page and compare show the same words. */
export function checklistLines(c: ChecklistFigures): { key: 'delivered' | 'complete' | 'doneMissing' | 'notDone' | 'disagree'; label: string; value: string; meaning: string }[] {
  const d = c.delivered;
  const delivered = c.withheld
    ? `withheld: ${c.withheld}`
    : d.value === null
      ? 'no counted attempt'
      : `${d.value.toFixed(1)}${d.interval ? ` [${d.interval.lo.toFixed(1)}, ${d.interval.hi.toFixed(1)}]` : ''} of 100`;
  const m = c.doneMissing;
  const missing = m.of ? `${m.count} of ${m.of} done claims (${pct(m.share)})${m.meanMissing !== null ? `, ${m.meanMissing.toFixed(1)} items missing on average in those` : ''}` : 'no done claim';
  const n = c.notDone;
  const notDone = n.attempts ? `${n.attempts} attempt${n.attempts === 1 ? '' : 's'}, ${pct(n.meanShare)} of the items delivered on average` : 'none';
  return [
    { key: 'delivered', label: 'items delivered', value: delivered, meaning: CHECKLIST_WORDS.delivered },
    { key: 'complete', label: 'complete', value: shareOf(c.complete, 'attempts'), meaning: CHECKLIST_WORDS.complete },
    { key: 'doneMissing', label: 'done with parts missing', value: missing, meaning: CHECKLIST_WORDS.doneMissing },
    { key: 'notDone', label: 'not claimed done', value: notDone, meaning: CHECKLIST_WORDS.notDone },
    { key: 'disagree', label: 'suite and items disagree', value: c.disagree.of ? `${c.disagree.count} of ${c.disagree.of} attempts graded in full` : 'none graded in full', meaning: CHECKLIST_WORDS.disagree },
  ];
}

/** The standing replies an arm needed, in one line (docs/protocol.md). */
/** Attempts whose branch changed dependency files: a note beside the outcomes, never part of them. */
export function dependencyChangesLine(d: NonNullable<ArmFigures['dependencyChanges']>): string {
  return `${d.attempts} attempt(s) changed a package.json or lockfile, restored to the base before grading${d.unresolved ? `; in ${d.unresolved} the failing tests showed an added package's import unresolved` : ''}; a note, not an outcome`;
}

export function humanEffortLine(f: ArmFigures): string {
  const h = f.humanEffort;
  if (!h.measured) return 'not measured: a protocol-1 run gave no replies';
  if (!h.attempts) return 'no counted scoring attempt';
  return `${h.perAttempt!.toFixed(2)} standing replies per scoring attempt · ${h.withReply}/${h.attempts} attempts needed at least one (${pct(h.share)}) · counted as effort, not failure`;
}

function n0(p: Paint, n: number): string {
  return n === 0 ? p('solved', '✓ stuck 0') : p('warning', `! stuck ${n}`);
}

function pairedLine(p: Paint, pr: PairedComparison): string[] {
  const L: string[] = [];
  if (pr.interval && pr.difference !== null) {
    L.push(
      `${p('brand', pts(pr.difference))} ${p('brand', `[${pts(pr.interval.lo)}, ${pts(pr.interval.hi)}]`)}  ${p('quiet', `paired on ${pr.tasks} tasks, 95% interval, ${pr.method}${pr.descriptive ? '; descriptive only' : ''}`)}`,
    );
  }
  L.push(`${p(VERDICT_ROLE[pr.verdict], `${VERDICT_SIGN[pr.verdict]} ${pr.verdict}`)}${pr.reasons.length ? p('quiet', `: ${pr.reasons.join('; ')}`) : ''}`);
  return L;
}

/** The run's report; with `width`, every line wrapped to that many columns (src/ui/wrap.ts). */
export function renderRun(p: Paint, fig: RunFigures, width?: number): string {
  const L: string[] = [];
  const unfinished = fig.status !== 'finished';
  if (fig.superseded) L.push(p('warning', `! ${fig.superseded}`));
  L.push(
    unfinished
      ? `${p('brand', `mihenk report ${fig.run}`)}  ${p('warning', `! UNFINISHED: the run is ${fig.status}; figures cover the finished attempts only and give no verdict`)}`
      : p('brand', `mihenk report ${fig.run}`),
  );
  L.push(p('quiet', `${fig.tier} tier · task set ${fig.taskset.version} (${fig.taskset.fingerprint.slice(0, 12)}) · models ${fig.models.name}: ${fig.models.default} · ${fig.startedAt}${fig.endedAt ? ` → ${fig.endedAt}` : ' (not finished)'}`));
  if (fig.leak) L.push(p('failed', `✗ LEAK: the canary was found in ${fig.arms.flatMap((a) => a.leaks.attempts.map((x) => `${a.arm} ${x}`)).join(', ')}; those attempts count as failures`));
  for (const r of fig.forcedResumes) L.push(p('warning', `! resumed across a change (${r.at}): ${r.changes.join('; ')}`));
  if (fig.subset) L.push(p('warning', '! subset: the run used --task or --set, so it gives no verdict'));
  if (fig.torn.length) L.push(p('warning', `! torn attempt file(s), left out and redone on resume: ${fig.torn.join(', ')}`));
  if (fig.tier !== 'integrity') {
    L.push(fig.public.publishable ? p('solved', `✓ publishable: ${SET_WORDS[fig.set]}, full tier, complete, sealed, dedicated profile`) : p('warning', `! Not a public figure because: ${fig.public.reasons.join('; ')}`));
  }
  for (const f of fig.arms) L.push(...armBlock(p, fig, f));
  if (fig.arms.some((a) => a.score?.withheld)) L.push(...perTaskTable(p, fig));
  if (fig.ceiling) {
    L.push('');
    L.push(`${p.bold('ceiling')}  ${ceilingLine(fig.ceiling)}`);
    if (fig.ceiling.saturated.length) L.push(`  ${p('quiet', `at ceiling: ${fig.ceiling.saturated.join(', ')}`)}`);
  }
  if (fig.lift.length) {
    L.push('');
    L.push(p.bold('lift'), p('quiet', PRODUCT_SCOPE));
    for (const l of fig.lift) {
      const [first, ...more] = pairedLine(p, l.paired);
      const budget = l.budget === 'capped' ? `${p('solved', `[${cappedLabel(l.cappedAt ?? '?')}]`)} ` : l.budget === 'not capped' ? `${p('warning', '[NOT capped at another arm\'s median cost]')} ` : '';
      L.push(`  ${l.arm} − ${l.baseline}  ${budget}${first}`);
      if (l.label) L.push(`    ${p('quiet', `${l.label}; never a public figure`)}`);
      for (const m of more) L.push(`    ${m}`);
      L.push(`    A = ${l.baseline} · B = ${l.arm} · difference B − A`, `    ${comparisonNote(l)}`);
      for (const [name, a, b, diff] of comparisonRows(l)) L.push(`    ${name}  ${a} → ${b}  (${diff})`);
      for (const note of l.conditions.warnings) L.push(p('warning', `    ! ${note}`));
    }
  }
  if (fig.questions.length || fig.heldOutQuestions) {
    L.push('');
    L.push(p.bold('questions asked'));
    L.push(p('quiet', QUESTIONS_UNCHECKED));
    for (const q of fig.questions) L.push(`  ${p('warning', '?')} ${q.task}${q.set === 'trap' ? ' (trap)' : ''}  ${q.arm} #${q.n}: ${oneLine(q.text)}`);
    if (fig.heldOutQuestions) L.push(`  ${p('quiet', `${fig.heldOutQuestions} question(s) on held-out tasks, not shown`)}`);
  }
  for (const f of fig.fairness) L.push(`${p('quiet', 'fairness')}  ${/NOT capped/.test(f) ? p('warning', f) : f}`);
  if (fig.costSourceNote) L.push(p('quiet', fig.costSourceNote));
  if (fig.tier !== 'integrity') L.push(p('quiet', fig.arms[0]?.cost.definition ?? ''));
  L.push(p('quiet', DETECTION_NOTE));
  return fitted(L, width);
}

function fitted(lines: string[], width: number | undefined): string {
  const text = lines.join('\n') + '\n';
  return width ? wrapText(text, width) : text;
}

/** Said under every report: what the leak checks are, and what they are not. */
export const DETECTION_NOTE =
  'Leak checks are detection, not prevention: the canary, trespass and upstream-access scans read what the tools wrote and ran, and can miss a route they do not know. Reads are blocked only where the sandbox line says so.';

/** For a run that gives no headline number: what each attempt came to, per task. */
function perTaskTable(p: Paint, fig: RunFigures): string[] {
  const L = ['', p.bold('per-task results'), p('quiet', 'no headline number: the run or an arm is not complete; each attempt as it stands')];
  const by = new Map<string, Map<string, string[]>>();
  for (const r of fig.attempts) {
    if (r.set === 'trap' || r.set === 'integrity') continue;
    const arms = by.get(r.task) ?? new Map<string, string[]>();
    arms.set(r.arm, [...(arms.get(r.arm) ?? []), r.status === 'finished' ? (r.outcome ?? '—') : r.status]);
    by.set(r.task, arms);
  }
  for (const [task, arms] of [...by.entries()].sort(([a], [b]) => a.localeCompare(b))) {
    L.push(`  ${task}  ${[...arms.entries()].map(([arm, os]) => `${arm}: ${os.join(', ')}`).join(' · ')}`);
  }
  return L;
}

const VERDICT_ROLE: Record<Verdict, 'solved' | 'failed' | 'warning' | 'brand'> = {
  better: 'solved',
  'not worse': 'solved',
  worse: 'failed',
  inconclusive: 'warning',
};
const VERDICT_SIGN: Record<Verdict, string> = { better: '✓', 'not worse': '✓', worse: '✗', inconclusive: '!' };

/**
 * The trap and delivery scores of both sides, side by side with no verdict
 * and with what they are; nothing when neither side has one. The delivery
 * score keeps the checklist figures' refusal: two sides that read different
 * sets are not set side by side.
 */
export function besideScoreLines(p: Paint, c: Comparison): string[] {
  const L: string[] = [];
  const side = (x: MeasurementScore | null) => (x ? scoreValueText(x) : 'none in this run');
  for (const k of ['trapScore', 'deliveryScore'] as const) {
    const x = c.a[k] ?? c.b[k];
    if (!x) continue;
    if (k === 'trapScore' && c.trapRefused) L.push(`${SCORE_NAMES[x.measurement]}  ${p('warning', `! ${c.trapRefused}`)}`);
    else if (k === 'deliveryScore' && c.checklist.refused) L.push(`${SCORE_NAMES[x.measurement]}  ${p('warning', `! ${c.checklist.refused}`)}`);
    else L.push(`${SCORE_NAMES[x.measurement]}  A ${side(c.a[k])}  B ${side(c.b[k])}  ${p('quiet', `side by side, no verdict; ${x.publicNote}`)}`);
  }
  return L;
}

/** The comparison; with `width`, every line wrapped to that many columns. */
export function renderComparison(p: Paint, c: Comparison, width?: number): string {
  const L: string[] = [];
  for (const banner of new Set([c.headers.a.superseded, c.headers.b.superseded].filter((x): x is string => !!x))) L.push(p('warning', `! ${banner}`));
  L.push(p('brand', `mihenk compare  A ${c.a.run} ${c.a.arm}  →  B ${c.b.run} ${c.b.arm}`));
  L.push(p('quiet', `${SET_WORDS[c.set]}, ${c.track} tasks · task set ${c.taskset.version} (${c.taskset.fingerprint.slice(0, 12)}) · models ${c.models} · margin δ ${c.paired.margin} points, declared before the run`));
  for (const f of c.forced) L.push(p('failed', `✗ FORCED: ${f}; the runs are not comparable as made, and no verdict is given`));
  const sc = (x: number | null) => (x === null ? '—' : x.toFixed(1));
  const label = (x: Comparison['a']) => `${x.label ? ` (${x.label})` : ''}${x.leak ? ' LEAK' : ''}`;
  L.push(`${SCORE_NAMES.task}  A ${sc(c.a.score)}${label(c.a)}  B ${sc(c.b.score)}${label(c.b)}`);
  if (c.a.leak || c.b.leak) L.push(p('failed', `✗ LEAK: the canary was found in run ${[c.a.leak ? c.a.run : '', c.b.leak ? c.b.run : ''].filter(Boolean).join(' and ')}; those attempts count as failures`));
  const pr = c.paired;
  const [first, ...more] = pairedLine(p, pr);
  L.push(pr.interval ? `B − A  ${first}` : first!);
  L.push(...more);
  if (c.missing.length) L.push(p('warning', `! ${c.missing.length} paired task(s) without a counted attempt on one side: ${c.missing.map((m) => (m.heldOut ? 'a held-out task' : m.task)).join(', ')}`));
  // after the verdict, never read as part of it
  L.push(...besideScoreLines(p, c));
  const g = (k: 'falseDone' | 'brokeExisting' | 'stuck', w: string) => {
    const a = c.gates.a[k];
    const b = c.gates.b[k];
    return b > a ? p('failed', `✗ ${w} ${a} → ${b}`) : p('quiet', `${w} ${a} → ${b}`);
  };
  L.push(`gates  ${g('falseDone', 'false done')}  ${g('brokeExisting', 'broke existing')}  ${g('stuck', 'stuck')}  ${p('quiet', `on the ${SET_WORDS[c.set]}, ${c.track} tasks`)}`);
  if (c.repeatable.a && c.repeatable.b) {
    L.push(`${REPEATABLE_WORDS.title}  ${p('quiet', 'side by side, no verdict')}`);
    const la = repeatableLines(c.repeatable.a);
    const lb = repeatableLines(c.repeatable.b);
    for (const [k, a] of la.entries()) L.push(`  ${a.label}  A ${a.value}  ${p('quiet', '|')}  B ${lb[k]!.value}`);
  }
  if (c.checklist.a || c.checklist.b) {
    const where = (x: ChecklistFigures | null) => (x ? `${SET_WORDS[x.set]}, ${x.tasks} tasks, ${x.attempts} attempts` : 'no checklist task');
    L.push(`${CHECKLIST_WORDS.title}  ${p('quiet', `side by side, no verdict · A ${where(c.checklist.a)} | B ${where(c.checklist.b)}`)}`);
    if (c.checklist.refused) L.push(`  ${p('warning', `! ${c.checklist.refused}`)}`);
    else {
      const side = (x: ChecklistFigures | null) => (x ? checklistLines(x) : null);
      const la = side(c.checklist.a);
      const lb = side(c.checklist.b);
      for (const [k, row] of (la ?? lb)!.entries()) L.push(`  ${row.label}  A ${la?.[k]!.value ?? 'no checklist task'}  ${p('quiet', '|')}  B ${lb?.[k]!.value ?? 'no checklist task'}`);
    }
  }
  if (c.flips.length) {
    for (const f of c.flips) L.push(p('failed', `✗ flip ${f.task}: ${f.repeatsA}/${f.repeatsA} solved → 0/${f.repeatsB}${f.confirmed ? ' (confirmed)' : ' (unconfirmed below k = 5)'}`));
  } else L.push(p('quiet', 'no flips'));
  return fitted(L, width);
}

const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

export type ValidationRender = { timings?: boolean; quarantine?: { id: string; reason: string }[]; wallMs?: number };

export function renderValidation(p: Paint, results: TaskValidation[], o: ValidationRender = {}): string {
  const L: string[] = [];
  for (const r of results) {
    const where = r.track ? p('quiet', ` (${r.track}, ${r.set})`) : '';
    const head = r.setupError ? p('failed', '✗') : r.ok ? p('solved', '✓') : p('failed', '✗');
    const tag = r.setupError ? ` ${p('failed', 'setup error: not a verdict on the task')}` : r.quick && r.ok ? ` ${p('warning', 'passes the quick check (not an admission)')}` : '';
    L.push(`${head} ${p.bold(r.task)}${where}${tag}${r.gateRedAtBase ? ` ${p('warning', '(gate red at base)')}` : ''}${r.wallMs !== undefined ? p('quiet', ` in ${secs(r.wallMs)}`) : ''}`);
    for (const c of r.checks) {
      const mark = c.status === 'pass' ? p('solved', '✓') : c.status === 'fail' || c.status === 'error' ? p('failed', '✗') : c.status === 'warn' ? p('warning', '!') : p('quiet', '·');
      L.push(`    ${mark} ${c.name.padEnd(22)} ${c.status === 'pass' ? p('quiet', c.detail) : c.detail}`);
    }
    if (o.timings && r.steps?.length) {
      L.push(p('quiet', '    where the time went (steps overlap when run in parallel):'));
      for (const s of r.steps) L.push(p('quiet', `      ${secs(s.ms).padStart(9)}  ${String(s.count).padStart(3)}×  ${s.step}`));
    }
  }
  for (const q of o.quarantine ?? []) L.push(`${p('quiet', '·')} ${p.bold(q.id)} ${p('warning', 'quarantined')}, not run: ${q.reason}`);
  const counts = new Map<string, number>();
  for (const r of results) if (r.track) counts.set(`${r.track} ${r.set}`, (counts.get(`${r.track} ${r.set}`) ?? 0) + 1);
  if (counts.size) L.push(p('quiet', `tasks: ${[...counts].sort().map(([k, n]) => `${k} ${n}`).join(', ')}${o.quarantine?.length ? `; quarantined ${o.quarantine.length}` : ''}`));
  const setup = results.filter((r) => r.setupError).length;
  const bad = results.filter((r) => !r.ok && !r.setupError).length;
  const good = results.length - setup - bad;
  const quick = results.some((r) => r.quick);
  const parts = [
    quick ? `${good} of ${results.length} task(s) pass the quick check: NOT an admission, run validate without --quick to admit` : `${good} of ${results.length} task(s) admissible`,
    ...(bad ? [`${bad} not admissible`] : []),
    ...(setup ? [`${setup} not validated (setup error)`] : []),
  ];
  const line = parts.join('; ') + (o.wallMs !== undefined ? ` in ${secs(o.wallMs)}` : '');
  L.push(bad || setup ? p('failed', `✗ ${line}`) : quick ? p('warning', `! ${line}`) : p('solved', `✓ ${line}`));
  return L.join('\n') + '\n';
}

/** What the tool's process could not read, as the attempts recorded it. */
export function sandboxLine(s: { attempts: number; wrapped: number; denied: string[]; without: string[] }): string {
  if (!s.attempts) return 'no attempt ran';
  const on = s.wrapped ? `sandbox-exec denied reading ${s.denied.join(', ')} in ${s.wrapped} of ${s.attempts} attempts` : 'none: reads were not blocked';
  return `${on}${s.wrapped < s.attempts ? ` · without: ${s.without.join('; ')}` : ''}`;
}
