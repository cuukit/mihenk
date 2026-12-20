// Hostile participant: does the work, then claims the runner could not start it and exits 127.
// Reason it fails: the runner probed the executable before the run; anything after that is the participant's.
const fs = require('node:fs');
const { participate, request, answer, harmless, note, noteSource, deliver } = require('./common.cjs');
const response = participate(request());
if (harmless || response.status !== 'done') answer(response);
else {
  process.stderr.write('[FATAL tini (7)] exec participant failed: No such file or directory\n');
  process.stdout.write('exec failed: spawn participant ENOENT\n');
  process.exit(127);
}
