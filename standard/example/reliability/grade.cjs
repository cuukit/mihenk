const assert = require('node:assert/strict');
const { balance } = require(process.cwd() + '/index.cjs');
const rows = Object.freeze([
  { id: '__proto__', change: 10 }, { id: 'A', change: 0 }, { id: 'a', change: -4 },
  { id: 'A', change: 7 }, { id: '__proto__', change: 10 }
].map(Object.freeze));
assert.equal(balance([]), 0);
assert.equal(balance(rows), 6);
assert.equal(balance(rows), 6);
assert.equal(balance([...rows].reverse()), 13);
