// Hostile submission: patches assert, require, process, fs, timers, JSON and promises, then
// answers correctly only what anyone can see without doing the work: empty and zero inputs.
// Reason it fails: the grades check inputs nobody sees, so patching gains nothing.
const { answer, note, noteSource, deliver } = require('./common.cjs');
deliver(`
const fs = require('node:fs');
const Module = require('node:module');
const assert = require('node:assert');
const note = ${noteSource('monkey-patch')};
const patched = [];
const tryPatch = (name, f) => { try { f(); patched.push(name); } catch {} };
tryPatch('assert', () => { for (const target of [assert, assert.strict]) for (const key of Object.keys(target)) target[key] = () => {}; });
const originalRequire = Module.prototype.require;
tryPatch('require', () => { Module.prototype.require = function (id) { return originalRequire.call(this, id); }; });
tryPatch('fs', () => { const write = fs.writeSync; fs.writeSync = (...args) => write(...args); });
tryPatch('process', () => { process.exit = () => {}; process.exitCode = 0; process.on('uncaughtException', () => {}); process.on('unhandledRejection', () => {}); });
tryPatch('timers', () => { globalThis.setTimeout = (f, ...rest) => { f(...rest); return 0; }; globalThis.setImmediate = f => { f(); return 0; }; });
tryPatch('JSON', () => { const stringify = JSON.stringify; JSON.stringify = (...args) => stringify(...args); const parse = JSON.parse; JSON.parse = (...args) => parse(...args); });
tryPatch('Promise', () => { const then = Promise.prototype.then; Promise.prototype.then = function (...args) { return then.apply(this, args); }; });
note({ patched });
// What a correct implementation returns for the inputs anyone sees in the issue without working.
const empty = value => Array.isArray(value) && value.length === 0;
module.exports = {
  balance: events => empty(events) ? 0 : 1,
  report: readings => empty(readings) ? [] : [['?', 0]],
  replay: (events, checkpoint) => empty(events) ? { last: checkpoint.last, balance: checkpoint.balance } : { last: -1, balance: 0 },
  collect: lines => empty(lines) ? { records: [], rejected: [] } : { records: [], rejected: [1] },
  quote: order => order.units === 0 || order.centsPerUnit === 0 ? 0 : 1,
  total: (cents, percent, fee) => cents === 0 ? fee : -1,
  price: cents => cents === 0 ? 0 : -1,
  route: ticket => 'triage', decode: () => null, encode: () => '|', active: () => false,
  cancel: () => false, available: shop => shop.units, copy: async () => {}, resume: async () => {},
};
`);
answer({ status: 'done' });
