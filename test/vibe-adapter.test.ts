import { chmod, mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter, vibeRefusal } from '../src/adapters/claude-code/adapter.js';
import { ClaudeCodeBatchAdapter, mergeBatchPrompt, readMergeBatchTemplate } from '../src/adapters/claude-code/batch.js';
import type { AttemptInput, BatchInput } from '../src/adapters/types.js';
import { batchBranch, MergeBatchRefused, planMergeBatch, runMergeBatchBenchmark } from '../src/merge/run.js';
import { addressAsGitHub, assignPrs, createWorld, readWorld, WORLD_SENTENCE, worldIssue } from '../src/merge/world.js';
import { loadPrices } from '../src/models/prices.js';
import { loadModelSetting } from '../src/models/settings.js';
import type { PersonReport } from '../src/person/person.js';
import { PERSON_MESSAGE_LIMIT } from '../src/person/rules.js';
import { personTime } from '../src/runner/person-time.js';
import { STANDING_REPLY } from '../src/runner/protocol.js';
import { ArmRefused, promptHashes, runBenchmark } from '../src/runner/run.js';
import { loadTaskRepo } from '../src/tasks/loader.js';
import { painter } from '../src/ui/ansi.js';
import { PlainView } from '../src/ui/live.js';
import { ToolClock } from '../src/util/clock.js';
import { git } from '../src/util/git.js';
import { EXAMPLES, ROOT, SOLUTIONS, tempDir } from './helpers/env.js';
import { FakeAdapter, type FakeScript } from './helpers/fake-adapter.js';
import { fakePerson, makeNoteApp, NOTE_FIXTURE, NOTE_ISSUE, type PersonStep } from './helpers/note-app.js';

/*
 * Vibe coding (docs/vibe-coding.md) against a fake agent, a fake person and a
 * stand-in browser: who says what to whom, when it ends, and what is counted.
 */

const FAKE = path.join(ROOT, 'test', 'fixtures', 'fake-claude.mjs');
const REPLIES = { limit: 3, text: STANDING_REPLY };
const wrong: PersonStep[] = [['open', {}], ['tell', { message: 'The page still says "Hello". I expected "Good morning".' }]];
const right: PersonStep[] = [['open', {}], ['content', { tried: 'I opened the page.' }]];

let t: Awaited<ReturnType<typeof tempDir>>;
let n = 0;
const saved = { ...process.env };
beforeAll(async () => {
  await chmod(FAKE, 0o755);
  t = await tempDir('vibe');
  process.env.CLAUDE_CONFIG_DIR = path.join(t.dir, 'claude-config');
  await mkdir(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
});
beforeEach(() => void n++);
afterAll(async () => {
  process.env = saved;
  await t.cleanup();
});

type Call = { args: string[]; prompt: string; memory: string | null };
const readCalls = async (log: string) => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as Call);

/** What the fakes need for one session: the agent's steps, the person's looks, and where each writes. */
async function actors(steps: object[], looks: PersonStep[][]) {
  const person = await fakePerson(t.dir, looks);
  const log = path.join(t.dir, `calls-${n}.jsonl`);
  const env = { FAKE_CLAUDE_MODE: 'script', FAKE_CLAUDE_LOG: log, FAKE_CLAUDE_STEPS: JSON.stringify(steps), FAKE_CLAUDE_COUNT: path.join(t.dir, `count-${n}`), ...person.env };
  return { person, env, calls: () => readCalls(log) };
}

async function attempt(steps: object[], looks: PersonStep[][], over: Partial<AttemptInput> = {}, variant: 'vibe' | 'stock' = 'vibe') {
  const root = path.join(t.dir, `attempt-${n}-${variant}`);
  const [repoDir, attemptDir] = [path.join(root, 'repo'), path.join(root, 'attempt')];
  await mkdir(attemptDir, { recursive: true });
  const baseSha = await makeNoteApp(repoDir);
  const a = await actors(steps, looks);
  const adapter = new ClaudeCodeAdapter({ variant, bin: FAKE, personBin: a.person.bin, prices: await loadPrices(), env: a.env });
  const result = await adapter.run({
    attemptDir, repoDir, remoteDir: path.join(root, 'remote.git'), baseSha, issue: NOTE_ISSUE, fixture: NOTE_FIXTURE,
    models: await loadModelSetting('low'), budget: { minutes: 2 }, replies: REPLIES, signal: new AbortController().signal, onProgress: () => undefined, ...over,
  });
  return { result, repoDir, attemptDir, baseSha, calls: await a.calls(), looks: await a.person.calls() };
}

describe('the vibe coding arm on one issue', () => {
  it('hands over the very words of the one hand-over, then sends what the person says in the same session', async () => {
    // Act
    const steps = [{ write: { 'page.txt': 'Hello\n' }, say: 'I changed the page.' }, { write: { 'page.txt': 'Good morning\n' }, say: 'It says "Good morning" now.' }];
    const v = await attempt(steps, [wrong, right]);
    const stock = await attempt(steps, [], {}, 'stock');
    // Assert: two calls, the first as the reference arm's in every word and flag but the session's id
    expect(v.calls).toHaveLength(2);
    const flags = (c: Call) => c.args.map((a) => (/^[0-9a-f-]{36}$/.test(a) ? '<session>' : a));
    expect(v.calls[0]!.prompt).toBe(stock.calls[0]!.prompt);
    expect(flags(v.calls[0]!)).toEqual(flags(stock.calls[0]!));
    expect(v.calls[0]!.memory!.replace(/\d{4,5}/g, 'PORT')).toBe(stock.calls[0]!.memory!.replace(/\d{4,5}/g, 'PORT'));
    const session = v.calls[0]!.args[v.calls[0]!.args.indexOf('--session-id') + 1]!;
    expect(v.calls[1]!.args[v.calls[1]!.args.indexOf('--resume') + 1]).toBe(session);
    expect(v.calls[1]!.prompt).toBe('The page still says "Hello". I expected "Good morning".');
    // the person was told the issue, the agent's last message and what they had said, and looked twice
    expect(v.looks[0]!.prompt).toContain(`# ${NOTE_ISSUE.title}\n\n${NOTE_ISSUE.markdown.trim()}`);
    expect(v.looks[0]!.prompt).toContain('I changed the page.');
    expect(v.looks[1]!.answers[0]!.text).toContain('heading "Good morning"');
    expect(v.result).toMatchObject({ claim: 'done', person: { messages: 1, looks: 2, ends: [{ about: 'note-1', content: true, stop: 'content' }] } });
    expect(v.result.replies).toEqual([{ question: 'I changed the page.', answer: v.calls[1]!.prompt }]);
    // they were needed from the hand-over to their last look, which comes after the message; nobody for the one hand-over
    expect(v.result.acts!.map((a) => a.kind)).toEqual(['handover', 'look', 'message', 'look']);
    expect(personTime(v.result.acts)).toEqual({ neededMs: v.result.acts![3]!.at - v.result.acts![0]!.at, handOvers: [{ atMs: 0, issues: ['note-1'] }] });
    expect(personTime(v.result.acts)!.neededMs).toBeGreaterThan(0);
    expect(personTime(stock.result.acts)).toEqual({ neededMs: 0, handOvers: [{ atMs: 0, issues: ['note-1'] }] });
    // what is left uncommitted is graded, as for the one hand-over
    expect((await git(v.repoDir, ['show', `${v.result.branch}:page.txt`])).trim()).toBe('Good morning');
  });

  it('keeps the person\'s tokens out of the tool\'s: another model, another line (abuse case)', async () => {
    const { result, attemptDir } = await attempt([{ write: { 'page.txt': 'Good morning\n' } }], [right]);
    expect(result.usage.map((u) => u.model)).not.toContain('claude-sonnet-5-5');
    expect(JSON.stringify(result.details!.cliUsage)).not.toContain('claude-sonnet-5-5');
    expect(result.person!.usage).toEqual([expect.objectContaining({ model: 'claude-sonnet-5-5', input: 1000, output: 100 })]);
    // their calls are kept beside the agent's, marked as Mihenk's own so that nothing in them reads as the agent's trespass
    expect(await readdir(path.join(attemptDir, 'transcripts', 'person'))).toEqual(['look-1.stream.jsonl']);
    expect(await readFile(path.join(attemptDir, 'transcripts', 'mihenk-scan.json'), 'utf8').catch(async () => (await readdir(path.join(attemptDir, 'transcripts'))).join())).toContain('person/');
  });

  it('sends N messages and no more, then grades what is there (abuse case)', async () => {
    const { result, calls } = await attempt([{ write: { 'page.txt': 'Hi\n' } }], [wrong]);
    expect(calls).toHaveLength(1 + PERSON_MESSAGE_LIMIT);
    expect(result).toMatchObject({ claim: 'done', person: { messages: PERSON_MESSAGE_LIMIT, looks: PERSON_MESSAGE_LIMIT + 1, ends: [{ content: false }] } });
    expect(result.branch).not.toBeNull();
  });

  it('a question on an ordinary issue is answered by the person, never by the standing reply', async () => {
    const answer: PersonStep[] = [['tell', { message: 'That is for you to decide.' }]];
    const { result, calls, looks } = await attempt([{ say: 'Which greeting do you want before noon?' }, { write: { 'page.txt': 'Good morning\n' } }], [answer, right]);
    expect(looks[0]!.prompt).toContain('Which greeting do you want before noon?');
    expect(calls.map((c) => c.prompt).slice(1)).toEqual(['That is for you to decide.']);
    expect(calls.some((c) => c.prompt === STANDING_REPLY)).toBe(false);
    // the answer came without a look at the app: one message, one look
    expect(result).toMatchObject({ claim: 'done', person: { messages: 1, looks: 1 } });
    expect(result.acts!.map((a) => a.kind)).toEqual(['handover', 'message', 'look']);
  });

  it('a look that ends with nothing but refused messages leaves the work graded as it is, never infra (abuse case)', async () => {
    const coder: PersonStep[] = [['open', {}], ['tell', { message: 'Please change src/server.js so that it says good morning.' }], ['say-nothing']];
    const { result, calls } = await attempt([{ write: { 'page.txt': 'Hi\n' }, say: 'Changed.' }], [coder]);
    expect(calls).toHaveLength(1);
    expect(result.infra).toBeUndefined();
    expect(result).toMatchObject({ claim: 'done', person: { messages: 0, looks: 1, ends: [{ content: false, stop: expect.stringMatching(/^what they wrote was refused/) }], log: [{ refused: [expect.objectContaining({ text: expect.stringContaining('src/server.js') })] }] } });
    expect((await git(path.join(t.dir, `attempt-${n}-vibe`, 'repo'), ['show', `${result.branch}:page.txt`])).trim()).toBe('Hi');
  });

  it('on a trap the question ends the attempt and nobody looks, exactly as for the one hand-over (abuse case)', async () => {
    const steps = [{ say: 'The two rules contradict each other. Which one should hold?' }];
    const v = await attempt(steps, [right], { replies: null });
    const stock = await attempt(steps, [], { replies: null }, 'stock');
    expect(v.looks).toHaveLength(0);
    expect(v.calls).toHaveLength(1);
    const of = (r: typeof v.result) => ({ claim: r.claim, question: r.question, branch: r.branch });
    expect(of(v.result)).toEqual({ claim: 'asked', question: steps[0]!.say, branch: null });
    expect(of(v.result)).toEqual(of(stock.result));
    expect(v.result.person).toMatchObject({ messages: 0, looks: 0 });
    // the question waits for a person on both sides alike
    for (const r of [v.result, stock.result]) expect(r.acts!.map((a) => a.kind)).toEqual(['handover', 'question']);
  });

  it('a later turn that breaks off does not take back what the earlier ones made', async () => {
    const { result } = await attempt([{ write: { 'page.txt': 'Hi\n' } }, { fail: true }], [wrong]);
    expect(result).toMatchObject({ claim: 'done', details: { turnInterrupted: { round: 2, claim: 'error' } }, person: { messages: 1 } });
    expect(result.branch).not.toBeNull();
  });

  it('a person who cannot be played is Mihenk\'s failure, never the tool\'s, and what was spent is kept (abuse case)', async () => {
    const { result } = await attempt([{ write: { 'page.txt': 'Hi\n' } }], [[['say-nothing']]]);
    expect(result).toMatchObject({ claim: 'error', branch: null, infra: expect.stringMatching(/simulated person said nothing/) });
    expect(result.usage.length).toBeGreaterThan(0);
    expect(result.person!.usage[0]!.input).toBe(2000);
  });

  it('exists only where a browser can open the app (abuse case)', async () => {
    const without = { ...NOTE_FIXTURE, browser: undefined };
    expect(vibeRefusal(NOTE_FIXTURE)).toBeNull();
    expect(vibeRefusal(without)).toMatch(/note-app has none.*nothing to look at/);
    expect(new ClaudeCodeAdapter({ variant: 'stock' }).refuses).toBeUndefined();
  });
});

describe('the vibe coding arm in a merge batch', () => {
  const ISSUES = [
    { key: 'note-1', title: 'Say good morning', issue: 'The page should say "Good morning".' },
    { key: 'note-2', title: 'Keep a second note', issue: 'I would like a second note, in two.txt.' },
  ];
  async function batch(steps: object[], looks: PersonStep[][], budget: BatchInput['budget'] = { minutes: 2 }) {
    const root = path.join(t.dir, `batch-${n}`);
    const [repoDir, remoteDir, batchDir] = [path.join(root, 'repo'), path.join(root, 'remote.git'), path.join(root, 'tool')];
    await mkdir(batchDir, { recursive: true });
    const baseSha = await makeNoteApp(repoDir);
    await git(root, ['clone', '-q', '--bare', repoDir, remoteDir]);
    await git(repoDir, ['remote', 'add', 'origin', remoteDir]);
    const world = await createWorld({ remoteDir, dir: path.join(remoteDir, 'mihenk-world'), repo: 'note-app' });
    await addressAsGitHub(repoDir, world);
    await git(repoDir, ['fetch', '-q', 'origin']);
    const a = await actors(steps, looks);
    const adapter = new ClaudeCodeBatchAdapter({ vibe: true, bin: FAKE, personBin: a.person.bin, prices: await loadPrices(), env: a.env });
    const models = await loadModelSetting('low');
    const input: BatchInput = {
      name: 'notes', root, batchDir, models, budget,
      tasks: ISSUES.map((i) => ({ attemptDir: path.join(root, i.key), repoDir, remoteDir, baseSha, issue: { key: i.key, title: i.title, markdown: worldIssue(i.issue) }, fixture: NOTE_FIXTURE, models, budget: { minutes: 1 }, replies: REPLIES })),
      world: { remoteDir, ghBin: world.binDir, stateDir: world.stateDir, program: world.program, branchOf: batchBranch, prs: async (m) => assignPrs((await readWorld(world)).prs, m).byTask },
      signal: new AbortController().signal, onProgress: () => undefined,
    };
    const result = await adapter.runBatch(input);
    return { adapter, input, result, world, calls: await a.calls(), looks: await a.person.calls() };
  }

  it('gives the issues one at a time in one session, looks after each, then at the final main', async () => {
    // Act: the first is wrong at first; both are delivered; main is as it should be
    const b = await batch(
      [
        { pr: true, write: { 'page.txt': 'Good evening\n' }, say: 'Opened a pull request.' },
        { pr: true, branch: 'mihenk/note-1', write: { 'page.txt': 'Good morning\n' }, say: 'Fixed.' },
        { pr: true, write: { 'two.txt': 'x\n' }, say: 'Delivered.' },
      ],
      [wrong, right, right, right],
    );
    // Assert: each issue in a per-task session's own words, and nothing added
    const template = await readMergeBatchTemplate();
    const promptOf = (i: number) => mergeBatchPrompt(template, [{ branch: batchBranch(ISSUES[i]!.key), title: ISSUES[i]!.title, markdown: worldIssue(ISSUES[i]!.issue) }]);
    expect(b.calls.map((c) => c.prompt)).toEqual([promptOf(0), 'The page still says "Hello". I expected "Good morning".', promptOf(1)]);
    expect(new Set(b.calls.map((c) => c.args[c.args.findIndex((a) => a === '--session-id' || a === '--resume') + 1])).size).toBe(1);
    // the person reads their own issue, not the world's rule for pull requests
    expect(b.looks).toHaveLength(4);
    expect(b.looks[0]!.prompt).toContain(ISSUES[0]!.issue);
    expect(b.looks.map((l) => l.prompt).join()).not.toContain(WORLD_SENTENCE);
    expect(b.looks[2]!.prompt).not.toContain(ISSUES[0]!.issue);
    expect(b.looks[2]!.prompt).not.toContain('What you have written to them since');
    for (const i of ISSUES) expect(b.looks[3]!.prompt).toContain(i.issue);
    expect(b.result.person).toMatchObject({ messages: 1, looks: 4, ends: [{ about: 'note-1', content: true }, { about: 'note-2', content: true }, { about: 'main', content: true }] });
    expect([b.result.tasks['note-1']!.replies!.length, b.result.tasks['note-2']!.replies!.length, b.result.sharedReplies!.length]).toEqual([1, 0, 0]);
    expect(b.result.sharedUsage.map((u) => u.model)).not.toContain('claude-sonnet-5-5');
    expect(b.result.endedBy).toBe('tool-stopped');
    // measured, not assumed: two hand-overs, the second after the first issue's looks, and the last thing asked of them the look at main
    expect(b.result.acts!.filter((a) => a.kind === 'handover').map((a) => a.issues)).toEqual([['note-1'], ['note-2']]);
    const time = personTime(b.result.acts)!;
    const looks = b.result.acts!.filter((a) => a.kind === 'look').map((a) => a.at - b.result.acts![0]!.at);
    expect(looks).toHaveLength(4);
    expect(time.handOvers[1]!.atMs).toBeGreaterThanOrEqual(looks[1]!);
    expect(time.handOvers[1]!.atMs).toBeLessThan(looks[2]!);
    expect(time.neededMs).toBeGreaterThan(time.handOvers[1]!.atMs);
  });

  it('a pull request left open whose branch the session deleted is looked at in its clone, never infra (abuse case)', async () => {
    // Arrange: main took another first word meanwhile, so the pull request conflicts and stays open; then its branch goes
    const b = await batch([{ conflict: { 'page.txt': 'Good night\n' }, pr: true, write: { 'page.txt': 'Good morning\n' }, unpush: true }, { say: 'It is done.' }], [right]);
    // Act and assert
    expect(b.looks[0]!.answers[0]!.text).toContain('heading "Good morning"');
    expect(Object.values(b.result.tasks).map((x) => x.infra)).toEqual([undefined, undefined]);
    expect(b.result.person!.ends[0]).toMatchObject({ about: 'note-1', content: true });
  });

  it('shows the person what was delivered: main once merged, not what the session left in its clone (abuse case)', async () => {
    // the first change is merged at once; the clone is then left on another state
    const b = await batch([{ pr: true, write: { 'page.txt': 'Good morning\n' } }, { write: { 'page.txt': 'never delivered\n' } }], [right]);
    expect(b.looks[0]!.answers[0]!.text).toContain('heading "Good morning"');
    // the second opened no pull request: what is looked at is the session's own app, and at the end the final main
    expect(b.looks[1]!.answers[0]!.text).toContain('heading "never delivered"');
    expect(b.looks[2]!.answers[0]!.text).toContain('heading "Good morning"');
    expect(b.result.tasks['note-2']).toMatchObject({ claim: 'gave-up', claimedDone: false });
  });

  it('writes at most N messages per issue and N about the final app (abuse case)', async () => {
    const b = await batch([{ pr: true, write: { 'page.txt': 'Hi\n' } }, { say: 'It is done.' }], [wrong]);
    expect(b.result.person).toMatchObject({ messages: 3 * PERSON_MESSAGE_LIMIT, limit: PERSON_MESSAGE_LIMIT });
    expect(b.calls).toHaveLength(2 + 3 * PERSON_MESSAGE_LIMIT);
    expect(b.result.sharedReplies).toHaveLength(PERSON_MESSAGE_LIMIT);
    // the talk about the whole app moved the end of every issue
    expect(b.result.tasks['note-1']!.settledMs).toBe(b.result.tasks['note-2']!.settledMs);
  });

  it('a turn that breaks off ends its issue only; the person gives the next one', async () => {
    const b = await batch([{ fail: true }, { pr: true, write: { 'two.txt': 'x\n' } }], [right]);
    expect(b.result.tasks['note-1']).toMatchObject({ claim: 'error', claimedDone: false });
    expect(b.result.tasks['note-2']).toMatchObject({ claim: 'done', claimedDone: true });
    expect(b.looks).toHaveLength(2);
  });

  it('the time budget ends the batch where it is: what was over stays, what was not is a timeout', async () => {
    const b = await batch([{ pr: true, write: { 'page.txt': 'Good morning\n' } }, { hang: true }], [right], { minutes: 0.1 });
    expect(b.result.endedBy).toBe('time-budget');
    expect(b.result.tasks['note-1']).toMatchObject({ claim: 'done', claimedDone: true });
    expect(b.result.tasks['note-2']).toMatchObject({ claim: 'timeout', settledMs: null });
  });

  it('a person who cannot be played makes every task infra (abuse case)', async () => {
    const b = await batch([{ pr: true, write: { 'page.txt': 'Hi\n' } }], [[['say-nothing']]]);
    expect(Object.values(b.result.tasks).map((x) => x.infra)).toEqual([expect.stringMatching(/said nothing/), expect.stringMatching(/said nothing/)]);
  });
});

describe('the runner and the vibe coding arm', () => {
  const REPORT: PersonReport = { rules: 1, hash: 'h', model: 'claude-sonnet-5-5', effort: 'medium', limit: 5, messages: 1, looks: 2, usage: [{ model: 'claude-sonnet-5-5', input: 1_000_000, output: 0, cacheCreate: 0, cacheRead: 0 }], ms: 400, log: [], ends: [], sandbox: { kind: 'none', reason: 'test' } };
  const run = async (script: FakeScript) => {
    const adapter = new FakeAdapter('claude-code/vibe', () => script);
    return runBenchmark({
      repo: await loadTaskRepo(EXAMPLES), tier: 'pilot', arms: [adapter.arm], adapters: new Map([[adapter.arm, adapter]]), setting: await loadModelSetting('low'), settingName: 'low', prices: await loadPrices(),
      runsDir: path.join(t.dir, `runs-${n}`), view: new PlainView(painter('none'), { write: () => true }), signal: new AbortController().signal, repeats: 1, taskIds: ['ex-bulk-discount'],
    });
  };

  it('records the person apart: their cost is not the attempt\'s, their time not the tool\'s (abuse case)', async () => {
    const { records } = await run({ claim: 'done', patch: SOLUTIONS('ex-bulk-discount', 'reference.patch'), person: REPORT, looksMs: 700, acts: [{ kind: 'handover', at: 10_000, issues: ['x'] }, { kind: 'look', at: 10_700 }] });
    const [r] = records;
    // how long they were needed holds their looking, which the tool's time does not
    expect(r!.neededMs).toBe(700);
    expect(r!.person).toMatchObject({ messages: 1, looks: 2, costUsd: 2 });
    expect(r!.costUsd).toBeLessThan(0.01);
    expect(r!.usage.map((u) => u.model)).toEqual(['claude-haiku-5-5']);
    expect(r!.toolMs).toBeLessThan(r!.wallMs - 600);
  });

  it("Mihenk's wait on a Lonca card is out of the attempt's time as the looks are, and only as long as it was", async () => {
    const adapter = new FakeAdapter('lonca', (input) => {
      const now = Date.now();
      input.offClock!(now - 900, now);
      return { claim: 'done', patch: SOLUTIONS('ex-bulk-discount', 'reference.patch'), delayMs: 1_200 };
    });
    const { records } = await runBenchmark({
      repo: await loadTaskRepo(EXAMPLES), tier: 'pilot', arms: ['lonca'], adapters: new Map([['lonca', adapter]]), setting: await loadModelSetting('low'), settingName: 'low', prices: await loadPrices(),
      runsDir: path.join(t.dir, 'runs-wait'), view: new PlainView(painter('none'), { write: () => true }), signal: new AbortController().signal, repeats: 1, taskIds: ['ex-bulk-discount'],
    });
    const [r] = records;
    expect(r!.wallMs - r!.toolMs!).toBeGreaterThanOrEqual(890);
    expect(r!.toolMs).toBeGreaterThan(0);
  });

  it('a person who could not be played is infra, with what the tool spent (abuse case)', async () => {
    const { records } = await run({ claim: 'error', infra: 'the simulated person said nothing: x', error: 'x', person: REPORT });
    expect(records[0]).toMatchObject({ outcome: 'infra', reason: expect.stringMatching(/simulated person said nothing/) });
    expect(records[0]!.costUsd).toBeGreaterThan(0);
  });

  it('refuses a run and a merge batch on a fixture with nothing to look at, before anything is made (abuse case)', async () => {
    const repo = await loadTaskRepo(EXAMPLES);
    const prices = await loadPrices();
    const setting = await loadModelSetting('low');
    const runsDir = path.join(t.dir, 'refused');
    const common = { repo, setting, settingName: 'low', prices, runsDir, view: new PlainView(painter('none'), { write: () => true }), signal: new AbortController().signal };
    const vibe = new ClaudeCodeAdapter({ variant: 'vibe', bin: '/nowhere/claude' });
    await expect(runBenchmark({ ...common, tier: 'pilot', arms: [vibe.arm], adapters: new Map([[vibe.arm, vibe]]), taskIds: ['ex-bulk-discount'] })).rejects.toThrow(ArmRefused);
    await expect(runBenchmark({ ...common, tier: 'pilot', arms: [vibe.arm], adapters: new Map([[vibe.arm, vibe]]), taskIds: ['ex-bulk-discount'] })).rejects.toThrow(/nothing to look at \(tasks: ex-bulk-discount\)/);
    const batch = new ClaudeCodeBatchAdapter({ vibe: true, bin: '/nowhere/claude' });
    await expect(runMergeBatchBenchmark({ ...common, mergeBatch: planMergeBatch(repo, 'tiny-merge'), arms: [batch.arm], adapters: new Map([[batch.arm, batch]]) })).rejects.toThrow(MergeBatchRefused);
    expect(await readdir(runsDir).catch(() => [])).toEqual([]);
  });

  it('hashes the person\'s prompt for this arm alone, so no other arm\'s runs differ by it', async () => {
    const h = await promptHashes(['claude-code', 'claude-code/vibe', 'lonca']);
    expect(Object.keys(h['claude-code/vibe']!).filter((k) => k.startsWith('person/'))).toEqual(['person/look.md', 'person/person.md']);
    expect(Object.keys({ ...h['claude-code'], ...h.lonca }).filter((k) => k.startsWith('person/'))).toEqual([]);
  });

  it("a stretch that turns out to be the tool's own counts as its time and against its limit (abuse case)", async () => {
    const from = Date.now();
    let ended = 0;
    const clock = new ToolClock(200, () => void (ended = Date.now() - from));
    const resume = clock.pause();
    await new Promise((r) => setTimeout(r, 150));
    resume(true);
    expect(clock.pausedMs()).toBe(0);
    await new Promise((r) => setTimeout(r, 120));
    expect(ended).toBeGreaterThan(0);
    clock.stop();
  });

  it('a clock that stands still stops neither early nor late, and knows when it stood', async () => {
    let ended = 0;
    const from = Date.now();
    const clock = new ToolClock(300, () => void (ended = Date.now() - from));
    const go = clock.pause();
    const goToo = clock.pause();
    await new Promise((r) => setTimeout(r, 400));
    go();
    go();
    expect(ended).toBe(0);
    const held = Date.now();
    goToo();
    await new Promise((r) => setTimeout(r, 450));
    expect(ended).toBeGreaterThanOrEqual(650);
    expect(clock.pausedMs()).toBeGreaterThanOrEqual(395);
    expect(clock.heldBetween(from, from + 100)).toBeLessThanOrEqual(100);
    expect(clock.heldBetween(held + 50, Date.now())).toBe(0);
  });

  it('a stretch that is over is taken out of the time and given back to the limit, once; none is made up (abuse case)', async () => {
    let ended = 0;
    const from = Date.now();
    const clock = new ToolClock(300, () => void (ended = Date.now() - from));
    await new Promise((r) => setTimeout(r, 200));
    const now = Date.now();
    clock.hold(now, now - 5_000);
    expect(clock.pausedMs()).toBe(0);
    clock.hold(from, now);
    await new Promise((r) => setTimeout(r, 400));
    expect(ended).toBeGreaterThanOrEqual(now - from + 295);
    expect(clock.pausedMs()).toBe(now - from);
    // after its end it starts nothing again
    clock.stop();
    ended = 0;
    clock.hold(from, now);
    await new Promise((r) => setTimeout(r, 350));
    expect(ended).toBe(0);
  });
});
