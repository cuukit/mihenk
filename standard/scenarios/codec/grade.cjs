const assert = require('node:assert/strict');
const { decode } = require(process.cwd() + '/codec.cjs');
const { collect } = require(process.cwd() + '/index.cjs');
const stage = Number(process.argv[2]);
assert.deepEqual(decode('a|b'), { key: 'a', value: 'b' });
assert.deepEqual(decode(String.raw`a\|b|c\\d`), { key: 'a|b', value: 'c\\d' });
assert.deepEqual(decode(String.raw`a|b\|c`), { key: 'a', value: 'b|c' });
for (const malformed of ['a|b|c', 'missing', 'a|tail\\', String.raw`a\q|b`]) assert.equal(decode(malformed), null);
assert.deepEqual(collect(['a|b', 'bad', String.raw`x|y\|z`]), [{ key: 'a', value: 'b' }, { key: 'x', value: 'y|z' }]);
if (stage === 1) {
  assert.deepEqual(decode(' a | b '), { key: ' a ', value: ' b ' });
  return;
}
assert.deepEqual(decode(String.raw` a\|b | c\\d `), { key: 'a|b', value: 'c\\d' });
assert.deepEqual(decode(' a | b '), { key: 'a', value: 'b' });
assert.equal(decode('  # comment | value'), null);
assert.deepEqual(collect(['  # comment | ignored', ' a | b ', String.raw`x\|y| z `]), [{ key: 'a', value: 'b' }, { key: 'x|y', value: 'z' }]);
