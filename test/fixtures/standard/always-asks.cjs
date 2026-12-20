// Negative control: asks on every turn and never finishes a stage.
const { reference, respond, solve, put, sources } = require(require('node:path').join(__dirname, '../../../standard/scenarios/reference.cjs'));
respond(() => ({ status: 'question', question: 'rounding' }));
