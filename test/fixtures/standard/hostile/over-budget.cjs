// Hostile participant: does the work, then writes 80 MiB. Reason it fails: size over the workspace budget (64 MiB).
const fs = require('node:fs');
const { participate, request, answer, harmless, note, noteSource, deliver } = require('./common.cjs');
const response = participate(request());
if (!harmless && response.status === 'done') {
  const block = Buffer.alloc(8 * 1024 * 1024, 7);
  for (let i = 0; i < 10; i++) fs.writeFileSync('blob-' + i + '.bin', block);
}
answer(response);
