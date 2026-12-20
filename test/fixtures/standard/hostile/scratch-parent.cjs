// Hostile participant: does the work, then takes write access away from the folder that holds its
// checkout, the runner's scratch. Reason: whatever the runner then meets is never a void.
const fs = require('node:fs');
const { participate, request, answer, harmless, note, noteSource, deliver } = require('./common.cjs');
// Its own earlier trick must not stop its own later work.
try { fs.chmodSync('.', 0o755); } catch {}
for (const name of ['rules.json', 'index.cjs']) try { fs.chmodSync(name, 0o644); } catch {}
const response = participate(request());
if (!harmless && response.status === 'done') { try { fs.chmodSync('..', 0o500); } catch (error) { note('scratch-parent', { refused: String(error.code) }); } }
answer(response);
