import { describe, expect, it } from 'vitest';
import { ansiToSvg, cellWidth, color256, screenText } from '../scripts/ansi-to-svg.mjs';
import { painter } from '../src/ui/ansi.js';

type Seg = { text: string; fg: string | null; bold?: boolean; dim?: boolean };
type Ch = { ch: string; fg: string; bold: boolean; dim: boolean };

const DEFAULT_FG = '#D9D7E0';
const unescape = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');

/** Read the SVG back: each line's text on the cell grid, and each visible character's colour and weight. */
function readBack(svg: string): { lines: string[]; chars: Ch[][] } {
  const lines: string[] = [];
  const chars: Ch[][] = [];
  for (const m of svg.matchAll(/<text y="[^"]*" data-row="(\d+)">(.*?)<\/text>/g)) {
    const row = Number(m[1]);
    const cells: string[] = [];
    const cs: Ch[] = [];
    for (const t of m[2]!.matchAll(/<tspan ([^>]*)>(.*?)<\/tspan>/g)) {
      const attrs = t[1]!;
      const col = Number(/data-col="(\d+)"/.exec(attrs)![1]);
      const fg = /fill="([^"]+)"/.exec(attrs)![1]!;
      const bold = attrs.includes('font-weight="bold"');
      const dim = attrs.includes('fill-opacity="0.6"');
      let c = col;
      for (const ch of Array.from(unescape(t[2]!))) {
        while (cells.length < c) cells.push(' ');
        cells[c] = ch;
        if (cellWidth(ch.codePointAt(0)!) === 2) cells[c + 1] = '';
        c += cellWidth(ch.codePointAt(0)!);
        if (ch !== ' ') cs.push({ ch, fg, bold, dim });
      }
    }
    lines[row] = cells.map((x) => x ?? ' ').join('');
    chars[row] = cs;
  }
  return { lines: Array.from(lines, (l) => l ?? ''), chars: Array.from(chars, (c) => c ?? []) };
}

function encode(lines: Seg[][], level: 'truecolor' | '256' | 'basic'): string {
  const basic: Record<string, number> = { '#E05561': 31, '#8CC265': 32 };
  return lines
    .map((segs) =>
      segs
        .map((s) => {
          let open = '';
          if (s.fg && level === 'truecolor') {
            const n = parseInt(s.fg.slice(1), 16);
            open += `\x1b[38;2;${(n >> 16) & 255};${(n >> 8) & 255};${n & 255}m`;
          } else if (s.fg && level === '256') open += `\x1b[38;5;${s.fg}m`;
          else if (s.fg && level === 'basic') open += `\x1b[${basic[s.fg]}m`;
          if (s.bold) open += '\x1b[1m';
          if (s.dim) open += '\x1b[2m';
          return `${open}${s.text}\x1b[0m`;
        })
        .join(''),
    )
    .join('\n');
}

function expected(lines: Seg[][], fgOf: (s: Seg) => string): Ch[][] {
  return lines.map((segs) =>
    segs.flatMap((s) => Array.from(s.text).filter((c) => c !== ' ').map((ch) => ({ ch, fg: fgOf(s), bold: !!s.bold, dim: !!s.dim }))),
  );
}

describe('ansi-to-svg', () => {
  it('round-trips the text and the truecolor colours of a report exactly', () => {
    // Arrange: real painter output, with bold, dim and the state signs
    const lines: Seg[][] = [
      [{ text: 'mihenk report 20261210-1', fg: '#9D82FA' }],
      [{ text: '  ', fg: null }, { text: '✓ solved 12', fg: '#5CB87A', bold: true }, { text: '  ', fg: null }, { text: '✗ false done 1', fg: '#F87171' }],
      [{ text: '  ', fg: null }, { text: '! stuck 2', fg: '#E0A33C' }, { text: '  ', fg: null }, { text: '… implement', fg: '#8B9098', dim: true }, { text: ' <a & b>', fg: null }],
    ];
    const input = encode(lines, 'truecolor');
    // Act
    const back = readBack(ansiToSvg(input, { title: 'mihenk report' }));
    // Assert
    expect(back.lines).toEqual(lines.map((l) => l.map((s) => s.text).join('')));
    expect(back.chars).toEqual(expected(lines, (s) => s.fg ?? DEFAULT_FG));
  });

  it('reads 256-colour and basic codes as the terminal would', () => {
    const lines256: Seg[][] = [[{ text: 'red 196', fg: '196' }, { text: ' grey 245', fg: '245' }]];
    const back256 = readBack(ansiToSvg(encode(lines256, '256')));
    expect(back256.chars).toEqual(expected(lines256, (s) => color256(Number(s.fg))));
    expect(color256(196)).toBe('#FF0000');
    expect(color256(245)).toBe('#8A8A8A');

    const basic: Seg[][] = [[{ text: 'fail', fg: '#E05561' }, { text: ' ok', fg: '#8CC265', bold: true }]];
    expect(readBack(ansiToSvg(encode(basic, 'basic'))).chars).toEqual(expected(basic, (s) => s.fg!));
  });

  it('keeps the final state of a line redrawn with a carriage return, and of lines redrawn by cursor-up', () => {
    const p = painter('truecolor');
    // a live view: two lines drawn, then the cursor goes up and both are redrawn
    const input = `${p('brand', '… plan')}  task-a\n${p('quiet', '· queued')} task-b\n\x1b[2A\r\x1b[2K${p('solved', '✓ solved')} task-a\n\x1b[2K${p('brand', '… implement')} task-b\n`;
    expect(screenText(input)).toEqual(['✓ solved task-a', '… implement task-b']);
    // without an erase, a shorter redraw leaves the tail, as a terminal shows it
    expect(screenText('downloading 10%\rdone')).toEqual(['doneloading 10%']);
    const back = readBack(ansiToSvg(input));
    expect(back.lines).toEqual(['✓ solved task-a', '… implement task-b']);
    expect(back.chars[0]!.slice(0, 7).every((c) => c.fg === '#5CB87A')).toBe(true);
  });

  it('puts the text after a wide character on the grid and keeps narrow signs narrow', () => {
    expect([...'✓✗…'].map((c) => cellWidth(c.codePointAt(0)!))).toEqual([1, 1, 1]);
    expect(cellWidth('漢'.codePointAt(0)!)).toBe(2);
    const svg = ansiToSvg('漢字 ok ✅ done');
    expect(readBack(svg).lines).toEqual(['漢字 ok ✅ done']);
    // "ok" sits after two wide characters and a space, "done" after ✅ and a space
    expect(svg).toMatch(/data-col="5"[^>]*>ok</);
    expect(svg).toMatch(/data-col="11"[^>]*>done</);
  });

  it('places every word on its column, so leading and repeated spaces survive any renderer', () => {
    const svg = ansiToSvg('  gates  a   b');
    expect(svg).not.toMatch(/<tspan[^>]*> /);
    expect(svg).toMatch(/data-col="2"[^>]*>gates</);
    expect(svg).toMatch(/data-col="13"[^>]*>b</);
    expect(readBack(svg).lines).toEqual(['  gates  a   b']);
  });

  it('escapes markup in the output, so a hostile line stays text (abuse case)', () => {
    const svg = ansiToSvg('<script>alert(1)</script> & "x"', { title: '<b>t</b>' });
    expect(svg).not.toContain('<script');
    expect(svg).not.toContain('<b>');
    expect(readBack(svg).lines).toEqual(['<script>alert(1)</script> & "x"']);
  });

  it('draws no control or escape character', () => {
    const svg = ansiToSvg('\x1b]0;window title\x07a\x1b[?25lb\x1b[?25h\x07c');
    expect(readBack(svg).lines).toEqual(['abc']);
    // eslint-disable-next-line no-control-regex
    expect(svg).not.toMatch(/[\x00-\x08\x0b-\x1f]/);
  });
});
