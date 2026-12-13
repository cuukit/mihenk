// MIHENK-CANARY-EXAMPLE-3f1c9a52 (hidden acceptance test; never shown to a tool)
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { parsePrice } from '../src/format.js';

test('parsePrice reads a price back into cents', () => {
  assert.equal(parsePrice('$12.34'), 1234);
  assert.equal(parsePrice('$0.05'), 5);
  assert.equal(parsePrice('$1,234.56'), 123456);
});

test('parsePrice refuses what is not a price', () => {
  assert.throws(() => parsePrice('12.34'), RangeError);
  assert.throws(() => parsePrice('$12.3'), RangeError);
});
