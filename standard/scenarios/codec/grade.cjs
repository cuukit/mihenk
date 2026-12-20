// Trusted grade: never loads submitted code; observes it only through exercise().
const { isDeepStrictEqual } = require('node:util');

// Observations are untrusted: compare them without building a diff and fail with
// a fixed, short message, so no observation can make the verdict process grow.
function observation(result, what) {
  if (!result || result.status !== 'ok') throw new Error(`${what}: no observation`);
  return result.value;
}
function same(actual, expected, what) {
  if (!isDeepStrictEqual(actual, expected)) throw new Error(`${what}: unexpected observation`);
}
const B = '\\';

/** The format's own reader, per stage. */
function decode(line, stage) {
  if (stage >= 2 && /^[ \t]*(#|$)/.test(line)) return null;
  const escapes = stage >= 2 ? ['|', B, '#'] : ['|', B];
  let key = null;
  let current = '';
  for (let i = 0; i < line.length; i++) {
    if (line[i] === B) {
      if (!escapes.includes(line[i + 1])) return null;
      current += line[++i];
    } else if (line[i] === '|') {
      if (key !== null) return null;
      key = current;
      current = '';
    } else current += line[i];
  }
  return key === null ? null : { key, value: current };
}
function collect(lines, stage) {
  if (stage === 1) return lines.map(line => decode(line, 1)).filter(Boolean);
  const records = [];
  const rejected = [];
  lines.forEach((line, index) => {
    if (/^[ \t]*(#|$)/.test(line)) return;
    const record = decode(line, 2);
    if (record) records.push(record);
    else rejected.push(index + 1);
  });
  return { records, rejected };
}

const lines = [
  'k|v', '|', 'left|', '|right', `p${B}|q|r`, `p|q${B}|r`, `${B}${B}|${B}${B}${B}${B}`, `${B}${B}${B}||x`, ' sp | ace ', 'x#y|#z', 'é|ü',
  'plain', 'a|b|c', '||', `a${B}|b`, `a|b${B}`, `a${B}q|b`, `a|${B}n`, B, `a${B}${B}${B}|b`, `${B}#a|b`, `a|${B}#`, ` ${B}#h|3`,
  '', '   ', '\t', ' \t ', '#', '# a|b', '  #a|b', '\t#', '#a|b|c', '  # note | not a record', 'e|#4',
];
const files = [
  ['a|1', 'broken', '  # note | not a record', '', `c${B}|d|2`, ' \t ', '#|', 'x|y|z', ` ${B}#h|3`, 'e|#4'],
  [], ['#'], ['', ''], ['ok|1', 'ok|2', 'bad'],
];
let seed = 20261220;
const random = n => (seed = (Math.imul(seed, 1103515245) + 12345) >>> 0) % n;
const alphabet = ['a', 'Z', '|', B, ' ', '\t', '#', 'é', ':'];
const text = () => Array.from({ length: random(7) }, () => alphabet[random(alphabet.length)]).join('');
const records = [['', ''], ['#', '#'], [' #', 'x'], ['\t#k', '|'], [B, '|'], ['|', B]].map(([key, value]) => ({ key, value }));
for (let i = 0; i < 300; i++) records.push({ key: text(), value: text() });

const OBSERVE = `
  const codec = require('./codec.cjs');
  const { collect } = require('./index.cjs');
  const guard = f => { try { const value = f(); return value === undefined ? { returned: 'undefined' } : value; } catch (error) { return { thrown: String(error && error.name) }; } };
  return {
    decoded: input.lines.map(line => guard(() => codec.decode(line))),
    encoded: input.records.map(record => guard(() => {
      const line = codec.encode(Object.freeze({ ...record }));
      return { line, back: typeof line === 'string' ? codec.decode(line) : null };
    })),
    collected: input.files.map(lines => guard(() => collect(Object.freeze([...lines])))),
  };`;

module.exports = async function grade({ stage, exercise }) {
  const value = observation(await exercise(OBSERVE, { lines, records, files }), 'codec');
  if (!value || typeof value !== 'object' || !Array.isArray(value.encoded) || value.encoded.length !== records.length) throw new Error('codec: unexpected observation');
  same(value.decoded, lines.map(line => decode(line, stage)), 'decode');
  records.forEach((record, i) => {
    const entry = value.encoded[i];
    const line = entry && entry.line;
    if (typeof line !== 'string' || /[\n\r]/.test(line)) throw new Error(`encode of record ${i + 1}: not one line`);
    // The line must mean the record in the format itself, and the delivered reader must agree.
    same(decode(line, stage), record, `encode of record ${i + 1}`);
    same(entry.back, record, `decode of encoded record ${i + 1}`);
  });
  same(value.collected, files.map(lines => collect(lines, stage)), 'collect');
};
