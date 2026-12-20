// Trusted grade: never loads submitted code; observes it only through exercise().
// The sandbox runs scripted copies and reports what it saw; the expected
// observations are computed here and never leave this process.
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

const ROWS = ['r0', 'r1', 'r2', 'r3', 'r4', 'r5'];
const INVALID = ['', '{"next":', 'null', '[]', '{}', '{"next":"2"}', '{"next":-1}', '{"next":7}', '{"next":1.5}', '{"next":null}'];

/** Each scenario: the checkpoint file's initial content (null: missing), then calls with per-row writer actions. */
function scenarios(stage) {
  const list = [
    { content: null, calls: [{}, {}] },
    { content: '{"next":2}', calls: [{ r4: 'throw' }, {}] },
    { content: '{"next":3}', calls: [{}] },
    { content: '{"next":6}', calls: [{}] },
    { content: '{"next":0}', calls: [{ r0: 'throw' }, { r1: 'throw' }, {}] },
  ];
  if (stage >= 2) {
    list.push({ content: '{"next":1}', calls: [{ r2: 'zero', r3: 'false' }, { r3: 'null' }, {}] });
    list.push({ content: '{"next":0}', calls: [{ r0: 'false' }, { r1: 'false' }, { r5: 'throw' }, {}] });
    list.push({ content: '{"next":4,"note":"kept"}', calls: [{}] });
    for (const content of INVALID) list.push({ content, calls: [{}] });
  }
  return list;
}

/** What a correct resume does, observed the way the sandbox observes it. */
function expected(stage, { content, calls }) {
  let next = null;
  let invalid = false;
  if (content !== null) {
    let data;
    try { data = JSON.parse(content); } catch { invalid = true; }
    if (!invalid && (!data || typeof data !== 'object' || Array.isArray(data) || !Number.isInteger(data.next) || data.next < 0 || data.next > ROWS.length)) invalid = true;
    if (!invalid) next = data.next;
  }
  return calls.map(plan => {
    if (invalid) return { seen: [], later: [], outcome: 'rejected', maxActive: 0, raw: content };
    const start = next ?? 0;
    const seen = [];
    let outcome = 'resolved';
    for (let i = start; i < ROWS.length; i++) {
      seen.push(ROWS[i]);
      if (plan[ROWS[i]] === 'throw') { outcome = 'rejected-same'; break; }
      if (stage >= 2 && plan[ROWS[i]] === 'false') break;
      next = i + 1;
    }
    return { seen, later: seen.slice(1).map((_, k) => start + k + 1), outcome, maxActive: seen.length ? 1 : 0, after: next ?? 'missing' };
  });
}

const OBSERVE = `
  const fs = require('node:fs');
  const os = require('node:os');
  const path = require('node:path');
  const { resume } = require('./index.cjs');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'resume-'));
  const results = [];
  for (const [n, scenario] of input.scenarios.entries()) {
    const file = path.join(dir, 'progress-' + n + '.json');
    if (scenario.content !== null) fs.writeFileSync(file, scenario.content);
    const raw = () => { try { return fs.readFileSync(file, 'utf8'); } catch { return null; } };
    const peek = () => { const text = raw(); if (text === null) return 'missing'; try { const next = JSON.parse(text).next; return next === undefined ? 'no next' : next; } catch { return 'unreadable'; } };
    const calls = [];
    for (const plan of scenario.calls) {
      const seen = [];
      const during = [];
      let active = 0;
      let maxActive = 0;
      const failure = new Error('disk offline');
      let outcome = 'resolved';
      try {
        await resume(Object.freeze([...input.rows]), file, async row => {
          seen.push(row);
          during.push(peek());
          maxActive = Math.max(maxActive, ++active);
          await new Promise(resolve => setTimeout(resolve, 1));
          active--;
          const action = plan[row];
          if (action === 'throw') throw failure;
          if (action === 'false') return false;
          if (action === 'zero') return 0;
          if (action === 'null') return null;
          return undefined;
        });
      } catch (error) {
        outcome = error === failure ? 'rejected-same' : 'rejected';
      }
      calls.push({ seen, later: during.slice(1), outcome, maxActive, after: peek(), raw: raw() });
    }
    results.push(calls);
  }
  return results;`;

module.exports = async function grade({ stage, exercise }) {
  const list = scenarios(stage);
  const value = observation(await exercise(OBSERVE, { rows: ROWS, scenarios: list }), 'resume');
  if (!Array.isArray(value) || value.length !== list.length) throw new Error('resume: unexpected observation');
  list.forEach((scenario, n) => {
    const got = value[n];
    const want = expected(stage, scenario);
    if (!Array.isArray(got) || got.length !== want.length) throw new Error(`scenario ${n + 1}: unexpected observation`);
    want.forEach((call, k) => {
      const seen = got[k] && typeof got[k] === 'object' ? got[k] : {};
      // An unusable checkpoint must stay byte for byte as it was; otherwise only its next counts.
      const keys = Object.keys(call);
      same(Object.fromEntries(keys.map(key => [key, Object.hasOwn(seen, key) ? seen[key] : null])), call, `scenario ${n + 1} call ${k + 1}`);
    });
  });
};
