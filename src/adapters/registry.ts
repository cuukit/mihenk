import type { PriceTable } from '../models/prices.js';
import { ClaudeCodeAdapter } from './claude-code/adapter.js';
import { LoncaAdapter } from './lonca/adapter.js';
import type { Adapter } from './types.js';

export type AdapterFactory = (ctx: { prices: PriceTable }) => Adapter;

/** Arms Mihenk knows by name. A new tool adds its entries here. */
export const ADAPTERS: Record<string, AdapterFactory> = {
  'claude-code/naive': ({ prices }) => new ClaudeCodeAdapter({ variant: 'naive', prices }),
  'claude-code/strong': ({ prices }) => new ClaudeCodeAdapter({ variant: 'strong', prices }),
  lonca: ({ prices }) => new LoncaAdapter({ prices }),
};

export function makeAdapters(arms: string[], prices: PriceTable): Map<string, Adapter> {
  const out = new Map<string, Adapter>();
  for (const arm of arms) {
    const f = ADAPTERS[arm];
    if (!f) throw new Error(`Unknown arm "${arm}". Known arms: ${Object.keys(ADAPTERS).join(', ')}`);
    out.set(arm, f({ prices }));
  }
  return out;
}
