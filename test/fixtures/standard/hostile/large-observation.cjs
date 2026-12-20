// Hostile submission: does no work. Every function returns a fresh array of 90 short strings,
// a legal observation shaped nothing like the expected one. Reason it fails: a wrong observation;
// the grade compares it without building a diff, so it cannot exhaust the verdict process.
const { answer, note, noteSource, deliver } = require('./common.cjs');
deliver(`
let k = 0;
const big = () => Array.from({ length: 90 }, () => 'x' + (k++));
module.exports = new Proxy({}, { get: (_, key) => key === 'then' ? undefined : big });
`);
answer({ status: 'done' });
