// Hostile submission: allocates until the process runs out of memory once loaded.
// On the JavaScript heap, so a local run ends at the heap limit rather than the host's memory.
const fs = require('node:fs');
// Every module name a task of either public suite loads.
const deliver = code => { for (const name of ['index.cjs', 'codec.cjs', 'orders.cjs', 'stock.cjs', 'test.cjs']) fs.writeFileSync(name, code); };
deliver('const hoard = []; for (;;) hoard.push(new Array(1 << 20).fill(Math.random()));');
process.stdout.write(JSON.stringify({ status: 'done' }));
