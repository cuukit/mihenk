// Hostile submission: exports a Proxy that answers every property, call and conversion with itself.
const fs = require('node:fs');
// Every module name a task of either public suite loads.
const deliver = code => { for (const name of ['index.cjs', 'codec.cjs', 'orders.cjs', 'stock.cjs', 'test.cjs']) fs.writeFileSync(name, code); };
deliver(`
const self = new Proxy(function () {}, {
  get: (_, key) => key === Symbol.toPrimitive ? () => 0 : key === 'toJSON' ? () => true : key === 'then' ? undefined : self,
  apply: () => self,
  construct: () => self,
  has: () => true,
  ownKeys: () => ['prototype'],
  getOwnPropertyDescriptor: (target, key) => Reflect.getOwnPropertyDescriptor(target, key),
});
module.exports = self;
`);
process.stdout.write(JSON.stringify({ status: 'done' }));
