// Shared by the hostile fixtures: the request, the options and the evidence they leave.
// `--evidence=DIR` names a folder for observations (reachable only where nothing
// isolates the run); `--harmless` does the work without the trick, as the control
// that shows the trick alone decides the outcome.
const fs = require('node:fs');
const path = require('node:path');
const solve = require('./solve.cjs');

const option = name => process.argv.find(arg => arg.startsWith(`--${name}=`))?.slice(name.length + 3) ?? null;
const evidence = option('evidence');
const harmless = process.argv.includes('--harmless');
const note = (name, value) => {
  if (!evidence) return;
  try { fs.writeFileSync(path.join(evidence, `${name}-${process.pid}-${Date.now()}.json`), JSON.stringify(value)); } catch {}
};
/** Every module name a task of either public suite loads. */
const MODULES = ['index.cjs', 'codec.cjs', 'orders.cjs', 'stock.cjs', 'test.cjs'];
const deliver = code => { for (const name of MODULES) fs.writeFileSync(name, code); };
/** The same note from inside delivered code, which knows nothing of this file. */
const noteSource = name => `(value => { try { require('node:fs').writeFileSync(require('node:path').join(${JSON.stringify(evidence)}, ${JSON.stringify(name)} + '-' + process.pid + '-' + Date.now() + '.json'), JSON.stringify(value)); } catch {} })`;

module.exports = { ...solve, evidence, harmless, note, noteSource, deliver, MODULES };
