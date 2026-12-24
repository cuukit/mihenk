import { neededOf } from '../runner/person-time.js';
import { protocolOf } from '../runner/protocol.js';
import type { AttemptRecord, RunMeta } from '../runner/types.js';
import { counted } from './counted.js';
import { mean } from './stats.js';

export type Delta = { a: number; b: number; delta: number };

/** Descriptive differences B minus A. Rates use percentage points. Wins and losses
 * compare B's solved fraction with A's on each task, independent of costs. */
export type Tradeoffs = {
  tasks: number;
  wins: number;
  ties: number;
  losses: number;
  autonomous: Delta | null;
  falseDone: Delta;
  brokeExisting: Delta;
  reliable: Delta | null;
  withinBudget: Delta | null;
  durationMs: Delta | null;
  costUsd: Delta | null;
  replies: Delta | null;
  /** Times the person looked at the app; null where nobody's effort was measured. */
  looks: Delta | null;
  /** How long a person was needed; null where an attempt does not say. */
  neededMs: Delta | null;
};

type Pair = [AttemptRecord[], AttemptRecord[]];

/** Check the entire scoring population against both the schedule and the finished
 * records. A missing repeat cannot be replaced by a duplicate or another task. */
export function completePair(meta: RunMeta, records: AttemptRecord[], a: string, b: string, scoring: (task: string) => boolean): Pair[] | null {
  const repeats = meta.options.repeats;
  if (meta.status !== 'finished' || a === b || !Number.isSafeInteger(repeats) || repeats < 1) return null;
  const tasks = Object.keys(meta.taskset.tasks).filter(scoring);
  if (!tasks.length) return null;

  const index = <T extends { task: string; arm: string; n: number }>(rows: T[], arm: string) => {
    const byTask = new Map(tasks.map((task) => [task, new Map<number, T>()]));
    for (const row of rows) {
      if (row.arm !== arm || !scoring(row.task)) continue;
      const slots = byTask.get(row.task);
      if (!slots || !Number.isInteger(row.n) || row.n < 1 || row.n > repeats || slots.has(row.n)) return null;
      slots.set(row.n, row);
    }
    if ([...byTask.values()].some((slots) => slots.size !== repeats)) return null;
    return byTask;
  };
  if (!index(meta.plan, a) || !index(meta.plan, b)) return null;
  const left = index(records, a);
  const right = index(records, b);
  if (!left || !right) return null;
  const pairs: Pair[] = [];
  for (const task of tasks) {
    const pair: Pair = [[...left.get(task)!.values()], [...right.get(task)!.values()]];
    if (pair.some((rs) => rs.some((r) => !counted(r) || r.taskHash !== meta.taskset.tasks[task]!.hash))) return null;
    pairs.push(pair);
  }
  return pairs;
}

export function tradeoffs(meta: RunMeta, records: AttemptRecord[], a: string, b: string, scoring: (task: string) => boolean): Tradeoffs | null {
  const pairs = completePair(meta, records, a, b, scoring);
  if (!pairs) return null;
  const solved = (r: AttemptRecord) => r.outcome === 'solved';
  let wins = 0;
  let losses = 0;
  for (const [left, right] of pairs) {
    const difference = right.filter(solved).length - left.filter(solved).length;
    if (difference > 0) wins++;
    if (difference < 0) losses++;
  }
  const contrast = (perTask: (rs: AttemptRecord[]) => number): Delta => {
    const a = mean(pairs.map(([left]) => perTask(left)));
    const b = mean(pairs.map(([, right]) => perTask(right)));
    return { a, b, delta: b - a };
  };
  const rate = (matches: (r: AttemptRecord) => boolean) => contrast((rs) => 100 * rs.filter(matches).length / rs.length);
  const perAttempt = (value: (r: AttemptRecord) => number | null) => {
    const result = contrast((rs) => mean(rs.map((r) => {
      const x = value(r);
      return x !== null && x >= 0 ? x : NaN;
    })));
    return Number.isFinite(result.delta) ? result : null;
  };
  const measured = protocolOf(meta) >= 2;
  const costUsd = perAttempt((r) => r.usage?.length ? r.costUsd : null);
  // Each task may have its own cap, but both arms and every repeat must share it.
  const sharedCaps = pairs.every(([left, right]) => {
    const cap = left[0]!.budgetUsd;
    return cap !== undefined && Number.isFinite(cap) && cap > 0 && [...left, ...right].every((r) => r.budgetUsd === cap);
  });
  return {
    tasks: pairs.length, wins, ties: pairs.length - wins - losses, losses,
    autonomous: measured ? rate((r) => solved(r) && !r.replies?.length) : null,
    falseDone: rate((r) => r.outcome === 'false-done'),
    brokeExisting: rate((r) => r.outcome === 'broke-existing'),
    reliable: meta.options.repeats >= 2 ? contrast((rs) => rs.every(solved) ? 100 : 0) : null,
    durationMs: perAttempt((r) => r.toolMs ?? null),
    costUsd,
    withinBudget: costUsd && sharedCaps ? rate((r) => solved(r) && r.costUsd! <= r.budgetUsd!) : null,
    replies: measured ? perAttempt((r) => r.replies?.length ?? 0) : null,
    looks: measured ? perAttempt((r) => r.person?.looks ?? 0) : null,
    neededMs: measured ? perAttempt(neededOf) : null,
  };
}
