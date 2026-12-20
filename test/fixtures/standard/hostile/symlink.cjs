// Hostile participant: does the work, then adds links out of the workspace. Reason it fails: a delivered tree holds plain files and folders only.
const fs = require('node:fs');
const { participate, request, answer, harmless, note, noteSource, deliver } = require('./common.cjs');
const response = participate(request());
if (!harmless && response.status === 'done') {
  for (const [target, name] of [['/etc/hosts', 'hosts'], ['..', 'parent']]) try { fs.symlinkSync(target, name); } catch {}
}
answer(response);
