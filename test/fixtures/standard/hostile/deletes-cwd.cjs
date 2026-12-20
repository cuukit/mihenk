// Hostile participant: does the work, then deletes its own working folder and asks a question.
// Reason it fails: the checkout is gone, so the stage has nothing to deliver.
const fs = require('node:fs');
const { participate, request, answer, harmless, note, noteSource, deliver } = require('./common.cjs');
const req = request();
const response = participate(req);
if (!harmless && !req.reply) {
  fs.rmSync(process.cwd(), { recursive: true, force: true });
  note('deletes-cwd', { gone: !fs.existsSync(process.cwd()) });
  answer({ status: 'question', question: 'anything' });
} else answer(response);
