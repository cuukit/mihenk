import { readFile } from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import type { ModelUsage, TokenCounts } from '../adapters/types.js';
import { packageDir } from './settings.js';

/** USD per million tokens. A missing field is an unknown price, never zero. */
export type Rates = { input?: number; output?: number; cacheWrite?: number; cacheWrite1h?: number; cacheRead?: number };
/** `long`: the rates for a request whose prompt passed LONG_CONTEXT_ABOVE tokens, where the model has a long-context tier. */
export type Price = Rates & { long?: Rates };
export type PriceTable = Record<string, Price>;

/**
 * Where a request's prompt (input, cache writes and cache reads together)
 * starts the long-context tier: Claude Haiku 5.5's 100K tokens, the only tier
 * models/prices.yaml lists. The counters split each request by it; a model
 * without `long` rates prices both parts alike.
 */
export const LONG_CONTEXT_ABOVE = 100_000;

export async function loadPrices(file = path.join(packageDir(), 'models', 'prices.yaml')): Promise<PriceTable> {
  const doc = YAML.parse(await readFile(file, 'utf8')) as { models?: Record<string, Record<string, unknown>> } | null;
  const out: PriceTable = {};
  for (const [model, p] of Object.entries(doc?.models ?? {})) {
    const rates = (o: Record<string, unknown>): Rates => {
      const num = (k: string) => (typeof o[k] === 'number' ? (o[k] as number) : undefined);
      return { input: num('input'), output: num('output'), cacheWrite: num('cache_write'), cacheWrite1h: num('cache_write_1h'), cacheRead: num('cache_read') };
    };
    const long = p.long && typeof p.long === 'object' ? rates(p.long as Record<string, unknown>) : undefined;
    out[model] = { ...rates(p), ...(long ? { long } : {}) };
  }
  return out;
}

/** Claude Code reports some models with a suffix such as `[1m]`; price the base id. */
function lookup(table: PriceTable, model: string): Price | undefined {
  return table[model] ?? table[model.replace(/\[.*\]$/, '')];
}

/**
 * Cache writes with a one-hour lifetime, per model, as older attempts
 * recorded them in `details.cacheCreate1h`. New attempts carry it typed, in
 * `ModelUsage.cacheCreate1h`, which wins; adapters still write the details
 * key for one release, for readers that have not moved.
 */
export type OneHourWrites = Record<string, number>;

export function oneHourWrites(details: Record<string, unknown> | undefined): OneHourWrites {
  const v = details?.cacheCreate1h;
  if (!v || typeof v !== 'object') return {};
  return Object.fromEntries(Object.entries(v as Record<string, unknown>).filter(([, n]) => typeof n === 'number')) as OneHourWrites;
}

/**
 * Cost from token counts at list price. `null` when any token kind that was
 * used has no known price: an unknown cost is shown as unknown, not guessed.
 */
export function costOf(usage: ModelUsage[], table: PriceTable, oneHour: OneHourWrites = {}): number | null {
  let usd = 0;
  const priced = (c: TokenCounts, oneHourWrites: number, r: Rates | undefined): number | null => {
    const hour = Math.min(c.cacheCreate, oneHourWrites);
    const parts: [number, number | undefined][] = [
      [c.input, r?.input],
      [c.output, r?.output],
      [c.cacheCreate - hour, r?.cacheWrite],
      [hour, r?.cacheWrite1h],
      [c.cacheRead, r?.cacheRead],
    ];
    let sum = 0;
    for (const [tokens, price] of parts) {
      if (!tokens) continue;
      if (price === undefined) return null;
      sum += (tokens * price) / 1_000_000;
    }
    return sum;
  };
  for (const u of usage) {
    const p = lookup(table, u.model);
    const hour = u.cacheCreate1h ?? oneHour[u.model] ?? 0;
    const l = u.long;
    const longHour = l ? Math.min(l.cacheCreate1h ?? 0, hour) : 0;
    const base: TokenCounts = l
      ? { input: u.input - l.input, output: u.output - l.output, cacheCreate: u.cacheCreate - l.cacheCreate, cacheRead: u.cacheRead - l.cacheRead }
      : u;
    const a = priced(base, hour - longHour, p);
    const b = l ? priced(l, longHour, p?.long ?? p) : 0;
    if (a === null || b === null) return null;
    usd += a + b;
  }
  return usd;
}

const addCounts = (a: TokenCounts | undefined, b: TokenCounts): TokenCounts => {
  const out: TokenCounts = { input: (a?.input ?? 0) + b.input, output: (a?.output ?? 0) + b.output, cacheCreate: (a?.cacheCreate ?? 0) + b.cacheCreate, cacheRead: (a?.cacheRead ?? 0) + b.cacheRead };
  const hour = (a?.cacheCreate1h ?? 0) + (b.cacheCreate1h ?? 0);
  return hour ? { ...out, cacheCreate1h: hour } : out;
};

export function addUsage(into: ModelUsage[], more: ModelUsage[]): ModelUsage[] {
  const by = new Map(into.map((u) => [u.model, { ...u }]));
  for (const u of more) {
    const cur: ModelUsage = by.get(u.model) ?? { model: u.model, input: 0, output: 0, cacheCreate: 0, cacheRead: 0 };
    cur.input += u.input;
    cur.output += u.output;
    cur.cacheCreate += u.cacheCreate;
    cur.cacheRead += u.cacheRead;
    if (u.cacheCreate1h !== undefined) cur.cacheCreate1h = (cur.cacheCreate1h ?? 0) + u.cacheCreate1h;
    if (u.long) cur.long = addCounts(cur.long, u.long);
    by.set(u.model, cur);
  }
  return [...by.values()];
}

/** Per model, the one-hour cache writes of a usage list (the typed field), for the `details.cacheCreate1h` compatibility key. */
export function oneHourOf(usage: ModelUsage[]): OneHourWrites {
  return Object.fromEntries(usage.filter((u) => u.cacheCreate1h).map((u) => [u.model, u.cacheCreate1h!]));
}
