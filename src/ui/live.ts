import type { Outcome } from '../grader/outcome.js';
import type { AttemptRecord, PlannedAttempt } from '../runner/types.js';
import { stateLabel, type Paint } from './ansi.js';
import { truncate } from './wrap.js';

export interface RunView {
  plan(attempts: PlannedAttempt[], header: string): void;
  start(a: PlannedAttempt): void;
  progress(a: PlannedAttempt, ev: { stage?: string; round?: number; note?: string }): void;
  finish(a: PlannedAttempt, r: AttemptRecord): void;
  /** An attempt was added while running (an integrity retry). */
  add(a: PlannedAttempt): void;
  note(text: string): void;
  end(): void;
}

const key = (a: PlannedAttempt) => `${a.task}\0${a.arm}\0${a.n}`;
const name = (a: PlannedAttempt) => `${a.task}  ${a.arm}  #${a.n}`;

function fmtMs(ms: number): string {
  const s = Math.round(ms / 1000);
  return s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${String(s % 60).padStart(2, '0')}s`;
}

function fmtUsd(c: number | null): string {
  return c === null ? '$?' : `$${c.toFixed(c < 1 ? 3 : 2)}`;
}

function outcomeLine(p: Paint, a: PlannedAttempt, r: AttemptRecord): string {
  const state = r.status === 'aborted' ? stateLabel(p, 'stuck', 'aborted') : stateLabel(p, r.outcome as Outcome);
  return `${state}  ${name(a)}  ${p('quiet', `${fmtMs(r.wallMs)}  ${fmtUsd(r.costUsd)}${r.outcome !== 'solved' && r.reason ? `  ${r.reason}` : ''}`)}`;
}

type Tally = Record<string, { solved: number; counted: number }>;

function tallyLine(p: Paint, tally: Tally, counts: Record<string, number>): string[] {
  const arms = Object.entries(tally).map(
    ([arm, t]) => `${p.bold(arm)} ${p('brand', `${t.solved}/${t.counted} solved`)}`,
  );
  const gates = [
    ['false-done', 'false done', 'failed'],
    ['broke-existing', 'broke existing', 'failed'],
    ['stuck', 'stuck', 'warning'],
    ['asked', 'asked', 'warning'],
    ['infra', 'infra', 'warning'],
    ['leak', 'leak', 'failed'],
  ] as const;
  const g = gates.map(([k, w, role]) => ((counts[k] ?? 0) > 0 ? p(role, `${w} ${counts[k]}`) : p('quiet', `${w} 0`)));
  return [arms.join('   ') || p('quiet', 'nothing finished yet'), g.join('  ')];
}

abstract class BaseView implements RunView {
  protected tally: Tally = {};
  protected counts: Record<string, number> = {};
  constructor(protected p: Paint, protected out: NodeJS.WriteStream | { write(s: string): unknown }) {}
  protected count(r: AttemptRecord): void {
    if (r.status !== 'finished' || !r.outcome) return;
    this.counts[r.outcome] = (this.counts[r.outcome] ?? 0) + 1;
    // a leak counts as a failure, as in the score; infra stays out of it
    if (r.outcome === 'infra') return;
    const t = (this.tally[r.arm] ??= { solved: 0, counted: 0 });
    t.counted++;
    if (r.outcome === 'solved') t.solved++;
  }
  abstract plan(attempts: PlannedAttempt[], header: string): void;
  abstract start(a: PlannedAttempt): void;
  abstract progress(a: PlannedAttempt, ev: { stage?: string; round?: number; note?: string }): void;
  abstract finish(a: PlannedAttempt, r: AttemptRecord): void;
  abstract add(a: PlannedAttempt): void;
  abstract note(text: string): void;
  abstract end(): void;
}

/** A piped run: one plain line per event. */
export class PlainView extends BaseView {
  plan(attempts: PlannedAttempt[], header: string): void {
    this.out.write(`${header}\n${attempts.length} attempts planned\n`);
  }
  start(a: PlannedAttempt): void {
    this.out.write(`start ${name(a)}\n`);
  }
  private last = new Map<string, string>();
  progress(a: PlannedAttempt, ev: { stage?: string; round?: number; note?: string }): void {
    if (!ev.stage) return;
    // one line per change of stage or round, not per tool call
    const line = `stage ${name(a)} ${ev.stage}${ev.round ? ` round ${ev.round}` : ''}`;
    if (this.last.get(key(a)) === line) return;
    this.last.set(key(a), line);
    this.out.write(`${line}\n`);
  }
  finish(a: PlannedAttempt, r: AttemptRecord): void {
    this.count(r);
    this.out.write(`${outcomeLine(this.p, a, r)}\n`);
  }
  add(a: PlannedAttempt): void {
    this.out.write(`queued ${name(a)} (retry)\n`);
  }
  note(text: string): void {
    this.out.write(`${text}\n`);
  }
  end(): void {
    for (const l of tallyLine(this.p, this.tally, this.counts)) this.out.write(`${l}\n`);
  }
}

type Live = { a: PlannedAttempt; stage?: string; round?: number; note?: string; since: number };

/** A terminal: the running attempts redrawn in place, the tally at the bottom. */
export class LiveView extends BaseView {
  private header = '';
  private queued = new Map<string, PlannedAttempt>();
  private running = new Map<string, Live>();
  private done: string[] = [];
  private notes: string[] = [];
  private drawn = 0;
  private timer: NodeJS.Timeout | null = null;

  /** `width`: the columns to fit, when `--width` or `COLUMNS` names them; else the terminal's own. */
  constructor(p: Paint, out: NodeJS.WriteStream | { write(s: string): unknown }, private readonly width?: number) {
    super(p, out);
  }

  plan(attempts: PlannedAttempt[], header: string): void {
    this.header = header;
    for (const a of attempts) this.queued.set(key(a), a);
    this.timer = setInterval(() => this.draw(), 1000);
    this.timer.unref();
    this.draw();
  }
  start(a: PlannedAttempt): void {
    this.queued.delete(key(a));
    this.running.set(key(a), { a, since: Date.now() });
    this.draw();
  }
  progress(a: PlannedAttempt, ev: { stage?: string; round?: number; note?: string }): void {
    const l = this.running.get(key(a));
    if (!l) return;
    if (ev.stage) l.stage = ev.stage;
    if (ev.round) l.round = ev.round;
    if (ev.note) l.note = ev.note;
    this.draw();
  }
  finish(a: PlannedAttempt, r: AttemptRecord): void {
    this.running.delete(key(a));
    this.count(r);
    this.done.push(outcomeLine(this.p, a, r));
    this.draw();
  }
  add(a: PlannedAttempt): void {
    this.queued.set(key(a), a);
    this.draw();
  }
  note(text: string): void {
    this.notes.push(text);
    this.draw();
  }
  end(): void {
    if (this.timer) clearInterval(this.timer);
    this.draw();
  }

  private draw(): void {
    const cols = this.width ?? (this.out as NodeJS.WriteStream).columns ?? 100;
    const rows = (this.out as NodeJS.WriteStream).rows ?? 40;
    // one line per attempt: a line that wrapped would throw the redraw's line count off; the last column stays free
    const fit = (s: string) => truncate(s, cols - 1);
    const lines: string[] = [this.p('brand', this.header)];
    const room = Math.max(4, rows - 8 - this.running.size);
    lines.push(...this.done.slice(-room));
    for (const l of this.running.values()) {
      const stage = `${l.stage ?? 'prepare'}${l.round ? ` round ${l.round}` : ''}`;
      lines.push(`${stateLabel(this.p, 'running', stage)}  ${name(l.a)}  ${this.p('quiet', `${fmtMs(Date.now() - l.since)}${l.note ? `  ${l.note}` : ''}`)}`);
    }
    if (this.queued.size) lines.push(stateLabel(this.p, 'queued', `${this.queued.size} queued`));
    lines.push(...this.notes.slice(-3).map((n) => this.p('warning', n)));
    lines.push(...tallyLine(this.p, this.tally, this.counts));
    let s = '';
    if (this.drawn) s += `\x1b[${this.drawn}F\x1b[J`;
    s += lines.map(fit).join('\n') + '\n';
    this.out.write(s);
    this.drawn = lines.length;
  }
}
