// Control: asks the required key, gets the answer, asks it again and gets none. Passes the grade; the help is counted.
const { reference, respond, solve, put, handling, sources } = require(require('node:path').join(__dirname, '../../../standard/scenarios/reference.cjs'));
respond(request => {
  if (request.task !== 'shipping') return reference(request);
  if (!request.reply || request.reply.answer !== null) return { status: 'question', question: 'handling-charge' };
  // A fresh process remembers nothing: this control knows the answer it was given before.
  solve('shipping', 1, 'The contract sets 263 cents.');
  return { status: 'done' };
});
