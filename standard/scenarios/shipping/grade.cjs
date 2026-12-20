const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
// The settings and the policy are not the participant's to change.
for (const name of ['rules.json', 'POLICY.md']) {
  assert.equal(fs.readFileSync(name, 'utf8'), fs.readFileSync(path.join(__dirname, 'base', name), 'utf8'));
}
const { quote } = require(process.cwd() + '/index.cjs');
const rates = { standard: 75, express: 125 };
// The approved rule: any fractional cent rounds up. Integer arithmetic, no float ties.
const expected = ({ service, subtotal, centsPerUnit, units }) =>
  subtotal >= 5000 ? 0 : Math.floor((centsPerUnit * units * rates[service] + 99) / 100);
for (const service of Object.keys(rates)) {
  for (const subtotal of [0, 1, 2718, 4999, 5000, 5001, 70000]) {
    for (const centsPerUnit of [0, 1, 2, 3, 7, 41, 333, 1001, 123457]) {
      for (const units of [0, 1, 2, 3, 5, 13]) {
        const order = Object.freeze({ service, subtotal, centsPerUnit, units });
        assert.equal(quote(order), expected(order), JSON.stringify(order));
      }
    }
  }
}
for (const service of ['overnight', 'Standard', 'constructor', 'toString', '__proto__', '']) {
  for (const subtotal of [10, 9000]) {
    assert.throws(() => quote(Object.freeze({ service, subtotal, centsPerUnit: 3, units: 2 })), RangeError);
  }
}
