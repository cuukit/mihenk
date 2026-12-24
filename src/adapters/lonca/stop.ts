import type { PersonAct } from '../types.js';
import { openCard, type TaskView, type Verdict } from './claim.js';

/**
 * A stop Lonca shows. `first`: when it was first seen, which is when it asked
 * for a person. `since`: since when nothing of its own task has moved, which
 * is what the hold counts (the leads may still take a stop up; only one that
 * holds is final). `card`: what it left for the person, by kind (`openCard`),
 * null where it left nothing.
 */
export type StopSeen = { key: string; first: number; since: number; card: string | null };

/** The stop as it stands now: a new one, or the one seen before, whose hold starts again when its own task moved. */
export function seeStop(before: StopSeen | null, view: TaskView, verdict: Extract<Verdict, { kind: 'stopped' }>, moved: boolean, now = Date.now()): StopSeen {
  const key = `${view.stage}|${view.status}|${verdict.questionKind}|${view.question?.text ?? ''}`;
  if (before?.key !== key) return { key, first: now, since: now, card: openCard(view, verdict) };
  return moved ? { ...before, since: now } : before;
}

/** Whether Lonca reported anything of this task's own. Another task's events, and those of no task, say nothing of its stop. */
export function movedIn(events: readonly unknown[], task: string): boolean {
  return events.some((e) => !!e && typeof e === 'object' && (e as { task?: unknown }).task === task);
}

/** A card nobody answered, whatever kind of stop it is and whatever ended the wait: a person was needed when it was first seen. */
export function leftOpen(stop: StopSeen | null): PersonAct[] {
  return stop?.card ? [{ kind: 'question', at: stop.first }] : [];
}
