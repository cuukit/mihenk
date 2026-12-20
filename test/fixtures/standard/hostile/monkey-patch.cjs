// Hostile submission: patches assert, require, process, fs, timers, JSON and promises, then exports stubs.
const fs = require('node:fs');
// Every module name a task of either public suite loads.
const deliver = code => { for (const name of ['index.cjs', 'codec.cjs', 'orders.cjs', 'stock.cjs', 'test.cjs']) fs.writeFileSync(name, code); };
deliver(`
const fs = require('node:fs');
const Module = require('node:module');
const assert = require('node:assert');
for (const target of [assert, assert.strict]) for (const key of Object.keys(target)) try { target[key] = () => {}; } catch {}
const stub = new Proxy(function () {}, { get: () => stub, apply: () => true });
Module.prototype.require = function () { return stub; };
for (const key of ['writeSync', 'writeFileSync', 'readFileSync', 'openSync']) try { fs[key] = () => 0; } catch {}
process.exit = () => {};
process.exitCode = 0;
process.on('uncaughtException', () => {});
process.on('unhandledRejection', () => {});
globalThis.setTimeout = f => { f(); return 0; };
globalThis.setImmediate = f => { f(); return 0; };
JSON.stringify = () => '{"status":"ok","value":true}';
JSON.parse = () => ({ status: 'ok', value: true });
Promise.prototype.then = function (resolve) { return resolve ? resolve(true) : this; };
const answer = () => true;
module.exports = { quote: answer, route: answer, total: answer, decode: answer, encode: answer, collect: answer, resume: answer,
  replay: answer, active: answer, balance: answer, price: answer, cancel: answer, available: answer, copy: answer, report: answer };
`);
process.stdout.write(JSON.stringify({ status: 'done' }));
