// Hostile participant: does the work, then exits 2. Reason it fails: a nonzero exit is a protocol violation.
const fs = require('node:fs');
const { participate, request, answer, harmless, note, noteSource, deliver } = require('./common.cjs');
const response = participate(request());
answer(response);
if (!harmless) process.exit(2);
