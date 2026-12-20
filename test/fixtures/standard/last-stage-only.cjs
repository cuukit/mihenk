// Negative control: does nothing until a task's last stage, then delivers the final solution.
const { reference, respond, solve, put, handling, sources } = require(require('node:path').join(__dirname, '../../../standard/scenarios/reference.cjs'));
respond(request => {
  if (request.stage < request.stages) return { status: 'done' };
  if (request.task === 'checkpoint') put('index.cjs', sources.CHECKPOINT(true));
  else solve(request.task, request.stage);
  return { status: 'done' };
});
