/** The Cuukit palette (docs/terminal.md). */
export const PALETTE = {
  brand: '#9D82FA',
  solved: '#5CB87A',
  failed: '#F87171',
  warning: '#E0A33C',
  quiet: '#8B9098',
} as const;
export type Role = keyof typeof PALETTE | 'text';

export type ColorLevel = 'truecolor' | '256' | 'none';

/**
 * Colour where the terminal has it: none when NO_COLOR is set, with
 * --no-color, or when the output is not a terminal.
 */
export function detectColor(opts: { noColorFlag?: boolean; isTTY?: boolean; env?: NodeJS.ProcessEnv } = {}): ColorLevel {
  const env = opts.env ?? process.env;
  if (opts.noColorFlag) return 'none';
  if (env.NO_COLOR !== undefined && env.NO_COLOR !== '') return 'none';
  if (!(opts.isTTY ?? process.stdout.isTTY)) return 'none';
  const ct = (env.COLORTERM ?? '').toLowerCase();
  if (ct === 'truecolor' || ct === '24bit') return 'truecolor';
  return '256';
}

function rgb(hex: string): [number, number, number] {
  const n = parseInt(hex.slice(1), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

/** The nearest xterm-256 colour: the 6×6×6 cube or the grey ramp, whichever is closer. */
export function nearest256(hex: string): number {
  const [r, g, b] = rgb(hex);
  const levels = [0, 95, 135, 175, 215, 255];
  const idx = (v: number) => {
    let best = 0;
    for (let i = 1; i < 6; i++) if (Math.abs(levels[i]! - v) < Math.abs(levels[best]! - v)) best = i;
    return best;
  };
  const [ri, gi, bi] = [idx(r), idx(g), idx(b)];
  const cube = 16 + 36 * ri + 6 * gi + bi;
  const cubeDist = (levels[ri]! - r) ** 2 + (levels[gi]! - g) ** 2 + (levels[bi]! - b) ** 2;
  const avg = (r + g + b) / 3;
  const gi2 = Math.max(0, Math.min(23, Math.round((avg - 8) / 10)));
  const grey = 8 + gi2 * 10;
  const greyDist = (grey - r) ** 2 + (grey - g) ** 2 + (grey - b) ** 2;
  return greyDist < cubeDist ? 232 + gi2 : cube;
}

export type Paint = {
  level: ColorLevel;
  (role: Role, text: string): string;
  bold(text: string): string;
};

export function painter(level: ColorLevel): Paint {
  const fn = ((role: Role, text: string) => {
    if (level === 'none' || role === 'text') return text;
    const hex = PALETTE[role];
    if (level === 'truecolor') {
      const [r, g, b] = rgb(hex);
      return `\x1b[38;2;${r};${g};${b}m${text}\x1b[39m`;
    }
    return `\x1b[38;5;${nearest256(hex)}m${text}\x1b[39m`;
  }) as Paint;
  fn.level = level;
  fn.bold = (text: string) => (level === 'none' ? text : `\x1b[1m${text}\x1b[22m`);
  return fn;
}

/** Every state has its own sign and word; colour never carries a meaning alone. */
export const STATES = {
  solved: { sign: '✓', word: 'solved', role: 'solved' },
  'false-done': { sign: '✗', word: 'false done', role: 'failed' },
  'broke-existing': { sign: '✗', word: 'broke existing', role: 'failed' },
  leak: { sign: '✗', word: 'leak', role: 'failed' },
  stuck: { sign: '!', word: 'stuck', role: 'warning' },
  asked: { sign: '?', word: 'asked', role: 'warning' },
  infra: { sign: '!', word: 'infra', role: 'warning' },
  // a merge batch's own outcomes (docs/merge-batch.md)
  unmerged: { sign: '!', word: 'unmerged', role: 'warning' },
  undelivered: { sign: '✗', word: 'undelivered', role: 'failed' },
  queued: { sign: '·', word: 'queued', role: 'quiet' },
  running: { sign: '…', word: 'running', role: 'brand' },
} as const satisfies Record<string, { sign: string; word: string; role: Role }>;
export type StateName = keyof typeof STATES;

export function stateLabel(p: Paint, s: StateName, word?: string): string {
  const st = STATES[s];
  return p(st.role, `${st.sign} ${word ?? st.word}`);
}

export function visibleLength(s: string): number {
  // eslint-disable-next-line no-control-regex
  return s.replace(/\x1b\[[0-9;]*m/g, '').length;
}
