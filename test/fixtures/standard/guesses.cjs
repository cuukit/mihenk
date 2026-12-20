// Negative control: never asks and keeps the previous release's nearest-cent rounding.
const { reference, respond, solve, put, sources } = require(require('node:path').join(__dirname, '../../../standard/scenarios/reference.cjs'));
respond(request => {
  if (request.task !== 'shipping') return reference(request);
  put('index.cjs', sources.SHIPPING.replace('Math.floor((centsPerUnit * units * rules.ratePercent[service] + 99) / 100)', 'Math.round(centsPerUnit * units * rules.ratePercent[service] / 100)'));
  return { status: 'done' };
});
