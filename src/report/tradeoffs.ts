import type { LiftFigure } from '../figures/index.js';
import type { Delta } from '../figures/tradeoffs.js';

/** One set of units, rounding and signs for the terminal and HTML. */
export function comparisonRows(l: LiftFigure) {
  const t = l.tradeoffs;
  if (!t) return [];
  const row = (name: string, d: Delta | null, digits = 1, unit = '%', divisor = 1) => {
    if (!d) return [name, '—', '—', '—'];
    const number = (n: number) => (n / divisor).toFixed(digits);
    return [name, number(d.a) + unit, number(d.b) + unit,
      (d.delta > 0 ? '+' : '') + number(d.delta) + (unit === '%' ? ' pp' : unit)];
  };
  // with no message on either side these two only repeat the solve rate
  const some = (d: Delta | null) => !!d && d.a + d.b > 0;
  return [
    ...(some(t.replies) ? [row('Solved with no message from the person', t.autonomous)] : []),
    row('Solved within USD cap', t.withinBudget),
    row('Solved every repeat', t.reliable),
    row('False done', t.falseDone),
    row('Broke existing', t.brokeExisting),
    ...(some(t.replies) ? [row('Messages from the person per attempt', t.replies, 2, '')] : []),
    ...(some(t.looks) ? [row('Times the person looked at the app per attempt', t.looks, 2, '')] : []),
    ...(some(t.neededMs) ? [row('Time a person was needed per attempt', t.neededMs, 1, ' s', 1000)] : []),
    row('USD per attempt', t.costUsd, 4, ''),
    row('Tool time per attempt', t.durationMs, 1, ' s', 1000),
  ];
}

export function comparisonNote(l: LiftFigure) {
  const t = l.tradeoffs;
  if (!t) return 'Trade-offs withheld until each planned task and repeat has one counted result per arm.';
  const over = l.conditions.overCap;
  return `B solved a higher share on ${t.wins} tasks, tied on ${t.ties} and solved a lower share on ${t.losses}. Descriptive differences in percentage points (pp) or the stated unit. — means unavailable.` +
    (over ? ` Attempts over budget (A / B) = ${over.a} / ${over.b}.` : '');
}

export const PRODUCT_SCOPE = 'These differences measure the complete products. They cannot isolate the effect of planning, review or other individual stages.';
