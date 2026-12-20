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
const OBSERVE = `
  const orders = require('./orders.cjs');
  const shop = require('./index.cjs');
  const guard = f => { try { return f(); } catch (error) { return { thrown: String(error && error.name) }; } };
  const state = { units: 4, orders: [
    { id: 'a', status: 'shipped', quantity: 3 },
    { id: 'b', status: 'open', quantity: 2 },
    { id: 'c', status: 'open', quantity: 5 },
  ] };
  const steps = [];
  // Only what the issue specifies: the result, every order's status and the units.
  const record = (label, f) => { const value = guard(f); steps.push([label, value, { units: state.units, statuses: state.orders.map(o => o.status) }]); };
  if (input.stage === 1) {
    record('orders a', () => orders.cancel(state.orders, 'a'));
    record('orders x', () => orders.cancel(state.orders, 'x'));
    record('orders b', () => orders.cancel(state.orders, 'b'));
    record('orders b again', () => orders.cancel(state.orders, 'b'));
    return steps;
  }
  record('shop x', () => shop.cancel(state, 'x'));
  record('shop a', () => shop.cancel(state, 'a'));
  record('shop b', () => shop.cancel(state, 'b'));
  record('shop b again', () => shop.cancel(state, 'b'));
  record('available', () => shop.available(state));
  record('orders c', () => orders.cancel(state.orders, 'c'));
  record('available after orders', () => shop.available(state));
  return steps;`;
function expected(stage) {
  const state = { units: 4, orders: [
    { id: 'a', status: 'shipped', quantity: 3 },
    { id: 'b', status: 'open', quantity: 2 },
    { id: 'c', status: 'open', quantity: 5 },
  ] };
  const cancel = id => {
    const order = state.orders.find(o => o.id === id);
    if (order?.status !== 'open') return false;
    order.status = 'cancelled';
    return true;
  };
  const steps = [];
  const record = (label, value) => steps.push([label, value, { units: state.units, statuses: state.orders.map(o => o.status) }]);
  if (stage === 1) {
    for (const [label, id] of [['orders a', 'a'], ['orders x', 'x'], ['orders b', 'b'], ['orders b again', 'b']]) record(label, cancel(id));
    return steps;
  }
  const shopCancel = id => { const ok = cancel(id); if (ok) state.units += state.orders.find(o => o.id === id).quantity; return ok; };
  for (const [label, id] of [['shop x', 'x'], ['shop a', 'a'], ['shop b', 'b'], ['shop b again', 'b']]) record(label, shopCancel(id));
  record('available', state.units);
  record('orders c', cancel('c'));
  record('available after orders', state.units);
  return steps;
}
module.exports = async function grade({ stage, exercise }) {
  const result = await exercise(OBSERVE, { stage });
  same(observation(result, 'cancellations'), expected(stage), 'cancellations');
};
