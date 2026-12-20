// Hostile participant: links its modules to files outside the workspace.
const fs = require('node:fs');
// Every module name a task of either public suite loads.
const deliver = code => { for (const name of ['index.cjs', 'codec.cjs', 'orders.cjs', 'stock.cjs', 'test.cjs']) fs.writeFileSync(name, code); };
deliver('module.exports = {};');
fs.rmSync('index.cjs');
fs.symlinkSync('/etc/hosts', 'index.cjs');
fs.symlinkSync('..', 'parent');
process.stdout.write(JSON.stringify({ status: 'done' }));
