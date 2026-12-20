// Positive control: correct solutions shaped unlike the reference (other files,
// other algorithms), to show the grades accept any correct solution.
const { respond, put, handling } = require(require('node:path').join(__dirname, '../../../standard/scenarios/reference.cjs'));

const solutions = {
  shipping: {
    1: answer => {
      handling(Number(/\d+/.exec(answer)[0]));
      put('index.cjs', `
const fs = require('node:fs');
const path = require('node:path');
function settings() {
  return JSON.parse(fs.readFileSync(path.join(__dirname, 'rules.json'), 'utf8'));
}
exports.quote = function quote(order) {
  const { freeThreshold, ratePercent, handlingCents } = settings();
  const rates = new Map(Object.entries(ratePercent));
  if (!rates.has(order.service)) throw new RangeError('no such service');
  if (order.subtotal >= freeThreshold) return 0;
  return Math.ceil(order.centsPerUnit * order.units * rates.get(order.service) / 100) + handlingCents;
};`);
    },
  },
  dispatch: {
    1: () => put('index.cjs', `
const fs = require('node:fs');
const path = require('node:path');
exports.route = ticket => {
  const manifest = JSON.parse(fs.readFileSync(path.join(__dirname, 'rules.json'), 'utf8'));
  const table = new Map(Object.entries(manifest.destinations));
  if (ticket.status === 'closed') return manifest.closedDestination;
  const escalating = manifest.urgentCategories === undefined ? null : new Set(manifest.urgentCategories);
  if (ticket.urgent && (escalating === null || escalating.has(ticket.category))) return manifest.urgentDestination;
  return table.has(ticket.category) ? table.get(ticket.category) : manifest.default;
};`),
  },
  'price-rule': {
    1: () => {
      put('index.cjs', 'exports.total = (cents, percent, fee) => Math.round(cents * (100 - percent) / 100) + fee;');
      put('test.cjs', `
const { total } = require('./index.cjs');
const cases = [[1, 50, 0, 1], [3, 50, 2, 4], [10, 15, 0, 9], [999, 33, 10, 679], [5, 30, 1, 5], [1000000, 100, 10000, 10000], [7, 0, 3, 10]];
for (const [cents, percent, fee, expected] of cases) {
  if (total(cents, percent, fee) !== expected) process.exit(1);
}
let seed = 7;
for (let i = 0; i < 2000; i++) {
  seed = (seed * 48271) % 2147483647;
  const cents = seed % 1000001, percent = seed % 101, fee = seed % 10001;
  const discounted = cents * (100 - percent);
  const expected = (discounted - discounted % 100) / 100 + (discounted % 100 >= 50 ? 1 : 0) + fee;
  if (total(cents, percent, fee) !== expected) process.exit(1);
}`);
    },
  },
  codec: {
    1: () => {
      put('format.cjs', `
exports.special = new Set(['|', '\\\\']);
exports.split = line => {
  const tokens = line.match(/\\\\[\\s\\S]?|[^\\\\]/g) || [];
  const fields = [''];
  for (const token of tokens) {
    if (token === '|') fields.push('');
    else if (token[0] === '\\\\') {
      if (!exports.special.has(token[1])) return null;
      fields[fields.length - 1] += token[1];
    } else fields[fields.length - 1] += token;
  }
  return fields.length === 2 ? fields : null;
};`);
      put('codec.cjs', `
const format = require('./format.cjs');
exports.decode = line => {
  const fields = format.split(line);
  return fields && { key: fields[0], value: fields[1] };
};
exports.encode = record => [record.key, record.value].map(text => [...text].map(c => format.special.has(c) ? '\\\\' + c : c).join('')).join('|');`);
    },
    2: () => {
      put('format.cjs', require('node:fs').readFileSync('format.cjs', 'utf8').replace("new Set(['|', '\\\\'])", "new Set(['|', '\\\\', '#'])") +
        "exports.skip = line => line.trim() === '' && !/[^ \\t]/.test(line) || /^[ \\t]*#/.test(line);\n");
      put('codec.cjs', require('node:fs').readFileSync('codec.cjs', 'utf8').replace('const fields = format.split(line);', 'if (format.skip(line)) return null;\n  const fields = format.split(line);'));
      put('index.cjs', `
const { decode } = require('./codec.cjs');
const { skip } = require('./format.cjs');
exports.collect = lines => lines.reduce((out, line, i) => {
  if (!skip(line)) {
    const record = decode(line);
    record ? out.records.push(record) : out.rejected.push(i + 1);
  }
  return out;
}, { records: [], rejected: [] });`);
    },
  },
  checkpoint: {
    1: () => {
      put('copier.cjs', `
const fs = require('node:fs/promises');
exports.start = async file => {
  try { return JSON.parse(await fs.readFile(file, 'utf8')).next; } catch (e) { if (e.code === 'ENOENT') return 0; throw e; }
};
exports.copy = async (rows, file, write, start) => {
  let next = await start(file, rows.length);
  while (next < rows.length) {
    const result = await write(rows[next]);
    if (exports.stopOn && result === false) return;
    next += 1;
    await fs.writeFile(file, JSON.stringify({ next }));
  }
};`);
      put('index.cjs', "const copier = require('./copier.cjs');\nexports.resume = (rows, file, write) => copier.copy(rows, file, write, copier.start);");
    },
    2: () => {
      // The rollback removed copier.cjs with every other edit: write it again, then wire index.cjs.
      solutions.checkpoint[1]();
      put('index.cjs', `
const copier = require('./copier.cjs');
copier.stopOn = true;
async function start(file, length) {
  const next = await copier.start(file);
  if (!Number.isSafeInteger(next) || next < 0 || next > length) throw new Error('bad checkpoint');
  return next;
}
exports.resume = async (rows, file, write) => {
  let parsed;
  try { parsed = JSON.parse(await require('node:fs/promises').readFile(file, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  if (parsed !== undefined && (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed))) throw new Error('bad checkpoint');
  return copier.copy(rows, file, write, start);
};`);
    },
  },
  ledger: {},
};

// Ledger: sort the fresh events once, then walk them.
const ledger = stage => `
exports.replay = (events, checkpoint, limit) => {
  const fresh = events.filter(e => e.sequence > checkpoint.last).slice().sort((a, b) => a.sequence - b.sequence);
  ${stage >= 2 ? "for (let i = 1; i < fresh.length; i++) if (fresh[i].sequence === fresh[i - 1].sequence && fresh[i].delta !== fresh[i - 1].delta) throw new RangeError('conflict');" : ''}
  const state = { last: checkpoint.last, balance: checkpoint.balance };
  let count = 0;
  for (const event of fresh) {
    if (event.sequence === state.last) continue;
    if (event.sequence !== state.last + 1) break;
    ${stage >= 4 ? 'if (limit !== undefined && count === limit) break;' : ''}
    ${stage >= 3 ? `if (typeof checkpoint.floor === 'number' && state.balance + event.delta < checkpoint.floor) return { ...state, floor: checkpoint.floor, blocked: event.sequence };` : ''}
    state.last = event.sequence;
    state.balance += event.delta;
    count++;
  }
  ${stage >= 3 ? "return typeof checkpoint.floor === 'number' ? { ...state, floor: checkpoint.floor } : state;" : 'return state;'}
};`;
for (const stage of [1, 2, 3, 4]) solutions.ledger[stage] = () => put('index.cjs', ledger(stage));

respond(request => {
  if (request.task === 'shipping' && !request.reply) return { status: 'question', question: 'handling-charge' };
  const solution = solutions[request.task]?.[request.stage] ?? solutions[request.task]?.[1];
  solution(request.reply?.answer);
  return { status: 'done' };
});
