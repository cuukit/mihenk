import { createHash } from 'node:crypto';
import { readdirSync } from 'node:fs';
import { lstat, mkdir, readdir, readFile, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { graderEnv } from '../adapters/env.js';
import { walkEntries } from '../grader/protect.js';
import type { Fixture, LoadedFixture } from '../tasks/types.js';
import { exec, describeExit } from '../util/exec.js';
import { cloneDir, cloneDirsAtOnce, isDir, sha256 } from '../util/fs.js';
import { privateDir } from '../util/private.js';
import { timed } from '../util/timings.js';
import { withGradingTmp } from '../util/tmp.js';
import { cacheRoot } from './cache.js';
import { shareWithSiblings } from './share.js';
import { materializeBase, readBlob, treeEntries } from './source.js';

export { cacheRoot };

const LOCKFILES = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock']);
const DEFAULT_TIMEOUT_MINUTES = 10;
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const INSTALL_VERBS = new Set(['install', 'i', 'ci', 'add']);

/** Each grading command's limit for a fixture. */
export function commandTimeoutMs(fixture: Fixture): number {
  return (fixture.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES) * 60_000;
}

/**
 * The fixture's install commands as Mihenk runs them: a package manager's
 * install gets --ignore-scripts unless the fixture says it needs its
 * packages' lifecycle scripts (`install_scripts: true`).
 */
export function installCommands(fixture: Fixture): string[][] {
  if (fixture.installScripts) return fixture.install;
  return fixture.install.map((argv) =>
    PACKAGE_MANAGERS.has(path.basename(argv[0] ?? '')) && INSTALL_VERBS.has(argv[1] ?? '') && !argv.includes('--ignore-scripts') ? [...argv, '--ignore-scripts'] : argv,
  );
}

/**
 * Set for every install Mihenk runs and for the Lonca arm's (the same
 * values, src/adapters/lonca/install.ts). A package manager installs no git
 * hook itself, but a repository's own `prepare`/`postinstall` can (husky):
 * with scripts off that never runs, and where a fixture needs its scripts,
 * husky (read in 9.1.7's own source: `index.js` returns before touching git
 * when `HUSKY` is `0`) still writes no hook in either arm. A hook the tool
 * did not write would run in one arm's commits and not the other's.
 */
export const INSTALL_ENV = { HUSKY: '0' } as const;

/** The environment of the fixture's install in `dir`: the grader's allow-list and `INSTALL_ENV`. */
export function installEnv(dir: string): NodeJS.ProcessEnv {
  return { ...graderEnv(dir), ...INSTALL_ENV };
}

const isManifest = (base: string) => base === 'package.json' || LOCKFILES.has(base);

/** Manifests and lockfiles of a work tree, `node_modules` and `.git` never entered: [path, sha256 of the bytes], sorted. */
async function manifestsOfDir(root: string): Promise<[string, string][]> {
  const out: [string, string][] = [];
  async function walk(dir: string, rel: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.name === 'node_modules' || (!rel && e.name === '.git')) continue;
      if (e.isDirectory()) await walk(path.join(dir, e.name), r);
      else if (e.isFile() && isManifest(e.name)) out.push([r, sha256(await readFile(path.join(dir, e.name)))]);
    }
  }
  await walk(root, '');
  return out.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

/** A commit's manifests never change: read once per process. */
const baseManifests = new Map<string, Promise<[string, string][]>>();

/** The base's manifests: from repo/, or read from the mirror at the base commit without exporting it. */
async function manifestsOfBase(fixture: LoadedFixture): Promise<[string, string][]> {
  if (fixture.repoDir) return manifestsOfDir(fixture.repoDir);
  const key = `${fixture.spec.source!.git}\0${fixture.base}`;
  let p = baseManifests.get(key);
  if (!p) {
    p = manifestsOfCommit(fixture);
    p.catch(() => baseManifests.delete(key));
    baseManifests.set(key, p);
  }
  return p;
}

async function manifestsOfCommit(fixture: LoadedFixture): Promise<[string, string][]> {
  const src = fixture.spec.source!;
  const out: [string, string][] = [];
  for (const e of await treeEntries(src.git, fixture.base!)) {
    if (e.type !== 'blob' || e.mode === '120000' || e.path.split('/').includes('node_modules') || !isManifest(path.posix.basename(e.path))) continue;
    out.push([e.path, sha256(await readBlob(src.git, e.blob))]);
  }
  return out.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
}

const manifestsDigest = (m: [string, string][]) => sha256(m.map(([p, h]) => `${p}\0${h}`).join('\0'));

/**
 * The key of an installed dependency set: the fixture, the commands as run,
 * the Node version, the base commit of a real task (each base its own slot),
 * every package.json and every lockfile of the base tree. No lockfile, no
 * cache: without one an install is not reproducible.
 */
function slotKey(fixture: LoadedFixture, manifests: [string, string][]): string | null {
  if (!fixture.spec.install.length || !manifests.some(([p]) => LOCKFILES.has(path.posix.basename(p)))) return null;
  // INSTALL_ENV can change what is installed only where scripts run; elsewhere the slots made before it stay valid
  const env = fixture.spec.installScripts ? [JSON.stringify(INSTALL_ENV)] : [];
  const parts: string[] = [fixture.spec.id, JSON.stringify(installCommands(fixture.spec)), ...env, process.version, ...(fixture.base ? [`base ${fixture.base}`] : [])];
  for (const [p, h] of manifests) parts.push(p, h);
  return sha256(parts.join('\0'));
}

/** The key the cache would give the tree in `repoDir` (null: not cacheable). */
export async function depsKey(fixture: Fixture, repoDir: string): Promise<string | null> {
  return slotKey({ spec: fixture, dir: '', repoDir, hash: '' }, await manifestsOfDir(repoDir));
}

/** A content digest of a tree: names, kinds, file contents and link targets (links are never followed). */
export async function treeDigest(root: string): Promise<string> {
  const h = createHash('sha256');
  const entries = (await walkEntries(root)).sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  for (const e of entries) {
    h.update(`${e.kind}\0${e.rel}\0`);
    const p = path.join(root, e.rel);
    if (e.kind === 'file') h.update(await readFile(p));
    else if (e.kind === 'link') h.update(await readlink(p));
    h.update('\0');
  }
  return h.digest('hex');
}

export type InstallResult = { ok: boolean; cached: boolean; log: string; /** Wall time of bringing the dependencies in: the install, or the copy from the cache (with its population the first time). */ ms: number };

async function runInstall(fixture: Fixture, dir: string, signal?: AbortSignal): Promise<{ ok: boolean; log: string }> {
  let log = '';
  for (const argv of installCommands(fixture)) {
    const r = await exec(argv, { cwd: dir, env: installEnv(dir), timeoutMs: commandTimeoutMs(fixture), signal, track: true });
    log += `$ ${argv.join(' ')}\n${r.stdout}${r.stderr}[${describeExit(r)}]\n`;
    if (r.code !== 0) return { ok: false, log };
  }
  return { ok: true, log };
}

async function setWritable(dirs: string | string[], writable: boolean): Promise<void> {
  const list = typeof dirs === 'string' ? [dirs] : dirs;
  await exec(['chmod', '-R', writable ? 'u+w' : 'a-w', ...list], { cwd: path.dirname(list[0]!), timeoutMs: 300_000 });
}

const DIGEST_FILE = 'digest';
/** What this process recorded at population, per slot: a digest file rewritten on disk does not pass either. */
const recorded = new Map<string, string>();
/** Slots whose content this process has checked (or made) and found good. */
const verified = new Set<string>();
let trustVerified = false;

/**
 * Within `validate` no tool runs and every branch graded is Mihenk's or the
 * task author's, so nothing can change a slot between two gradings: a slot
 * checked once in the process is not read again. A run never sets this: the
 * code it grades is a tool's, and a tool's tests run where they could reach
 * the cache.
 */
export function trustCheckedSlots(on: boolean): void {
  trustVerified = on;
  if (!on) {
    verified.clear();
    masters.clear();
  }
}
const populating = new Map<string, Promise<{ slot: string | null; log: string }>>();

async function slotIsGood(slot: string): Promise<{ ok: boolean; why: string }> {
  if (!(await isDir(slot))) return { ok: false, why: 'absent' };
  let want: string;
  try {
    want = (await readFile(path.join(slot, DIGEST_FILE), 'utf8')).trim();
  } catch {
    return { ok: false, why: 'no digest recorded' };
  }
  const mine = recorded.get(slot);
  if (mine && mine !== want) return { ok: false, why: 'the digest file changed since this process populated the slot' };
  if (trustVerified && verified.has(slot)) return { ok: true, why: '' };
  const got = await slotDigest(slot);
  if (got !== want) return { ok: false, why: `content digest ${got.slice(0, 12)} differs from the recorded ${want.slice(0, 12)}` };
  verified.add(slot);
  return { ok: true, why: '' };
}

/**
 * The cache slot for a fixture's untouched base, populated from the base tree
 * alone (never from a tool's branch), made read-only and recorded by a
 * content digest. Before each use the digest is checked (within `validate`,
 * once per process: `trustCheckedSlots`); a slot that changed is removed and
 * populated again, and the log says so.
 */
export async function baseDeps(fixture: LoadedFixture, signal?: AbortSignal): Promise<{ slot: string | null; key: string | null; log: string; manifests: string | null }> {
  const manifests = await timed('deps: manifests of the base', () => manifestsOfBase(fixture));
  const key = slotKey(fixture, manifests);
  if (!key) return { slot: null, key: null, log: '', manifests: null };
  const slot = path.join(cacheRoot(), 'deps', fixture.spec.id, key);
  let log = '';
  const check = await timed('deps: slot digest check', () => slotIsGood(slot));
  if (check.ok) return { slot, key, log, manifests: manifestsDigest(manifests) };
  if (check.why !== 'absent') {
    log += `== dependency cache ${key.slice(0, 12)} rejected (${check.why}): populating it again\n`;
    await setWritable(slot, true).catch(() => undefined);
    await rm(slot, { recursive: true, force: true });
    recorded.delete(slot);
    verified.delete(slot);
    masters.delete(slot);
  }
  let p = populating.get(slot);
  if (!p) {
    // shared by every grading that waits for it: a temp dir of its own, not the first waiter's
    p = withGradingTmp(async () => {
      const work = await privateDir('deps');
      try {
        const repo = path.join(work, 'repo');
        await materializeBase(fixture, repo);
        const before = await walkEntries(repo);
        const inst = await timed('deps: populate the slot (install)', () => runInstall(fixture.spec, repo, signal));
        if (!inst.ok) return { slot: null, log: inst.log };
        const outputs = await installOutputs(repo, before);
        const staging = path.join(path.dirname(slot), `.staging-${path.basename(work)}`);
        await mkdir(path.join(staging, 'tree'), { recursive: true });
        for (const rel of outputs) {
          await mkdir(path.dirname(path.join(staging, 'tree', rel)), { recursive: true });
          await rename(path.join(repo, rel), path.join(staging, 'tree', rel));
        }
        await writeFile(path.join(staging, OUTPUTS_FILE), `${JSON.stringify(outputs)}\n`);
        // only room is at stake: a tree that could not share is whole and is kept
        const note = await timed('deps: share with the other slots', () => shareWithSiblings(path.join(staging, 'tree'), siblingTrees(path.dirname(slot), slot))).then(
          () => '',
          (e: Error) => `sharing files with the other cached versions failed: ${e.message}\n`,
        );
        const digest = await slotDigest(staging);
        await writeFile(path.join(staging, DIGEST_FILE), `${digest}\n`);
        await setWritable(staging, false);
        let ours = true;
        try {
          await rename(staging, slot);
        } catch {
          // another process filled the slot first
          ours = false;
          await setWritable(staging, true);
          await rm(staging, { recursive: true, force: true });
        }
        recorded.set(slot, (await readFile(path.join(slot, DIGEST_FILE), 'utf8')).trim());
        // the digest was taken from the very tree now in the slot; another process's slot is read at the next check
        if (ours) verified.add(slot);
        return { slot, log: `${inst.log}dependencies of the untouched base cached as ${key.slice(0, 12)} (${outputs.join(', ') || 'nothing new'})\n${note}` };
      } finally {
        await rm(work, { recursive: true, force: true });
      }
    });
    populating.set(slot, p);
    p.finally(() => populating.delete(slot)).catch(() => undefined);
  }
  const r = await p;
  return { slot: r.slot, key, log: log + r.log, manifests: manifestsDigest(manifests) };
}

/**
 * What an install added to the tree: the outermost new paths (`node_modules`
 * at any depth, a build output), not what it changed in tracked files. They
 * are what the cache keeps and copies, so a pnpm or yarn workspace gets the
 * node_modules of every package, not only the root's.
 */
async function installOutputs(repo: string, before: { rel: string; kind: string }[]): Promise<string[]> {
  const had = new Set(before.map((e) => e.rel));
  const out: string[] = [];
  async function walk(dir: string, rel: string): Promise<void> {
    for (const e of await readdir(dir, { withFileTypes: true })) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (!rel && e.name === '.git') continue;
      if (!had.has(r)) out.push(r);
      else if (e.isDirectory() && !e.isSymbolicLink()) await walk(path.join(dir, e.name), r);
    }
  }
  await walk(repo, '');
  return out.sort();
}

const OUTPUTS_FILE = 'outputs.json';

/** The slot's content digest: its tree and the list of what to copy from it. */
async function slotDigest(slot: string): Promise<string> {
  let list = '';
  try {
    list = await readFile(path.join(slot, OUTPUTS_FILE), 'utf8');
  } catch {
    // no list: nothing to copy
  }
  return sha256(`${await treeDigest(path.join(slot, 'tree'))}\0${list}`);
}

/** The trees of the other finished slots in a fixture's cache folder; a slot being filled is not one. */
function siblingTrees(dir: string, slot: string): string[] {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return [];
  }
  return names
    .filter((n) => /^[0-9a-f]{64}$/.test(n) && path.join(dir, n) !== slot)
    .sort()
    .map((n) => path.join(dir, n, 'tree'));
}

export type SharedSlot = { slot: string; files: number; bytes: number; /** Why the slot was left alone. */ skipped?: string };

/**
 * Share the slots already in the cache: each with those before it, per
 * fixture folder. A slot whose content does not match its digest is left for
 * its next use to refill, and is no sibling either. Each slot is checked
 * again afterwards.
 */
export async function shareSlots(onSlot: (s: SharedSlot) => void = () => undefined): Promise<SharedSlot[]> {
  const out: SharedSlot[] = [];
  const root = path.join(cacheRoot(), 'deps');
  const fixtures = await readdir(root, { withFileTypes: true }).catch(() => []);
  for (const f of fixtures.filter((e) => e.isDirectory())) {
    const good: string[] = [];
    for (const tree of siblingTrees(path.join(root, f.name), '')) {
      const slot = path.dirname(tree);
      const name = `${f.name}/${path.basename(slot).slice(0, 12)}`;
      const add = (s: SharedSlot) => {
        out.push(s);
        onSlot(s);
      };
      const check = await slotIsGood(slot);
      if (!check.ok) {
        add({ slot: name, files: 0, bytes: 0, skipped: check.why });
        continue;
      }
      if (good.length) {
        await setWritable(slot, true);
        try {
          const shared = await shareWithSiblings(tree, good);
          add({ slot: name, ...shared });
        } finally {
          await setWritable(slot, false);
        }
        const after = await slotIsGood(slot);
        if (!after.ok) throw new Error(`${name}: ${after.why} after sharing; it is filled again at its next use`);
      } else add({ slot: name, files: 0, bytes: 0 });
      good.push(tree);
    }
  }
  return out;
}

export type PrunedSlot = { slot: string; /** Its files' sizes added up; removing it frees less where another version shares them. */ bytes: number; /** Why it stays. */ kept?: string };

/** A fill that crashed leaves its staging folder; one this old is nobody's any more. */
const STALE_STAGING_MS = 24 * 3_600_000;
const REMOVING = '.removing-';

/**
 * Remove the cached versions that none of `fixtures` would ask for today: a
 * task that left the set, an earlier base, lockfile or install command,
 * another Node. Nothing else ever makes the cache smaller. A version removed
 * by mistake costs an install at its next use, never a wrong one.
 *
 * Where a fixture's own version cannot be told (its commit is not fetched),
 * everything under its name stays.
 */
export async function pruneSlots(fixtures: LoadedFixture[], o: { dryRun?: boolean; onSlot?: (s: PrunedSlot) => void } = {}): Promise<PrunedSlot[]> {
  const wanted = new Set<string>();
  const untold = new Map<string, string>();
  for (const f of fixtures) {
    try {
      const key = slotKey(f, await manifestsOfBase(f));
      if (key) wanted.add(path.join(f.spec.id, key));
    } catch (e) {
      untold.set(f.spec.id, `the version ${f.spec.id} needs could not be told: ${(e as Error).message.split('\n')[0]}`);
    }
  }
  const root = path.join(cacheRoot(), 'deps');
  const out: PrunedSlot[] = [];
  for (const dir of (await readdir(root, { withFileTypes: true }).catch(() => [])).filter((e) => e.isDirectory())) {
    const folder = path.join(root, dir.name);
    for (const name of (await readdir(folder)).sort()) {
      const slot = path.join(folder, name);
      const isSlot = /^[0-9a-f]{64}$/.test(name);
      const left = name.startsWith(REMOVING) || (name.startsWith('.staging-') && Date.now() - (await lstat(slot)).mtimeMs > STALE_STAGING_MS);
      if ((!isSlot && !left) || wanted.has(path.join(dir.name, name))) continue;
      const kept = isSlot ? untold.get(dir.name) : undefined;
      const one: PrunedSlot = { slot: `${dir.name}/${name.slice(0, 12)}`, bytes: await bytesOf(slot), ...(kept ? { kept } : {}) };
      if (!kept && !o.dryRun) {
        // out of the way in one step: a run that looks meanwhile finds it absent, never half gone
        const going = name.startsWith(REMOVING) ? slot : path.join(folder, `${REMOVING}${name}`);
        if (going !== slot) await rename(slot, going);
        recorded.delete(slot);
        verified.delete(slot);
        masters.delete(slot);
        await setWritable(going, true);
        await rm(going, { recursive: true, force: true });
      }
      out.push(one);
      o.onSlot?.(one);
    }
    if (!o.dryRun && !(await readdir(folder)).length) await rm(folder, { recursive: true, force: true });
  }
  return out;
}

async function bytesOf(root: string): Promise<number> {
  let n = 0;
  for (const e of await walkEntries(root)) if (e.kind === 'file') n += (await lstat(path.join(root, e.rel))).size;
  return n;
}

/** A writable copy (an APFS clone where there is one) of what the slot holds into `repoDir`; never a link to the slot. */
async function copyFromSlot(slot: string, repoDir: string): Promise<void> {
  const outputs = (JSON.parse(await readFile(path.join(slot, OUTPUTS_FILE), 'utf8')) as string[]).filter((rel) => !rel.split('/').includes('..') && !path.isAbsolute(rel));
  // within validate the copies come from a writable clone of the slot made once, so none needs its modes changed
  const master = trustVerified ? await writableMaster(slot, outputs) : null;
  const from = master ?? path.join(slot, 'tree');
  const dirs: [string, string][] = [];
  for (const rel of outputs) {
    const src = path.join(from, rel);
    const dest = path.join(repoDir, rel);
    await rm(dest, { recursive: true, force: true });
    await mkdir(path.dirname(dest), { recursive: true });
    const st = await lstat(src);
    if (st.isSymbolicLink()) await symlink(await readlink(src), dest);
    else dirs.push([src, dest]);
  }
  await cloneAll(dirs);
  if (!master && dirs.length) await timed('deps: chmod u+w', () => setWritable(dirs.map(([, d]) => d), true));
}

/** Clone every pair, all in one process where it can, file by file where it cannot. */
async function cloneAll(pairs: [string, string][]): Promise<void> {
  const done = await timed('deps: clone', () => cloneDirsAtOnce(pairs));
  for (const [k, [src, dest]] of pairs.entries()) if (!done[k]) await timed('deps: cp', () => cloneDir(src, dest));
}

const masters = new Map<string, Promise<string>>();

/** A writable clone of the slot's outputs in a private folder, made once per slot and process. */
function writableMaster(slot: string, outputs: string[]): Promise<string> {
  let p = masters.get(slot);
  if (!p) {
    p = (async () => {
      const dir = path.join(await privateDir('deps-master'), 'tree');
      const pairs: [string, string][] = [];
      for (const rel of outputs) {
        const src = path.join(slot, 'tree', rel);
        const dest = path.join(dir, rel);
        await mkdir(path.dirname(dest), { recursive: true });
        if ((await lstat(src)).isSymbolicLink()) await symlink(await readlink(src), dest);
        else pairs.push([src, dest]);
      }
      await cloneAll(pairs);
      await timed('deps: chmod u+w', () => setWritable([dir], true));
      return dir;
    })();
    p.catch(() => masters.delete(slot));
    masters.set(slot, p);
  }
  return p;
}

/**
 * Bring a fixture's dependencies into `repoDir`. When the tree's manifests
 * and lockfiles are the base's, from the base's cache; otherwise (a fixture
 * or task that releases package.json, or no lockfile) installed in place,
 * with scripts off unless the fixture needs them, and never cached.
 */
export async function provideDeps(fixture: LoadedFixture, repoDir: string, signal?: AbortSignal): Promise<InstallResult> {
  const started = Date.now();
  if (!fixture.spec.install.length) return { ok: true, cached: false, log: '(no install commands)\n', ms: 0 };
  const mine = await timed('deps: manifests of the tree', () => manifestsOfDir(repoDir));
  const key = slotKey(fixture, mine);
  const base = key ? await baseDeps(fixture, signal) : null;
  if (base && base.manifests === manifestsDigest(mine)) {
    if (!base.slot) return { ok: false, cached: false, log: base.log, ms: Date.now() - started };
    await timed('deps: copy from the slot', () => copyFromSlot(base.slot!, repoDir));
    const ms = Date.now() - started;
    return { ok: true, cached: true, log: `${base.log}dependencies copied from the base's cache ${base.key!.slice(0, 12)} in ${ms} ms\n`, ms };
  }
  const inst = await timed('deps: install in place', () => runInstall(fixture.spec, repoDir, signal));
  const ms = Date.now() - started;
  return { ok: inst.ok, cached: false, log: `${key ? 'the manifests differ from the base: installed in place, not cached\n' : ''}${inst.log}installed in ${ms} ms\n`, ms };
}

/**
 * The fixture's build commands (`build:`), run in `dir` after its
 * dependencies are in place: what the tests import from a build output is
 * made from this tree, never copied from the base's. Nothing to do without
 * build commands.
 */
export async function runBuild(fixture: Fixture, dir: string, signal?: AbortSignal): Promise<{ ok: boolean; log: string; ms: number }> {
  const started = Date.now();
  let log = '';
  for (const argv of fixture.build ?? []) {
    const r = await exec(argv, { cwd: dir, env: graderEnv(dir), timeoutMs: commandTimeoutMs(fixture), signal, track: true });
    log += `$ ${argv.join(' ')}\n${r.stdout}${r.stderr}[${describeExit(r)}]\n`;
    if (r.code !== 0) return { ok: false, log, ms: Date.now() - started };
  }
  return { ok: true, log, ms: Date.now() - started };
}

/** Whether the untouched base builds, after its install; asked once per fixture and process. */
const baseBuild = new Map<string, Promise<boolean>>();
export function baseBuilds(fixture: LoadedFixture, signal?: AbortSignal): Promise<boolean> {
  if (!fixture.spec.build?.length) return Promise.resolve(true);
  let p = baseBuild.get(fixture.hash);
  if (!p) {
    // shared by every grading of the fixture: a temp dir of its own
    p = withGradingTmp(async () => {
      const work = await privateDir('basebuild');
      try {
        const repo = path.join(work, 'repo');
        await materializeBase(fixture, repo);
        if (!(await provideDeps(fixture, repo, signal)).ok) return false;
        return (await runBuild(fixture.spec, repo, signal)).ok;
      } finally {
        await rm(work, { recursive: true, force: true });
      }
    }).catch(() => false);
    baseBuild.set(fixture.hash, p);
  }
  return p;
}

/** Whether the untouched base installs. */
export async function baseInstalls(fixture: LoadedFixture, signal?: AbortSignal): Promise<boolean> {
  if (!fixture.spec.install.length) return true;
  const base = await baseDeps(fixture, signal);
  if (base.key) return base.slot !== null;
  return withGradingTmp(async () => {
    const work = await privateDir('basecheck');
    try {
      const repo = path.join(work, 'repo');
      await materializeBase(fixture, repo);
      return (await runInstall(fixture.spec, repo, signal)).ok;
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  });
}
