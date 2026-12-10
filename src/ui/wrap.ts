/*
 * Lines that fit the terminal. A report row is wrapped with a hanging indent
 * under its value column, at a ` · ` separator where one is near the end,
 * else at a space; an ANSI escape sequence is never cut, and a colour open at
 * a break is closed at the line's end and opened again on the next line, so
 * every line can be read (and drawn as SVG) on its own. A line of the live
 * view is cut instead, with `…`.
 */

// eslint-disable-next-line no-control-regex
const ESC = /\x1b\[[0-9;]*m/g;
// eslint-disable-next-line no-control-regex
const ESC_AT = /^\x1b\[([0-9;]*)m/;

/** The text as the terminal shows it: escape sequences removed. */
export function stripAnsi(s: string): string {
  return s.replace(ESC, '');
}

/** Columns the text takes: code points, escape sequences not counted. */
export function width(s: string): number {
  return [...stripAnsi(s)].length;
}

/** The colour and weight in force after `s`, as the sequences that would set them again. */
type Style = { fg: string | null; bold: boolean };

function styleAfter(s: string, start: Style): Style {
  const st = { ...start };
  for (const m of s.matchAll(ESC)) {
    const params = m[0].slice(2, -1);
    if (params === '' || params === '0') {
      st.fg = null;
      st.bold = false;
    } else if (params === '39') st.fg = null;
    else if (params === '22') st.bold = false;
    else if (params === '1') st.bold = true;
    else if (/^(3[0-7]|9[0-7]|38;)/.test(params)) st.fg = m[0];
  }
  return st;
}

const closeStyle = (s: Style) => `${s.fg ? '\x1b[39m' : ''}${s.bold ? '\x1b[22m' : ''}`;
const openStyle = (s: Style) => `${s.bold ? '\x1b[1m' : ''}${s.fg ?? ''}`;

/** The text cut to at most `max` columns, never inside an escape sequence; what is cut is marked with `…`. */
export function truncate(s: string, max: number): string {
  if (width(s) <= max) return s;
  let out = '';
  let cols = 0;
  for (let i = 0; i < s.length; ) {
    const esc = ESC_AT.exec(s.slice(i));
    if (esc) {
      out += esc[0];
      i += esc[0].length;
      continue;
    }
    const ch = String.fromCodePoint(s.codePointAt(i)!);
    if (cols + 1 > max - 1) break;
    out += ch;
    cols++;
    i += ch.length;
  }
  return `${out}…${closeStyle(styleAfter(out, { fg: null, bold: false }))}`;
}

/**
 * Where a row's value starts: after its label and the two spaces that end it
 * (`  gates  ✓ …` hangs at the ✓), when the label is short; otherwise two
 * columns in from the row's own indent.
 */
export function hangOf(line: string, max: number): number {
  const v = stripAnsi(line);
  const indent = /^ */.exec(v)![0].length;
  const label = /^ *\S(?:.*?\S)? {2,}(?=\S)/.exec(v);
  const at = label ? [...label[0]].length : indent + 2;
  const hang = at - indent <= 24 ? at : indent + 2;
  return Math.min(hang, Math.floor(max / 3));
}

/** A word with the spaces after it; a group of glued words keeps its members in `parts`. */
type Word = { raw: string; sep: string; parts?: Word[] };

/** Whether no break may come between a word and the next: a number and its unit, a `·` and what it follows, an open bracket. */
function glued(a: string, b: string): boolean {
  const va = stripAnsi(a);
  const vb = stripAnsi(b);
  if (vb === '·' || vb === '→') return true;
  // a count stays with the word it counts: `leak 3`, `false done 0 → 2`
  if (/[A-Za-z→)]$/.test(va) && /^[$+−-]?[\d.,]+[%)\]]?[,:;]?$/.test(vb)) return true;
  if (/\d[%]?$/.test(va) && /^[A-Za-zµ%δ]/.test(vb)) return true;
  // a state's sign stays with its word (`✗ leak`), a lone sign or currency with what follows
  if (/^[$+−-]?$/.test(va) || /^[✓✗!?…]$/.test(va)) return true;
  const open = (va.match(/[[(]/g) ?? []).length;
  const shut = (va.match(/[\])]/g) ?? []).length;
  return open > shut;
}

/** A word too long for any line, cut into pieces of `room` columns, escape sequences kept whole. */
function hardSplit(raw: string, room: number): string[] {
  const pieces: string[] = [];
  let cur = '';
  let cols = 0;
  for (let i = 0; i < raw.length; ) {
    const esc = ESC_AT.exec(raw.slice(i));
    if (esc) {
      cur += esc[0];
      i += esc[0].length;
      continue;
    }
    const ch = String.fromCodePoint(raw.codePointAt(i)!);
    if (cols === room) {
      pieces.push(cur);
      cur = '';
      cols = 0;
    }
    cur += ch;
    cols++;
    i += ch.length;
  }
  if (cur) pieces.push(cur);
  return pieces;
}

/** One line wrapped to `max` columns with a hanging indent of `hang` columns. */
export function wrapLine(line: string, max: number, hang = hangOf(line, max)): string[] {
  if (width(line) <= max) return [line];
  const lead = /^ */.exec(line)![0];
  // words with the spaces after them; glued words travel as one
  const words: Word[] = [];
  for (const m of line.slice(lead.length).matchAll(/([^ ]+)( *)/g)) words.push({ raw: m[1]!, sep: m[2]! });
  const groups: Word[] = [];
  for (const w of words) {
    const last = groups[groups.length - 1];
    if (last && glued(last.raw.split(' ').pop()!, w.raw)) {
      last.parts = [...(last.parts ?? [{ raw: last.raw, sep: last.sep }]), w];
      last.raw += last.sep + w.raw;
      last.sep = w.sep;
    } else groups.push({ ...w });
  }
  const out: string[] = [];
  let style: Style = { fg: null, bold: false };
  let cur: Word[] = [];
  let first = true;
  const pad = () => (first ? lead : ' '.repeat(hang));
  const textOf = (ws: Word[]) => ws.map((w, i) => w.raw + (i < ws.length - 1 ? w.sep : '')).join('');
  const flush = (ws: Word[]) => {
    const text = textOf(ws);
    const startStyle = style;
    style = styleAfter(text, style);
    out.push(`${pad()}${first ? '' : openStyle(startStyle)}${text}${closeStyle(style)}`);
    first = false;
  };
  const room = () => max - [...pad()].length;
  const queue = [...groups];
  while (queue.length) {
    const g = queue.shift()!;
    // glued words that would not fit even a fresh line are broken between their words after all
    if (g.parts && g.parts.length > 1 && width(g.raw) > max - hang) {
      queue.unshift(...g.parts);
      continue;
    }
    if (width(g.raw) > room() && cur.length === 0) {
      // a word longer than a whole line: cut, never inside an escape sequence
      const pieces = hardSplit(g.raw, room());
      for (const piece of pieces.slice(0, -1)) {
        flush([{ raw: piece, sep: '' }]);
      }
      cur = [{ raw: pieces[pieces.length - 1]!, sep: g.sep }];
      continue;
    }
    const next = [...cur, g];
    if (width(textOf(next)) <= room()) {
      cur = next;
      continue;
    }
    // a break at a ` · ` in the latter half of the line reads better than one at the last space
    let at = cur.length;
    for (let j = cur.length - 1; j > 0; j--) {
      if (stripAnsi(cur[j - 1]!.raw).endsWith('·') && width(textOf(cur.slice(0, j))) >= room() / 2) {
        at = j;
        break;
      }
    }
    if (cur.length) flush(cur.slice(0, at));
    cur = [...cur.slice(at), g];
    while (cur.length > 1 && width(textOf(cur)) > room()) {
      flush(cur.slice(0, -1));
      cur = cur.slice(-1);
    }
    if (width(textOf(cur)) > room()) {
      const pieces = hardSplit(cur[0]!.raw, room());
      for (const piece of pieces.slice(0, -1)) flush([{ raw: piece, sep: '' }]);
      cur = [{ raw: pieces[pieces.length - 1]!, sep: cur[0]!.sep }];
    }
  }
  if (cur.length) flush(cur);
  return out;
}

/** Every line of a text wrapped to `max` columns. */
export function wrapText(text: string, max: number): string {
  const end = text.endsWith('\n') ? '\n' : '';
  const body = end ? text.slice(0, -1) : text;
  return body.split('\n').flatMap((l) => wrapLine(l, max)).join('\n') + end;
}

/**
 * The width to wrap reports to: `--width N`, else `COLUMNS`, else the
 * terminal's columns, else 100 (a pipe or a file).
 */
export function terminalWidth(o: { flag?: string; env?: NodeJS.ProcessEnv; stdout?: { isTTY?: boolean; columns?: number } } = {}): number {
  if (o.flag !== undefined) return parseWidth(o.flag);
  const env = (o.env ?? process.env).COLUMNS;
  if (env && /^\d+$/.test(env.trim()) && Number(env) >= MIN_WIDTH) return Math.min(Number(env), MAX_WIDTH);
  const out = o.stdout ?? process.stdout;
  if (out.isTTY && out.columns && out.columns > 0) return Math.max(MIN_WIDTH, out.columns);
  return 100;
}

export const MIN_WIDTH = 40;
const MAX_WIDTH = 1000;

/** `--width`: a whole number of columns from 40 to 1000. */
export function parseWidth(v: string): number {
  const n = Number(v);
  if (!/^\d+$/.test(v.trim()) || n < MIN_WIDTH || n > MAX_WIDTH) throw new RangeError(`--width must be a whole number of columns from ${MIN_WIDTH} to ${MAX_WIDTH}, not "${v}"`);
  return n;
}
