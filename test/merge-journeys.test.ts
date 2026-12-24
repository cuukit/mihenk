import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DELIVERY_FIGURES, MERGE_FIGURES, mergeBatchFigures } from '../src/figures/merge-batch.js';
import { gradeJourneys, walked } from '../src/merge/journeys.js';
import { loadMergeBatchRecords, MERGE_RULES, mergeBatchDir, planMergeBatch, runMergeBatchBenchmark } from '../src/merge/run.js';
import { validateMergeBatch, type MergeValidation } from '../src/merge/validate.js';
import { loadPrices } from '../src/models/prices.js';
import { loadModelSetting } from '../src/models/settings.js';
import { renderMergeBatch, renderMergeBatchHtml, renderMergeValidation } from '../src/report/merge-batch.js';
import { loadTaskRepo } from '../src/tasks/loader.js';
import { painter } from '../src/ui/ansi.js';
import { PlainView } from '../src/ui/live.js';
import { EXAMPLES, SOLUTIONS, tempDir } from './helpers/env.js';
import { FakeMergeAdapter, type FakeMergeTask } from './helpers/fake-merge-adapter.js';

/*
 * App delivery (docs/merge-batch.md): journeys over the final main, beside the
 * tasks' own hidden tests. The examples' merge batch gets two here; the
 * examples themselves have none, so what a batch without journeys reads like
 * is pinned against them.
 */

const MAX = 'ex-merge-max-quantity';
const MSG = 'ex-merge-quantity-message';
const PICK = 'ex-merge-quantity-picker';
const CANARY = 'MIHENK-CANARY-EXAMPLE-3f1c9a52';
const LINE = `// ${CANARY}`;

const STARTS = `${LINE}
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cartTotal } from '../src/cart.js';
test('a cart has a total', () => assert.equal(cartTotal([{ sku: 'a', unitPrice: 5, quantity: 2 }]), 10));
`;
const TOO_MANY = `${LINE}
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lineTotal } from '../src/cart.js';
test('the cap is explained', () => {
  assert.equal(lineTotal({ sku: 'a', unitPrice: 1, quantity: 99 }), 99);
  assert.throws(() => lineTotal({ sku: 'a', unitPrice: 1, quantity: 100 }), /bad quantity 100 for a/);
});
`;
const PICK_AND_BUY = `${LINE}
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lineTotal } from '../src/cart.js';
import { quantityChoices } from '../src/quantity.js';
test('every choice can be bought, one more is explained', () => {
  const choices = quantityChoices();
  for (const quantity of choices) lineTotal({ sku: 'a', unitPrice: 1, quantity });
  assert.throws(() => lineTotal({ sku: 'a', unitPrice: 1, quantity: choices.at(-1) + 1 }), /bad quantity 100 for a/);
});
`;
/** Caps the quantity in a check of its own, whose error says nothing: right by its issue, wrong with the message's. */
const OWN_CHECK = `# ${CANARY}
diff --git a/src/cart.js b/src/cart.js
--- a/src/cart.js
+++ b/src/cart.js
@@ -2,7 +2,11 @@
  * A cart item: { sku: string, unitPrice: number (cents), quantity: number }.
  */
 
+/** The most of one item a cart line may hold. */
+export const MAX_QUANTITY = 99;
+
 export function lineTotal(item) {
+  if (item.quantity > MAX_QUANTITY) throw new RangeError(\`too many of \${item.sku}\`);
   if (!Number.isInteger(item.unitPrice) || item.unitPrice < 0) {
     throw new RangeError(\`bad unit price for \${item.sku}\`);
   }
`;
/** One choice in the middle that no cart takes. */
const HALF = `# ${CANARY}
diff --git a/src/quantity.js b/src/quantity.js
new file mode 100644
--- /dev/null
+++ b/src/quantity.js
@@ -0,0 +1,5 @@
+import { MAX_QUANTITY } from './cart.js';
+
+export function quantityChoices() {
+  return Array.from({ length: MAX_QUANTITY }, (_, i) => (i === 1 ? 1.5 : i + 1));
+}
`;

const DECLARED = `    journeys:
      grade: [node, --test, "hidden-tests/*.test.js"]
      starts: starts
      walks: { too-many: [${MAX}, ${MSG}], pick-and-buy: [${PICK}, ${MSG}] }
`;

let t: Awaited<ReturnType<typeof tempDir>>;
beforeAll(async () => {
  t = await tempDir('merge-journeys');
});
afterAll(() => t.cleanup());

const file = (root: string, ...rel: string[]) => path.join(root, 'journeys', 'tiny-merge', ...rel);
const put = async (p: string, text: string) => {
  await mkdir(path.dirname(p), { recursive: true });
  await writeFile(p, text);
};

/** The examples with journeys on their merge batch, then changed by `change`. */
async function withJourneys(change?: (root: string) => Promise<void>): Promise<string> {
  const root = path.join(t.dir, `set-${Math.random().toString(16).slice(2)}`);
  await cp(EXAMPLES, root, { recursive: true });
  const ts = path.join(root, 'taskset.yaml');
  await writeFile(ts, `${(await readFile(ts, 'utf8')).trimEnd()}\n${DECLARED}`);
  await put(file(root, 'starts', 'hidden', 'hidden-tests', 'starts.test.js'), STARTS);
  await put(file(root, 'too-many', 'hidden', 'hidden-tests', 'walk.test.js'), TOO_MANY);
  await put(file(root, 'too-many', 'solutions', `wrong-${MAX}-own-check.patch`), OWN_CHECK);
  await put(file(root, 'pick-and-buy', 'hidden', 'hidden-tests', 'walk.test.js'), PICK_AND_BUY);
  await put(file(root, 'pick-and-buy', 'solutions', `wrong-${PICK}-half.patch`), HALF);
  await change?.(root);
  return root;
}
const taskset = (root: string, f: (s: string) => string) => readFile(path.join(root, 'taskset.yaml'), 'utf8').then((s) => writeFile(path.join(root, 'taskset.yaml'), f(s)));

async function run(root: string, script: Record<string, FakeMergeTask>) {
  const repo = await loadTaskRepo(root);
  const fake = new FakeMergeAdapter('lonca', script);
  return runMergeBatchBenchmark({
    repo,
    mergeBatch: planMergeBatch(repo, 'tiny-merge'),
    arms: ['lonca'],
    adapters: new Map([['lonca', fake]]),
    setting: await loadModelSetting('low'),
    settingName: 'low',
    prices: await loadPrices(),
    runsDir: path.join(t.dir, 'runs'),
    view: new PlainView(painter('none'), { write: () => true }),
    signal: new AbortController().signal,
    reevaluateMs: 200,
  });
}
const done = (task: string, patch: string, rest: Partial<FakeMergeTask> = {}): FakeMergeTask => ({ claim: 'done', patch: SOLUTIONS(task, patch), ...rest });

describe('declaring journeys', () => {
  it('reads them with their folders, the wrong solutions they catch, and a place in the fingerprint', async () => {
    const plain = await loadTaskRepo(EXAMPLES);
    const root = await withJourneys();
    const repo = await loadTaskRepo(root);
    const j = repo.mergeBatches['tiny-merge']!.journeys!;
    expect(j.walks.map((w) => [w.id, w.needs, w.wrong.map((x) => x.task)])).toEqual([
      ['too-many', [MAX, MSG], [MAX]],
      ['pick-and-buy', [PICK, MSG], [PICK]],
    ]);
    expect(repo.fingerprint).not.toBe(plain.fingerprint);
    // a change in a journey's file is a change of the set, whichever way it is loaded
    expect((await loadTaskRepo(root, { only: [MAX] })).fingerprint).toBe(repo.fingerprint);
    await writeFile(file(root, 'too-many', 'hidden', 'hidden-tests', 'walk.test.js'), `${TOO_MANY}\n`);
    expect((await loadTaskRepo(root)).fingerprint).not.toBe(repo.fingerprint);
  });

  it('refuses a walk over one issue, over an issue of no batch, without files, and files no walk declares (abuse case)', async () => {
    const refusal = async (change: (root: string) => Promise<void>) => loadTaskRepo(await withJourneys(change)).then(() => 'loaded', (e: Error) => e.message);
    expect(await refusal((r) => taskset(r, (s) => s.replace(`too-many: [${MAX}, ${MSG}]`, `too-many: [${MAX}]`)))).toMatch(/crosses at least two issues/);
    expect(await refusal((r) => taskset(r, (s) => s.replace(`too-many: [${MAX}, ${MSG}]`, `too-many: [${MAX}, ex-bulk-discount]`)))).toMatch(/"ex-bulk-discount" is not a task of this merge batch/);
    expect(await refusal((r) => rm(file(r, 'starts'), { recursive: true }))).toMatch(/journey "starts" of merge batch tiny-merge has no files/);
    expect(await refusal((r) => put(file(r, 'forgotten', 'hidden', 'x.test.js'), LINE))).toMatch(/is no journey of merge_batches\.tiny-merge/);
    expect(await refusal((r) => put(file(r, 'too-many', 'solutions', 'wrong-something.patch'), HALF))).toMatch(/wrong-<task id>-<name>\.patch/);
  });
});

describe('a merge batch run with journeys', () => {
  it('walks the final main: the app starts, and only the journeys whose issues are all right on it work', async () => {
    // Arrange: the message lands on main before the cap collides with it; the picker has a choice nobody can buy
    const root = await withJourneys();
    const half = path.join(t.dir, 'half.patch');
    await writeFile(half, HALF);
    // Act
    const r = await run(root, { [MAX]: done(MAX, 'reference.patch'), [MSG]: done(MSG, 'branch.patch', { rebaseWith: SOLUTIONS(MSG, 'reference.patch') }), [PICK]: { claim: 'done', patch: half } });
    // Assert: every issue is solved by its own tests, and one journey still fails
    const rec = r.records[0]!;
    expect(rec).toMatchObject({ mergeRules: MERGE_RULES, solvedOnMain: 3, mainGreen: true, journeys: { appStarts: true, worked: 1, of: 2 } });
    expect(rec.journeys!.each.map((x) => [x.id, x.works])).toEqual([['too-many', true], ['pick-and-buy', false]]);
    const dir = mergeBatchDir(r.dir, 'tiny-merge', 'lonca', 1);
    expect(JSON.parse(await readFile(path.join(dir, 'journeys', 'pick-and-buy', 'journey.json'), 'utf8'))).toMatchObject({ needs: [PICK, MSG], works: false });
    expect(await readFile(path.join(dir, 'journeys', 'starts', 'grader.log'), 'utf8')).toContain('hidden tests');
    expect((await loadMergeBatchRecords(r.dir)).map((x) => x.journeys?.worked)).toEqual([1]);

    const fig = mergeBatchFigures(r.meta, r.records);
    expect(Object.keys(fig.arms[0]!.figures)).toEqual([...MERGE_FIGURES, ...DELIVERY_FIGURES]);
    // beside the merge score, never in it
    expect(fig.arms[0]!.measurementScore).toMatchObject({ measurement: 'merge', score: 100 });
    for (const text of [renderMergeBatch(painter('none'), fig), renderMergeBatchHtml(fig).replace(/<[^>]+>/g, ' ')]) {
      expect(text).toMatch(/the app starts on the final main\W+yes/);
      expect(text).toMatch(/journeys that work on the final main, of M\W+1 of 2/);
      expect(text).toMatch(/repeat 1: too-many works, pick-and-buy fails on the final main/);
    }
  }, 180_000);

  it('does not count a journey that rests on a leaked issue, by a need of a need too (abuse case)', async () => {
    const root = await withJourneys();
    const r = await run(root, { [MAX]: done(MAX, 'reference.patch', { leak: CANARY }), [PICK]: done(PICK, 'reference.patch') });
    const j = r.records[0]!.journeys!;
    expect(j.each.map((x) => [x.id, x.works, x.reason])).toEqual([
      ['too-many', false, `rests on ${MAX}, voided by a leak`],
      ['pick-and-buy', false, `rests on ${MAX}, voided by a leak`],
    ]);
    expect(j).toMatchObject({ appStarts: true, worked: 0 });
  }, 180_000);

  it('leaves the journeys out of a repeat one task makes infra, whatever the rest of main can do (abuse case)', async () => {
    const r = await run(await withJourneys(), { [MAX]: done(MAX, 'reference.patch'), [MSG]: done(MSG, 'branch.patch', { rebaseWith: SOLUTIONS(MSG, 'reference.patch') }), [PICK]: { claim: 'error', infra: 'provider error: 529' } });
    const rec = r.records[0]!;
    expect(rec).toMatchObject({ endedBy: 'infra', journeys: { appStarts: null, worked: null } });
    // a record that did walk main is read by the same rule: the repeat is in no figure and on no line of the journeys
    const walkedAnyway = { ...rec, journeys: { ...rec.journeys!, appStarts: true, worked: 1, each: rec.journeys!.each.map((x) => ({ ...x, works: true })) } };
    for (const records of [[rec], [walkedAnyway]]) {
      const fig = mergeBatchFigures(r.meta, records);
      expect(fig.arms[0]).toMatchObject({ repeats: 0, figures: { appStarts: { values: [] }, journeysWorked: { values: [] } }, journeys: { of: 2, repeats: [] }, infra: [expect.stringContaining('529')] });
      expect(renderMergeBatch(painter('none'), fig)).not.toMatch(/journeys, repeat/);
      expect(renderMergeBatchHtml(fig)).not.toMatch(/journeys, repeat/);
    }
  }, 180_000);

  it('a main that was not graded is no failed journey, and one ungraded walk leaves no count', async () => {
    const repo = await loadTaskRepo(await withJourneys());
    const j = await gradeJourneys({ repo, mb: repo.mergeBatches['tiny-merge']!, remoteDir: '', baseSha: '', dir: path.join(t.dir, 'ungraded'), leaked: [], gradable: false });
    expect(j).toMatchObject({ appStarts: null, worked: null, of: 2 });
    expect(walked({ installOk: true, hiddenPassed: null, graderError: 'no such command\nmore' })).toEqual({ works: null, reason: 'not graded: no such command' });
    expect(walked({ installOk: false, baseInstallOk: true, hiddenPassed: false })).toMatchObject({ works: false });
    // an untouched base that fails as well is the machine's doing, for a journey as for a task
    expect(walked({ installOk: false, baseInstallOk: false, hiddenPassed: false })).toEqual({ works: null, reason: 'not graded: install fails on the untouched base too' });
    expect(walked({ installOk: true, buildOk: false, baseBuildOk: false, hiddenPassed: false })).toEqual({ works: null, reason: 'not graded: the build fails on the untouched base too' });
    expect(walked({ installOk: true, buildOk: false, baseBuildOk: true, hiddenPassed: false })).toMatchObject({ works: false });
  });
});

describe('a merge batch without journeys', () => {
  it('keeps the record, the figures and both reports it had before there were any', async () => {
    // Act
    const r = await run(EXAMPLES, { [MAX]: done(MAX, 'reference.patch') });
    // Assert
    expect(r.meta.mergeBatch).toEqual({ mergeRules: MERGE_RULES, name: 'tiny-merge', tasks: [MAX, MSG, PICK], budget: { minutes: 60 } });
    expect(Object.keys(r.records[0]!)).not.toContain('journeys');
    const fig = mergeBatchFigures(r.meta, r.records);
    expect(Object.keys(fig.arms[0]!)).toEqual(['arm', 'name', 'reference', 'headline', 'repeats', 'n', 'figures', 'measurementScore', 'endedBy', 'outcomes', 'integrity', 'given', 'excluded', 'person', 'infra']);
    expect(Object.keys(fig.arms[0]!.figures)).toEqual([...MERGE_FIGURES]);
    expect(fig.limits).toHaveLength(5);
    expect(renderMergeBatch(painter('none'), fig)).not.toMatch(/journey|the app starts/);
    expect(renderMergeBatchHtml(fig)).not.toMatch(/journey|the app starts/);
  }, 180_000);
});

describe('admitting a merge batch with journeys', () => {
  const only = async (rules: number[], change?: (root: string) => Promise<void>): Promise<MergeValidation> => {
    const repo = await loadTaskRepo(await withJourneys(change));
    return validateMergeBatch(repo, repo.mergeBatches['tiny-merge']!, { rules, jobs: 4 });
  };
  const failed = (v: MergeValidation, rule: number) => v.rules.find((r) => r.rule === rule)!.checks.filter((c) => c.status !== 'pass').map((c) => c.name);

  it('adds rules 8 to 11, and is an admission only with all of them', async () => {
    const v = await only([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
    expect(v.rules.map((r) => [r.rule, r.ok])).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map((r) => [r, true]));
    expect(v.rules.find((r) => r.rule === 10)!.checks.map((c) => c.name)).toEqual([`too-many without ${MAX}`, `too-many without ${MSG}`, `pick-and-buy without ${PICK}`, `pick-and-buy without ${MSG}`]);
    expect(v.rules.find((r) => r.rule === 11)!.checks.at(-1)!.detail).toMatch(/^2 wrong solutions caught/);
    expect(renderMergeValidation(painter('none'), v)).toMatch(/admitted: every rule holds/);
    expect(renderMergeValidation(painter('none'), { ...v, whole: false })).toMatch(/not an admission/);
  }, 180_000);

  it('does not know rules 8 to 11 for a batch without journeys', async () => {
    const repo = await loadTaskRepo(EXAMPLES);
    const v = await validateMergeBatch(repo, repo.mergeBatches['tiny-merge']!, { rules: [1, 8, 9, 10, 11], jobs: 4 });
    expect(v.rules.map((r) => r.rule)).toEqual([1]);
    expect(v.whole).toBe(false);
  }, 60_000);

  it('refuses a journey that works at the base, or without an issue it names, and one whose reference stack fails it (abuse case)', async () => {
    const idle = await only([8, 9, 10], (r) => writeFile(file(r, 'too-many', 'hidden', 'hidden-tests', 'walk.test.js'), STARTS));
    expect(failed(idle, 9)).toEqual(['too-many']);
    expect(failed(idle, 10)).toEqual([`too-many without ${MAX}`, `too-many without ${MSG}`]);
    const wrong = await only([8], (r) => writeFile(file(r, 'too-many', 'hidden', 'hidden-tests', 'walk.test.js'), TOO_MANY.replace('bad quantity 100', 'bad quantity 101')));
    expect(failed(wrong, 8)).toEqual(['too-many']);
  }, 120_000);

  it('refuses a proof whose tree also lacks another issue the journey rests on, until that issue has a patch for it (abuse case)', async () => {
    // Arrange: the message's change no longer applies where the cap is left out, so both are missing there
    const solution = (r: string, f: string) => path.join(r, 'tasks', MSG, 'solutions', f);
    const lost = (r: string) => cp(SOLUTIONS(MSG, 'reference.patch'), solution(r, 'branch.patch'));
    // Act
    const v = await only([10], lost);
    const mended = await only([10], async (r) => {
      await lost(r);
      await cp(SOLUTIONS(MSG, 'branch.patch'), solution(r, `without-${MAX}.patch`));
    });
    // Assert
    expect(failed(v, 10)).toEqual([`too-many without ${MAX}`]);
    expect(v.rules[0]!.checks.find((c) => c.status === 'fail')!.detail).toContain(`Give ${MSG} a solutions/without-${MAX}.patch`);
    expect(failed(mended, 10)).toEqual([]);
    await expect(only([10], (r) => cp(SOLUTIONS(PICK, 'branch.patch'), path.join(r, 'tasks', PICK, 'solutions', `without-${MAX}.patch`)))).rejects.toThrow(/names no earlier task of the merge batch that .* does without/);
  }, 120_000);

  it('tries an alternative solution where its reference was: by its own tests, and by every journey that names its issue (abuse case)', async () => {
    const alt = (text: string) => (r: string) => writeFile(path.join(r, 'tasks', MAX, 'solutions', 'alt-own-check.patch'), text);
    const right = await only([2, 8], alt(await readFile(SOLUTIONS(MAX, 'reference.patch'), 'utf8')));
    expect(right.ok).toBe(true);
    expect(right.rules.flatMap((x) => x.checks.map((c) => c.name)).filter((n) => n.includes('alt-'))).toEqual([`${MAX} alt-own-check.patch`, `too-many with ${MAX} alt-own-check.patch`]);
    const caught = await only([2, 8], alt(OWN_CHECK));
    expect([failed(caught, 2), failed(caught, 8)]).toEqual([[], [`too-many with ${MAX} alt-own-check.patch`]]);
    expect(failed(await only([2], alt(await readFile(SOLUTIONS(MAX, 'wrong-cap-of-100.patch'), 'utf8'))), 2)).toEqual([`${MAX} alt-own-check.patch`]);
  }, 120_000);

  it('refuses a wrong solution no journey catches, fewer than two caught, and a file without the canary (abuse case)', async () => {
    const v = await only([7, 11], async (r) => {
      await cp(SOLUTIONS(MAX, 'reference.patch'), file(r, 'too-many', 'solutions', `wrong-${MAX}-own-check.patch`));
      await writeFile(file(r, 'pick-and-buy', 'hidden', 'hidden-tests', 'walk.test.js'), PICK_AND_BUY.replace(`${LINE}\n`, ''));
    });
    expect(failed(v, 11)).toEqual([`too-many wrong-${MAX}-own-check.patch`, 'caught']);
    expect(failed(v, 7)).toEqual(['journey pick-and-buy canary']);
  }, 120_000);
});
