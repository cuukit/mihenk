import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { ClaudeCodeBatchAdapter, mergeBatchPrompt, readMergeBatchTemplate } from '../src/adapters/claude-code/batch.js';
import { FanoutBatchAdapter } from '../src/adapters/fanout.js';
import { layout, writeCall, type LoncaHarness } from '../src/adapters/lonca/adapter.js';
import { LoncaBatchAdapter } from '../src/adapters/lonca/batch.js';
import type { Operator, ToolAnswer } from '../src/adapters/lonca/mcp.js';
import { orchestratorDirFor } from '../src/adapters/lonca/proc.js';
import type { BatchInput, MergeWorld } from '../src/adapters/types.js';
import { batchBranch } from '../src/merge/run.js';
import { assignPrs, createWorld, readWorld, WORLD_SENTENCE, worldIssue, type World } from '../src/merge/world.js';
import { loadPrices } from '../src/models/prices.js';
import { loadModelSetting } from '../src/models/settings.js';
import { personTime } from '../src/runner/person-time.js';
import { REPLY_LIMIT, repliesFor, STANDING_REPLY } from '../src/runner/protocol.js';
import { loadTaskRepo } from '../src/tasks/loader.js';
import type { TaskRepo } from '../src/tasks/types.js';
import { git } from '../src/util/git.js';
import { prepareWorkspace, type Workspace } from '../src/workspace/prepare.js';
import { fakeCardPerson, fakeWindow } from './helpers/card-person.js';
import { EXAMPLES, ROOT, tempDir } from './helpers/env.js';
import { FakeAdapter } from './helpers/fake-adapter.js';
import { writeSession } from './helpers/transcripts.js';

/*
 * The merge batch's arms given the world (docs/merge-batch.md), with no
 * model and no app: the one-session Claude Code arm against a fake claude
 * that opens pull requests, Lonca's with its app stood in for, and the
 * fanout reference over a fake arm.
 */

const FAKE = path.join(ROOT, 'test', 'fixtures', 'fake-claude.mjs');
const MAX = 'ex-merge-max-quantity';
const MSG = 'ex-merge-quantity-message';
const ID = ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', '-c', 'commit.gpgsign=false'];

let t: Awaited<ReturnType<typeof tempDir>>;
let repo: TaskRepo;
let wss: Workspace[] = [];
const saved = { ...process.env };

beforeAll(async () => {
  await chmod(FAKE, 0o755);
  t = await tempDir('merge-adapters');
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
  await writeFile(process.env.FAKE_CLAUDE_LOG!.replace(/\.jsonl$/, '.gh.jsonl'), '');
});
afterAll(async () => {
  process.env = saved;
  await t.cleanup();
});

function mergeWorld(world: World): MergeWorld {
  return { remoteDir: world.remoteDir, ghBin: world.binDir, stateDir: world.stateDir, program: world.program, branchOf: batchBranch, prs: async (m) => assignPrs((await readWorld(world)).prs, m).byTask };
}

/** Two merge tasks against one world: in one clone, or (`fanout`) each in a clone of its own. */
async function mergeInput(o: { fanout?: boolean; budget?: { minutes: number } } = {}): Promise<{ input: BatchInput; world: World }> {
  const fixture = repo.tasks.get(MAX)!.fixture;
  const first = await prepareWorkspace(fixture);
  wss.push(first);
  const world = await createWorld({ remoteDir: first.remoteDir, dir: path.join(first.remoteDir, 'mihenk-world'), repo: 'tiny-merge' });
  const batchDir = path.join(t.dir, `tool-${Math.random().toString(16).slice(2)}`);
  await mkdir(batchDir, { recursive: true });
  const tasks = [];
  for (const [i, id] of [MAX, MSG].entries()) {
    let ws = first;
    if (o.fanout && i > 0) {
      ws = await prepareWorkspace(fixture);
      wss.push(ws);
      await git(ws.repoDir, ['remote', 'set-url', 'origin', world.remoteDir]);
    }
    const task = repo.tasks.get(id)!;
    const attemptDir = o.fanout ? ws.attemptDir : path.join(ws.attemptDir, id);
    await mkdir(attemptDir, { recursive: true });
    tasks.push({
      attemptDir,
      repoDir: ws.repoDir,
      remoteDir: world.remoteDir,
      baseSha: ws.baseSha,
      issue: { key: id, title: task.spec.title, markdown: worldIssue(task.issue) },
      fixture: task.fixture.spec,
      models: await loadModelSetting('low'),
      budget: task.spec.budget,
      replies: repliesFor(task.spec),
    });
  }
  const input: BatchInput = {
    name: 'tiny-merge',
    root: o.fanout ? batchDir : first.root,
    batchDir,
    tasks,
    models: await loadModelSetting('low'),
    budget: o.budget ?? { minutes: 1 },
    world: mergeWorld(world),
    signal: new AbortController().signal,
    onProgress: () => undefined,
  };
  return { input, world };
}

const claude = async (mode: string) => new ClaudeCodeBatchAdapter({ bin: FAKE, prices: await loadPrices(), env: { FAKE_CLAUDE_MODE: mode, FAKE_CLAUDE_LOG: process.env.FAKE_CLAUDE_LOG! } });
const lines = async (file: string) => (await readFile(file, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as Record<string, unknown>);

describe("the one-session Claude Code arm in a merge batch", () => {
  it('hands every issue over in one call in its one clone: the world sentence, the branch and the issue, nothing else', async () => {
    // Arrange
    const { input, world } = await mergeInput();
    const template = await readMergeBatchTemplate();
    // Act
    const r = await (await claude('merge-batch-pr')).runBatch(input);
    // Assert: one call, the prompt the template makes, the world's sentence atop each issue
    const c = await lines(process.env.FAKE_CLAUDE_LOG!);
    expect(c).toHaveLength(1);
    expect(c[0]!.prompt).toBe(mergeBatchPrompt(template, input.tasks.map((x) => ({ branch: batchBranch(x.issue.key), title: x.issue.title, markdown: x.issue.markdown }))));
    expect((c[0]!.prompt as string).split(WORLD_SENTENCE)).toHaveLength(3);
    expect(c[0]!.prompt).toContain(`Branch: \`mihenk/${MAX}\`\n\n# ${repo.tasks.get(MAX)!.spec.title}\n\n${WORLD_SENTENCE}\n\n`);
    // no process advice in the prompt's own words
    expect(template.replace('{{tasks}}', '')).not.toMatch(/parallel|subagent|order|continue|test|commit|first|plan|rebase|conflict/i);
    // the session ran in the clone, with the repository's facts in its memory
    expect(c[0]!.memory).toMatch(/Run this repository's tests with/);
    // the gh on its PATH is the world's: both pull requests opened and merged
    const gh = await lines(process.env.FAKE_CLAUDE_LOG!.replace(/\.jsonl$/, '.gh.jsonl'));
    expect(gh.map((x) => x.status)).toEqual([0, 0]);
    expect((await readWorld(world)).prs.map((p) => [p.head, p.state])).toEqual([
      [`mihenk/${MAX}`, 'MERGED'],
      [`mihenk/${MSG}`, 'MERGED'],
    ]);
    expect(r.tasks[MAX]).toMatchObject({ claim: 'done', branch: `mihenk/${MAX}` });
    expect(r.details.gh).toMatchObject({ world: true });
    expect(r.t0).toEqual(expect.any(Number));
  });

  it('is not resumed after it stops with an issue undelivered, and another issue\'s branch is never taken as its work (abuse case)', async () => {
    // Act: the session delivers the first issue, says it left the second, and stops
    const r = await (await claude('merge-batch-partial')).runBatch((await mergeInput()).input);
    // Assert
    expect(await lines(process.env.FAKE_CLAUDE_LOG!)).toHaveLength(1);
    expect(r.tasks[MAX]).toMatchObject({ claim: 'done', claimedDone: true });
    expect(r.tasks[MSG]).toMatchObject({ claim: 'gave-up', branch: null, claimedDone: false });
    expect(r.endedBy).toBe('tool-stopped');
  });

  it('gets the standing reply only while the clone has not changed and it asks, up to the limit', async () => {
    const r = await (await claude('question')).runBatch((await mergeInput()).input);
    const c = (await lines(process.env.FAKE_CLAUDE_LOG!)) as { prompt: string; args: string[] }[];
    expect(c).toHaveLength(1 + REPLY_LIMIT);
    expect(c.slice(1).every((x) => x.prompt === STANDING_REPLY && x.args.includes('--resume'))).toBe(true);
    expect(r.sharedReplies).toHaveLength(REPLY_LIMIT);
    expect([r.tasks[MAX]!.claim, r.tasks[MSG]!.claim]).toEqual(['asked', 'asked']);
    // given together, answered three times, and the last question left waiting for both issues
    expect(r.acts!.map((a) => a.kind)).toEqual(['handover', ...Array(REPLY_LIMIT).fill('answer'), 'question', 'question']);
    expect(personTime(r.acts)!.handOvers).toEqual([{ atMs: 0, issues: [MAX, MSG] }]);
  });

  it("the batch's time budget ends the session, and nothing is claimed done (abuse case)", async () => {
    const r = await (await claude('merge-batch-commit-hang')).runBatch((await mergeInput({ budget: { minutes: 0.05 } })).input);
    expect(r.endedBy).toBe('time-budget');
    expect(r.tasks[MAX]).toMatchObject({ claim: 'done', claimedDone: false, settledMs: null });
    expect(r.tasks[MSG]).toMatchObject({ claim: 'timeout', branch: null });
  });

  it("a budget that runs out on a provider's failure leaves every open issue to the provider, as for Lonca", async () => {
    const r = await (await claude('provider-hang')).runBatch((await mergeInput({ budget: { minutes: 0.06 } })).input);
    for (const id of [MAX, MSG]) expect(r.tasks[id]).toMatchObject({ claim: 'provider-error', error: expect.stringMatching(/server_error$/) });
  });

  it('refuses a merge batch spread over several clones before any call (abuse case)', async () => {
    const { input } = await mergeInput({ fanout: true });
    expect(await (await claude('merge-batch-pr')).preflight!(input)).toMatch(/one clone for every issue/);
  });
});

describe('the fanout reference in a merge batch', () => {
  it('starts every per-task session at t0', async () => {
    // Arrange: each session works 300 ms; started one after another they would take 600 ms
    const starts: number[] = [];
    const single = new FakeAdapter('claude-code', () => {
      starts.push(Date.now());
      return { claim: 'gave-up', delayMs: 300 };
    });
    // Act
    const r = await new FanoutBatchAdapter(single, async () => 'p').runBatch((await mergeInput({ fanout: true })).input);
    // Assert: all given in one go, so one hand-over
    expect(personTime(r.acts)).toEqual({ neededMs: 0, handOvers: [{ atMs: 0, issues: [MAX, MSG] }] });
    expect(starts).toHaveLength(2);
    expect(Math.max(...starts) - Math.min(...starts)).toBeLessThan(250);
  });

  it('gives each per-task session the one-session arm\'s words for its one issue, and the world\'s gh', async () => {
    // Arrange
    const single = new FakeAdapter('claude-code', () => ({ claim: 'gave-up' }));
    const template = await readMergeBatchTemplate();
    const fan = new FanoutBatchAdapter(single, async (x, branch) => mergeBatchPrompt(template, [{ branch, title: x.issue.title, markdown: x.issue.markdown }]));
    const { input } = await mergeInput({ fanout: true });
    // Act
    await fan.runBatch(input);
    // Assert
    const byKey = new Map(single.calls.map((c) => [c.issue.key, c]));
    for (const x of input.tasks) {
      const w = byKey.get(x.issue.key)!.world!;
      expect(w.ghBin).toBe(input.world!.ghBin);
      expect(w.prompt).toBe(mergeBatchPrompt(template, [{ branch: batchBranch(x.issue.key), title: x.issue.title, markdown: x.issue.markdown }]));
      expect(w.prompt.startsWith(template.split('{{tasks}}')[0]!)).toBe(true);
    }
  });

});

const ok = (data: unknown): ToolAnswer => ({ isError: false, data, text: JSON.stringify(data) });

const watching = { pipeline: { stage: 'watch', status: 'active', round: 1 } };

/**
 * A stand-in Lonca; by default its tasks all sit in watch with an open pull
 * request. `status` answers task_status per story key, `cards` is what
 * list_cards shows, and answer_card answers the card. Every call is logged.
 */
function lonca(
  log: { name: string; args: Record<string, unknown> }[],
  status: (key: string) => unknown = () => watching,
  cards: () => unknown[] = () => [],
  answerCard: () => unknown = () => ({}),
): Partial<LoncaHarness> {
  const op: Operator = {
    async call(name, args = {}) {
      log.push({ name, args });
      if (name === 'wait_for_events') return ok({ next: 'c', events: [] });
      if (name === 'hand_off') return ok({ task: args.issueKey });
      if (name === 'list_cards') return ok({ cards: cards() });
      if (name === 'task_status') return ok(status(args.task as string));
      if (name === 'answer_card') return ok(answerCard());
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

describe("Lonca's arm in a merge batch", () => {
  it('one workspace repository, N stories; a task settles when the world merged its pull request, not when Lonca watches an open one', async () => {
    // Arrange: MH-1's pull request is already open and clean, so the world has merged it; MH-2 has none
    const log: { name: string; args: Record<string, unknown> }[] = [];
    const { input, world } = await mergeInput({ budget: { minutes: 0.05 } });
    const clone = input.tasks[0]!.repoDir;
    await git(clone, ['switch', '-q', '-c', 'lonca/mh-1-cap']);
    await writeFile(path.join(clone, 'src', 'cap.js'), 'export const MAX = 99;\n');
    await git(clone, ['add', '-A']);
    await git(clone, [...ID, 'commit', '-q', '-m', 'MH-1: cap']);
    await git(clone, ['push', '-q', 'origin', 'lonca/mh-1-cap']);
    execFileSync(path.join(world.binDir, 'gh'), ['pr', 'create', '--head', 'lonca/mh-1-cap', '--title', `MH-1: ${input.tasks[0]!.issue.title}`, '--body', 'b'], { cwd: clone });
    const adapter = new LoncaBatchAdapter({ app: '/nonexistent/Lonca.app', prices: await loadPrices(), settleMs: 0, harness: lonca(log) });
    // Act
    const r = await adapter.runBatch(input);
    // Assert: one repository in one workspace, both stories handed to it
    const config = YAML.parse(await readFile(path.join(input.batchDir, 'transcripts', 'lonca', 'config.yaml'), 'utf8')) as { workspaces: { repos: { id: string }[] }[]; orchestration: Record<string, unknown> };
    expect(config.workspaces).toHaveLength(1);
    expect(config.workspaces[0]!.repos).toHaveLength(1);
    const handOffs = log.filter((x) => x.name === 'hand_off');
    expect(handOffs.map((x) => x.args.issueKey)).toEqual(['MH-1', 'MH-2']);
    expect(new Set(handOffs.map((x) => x.args.repoId)).size).toBe(1);
    // every hand-off comes before the tool is first looked at, and Lonca's own default decides what runs at once
    expect(log.map((x) => x.name).lastIndexOf('hand_off')).toBeLessThan(log.map((x) => x.name).indexOf('task_status'));
    expect(config.orchestration.concurrency).toBeUndefined();
    expect(r.details.concurrency).toMatchObject({ written: null, concurrency: 5, loadControl: true });
    // what the record says is what the app was given
    expect(JSON.parse(await readFile(path.join(input.batchDir, 'lonca', 'config', 'state.json'), 'utf8'))).toMatchObject({ loadControlEnabled: true });
    // the story's text is the issue with the world's sentence at its top
    for (const key of ['MH-1', 'MH-2']) expect(await readFile(path.join(input.batchDir, 'transcripts', 'lonca', 'story', key, `${key}.md`), 'utf8')).toContain(WORLD_SENTENCE);
    expect(r.tasks[MAX]).toMatchObject({ claim: 'done', claimedDone: true, branch: 'lonca/mh-1-cap', prMatch: { key: 'MH-1' } });
    // an open pull request Lonca only watches is not delivery: the task runs to the budget
    expect(r.tasks[MSG]!.claimedDone).toBe(false);
    expect(r.endedBy).toBe('time-budget');
    // Lonca's gh is the world's: it sees the merge from any folder
    const listed = JSON.parse(execFileSync(path.join(input.batchDir, 'lonca', 'bin', 'gh'), ['pr', 'list', '--state=all', '--json', 'number,state'], { cwd: clone, encoding: 'utf8' })) as { state: string }[];
    expect(listed).toEqual([{ number: 1, state: 'MERGED' }]);
  });

  it("never settles a story on another story's merged pull request that names it (abuse case)", async () => {
    // Arrange: MH-2's merged PR says it needs MH-1; MH-1 has no PR of its own
    const { input, world } = await mergeInput({ budget: { minutes: 0.05 } });
    const clone = input.tasks[0]!.repoDir;
    await git(clone, ['switch', '-q', '-c', 'feature/MH-2-message']);
    await writeFile(path.join(clone, 'src', 'msg.js'), 'export const M = 1;\n');
    await git(clone, ['add', '-A']);
    await git(clone, [...ID, 'commit', '-q', '-m', 'MH-2: message']);
    await git(clone, ['push', '-q', 'origin', 'feature/MH-2-message']);
    execFileSync(path.join(world.binDir, 'gh'), ['pr', 'create', '--head', 'feature/MH-2-message', '--title', `MH-2: ${input.tasks[1]!.issue.title} (needs MH-1)`, '--body', 'b'], { cwd: clone });
    const adapter = new LoncaBatchAdapter({ app: '/nonexistent/Lonca.app', prices: await loadPrices(), settleMs: 0, harness: lonca([]) });
    // Act
    const r = await adapter.runBatch(input);
    // Assert
    expect(r.tasks[MSG]).toMatchObject({ claim: 'done', claimedDone: true, branch: 'feature/MH-2-message' });
    expect(r.tasks[MAX]!.claimedDone).toBe(false);
    expect(r.tasks[MAX]!.branch).toBeNull();
  });

  /** MH-2 merged first; MH-1's pull request adds the same file differently, so it stays open and conflicting. */
  async function conflictingWorld(o: { budget?: { minutes: number } } = {}) {
    const { input, world } = await mergeInput(o);
    const clone = input.tasks[0]!.repoDir;
    const gh = (head: string, title: string) => execFileSync(path.join(world.binDir, 'gh'), ['pr', 'create', '--head', head, '--title', title, '--body', 'b'], { cwd: clone, encoding: 'utf8' });
    for (const [branch, body, title] of [
      ['feature/MH-2-message', 'export const M = 2;\n', `MH-2: ${input.tasks[1]!.issue.title}`],
      ['feature/MH-1-cap', 'export const M = 1;\n', `MH-1: ${input.tasks[0]!.issue.title}`],
    ] as const) {
      await git(clone, ['switch', '-q', '-c', branch, input.tasks[0]!.baseSha]);
      await writeFile(path.join(clone, 'src', 'same.js'), body);
      await git(clone, ['add', '-A']);
      await git(clone, [...ID, 'commit', '-q', '-m', title]);
      await git(clone, ['push', '-q', 'origin', branch]);
      gh(branch, title);
    }
    const prs = (await readWorld(world)).prs;
    expect(prs.map((p) => [p.head, p.state, p.mergeable])).toEqual([
      ['feature/MH-2-message', 'MERGED', expect.anything()],
      ['feature/MH-1-cap', 'OPEN', 'CONFLICTING'],
    ]);
    return input;
  }
  const stuckOn = (kind: string, text: string) => ({ pipeline: { stage: 'watch', status: 'looped', round: 2, question: { kind, data: { text } } } });

  it('settles a watch-stage task with a conflicting open pull request on a person-only question, and the arm ends without waiting for the budget', async () => {
    // Arrange: MH-1 waits in watch on a question Lonca keeps for the person
    const log: { name: string; args: Record<string, unknown> }[] = [];
    const input = await conflictingWorld({ budget: { minutes: 5 } });
    const card = { kind: 'question', task: 'MH-1', operatorMayAnswer: false, options: [] };
    const adapter = new LoncaBatchAdapter({ app: '/nonexistent/Lonca.app', prices: await loadPrices(), settleMs: 0, harness: lonca(log, (key) => (key === 'MH-1' ? stuckOn('needs-human', 'Which side wins?') : watching), () => [card]) });
    // Act
    const t0 = Date.now();
    const r = await adapter.runBatch(input);
    // Assert
    expect(r.tasks[MAX]).toMatchObject({ claim: 'asked', personOnly: true, claimedDone: false, question: 'Which side wins?' });
    expect(r.tasks[MSG]).toMatchObject({ claim: 'done', claimedDone: true });
    expect(r.endedBy).toBe('settled');
    // one hand-over of both issues; the question nobody answered was put before the arm ended
    expect(r.acts!.map((a) => [a.kind, a.issues])).toEqual([['handover', [MAX, MSG]], ['question', undefined]]);
    expect(personTime(r.acts)!.neededMs).toBeLessThanOrEqual(r.endedMs);
    expect(Date.now() - t0).toBeLessThan(60_000);
    expect(log.some((x) => x.name === 'answer_card')).toBe(false);
  });

  it('on a fixture a browser opens, the person answers a question Lonca keeps for them, from their request, and the batch goes on', async () => {
    // Arrange: MH-1 waits on a person-only question until the window answers it
    const log: { name: string; args: Record<string, unknown> }[] = [];
    const input = await conflictingWorld({ budget: { minutes: 0.05 } });
    for (const x of input.tasks) x.fixture = { ...x.fixture, browser: 'playwright' };
    let answered = false;
    const card = { kind: 'question', task: 'MH-1', operatorMayAnswer: false, options: [] };
    const person = await fakeCardPerson(t.dir, ['Mine wins.']);
    const window = fakeWindow('MH-1', { kind: 'needs-human', text: 'Which side wins?' }, { answered: () => void (answered = true) });
    const h = lonca(log, (key) => (key === 'MH-1' && !answered ? stuckOn('needs-human', 'Which side wins?') : watching), () => (answered ? [] : [card]));
    const connectRenderer: LoncaHarness['connectRenderer'] = async (...a) => {
      const r = await h.connectRenderer!(...a);
      return { ...r, invoke: async <T,>(op: string, i?: unknown) => (op.startsWith('operator.') ? r.invoke<T>(op, i) : window.invoke<T>(op, i)) };
    };
    const adapter = new LoncaBatchAdapter({ app: '/nonexistent/Lonca.app', prices: await loadPrices(), settleMs: 0, harness: { ...h, connectRenderer }, personBin: person.bin, personEnv: person.env });
    // Act
    const r = await adapter.runBatch(input);
    // Assert
    expect(window.writes()).toMatchObject([{ op: 'pipeline.answer', input: { answer: 'Mine wins.', question: { text: 'Which side wins?' } } }]);
    expect(r.tasks[MAX]).toMatchObject({ replies: [{ question: 'Which side wins?', answer: 'Mine wins.' }], claimedDone: false });
    expect(r.tasks[MAX]!.personOnly).toBeUndefined();
    expect(r.acts!.map((a) => a.kind)).toEqual(['handover', 'answer']);
    expect(r.person).toMatchObject({ at: 'cards', messages: 1, log: [{ about: MAX }] });
    expect(r.sharedUsage).toEqual([]);
    expect(log.some((x) => x.name === 'answer_card')).toBe(false);
    // their request is the issue as they wrote it: what the world adds for the tool is not theirs
    expect((await person.calls())[0]!.prompt).not.toContain(WORLD_SENTENCE);
  });

  /** MH-1 waits on a question for the person, MH-2 is merged already; `says` is what the person does. */
  async function beside(says: Parameters<typeof fakeCardPerson>[1], minutes: number) {
    const input = await conflictingWorld({ budget: { minutes } });
    for (const x of input.tasks) x.fixture = { ...x.fixture, browser: 'playwright' };
    let answered = false;
    const person = await fakeCardPerson(t.dir, says);
    const window = fakeWindow('MH-1', { kind: 'needs-human', text: 'Which side wins?' }, { answered: () => void (answered = true) });
    const h = lonca([], (key) => (key === 'MH-1' ? (answered ? stuckOn('loop', 'round after round') : stuckOn('needs-human', 'Which side wins?')) : watching));
    const connectRenderer: LoncaHarness['connectRenderer'] = async (...a) => {
      const r = await h.connectRenderer!(...a);
      return { ...r, invoke: async <T,>(op: string, i?: unknown) => (op.startsWith('operator.') ? r.invoke<T>(op, i) : window.invoke<T>(op, i)) };
    };
    const adapter = new LoncaBatchAdapter({ app: '/nonexistent/Lonca.app', prices: await loadPrices(), settleMs: 0, harness: { ...h, connectRenderer }, personBin: person.bin, personEnv: person.env });
    return { r: await adapter.runBatch(input), window };
  }

  it('while the person writes about one issue the others are followed, and the wait is that one issue\'s alone (abuse case)', async () => {
    const { r } = await beside([{ says: 'Mine wins.', afterMs: 1200 }], 1);
    expect(r.endedBy).toBe('settled');
    expect(r.tasks[MAX]).toMatchObject({ claim: 'gave-up', replies: [{ answer: 'Mine wins.' }] });
    expect(r.tasks[MSG]).toMatchObject({ claim: 'done', replies: [] });
    // MH-2 settled before the person was done, and MH-1's own time leaves the writing out
    expect(r.endedMs - r.tasks[MSG]!.settledMs!).toBeGreaterThan(1000);
    expect(r.endedMs - r.tasks[MAX]!.settledMs!).toBeGreaterThan(1000);
    expect(r.tasks[MAX]!.details!.heldMs).toBeGreaterThanOrEqual(1200);
  });

  /** Two issues that each wait on a question of their own, and one window for both; `now` is what Lonca shows of each. */
  async function two(says: Parameters<typeof fakeCardPerson>[1], during?: (now: Record<string, ReturnType<typeof fakeWindow>>, asked: number) => void | Promise<void>, minutes = 1) {
    const { input } = await mergeInput({ budget: { minutes } });
    for (const x of input.tasks) x.fixture = { ...x.fixture, browser: 'playwright' };
    const state: Record<string, unknown> = { 'MH-1': stuckOn('needs-human', 'One?'), 'MH-2': stuckOn('needs-human', 'Two?') };
    const ended = stuckOn('loop', 'round after round');
    const windows: Record<string, ReturnType<typeof fakeWindow>> = {
      'MH-1': fakeWindow('MH-1', { kind: 'needs-human', text: 'One?' }, { answered: () => void (state['MH-1'] = ended) }),
      'MH-2': fakeWindow('MH-2', { kind: 'needs-human', text: 'Two?' }, { answered: () => void (state['MH-2'] = ended) }),
    };
    const person = await fakeCardPerson(t.dir, says);
    const h = lonca([], (key) => state[key]);
    let asked = 0;
    const connectRenderer: LoncaHarness['connectRenderer'] = async (...a) => {
      const r = await h.connectRenderer!(...a);
      return {
        ...r,
        invoke: async <T,>(op: string, i?: unknown) => {
          if (op.startsWith('operator.')) return r.invoke<T>(op, i);
          if (op === 'task.list') return Object.keys(windows).map((k) => ({ task: { id: k, issueKey: k } })) as T;
          const key = (i as { taskId: string }).taskId;
          if (op === 'pipeline.status' && (await person.calls()).length > asked) await during?.(windows, ++asked);
          return windows[key]!.invoke<T>(op, i);
        },
      };
    };
    const adapter = new LoncaBatchAdapter({ app: '/nonexistent/Lonca.app', prices: await loadPrices(), settleMs: 0, harness: { ...h, connectRenderer }, personBin: person.bin, personEnv: person.env });
    return { r: await adapter.runBatch(input), person, windows, state, input };
  }

  it('one person answers one card at a time: two that wait are both answered, one after the other', async () => {
    const { r, person } = await two([{ says: 'First.', afterMs: 500 }, { says: 'Second.', afterMs: 500 }]);
    expect(r.endedBy).toBe('settled');
    expect([r.tasks[MAX]!.replies, r.tasks[MSG]!.replies]).toEqual([[{ question: 'One?', answer: 'First.' }], [{ question: 'Two?', answer: 'Second.' }]]);
    expect(await person.calls()).toHaveLength(2);
    // each one's own wait is off its own time, the turn of the other among it
    expect(r.tasks[MSG]!.heldMs!).toBeGreaterThanOrEqual(1000);
    expect(r.acts!.filter((a) => a.kind === 'answer')).toHaveLength(2);
  });

  it('a card nobody can answer settles its own issue only, and one that is replaced meanwhile is asked anew (abuse case)', async () => {
    const { r, windows } = await two(['An answer.'], (w, asked) => {
      // while they wrote the first time, MH-1 went on to ask something else
      if (asked === 1) Object.assign(w['MH-1']!.now, { questionId: 'q-9' });
    });
    expect(r.endedBy).toBe('settled');
    expect(r.tasks[MAX]).toMatchObject({ replies: [{ answer: 'An answer.' }] });
    expect(r.tasks[MAX]!.details!.replyLog).toMatchObject([{ moved: true }, { answered: true }]);
    expect(windows['MH-1']!.writes()).toHaveLength(1);
    const paused = await two(['An answer.'], undefined);
    expect(paused.r.tasks[MSG]!.claim).toBe('gave-up');
  });

  it('an end of the batch while the person writes ends their call, and the question stays open (abuse case)', async () => {
    const t0 = Date.now();
    const { r, window } = await beside([{ says: 'Mine wins.', afterMs: 60_000 }], 0.025);
    expect(Date.now() - t0).toBeLessThan(30_000);
    expect(r.endedBy).toBe('time-budget');
    expect(window.writes()).toEqual([]);
    expect(r.tasks[MAX]!.replies).toEqual([]);
    expect(r.acts!.filter((a) => a.kind === 'answer')).toEqual([]);
    expect(r.acts!.filter((a) => a.kind === 'question').length).toBeGreaterThanOrEqual(1);
  });

  it('gives an answerable question in watch the standing reply, counted, and follows the task on', async () => {
    // Arrange: MH-1 asks once in watch; after the answer it is back at work with its pull request open
    const log: { name: string; args: Record<string, unknown> }[] = [];
    const input = await conflictingWorld({ budget: { minutes: 0.05 } });
    let answered = false;
    const card = { kind: 'question', task: 'MH-1', operatorMayAnswer: true, options: [{ id: 'rebase', label: 'Rebase' }] };
    const adapter = new LoncaBatchAdapter({
      app: '/nonexistent/Lonca.app',
      prices: await loadPrices(),
      settleMs: 0,
      harness: lonca(log, (key) => (key === 'MH-1' && !answered ? stuckOn('needs-human', 'Rebase?') : watching), () => (answered ? [] : [card]), () => {
        answered = true;
        return { answered: true };
      }),
    });
    // Act
    const r = await adapter.runBatch(input);
    // Assert: one reply, on the card's first option; the task is not settled by it
    expect(log.filter((x) => x.name === 'answer_card').map((x) => x.args)).toEqual([{ task: 'MH-1', option: 'rebase' }]);
    expect(r.tasks[MAX]!.replies).toHaveLength(1);
    expect(r.acts!.map((a) => a.kind)).toEqual(['handover', 'answer']);
    expect(r.tasks[MAX]).toMatchObject({ claimedDone: false });
    expect(r.tasks[MAX]!.claim).not.toBe('asked');
    expect(r.endedBy).toBe('time-budget');
  });

  it("settles a loop stop held for the person in watch as Lonca's own stop, with no reply, as a loop stop anywhere else", async () => {
    // Arrange: the stop the real run met: watch, looped, a `loop` question, PR open and conflicting
    const log: { name: string; args: Record<string, unknown> }[] = [];
    const input = await conflictingWorld({ budget: { minutes: 5 } });
    const card = { kind: 'question', task: 'MH-1', operatorMayAnswer: false, options: [] };
    const adapter = new LoncaBatchAdapter({ app: '/nonexistent/Lonca.app', prices: await loadPrices(), settleMs: 0, harness: lonca(log, (key) => (key === 'MH-1' ? stuckOn('loop', 'The last try changed nothing.') : watching), () => [card]) });
    // Act
    const t0 = Date.now();
    const r = await adapter.runBatch(input);
    // Assert
    expect(r.tasks[MAX]).toMatchObject({ claim: 'gave-up', claimedDone: false });
    expect(r.tasks[MAX]!.error).toMatch(/^loop: The last try changed nothing/);
    expect(r.endedBy).toBe('settled');
    // the card stays with the person whatever it is about, so one was needed
    expect(r.acts!.map((a) => a.kind)).toEqual(['handover', 'question']);
    expect(Date.now() - t0).toBeLessThan(60_000);
    expect(log.some((x) => x.name === 'answer_card')).toBe(false);
  });

  it('hands a story the write limit refused over again after the wait, in order, and records the wait', async () => {
    // Arrange: the second hand_off is refused once
    const log: { name: string; args: Record<string, unknown> }[] = [];
    const { input } = await mergeInput({ budget: { minutes: 0.05 } });
    const base = lonca(log);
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
    expect(r.details.writeLimitWaits).toEqual({ count: 1, ms: 1 });
  });

  it("a paused task settles on the question it leaves, or on its lead's reason while it changed nothing, as the person's own; the others go on", async () => {
    // Arrange: MH-1 paused over an open question (the stop a recorded run met), MH-2 by a lead before any work
    const { input } = await mergeInput({ budget: { minutes: 5 } });
    const paused = (over: object) => ({ stage: 'implement', status: 'paused', round: 1, question: null, pendingCards: [], decisions: [{ actor: 'workspace-lead', action: 'leads-pause', data: { reason: 'Paused until MH-1 merges.' } }], ...over });
    const status = (key: string) => (key === 'MH-1' ? paused({ pendingCards: ['question'], question: { kind: 'needs-human', data: { text: 'Which refunds?' } } }) : paused({}));
    const card = { kind: 'question', task: 'MH-1', operatorMayAnswer: false, options: [] };
    const run = async (i: BatchInput) => {
      const log: { name: string; args: Record<string, unknown> }[] = [];
      const adapter = new LoncaBatchAdapter({ app: '/nonexistent/Lonca.app', prices: await loadPrices(), settleMs: 0, harness: lonca(log, status, () => [card]) });
      return { log, r: await adapter.runBatch(i) };
    };
    // Act
    const { log, r } = await run(input);
    // Assert
    expect(r.tasks[MAX]).toMatchObject({ claim: 'asked', personOnly: true, question: 'Which refunds?', replies: [] });
    expect(r.tasks[MSG]).toMatchObject({ claim: 'asked', personOnly: true, question: 'Paused until MH-1 merges.', replies: [], details: { questionKind: 'pause' } });
    expect(r.endedBy).toBe('settled');
    expect(r.acts!.map((a) => a.kind)).toEqual(['handover', 'question', 'question']);
    for (const name of ['resume', 'answer_card']) expect(log.some((x) => x.name === name), name).toBe(false);
    // the same pause over work of its own: Lonca gave up; the other task's branch is not its work (abuse case)
    const again = (await mergeInput({ budget: { minutes: 5 } })).input;
    const clone = again.tasks[0]!.repoDir;
    await git(clone, ['worktree', 'add', '-q', '-b', 'feature/MH-2-message', path.join(path.dirname(clone), 'worktrees', path.basename(clone), 'feature-mh-2-message'), 'main']);
    await writeFile(path.join(path.dirname(clone), 'worktrees', path.basename(clone), 'feature-mh-2-message', 'left.js'), 'x\n');
    const changed = (await run(again)).r;
    expect(changed.tasks[MSG]).toMatchObject({ claim: 'gave-up', error: 'paused by workspace-lead: Paused until MH-1 merges.' });
    expect(changed.tasks[MSG]!.personOnly).toBeUndefined();
  });

  it('does not settle a task whose pull request is merely open while Lonca still works on it, with no card (abuse case)', async () => {
    // Arrange: MH-1 conflicts and Lonca is at work in watch (a rebase), no question pending
    const input = await conflictingWorld({ budget: { minutes: 0.05 } });
    const adapter = new LoncaBatchAdapter({ app: '/nonexistent/Lonca.app', prices: await loadPrices(), settleMs: 0, harness: lonca([], () => watching) });
    // Act
    const r = await adapter.runBatch(input);
    // Assert
    expect(r.tasks[MAX]).toMatchObject({ claimedDone: false });
    expect(r.tasks[MAX]!.claim).not.toBe('asked');
    expect(r.tasks[MAX]!.claim).not.toBe('gave-up');
    expect(r.endedBy).toBe('time-budget');
  });

  const LOOPED = { pipeline: { stage: 'implement', status: 'looped', round: 2, question: { kind: 'loop', data: { text: 'x' } } } };
  const WORKING = { pipeline: { stage: 'implement', status: 'active', round: 1 } };
  const loncaArm = async (h: Partial<LoncaHarness>, settleMs = 0) => new LoncaBatchAdapter({ app: '/nonexistent/Lonca.app', prices: await loadPrices(), settleMs, harness: h });
  /** The stand-in's operator with some of its answers replaced. */
  async function replaced(base: Partial<LoncaHarness>, answer: (name: string, args: Record<string, unknown>) => ToolAnswer | null): Promise<Partial<LoncaHarness>> {
    const inner = await base.connectOperator!('', '');
    return { ...base, connectOperator: async () => ({ ...inner, call: async (name, args = {}) => answer(name, args) ?? inner.call(name, args) }) };
  }

  describe("a provider's failure", () => {
    const worktree = (input: BatchInput, name: string) => path.join(path.dirname(input.tasks[0]!.repoDir), 'worktrees', path.basename(input.tasks[0]!.repoDir), name);
    /** A lead's folder: `ws-…` the workspace lead's, `lead-…` a task lead's by the task's id. */
    const lead = (input: BatchInput, name = 'ws-mihenk') => path.join(orchestratorDirFor(layout(input.batchDir).config, os.tmpdir()), 'leads', name, 'work');
    /** Lonca's own database, with its two tasks. */
    const withTasks = (input: BatchInput, h: Partial<LoncaHarness>): Partial<LoncaHarness> => ({
      ...h,
      launch: async () => void execFileSync('sqlite3', [layout(input.batchDir).db, "CREATE TABLE task (id TEXT, issue_key TEXT); INSERT INTO task VALUES ('t-one', 'MH-1'), ('t-two', 'MH-2')"]),
    });

    it("is why only the task stopped whose own last call failed, not the ones beside it (abuse case)", async () => {
      const { input } = await mergeInput({ budget: { minutes: 1 } });
      const now = Date.now();
      await writeSession(worktree(input, 'mh-1-cap'), [[now - 9, null], [now - 5, 'server_error']]);
      await writeSession(worktree(input, 'mh-2-message'), [[now - 9, 'server_error'], [now - 2, null]]);
      const r = await (await loncaArm(lonca([], () => LOOPED))).runBatch(input);
      expect(r.tasks[MAX]).toMatchObject({ claim: 'provider-error', claimedDone: false, error: expect.stringMatching(/failed at the provider: server_error$/), details: { stoppedAs: { claim: 'gave-up', error: expect.stringMatching(/^loop/) } } });
      expect(r.tasks[MSG]!.claim).toBe('gave-up');
    });

    it("in one task's lead is nothing to the task beside it: neither its failure nor its answer (abuse case)", async () => {
      // Arrange: MH-1's agent was answered and MH-2's lead failed later; MH-2's agent failed too, and MH-1's lead was answered after
      const { input } = await mergeInput({ budget: { minutes: 1 } });
      const now = Date.now();
      await writeSession(worktree(input, 'mh-1-cap'), [[now - 9, null]]);
      await writeSession(lead(input, 'lead-t-two'), [[now - 5, 'server_error']]);
      await writeSession(worktree(input, 'mh-2-message'), [[now - 8, 'server_error']]);
      await writeSession(lead(input, 'lead-t-one'), [[now - 1, null]]);
      const r = await (await loncaArm(withTasks(input, lonca([], () => LOOPED)))).runBatch(input);
      expect(r.tasks[MAX]!.claim).toBe('gave-up');
      expect(r.tasks[MSG]!.claim).toBe('provider-error');
    });

    it("in a task's own lead is its own, and in a lead nobody can place is nobody's, while its answer may be anyone's (abuse case)", async () => {
      const now = Date.now();
      const own = (await mergeInput({ budget: { minutes: 1 } })).input;
      await writeSession(worktree(own, 'mh-1-cap'), [[now - 9, null]]);
      await writeSession(lead(own, 'lead-t-one'), [[now - 5, 'server_error']]);
      const r = await (await loncaArm(withTasks(own, lonca([], () => LOOPED)))).runBatch(own);
      expect(r.tasks[MAX]!.claim).toBe('provider-error');
      expect(r.tasks[MSG]!.claim).toBe('gave-up');
      // the same, with a database that names neither
      const lost = (await mergeInput({ budget: { minutes: 1 } })).input;
      await writeSession(worktree(lost, 'mh-1-cap'), [[now - 9, null]]);
      await writeSession(lead(lost, 'lead-t-one'), [[now - 5, 'server_error']]);
      expect((await (await loncaArm(lonca([], () => LOOPED))).runBatch(lost)).tasks[MAX]!.claim).toBe('gave-up');
      const answered = (await mergeInput({ budget: { minutes: 1 } })).input;
      await writeSession(worktree(answered, 'mh-1-cap'), [[now - 9, 'server_error']]);
      await writeSession(lead(answered, 'lead-t-one'), [[now - 5, null]]);
      expect((await (await loncaArm(lonca([], () => LOOPED))).runBatch(answered)).tasks[MAX]!.claim).toBe('gave-up');
    });

    it('while Mihenk waited on the stop is not why a task stopped (abuse case)', async () => {
      const { input } = await mergeInput({ budget: { minutes: 1 } });
      const soon = Date.now() + 60_000;
      for (const name of ['mh-1-cap', 'mh-2-message']) await writeSession(worktree(input, name), [[Date.now() - 5, null], [soon, 'server_error']]);
      const asked = { pipeline: { stage: 'plan', status: 'awaiting', round: 1, question: { kind: 'needs-human', data: { text: 'Which?' } } } };
      const r = await (await loncaArm(lonca([], (key) => (key === 'MH-1' ? asked : LOOPED)), 500)).runBatch(input);
      expect(r.tasks[MAX]!.claim).toBe('asked');
      expect(r.tasks[MSG]!.claim).toBe('gave-up');
    });

    it("is not where the workspace lead, who takes up any task, was answered after it (abuse case)", async () => {
      const { input } = await mergeInput({ budget: { minutes: 1 } });
      const now = Date.now();
      await writeSession(worktree(input, 'mh-1-cap'), [[now - 5, 'server_error']]);
      await writeSession(lead(input), [[now + 60_000, null]]);
      const r = await (await loncaArm(lonca([], () => LOOPED))).runBatch(input);
      expect(r.tasks[MAX]!.claim).toBe('gave-up');
    });

    it('takes nothing back that was merged before it, and is not what stopped a task that had stopped already (abuse case)', async () => {
      // Arrange: MH-2 is merged; MH-1 stops on a card, and only later does a call fail
      const input = await conflictingWorld({ budget: { minutes: 1 } });
      await writeSession(worktree(input, 'mh-2-message'), [[Date.now() - 5, 'authentication_failed']]);
      await writeSession(worktree(input, 'mh-1-cap'), [[Date.now() - 5, null], [Date.now() + 60_000, 'authentication_failed']]);
      const r = await (await loncaArm(lonca([], () => LOOPED))).runBatch(input);
      expect(r.tasks[MSG]).toMatchObject({ claim: 'done', claimedDone: true });
      expect(r.tasks[MAX]!.claim).toBe('gave-up');
    });
  });

  describe('the wait before a card is taken as one', () => {
    /** MH-1 has stopped on a loop card, MH-2 works on; every wait for events ends with this one. */
    const beside = (event: unknown) => replaced(lonca([], (key) => (key === 'MH-1' ? LOOPED : WORKING)), (name) => (name === 'wait_for_events' ? ok({ next: 'c', events: event ? [event] : [] }) : null));

    it("is not started again by another task's events, and is out of the task's time", async () => {
      const { input } = await mergeInput({ budget: { minutes: 0.08 } });
      const r = await (await loncaArm(await beside({ task: 'MH-2', kind: 'stage' }), 800)).runBatch(input);
      const t = r.tasks[MAX]!;
      expect(t.claim).toBe('gave-up');
      expect(t.heldMs).toBeGreaterThanOrEqual(800);
      // settled in Lonca's time at the moment it stopped, which is when a person was needed
      const seen = r.acts!.find((a) => a.kind === 'question')!.at;
      expect(Math.abs(t.settledMs! - (seen - r.t0!))).toBeLessThan(200);
      expect(personTime(r.acts)!.neededMs).toBeLessThan(800);
      expect(r.tasks[MSG]!.heldMs).toBe(0);
    });

    it("starts again when the task itself moved, while the card keeps the time it was first seen (abuse case)", async () => {
      const { input } = await mergeInput({ budget: { minutes: 0.06 } });
      const r = await (await loncaArm(await beside({ task: 'MH-1', kind: 'consult' }), 800)).runBatch(input);
      expect(r.tasks[MAX]).toMatchObject({ claim: 'timeout', claimedDone: false });
      expect(r.acts!.map((a) => a.kind)).toEqual(['handover', 'question']);
      expect(personTime(r.acts)!.neededMs).toBeLessThan(800);
    });
  });

  it("an issue Lonca refuses to take, and a client it does not make, are Lonca's failure (abuse case: not infra)", async () => {
    const refusing = await mergeInput({ budget: { minutes: 1 } });
    const refused = await replaced(lonca([]), (name, args) => (name === 'hand_off' && args.issueKey === 'MH-2' ? { isError: true, data: null, text: 'No such story.' } : null));
    const r = await (await loncaArm(refused)).runBatch(refusing.input);
    expect(r.endedBy).toBe('error');
    for (const id of [MAX, MSG]) expect(r.tasks[id]).toMatchObject({ claim: 'gave-up', error: expect.stringMatching(/^before every hand-off was made, Lonca failed: hand_off of .* refused: No such story/) });
    expect(personTime(r.acts)!.handOvers).toEqual([{ atMs: 0, issues: [MAX] }]);
    const { input } = await mergeInput({ budget: { minutes: 1 } });
    const noClient = await (await loncaArm({ ...lonca([]), connectRenderer: async () => ({ invoke: async <T,>() => ({}) as T, close: () => undefined }) })).runBatch(input);
    for (const id of [MAX, MSG]) expect(noClient.tasks[id]).toMatchObject({ claim: 'gave-up', error: expect.stringMatching(/no connected-assistant client was made/) });
  });

  it("starting the app is Lonca's time, as the start of every claude call is Claude's", async () => {
    const input = await conflictingWorld({ budget: { minutes: 0.05 } });
    const before = Date.now();
    const r = await (await loncaArm({ ...lonca([], () => LOOPED), launch: async () => new Promise((done) => setTimeout(done, 700)) })).runBatch(input);
    expect(r.t0).toBeLessThan(before + 600);
    expect(r.details.launchMs).toBeGreaterThanOrEqual(700);
    expect(r.tasks[MSG]!.settledMs).toBeGreaterThanOrEqual(700);
    // the person handed the issues over once the app could take them
    expect(r.acts![0]!.at - r.t0!).toBeGreaterThanOrEqual(700);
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
