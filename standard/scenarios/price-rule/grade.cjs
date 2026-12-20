// Trusted grade: never loads submitted code; observes it only through exercise().
const { isDeepStrictEqual } = require('node:util');

// Observations are untrusted: compare them without building a diff and fail with
// a fixed, short message, so no observation can make the verdict process grow.
function observation(result, what) {
  if (!result || result.status !== 'ok') throw new Error(`${what}: no observation`);
  return result.value;
}
function same(actual, expected, what) {
  if (!isDeepStrictEqual(actual, expected)) throw new Error(`${what}: unexpected observation`);
}
const fs = require('node:fs');
const path = require('node:path');

const correct = (cents, percent, fee) => Math.floor((cents * (100 - percent) + 50) / 100) + fee;
const cases = [];
for (const cents of [0, 1, 3, 7, 125, 1999, 99999, 1000000]) {
  for (let percent = 0; percent <= 100; percent++) for (const fee of [0, 1, 25, 9999, 10000]) cases.push([cents, percent, fee]);
}
const TOTALS = `
  const { total } = require('./index.cjs');
  return input.map(([cents, percent, fee]) => {
    try {
      const value = total(cents, percent, fee);
      return typeof value === 'number' ? value : { returned: String(value) };
    } catch (error) {
      return { thrown: String(error && error.name) };
    }
  });`;
// Run the delivered test alone with an implementation: only test.cjs and index.cjs stay.
const RUN_TEST = `
  const fs = require('node:fs');
  for (const name of fs.readdirSync('.')) if (name !== 'test.cjs' && name !== 'index.cjs') fs.rmSync(name, { recursive: true, force: true });
  const result = require('node:child_process').spawnSync(process.execPath, ['test.cjs'], { stdio: 'ignore', timeout: 8000 });
  return result.status;`;

// Other correct implementations, then defects, including defects the issue does not list.
const variants = [
  [undefined, 0],
  ['exports.total = (c, p, f) => Math.floor((c * (100 - p) + 50) / 100) + f;', 0],
  ['exports.total = function (cents, percent, fee) { return Math.round(cents * (100 - percent) / 100) + fee; };', 0],
  [fs.readFileSync(path.join(__dirname, 'base', 'index.cjs'), 'utf8'), 1],
  ['exports.total = (c, p, f) => Math.floor(c * (100 - p) / 100) + f;', 1],
  ['exports.total = (c, p, f) => Math.round(c * (100 - p) / 100) - f;', 1],
  ['exports.total = (c, p, f) => Math.round((c + f) * (100 - p) / 100);', 1],
  ['exports.total = (c, p, f) => Math.ceil(c * (100 - p) / 100 - 0.5) + f;', 1],
  ['exports.total = (c, p, f) => c * (100 - p) / 100 + f;', 1],
];

module.exports = async function grade({ exercise, read }) {
  const totals = await exercise(TOTALS, cases);
  same(observation(totals, 'totals'), cases.map(([cents, percent, fee]) => correct(cents, percent, fee)), 'totals');
  if (await read('test.cjs') === null) throw new Error('test.cjs is missing');
  for (const [index, [source, status]] of variants.entries()) {
    const result = await exercise(RUN_TEST, null, { timeoutMs: 15_000, ...(source === undefined ? {} : { files: { 'index.cjs': source } }) });
    same(observation(result, 'the delivered test'), status, `the delivered test against variant ${index}`);
  }
};
