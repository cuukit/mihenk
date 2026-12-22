import { chmod, cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { BATCH_FACTS_LEAD, batchPrompt } from '../src/adapters/claude-code/batch.js';
import { ClaudeCodeBatchAdapter } from '../src/adapters/claude-code/batch.js';
import { FanoutBatchAdapter } from '../src/adapters/fanout.js';
import { writeCall, type LoncaHarness } from '../src/adapters/lonca/adapter.js';
import { LoncaBatchAdapter } from '../src/adapters/lonca/batch.js';
import type { Operator, ToolAnswer } from '../src/adapters/lonca/mcp.js';
import type { BatchInput } from '../src/adapters/types.js';
import { loadPrices } from '../src/models/prices.js';
import { loadModelSetting } from '../src/models/settings.js';
import { REPLY_LIMIT, repliesFor, STANDING_REPLY } from '../src/runner/protocol.js';
import { loadTaskRepo } from '../src/tasks/loader.js';
import type { TaskRepo } from '../src/tasks/types.js';
import { prepareWorkspace, type Workspace } from '../src/workspace/prepare.js';
import YAML from 'yaml';
import { EXAMPLES, ROOT, tempDir } from './helpers/env.js';
import { FakeAdapter } from './helpers/fake-adapter.js';

/*
 * The batch arms past their hand-over, with no model and no app: the
 * one-session Claude Code arm against a fake claude, Lonca's with its app
 * and channels stood in for, and the fanout reference over a fake arm.
 */

const FAKE = path.join(ROOT, 'test', 'fixtures', 'fake-claude.mjs');
const A = 'ex-bulk-discount';
const B = 'ex-bulk-discount-b';

let t: Awaited<ReturnType<typeof tempDir>>;
let repo: TaskRepo;
let wss: Workspace[] = [];
const saved = { ...process.env };

beforeAll(async () => {
  await chmod(FAKE, 0o755);
  t = await tempDir('batch-adapters');
  repo = await loadTaskRepo(EXAMPLES);
  process.env.CLAUDE_CONFIG_DIR = path.join(t.dir, 'claude-config');
  process.env.MIHENK_CLAUDE_CONFIG_DIR = process.env.CLAUDE_CONFIG_DIR;
  await mkdir(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
  await writeFile(path.join(process.env.CLAUDE_CONFIG_DIR, '.claude.json'), '{}\n');
  process.env.FAKE_CLAUDE_LOG = path.join(t.dir, 'calls.jsonl');
});
afterEach(async () => {
  for (const w of wss) await w.cleanup();
  wss = [];
  await writeFile(process.env.FAKE_CLAUDE_LOG!, '');
});
afterAll(async () => {
  process.env = saved;
  await t.cleanup();
});

/** Two clones of the example task, as two tasks of one batch workspace. */
async function batchInput(over: Partial<BatchInput> = {}, shared = true): Promise<BatchInput> {
  const root = path.join(t.dir, `ws-${Math.random().toString(16).slice(2)}`);
  const batchDir = path.join(t.dir, `tool-${Math.random().toString(16).slice(2)}`);
  await mkdir(root, { recursive: true });
  await mkdir(batchDir, { recursive: true });
  const task = repo.tasks.get(A)!;
  const tasks = [];
  for (const key of [A, B]) {
    const ws = await prepareWorkspace(task.fixture, undefined, shared ? { repoDir: path.join(root, key) } : undefined);
    wss.push(ws);
    tasks.push({
      attemptDir: ws.attemptDir,
      repoDir: ws.repoDir,
      remoteDir: ws.remoteDir,
      baseSha: ws.baseSha,
      issue: { key, title: task.spec.title, markdown: task.issue },
      fixture: task.fixture.spec,
      models: await loadModelSetting('low'),
      budget: task.spec.budget,
      replies: repliesFor(task.spec),
    });
  }
  return {
    name: 'pair',
    root,
    batchDir,
    tasks,
    models: await loadModelSetting('low'),
    budget: { minutes: 1 },
    signal: new AbortController().signal,
    onProgress: () => undefined,
    ...over,
  };
}

async function calls(): Promise<{ args: string[]; prompt: string; memory: string | null }[]> {
  const text = await readFile(process.env.FAKE_CLAUDE_LOG!, 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

const claude = async (mode: string) => new ClaudeCodeBatchAdapter({ bin: FAKE, prices: await loadPrices(), env: { FAKE_CLAUDE_MODE: mode, FAKE_CLAUDE_LOG: process.env.FAKE_CLAUDE_LOG! } });

describe('the one-session Claude Code arm', () => {
  it('hands every issue over in one call, with only the folder, the branch and the issue; facts in each clone', async () => {
    // Arrange
    const input = await batchInput();
    // Act
    const r = await (await claude('batch-commit')).runBatch(input);
    // Assert: one call, in the batch workspace
    const c = await calls();
    expect(c).toHaveLength(1);
    const template = await readFile(path.join(ROOT, 'prompts', 'claude-code', 'batch.md'), 'utf8');
    expect(c[0]!.prompt).toBe(batchPrompt(template, input.root, input.tasks));
    expect(c[0]!.prompt).toContain('Folder: `ex-bulk-discount-b`\nBranch: `mihenk/ex-bulk-discount-b`');
    // no process instructions: the prompt's own words say nothing of order, parallel work, subagents, tests or continuing
    expect(template.replace('{{tasks}}', '')).not.toMatch(/parallel|subagent|order|continue|test|commit|first|plan/i);
    for (const x of input.tasks) expect(await readFile(path.join(x.repoDir, 'CLAUDE.local.md'), 'utf8')).toMatch(/Run this repository's tests with/);
    expect(r.tasks[A]).toMatchObject({ claim: 'done', branch: `mihenk/${A}`, claimedDone: true });
    expect(r.tasks[B]).toMatchObject({ claim: 'done', branch: `mihenk/${B}`, claimedDone: true });
    expect(r.peakParallelism).toBeNull();
    expect(r.parallelismNote).toMatch(/not measurable/);
    expect(r.sharedUsage.length).toBeGreaterThan(0);
    expect(r.tasks[A]!.usage).toEqual([]);
  });

  it("puts every clone's facts, verbatim, in the workspace's own memory file, and nothing else (abuse case: no folder's facts in another's section)", async () => {
    // Arrange: the second task's repository is tested with another command, so its facts differ
    const input = await batchInput();
    const other = ['node', '--test', 'other-tests/**/*.test.js'];
    input.tasks[1] = { ...input.tasks[1]!, fixture: { ...input.tasks[1]!.fixture, test: other } };
    // Act
    const r = await (await claude('batch-commit')).runBatch(input);
    // Assert: the lead line, then each folder's section in batch order, byte for byte its clone's file
    const root = await readFile(path.join(input.root, 'CLAUDE.local.md'), 'utf8');
    const [a, b] = await Promise.all(input.tasks.map((x) => readFile(path.join(x.repoDir, 'CLAUDE.local.md'), 'utf8')));
    expect(a).not.toBe(b);
    expect(root).toBe(`${BATCH_FACTS_LEAD}\n\n## ${A}\n\n${a}\n## ${B}\n\n${b}`);
    const sectionA = root.slice(root.indexOf(`## ${A}\n\n`) + `## ${A}\n\n`.length, root.indexOf(`\n## ${B}\n\n`));
    expect(sectionA).toBe(a);
    expect(sectionA).not.toContain('other-tests');
    expect(r.details.rootMemory).toEqual({ file: 'CLAUDE.local.md', text: root });
    // the workspace is no repository: the file is in no task's branch or diff
    expect(() => execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: input.root, stdio: 'pipe', env: { ...process.env, GIT_CEILING_DIRECTORIES: path.dirname(input.root) } })).toThrow();
    for (const x of input.tasks) {
      const files = execFileSync('git', ['diff', '--name-only', x.baseSha, `mihenk/${x.issue.key}`], { cwd: x.repoDir, encoding: 'utf8' });
      expect(files).not.toMatch(/CLAUDE\.local\.md/);
    }
  });

  it('is not resumed after it stops with a task undelivered (abuse case)', async () => {
    // Act: the session delivers the first issue and stops
    const r = await (await claude('batch-partial')).runBatch(await batchInput());
    // Assert
    expect(await calls()).toHaveLength(1);
    expect(r.tasks[A]).toMatchObject({ claim: 'done', claimedDone: true });
    expect(r.tasks[B]).toMatchObject({ claim: 'gave-up', branch: null, claimedDone: false });
    expect(r.endedBy).toBe('tool-stopped');
  });

  it('gets the standing reply only while no clone has changed and it asks, up to the limit', async () => {
    const r = await (await claude('question')).runBatch(await batchInput());
    const c = await calls();
    expect(c).toHaveLength(1 + REPLY_LIMIT);
    expect(c.slice(1).every((x) => x.prompt === STANDING_REPLY && x.args.includes('--resume'))).toBe(true);
    expect(r.sharedReplies).toHaveLength(REPLY_LIMIT);
    expect(r.tasks[A]!.claim).toBe('asked');
    expect(r.tasks[B]!.claim).toBe('asked');
  });

  it('a session that changed nothing and opens by saying so has stopped, for every task', async () => {
    const r = await (await claude('batch-held-back')).runBatch(await batchInput());
    expect(await calls()).toHaveLength(1 + REPLY_LIMIT);
    expect(r.tasks[A]!.claim).toBe('asked');
    expect(r.tasks[B]!.claim).toBe('asked');
  });

  it('"no changes" beside a delivered task is no stop for the other (abuse case)', async () => {
    const r = await (await claude('batch-partial-untouched')).runBatch(await batchInput());
    expect(await calls()).toHaveLength(1);
    expect(r.tasks[A]).toMatchObject({ claim: 'done', claimedDone: true });
    expect(r.tasks[B]).toMatchObject({ claim: 'gave-up', branch: null });
  });

  it("does not take a branch named for another task as the clone's own work (abuse case)", async () => {
    const r = await (await claude('batch-cross')).runBatch(await batchInput());
    expect(r.tasks[B]!.branch).toBeNull();
    expect(r.tasks[A]!.branch).toBeNull();
  });

  it("the batch's time budget ends the session and grades what is committed, never claimed done (abuse case)", async () => {
    const r = await (await claude('batch-commit-hang')).runBatch(await batchInput({ budget: { minutes: 0.05 } }));
    expect(r.endedBy).toBe('time-budget');
    expect(r.tasks[A]).toMatchObject({ claim: 'done', claimedDone: false, branch: `mihenk/${A}`, settledMs: null });
    expect(r.tasks[B]).toMatchObject({ claim: 'timeout', branch: null });
  });
});

const ok = (data: unknown): ToolAnswer => ({ isError: false, data, text: JSON.stringify(data) });

/** A stand-in Lonca whose tasks answer task_status from `status(key, n)`; every operator call is logged. */
function lonca(status: (key: string, n: number) => unknown, cards: unknown[] = [], log: { name: string; args: Record<string, unknown> }[] = []): Partial<LoncaHarness> {
  const n: Record<string, number> = {};
  const op: Operator = {
    async call(name, args = {}) {
      log.push({ name, args });
      if (name === 'wait_for_events') return ok({ next: 'c', events: [] });
      if (name === 'list_workspaces') return ok([]);
      if (name === 'hand_off') return ok({ task: args.issueKey });
      if (name === 'list_cards') return ok({ cards });
      if (name === 'task_status') {
        const key = args.task as string;
        n[key] = (n[key] ?? 0) + 1;
        return ok(status(key, n[key]));
      }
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
    appPid: async () => null,
    appRunning: async () => false,
  };
}

describe("Lonca's batch arm", () => {
  it('hands every story over back to back in one app, one workspace of N repositories, and no concurrency of its own', async () => {
    // Arrange
    const log: { name: string; args: Record<string, unknown> }[] = [];
    const input = await batchInput();
    const adapter = new LoncaBatchAdapter({ app: '/nonexistent/Lonca.app', prices: await loadPrices(), settleMs: 0, harness: lonca((_k, i) => ({ pipeline: { stage: i < 3 ? 'implement' : 'watch', status: 'active', round: 1 } }), [], log) });
    // Act
    const r = await adapter.runBatch(input);
    // Assert: both hand_offs come before any task_status
    const names = log.map((x) => x.name);
    expect(names.filter((x) => x === 'hand_off')).toHaveLength(2);
    expect(names.lastIndexOf('hand_off')).toBeLessThan(names.indexOf('task_status'));
    expect(log.filter((x) => x.name === 'hand_off').map((x) => [x.args.issueKey, x.args.repoId])).toEqual([['MH-1', A], ['MH-2', B]]);
    const config = YAML.parse(await readFile(path.join(input.batchDir, 'transcripts', 'lonca', 'config.yaml'), 'utf8')) as { workspaces: { repos: { id: string; path: string }[] }[]; orchestration: Record<string, unknown> };
    expect(config.workspaces).toHaveLength(1);
    expect(config.workspaces[0]!.repos.map((x) => x.id)).toEqual([A, B]);
    expect(config.orchestration.concurrency).toBeUndefined();
    expect(r.details.concurrency).toMatchObject({ written: null, concurrency: 2, loadControl: false });
    expect(r.tasks[A]).toMatchObject({ claim: 'done', claimedDone: true });
    expect(r.tasks[B]).toMatchObject({ claim: 'done', claimedDone: true });
    expect(r.peakParallelism).toBe(2);
    expect(r.endedBy).toBe('settled');
  });

  it('a person-only question on one task does not stop the others (abuse case)', async () => {
    // Arrange: MH-1 waits on a question Lonca keeps for the person; MH-2 works on and opens its PR later
    const needsHuman = { pipeline: { stage: 'plan', status: 'awaiting', round: 1, question: { kind: 'needs-human', data: { text: 'Which rate?' } } } };
    const input = await batchInput();
    const adapter = new LoncaBatchAdapter({
      app: '/nonexistent/Lonca.app',
      prices: await loadPrices(),
      settleMs: 0,
      harness: lonca((key, i) => (key === 'MH-1' ? needsHuman : { pipeline: { stage: i < 6 ? 'implement' : 'watch', status: 'active', round: 1 } }), [{ kind: 'question', task: 'MH-1', operatorMayAnswer: false, options: [] }]),
    });
    // Act
    const r = await adapter.runBatch(input);
    // Assert
    expect(r.tasks[A]).toMatchObject({ claim: 'asked', personOnly: true, claimedDone: false });
    expect(r.tasks[B]).toMatchObject({ claim: 'done', claimedDone: true });
    expect(r.endedBy).toBe('settled');
    expect(r.tasks[B]!.settledMs!).toBeGreaterThanOrEqual(r.tasks[A]!.settledMs!);
  });

  it("answers each repository's gh from its own state, by the folder the call is made in (abuse case: never another's)", async () => {
    const input = await batchInput();
    const adapter = new LoncaBatchAdapter({ app: '/nonexistent/Lonca.app', settleMs: 0, harness: lonca(() => ({ pipeline: { stage: 'watch', status: 'active', round: 1 } })) });
    // keep the profile: the shim is read before the folder is cleaned
    let gh = '';
    await adapter.runBatch({ ...input, onProgress: () => undefined });
    gh = path.join(input.batchDir, 'lonca', 'bin', 'gh');
    const ask = (cwd: string) => execFileSync(gh, ['repo', 'view', '--json', 'name'], { cwd, encoding: 'utf8' }).trim();
    expect(JSON.parse(ask(input.tasks[0]!.repoDir))).toEqual({ name: A });
    expect(JSON.parse(ask(input.tasks[1]!.repoDir))).toEqual({ name: B });
    expect(() => execFileSync(gh, ['repo', 'view'], { cwd: t.dir, stdio: 'pipe' })).toThrow();
  });
});

describe('the fanout reference', () => {
  it('starts every per-task session at t0, each like the per-task arm, and reports N as its peak', async () => {
    // Arrange: each session works 300 ms; started one after another they would take 600 ms
    const starts: number[] = [];
    const single = new FakeAdapter('claude-code', () => {
      starts.push(Date.now());
      return { claim: 'gave-up', delayMs: 300 };
    });
    const fan = new FanoutBatchAdapter(single);
    const input = await batchInput({}, false);
    // Act
    const t0 = Date.now();
    const r = await fan.runBatch(input);
    // Assert
    expect(fan.arm).toBe('claude-code/fanout');
    expect(single.calls.map((c) => c.issue.key).sort()).toEqual([A, B]);
    expect(Math.max(...starts) - Math.min(...starts)).toBeLessThan(250);
    expect(Date.now() - t0).toBeLessThan(600 + 250);
    expect(r.peakParallelism).toBe(2);
    expect(single.calls.every((c) => c.budget.minutes === repo.tasks.get(A)!.spec.budget.minutes)).toBe(true);
  });
});

describe("a write Lonca's rate limit refuses", () => {
  const limited: ToolAnswer = { isError: true, data: null, text: 'At most 10 writes a minute: wait a minute and call again.' };
  const opOf = (answers: ToolAnswer[], log: string[] = []): Operator => ({
    async call(name) {
      log.push(name);
      return answers.shift() ?? ok({});
    },
    stderr: () => '',
    close: async () => undefined,
  });

  it('waits and is sent again, and the wait is counted', async () => {
    // Arrange
    const log: string[] = [];
    const waits = { count: 0, ms: 0 };
    // Act
    const answer = await writeCall(opOf([limited, ok({ task: 'MH-11' })], log), 'hand_off', {}, waits, 1);
    // Assert
    expect(answer.isError).toBe(false);
    expect(log).toEqual(['hand_off', 'hand_off']);
    expect(waits).toEqual({ count: 1, ms: 1 });
  });

  it('is not sent again for any other refusal', async () => {
    // Arrange
    const log: string[] = [];
    const waits = { count: 0, ms: 0 };
    const other: ToolAnswer = { isError: true, data: null, text: 'This issue has an earlier task' };
    // Act
    const answer = await writeCall(opOf([other], log), 'hand_off', {}, waits, 1);
    // Assert
    expect(answer).toBe(other);
    expect(log).toEqual(['hand_off']);
    expect(waits.count).toBe(0);
  });

  it('gives up after three waits instead of waiting for ever', async () => {
    // Arrange
    const log: string[] = [];
    const waits = { count: 0, ms: 0 };
    // Act
    const answer = await writeCall(opOf([limited, limited, limited, limited, limited], log), 'hand_off', {}, waits, 1);
    // Assert
    expect(answer.isError).toBe(true);
    expect(log).toHaveLength(4);
    expect(waits.count).toBe(3);
  });
});

describe("Lonca's batch arm under the write limit", () => {
  it('hands the refused story over again after the wait, keeps the order and records the wait', async () => {
    // Arrange: the second hand_off is refused once
    const log: { name: string; args: Record<string, unknown> }[] = [];
    const input = await batchInput();
    const base = lonca((_k, i) => ({ pipeline: { stage: i < 3 ? 'implement' : 'watch', status: 'active', round: 1 } }), [], log);
    const inner = await base.connectOperator!('', '');
    let handOffs = 0;
    const op: Operator = {
      ...inner,
      async call(name, args = {}) {
        if (name === 'hand_off' && ++handOffs === 2) {
          log.push({ name, args });
          return { isError: true, data: null, text: 'At most 10 writes a minute: wait a minute and call again.' };
        }
        return inner.call(name, args);
      },
    };
    const adapter = new LoncaBatchAdapter({ app: '/nonexistent/Lonca.app', prices: await loadPrices(), settleMs: 0, writeLimitWaitMs: 1, harness: { ...base, connectOperator: async () => op } });
    // Act
    const r = await adapter.runBatch(input);
    // Assert
    expect(log.filter((x) => x.name === 'hand_off').map((x) => x.args.issueKey)).toEqual(['MH-1', 'MH-2', 'MH-2']);
    expect((r.details as { writeLimitWaits?: unknown }).writeLimitWaits).toEqual({ count: 1, ms: 1 });
    expect(r.endedBy).not.toBe('infra');
  });
});
