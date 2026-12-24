import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { answerAtCard, buttonsOf, cardWords } from '../src/adapters/lonca/window.js';
import type { AttemptReply } from '../src/adapters/types.js';
import { cardHash, CardPerson, cardPrompt, readCardAnswer, readCardPrompts, type Card } from '../src/person/card.js';
import { personHash } from '../src/person/person.js';
import { CARD_ANSWER_LIMIT, CARD_RULES, PERSON_MODEL } from '../src/person/rules.js';
import { personAtCards, STANDING_REPLY } from '../src/runner/protocol.js';
import { tempDir } from './helpers/env.js';
import { fakeCardPerson, fakeWindow, type CardStep, type StandingQuestion } from './helpers/card-person.js';

/*
 * The person at Lonca's question cards (docs/protocol.md), against a fake
 * person and a stand-in window: what they are told, what they may write, and
 * that their answer goes where the window's own buttons and box would send it.
 */

const ISSUE = { key: 'x', title: 'Every ticket belongs to a department', markdown: 'A ticket has a department. The list shows it.\n' };
const REQUEST = `# ${ISSUE.title}\n\n${ISSUE.markdown.trim()}`;
const ASKED = 'Should requesters see the department? I recommend that they do not.';
const card = (over: Partial<Card> = {}): Card => ({ question: ASKED, buttons: [], box: true, ...over });

let t: Awaited<ReturnType<typeof tempDir>>;
const saved = { ...process.env };
beforeAll(async () => {
  t = await tempDir('card-person');
  process.env.MIHENK_CLAUDE_CONFIG_DIR = path.join(t.dir, 'claude-config');
  await mkdir(process.env.MIHENK_CLAUDE_CONFIG_DIR, { recursive: true });
  await writeFile(path.join(process.env.MIHENK_CLAUDE_CONFIG_DIR, '.claude.json'), '{}\n');
});
afterAll(async () => {
  process.env = saved;
  await t.cleanup();
});

async function person(steps: CardStep[], signal = new AbortController().signal) {
  const fake = await fakeCardPerson(t.dir, steps);
  return { fake, p: await CardPerson.create({ bin: fake.bin, env: fake.env, hidden: [path.join(t.dir, 'attempt')], signal }) };
}
const ask = (p: CardPerson, c: Card = card(), said: string[] = []) => p.answer({ about: 'x', issue: ISSUE, said, card: c });

describe('what is frozen about the person at the cards', () => {
  it('stays as published: a change of any rule, model or prompt is a new CARD_RULES and a new protocol', async () => {
    expect({ rules: CARD_RULES, limit: CARD_ANSWER_LIMIT, model: PERSON_MODEL }).toEqual({ rules: 1, limit: 5, model: { model: 'claude-sonnet-5-5', effort: 'medium' } });
    expect(await cardHash()).toBe('fdfcc7cea2fc91822e2a8fd3460cffec5cceddd266db33d4cdf0a624adbb2a95');
    // the person of a vibe coding session is who they were
    expect(await personHash()).toBe('2402d3d12af64083c41fadc774448894a222d1430572703dbc337d924fd3cdf5');
  });

  it('plays only where vibe coding can: on a fixture whose app a browser opens', () => {
    expect(personAtCards({ browser: 'playwright' })).toBe(true);
    expect(personAtCards({})).toBe(false);
  });

  it('is told nothing of a benchmark, a simulation, tests or the tool, and is not told what to want (abuse case)', async () => {
    const prompts = Object.values(await readCardPrompts()).join('\n');
    expect(prompts).not.toMatch(/mihenk|benchmark|simulat|role[- ]?play|pretend|model|claude|lonca|agent|grad(e|ing)|hidden|solution|score|\btests?\b|e2e|criteri/i);
  });
});

describe('what the person reads and may write', () => {
  it('reads the request, their earlier answers and the card, and text that looks like a placeholder is only text', async () => {
    const { card: template } = await readCardPrompts();
    const first = cardPrompt(template, { request: REQUEST, said: [], card: card({ question: 'Which? {{request}}' }) });
    expect(first).toContain(REQUEST);
    expect(first).toContain('Which? {{request}}');
    expect(first).not.toMatch(/\{\{(said|question|buttons)\}\}|The buttons|answered them before/);
    const second = cardPrompt(template, { request: REQUEST, said: ['Leave it out.'], card: card({ buttons: ['Per line', 'Per cart'], box: false }) });
    expect(second).toContain('What you have answered them before, in order:\n\n1. Leave it out.');
    expect(second).toContain('1. Per line\n2. Per cart\n\nThere is no box to write in');
  });

  it('takes a number as a press, and only of a button that is there', () => {
    const buttons = ['Per line', 'Per cart'];
    expect(readCardAnswer(' 2. ', REQUEST, card({ buttons }))).toEqual({ button: 1 });
    for (const wrote of ['0', '3', '2 please']) expect(readCardAnswer(wrote, REQUEST, card({ buttons, box: false })), wrote).toEqual({ problem: expect.stringMatching(/only the number/) });
    // no button: a number is an answer like any other
    expect(readCardAnswer('30', REQUEST, card())).toEqual({ text: '30' });
  });

  it('holds an answer to the words of the person, where the words of the card are theirs too (abuse case)', () => {
    expect(readCardAnswer('Leave it as it is.', REQUEST, card())).toEqual({ text: 'Leave it as it is.' });
    for (const wrote of ['', 'Add a component for it.', 'Change `portal.ts`.', '- yes\n- no', 'One. Two. Three. Four.']) expect(readCardAnswer(wrote, REQUEST, card()), wrote).toHaveProperty('problem');
    expect(readCardAnswer('Go on without that component.', REQUEST, card({ question: 'Which component?' }))).toEqual({ text: 'Go on without that component.' });
  });
});

describe('a call of the person at a card', () => {
  it('is one call in an empty folder with no tool, told of no path, and its answer and its cost are kept apart', async () => {
    const { fake, p } = await person(['Leave it as it is.']);
    expect(await ask(p, card(), ['For you to decide.'])).toEqual({ text: 'Leave it as it is.' });
    const [call, ...more] = await fake.calls();
    expect(more).toEqual([]);
    expect(call!.room).toEqual([]);
    expect(call!.args[call!.args.indexOf('--tools') + 1]).toBe('');
    expect(call!.args).not.toContain('--allowedTools');
    expect(call!.args).not.toContain('--mcp-config');
    expect(call!.args).toEqual(expect.arrayContaining(['--strict-mcp-config', '--no-session-persistence', '--model', PERSON_MODEL.model, '--effort', PERSON_MODEL.effort]));
    expect(call!.prompt).toContain(ASKED);
    expect(call!.prompt).toContain('1. For you to decide.');
    expect(call!.prompt + call!.systemPrompt).not.toContain(t.dir);
    expect(Object.keys(call!.env).filter((k) => k.startsWith('MIHENK_') || /GITHUB|GH_TOKEN/.test(k))).toEqual([]);
    const report = p.report();
    expect(report).toMatchObject({ at: 'cards', rules: CARD_RULES, messages: 1, looks: 0, ends: [], usage: [{ input: 1000, output: 10 }] });
    expect(report.log).toMatchObject([{ kind: 'card', about: 'x', looked: false, verdict: 'message', text: 'Leave it as it is.', tries: 1 }]);
    const dest = path.join(t.dir, `kept-${Math.random()}`);
    expect(await p.finish(dest)).toEqual([]);
    expect(await readdir(dest)).toEqual(['card-1.stream.jsonl']);
  });

  it('leaves the profile alone while Lonca may write to it, and nothing behind at the end, also where the calls cannot be kept (abuse case)', async () => {
    const { fake, p } = await person([{ fails: 'overloaded' }]);
    expect(await ask(p)).toBeNull();
    const rooms = (await fake.calls()).map((c) => c.cwd);
    expect(rooms).toHaveLength(2);
    // what Claude Code notes of a folder it ran in, beside an entry of Lonca's own
    const json = path.join(process.env.MIHENK_CLAUDE_CONFIG_DIR!, '.claude.json');
    await writeFile(json, JSON.stringify({ projects: Object.fromEntries([...rooms, '/lonca/worktree'].map((r) => [r, { hasTrustDialogAccepted: true }])) }));
    const blocked = path.join(t.dir, 'a-file');
    await writeFile(blocked, '');
    expect(await p.finish(path.join(blocked, 'person'))).toEqual([expect.stringMatching(/^transcripts: /)]);
    expect(Object.keys((JSON.parse(await readFile(json, 'utf8')) as { projects: object }).projects)).toEqual(['/lonca/worktree']);
    await expect(readdir(rooms[0]!)).rejects.toThrow(/ENOENT/);
  });

  it('a refused answer is asked for once more, with why; a second one is nobody\'s answer (abuse case)', async () => {
    const { fake, p } = await person(['Fix `portal.ts`.', 'Leave it out.']);
    expect(await ask(p)).toEqual({ text: 'Leave it out.' });
    expect((await fake.calls())[1]!.prompt).toMatch(/could not be sent \(write plain words[^)]*\):\n\nFix `portal\.ts`\./);
    expect(p.report().log[0]).toMatchObject({ tries: 2, refused: [{ text: 'Fix `portal.ts`.' }], verdict: 'message' });
    const stubborn = await person(['Fix `portal.ts`.']);
    expect(await ask(stubborn.p)).toBeNull();
    expect(stubborn.p.report()).toMatchObject({ messages: 0, log: [{ verdict: 'refused', sent: false, tries: 2 }] });
  });

  it('a call that fails is made once more; one that was given a tool is no answer (abuse case)', async () => {
    const { p } = await person([{ fails: 'overloaded' }, 'Leave it out.']);
    expect(await ask(p)).toEqual({ text: 'Leave it out.' });
    const armed = await person([{ tools: ['Bash'] }]);
    expect(await ask(armed.p)).toBeNull();
    expect(armed.p.report().log[0]).toMatchObject({ verdict: 'refused', failed: 'the call was given tools: Bash' });
  });
});

describe("the person's answer in Lonca's window", () => {
  type Window = ReturnType<typeof fakeWindow>;
  /** `meanwhile`: what happens in Lonca while the person writes. */
  const go = async (question: StandingQuestion | null, steps: CardStep[], over: Partial<Parameters<typeof answerAtCard>[1]> = {}, o: Parameters<typeof fakeWindow>[2] = {}, signal = new AbortController().signal, meanwhile?: (w: Window) => void) => {
    const w = fakeWindow('MH-1', question, o);
    const { p, fake } = await person(steps, signal);
    if (meanwhile) {
      const answer = p.answer.bind(p);
      p.answer = async (q) => {
        const a = await answer(q);
        meanwhile(w);
        return a;
      };
    }
    const replies: AttemptReply[] = [];
    const r = await answerAtCard({ window: w, person: p, signal, followLog: async () => undefined }, { story: 'MH-1', issue: ISSUE, replies, question: ASKED, questionKind: question?.kind ?? 'needs-human', ...over });
    return { r, w, replies: over.replies ?? replies, p, fake };
  };
  const plain: StandingQuestion = { kind: 'needs-human', text: ASKED };

  it('writes into the box of the question they read, as the window does', async () => {
    const { r, w, replies } = await go(plain, ['Leave it as it is.']);
    expect(r).toMatchObject({ replied: true, log: { by: 'person', text: 'Leave it as it is.', answered: true } });
    expect(w.writes()).toEqual([{ op: 'pipeline.answer', input: { taskId: 'id-1', answer: 'Leave it as it is.', extraRounds: 0, question: { kind: 'needs-human', text: ASKED } } }]);
    expect(replies).toEqual([{ question: ASKED, answer: 'Leave it as it is.' }]);
  });

  it('presses a fixed choice by its id, and the button of an offer for every criterion still open', async () => {
    const choices = [{ id: 'line', label: 'Per line' }, { id: 'cart', label: 'Per cart' }];
    expect((await go({ ...plain, choices }, ['2'])).w.writes()).toMatchObject([{ op: 'pipeline.answer', input: { answer: 'cart' } }]);
    const offer = { ...plain, offerWaiveE2e: ['AC-1', 'AC-2', 'AC-3'], offersAnswered: [{ id: 'AC-2', action: 'waive' }], offerSkip: ['AC-1'], offerDrop: ['AC-9'] };
    const { w, r, fake } = await go(offer, ['1']);
    expect(w.writes()).toEqual([{ op: 'pipeline.setAsideOfferedE2e', input: { taskId: 'id-1', questionId: 'q-1', ids: ['AC-1', 'AC-3'] } }]);
    expect(r.log.text).toBe('pressed "Accept AC-1, AC-3 without E2E"');
    // skipping is not on this card: the window does not offer it at this step
    expect((await fake.calls())[0]!.prompt).toContain('1. Accept AC-1, AC-3 without E2E\n2. Drop AC-9 from this task\n\nThere is also a box');
    expect(buttonsOf('id-1', { questionId: null, setsAsideE2e: true, question: offer })).toEqual([]);
  });

  it('where the person gives none, the standing reply goes in its place, and so it does for a button Lonca refuses (abuse case)', async () => {
    const none = await go(plain, [{ fails: 'overloaded' }]);
    expect(none.r).toMatchObject({ replied: true, log: { standIn: true, text: STANDING_REPLY } });
    expect(none.p.report().messages).toBe(0);
    const refused = await go({ ...plain, offerDrop: ['AC-9'] }, ['1'], {}, { refuses: (op) => op === 'pipeline.dropCriteria' });
    expect(refused.w.writes().map((c) => c.op)).toEqual(['pipeline.dropCriteria', 'pipeline.answer']);
    expect(refused.r.log).toMatchObject({ standIn: true, refused: { answer: 'pressed "Drop AC-9 from this task"' } });
    expect(refused.p.report().messages).toBe(0);
    // fixed choices and no box: the one marked as recommended, else the first, as the protocol has it
    const choices = [{ id: 'line', label: 'Per line' }, { id: 'cart', label: 'Per cart', recommended: true }];
    expect((await go({ ...plain, choices }, ['neither'])).w.writes()).toMatchObject([{ input: { answer: 'cart' } }]);
  });

  it('takes work that is already done on to testing by its own button, as the standing reply does where the person gives none', async () => {
    const view = { acceptsDoneWork: true };
    const { w, fake } = await go({ ...plain, doneWork: true }, ['1'], {}, { view });
    expect((await fake.calls())[0]!.prompt).toContain('1. The work is done — continue to Test\n\nThere is also a box');
    expect(w.writes()).toEqual([{ op: 'pipeline.acceptImplementation', input: { taskId: 'id-1' } }]);
    expect((await go({ ...plain, doneWork: true }, [{ fails: 'overloaded' }], {}, { view })).w.writes().map((c) => c.op)).toEqual(['pipeline.acceptImplementation']);
    expect(buttonsOf('id-1', { acceptsDoneWork: true, question: { ...plain, risks: ['r'] } }).map((b) => b.label)).toEqual(['Continue with the risks standing']);
  });

  it('sets aside what a check holds for the person, all of it, and an offer is never what the standing reply picks (abuse case)', async () => {
    const gate = await go(plain, ['1'], {}, { view: { heldAtGate: [{ id: 'F-1' }, { id: 'F-2' }] } });
    expect(gate.w.writes()).toEqual([{ op: 'pipeline.setAsideAtGate', input: { taskId: 'id-1', questionId: 'q-1', ids: ['F-1', 'F-2'] } }]);
    const review = await go(plain, [{ fails: 'overloaded' }], {}, { view: { heldAtReview: [{ id: 'R-1' }] } });
    expect((await review.fake.calls())[0]!.prompt).toContain('1. Let these go');
    expect(review.w.writes()).toMatchObject([{ op: 'pipeline.answer', input: { answer: STANDING_REPLY } }]);
  });

  it("shows a terminal's prompt, which is the question there, and answers it by its number; a folder of Mihenk's is not shown (abuse case)", async () => {
    const terminal: StandingQuestion = { kind: 'stage-agent-input', text: 'The implementer is asking for input in its terminal.', evidence: 'Run this?\nrm /private/T/mihenk-run-aa/x/repo/a.txt\n1. Yes\n2. No, and tell it\n   what to do about /private/T/mihenk-run-aa/x' };
    const { w, fake } = await go(terminal, ['2']);
    const { prompt } = (await fake.calls())[0]!;
    expect(prompt).toContain('Run this?\nrm (a folder)\n');
    expect(prompt).toContain('1. Yes\n2. No, and tell it what to do about (a folder)');
    expect(prompt).not.toMatch(/mihenk/i);
    expect(w.writes()).toMatchObject([{ op: 'pipeline.answer', input: { answer: '2' } }]);
    expect((await go(terminal, [{ fails: 'overloaded' }])).w.writes()).toMatchObject([{ input: { answer: '1' } }]);
    expect(cardWords({ kind: 'needs-human', text: 'Which?', summary: 'In short.', evidence: 'what a test printed' })).toBe('In short.\n\nWhich?');
  });

  it('a question that went away or was replaced while the person wrote is no stop: nothing more is sent, and the task is looked at again (abuse case)', async () => {
    const changes: [string, (w: Window) => void][] = [
      ['cleared', (w) => Object.assign(w.now, { status: 'active', question: null, questionId: null })],
      ['replaced', (w) => Object.assign(w.now, { questionId: 'q-2', question: { ...plain, text: 'Another one?' } })],
      ['taken up by a lead', (w) => Object.assign(w.now, { status: 'consulting' })],
      ['the window gone', (w) => Object.assign(w.now, { gone: true })],
    ];
    for (const [what, change] of changes) {
      for (const steps of [['Leave it out.'], [{ fails: 'overloaded' }]] as CardStep[][]) {
        const { r, w, replies, p } = await go(plain, steps, {}, {}, undefined, change);
        expect(r, what).toMatchObject({ replied: false, moved: true });
        expect(w.writes().length, what).toBeLessThanOrEqual(1);
        expect([replies, p.report().messages], what).toEqual([[], 0]);
      }
    }
    // the next terminal prompt has the same words, and is another question all the same
    const terminal: StandingQuestion = { kind: 'stage-agent-input', text: 'The implementer is asking for input in its terminal.', evidence: 'Run a?\n1. Yes' };
    const next = await go(terminal, ['1'], {}, {}, undefined, (w) => Object.assign(w.now, { questionId: 'q-2', question: { ...terminal, evidence: 'Delete b?\n1. Yes' } }));
    expect([next.r.moved, next.w.writes()]).toEqual([true, []]);
    // gone before they were asked: nobody is
    const early = await go(null, ['x'], {}, { view: { status: 'active' } });
    expect([early.r.moved, await early.fake.calls()]).toEqual([true, []]);
    const other = await go({ ...plain, kind: 'loop' }, ['x'], { questionKind: 'needs-human' });
    expect([other.r.moved, await other.fake.calls()]).toEqual([true, []]);
  });

  it('cards that keep going away are asked five times an issue, no more (abuse case)', async () => {
    const w = fakeWindow('MH-1', plain);
    const { p, fake } = await person(['Leave it out.']);
    const answer = p.answer.bind(p);
    let n = 1;
    p.answer = async (q) => {
      const a = await answer(q);
      w.now.questionId = `q-${++n}`;
      return a;
    };
    const seen: boolean[] = [];
    for (let i = 0; i < CARD_ANSWER_LIMIT + 2; i++) {
      const r = await answerAtCard({ window: w, person: p, signal: new AbortController().signal, followLog: async () => undefined }, { story: 'MH-1', issue: ISSUE, replies: [], question: ASKED, questionKind: 'needs-human' });
      seen.push(!!r.moved);
    }
    expect(seen).toEqual([...Array.from({ length: CARD_ANSWER_LIMIT }, () => true), false, false]);
    expect(await fake.calls()).toHaveLength(CARD_ANSWER_LIMIT);
  });

  it('an answer Lonca took without saying so is one all the same; where the question still stands it was not taken (abuse case)', async () => {
    const silent = async (taken: boolean) => {
      const w = fakeWindow('MH-1', plain);
      const invoke = w.invoke.bind(w);
      let first = true;
      w.invoke = async <T,>(op: string, input?: unknown): Promise<T> => {
        if (op !== 'pipeline.answer' || !first) return invoke<T>(op, input);
        first = false;
        if (taken) Object.assign(w.now, { status: 'active', question: null, questionId: null });
        throw new Error("Lonca's window did not answer within 60 s");
      };
      const { p } = await person(['Leave it out.']);
      const replies: AttemptReply[] = [];
      const r = await answerAtCard({ window: w, person: p, signal: new AbortController().signal, followLog: async () => undefined }, { story: 'MH-1', issue: ISSUE, replies, question: ASKED, questionKind: 'needs-human' });
      return { r, replies, messages: p.report().messages };
    };
    expect(await silent(true)).toMatchObject({ r: { replied: true, log: { unanswered: expect.stringMatching(/did not answer/) } }, replies: [{ answer: 'Leave it out.' }], messages: 1 });
    expect(await silent(false)).toMatchObject({ r: { replied: true, log: { standIn: true } }, replies: [{ answer: STANDING_REPLY, standIn: true }], messages: 0 });
  });

  it('asks nobody about a paused task, which takes no answer, and does not tell the person a stand-in was theirs (abuse case)', async () => {
    const paused = await go(plain, ['x'], {}, { view: { status: 'paused' } });
    expect(paused.r).toMatchObject({ replied: false, personOnly: true });
    expect(await paused.fake.calls()).toEqual([]);
    const { fake } = await go(plain, ['Leave it out.'], { replies: [{ question: 'q', answer: STANDING_REPLY, standIn: true }, { question: 'q', answer: 'Per line.' }] });
    expect((await fake.calls())[0]!.prompt).toContain('in order:\n\n1. Per line.');
    expect((await fake.calls())[0]!.prompt).not.toContain(STANDING_REPLY);
  });

  it('leaves the question open past the limit, for a variable, a pause, a question that is gone, a run that stopped and an answer Lonca refuses (abuse case)', async () => {
    const said = Array.from({ length: CARD_ANSWER_LIMIT }, () => ({ question: 'q', answer: 'a' }));
    expect((await go(plain, ['x'], { replies: said })).r.why).toMatch(/limit \(5 cards/);
    for (const questionKind of ['variables', 'pause']) expect((await go(plain, ['x'], { questionKind })).r).toMatchObject({ replied: false, personOnly: true });
    expect((await go(null, ['x'])).r.why).toMatch(/no open question/);
    expect((await go(plain, ['x'], { story: 'MH-2' })).r.why).toMatch(/lists no task MH-2/);
    const ac = new AbortController();
    ac.abort();
    const stopped = await go(plain, ['x'], {}, {}, ac.signal);
    expect([stopped.r.replied, stopped.w.writes()]).toEqual([false, []]);
    const deaf = await go(plain, ['Leave it out.'], {}, { refuses: () => true });
    expect([deaf.r.replied, deaf.replies]).toEqual([false, []]);
    expect(deaf.r.why).toMatch(/Lonca refused the answer/);
  });
});
