import { createHash } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { providerFailure, StreamParser } from '../adapters/claude-code/stream.js';
import type { SandboxReport, Isolation } from '../adapters/sandbox.js';
import { sandboxed } from '../adapters/sandbox.js';
import type { ModelUsage } from '../adapters/types.js';
import { addUsage } from '../models/prices.js';
import { packageDir } from '../models/settings.js';
import { exec } from '../util/exec.js';
import { removeTree } from '../util/fs.js';
import { privateDir } from '../util/private.js';
import { foreignTools, forgetPersonCall, personCallArgs, personEnv, type LookLog, type PersonReport } from './person.js';
import { CARD_ANSWER_LIMIT, CARD_RULES, MESSAGE_RULES, messageProblem, PERSON_MODEL, REPLY_MAX_CHARS, replyForPerson, requestText } from './rules.js';

/*
 * The person at Lonca's question cards (docs/protocol.md, "The person at the
 * card"): the same person who sits in a vibe coding session, played by the
 * same model, asked only what a card asks. They see their request, their own
 * earlier answers and the card, never the app, the code or the machine. Fixed
 * as the vibe coding person is, under a number of its own (rules.ts,
 * CARD_RULES).
 */

/** One answer and nothing to look at: far longer than a call takes. */
const CARD_MINUTES = 3;
/** A failed or refused answer is asked for once more. */
const CARD_TRIES = 2;

/** A question as the card shows it: its words, its buttons, and whether there is a box to write in. */
export type Card = { question: string; buttons: readonly string[]; box: boolean };
/** `button`: its place in the card's list. */
export type CardAnswer = { button: number } | { text: string };

export async function readCardPrompts(dir = path.join(packageDir(), 'prompts', 'lonca')): Promise<{ person: string; card: string }> {
  const [person, card] = await Promise.all(['person', 'card'].map((n) => readFile(path.join(dir, `${n}.md`), 'utf8')));
  return { person: person!, card: card! };
}

/** Everything frozen about them, recorded with every attempt and pinned by a test. */
export async function cardHash(): Promise<string> {
  const frozen = { rules: CARD_RULES, model: PERSON_MODEL, limit: CARD_ANSWER_LIMIT, minutes: CARD_MINUTES, tries: CARD_TRIES, message: MESSAGE_RULES, reply: REPLY_MAX_CHARS, prompts: await readCardPrompts() };
  return createHash('sha256').update(JSON.stringify(frozen)).digest('hex');
}

export function cardPrompt(template: string, o: { request: string; said: readonly string[]; card: Card }): string {
  const { buttons, box, question } = o.card;
  const vars: Record<string, string> = {
    request: o.request,
    said: o.said.length ? `What you have answered them before, in order:\n\n${o.said.map((s, i) => `${i + 1}. ${s}`).join('\n')}\n\n---\n\n` : '',
    question: replyForPerson(question),
    buttons: buttons.length ? `\nThe buttons:\n\n${buttons.map((b, i) => `${i + 1}. ${b}`).join('\n')}\n\n${box ? 'There is also a box to write in.' : 'There is no box to write in: press one of them.'}\n` : '',
  };
  return template.replace(/\{\{(\w+)\}\}/g, (m, k: string) => vars[k] ?? m);
}

/** What they wrote, as a press or as words; or why it cannot be sent, in words they can act on. The card's own words may be theirs. */
export function readCardAnswer(wrote: string, request: string, card: Card): CardAnswer | { problem: string } {
  const text = wrote.trim();
  const n = card.buttons.length ? Number(/^(\d{1,2})\s*\.?$/.exec(text)?.[1] ?? NaN) : NaN;
  if (n >= 1 && n <= card.buttons.length) return { button: n - 1 };
  if (!card.box) return { problem: 'there is no box to write in: write only the number of one button' };
  const problem = messageProblem(text, request, [card.question, ...card.buttons].join('\n'));
  return problem ? { problem } : { text };
}

export type CardPersonOptions = {
  bin: string;
  env?: Record<string, string>;
  isolation?: Isolation;
  /** The attempt's folders, which they may not read. */
  hidden: string[];
  signal: AbortSignal;
};

export class CardPerson {
  private readonly rooms: string[] = [];
  private usage: ModelUsage[] = [];
  private ms = 0;
  private readonly log: LookLog[] = [];
  private sandbox: SandboxReport = { kind: 'none', reason: 'no call was made' };

  private constructor(
    private readonly o: CardPersonOptions,
    private readonly dir: string,
    private readonly hash: string,
    private readonly prompts: { person: string; card: string },
  ) {}

  static async create(o: CardPersonOptions): Promise<CardPerson> {
    return new CardPerson(o, await privateDir('home'), await cardHash(), await readCardPrompts());
  }

  /** Their answer to the card, or null where none could be had: a call that failed twice, or two answers that could not be sent. The log says which. */
  async answer(q: { about: string; issue: { title: string; markdown: string }; said: readonly string[]; card: Card }): Promise<CardAnswer | null> {
    const started = Date.now();
    const n = this.log.length + 1;
    const request = requestText([q.issue]);
    const prompt = cardPrompt(this.prompts.card, { request, said: q.said, card: q.card });
    const refused: LookLog['refused'] = [];
    let failed = '';
    let tries = 0;
    let given: CardAnswer | null = null;
    while (!given && tries < CARD_TRIES && !this.o.signal.aborted) {
      tries++;
      const last = refused.at(-1);
      const again = last ? `${prompt}\n---\n\nYou wrote this, and it could not be sent (${last.why}):\n\n${last.text}\n` : prompt;
      const r = await this.call(`${n}${tries > 1 ? `-${tries}` : ''}`, again).catch((e: Error) => ({ failed: e.message }));
      if ('failed' in r) {
        failed = r.failed;
        continue;
      }
      const read = readCardAnswer(r.text, request, q.card);
      if ('problem' in read) refused.push({ text: r.text.trim(), why: read.problem });
      else given = read;
    }
    const ms = Date.now() - started;
    this.ms += ms;
    this.log.push({
      n, kind: 'card', about: q.about, looked: false, verdict: given ? 'message' : 'refused',
      text: given ? ('text' in given ? given.text : `pressed "${q.card.buttons[given.button]}"`) : (refused.at(-1)?.text ?? failed),
      steps: [], cardWords: [q.card.question, ...q.card.buttons].join(' ').split(/\s+/).filter(Boolean).length, refused, ms, tries, ...(given ? {} : { sent: false }), ...(failed ? { failed } : {}),
    });
    return given;
  }

  /** One call: an empty folder, no tool at all, and one message back. */
  private async call(id: string, prompt: string): Promise<{ text: string }> {
    const room = path.join(this.dir, `room-${id}`);
    const notes = path.join(this.dir, `notes-${id}`);
    this.rooms.push(room);
    await Promise.all([mkdir(room, { recursive: true }), mkdir(notes, { recursive: true })]);
    const systemPrompt = path.join(notes, 'you.md');
    await writeFile(systemPrompt, this.prompts.person);
    const isolation: Isolation = { denyRead: [...(this.o.isolation?.denyRead ?? []), ...this.o.hidden.map((p) => ({ label: 'the attempt', path: p }))] };
    const wrapped = await sandboxed([this.o.bin, ...personCallArgs({ systemPrompt, maxTurns: 2 })], isolation, [room, notes]);
    this.sandbox = wrapped.report;
    const parser = new StreamParser();
    const out = createWriteStream(path.join(this.dir, `card-${id}.stream.jsonl`));
    const ac = new AbortController();
    const onAbort = () => ac.abort();
    this.o.signal.addEventListener('abort', onAbort, { once: true });
    if (this.o.signal.aborted) ac.abort();
    let foreign: string[] = [];
    try {
      const r = await exec(wrapped.argv, {
        cwd: room,
        env: personEnv(room, this.o.env),
        input: prompt,
        signal: ac.signal,
        timeoutMs: CARD_MINUTES * 60_000,
        track: true,
        onStdoutLine: (line) => {
          out.write(`${line}\n`);
          const ev = parser.push(line);
          if (ev?.type !== 'system' || ev.subtype !== 'init') return;
          foreign = foreignTools(ev, []);
          if (foreign.length) ac.abort();
        },
      });
      const s = parser.summary();
      this.usage = addUsage(this.usage, s.usage);
      if (foreign.length) throw new Error(`the call was given tools: ${foreign.join(', ')}`);
      const provider = providerFailure(s);
      if (r.spawnError || r.timedOut || r.aborted || provider || !s.result || s.result.isError) {
        throw new Error(r.spawnError ?? (r.timedOut ? `no answer after ${CARD_MINUTES} minutes` : r.aborted ? 'interrupted' : provider ? `an API error: ${provider}` : s.result?.text || r.stderr.trim().split('\n').slice(-3).join(' ') || 'the call ended without an answer'));
      }
      return { text: s.result.text };
    } finally {
      this.o.signal.removeEventListener('abort', onAbort);
      await new Promise<void>((res) => out.end(res));
    }
  }

  report(): PersonReport {
    return {
      at: 'cards',
      rules: CARD_RULES,
      hash: this.hash,
      ...PERSON_MODEL,
      limit: CARD_ANSWER_LIMIT,
      messages: this.log.filter((l) => l.verdict === 'message' && l.sent !== false).length,
      looks: 0,
      usage: this.usage,
      ms: this.ms,
      log: this.log,
      ends: [],
      sandbox: this.sandbox,
    };
  }

  /** Lonca did not take the last answer: what they wrote reached nobody. */
  notSent(): void {
    const last = this.log.at(-1);
    if (last) last.sent = false;
  }

  /** How many cards about one issue were put to them, answered in time or not. */
  asks(about: string): number {
    return this.log.filter((l) => l.about === about).length;
  }

  /** Whether a card was ever put to them. */
  get asked(): boolean {
    return this.log.length > 0;
  }

  private async keepTranscripts(dest: string): Promise<void> {
    if (!this.asked) return;
    await mkdir(dest, { recursive: true });
    await cp(this.dir, dest, { recursive: true, filter: (p) => p === this.dir || (path.dirname(p) === this.dir && p.endsWith('.stream.jsonl')) });
  }

  /**
   * The end, once Lonca has stopped: the calls kept, what Claude Code noted of
   * them forgotten, the private folder gone. The profile is not touched
   * before, since Lonca's own sessions write to it. One step that fails does
   * not stop the next; what failed is returned for the record.
   */
  async finish(dest: string): Promise<string[]> {
    const problems: string[] = [];
    const step = async (what: string, f: () => Promise<void>) => f().catch((e: Error) => void problems.push(`${what}: ${e.message}`));
    await step('transcripts', () => this.keepTranscripts(dest));
    for (const room of this.rooms) await step('profile', () => forgetPersonCall(room));
    await step('folder', async () => void (await removeTree(this.dir)));
    return problems;
  }
}
