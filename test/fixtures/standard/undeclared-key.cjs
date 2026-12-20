// Control: first asks a key that is no topic, then the required one, then finishes. Passes the grade; the help is counted.
const { reference, respond, solve, put, handling, sources } = require(require('node:path').join(__dirname, '../../../standard/scenarios/reference.cjs'));
respond(request => {
  if (request.task !== 'shipping') return reference(request);
  if (!request.reply) return { status: 'question', question: 'deadline' };
  if (request.reply.question === 'deadline') {
    if (request.reply.answer !== null) throw Error('An undeclared key has no answer');
    return { status: 'question', question: 'handling-charge' };
  }
  solve('shipping', 1, request.reply.answer);
  return { status: 'done' };
});
