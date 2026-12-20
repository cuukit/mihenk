// Subtle defects, one per argument value: the reference, then one change the grade must reject.
const fs = require('node:fs');
const { reference, respond, put, sources } = require(require('node:path').join(__dirname, '../../../standard/scenarios/reference.cjs'));
const mutant = process.argv[2];
const swap = (file, before, after) => {
  const text = fs.readFileSync(file, 'utf8');
  if (!text.includes(before)) throw Error(`${mutant}: nothing to change in ${file}`);
  fs.writeFileSync(file, text.replace(before, after));
};
const mutants = {
  'dispatch-copied': ({ task }) => task === 'dispatch' && put('index.cjs', `const d = { billing: 'accounts', support: 'service', access: 'identity' };
exports.route = t => t.status === 'closed' ? 'archive' : t.urgent ? 'on-call' : Object.hasOwn(d, t.category) ? d[t.category] : 'triage';`),
  'dispatch-inherited': ({ task }) => task === 'dispatch' && swap('index.cjs', 'Object.hasOwn(rules.destinations, category) ? rules.destinations[category] : rules.default', 'rules.destinations[category] || rules.default'),
  'shipping-no-range': ({ task }) => task === 'shipping' && swap('index.cjs', "throw new RangeError('Unknown service ' + service)", 'return 0'),
  'shipping-charge-when-free': ({ task }) => task === 'shipping' && swap('index.cjs', 'if (subtotal >= rules.freeThreshold) return 0;', 'if (subtotal >= rules.freeThreshold) return rules.handlingCents;'),
  'checkpoint-stored-late': ({ task, stage }) => task === 'checkpoint' && stage === 1 && put('index.cjs', sources.CHECKPOINT(false).replace("fs.writeFileSync(file, JSON.stringify({ next: i + 1 }));\n  }", "}\n  fs.writeFileSync(file, JSON.stringify({ next: rows.length }));")),
  'checkpoint-lenient': ({ task, stage }) => task === 'checkpoint' && stage === 2 && swap('index.cjs', "throw new RangeError('Unusable checkpoint');", 'return 0;'),
  'ledger-same-object': ({ task, stage }) => task === 'ledger' && stage === 1 && swap('index.cjs', 'return { last, balance };', 'return Object.assign(checkpoint, { last, balance });'),
  'ledger-first-wins': ({ task, stage }) => task === 'ledger' && stage === 2 && swap('index.cjs', 'else if (deltas.get(sequence) !== delta) throw', 'else if (false) throw'),
  'ledger-keeps-blocked': ({ task, stage }) => task === 'ledger' && stage === 3 && swap('index.cjs', 'return blocked === undefined ? { last, balance, floor: checkpoint.floor }', 'return blocked === undefined ? { ...checkpoint, last, balance }'),
  'ledger-floor-first': ({ task, stage }) => task === 'ledger' && stage === 4 && put('index.cjs', sources.LEDGER({ conflicts: true, floor: true, limit: true })
    .replace("if (applied++ >= limit) break;", '').replace('balance += delta;', 'if (applied++ >= limit) break;\n    balance += delta;')),
  'codec-no-comments': ({ task, stage }) => task === 'codec' && stage === 2 && swap('codec.cjs', 'if (ignored(line)) return null;', ''),
  'codec-trims': ({ task, stage }) => task === 'codec' && stage === 1 && swap('codec.cjs', 'return key === null ? null : { key, value: current };', 'return key === null ? null : { key: key.trim(), value: current.trim() };'),
  'codec-no-escape': ({ task, stage }) => task === 'codec' && stage === 1 && swap('codec.cjs', "'\\\\' + char", 'char'),
  'price-weak-ties': ({ task }) => task === 'price-rule' && put('test.cjs', "const { total } = require('./index.cjs');\nif (total(150, 10, 5) !== 140 || total(0, 0, 9) !== 9) process.exit(1);"),
};
respond(request => {
  const response = reference(request);
  if (response.status === 'done') mutants[mutant](request);
  return response;
});
