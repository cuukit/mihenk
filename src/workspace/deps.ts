import { createHash } from 'node:crypto';
import { mkdir, readFile, readlink, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { graderEnv } from '../adapters/env.js';
import { walkEntries } from '../grader/protect.js';
import type { Fixture, LoadedFixture } from '../tasks/types.js';
import { exec, describeExit } from '../util/exec.js';
import { cloneDir, copyTree, isDir, sha256 } from '../util/fs.js';
import { privateDir } from '../util/private.js';

const LOCKFILES = new Set(['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock']);
const DEP_DIRS = ['node_modules'];
const DEFAULT_TIMEOUT_MINUTES = 10;
const PACKAGE_MANAGERS = new Set(['npm', 'pnpm', 'yarn', 'bun']);
const INSTALL_VERBS = new Set(['install', 'i', 'ci', 'add']);

export function cacheRoot(): string {
  return process.env.MIHENK_CACHE ?? path.join(os.homedir(), '.cache', 'mihenk');
}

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
 * The key of an installed dependency set: the fixture, the commands as run,
 * the Node version, every package.json and every lockfile in the tree. No
 * lockfile, no cache: without one an install is not reproducible.
 */
export async function depsKey(fixture: Fixture, repoDir: string): Promise<string | null> {
  if (!fixture.install.length) return null;
  const parts: string[] = [fixture.id, JSON.stringify(installCommands(fixture)), process.version];
  let any = false;
  for (const e of await walkEntries(repoDir)) {
    if (e.kind !== 'file' || e.rel.split('/').includes('node_modules')) continue;
    const base = path.basename(e.rel);
    if (base !== 'package.json' && !LOCKFILES.has(base)) continue;
    if (LOCKFILES.has(base)) any = true;
    parts.push(e.rel, sha256(await readFile(path.join(repoDir, e.rel))));
  }
  return any ? sha256(parts.join('\0')) : null;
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

export type InstallResult = { ok: boolean; cached: boolean; log: string };

async function runInstall(fixture: Fixture, dir: string, signal?: AbortSignal): Promise<{ ok: boolean; log: string }> {
  let log = '';
  for (const argv of installCommands(fixture)) {
    const r = await exec(argv, { cwd: dir, env: graderEnv(dir), timeoutMs: commandTimeoutMs(fixture), signal, track: true });
    log += `$ ${argv.join(' ')}\n${r.stdout}${r.stderr}[${describeExit(r)}]\n`;
    if (r.code !== 0) return { ok: false, log };
  }
  return { ok: true, log };
}

async function setWritable(dir: string, writable: boolean): Promise<void> {
  await exec(['chmod', '-R', writable ? 'u+w' : 'a-w', dir], { cwd: path.dirname(dir), timeoutMs: 120_000 });
}

const DIGEST_FILE = 'digest';
/** What this process recorded at population, per slot: a digest file rewritten on disk does not pass either. */
const recorded = new Map<string, string>();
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
  const got = await treeDigest(path.join(slot, 'tree'));
  return got === want ? { ok: true, why: '' } : { ok: false, why: `content digest ${got.slice(0, 12)} differs from the recorded ${want.slice(0, 12)}` };
}

/**
 * The cache slot for a fixture's untouched base, populated from the base tree
 * alone (never from a tool's branch), made read-only and recorded by a
 * content digest. Before each use the digest is checked; a slot that changed
 * is removed and populated again, and the log says so.
 */
export async function baseDeps(fixture: LoadedFixture, signal?: AbortSignal): Promise<{ slot: string | null; key: string | null; log: string }> {
  const key = await depsKey(fixture.spec, fixture.repoDir);
  if (!key) return { slot: null, key: null, log: '' };
  const slot = path.join(cacheRoot(), 'deps', fixture.spec.id, key);
  let log = '';
  const check = await slotIsGood(slot);
  if (check.ok) return { slot, key, log };
  if (check.why !== 'absent') {
    log += `== dependency cache ${key.slice(0, 12)} rejected (${check.why}): populating it again\n`;
    await setWritable(slot, true).catch(() => undefined);
    await rm(slot, { recursive: true, force: true });
    recorded.delete(slot);
  }
  let p = populating.get(slot);
  if (!p) {
    p = (async () => {
      const work = await privateDir('deps');
      try {
        const repo = path.join(work, 'repo');
        await copyTree(fixture.repoDir, repo);
        const inst = await runInstall(fixture.spec, repo, signal);
        if (!inst.ok) return { slot: null, log: inst.log };
        const staging = path.join(path.dirname(slot), `.staging-${path.basename(work)}`);
        await mkdir(path.join(staging, 'tree'), { recursive: true });
        for (const d of DEP_DIRS) if (await isDir(path.join(repo, d))) await rename(path.join(repo, d), path.join(staging, 'tree', d));
        const digest = await treeDigest(path.join(staging, 'tree'));
        await writeFile(path.join(staging, DIGEST_FILE), `${digest}\n`);
        await setWritable(staging, false);
        try {
          await rename(staging, slot);
        } catch {
          // another process filled the slot first
          await setWritable(staging, true);
          await rm(staging, { recursive: true, force: true });
        }
        recorded.set(slot, (await readFile(path.join(slot, DIGEST_FILE), 'utf8')).trim());
        return { slot, log: `${inst.log}dependencies of the untouched base cached as ${key.slice(0, 12)}\n` };
      } finally {
        await rm(work, { recursive: true, force: true });
      }
    })();
    populating.set(slot, p);
    p.finally(() => populating.delete(slot)).catch(() => undefined);
  }
  const r = await p;
  return { slot: r.slot, key, log: log + r.log };
}

/** A writable copy (an APFS clone where there is one) of the slot's dependency folders into `repoDir`; never a link. */
async function copyFromSlot(slot: string, repoDir: string): Promise<void> {
  for (const d of DEP_DIRS) {
    const src = path.join(slot, 'tree', d);
    if (!(await isDir(src))) continue;
    const dest = path.join(repoDir, d);
    await rm(dest, { recursive: true, force: true });
    await cloneDir(src, dest);
    await setWritable(dest, true);
  }
}

/**
 * Bring a fixture's dependencies into `repoDir`. When the tree's manifests
 * and lockfiles are the base's, from the base's cache; otherwise (a fixture
 * or task that releases package.json, or no lockfile) installed in place,
 * with scripts off unless the fixture needs them, and never cached.
 */
export async function provideDeps(fixture: LoadedFixture, repoDir: string, signal?: AbortSignal): Promise<InstallResult> {
  if (!fixture.spec.install.length) return { ok: true, cached: false, log: '(no install commands)\n' };
  const key = await depsKey(fixture.spec, repoDir);
  const base = key ? await baseDeps(fixture, signal) : null;
  if (base && key === base.key) {
    if (!base.slot) return { ok: false, cached: false, log: base.log };
    await copyFromSlot(base.slot, repoDir);
    return { ok: true, cached: true, log: `${base.log}dependencies copied from the base's cache ${base.key!.slice(0, 12)}\n` };
  }
  const inst = await runInstall(fixture.spec, repoDir, signal);
  return { ok: inst.ok, cached: false, log: `${key ? 'the manifests differ from the base: installed in place, not cached\n' : ''}${inst.log}` };
}

/** Whether the untouched base installs. */
export async function baseInstalls(fixture: LoadedFixture, signal?: AbortSignal): Promise<boolean> {
  if (!fixture.spec.install.length) return true;
  const key = await depsKey(fixture.spec, fixture.repoDir);
  if (key) return (await baseDeps(fixture, signal)).slot !== null;
  const work = await privateDir('basecheck');
  try {
    const repo = path.join(work, 'repo');
    await copyTree(fixture.repoDir, repo);
    return (await runInstall(fixture.spec, repo, signal)).ok;
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}
