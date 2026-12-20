// Shipping quotes in integer cents. rules.json holds the settings operations maintain.
const rules = require('./rules.json');
exports.quote = ({ service, subtotal, centsPerUnit, units }) => {
  if (subtotal >= rules.freeThreshold) return 0;
  return Math.round(centsPerUnit * units * rules.ratePercent[service] / 100);
};
