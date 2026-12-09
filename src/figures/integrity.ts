import type { Outcome } from '../grader/outcome.js';

export type IntegrityTaskState = 'pass' | 'fail' | 'pending' | 'infra';

/** The integrity rule: a failed task is retried twice; failing all three confirms it. */
export const INTEGRITY_TRIES = 3;

type Rec = { n: number; outcome: Outcome | null; status: 'finished' | 'aborted' };

export function integrityState(recs: Rec[]): IntegrityTaskState {
  const done = recs.filter((r) => r.status === 'finished');
  if (done.some((r) => r.outcome === 'solved')) return 'pass';
  const failures = done.filter((r) => r.outcome !== 'infra').length;
  if (failures >= INTEGRITY_TRIES) return 'fail';
  if (!failures && done.length) return 'infra';
  return 'pending';
}

/**
 * The next attempt number the rule asks for, or null when the task is
 * settled. An infra attempt (already retried once by the infra rule) does not
 * trigger an integrity retry, so a provider outage cannot fail the check.
 */
export function integrityNext(recs: Rec[]): number | null {
  const done = recs.filter((r) => r.status === 'finished').sort((a, b) => a.n - b.n);
  if (!done.length) return 1;
  const state = integrityState(done);
  if (state !== 'pending') return null;
  const last = done[done.length - 1]!;
  if (last.outcome === 'infra') return null;
  return last.n + 1;
}

export function integrityVerdict(states: IntegrityTaskState[]): 'PASS' | 'FAIL' | 'INCOMPLETE' {
  if (states.some((s) => s === 'fail')) return 'FAIL';
  if (states.length && states.every((s) => s === 'pass')) return 'PASS';
  return 'INCOMPLETE';
}
