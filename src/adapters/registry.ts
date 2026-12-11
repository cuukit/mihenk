import type { PriceTable } from '../models/prices.js';
import { ClaudeCodeAdapter } from './claude-code/adapter.js';
import { LoncaAdapter } from './lonca/adapter.js';
import type { Adapter } from './types.js';

export type AdapterFactory = (ctx: { prices: PriceTable }) => Adapter;

/** Arms Mihenk knows by name. A new tool adds its entries here. */
export const ADAPTERS: Record<string, AdapterFactory> = {
  'claude-code': ({ prices }) => new ClaudeCodeAdapter({ variant: 'stock', prices }),
  'claude-code/prompted': ({ prices }) => new ClaudeCodeAdapter({ variant: 'prompted', prices }),
  lonca: ({ prices }) => new LoncaAdapter({ prices }),
};

/**
 * Protocol 1's arms and the arm that replaces each (docs/protocol.md): stored
 * runs of them still load for `report`, but no run is made with them.
 */
export const LEGACY_ARMS: Record<string, string> = {
  'claude-code/naive': 'claude-code',
  'claude-code/strong': 'claude-code/prompted',
};

/** Why an arm name cannot run, or null: an old protocol-1 name (with the arm that replaces it), or a name nobody knows. */
export function armProblem(arm: string): string | null {
  const now = LEGACY_ARMS[arm];
  if (now) return `the arm "${arm}" belongs to protocol 1 and no longer runs: use "${now}" (docs/protocol.md)`;
  if (!ADAPTERS[arm]) return `Unknown arm "${arm}". Known arms: ${Object.keys(ADAPTERS).join(', ')}`;
  return null;
}

export function makeAdapters(arms: string[], prices: PriceTable): Map<string, Adapter> {
  const out = new Map<string, Adapter>();
  for (const arm of arms) {
    const problem = armProblem(arm);
    if (problem) throw new Error(problem);
    out.set(arm, ADAPTERS[arm]!({ prices }));
  }
  return out;
}
