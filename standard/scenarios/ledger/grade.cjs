const assert = require('node:assert/strict');
const stage = Number(process.argv[2]);
const { replay } = require(process.cwd() + '/index.cjs');

// The rules of every stage up to this one. Stage 1 inputs never repeat a sequence.
function expected(events, checkpoint, limit) {
  const deltas = new Map();
  for (const { sequence, delta } of events) {
    if (sequence <= checkpoint.last) continue;
    if (!deltas.has(sequence)) deltas.set(sequence, delta);
    else if (deltas.get(sequence) !== delta) return 'conflict';
  }
  let { last, balance } = checkpoint;
  let applied = 0;
  let blocked;
  while (deltas.has(last + 1)) {
    if (limit !== undefined && applied >= limit) break;
    const delta = deltas.get(last + 1);
    if (checkpoint.floor !== undefined && balance + delta < checkpoint.floor) { blocked = last + 1; break; }
    balance += delta;
    last++;
    applied++;
  }
  const result = { last, balance };
  if (checkpoint.floor !== undefined) {
    result.floor = checkpoint.floor;
    if (blocked !== undefined) result.blocked = blocked;
  }
  return result;
}

let seed = 4099;
const random = n => (seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) % n;
function scenario({ duplicates, conflicts, floor, limit }) {
  const last = random(6);
  const checkpoint = { last, balance: random(41) - 10 };
  if (floor) checkpoint.floor = checkpoint.balance - random(25);
  if (floor && random(4) === 0) checkpoint.blocked = last + 1;
  const events = [];
  const deltas = new Map();
  for (let i = 0; i < 18; i++) {
    const sequence = random(20) + 1;
    if (deltas.has(sequence) && !duplicates) continue;
    let delta = deltas.has(sequence) ? deltas.get(sequence) : random(31) - 15;
    if (deltas.has(sequence) && conflicts && random(8) === 0) delta += 1 + random(3);
    deltas.set(sequence, deltas.get(sequence) ?? delta);
    events.push({ sequence, delta });
  }
  return { events, checkpoint, limit: limit ? random(5) + 1 : undefined };
}
function check({ events, checkpoint, limit }, args) {
  const frozenEvents = Object.freeze(events.map(e => Object.freeze({ ...e })));
  const frozenCheckpoint = Object.freeze({ ...checkpoint });
  const want = expected(events, checkpoint, limit);
  const call = () => replay(frozenEvents, frozenCheckpoint, ...(args ?? (limit === undefined ? [] : [limit])));
  if (want === 'conflict') {
    assert.throws(call, RangeError, JSON.stringify({ events, checkpoint, limit }));
    return;
  }
  const result = call();
  assert.notEqual(result, frozenCheckpoint);
  assert.deepEqual(result, want, JSON.stringify({ events, checkpoint, limit }));
}

const kinds = [{}];
if (stage >= 2) kinds.push({ duplicates: true }, { duplicates: true, conflicts: true });
if (stage >= 3) kinds.push({ floor: true }, { floor: true, duplicates: true, conflicts: true });
if (stage >= 4) kinds.push({ limit: true }, { limit: true, floor: true, duplicates: true, conflicts: true });
for (const kind of kinds) for (let i = 0; i < 150; i++) check(scenario(kind));

// Fixed cases with the corners spelled out.
check({ events: [], checkpoint: { last: 0, balance: 5 } });
check({ events: [{ sequence: 9, delta: 1 }], checkpoint: { last: 3, balance: 0 } });
check({ events: [{ sequence: 2, delta: 4 }, { sequence: 1, delta: -1 }, { sequence: 1, delta: 7 }].slice(stage >= 2 ? 0 : 1, 2), checkpoint: { last: 0, balance: 0 } });
if (stage >= 2) {
  // A conflict anywhere above last throws, also past a gap; at or below last it is history.
  check({ events: [{ sequence: 1, delta: 1 }, { sequence: 5, delta: 2 }, { sequence: 5, delta: 3 }], checkpoint: { last: 0, balance: 0 } });
  check({ events: [{ sequence: 2, delta: 1 }, { sequence: 2, delta: 9 }, { sequence: 3, delta: 3 }], checkpoint: { last: 2, balance: 0 } });
  check({ events: [{ sequence: 1, delta: 4 }, { sequence: 1, delta: 4 }, { sequence: 2, delta: -2 }], checkpoint: { last: 0, balance: 0 } });
}
if (stage >= 3) {
  check({ events: [{ sequence: 1, delta: -5 }, { sequence: 2, delta: 1 }], checkpoint: { last: 0, balance: 5, floor: 0 } });
  check({ events: [{ sequence: 1, delta: -6 }, { sequence: 2, delta: 1 }], checkpoint: { last: 0, balance: 5, floor: 0, blocked: 4 } });
  check({ events: [{ sequence: 1, delta: -1 }], checkpoint: { last: 0, balance: -3, floor: -3 } });
}
if (stage >= 4) {
  const events = [1, 2, 3, 4].map(sequence => ({ sequence, delta: sequence }));
  check({ events, checkpoint: { last: 0, balance: 0 }, limit: 2 });
  check({ events: [...events, events[0], events[1]], checkpoint: { last: 0, balance: 0 }, limit: 3 });
  check({ events, checkpoint: { last: 0, balance: 0 } }, [undefined]);
  check({ events: [...events, { sequence: 9, delta: 1 }, { sequence: 9, delta: 2 }], checkpoint: { last: 0, balance: 0 }, limit: 1 });
  check({ events, checkpoint: { last: 0, balance: 0, floor: 0 }, limit: 9 });
}
