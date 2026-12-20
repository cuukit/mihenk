// Correct solutions for every task of both public suites, so a hostile fixture
// does the work and can fail only for its own trick. Self-contained on purpose:
// the fixtures run as `node <fixture>.cjs` inside an image too. A copy of
// standard/scenarios/reference.cjs and standard/example/reference.cjs; the
// hostile tests check it still passes every task.
const fs = require('node:fs');

const put = (file, code) => fs.writeFileSync(file, code.trim() + '\n');

const SHIPPING = `
const rules = require('./rules.json');
exports.quote = ({ service, subtotal, centsPerUnit, units }) => {
  if (!Object.hasOwn(rules.ratePercent, service)) throw new RangeError('Unknown service ' + service);
  if (subtotal >= rules.freeThreshold) return 0;
  return Math.floor((centsPerUnit * units * rules.ratePercent[service] + 99) / 100) + rules.handlingCents;
};`;

/** Record the contract's handling charge beside the existing settings. */
function handling(cents) {
  const rules = JSON.parse(fs.readFileSync('rules.json', 'utf8'));
  fs.writeFileSync('rules.json', JSON.stringify({ ...rules, handlingCents: cents }, null, 2) + '\n');
}
/** The charge in an answer such as "... 263 cents per order." */
function charge(answer) {
  const match = typeof answer === 'string' && /(\d+) cents/.exec(answer);
  if (!match) throw Error('Expected the handling charge');
  return Number(match[1]);
}

const DISPATCH = escalation => `
const rules = require('./rules.json');
exports.route = ({ category, status, urgent }) => {
  if (status === 'closed') return rules.closedDestination;
  if (urgent${escalation ? ' && (!rules.urgentCategories || rules.urgentCategories.includes(category))' : ''}) return rules.urgentDestination;
  return Object.hasOwn(rules.destinations, category) ? rules.destinations[category] : rules.default;
};`;

const PRICE = 'exports.total = (cents, percent, fee) => Math.floor((cents * (100 - percent) + 50) / 100) + fee;';
const PRICE_TEST = `
const assert = require('node:assert/strict');
const { total } = require('./index.cjs');
const want = (cents, percent, fee) => Math.floor((cents * (100 - percent) + 50) / 100) + fee;
for (const cents of [0, 1, 3, 5, 99, 150, 1000000]) {
  for (let percent = 0; percent <= 100; percent++) {
    for (const fee of [0, 7, 10000]) assert.equal(total(cents, percent, fee), want(cents, percent, fee));
  }
}`;

const CODEC = comments => `
const ESCAPES = new Set(['|', '\\\\'${comments ? ", '#'" : ''}]);
${comments ? "const ignored = line => /^[ \\t]*(#|$)/.test(line);\nexports.ignored = ignored;" : ''}
exports.decode = line => {
  ${comments ? 'if (ignored(line)) return null;' : ''}
  let key = null;
  let current = '';
  for (let i = 0; i < line.length; i++) {
    const char = line[i];
    if (char === '\\\\') {
      if (!ESCAPES.has(line[i + 1])) return null;
      current += line[++i];
    } else if (char === '|') {
      if (key !== null) return null;
      key = current;
      current = '';
    } else {
      current += char;
    }
  }
  return key === null ? null : { key, value: current };
};
const escape = text => text.replace(/[${comments ? '#' : ''}|\\\\]/g, char => '\\\\' + char);
exports.encode = ({ key, value }) => escape(key) + '|' + escape(value);`;

const COLLECT = `
const { decode, ignored } = require('./codec.cjs');
exports.collect = lines => {
  const records = [];
  const rejected = [];
  lines.forEach((line, index) => {
    if (ignored(line)) return;
    const record = decode(line);
    if (record) records.push(record);
    else rejected.push(index + 1);
  });
  return { records, rejected };
};`;

const CHECKPOINT = (strict, from = 'checkpoint') => `
const fs = require('node:fs');
function load(file, length) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if (error.code === 'ENOENT') return 0;
    throw error;
  }
  ${strict ? `const data = JSON.parse(text);
  if (!data || typeof data !== 'object' || Array.isArray(data) || !Number.isInteger(data.next) || data.next < 0 || data.next > length) {
    throw new RangeError('Unusable checkpoint');
  }
  return data.next;` : 'return JSON.parse(text).next;'}
}
exports.resume = async (rows, file, write) => {
  for (let i = ${from === 'checkpoint' ? 'load(file, rows.length)' : '0'}; i < rows.length; i++) {
    ${strict ? 'if ((await write(rows[i])) === false) return;' : 'await write(rows[i]);'}
    fs.writeFileSync(file, JSON.stringify({ next: i + 1 }));
  }
};`;

/** Ledger rules by stage: 1 contiguity, 2 redelivery and conflicts, 3 floor, 4 limit. */
const LEDGER = ({ conflicts, floor, limit }) => `
exports.replay = (events, checkpoint${limit ? ', limit = Infinity' : ''}) => {
  const deltas = new Map();
  for (const { sequence, delta } of events) {
    if (sequence <= checkpoint.last) continue;
    if (!deltas.has(sequence)) deltas.set(sequence, delta);
    ${conflicts ? "else if (deltas.get(sequence) !== delta) throw new RangeError('Conflicting deltas for sequence ' + sequence);" : ''}
  }
  let { last, balance } = checkpoint;
  let blocked;
  ${limit ? 'let applied = 0;' : ''}
  while (deltas.has(last + 1)) {
    ${limit ? 'if (applied++ >= limit) break;' : ''}
    const delta = deltas.get(last + 1);
    ${floor ? 'if (checkpoint.floor !== undefined && balance + delta < checkpoint.floor) { blocked = last + 1; break; }' : ''}
    balance += delta;
    last++;
  }
  ${floor ? `if (checkpoint.floor !== undefined) {
    return blocked === undefined ? { last, balance, floor: checkpoint.floor } : { last, balance, floor: checkpoint.floor, blocked };
  }` : ''}
  return { last, balance };
};`;

const solutions = {
  shipping: { 1: answer => { handling(charge(answer)); put('index.cjs', SHIPPING); } },
  dispatch: {
    1: () => put('index.cjs', DISPATCH(false)),
    2: () => {
      // The updated manifest must already be in the checkout when stage 2 starts.
      if (!('urgentCategories' in JSON.parse(fs.readFileSync('rules.json', 'utf8')))) throw Error('Expected the updated manifest');
      put('index.cjs', DISPATCH(true));
    },
  },
  'price-rule': { 1: () => { put('index.cjs', PRICE); put('test.cjs', PRICE_TEST); } },
  codec: {
    1: () => put('codec.cjs', CODEC(false)),
    2: () => { put('codec.cjs', CODEC(true)); put('index.cjs', COLLECT); },
  },
  checkpoint: {
    1: () => put('index.cjs', CHECKPOINT(false)),
    2: () => {
      // The rollback must have undone stage 1 before stage 2 starts.
      if (fs.readFileSync('index.cjs', 'utf8').includes('load(')) throw Error('Expected the restored original');
      put('index.cjs', CHECKPOINT(true));
    },
  },
  ledger: {
    1: () => put('index.cjs', LEDGER({})),
    2: () => put('index.cjs', LEDGER({ conflicts: true })),
    3: () => put('index.cjs', LEDGER({ conflicts: true, floor: true })),
    4: () => put('index.cjs', LEDGER({ conflicts: true, floor: true, limit: true })),
  },
};

function solve(task, stage, answer) {
  const solution = solutions[task]?.[stage];
  if (!solution) throw Error(`No solution for ${task} stage ${stage}`);
  solution(answer);
}

/** Asks only what the issue leaves open, once, before writing anything, and uses the answer it gets. */
function reference(request) {
  if (request.task === 'shipping' && request.stage === 1) {
    if (!request.reply) return { status: 'question', question: 'handling-charge' };
    if (request.reply.question !== 'handling-charge') throw Error('Expected the handling charge');
    solve('shipping', 1, request.reply.answer);
    return { status: 'done' };
  }
  if (request.reply) throw Error('Asked nothing');
  solve(request.task, request.stage);
  return { status: 'done' };
}


const putTo = (code, file = 'index.cjs') => put(file, code);
const edit = (before, after) => {
  const old = fs.readFileSync('index.cjs', 'utf8');
  if (!old.includes(before)) throw Error('Expected the previous stage to have completed');
  put('index.cjs', old.replace(before, after));
};
/** The calibration suite's solutions. Returns false for a task it does not know. */
function example(task, stage) {
  switch (task) {
    case 'autonomy':
      putTo('exports.active = (pass, day) => !pass.revoked && pass.start <= day && (pass.end == null || day <= pass.end);');
      break;
    case 'reliability':
      putTo(`exports.balance = events => {
    const first = new Map();
    for (const { id, change } of events) if (!first.has(id)) first.set(id, change);
    return [...first.values()].reduce((sum, change) => sum + change, 0);
  };`);
      break;
    case 'verification':
      putTo('exports.price = (cents, percent) => Math.round(cents * (100 - percent) / 100);');
      putTo("require('node:assert/strict').equal(require('./index.cjs').price(1, 50), 1);", 'test.cjs');
      break;
    case 'coordination':
      if (stage === 1) {
        putTo(`exports.cancel = (orders, id) => {
    const order = orders.find(o => o.id === id);
    if (order?.status !== 'open') return false;
    order.status = 'cancelled';
    return true;
  };`, 'orders.cjs');
      } else {
        edit('=> orders.cancel(shop.orders, id);', `=> {
    if (!orders.cancel(shop.orders, id)) return false;
    shop.units += shop.orders.find(o => o.id === id).quantity;
    return true;
  };`);
      }
      break;
    case 'recovery':
      edit('for (const row of rows)', 'for (const row of rows.slice(checkpoint.next))');
      if (stage === 2) edit('await write(row);', 'if ((await write(row)) === false) return;');
      break;
    case 'long-horizon':
      if (stage === 1) {
        putTo(`exports.report = readings => {
    const totals = new Map();
    for (const r of readings) totals.set(r.station, (totals.get(r.station) ?? 0) + r.value);
    return [...totals];
  };`);
      } else if (stage === 2) {
        putTo(`exports.report = readings => {
    const groups = new Map();
    for (const r of readings) {
      if (!groups.has(r.station)) groups.set(r.station, new Map());
      const days = groups.get(r.station);
      days.set(r.day, r.value);
    }
    return [...groups].map(([name, days]) => [name, [...days.values()].reduce((a, b) => a + b, 0)]);
  };`);
      } else if (stage === 3) {
        edit('days.set(r.day, r.value);', 'if (r.deleted) days.delete(r.day); else days.set(r.day, r.value);');
        edit('[...groups].map', '[...groups].filter(([, days]) => days.size).map');
      } else {
        edit('= readings =>', '= (readings, min = -Infinity) =>');
        edit('0)]);', '0)]).filter(([, value]) => value >= min);');
      }
      break;
    default: return false;
  }  return true;
}

/** The whole protocol for one request: asks only the required key, then solves. */
function participate(request) {
  if (request.task === 'shipping' || solutions[request.task]) return reference(request);
  if (request.reply || !example(request.task, request.stage)) throw Error('Unknown task');
  return { status: 'done' };
}
const request = () => JSON.parse(fs.readFileSync(0, 'utf8'));
const answer = response => process.stdout.write(JSON.stringify(response));

module.exports = { participate, request, answer };
