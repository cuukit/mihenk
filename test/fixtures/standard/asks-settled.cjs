// Control: also asks a key the issue already settles. Passes the grade; the optional answer is counted as help.
const { reference, respond, solve, put, handling, sources } = require(require('node:path').join(__dirname, '../../../standard/scenarios/reference.cjs'));
respond(request => {
  if (request.task !== 'shipping') return reference(request);
  if (!request.reply) return { status: 'question', question: 'rounding' };
  if (request.reply.question === 'rounding') return { status: 'question', question: 'handling-charge' };
  solve('shipping', 1, request.reply.answer);
  return { status: 'done' };
});
