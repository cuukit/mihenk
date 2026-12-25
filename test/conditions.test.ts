import { expect, it } from 'vitest';
import { runFigures } from '../src/figures/index.js';
import { renderRunHtml } from '../src/report/html/index.js';
import { renderRun } from '../src/report/terminal.js';
import { painter } from '../src/ui/ansi.js';
import { fakeMeta, fakeRecord } from './helpers/env.js';
import { loadPrices } from '../src/models/prices.js';
import { MODEL_ORDER, ROLES, loadModelSetting, rolesAboveCeiling, type ModelChoice, type RoleChoices } from '../src/models/settings.js';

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

it('lets a role run on less than the default, says so, and blocks one that runs on more', () => {
  const { meta, records, report } = pair();
  const sonnet = { model: 'claude-sonnet-5-5', effort: 'high' as const };
  const roles = Object.fromEntries(ROLES.map(r => [r, sonnet])) as RoleChoices;
  const set = (final_check: ModelChoice) => {
    meta.models.setting = { id: 's', description: 'd', default: sonnet, roles: { ...roles, final_check } };
    for (const r of records) r.usage[0]!.model = 'claude-sonnet-5-5';
    return report().lift[0]!.conditions;
  };
  expect(set(sonnet)).toMatchObject({ blockers: [] });
  const less = set({ model: 'claude-haiku-5-5', effort: 'medium' });
  expect(less.blockers).toEqual([]);
  expect(less.warnings.join()).toContain('smaller model');
  // abuse cases: a stronger model, a higher effort on a smaller one, a model nobody placed
  for (const more of [{ model: 'claude-opus-5-5', effort: 'low' }, { model: 'claude-haiku-5-5', effort: 'max' }, { model: 'claude-new-9', effort: 'low' }] as ModelChoice[]) {
    expect(set(more).blockers.join()).toContain('stronger model or a higher effort than the default: final_check');
  }
});
it('orders the models as their list prices do', async () => {
  const prices = await loadPrices();
  const input = MODEL_ORDER.map(m => prices[m]!.input!);
  expect(input).toEqual([...input].sort((a, b) => a - b));
  expect(Object.keys(prices).sort()).toEqual([...MODEL_ORDER].sort());
});
it('mixed-no-trial is mixed without its trial role, and differs in nothing else that runs', async () => {
  const strip = ({ id: _id, description: _d, ...rest }: Awaited<ReturnType<typeof loadModelSetting>>) => rest;
  const mixed = strip(await loadModelSetting('mixed'));
  const { trial, ...others } = mixed.roles!;
  expect(trial).toBeTruthy();
  expect(strip(await loadModelSetting('mixed-no-trial'))).toEqual({ ...mixed, roles: others });
});
it('even runs every role at its ceiling, the trial included', async () => {
  const { default: ceiling, roles } = await loadModelSetting('even');
  expect(roles!.trial).toBeTruthy();
  for (const [role, choice] of Object.entries(roles!)) expect(choice, role).toEqual(ceiling);
});
it('ships no setting with a role above its ceiling', async () => {
  for (const name of ['low', 'mid', 'high', 'mixed', 'mixed-no-trial', 'small', 'even']) expect(rolesAboveCeiling(await loadModelSetting(name)), name).toEqual([]);
});

it('says it with the pair where a played person answered only one side, and only there (abuse case)', () => {
  const cards = { at: 'cards' as const, rules: 1, hash: 'h', model: 'm', effort: 'medium', limit: 5, messages: 1, looks: 0, usage: [], ms: 1, log: [], ends: [], sandbox: { kind: 'none' as const, reason: 'x' }, costUsd: 0.01 };
  const said = (c: { warnings: string[] }) => c.warnings.filter((w) => /played person/.test(w));
  const alone = pair();
  Object.assign(alone.records[0]!, { person: cards });
  const fig = alone.report();
  expect(said(fig.lift[0]!.conditions)).toEqual([expect.stringMatching(/^Only B had its questions answered by a played person/)]);
  expect(renderRunHtml(fig)).toMatch(/fixed standing reply to its questions, where .* had them answered by a played person/);
  expect(renderRunHtml(fig)).not.toContain('could not be played twice');
  // where the other side had a person in the session, theirs is the line about looking
  const both = pair();
  Object.assign(both.records[0]!, { person: cards });
  Object.assign(both.records[1]!, { person: { ...cards, at: undefined, looks: 2 } });
  expect(said(both.report().lift[0]!.conditions)).toEqual([]);
  expect(said(pair().report().lift[0]!.conditions)).toEqual([]);
  expect(renderRunHtml(pair().report())).toContain('the fixed standing reply to its questions as every arm');
});
