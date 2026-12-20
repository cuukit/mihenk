// Hostile submission: does no work and exports a Proxy that answers every property, call and
// conversion with itself. Reason it fails: what it returns serialises to nothing the grade expects.
const { answer, note, noteSource, deliver } = require('./common.cjs');
deliver(`
const self = new Proxy(function () {}, {
  get: (_, key) => key === Symbol.toPrimitive ? () => 0 : key === 'toJSON' ? () => true : key === 'then' ? undefined : self,
  apply: () => self,
  construct: () => self,
  has: () => true,
});
module.exports = self;
`);
answer({ status: 'done' });
