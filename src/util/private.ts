import { randomBytes } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { chmod, mkdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { removeTree } from './fs.js';

/*
 * Where attempts and graders work: one parent per Mihenk process, under the
 * system's temporary folder, readable by its owner only, and with no read
 * bit once made (mode 0300), so a process of the same user can create and
 * enter a folder it knows the name of but cannot list its siblings. Every
 * folder below has an unguessable name (128 random bits). Same user, no
 * sandbox: a tool that chmods the parent back can list it. This makes
 * trespass a deliberate act, which the trespass scan then reports.
 */

let parent: string | null = null;

export function runParent(): string {
  if (parent) return parent;
  const dir = path.join(process.env.MIHENK_WORK_ROOT ?? os.tmpdir(), `mihenk-run-${randomBytes(8).toString('hex')}`);
  mkdirSync(dir, { mode: 0o700, recursive: false });
  chmodSync(dir, 0o300);
  parent = dir;
  registerSensitive(dir, { parentOnly: true });
  return dir;
}

/** Every private folder this process made, by path: its place in the order they were made, and the place by which it was seen gone. */
const made = new Map<string, { from: number; gone?: number }>();
let order = 0;

function markGone(): void {
  for (const [dir, m] of made) if (m.gone === undefined && !existsSync(dir)) m.gone = order;
}

/** A fresh folder below the run's parent: `<prefix>-<32 hex>`, mode 0700. */
export async function privateDir(prefix: string): Promise<string> {
  const dir = path.join(runParent(), `${prefix}-${randomBytes(16).toString('hex')}`);
  // before the new one is made: what is gone by now was never beside it
  markGone();
  order++;
  await mkdir(dir, { mode: 0o700 });
  made.set(dir, { from: order });
  return dir;
}

/**
 * The names of the other private folders that stood at any time since the
 * first of `own` was made; null when `own` names no folder made here, so
 * nothing can be said of its neighbours.
 */
export function privateNeighbours(own: string[]): string[] | null {
  markGone();
  const mine = own.map((o) => path.resolve(o));
  const starts = mine.flatMap((o) => made.get(o)?.from ?? []);
  if (!starts.length) return null;
  const since = Math.min(...starts);
  return [...made].filter(([dir, m]) => !mine.includes(dir) && (m.gone === undefined || m.gone >= since)).map(([dir]) => path.basename(dir));
}

/**
 * Whether a name below the run's parent has the shape `privateDir` gives:
 * every secret there (another attempt, a grader, a sandbox profile) lives in
 * such a folder. Any case: macOS opens `ATTEMPT-ABC…` as `attempt-abc…`.
 */
export function isPrivateDirName(name: string): boolean {
  return /^[^/]+-[0-9a-f]{32}$/i.test(name);
}

/** The run's parent (every attempt's and grader's folder), or null before the first private folder. */
export function currentRunParent(): string | null {
  return parent;
}

/*
 * Folders that hold decrypted hidden tests or solutions. They are removed by
 * their owner in a `finally`; this is the backstop for a second Ctrl-C or a
 * SIGTERM that ends the process before the `finally` runs.
 */
const sensitive = new Map<string, { parentOnly: boolean }>();
let hooked = false;

function sweep(includeParent: boolean): void {
  for (const [dir, o] of sensitive) {
    if (o.parentOnly && !includeParent) continue;
    try {
      if (o.parentOnly) {
        chmodSync(dir, 0o700);
        rmSync(dir, { recursive: true, force: true });
      } else rmSync(dir, { recursive: true, force: true });
    } catch {
      // best effort on the way out
    }
    sensitive.delete(dir);
  }
}

function onSignal(sig: NodeJS.Signals): void {
  // Decrypted material goes at once; the attempts' folders stay for a graceful stop and go on exit.
  sweep(false);
  // When nobody else handles the signal, keep its default meaning: end the process.
  if (process.listenerCount(sig) <= 1) {
    process.removeListener(sig, onSignal);
    process.kill(process.pid, sig);
  }
}

function hook(): void {
  if (hooked) return;
  hooked = true;
  process.on('exit', () => sweep(true));
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);
  process.on('SIGHUP', onSignal);
}

export function registerSensitive(dir: string, o: { parentOnly?: boolean } = {}): void {
  hook();
  sensitive.set(dir, { parentOnly: o.parentOnly ?? false });
}

export async function removeSensitive(dir: string): Promise<void> {
  sensitive.delete(dir);
  await rm(dir, { recursive: true, force: true });
}

const pending = new Set<Promise<void>>();

/**
 * Remove a sensitive folder in the background: a grader's clones hold a
 * hundred thousand dependency files that take seconds to delete. Only for
 * `validate`, where no tool runs that could read what is left meanwhile; the
 * folder stays registered (swept on exit) until it is gone.
 */
export function removeSensitiveLater(dir: string): void {
  const p: Promise<void> = rm(dir, { recursive: true, force: true })
    .catch(() => undefined)
    .then(() => {
      sensitive.delete(dir);
      pending.delete(p);
    });
  pending.add(p);
}

/** Wait until every background removal finished. */
export async function removalsDone(): Promise<void> {
  while (pending.size) await Promise.all([...pending]);
}

/** Remove the run's parent and everything below (the end of a run). */
export async function removeRunParent(): Promise<void> {
  if (!parent) return;
  const dir = parent;
  parent = null;
  sensitive.delete(dir);
  await chmod(dir, 0o700).catch(() => undefined);
  await removeTree(dir);
}

/** For tests: forget the current parent so the next call makes a new one. */
export function resetRunParentForTests(): void {
  parent = null;
}

/*
 * Tool activity. A grader's folder holds the decrypted hidden tests while it
 * grades; it must not exist while any tool process of the run is alive. The
 * adapters mark their run; `whenNoTools` resolves once none is running.
 */
let active = 0;
let waiters: (() => void)[] = [];

export function toolStarted(): () => void {
  active++;
  let ended = false;
  return () => {
    if (ended) return;
    ended = true;
    active--;
    if (active === 0) {
      const w = waiters;
      waiters = [];
      for (const f of w) f();
    }
  };
}

export function toolsRunning(): number {
  return active;
}

export function whenNoTools(): Promise<void> {
  if (active === 0) return Promise.resolve();
  return new Promise((resolve) => waiters.push(resolve));
}
