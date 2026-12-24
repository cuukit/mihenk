import { chmod, mkdir, readdir, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { pruneSelection } from '../src/runner/plan.js';
import type { Fixture, LoadedFixture, TaskRepo } from '../src/tasks/types.js';
import { exec } from '../src/util/exec.js';
import { depsKey, pruneSlots } from '../src/workspace/deps.js';
import { tempDir } from './helpers/env.js';

let dir: string;
let cleanup: () => Promise<void>;
let saved: string | undefined;

beforeEach(async () => {
  const t = await tempDir('deps-prune');
  dir = t.dir;
  cleanup = t.cleanup;
  saved = process.env.MIHENK_CACHE;
  process.env.MIHENK_CACHE = path.join(dir, 'cache');
});
afterEach(async () => {
  if (saved === undefined) delete process.env.MIHENK_CACHE;
  else process.env.MIHENK_CACHE = saved;
  await exec(['chmod', '-R', 'u+w', dir], { cwd: dir, timeoutMs: 10_000 });
  await cleanup();
});

const spec = (id: string, extra: Partial<Fixture> = {}) => ({ id, install: [['npm', 'ci']], test: ['npm', 'test'], gate: [], ...extra }) as Fixture;

async function fixture(id: string): Promise<LoadedFixture> {
  const repoDir = path.join(dir, 'repos', id);
  await mkdir(repoDir, { recursive: true });
  await writeFile(path.join(repoDir, 'package.json'), `{"name":"${id}"}`);
  await writeFile(path.join(repoDir, 'package-lock.json'), '{}');
  return { spec: spec(id), dir: '', repoDir, hash: '' };
}

/** A read-only version in the cache, as a fill leaves it. */
async function cached(id: string, name: string): Promise<void> {
  const slot = path.join(dir, 'cache/deps', id, name);
  await mkdir(path.join(slot, 'tree/node_modules'), { recursive: true });
  await writeFile(path.join(slot, 'tree/node_modules/f.js'), 'x'.repeat(100));
  await exec(['chmod', '-R', 'a-w', slot], { cwd: dir, timeoutMs: 10_000 });
}

const names = async (id: string) => (await readdir(path.join(dir, 'cache/deps', id)).catch(() => [])).sort();
const OLD = 'a'.repeat(64);

describe('pruneSlots', () => {
  it('removes the versions no task asks for and keeps the one it does', async () => {
    const f = await fixture('one');
    const key = (await depsKey(f.spec, f.repoDir!))!;
    await cached('one', key);
    await cached('one', OLD);
    await cached('left-the-set', OLD);

    const r = await pruneSlots([f]);

    expect(r.map((s) => [s.slot, s.bytes, s.kept])).toEqual([['left-the-set/aaaaaaaaaaaa', 100, undefined], ['one/aaaaaaaaaaaa', 100, undefined]]);
    expect(await names('one')).toEqual([key]);
    expect(await readdir(path.join(dir, 'cache/deps'))).toEqual(['one']);
  });

  it('only lists them on a dry run', async () => {
    const f = await fixture('one');
    await cached('one', OLD);

    const r = await pruneSlots([f], { dryRun: true });

    expect(r).toHaveLength(1);
    expect(await names('one')).toEqual([OLD]);
  });

  it('abuse case: keeps everything of a fixture whose own version cannot be told', async () => {
    const unfetched: LoadedFixture = { spec: spec('real', { source: { git: 'https://example.invalid/a/b.git' } } as Partial<Fixture>), dir: '', repoDir: null, base: 'b'.repeat(40), hash: '' };
    await cached('real', OLD);

    const r = await pruneSlots([unfetched]);

    expect(r[0]!.kept).toContain('could not be told');
    expect(await names('real')).toEqual([OLD]);
  });

  it('clears what a crash left behind, and neither a fill under way nor a file it does not know', async () => {
    const f = await fixture('one');
    const key = (await depsKey(f.spec, f.repoDir!))!;
    for (const n of [key, `.removing-${OLD}`, '.staging-old', '.staging-now', 'notes']) await cached('one', n);
    const old = path.join(dir, 'cache/deps/one/.staging-old');
    await chmod(old, 0o755);
    await utimes(old, new Date(0), new Date(0));

    await pruneSlots([f]);

    expect(await names('one')).toEqual(['.staging-now', key, 'notes'].sort());
  });

  it('has nothing to do where there is no cache', async () => {
    expect(await pruneSlots([])).toEqual([]);
  });
});

describe('pruneSelection', () => {
  const repo = { root: '/tasks', taskIds: ['a', 'b'], tasks: new Map([['a', { spec: { set: 'dev' } }], ['b', { spec: { set: 'merge' } }]]) } as unknown as TaskRepo;

  it('keeps for every task, for the sets named, or for the tasks named', () => {
    expect(pruneSelection(repo)).toEqual(['a', 'b']);
    expect(pruneSelection(repo, ['merge'])).toEqual(['b']);
    expect(pruneSelection(repo, [], ['a'])).toEqual(['a']);
  });

  it('abuse case: refuses a selection that would empty the cache', () => {
    expect(() => pruneSelection(repo, ['typo'])).toThrow('nothing was removed');
    expect(() => pruneSelection(repo, [], ['typo'])).toThrow('No task "typo"');
  });
});
