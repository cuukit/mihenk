import { mkdir, readFile, rename, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Fixture } from '../tasks/types.js';
import { exec, describeExit } from '../util/exec.js';
import { cloneDir, exists, isDir, sha256 } from '../util/fs.js';

const LOCKFILES = ['package-lock.json', 'npm-shrinkwrap.json', 'pnpm-lock.yaml', 'yarn.lock', 'bun.lockb', 'bun.lock'];
const DEP_DIRS = ['node_modules'];
const INSTALL_TIMEOUT_MS = 15 * 60_000;

export function cacheRoot(): string {
  return process.env.MIHENK_CACHE ?? path.join(os.homedir(), '.cache', 'mihenk');
}

/**
 * The key of an installed dependency set: the fixture, its install commands
 * and its lockfiles. No lockfile, no cache: without one an install is not
 * reproducible and has to run every time.
 */
export async function depsKey(fixture: Fixture, repoDir: string): Promise<string | null> {
  if (!fixture.install.length) return null;
  const parts: string[] = [fixture.id, JSON.stringify(fixture.install)];
  let any = false;
  for (const f of LOCKFILES) {
    const p = path.join(repoDir, f);
    if (exists(p)) {
      any = true;
      parts.push(f, sha256(await readFile(p)));
    }
  }
  return any ? sha256(parts.join('\0')) : null;
}

export type InstallResult = { ok: boolean; cached: boolean; log: string };

/**
 * Bring a fixture's dependencies into `repoDir`: cloned from the cache when the
 * lockfile was seen before, installed (and cached) otherwise.
 */
export async function installDeps(fixture: Fixture, repoDir: string, env: NodeJS.ProcessEnv, signal?: AbortSignal): Promise<InstallResult> {
  if (!fixture.install.length) return { ok: true, cached: false, log: '(no install commands)\n' };
  const key = await depsKey(fixture, repoDir);
  const slot = key ? path.join(cacheRoot(), 'deps', fixture.id, key) : null;
  if (slot && (await isDir(slot))) {
    for (const d of DEP_DIRS) {
      const src = path.join(slot, d);
      if (await isDir(src)) {
        await rm(path.join(repoDir, d), { recursive: true, force: true });
        await cloneDir(src, path.join(repoDir, d));
      }
    }
    return { ok: true, cached: true, log: `dependencies cloned from cache ${key}\n` };
  }
  let log = '';
  for (const argv of fixture.install) {
    const r = await exec(argv, { cwd: repoDir, env, timeoutMs: INSTALL_TIMEOUT_MS, signal });
    log += `$ ${argv.join(' ')}\n${r.stdout}${r.stderr}[${describeExit(r)}]\n`;
    if (r.code !== 0) return { ok: false, cached: false, log };
  }
  if (slot) {
    const staging = `${slot}.tmp-${process.pid}-${Date.now()}`;
    await mkdir(staging, { recursive: true });
    for (const d of DEP_DIRS) {
      if (await isDir(path.join(repoDir, d))) await cloneDir(path.join(repoDir, d), path.join(staging, d));
    }
    try {
      await rename(staging, slot);
    } catch {
      // another attempt filled the slot first
      await rm(staging, { recursive: true, force: true });
    }
  }
  return { ok: true, cached: false, log };
}
