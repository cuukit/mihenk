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
const OTHER_LICENCE = /\b(enterprise|commercial|proprietary|source[- ]available)\b/i;

/**
 * The permissive licences a licence file's text can be recognised as, by
 * their SPDX id: the phrases each licence's own text always carries, and the
 * names a README uses for it.
 */
const PERMISSIVE: { id: string; text: (t: string) => boolean; named: RegExp }[] = [
  { id: 'MIT', text: (t) => /permission is hereby granted, free of charge/i.test(t) && /provided "as is"/i.test(t), named: /\bMIT\b/ },
  { id: 'ISC', text: (t) => /permission to use, copy, modify, and\/or distribute this software for any\s+purpose with or without fee is hereby granted/i.test(t), named: /\bISC\b/ },
  { id: 'BSD-3-Clause', text: (t) => /redistribution and use in source and binary forms/i.test(t) && /neither the name/i.test(t), named: /BSD-3-Clause|3-clause BSD|BSD 3-clause/i },
  { id: 'BSD-2-Clause', text: (t) => /redistribution and use in source and binary forms/i.test(t) && !/neither the name/i.test(t), named: /BSD-2-Clause|2-clause BSD|BSD 2-clause/i },
  { id: 'Apache-2.0', text: (t) => /apache license,?\s+version 2\.0/i.test(t), named: /Apache-2\.0|Apache License,? (Version )?2\.0/i },
];

/** The permissive licence a licence file's text is, or null: unrecognised, or with words of another licence beside it. */
export function identifyLicence(text: string): string | null {
  if (OTHER_LICENCE.test(text)) return null;
  return PERMISSIVE.find((l) => l.text(text))?.id ?? null;
}

/** The permissive licences the task repository's README names, and the fixture's own. */
export function allowedLicences(readme: string | null, own: string): Set<string> {
  const out = new Set<string>([own]);
  for (const l of PERMISSIVE) if (readme && l.named.test(readme)) out.add(l.id);
  return out;
}

export type LicenceFile = {
  file: string;
  /** The touched paths it governs (it is their nearest licence file). */
  governs: string[];
  /** The permissive licence its text is, or null. */
  licence: string | null;
  /** `allowed`: a permissive licence the task repository allows, away from the touched files: nothing to say. `touched`: an allowed one in a directory the task touches. `other`: anything else. */
  verdict: 'allowed' | 'touched' | 'other';
};

/**
 * For each path, the nearest licence file of the base tree below the root
 * (in its folder or a parent folder) when that file differs from the root's,
 * with what its text is. An ordinary per-package licence file of a licence
 * the task repository allows is `allowed`; one in a folder the task touches
 * is `touched`; anything else (unrecognised text, another licence, words of
 * an enterprise or source-available licence) is `other`.
 */
export async function nearerLicences(url: string, sha: string, paths: string[], allowed: Set<string>): Promise<LicenceFile[]> {
  const entries = await treeEntries(url, sha);
  const licences = new Map<string, string>();
  for (const e of entries) if (e.type === 'blob' && LICENCE_FILE.test(path.posix.basename(e.path))) licences.set(e.path, e.blob);
  const rootBlob = [...licences.entries()].find(([p]) => !p.includes('/'))?.[1] ?? null;
  const touchedDirs = new Set(paths.map((p) => path.posix.dirname(p)));
  const out = new Map<string, LicenceFile>();
  for (const p of paths) {
    let dir = path.posix.dirname(p);
    while (dir !== '.' && dir !== '') {
      const found = [...licences.keys()].find((l) => path.posix.dirname(l) === dir);
      if (found) {
        const blob = licences.get(found)!;
        if (blob !== rootBlob) {
          let e = out.get(found);
          if (!e) {
            const licence = identifyLicence((await readBlob(url, blob)).toString('utf8'));
            const verdict = !licence || !allowed.has(licence) ? 'other' : touchedDirs.has(dir) ? 'touched' : 'allowed';
            e = { file: found, governs: [], licence, verdict };
            out.set(found, e);
          }
          e.governs.push(p);
        }
        break;
      }
      dir = path.posix.dirname(dir);
    }
  }
  return [...out.values()];
}
