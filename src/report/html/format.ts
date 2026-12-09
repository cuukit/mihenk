import type { Verdict } from '../../figures/compare.js';
import type { Outcome } from '../../grader/outcome.js';
import type { Interval } from '../../figures/stats.js';
import { STATES } from '../../ui/ansi.js';
import { html, type Raw } from './html.js';

/** The page's status roles: the terminal's, named for CSS. */
export type Tone = 'ok' | 'bad' | 'warn' | 'quiet' | 'brand';

const TONE_OF_ROLE = { solved: 'ok', failed: 'bad', warning: 'warn', quiet: 'quiet', brand: 'brand' } as const;

export const OUTCOME_ORDER: Outcome[] = ['solved', 'false-done', 'broke-existing', 'leak', 'asked', 'stuck', 'infra'];

/** Within one tone, a second encoding tells outcomes apart without colour. */
export const OUTCOME_FILL: Record<Outcome, string> = {
  solved: 'f-ok',
  'false-done': 'f-bad',
  'broke-existing': 'f-bad-hatch',
  leak: 'f-bad-dots',
  asked: 'f-warn',
  stuck: 'f-warn-hatch',
  infra: 'f-warn-dots',
};

export function outcomeState(o: Outcome): { sign: string; word: string; tone: Tone } {
  const s = STATES[o];
  return { sign: s.sign, word: s.word, tone: TONE_OF_ROLE[s.role] };
}

/** A state always shows its sign and its word; the colour only repeats them. */
export function badge(tone: Tone, sign: string, word: string): Raw {
  return html`<span class="st ${tone}"><span class="sign" aria-hidden="true">${sign}</span> ${word}</span>`;
}

export function outcomeBadge(o: Outcome | null): Raw {
  if (o === null) return badge('warn', '!', 'aborted');
  const s = outcomeState(o);
  return badge(s.tone, s.sign, s.word);
}

export const VERDICT_STATE: Record<Verdict, { sign: string; tone: Tone }> = {
  better: { sign: '✓', tone: 'ok' },
  'not worse': { sign: '✓', tone: 'ok' },
  worse: { sign: '✗', tone: 'bad' },
  inconclusive: { sign: '!', tone: 'warn' },
};

export function verdictBadge(v: Verdict): Raw {
  return badge(VERDICT_STATE[v].tone, VERDICT_STATE[v].sign, v);
}

export const score = (x: number | null | undefined): string => (x === null || x === undefined || Number.isNaN(x) ? '—' : x.toFixed(1));
export const pts = (x: number | null): string => (x === null || Number.isNaN(x) ? '—' : `${x > 0 ? '+' : x < 0 ? '−' : '±'}${Math.abs(x).toFixed(1)}`);
export const interval = (i: Interval | null, signed = false): string =>
  i ? `[${signed ? pts(i.lo) : score(i.lo)}, ${signed ? pts(i.hi) : score(i.hi)}]` : '—';
export const pct = (x: number | null): string => (x === null || Number.isNaN(x) ? '—' : `${Math.round(100 * x)}%`);
export const usd = (x: number | null): string => (x === null ? 'unknown' : `$${x.toFixed(x < 1 ? 4 : 2)}`);
export const int = (x: number): string => Math.round(x).toLocaleString('en-US');
export const dur = (ms: number | null): string =>
  ms === null ? '—' : ms < 60_000 ? `${Math.round(ms / 1000)} s` : ms < 3_600_000 ? `${(ms / 60_000).toFixed(1)} min` : `${(ms / 3_600_000).toFixed(1)} h`;

/** ISO time as `2026-12-10 14:03 UTC`, so a reader in any zone reads the same moment. */
export function when(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return `${d.toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

export const short = (fp: string): string => fp.slice(0, 12);
