import { expect, it } from 'vitest';
import { main, UsageError } from '../src/cli.js';
import { loadPrices } from '../src/models/prices.js';
import { loadModelSetting } from '../src/models/settings.js';
import { budgetFor, runBenchmark, type RunOptions } from '../src/runner/run.js';
import { loadTaskRepo } from '../src/tasks/loader.js';
import { painter } from '../src/ui/ansi.js';
import { PlainView } from '../src/ui/live.js';
import { EXAMPLES, tempDir } from './helpers/env.js';
import { FakeAdapter } from './helpers/fake-adapter.js';

it.each(['0', '-1', 'NaN', 'Infinity', '0x10', '1e400', ''])('refuses invalid USD amount "%s"', async (v) => {
  await expect(main(['run', '--shared-budget-usd=' + v])).rejects.toThrow(UsageError);
});

it.each([
  ['run', '--match-budget', 'previous'],
  ['run', '--resume', 'previous'],
  ['batch'],
  ['merge-batch'],
  ['validate'],
])('rejects incompatible options %s %s', async (...args) => {
  await expect(main([...args, '--shared-budget-usd', '1'])).rejects.toThrow(/shared-budget-usd/);
});

it('never increases a lower task limit and preserves time limits', async () => {
  const task = (await loadTaskRepo(EXAMPLES)).tasks.get('ex-bulk-discount')!;
  task.spec.budget = { minutes: 7, usd: 1 };
  expect(budgetFor({ sharedBudgetUsd: 2 }, 'x', task)).toEqual({ minutes: 7, usd: 1 });
  expect(budgetFor({ sharedBudgetUsd: 0.25 }, 'y', task)).toEqual({ minutes: 7, usd: 0.25 });
  expect(budgetFor({}, 'y', task)).toEqual({ minutes: 7, usd: 1 });
});

it('freezes the common budget before any work and supplies it to both adapters on resume', async () => {
  const t = await tempDir('shared-budget');
  try {
    const arms = ['a', 'b'];
    const adapters = new Map(arms.map((arm) => [arm, new FakeAdapter(arm, () => ({ claim: 'gave-up' }))]));
    adapters.get('a')!.budgetMatching = { unmatched: 'fixture' };
    const opts: RunOptions = {
      repo: await loadTaskRepo(EXAMPLES), tier: 'pilot', arms, adapters, repeats: 1, taskIds: ['ex-bulk-discount'],
      setting: await loadModelSetting('low'), settingName: 'low', prices: await loadPrices(), runsDir: t.dir,
      view: new PlainView(painter('none'), { write: () => true }), signal: new AbortController().signal,
    };
    const { dir, meta } = await runBenchmark({ ...opts, signal: AbortSignal.abort(), sharedBudgetUsd: 1.25 });
    expect(meta.options.sharedBudgetUsd).toBe(1.25);
    expect(meta.status).toBe('interrupted');
    await expect(runBenchmark({ ...opts, resumeDir: dir, forceResume: true, sharedBudgetUsd: 3 })).rejects.toThrow(/shared-budget-usd/);
    const resumed = await runBenchmark({ ...opts, resumeDir: dir });
    expect(resumed.records.every(r => (r.toolMs ?? 0) > 0)).toBe(true);
    expect(resumed.records.map((r) => r.budgetUsd)).toEqual([1.25, 1.25]);
    for (const adapter of adapters.values()) expect(adapter.calls.map((input) => input.budget.usd)).toEqual([1.25]);
  } finally {
    await t.cleanup();
  }
});
