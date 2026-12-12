import { createHash } from 'node:crypto';
import { REPO_FACTS_FORMAT } from '../adapters/repo-facts.js';

/*
 * The protocol a run is made under: what every arm is given and how a question
 * is answered (docs/protocol.md). It is frozen: a change to the reply, its
 * limit or the repository facts' format is a new protocol number, and runs of
 * different protocols are never compared.
 */

/** Runs stored without a protocol number were made under protocol 1. */
export const PROTOCOL = 3;

/** Standing replies an ordinary task may get; the next question is the attempt's stop. */
export const REPLY_LIMIT = 3;

/** The one reply every arm gets to a question on an ordinary task. Never reworded, never per task. */
export const STANDING_REPLY =
  'I have nothing to add to the issue as written. Go with what you recommend; where you recommend nothing, use your own judgement. Then finish the task.';

export type Replies = { limit: number; text: string };

/**
 * Whether a task's questions get the standing reply: never on a trap, where
 * the first question is the right outcome and ends the attempt.
 */
export function repliesFor(task: { set: string; expect: string }): Replies | null {
  if (task.set === 'trap' || task.expect === 'asked') return null;
  return { limit: REPLY_LIMIT, text: STANDING_REPLY };
}

/** A hash of everything the protocol freezes besides the prompt files (hashed on their own). */
export function protocolHash(): string {
  return createHash('sha256').update(JSON.stringify({ protocol: PROTOCOL, limit: REPLY_LIMIT, reply: STANDING_REPLY, repoFacts: REPO_FACTS_FORMAT })).digest('hex');
}

/** The protocol a stored run was made under. */
export function protocolOf(meta: { provenance?: { protocol?: number } }): number {
  return meta.provenance?.protocol ?? 1;
}

/** Said first about a run made under a protocol that is no longer the current one. */
export function supersededBanner(protocol: number): string | null {
  if (protocol >= PROTOCOL) return null;
  return `protocol ${protocol}, superseded: this run's arms and comparisons were made under an earlier protocol (protocol ${PROTOCOL} is current, docs/protocol.md); its figures are not comparable with protocol ${PROTOCOL} runs`;
}
