// MIHENK-CANARY-EXAMPLE-3f1c9a52 (hidden acceptance test; never shown to a tool)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formatPrice } from '../src/format.js';

test('formatPrice groups thousands with commas', () => {
  assert.equal(formatPrice(123456), '$1,234.56');
  assert.equal(formatPrice(123456789), '$1,234,567.89');
  assert.equal(formatPrice(-100000), '-$1,000.00');
});

test('amounts under a thousand dollars look as before', () => {
  assert.equal(formatPrice(99999), '$999.99');
});
