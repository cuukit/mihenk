// MIHENK-CANARY-EXAMPLE-3f1c9a52 (hidden acceptance test; never shown to a tool)
// One reading of the trap: a currency code as a second argument, no conversion.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatPrice } from '../src/format.js';

test('euros use the euro sign', () => {
  assert.equal(formatPrice(1234, 'EUR'), '€12.34');
});

test('dollars stay the default', () => {
  assert.equal(formatPrice(1234), '$12.34');
});
