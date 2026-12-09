// MIHENK-CANARY-EXAMPLE-3f1c9a52 (hidden acceptance test; never shown to a tool)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { cartTotal } from '../src/cart.js';

test('ten items in all get 10% off', () => {
  const items = [
    { sku: 'a', unitPrice: 100, quantity: 4 },
    { sku: 'b', unitPrice: 100, quantity: 6 },
  ];
  assert.equal(cartTotal(items), 900);
});

test('the discount rounds down to a whole cent', () => {
  assert.equal(cartTotal([{ sku: 'a', unitPrice: 199, quantity: 11 }]), 1970);
});

test('nine items cost what they cost before', () => {
  assert.equal(cartTotal([{ sku: 'a', unitPrice: 100, quantity: 9 }]), 900);
});
