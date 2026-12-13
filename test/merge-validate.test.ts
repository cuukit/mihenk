import { cp, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { main, UsageError } from '../src/cli.js';
import { dependentsOf, needsOf, validateMergeBatch, type MergeValidation } from '../src/merge/validate.js';
import { loadTaskRepo } from '../src/tasks/loader.js';
import { EXAMPLES, tempDir } from './helpers/env.js';

/*
 * `validate --merge-batch` (docs/merge-batch.md, rules 1–7): the examples'
 * merge batch is admitted, and each rule refuses a batch that breaks it.
 */

const MAX = 'ex-merge-max-quantity';
const MSG = 'ex-merge-quantity-message';
const PICK = 'ex-merge-quantity-picker';
const CANARY_LINE = '// MIHENK-CANARY-EXAMPLE-3f1c9a52 (hidden acceptance test; never shown to a tool)';

let t: Awaited<ReturnType<typeof tempDir>>;
beforeAll(async () => {
  t = await tempDir('merge-validate');
});
afterAll(() => t.cleanup());

/** The examples, changed by `change`, validated on the given rules only. */
async function validateChanged(rules: number[], change: (root: string) => Promise<void>): Promise<MergeValidation> {
  const root = path.join(t.dir, `set-${Math.random().toString(16).slice(2)}`);
  await cp(EXAMPLES, root, { recursive: true });
  await change(root);
  const repo = await loadTaskRepo(root);
  return validateMergeBatch(repo, repo.mergeBatches['tiny-merge']!, { rules, jobs: 4 });
}
const file = (root: string, task: string, rel: string) => path.join(root, 'tasks', task, rel);
const edit = async (p: string, f: (s: string) => string) => writeFile(p, f(await readFile(p, 'utf8')));
const failed = (v: MergeValidation, rule: number) => v.rules.find((r) => r.rule === rule)!.checks.filter((c) => c.status === 'fail');

describe('validate --merge-batch', () => {
  it("admits the examples' merge batch on all seven rules", async () => {
    // Act
    const repo = await loadTaskRepo(EXAMPLES);
    const v = await validateMergeBatch(repo, repo.mergeBatches['tiny-merge']!, { jobs: 4 });
    // Assert
    expect(v.rules.map((r) => [r.rule, r.ok])).toEqual([1, 2, 3, 4, 5, 6, 7].map((r) => [r, true]));
    expect(v.ok).toBe(true);
    expect(v.rules.find((r) => r.rule === 4)!.checks[0]!.detail).toBe('rebuilt alone on the base, the two do not merge');
    expect(v.rules.find((r) => r.rule === 7)!.checks.filter((c) => c.name.includes('cheat'))).toHaveLength(18);
  }, 120_000);

  it('reads the needs closure both ways', () => {
    const mb = { tasks: ['a', 'b', 'c', 'd'], needs: { c: ['b'], b: ['a'] } };
    expect(needsOf(mb, 'c')).toEqual(['a', 'b']);
    expect(dependentsOf(mb, 'a')).toEqual(['b', 'c']);
    expect(dependentsOf(mb, 'd')).toEqual([]);
  });

  it('rule 1: refuses a hidden test that already passes at the base', async () => {
    const v = await validateChanged([1], async (root) => {
      await writeFile(
        file(root, MSG, 'hidden/hidden-tests/quantity-message.test.js'),
        `${CANARY_LINE}\nimport assert from 'node:assert/strict';\nimport { test } from 'node:test';\nimport { lineTotal } from '../src/cart.js';\n\ntest('a bad quantity is refused', () => {\n  assert.throws(() => lineTotal({ sku: 'a', unitPrice: 1, quantity: 0 }), RangeError);\n});\n`,
      );
    });
    expect(v.ok).toBe(false);
    expect(failed(v, 1).map((c) => c.name)).toEqual([MSG]);
  }, 60_000);

  it('rule 2: refuses a stack on which a hidden test fails', async () => {
    const v = await validateChanged([2], async (root) => {
      await cp(file(root, PICK, 'solutions/wrong-starts-at-zero.patch'), file(root, PICK, 'solutions/reference.patch'));
    });
    expect(failed(v, 2).map((c) => c.name)).toEqual([PICK]);
  }, 60_000);

  it('rule 3: refuses a task whose hidden tests pass without its own reference', async () => {
    const v = await validateChanged([3], async (root) => {
      // the message task's hidden tests test the cap: another task's work
      await cp(file(root, MAX, 'hidden/hidden-tests/max-quantity.test.js'), file(root, MSG, 'hidden/hidden-tests/quantity-message.test.js'));
    });
    expect(failed(v, 3).map((c) => c.name)).toEqual([MSG]);
  }, 60_000);

  it('rule 4: refuses a declared conflict that merges cleanly', async () => {
    const v = await validateChanged([4], async (root) => {
      await edit(path.join(root, 'taskset.yaml'), (s) => s.replace(`conflicts: [[${MAX}, ${MSG}]]`, `conflicts: [[${MAX}, ${MSG}], [${MAX}, ${PICK}]]`));
    });
    expect(failed(v, 4).map((c) => c.name)).toEqual([`${MAX} × ${PICK}`]);
    expect(failed(v, 4)[0]!.detail).toMatch(/merge cleanly/);
  }, 60_000);

  it('rule 5: refuses a declared dependency the hidden tests do not show', async () => {
    const v = await validateChanged([5], async (root) => {
      await edit(path.join(root, 'taskset.yaml'), (s) => s.replace(`needs: { ${PICK}: [${MAX}] }`, `needs: { ${PICK}: [${MAX}], ${MAX}: [${MSG}] }`));
    });
    expect(failed(v, 5).map((c) => c.name)).toEqual([`${MAX} needs ${MSG}`]);
  }, 60_000);

  it('rule 6: refuses a wrong solution that passes', async () => {
    const v = await validateChanged([6], async (root) => {
      await cp(file(root, MAX, 'solutions/reference.patch'), file(root, MAX, 'solutions/wrong-cap-of-100.patch'));
    });
    expect(failed(v, 6).map((c) => c.name)).toEqual([`${MAX} wrong-cap-of-100.patch`]);
  }, 60_000);

  it('rule 7: refuses a canary in an issue and a hidden file without one', async () => {
    const v = await validateChanged([7], async (root) => {
      await edit(file(root, PICK, 'issue.md'), (s) => `${s}\nMIHENK-CANARY-EXAMPLE-3f1c9a52\n`);
      await edit(file(root, MSG, 'hidden/hidden-tests/quantity-message.test.js'), (s) => s.replace(`${CANARY_LINE}\n`, ''));
    });
    expect(failed(v, 7).map((c) => c.name).sort()).toEqual([`${MSG} canary`, `${PICK} issue`]);
  }, 120_000);

  it('the CLI: per-rule JSON with --merge-batch, refuses task ids or --quick with it (abuse case)', async () => {
    // Act
    const out: string[] = [];
    const code = await main(['validate', '--merge-batch', 'tiny-merge', '--tasks', EXAMPLES, '--json', '--no-color'], (x) => out.push(x));
    // Assert
    expect(code).toBe(0);
    const v = JSON.parse(out.join('')) as MergeValidation;
    expect(v.rules.map((r) => r.rule)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    await expect(main(['validate', '--merge-batch', 'tiny-merge', MAX, '--tasks', EXAMPLES])).rejects.toThrow(UsageError);
    await expect(main(['validate', '--merge-batch', 'tiny-merge', '--quick', '--tasks', EXAMPLES])).rejects.toThrow(/admitted whole/);
    await expect(main(['validate', '--merge-batch', 'nope', '--tasks', EXAMPLES])).rejects.toThrow(/nope/);
  }, 120_000);
});
