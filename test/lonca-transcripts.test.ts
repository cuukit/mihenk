import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { projectDirName } from '../src/adapters/lonca/paths.js';
import { attemptProjectDirs, UsageCounter, usageOfDir } from '../src/adapters/lonca/transcripts.js';
import { costOf, loadPrices } from '../src/models/prices.js';
import { tempDir } from './helpers/env.js';

const assistant = (id: string, model: string, usage: Record<string, unknown>, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ type: 'assistant', sessionId: 's-1', cwd: '/a/run1/repo', message: { id, model, usage, content: [] }, ...extra });

describe('transcript usage', () => {
  it('counts each message once, by model, with the one-hour cache writes apart', () => {
    // Arrange
    const c = new UsageCounter();
    const u1 = { input_tokens: 10, output_tokens: 5, cache_creation_input_tokens: 1000, cache_read_input_tokens: 200, cache_creation: { ephemeral_5m_input_tokens: 400, ephemeral_1h_input_tokens: 600 } };
    // the same message written once per content block, the last with the final output count
    c.push(assistant('m1', 'claude-haiku-5-5', { ...u1, output_tokens: 2 }));
    c.push(assistant('m1', 'claude-haiku-5-5', u1));
    c.push(assistant('m2', 'claude-opus-5-5', { input_tokens: 3, output_tokens: 7, cache_creation_input_tokens: 50, cache_read_input_tokens: 0, cache_creation: { ephemeral_1h_input_tokens: 50 } }));
    c.push(assistant('m3', '<synthetic>', { input_tokens: 0, output_tokens: 0 }));
    c.push('{"type":"user","sessionId":"s-2","message":{"content":"hi"}}');
    c.push('not json');

    // Act
    const s = c.summary();

    // Assert
    expect(s.usage).toEqual([
      { model: 'claude-haiku-5-5', input: 10, output: 5, cacheCreate: 1000, cacheRead: 200, cacheCreate1h: 600 },
      { model: 'claude-opus-5-5', input: 3, output: 7, cacheCreate: 50, cacheRead: 0, cacheCreate1h: 50 },
    ]);
    expect(s.cacheCreate1h).toEqual({ 'claude-haiku-5-5': 600, 'claude-opus-5-5': 50 });
    expect(s.messages).toEqual({ 'claude-haiku-5-5': 1, 'claude-opus-5-5': 1 });
    expect(s.sessions).toEqual(['s-1', 's-2']);
  });

  it('prices the one-hour writes at their own rate', () => {
    // Arrange
    const c = new UsageCounter();
    c.push(assistant('m1', 'm', { input_tokens: 0, output_tokens: 0, cache_creation_input_tokens: 1_000_000, cache_read_input_tokens: 0, cache_creation: { ephemeral_1h_input_tokens: 250_000 } }));
    const s = c.summary();

    // Act
    const usd = costOf(s.usage, { m: { input: 1, output: 1, cacheWrite: 1, cacheWrite1h: 2, cacheRead: 0.1 } }, s.cacheCreate1h);

    // Assert
    expect(usd).toBeCloseTo(0.75 + 0.5, 9);
  });

  it('prices a request whose prompt passed the long-context threshold at the long tier, and the rest at the base one', async () => {
    // Arrange: one short request and one of 150K prompt tokens, on Haiku 5.5's real rates
    const c = new UsageCounter();
    c.push(assistant('m1', 'claude-haiku-5-5', { input_tokens: 1000, output_tokens: 1000, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }));
    c.push(assistant('m2', 'claude-haiku-5-5', { input_tokens: 0, output_tokens: 1000, cache_creation_input_tokens: 50_000, cache_read_input_tokens: 100_000, cache_creation: { ephemeral_1h_input_tokens: 50_000 } }));
    const s = c.summary();

    // Act
    const usd = costOf(s.usage, await loadPrices(), s.cacheCreate1h);

    // Assert: m1 at $0.10/$0.50; m2 at $0.50 input, $2.50 output, 2x input for 1h writes, 0.1x for reads
    expect(s.usage[0]!.long).toEqual({ input: 0, output: 1000, cacheCreate: 50_000, cacheRead: 100_000, cacheCreate1h: 50_000 });
    expect(usd).toBeCloseTo(0.0001 + 0.0005 + 0.0025 + 0.05 + 0.005, 9);
  });

  it('prices the long part at the base rates when the model has no long tier, never as unknown (abuse case)', () => {
    const c = new UsageCounter();
    c.push(assistant('m1', 'm', { input_tokens: 200_000, output_tokens: 0, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 }));
    const s = c.summary();
    expect(costOf(s.usage, { m: { input: 1, output: 1, cacheWrite: 1, cacheRead: 0.1 } })).toBeCloseTo(0.2, 9);
  });

  it('counts a message seen in two files once', async () => {
    // Arrange
    const t = await tempDir('lonca-usage');
    const line = assistant('m1', 'claude-haiku-5-5', { input_tokens: 1, output_tokens: 1, cache_creation_input_tokens: 0, cache_read_input_tokens: 0 });
    await mkdir(path.join(t.dir, 'p', 's-1', 'subagents'), { recursive: true });
    await writeFile(path.join(t.dir, 'p', 's-1.jsonl'), `${line}\n`);
    await writeFile(path.join(t.dir, 'p', 's-1', 'subagents', 'agent-x.jsonl'), `${line}\n${assistant('m2', 'claude-haiku-5-5', { input_tokens: 2, output_tokens: 2 })}\n`);

    // Act
    const u = await usageOfDir(t.dir);
    await t.cleanup();

    // Assert
    expect(u.files).toBe(2);
    expect(u.usage).toEqual([{ model: 'claude-haiku-5-5', input: 3, output: 3, cacheCreate: 0, cacheRead: 0 }]);
  });
});

describe("the attempt's transcript folders", () => {
  let t: Awaited<ReturnType<typeof tempDir>>;
  let projects: string;
  const root = '/a/run1';
  const folder = async (cwd: string, ...more: string[]) => {
    const dir = path.join(projects, projectDirName(cwd));
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, `${Math.random().toString(16).slice(2)}.jsonl`), [cwd, ...more].map((c) => JSON.stringify({ type: 'user', cwd: c })).join('\n'));
  };
  beforeEach(async () => {
    t = await tempDir('lonca-projects');
    projects = path.join(t.dir, 'projects');
    await mkdir(projects);
  });
  afterEach(async () => t.cleanup());

  it('finds the folders of runs below a root', async () => {
    // Arrange
    await folder('/a/run1/repo');
    await folder('/a/run1/worktrees/repo/feature-mh-1');

    // Act
    const { matched } = await attemptProjectDirs(projects, [root]);

    // Assert
    expect(matched.map((m) => m.name).sort()).toEqual(['-a-run1-repo', '-a-run1-worktrees-repo-feature-mh-1']);
  });

  it('never takes a folder of a path that only shares the prefix string', async () => {
    // Arrange: `/a/run1x` and `/a/run1-x` are not under `/a/run1`; the second even has a matching folder name.
    await folder('/a/run1x/repo');
    await folder('/a/run1-x');
    await folder('/b/elsewhere');

    // Act
    const { matched, refused } = await attemptProjectDirs(projects, [root]);

    // Assert
    expect(matched).toEqual([]);
    expect(refused.map((r) => r.name)).toEqual(['-a-run1-x']);
  });

  it('takes a matching folder that holds no file at all, and refuses one with files but no working directory', async () => {
    // Arrange
    await mkdir(path.join(projects, projectDirName('/a/run1/repo'), 'memory'), { recursive: true });
    await mkdir(path.join(projects, projectDirName('/a/run1/other')), { recursive: true });
    await writeFile(path.join(projects, projectDirName('/a/run1/other'), 'notes.md'), 'kept');

    // Act
    const { matched, refused } = await attemptProjectDirs(projects, [root]);

    // Assert
    expect(matched.map((m) => m.name)).toEqual(['-a-run1-repo']);
    expect(refused.map((m) => m.name)).toEqual(['-a-run1-other']);
  });

  it('refuses a folder whose transcripts also name a working directory outside the roots', async () => {
    // Arrange
    await folder('/a/run1/repo', '/home/person/project');

    // Act
    const { matched, refused } = await attemptProjectDirs(projects, [root]);

    // Assert
    expect(matched).toEqual([]);
    expect(refused).toHaveLength(1);
  });
});
