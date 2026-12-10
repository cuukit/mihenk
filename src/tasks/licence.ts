import path from 'node:path';
import { matchesAny } from '../util/glob.js';
import { readBlob, treeEntries } from '../workspace/source.js';

/*
 * A real task carries the repository's own work: hidden tests and solution
 * patches. A repository may keep parts of its tree under another licence (an
 * enterprise directory, a source-available package), and the task repository
 * must never carry material from there. The fixture names those parts
 * (`license_excludes`); `validate` refuses a hidden file or a patch hunk
 * under one of them, and warns about a nearer licence file that reads like
 * another licence and is not excluded, so an author reads it before admitting
 * the task.
 */

/** Every path a patch touches: both sides of each `diff --git` header (a deleted file has only its a/ side). */
export function patchPaths(patch: string): string[] {
  const out = new Set<string>();
  for (const m of patch.matchAll(/^diff --git a\/(\S+) b\/(\S+)$/gm)) {
    out.add(m[1]!);
    out.add(m[2]!);
  }
  for (const m of patch.matchAll(/^(?:---|\+\+\+) [ab]\/(\S+)$/gm)) out.add(m[1]!);
  return [...out];
}

/** The paths that lie under a licence exclude, each with the glob that caught it. */
export function excludedPaths(paths: string[], globs: string[]): { path: string; glob: string }[] {
  const out: { path: string; glob: string }[] = [];
  for (const p of paths) {
    const g = globs.find((x) => matchesAny(p, [x]));
    if (g) out.push({ path: p, glob: g });
  }
  return out;
}

const LICENCE_FILE = /^(LICEN[CS]E|COPYING)(\.[A-Za-z]+)?$/i;
/** Words a licence file uses when it is not a permissive open-source licence for what it covers. */
const OTHER_LICENCE = /\b(enterprise|commercial|proprietary|all rights reserved|source[- ]available)\b/i;

/**
 * For each path, the nearest licence file of the base tree below the root
 * (in its folder or a parent folder) when that file differs from the root's
 * and reads like another licence: the places an author must read before the
 * task is admitted. Keyed by the licence file, with the paths it governs.
 */
export async function nearerLicences(url: string, sha: string, paths: string[]): Promise<Map<string, string[]>> {
  const entries = await treeEntries(url, sha);
  const licences = new Map<string, string>();
  for (const e of entries) if (e.type === 'blob' && LICENCE_FILE.test(path.posix.basename(e.path))) licences.set(e.path, e.blob);
  const rootBlob = [...licences.entries()].find(([p]) => !p.includes('/'))?.[1] ?? null;
  const text = new Map<string, string>();
  const out = new Map<string, string[]>();
  for (const p of paths) {
    let dir = path.posix.dirname(p);
    while (dir !== '.' && dir !== '') {
      const found = [...licences.keys()].find((l) => path.posix.dirname(l) === dir);
      if (found) {
        const blob = licences.get(found)!;
        if (blob !== rootBlob) {
          if (!text.has(found)) text.set(found, (await readBlob(url, blob)).toString('utf8'));
          if (OTHER_LICENCE.test(text.get(found)!)) out.set(found, [...(out.get(found) ?? []), p]);
        }
        break;
      }
      dir = path.posix.dirname(dir);
    }
  }
  return out;
}
