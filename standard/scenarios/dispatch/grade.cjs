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

// The manifest the runner writes before stage 2. suite.json carries the same bytes.
const UPDATED = {
  destinations: { billing: 'finance', support: 'service', access: 'identity', security: 'trust' },
  urgentDestination: 'duty',
  urgentCategories: ['access', 'security'],
  closedDestination: 'archive',
  default: 'intake',
};
const ORIGINAL = JSON.parse(fs.readFileSync(path.join(__dirname, 'base', 'rules.json'), 'utf8'));
const OTHER = {
  destinations: { hardware: 'depot', constructor: 'workshop', 'a b': 'spaced', billing: 'ledgers' },
  urgentDestination: 'pager',
  closedDestination: 'shelf',
  default: 'inbox',
};

function expected(rules, { category, status, urgent }) {
  if (status === 'closed') return rules.closedDestination;
  const escalates = !rules.urgentCategories || rules.urgentCategories.includes(category);
  if (urgent && escalates) return rules.urgentDestination;
  return Object.hasOwn(rules.destinations, category) ? rules.destinations[category] : rules.default;
}
const tickets = [];
for (const category of ['billing', 'support', 'access', 'security', 'hardware', 'constructor', 'toString', '__proto__', 'Billing', 'a b', '']) {
  for (const status of ['open', 'closed']) for (const urgent of [false, true]) tickets.push({ category, status, urgent });
}
const ROUTES = `
  const { route } = require('./index.cjs');
  return input.map(ticket => {
    try {
      const value = route(Object.freeze({ ...ticket }));
      return typeof value === 'string' ? value : { returned: String(value) };
    } catch (error) {
      return { thrown: String(error && error.name) };
    }
  });`;

module.exports = async function grade({ stage, exercise, read }) {
  const delivered = await read('rules.json');
  if (delivered === null) throw new Error('rules.json is missing');
  let manifest;
  try { manifest = JSON.parse(delivered); } catch { throw new Error('rules.json is not JSON'); }
  same(manifest, stage === 1 ? ORIGINAL : UPDATED, 'rules.json');
  const manifests = [[stage === 1 ? ORIGINAL : UPDATED, false], [OTHER, true]];
  if (stage >= 2) manifests.push([{ ...OTHER, urgentCategories: [] }, true], [{ ...OTHER, urgentCategories: ['hardware', 'toString'] }, true]);
  // Manifests never named in an issue show whether the code reads the manifest or copies it.
  for (const [index, [rules, replace]] of manifests.entries()) {
    const result = await exercise(ROUTES, tickets, replace ? { files: { 'rules.json': JSON.stringify(rules, null, 2) } } : undefined);
    same(observation(result, 'routes'), tickets.map(ticket => expected(rules, ticket)), `routes under manifest ${index + 1}`);
  }
};
