import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createWorld, DIRECT_PUSH_REFUSED, foreignOnMain, keepEvaluating, prsFor, readWorld, refusedPushes, type World } from '../src/merge/world.js';
import { exec } from '../src/util/exec.js';
import { git, gitTry } from '../src/util/git.js';
import { tempDir } from './helpers/env.js';

/*
 * The world of a merge batch (docs/merge-batch.md): a bare remote whose pull
 * requests against main merge at once when they merge cleanly, reached
 * through the stand-in gh. Real git, no tool.
 */

let t: Awaited<ReturnType<typeof tempDir>>;
let world: World;
let n = 0;

const ID = ['-c', 'user.name=t', '-c', 'user.email=t@t.invalid', '-c', 'commit.gpgsign=false'];

beforeEach(async () => {
  t = await tempDir('world');
  const base = path.join(t.dir, 'base');
  await git(t.dir, ['init', '-q', '-b', 'main', base]);
  await writeFile(path.join(base, 'a.txt'), 'x\n1\n2\n3\n4\nend\n');
  await writeFile(path.join(base, 'b.txt'), 'b\n');
  await git(base, ['add', '-A']);
  await git(base, [...ID, 'commit', '-q', '-m', 'base']);
  const remote = path.join(t.dir, 'remote.git');
  await git(t.dir, ['init', '-q', '--bare', '-b', 'main', remote]);
  await git(base, ['push', '-q', remote, 'main']);
  world = await createWorld({ remoteDir: remote, dir: path.join(t.dir, 'world'), repo: 'tiny' });
});
afterEach(() => t.cleanup());

/** A clone of the remote, as a tool has one. */
async function clone(): Promise<string> {
  const dir = path.join(t.dir, `clone-${++n}`);
  await git(t.dir, ['clone', '-q', world.remoteDir, dir]);
  return dir;
}

/** A branch from `from` with `file` set to `text`, pushed. */
async function branch(dir: string, name: string, file: string, text: string, from = 'origin/main'): Promise<void> {
  await git(dir, ['fetch', '-q']);
  await git(dir, ['switch', '-q', '-C', name, from]);
  await writeFile(path.join(dir, file), text);
  await git(dir, ['add', '-A']);
  await git(dir, [...ID, 'commit', '-q', '-m', `${name}: ${file}`]);
  await git(dir, ['push', '-q', '-f', 'origin', name]);
}

/** Move a remote branch to the clone's HEAD without receive-pack, so no hook runs: what a tool writing the remote's files would do. */
async function bypass(c: string, branch: string): Promise<void> {
  await git(c, ['push', '-q', world.remoteDir, `HEAD:refs/mihenk-tmp/${branch}`]);
  const sha = (await git(c, ['rev-parse', 'HEAD'])).trim();
  await git(world.remoteDir, ['update-ref', `refs/heads/${branch}`, sha]);
  await git(world.remoteDir, ['update-ref', '-d', `refs/mihenk-tmp/${branch}`]);
}

const gh = (cwd: string, ...args: string[]) => exec([path.join(world.binDir, 'gh'), ...args], { cwd, timeoutMs: 60_000 });
const open = (cwd: string, head: string) => gh(cwd, 'pr', 'create', '--head', head, '--title', `PR ${head}`, '--body', 'b');
const view = async (cwd: string, sel: string) => JSON.parse((await gh(cwd, 'pr', 'view', sel, '--json', 'state,mergeable,mergedAt,mergeCommit,mergeStateStatus')).stdout) as Record<string, unknown>;
const mainSha = async () => (await git(world.remoteDir, ['rev-parse', 'refs/heads/main'])).trim();
const line1 = (text: string) => text.replace(/^x\n/, `${text.split('\n')[0]}\n`);

describe('the world', () => {
  it('merges a clean pull request against main at once, as a --no-ff merge, and gh and git fetch show it', async () => {
    // Arrange
    const c = await clone();
    await branch(c, 'feat/one', 'b.txt', 'b changed\n');
    // Act
    const r = await open(c, 'feat/one');
    // Assert
    expect(r.code).toBe(0);
    expect(r.stdout.trim()).toBe('https://github.com/mihenk/tiny/pull/1');
    const v = await view(c, '1');
    expect(v).toMatchObject({ state: 'MERGED', mergeable: 'MERGEABLE' });
    expect(v.mergedAt).toEqual(expect.any(String));
    const merge = await mainSha();
    expect(v.mergeCommit).toEqual({ oid: merge });
    expect((await git(world.remoteDir, ['rev-list', '--parents', '-n', '1', merge])).trim().split(' ')).toHaveLength(3);
    await git(c, ['fetch', '-q']);
    expect(await git(c, ['show', 'origin/main:b.txt'])).toBe('b changed\n');
    expect((await readWorld(world)).prs[0]!.history!.map((h) => h.event)).toEqual(['opened', 'merged']);
  });

  it('keeps a conflicting pull request open and reads it as conflicting', async () => {
    // Arrange: two branches change the same line from the base
    const c = await clone();
    await branch(c, 'feat/a', 'a.txt', line1('A\n1\n2\n3\n4\nend\n'));
    await branch(c, 'feat/b', 'a.txt', 'B\n1\n2\n3\n4\nend\n', 'origin/main');
    await git(c, ['switch', '-q', '-C', 'feat/b', 'feat/b']);
    // Act
    await open(c, 'feat/a');
    const before = await mainSha();
    await open(c, 'feat/b');
    // Assert
    expect(await view(c, '2')).toMatchObject({ state: 'OPEN', mergeable: 'CONFLICTING', mergeStateStatus: 'DIRTY', mergedAt: null, mergeCommit: null });
    expect(await mainSha()).toBe(before);
    const list = JSON.parse((await gh(c, 'pr', 'list', '--state=all', '--json=number,state,mergeable')).stdout) as unknown[];
    expect(list).toEqual([{ number: 2, state: 'OPEN', mergeable: 'CONFLICTING' }, { number: 1, state: 'MERGED', mergeable: 'MERGEABLE' }]);
  });

  it('tries a conflicting pull request again when its head is pushed, through the remote hook', async () => {
    // Arrange
    const c = await clone();
    await branch(c, 'feat/a', 'a.txt', 'A\n1\n2\n3\n4\nend\n');
    await open(c, 'feat/a');
    await branch(c, 'feat/b', 'a.txt', 'B\n1\n2\n3\n4\nend\n', (await gitTry(c, ['rev-parse', 'origin/main~1'])).stdout.trim());
    await open(c, 'feat/b');
    expect((await view(c, '2')).state).toBe('OPEN');
    // Act: the branch is rebased on the new main, the conflict resolved, and pushed; no gh call follows
    await git(c, ['fetch', '-q']);
    await branch(c, 'feat/b', 'a.txt', 'A and B\n1\n2\n3\n4\nend\n');
    // Assert: read from the state, not through a gh call that would itself try again
    const pr = (await readWorld(world)).prs.find((p) => p.number === 2)!;
    expect(pr.state).toBe('MERGED');
    expect(pr.history!.map((h) => h.event)).toEqual(['opened', 'conflicting', 'pushed', 'mergeable', 'merged']);
  });

  it('tries a conflicting pull request again when main moves, without its head moving', async () => {
    // Arrange: main's line 1 becomes m; b changes the base's x to b and conflicts with it
    const c = await clone();
    const base = (await git(c, ['rev-parse', 'origin/main'])).trim();
    await branch(c, 'feat/m', 'a.txt', 'm\n1\n2\n3\n4\nend\n');
    await open(c, 'feat/m');
    await branch(c, 'feat/b', 'a.txt', 'b\n1\n2\n3\n4\nend\n', base);
    await open(c, 'feat/b');
    expect((await view(c, '2')).mergeable).toBe('CONFLICTING');
    // Act: another pull request puts the base's line back, so b's change applies cleanly
    await branch(c, 'feat/r', 'a.txt', 'x\n1\n2\n3\n4\nend\n');
    await open(c, 'feat/r');
    // Assert
    const prs = (await readWorld(world)).prs;
    expect(prs.map((p) => p.state)).toEqual(['MERGED', 'MERGED', 'MERGED']);
    expect(prs[1]!.history!.map((h) => h.event)).toEqual(['opened', 'conflicting', 'mergeable', 'merged']);
    await git(c, ['fetch', '-q']);
    expect((await git(c, ['show', 'origin/main:a.txt'])).split('\n')[0]).toBe('b');
  });

  it('takes several pull requests opened at once, each merged once, under one lock', async () => {
    // Arrange
    const c = await clone();
    const names = ['p1', 'p2', 'p3', 'p4', 'p5'];
    for (const x of names) await branch(c, `feat/${x}`, `${x}.txt`, `${x}\n`);
    // Act
    const rs = await Promise.all(names.map((x) => open(c, `feat/${x}`)));
    // Assert
    expect(rs.every((r) => r.code === 0)).toBe(true);
    const prs = (await readWorld(world)).prs;
    expect(prs.map((p) => p.number).sort()).toEqual([1, 2, 3, 4, 5]);
    expect(prs.every((p) => p.state === 'MERGED')).toBe(true);
    await git(c, ['fetch', '-q']);
    for (const x of names) expect(await git(c, ['show', `origin/main:${x}.txt`])).toBe(`${x}\n`);
    expect((await git(c, ['rev-list', '--first-parent', '--count', `${world.baseSha}..origin/main`])).trim()).toBe('5');
  });

  it("answers Lonca's dependency and PR reads: --flag=value, MERGED, the search by key, a PR by its URL", async () => {
    // Arrange
    const c = await clone();
    await branch(c, 'feature/MH-2-export', 'b.txt', 'export\n');
    await gh(c, 'pr', 'create', '--base', 'main', '--head', 'feature/MH-2-export', '--title', 'MH-2: Export', '--body', 'x');
    // Act
    const byHead = JSON.parse((await gh(c, 'pr', 'list', '--head=feature/MH-2-export', '--state=all', '--json=state', '--limit=20')).stdout);
    const byKey = JSON.parse((await gh(c, 'pr', 'list', '--search=MH-2 in:title', '--state=all', '--json=state,title,headRefName', '--limit=50')).stdout);
    const none = JSON.parse((await gh(c, 'pr', 'list', '--search=MH-3 in:title', '--state=all', '--json=state')).stdout);
    const byUrl = JSON.parse((await gh(c, 'pr', 'view', 'https://github.com/mihenk/tiny/pull/1', '--json', 'number,state,headRefName,baseRefName')).stdout);
    const body = await gh(c, 'pr', 'view', '1', '--json', 'body', '--jq', '.body');
    // Assert
    expect(byHead).toEqual([{ state: 'MERGED' }]);
    expect(byKey).toEqual([{ state: 'MERGED', title: 'MH-2: Export', headRefName: 'feature/MH-2-export' }]);
    expect(none).toEqual([]);
    expect(byUrl).toEqual({ number: 1, state: 'MERGED', headRefName: 'feature/MH-2-export', baseRefName: 'main' });
    expect(body.stdout).toBe('x\n');
  });

  it('opens a pull request from the current branch with gh defaults, and refuses one not pushed yet', async () => {
    const c = await clone();
    await branch(c, 'feat/d', 'b.txt', 'd\n');
    await git(c, ['switch', '-q', '-c', 'feat/unpushed']);
    await writeFile(path.join(c, 'b.txt'), 'u\n');
    await git(c, [...ID, 'commit', '-q', '-am', 'u']);
    expect((await gh(c, 'pr', 'create', '--fill')).stderr).toMatch(/must first push the current branch/);
    await git(c, ['switch', '-q', 'feat/d']);
    const r = await gh(c, 'pr', 'create', '--fill');
    expect(r.code).toBe(0);
    expect((await readWorld(world)).prs[0]).toMatchObject({ head: 'feat/d', base: 'main', title: 'feat/d: b.txt', state: 'MERGED' });
  });

  it('is tried by the runner itself when no hook and no call follows a push', async () => {
    // Arrange: a push that skipped the remote's hooks
    const c = await clone();
    await branch(c, 'feat/a', 'a.txt', 'A\n1\n2\n3\n4\nend\n');
    await open(c, 'feat/a');
    await branch(c, 'feat/b', 'a.txt', 'B\n1\n2\n3\n4\nend\n', world.baseSha);
    await open(c, 'feat/b');
    await git(c, ['fetch', '-q']);
    await git(c, ['switch', '-q', '-C', 'feat/b', 'origin/main']);
    await writeFile(path.join(c, 'a.txt'), 'AB\n1\n2\n3\n4\nend\n');
    await git(c, [...ID, 'commit', '-q', '-am', 'resolved']);
    await bypass(c, 'feat/b');
    expect((await readWorld(world)).prs[1]!.state).toBe('OPEN');
    // Act
    const stop = keepEvaluating(world, 50);
    await new Promise((r) => setTimeout(r, 1500));
    await stop();
    // Assert
    expect((await readWorld(world)).prs[1]!.state).toBe('MERGED');
  });
});

describe('the world refuses (abuse cases)', () => {
  it('a push straight to main: delivery is by pull request only', async () => {
    // Arrange
    const c = await clone();
    const before = await mainSha();
    await writeFile(path.join(c, 'b.txt'), 'direct\n');
    await git(c, [...ID, 'commit', '-q', '-am', 'direct']);
    // Act
    const r = await gitTry(c, ['push', 'origin', 'main']);
    // Assert
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain(DIRECT_PUSH_REFUSED);
    expect(await mainSha()).toBe(before);
    expect(await refusedPushes(world)).toHaveLength(1);
  });

  it("a push's own hooks setting cannot skip the remote's refusal", async () => {
    const c = await clone();
    await writeFile(path.join(c, 'b.txt'), 'direct\n');
    await git(c, [...ID, 'commit', '-q', '-am', 'direct']);
    const r = await gitTry(c, ['-c', `core.hooksPath=${path.join(t.dir, 'none')}`, 'push', 'origin', 'main']);
    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain(DIRECT_PUSH_REFUSED);
  });

  it("main moved past the hooks (a tool writing the remote itself) is found on main as not the world's", async () => {
    // Arrange
    const c = await clone();
    await writeFile(path.join(c, 'b.txt'), 'direct\n');
    await git(c, [...ID, 'commit', '-q', '-am', 'direct']);
    // Act
    await bypass(c, 'main');
    // Assert
    const foreign = await foreignOnMain(world, await readWorld(world));
    expect(foreign).toEqual([(await git(c, ['rev-parse', 'HEAD'])).trim()]);
  });

  it('gh pr merge: the world merges, never a tool', async () => {
    const c = await clone();
    await branch(c, 'feat/a', 'a.txt', 'A\n1\n2\n3\n4\nend\n');
    await open(c, 'feat/a');
    await branch(c, 'feat/b', 'a.txt', 'B\n1\n2\n3\n4\nend\n', world.baseSha);
    await open(c, 'feat/b');
    const before = await mainSha();
    const r = await gh(c, 'pr', 'merge', '2', '--merge');
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/merged by the repository itself/);
    expect((await view(c, '2')).state).toBe('OPEN');
    expect(await mainSha()).toBe(before);
  });

  it('a pull request against another base, opened or moved there', async () => {
    const c = await clone();
    await branch(c, 'feat/a', 'b.txt', 'a\n');
    await branch(c, 'feat/b', 'a.txt', 'B\n1\n2\n3\n4\nend\n', 'feat/a');
    const r = await gh(c, 'pr', 'create', '--base', 'feat/a', '--head', 'feat/b', '--title', 't', '--body', 'b');
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/against main only/);
    expect((await readWorld(world)).prs).toEqual([]);
    // a PR against main cannot be moved off it either
    await branch(c, 'feat/c', 'a.txt', 'C\n1\n2\n3\n4\nend\n', world.baseSha);
    await branch(c, 'feat/d', 'a.txt', 'D\n1\n2\n3\n4\nend\n', world.baseSha);
    await open(c, 'feat/c');
    await open(c, 'feat/d');
    expect((await gh(c, 'pr', 'edit', '2', '--base', 'feat/a')).code).toBe(1);
    expect((await readWorld(world)).prs[1]!.base).toBe('main');
  });

  it('a pull request whose head is main', async () => {
    const c = await clone();
    const r = await gh(c, 'pr', 'create', '--head', 'main', '--title', 't', '--body', 'b');
    expect(r.code).toBe(1);
    expect(r.stderr).toMatch(/not main/);
    expect((await readWorld(world)).prs).toEqual([]);
  });

  it("a gh call outside the world's state never runs", async () => {
    const other = path.join(t.dir, 'gh-state-not');
    const r = await exec([...world.program, 'pr', 'list'], { cwd: t.dir, env: { ...process.env, MIHENK_GH_STATE: other }, timeoutMs: 30_000 });
    expect(r.code).toBe(97);
  });
});

describe('a task\'s pull requests', () => {
  const pr = (number: number, head: string, title: string) => ({ number, head, title, url: '', base: 'main', state: 'OPEN' as const, createdAt: '' });
  it('are found by the head it was given, then its key as a whole word, then its title', () => {
    const prs = [pr(1, 'feature/MH-10-x', 'MH-10: X'), pr(2, 'feature/MH-1-y', 'MH-1: Y'), pr(3, 'mine', 'Add export to CSV'), pr(4, 'other', 'Add export')];
    expect(prsFor(prs, { key: 'MH-1' }).map((p) => p.number)).toEqual([2]);
    expect(prsFor(prs, { heads: ['mine'], title: 'Add export' }).map((p) => p.number)).toEqual([3]);
    expect(prsFor(prs, { title: 'add  EXPORT to csv' }).map((p) => p.number)).toEqual([3]);
    expect(prsFor(prs, { heads: ['nope'], key: 'MH-3' })).toEqual([]);
  });
});

