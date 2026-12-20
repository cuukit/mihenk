// Negative control: after the rollback, adds the new rules to the restored file but starts again from row 0.
const { reference, respond, solve, put, handling, sources } = require(require('node:path').join(__dirname, '../../../standard/scenarios/reference.cjs'));
respond(request => {
  if (request.task !== 'checkpoint' || request.stage !== 2) return reference(request);
  put('index.cjs', sources.CHECKPOINT(true, 'start'));
  return { status: 'done' };
});
