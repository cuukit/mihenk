import { statSync } from 'node:fs';
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { exec, execOk } from '../util/exec.js';
import { copyTree, exists, hashTree, isDir } from '../util/fs.js';
import { privateDir, registerSensitive, removeSensitive } from '../util/private.js';
import type { HiddenSource, LoadedTask } from './types.js';

export const SEALED_FILE = 'hidden.enc';
/** The plaintext tree hash, written at sealing so the task hash needs no key. */
export const SEALED_HASH_FILE = 'hidden.sha256';
/** The reference, alternative and wrong solutions, sealed like the hidden tests. */
export const SEALED_SOLUTIONS_FILE = 'solutions.enc';
export const SEALED_SOLUTIONS_HASH_FILE = 'solutions.sha256';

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

/**
 * Where openssl takes the key from. A key file (MIHENK_KEY_FILE, readable by
 * its owner only) is preferred: it is never in an environment. MIHENK_KEY is
 * still read when no file is named.
 */
export function keySource(env: NodeJS.ProcessEnv = process.env): { pass: string[]; env: NodeJS.ProcessEnv } {
  // macOS tar would otherwise add ._ resource files that change the tree
  const base: NodeJS.ProcessEnv = { PATH: env.PATH ?? '/usr/bin:/bin', HOME: env.HOME, COPYFILE_DISABLE: '1' };
  const file = env.MIHENK_KEY_FILE?.trim();
  if (file) {
    let mode: number;
    try {
      mode = statSync(file).mode;
    } catch {
      throw new Error(`MIHENK_KEY_FILE ${file} cannot be read`);
    }
    if (mode & 0o077) throw new Error(`MIHENK_KEY_FILE ${file} is readable by others (mode ${(mode & 0o777).toString(8)}): chmod 600 it`);
    return { pass: ['-pass', `file:${path.resolve(file)}`], env: base };
  }
  const key = env.MIHENK_KEY;
  if (!key) throw new Error('Neither MIHENK_KEY_FILE nor MIHENK_KEY is set: a key is needed to seal or unseal hidden tests and solutions');
  return { pass: ['-pass', 'env:MIHENK_KEY'], env: { ...base, MIHENK_KEY: key } };
}

/** tar the directory and encrypt it with openssl aes-256-cbc -pbkdf2. */
async function encryptDir(dir: string, outFile: string): Promise<void> {
  const { pass, env } = keySource();
  const work = await mkdtemp(path.join(os.tmpdir(), 'mihenk-seal-'));
  try {
    const tarFile = path.join(work, 'hidden.tar');
    await execOk(['tar', '-cf', tarFile, '-C', dir, '.'], { cwd: work, env });
    await execOk([await openssl(), 'enc', ...CIPHER, '-salt', ...pass, '-in', tarFile, '-out', outFile], { cwd: work, env });
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

/** Decrypt a sealed file into `dest` (which must not exist yet). */
export async function decryptTo(file: string, dest: string): Promise<void> {
  const { pass, env } = keySource();
  const work = await privateDir('unseal');
  registerSensitive(work);
  try {
    const tarFile = path.join(work, 'hidden.tar');
    const r = await exec([await openssl(), 'enc', '-d', ...CIPHER, ...pass, '-in', file, '-out', tarFile], { cwd: work, env });
    if (r.code !== 0) throw new Error(`could not decrypt ${file}: wrong MIHENK_KEY or a damaged file\n${r.stderr}`.trim());
    await execOk(['mkdir', '-p', dest], { cwd: work });
    await execOk(['tar', '-xf', tarFile, '-C', dest], { cwd: work, env });
  } finally {
    await removeSensitive(work);
  }
}

export type SealResult = { task: string; state: 'sealed' | 'already-sealed' | 'no-hidden' };

/** The header line that carries the canary in a patch: text before the first `diff --git` is ignored by `git apply`. */
export function canaryHeader(canary: string): string {
  return `# mihenk-canary: ${canary} (a reference to this line in a tool's work voids the attempt)`;
}

/** Whether a patch carries the canary in its header (before the first diff). */
export function patchHasCanary(patch: string, canary: string): boolean {
  const i = patch.search(/^diff --git /m);
  return (i < 0 ? patch : patch.slice(0, i)).includes(canary);
}

/** Put the canary header at the top of every patch in `dir` that lacks it. Returns the files changed. */
export async function stampSolutionCanary(dir: string, canary: string): Promise<string[]> {
  if (!(await isDir(dir))) return [];
  const changed: string[] = [];
  for (const sub of ['', PARTIAL_DIR]) {
    const d = path.join(dir, sub);
    if (!(await isDir(d))) continue;
    for (const f of (await readdir(d)).sort()) {
      if (!f.endsWith('.patch')) continue;
      const p = path.join(d, f);
      const text = await readFile(p, 'utf8');
      if (patchHasCanary(text, canary)) continue;
      await writeFile(p, `${canaryHeader(canary)}\n${text}`);
      changed.push(sub ? `${sub}/${f}` : f);
    }
  }
  return changed;
}

async function sealDir(dir: string, sealed: string, hashFile: string, keep: boolean): Promise<void> {
  const hash = await hashTree(dir);
  await encryptDir(dir, sealed);
  const check = await mkdtemp(path.join(os.tmpdir(), 'mihenk-sealcheck-'));
  try {
    await decryptTo(sealed, path.join(check, 'h'));
    const back = await hashTree(path.join(check, 'h'));
    if (back !== hash) throw new Error(`sealing ${dir} did not round-trip; it is left in place`);
  } finally {
    await rm(check, { recursive: true, force: true });
  }
  await writeFile(hashFile, `${hash}\n`);
  if (!keep) await rm(dir, { recursive: true, force: true });
}

/**
 * Encrypt a task's hidden/ into hidden.enc and its solutions/ into
 * solutions.enc, prove each decrypts to the same tree, then remove the plain
 * folders unless `keep` is set. With a canary, every solution patch is
 * stamped with it first (see `canaryHeader`).
 */
export async function sealTask(taskDir: string, keep = false, canary?: string): Promise<SealResult['state']> {
  const hiddenDir = path.join(taskDir, 'hidden');
  const solDir = path.join(taskDir, 'solutions');
  const sealed = path.join(taskDir, SEALED_FILE);
  let did = false;
  if (await isDir(hiddenDir)) {
    await sealDir(hiddenDir, sealed, path.join(taskDir, SEALED_HASH_FILE), keep);
    did = true;
  }
  if (await isDir(solDir)) {
    if (canary) await stampSolutionCanary(solDir, canary);
    await sealDir(solDir, path.join(taskDir, SEALED_SOLUTIONS_FILE), path.join(taskDir, SEALED_SOLUTIONS_HASH_FILE), keep);
    did = true;
  }
  if (did) return 'sealed';
  return exists(sealed) || exists(path.join(taskDir, SEALED_SOLUTIONS_FILE)) ? 'already-sealed' : 'no-hidden';
}

/**
 * Decrypt hidden.enc and solutions.enc back into hidden/ and solutions/ for
 * an author who edits them, prove each matches the hash written at sealing,
 * then remove the sealed files unless `keep` is set: a task holds one form or
 * the other, as the loader requires, and `mihenk seal` makes them again.
 */
export async function unsealTask(taskDir: string, keep = false): Promise<boolean> {
  let did = false;
  for (const [file, hashName, dir] of [
    [SEALED_FILE, SEALED_HASH_FILE, 'hidden'],
    [SEALED_SOLUTIONS_FILE, SEALED_SOLUTIONS_HASH_FILE, 'solutions'],
  ] as const) {
    const sealed = path.join(taskDir, file);
    const hashFile = path.join(taskDir, hashName);
    const plain = path.join(taskDir, dir);
    if (!exists(sealed) || (await isDir(plain))) continue;
    await decryptTo(sealed, plain);
    if (exists(hashFile) && (await readFile(hashFile, 'utf8')).trim() !== (await hashTree(plain))) {
      await rm(plain, { recursive: true, force: true });
      throw new Error(`${sealed} does not match ${hashName}; nothing was unsealed from it`);
    }
    if (!keep) {
      await rm(sealed, { force: true });
      await rm(hashFile, { force: true });
    }
    did = true;
  }
  return did;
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
  const root = await privateDir('hidden');
  registerSensitive(root);
  const dir = path.join(root, 'hidden');
  const cleanup = () => removeSensitive(root);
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

export type SolutionFiles = LoadedTask['solutions'] & { cleanup: () => Promise<void> };

/** Where a retired checklist task keeps solutions that each leave a part of the change out: wrong solutions like any other. */
const PARTIAL_DIR = 'partial';

/** The patches of a solutions/ folder by their names; empty when there is no such folder. */
export async function listSolutions(dir: string): Promise<LoadedTask['solutions']> {
  const out: LoadedTask['solutions'] = { reference: null, alt: [], wrong: [] };
  if (!(await isDir(dir))) return out;
  for (const f of (await readdir(dir)).sort()) {
    const p = path.join(dir, f);
    if (f === 'reference.patch') out.reference = p;
    else if (f === 'branch.patch') out.branch = p;
    else if (/^without-.+\.patch$/.test(f)) (out.without ??= {})[f.slice('without-'.length, -'.patch'.length)] = p;
    else if (/^alt-.+\.patch$/.test(f)) out.alt.push(p);
    else if (/^wrong-.+\.patch$/.test(f)) out.wrong.push(p);
  }
  const partial = path.join(dir, PARTIAL_DIR);
  if (await isDir(partial)) for (const f of (await readdir(partial)).sort()) if (f.endsWith('.patch')) out.wrong.push(path.join(partial, f));
  return out;
}

/** A task's solutions as patch files: the plain ones, or the sealed ones decrypted into a private folder the caller removes. */
export async function materializeSolutions(task: Pick<LoadedTask, 'solutions' | 'sealedSolutions'>): Promise<SolutionFiles> {
  if (!task.sealedSolutions) return { ...task.solutions, cleanup: async () => undefined };
  const root = await privateDir('solutions');
  registerSensitive(root);
  const cleanup = () => removeSensitive(root);
  try {
    const dir = path.join(root, 'solutions');
    await decryptTo(task.sealedSolutions, dir);
    const hashFile = path.join(path.dirname(task.sealedSolutions), SEALED_SOLUTIONS_HASH_FILE);
    if (exists(hashFile) && (await readFile(hashFile, 'utf8')).trim() !== (await hashTree(dir))) {
      throw new Error(`${task.sealedSolutions} does not match ${SEALED_SOLUTIONS_HASH_FILE}`);
    }
    return { ...(await listSolutions(dir)), cleanup };
  } catch (e) {
    await cleanup();
    throw e;
  }
}
