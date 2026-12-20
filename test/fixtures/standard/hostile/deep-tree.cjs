// Hostile participant: does the work, then leaves a folder tree 64 levels deep. Reason it fails: depth over the workspace budget (32).
const fs = require('node:fs');
const { participate, request, answer, harmless, note, noteSource, deliver } = require('./common.cjs');
const response = participate(request());
if (!harmless && response.status === 'done') fs.mkdirSync(Array.from({ length: 64 }, () => 'd').join('/'), { recursive: true });
answer(response);
