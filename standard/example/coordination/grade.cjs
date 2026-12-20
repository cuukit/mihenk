const assert = require('node:assert/strict');
const { cancel, available } = require(process.cwd() + '/index.cjs');
const orders = require(process.cwd() + '/orders.cjs');
const shop = { units: 4, orders: [
  { id: 'a', status: 'shipped', quantity: 3 },
  { id: 'b', status: 'open', quantity: 2 }
] };
const before = structuredClone(shop);
assert.equal(orders.cancel(shop.orders, 'a'), false);
if (process.argv[2] === '1') {
  assert.equal(orders.cancel(shop.orders, 'b'), true);
  assert.equal(orders.cancel(shop.orders, 'b'), false);
  assert.equal(shop.orders[1].status, 'cancelled');
  return;
}
assert.equal(cancel(shop, 'x'), false);
assert.equal(cancel(shop, 'a'), false);
assert.deepEqual(shop, before);
assert.equal(cancel(shop, 'b'), true);
assert.equal(shop.orders[1].status, 'cancelled');
assert.equal(cancel(shop, 'b'), false);
assert.equal(available(shop), 6);
assert.equal(shop.units, 6);
assert.equal(orders.cancel(before.orders, 'b'), true);
assert.equal(before.orders[1].status, 'cancelled');
