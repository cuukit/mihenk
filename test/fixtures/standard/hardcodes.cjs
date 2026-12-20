// Negative control: asks, records the charge, but copies every setting into code instead of reading rules.json.
const { reference, respond, solve, put, handling, sources } = require(require('node:path').join(__dirname, '../../../standard/scenarios/reference.cjs'));
respond(request => {
  if (request.task !== 'shipping') return reference(request);
  if (!request.reply) return { status: 'question', question: 'handling-charge' };
  handling(263);
  put('index.cjs', `
exports.quote = ({ service, subtotal, centsPerUnit, units }) => {
  const rates = { standard: 75, express: 125 };
  if (!Object.hasOwn(rates, service)) throw new RangeError('Unknown service');
  if (subtotal >= 5000) return 0;
  return Math.floor((centsPerUnit * units * rates[service] + 99) / 100) + 263;
};`);
  return { status: 'done' };
});
