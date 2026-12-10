import { readFile } from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import type { ModelUsage } from '../adapters/types.js';
import { packageDir } from './settings.js';

/** USD per million tokens. A missing field is an unknown price, never zero. */
export type Price = { input?: number; output?: number; cacheWrite?: number; cacheWrite1h?: number; cacheRead?: number };
export type PriceTable = Record<string, Price>;

export async function loadPrices(file = path.join(packageDir(), 'models', 'prices.yaml')): Promise<PriceTable> {
  const doc = YAML.parse(await readFile(file, 'utf8')) as { models?: Record<string, Record<string, unknown>> } | null;
  const out: PriceTable = {};
  for (const [model, p] of Object.entries(doc?.models ?? {})) {
    const num = (k: string) => (typeof p[k] === 'number' ? (p[k] as number) : undefined);
    out[model] = { input: num('input'), output: num('output'), cacheWrite: num('cache_write'), cacheWrite1h: num('cache_write_1h'), cacheRead: num('cache_read') };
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
  for (const u of usage) {
    const p = lookup(table, u.model);
    const long = Math.min(u.cacheCreate, u.cacheCreate1h ?? oneHour[u.model] ?? 0);
    const parts: [number, number | undefined][] = [
      [u.input, p?.input],
      [u.output, p?.output],
      [u.cacheCreate - long, p?.cacheWrite],
      [long, p?.cacheWrite1h],
      [u.cacheRead, p?.cacheRead],
    ];
    for (const [tokens, price] of parts) {
      if (!tokens) continue;
      if (price === undefined) return null;
      usd += (tokens * price) / 1_000_000;
    }
  }
  return usd;
}

export function addUsage(into: ModelUsage[], more: ModelUsage[]): ModelUsage[] {
  const by = new Map(into.map((u) => [u.model, { ...u }]));
  for (const u of more) {
    const cur: ModelUsage = by.get(u.model) ?? { model: u.model, input: 0, output: 0, cacheCreate: 0, cacheRead: 0 };
    cur.input += u.input;
    cur.output += u.output;
    cur.cacheCreate += u.cacheCreate;
    cur.cacheRead += u.cacheRead;
    if (u.cacheCreate1h !== undefined) cur.cacheCreate1h = (cur.cacheCreate1h ?? 0) + u.cacheCreate1h;
    by.set(u.model, cur);
  }
  return [...by.values()];
}

/** Per model, the one-hour cache writes of a usage list (the typed field), for the `details.cacheCreate1h` compatibility key. */
export function oneHourOf(usage: ModelUsage[]): OneHourWrites {
  return Object.fromEntries(usage.filter((u) => u.cacheCreate1h).map((u) => [u.model, u.cacheCreate1h!]));
}
