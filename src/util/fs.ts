import { createHash } from 'node:crypto';
import { constants, existsSync } from 'node:fs';
import { chmod, copyFile, cp, lstat, mkdir, readdir, readFile, readlink, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { exec, execOk } from './exec.js';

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

/*
 * clonefileat(2) on a directory clones the whole hierarchy in the kernel: a
 * node_modules of 120,000 files in about a second and a half, where `cp -Rc`,
 * which clones file by file, takes twenty. Node has no binding for it; perl,
 * which macOS ships, makes the system call. Anything else falls back to cp.
 */
const SYS_CLONEFILEAT = 462;
const AT_FDCWD = -2;
const CLONE_NOFOLLOW = 1;
let perlClone: boolean | null = null;

/** Clone a whole directory with one clonefileat(2); false when the platform, perl or the volume cannot. */
export async function cloneDirAtOnce(src: string, dest: string): Promise<boolean> {
  if (process.platform !== 'darwin' || perlClone === false) return false;
  const r = await exec(
    ['/usr/bin/perl', '-e', `exit(syscall(${SYS_CLONEFILEAT}, ${AT_FDCWD}, $ARGV[0], ${AT_FDCWD}, $ARGV[1], ${CLONE_NOFOLLOW}) == 0 ? 0 : 1)`, src, dest],
    { cwd: path.dirname(dest), timeoutMs: 120_000 },
  );
  if (r.spawnError) perlClone = false;
  // the call is atomic: on failure nothing was made at dest
  return r.code === 0;
}

/**
 * Clone many directories, each with one clonefileat(2), in a single perl
 * process; returns which succeeded (a failed one made nothing at its dest).
 */
export async function cloneDirsAtOnce(pairs: [string, string][]): Promise<boolean[]> {
  if (process.platform !== 'darwin' || perlClone === false || !pairs.length) return pairs.map(() => false);
  const script = `my @r; while (@ARGV) { my ($s, $d) = splice(@ARGV, 0, 2); push @r, (syscall(${SYS_CLONEFILEAT}, ${AT_FDCWD}, $s, ${AT_FDCWD}, $d, ${CLONE_NOFOLLOW}) == 0 ? 1 : 0); } print join('', @r);`;
  const r = await exec(['/usr/bin/perl', '-e', script, ...pairs.flat()], { cwd: path.dirname(pairs[0]![1]), timeoutMs: 300_000 });
  if (r.spawnError) perlClone = false;
  const bits = r.code === 0 ? r.stdout.trim() : '';
  return pairs.map((_, k) => bits[k] === '1');
}

/**
 * Copy a directory as an APFS clone where the platform has one (the whole
 * tree at once, else `cp -c` file by file), so a cached node_modules costs
 * nothing to bring into an attempt.
 */
export async function cloneDir(src: string, dest: string): Promise<void> {
  await mkdir(path.dirname(dest), { recursive: true });
  if (process.platform === 'darwin') {
    if (await cloneDirAtOnce(src, dest)) return;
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

/** What the file system says of a file or folder its owner closed to themselves, or that went away meanwhile. */
const CLOSED = new Set(['EACCES', 'EPERM', 'ENOENT']);
const closed = (e: unknown): boolean => CLOSED.has((e as NodeJS.ErrnoException).code ?? '');

/**
 * A copy of a folder an agent worked in, without what cannot be read there: a
 * file or folder it left without a read bit, a socket. Any other failure (a
 * full disk) still throws. Returns what was left out.
 */
export async function copyReadable(src: string, dest: string): Promise<string[]> {
  await mkdir(path.dirname(dest), { recursive: true });
  if (await cloneDirAtOnce(src, dest)) return [];
  const skipped: string[] = [];
  const walk = async (from: string, to: string): Promise<void> => {
    await mkdir(to, { recursive: true });
    let entries;
    try {
      entries = await readdir(from, { withFileTypes: true });
    } catch (e) {
      if (!closed(e)) throw e;
      skipped.push(path.relative(src, from) || '.');
      return;
    }
    for (const e of entries) {
      const [a, b] = [path.join(from, e.name), path.join(to, e.name)];
      if (e.isDirectory()) await walk(a, b);
      else if (e.isSymbolicLink()) await symlink(await readlink(a), b);
      else if (e.isFile()) {
        try {
          await copyFile(a, b, constants.COPYFILE_FICLONE);
        } catch (err) {
          if (!closed(err)) throw err;
          skipped.push(path.relative(src, a));
        }
      } else skipped.push(path.relative(src, a));
    }
  };
  await walk(src, dest);
  return skipped;
}

/**
 * Remove a folder other code wrote in, whatever modes it left there: a folder
 * without a write bit keeps what lies in it from being removed. Never throws;
 * false when something of it is still there.
 */
export async function removeTree(dir: string): Promise<boolean> {
  const gone = () => rm(dir, { recursive: true, force: true }).then(() => true, () => false);
  if (await gone()) return true;
  const open = async (d: string): Promise<void> => {
    await chmod(d, 0o700).catch(() => undefined);
    const entries = await readdir(d, { withFileTypes: true }).catch(() => []);
    // a link is never followed: what it names is not this folder's
    for (const e of entries) if (e.isDirectory()) await open(path.join(d, e.name));
  };
  if ((await lstat(dir).catch(() => null))?.isDirectory()) await open(dir);
  return gone();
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
