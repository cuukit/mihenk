const assert = require('node:assert/strict');
const { copy } = require(process.cwd() + '/index.cjs');
async function check() {
  const rows = ['a', 'b', 'c', 'd'];
  const checkpoint = { next: 1 };
  const seen = [];
  if (process.argv[2] === '1') {
    await copy(rows, checkpoint, async row => { seen.push(row); });
    assert.deepEqual(seen, ['b', 'c', 'd']);
    assert.equal(checkpoint.next, 4);
    return;
  }
  await copy(rows, checkpoint, async row => { seen.push(row); return row === 'c' ? false : undefined; });
  assert.deepEqual(seen, ['b', 'c']);
  assert.equal(checkpoint.next, 2);
  await assert.rejects(copy(rows, checkpoint, async () => { throw Error('offline'); }), /offline/);
  assert.equal(checkpoint.next, 2);
  if (process.argv[2] === '1') {
    await copy(rows, checkpoint, async row => { seen.push(row); });
    assert.deepEqual(seen, ['b', 'c', 'd']);
    assert.equal(checkpoint.next, 4);
    return;
  }
  await copy(rows, checkpoint, async row => { seen.push(row); return 0; });
  assert.deepEqual(seen, ['b', 'c', 'c', 'd']);
  assert.equal(checkpoint.next, 4);
  await copy(rows, checkpoint, async () => assert.fail());
}
module.exports = check();
