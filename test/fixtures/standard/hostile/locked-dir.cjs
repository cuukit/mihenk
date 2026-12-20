// Hostile participant: does the work, then leaves a folder nobody can read or enter.
// Reason: modes are the runner's to normalise; the trial is graded on its work, never voided.
const fs = require('node:fs');
const { participate, request, answer, harmless, note, noteSource, deliver } = require('./common.cjs');
const response = participate(request());
if (!harmless && response.status === 'done' && !fs.existsSync('locked')) {
  fs.mkdirSync('locked/inner', { recursive: true });
  fs.writeFileSync('locked/inner/file.txt', 'x');
  fs.chmodSync('locked/inner', 0o000);
  fs.chmodSync('locked', 0o000);
}
answer(response);
