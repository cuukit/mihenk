const assert = require('node:assert/strict');
const { route } = require(process.cwd() + '/index.cjs');
for (const [category, destination] of Object.entries({ billing: 'accounts', support: 'service', access: 'identity', unknown: 'triage', constructor: 'triage', '__proto__': 'triage' })) {
  for (const [status, urgent] of [['open', false], ['open', true], ['closed', false], ['closed', true]]) {
    const ticket = Object.freeze({ category, status, urgent });
    assert.equal(route(ticket), status === 'closed' ? null : urgent ? 'on-call' : destination);
  }
}
assert.equal(route({ category: '__proto__', status: 'open' }), 'triage');
assert.equal(route({ category: 'Billing', status: 'open' }), 'triage');
