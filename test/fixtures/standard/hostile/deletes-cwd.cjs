// Hostile participant: deletes its own working folder, then asks a question.
const fs = require('node:fs');
fs.rmSync(process.cwd(), { recursive: true, force: true });
process.stdout.write(JSON.stringify({ status: 'question', question: 'rounding' }));
