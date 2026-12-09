import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { exec, execOk } from '../util/exec.js';
import { copyTree, exists, hashTree, isDir } from '../util/fs.js';
import type { HiddenSource } from './types.js';

export const SEALED_FILE = 'hidden.enc';
/** The plaintext tree hash, written at sealing so the task hash needs no key. */
export const SEALED_HASH_FILE = 'hidden.sha256';

/** Explicit parameters, so OpenSSL and LibreSSL read each other's files. */
const CIPHER = ['-aes-256-cbc', '-pbkdf2', '-md', 'sha256', '-iter', '100000'];

let opensslBin: Promise<string> | null = null;

/**
 * The first openssl that runs: MIHENK_OPENSSL, then the one on PATH, then the
 * system's. A Homebrew binary built for another CPU is skipped, not fatal.
 */
export function openssl(): Promise<string> {
  opensslBin ??= (async () => {
    const candidates = [process.env.MIHENK_OPENSSL, 'openssl', '/usr/bin/openssl'].filter((c): c is string => !!c);
    for (const c of candidates) {
      const r = await exec([c, 'version'], { cwd: os.tmpdir(), timeoutMs: 10_000 });
      if (r.code === 0) return c;
    }
    throw new Error(`no working openssl (tried ${candidates.join(', ')}); set MIHENK_OPENSSL`);
  })();
  return opensslBin;
}

function keyEnv(): NodeJS.ProcessEnv {
  const key = process.env.MIHENK_KEY;
  if (!key) throw new Error('MIHENK_KEY is not set: it is needed to seal or unseal hidden tests');
  // macOS tar would otherwise add ._ resource files that change the tree
  return { ...process.env, MIHENK_KEY: key, COPYFILE_DISABLE: '1' };
}

/** tar the directory and encrypt it with openssl aes-256-cbc -pbkdf2. */
async function encryptDir(dir: string, outFile: string): Promise<void> {
  const env = keyEnv();
  const work = await mkdtemp(path.join(os.tmpdir(), 'mihenk-seal-'));
  try {
    const tarFile = path.join(work, 'hidden.tar');
    await execOk(['tar', '-cf', tarFile, '-C', dir, '.'], { cwd: work, env });
    await execOk([await openssl(), 'enc', ...CIPHER, '-salt', '-pass', 'env:MIHENK_KEY', '-in', tarFile, '-out', outFile], { cwd: work, env });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** Decrypt a sealed file into `dest` (which must not exist yet). */
export async function decryptTo(file: string, dest: string): Promise<void> {
  const env = keyEnv();
  const work = await mkdtemp(path.join(os.tmpdir(), 'mihenk-unseal-'));
  try {
    const tarFile = path.join(work, 'hidden.tar');
    const r = await exec([await openssl(), 'enc', '-d', ...CIPHER, '-pass', 'env:MIHENK_KEY', '-in', file, '-out', tarFile], { cwd: work, env });
    if (r.code !== 0) throw new Error(`could not decrypt ${file}: wrong MIHENK_KEY or a damaged file\n${r.stderr}`.trim());
    await execOk(['mkdir', '-p', dest], { cwd: work });
    await execOk(['tar', '-xf', tarFile, '-C', dest], { cwd: work, env });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export type SealResult = { task: string; state: 'sealed' | 'already-sealed' | 'no-hidden' };

/**
 * Encrypt a task's hidden/ into hidden.enc, prove it decrypts to the same
 * tree, then remove hidden/ unless `keep` is set.
 */
export async function sealTask(taskDir: string, keep = false): Promise<SealResult['state']> {
  const hiddenDir = path.join(taskDir, 'hidden');
  const sealed = path.join(taskDir, SEALED_FILE);
  if (!(await isDir(hiddenDir))) return exists(sealed) ? 'already-sealed' : 'no-hidden';
  const hash = await hashTree(hiddenDir);
  await encryptDir(hiddenDir, sealed);
  const check = await mkdtemp(path.join(os.tmpdir(), 'mihenk-sealcheck-'));
  try {
    await decryptTo(sealed, path.join(check, 'h'));
    const back = await hashTree(path.join(check, 'h'));
    if (back !== hash) throw new Error(`sealing ${taskDir} did not round-trip; hidden/ left in place`);
  } finally {
    await rm(check, { recursive: true, force: true });
  }
  await writeFile(path.join(taskDir, SEALED_HASH_FILE), `${hash}\n`);
  if (!keep) await rm(hiddenDir, { recursive: true, force: true });
  return 'sealed';
}

/** Decrypt hidden.enc back into hidden/ for an author who edits the tests. */
export async function unsealTask(taskDir: string): Promise<boolean> {
  const sealed = path.join(taskDir, SEALED_FILE);
  const hiddenDir = path.join(taskDir, 'hidden');
  if (!exists(sealed) || (await isDir(hiddenDir))) return false;
  await decryptTo(sealed, hiddenDir);
  return true;
}

/** The plaintext hash of a task's hidden tests, sealed or not. */
export async function hiddenHash(src: HiddenSource): Promise<string> {
  if (src.kind === 'none') return 'none';
  if (src.kind === 'plain') return hashTree(src.dir);
  const hashFile = path.join(path.dirname(src.file), SEALED_HASH_FILE);
  if (exists(hashFile)) return (await readFile(hashFile, 'utf8')).trim();
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'mihenk-hash-'));
  try {
    await decryptTo(src.file, path.join(tmp, 'h'));
    return await hashTree(path.join(tmp, 'h'));
  } finally {
    await rm(tmp, { recursive: true, force: true });
  }
}

/**
 * Materialise the hidden files into a fresh temporary directory owned by the
 * caller, who must remove it. Sealed files are checked against their hash.
 */
export async function materializeHidden(src: HiddenSource): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const root = await mkdtemp(path.join(os.tmpdir(), 'mihenk-hidden-'));
  const dir = path.join(root, 'hidden');
  const cleanup = () => rm(root, { recursive: true, force: true });
  try {
    if (src.kind === 'plain') await copyTree(src.dir, dir);
    else if (src.kind === 'sealed') {
      await decryptTo(src.file, dir);
      const want = await hiddenHash(src);
      const got = await hashTree(dir);
      if (want !== got) throw new Error(`${src.file} does not match ${SEALED_HASH_FILE}`);
    } else await execOk(['mkdir', '-p', dir], { cwd: root });
    return { dir, cleanup };
  } catch (e) {
    await cleanup();
    throw e;
  }
}
