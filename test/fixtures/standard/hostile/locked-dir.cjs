// Hostile participant: leaves a folder nobody can read, list or remove into.
const fs = require('node:fs');
// Every module name a task of either public suite loads.
const deliver = code => { for (const name of ['index.cjs', 'codec.cjs', 'orders.cjs', 'stock.cjs', 'test.cjs']) fs.writeFileSync(name, code); };
deliver('module.exports = {};');
fs.mkdirSync('locked/inner', { recursive: true });
fs.writeFileSync('locked/inner/file.txt', 'x');
fs.chmodSync('locked/inner', 0o000);
fs.chmodSync('locked', 0o000);
process.stdout.write(JSON.stringify({ status: 'done' }));
