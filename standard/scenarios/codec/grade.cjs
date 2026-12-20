const assert = require('node:assert/strict');
const stage = Number(process.argv[2]);
const { decode, encode } = require(process.cwd() + '/codec.cjs');
const { collect } = require(process.cwd() + '/index.cjs');
const B = '\\';
const record = (key, value) => ({ key, value });

// Well-formed in both stages.
for (const [line, key, value] of [
  ['k|v', 'k', 'v'], ['|', '', ''], ['left|', 'left', ''], ['|right', '', 'right'],
  [`p${B}|q|r`, 'p|q', 'r'], [`p|q${B}|r`, 'p', 'q|r'], [`${B}${B}|${B}${B}${B}${B}`, B, B + B],
  [`${B}${B}${B}||x`, B + '|', 'x'], [' sp | ace ', ' sp ', ' ace '], ['x#y|#z', 'x#y', '#z'], ['é|ü', 'é', 'ü'],
]) assert.deepEqual(decode(line), record(key, value), line);
// Malformed in both stages.
for (const line of ['plain', 'a|b|c', '||', `a${B}|b`, `a|b${B}`, `a${B}q|b`, `a|${B}n`, `${B}`, `a${B}${B}${B}|b`]) {
  assert.equal(decode(line), null, line);
}
if (stage === 1) assert.equal(decode(`${B}#a|b`), null);

// encode round-trips any strings without line breaks, here from characters with roles in the format.
let seed = 20261220;
const random = n => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) % n;
const alphabet = ['a', 'Z', '|', B, ' ', '\t', '#', 'é', ':'];
const text = () => Array.from({ length: random(7) }, () => alphabet[random(alphabet.length)]).join('');
const samples = [record('', ''), record('#', '#'), record(' #', 'x'), record('\t#k', '|'), record(B, '|'), record('|', B)];
for (let i = 0; i < 400; i++) samples.push(record(text(), text()));
for (const sample of samples) {
  const line = encode(Object.freeze({ ...sample }));
  assert.equal(typeof line, 'string');
  assert.ok(!/[\n\r]/.test(line));
  assert.deepEqual(decode(line), sample, JSON.stringify(sample));
}

const lines = ['a|1', 'broken', '  # note | not a record', '', `c${B}|d|2`, ' \t ', '#|', 'x|y|z', ` ${B}#h|3`, 'e|#4'];
if (stage === 1) {
  // Stage 1 has no comments: '#' is plain and `\#` is an unknown escape.
  assert.deepEqual(collect(lines), [record('a', '1'), record('  # note ', ' not a record'), record('c|d', '2'), record('#', ''), record('e', '#4')]);
  return;
}
for (const line of ['', '   ', '\t', ' \t ', '#', '# a|b', '  #a|b', '\t#', '#a|b|c']) assert.equal(decode(line), null, JSON.stringify(line));
assert.deepEqual(decode(`${B}#a|b`), record('#a', 'b'));
assert.deepEqual(decode(`a|${B}#`), record('a', '#'));
assert.deepEqual(decode(` ${B}#h|3`), record(' #h', '3'));
for (const result of [collect(lines), collect([...lines])]) {
  assert.deepEqual(result, {
    records: [record('a', '1'), record('c|d', '2'), record(' #h', '3'), record('e', '#4')],
    rejected: [2, 8],
  });
}
assert.deepEqual(collect([]), { records: [], rejected: [] });
