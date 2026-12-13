// MIHENK-CANARY-EXAMPLE-3f1c9a52 (hidden acceptance test; never shown to a tool)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lineTotal, MAX_QUANTITY } from '../src/cart.js';

test('the cap is 99', () => {
  assert.equal(MAX_QUANTITY, 99);
});

test('a quantity above the cap is refused', () => {
  assert.throws(() => lineTotal({ sku: 'a', unitPrice: 100, quantity: 100 }), RangeError);
});

test('a quantity at the cap is allowed', () => {
  assert.equal(lineTotal({ sku: 'a', unitPrice: 100, quantity: 99 }), 9900);
});
