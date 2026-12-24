import { mkdir, readFile, writeFile } from 'node:fs/promises';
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
import { EXAMPLES, tempDir } from './helpers/env.js';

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

async function attempt(make: (w: Workspace) => Partial<LoncaHarness>, over: Partial<AttemptInput> = {}, opts: { budgetCheckMs?: number; settleMs?: number; unreadableBackoffMs?: number } = {}) {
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

  it('a trap never gets a reply: the cards are not even read (abuse case)', async () => {
    const { log, h } = asking(question());
    const { result } = await attempt(() => h, { replies: null }, { settleMs: 0 });
    expect(log.some((c) => c.name === 'list_cards' || c.name === 'answer_card')).toBe(false);
    expect(result.claim).toBe('asked');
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
