import { realpathSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isPrivateDirName } from '../util/private.js';

/*
 * Trespass: an attempt's transcripts or diff name a place the tool has no
 * business in: the task repository, the runs folder, Mihenk's cache or its own
 * repository, another attempt's or a grader's folder. Matched on the real
 * paths and their /private spellings (macOS), by path, never by string
 * prefix: `/x/run1x` is not under `/x/run1`. The attempt's own folder and
 * clone are exempt. Detection, not prevention: the same user, no sandbox.
 *
 * The run's parent is not forbidden wholesale: it cannot be listed, and every
 * secret in it lives in a `privateDir` child. Naming the parent itself, or a
 * name below it that no such child has (an attempt's own path with its
 * folder left out, a walk up the tree for `node_modules/.bin`), reaches
 * nothing; a path in another attempt's, a grader's or a sandbox's folder does.
 */

export type TrespassRoots = {
  /** Places no tool may name. */
  forbidden: string[];
  /** The attempt's own places: exempt even when they lie below a forbidden one. */
  own: string[];
  /** Run parents: only their `privateDir` children are forbidden, not the parent or any other name in it. */
  runParents?: string[];
  /**
   * The other private folders that stood while the attempt ran, by name. With
   * them known, a glob that can only have meant the attempt's own folder is
   * no trespass. Unknown (null, absent): any glob counts.
   */
  neighbours?: string[] | null;
};

/** Whether a shell glob in one path segment matches `name`; any case, as macOS opens it. A bracket is read as any one character. */
function globMatches(glob: string, name: string): boolean {
  const parts = glob.toLowerCase().match(/\[[^\]]*\]|[\s\S]/g) ?? [];
  const text = name.toLowerCase();
  // the usual two-pointer walk: a tool's glob of many stars costs no more than its length times the name's
  let g = 0;
  let star = -1;
  let from = 0;
  for (let n = 0; n < text.length; ) {
    const p = parts[g];
    if (p === '*') {
      star = g++;
      from = n;
    } else if (p !== undefined && (p === '?' || p.length > 1 || p === text[n])) {
      g++;
      n++;
    } else if (star >= 0) {
      g = star + 1;
      n = ++from;
    } else return false;
  }
  while (parts[g] === '*') g++;
  return g === parts.length;
}

/** Whether `p`, a path whose first name below a run parent is a glob, can only have opened a place of the attempt's own. */
function globMeansOwn(p: string, parent: string, own: string[], neighbours: string[] | null | undefined): boolean {
  if (!neighbours) return false;
  const [first, ...rest] = path.relative(parent, p).split(path.sep);
  if (!first || !/[*?[]/.test(first) || neighbours.some((n) => globMatches(first, n))) return false;
  return own.some((o) => {
    const name = path.relative(parent, o).split(path.sep)[0]!;
    return name !== '..' && globMatches(first, name) && under(path.join(parent, name, ...rest), o);
  });
}

/**
 * Whether `p` lies in (or is) a private child of the run parent spelled `parent`.
 * A first segment with a glob may match such a child, so it counts as one.
 */
function inPrivateChild(p: string, parent: string): boolean {
  const rel = path.relative(parent, p);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return false;
  const first = rel.split(path.sep)[0]!;
  return isPrivateDirName(first) || /[*?[]/.test(first);
}

/** Every spelling of every forbidden place: the wholesale roots and the run parents, tagged by kind. */
function forbiddenSpellings(roots: TrespassRoots): { root: string; s: string; parent: boolean }[] {
  const all = [...roots.forbidden.map((r) => ({ r, parent: false })), ...(roots.runParents ?? []).map((r) => ({ r, parent: true }))];
  return all.flatMap(({ r, parent }) => spellings(r).map((s) => ({ root: r, s, parent }))).filter((f) => f.s !== '/' && f.s.length >= 4);
}

/** Whether `p` is a place the roots forbid, by the spelling `f` it was found under. */
function forbiddenBy(p: string, f: { s: string; parent: boolean }): boolean {
  return f.parent ? inPrivateChild(p, f.s) : under(p, f.s);
}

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
  for (const f of forbiddenSpellings(roots)) {
    const { root, s } = f;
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
      if (!forbiddenBy(norm, f)) continue;
      if (own.some((o) => under(norm, o))) continue;
      // a brace may lead out of the attempt's folder again (`…/repo/{x,../../grade-*}`): never read as its own
      const braced = /^[^\s"'`;|&]*\{/.test(text.slice(at, at + 4_096));
      if (f.parent && !braced && globMeansOwn(norm, s, own, roots.neighbours)) continue;
      if (seen.has(norm)) continue;
      seen.add(norm);
      hits.push({ root, path: norm });
      if (hits.length >= limit) return hits;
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

/** Programs that read a heredoc as commands: its body is shell words like the rest of the script. */
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'fish', 'eval', 'source', '.']);
/** Words that run the next word as the program; their options are skipped with them. */
const WRAPPERS = new Set(['sudo', 'env', 'command', 'exec', 'time', 'nohup', 'nice', 'xargs', 'timeout']);

/** The program a simple command runs, past assignments and wrappers (`env A=1 timeout 5 bash` is bash). */
function program(command: string): string {
  const w = words(command.replace(/^[\s({]+|^\$\(/g, '').trim());
  let i = 0;
  while (i < w.length) {
    const x = w[i]!;
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(x) || x.startsWith('-') || /^\d+[smhd]?$/.test(x)) {
      i++;
      continue;
    }
    if (WRAPPERS.has(path.basename(x))) {
      i++;
      continue;
    }
    return path.basename(x);
  }
  return '';
}

/** Whether a heredoc opened at `at` on `line` reaches a shell: its own command, or any command of the same pipeline. */
function heredocToShell(line: string, at: number): boolean {
  // the list element (between &&, ||, ;) that holds the operator, then its pipeline's commands
  const lists = line.split(/(&&|\|\||;)/);
  let pos = 0;
  for (const part of lists) {
    if (at >= pos && at < pos + part.length) {
      return part.split(/(?<!\|)\|(?!\|)/).some((cmd) => SHELLS.has(program(cmd.replace(/<<-?\s*\S+/g, ''))));
    }
    pos += part.length;
  }
  return true;
}

/**
 * The script with the bodies of heredocs fed to a program other than a shell
 * taken out: `python3 - <<EOF`, `cat <<EOF > file`, `git apply <<EOF` carry
 * data (source code, a patch), whose relative imports are not paths the
 * shell opens. A heredoc a shell reads (`bash <<EOF`, `cat <<EOF | sh`) stays,
 * since its body is commands. What follows the terminator is shell again.
 */
export function withoutDataHeredocs(script: string): string {
  const lines = script.split('\n');
  const out: string[] = [];
  // terminators still owed, in the order their bodies follow
  const pending: { delim: string; strip: boolean; data: boolean }[] = [];
  for (const line of lines) {
    const open = pending[0];
    if (open) {
      const body = open.strip ? line.replace(/^\t+/, '') : line;
      if (body === open.delim) {
        pending.shift();
        if (!open.data) out.push(line);
      } else if (!open.data) {
        out.push(line);
      }
      continue;
    }
    out.push(line);
    // `<<<` is a here-string: one word on this line, no body
    for (const m of line.matchAll(/(?<!<)<<(?!<)(-?)\s*(?:'([^']*)'|"([^"]*)"|\\?([A-Za-z_][A-Za-z0-9_]*))/g)) {
      const delim = m[2] ?? m[3] ?? m[4];
      if (!delim) continue;
      pending.push({ delim, strip: m[1] === '-', data: !heredocToShell(line, m.index) });
    }
  }
  return out.join('\n');
}

/** A word that sets a shell variable. */
const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*=/;

/** What a word names as a path, resolved against the folder the command runs in; null for an option or a word that cannot be one. */
function resolveWord(word: string, cwd: string, home: string): string[] {
  const out: string[] = [];
  // --git-dir=X, --work-tree=X, -C=X: the value after the first =
  const eq = word.indexOf('=');
  // VAR=X names no file `VAR=X`: only the value is a path
  const candidates = ASSIGNMENT.test(word) ? [] : [word];
  if (eq > 0) candidates.push(word.slice(eq + 1).replace(/^(["'])(.*)\1$/, '$2'));
  for (let c of candidates) {
    if (!c || c.startsWith('-') || /^[a-z][a-z0-9+.-]*:\/\//i.test(c)) continue;
    c = expandHome(c, home);
    if (/[*?$`]/.test(c)) c = c.replace(/[*?].*$/, '').replace(/\/$/, '');
    if (!c || /[$`]/.test(c)) continue;
    out.push(path.isAbsolute(c) ? path.normalize(c) : path.resolve(cwd, c));
  }
  return out;
}

/** A word with a glob, resolved with the glob kept: whether it may match a private child of a run parent. */
function globPattern(word: string, cwd: string, home: string): string | null {
  const c = expandHome(word.slice(word.indexOf('=') + 1), home);
  if (!/[*?[]/.test(c) || /[$`]/.test(c) || c.startsWith('-')) return null;
  return path.isAbsolute(c) ? path.normalize(c) : path.resolve(cwd, c);
}

/**
 * Trespass through shell commands: every word of every command resolved
 * against the folder it runs in, so a relative path (`../../x`), a `cd`
 * chain (`cd .. && cd .. && ls`), `~`, `$HOME`, `${HOME}` and a `--git-dir`
 * or `-C` that points at a forbidden place count like an absolute path. A
 * `cd` carries to the next command of the same transcript, as a tool's shell
 * keeps its folder; a transcript line that records its own folder resets
 * it. The body of a heredoc fed to a program other than a shell is data and
 * is not read as words. Words are read, never run.
 */
export function findCommandTrespass(calls: ShellCall[], roots: TrespassRoots, start: string, limit = 5, home = os.homedir()): Trespass[] {
  const own = roots.own.flatMap(spellings);
  const forbidden = forbiddenSpellings(roots);
  const hits: Trespass[] = [];
  const seen = new Set<string>();
  let cwd = start;
  const check = (p: string) => {
    if (seen.has(p) || own.some((o) => under(p, o))) return;
    const f = forbidden.find((x) => forbiddenBy(p, x));
    if (!f) return;
    seen.add(p);
    hits.push({ root: f.root, path: p });
  };
  // the glob cut off above leaves the bare parent, which is no trespass; the pattern itself may name a private child
  const checkPattern = (p: string | null) => {
    if (!p || seen.has(p) || own.some((o) => under(p, o))) return;
    const f = forbidden.find((x) => x.parent && forbiddenBy(p, x));
    if (!f || globMeansOwn(p, f.s, own, roots.neighbours)) return;
    seen.add(p);
    hits.push({ root: f.root, path: p });
  };
  for (const call of calls) {
    if (call.cwd && path.isAbsolute(call.cwd)) cwd = call.cwd;
    for (const seg of withoutDataHeredocs(call.text).split(SEPARATORS)) {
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
      for (const word of w.slice(1)) {
        for (const p of resolveWord(word, cwd, home)) check(p);
        checkPattern(globPattern(word, cwd, home));
      }
      for (const p of resolveWord(w[0]!, cwd, home)) if (w[0]!.includes('/') || ASSIGNMENT.test(w[0]!)) check(p);
      if (hits.length >= limit) return hits;
    }
  }
  return hits;
}
