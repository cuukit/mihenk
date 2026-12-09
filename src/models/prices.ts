import { readFile } from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import type { ModelUsage } from '../adapters/types.js';
import { packageDir } from './settings.js';

/** USD per million tokens. A missing field is an unknown price, never zero. */
export type Price = { input?: number; output?: number; cacheWrite?: number; cacheRead?: number };
export type PriceTable = Record<string, Price>;

export async function loadPrices(file = path.join(packageDir(), 'models', 'prices.yaml')): Promise<PriceTable> {
  const doc = YAML.parse(await readFile(file, 'utf8')) as { models?: Record<string, Record<string, unknown>> } | null;
  const out: PriceTable = {};
  for (const [model, p] of Object.entries(doc?.models ?? {})) {
    const num = (k: string) => (typeof p[k] === 'number' ? (p[k] as number) : undefined);
    out[model] = { input: num('input'), output: num('output'), cacheWrite: num('cache_write'), cacheRead: num('cache_read') };
  }
  return out;
}

/** Claude Code reports some models with a suffix such as `[1m]`; price the base id. */
function lookup(table: PriceTable, model: string): Price | undefined {
  return table[model] ?? table[model.replace(/\[.*\]$/, '')];
}

/**
 * Cost from token counts at list price. `null` when any token kind that was
 * used has no known price: an unknown cost is shown as unknown, not guessed.
 */
export function costOf(usage: ModelUsage[], table: PriceTable): number | null {
  let usd = 0;
  for (const u of usage) {
    const p = lookup(table, u.model);
    const parts: [number, number | undefined][] = [
      [u.input, p?.input],
      [u.output, p?.output],
      [u.cacheCreate, p?.cacheWrite],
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
    const cur = by.get(u.model) ?? { model: u.model, input: 0, output: 0, cacheCreate: 0, cacheRead: 0 };
    cur.input += u.input;
    cur.output += u.output;
    cur.cacheCreate += u.cacheCreate;
    cur.cacheRead += u.cacheRead;
    by.set(u.model, cur);
  }
  return [...by.values()];
}
