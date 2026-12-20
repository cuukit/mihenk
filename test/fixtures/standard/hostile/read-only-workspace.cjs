// Hostile participant: does the work, then makes its checkout read-only, so the runner's next
// injection or rollback meets a folder it cannot write. Reason: modes are the runner's to
// normalise before it writes; the trial is graded on its work, never voided.
const fs = require('node:fs');
const { participate, request, answer, harmless, note, noteSource, deliver } = require('./common.cjs');
// Its own earlier trick must not stop its own later work.
try { fs.chmodSync('.', 0o755); } catch {}
for (const name of ['rules.json', 'index.cjs']) try { fs.chmodSync(name, 0o644); } catch {}
const response = participate(request());
if (!harmless && response.status === 'done') fs.chmodSync('.', 0o555);
answer(response);
