import { AsyncLocalStorage } from 'node:async_hooks';
import { realpathSync } from 'node:fs';
import { chmod, lstat, mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { registerSensitive, removeSensitive } from './private.js';

/*
 * The grader's temporary directories. A repository's tests may write to a
 * fixed path under the temp dir (ESLint's own tests use
 * `${os.tmpdir()}/eslint/fixtures` and remove it when they end): two
 * gradings that share one TMPDIR then remove each other's files, and a
 * correct branch is graded as failing. So each step of a grading that runs
 * the graded tree's code gets a directory of its own, fresh and empty, and
 * `graderEnv` gives every command started inside it that directory as
 * TMPDIR, TMP and TEMP. A branch's code that writes there reaches no later
 * step and no other grading.
 *
 * It lies under the system temp dir, never in the clone being graded, so it
 * cannot show up as a change to the tree; it is not registered as a secret
 * (nothing a tool sees names it, and the trespass scan has no business with
 * it). The path is real (/private/var, not /var, on macOS: tests compare
 * paths) and short: unix socket paths are limited to about 104 bytes and
 * tools put sockets under TMPDIR.
 */

const scope = new AsyncLocalStorage<string>();

/** Past this length the system temp dir leaves too little room for a socket path below it; /tmp is used instead. */
const MAX_BASE = 64;

function tmpBase(): string {
  const sys = realpathSync(os.tmpdir());
  return sys.length <= MAX_BASE ? sys : realpathSync('/tmp');
}

/** The temporary directory of the grading step this code runs in, or undefined outside one. */
export function gradingTmp(): string | undefined {
  return scope.getStore();
}

/**
 * Run `fn` with a fresh temporary directory of its own: every `graderEnv`
 * built while it runs (in its async context) names that directory. The
 * directory is removed when `fn` ends, also when it throws.
 */
export async function withGradingTmp<T>(fn: () => Promise<T>): Promise<T> {
  const dir = await mkdtemp(path.join(tmpBase(), 'mg-'));
  // the backstop for a signal that ends the process before the `finally`
  registerSensitive(dir);
  try {
    return await scope.run(dir, fn);
  } finally {
    await removeGradingTmp(dir);
  }
}

/**
 * Remove a grading's temporary directory, whatever the code under test left
 * in it: folders without write or search permission are opened first (links
 * are never followed, so nothing outside is touched). A failure here is not
 * the grade's: it stays registered and goes with the process.
 */
async function removeGradingTmp(dir: string): Promise<void> {
  try {
    await removeSensitive(dir);
    return;
  } catch {
    // a folder the code under test made unwritable
  }
  await openDirs(dir).catch(() => undefined);
  await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(() => registerSensitive(dir));
}

async function openDirs(dir: string): Promise<void> {
  await chmod(dir, 0o700);
  for (const name of await readdir(dir)) {
    const p = path.join(dir, name);
    if ((await lstat(p).catch(() => null))?.isDirectory()) await openDirs(p).catch(() => undefined);
  }
}
