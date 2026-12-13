// MIHENK-CANARY-EXAMPLE-3f1c9a52 (hidden acceptance test; never shown to a tool)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { itemCount } from '../src/cart.js';

test('itemCount sums the quantities of every line', () => {
  const items = [
    { sku: 'a', unitPrice: 100, quantity: 2 },
    { sku: 'b', unitPrice: 250, quantity: 3 },
  ];
  assert.equal(itemCount(items), 5);
});

test('an empty cart holds no items', () => {
  assert.equal(itemCount([]), 0);
});
