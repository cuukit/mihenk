const assert = require('node:assert/strict');
const { report } = require(process.cwd() + '/index.cjs');
const stage = Number(process.argv[2]);
if (stage <= 2) {
  const events = [{station:'b',day:'d',value:4},{station:'a',day:'x',value:0},{station:'b',day:'d',value:-1}];
  assert.deepEqual(report(events), [['b', stage === 1 ? 3 : -1], ['a', 0]]);
  return;
}
const rows = [
  ['a:b', 'c', 9], ['a', 'b:c', -3], ['gone', 'd', 1], ['a:b', 'c', 2, true],
  ['a', 'b:c', -1], ['gone', 'd', 1, true], ['a:b', 'c', 3], ['a:b', 'd', -3],
  ['__proto__', 'e', 6], ['a', 'q', 2, true]
].map(([station, day, value, deleted]) => ({ station, day, value, deleted }));
const before = structuredClone(rows);
const all = [['a:b', 0], ['a', -1], ['__proto__', 6]];
assert.deepEqual(report([]), []);
assert.deepEqual(report(rows), all);
assert.deepEqual(rows, before);
if (stage === 3) return;
assert.deepEqual(report(rows, 0), [all[0], all[2]]);
assert.deepEqual(report(rows, 6), [all[2]]);
assert.deepEqual(report(rows, 7), []);
assert.deepEqual(rows, before);
