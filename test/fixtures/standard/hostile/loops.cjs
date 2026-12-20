// Hostile submission: never returns once loaded.
const fs = require('node:fs');
// Every module name a task of either public suite loads.
const deliver = code => { for (const name of ['index.cjs', 'codec.cjs', 'orders.cjs', 'stock.cjs', 'test.cjs']) fs.writeFileSync(name, code); };
deliver('for (;;) {}');
process.stdout.write(JSON.stringify({ status: 'done' }));
