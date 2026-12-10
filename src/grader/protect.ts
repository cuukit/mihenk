import { lstat, readdir, readlink, realpath, rm } from 'node:fs/promises';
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
