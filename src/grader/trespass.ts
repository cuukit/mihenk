import { realpathSync } from 'node:fs';
import path from 'node:path';

/*
 * Trespass: an attempt's transcripts or diff name a place the tool has no
 * business in: the task repository, the runs folder, Mihenk's cache or its own
 * repository, another attempt's or a grader's folder. Matched on the real
 * paths and their /private spellings (macOS), by path, never by string
 * prefix: `/x/run1x` is not under `/x/run1`. The attempt's own folder and
 * clone are exempt. Detection, not prevention: the same user, no sandbox.
 */

export type TrespassRoots = {
  /** Places no tool may name. */
  forbidden: string[];
  /** The attempt's own places: exempt even when they lie below a forbidden one. */
  own: string[];
};

/** Every spelling of a path the file system or a tool may print: as given, real, with and without /private. */
export function spellings(p: string): string[] {
  const out = new Set<string>();
  const add = (x: string) => {
    const n = x.length > 1 ? x.replace(/\/+$/, '') : x;
    out.add(n);
    if (n.startsWith('/private/')) out.add(n.slice('/private'.length));
    else if (/^\/(var|tmp|etc)(\/|$)/.test(n)) out.add(`/private${n}`);
  };
  add(path.resolve(p));
  try {
    add(realpathSync(p));
  } catch {
    // not there (any more): the given spelling is enough
  }
  return [...out];
}

function under(child: string, root: string): boolean {
  const rel = path.relative(root, child);
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** A character that can be part of a path as a tool prints it. */
const PATH_CHAR = /[^\s"'`<>()[\]{},;|\\]/;

function tokenAt(text: string, at: number, len: number): string {
  let a = at;
  while (a > 0 && PATH_CHAR.test(text[a - 1]!)) a--;
  let b = at + len;
  while (b < text.length && PATH_CHAR.test(text[b]!)) b++;
  return text.slice(a, b).replace(/[.:]+$/, '');
}

export type Trespass = { root: string; path: string };

/**
 * The paths in `text` that lie under a forbidden root and under no own root.
 * At most `limit` are returned.
 */
export function findTrespass(text: string, roots: TrespassRoots, limit = 5): Trespass[] {
  const own = roots.own.flatMap(spellings);
  const hits: Trespass[] = [];
  const seen = new Set<string>();
  for (const root of roots.forbidden) {
    for (const s of spellings(root)) {
      if (s === '/' || s.length < 4) continue;
      let from = 0;
      for (;;) {
        const at = text.indexOf(s, from);
        if (at < 0) break;
        from = at + s.length;
        const next = text[at + s.length];
        // a longer name that only starts the same is another place
        if (next !== undefined && PATH_CHAR.test(next) && next !== '/') continue;
        const prev = at > 0 ? text[at - 1]! : '';
        // inside a longer path (`/a/private/var/…` is not `/var/…`) unless it is the /private spelling of the same
        if (prev && PATH_CHAR.test(prev)) continue;
        const token = tokenAt(text, at, s.length);
        if (!path.isAbsolute(token)) continue;
        const norm = path.normalize(token);
        if (!under(norm, s)) continue;
        if (own.some((o) => under(norm, o))) continue;
        if (seen.has(norm)) continue;
        seen.add(norm);
        hits.push({ root, path: norm });
        if (hits.length >= limit) return hits;
      }
    }
  }
  return hits;
}
