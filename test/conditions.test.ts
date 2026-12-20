import { expect, it } from 'vitest';
import { runFigures } from '../src/figures/index.js';
import { renderRunHtml } from '../src/report/html/index.js';
import { renderRun } from '../src/report/terminal.js';
import { painter } from '../src/ui/ansi.js';
import { fakeMeta, fakeRecord } from './helpers/env.js';

function pair() {
  const arms = ['candidate','claude-code'];
  const meta = fakeMeta({ arms, plan: arms.map(arm => ({ arm, task: 'one', n: 1 })) });
  meta.options.sharedBudgetUsd = 1;
  meta.taskset.tasks.one = { hash: 'h', set: 'dev', fixture: 'f', expect: 'solved', budget: { minutes: 2 },
    tags: { complexity: 'low', area: 'backend', kind: 'feature' } };
  const records = meta.plan.map(p => fakeRecord({ ...p, outcome: 'solved', costUsd: 1, budgetUsd: 1,
    usage: [{model:'m',input:1,output:1,cacheRead:0,cacheCreate:0}], details: { conditions: { permissions: p.arm } } }));
  return { meta, records, report: () => runFigures(meta, records, {resamples: 50}) };
}
it('overruns block a shared-cap verdict without changing the raw score in either arm', () => {
  for (const side of [0,1]) {
    const {records,report} = pair();
    records[side]!.costUsd = 1.001;
    const fig = report();
    expect(fig.lift[0]!.paired.reasons.join()).toContain('exceeded the shared');
    expect(fig.lift[0]!.paired.difference).toBe(0);
    expect(fig.lift[0]!.tradeoffs?.withinBudget?.delta).toBe(side ? 100 : -100);
    for (const text of [renderRun(painter('none'), fig), renderRunHtml(fig)]) {
      expect(text).toContain('Solved within USD cap');
      expect(text).toContain('Permissions differ');
    }
  }
});
it('blocks mismatched model IDs, versions or unmeasured shared costs', () => {
  const {meta,records,report} = pair();
  expect(report().lift[0]!.conditions.blockers).toEqual([]);
  meta.versions.arms = {candidate:{claude:'1'},'claude-code':{claude:'2'}};
  records[0]!.usage[0]!.model = 'other';
  records[1]!.usage = [];
  expect(report().lift[0]!.conditions.blockers).toHaveLength(3);
});
