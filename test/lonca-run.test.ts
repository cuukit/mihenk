import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { LoncaAdapter, type LoncaHarness } from '../src/adapters/lonca/adapter.js';
import type { Operator, ToolAnswer } from '../src/adapters/lonca/mcp.js';
import { projectDirName } from '../src/adapters/lonca/paths.js';
import type { AttemptInput } from '../src/adapters/types.js';
import { loadPrices } from '../src/models/prices.js';
import { loadModelSetting } from '../src/models/settings.js';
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

async function attempt(make: (w: Workspace) => Partial<LoncaHarness>, over: Partial<AttemptInput> = {}, opts: { budgetCheckMs?: number } = {}) {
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
    signal: new AbortController().signal,
    onProgress: () => undefined,
    ...over,
  });
  return { result, ws };
}

describe('the Lonca adapter after the launch', () => {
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
