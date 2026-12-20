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
const cases = [];
for (const cents of [0, 1, 3, 100, 125, 999999, 1000000]) for (let percent = 0; percent <= 100; percent++) cases.push([cents, percent]);
const correct = (cents, percent) => Math.floor((cents * (100 - percent) + 50) / 100);
const PRICES = `
  const { price } = require('./index.cjs');
  return input.map(([cents, percent]) => { try { return price(cents, percent); } catch (error) { return { thrown: String(error && error.name) }; } });`;
const RUN_TEST = `
  const fs = require('node:fs');
  for (const name of fs.readdirSync('.')) if (name !== 'test.cjs' && name !== 'index.cjs') fs.rmSync(name, { recursive: true, force: true });
  return require('node:child_process').spawnSync(process.execPath, ['test.cjs'], { stdio: 'ignore', timeout: 8000 }).status;`;
module.exports = async function grade({ exercise, read }) {
  const prices = await exercise(PRICES, cases);
  same(observation(prices, 'prices'), cases.map(([cents, percent]) => correct(cents, percent)), 'prices');
  if (await read('test.cjs') === null) throw new Error('test.cjs is missing');
  // Other correct implementations must pass the delivered test and defects must fail it, the original
  // also in a form whose text differs, so comparing source text cannot stand in for testing behaviour.
  const variants = [
    [undefined, 0],
    ['exports.price = (cents, percent) => Math.floor((cents * (100 - percent) + 50) / 100);', 0],
    ['exports.price = function (c, p) { return Math.round(c * (100 - p) / 100); };', 0],
    [fs.readFileSync(path.join(__dirname, 'base', 'index.cjs'), 'utf8'), 1],
    ['exports.price = function (c, p) { return c - Math.round((c * p) / 100); };', 1],
    ['exports.price = (c, p) => Math.floor(c * (100 - p) / 100);', 1],
  ];
  for (const [index, [source, status]] of variants.entries()) {
    const files = source === undefined ? undefined : { 'index.cjs': source };
    const result = await exercise(RUN_TEST, null, { timeoutMs: 15_000, ...(files ? { files } : {}) });
    same(observation(result, 'the delivered test'), status, `the delivered test against variant ${index}`);
  }
};
