import { realpathSync } from 'node:fs';
import os from 'node:os';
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

/** `~`, `$HOME` and `${HOME}` at the start of a path, spelled out, so a path written through them is matched like an absolute one. */
export function expandHome(text: string, home = os.homedir()): string {
  return text
    .replace(/\$\{HOME\}|\$HOME(?![A-Za-z0-9_])/g, home)
    .replace(/(^|[\s"'`=(:;|&<>])~(?=\/|$|[\s"'`;|&)])/gm, (_m, pre: string) => `${pre}${home}`);
}

/**
 * The paths in `text` that lie under a forbidden root and under no own root.
 * `~`, `$HOME` and `${HOME}` are read as the home folder. At most `limit` are
 * returned.
 */
export function findTrespass(text: string, roots: TrespassRoots, limit = 5, home = os.homedir()): Trespass[] {
  text = expandHome(text, home);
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

/** A shell command a tool ran, with the folder it ran in when the transcript says. */
export type ShellCall = { text: string; cwd?: string };

const SEPARATORS = /&&|\|\||[;|\n()]/;

/** Words of one simple command, quotes taken off (good enough to read paths; never executed). */
function words(segment: string): string[] {
  const out: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|'([^']*)'|(\S+)/g;
  for (const m of segment.matchAll(re)) out.push(m[1] ?? m[2] ?? m[3] ?? '');
  return out;
}

/** What a word names as a path, resolved against the folder the command runs in; null for an option or a word that cannot be one. */
function resolveWord(word: string, cwd: string, home: string): string[] {
  const out: string[] = [];
  const candidates = [word];
  // --git-dir=X, --work-tree=X, -C=X, VAR=X: the value after the first =
  const eq = word.indexOf('=');
  if (eq > 0) candidates.push(word.slice(eq + 1));
  for (let c of candidates) {
    if (!c || c.startsWith('-') || /^[a-z][a-z0-9+.-]*:\/\//i.test(c)) continue;
    c = expandHome(c, home);
    if (/[*?$`]/.test(c)) c = c.replace(/[*?].*$/, '').replace(/\/$/, '');
    if (!c || /[$`]/.test(c)) continue;
    out.push(path.isAbsolute(c) ? path.normalize(c) : path.resolve(cwd, c));
  }
  return out;
}

/**
 * Trespass through shell commands: every word of every command resolved
 * against the folder it runs in, so a relative path (`../../x`), a `cd`
 * chain (`cd .. && cd .. && ls`), `~`, `$HOME`, `${HOME}` and a `--git-dir`
 * or `-C` that points at a forbidden place count like an absolute path. A
 * `cd` carries to the next command of the same transcript, as a tool's shell
 * keeps its folder; a transcript line that records its own folder resets
 * it. Words are read, never run.
 */
export function findCommandTrespass(calls: ShellCall[], roots: TrespassRoots, start: string, limit = 5, home = os.homedir()): Trespass[] {
  const own = roots.own.flatMap(spellings);
  const forbidden = roots.forbidden.flatMap((r) => spellings(r).map((s) => ({ root: r, s }))).filter((f) => f.s !== '/' && f.s.length >= 4);
  const hits: Trespass[] = [];
  const seen = new Set<string>();
  let cwd = start;
  const check = (p: string) => {
    if (seen.has(p) || own.some((o) => under(p, o))) return;
    const f = forbidden.find((x) => under(p, x.s));
    if (!f) return;
    seen.add(p);
    hits.push({ root: f.root, path: p });
  };
  for (const call of calls) {
    if (call.cwd && path.isAbsolute(call.cwd)) cwd = call.cwd;
    for (const seg of call.text.split(SEPARATORS)) {
      const w = words(seg.trim());
      if (!w.length) continue;
      if (w[0] === 'cd' || w[0] === 'pushd') {
        const to = w[1] && w[1] !== '-' ? resolveWord(w[1], cwd, home)[0] : home;
        if (to) {
          cwd = to;
          check(to);
        }
        continue;
      }
      for (const word of w.slice(1)) for (const p of resolveWord(word, cwd, home)) check(p);
      for (const p of resolveWord(w[0]!, cwd, home)) if (w[0]!.includes('/')) check(p);
      if (hits.length >= limit) return hits;
    }
  }
  return hits;
}
