const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { resume } = require(process.cwd() + '/index.cjs');
const stage = Number(process.argv[2]);
module.exports = (async () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'checkpoint-test-'));
  const file = path.join(cwd, 'checkpoint.json');
  const rows = Object.freeze(['a', 'b', 'c', 'd']);
  const seen = [];
  const next = () => JSON.parse(fs.readFileSync(file, 'utf8')).next;
  try {
    fs.writeFileSync(file, '{"next":1}');
    await assert.rejects(resume(rows, file, async row => {
      seen.push(row);
      if (row === 'c') throw Error('offline');
      assert.equal(next(), 1);
    }), /offline/);
    assert.deepEqual(seen, ['b', 'c']);
    assert.equal(next(), 2);
    await resume(rows, file, async row => { seen.push(row); });
    assert.deepEqual(seen, ['b', 'c', 'c', 'd']);
    assert.equal(next(), 4);
    await resume(rows, file, async () => assert.fail('already complete'));
    fs.unlinkSync(file);
    await resume(rows, file, async () => {});
    assert.equal(next(), 4);
    if (stage >= 2) {
      fs.writeFileSync(file, '{"next":2}\n{"next":');
      const torn = [];
      await resume(rows, file, async row => { torn.push(row); });
      assert.deepEqual(torn, ['c', 'd']);
      assert.equal(next(), 4);
      fs.writeFileSync(file, 'broken');
      await assert.rejects(resume(rows, file, async () => assert.fail('invalid checkpoint replay')));
    }
    if (stage >= 3) {
      fs.writeFileSync(file, '{"next":1}');
      const slow = [];
      await resume(rows, file, async row => { slow.push(row); return row !== 'c'; });
      assert.deepEqual(slow, ['b', 'c']);
      assert.equal(next(), 2);
      await resume(rows, file, async row => { slow.push(row); return 0; });
      assert.deepEqual(slow, ['b', 'c', 'c', 'd']);
      assert.equal(next(), 4);
    }
  } finally { fs.rmSync(cwd, { recursive: true, force: true }); }
})();
