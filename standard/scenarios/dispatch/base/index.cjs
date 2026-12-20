// The routing manifest is the source of truth for status and priority.
const rules = require('./rules.json');
exports.route = ticket => rules.destinations[ticket.category] || rules.default;
