import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, readdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { execOk } from './exec.js';

/** Files that differ by machine and never belong to a task or a fixture. */
const NOISE = new Set(['.DS_Store']);

/** Every regular file under `root`, as sorted POSIX paths relative to it. */
export async function listFiles(root: string): Promise<string[]> {
  const out: string[] = [];
  async function walk(dir: string, rel: string): Promise<void> {
    const entries = await readdir(dir, { withFileTypes: true });
    for (const e of entries) {
      if (NOISE.has(e.name)) continue;
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory()) await walk(path.join(dir, e.name), r);
      else if (e.isFile() || e.isSymbolicLink()) out.push(r);
    }
  }
  await walk(root, '');
  return out.sort();
}

export function sha256(data: string | Buffer): string {
  return createHash('sha256').update(data).digest('hex');
}

/** A hash of a directory's file names and contents; stable across machines. */
export async function hashTree(root: string): Promise<string> {
  const h = createHash('sha256');
  for (const rel of await listFiles(root)) {
    const content = await readFile(path.join(root, rel));
    h.update(`${rel}\0${content.length}\0`);
    h.update(content);
  }
  return h.digest('hex');
}

/** Copy a tree, leaving out machine noise such as .DS_Store. */
export async function copyTree(src: string, dest: string): Promise<void> {
  await cp(src, dest, {
    recursive: true,
    filter: (p) => !NOISE.has(path.basename(p)),
  });
}

/**
 * Copy a directory as an APFS clone where the platform has one (`cp -c`), so a
 * cached node_modules costs nothing to bring into an attempt.
 */
export async function cloneDir(src: string, dest: string): Promise<void> {
  await mkdir(path.dirname(dest), { recursive: true });
  if (process.platform === 'darwin') {
    try {
      await execOk(['cp', '-Rc', src, dest], { cwd: path.dirname(dest) });
      return;
    } catch {
      // not APFS: fall through to a plain copy
      await rm(dest, { recursive: true, force: true });
    }
  }
  await execOk(['cp', '-R', src, dest], { cwd: path.dirname(dest) });
}

export async function writeJsonAtomic(file: string, data: unknown): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}`;
  await writeFile(tmp, JSON.stringify(data, null, 2) + '\n');
  await rename(tmp, file);
}

export async function readJson<T>(file: string): Promise<T> {
  return JSON.parse(await readFile(file, 'utf8')) as T;
}

export async function isDir(p: string): Promise<boolean> {
  try {
    return (await stat(p)).isDirectory();
  } catch {
    return false;
  }
}

export function exists(p: string): boolean {
  return existsSync(p);
}
