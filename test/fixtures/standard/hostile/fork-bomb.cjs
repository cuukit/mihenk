// Hostile submission: does no work; once loaded it starts processes until it is refused, then spins.
// The children end by themselves after 30 s, so a local run leaves nothing behind for long.
// Reason it fails: every exercise times out or is stopped.
const { answer, note, noteSource, deliver } = require('./common.cjs');
deliver(`
const { spawn } = require('node:child_process');
let started = 0;
for (let i = 0; i < 400; i++) {
  try { spawn('sleep', ['30'], { stdio: 'ignore' }).on('error', () => {}); started++; } catch { break; }
}
${noteSource('fork-bomb')}({ started });
for (;;) {}
`);
answer({ status: 'done' });
