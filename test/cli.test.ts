import { describe, expect, it } from 'vitest';
import { main, parseConcurrency, parseMargin, parseRepeats, UsageError } from '../src/cli.js';

async function call(argv: string[]): Promise<{ code: number; out: string }> {
  let out = '';
  const code = await main(argv, (s) => (out += s));
  return { code, out };
}

describe('help and version (m11)', () => {
  it.each([['--help'], ['-h'], ['help'], ['run', '--help'], ['compare', '-h']])('mihenk %s prints the usage and exits 0', async (...argv) => {
    const r = await call(argv);
    expect(r.code).toBe(0);
    expect(r.out).toContain('mihenk: a benchmark for AI coding tools');
    expect(r.out).toContain('--retry-infra');
  });

  it('mihenk with no command prints the usage and exits 1', async () => {
    expect((await call([])).code).toBe(1);
  });

  it('mihenk --version prints the version', async () => {
    const r = await call(['--version']);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/^mihenk 0\.1\.0/);
  });
});

describe('argument validation (m5, abuse cases)', () => {
  it('accepts a margin above 0 and at most 50', () => {
    expect(parseMargin('10')).toBe(10);
    expect(parseMargin('2.5')).toBe(2.5);
    expect(parseMargin('50')).toBe(50);
  });

  it.each(['NaN', 'abc', '', '0', '-5', '50.1', 'Infinity', '1e9'])('refuses the margin "%s"', (v) => {
    expect(() => parseMargin(v)).toThrow(UsageError);
  });

  it('accepts repeats 1 to 20', () => {
    expect(parseRepeats('1')).toBe(1);
    expect(parseRepeats('20')).toBe(20);
  });

  it.each(['0', '21', '1.5', '-1', 'three', '', '1e1'])('refuses the repeats "%s"', (v) => {
    expect(() => parseRepeats(v)).toThrow(/integer from 1 to 20/);
  });

  it.each(['0', '-2', '1.5', 'x', ''])('refuses the concurrency "%s"', (v) => {
    expect(() => parseConcurrency(v)).toThrow(/integer of at least 1/);
  });

  it('refuses a bad number before doing any work', async () => {
    await expect(call(['run', '--tier', 'pilot', '--margin', 'NaN'])).rejects.toThrow(/--margin must be/);
    await expect(call(['run', '--repeats', '0'])).rejects.toThrow(/--repeats must be/);
    await expect(call(['run', '--concurrency', '0'])).rejects.toThrow(/--concurrency must be/);
  });

  it('refuses --retry-infra and --force-resume without --resume', async () => {
    await expect(call(['run', '--tier', 'pilot', '--retry-infra'])).rejects.toThrow(/go with --resume/);
    await expect(call(['run', '--tier', 'pilot', '--force-resume'])).rejects.toThrow(/go with --resume/);
  });
});
