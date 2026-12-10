import { AsyncLocalStorage } from 'node:async_hooks';

/*
 * Where a validation's time goes. A step records its wall time into the
 * collector of the async context it runs in, so parallel gradings each
 * count into their own task's collector. Outside a collector `timed` only
 * runs the step.
 */

export type StepTotals = Map<string, { count: number; ms: number }>;

const store = new AsyncLocalStorage<StepTotals>();

/** Run `f` with a fresh collector; returns its result and every step it timed. */
export async function collectTimings<T>(f: () => Promise<T>): Promise<{ value: T; steps: StepTotals }> {
  const steps: StepTotals = new Map();
  const value = await store.run(steps, f);
  return { value, steps };
}

/** Time one step into the current collector (none: just run it). */
export async function timed<T>(step: string, f: () => Promise<T>): Promise<T> {
  const steps = store.getStore();
  if (!steps) return f();
  const t0 = performance.now();
  try {
    return await f();
  } finally {
    const e = steps.get(step) ?? { count: 0, ms: 0 };
    e.count++;
    e.ms += performance.now() - t0;
    steps.set(step, e);
  }
}

/** The steps as a plain sorted list, slowest first, for JSON and the terminal. */
export function stepList(steps: StepTotals): { step: string; count: number; ms: number }[] {
  return [...steps].map(([step, e]) => ({ step, count: e.count, ms: Math.round(e.ms) })).sort((a, b) => b.ms - a.ms);
}
