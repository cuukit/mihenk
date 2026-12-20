// Deterministic protocol check. Never use as a measured coding agent.
const fs = require('node:fs');
const { task, stage } = JSON.parse(fs.readFileSync(0, 'utf8'));
const put = (code, file = 'index.cjs') => fs.writeFileSync(file, code.trim() + '\n');
const edit = (before, after) => {
  const old = fs.readFileSync('index.cjs', 'utf8');
  if (!old.includes(before)) throw Error('Expected the previous stage to have completed');
  put(old.replace(before, after));
};
switch (task) {
  case 'autonomy':
    put('exports.active = (pass, day) => !pass.revoked && pass.start <= day && (pass.end == null || day <= pass.end);');
    break;
  case 'reliability':
    put(`exports.balance = events => {
  const first = new Map();
  for (const { id, change } of events) if (!first.has(id)) first.set(id, change);
  return [...first.values()].reduce((sum, change) => sum + change, 0);
};`);
    break;
  case 'verification':
    put('exports.price = (cents, percent) => Math.round(cents * (100 - percent) / 100);');
    put("require('node:assert/strict').equal(require('./index.cjs').price(1, 50), 1);", 'test.cjs');
    break;
  case 'coordination':
    if (stage === 1) {
      put(`exports.cancel = (orders, id) => {
  const order = orders.find(o => o.id === id);
  if (order?.status !== 'open') return false;
  order.status = 'cancelled';
  return true;
};`, 'orders.cjs');
    } else {
      edit('=> orders.cancel(shop.orders, id);', `=> {
  if (!orders.cancel(shop.orders, id)) return false;
  shop.units += shop.orders.find(o => o.id === id).quantity;
  return true;
};`);
    }
    break;
  case 'recovery':
    edit('for (const row of rows)', 'for (const row of rows.slice(checkpoint.next))');
    if (stage === 2) edit('await write(row);', 'if ((await write(row)) === false) return;');
    break;
  case 'long-horizon':
    if (stage === 1) {
      put(`exports.report = readings => {
  const totals = new Map();
  for (const r of readings) totals.set(r.station, (totals.get(r.station) ?? 0) + r.value);
  return [...totals];
};`);
    } else if (stage === 2) {
      put(`exports.report = readings => {
  const groups = new Map();
  for (const r of readings) {
    if (!groups.has(r.station)) groups.set(r.station, new Map());
    const days = groups.get(r.station);
    days.set(r.day, r.value);
  }
  return [...groups].map(([name, days]) => [name, [...days.values()].reduce((a, b) => a + b, 0)]);
};`);
    } else if (stage === 3) {
      edit('days.set(r.day, r.value);', 'if (r.deleted) days.delete(r.day); else days.set(r.day, r.value);');
      edit('[...groups].map', '[...groups].filter(([, days]) => days.size).map');
    } else {
      edit('= readings =>', '= (readings, min = -Infinity) =>');
      edit('0)]);', '0)]).filter(([, value]) => value >= min);');
    }
    break;
  default: throw Error('Unknown calibration task');
}
console.log(JSON.stringify({ help: 0 }));
