import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { batchBranch } from '../src/adapters/batch-branches.js';
import { ClaudeCodeBatchAdapter, mergeBatchPrompt, readMergeBatchTemplate } from '../src/adapters/claude-code/batch.js';
import { FanoutBatchAdapter } from '../src/adapters/fanout.js';
import type { LoncaHarness } from '../src/adapters/lonca/adapter.js';
import { LoncaBatchAdapter } from '../src/adapters/lonca/batch.js';
import type { Operator, ToolAnswer } from '../src/adapters/lonca/mcp.js';
import type { BatchInput, MergeWorld } from '../src/adapters/types.js';
import { assignPrs, createWorld, readWorld, WORLD_SENTENCE, worldIssue, type World } from '../src/merge/world.js';
import { loadPrices } from '../src/models/prices.js';
import { loadModelSetting } from '../src/models/settings.js';
import { repliesFor } from '../src/runner/protocol.js';
import { loadTaskRepo } from '../src/tasks/loader.js';
import type { TaskRepo } from '../src/tasks/types.js';
import { git } from '../src/util/git.js';
import { prepareWorkspace, type Workspace } from '../src/workspace/prepare.js';
import { EXAMPLES, ROOT, tempDir } from './helpers/env.js';
import { FakeAdapter } from './helpers/fake-adapter.js';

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

  it('refuses a merge batch spread over several clones before any call (abuse case)', async () => {
    const { input } = await mergeInput({ fanout: true });
    expect(await (await claude('merge-batch-pr')).preflight!(input)).toMatch(/one clone for every issue/);
  });
});

describe('the fanout reference in a merge batch', () => {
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

  it('refuses a merge batch it has no words for (abuse case)', async () => {
    const { input } = await mergeInput({ fanout: true });
    await expect(new FanoutBatchAdapter(new FakeAdapter('claude-code', () => ({ claim: 'gave-up' }))).runBatch(input)).rejects.toThrow(/no merge prompt/);
  });
});

const ok = (data: unknown): ToolAnswer => ({ isError: false, data, text: JSON.stringify(data) });

/** A stand-in Lonca whose tasks all sit in watch with an open pull request; every operator call is logged. */
function lonca(log: { name: string; args: Record<string, unknown> }[]): Partial<LoncaHarness> {
  const op: Operator = {
    async call(name, args = {}) {
      log.push({ name, args });
      if (name === 'wait_for_events') return ok({ next: 'c', events: [] });
      if (name === 'hand_off') return ok({ task: args.issueKey });
      if (name === 'list_cards') return ok({ cards: [] });
      if (name === 'task_status') return ok({ pipeline: { stage: 'watch', status: 'active', round: 1 } });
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
    const config = YAML.parse(await readFile(path.join(input.batchDir, 'transcripts', 'lonca', 'config.yaml'), 'utf8')) as { workspaces: { repos: { id: string }[] }[] };
    expect(config.workspaces).toHaveLength(1);
    expect(config.workspaces[0]!.repos).toHaveLength(1);
    const handOffs = log.filter((x) => x.name === 'hand_off');
    expect(handOffs.map((x) => x.args.issueKey)).toEqual(['MH-1', 'MH-2']);
    expect(new Set(handOffs.map((x) => x.args.repoId)).size).toBe(1);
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
});
