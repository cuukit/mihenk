import { openCard, verdictOf, type TaskView } from '../adapters/lonca/claim.js';
import type { PersonAct } from '../adapters/types.js';
import type { AttemptRecord } from './types.js';

/** One time issues were given to the tool, in ms after the first. */
export type HandOver = { atMs: number; issues: string[] };

export type PersonTime = {
  /**
   * How long a person was needed (docs/figures.md): from the first hand-over
   * to the last thing asked of them, in wall time, looking included. 0: nobody
   * had to come back. It is not how long they were busy.
   */
  neededMs: number;
  handOvers: HandOver[];
};

/** The one computation for every arm, from what its adapter wrote down as it happened; null where nothing was handed over or the adapter keeps no acts. */
export function personTime(acts: readonly PersonAct[] | undefined): PersonTime | null {
  const given = (acts ?? []).filter((a) => a.kind === 'handover').sort((a, b) => a.at - b.at);
  if (!given.length) return null;
  const t0 = given[0]!.at;
  return {
    neededMs: Math.max(0, ...acts!.map((a) => a.at - t0)),
    handOvers: given.map((a) => ({ atMs: a.at - t0, issues: a.issues ?? [] })),
  };
}

/** Whether an earlier Lonca record ended with a card open, whatever kind and whatever ended it: named in the record, or in the last view of the task. */
function cardOpen(r: AttemptRecord): boolean {
  if (r.claim === 'done') return false;
  if (r.details?.questionKind) return true;
  const view = r.details?.lastView as TaskView | null | undefined;
  // who paused a task, and why, is in no earlier record: it may have been one of Lonca's leads, for the person
  if (view?.status === 'paused') return true;
  const v = view ? verdictOf(view) : null;
  return v?.kind === 'stopped' && openCard({ ...view!, pendingCards: view!.pendingCards ?? [] }, v) !== null;
}

/** How long a person was needed in one attempt; a record made before it was measured says so only where nothing at all was asked of one. */
export const neededOf = (r: AttemptRecord): number | null => r.neededMs ?? (r.replies?.length || r.person || r.outcome === 'asked' || cardOpen(r) ? null : 0);
