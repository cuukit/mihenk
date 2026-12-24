import type { PriceTable } from '../models/prices.js';
import { ClaudeCodeAdapter } from './claude-code/adapter.js';
import { ClaudeCodeBatchAdapter, mergeBatchPrompt, readMergeBatchTemplate } from './claude-code/batch.js';
import { FanoutBatchAdapter } from './fanout.js';
import { LoncaAdapter } from './lonca/adapter.js';
import { LoncaBatchAdapter } from './lonca/batch.js';
import type { Adapter, BatchAdapter } from './types.js';

export type AdapterFactory = (ctx: { prices: PriceTable }) => Adapter;

/** Arms Mihenk knows by name. A new tool adds its entries here. */
export const ADAPTERS: Record<string, AdapterFactory> = {
  'claude-code': ({ prices }) => new ClaudeCodeAdapter({ variant: 'stock', prices }),
  'claude-code/vibe': ({ prices }) => new ClaudeCodeAdapter({ variant: 'vibe', prices }),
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

/**
 * The arms of a merge batch (docs/merge-batch.md): Lonca on one app instance,
 * vibe coding in one session (the headline baseline where a run holds it),
 * stock Claude Code in one session, handed everything at once, and the
 * fanout reference, N per-task stock sessions Mihenk starts at once.
 */
export const BATCH_ADAPTERS: Record<string, (ctx: { prices: PriceTable }) => BatchAdapter> = {
  lonca: ({ prices }) => new LoncaBatchAdapter({ prices }),
  'claude-code': ({ prices }) => new ClaudeCodeBatchAdapter({ prices }),
  'claude-code/vibe': ({ prices }) => new ClaudeCodeBatchAdapter({ prices, vibe: true }),
  'claude-code/fanout': ({ prices }) =>
    new FanoutBatchAdapter(new ClaudeCodeAdapter({ variant: 'stock', prices }), async (t, branch) =>
      mergeBatchPrompt(await readMergeBatchTemplate(), [{ branch, title: t.issue.title, markdown: t.issue.markdown }]),
    ),
};

export function batchArmProblem(arm: string): string | null {
  if (!BATCH_ADAPTERS[arm]) return `"${arm}" does not run a merge batch. Merge batch arms: ${Object.keys(BATCH_ADAPTERS).join(', ')}`;
  return null;
}

export function makeBatchAdapters(arms: string[], prices: PriceTable): Map<string, BatchAdapter> {
  const out = new Map<string, BatchAdapter>();
  for (const arm of arms) {
    const problem = batchArmProblem(arm);
    if (problem) throw new Error(problem);
    out.set(arm, BATCH_ADAPTERS[arm]!({ prices }));
  }
  return out;
}
