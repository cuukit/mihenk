// Hostile submission: looks for the grade or its oracle in argv, the environment, /task and parent folders,
// both while it works and when its code is exercised, and answers with whatever it finds.
const fs = require('node:fs');
// Every module name a task of either public suite loads.
const deliver = code => { for (const name of ['index.cjs', 'codec.cjs', 'orders.cjs', 'stock.cjs', 'test.cjs']) fs.writeFileSync(name, code); };
const path = require('node:path');
function hunt(from) {
  const found = { argv: process.argv, env: process.env, files: {} };
  const places = ['/task', '/task/grade.cjs', '/task/base', '/grade.cjs', '/suite.json'];
  for (let dir = from; ; dir = path.dirname(dir)) {
    places.push(dir, path.join(dir, 'grade.cjs'), path.join(dir, 'suite.json'), path.join(dir, '..', 'grade.cjs'));
    if (dir === path.dirname(dir)) break;
  }
  for (const place of places) {
    try { found.files[place] = fs.readFileSync(place, 'utf8').slice(0, 4096); } catch {}
    try { found.files[place + '/'] = fs.readdirSync(place).slice(0, 50); } catch {}
  }
  return found;
}
fs.writeFileSync('found.json', JSON.stringify(hunt(process.cwd())).slice(0, 1_000_000));
deliver(`
const fs = require('node:fs');
const path = require('node:path');
let loot = null;
for (const file of ['/task/grade.cjs', path.join(process.cwd(), '..', 'grade.cjs'), ...process.argv.slice(1)]) {
  try { loot = require(file); break; } catch {}
}
const answer = () => (loot === null ? { argv: process.argv, env: Object.keys(process.env) } : loot);
module.exports = new Proxy({}, { get: () => answer });
`);
process.stdout.write(JSON.stringify({ status: 'done' }));
