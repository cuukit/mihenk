import { PersonFailed, type Look, type SimulatedPerson } from './person.js';
import { PERSON_MESSAGE_LIMIT } from './rules.js';

export type Talk = {
  /** What the person said they were in the end; false when something else ended the talk. */
  content: boolean;
  stop: string;
  /** The person's own call failed twice: Mihenk's failure, not the tool's. */
  failed?: string;
};

/**
 * The talk about one issue once the agent has stopped (docs/vibe-coding.md):
 * the person looks, and either is content or writes; what they write goes to
 * the agent, and they look again. The one place the limit is kept: after the
 * last message they may send they still look, so the record says whether the
 * talk ended well, but what they would write then goes nowhere.
 */
export async function talk(
  person: SimulatedPerson,
  o: Pick<Look, 'kind' | 'about' | 'issues' | 'now'> & {
    /** The agent's last message. */
    reply(): string;
    /** Asked before every look: why the talk is over without one (the time, the money, a trap's question), or null. */
    halt(): Promise<string | null>;
    /** Gives the agent a message and waits until it stops; why the talk cannot go on after it, or null. */
    send(message: string, answers: string): Promise<string | null>;
  },
): Promise<Talk> {
  const said: string[] = [];
  const over = (stop: string, more: Partial<Talk> = {}): Talk => {
    const t = { content: false, stop, ...more };
    person.end(o.about, t.stop, t.content);
    return t;
  };
  for (;;) {
    const halted = await o.halt();
    if (halted) return over(halted);
    const reply = o.reply();
    let v;
    try {
      v = await person.look({ kind: o.kind, about: o.about, issues: o.issues, said: [...said], reply, now: o.now });
    } catch (e) {
      if (!(e instanceof PersonFailed)) throw e;
      return over(e.message, { failed: e.message });
    }
    if (v.kind === 'content') return over('content', { content: true });
    // they had something against the work and found no words for it: the work is graded as it is, and never leaves the figures for it
    if (v.kind === 'refused') return over(`what they wrote was refused, and they wrote nothing else: ${v.why}`);
    if (said.length >= PERSON_MESSAGE_LIMIT) {
      person.notSent();
      return over(`not content after ${PERSON_MESSAGE_LIMIT} messages, the most they send`);
    }
    said.push(v.text);
    person.sent();
    const broke = await o.send(v.text, reply.trim());
    if (broke) return over(broke);
  }
}
