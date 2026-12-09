import { chmod, readFile, readdir } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code/adapter.js';
import type { AttemptInput } from '../src/adapters/types.js';
import { loadPrices } from '../src/models/prices.js';
import { loadModelSetting } from '../src/models/settings.js';
import { loadTaskRepo } from '../src/tasks/loader.js';
import type { TaskRepo } from '../src/tasks/types.js';
import { prepareWorkspace, type Workspace } from '../src/workspace/prepare.js';
import { EXAMPLES, ROOT, tempDir } from './helpers/env.js';

const FAKE = path.join(ROOT, 'test', 'fixtures', 'fake-claude.mjs');

let repo: TaskRepo;
let t: Awaited<ReturnType<typeof tempDir>>;
let ws: Workspace | undefined;
const saved = { ...process.env };

beforeAll(async () => {
  await chmod(FAKE, 0o755);
  repo = await loadTaskRepo(EXAMPLES);
  t = await tempDir('claude');
  process.env.CLAUDE_CONFIG_DIR = path.join(t.dir, 'claude-config');
  process.env.FAKE_CLAUDE_LOG = path.join(t.dir, 'calls.jsonl');
});
afterEach(async () => {
  await ws?.cleanup();
  ws = undefined;
});
afterAll(async () => {
  process.env = saved;
  await t.cleanup();
});

async function attempt(variant: 'naive' | 'strong', mode: string, over: Partial<AttemptInput> = {}) {
  process.env.FAKE_CLAUDE_MODE = mode;
  const task = repo.tasks.get('ex-bulk-discount')!;
  ws = await prepareWorkspace(task.fixture);
  const adapter = new ClaudeCodeAdapter({ variant, bin: FAKE, prices: await loadPrices() });
  const events: unknown[] = [];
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
    onProgress: (e) => events.push(e),
    ...over,
  });
  return { result, events, ws, adapter };
}

async function calls(): Promise<{ args: string[]; prompt: string }[]> {
  const text = await readFile(process.env.FAKE_CLAUDE_LOG!, 'utf8').catch(() => '');
  return text.split('\n').filter(Boolean).map((l) => JSON.parse(l));
}

describe('Claude Code adapter (against a fake claude binary)', () => {
  it('naive: one call with the issue alone, real headless flags, usage and transcripts', async () => {
    const before = (await calls()).length;
    const { result, ws } = await attempt('naive', 'commit');
    const mine = (await calls()).slice(before);
    expect(mine).toHaveLength(1);
    const args = mine[0]!.args;
    expect(args).toEqual(expect.arrayContaining(['-p', '--output-format', 'stream-json', '--verbose', '--model', 'claude-haiku-5-5', '--effort', 'low', '--permission-mode', 'bypassPermissions', '--session-id']));
    expect(mine[0]!.prompt).toContain('Bulk discount on large carts');
    expect(mine[0]!.prompt).not.toContain('node --test');
    expect(result).toMatchObject({ claim: 'done', branch: 'feature/fake', where: 'clone', turns: 2, toolVersion: '9.9.9 (Fake Claude)' });
    expect(result.usage).toEqual([{ model: 'claude-haiku-5-5', input: 100, output: 50, cacheCreate: 200, cacheRead: 1000 }]);
    const files = await readdir(path.join(ws.attemptDir, 'transcripts'));
    expect(files).toContain('round-1.stream.jsonl');
    expect(files.some((f) => /^session-.+\.jsonl$/.test(f))).toBe(true);
  });

  it('strong: names the test and gate commands and the branch, then resumes the same session to review', async () => {
    const before = (await calls()).length;
    const { result } = await attempt('strong', 'commit');
    const mine = (await calls()).slice(before);
    expect(mine).toHaveLength(2);
    expect(mine[0]!.prompt).toContain('node --test test/**/*.test.js');
    expect(mine[0]!.prompt).toContain('node scripts/lint.js');
    expect(mine[0]!.prompt).toContain('`mihenk/ex-bulk-discount`');
    const session = mine[0]!.args[mine[0]!.args.indexOf('--session-id') + 1];
    expect(mine[1]!.args).toEqual(expect.arrayContaining(['--resume', session]));
    expect(mine[1]!.prompt).toContain('git diff main...mihenk/ex-bulk-discount');
    expect(result).toMatchObject({ claim: 'done', branch: 'mihenk/ex-bulk-discount', details: { rounds: 2, reviewClean: true } });
    expect(result.usage[0]!.input).toBe(200);
  });

  it('a question with nothing committed is a claim of "asked"', async () => {
    const { result } = await attempt('strong', 'question');
    expect(result.claim).toBe('asked');
    expect(result.branch).toBeNull();
    expect(result.question).toMatch(/Which currencies/);
    expect(result.details?.rounds).toBe(1);
  });

  it('work left uncommitted is committed for the tool and marked', async () => {
    const { result, ws } = await attempt('naive', 'dirty');
    expect(result).toMatchObject({ claim: 'done', branch: 'mihenk/uncommitted', details: { autoCommitted: 'mihenk/uncommitted' } });
    const { gitTry } = await import('../src/util/git.js');
    expect((await gitTry(ws.repoDir, ['show', '--stat', 'mihenk/uncommitted'])).stdout).toContain('src/new.js');
  });

  it('a provider error becomes an error claim carrying its text', async () => {
    const { result } = await attempt('naive', 'overloaded');
    expect(result.claim).toBe('error');
    expect(result.error).toMatch(/overloaded/i);
  });

  it('the budget stops a hanging tool and kills its process tree', async () => {
    const started = Date.now();
    const { result } = await attempt('naive', 'hang', { budget: { minutes: 0.03 } });
    expect(result.claim).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  it('the abort signal stops a hanging tool', async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 500);
    const { result } = await attempt('naive', 'hang', { signal: ac.signal });
    expect(result).toMatchObject({ claim: 'error', error: 'aborted' });
  });
});
