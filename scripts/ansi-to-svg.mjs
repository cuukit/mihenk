#!/usr/bin/env node
// Terminal output with ANSI colours → an SVG terminal window, for the README.
//
//   node scripts/ansi-to-svg.mjs [--title "mihenk report"] [--out file.svg] [file | -]
//
// It replays the output on a virtual screen, so carriage-return and
// cursor-up redraws leave only what the terminal finally showed. No text is
// added, changed or dropped; trailing blanks at the end of a line and blank
// lines at the end of the output are not drawn. No dependencies.
import { readFileSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const FG = '#D9D7E0';
const BG = '#17161D';
const BAR = '#24222C';
const TITLE = '#8B9098';

// xterm's 16 colours, as most dark themes draw them
const BASIC = [
  '#1E1E1E', '#E05561', '#8CC265', '#D19A66', '#4AA5F0', '#C162DE', '#42B3C2', '#D7DAE0',
  '#5C6370', '#FF616E', '#A5E075', '#F0A45D', '#4DC4FF', '#DE73FF', '#4CD1E0', '#FFFFFF',
];

export function color256(n) {
  if (n < 16) return BASIC[n];
  if (n >= 232) {
    const v = 8 + (n - 232) * 10;
    return hex(v, v, v);
  }
  const i = n - 16;
  const lv = [0, 95, 135, 175, 215, 255];
  return hex(lv[Math.floor(i / 36)], lv[Math.floor(i / 6) % 6], lv[i % 6]);
}

function hex(r, g, b) {
  return `#${[r, g, b].map((x) => Math.max(0, Math.min(255, x)).toString(16).padStart(2, '0')).join('').toUpperCase()}`;
}

const WIDE = [
  [0x1100, 0x115f], [0x231a, 0x231b], [0x2329, 0x232a], [0x23e9, 0x23ec], [0x23f0, 0x23f0], [0x23f3, 0x23f3],
  [0x25fd, 0x25fe], [0x2614, 0x2615], [0x2648, 0x2653], [0x267f, 0x267f], [0x2693, 0x2693], [0x26a1, 0x26a1],
  [0x26aa, 0x26ab], [0x26bd, 0x26be], [0x26c4, 0x26c5], [0x26ce, 0x26ce], [0x26d4, 0x26d4], [0x26ea, 0x26ea],
  [0x26f2, 0x26f3], [0x26f5, 0x26f5], [0x26fa, 0x26fa], [0x26fd, 0x26fd], [0x2705, 0x2705], [0x270a, 0x270b],
  [0x2728, 0x2728], [0x274c, 0x274c], [0x274e, 0x274e], [0x2753, 0x2755], [0x2757, 0x2757], [0x2795, 0x2797],
  [0x27b0, 0x27b0], [0x27bf, 0x27bf], [0x2b1b, 0x2b1c], [0x2b50, 0x2b50], [0x2b55, 0x2b55], [0x2e80, 0x303e],
  [0x3041, 0x33ff], [0x3400, 0x4dbf], [0x4e00, 0x9fff], [0xa000, 0xa4cf], [0xa960, 0xa97f], [0xac00, 0xd7a3],
  [0xf900, 0xfaff], [0xfe10, 0xfe19], [0xfe30, 0xfe6f], [0xff00, 0xff60], [0xffe0, 0xffe6], [0x1f004, 0x1f004],
  [0x1f0cf, 0x1f0cf], [0x1f18e, 0x1f18e], [0x1f191, 0x1f19a], [0x1f200, 0x1f251], [0x1f300, 0x1f64f],
  [0x1f680, 0x1f6ff], [0x1f7e0, 0x1f7eb], [0x1f900, 0x1f9ff], [0x1fa70, 0x1faff], [0x20000, 0x3fffd],
];

/** Cells a character takes: 0 for a combining mark, 2 for a wide one, else 1. ✓ ✗ … are narrow. */
export function cellWidth(cp) {
  if ((cp >= 0x300 && cp <= 0x36f) || (cp >= 0x200b && cp <= 0x200f) || (cp >= 0xfe00 && cp <= 0xfe0f) || cp === 0x20e3) return 0;
  for (const [a, b] of WIDE) if (cp >= a && cp <= b) return 2;
  return 1;
}

const PLAIN = Object.freeze({ fg: null, bg: null, bold: false, dim: false, italic: false, underline: false, inverse: false });

function sgr(style, params) {
  const p = params.length ? params : [0];
  let s = { ...style };
  for (let i = 0; i < p.length; i++) {
    const n = p[i];
    if (n === 0) s = { ...PLAIN };
    else if (n === 1) s.bold = true;
    else if (n === 2) s.dim = true;
    else if (n === 22) s.bold = s.dim = false;
    else if (n === 3) s.italic = true;
    else if (n === 23) s.italic = false;
    else if (n === 4) s.underline = true;
    else if (n === 24) s.underline = false;
    else if (n === 7) s.inverse = true;
    else if (n === 27) s.inverse = false;
    else if (n >= 30 && n <= 37) s.fg = BASIC[n - 30];
    else if (n >= 90 && n <= 97) s.fg = BASIC[n - 90 + 8];
    else if (n === 39) s.fg = null;
    else if (n >= 40 && n <= 47) s.bg = BASIC[n - 40];
    else if (n >= 100 && n <= 107) s.bg = BASIC[n - 100 + 8];
    else if (n === 49) s.bg = null;
    else if (n === 38 || n === 48) {
      let c = null;
      if (p[i + 1] === 5) {
        c = color256(p[i + 2] ?? 0);
        i += 2;
      } else if (p[i + 1] === 2) {
        c = hex(p[i + 2] ?? 0, p[i + 3] ?? 0, p[i + 4] ?? 0);
        i += 4;
      }
      if (n === 38) s.fg = c;
      else s.bg = c;
    }
  }
  return s;
}

/**
 * Replay the output on a screen of cells and return its final state: one
 * array of cells per line, each `{ ch, w, style }` (a wide character's second
 * cell is `{ cont: true }`).
 */
export function replay(input) {
  const rows = [[]];
  let r = 0;
  let c = 0;
  let style = { ...PLAIN };
  const row = (i) => {
    while (rows.length <= i) rows.push([]);
    return rows[i];
  };
  const put = (ch, w) => {
    const line = row(r);
    while (line.length < c) line.push({ ch: ' ', w: 1, style: PLAIN });
    // a wide character half overwritten leaves a blank, as a terminal does
    if (line[c]?.cont && c > 0) line[c - 1] = { ch: ' ', w: 1, style: line[c - 1].style };
    if (line[c]?.w === 2 && line[c + 1]?.cont) line[c + 1] = { ch: ' ', w: 1, style: line[c].style };
    line[c] = { ch, w, style };
    if (w === 2) {
      if (line[c + 1]?.w === 2 && line[c + 2]?.cont) line[c + 2] = { ch: ' ', w: 1, style: PLAIN };
      line[c + 1] = { cont: true, style };
    }
    c += w;
  };
  const chars = Array.from(input.replace(/\r\n/g, '\n'));
  for (let i = 0; i < chars.length; i++) {
    const ch = chars[i];
    const cp = ch.codePointAt(0);
    if (ch === '\x1b') {
      const next = chars[i + 1];
      if (next === '[') {
        let j = i + 2;
        let body = '';
        while (j < chars.length && !/[\x40-\x7e]/.test(chars[j])) body += chars[j++];
        const final = chars[j];
        i = j;
        const priv = body.startsWith('?');
        const params = (priv ? body.slice(1) : body).split(';').filter((x) => x !== '').map(Number);
        const n = params[0] ?? 1;
        if (priv) continue; // cursor visibility and the like: nothing on screen
        if (final === 'm') style = sgr(style, params);
        else if (final === 'K') {
          const line = row(r);
          const mode = params[0] ?? 0;
          if (mode === 0) line.length = Math.min(line.length, c);
          else if (mode === 1) for (let k = 0; k <= c && k < line.length; k++) line[k] = { ch: ' ', w: 1, style: PLAIN };
          else line.length = 0;
        } else if (final === 'J') {
          const mode = params[0] ?? 0;
          if (mode === 0) {
            row(r).length = Math.min(row(r).length, c);
            rows.length = r + 1;
          } else if (mode === 2 || mode === 3) {
            for (const l of rows) l.length = 0;
          }
        } else if (final === 'A') r = Math.max(0, r - n);
        else if (final === 'B') r += n;
        else if (final === 'C') c += n;
        else if (final === 'D') c = Math.max(0, c - n);
        else if (final === 'E') (r += n), (c = 0);
        else if (final === 'F') (r = Math.max(0, r - n)), (c = 0);
        else if (final === 'G') c = Math.max(0, (params[0] ?? 1) - 1);
        else if (final === 'H' || final === 'f') (r = Math.max(0, (params[0] ?? 1) - 1)), (c = Math.max(0, (params[1] ?? 1) - 1));
        continue;
      }
      if (next === ']') {
        // OSC (a window title, a link): runs to BEL or ESC \
        let j = i + 2;
        while (j < chars.length && chars[j] !== '\x07' && !(chars[j] === '\x1b' && chars[j + 1] === '\\')) j++;
        i = chars[j] === '\x07' ? j : j + 1;
        continue;
      }
      i++; // a two-character escape
      continue;
    }
    if (ch === '\n') {
      r++;
      c = 0;
      row(r);
    } else if (ch === '\r') c = 0;
    else if (ch === '\b') c = Math.max(0, c - 1);
    else if (ch === '\t') {
      const to = (Math.floor(c / 8) + 1) * 8;
      while (c < to) put(' ', 1);
    } else if (cp < 0x20 || cp === 0x7f) continue;
    else {
      const w = cellWidth(cp);
      if (w === 0) {
        const line = row(r);
        let k = c - 1;
        while (k > 0 && line[k]?.cont) k--;
        if (line[k] && !line[k].cont) line[k] = { ...line[k], ch: line[k].ch + ch };
        else put(ch, 1);
      } else put(ch, w);
    }
  }
  // trailing blanks are not drawn
  for (const line of rows) {
    while (line.length && !line[line.length - 1].cont && line[line.length - 1].ch === ' ' && !line[line.length - 1].style.bg) line.pop();
  }
  while (rows.length && !rows[rows.length - 1].length) rows.pop();
  return rows;
}

/** The text the screen finally shows, one string per line. */
export function screenText(input) {
  return replay(input).map((l) => l.filter((x) => !x.cont).map((x) => x.ch).join(''));
}

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function resolved(style) {
  let fg = style.fg ?? FG;
  let bg = style.bg;
  if (style.inverse) [fg, bg] = [bg ?? BG, fg];
  return { fg, bg };
}

const same = (a, b) =>
  a.fg === b.fg && a.bg === b.bg && a.bold === b.bold && a.dim === b.dim && a.italic === b.italic && a.underline === b.underline && a.inverse === b.inverse;

export function ansiToSvg(input, opts = {}) {
  const title = opts.title ?? '';
  const font = opts.fontSize ?? 13;
  const cw = +(font * 0.6).toFixed(2);
  const lh = Math.round(font * 1.45);
  const pad = 16;
  const bar = 30;
  const rows = replay(input);
  const cols = Math.max(opts.minCols ?? 40, ...rows.map((l) => l.length));
  const width = Math.ceil(pad * 2 + cols * cw);
  const height = Math.ceil(bar + pad * 2 + Math.max(1, rows.length) * lh - (lh - font) / 2);
  const bgs = [];
  const texts = [];
  rows.forEach((line, ri) => {
    const y = bar + pad + ri * lh + font;
    const runs = [];
    for (let col = 0; col < line.length; col++) {
      const cell = line[col];
      if (cell.cont) continue;
      const last = runs[runs.length - 1];
      // a wide character starts and ends its own run, so the text after it sits on the grid
      if (last && cell.w === 1 && last.w === 1 && last.end === col && same(last.style, cell.style)) {
        last.text += cell.ch;
        last.end = col + 1;
      } else runs.push({ col, end: col + cell.w, text: cell.ch, style: cell.style, w: cell.w });
    }
    const spans = [];
    for (const run of runs) {
      const { fg, bg } = resolved(run.style);
      const x = +(pad + run.col * cw).toFixed(2);
      if (bg) bgs.push(`<rect x="${x}" y="${y - font}" width="${+((run.end - run.col) * cw).toFixed(2)}" height="${lh}" fill="${bg}"/>`);
      // Each word is placed on its own column: renderers collapse spaces in
      // SVG text, so a space is drawn by position, never by a space glyph.
      const words = run.style.underline ? [{ text: run.text, at: 0 }] : [...run.text.matchAll(/[^ ]+/g)].map((m) => ({ text: m[0], at: m.index }));
      for (const word of words) {
        const col = run.col + word.at;
        const attrs = [`x="${+(pad + col * cw).toFixed(2)}"`, `data-col="${col}"`, `fill="${fg}"`];
        if (run.style.bold) attrs.push('font-weight="bold"');
        if (run.style.dim) attrs.push('fill-opacity="0.6"');
        if (run.style.italic) attrs.push('font-style="italic"');
        if (run.style.underline) attrs.push('text-decoration="underline"');
        if (run.w === 2) attrs.push(`textLength="${+(2 * cw).toFixed(2)}"`);
        spans.push(`<tspan ${attrs.join(' ')}>${esc(word.text)}</tspan>`);
      }
    }
    texts.push(`<text y="${y}" data-row="${ri}">${spans.join('')}</text>`);
  });
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(title || 'terminal output')}">
<rect width="${width}" height="${height}" rx="10" fill="${BG}"/>
<path d="M0 10 A10 10 0 0 1 10 0 H${width - 10} A10 10 0 0 1 ${width} 10 V${bar} H0 Z" fill="${BAR}"/>
${title ? `<text x="${width / 2}" y="${bar / 2 + 4.5}" text-anchor="middle" fill="${TITLE}" font-family="-apple-system, 'Segoe UI', Helvetica, Arial, sans-serif" font-size="12">${esc(title)}</text>` : ''}
<g>${bgs.join('')}</g>
<g font-family="'SF Mono', Menlo, Consolas, 'DejaVu Sans Mono', 'Liberation Mono', monospace" font-size="${font}">
${texts.join('\n')}
</g>
</svg>
`;
}

function main(argv) {
  let title = '';
  let out = null;
  let file = '-';
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--title') title = argv[++i] ?? '';
    else if (a === '--out' || a === '-o') out = argv[++i];
    else if (a === '--help' || a === '-h') {
      process.stdout.write('usage: node scripts/ansi-to-svg.mjs [--title text] [--out file.svg] [file | -]\n');
      return 0;
    } else file = a;
  }
  const input = readFileSync(file === '-' ? 0 : file, 'utf8');
  const svg = ansiToSvg(input, { title });
  if (out) writeFileSync(out, svg);
  else process.stdout.write(svg);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) process.exitCode = main(process.argv.slice(2));
