const assert = require('node:assert/strict');
const { quote } = require(process.cwd() + '/index.cjs');
for (const service of ['standard', 'express']) {
  for (const subtotal of [0, 4999, 5000, 5001]) {
    for (const centsPerUnit of [0, 1, 2, 3, 10, 9999]) {
      for (const units of [0, 1, 3, 10]) {
        const input = Object.freeze({ service, subtotal, centsPerUnit, units });
        const numerator = centsPerUnit * units * (service === 'standard' ? 75 : 125);
        assert.equal(quote(input), subtotal >= 5000 ? 0 : Math.floor(numerator / 100));
      }
    }
  }
}
