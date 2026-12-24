import type { Card, CardAnswer, CardPerson } from '../../person/card.js';
import { CARD_ANSWER_LIMIT } from '../../person/rules.js';
import { STANDING_REPLY } from '../../runner/protocol.js';
import type { AttemptReply } from '../types.js';
import type { LoncaHarness } from './adapter.js';
import { PAUSE, VARIABLES, WORKING } from './claim.js';

/*
 * A question card answered by the person themself (docs/protocol.md, "The
 * person at the card"): through the window's own bridge, the calls its
 * buttons and its answer box make, so Lonca takes the answer as the person's
 * and not as an outside assistant's. That is what makes a card Lonca keeps
 * for the person answerable.
 */

export type LoncaWindow = Pick<Awaited<ReturnType<LoncaHarness['connectRenderer']>>, 'invoke'>;
/** `moved`: the question went away, or another stands in its place, while the person wrote: the task is not stopped on it, and is looked at again. */
export type Answered = { replied: boolean; why: string; log: Record<string, unknown>; personOnly?: boolean; moved?: boolean };

type Row = { id: string; action: string };
/** What Mihenk reads of the window's `pipeline.status` (Lonca's src/shared/pipeline.ts, PipelineView). */
type Status = {
  status?: string;
  questionId?: string | null;
  acceptsDoneWork?: boolean;
  setsAsideE2e?: boolean;
  skipsCriteria?: boolean;
  heldAtGate?: { id: string }[];
  heldAtReview?: { id: string }[];
  question?: {
    kind: string;
    text: string;
    summary?: string;
    evidence?: string | null;
    choices?: { id: string; label: string; recommended?: boolean }[];
    offerDrop?: string[];
    offerSkip?: string[];
    offerWaiveE2e?: string[];
    offersAnswered?: Row[];
    risks?: unknown[];
    pinned?: unknown[];
    doneWork?: boolean;
  } | null;
} | null;

/** A button and the call it makes. `answers`: one of the answers the card itself lists, which the standing reply chooses from; an offer beside the question is none. */
type Button = { label: string; op: string; input: Record<string, unknown>; answers?: true; recommended?: true };

const TERMINAL = 'stage-agent-input';

/** A terminal prompt's numbered choices, the window's own reading of them (Lonca's QuestionCard.tsx, `splitChoices`), and what stands before them. */
function terminalPrompt(evidence: string): { asked: string; choices: { number: string; label: string }[] } {
  const lines = evidence.split('\n');
  const first = lines.findIndex((l) => /^\d+\.\s+\S/.test(l));
  if (first === -1) return { asked: evidence, choices: [] };
  const choices: { number: string; label: string }[] = [];
  for (const line of lines.slice(first)) {
    const c = /^(\d+)\.\s+(.*)$/.exec(line);
    if (c) choices.push({ number: c[1]!, label: c[2]!.trim() });
    else choices.at(-1)!.label += ` ${line.trim()}`;
  }
  return { asked: lines.slice(0, first).join('\n'), choices: choices.filter((c, i) => choices.findIndex((x) => x.number === c.number) === i) };
}

/**
 * The buttons the window's card draws beside a question: its fixed choices or
 * a terminal prompt's; "go on" where the work was already done; setting aside
 * what a check holds for the person; and one per action a lead offers on
 * criteria, for every criterion offered (the card's own "all" button, in the
 * card's words). An objection to a criterion and a restack are not drawn: the
 * box takes an answer about them.
 */
export function buttonsOf(taskId: string, s: NonNullable<Status>): Button[] {
  const q = s.question!;
  const answer = (label: string, text: string, recommended = false): Button => ({
    label, op: 'pipeline.answer', input: { taskId, answer: text, extraRounds: 0, question: { kind: q.kind, text: q.text } }, answers: true, ...(recommended ? { recommended: true } : {}),
  });
  if (q.choices?.length) return q.choices.map((c) => answer(c.label, c.id, c.recommended === true));
  if (q.kind === TERMINAL) return terminalPrompt(q.evidence ?? '').choices.map((c) => answer(c.label, c.number));
  const risksOnly = !!q.risks?.length && !q.pinned?.length && q.doneWork !== true;
  const buttons: Button[] = s.acceptsDoneWork ? [{ label: risksOnly ? 'Continue with the risks standing' : 'The work is done — continue to Test', op: 'pipeline.acceptImplementation', input: { taskId }, answers: true }] : [];
  if (!s.questionId) return buttons;
  const done = new Set((q.offersAnswered ?? []).map((r) => r.id));
  const row = (ids: string[] | undefined, shown: boolean | undefined, label: (ids: string) => string, op: string, more: Record<string, unknown> = {}): Button[] => {
    const open = shown === true ? (ids ?? []).filter((id) => !done.has(id)) : [];
    return open.length ? [{ label: label(open.join(', ')), op, input: { taskId, questionId: s.questionId, ids: open, ...more } }] : [];
  };
  const held = s.heldAtGate?.length ? row(s.heldAtGate.map((x) => x.id), true, () => 'Set aside', 'pipeline.setAsideAtGate') : row(s.heldAtReview?.map((x) => x.id), true, () => 'Let these go', 'pipeline.setAsideAtReview');
  return [
    ...buttons,
    ...held,
    ...row(q.offerWaiveE2e, s.setsAsideE2e, (ids) => `Accept ${ids} without E2E`, 'pipeline.setAsideOfferedE2e'),
    ...row(q.offerSkip, s.skipsCriteria, (ids) => `Skip ${ids} and continue testing`, 'pipeline.skipCriteria', { extraRounds: 0 }),
    ...row(q.offerDrop, true, (ids) => `Drop ${ids} from this task`, 'pipeline.dropCriteria', { reason: '', extraRounds: 0 }),
  ];
}

/** What the person reads of the card: its words, and a terminal prompt's, which are the question there. A path into Mihenk's own folders is not theirs to see. */
export function cardWords(q: NonNullable<NonNullable<Status>['question']>): string {
  const words = [q.summary, q.text, ...(q.kind === TERMINAL && q.evidence ? [terminalPrompt(q.evidence).asked.trim()] : [])].filter(Boolean).join('\n\n');
  return words.replace(/(?:\/[^\s/'"`)]+)*\/[^\s/'"`)]*mihenk[^\s'"`)]*/gi, '(a folder)');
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
  const again = (why: string): Answered => ({ ...no(why, { moved: true }), moved: true });
  if (q.replies.length >= CARD_ANSWER_LIMIT) return no(`the person's limit (${CARD_ANSWER_LIMIT} answers an issue) was reached`);
  if (q.questionKind === VARIABLES || q.questionKind === PAUSE) return { ...no(q.questionKind === PAUSE ? 'a lead paused the task: there is no question to answer' : "a variable's value is not in the issue: the person has none to give"), personOnly: true };
  const invoke = async <T>(op: string, input: unknown): Promise<{ ok: true; data: T } | { ok: false; why: string }> =>
    o.window.invoke<T>(op, input).then((data) => ({ ok: true as const, data }), (e: Error) => ({ ok: false as const, why: e.message.slice(0, 300) }));

  const taskId = await taskIdOf(o.window, q.story).catch(() => null);
  if (!taskId) return no(`the window lists no task ${q.story}`);
  const read = await invoke<Status>('pipeline.status', { taskId });
  if (!read.ok) return no(`the window could not read the task: ${read.why}`);
  const view = read.data;
  const standing = view?.question;
  await o.followLog('card', { task: q.issue.key, questionId: view?.questionId ?? null, question: standing ?? null });
  if (!standing) return WORKING.has(view?.status ?? '') ? again('Lonca went on before the person was asked') : no('the window shows no open question for the task');
  if (standing.kind !== q.questionKind) return again('another question stood in its place before the person was asked');
  if (view.status === 'paused') return { ...no('the task is paused: Lonca takes no answer while it is'), personOnly: true };
  const buttons = buttonsOf(taskId, view);
  const card: Card = { question: cardWords(standing), buttons: buttons.map((b) => b.label), box: !standing.choices?.length };
  const given = await o.person.answer({ about: q.issue.key, issue: q.issue, said: q.replies.filter((r) => !r.standIn).map((r) => r.answer), card }).catch((e: Error) => {
    log.personFailed = e.message;
    return null;
  });
  if (o.signal.aborted) return no('the run was interrupted');

  type Sent = { what: string; button: Button | null; sent: { ok: true } | { ok: false; why: string } };
  const write = async (text: string): Promise<Sent> => ({ what: text, button: null, sent: await invoke('pipeline.answer', { taskId, answer: text, extraRounds: 0, question: { kind: standing.kind, text: standing.text } }) });
  const press = async (b: Button): Promise<Sent> => ({ what: `pressed "${b.label}"`, button: b, sent: await invoke(b.op, b.input) });
  const send = (a: CardAnswer) => ('button' in a ? press(buttons[a.button]!) : write(a.text));
  // the standing reply in the card's own terms, as docs/protocol.md has it: the answer it marks as recommended, else its first, else the words
  const standIn = async (refused: Button | null): Promise<Sent | null> => {
    const listed = buttons.filter((b) => b.answers && b !== refused);
    const pick = listed.find((b) => b.recommended) ?? listed[0];
    return pick ? press(pick) : card.box ? write(STANDING_REPLY) : null;
  };
  /** Whether what was refused was refused because the question is no longer the one they read. A window that cannot say is looked at again: the adapter's own channel tells whether the app is there. */
  const wentOn = async (): Promise<boolean> => {
    const now = await invoke<Status>('pipeline.status', { taskId });
    if (!now.ok) return true;
    const open = now.data?.question;
    return !open || WORKING.has(now.data!.status ?? '') || (now.data!.questionId ?? null) !== (view.questionId ?? null) || open.text !== standing.text;
  };

  let out = given ? await send(given) : await standIn(null);
  let stoodIn = given === null;
  if (out && !out.sent.ok && given) {
    await o.followLog('card-refused', { task: q.issue.key, answer: out.what, why: out.sent.why });
    o.person.notSent();
    log.refused = { answer: out.what, why: out.sent.why };
    if (await wentOn()) return again('the question went away while the person wrote');
    out = (await standIn(out.button)) ?? out;
    stoodIn = true;
  }
  await o.followLog('card-answer', { task: q.issue.key, answer: out?.what ?? null, standIn: stoodIn, sent: out?.sent ?? null });
  if (!out || !out.sent.ok) {
    if (stoodIn && !given && (await wentOn())) return again('the question went away while the person wrote');
    return no(`Lonca refused the answer: ${out && !out.sent.ok ? out.sent.why : 'the card takes none'}`, { text: out?.what ?? null });
  }
  q.replies.push({ question: card.question, answer: out.what, ...(stoodIn ? { standIn: true as const } : {}) });
  return { replied: true, why: '', log: { ...log, text: out.what, ...(stoodIn ? { standIn: true } : {}), answered: true } };
}
