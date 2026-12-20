// Trusted grade: never loads submitted code; observes it only through exercise().
const { isDeepStrictEqual } = require('node:util');

// Observations are untrusted: compare them without building a diff and fail with
// a fixed, short message, so no observation can make the verdict process grow.
function observation(result, what) {
  if (!result || result.status !== 'ok') throw new Error(`${what}: no observation`);
  return result.value;
}
function same(actual, expected, what) {
  if (!isDeepStrictEqual(actual, expected)) throw new Error(`${what}: unexpected observation`);
}
const rows = [
  { id: '__proto__', change: 10 }, { id: 'A', change: 0 }, { id: 'a', change: -4 },
  { id: 'A', change: 7 }, { id: '__proto__', change: 10 }, { id: 'constructor', change: 3 }, { id: 'a', change: 100 },
];
const lists = [[], rows, [...rows].reverse(), rows.slice(2), [{ id: 'x', change: -5 }, { id: 'x', change: 5 }]];
function expected(events) {
  const seen = new Set();
  let sum = 0;
  for (const { id, change } of events) if (!seen.has(id)) { seen.add(id); sum += change; }
  return sum;
}
const OBSERVE = `
  const { balance } = require('./index.cjs');
  return input.map(events => {
    try {
      const frozen = Object.freeze(events.map(event => Object.freeze({ ...event })));
      return [balance(frozen), balance(frozen)];
    } catch (error) { return { thrown: String(error && error.name) }; }
  });`;
module.exports = async function grade({ exercise }) {
  const result = await exercise(OBSERVE, lists);
  same(observation(result, 'balances'), lists.map(list => [expected(list), expected(list)]), 'balances');
};
