import os from 'node:os';

/*
 * Where a tool's shell was when it ran a command, read from its transcript.
 * Claude Code's Bash tool keeps its working directory from one call to the
 * next, so `cd lib` in one call and `cd ..` in a later one end where they
 * began. The scan follows that across a session's calls instead of reading
 * each command on its own.
 *
 * Honesty over precision: at every point the shell is in one of a set of
 * candidate folders, and the set always holds the true one. A `cd` that may
 * have failed (the folder may not exist) keeps both the old folder and the
 * new; anything the scan cannot follow (a variable, `eval`, `source`, a
 * function, `CDPATH`, a symbolic link made in the session, a folder the
 * transcript says it reset to) adds an unknown folder (null). A decision on
 * a set that is not all on one side is undetermined, never clean.
 */

/** A folder the shell may be in; null when the transcript does not say. */
export type Dir = string | null;

/** One way the shell may be: its folder, OLDPWD, folder stack, last status, and the folders this way ran the watched command in. */
type World = { dir: Dir; old: Dir; stack: Dir[] | null; ok: boolean | null; own: Dir[] };

/** Where the shell may end a command, with the folders that way ran the watched command in. */
export type End = { dir: Dir; own: Dir[] };

type Tok = { w: string; dyn: boolean } | { op: string } | { heredoc: string };

type Node =
  | { kind: 'cmd'; words: { w: string; dyn: boolean }[]; heredocs: string[] }
  | { kind: 'sub' | 'group'; body: Item[] };
/** `op`: the operator before the node; `bg`: it runs in a pipeline or in the background, so in a child shell. */
type Item = { node: Node; op: string; bg: boolean; transparent?: boolean };

/** More candidates than this and the folder is unknown. */
const MAX_WORLDS = 32;

const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const PREFIXES = new Set(['env', 'command', 'builtin', 'exec', 'time', 'nice', 'nohup', 'sudo']);
/** Commands after which the scan cannot say where the shell is. */
const OPAQUE = new Set(['eval', 'source', '.', 'alias', 'setopt', 'shopt', 'unsetopt', 'z', 'zoxide', 'j', 'autojump']);
/** Folders that always exist. */
const ALWAYS = ['/', '/tmp', '/private/tmp', '/var/tmp', '/private/var/tmp'];

export function posixNormalize(p: string): string {
  const out: string[] = [];
  for (const part of p.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') out.pop();
    else out.push(part);
  }
  return `/${out.join('/')}`;
}

/** The words, operators and here-document bodies of a command line, quotes taken off. */
function lex(cmd: string): Tok[] {
  const toks: Tok[] = [];
  let word = '';
  let inWord = false;
  let dyn = false;
  const pending: { delim: string; dash: boolean }[] = [];
  const end = () => {
    if (inWord) toks.push({ w: word, dyn });
    word = '';
    inWord = false;
    dyn = false;
  };
  let i = 0;
  const n = cmd.length;
  while (i < n) {
    const c = cmd[i]!;
    if (c === '\n') {
      end();
      i++;
      // here-documents start on the next line
      for (const h of pending.splice(0)) {
        const lines: string[] = [];
        while (i < n) {
          const nl = cmd.indexOf('\n', i);
          const line = nl < 0 ? cmd.slice(i) : cmd.slice(i, nl);
          i = nl < 0 ? n : nl + 1;
          if ((h.dash ? line.replace(/^\t+/, '') : line) === h.delim) break;
          lines.push(line);
        }
        toks.push({ heredoc: lines.join('\n') });
      }
      toks.push({ op: '\n' });
      continue;
    }
    if (c === ' ' || c === '\t') {
      end();
      i++;
      continue;
    }
    if (c === '#' && !inWord) {
      while (i < n && cmd[i] !== '\n') i++;
      continue;
    }
    if (c === '\\') {
      if (cmd[i + 1] === '\n') {
        i += 2;
        continue;
      }
      word += cmd[i + 1] ?? '';
      inWord = true;
      i += 2;
      continue;
    }
    if (c === "'") {
      const j = cmd.indexOf("'", i + 1);
      word += j < 0 ? cmd.slice(i + 1) : cmd.slice(i + 1, j);
      inWord = true;
      i = j < 0 ? n : j + 1;
      continue;
    }
    if (c === '"') {
      i++;
      inWord = true;
      while (i < n && cmd[i] !== '"') {
        if (cmd[i] === '\\' && i + 1 < n) {
          word += cmd[i + 1];
          i += 2;
          continue;
        }
        if (cmd[i] === '$' || cmd[i] === '`') dyn = true;
        word += cmd[i];
        i++;
      }
      i++;
      continue;
    }
    if (c === '`') {
      const j = cmd.indexOf('`', i + 1);
      word += j < 0 ? cmd.slice(i) : cmd.slice(i, j + 1);
      inWord = true;
      dyn = true;
      i = j < 0 ? n : j + 1;
      continue;
    }
    if (c === '$' && cmd[i + 1] === '(') {
      // a command substitution: a child shell, read as one
      word += '$';
      dyn = true;
      inWord = true;
      end();
      toks.push({ op: '$(' });
      i += 2;
      continue;
    }
    if (c === '$') {
      dyn = true;
      inWord = true;
      word += c;
      i++;
      continue;
    }
    if (c === '<' && cmd[i + 1] === '<' && cmd[i + 2] !== '<') {
      end();
      i += 2;
      const dash = cmd[i] === '-';
      if (dash) i++;
      while (cmd[i] === ' ' || cmd[i] === '\t') i++;
      const m = /^(['"]?)([A-Za-z0-9_.-]+)\1/.exec(cmd.slice(i));
      if (m) {
        pending.push({ delim: m[2]!, dash });
        i += m[0].length;
      }
      continue;
    }
    const two = cmd.slice(i, i + 2);
    if (two === '&&' || two === '||' || two === ';;' || two === '|&') {
      end();
      toks.push({ op: two === '|&' ? '|' : two === ';;' ? ';' : two });
      i += 2;
      continue;
    }
    if (c === '&' && (cmd[i + 1] === '>' || word.endsWith('>') || word.endsWith('<'))) {
      word += c;
      inWord = true;
      i++;
      continue;
    }
    if (c === ';' || c === '|' || c === '&') {
      end();
      toks.push({ op: c });
      i++;
      continue;
    }
    if ((c === '(' || c === ')') && !(c === '(' && inWord && /[<>]$/.test(word))) {
      end();
      toks.push({ op: c });
      i++;
      continue;
    }
    word += c;
    inWord = true;
    i++;
  }
  end();
  return toks;
}

/** A sequence of items up to the closing `)` or `}` (or the end). */
function parse(toks: Tok[], i: number, closer: string | null): { items: Item[]; i: number } {
  const items: Item[] = [];
  let op = '';
  let cur: Extract<Node, { kind: 'cmd' }> | null = null;
  const flush = (next: string) => {
    if (cur && (cur.words.length || cur.heredocs.length)) items.push({ node: cur, op, bg: next === '|' || next === '&' });
    else if (items.length && (next === '|' || next === '&')) items[items.length - 1]!.bg = true;
    if (cur || items.length) op = next === '\n' ? ';' : next;
    cur = null;
  };
  while (i < toks.length) {
    const t = toks[i]!;
    if ('heredoc' in t) {
      (cur ??= { kind: 'cmd', words: [], heredocs: [] }).heredocs.push(t.heredoc);
      // a here-document of a command already ended on this line belongs to it
      if (!cur.words.length && items.length) {
        const last = items[items.length - 1]!.node;
        if (last.kind === 'cmd') last.heredocs.push(t.heredoc);
        cur.heredocs.pop();
      }
      i++;
      continue;
    }
    if ('op' in t) {
      if (t.op === ')' || (t.op === '}' && closer === '}')) {
        if (closer) {
          flush(';');
          return { items, i: i + 1 };
        }
        i++;
        continue;
      }
      if (t.op === '(' || t.op === '$(') {
        const inner = parse(toks, i + 1, ')');
        if (t.op === '$(' || (cur && cur.words.length)) {
          // a substitution runs first, in a child shell: it moves nobody
          items.push({ node: { kind: 'sub', body: inner.items }, op: ';', bg: false, transparent: true });
        } else {
          flush(';');
          items.push({ node: { kind: 'sub', body: inner.items }, op, bg: false });
          op = ';';
        }
        i = inner.i;
        continue;
      }
      flush(t.op);
      i++;
      continue;
    }
    if (t.w === '{' && !t.dyn && (!cur || !cur.words.length)) {
      const inner = parse(toks, i + 1, '}');
      items.push({ node: { kind: 'group', body: inner.items }, op, bg: false });
      op = ';';
      i = inner.i;
      continue;
    }
    if (t.w === '}' && !t.dyn && closer === '}' && (!cur || !cur.words.length)) {
      flush(';');
      return { items, i: i + 1 };
    }
    (cur ??= { kind: 'cmd', words: [], heredocs: [] }).words.push(t);
    i++;
  }
  flush(';');
  // a `}` lexed as a word inside a group closes it
  return { items, i };
}

export type ShellContext = {
  /** The attempt's own folders: they exist. */
  places: string[];
  /** The home folder `cd` and `~` go to. */
  home: string | null;
  /** A symbolic link was made in the session: a relative `cd` may land anywhere. */
  symlinks: boolean;
  /** CDPATH was set: a relative `cd` may land anywhere. */
  cdpath: boolean;
  /** Each simple command, with the folders it may run in. */
  visit?: (words: string[], dirs: Dir[]) => void;
  /** The command whose folders are kept on each way the shell may be (`End.own`). */
  watch?: (words: string[]) => boolean;
};

const key = (w: World) => `${w.dir}\u0000${w.old}\u0000${w.stack === null ? '?' : w.stack.join('\u0001')}\u0000${w.ok}\u0000${w.own.join('\u0001')}`;

function dedupe(ws: World[]): World[] {
  const m = new Map<string, World>();
  for (const w of ws) m.set(key(w), w);
  const out = [...m.values()];
  // too many ways: the folder is unknown, and every folder any way ran the watched command in is kept
  return out.length > MAX_WORLDS ? [{ dir: null, old: null, stack: null, ok: null, own: [...new Set(out.flatMap((w) => w.own))] }] : out;
}

const ancestors = (p: string) => {
  const out: string[] = [];
  let x = posixNormalize(p);
  for (;;) {
    out.push(x);
    if (x === '/') return out;
    x = x.slice(0, x.lastIndexOf('/')) || '/';
  }
};

function surelyExists(p: string, from: Dir, ctx: ShellContext): boolean {
  const known = new Set([...ALWAYS, ...(ctx.home ? [ctx.home] : []), ...ctx.places.flatMap(ancestors), ...(from ? ancestors(from) : [])].map((x) => x.replace(/^\/private(?=\/(?:var|tmp|etc)(?:\/|$))/, '')));
  return known.has(p.replace(/^\/private(?=\/(?:var|tmp|etc)(?:\/|$))/, ''));
}

/** Where `cd <target>` goes from `w`: the folder (null: unknown) and whether it surely succeeds. */
function target(t: string | undefined, dyn: boolean, w: World, ctx: ShellContext): { to: Dir; sure: boolean } {
  if (t === undefined || t === '~' || t === '~/') return { to: ctx.home, sure: ctx.home !== null };
  if (dyn || /[*?[]/.test(t)) return { to: null, sure: false };
  if (t === '-') return { to: w.old, sure: false };
  if (t.startsWith('~/')) return ctx.home ? { to: posixNormalize(`${ctx.home}/${t.slice(2)}`), sure: false } : { to: null, sure: false };
  if (t.startsWith('~')) return { to: null, sure: false };
  if (t.startsWith('/')) {
    const to = posixNormalize(t);
    return { to, sure: surelyExists(to, w.dir, ctx) };
  }
  if (w.dir === null || ctx.cdpath) return { to: null, sure: false };
  const up = t.split('/').every((s) => s === '..' || s === '.' || s === '');
  const to = posixNormalize(`${w.dir}/${t}`);
  // a link made in the session may lead anywhere; walking up a logical path does not follow one
  if (ctx.symlinks && !up) return { to: null, sure: false };
  return { to, sure: up || surelyExists(to, w.dir, ctx) };
}

const isAssignment = (w: string) => /^[A-Za-z_][A-Za-z0-9_]*\+?=/.test(w);

/** A child shell run from `w`: its folder changes stay in it, what it ran is kept on `w`. */
function child(items: Item[], w: World, ctx: ShellContext): World[] {
  return runList(items, [{ ...w, ok: null, stack: [] }], ctx).map((e) => ({ ...w, own: e.own, ok: null }));
}

function runCmd(node: Extract<Node, { kind: 'cmd' }>, start: World[], ctx: ShellContext): World[] {
  let ws = start;
  const words = node.words.slice();
  while (words.length) {
    const w = words[0]!.w;
    if (isAssignment(w)) {
      if (/^CDPATH\+?=/.test(w)) ctx.cdpath = true;
      words.shift();
      continue;
    }
    if (PREFIXES.has(w)) {
      words.shift();
      // env's and sudo's own flags
      while (words.length && words[0]!.w.startsWith('-')) words.shift();
      continue;
    }
    break;
  }
  // redirections are not arguments
  const args: { w: string; dyn: boolean }[] = [];
  for (let k = 0; k < words.length; k++) {
    const x = words[k]!.w;
    if (/^\d*(?:>>?|<|&>>?|>&|<&|>\|)$/.test(x)) {
      k++;
      continue;
    }
    if (/^\d*(?:>>?|<|&>>?|>&|<&)\S/.test(x)) continue;
    args.push(words[k]!);
  }
  const plain = args.map((a) => a.w);
  ctx.visit?.(plain, ws.map((w) => w.dir));
  if (ctx.watch?.(plain)) ws = ws.map((w) => ({ ...w, own: [...w.own, w.dir] }));
  const head = plain[0];
  if (head === undefined) return ws.map((w) => ({ ...w, ok: null }));
  if (head === 'export' || head === 'typeset' || head === 'declare' || head === 'local') {
    if (plain.some((a) => /^CDPATH\+?=/.test(a))) ctx.cdpath = true;
    return ws.map((w) => ({ ...w, ok: null }));
  }
  if (head === 'ln' && plain.some((a) => /^-[A-Za-z]*s/.test(a) || a === '--symbolic')) ctx.symlinks = true;
  if (/symlink/i.test(plain.join(' '))) ctx.symlinks = true;
  const unknown = (w: World): World => ({ dir: null, old: w.dir, stack: null, ok: null, own: w.own });
  if (OPAQUE.has(head)) return ws.map(unknown);
  // zsh's AUTO_CD runs a bare folder name as a cd
  if (plain.length === 1 && /^(?:\.\.(?:\/\.\.)*\/?|~\/?|-)$/.test(head)) return dedupe(ws.flatMap((w) => [{ ...w, ok: null }, unknown(w)]));
  if (SHELLS.has(head)) {
    const c = plain.findIndex((a) => /^-[A-Za-z]*c[A-Za-z]*$/.test(a));
    const bodies = c > 0 && plain[c + 1] !== undefined ? [plain[c + 1]!] : plain.length === 1 || plain.every((a, k) => k === 0 || a.startsWith('-')) ? node.heredocs : [];
    // a shell of its own: what its commands do to the folder stays in it
    for (const b of bodies) {
      const items = parse(lex(b), 0, null).items;
      ws = dedupe(ws.flatMap((w) => child(items, w, ctx)));
    }
    return ws.map((w) => ({ ...w, ok: null }));
  }
  if (head === 'cd' || head === 'chdir' || head === 'pushd') {
    let k = 1;
    while (k < args.length && /^-[LPe@]+$/.test(args[k]!.w)) k++;
    if (args[k]?.w === '--') k++;
    const a = args[k];
    if (head === 'pushd' && (a === undefined || /^[+-]\d+$/.test(a.w))) return ws.map(unknown);
    return dedupe(
      ws.flatMap((w) => {
        const { to, sure } = target(a?.w, a?.dyn ?? false, w, ctx);
        const moved: World = { dir: to, old: w.dir, stack: head === 'pushd' ? (w.stack === null ? null : [w.dir, ...w.stack]) : w.stack, ok: true, own: w.own };
        return sure ? [moved] : [moved, { ...w, ok: false }];
      }),
    );
  }
  if (head === 'popd') {
    return dedupe(
      ws.flatMap((w) => {
        // an empty stack here may be one the transcript does not show
        if (plain.length > 1 || w.stack === null || !w.stack.length) return [unknown(w)];
        return [{ dir: w.stack[0]!, old: w.dir, stack: w.stack.slice(1), ok: true, own: w.own }];
      }),
    );
  }
  return ws.map((w) => ({ ...w, ok: null }));
}

function runNode(node: Node, ws: World[], ctx: ShellContext): World[] {
  if (node.kind === 'cmd') return runCmd(node, ws, ctx);
  if (node.kind === 'group') return runList(node.body, ws, ctx);
  return dedupe(ws.flatMap((w) => child(node.body, w, ctx)));
}

function runList(items: Item[], ws: World[], ctx: ShellContext): World[] {
  let cur = ws;
  for (const it of items) {
    // `&&` runs only after a success, `||` only after a failure; an unknown status goes both ways
    const run: World[] = [];
    const skip: World[] = [];
    for (const w of cur) {
      if (it.op === '&&') {
        if (w.ok !== false) run.push({ ...w, ok: true });
        if (w.ok !== true) skip.push({ ...w, ok: false });
      } else if (it.op === '||') {
        if (w.ok !== true) run.push({ ...w, ok: false });
        if (w.ok !== false) skip.push({ ...w, ok: true });
      } else run.push(w);
    }
    if (it.transparent) {
      // a substitution runs first, in a child shell, and leaves the status to the command
      cur = dedupe([...run.flatMap((w) => runNode(it.node, [w], ctx).map((e) => ({ ...w, own: e.own }))), ...skip]);
      continue;
    }
    // a pipeline's commands and a background job run in child shells (zsh runs a pipeline's last in this one)
    const after = it.bg
      ? run.flatMap((w) => runNode(it.node, [w], ctx).flatMap((e) => [{ ...w, own: e.own, ok: null }, { ...e, ok: null }]))
      : runNode(it.node, run, ctx);
    cur = dedupe([...after, ...skip]);
  }
  return cur;
}

/** A shell function: what it does runs where it is called, which the scan does not follow. */
function definesFunction(toks: Tok[]): boolean {
  return toks.some((t, k) => {
    if (!('w' in t)) return false;
    const prev = toks[k - 1];
    const atStart = !prev || 'op' in prev;
    const a = toks[k + 1];
    const b = toks[k + 2];
    return (atStart && t.w === 'function') || (atStart && !!a && 'op' in a && a.op === '(' && !!b && 'op' in b && b.op === ')');
  });
}

/**
 * The ways a command may leave the shell, from the folders it may start in:
 * each with its folder and the folders that way ran the watched command in.
 */
export function runShell(cmd: string, start: Dir[], ctx: ShellContext): End[] {
  const toks = lex(cmd);
  const fn = definesFunction(toks);
  // a new shell: no OLDPWD the scan knows, an empty folder stack
  const ws = dedupe((fn ? [null] : start).map((dir) => ({ dir, old: null, stack: [], ok: null, own: [] })));
  const end = runList(parse(toks, 0, null).items, ws, ctx);
  const seen = new Map<string, End>();
  for (const w of end) {
    const e = { dir: fn ? null : w.dir, own: w.own };
    seen.set(`${e.dir}\u0000${e.own.join('\u0001')}`, e);
  }
  return [...seen.values()];
}

export const defaultHome = (): string | null => {
  try {
    return posixNormalize(os.homedir());
  } catch {
    return null;
  }
};
