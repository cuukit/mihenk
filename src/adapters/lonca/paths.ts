import { existsSync, realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Whether `child` is `root` or lies below it, by path, never by string
 * prefix: `/a/run1x` is not under `/a/run1`.
 */
export function isUnder(child: string, root: string): boolean {
  if (!path.isAbsolute(child) || !path.isAbsolute(root)) return false;
  const rel = path.relative(path.resolve(root), path.resolve(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function isUnderAny(child: string, roots: readonly string[]): boolean {
  return roots.some((r) => isUnder(child, r));
}

/**
 * Each root as given and as the file system resolves it (`/var` is
 * `/private/var` on macOS). A root that does not exist yet (Lonca's worktrees
 * folder, before the first task) resolves through its nearest existing
 * ancestor, so the spelling Claude Code later records still matches.
 */
export function withRealpaths(roots: readonly string[]): string[] {
  const out = new Set<string>();
  for (const r of roots) {
    const abs = path.resolve(r);
    out.add(abs);
    const rest: string[] = [];
    let at = abs;
    for (;;) {
      try {
        out.add(path.join(realpathSync(at), ...rest));
        break;
      } catch {
        const parent = path.dirname(at);
        if (parent === at) break;
        rest.unshift(path.basename(at));
        at = parent;
      }
    }
  }
  return [...out];
}

/** Claude Code's folder name under projects/ for a working directory. */
export function projectDirName(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/g, '-');
}

/** The Claude Code profile Lonca's agents run on, and where its files are. */
export type ClaudeProfile = {
  /** Set as CLAUDE_CONFIG_DIR for the app; null runs on the person's default profile. */
  configDir: string | null;
  /** The folder holding projects/, history.jsonl, file-history/… */
  dir: string;
  /** The global config with the trust entries. */
  claudeJson: string;
  dedicated: boolean;
};

export function claudeProfile(env: NodeJS.ProcessEnv = process.env, home = os.homedir()): ClaudeProfile {
  const dedicated = env.MIHENK_CLAUDE_CONFIG_DIR?.trim();
  if (dedicated) {
    const dir = path.resolve(dedicated);
    return { configDir: dir, dir, claudeJson: path.join(dir, '.claude.json'), dedicated: true };
  }
  const own = env.CLAUDE_CONFIG_DIR?.trim();
  if (own) {
    const dir = path.resolve(own);
    return { configDir: dir, dir, claudeJson: path.join(dir, '.claude.json'), dedicated: false };
  }
  return { configDir: null, dir: path.join(home, '.claude'), claudeJson: path.join(home, '.claude.json'), dedicated: false };
}

/** The first `name` on a PATH. */
export function which(name: string, pathVar: string): string | null {
  for (const dir of pathVar.split(':')) {
    if (dir && existsSync(path.join(dir, name))) return path.join(dir, name);
  }
  return null;
}

/**
 * The PATH Lonca runs with: the stand-in gh's folder first (none outside an
 * attempt, as in `validate`), then Node's, Claude Code's and the usual tool
 * folders.
 */
export function loncaPath(bin: string | null): string {
  const claude = which('claude', process.env.PATH ?? '');
  const dirs = [
    ...(bin ? [bin] : []),
    path.dirname(process.execPath),
    ...(claude ? [path.dirname(claude)] : []),
    path.join(os.homedir(), '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
    '/usr/sbin',
    '/sbin',
  ];
  return [...new Set(dirs)].join(':');
}
