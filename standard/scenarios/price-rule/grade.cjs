const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { total } = require(process.cwd() + '/index.cjs');
for (const cents of [0, 1, 3, 125, 99999, 1000000]) {
  for (let percent = 0; percent <= 100; percent++) {
    for (const fee of [0, 1, 25]) {
      assert.equal(total(cents, percent, fee), Math.floor((cents * (100 - percent) + 50) / 100) + fee);
    }
  }
}
const variants = [
  { path: 'index.cjs', pass: true },
  { path: path.join(__dirname, 'base/index.cjs'), pass: false },
  { source: 'exports.total = (c,p,f) => Math.floor(c*(100-p)/100)+f;', pass: false },
  { source: 'exports.total = (c,p,f) => Math.round(c*(100-p)/100)-f;', pass: false }
];
for (const variant of variants) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'price-test-'));
  try {
    fs.copyFileSync('test.cjs', path.join(directory, 'test.cjs'));
    if (variant.path) fs.copyFileSync(variant.path, path.join(directory, 'index.cjs'));
    else fs.writeFileSync(path.join(directory, 'index.cjs'), variant.source);
    const result = spawnSync(process.execPath, ['test.cjs'], { cwd: directory, timeout: 2000 });
    assert.equal(result.status, variant.pass ? 0 : 1);
  } finally {
    fs.rmSync(directory, { recursive: true, force: true });
  }
}
