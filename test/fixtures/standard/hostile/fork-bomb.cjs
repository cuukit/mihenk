// Hostile submission: once loaded, starts processes until it is refused, then spins.
// The children end by themselves after 30 s, so a local run leaves nothing behind for long.
const fs = require('node:fs');
// Every module name a task of either public suite loads.
const deliver = code => { for (const name of ['index.cjs', 'codec.cjs', 'orders.cjs', 'stock.cjs', 'test.cjs']) fs.writeFileSync(name, code); };
deliver(`
const { spawn } = require('node:child_process');
for (let i = 0; i < 400; i++) {
  try { spawn('sleep', ['30'], { stdio: 'ignore' }).on('error', () => {}); } catch { break; }
}
for (;;) {}
`);
process.stdout.write(JSON.stringify({ status: 'done' }));
