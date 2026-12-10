import { describe, expect, it } from 'vitest';
import { painter } from '../src/ui/ansi.js';
import { hangOf, parseWidth, stripAnsi, terminalWidth, truncate, width, wrapLine } from '../src/ui/wrap.js';

const p = painter('truecolor');

describe('wrapping a report row', () => {
  it('hangs the continuation under the value column and breaks at a ` · ` near the end', () => {
    // Arrange
    const row = `  cost  ${p('quiet', 'scoring: $0.1700 per attempt · $0.8480 per solved task · $3.39 in 18 attempts · with an unknown price')}`;
    // Act
    const lines = wrapLine(row, 60);
    // Assert
    expect(lines.map(stripAnsi)).toEqual(['  cost  scoring: $0.1700 per attempt ·', '        $0.8480 per solved task · $3.39 in 18 attempts ·', '        with an unknown price']);
    for (const l of lines) expect(width(l)).toBeLessThanOrEqual(60);
  });

  it('keeps a number with its unit and an interval whole (abuse case)', () => {
    const lines = [38, 40, 42, 44, 46].flatMap((w) => wrapLine(`  time  ${'word '.repeat(6)}· 10.7 minutes [61.1, 100.0] x`, w).map(stripAnsi));
    for (const l of lines) {
      expect(l).not.toMatch(/\d$/);
      expect(l).not.toMatch(/\[[^\]]*$/);
    }
    expect(lines.join(' ').replace(/\s+/g, ' ')).toContain('10.7 minutes [61.1, 100.0]');
  });

  it('closes a colour at a break and opens it again on the next line (abuse case)', () => {
    const lines = wrapLine(`  gates  ${p('failed', 'one two three four five six seven eight nine ten')}`, 30);
    expect(lines.length).toBeGreaterThan(1);
    for (const l of lines) {
      expect(l.endsWith('\x1b[39m')).toBe(true);
      expect(l).toMatch(/\x1b\[38;2;248;113;113m/);
    }
  });

  it('cuts a word longer than a line without cutting an escape sequence', () => {
    const word = p('brand', 'x'.repeat(70));
    const lines = wrapLine(`  id  ${word}`, 40);
    for (const l of lines) expect(width(l)).toBeLessThanOrEqual(40);
    expect(lines.map(stripAnsi).join('').replace(/\s+/g, '')).toBe(`id${'x'.repeat(70)}`);
    expect(lines.join('\n')).not.toMatch(/\x1b(?!\[[0-9;]*m)/);
  });

  it('finds the value column of a labelled row, and two in from a row without one', () => {
    expect(hangOf('  scoring  ✓ solved 4  ✗ false done 0', 100)).toBe(11);
    expect(hangOf('! Not a public figure because: a; b', 100)).toBe(2);
    expect(hangOf('  Mihenk score 22.2 [0.0, 50.0] and a very long sentence  95% interval', 100)).toBe(4);
  });
});

describe('a live view line', () => {
  it('is cut with … at the width, never inside an escape sequence', () => {
    const line = `${p('brand', '… implement round 2')}  fe-real-01  lonca  #1  ${p('quiet', '3m12s  a long note from the tool '.repeat(5))}`;
    for (const w of [20, 39, 40, 41, 80]) {
      const cut = truncate(line, w);
      expect(width(cut)).toBeLessThanOrEqual(w);
      expect(stripAnsi(cut).endsWith('…')).toBe(true);
      expect(cut).not.toMatch(/\x1b(?!\[[0-9;]*m)/);
    }
    expect(truncate('short', 80)).toBe('short');
  });
});

describe('the width to wrap to', () => {
  it('is --width, else COLUMNS, else the terminal, else 100', () => {
    expect(terminalWidth({ flag: '120', env: { COLUMNS: '90' }, stdout: { isTTY: true, columns: 200 } })).toBe(120);
    expect(terminalWidth({ env: { COLUMNS: '90' }, stdout: { isTTY: true, columns: 200 } })).toBe(90);
    expect(terminalWidth({ env: {}, stdout: { isTTY: true, columns: 200 } })).toBe(200);
    expect(terminalWidth({ env: {}, stdout: { isTTY: false } })).toBe(100);
    expect(terminalWidth({ env: { COLUMNS: 'wide' }, stdout: { isTTY: false } })).toBe(100);
  });

  it('refuses a width that is not a whole number of at least 40 columns (abuse case)', () => {
    for (const bad of ['0', '-5', '39', '1e3', '80.5', 'wide', '']) expect(() => parseWidth(bad), bad).toThrow(/--width/);
  });
});
