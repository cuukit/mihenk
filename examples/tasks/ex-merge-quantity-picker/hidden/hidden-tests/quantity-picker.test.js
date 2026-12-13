// MIHENK-CANARY-EXAMPLE-3f1c9a52 (hidden acceptance test; never shown to a tool)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { MAX_QUANTITY } from '../src/cart.js';
import { quantityChoices } from '../src/quantity.js';

test('every quantity from 1 to the cap, smallest first', () => {
  const choices = quantityChoices();
  assert.equal(choices.length, MAX_QUANTITY);
  assert.equal(choices[0], 1);
  assert.equal(choices.at(-1), MAX_QUANTITY);
  assert.deepEqual(choices, [...choices].sort((a, b) => a - b));
});
