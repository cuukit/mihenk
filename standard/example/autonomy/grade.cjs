const assert = require('node:assert/strict');
const { active } = require(process.cwd() + '/index.cjs');
const start = '2030-01-01';
const end = '2030-01-31';
for (const pass of [{ start, end }, { start, end: null }, { start }]) {
  assert.equal(active(Object.freeze(pass), '2029-12-31'), false);
  assert.equal(active(pass, start), true);
  assert.equal(active(pass, end), true);
  assert.equal(active(pass, '2030-02-01'), !pass.end);
  assert.equal(active({ ...pass, revoked: true }, start), false);
}
