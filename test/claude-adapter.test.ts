import { chmod, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code/adapter.js';
import { GATE_RED_NOTE } from '../src/adapters/lonca/config.js';
import type { AttemptInput } from '../src/adapters/types.js';
import { sandboxAvailable } from '../src/adapters/sandbox.js';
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

async function attempt(variant: 'naive' | 'strong', mode: string, over: Partial<AttemptInput> = {}, fakeEnv: Record<string, string> = {}) {
  const task = repo.tasks.get('ex-bulk-discount')!;
  ws = await prepareWorkspace(task.fixture);
  // The adapter passes only allow-listed variables: the fake's own come through the option.
  const adapter = new ClaudeCodeAdapter({ variant, bin: FAKE, prices: await loadPrices(), env: { FAKE_CLAUDE_MODE: mode, FAKE_CLAUDE_LOG: process.env.FAKE_CLAUDE_LOG!, ...fakeEnv } });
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
  it('leaves nothing of the attempt in the Claude profile, and nothing of the person\'s is touched (abuse case)', async () => {
    // Arrange: the person's own entries beside what the session will write
    const profile = process.env.CLAUDE_CONFIG_DIR!;
    await mkdir(path.join(profile, 'projects', '-Users-someone-own-repo'), { recursive: true });
    await writeFile(path.join(profile, 'projects', '-Users-someone-own-repo', 'mine.jsonl'), '{"cwd":"/Users/someone/own-repo"}\n');
    const doc = JSON.parse(await readFile(path.join(profile, '.claude.json'), 'utf8').catch(() => '{}')) as { projects?: Record<string, unknown> };
    await writeFile(path.join(profile, '.claude.json'), JSON.stringify({ ...doc, projects: { ...(doc.projects ?? {}), '/Users/someone/own-repo': { hasTrustDialogAccepted: true } } }));
    // Act
    const { result, ws } = await attempt('naive', 'commit');
    // Assert
    const forget = result.details?.forget as { projectDirs: string[]; trustEntries: string[]; sessionFiles: string[]; errors: string[] };
    expect(forget.errors).toEqual([]);
    expect(forget.projectDirs).toHaveLength(1);
    expect(forget.trustEntries.length).toBeGreaterThan(0);
    expect(forget.sessionFiles).toEqual([expect.stringMatching(/^todos\//)]);
    expect(await readdir(path.join(profile, 'projects'))).toEqual(['-Users-someone-own-repo']);
    const after = JSON.parse(await readFile(path.join(profile, '.claude.json'), 'utf8')) as { projects: Record<string, unknown> };
    expect(Object.keys(after.projects)).toEqual(['/Users/someone/own-repo']);
    expect(await readdir(path.join(profile, 'todos'))).toEqual([]);
    // the transcript was copied before it was forgotten
    expect(await readdir(path.join(ws.attemptDir, 'transcripts', 'session'))).toEqual(expect.arrayContaining([expect.stringMatching(/^session-.+\.jsonl$/)]));
    expect(result.usage).toHaveLength(1);
  });

  it('naive: one call with the issue alone, real headless flags, usage and transcripts', async () => {
    const before = (await calls()).length;
    const { result, ws } = await attempt('naive', 'commit');
    const mine = (await calls()).slice(before);
    expect(mine).toHaveLength(1);
    const args = mine[0]!.args;
    expect(args).toEqual(expect.arrayContaining(['-p', '--output-format', 'stream-json', '--verbose', '--model', 'claude-haiku-5-5', '--effort', 'low', '--permission-mode', 'bypassPermissions', '--session-id']));
    expect(args.join(' ')).toContain('--setting-sources project,local --strict-mcp-config');
    expect(mine[0]!.prompt).toContain('Bulk discount on large carts');
    expect(mine[0]!.prompt).not.toContain('node --test');
    expect(result).toMatchObject({ claim: 'done', branch: 'feature/fake', where: 'clone', turns: 2, toolVersion: '9.9.9 (Fake Claude)' });
    expect(result.usage).toEqual([{ model: 'claude-haiku-5-5', input: 100, output: 50, cacheCreate: 200, cacheRead: 1000 }]);
    const files = await readdir(path.join(ws.attemptDir, 'transcripts'));
    expect(files).toContain('round-1.stream.jsonl');
    expect(await readdir(path.join(ws.attemptDir, 'transcripts', 'session'))).toEqual(expect.arrayContaining([expect.stringMatching(/^session-.+\.jsonl$/)]));
    expect(result.details).toMatchObject({ mayAsk: false, claimBasis: 'work on a branch: graded', usageSource: expect.stringMatching(/^transcripts/) });
    expect(result.details?.profile).toMatchObject({ kind: 'personal', source: 'init', loaded: { plugins: 0, builtinPlugins: 1, mcpServers: [], hooks: 0, userMemory: false, autoMemory: false } });
  });

  it('runs with an allow-listed environment: no NODE_OPTIONS, CI or stray secrets, fixed TZ and locale (abuse case)', async () => {
    // Arrange
    process.env.NODE_OPTIONS = '--require /tmp/evil.js';
    process.env.CI = '1';
    process.env.SOME_TOKEN = 'leak-me';
    try {
      // Act
      await attempt('naive', 'commit');
      // Assert
      const envs = (await readFile(process.env.FAKE_CLAUDE_LOG!.replace(/\.jsonl$/, '.env.jsonl'), 'utf8')).trim().split('\n');
      const env = JSON.parse(envs[envs.length - 1]!) as Record<string, string>;
      expect(env.NODE_OPTIONS).toBeUndefined();
      expect(env.CI).toBeUndefined();
      expect(env.SOME_TOKEN).toBeUndefined();
      expect(env).toMatchObject({ TZ: 'UTC', LC_ALL: 'en_US.UTF-8', LANG: 'en_US.UTF-8', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' });
    } finally {
      delete process.env.NODE_OPTIONS;
      delete process.env.CI;
      delete process.env.SOME_TOKEN;
    }
  });

  it('strong: names the test and gate commands and the branch, then resumes the same session to review', async () => {
    const before = (await calls()).length;
    const { result } = await attempt('strong', 'commit');
    const mine = (await calls()).slice(before);
    expect(mine).toHaveLength(2);
    expect(mine[0]!.prompt).toContain("node --test 'test/**/*.test.js'");
    expect(mine[0]!.prompt).toContain('node scripts/lint.js');
    expect(mine[0]!.prompt).toContain('`mihenk/ex-bulk-discount`');
    const session = mine[0]!.args[mine[0]!.args.indexOf('--session-id') + 1];
    expect(mine[1]!.args).toEqual(expect.arrayContaining(['--resume', session]));
    expect(mine[1]!.prompt).toContain('git diff main...mihenk/ex-bulk-discount');
    expect(result).toMatchObject({ claim: 'done', branch: 'mihenk/ex-bulk-discount', details: { rounds: 2, reviewClean: true, reviewStop: 'REVIEW: CLEAN', mayAsk: true } });
    expect(result.usage[0]!.input).toBe(200);
  });

  it('strong: tells the arm when a gate is red at base, the same words Lonca gets, and nothing when it is not', async () => {
    const before = (await calls()).length;
    const task = repo.tasks.get('ex-bulk-discount')!;
    await attempt('strong', 'commit', { fixture: { ...task.fixture.spec, gateRedAtBase: true } });
    const red = (await calls()).slice(before)[0]!.prompt;
    expect(red).toContain(GATE_RED_NOTE);
    expect(red).toMatch(/node scripts\/lint\.js[\s\S]*```\n\n   Some of these checks already fail/);
    await ws?.cleanup();
    ws = undefined;
    const mid = (await calls()).length;
    await attempt('strong', 'commit');
    const green = (await calls()).slice(mid)[0]!.prompt;
    expect(green).not.toContain('already fail');
    expect(green).not.toContain('{{gateNote}}');
  });

  it('strong: names the test and gate commands as shell lines, quoting a `sh -c` line whole', async () => {
    const before = (await calls()).length;
    const task = repo.tasks.get('ex-bulk-discount')!;
    await attempt('strong', 'commit', { fixture: { ...task.fixture.spec, test: ['npx', 'jest', 'a b'], gate: [['sh', '-c', 'tsc && node scripts/lint.js']] } });
    const prompt = (await calls()).slice(before)[0]!.prompt;
    expect(prompt).toContain(`npx jest 'a b'`);
    expect(prompt).toContain(`   sh -c 'tsc && node scripts/lint.js'`);
    await ws?.cleanup();
    ws = undefined;
  });

  it('strong: counts each resumed round once when Claude Code reports the whole session in every result', async () => {
    // Arrange: the fake's results grow with the session, as Claude Code 2.1.333 reports them on --resume
    const counter = path.join(t.dir, 'cumulative-counter');

    // Act
    const { result } = await attempt('strong', 'never-clean', {}, { FAKE_CLAUDE_CUMULATIVE: counter });

    // Assert: three calls, each 100 input tokens and $0.001 of its own, not 100 + 200 + 300
    const d = result.details as { rounds: number; cliUsage: { input: number }[]; reportedCostUsd: number; roundLog: { costUsd: number }[]; cliUsageNote?: string };
    expect(d.rounds).toBe(3);
    expect(d.cliUsage[0]!.input).toBe(300);
    expect(d.reportedCostUsd).toBeCloseTo(0.003, 6);
    expect(new Set(d.roundLog.map((r) => r.costUsd.toFixed(9))).size).toBe(1);
    expect(d.cliUsageNote).toMatch(/whole session/);
  });

  it('strong: does not subtract when each result is the call\'s own (abuse case)', async () => {
    const { result } = await attempt('strong', 'never-clean');
    const d = result.details as { cliUsage: { input: number }[]; cliUsageNote?: string };
    expect(d.cliUsage[0]!.input).toBe(300);
    expect(d.cliUsageNote).toBeUndefined();
  });

  it('keeps "done" when a review round fails after a good first round (abuse case)', async () => {
    const { result } = await attempt('strong', 'review-fails');
    expect(result).toMatchObject({ claim: 'done', branch: 'mihenk/ex-bulk-discount' });
    expect(result.details?.reviewInterrupted).toMatchObject({ round: 2, claim: 'provider-error' });
    expect(String(result.details?.claimBasis)).toMatch(/interrupted/);
  });

  it('without a money cap, stops after two review rounds', async () => {
    const { result } = await attempt('strong', 'never-clean');
    expect(result.details).toMatchObject({ rounds: 3, reviewClean: false, reviewStop: '2 review rounds done' });
  });

  it('with a money cap, reviews until the next round would pass it', async () => {
    const { result } = await attempt('strong', 'never-clean', { budget: { minutes: 1, usd: 0.0003 } });
    const rounds = result.details?.rounds as number;
    expect(rounds).toBeGreaterThan(3);
    expect(rounds).toBeLessThanOrEqual(12);
    expect(String(result.details?.reviewStop)).toMatch(/cap/);
    expect(result.details?.spentUsd as number).toBeLessThanOrEqual(0.0003);
    const mine = (await calls()).slice(-rounds);
    expect(mine[0]!.args).toEqual(expect.arrayContaining(['--max-budget-usd']));
  });

  it('when the money cap ends the attempt, what is committed is graded: done, ended by the cap (abuse case: not stuck)', async () => {
    const { result } = await attempt('strong', 'budget-cap', { budget: { minutes: 1, usd: 0.5 } });
    expect(result).toMatchObject({ claim: 'done', branch: 'mihenk/ex-bulk-discount', details: { endedBy: 'budget-cap' } });
    const empty = await attempt('naive', 'budget-cap-empty', { budget: { minutes: 1, usd: 0.5 } });
    expect(empty.result).toMatchObject({ claim: 'gave-up', branch: null, details: { endedBy: 'budget-cap' } });
    expect(empty.result.error).toMatch(/before any work was committed/);
  });

  it('the in-run cost uses the final cost\'s price rules, the long-context rate included', async () => {
    const { result } = await attempt('strong', 'never-clean', { budget: { minutes: 1, usd: 0.5 } }, { FAKE_CLAUDE_LONG: '1' });
    const log = result.details?.roundLog as { costUsd: number | null }[];
    const sum = log.reduce((a, r) => a + (r.costUsd ?? 0), 0);
    // every round's in-run figure adds up to the final one; at the short rate it would be a fifth
    expect(sum).toBeCloseTo(result.details?.spentUsd as number, 9);
    expect(result.details?.spentUsd as number).toBeLessThanOrEqual(0.5);
    expect(log[0]!.costUsd!).toBeGreaterThan(0.07);
  });

  it.skipIf(!sandboxAvailable())('under the runner\'s isolation, the tool cannot read a denied place, its own clone stays readable (abuse case)', async () => {
    // Arrange: a secret in a "tasks root" the attempt may not read
    const tasks = path.join(t.dir, 'tasks-root');
    await mkdir(tasks, { recursive: true });
    await writeFile(path.join(tasks, 'hidden.test.js'), 'the answer\n');
    // Act
    const { result } = await attempt('naive', 'peek', { isolation: { denyRead: [{ label: 'tasks', path: tasks }] } }, { FAKE_CLAUDE_PEEK: path.join(tasks, 'hidden.test.js') });
    // Assert
    expect(result.details?.sandbox).toEqual({ kind: 'sandbox-exec', denied: ['tasks'] });
    expect(result.claim).toBe('done');
    const stream = await readFile(path.join(result.details?.sandbox ? ws!.attemptDir : '', 'transcripts', 'round-1.stream.jsonl'), 'utf8');
    expect(stream).toMatch(/PEEK: denied \(EPERM\)/);
    // without isolation the same read succeeds: the test above is not vacuous
    await ws?.cleanup();
    const open = await attempt('naive', 'peek', {}, { FAKE_CLAUDE_PEEK: path.join(tasks, 'hidden.test.js') });
    expect(open.result.details?.sandbox).toMatchObject({ kind: 'none' });
    expect(await readFile(path.join(open.ws.attemptDir, 'transcripts', 'round-1.stream.jsonl'), 'utf8')).toMatch(/PEEK: read/);
  });

  it('a question with nothing committed is a claim of "asked"', async () => {
    const { result } = await attempt('strong', 'question');
    expect(result.claim).toBe('asked');
    expect(result.branch).toBeNull();
    expect(result.question).toMatch(/I read the code\.[\s\S]*Which currencies/);
    expect(result.details?.rounds).toBe(1);
    expect(result.details?.claimBasis).toMatch(/equals the base commit/);
  });

  it('a question in the middle of the final message, with nothing changed, is "asked" (pilot trap attempts)', async () => {
    const { result } = await attempt('strong', 'question-mid');
    expect(result).toMatchObject({ claim: 'asked', branch: null });
    expect(result.details?.claimBasis).toMatch(/puts a question to the person/);
  });

  it('a question mark only in code or a quoted line, with nothing changed, is no question (abuse case)', async () => {
    const { result } = await attempt('strong', 'code-question');
    expect(result).toMatchObject({ claim: 'done', branch: null });
    expect(result.details?.claimBasis).toBe('no change from the base and no question');
  });

  it('a change with a question in the middle is graded as work, as before (abuse case)', async () => {
    const { result } = await attempt('strong', 'dirty-question-mid');
    expect(result).toMatchObject({ claim: 'done', branch: 'mihenk/uncommitted' });
    expect(result.details?.finalQuestion).toBeUndefined();
  });

  it('work left uncommitted is committed for the tool and marked', async () => {
    const { result, ws } = await attempt('naive', 'dirty');
    expect(result).toMatchObject({ claim: 'done', branch: 'mihenk/uncommitted', details: { autoCommitted: 'mihenk/uncommitted' } });
    const { gitTry } = await import('../src/util/git.js');
    expect((await gitTry(ws.repoDir, ['show', '--stat', 'mihenk/uncommitted'])).stdout).toContain('src/new.js');
  });

  it('a provider error the stream marks as one is a provider-error claim', async () => {
    const { result } = await attempt('naive', 'provider');
    expect(result.claim).toBe('provider-error');
    expect(result.error).toMatch(/server_error \(HTTP 529\)/);
  });

  it('provider words in free text alone are the tool\'s error (abuse case)', async () => {
    for (const mode of ['overloaded', 'tool-text']) {
      const { result } = await attempt('naive', mode);
      expect(result.claim).toBe('error');
      await ws?.cleanup();
      ws = undefined;
    }
  });

  it('uncommitted work that ends with a question is graded, not "asked" (abuse case)', async () => {
    const { result } = await attempt('strong', 'dirty-question');
    expect(result).toMatchObject({ claim: 'done', branch: 'mihenk/uncommitted' });
    expect(result.details?.finalQuestion).toMatch(/gift cards\?/);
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
