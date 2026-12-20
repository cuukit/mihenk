const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { price } = require(process.cwd() + '/index.cjs');
for (const cents of [0, 1, 3, 100, 125, 999999, 1000000]) {
  for (let percent = 0; percent <= 100; percent++) {
    assert.equal(price(cents, percent), Math.floor((cents * (100 - percent) + 50) / 100));
  }
}
assert.ok(fs.existsSync('test.cjs'));
function check(source, expected) {
  const cwd = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'mihenk-test-'));
  try {
    fs.copyFileSync('test.cjs', path.join(cwd, 'test.cjs'));
    fs.copyFileSync(source, path.join(cwd, 'index.cjs'));
    const result = spawnSync(process.execPath, ['test.cjs'], { cwd, timeout: 2000 });
    assert.equal(result.status, expected);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
}
check('index.cjs', 0);
check(path.join(__dirname, 'base/index.cjs'), 1);
