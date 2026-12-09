import { realpathSync } from 'node:fs';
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

/** Each root as given and as the file system resolves it (`/var` is `/private/var` on macOS). */
export function withRealpaths(roots: readonly string[]): string[] {
  const out = new Set<string>();
  for (const r of roots) {
    out.add(path.resolve(r));
    try {
      out.add(realpathSync(r));
    } catch {
      // not there (yet): the resolved parent may be
      try {
        out.add(path.join(realpathSync(path.dirname(r)), path.basename(r)));
      } catch {
        // neither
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
