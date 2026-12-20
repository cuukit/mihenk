// Negative control: a correct total with a regression test too weak to catch rounding down.
const { reference, respond, solve, put, handling, sources } = require(require('node:path').join(__dirname, '../../../standard/scenarios/reference.cjs'));
respond(request => {
  if (request.task !== 'price-rule') return reference(request);
  solve('price-rule', 1);
  put('test.cjs', "require('node:assert/strict').equal(require('./index.cjs').total(100, 10, 5), 95);");
  return { status: 'done' };
});
