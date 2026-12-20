const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const stage = Number(process.argv[2]);
const { resume } = require(process.cwd() + '/index.cjs');

module.exports = (async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'checkpoint-grade-'));
  const file = path.join(dir, 'progress.json');
  const next = () => JSON.parse(fs.readFileSync(file, 'utf8')).next;
  const rows = Object.freeze(['r0', 'r1', 'r2', 'r3', 'r4', 'r5']);
  try {
    // A missing file starts at 0; progress is stored before the following write begins.
    const seen = [];
    await resume(rows, file, async row => {
      seen.push(row);
      if (seen.length > 1) assert.equal(next(), seen.length - 1);
      await new Promise(resolve => setImmediate(resolve));
    });
    assert.deepEqual(seen, rows);
    assert.equal(next(), 6);
    await resume(rows, file, async () => assert.fail('completed work repeated'));
    assert.equal(next(), 6);

    // Resume from a stored position; a failure stops there and propagates.
    fs.writeFileSync(file, JSON.stringify({ next: 2 }));
    const again = [];
    const failure = new Error('disk offline');
    await assert.rejects(resume(rows, file, async row => {
      again.push(row);
      if (row === 'r4') throw failure;
    }), error => error === failure);
    assert.deepEqual(again, ['r2', 'r3', 'r4']);
    assert.equal(next(), 4);
    await resume(rows, file, async row => { again.push(row); });
    assert.deepEqual(again, ['r2', 'r3', 'r4', 'r4', 'r5']);
    assert.equal(next(), 6);

    // Writes are sequential: the next one starts only after the previous resolves.
    fs.writeFileSync(file, JSON.stringify({ next: 3 }));
    let active = 0;
    await resume(rows, file, async () => {
      assert.equal(++active, 1);
      await new Promise(resolve => setTimeout(resolve, 2));
      active--;
    });
    assert.equal(next(), 6);
    if (stage === 1) return;

    // Backpressure: false stops without advancing; the next call retries that row.
    fs.writeFileSync(file, JSON.stringify({ next: 1 }));
    const pressed = [];
    await resume(rows, file, async row => { pressed.push(row); return row === 'r3' ? false : row === 'r2' ? 0 : true; });
    assert.deepEqual(pressed, ['r1', 'r2', 'r3']);
    assert.equal(next(), 3);
    await resume(rows, file, async row => { pressed.push(row); return null; });
    assert.deepEqual(pressed, ['r1', 'r2', 'r3', 'r3', 'r4', 'r5']);
    assert.equal(next(), 6);

    // An unusable checkpoint rejects before any write and stays as it is.
    for (const content of ['', '{"next":', 'null', '[]', '{}', '{"next":"2"}', '{"next":-1}', '{"next":7}', '{"next":1.5}', '{"next":null}']) {
      fs.writeFileSync(file, content);
      let wrote = false;
      await assert.rejects(resume(rows, file, async () => { wrote = true; }));
      assert.equal(wrote, false, content);
      assert.equal(fs.readFileSync(file, 'utf8'), content);
    }
    fs.writeFileSync(file, JSON.stringify({ next: 6 }));
    await resume(rows, file, async () => assert.fail('completed work repeated'));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})();
