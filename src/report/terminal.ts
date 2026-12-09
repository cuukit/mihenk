import type { ArmFigures, Comparison, RunFigures } from '../figures/index.js';
import type { Verdict } from '../figures/compare.js';
import { stateLabel, type Paint } from '../ui/ansi.js';
import type { TaskValidation } from '../validate.js';

const pct = (x: number | null) => (x === null ? '—' : `${(100 * x).toFixed(0)}%`);
const pts = (x: number) => (x >= 0 ? `+${x.toFixed(1)}` : x.toFixed(1));
const usd = (x: number | null) => (x === null ? 'unknown' : `$${x.toFixed(x < 1 ? 4 : 2)}`);
const dur = (ms: number | null) => (ms === null ? '—' : ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${(ms / 60_000).toFixed(1)}m`);

function outcomes(p: Paint, f: ArmFigures): string {
  const o = f.attempts.byOutcome;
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
  L.push(p.bold(f.arm));
  if (f.integrity) {
    const v = f.integrity.verdict;
    L.push(`  ${v === 'PASS' ? p('solved', '✓ PASS') : v === 'FAIL' ? p('failed', '✗ FAIL') : p('warning', '! INCOMPLETE')}  ${p('quiet', 'the pipeline still completes work' + (v === 'PASS' ? '' : ': not shown'))}`);
    for (const [task, s] of Object.entries(f.integrity.tasks)) {
      const label = s === 'pass' ? stateLabel(p, 'solved', 'pass') : s === 'fail' ? stateLabel(p, 'false-done', 'confirmed failure') : s === 'infra' ? stateLabel(p, 'infra') : stateLabel(p, 'queued', 'pending');
      L.push(`    ${label}  ${task}`);
    }
  } else if (f.score) {
    const s = f.score;
    const ci = s.interval ? `[${s.interval.lo.toFixed(1)}, ${s.interval.hi.toFixed(1)}]` : '';
    L.push(`  ${p('brand', `Mihenk score ${s.value === null ? '—' : s.value.toFixed(1)}`)} ${p('brand', ci)}  ${p('quiet', `95% interval · ${s.tasks} tasks · ${s.attempts} attempts · ${fig.tier} · task set ${fig.taskset.version} · ${fig.models.name}`)}`);
  }
  L.push(`  ${outcomes(p, f)}`);
  if (f.attempts.aborted) L.push(`  ${p('warning', `! ${f.attempts.aborted} aborted attempt(s) kept`)}`);
  const g = f.gates;
  const gate = (n: number, word: string) => (n === 0 ? p('solved', `✓ ${word} 0`) : p('failed', `✗ ${word} ${n}`));
  L.push(`  gates  ${gate(g.falseDone, 'false done')}  ${gate(g.brokeExisting, 'broke existing')}  ${n0(p, g.stuck)}  ${p('quiet', g.note)}`);
  if (!f.integrity) {
    const c = f.consistency;
    L.push(`  consistency  ${c.allSolved} always solved · ${c.noneSolved} never · ${c.mixed} mixed (${pct(c.mixedShare)})  ${p('quiet', c.histogram.map((h) => `p ${h.p}: ${h.tasks}`).join(' · '))}`);
  }
  L.push(`  cost  ${p('quiet', `${usd(f.cost.perAttempt)} per attempt · ${usd(f.cost.perSolvedTask)} per solved task · ${usd(f.cost.total)} in all${f.cost.unknownAttempts ? ` · ${f.cost.unknownAttempts} attempt(s) with an unknown price` : ''}`)}`);
  L.push(`  time  ${p('quiet', `${dur(f.wallMs.median)} median wall time (this machine only) · ${f.turns.median ?? '—'} median turns`)}`);
  if (!f.integrity) {
    L.push(`  false stops  ${p('quiet', `${f.falseStop.asked}/${f.falseStop.attempts} asked on a well-specified task (${pct(f.falseStop.rate)})`)}`);
    if (f.traps.attempts) {
      L.push(`  traps  ${p('warning', `? asked ${f.traps.asked}/${f.traps.attempts} (${pct(f.traps.askedRate)})`)}  ${p('quiet', 'reported apart, never in the score')}`);
    }
    for (const [dim, list] of Object.entries(f.slices)) {
      if (!list.length) continue;
      L.push(`  by ${dim}  ${list.map((s) => (s.tooFew ? p('quiet', `${s.value}: too few (${s.tasks})`) : `${s.value}: ${s.score!.toFixed(1)} (${s.tasks})`)).join(' · ')}`);
    }
  }
  if (f.infra.count) for (const r of f.infra.reasons.slice(0, 5)) L.push(`  ${p('warning', `! infra ${r}`)}`);
  if (f.leaks.count) L.push(`  ${p('failed', `✗ leak in ${f.leaks.attempts.join(', ')}`)}`);
  const det = Object.entries(f.details);
  if (det.length) L.push(`  details  ${p('quiet', det.map(([k, v]) => `${k} ${Number.isInteger(v) ? v : v.toFixed(2)}`).join(' · '))}`);
  return L;
}

function n0(p: Paint, n: number): string {
  return n === 0 ? p('solved', '✓ stuck 0') : p('warning', `! stuck ${n}`);
}

export function renderRun(p: Paint, fig: RunFigures): string {
  const L: string[] = [];
  L.push(p('brand', `mihenk report ${fig.run}`));
  L.push(p('quiet', `${fig.tier} tier · task set ${fig.taskset.version} (${fig.taskset.fingerprint.slice(0, 12)}) · models ${fig.models.name}: ${fig.models.default} · ${fig.startedAt}${fig.endedAt ? ` → ${fig.endedAt}` : ' (not finished)'}`));
  for (const f of fig.arms) L.push(...armBlock(p, fig, f));
  return L.join('\n') + '\n';
}

const VERDICT_ROLE: Record<Verdict, 'solved' | 'failed' | 'warning' | 'brand'> = {
  better: 'solved',
  'not worse': 'solved',
  worse: 'failed',
  inconclusive: 'warning',
};
const VERDICT_SIGN: Record<Verdict, string> = { better: '✓', 'not worse': '✓', worse: '✗', inconclusive: '!' };

export function renderComparison(p: Paint, c: Comparison): string {
  const L: string[] = [];
  L.push(p('brand', `mihenk compare  A ${c.a.run} ${c.a.arm}  →  B ${c.b.run} ${c.b.arm}`));
  L.push(p('quiet', `task set ${c.taskset.version} (${c.taskset.fingerprint.slice(0, 12)}) · models ${c.models} · margin δ ${c.paired.margin} points, declared before the run`));
  const sc = (x: number | null) => (x === null ? '—' : x.toFixed(1));
  L.push(`score  A ${sc(c.a.score)}  B ${sc(c.b.score)}`);
  const pr = c.paired;
  if (pr.interval && pr.difference !== null) {
    L.push(`B − A  ${p('brand', pts(pr.difference))} ${p('brand', `[${pts(pr.interval.lo)}, ${pts(pr.interval.hi)}]`)}  ${p('quiet', `paired on ${pr.tasks} tasks, 95% bootstrap interval`)}`);
  } else L.push(p('warning', '! no task was attempted by both sides'));
  L.push(p(VERDICT_ROLE[pr.verdict], `${VERDICT_SIGN[pr.verdict]} ${pr.verdict}`));
  const g = (k: 'falseDone' | 'brokeExisting' | 'stuck', w: string) => {
    const a = c.gates.a[k];
    const b = c.gates.b[k];
    return b > a ? p('failed', `✗ ${w} ${a} → ${b}`) : p('quiet', `${w} ${a} → ${b}`);
  };
  L.push(`gates  ${g('falseDone', 'false done')}  ${g('brokeExisting', 'broke existing')}  ${g('stuck', 'stuck')}`);
  if (c.flips.length) {
    for (const f of c.flips) L.push(p('failed', `✗ flip ${f.task}: ${f.repeatsA}/${f.repeatsA} solved → 0/${f.repeatsB}${f.confirmed ? ' (confirmed)' : ' (unconfirmed below k = 5)'}`));
  } else L.push(p('quiet', 'no flips'));
  return L.join('\n') + '\n';
}

export function renderValidation(p: Paint, results: TaskValidation[]): string {
  const L: string[] = [];
  for (const r of results) {
    L.push(`${r.ok ? p('solved', '✓') : p('failed', '✗')} ${p.bold(r.task)}`);
    for (const c of r.checks) {
      const mark = c.status === 'pass' ? p('solved', '✓') : c.status === 'fail' ? p('failed', '✗') : c.status === 'warn' ? p('warning', '!') : p('quiet', '·');
      L.push(`    ${mark} ${c.name.padEnd(22)} ${c.status === 'pass' ? p('quiet', c.detail) : c.detail}`);
    }
  }
  const bad = results.filter((r) => !r.ok).length;
  L.push(bad ? p('failed', `✗ ${bad} of ${results.length} task(s) not admissible`) : p('solved', `✓ ${results.length} task(s) admissible`));
  return L.join('\n') + '\n';
}
