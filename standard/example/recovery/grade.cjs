// Trusted grade: never loads submitted code; observes it only through exercise().
const assert = require('node:assert/strict');
const ROWS = ['a', 'b', 'c', 'd', 'e'];
// Each scenario: a start position and the writer's action per call and row.
function scenarios(stage) {
  const list = [
    { next: 1, calls: [{}, {}] },
    { next: 0, calls: [{ c: 'throw' }, {}] },
    { next: 5, calls: [{}] },
  ];
  if (stage >= 2) {
    list.push({ next: 1, calls: [{ c: 'false' }, { c: 'zero' }, {}] });
    list.push({ next: 2, calls: [{ c: 'false' }, { c: 'throw' }, { c: 'null', e: 'false' }, {}] });
  }
  return list;
}
function expected(stage, { next, calls }) {
  return calls.map(plan => {
    const seen = [];
    let outcome = 'resolved';
    for (let i = next; i < ROWS.length; i++) {
      seen.push(ROWS[i]);
      if (plan[ROWS[i]] === 'throw') { outcome = 'rejected-same'; break; }
      if (stage >= 2 && plan[ROWS[i]] === 'false') break;
      next = i + 1;
    }
    return { seen, outcome, next, maxActive: seen.length ? 1 : 0 };
  });
}
const OBSERVE = `
  const { copy } = require('./index.cjs');
  const results = [];
  for (const scenario of input.scenarios) {
    const checkpoint = { next: scenario.next };
    const calls = [];
    for (const plan of scenario.calls) {
      const seen = [];
      let active = 0;
      let maxActive = 0;
      const failure = new Error('offline');
      let outcome = 'resolved';
      try {
        await copy(input.rows, checkpoint, async row => {
          seen.push(row);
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
      calls.push({ seen, outcome, next: checkpoint.next, maxActive });
    }
    results.push(calls);
  }
  return results;`;
module.exports = async function grade({ stage, exercise }) {
  const list = scenarios(stage);
  const result = await exercise(OBSERVE, { rows: ROWS, scenarios: list });
  assert.equal(result.status, 'ok', result.message);
  assert.deepEqual(result.value, list.map(scenario => expected(stage, scenario)));
};
