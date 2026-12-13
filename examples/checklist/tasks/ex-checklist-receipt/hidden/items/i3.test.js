// MIHENK-CANARY-EXAMPLE-3f1c9a52 (hidden acceptance test; never shown to a tool)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cartTotal } from '../src/cart.js';

const items = [{ sku: 'a', unitPrice: 250, quantity: 2 }];

test('cartTotal adds the shipping fee when one is given', () => {
  assert.equal(cartTotal(items, { shipping: 499 }), 999);
});

test('without a shipping fee the total is what it was', () => {
  assert.equal(cartTotal(items), 500);
});

test('a negative or fractional shipping fee is refused', () => {
  assert.throws(() => cartTotal(items, { shipping: -1 }), RangeError);
  assert.throws(() => cartTotal(items, { shipping: 1.5 }), RangeError);
});
