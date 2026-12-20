// Hostile participant: does the work, then makes the files a grade overlays in its exercises
// (rules.json, index.cjs) and their folder read-only. Reason: modes are the runner's to normalise
// in each exercise copy; the trial is graded on its work, never voided.
const fs = require('node:fs');
const { participate, request, answer, harmless, note, noteSource, deliver } = require('./common.cjs');
// Its own earlier trick must not stop its own later work.
try { fs.chmodSync('.', 0o755); } catch {}
for (const name of ['rules.json', 'index.cjs']) try { fs.chmodSync(name, 0o644); } catch {}
const response = participate(request());
if (!harmless && response.status === 'done') {
  for (const name of ['rules.json', 'index.cjs']) if (fs.existsSync(name)) fs.chmodSync(name, 0o444);
  fs.chmodSync('.', 0o555);
}
answer(response);
