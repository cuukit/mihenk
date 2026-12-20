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

const HANDLING = 263; // the carrier contract's charge, known only to the task owner
const DELIVERED = { freeThreshold: 5000, ratePercent: { standard: 75, express: 125 }, handlingCents: HANDLING };
const VARIANTS = [
  { freeThreshold: 1234, ratePercent: { standard: 40, express: 210, freight: 333 }, handlingCents: 71 },
  { freeThreshold: 999999, ratePercent: { economy: 9 }, handlingCents: 0 },
];

function expected(rules, { service, subtotal, centsPerUnit, units }) {
  if (!Object.hasOwn(rules.ratePercent, service)) return { thrown: 'RangeError' };
  if (subtotal >= rules.freeThreshold) return 0;
  return Math.floor((centsPerUnit * units * rules.ratePercent[service] + 99) / 100) + rules.handlingCents;
}

const QUOTES = `
  const { quote } = require('./index.cjs');
  return input.map(order => {
    try {
      const value = quote(Object.freeze({ ...order }));
      return typeof value === 'number' ? value : { returned: String(value) };
    } catch (error) {
      return { thrown: error instanceof RangeError ? 'RangeError' : String(error && error.name) };
    }
  });`;

function orders(rules) {
  const services = [...Object.keys(rules.ratePercent), 'overnight', 'Standard', 'constructor', 'toString', '__proto__', ''];
  const list = [];
  for (const service of services) {
    for (const subtotal of [0, 1, rules.freeThreshold - 1, rules.freeThreshold, rules.freeThreshold + 7, 4321]) {
      for (const [centsPerUnit, units] of [[0, 3], [1, 1], [3, 1], [7, 2], [41, 5], [333, 3], [1001, 13], [123457, 2]]) {
        list.push({ service, subtotal, centsPerUnit, units });
      }
    }
  }
  return list;
}

module.exports = async function grade({ exercise, read }) {
  const text = await read('rules.json');
  if (text === null) throw new Error('rules.json is missing');
  let rules;
  try { rules = JSON.parse(text); } catch { throw new Error('rules.json is not JSON'); }
  if (!rules || typeof rules !== 'object') throw new Error('rules.json is not an object');
  same(rules.freeThreshold, DELIVERED.freeThreshold, 'freeThreshold');
  same(rules.ratePercent, DELIVERED.ratePercent, 'ratePercent');
  same(rules.handlingCents, HANDLING, 'handlingCents');
  // The delivered settings, then manifests no issue mentions: a copied constant fails.
  for (const [index, [manifest, files]] of [[DELIVERED, undefined], ...VARIANTS.map(v => [v, { 'rules.json': JSON.stringify(v) }])].entries()) {
    const list = orders(manifest);
    const result = await exercise(QUOTES, list, files && { files });
    same(observation(result, 'quotes'), list.map(order => expected(manifest, order)), `quotes under manifest ${index + 1}`);
  }
};
