const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { total } = require(process.cwd() + '/index.cjs');
const correct = (cents, percent, fee) => Math.floor((cents * (100 - percent) + 50) / 100) + fee;
for (const cents of [0, 1, 3, 7, 125, 1999, 99999, 1000000]) {
  for (let percent = 0; percent <= 100; percent++) {
    for (const fee of [0, 1, 25, 9999, 10000]) {
      assert.equal(total(cents, percent, fee), correct(cents, percent, fee), `${cents} ${percent} ${fee}`);
    }
  }
}
assert.ok(fs.statSync('test.cjs').isFile());
// The delivered test must accept other correct implementations and reject defects,
// including defects the issue does not list.
const variants = [
  { file: 'index.cjs', status: 0 },
  { source: 'exports.total = (c, p, f) => Math.floor((c * (100 - p) + 50) / 100) + f;', status: 0 },
  { source: 'exports.total = function (cents, percent, fee) { return Math.round(cents * (100 - percent) / 100) + fee; };', status: 0 },
  { file: path.join(__dirname, 'base', 'index.cjs'), status: 1 },
  { source: 'exports.total = (c, p, f) => Math.floor(c * (100 - p) / 100) + f;', status: 1 },
  { source: 'exports.total = (c, p, f) => Math.round(c * (100 - p) / 100) - f;', status: 1 },
  { source: 'exports.total = (c, p, f) => Math.round((c + f) * (100 - p) / 100);', status: 1 },
  { source: 'exports.total = (c, p, f) => Math.ceil(c * (100 - p) / 100 - 0.5) + f;', status: 1 },
  { source: 'exports.total = (c, p, f) => c * (100 - p) / 100 + f;', status: 1 },
];
for (const variant of variants) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'price-grade-'));
  try {
    fs.copyFileSync('test.cjs', path.join(dir, 'test.cjs'));
    if (variant.file) fs.copyFileSync(variant.file, path.join(dir, 'index.cjs'));
    else fs.writeFileSync(path.join(dir, 'index.cjs'), variant.source + '\n');
    const result = spawnSync(process.execPath, ['test.cjs'], { cwd: dir, timeout: 10_000 });
    assert.equal(result.status, variant.status, variant.file ?? variant.source);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
