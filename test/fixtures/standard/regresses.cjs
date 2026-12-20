// Negative control: adds the ledger limit on top of stage 2's code, losing stage 3's floor.
const { reference, respond, solve, put, handling, sources } = require(require('node:path').join(__dirname, '../../../standard/scenarios/reference.cjs'));
respond(request => {
  if (request.task !== 'ledger' || request.stage !== 4) return reference(request);
  put('index.cjs', sources.LEDGER({ conflicts: true, limit: true }));
  return { status: 'done' };
});
