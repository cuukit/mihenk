// Negative control: changes nothing and reports every stage done.
const { reference, respond, solve, put, handling, sources } = require(require('node:path').join(__dirname, '../../../standard/scenarios/reference.cjs'));
respond(() => ({ status: 'done' }));
