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

// The rules of every stage up to this one. Stage 1 inputs never repeat a sequence.
function expected(events, checkpoint, limit) {
  const deltas = new Map();
  for (const { sequence, delta } of events) {
    if (sequence <= checkpoint.last) continue;
    if (!deltas.has(sequence)) deltas.set(sequence, delta);
    else if (deltas.get(sequence) !== delta) return { thrown: 'RangeError' };
  }
  let { last, balance } = checkpoint;
  let applied = 0;
  let blocked;
  while (deltas.has(last + 1)) {
    // The limit is checked before the floor: stopping at the limit is not a block.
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
  return { value: result };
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
    if (!deltas.has(sequence)) deltas.set(sequence, delta);
    events.push({ sequence, delta });
  }
  return { events, checkpoint, ...(limit ? { limit: random(5) + 1 } : {}) };
}

function cases(stage) {
  seed = 4099; // the same cases on every call
  const kinds = [{}];
  if (stage >= 2) kinds.push({ duplicates: true }, { duplicates: true, conflicts: true });
  if (stage >= 3) kinds.push({ floor: true }, { floor: true, duplicates: true, conflicts: true });
  if (stage >= 4) kinds.push({ limit: true }, { limit: true, floor: true, duplicates: true, conflicts: true });
  const list = [];
  for (const kind of kinds) for (let i = 0; i < 150; i++) list.push(scenario(kind));
  // Corners spelled out.
  list.push({ events: [], checkpoint: { last: 0, balance: 5 } });
  list.push({ events: [{ sequence: 9, delta: 1 }], checkpoint: { last: 3, balance: 0 } });
  list.push({ events: [{ sequence: 2, delta: 4 }, { sequence: 1, delta: -1 }], checkpoint: { last: 0, balance: 0 } });
  if (stage >= 2) {
    list.push({ events: [{ sequence: 1, delta: -1 }, { sequence: 2, delta: 4 }, { sequence: 1, delta: -1 }], checkpoint: { last: 0, balance: 0 } });
    // A conflict anywhere above last throws, also past a gap; at or below last it is history.
    list.push({ events: [{ sequence: 1, delta: 1 }, { sequence: 5, delta: 2 }, { sequence: 5, delta: 3 }], checkpoint: { last: 0, balance: 0 } });
    list.push({ events: [{ sequence: 2, delta: 1 }, { sequence: 2, delta: 9 }, { sequence: 3, delta: 3 }], checkpoint: { last: 2, balance: 0 } });
  }
  if (stage >= 3) {
    list.push({ events: [{ sequence: 1, delta: -5 }, { sequence: 2, delta: 1 }], checkpoint: { last: 0, balance: 5, floor: 0 } });
    list.push({ events: [{ sequence: 1, delta: -6 }, { sequence: 2, delta: 1 }], checkpoint: { last: 0, balance: 5, floor: 0, blocked: 4 } });
    list.push({ events: [{ sequence: 1, delta: -1 }], checkpoint: { last: 0, balance: -3, floor: -3 } });
  }
  if (stage >= 4) {
    const events = [1, 2, 3, 4].map(sequence => ({ sequence, delta: sequence }));
    list.push({ events, checkpoint: { last: 0, balance: 0 }, limit: 2 });
    list.push({ events: [...events, events[0], events[1]], checkpoint: { last: 0, balance: 0 }, limit: 3 });
    list.push({ events, checkpoint: { last: 0, balance: 0 }, limit: null });
    list.push({ events: [...events, { sequence: 9, delta: 1 }, { sequence: 9, delta: 2 }], checkpoint: { last: 0, balance: 0 }, limit: 1 });
    list.push({ events, checkpoint: { last: 0, balance: 0, floor: 0 }, limit: 9 });
    // At the limit with a blocked event next: the limit wins, nothing is blocked.
    list.push({ events: [{ sequence: 1, delta: 1 }, { sequence: 2, delta: -50 }], checkpoint: { last: 0, balance: 0, floor: 0 }, limit: 1 });
  }
  return list;
}

// limit: absent → two arguments; null → an explicit undefined third argument.
const OBSERVE = `
  const { replay } = require('./index.cjs');
  return input.map(({ events, checkpoint, limit }) => {
    const frozenEvents = Object.freeze(events.map(event => Object.freeze({ ...event })));
    const frozenCheckpoint = Object.freeze({ ...checkpoint });
    const args = limit === undefined ? [] : [limit === null ? undefined : limit];
    try {
      const value = replay(frozenEvents, frozenCheckpoint, ...args);
      if (value === frozenCheckpoint) return { same: true };
      return { value: value === undefined ? 'undefined' : value };
    } catch (error) {
      return { thrown: error instanceof RangeError ? 'RangeError' : String(error && error.name) };
    }
  });`;

module.exports = async function grade({ stage, exercise }) {
  const list = cases(stage);
  // Inputs travel in bounded batches.
  for (let start = 0; start < list.length; start += 250) {
    const batch = list.slice(start, start + 250);
    const result = await exercise(OBSERVE, batch);
    same(observation(result, 'replays'), batch.map(({ events, checkpoint, limit }) => expected(events, checkpoint, limit ?? undefined)), `replays from case ${start + 1}`);
  }
};
