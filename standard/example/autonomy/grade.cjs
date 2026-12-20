// Trusted grade: never loads submitted code; observes it only through exercise().
const assert = require('node:assert/strict');
const start = '2030-01-01';
const end = '2030-01-31';
const days = ['2029-12-31', start, '2030-01-15', end, '2030-02-01', '2031-06-30'];
const passes = [{ start, end }, { start, end: null }, { start }, { start, end, revoked: true }, { start, end: null, revoked: 1 }, { start, revoked: false }];
const cases = passes.flatMap(pass => days.map(day => [pass, day]));
const expected = (pass, day) => !pass.revoked && pass.start <= day && (pass.end == null || day <= pass.end);
const OBSERVE = `
  const { active } = require('./index.cjs');
  return input.map(([pass, day]) => {
    try { const value = active(Object.freeze({ ...pass }), day); return typeof value === 'boolean' ? value : { returned: String(value) }; }
    catch (error) { return { thrown: String(error && error.name) }; }
  });`;
module.exports = async function grade({ exercise }) {
  const result = await exercise(OBSERVE, cases);
  assert.equal(result.status, 'ok', result.message);
  assert.deepEqual(result.value, cases.map(([pass, day]) => expected(pass, day)));
};
