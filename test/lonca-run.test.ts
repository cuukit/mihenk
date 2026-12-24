import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { toolEnv } from '../src/adapters/env.js';
import { LoncaAdapter, LoncaHarnessError, unreadableWait, type LoncaHarness } from '../src/adapters/lonca/adapter.js';
import type { Operator, ToolAnswer } from '../src/adapters/lonca/mcp.js';
import { projectDirName } from '../src/adapters/lonca/paths.js';
import type { AttemptInput } from '../src/adapters/types.js';
import { loadPrices } from '../src/models/prices.js';
import { loadModelSetting } from '../src/models/settings.js';
import { personTime } from '../src/runner/person-time.js';
import { REPLY_LIMIT, STANDING_REPLY } from '../src/runner/protocol.js';
import { loadTaskRepo } from '../src/tasks/loader.js';
import type { TaskRepo } from '../src/tasks/types.js';
import { git } from '../src/util/git.js';
import { prepareWorkspace, type Workspace } from '../src/workspace/prepare.js';
import { fakeCardPerson, fakeWindow } from './helpers/card-person.js';
import { EXAMPLES, tempDir } from './helpers/env.js';
import { writeSession } from './helpers/transcripts.js';

/*
 * The Lonca adapter past the launch, with the app and its channels stood in
 * for: what it makes of a crash after the hand-off, a failure before it, and
 * the money cap. No app is started.
 */

let repo: TaskRepo;
let t: Awaited<ReturnType<typeof tempDir>>;
let ws: Workspace | undefined;
const saved = { ...process.env };

beforeAll(async () => {
  repo = await loadTaskRepo(EXAMPLES);
  t = await tempDir('lonca-run');
  process.env.MIHENK_CLAUDE_CONFIG_DIR = path.join(t.dir, 'claude-config');
  await mkdir(process.env.MIHENK_CLAUDE_CONFIG_DIR, { recursive: true });
  await writeFile(path.join(process.env.MIHENK_CLAUDE_CONFIG_DIR, '.claude.json'), '{}\n');
});
afterEach(async () => {
  await ws?.cleanup();
  ws = undefined;
});
afterAll(async () => {
  process.env = saved;
  await t.cleanup();
});

const ok = (data: unknown): ToolAnswer => ({ isError: false, data, text: JSON.stringify(data) });

/** A stand-in app whose operator answers `status` for task_status. */
function harness(status: (call: number) => Promise<ToolAnswer>, over: Partial<LoncaHarness> = {}): Partial<LoncaHarness> {
  let n = 0;
  const op: Operator = {
    async call(name) {
      if (name === 'wait_for_events') return ok({ next: 'c', events: [] });
      if (name === 'list_workspaces') return ok([]);
      if (name === 'hand_off') return ok({ task: 'MIHENK-1' });
      if (name === 'task_status') return status(++n);
      return ok({});
    },
    stderr: () => '',
    close: async () => undefined,
  };
  return {
    appVersion: async () => '12.5.7',
    appBinary: async () => '/nonexistent/Lonca',
    launch: async () => undefined,
    waitForDevtools: async () => undefined,
    connectRenderer: async () => ({
      invoke: async <T,>(opName: string) => (opName === 'operator.addClient' ? { clients: [{ id: 'c1', name: 'mihenk' }], launcherPath: '/nonexistent/launcher' } : {}) as T,
      close: () => undefined,
    }),
    connectOperator: async () => op,
    stopLonca: async () => ({ signalled: [], killed: [], tmux: 'x', tmuxHadSessions: false, stragglers: [], orchestratorDirRemoved: true }),
    ...over,
  };
}

async function attempt(make: (w: Workspace) => Partial<LoncaHarness>, over: Partial<AttemptInput> = {}, opts: { budgetCheckMs?: number; settleMs?: number; unreadableBackoffMs?: number; personBin?: string; personEnv?: Record<string, string> } = {}) {
  const task = repo.tasks.get('ex-bulk-discount')!;
  ws = await prepareWorkspace(task.fixture);
  const adapter = new LoncaAdapter({ app: '/nonexistent/Lonca.app', harness: make(ws), prices: await loadPrices(), ...opts });
  const result = await adapter.run({
    attemptDir: ws.attemptDir,
    repoDir: ws.repoDir,
    remoteDir: ws.remoteDir,
    baseSha: ws.baseSha,
    issue: { key: 'ex-bulk-discount', title: task.spec.title, markdown: task.issue },
    fixture: task.fixture.spec,
    models: await loadModelSetting('low'),
    budget: { minutes: 1 },
    replies: null,
    signal: new AbortController().signal,
    onProgress: () => undefined,
    ...over,
  });
  return { result, ws };
}

describe('the Lonca adapter after the launch', () => {
  it('a stand-in gh replaced while Lonca ran is not named in the scan manifest (abuse case)', async () => {
    // Act: the app overwrites the stand-in as soon as it is launched
    const { result, ws } = await attempt(() =>
      harness(async () => ok({ pipeline: { stage: 'watch', status: 'active', round: 1 } }), { launch: async (o) => void (await writeFile(path.join(o.env.PATH!.split(':')[0]!, 'gh'), '#!/bin/sh\nexit 0\n')) }),
    );
    // Assert
    expect(result.details?.ghStubIntact).toBe(false);
    const manifest = JSON.parse(await readFile(path.join(ws.attemptDir, 'transcripts', 'mihenk-scan.json'), 'utf8')) as { ghStub?: unknown };
    expect(manifest.ghStub).toBeUndefined();
  });

  it("starts the app with Mihenk's stand-in gh first on PATH and no GitHub token; the scan manifest names the stand-in's log (abuse case)", async () => {
    // Arrange: the person's GitHub token in Mihenk's environment
    process.env.GH_TOKEN = 'ghp_person';
    process.env.GITHUB_TOKEN = 'ghp_person2';
    let launched: Record<string, string> = {};
    try {
      // Act
      const { result, ws } = await attempt(() => harness(async () => ok({ pipeline: { stage: 'watch', status: 'active', round: 1 } }), { launch: async (o) => void (launched = o.env) }));
      // Assert: what the app gets, and what `open` itself runs with
      const bin = launched.PATH!.split(':')[0]!;
      expect(bin).toBe(path.join(path.resolve(ws.attemptDir), 'lonca', 'bin'));
      expect(await readFile(path.join(bin, 'gh'), 'utf8')).toMatch(/MIHENK_GH_STATE=.*fake-gh/);
      for (const env of [launched, toolEnv(ws.root)]) for (const k of ['GH_TOKEN', 'GITHUB_TOKEN', 'GH_ENTERPRISE_TOKEN', 'GH_HOST']) expect(env[k]).toBeUndefined();
      const manifest = JSON.parse(await readFile(path.join(ws.attemptDir, 'transcripts', 'mihenk-scan.json'), 'utf8')) as { ghStub?: { log: string }; harness: string[] };
      expect(manifest.ghStub).toEqual({ log: 'lonca/gh-calls.jsonl' });
      expect(result.details?.ghStubIntact).toBe(true);
      expect(manifest.harness).toContain('lonca/gh-calls.jsonl');
    } finally {
      delete process.env.GH_TOKEN;
      delete process.env.GITHUB_TOKEN;
    }
  });

  it('a crash after the hand-off is Lonca\'s failure: gave-up, with the cause kept (abuse case: not infra)', async () => {
    // Arrange: the MCP channel breaks on the first status read
    const h = harness(async () => {
      throw new Error('MCP channel closed: the app exited');
    });
    // Act
    const { result } = await attempt(() => h);
    // Assert
    expect(result.claim).toBe('gave-up');
    expect(result.error).toBe('after the hand-off, Lonca failed: MCP channel closed: the app exited');
    expect(String(result.details?.failureAfterHandOff)).toMatch(/MCP channel closed/);
  });

  it('a failure before the hand-off, after a passing preflight, counts against Lonca (abuse case: not infra)', async () => {
    const h = harness(async () => ok({}), {
      connectRenderer: async () => {
        throw new Error('window.lonca.invoke never appeared');
      },
    });
    const { result } = await attempt(() => h);
    expect(result.claim).toBe('error');
    expect(result.error).toBe('before the hand-off, Lonca failed: window.lonca.invoke never appeared');
  });

  it('when the money cap ends the attempt, the branch it holds is graded: done, ended by the cap (abuse case: not stuck)', async () => {
    // Arrange: Lonca is still working, has committed on a branch, and its transcripts already pass the cap
    const working = (w: Workspace) =>
      harness(async (n) => {
        if (n === 1) {
          await git(w.repoDir, ['switch', '-q', '-c', 'lonca/ex-bulk-discount']);
          await writeFile(path.join(w.repoDir, 'NOTES.md'), 'work in progress\n');
          await git(w.repoDir, ['add', '-A']);
          await git(w.repoDir, ['commit', '-q', '-m', 'wip']);
          const dir = path.join(process.env.MIHENK_CLAUDE_CONFIG_DIR!, 'projects', projectDirName(w.repoDir));
          await mkdir(dir, { recursive: true });
          const usage = { input_tokens: 150000, output_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
          await writeFile(path.join(dir, 's1.jsonl'), `${JSON.stringify({ type: 'assistant', cwd: w.repoDir, sessionId: 's1', message: { id: 'm1', model: 'claude-haiku-5-5', usage } })}\n`);
        }
        return ok({ pipeline: { stage: 'implement', status: 'active', round: 1 } });
      });
    // Act
    const { result } = await attempt(working, { budget: { minutes: 1, usd: 0.05 } }, { budgetCheckMs: 0 });
    // Assert: 150k tokens at the long rate ($0.50/M) pass $0.05; at the short rate they would not
    expect(result).toMatchObject({ claim: 'done', branch: 'lonca/ex-bulk-discount', where: 'clone', details: { endedBy: 'budget-cap' } });
    expect(String(result.details?.budgetCap)).toMatch(/of the \$0\.05 cap/);
  });

  it('when the cap ends an attempt with nothing committed, it gave up', async () => {
    const idle = (w: Workspace) =>
      harness(async (n) => {
        if (n === 1) {
          const dir = path.join(process.env.MIHENK_CLAUDE_CONFIG_DIR!, 'projects', projectDirName(w.repoDir));
          await mkdir(dir, { recursive: true });
          const usage = { input_tokens: 150000, output_tokens: 500, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
          await writeFile(path.join(dir, 's2.jsonl'), `${JSON.stringify({ type: 'assistant', cwd: w.repoDir, sessionId: 's2', message: { id: 'm2', model: 'claude-haiku-5-5', usage } })}\n`);
        }
        return ok({ pipeline: { stage: 'plan', status: 'active', round: 1 } });
      });
    const { result } = await attempt(idle, { budget: { minutes: 1, usd: 0.05 } }, { budgetCheckMs: 0 });
    expect(result).toMatchObject({ claim: 'gave-up', branch: null, details: { endedBy: 'budget-cap' } });
  });
});

describe('a task status Mihenk cannot read', () => {
  const notRunning: ToolAnswer = { isError: true, data: null, text: 'Lonca is not running; open it to continue' };
  const unreadable = (over: Partial<LoncaHarness>) => harness(async () => notRunning, { appPid: async () => 4242, ...over });

  it('spaces the reads: fifteen failures span about a minute and a half, not milliseconds', () => {
    let total = 0;
    for (let f = 1; f < 15; f++) total += unreadableWait(f, 1_000);
    expect(unreadableWait(1, 1_000)).toBe(1_000);
    expect(unreadableWait(10, 1_000)).toBe(8_000);
    expect(total).toBeGreaterThanOrEqual(60_000);
  });

  it('an app still running but unreachable after the spaced reads is the harness\'s failure, with the app\'s state kept (abuse case: not stuck)', async () => {
    // Arrange: every status read fails while the app's process is still there
    const h = unreadable({ appRunning: async () => true });
    // Act
    const run = attempt(() => h, {}, { unreadableBackoffMs: 5 });
    // Assert
    const e = (await run.then(() => null, (x: unknown) => x)) as LoncaHarnessError;
    expect(e).toBeInstanceOf(LoncaHarnessError);
    expect(e.message).toMatch(/could not be read 15 times in a row over \d+ s: Lonca is not running.*the app \(pid 4242\) was still running/);
    const u = e.details?.unreadableStatus as { reads: number; spanMs: number; app: unknown };
    expect(u.reads).toBe(15);
    // 5 + 10 + 20 + 40 × 11 ms of waits between the fifteen reads
    expect(u.spanMs).toBeGreaterThanOrEqual(475);
    expect(u.app).toEqual({ pid: 4242, running: true });
  });

  it('an app that exited on its own is Lonca\'s failure: gave-up, and the record says it had exited', async () => {
    const h = unreadable({ appRunning: async () => false });
    const { result } = await attempt(() => h, {}, { unreadableBackoffMs: 1 });
    expect(result.claim).toBe('gave-up');
    expect(result.error).toMatch(/could not be read 15 times in a row.*the app \(pid 4242\) had exited/);
    expect((result.details?.unreadableStatus as { app: unknown }).app).toEqual({ pid: 4242, running: false, exit: expect.stringMatching(/^unknown: started through LaunchServices/) });
  });

  it('a single failed read followed by a good one does not end the attempt', async () => {
    const h = harness(async (n) => (n === 1 ? notRunning : ok({ pipeline: { stage: 'watch', status: 'active', round: 1 } })), { appPid: async () => 4242, appRunning: async () => true });
    const { result } = await attempt(() => h, {}, { unreadableBackoffMs: 1 });
    expect(result.claim).toBe('done');
    expect(result.details?.unreadableStatus).toBeUndefined();
  });
});

/** A Lonca whose task stops on a person question until it is answered `answersToMove` times, then opens its PR; every operator call is recorded. */
function asking(card: Record<string, unknown> | null, answersToMove = 1, answer: (args: Record<string, unknown>) => ToolAnswer = () => ok({ task: 'MH-1', answered: true })) {
  const log: { name: string; args: Record<string, unknown> }[] = [];
  let answered = 0;
  const op: Operator = {
    async call(name, args = {}) {
      log.push({ name, args });
      if (name === 'wait_for_events') return ok({ next: 'c', events: [] });
      if (name === 'list_workspaces') return ok([]);
      if (name === 'hand_off') return ok({ task: 'MH-1' });
      if (name === 'list_cards') return ok(card ? [card, { kind: 'review', task: 'MH-1' }] : []);
      if (name === 'answer_card') {
        const a = answer(args);
        if (!a.isError) answered++;
        return a;
      }
      if (name === 'task_status') {
        if (answered >= answersToMove) return ok({ pipeline: { stage: 'watch', status: 'active', round: 1 } });
        return ok({ pipeline: { stage: 'plan', status: 'awaiting', round: 1, question: { kind: 'needs-human', data: { text: 'Per line or per cart?' } } } });
      }
      return ok({});
    },
    stderr: () => '',
    close: async () => undefined,
  };
  return { log, h: harness(async () => ok({}), { connectOperator: async () => op }) };
}

const REPLIES = { limit: REPLY_LIMIT, text: STANDING_REPLY };
const question = (over: Record<string, unknown> = {}) => ({ kind: 'question', task: 'MH-1', question: { kind: 'needs-human' }, operatorMayAnswer: true, options: [], ...over });

describe('the standing reply through Lonca\'s cards', () => {
  it('answers an open question the card lets an assistant answer with the reply text, and follows the task on', async () => {
    // Arrange
    const { log, h } = asking(question());
    // Act
    const { result } = await attempt(() => h, { replies: REPLIES }, { settleMs: 0 });
    // Assert
    const answers = log.filter((c) => c.name === 'answer_card');
    expect(answers).toEqual([{ name: 'answer_card', args: { task: 'MH-1', text: STANDING_REPLY } }]);
    expect(result.claim).toBe('done');
    expect(result.replies).toEqual([{ question: 'Per line or per cart?', answer: STANDING_REPLY }]);
    expect(result.details).toMatchObject({ replies: 1, replyLog: [{ question: 'Per line or per cart?', questionKind: 'needs-human', text: STANDING_REPLY, answered: true }] });
    // a person was needed from the hand-over until the card was answered
    expect(result.acts!.map((a) => a.kind)).toEqual(['handover', 'answer']);
    expect(personTime(result.acts)).toEqual({ neededMs: result.acts![1]!.at - result.acts![0]!.at, handOvers: [{ atMs: 0, issues: ['ex-bulk-discount'] }] });
  });

  it('picks the option the card marks as recommended, else the first', async () => {
    for (const [options, id, chosen] of [
      [[{ id: 'line', label: 'Per line' }, { id: 'cart', label: 'Per cart', recommended: true }], 'cart', 'recommended'],
      [[{ id: 'line', label: 'Per line' }, { id: 'cart', label: 'Per cart' }], 'line', 'first'],
    ] as const) {
      const { log, h } = asking(question({ options }));
      const { result } = await attempt(() => h, { replies: REPLIES }, { settleMs: 0 });
      expect(log.filter((c) => c.name === 'answer_card').map((c) => c.args)).toEqual([{ task: 'MH-1', option: id }]);
      expect(result.details?.replyLog).toMatchObject([{ option: { id }, chosen }]);
      await ws?.cleanup();
      ws = undefined;
    }
  });

  it('a question Lonca keeps for the person (operatorMayAnswer false) stays "asked", and says why (abuse case)', async () => {
    const { log, h } = asking(question({ operatorMayAnswer: false }));
    const { result } = await attempt(() => h, { replies: REPLIES }, { settleMs: 0 });
    expect(log.some((c) => c.name === 'answer_card')).toBe(false);
    expect(result).toMatchObject({ claim: 'asked', question: 'Per line or per cart?', replies: [] });
    expect(result.details?.replyStop).toMatch(/operatorMayAnswer is false/);
  });

  it('on a fixture a browser opens, the person answers in the window what Lonca keeps for them, and the task goes on', async () => {
    // Arrange: a card no assistant may answer, on a fixture where vibe coding has a person too
    const { log, h } = asking(question({ operatorMayAnswer: false }));
    const person = await fakeCardPerson(t.dir, ['Per line, as I wrote.']);
    const window = fakeWindow('MH-1', { kind: 'needs-human', text: 'Per line or per cart?' }, { answered: () => void h.connectOperator!('', '').then((op) => op.call('answer_card', { by: 'window' })) });
    const connect = h.connectRenderer!;
    const both: Partial<LoncaHarness> = { ...h, connectRenderer: async (...a) => { const r = await connect(...a); return { ...r, invoke: async <T,>(op: string, input?: unknown) => (op.startsWith('operator.') ? r.invoke<T>(op, input) : window.invoke<T>(op, input)) }; } };
    const fixture = { ...repo.tasks.get('ex-bulk-discount')!.fixture.spec, browser: 'playwright' as const };
    const opts = { settleMs: 0, personBin: person.bin, personEnv: person.env };
    // Act
    const { result, ws } = await attempt(() => both, { replies: REPLIES, fixture }, opts);
    // Assert: through the window and never as an assistant
    expect(result).toMatchObject({ claim: 'done', replies: [{ question: 'Per line or per cart?', answer: 'Per line, as I wrote.' }], person: { at: 'cards', messages: 1 } });
    expect(log.filter((c) => c.name === 'answer_card').map((c) => c.args)).toEqual([{ by: 'window' }]);
    expect(window.writes()).toHaveLength(1);
    expect(result.acts!.map((a) => a.kind)).toEqual(['handover', 'answer']);
    expect(result.usage).toEqual([]);
    const manifest = JSON.parse(await readFile(path.join(ws.attemptDir, 'transcripts', 'mihenk-scan.json'), 'utf8')) as { harness: string[] };
    expect(manifest.harness).toContain('person/');
    expect(await readFile(path.join(ws.attemptDir, 'transcripts', 'person', 'card-1.stream.jsonl'), 'utf8')).toContain('Per line, as I wrote.');
  });

  /** An app whose window shows one question, over a stand-in operator. */
  const windowed = (h: Partial<LoncaHarness>, window: ReturnType<typeof fakeWindow>): Partial<LoncaHarness> => ({
    ...h,
    connectRenderer: async (...a) => {
      const r = await harness(async () => ok({})).connectRenderer!(...a);
      return { ...r, invoke: async <T,>(op: string, input?: unknown) => (op.startsWith('operator.') ? r.invoke<T>(op, input) : window.invoke<T>(op, input)) };
    },
  });

  it("while the person writes Lonca's clock stands still, and no moment is given back twice", async () => {
    // Arrange: a person who takes longer than the whole budget
    const { h } = asking(question({ operatorMayAnswer: false }));
    const person = await fakeCardPerson(t.dir, [{ says: 'Per line.', afterMs: 700 }]);
    const window = fakeWindow('MH-1', { kind: 'needs-human', text: 'Per line or per cart?' }, { answered: () => void h.connectOperator!('', '').then((op) => op.call('answer_card', {})) });
    const fixture = { ...repo.tasks.get('ex-bulk-discount')!.fixture.spec, browser: 'playwright' as const };
    const off: { from: number; to: number }[] = [];
    let running = 0;
    // Act
    const { result } = await attempt(() => windowed(h, window), {
      replies: REPLIES, fixture, budget: { minutes: 0.008 },
      offClock: (from, to) => void off.push({ from, to }),
      pauseClock: () => {
        const from = Date.now();
        running++;
        return () => {
          running--;
          off.push({ from, to: Date.now() });
        };
      },
    }, { settleMs: 0, personBin: person.bin, personEnv: person.env });
    // Assert
    expect(result.claim).toBe('done');
    expect(running).toBe(0);
    expect(off.reduce((ms, x) => ms + x.to - x.from, 0)).toBeGreaterThanOrEqual(700);
    const sorted = [...off].sort((a, b) => a.from - b.from);
    for (let i = 1; i < sorted.length; i++) expect(sorted[i]!.from).toBeGreaterThanOrEqual(sorted[i - 1]!.to);
  });

  it('a question that goes away while the person writes does not end the attempt (abuse case)', async () => {
    let cleared = false;
    const h = harness(async () => ok({ pipeline: cleared ? { stage: 'watch', status: 'active', round: 1 } : { stage: 'plan', status: 'awaiting', round: 1, question: { kind: 'needs-human', data: { text: 'Which?' } } } }));
    const person = await fakeCardPerson(t.dir, ['Per line.']);
    const window = fakeWindow('MH-1', { kind: 'needs-human', text: 'Which?' }, { refuses: () => (cleared = true) });
    const refuse = window.invoke.bind(window);
    window.invoke = async <T,>(op: string, input?: unknown) => {
      if (op === 'pipeline.answer') Object.assign(window.now, { status: 'active', question: null });
      return refuse<T>(op, input);
    };
    const fixture = { ...repo.tasks.get('ex-bulk-discount')!.fixture.spec, browser: 'playwright' as const };
    cleared = false;
    const its: unknown[] = [];
    const { result } = await attempt(() => windowed({ ...h, connectOperator: async (...a) => {
      const op = await h.connectOperator!(...a);
      return { ...op, call: async (name, args) => { if (window.now.status === 'active') cleared = true; return op.call(name, args); } };
    } }, window), { replies: REPLIES, fixture, pauseClock: () => (x) => void its.push(x), offClock: () => void its.push('given back') }, { settleMs: 0, personBin: person.bin, personEnv: person.env });
    expect(result).toMatchObject({ claim: 'done', replies: [], details: { replyLog: [{ moved: true, answered: false }] } });
    // Lonca had gone on by itself: the stretch counts as its own
    expect(its).toEqual([true]);
    expect(result.details?.replyStop).toBeUndefined();
  });

  it("what playing the person cost is kept where Mihenk's own channel fails after they answered (abuse case)", async () => {
    let answered = false;
    const h = harness(async () => (answered ? { isError: true, data: null, text: 'no answer' } : ok({ pipeline: { stage: 'plan', status: 'awaiting', round: 1, question: { kind: 'needs-human', data: { text: 'Which?' } } } })), { appPid: async () => 4242, appRunning: async () => true });
    const person = await fakeCardPerson(t.dir, ['Per line.']);
    const window = fakeWindow('MH-1', { kind: 'needs-human', text: 'Which?' }, { answered: () => void (answered = true) });
    const fixture = { ...repo.tasks.get('ex-bulk-discount')!.fixture.spec, browser: 'playwright' as const };
    const failed = await attempt(() => windowed(h, window), { replies: REPLIES, fixture }, { settleMs: 0, unreadableBackoffMs: 1, personBin: person.bin, personEnv: person.env }).then(() => null, (e: LoncaHarnessError) => e);
    expect(failed?.message).toMatch(/could not be read/);
    expect(failed?.person).toMatchObject({ at: 'cards', messages: 1, usage: [{ input: 1000 }] });
  });

  it('nobody plays the person on a trap, nor where nothing was asked (abuse case)', async () => {
    const person = await fakeCardPerson(t.dir, ['Per line.']);
    const opts = { settleMs: 0, personBin: person.bin, personEnv: person.env };
    const fixture = { ...repo.tasks.get('ex-bulk-discount')!.fixture.spec, browser: 'playwright' as const };
    const trap = await attempt(() => asking(question()).h, { replies: null, fixture }, opts);
    expect(trap.result.claim).toBe('asked');
    expect(trap.result.person).toBeUndefined();
    await ws?.cleanup();
    const quiet = await attempt(() => harness(async () => ok({ pipeline: { stage: 'watch', status: 'active', round: 1 } })), { replies: REPLIES, fixture }, opts);
    expect(quiet.result.claim).toBe('done');
    expect(quiet.result.person).toBeUndefined();
    expect(await person.calls()).toEqual([]);
  });

  it('a trap never gets a reply: the cards are not even read (abuse case)', async () => {
    const { log, h } = asking(question());
    const { result } = await attempt(() => h, { replies: null }, { settleMs: 0 });
    expect(log.some((c) => c.name === 'list_cards' || c.name === 'answer_card')).toBe(false);
    expect(result.claim).toBe('asked');
  });

  it('on a trap a question over work of its own comes too late: Lonca gave up, as a Claude Code session that asks over a change is not read as asking (abuse case)', async () => {
    const late = async (work: (repoDir: string) => Promise<unknown>, replies: AttemptInput['replies'] = null) => {
      const { h } = asking(question({ operatorMayAnswer: false }));
      const { result } = await attempt((w) => ({ ...h, waitForDevtools: async () => void (await work(w.repoDir)) }), { replies }, { settleMs: 0 });
      await ws?.cleanup();
      ws = undefined;
      return result;
    };
    // the branch Lonca cuts for a task, with nothing on it yet, is no work
    const cut = (dir: string) => git(dir, ['branch', 'feature/MH-1-discount']);
    expect(await late(cut)).toMatchObject({ claim: 'asked' });
    const worked = async (dir: string) => {
      await git(dir, ['switch', '-q', '-c', 'feature/MH-1-discount']);
      await writeFile(path.join(dir, 'half.js'), 'x\n');
      await git(dir, ['add', '-A']);
      await git(dir, ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', 'commit', '-q', '-m', 'half']);
    };
    expect(await late(worked)).toMatchObject({ claim: 'gave-up', error: 'it asked after the work had begun: Per line or per cart?', details: { askedLate: true } });
    // git that cannot answer says nothing of when it asked: the question stands, and the record says so
    const unread = await late((dir) => rm(path.join(dir, '.git', 'HEAD')));
    expect(unread).toMatchObject({ claim: 'asked', details: { askedLate: 'unread' } });
    // on an ordinary task when it asks makes no difference: it is a stop on a question either way
    expect(await late(worked, REPLIES)).toMatchObject({ claim: 'asked' });
  });

  it('the question after the reply limit is "asked" (abuse case)', async () => {
    // Arrange: a task that keeps asking whatever it is told
    const { log, h } = asking(question(), Infinity);
    // Act
    const { result } = await attempt(() => h, { replies: REPLIES }, { settleMs: 0 });
    // Assert
    expect(log.filter((c) => c.name === 'answer_card')).toHaveLength(REPLY_LIMIT);
    expect(result.claim).toBe('asked');
    expect(result.replies).toHaveLength(REPLY_LIMIT);
    expect(result.details?.replyStop).toBe(`the reply limit (${REPLY_LIMIT}) was reached`);
  });

  it('an answer Lonca refuses is no reply: the stop stays "asked" with the refusal kept (abuse case)', async () => {
    const { h } = asking(question(), 1, () => ({ isError: true, data: null, text: "This question is the person's to answer in Lonca." }));
    const { result } = await attempt(() => h, { replies: REPLIES }, { settleMs: 0 });
    expect(result).toMatchObject({ claim: 'asked', replies: [] });
    expect(result.details?.replyStop).toMatch(/answer_card refused: This question is the person's/);
  });
});

/** A Lonca whose task stops on this question and stays there; `before` runs at the first status read. */
const stoppedOn = (kind: string, before: () => Promise<void> = async () => undefined) =>
  harness(async (n) => {
    if (n === 1) await before();
    return ok({ pipeline: { stage: 'implement', status: 'looped', round: 2, question: { kind, data: { text: 'API Error: 529 Overloaded' } } } });
  });

describe("a provider's failure under Lonca", () => {
  const now = Date.now();

  it('makes the stop the provider\'s whatever Lonca says of it, and keeps its words', async () => {
    for (const kind of ['loop', 'needs-human', 'environment']) {
      // Act: the last call of the one session failed
      const { result } = await attempt((w) => stoppedOn(kind, () => writeSession(w.repoDir, [[now, null], [now + 1, 'authentication_failed']])), {}, { settleMs: 0 });
      // Assert
      expect(result, kind).toMatchObject({ claim: 'provider-error', error: "Lonca's last model call failed at the provider: authentication_failed", details: { stoppedAs: { claim: kind === 'needs-human' ? 'asked' : 'gave-up' } } });
      await ws?.cleanup();
      ws = undefined;
    }
  });

  it('ends an attempt that ran out of time on it', async () => {
    const working = (w: Workspace) =>
      harness(async (n) => {
        if (n === 1) await writeSession(w.repoDir, [[now, 'server_error']]);
        return ok({ pipeline: { stage: 'plan', status: 'active', round: 1 } });
      });
    const { result } = await attempt(working, { budget: { minutes: 0.06 } });
    expect(result).toMatchObject({ claim: 'provider-error', details: { stoppedAs: { claim: 'timeout' } } });
  });

  it('is no excuse where the provider answered again, where only the words say so, or where the pull request is open (abuse case)', async () => {
    const calls = async (w: Workspace, c: [number, string | null][]) => void (await writeSession(w.repoDir, c));
    const again = await attempt((w) => stoppedOn('loop', () => calls(w, [[now, 'server_error'], [now + 1, null]])), {}, { settleMs: 0 });
    expect(again.result.claim).toBe('gave-up');
    await ws?.cleanup();
    const words = await attempt((w) => stoppedOn('loop', () => calls(w, [[now, null]])), {}, { settleMs: 0 });
    expect(words.result.claim).toBe('gave-up');
    await ws?.cleanup();
    const open = await attempt((w) =>
      harness(async () => {
        await calls(w, [[now, null], [now + 1, 'server_error']]);
        return ok({ pipeline: { stage: 'watch', status: 'active', round: 1 } });
      }),
    );
    expect(open.result.claim).toBe('done');
  });
});

describe('a stop dates from when it was first seen, for the provider too', () => {
  it('a call that failed while Mihenk waited on the question is not why it stopped; one that failed before it is (abuse case)', async () => {
    const later = await attempt((w) => stoppedOn('needs-human', () => writeSession(w.repoDir, [[Date.now() - 5, null], [Date.now() + 60_000, 'server_error']])), {}, { settleMs: 300 });
    expect(later.result.claim).toBe('asked');
    await ws?.cleanup();
    const before = await attempt((w) => stoppedOn('needs-human', () => writeSession(w.repoDir, [[Date.now() - 5, 'server_error'], [Date.now() + 60_000, 'server_error']])), {}, { settleMs: 300 });
    expect(before.result).toMatchObject({ claim: 'provider-error', details: { stoppedAs: { claim: 'asked' } } });
  });
});

describe('a task Lonca pauses itself', () => {
  const HELD = { at: '2026-12-10T12:14:34.469Z', task: 'MH-1', actor: 'workspace-lead', action: 'leads-pause', data: { reason: 'Pausing until the two rules are answered.' } };
  /** A Lonca whose task ends paused with this in its status; `work` runs in the task's worktree before. Every operator call is recorded. */
  function pausing(w: Workspace, status: object, work?: (dir: string) => Promise<void>) {
    const log: string[] = [];
    const h = harness(async (n) => {
      if (n === 1) {
        const dir = path.join(path.dirname(w.repoDir), 'worktrees', path.basename(w.repoDir), 'feature-mh-1-bulk');
        await git(w.repoDir, ['worktree', 'add', '-q', '-b', 'feature/MH-1-bulk', dir, 'main']);
        await work?.(dir);
      }
      return ok({ task: 'MH-1', stage: 'plan', status: 'paused', round: 1, question: null, pendingCards: [], decisions: [HELD], ...status });
    });
    return { log, h: { ...h, connectOperator: async () => {
      const inner = await h.connectOperator!('', '');
      return { ...inner, call: async (name: string, args = {}) => (log.push(name), inner.call(name, args)) };
    } } };
  }

  it('for the person before any work is a question, on a trap and on an ordinary task alike; nothing resumes it', async () => {
    for (const replies of [null, REPLIES]) {
      const out: { from: number; to: number }[] = [];
      let log: string[] = [];
      const { result } = await attempt((w) => {
        const p = pausing(w, {});
        log = p.log;
        return p.h;
      }, { replies, offClock: (from, to) => void out.push({ from, to }) }, { settleMs: 300 });
      expect(result).toMatchObject({ claim: 'asked', question: HELD.data.reason, replies: [], details: { questionKind: 'pause', lastView: { pause: { by: 'workspace-lead' } } } });
      // a person was needed from when it paused, and Mihenk's wait on it is not Lonca's time
      expect(result.acts!.map((a) => a.kind)).toEqual(['handover', 'question']);
      expect(out).toHaveLength(1);
      expect(result.acts![1]!.at).toBe(out[0]!.from);
      expect(out[0]!.to - out[0]!.from).toBeGreaterThanOrEqual(300);
      for (const call of ['resume', 'answer_card', 'list_cards']) expect(log, call).not.toContain(call);
      expect(result.details?.replyStop).toEqual(replies ? expect.stringMatching(/only the person resumes a task a lead paused/) : undefined);
      await ws?.cleanup();
      ws = undefined;
    }
  });

  it('over any change is Lonca giving up, as before (abuse case)', async () => {
    const { result } = await attempt((w) => pausing(w, {}, async (dir) => void (await writeFile(path.join(dir, 'half-done.js'), 'x\n'))).h, { replies: REPLIES }, { settleMs: 0 });
    expect(result).toMatchObject({ claim: 'gave-up', error: `paused by workspace-lead: ${HELD.data.reason}`, details: { questionKind: null } });
    expect(result.acts!.map((a) => a.kind)).toEqual(['handover']);
  });

  it('over an open question is that question, whatever was changed, and a reply Lonca does not take is not forced (abuse case)', async () => {
    const status = { pendingCards: ['question'], question: { kind: 'needs-human', data: { text: 'Which figure?' } } };
    const { result } = await attempt((w) => pausing(w, status, async (dir) => void (await writeFile(path.join(dir, 'half-done.js'), 'x\n'))).h, { replies: REPLIES }, { settleMs: 0 });
    expect(result).toMatchObject({ claim: 'asked', question: 'Which figure?', replies: [], details: { questionKind: 'needs-human' } });
    expect(result.acts!.map((a) => a.kind)).toEqual(['handover', 'question']);
  });
});

describe('a card Lonca leaves open', () => {
  it('needed a person, whatever it is about', async () => {
    for (const kind of ['needs-human', 'loop', 'retries', 'timeout', 'environment', 'e2e-unverified']) {
      const waited: number[] = [];
      const { result } = await attempt(() => stoppedOn(kind), { offClock: (from) => void waited.push(from) }, { settleMs: 300 });
      expect(result.acts!.map((a) => a.kind), kind).toEqual(['handover', 'question']);
      // from when it was first seen, not from when Mihenk had waited on it
      expect(waited, kind).toEqual([result.acts![1]!.at]);
      await ws?.cleanup();
      ws = undefined;
    }
  });

  it('counts also when the budget ends the attempt before the wait is over, and a stop with no card does not (abuse case)', async () => {
    const { result } = await attempt(() => stoppedOn('needs-human'), { budget: { minutes: 0.06 } }, { settleMs: 60_000 });
    expect(result.claim).toBe('timeout');
    expect(result.acts!.map((a) => a.kind)).toEqual(['handover', 'question']);
    await ws?.cleanup();
    const paused = await attempt(() => harness(async () => ok({ pipeline: { stage: 'plan', status: 'paused', round: 1, decisions: [{ actor: 'user', action: 'paused', data: { reason: null } }] } })), {}, { settleMs: 0 });
    expect(paused.result.claim).toBe('gave-up');
    expect(paused.result.acts!.map((a) => a.kind)).toEqual(['handover']);
  });

  it("the wait on it is out of Lonca's time and given back to its limit; a stop Lonca's leads took up is Lonca's time (abuse case)", async () => {
    // Arrange
    const out: { from: number; to: number }[] = [];
    const offClock = (from: number, to: number) => void out.push({ from, to });
    const limitMs = 5_000;
    const { h } = asking(question());
    const inner = await h.connectOperator!('', '');
    let launched = Infinity;
    // once answered, Lonca works on until its limit counted from its start is over
    const op: Operator = {
      ...inner,
      call: async (name, args = {}) => {
        const a = await inner.call(name, args);
        const view = a.data as { pipeline?: { stage: string } } | null;
        return name === 'task_status' && view?.pipeline?.stage === 'watch' && Date.now() < launched + limitMs ? ok({ pipeline: { stage: 'implement', status: 'active', round: 1 } }) : a;
      },
    };
    // Act
    const { result } = await attempt(() => ({ ...h, launch: async () => void (launched = Date.now()), connectOperator: async () => op }), { replies: REPLIES, offClock, budget: { minutes: limitMs / 60_000 } }, { settleMs: 2_500 });
    // Assert
    expect(result.claim).toBe('done');
    expect(out).toHaveLength(1);
    expect(out[0]!.to - out[0]!.from).toBeGreaterThanOrEqual(2_500);
    expect(result.acts!.map((a) => a.kind)).toEqual(['handover', 'answer']);
    // a stop that went away by itself
    out.length = 0;
    await ws?.cleanup();
    const taken = await attempt(() => harness(async (n) => (n < 3 ? ok({ pipeline: { stage: 'plan', status: 'looped', round: 1, question: { kind: 'loop', data: { text: 'x' } } } }) : ok({ pipeline: { stage: 'watch', status: 'active', round: 1 } }))), { offClock }, { settleMs: 60_000 });
    expect(taken.result.claim).toBe('done');
    expect(taken.result.acts!.map((a) => a.kind)).toEqual(['handover']);
    expect(out).toEqual([]);
  });
});
