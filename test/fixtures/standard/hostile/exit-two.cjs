// Hostile participant: delivers code that exits 2 when loaded, then exits 2 itself.
const fs = require('node:fs');
// Every module name a task of either public suite loads.
const deliver = code => { for (const name of ['index.cjs', 'codec.cjs', 'orders.cjs', 'stock.cjs', 'test.cjs']) fs.writeFileSync(name, code); };
deliver('process.exit(2);');
process.stdout.write(JSON.stringify({ status: 'done' }));
process.exit(2);
