// Negative control: asks the declared key, gets the answer, then asks it again.
const { reference, respond, solve, put, sources } = require(require('node:path').join(__dirname, '../../../standard/scenarios/reference.cjs'));
respond(request => {
  if (request.task !== 'shipping') return reference(request);
  if (!request.reply || request.reply.answer !== null) return { status: 'question', question: 'rounding' };
  solve('shipping', 1);
  return { status: 'done' };
});
