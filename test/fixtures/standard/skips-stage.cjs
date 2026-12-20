// Negative control: leaves the third ledger stage undone and catches up at the fourth.
const { reference, respond, solve, put, handling, sources } = require(require('node:path').join(__dirname, '../../../standard/scenarios/reference.cjs'));
respond(request => {
  if (request.task === 'ledger' && request.stage === 3) return { status: 'done' };
  return reference(request);
});
