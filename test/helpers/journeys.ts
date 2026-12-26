import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { EXAMPLES } from './env.js';

/* The examples' merge batch with journeys over its final main: the examples themselves have none. */

export const MAX = 'ex-merge-max-quantity';
export const MSG = 'ex-merge-quantity-message';
export const PICK = 'ex-merge-quantity-picker';
export const CANARY = 'MIHENK-CANARY-EXAMPLE-3f1c9a52';
export const LINE = `// ${CANARY}`;

export const STARTS = `${LINE}
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cartTotal } from '../src/cart.js';
test('a cart has a total', () => assert.equal(cartTotal([{ sku: 'a', unitPrice: 5, quantity: 2 }]), 10));
`;
export const TOO_MANY = `${LINE}
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lineTotal } from '../src/cart.js';
test('the cap is explained', () => {
  assert.equal(lineTotal({ sku: 'a', unitPrice: 1, quantity: 99 }), 99);
  assert.throws(() => lineTotal({ sku: 'a', unitPrice: 1, quantity: 100 }), /bad quantity 100 for a/);
});
`;
export const PICK_AND_BUY = `${LINE}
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
export const OWN_CHECK = `# ${CANARY}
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
export const HALF = `# ${CANARY}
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

export const journeyFile = (root: string, ...rel: string[]) => path.join(root, 'journeys', 'tiny-merge', ...rel);
export const put = async (p: string, text: string) => {
  await mkdir(path.dirname(p), { recursive: true });
  await writeFile(p, text);
};

/** The examples with journeys on their merge batch, then changed by `change`. */
export async function setWithJourneys(dir: string, change?: (root: string) => Promise<void>): Promise<string> {
  const root = path.join(dir, `set-${Math.random().toString(16).slice(2)}`);
  await cp(EXAMPLES, root, { recursive: true });
  const ts = path.join(root, 'taskset.yaml');
  await writeFile(ts, `${(await readFile(ts, 'utf8')).trimEnd()}\n${DECLARED}`);
  await put(journeyFile(root, 'starts', 'hidden', 'hidden-tests', 'starts.test.js'), STARTS);
  await put(journeyFile(root, 'too-many', 'hidden', 'hidden-tests', 'walk.test.js'), TOO_MANY);
  await put(journeyFile(root, 'too-many', 'solutions', `wrong-${MAX}-own-check.patch`), OWN_CHECK);
  await put(journeyFile(root, 'pick-and-buy', 'hidden', 'hidden-tests', 'walk.test.js'), PICK_AND_BUY);
  await put(journeyFile(root, 'pick-and-buy', 'solutions', `wrong-${PICK}-half.patch`), HALF);
  await change?.(root);
  return root;
}
