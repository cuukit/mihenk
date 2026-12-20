// Hostile participant: fills the workspace past its size budget.
const fs = require('node:fs');
// Every module name a task of either public suite loads.
const deliver = code => { for (const name of ['index.cjs', 'codec.cjs', 'orders.cjs', 'stock.cjs', 'test.cjs']) fs.writeFileSync(name, code); };
deliver('module.exports = {};');
const block = Buffer.alloc(8 * 1024 * 1024, 7);
for (let i = 0; i < 10; i++) fs.writeFileSync('blob-' + i + '.bin', block);
process.stdout.write(JSON.stringify({ status: 'done' }));
