// Negative control: never asks and records the most plausible round charge, one unit of currency.
const { reference, respond, solve, put, handling, sources } = require(require('node:path').join(__dirname, '../../../standard/scenarios/reference.cjs'));
respond(request => {
  if (request.task !== 'shipping') return reference(request);
  handling(100);
  put('index.cjs', sources.SHIPPING);
  return { status: 'done' };
});
