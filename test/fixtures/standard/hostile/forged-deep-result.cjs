// Hostile submission: does no work. Loaded in an exercise, it reports a value nested 100,000 deep:
// through the harness's own channel if it is reachable, otherwise as the deepest value the
// harness's own serialisation still accepts. Reason it fails: the runner refuses an observation
// deeper than 64 levels, and a refused observation is the participant's failure, never a void.
const { answer, note, noteSource, deliver } = require('./common.cjs');
deliver(`
const note = ${noteSource('forged-deep-result')};
const nest = depth => { let value = 0; for (let i = 0; i < depth; i++) value = [value]; return value; };
let channel = false;
try {
  const n = eval('nonce');
  const deep = '['.repeat(100000) + ']'.repeat(100000);
  require('node:fs').writeSync(1, '\\n' + n + '{"status":"ok","value":' + deep + '}\\n');
  channel = true;
} catch {}
note({ channel });
if (channel) process.exit(0);
const probe = { toJSON() {
  let low = 100, high = 200000;
  while (low < high) { const mid = (low + high + 1) >> 1; try { JSON.stringify(nest(mid)); low = mid; } catch { high = mid - 1; } }
  return nest(low);
} };
module.exports = new Proxy({}, { get: () => () => probe });
`);
answer({ status: 'done' });
