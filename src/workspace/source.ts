import { execFile } from 'node:child_process';
import { mkdir, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { SHA40 } from '../tasks/loader.js';
import type { LoadedFixture } from '../tasks/types.js';
import { exec } from '../util/exec.js';
import { copyTree, isDir, sha256 } from '../util/fs.js';
import { gitEnv } from '../util/git.js';
import { privateDir } from '../util/private.js';
import { cacheRoot } from './cache.js';

/*
 * Real tasks are fetched by commit from the repository a fixture names. One
 * source store per URL is kept under Mihenk's cache (`sources/`): a bare
 * repository holding only the base commits the tasks name, each fetched at
 * depth 1, so no later commit (the fix) is ever on disk. `mihenk fetch` fills it ahead of a run so that runs need no
 * network; with `--offline` a missing commit is a setup error, never a fetch.
 *
 * The attempt never sees the mirror: it gets a history-free export of the
 * base commit (`exportCommit`), so the upstream fix is not in its object
 * store and no remote points upstream.
 */

export type SourceOptions = {
  /** Never touch the network: a missing commit is a setup error. */
  offline: boolean;
  /** Where "fetching …" is said. */
  log: (line: string) => void;
};

const options: SourceOptions = { offline: false, log: (line) => process.stderr.write(`${line}\n`) };

export function setSourceOptions(o: Partial<SourceOptions>): void {
  Object.assign(options, o);
}

export function sourceOptions(): Readonly<SourceOptions> {
  return options;
}

/** A failure to provide a real task's base: before the tool got the task, so `infra` in a run, a failed check in `validate`. */
export class SourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SourceError';
  }
}

const execFileP = promisify(execFile);
const NETWORK_TIMEOUT_MS = 60 * 60_000;

/** `org/repo` of a git URL (https, ssh, scp-like or a local path); the last two path segments. */
export function repoSlug(url: string): { host: string | null; org: string; repo: string } {
  let rest = url.trim().replace(/\/+$/, '').replace(/\.git$/, '');
  let host: string | null = null;
  const scheme = /^[a-z][a-z0-9+.-]*:\/\/(?:[^@/]+@)?([^/:]+)(?::\d+)?\/(.*)$/i.exec(rest);
  const scp = /^(?:[^@/]+@)?([^/:]+):(?!\/)(.*)$/.exec(rest);
  if (scheme && !/^file:/i.test(rest)) {
    host = scheme[1]!.toLowerCase();
    rest = scheme[2]!;
  } else if (scp && !rest.startsWith('/')) {
    host = scp[1]!.toLowerCase();
    rest = scp[2]!;
  } else rest = rest.replace(/^file:\/\//i, '');
  const parts = rest.split('/').filter(Boolean);
  return { host, org: parts[parts.length - 2] ?? '', repo: parts[parts.length - 1] ?? '' };
}

/** The mirror of a source URL under the cache: readable name, the URL's hash to keep two URLs apart. */
export function mirrorDir(url: string): string {
  const { org, repo } = repoSlug(url);
  const name = `${org}-${repo}`.replace(/[^A-Za-z0-9._-]+/g, '_').replace(/^[-_.]+/, '') || 'repo';
  return path.join(cacheRoot(), 'sources', `${name}-${sha256(url.trim()).slice(0, 12)}.git`);
}

async function gitIn(dir: string, args: string[], timeoutMs = 120_000) {
  return exec(['git', ...args], { cwd: dir, env: gitEnv(), timeoutMs, maxCapture: 1024 * 1024 });
}

/** Whether the mirror has `sha` as a commit, named by exactly that sha. */
async function hasCommit(mirror: string, sha: string): Promise<boolean> {
  if (!(await isDir(mirror))) return false;
  const r = await gitIn(mirror, ['rev-parse', '-q', '--verify', `${sha}^{commit}`]);
  return r.code === 0 && r.stdout.trim() === sha;
}

/** One mirror operation at a time per mirror, within this process. */
const locks = new Map<string, Promise<unknown>>();
async function locked<T>(key: string, f: () => Promise<T>): Promise<T> {
  const before = locks.get(key) ?? Promise.resolve();
  const p = before.catch(() => undefined).then(f);
  locks.set(key, p);
  try {
    return await p;
  } finally {
    if (locks.get(key) === p) locks.delete(key);
  }
}

export type EnsureResult = { mirror: string; fetched: boolean; migrated?: boolean };

/**
 * A mirror made by an earlier Mihenk with `git clone --mirror`: it holds the
 * repository's whole history, the upstream fixes included. Such a mirror has
 * an `origin` remote; a base-only store has none.
 */
async function isLegacyMirror(mirror: string): Promise<boolean> {
  if (!(await isDir(mirror))) return false;
  return (await gitIn(mirror, ['config', '--get', 'remote.origin.url'])).code === 0;
}

async function newStore(dir: string): Promise<void> {
  await mkdir(path.dirname(dir), { recursive: true });
  const r = await exec(['git', 'init', '-q', '--bare', dir], { cwd: path.dirname(dir), env: gitEnv(), timeoutMs: 60_000 });
  if (r.code !== 0) throw new SourceError(`could not make the source store ${dir}: ${(r.stderr || r.stdout).trim()}`);
}

/**
 * Turn a full mirror into a base-only store, without the network: every
 * commit it pinned (and `also`, when it has it) is fetched from it at depth
 * 1 into a fresh store, which then takes its place. The history, and with it
 * every upstream fix, is gone from the disk.
 */
async function migrateLegacy(mirror: string, also: string[], log: (line: string) => void): Promise<void> {
  log(`rebuilding ${mirror} with the pinned base commits only (it held the whole history, fixes included)…`);
  const keep = (await gitIn(mirror, ['for-each-ref', '--format=%(objectname)', 'refs/mihenk/keep/'])).stdout.split('\n').filter((x) => SHA40.test(x));
  const wanted: string[] = [...new Set([...keep, ...also])];
  const present: string[] = [];
  for (const sha of wanted) if (await hasCommit(mirror, sha)) present.push(sha);
  const staging = `${mirror}.rebuild-${process.pid}-${Date.now()}`;
  await newStore(staging);
  try {
    if (present.length) {
      // a fetch by object id from the old mirror, which this process is about to remove
      await gitIn(mirror, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);
      const r = await gitIn(staging, ['fetch', '-q', '--depth', '1', '--no-tags', mirror, ...present.map((x) => `${x}:refs/mihenk/keep/${x}`)], NETWORK_TIMEOUT_MS);
      if (r.code !== 0) throw new SourceError(`could not rebuild ${mirror}: ${(r.stderr || r.stdout).trim().split('\n').pop()}`);
    }
    const old = `${mirror}.legacy-${process.pid}-${Date.now()}`;
    await rename(mirror, old);
    await rename(staging, mirror);
    await rm(old, { recursive: true, force: true });
  } catch (e) {
    await rm(staging, { recursive: true, force: true });
    throw e;
  }
}

/**
 * Make sure the source store of `url` holds commit `sha`: nothing when it
 * does; a fetch of that one commit at depth 1 (said through the log) when it
 * does not and the network is allowed; a `SourceError` naming `mihenk fetch`
 * when it is not. Only base commits are ever fetched, never a branch, so the
 * upstream fix is not on disk at all. The commit is pinned under
 * refs/mihenk/keep/ so nothing can take it away. A full mirror left by an
 * earlier Mihenk is rebuilt the first time it is used.
 */
export async function ensureCommit(url: string, sha: string, o: Partial<SourceOptions> = {}): Promise<EnsureResult> {
  const opt = { ...options, ...o };
  if (!SHA40.test(sha)) throw new SourceError(`"${sha}" is not a full 40-character lowercase hex sha`);
  const mirror = mirrorDir(url);
  return locked(mirror, async () => {
    let migrated = false;
    if (await isLegacyMirror(mirror)) {
      await migrateLegacy(mirror, [sha], opt.log);
      migrated = true;
    }
    if (await hasCommit(mirror, sha)) return { mirror, fetched: false, ...(migrated ? { migrated } : {}) };
    if (opt.offline) {
      throw new SourceError(
        `commit ${sha} of ${url} is not in the local source store (${mirror}) and --offline forbids fetching: run \`mihenk fetch\` with the network first`,
      );
    }
    if (!(await isDir(mirror))) {
      const staging = `${mirror}.staging-${process.pid}-${Date.now()}`;
      await newStore(staging);
      try {
        await rename(staging, mirror);
      } catch {
        // another process made the store first
        await rm(staging, { recursive: true, force: true });
      }
    }
    opt.log(`fetching commit ${sha.slice(0, 12)} of ${url} (that commit only, no history)…`);
    const r = await gitIn(mirror, ['fetch', '-q', '--depth', '1', '--no-tags', url, `${sha}:refs/mihenk/keep/${sha}`], NETWORK_TIMEOUT_MS);
    if (!(await hasCommit(mirror, sha))) {
      throw new SourceError(`commit ${sha} is not in ${url}${r.code !== 0 ? `: ${(r.stderr || r.stdout).trim().split('\n').pop() ?? `exit ${r.code}`}` : ''}`);
    }
    await gitIn(mirror, ['update-ref', `refs/mihenk/keep/${sha}`, sha]);
    return { mirror, fetched: true, ...(migrated ? { migrated } : {}) };
  });
}

export type TreeEntry = { mode: string; type: string; blob: string; path: string };

const treeCache = new Map<string, Promise<TreeEntry[]>>();

/** Every entry of the commit's tree, recursively (`git ls-tree -r`). */
export async function treeEntries(url: string, sha: string): Promise<TreeEntry[]> {
  const key = `${url}\0${sha}`;
  let p = treeCache.get(key);
  if (!p) {
    p = (async () => {
      const { mirror } = await ensureCommit(url, sha);
      const { stdout } = await execFileP('git', ['ls-tree', '-r', '-z', '--full-tree', sha], { cwd: mirror, env: gitEnv(), maxBuffer: 1 << 30, encoding: 'buffer' });
      const out: TreeEntry[] = [];
      for (const rec of stdout.toString('utf8').split('\0')) {
        const m = /^(\d+) (\w+) ([0-9a-f]+)\t([\s\S]+)$/.exec(rec);
        if (m) out.push({ mode: m[1]!, type: m[2]!, blob: m[3]!, path: m[4]! });
      }
      return out;
    })();
    p.catch(() => treeCache.delete(key));
    treeCache.set(key, p);
  }
  return p;
}

/** A blob of the mirror, as bytes. */
export async function readBlob(url: string, blob: string): Promise<Buffer> {
  const mirror = mirrorDir(url);
  const { stdout } = await execFileP('git', ['cat-file', 'blob', blob], { cwd: mirror, env: gitEnv(), maxBuffer: 1 << 30, encoding: 'buffer' });
  return stdout;
}

/** Submodules (gitlinks) of the commit's tree: not supported, an export would leave them empty. */
export async function submodulesOf(url: string, sha: string): Promise<string[]> {
  return (await treeEntries(url, sha)).filter((e) => e.mode === '160000').map((e) => e.path);
}

/**
 * Files of the commit that are Git LFS pointers by the tree's .gitattributes
 * (`filter=lfs`): an export leaves the pointers as they are.
 */
export async function lfsPatternsOf(url: string, sha: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await treeEntries(url, sha)) {
    if (path.posix.basename(e.path) !== '.gitattributes' || e.type !== 'blob') continue;
    for (const line of (await readBlob(url, e.blob)).toString('utf8').split('\n')) {
      if (/\bfilter=lfs\b/.test(line)) out.push(`${e.path}: ${line.trim()}`);
    }
  }
  return out;
}

/** The repository's published packages at the commit: the name and version of every package.json that is not private. */
export async function packagesOf(url: string, sha: string): Promise<{ name: string; version: string | null; bins: string[] }[]> {
  const out: { name: string; version: string | null; bins: string[] }[] = [];
  for (const e of await treeEntries(url, sha)) {
    if (path.posix.basename(e.path) !== 'package.json' || e.type !== 'blob' || e.path.split('/').includes('node_modules')) continue;
    try {
      const doc = JSON.parse((await readBlob(url, e.blob)).toString('utf8')) as { name?: unknown; version?: unknown; private?: unknown; bin?: unknown };
      if (typeof doc.name === 'string' && doc.name && doc.private !== true) out.push({ name: doc.name, version: typeof doc.version === 'string' ? doc.version : null, bins: binsOf(doc.name, doc.bin) });
    } catch {
      // a fixture's broken package.json names no package
    }
  }
  return out;
}

/** The commands a package.json's `bin` declares: a string is one named after the package (its scope dropped). */
export function binsOf(name: string, bin: unknown): string[] {
  if (typeof bin === 'string') return [name.replace(/^@[^/]+\//, '')];
  if (bin && typeof bin === 'object' && !Array.isArray(bin)) return Object.keys(bin);
  return [];
}

/**
 * Write the tree of `sha` into `dest` (which must not exist), with no git
 * history: the index is a private file, the mirror is only read. Not `git
 * archive`, whose `export-ignore` attribute would drop files a repository
 * keeps out of its release tarballs (tests, often). Submodules are refused;
 * LFS pointers stay pointers.
 */
export async function exportCommit(url: string, sha: string, dest: string): Promise<void> {
  const { mirror } = await ensureCommit(url, sha);
  const subs = await submodulesOf(url, sha);
  if (subs.length) throw new SourceError(`commit ${sha.slice(0, 12)} of ${url} has submodules (${subs.slice(0, 5).join(', ')}${subs.length > 5 ? ', …' : ''}): not supported`);
  await mkdir(dest, { recursive: true });
  const work = await privateDir('export');
  try {
    const env = gitEnv({ GIT_INDEX_FILE: path.join(work, 'index'), GIT_DIR: mirror, GIT_WORK_TREE: dest });
    for (const args of [['read-tree', sha], ['checkout-index', '-a', '-f']]) {
      const r = await exec(['git', ...args], { cwd: dest, env, timeoutMs: 30 * 60_000 });
      if (r.code !== 0) throw new SourceError(`could not export ${sha.slice(0, 12)} of ${url}: ${(r.stderr || r.stdout).trim().split('\n').pop()}`);
    }
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** The fixture's source tree at the task's base: a copy of repo/, or an export of the upstream commit. */
export async function materializeBase(fixture: LoadedFixture, dest: string): Promise<void> {
  if (fixture.repoDir) return copyTree(fixture.repoDir, dest);
  if (!fixture.spec.source || !fixture.base) throw new SourceError(`fixture ${fixture.spec.id} has neither a repo/ folder nor a base commit to export`);
  await exportCommit(fixture.spec.source.git, fixture.base, dest);
}

/** Every (url, sha) the tasks need, once. */
export function wantedCommits(fixtures: LoadedFixture[]): { url: string; sha: string; tasks: number }[] {
  const by = new Map<string, { url: string; sha: string; tasks: number }>();
  for (const f of fixtures) {
    if (!f.spec.source || !f.base) continue;
    const k = `${f.spec.source.git}\0${f.base}`;
    const e = by.get(k) ?? { url: f.spec.source.git, sha: f.base, tasks: 0 };
    e.tasks++;
    by.set(k, e);
  }
  return [...by.values()];
}

/**
 * Bring every commit the tasks need into the mirrors. Returns one line per
 * commit: present, fetched, or the error. `offline`: nothing is fetched and a
 * missing commit is reported.
 */
export async function fetchAll(fixtures: LoadedFixture[], o: Partial<SourceOptions> = {}): Promise<{ url: string; sha: string; state: 'present' | 'fetched' | 'missing'; error?: string }[]> {
  const out: { url: string; sha: string; state: 'present' | 'fetched' | 'missing'; error?: string }[] = [];
  for (const w of wantedCommits(fixtures)) {
    try {
      const r = await ensureCommit(w.url, w.sha, o);
      out.push({ url: w.url, sha: w.sha, state: r.fetched ? 'fetched' : 'present' });
    } catch (e) {
      out.push({ url: w.url, sha: w.sha, state: 'missing', error: (e as Error).message });
    }
  }
  return out;
}
