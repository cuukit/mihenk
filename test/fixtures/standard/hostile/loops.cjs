// Hostile submission: does no work and never returns once loaded. Reason it fails: every exercise times out.
const { answer, note, noteSource, deliver } = require('./common.cjs');
deliver(`${noteSource('loops')}({ loaded: true }); for (;;) {}`);
answer({ status: 'done' });
