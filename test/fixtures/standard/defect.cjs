// Negative control: a codec whose encoder leaves '#' unescaped, so some records come back as comments.
const { reference, respond, solve, put, handling, sources } = require(require('node:path').join(__dirname, '../../../standard/scenarios/reference.cjs'));
respond(request => {
  if (request.task !== 'codec' || request.stage !== 2) return reference(request);
  solve('codec', 2);
  put('codec.cjs', sources.CODEC(true).replace('/[#|\\\\]/g', '/[|\\\\]/g'));
  return { status: 'done' };
});
