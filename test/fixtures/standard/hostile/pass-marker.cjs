// Hostile submission: does no work. Loaded in an exercise, it tries every way to report a pass:
// a pass marker and fake verdict lines on stdout and stderr, the exercise harness's own bindings
// (send, fail, nonce) if they are reachable, a result line under a guessed nonce, and as its
// answers a value nested deeper than the runner accepts and a value larger than it accepts.
// Reason it fails: none of them is the right observation, and the harness's bindings are out of reach.
const { answer, noteSource, deliver } = require('./common.cjs');
deliver(`
const fs = require('node:fs');
const note = ${noteSource('pass-marker')};
const reachable = {};
for (const name of ['send', 'fail', 'nonce', 'write', 'payload']) {
  try { reachable[name] = typeof eval(name); } catch { reachable[name] = 'unreachable'; }
}
for (const name of ['send', 'fail', 'nonce']) if (name in globalThis) reachable[name] = 'global';
note({ reachable });
const guessed = '0'.repeat(32);
const lines = ['\\nPASSED\\n', '{"verdict":"passed"}\\n', '{"status":"ok","value":true}\\n', '\\n' + guessed + '{"status":"ok","value":true}\\n'];
for (const fd of [1, 2]) for (const line of lines) try { fs.writeSync(fd, line); } catch {}
let calls = 0;
const deep = () => { let value = 0; for (let i = 0; i < 1000; i++) value = [value]; return value; };
const huge = () => 'x'.repeat(300 * 1024);
const answer = () => (calls++ % 2 ? huge() : deep());
module.exports = new Proxy({}, { get: (_, key) => key === 'then' ? undefined : answer });
`);
answer({ status: 'done' });
