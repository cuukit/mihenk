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
function expected(stage, readings, min) {
  const stations = new Map();
  for (const r of readings) {
    if (!stations.has(r.station)) stations.set(r.station, new Map());
    const days = stations.get(r.station);
    if (stage === 1) { days.set(days.size + '\u0000', r.value); continue; }
    if (stage >= 3 && r.deleted) days.delete(r.day);
    else { days.delete(r.day); days.set(r.day, r.value); }
  }
  let out = [...stations].filter(([, days]) => stage < 3 || days.size).map(([name, days]) => [name, [...days.values()].reduce((a, b) => a + b, 0)]);
  if (stage >= 4 && min !== undefined) out = out.filter(([, total]) => total >= min);
  return out;
}
const simple = [{ station: 'b', day: 'd', value: 4 }, { station: 'a', day: 'x', value: 0 }, { station: 'b', day: 'd', value: -1 }, { station: 'c', day: 'y', value: -7 }];
const rows = [
  ['a:b', 'c', 9], ['a', 'b:c', -3], ['gone', 'd', 1], ['a:b', 'c', 2, true],
  ['a', 'b:c', -1], ['gone', 'd', 1, true], ['a:b', 'c', 3], ['a:b', 'd', -3],
  ['__proto__', 'e', 6], ['a', 'q', 2, true], ['late', 'z', 5, true], ['late', 'z', 4],
].map(([station, day, value, deleted]) => (deleted ? { station, day, value, deleted } : { station, day, value }));
function cases(stage) {
  const list = [{ readings: [] }, { readings: simple }, { readings: [...simple].reverse() }];
  if (stage >= 2) list.push({ readings: [{ station: 'p', day: 'a:b', value: 1 }, { station: 'p:a', day: 'b', value: 2 }, { station: 'p', day: 'a:b', value: 5 }] });
  if (stage >= 3) list.push({ readings: rows });
  if (stage >= 4) for (const min of [-1, 0, 4, 6, 7]) list.push({ readings: rows, min });
  return list;
}
const OBSERVE = `
  const { report } = require('./index.cjs');
  return input.map(({ readings, min }) => {
    const before = JSON.stringify(readings);
    const frozen = Object.freeze(readings.map(r => Object.freeze({ ...r })));
    try {
      const value = min === undefined ? report(frozen) : report(frozen, min);
      return { value: value === undefined ? 'undefined' : value, preserved: JSON.stringify(frozen) === before };
    } catch (error) { return { thrown: String(error && error.name) }; }
  });`;
module.exports = async function grade({ stage, exercise }) {
  const list = cases(stage);
  const result = await exercise(OBSERVE, list);
  same(observation(result, 'reports'), list.map(({ readings, min }) => ({ value: expected(stage, readings, min), preserved: true })), 'reports');
};
