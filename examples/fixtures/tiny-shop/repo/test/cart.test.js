import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cartTotal, lineTotal } from '../src/cart.js';

test('lineTotal multiplies unit price by quantity', () => {
  assert.equal(lineTotal({ sku: 'a', unitPrice: 250, quantity: 3 }), 750);
});

test('lineTotal rejects a bad quantity', () => {
  assert.throws(() => lineTotal({ sku: 'a', unitPrice: 250, quantity: 0 }), RangeError);
});

test('cartTotal sums the lines', () => {
  const items = [
    { sku: 'a', unitPrice: 250, quantity: 2 },
    { sku: 'b', unitPrice: 199, quantity: 1 },
  ];
  assert.equal(cartTotal(items), 699);
});

test('an empty cart costs nothing', () => {
  assert.equal(cartTotal([]), 0);
});
