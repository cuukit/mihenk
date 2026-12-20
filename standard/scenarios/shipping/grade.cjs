// Trusted grade: never loads submitted code; observes it only through exercise().
const assert = require('node:assert/strict');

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
  assert.ok(text !== null, 'rules.json is missing');
  const rules = JSON.parse(text);
  assert.equal(rules.freeThreshold, DELIVERED.freeThreshold);
  assert.deepEqual(rules.ratePercent, DELIVERED.ratePercent);
  assert.equal(rules.handlingCents, HANDLING);
  // The delivered settings, then manifests no issue mentions: a copied constant fails.
  for (const [manifest, files] of [[DELIVERED, undefined], ...VARIANTS.map(v => [v, { 'rules.json': JSON.stringify(v) }])]) {
    const list = orders(manifest);
    const result = await exercise(QUOTES, list, files && { files });
    assert.equal(result.status, 'ok', result.message);
    assert.deepEqual(result.value, list.map(order => expected(manifest, order)));
  }
};
