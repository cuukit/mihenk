import { mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { changedAnything, nothingChanged } from '../src/adapters/lonca/work.js';
import { git } from '../src/util/git.js';
import { tempDir } from './helpers/env.js';

/* Whether a Lonca task left nothing of its own: what makes a lead's pause a question, and any change a give-up (docs/adapters/lonca.md). */

const ID = ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid'];

describe('whether a Lonca task changed anything', () => {
  let t: Awaited<ReturnType<typeof tempDir>>;
  let clone: string;
  let base: string;
  beforeEach(async () => {
    t = await tempDir('lonca-work');
    const remote = path.join(t.dir, 'remote.git');
    clone = path.join(t.dir, 'repo');
    await git(t.dir, ['init', '-q', '--bare', '-b', 'main', remote]);
    await git(t.dir, ['init', '-q', '-b', 'main', clone]);
    await writeFile(path.join(clone, '.gitignore'), 'node_modules\n');
    await writeFile(path.join(clone, 'a.js'), '1\n');
    await commit(clone, 'base');
    await git(clone, ['remote', 'add', 'origin', remote]);
    await git(clone, ['push', '-q', 'origin', 'main']);
    base = (await git(clone, ['rev-parse', 'HEAD'])).trim();
  });
  afterEach(() => t.cleanup());

  async function commit(dir: string, message: string): Promise<void> {
    await git(dir, ['add', '-A']);
    await git(dir, [...ID, 'commit', '-q', '--allow-empty', '-m', message]);
  }
  /** A task's worktree as Lonca cuts it: beside the clone, on a branch named after the story. */
  async function worktree(name: string, from = 'main'): Promise<string> {
    const dir = path.join(t.dir, 'worktrees', 'repo', `feature-${name}`);
    await git(clone, ['worktree', 'add', '-q', '-b', `feature/${name.replace('mh-', 'MH-')}`, dir, from]);
    return dir;
  }

  it('is no while its branch and worktree are as they were cut, with only ignored files beside', async () => {
    expect(await nothingChanged(clone, base, null)).toBe(true);
    const dir = await worktree('mh-1-cap');
    await mkdir(path.join(dir, 'node_modules'));
    await writeFile(path.join(dir, 'node_modules', 'x.js'), 'x');
    for (const story of [null, 'MH-1']) expect(await nothingChanged(clone, base, story)).toBe(true);
  });

  it('is yes for a commit, an edit, a file left behind, and a branch its worktree has left (abuse case)', async () => {
    const dir = await worktree('mh-1-cap');
    const changed = async () => [await nothingChanged(clone, base, null), await nothingChanged(clone, base, 'MH-1')];
    await writeFile(path.join(dir, 'a.js'), '2\n');
    expect(await changed()).toEqual([false, false]);
    await git(dir, ['checkout', '-q', '--', 'a.js']);
    await writeFile(path.join(dir, 'notes.md'), 'x');
    expect(await changed()).toEqual([false, false]);
    await commit(dir, 'work');
    expect(await changed()).toEqual([false, false]);
    await git(clone, ['worktree', 'remove', '--force', dir]);
    expect(await changed()).toEqual([false, false]);
  });

  it("is one task's own in a merge batch: what the others did, and what main gained since, is not its (abuse case)", async () => {
    // Arrange: MH-2 has work and MH-12 too; main moved on, and MH-1 was cut after that
    const second = await worktree('mh-2-message');
    await writeFile(path.join(second, 'b.js'), '1\n');
    await commit(second, 'MH-2');
    await writeFile(path.join(await worktree('mh-12-other'), 'left.js'), '1\n');
    await git(clone, ['push', '-q', 'origin', 'feature/MH-2-message:main']);
    await git(clone, ['fetch', '-q', 'origin']);
    await worktree('mh-1-cap', 'origin/main');
    // Act and assert
    expect(await nothingChanged(clone, base, 'MH-1')).toBe(true);
    expect(await nothingChanged(clone, base, 'MH-12')).toBe(false);
    // a branch cut from another task's unmerged work cannot be told from work
    await writeFile(path.join(second, 'c.js'), '1\n');
    await commit(second, 'MH-2 again');
    await worktree('mh-3-stacked', 'feature/MH-2-message');
    expect(await nothingChanged(clone, base, 'MH-3')).toBe(false);
  });

  it('is yes where git cannot say (abuse case)', async () => {
    expect(await nothingChanged(path.join(t.dir, 'remote.git', 'nowhere'), base, null)).toBe(false);
    expect(await changedAnything(path.join(t.dir, 'remote.git', 'nowhere'), base, null)).toBeNull();
    await rm(await worktree('mh-1-cap'), { recursive: true });
    expect(await nothingChanged(clone, base, 'MH-1')).toBe(false);
  });
});
