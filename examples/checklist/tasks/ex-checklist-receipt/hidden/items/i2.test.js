// MIHENK-CANARY-EXAMPLE-3f1c9a52 (hidden acceptance test; never shown to a tool)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lineTotal } from '../src/cart.js';

test('a line of more than 99 of one item is refused', () => {
  assert.throws(() => lineTotal({ sku: 'a', unitPrice: 100, quantity: 100 }), RangeError);
});

test('a line of exactly 99 is accepted', () => {
  assert.equal(lineTotal({ sku: 'a', unitPrice: 100, quantity: 99 }), 9900);
});
