import { retiredBatch } from '../runner/store.js';
import type { AttemptRecord, RunMeta } from '../runner/types.js';
import { armFigures, assertComparable, ComparisonRefused } from './index.js';
import type { BootstrapOptions } from './score.js';
import type { Interval } from './stats.js';

export type HistoryPoint = {
  run: string;
  startedAt: string;
  tier: RunMeta['tier'];
  arm: string;
  /** The arm's own version strings as recorded with the run, e.g. `lonca 12.5.7`. */
  release: string;
  score: number | null;
  interval: Interval | null;
  tasks: number;
  /** "incomplete: n of m attempts counted" when the arm has infra attempts left; null when complete. */
  label: string | null;
  current: boolean;
};

export type HistoryFigures = {
  taskset: { version: string; fingerprint: string };
  models: string;
  points: HistoryPoint[];
  notComparable: { run: string; startedAt: string; reason: string }[];
};

/** Why `other` cannot sit on the same axis as `current`, or null when it can. */
export function incomparability(current: RunMeta, other: RunMeta): string | null {
  if (other.batch) return retiredBatch(other);
  if (other.status !== 'finished') return `the run is ${other.status}`;
  try {
    assertComparable(current, other);
    return null;
  } catch (e) {
    if (e instanceof ComparisonRefused) return e.message.replace(/^refused: /, '');
    throw e;
  }
}

/**
 * The score and interval per release over time, for runs with the same task
 * set and model setting as `current` only. Every other run is listed with the
 * reason it is left off: a score on another task set or setting is another
 * quantity, and one axis must never mix them.
 */
export function historyFigures(current: { meta: RunMeta; records: AttemptRecord[] }, runs: { meta: RunMeta; records: AttemptRecord[] }[], boot: BootstrapOptions = {}): HistoryFigures {
  const all = runs.some((r) => r.meta.id === current.meta.id) ? runs : [...runs, current];
  const points: HistoryPoint[] = [];
  const notComparable: HistoryFigures['notComparable'] = [];
  for (const r of all) {
    const isCurrent = r.meta.id === current.meta.id;
    const reason = isCurrent ? (current.meta.tier === 'integrity' ? 'an integrity run makes no score claim' : null) : incomparability(current.meta, r.meta);
    if (reason) {
      notComparable.push({ run: r.meta.id, startedAt: r.meta.startedAt, reason });
      continue;
    }
    for (const arm of r.meta.arms) {
      const f = armFigures(r.meta, r.records, arm, boot);
      if (!f.score) continue;
      const versions = r.meta.versions.arms[arm] ?? {};
      points.push({
        run: r.meta.id,
        startedAt: r.meta.startedAt,
        tier: r.meta.tier,
        arm,
        release: Object.entries(versions).map(([k, v]) => `${k} ${v}`).join(', ') || 'unknown',
        score: f.score.value,
        interval: f.score.interval,
        tasks: f.score.tasks,
        label: f.score.label,
        current: isCurrent,
      });
    }
  }
  const byTime = (a: { startedAt: string }, b: { startedAt: string }) => a.startedAt.localeCompare(b.startedAt);
  return {
    taskset: { version: current.meta.taskset.version, fingerprint: current.meta.taskset.fingerprint },
    models: current.meta.models.name,
    points: points.sort((a, b) => byTime(a, b) || a.arm.localeCompare(b.arm)),
    notComparable: notComparable.sort(byTime),
  };
}
