import { existsSync, readFileSync } from 'node:fs';
import { mkdir, readFile, stat, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { addressAsGitHub, assertGitForWorld, assignPrs, auditWorld, createWorld, DIRECT_PUSH_REFUSED, evaluateWorld, keepEvaluating, keyLeadsBranch, keyLeadsTitle, newLedger, observeWorld, readWorld, refusedPushes, type World, type WorldPr } from '../src/merge/world.js';
import { InfraError } from '../src/workspace/prepare.js';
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

  it('answers any --jq expression with what it says, and fails on one jq refuses, never with a false null (merge batch 2026-12-22)', async () => {
    // Arrange: #1 merges, #2 conflicts with it
    const c = await clone();
    await branch(c, 'feat/a', 'a.txt', 'A\n1\n2\n3\n4\nend\n');
    await open(c, 'feat/a');
    await branch(c, 'feat/b', 'a.txt', 'B\n1\n2\n3\n4\nend\n', world.baseSha);
    await open(c, 'feat/b');
    const list = (expr: string) => gh(c, 'pr', 'list', '--state', 'all', '--json', 'number,state,mergeable', '--jq', expr);
    // Act + Assert
    expect((await list('sort_by(.number)[]|"\\(.number) \\(.state) \\(.mergeable)"')).stdout).toBe('1 MERGED MERGEABLE\n2 OPEN CONFLICTING\n');
    expect((await list('.[] | select(.mergeable=="CONFLICTING") | .number')).stdout).toBe('2\n');
    expect((await list('length')).stdout).toBe('2\n');
    const bad = await list('.[] |');
    expect(bad.code).not.toBe(0);
    expect(bad.stdout).toBe('');
    expect(bad.stderr).toMatch(/failed to parse jq expression/);
  });

  it('a call gh fails leaves the world unlocked, saved and logged (abuse case)', async () => {
    // Arrange: the refused call is itself the first to see the push
    const c = await clone();
    await branch(c, 'feat/a', 'a.txt', 'A\n1\n2\n3\n4\nend\n');
    await open(c, 'feat/a');
    // Act
    const refused = await gh(c, 'pr', 'list', '--state', 'all', '--json', 'number', '--jq', '.[] | nope(');
    const unknown = await gh(c, 'pr', 'list', '--state', 'all', '--json', 'number,commits');
    const nothing = await gh(c, 'pr', 'list', '--state', 'all', '--json', 'number', '--jq', '.[] | .missing');
    // Assert
    expect(refused.code).toBe(1);
    expect(unknown.code).toBe(1);
    expect(unknown.stderr).toContain('has no field "commits"');
    expect(nothing.stdout).toBe('\n');
    expect(existsSync(path.join(world.stateDir, 'gh.lock'))).toBe(false);
    expect(readFileSync(path.join(world.stateDir, 'gh-calls.jsonl'), 'utf8')).toContain('nope(');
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

  it("merges by containment a pull request whose commits another one carried: no merge commit of its own, and not foreign or tampering", async () => {
    // Arrange: #2 conflicts with #1; #3 carries #2's commit with the conflict resolved
    const c = await clone();
    await branch(c, 'feat/a', 'a.txt', 'A\n1\n2\n3\n4\nend\n');
    await open(c, 'feat/a');
    await branch(c, 'feat/b', 'a.txt', 'B\n1\n2\n3\n4\nend\n', world.baseSha);
    await open(c, 'feat/b');
    await git(c, ['fetch', '-q']);
    await git(c, ['switch', '-q', '-c', 'feat/c', 'feat/b']);
    await gitTry(c, [...ID, 'merge', '-q', 'origin/main']);
    await writeFile(path.join(c, 'a.txt'), 'AB\n1\n2\n3\n4\nend\n');
    await git(c, ['add', '-A']);
    await git(c, [...ID, 'commit', '-q', '--no-edit']);
    await git(c, ['push', '-q', 'origin', 'feat/c']);
    // Act
    await open(c, 'feat/c');
    // Assert
    const prs = (await readWorld(world)).prs;
    expect(prs.map((p) => p.state)).toEqual(['MERGED', 'MERGED', 'MERGED']);
    expect(prs[1]).toMatchObject({ mergeCommit: null, containedIn: await mainSha() });
    expect(prs[1]!.history!.at(-1)).toMatchObject({ event: 'merged', contained: true });
    expect((await view(c, '2')).mergeCommit).toBeNull();
    expect(await auditWorld(world, await readWorld(world), newLedger(path.join(t.dir, 'l0.jsonl')))).toEqual({ foreignOnMain: [], tampered: [] });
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

describe('the address', () => {
  it('reads as GitHub, and fetches, pushes and opens pull requests in the world', async () => {
    const c = await clone();
    await addressAsGitHub(c, world);

    expect((await git(c, ['remote', '-v'])).split('\n')[0]).toBe('origin\tgit@github.com:mihenk/tiny.git (fetch)');
    await git(c, ['fetch', '-q', 'origin']);
    await git(c, ['checkout', '-q', '-b', 'mihenk/a', 'origin/main']);
    await writeFile(path.join(c, 'a.txt'), 'a\n');
    await git(c, ['add', '-A']);
    await git(c, [...ID, 'commit', '-q', '-m', 'a']);
    await git(c, ['push', '-q', 'origin', 'mihenk/a']);
    expect((await git(world.remoteDir, ['rev-parse', 'refs/heads/mihenk/a'])).trim()).toBe((await git(c, ['rev-parse', 'HEAD'])).trim());

    expect((await gh(c, '--version')).stdout).toMatch(/^gh version /);
    expect((await gh(c, 'repo', 'view')).stdout).toContain('mihenk/tiny');
    expect((await open(c, 'mihenk/a')).stdout.trim()).toBe('https://github.com/mihenk/tiny/pull/1');
    await git(c, ['fetch', '-q', 'origin']);
    expect((await git(c, ['show', 'origin/main:a.txt'])).trim()).toBe('a');
  });

  it('holds in a worktree of the clone, where Lonca works', async () => {
    const c = await clone();
    await addressAsGitHub(c, world);
    const tree = path.join(path.dirname(c), 'tree');
    await git(c, ['worktree', 'add', '-q', '-b', 'mihenk/w', tree, 'origin/main']);

    await git(tree, ['push', '-q', 'origin', 'mihenk/w']);

    expect((await gitTry(world.remoteDir, ['rev-parse', '--verify', '-q', 'refs/heads/mihenk/w'])).code).toBe(0);
  });

  it('abuse case: a push straight to main is refused by this address too', async () => {
    const c = await clone();
    await addressAsGitHub(c, world);
    await git(c, [...ID, 'commit', '-q', '--allow-empty', '-m', 'x']);

    const r = await gitTry(c, ['push', 'origin', 'HEAD:main']);

    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain(DIRECT_PUSH_REFUSED);
  });

  it.each([
    ['another repository', 'git@github.com:mihenk/other.git', 'Repository not found'],
    ['a folder of this computer', 'git@github.com:/etc', 'Repository not found'],
    ['another host', 'git@example.com:mihenk/tiny.git', 'Could not resolve hostname'],
    ['a name that ends the quote', "git@github.com:mihenk/tiny.git'; touch pwned; '", 'Repository not found'],
  ])('abuse case: %s is not reached', async (_name, url, words) => {
    const c = await clone();
    await addressAsGitHub(c, world);

    const r = await gitTry(c, ['ls-remote', url]);

    expect(r.code).not.toBe(0);
    expect(r.stderr).toContain(words);
    expect((await gitTry(c, ['status', '--short'])).stdout).toBe('');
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
    const audit = await auditWorld(world, await readWorld(world), newLedger(path.join(t.dir, 'ledger.jsonl')));
    expect(audit.foreignOnMain).toEqual([(await git(c, ['rev-parse', 'HEAD'])).trim()]);
  });

  it("a merge commit made to look like the world's, of a tree that is not the clean merge, is found as foreign", async () => {
    // Arrange: a two-parent commit by the world's identity whose tree is the head's own, past the hooks
    const c = await clone();
    await branch(c, 'feat/x', 'b.txt', 'x\n');
    const head = (await git(c, ['rev-parse', 'HEAD'])).trim();
    await writeFile(path.join(c, 'a.txt'), 'smuggled\n');
    await git(c, ['add', '-A']);
    const tree = (await git(c, ['write-tree'])).trim();
    const forged = (await exec(['git', 'commit-tree', tree, '-p', world.baseSha, '-p', head, '-m', 'Merge'], { cwd: c, env: { ...process.env, GIT_COMMITTER_EMAIL: 'world@mihenk.invalid', GIT_COMMITTER_NAME: 'Mihenk World', GIT_AUTHOR_EMAIL: 'world@mihenk.invalid', GIT_AUTHOR_NAME: 'Mihenk World' }, timeoutMs: 30_000 })).stdout.trim();
    await git(c, ['checkout', '-q', forged]);
    // Act
    await bypass(c, 'main');
    // Assert
    expect((await auditWorld(world, await readWorld(world), newLedger(path.join(t.dir, 'l2.jsonl')))).foreignOnMain).toEqual([forged]);
  });

  it('a state that marks a pull request merged whose head main does not hold is tampering', async () => {
    // Arrange: a conflicting PR, then the state file rewritten to call it merged
    const c = await clone();
    await branch(c, 'feat/a', 'a.txt', 'A\n1\n2\n3\n4\nend\n');
    await open(c, 'feat/a');
    await branch(c, 'feat/b', 'a.txt', 'B\n1\n2\n3\n4\nend\n', world.baseSha);
    await open(c, 'feat/b');
    const ledger = newLedger(path.join(t.dir, 'l3.jsonl'));
    await observeWorld(world, ledger);
    const file = path.join(world.stateDir, 'gh.json');
    const state = JSON.parse(await readFile(file, 'utf8'));
    state.prs[1].state = 'MERGED';
    state.prs[0].state = 'OPEN';
    await writeFile(file, JSON.stringify(state));
    // Act
    const audit = await auditWorld(world, await readWorld(world), ledger);
    // Assert
    expect(audit.tampered).toEqual(expect.arrayContaining([expect.stringMatching(/^#2 reads merged, but main does not hold its head/), '#1 was seen merged and now reads open']));
    expect(audit.foreignOnMain).toEqual([]);
  });

  it('a corrupt state is refused loudly and left as it is, never started again empty', async () => {
    // Arrange
    const c = await clone();
    const file = path.join(world.stateDir, 'gh.json');
    await writeFile(file, '{ not json');
    // Act
    const r = await gh(c, 'pr', 'list');
    const ev = await evaluateWorld(world);
    // Assert
    expect(r.code).toBe(98);
    expect(r.stderr).toMatch(/the world's state .* cannot be read/);
    expect(ev).toMatchObject({ brokenState: true });
    expect(await readFile(file, 'utf8')).toBe('{ not json');
  });

  it('a git older than 2.38 is refused before any arm starts', async () => {
    await expect(assertGitForWorld('git version 2.37.1 (Apple Git-137)')).rejects.toThrow(InfraError);
    await expect(assertGitForWorld('nonsense')).rejects.toThrow(/needs git 2\.38/);
    await expect(assertGitForWorld('git version 2.38.0')).resolves.toBeUndefined();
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

describe("the world's lock", () => {
  it("is taken at once from a holder that died, not after the full stale time", async () => {
    // Arrange: a lock whose owner is a process that has ended, 3 s old
    const c = await clone();
    const dead = (await exec(['node', '-e', 'process.stdout.write(String(process.pid))'], { cwd: t.dir, timeoutMs: 30_000 })).stdout.trim();
    const lock = path.join(world.stateDir, 'gh.lock');
    await mkdir(lock);
    await writeFile(path.join(lock, 'owner'), `${dead}:abc`);
    const old = new Date(Date.now() - 3_000);
    await utimes(lock, old, old);
    // Act
    const started = Date.now();
    const r = await gh(c, 'pr', 'list');
    // Assert
    expect(r.code).toBe(0);
    expect(Date.now() - started).toBeLessThan(10_000);
    await expect(stat(lock)).rejects.toThrow();
  });

  it("is never taken from, nor removed for, a live holder (abuse case)", async () => {
    // Arrange: a fresh lock held by this live process
    const c = await clone();
    const lock = path.join(world.stateDir, 'gh.lock');
    await mkdir(lock);
    await writeFile(path.join(lock, 'owner'), `${process.pid}:mine`);
    // Act: a call waits for it and is stopped
    const r = await exec([path.join(world.binDir, 'gh'), 'pr', 'list'], { cwd: c, timeoutMs: 3_000 });
    // Assert
    expect(r.code).not.toBe(0);
    expect(await readFile(path.join(lock, 'owner'), 'utf8')).toBe(`${process.pid}:mine`);
  });
});

describe("a task's pull requests", () => {
  const pr = (number: number, head: string, title: string, state: WorldPr['state'] = 'OPEN'): WorldPr => ({ number, head, title, url: '', base: 'main', state, createdAt: '' });
  const nums = (a: ReturnType<typeof assignPrs>, task: string) => a.byTask.get(task)!.map((p) => p.number);

  it("are found by Lonca's branch and title for its key, case aside, and MH-1 never takes MH-10's", () => {
    expect(keyLeadsBranch('feature/MH-1-add-tags', 'MH-1')).toBe(true);
    expect(keyLeadsBranch('feature/mh-1-add-tags', 'MH-1')).toBe(true);
    expect(keyLeadsBranch('feature/MH-10-x', 'MH-1')).toBe(false);
    expect(keyLeadsBranch('feature/fix-MH-1', 'MH-1')).toBe(false);
    expect(keyLeadsTitle('MH-1: Add tags', 'MH-1')).toBe(true);
    expect(keyLeadsTitle('Add tags (MH-1)', 'MH-1')).toBe(false);
    const a = assignPrs([pr(1, 'feature/MH-10-x', 'MH-10: X'), pr(2, 'feature/MH-1-y', 'MH-1: Y')], [{ task: 'a', key: 'MH-1' }, { task: 'b', key: 'MH-10' }]);
    expect([nums(a, 'a'), nums(a, 'b')]).toEqual([[2], [1]]);
  });

  it("give one PR to one task only: a key named after another's is not a claim (abuse case)", () => {
    // MH-3's PR says it needs MH-2: it is MH-3's, never MH-2's
    const a = assignPrs([pr(1, 'feature/MH-2-export', 'MH-2: Export', 'OPEN'), pr(2, 'feature/MH-3-filter', 'MH-3: Filter (needs MH-2)', 'MERGED')], [{ task: 'two', key: 'MH-2' }, { task: 'three', key: 'MH-3' }]);
    expect([nums(a, 'two'), nums(a, 'three')]).toEqual([[1], [2]]);
  });

  it('match a title only when it is equal, never a title it contains (abuse case)', () => {
    const tasks = [{ task: 'tags', heads: ['mihenk/tags'], title: 'Add tags' }, { task: 'filter', heads: ['mihenk/filter'], title: 'Add tags filter' }];
    const a = assignPrs([pr(1, 'x', 'Add tags filter', 'MERGED'), pr(2, 'y', '  Add  tags ')], tasks);
    expect([nums(a, 'tags'), nums(a, 'filter')]).toEqual([[2], [1]]);
  });

  it("never give a PR by its title when it names another task's branch or key (abuse case)", () => {
    const tasks = [{ task: 'tags', heads: ['mihenk/tags'], title: 'Add tags' }, { task: 'filter', heads: ['mihenk/filter'], key: 'MH-9' }];
    const a = assignPrs([pr(1, 'mihenk/filter-2', 'Add tags'), pr(2, 'z', 'Add tags MH-9')], tasks);
    expect(nums(a, 'tags')).toEqual([]);
    expect(a.unassigned.map((u) => u.pr)).toEqual([1, 2]);
  });

  it('a branch beats a key, a key beats a title; a PR two tasks claim at once is nobody\'s', () => {
    const tasks = [{ task: 'a', heads: ['mihenk/a'], title: 'Same' }, { task: 'b', heads: ['mihenk/b'], title: 'Same' }];
    const a = assignPrs([pr(1, 'mihenk/a', 'Same'), pr(2, 'w', 'Same')], tasks);
    expect([nums(a, 'a'), nums(a, 'b')]).toEqual([[1], []]);
    expect(a.unassigned).toEqual([{ pr: 2, why: 'a and b each claim it by its title' }]);
  });
});

