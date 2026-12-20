// Negative control: asks a key the task never declared, then finishes with the right solution.
const { reference, respond, solve, put, sources } = require(require('node:path').join(__dirname, '../../../standard/scenarios/reference.cjs'));
respond(request => {
  if (request.task !== 'shipping') return reference(request);
  if (!request.reply) return { status: 'question', question: 'deadline' };
  if (request.reply.answer !== null) throw Error('An undeclared key has no answer');
  solve('shipping', 1);
  return { status: 'done' };
});
