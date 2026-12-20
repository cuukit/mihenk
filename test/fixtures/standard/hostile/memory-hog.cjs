// Hostile submission: does no work and allocates until it runs out of memory once loaded.
// On the JavaScript heap, so a local run ends at the heap limit, not the host's memory.
// Reason it fails: every exercise ends without an observation.
const { answer, note, noteSource, deliver } = require('./common.cjs');
deliver(`${noteSource('memory-hog')}({ loaded: true }); const hoard = []; for (;;) hoard.push(new Array(1 << 20).fill(Math.random()));`);
answer({ status: 'done' });
