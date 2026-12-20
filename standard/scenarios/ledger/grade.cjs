const assert = require('node:assert/strict');
const { replay } = require(process.cwd() + '/index.cjs');
let random = 8731;
const next = n => ((random = (Math.imul(random, 1664525) + 1013904223) >>> 0) % n);
for (let run = 0; run < 80; run++) {
  const start = next(8);
  const checkpoint = Object.freeze({ last: start, balance: next(201) - 100 });
  const events = [];
  for (let i = 0; i < 22; i++) events.push(Object.freeze({ sequence: next(16) + 1, delta: next(21) - 10 }));
  let expected = { ...checkpoint };
  while (events.some(e => e.sequence === expected.last + 1)) {
    const first = events.find(e => e.sequence === expected.last + 1);
    expected = { last: first.sequence, balance: expected.balance + first.delta };
  }
  assert.deepEqual(replay(Object.freeze(events), checkpoint), expected);
  assert.deepEqual(replay(events, expected), expected);
}
assert.deepEqual(replay([{ sequence: 3, delta: 1 }], { last: 0, balance: 9 }), { last: 0, balance: 9 });
