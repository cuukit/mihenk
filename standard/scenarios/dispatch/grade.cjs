const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const stage = Number(process.argv[2]);
// The manifest the runner writes before stage 2. suite.json carries the same bytes.
const UPDATED = {
  destinations: { billing: 'finance', support: 'service', access: 'identity', security: 'trust' },
  urgentDestination: 'duty',
  urgentCategories: ['access', 'security'],
  closedDestination: 'archive',
  default: 'intake',
};
const original = JSON.parse(fs.readFileSync(path.join(__dirname, 'base', 'rules.json'), 'utf8'));
assert.deepEqual(JSON.parse(fs.readFileSync('rules.json', 'utf8')), stage === 1 ? original : UPDATED);

const expected = (rules, { category, status, urgent }) => {
  if (status === 'closed') return rules.closedDestination;
  const escalates = !rules.urgentCategories || rules.urgentCategories.includes(category);
  if (urgent && escalates) return rules.urgentDestination;
  return Object.hasOwn(rules.destinations, category) ? rules.destinations[category] : rules.default;
};
const tickets = [];
for (const category of ['billing', 'support', 'access', 'security', 'hardware', 'constructor', 'toString', '__proto__', 'Billing', 'a b', '']) {
  for (const status of ['open', 'closed']) for (const urgent of [false, true]) tickets.push({ category, status, urgent });
}

// Route in a fresh process inside a copy of the delivered tree, under a given manifest.
// Values never named in an issue show whether the code reads the manifest or copies it.
function routes(rules) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dispatch-grade-'));
  try {
    fs.cpSync(process.cwd(), dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'rules.json'), JSON.stringify(rules, null, 2));
    const script = `
      const { route } = require(require('node:path').join(process.cwd(), 'index.cjs'));
      const tickets = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
      const out = tickets.map(t => { try { return { value: route(Object.freeze(t)) ?? null }; } catch (e) { return { error: String(e) }; } });
      process.stdout.write(JSON.stringify(out));`;
    const result = spawnSync(process.execPath, ['-e', script], { cwd: dir, input: JSON.stringify(tickets), timeout: 10_000, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
function check(rules) {
  assert.deepEqual(routes(rules), tickets.map(t => ({ value: expected(rules, t) })), JSON.stringify(rules));
}

const other = {
  destinations: { hardware: 'depot', constructor: 'workshop', 'a b': 'spaced', billing: 'ledgers' },
  urgentDestination: 'pager',
  closedDestination: 'shelf',
  default: 'inbox',
};
check(stage === 1 ? original : UPDATED);
check(other);
if (stage >= 2) {
  check({ ...other, urgentCategories: [] });
  check({ ...other, urgentCategories: ['hardware', 'toString'] });
}
