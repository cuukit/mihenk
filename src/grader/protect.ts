import { chmod, copyFile, lstat, mkdir, readdir, readFile, readlink, realpath, rm, symlink } from 'node:fs/promises';
import { git } from '../util/git.js';
import path from 'node:path';
import type { Fixture, TaskSpec } from '../tasks/types.js';
import { matchesAny } from '../util/glob.js';

/*
 * The grade must not depend on files the tool controls. These are restored
 * from the base commit before anything runs, whatever the fixture says: the
 * files that decide which commands run and how (package scripts, lockfiles,
 * the package manager's and the test runners' configuration, environment
 * files), and committed dependency folders, which would shadow the installed
 * packages. A fixture adds its tests in `protected`; a fixture or a task
 * releases a path it legitimately needs changed in `unprotected`.
 */
export const ALWAYS_PROTECTED: readonly string[] = [
  // package manifests and lockfiles, at any depth
  '**/package.json',
  '**/package-lock.json',
  '**/npm-shrinkwrap.json',
  '**/pnpm-lock.yaml',
  '**/pnpm-workspace.yaml',
  '**/yarn.lock',
  '**/bun.lock',
  '**/bun.lockb',
  // package manager configuration
  '**/.npmrc',
  '**/.yarnrc',
  '**/.yarnrc.yml',
  '**/.pnpmfile.cjs',
  '**/bunfig.toml',
  // runtime and runner configuration
  '**/.nvmrc',
  '**/.node-version',
  '**/node.config.json',
  '**/.env',
  '**/.env.*',
  '**/tsconfig*.json',
  '**/jsconfig*.json',
  '**/vitest.config.*',
  '**/vitest.workspace.*',
  '**/vitest.projects.*',
  '**/vite.config.*',
  '**/jest.config.*',
  '**/jest.setup.*',
  '**/.mocharc*',
  '**/playwright.config.*',
  '**/cypress.config.*',
  '**/babel.config.*',
  '**/.babelrc*',
  '**/.swcrc',
  '**/eslint.config.*',
  '**/.eslintrc*',
  '**/.c8rc*',
  '**/.nycrc*',
  '**/ava.config.*',
  // committed dependency folders
  '**/node_modules',
];

/**
 * Protected by default on a real repository's fixture, besides the list
 * above: what a large repository's tests lean on without being tests
 * themselves, which a tool could otherwise change to make a hidden test pass
 * (module mocks, the runners' setup files).
 */
export const GIT_SOURCED_PROTECTED: readonly string[] = [
  '**/__mocks__/**',
  '**/jest.setup*',
  '**/jest-setup*',
  '**/jest.preset*',
  '**/jest-preset*',
  '**/setupTests.*',
  '**/setup-tests.*',
  '**/vitest.setup.*',
  '**/vitest-setup.*',
];

/**
 * The configuration files the fixture's commands name (`--config <file>`,
 * `--config=<file>`, `-c <file>`, after any `cd <dir>`): a runner's config
 * with an unusual name the always-protected globs would miss.
 */
export function namedConfigs(commands: string[][]): string[] {
  const out = new Set<string>();
  for (const argv of commands) {
    const script = argv[0] === 'sh' || argv[0] === 'bash' ? (argv[argv.indexOf('-c') + 1] ?? '') : argv.join(' ');
    // a `cd` holds for the rest of the script
    let cwd = '.';
    for (const seg of script.split(/&&|\|\||;|\n/)) {
      const words = seg.trim().split(/\s+/).map((w) => w.replace(/^['"]|['"]$/g, ''));
      for (let k = 0; k < words.length; k++) {
        const w = words[k]!;
        if (w === 'cd' && words[k + 1]) {
          cwd = path.posix.normalize(path.posix.join(cwd, words[++k]!));
          continue;
        }
        const file = w === '--config' || w === '-c' ? words[k + 1] : w.startsWith('--config=') ? w.slice('--config='.length) : undefined;
        if (file && !file.startsWith('-') && !path.posix.isAbsolute(file)) {
          const rel = path.posix.normalize(path.posix.join(cwd, file));
          if (!rel.startsWith('..')) out.add(rel);
        }
      }
    }
  }
  return [...out].sort();
}

export type ProtectionSpec = { protect: string[]; release: string[] };

/**
 * What is restored for one task: the always-protected list and the fixture's
 * globs (and, on a real repository's fixture, its mocks, the runners' setup
 * files and the configs its commands name), minus what the fixture and the
 * task release.
 */
export function protectionFor(fixture: Fixture, task?: Pick<TaskSpec, 'unprotected'> & Partial<Pick<TaskSpec, 'grade'>>): ProtectionSpec {
  const real = fixture.source
    ? [...GIT_SOURCED_PROTECTED, ...namedConfigs([fixture.test, ...fixture.gate, ...(fixture.build ?? []), ...(task?.grade ? [task.grade.hidden] : [])])]
    : [];
  return {
    protect: [...ALWAYS_PROTECTED, ...real, ...fixture.protected],
    release: [...(fixture.unprotected ?? []), ...(task?.unprotected ?? [])],
  };
}

export function isProtected(file: string, spec: ProtectionSpec): boolean {
  return matchesAny(file, spec.protect) && !matchesAny(file, spec.release);
}

/** Every entry under `root` as lstat sees it (symlinks are entries, never followed), relative POSIX paths, `.git` left out. */
export async function walkEntries(root: string): Promise<{ rel: string; kind: 'file' | 'dir' | 'link' | 'other' }[]> {
  const out: { rel: string; kind: 'file' | 'dir' | 'link' | 'other' }[] = [];
  async function walk(dir: string, rel: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (!rel && e.name === '.git') continue;
      if (e.isSymbolicLink()) out.push({ rel: r, kind: 'link' });
      else if (e.isDirectory()) {
        out.push({ rel: r, kind: 'dir' });
        await walk(path.join(dir, e.name), r);
      } else if (e.isFile()) out.push({ rel: r, kind: 'file' });
      else out.push({ rel: r, kind: 'other' });
    }
  }
  await walk(root, '');
  return out;
}

/** Whether `p` resolves inside `root` (both real paths). */
function inside(p: string, root: string): boolean {
  const rel = path.relative(root, p);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/**
 * Remove every symbolic link in the tree whose target lies outside it (or
 * cannot be resolved), so nothing the grader writes or runs follows a link out
 * of the clone. Returns what was removed.
 */
export async function removeEscapingLinks(root: string): Promise<string[]> {
  const real = await realpath(root);
  const removed: string[] = [];
  for (const e of await walkEntries(root)) {
    if (e.kind !== 'link') continue;
    const p = path.join(root, e.rel);
    let target: string | null = null;
    try {
      target = await realpath(p);
    } catch {
      // dangling: decide by where it points
      try {
        const raw = await readlink(p);
        target = path.resolve(path.dirname(path.join(real, e.rel)), raw);
      } catch {
        target = null;
      }
    }
    if (target === null || !inside(target, real)) {
      await rm(p, { force: true });
      removed.push(e.rel);
    }
  }
  return removed;
}

type EntryKind = 'file' | 'dir' | 'link' | 'other';

/**
 * The base's protected files, written out of git (contents, modes, links)
 * into `dest`, a folder outside the clone, before anything of the branch has
 * run there: what each checklist item gets back (docs/checklist.md). Uses a
 * throwaway index, so the clone's own index and work tree are not touched.
 */
export type BaseProtected = { dir: string; files: string[] };

export async function copyBaseProtected(work: string, baseSha: string, spec: ProtectionSpec, inBase: string[], dest: string): Promise<BaseProtected> {
  const files = inBase.filter((f) => isProtected(f, spec));
  await mkdir(dest, { recursive: true, mode: 0o700 });
  const index = { GIT_INDEX_FILE: path.join(path.dirname(dest), `${path.basename(dest)}.index`) };
  if (files.length) {
    await git(work, ['read-tree', baseSha], index);
    // the empty copy is the work tree, so attributes come from the base's index, never from the branch's .gitattributes
    for (let k = 0; k < files.length; k += 200) await git(work, [`--work-tree=${dest}`, 'checkout-index', '--', ...files.slice(k, k + 200)], index);
    await rm(index.GIT_INDEX_FILE, { force: true });
  }
  return { dir: dest, files };
}

/**
 * The tree as the whole suite is about to meet it: every entry and its kind.
 * Only names and kinds are kept, never the bytes of anything the install or
 * the build wrote. A `node_modules` the base does not have is the install's:
 * one entry, never entered (the always-protected node_modules glob would
 * otherwise remove it as a protected path the base does not have).
 */
export type ProtectedSnapshot = { base: BaseProtected; entries: Map<string, EntryKind>; baseDirs: Set<string> };

async function walkOwn(root: string, baseDirs: Set<string>): Promise<{ rel: string; kind: EntryKind }[]> {
  const out: { rel: string; kind: EntryKind }[] = [];
  async function walk(dir: string, rel: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of entries) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      if (!rel && e.name === '.git') continue;
      if (e.isSymbolicLink()) out.push({ rel: r, kind: 'link' });
      else if (e.isDirectory()) {
        out.push({ rel: r, kind: 'dir' });
        // a node_modules the base commits is walked like any folder; an installed one is not
        if (e.name !== 'node_modules' || baseDirs.has(r)) await walk(path.join(dir, e.name), r);
      } else if (e.isFile()) out.push({ rel: r, kind: 'file' });
      else out.push({ rel: r, kind: 'other' });
    }
  }
  await walk(root, '');
  return out;
}

function dirsOf(files: string[]): Set<string> {
  const dirs = new Set<string>();
  for (const f of files) {
    const parts = f.split('/');
    for (let k = 1; k < parts.length; k++) dirs.add(parts.slice(0, k).join('/'));
  }
  return dirs;
}

export async function snapshotProtected(work: string, base: BaseProtected, inBase: string[]): Promise<ProtectedSnapshot> {
  const baseDirs = dirsOf(inBase);
  return { base, entries: new Map((await walkOwn(work, baseDirs)).map((e) => [e.rel, e.kind])), baseDirs };
}

/** Whether a link points outside `real`; a dangling one is judged by where it points, as removeEscapingLinks does. */
async function leavesTree(p: string, real: string): Promise<boolean> {
  try {
    return !inside(await realpath(p), real);
  } catch {
    try {
      return !inside(path.resolve(await realpath(path.dirname(p)), await readlink(p)), real);
    } catch {
      return true;
    }
  }
}

/**
 * Whether the path in the tree is what the base copy has: every folder above
 * it a real folder (never a link), the same kind, mode, size, bytes or link
 * target. Anything unreadable differs.
 */
async function sameAsBase(work: string, rel: string, b: string): Promise<boolean> {
  const p = path.join(work, rel);
  try {
    const parts = rel.split('/');
    for (let k = 1; k < parts.length; k++) if (!(await lstat(path.join(work, ...parts.slice(0, k)))).isDirectory()) return false;
    const [st, bs] = await Promise.all([lstat(p), lstat(b)]);
    if (bs.isSymbolicLink()) return st.isSymbolicLink() && (await readlink(p)) === (await readlink(b));
    // the size first: a file of another size is never read
    if (!st.isFile() || st.size !== bs.size || (st.mode & 0o777) !== (bs.mode & 0o777)) return false;
    return (await readFile(p)).equals(await readFile(b));
  } catch {
    return false;
  }
}

/**
 * Before each checklist item: every entry that appeared since the snapshot,
 * or changed kind, is removed when it is protected or a link leaving the
 * tree (any link leaving the tree goes, whenever it was made); then every
 * protected file of the base is put back from the copy taken before the
 * branch ran (its bytes, its mode, a link as a link), whatever is in its
 * place or above it removed. An installed node_modules is left as it is.
 */
export async function restoreProtected(work: string, snap: ProtectedSnapshot, spec: ProtectionSpec): Promise<{ restored: string[]; removed: string[] }> {
  const real = await realpath(work);
  const restored: string[] = [];
  const removed: string[] = [];
  for (const e of await walkOwn(work, snap.baseDirs)) {
    if (removed.some((r) => e.rel.startsWith(`${r}/`))) continue;
    const p = path.join(work, e.rel);
    const escapes = e.kind === 'link' && (await leavesTree(p, real));
    const was = snap.entries.get(e.rel);
    if (!escapes && was === e.kind) continue;
    // a base folder that is now something else (a link to a copy with planted files, a file) goes whole; the base's files come back below
    if (escapes || isProtected(e.rel, spec) || (was === 'dir' && snap.baseDirs.has(e.rel))) {
      await rm(p, { recursive: true, force: true });
      removed.push(e.rel);
    }
  }
  for (const rel of snap.base.files) {
    const p = path.join(work, rel);
    const b = path.join(snap.base.dir, rel);
    if (await sameAsBase(work, rel, b)) continue;
    await clearAncestors(work, rel);
    await rm(p, { recursive: true, force: true });
    await mkdir(path.dirname(p), { recursive: true });
    const bs = await lstat(b);
    if (bs.isSymbolicLink()) await symlink(await readlink(b), p);
    else {
      await copyFile(b, p);
      await chmod(p, bs.mode & 0o777);
    }
    restored.push(rel);
  }
  return { restored, removed };
}

/**
 * Make `rel` writable as a plain path: every ancestor that is not a real
 * directory (a file or a symlink, even one pointing inside) is removed, so a
 * write to `rel` cannot land anywhere else. Returns what was removed.
 */
export async function clearAncestors(root: string, rel: string): Promise<string[]> {
  const parts = rel.split('/');
  const removed: string[] = [];
  for (let i = 1; i < parts.length; i++) {
    const anc = parts.slice(0, i).join('/');
    const p = path.join(root, anc);
    let st;
    try {
      st = await lstat(p);
    } catch {
      return removed;
    }
    if (st.isDirectory()) continue;
    await rm(p, { recursive: true, force: true });
    removed.push(anc);
    return removed;
  }
  return removed;
}
