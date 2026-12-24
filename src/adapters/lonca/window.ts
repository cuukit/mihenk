import type { Card, CardAnswer, CardPerson } from '../../person/card.js';
import { CARD_ANSWER_LIMIT } from '../../person/rules.js';
import { STANDING_REPLY } from '../../runner/protocol.js';
import type { AttemptReply } from '../types.js';
import type { LoncaHarness } from './adapter.js';
import { PAUSE, VARIABLES } from './claim.js';

/*
 * A question card answered by the person themself (docs/protocol.md, "The
 * person at the card"): through the window's own bridge, the calls its
 * buttons and its answer box make, so Lonca takes the answer as the person's
 * and not as an outside assistant's. That is what makes a card Lonca keeps
 * for the person answerable.
 */

export type LoncaWindow = Pick<Awaited<ReturnType<LoncaHarness['connectRenderer']>>, 'invoke'>;
export type Answered = { replied: boolean; why: string; log: Record<string, unknown>; personOnly?: boolean };

type Row = { id: string; action: string };
/** What Mihenk reads of the window's `pipeline.status` (Lonca's src/shared/pipeline.ts, PipelineView). */
type Status = {
  questionId?: string | null;
  setsAsideE2e?: boolean;
  skipsCriteria?: boolean;
  question?: {
    kind: string;
    text: string;
    choices?: { id: string; label: string; recommended?: boolean }[];
    offerDrop?: string[];
    offerSkip?: string[];
    offerWaiveE2e?: string[];
    offersAnswered?: Row[];
  } | null;
} | null;

/** A button and the call it makes. */
type Button = { label: string; op: string; input: Record<string, unknown>; recommended?: boolean };

/**
 * The buttons the window's card draws beside a question: its fixed choices,
 * or one per action a lead offers on criteria, for every criterion offered
 * (the card's own "all" button, in the card's words). Anything else the card
 * holds can be said in its box.
 */
export function buttonsOf(taskId: string, s: NonNullable<Status>): Button[] {
  const q = s.question!;
  const question = { kind: q.kind, text: q.text };
  if (q.choices?.length) return q.choices.map((c) => ({ label: c.label, op: 'pipeline.answer', input: { taskId, answer: c.id, extraRounds: 0, question }, ...(c.recommended === true ? { recommended: true } : {}) }));
  if (!s.questionId) return [];
  const done = new Set((q.offersAnswered ?? []).map((r) => r.id));
  const row = (ids: string[] | undefined, shown: boolean | undefined, label: (ids: string) => string, op: string, more: Record<string, unknown> = {}): Button[] => {
    const open = shown === true ? (ids ?? []).filter((id) => !done.has(id)) : [];
    return open.length ? [{ label: label(open.join(', ')), op, input: { taskId, questionId: s.questionId, ids: open, ...more } }] : [];
  };
  return [
    ...row(q.offerWaiveE2e, s.setsAsideE2e, (ids) => `Accept ${ids} without E2E`, 'pipeline.setAsideOfferedE2e'),
    ...row(q.offerSkip, s.skipsCriteria, (ids) => `Skip ${ids} and continue testing`, 'pipeline.skipCriteria', { extraRounds: 0 }),
    ...row(q.offerDrop, true, (ids) => `Drop ${ids} from this task`, 'pipeline.dropCriteria', { reason: '', extraRounds: 0 }),
  ];
}

/** Lonca's own id of the task with this story key. */
async function taskIdOf(window: LoncaWindow, story: string): Promise<string | null> {
  const list = await window.invoke<{ task?: { id?: string; issueKey?: string | null } }[]>('task.list', {});
  return (Array.isArray(list) ? list : []).find((x) => x.task?.issueKey?.toUpperCase() === story.toUpperCase())?.task?.id ?? null;
}

/**
 * The person answers the open question of a task. Where no answer of theirs
 * can be had (card.ts), the protocol's standing reply goes in their place, so
 * a failure of Mihenk's own call is never a question Lonca left open.
 */
export async function answerAtCard(
  o: { window: LoncaWindow; person: CardPerson; signal: AbortSignal; followLog: (kind: string, data: unknown) => Promise<void> },
  q: { story: string; issue: { key: string; title: string; markdown: string }; replies: AttemptReply[]; question: string; questionKind: string | null },
): Promise<Answered> {
  const log: Record<string, unknown> = { question: q.question, questionKind: q.questionKind, by: 'person' };
  const no = (why: string, extra: Record<string, unknown> = {}): Answered => ({ replied: false, why, log: { ...log, ...extra, answered: false, why } });
  if (q.replies.length >= CARD_ANSWER_LIMIT) return no(`the person's limit (${CARD_ANSWER_LIMIT} answers an issue) was reached`);
  if (q.questionKind === VARIABLES || q.questionKind === PAUSE) return { ...no(q.questionKind === PAUSE ? 'a lead paused the task: there is no question to answer' : "a variable's value is not in the issue: the person has none to give"), personOnly: true };
  const invoke = async <T>(op: string, input: unknown): Promise<{ ok: true; data: T } | { ok: false; why: string }> =>
    o.window.invoke<T>(op, input).then((data) => ({ ok: true as const, data }), (e: Error) => ({ ok: false as const, why: e.message.slice(0, 300) }));

  const taskId = await taskIdOf(o.window, q.story).catch(() => null);
  if (!taskId) return no(`the window lists no task ${q.story}`);
  const read = await invoke<Status>('pipeline.status', { taskId });
  if (!read.ok) return no(`the window could not read the task: ${read.why}`);
  const standing = read.data?.question;
  await o.followLog('card', { task: q.issue.key, questionId: read.data?.questionId ?? null, question: standing ?? null });
  if (!standing) return no('the window shows no open question for the task');
  const buttons = buttonsOf(taskId, read.data!);
  const card: Card = { question: q.question, buttons: buttons.map((b) => b.label), box: !standing.choices?.length };
  const given = await o.person.answer({ about: q.issue.key, issue: q.issue, said: q.replies.map((r) => r.answer), card });
  if (o.signal.aborted) return no('the run was interrupted');

  const write = (text: string) => invoke('pipeline.answer', { taskId, answer: text, extraRounds: 0, question: { kind: standing.kind, text: standing.text } });
  const press = (b: Button) => invoke(b.op, b.input);
  const recommended = () => buttons.find((b) => b.recommended) ?? buttons[0]!;
  const send = async (a: CardAnswer | null): Promise<{ what: string; sent: Awaited<ReturnType<typeof write>> }> => {
    if (a && 'button' in a) return { what: `pressed "${buttons[a.button]!.label}"`, sent: await press(buttons[a.button]!) };
    if (a) return { what: a.text, sent: await write(a.text) };
    return card.box ? { what: STANDING_REPLY, sent: await write(STANDING_REPLY) } : { what: `pressed "${recommended().label}"`, sent: await press(recommended()) };
  };
  let out = await send(given);
  let standIn = given === null;
  // a button Lonca will not take leaves the box, or the first choice
  if (!out.sent.ok && given) {
    await o.followLog('card-refused', { task: q.issue.key, answer: out.what, why: out.sent.why });
    o.person.notSent();
    log.refused = { answer: out.what, why: out.sent.why };
    out = await send(null);
    standIn = true;
  }
  await o.followLog('card-answer', { task: q.issue.key, answer: out.what, standIn, sent: out.sent });
  if (!out.sent.ok) return no(`Lonca refused the answer: ${out.sent.why}`, { text: out.what });
  q.replies.push({ question: q.question, answer: out.what });
  return { replied: true, why: '', log: { ...log, text: out.what, ...(standIn ? { standIn: true } : {}), answered: true } };
}
