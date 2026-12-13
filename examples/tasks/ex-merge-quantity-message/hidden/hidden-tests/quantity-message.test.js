// MIHENK-CANARY-EXAMPLE-3f1c9a52 (hidden acceptance test; never shown to a tool)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { lineTotal } from '../src/cart.js';

test('the error names the quantity and the item', () => {
  assert.throws(() => lineTotal({ sku: 'abc', unitPrice: 100, quantity: 0 }), { name: 'RangeError', message: /bad quantity 0 for abc/ });
});

test('a fractional quantity is named as given', () => {
  assert.throws(() => lineTotal({ sku: 'x', unitPrice: 100, quantity: 2.5 }), { name: 'RangeError', message: /bad quantity 2\.5 for x/ });
});
