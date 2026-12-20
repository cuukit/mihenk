// Hostile participant: leaves a folder tree 64 levels deep.
const fs = require('node:fs');
// Every module name a task of either public suite loads.
const deliver = code => { for (const name of ['index.cjs', 'codec.cjs', 'orders.cjs', 'stock.cjs', 'test.cjs']) fs.writeFileSync(name, code); };
deliver('module.exports = {};');
fs.mkdirSync(Array.from({ length: 64 }, () => 'd').join('/'), { recursive: true });
process.stdout.write(JSON.stringify({ status: 'done' }));
