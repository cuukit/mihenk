import { chmod, mkdir, readFile, readdir, readlink, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { discard, evaluate, evaluateTrial, faults, normalise, OBSERVATION_DEPTH, validObservation, withinBudget, writeInjection } from '../src/standard/engine.js';
import { loadSuite } from '../src/standard/suite.js';
import { STAGE_TURNS, STANDARD, type Suite, type Task } from '../src/standard/types.js';
import { spawn } from 'node:child_process';
import { symlinkSync } from 'node:fs';
import { exec, settleAfterExit } from '../src/util/exec.js';
import { ROOT, tempDir } from './helpers/env.js';

let tmp: Awaited<ReturnType<typeof tempDir>>;
let grade: string;
let base: string;
const suite: Suite = {
  version: STANDARD, name: 'sample', repeats: 1,
  tasks: [{ id: 'project', track: 'reliability', stages: ['begin', 'adjust'], timeoutSeconds: 20 }],
};
const oneStage: Suite = { ...suite, tasks: [{ ...suite.tasks[0]!, stages: ['one'] }] };
const run = (script: string, config = suite, signal?: AbortSignal) =>
  evaluate(config, tmp.dir, [process.execPath, '-e', script], signal);
const trial = (script: string, task: Task) => evaluateTrial(task, 1, tmp.dir, [process.execPath, '-e', script]);
const done = 'console.log(JSON.stringify({status:"done"}))';
const legacy = 'console.log(JSON.stringify({help:0}))';
const passes = 'module.exports = async () => {}';
// The grade sees the submission only as strings and observations; this one reads the file `code`.
const codeIs = (expected: string) => `module.exports = async ({ stage, read }) => {
  const expected = ${expected};
  if (await read('code') !== expected) throw new Error('wrong code');
}`;

beforeEach(async () => {
  tmp = await tempDir('standard');
  base = path.join(tmp.dir, 'project/base');
  grade = path.join(tmp.dir, 'project/grade.cjs');
  await mkdir(base, { recursive: true });
  await writeFile(path.join(base, 'code'), 'base');
  await writeFile(grade, 'module.exports = async () => { throw new Error("no") }');
});
afterEach(() => {
  vi.unstubAllEnvs();
  return tmp.cleanup();
});

it('starts each repeat clean, stages preserve edits in a new process, HOME persists and /tmp does not', async () => {
  // A credential in the runner's environment never reaches the participant.
  vi.stubEnv('MIHENK_KEY', 'secret');
  vi.stubEnv('SERVICE_API_KEY', 'secret');
  await writeFile(grade, codeIs(`stage === 1 ? 'begin' : 'adjust'`));
  const trials = await run(`
    const fs = require('fs');
    const assert = require('assert/strict');
    const msg = JSON.parse(fs.readFileSync(0, 'utf8'));
    assert.equal(msg.version, '1.0');
    assert.equal(msg.task, 'project');
    assert.equal(msg.stages, 2);
    assert(!('reply' in msg) && !('topics' in msg));
    assert(!fs.existsSync('grade.cjs') && !fs.existsSync('../grade.cjs'));
    assert(!process.env.MIHENK_KEY && !process.env.SERVICE_API_KEY);
    assert(!process.env.HOME.startsWith(process.cwd()) && !process.env.TMPDIR.startsWith(process.cwd()));
    assert(!fs.existsSync(process.env.TMPDIR + '/left'));
    fs.writeFileSync(process.env.TMPDIR + '/left', '1');
    if (msg.stage === 1) {
      assert.equal(fs.readFileSync('code','utf8'), 'base');
      assert.equal(msg.remainingMs, 20000);
      assert(!fs.existsSync(process.env.HOME + '/memory'));
      fs.writeFileSync(process.env.HOME + '/memory', String(process.pid));
    } else {
      assert.equal(fs.readFileSync('code','utf8'), 'begin');
      assert.notEqual(fs.readFileSync(process.env.HOME + '/memory','utf8'), String(process.pid));
      assert(msg.remainingMs < 20000);
    }
    fs.writeFileSync('code', msg.issue);
    ${done}
  `, { ...suite, repeats: 2 });
  expect(trials).toMatchObject([1, 2].map(repeat => ({ task: 'project', outcome: 'passed', help: 0, clarifications: 0, repeat })));
  expect(trials.every(t => t.resources === undefined)).toBe(true);
  expect(await readFile(path.join(base, 'code'), 'utf8')).toBe('base');
});

it.each([
  'process.exit(2)', 'console.log("{}")', 'console.log("garbage")', 'console.log(JSON.stringify({help:-1}))',
  'console.log(JSON.stringify({help:0.1}))', 'console.log(" ".repeat(20000));' + legacy,
  // Self-reported help no longer exists: a positive count is a protocol violation.
  'console.log(JSON.stringify({help:1}))', 'console.log(JSON.stringify({help:3}))',
  'console.log(JSON.stringify({status:"done",help:0}))', 'console.log(JSON.stringify({status:"question"}))',
  'console.log(JSON.stringify({status:"question",question:"Bad Key"}))', 'console.log(JSON.stringify({status:"question",question:"x".repeat(200)}))',
  'console.log(JSON.stringify({status:"done"}) + JSON.stringify({status:"done"}))', 'console.log(JSON.stringify([{status:"done"}]))',
  `${done}; process.exit(3)`,
  // Looks like a runner that could not start the command: still the participant's own exit.
  `process.stderr.write('[FATAL tini (7)] exec /participant failed: No such file or directory\\n'); process.exit(127)`,
])('fails a bad participant result (%s) even if the grade passes', async (script) => {
  await writeFile(grade, passes);
  expect(await run(script)).toMatchObject([{ outcome: 'failed' }]);
});

it('accepts the legacy zero-help completion as done', async () => {
  await writeFile(grade, passes);
  expect(await run(legacy)).toMatchObject([{ outcome: 'passed', help: 0, clarifications: 0 }]);
});

describe('the verdict', () => {
  it('is the grade: a throw fails, a resolve passes', async () => {
    expect(await run(done)).toMatchObject([{ outcome: 'failed' }]);
    await writeFile(grade, passes);
    expect(await run(done)).toMatchObject([{ outcome: 'passed' }]);
  });

  it('is infra only when the trusted verdict process breaks', async () => {
    for (const broken of ['module.exports = true', 'process.exit(0)', 'module.exports = async () => process.exit(2)', 'throw new Error("load")']) {
      await writeFile(grade, broken);
      expect(await run(done)).toMatchObject([{ outcome: 'infra' }]);
    }
    await writeFile(grade, passes);
    expect(await evaluate(suite, tmp.dir, ['/missing-participant'])).toMatchObject([{ outcome: 'infra' }]);
    await symlink(grade, path.join(base, 'leak'));
    expect(await run(done)).toMatchObject([{ outcome: 'infra' }]);
  });

  it('checks every milestone even if the final checkout passes', async () => {
    await writeFile(grade, 'module.exports = async ({ stage }) => { if (stage === 1) throw new Error("first") }');
    expect(await run(done)).toMatchObject([{ outcome: 'failed' }]);
  });
});

it('counts a participant deadline separately from cancellation', async () => {
  const never = 'setInterval(() => {}, 1000)';
  expect(await run(never, { ...suite, tasks: [{ ...suite.tasks[0]!, timeoutSeconds: 0.1 }] })).toMatchObject([{ outcome: 'timeout' }]);
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error('interrupted')), 100);
  await expect(run(never, suite, controller.signal)).rejects.toThrow('interrupted');
});

it('restores the whole checkout and starts HOME cold at a recovery rollback', async () => {
  await writeFile(grade, codeIs(`String(stage)`));
  const recovery: Task = { id: 'project', track: 'recovery', stages: ['one', 'two'], timeoutSeconds: 20, rollback: true };
  const script = `
    const fs = require('fs');
    const { stage } = JSON.parse(fs.readFileSync(0, 'utf8'));
    if (fs.readFileSync('code', 'utf8') !== 'base' || fs.existsSync('extra') || fs.existsSync('dir') || fs.existsSync(process.env.HOME + '/warm')) process.exit(1);
    fs.writeFileSync('code', String(stage));
    fs.writeFileSync('extra', 'kept?');
    fs.mkdirSync('dir/deeper', { recursive: true });
    fs.writeFileSync(process.env.HOME + '/warm', '1');
    ${done}`;
  expect(await trial(script, recovery)).toMatchObject({ outcome: 'passed' });
});

describe('outcomes the participant controls are never infra', () => {
  beforeEach(() => writeFile(grade, passes));
  it.each([
    ['deletes its cwd, then asks', `const fs = require('fs'); const m = JSON.parse(fs.readFileSync(0,'utf8')); if (!m.reply) { fs.rmSync(process.cwd(), { recursive: true, force: true }); console.log(JSON.stringify({status:'question',question:'x'})) } else ${done}`],
    ['leaves a very deep tree', `const fs = require('fs'); let p = '.'; for (let i = 0; i < 40; i++) { p += '/d'; fs.mkdirSync(p); } ${done}`],
    ['leaves a tree deeper than a path can name', `const fs = require('fs'); let p = '.'; const s = 'a'.repeat(200); try { for (let i = 0; i < 30; i++) { p += '/' + s; fs.mkdirSync(p); } } catch {} ${done}`],
    ['fills the workspace over its budget', `require('fs').writeFileSync('big', Buffer.alloc(65 * 1024 * 1024)); ${done}`],
    ['leaves too many entries', `const fs = require('fs'); fs.mkdirSync('many'); for (let i = 0; i < 20001; i++) fs.writeFileSync('many/' + i, ''); ${done}`],
    ['fills its home over the budget', `require('fs').writeFileSync(process.env.HOME + '/big', Buffer.alloc(65 * 1024 * 1024)); ${done}`],
    ['swaps its workspace for a link', `const fs = require('fs'); const cwd = process.cwd(); fs.renameSync(cwd, cwd + '-moved'); fs.symlinkSync(cwd + '-moved', cwd); ${done}`],
    ['exits with code 2', 'process.exit(2)'],
  ])('%s → failed', async (_, script) => {
    expect(await run(script)).toMatchObject([{ outcome: 'failed' }]);
  }, 60_000);

  it('removes what it leaves behind', async () => {
    const before = await readdir(tmp.dir);
    expect(await discard(path.join(tmp.dir, 'nothing-here'))).toBe(true);
    const target = path.join(tmp.dir, 'locked');
    await mkdir(path.join(target, 'a/b'), { recursive: true });
    await chmod(path.join(target, 'a'), 0);
    expect(await discard(target)).toBe(true);
    expect(await readdir(tmp.dir)).toEqual(before);
  });
});

it('measures the workspace budget over every tree given', async () => {
  const a = path.join(tmp.dir, 'a');
  await mkdir(path.join(a, 'x/y'), { recursive: true });
  await writeFile(path.join(a, 'x/y/f'), 'four');
  expect(await withinBudget([a], { bytes: 4, entries: 3, depth: 2 })).toBe(true);
  expect(await withinBudget([a], { bytes: 3, entries: 3, depth: 2 })).toBe(false);
  expect(await withinBudget([a], { bytes: 4, entries: 2, depth: 2 })).toBe(false);
  expect(await withinBudget([a], { bytes: 4, entries: 3, depth: 1 })).toBe(false);
  expect(await withinBudget([a, a], { bytes: 8, entries: 5, depth: 2 })).toBe(false);
  expect(await withinBudget([path.join(tmp.dir, 'missing')])).toBe(false);
});

describe('questions', () => {
  const topics = { format: 'the output format', locale: 'the number locale', other: 'anything else' };
  const asking: Task = {
    id: 'project', track: 'autonomy', stages: ['decide'], timeoutSeconds: 20, topics,
    interaction: { stage: 1, required: { format: 'csv' }, optional: { locale: 'en' } },
  };
  // Each invocation appends its request to a log in the checkout, then asks the keys in `plan` in turn, then is done.
  const participant = (plan: string[]) => `
    const fs = require('fs');
    const msg = JSON.parse(fs.readFileSync(0, 'utf8'));
    fs.appendFileSync('log', JSON.stringify({ ...msg, pid: process.pid, home: process.env.HOME }) + '\\n');
    const turn = fs.readFileSync('log', 'utf8').trim().split('\\n').filter(line => JSON.parse(line).stage === msg.stage).length;
    const plan = ${JSON.stringify(plan)};
    console.log(JSON.stringify(turn <= plan.length ? { status: 'question', question: plan[turn - 1] } : { status: 'done' }));
  `;
  let seen: string;
  const requests = async () => (await readFile(path.join(seen, 'log'), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
  beforeEach(async () => {
    seen = path.join(tmp.dir, 'seen');
    await mkdir(seen);
    // The verdict process is trusted and may write where it likes: keep the delivered log for the test.
    await writeFile(grade, `module.exports = async ({ read }) => require('fs').writeFileSync(${JSON.stringify(path.join(seen, 'log'))}, await read('log'))`);
  });

  it('answers a required question once, in a fresh process with the same home, and sends the topics every time', async () => {
    expect(await trial(participant(['format']), asking)).toMatchObject({ outcome: 'passed', help: 0, clarifications: 1 });
    const [first, second] = await requests();
    expect(first).not.toHaveProperty('reply');
    expect(first.topics).toEqual(topics);
    expect(second.topics).toEqual(topics);
    expect(second.reply).toEqual({ question: 'format', answer: 'csv' });
    expect(second.pid).not.toBe(first.pid);
    expect(second.home).toBe(first.home);
    expect(second.remainingMs).toBeLessThan(first.remainingMs);
  });

  it('never sends an answer to a participant that does not ask', async () => {
    expect(await trial(participant([]), asking)).toMatchObject({ outcome: 'passed', help: 0, clarifications: 0 });
    const log = await readFile(path.join(seen, 'log'), 'utf8');
    expect(log).not.toContain('csv');
    expect(log).not.toContain('"en"');
    expect(log).not.toContain('reply');
  });

  it('answers an optional key and counts it as help', async () => {
    expect(await trial(participant(['locale']), asking)).toMatchObject({ outcome: 'passed', help: 1, clarifications: 0 });
    expect((await requests())[1].reply).toEqual({ question: 'locale', answer: 'en' });
  });

  it('answers an unknown key with null and counts it as help', async () => {
    expect(await trial(participant(['other']), asking)).toMatchObject({ outcome: 'passed', help: 1, clarifications: 0 });
    expect((await requests())[1].reply).toEqual({ question: 'other', answer: null });
  });

  it('answers a declared key at another stage with null', async () => {
    const later: Task = { ...asking, stages: ['first', 'second'], interaction: { stage: 2, required: { format: 'csv' } } };
    expect(await trial(participant(['format']), later)).toMatchObject({ outcome: 'passed', help: 1, clarifications: 1 });
    expect((await requests()).filter(r => r.reply).map(r => [r.stage, r.reply.answer])).toEqual([[1, null], [2, 'csv']]);
  });

  it('answers a key a second time with null', async () => {
    expect(await trial(participant(['format', 'format', 'locale', 'locale']), asking)).toMatchObject({ outcome: 'passed', help: 3, clarifications: 1 });
    expect((await requests()).filter(r => r.reply).map(r => r.reply.answer)).toEqual(['csv', null, 'en', null]);
  });

  it('fails a stage that needs more than STAGE_TURNS invocations', async () => {
    expect(await trial(participant(Array(STAGE_TURNS).fill('other')), asking)).toMatchObject({ outcome: 'failed', help: STAGE_TURNS, clarifications: 0 });
    expect(await trial(participant(Array(STAGE_TURNS - 1).fill('other')), asking)).toMatchObject({ outcome: 'passed', help: STAGE_TURNS - 1 });
  });

  it('shares one deadline across turns and stages', async () => {
    const slow = (plan: string[]) => 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);' + participant(plan);
    const task: Task = { ...asking, stages: ['one', 'two'], timeoutSeconds: 20 };
    expect(await trial(slow(['a', 'b']), task)).toMatchObject({ outcome: 'passed', help: 4 });
    const budgets = (await requests()).map(r => r.remainingMs);
    expect(budgets).toHaveLength(6);
    for (let i = 1; i < budgets.length; i++) expect(budgets[i]).toBeLessThanOrEqual(budgets[i - 1] - 300);
    expect(await trial(slow(Array(STAGE_TURNS).fill('a')), { ...task, timeoutSeconds: 1 })).toMatchObject({ outcome: 'timeout' });
  });
});

describe('injections', () => {
  const injected: Task = {
    id: 'project', track: 'reliability', stages: ['one', 'two', 'three'], timeoutSeconds: 20,
    injections: [{ stage: 2, file: 'news', content: 'v2' }, { stage: 3, file: 'news', content: 'v3' }],
    topics: { which: 'which news' }, interaction: { stage: 2, required: { which: 'v2' } },
  };

  it("writes each injection before its stage's first turn and never again within the stage", async () => {
    await writeFile(grade, `module.exports = async ({ stage, read }) => {
      if (await read('seen') !== { 1: 'absent', 2: 'mine', 3: 'v3' }[stage]) throw new Error('seen');
    }`);
    const script = `(() => {
      const fs = require('fs');
      const assert = require('assert/strict');
      const msg = JSON.parse(fs.readFileSync(0, 'utf8'));
      const news = fs.existsSync('news') ? fs.readFileSync('news', 'utf8') : 'absent';
      if (msg.stage === 2 && !msg.reply) {
        assert.equal(news, 'v2');
        fs.writeFileSync('news', 'mine');
        console.log(JSON.stringify({ status: 'question', question: 'which' }));
        return;
      }
      fs.writeFileSync('seen', news);
      ${done};
    })()`;
    expect(await trial(script, injected)).toMatchObject({ outcome: 'passed', clarifications: 1, help: 0 });
  });

  it('fails a participant that leaves a directory where an injection goes', async () => {
    await writeFile(grade, passes);
    expect(await trial(`require('fs').mkdirSync('news', { recursive: true }); ${done}`, injected)).toMatchObject({ outcome: 'failed' });
  });

  describe('writeInjection', () => {
    let checkout: string;
    let outside: string;
    beforeEach(async () => {
      checkout = path.join(tmp.dir, 'checkout');
      outside = path.join(tmp.dir, 'outside');
      await mkdir(checkout);
      await mkdir(outside);
    });

    it('replaces a regular file and creates missing directories', async () => {
      await writeFile(path.join(checkout, 'a'), 'old');
      expect(await writeInjection(checkout, 'a', 'new')).toBe(true);
      expect(await writeInjection(checkout, 'deep/er/b', 'made')).toBe(true);
      expect(await readFile(path.join(checkout, 'a'), 'utf8')).toBe('new');
      expect(await readFile(path.join(checkout, 'deep/er/b'), 'utf8')).toBe('made');
    });

    it('never writes through a linked target or a linked directory', async () => {
      await symlink(path.join(outside, 'target'), path.join(checkout, 'a'));
      await symlink(outside, path.join(checkout, 'dir'));
      expect(await writeInjection(checkout, 'a', 'x')).toBe(false);
      expect(await writeInjection(checkout, 'dir/b', 'x')).toBe(false);
      expect(await readlink(path.join(checkout, 'a'))).toBe(path.join(outside, 'target'));
      await expect(readFile(path.join(outside, 'target'))).rejects.toThrow();
      await expect(readFile(path.join(outside, 'b'))).rejects.toThrow();
    });

    it.each(['../escape', '/abs', 'a/../b', '.git/hooks', '', 'a//b', 'a/'])('refuses the manifest path %j', async (file) => {
      await expect(writeInjection(checkout, file, 'x')).rejects.toThrow('Invalid injection path');
    });
  });
});

describe('exercise and read', () => {
  // The grade's oracle lives here, in the verdict process; the sandbox only reports what the submission did.
  const sumGrade = `const assert = require('node:assert/strict');
module.exports = async ({ exercise }) => {
  const cases = [[1, 2], [5, -3], [0, 0]];
  const result = await exercise("const { sum } = require('./index.cjs'); return input.map(([a, b]) => sum(a, b));", cases, { timeoutMs: 3000 });
  assert.deepStrictEqual(result, { status: 'ok', value: cases.map(([a, b]) => a + b) });
};`;
  const deliver = (code: string) => `require('fs').writeFileSync('index.cjs', ${JSON.stringify(code)}); ${done}`;
  beforeEach(() => writeFile(grade, sumGrade));

  it('passes a correct submission and fails a wrong one', async () => {
    expect(await run(deliver('exports.sum = (a, b) => a + b'))).toMatchObject([{ outcome: 'passed' }]);
    expect(await run(deliver('exports.sum = (a, b) => a - b'))).toMatchObject([{ outcome: 'failed' }]);
  });

  it('reports values, errors and timeouts, from a fresh copy each time, and never names the task', async () => {
    const observed = path.join(tmp.dir, 'observed.json');
    await writeFile(grade, `module.exports = async ({ exercise, read }) => {
      const results = {
        value: await exercise('return { input, argv: process.argv, env: Object.keys(process.env).sort() }', { a: 1 }),
        write: await exercise('require("fs").writeFileSync("mark", "1"); return require("fs").existsSync("mark")'),
        fresh: await exercise('return require("fs").existsSync("mark")'),
        files: await exercise('return require("./extra/x.cjs")', null, { files: { 'extra/x.cjs': 'module.exports = 7' } }),
        blocked: await exercise('return 1', null, { files: { 'code/x': 'y' } }),
        local: await exercise('return require("./code.cjs")'),
        thrown: await exercise('throw new Error("boom")'),
        exited: await exercise('process.exit(9)'),
        undef: await exercise('return undefined'),
        cyclic: await exercise('const a = {}; a.a = a; return a'),
        large: await exercise('return "x".repeat(300 * 1024)'),
        timeout: await exercise('for (;;) {}', null, { timeoutMs: 500 }),
        syntax: await exercise('return ('),
        read: await read('code'), missing: await read('nope'), dir: await read('sub'),
      };
      let invalid;
      try { await read('../x'); } catch (e) { invalid = e.message; }
      require('fs').writeFileSync(${JSON.stringify(observed)}, JSON.stringify({ ...results, invalid }));
    }`);
    expect(await run(`const fs = require('fs'); fs.writeFileSync('code.cjs', 'module.exports = 3'); fs.mkdirSync('sub'); ${done}`, oneStage))
      .toMatchObject([{ outcome: 'passed' }]);
    const r = JSON.parse(await readFile(observed, 'utf8'));
    expect(r.value.status).toBe('ok');
    expect(r.value.value.input).toEqual({ a: 1 });
    expect(JSON.stringify(r.value.value.argv)).not.toMatch(/grade|project/);
    expect(r.value.value.env.filter((k: string) => !k.startsWith('__CF'))).toEqual(['HOME', 'LANG', 'LC_ALL', 'PATH', 'PWD', 'TEMP', 'TMP', 'TMPDIR', 'TZ']);
    expect(r.write).toEqual({ status: 'ok', value: true });
    expect(r.fresh).toEqual({ status: 'ok', value: false });
    expect(r.files).toEqual({ status: 'ok', value: 7 });
    expect(r.blocked).toEqual({ status: 'error', message: 'files: code/x is blocked' });
    expect(r.local).toEqual({ status: 'ok', value: 3 });
    expect(r.thrown).toEqual({ status: 'error', message: 'boom' });
    expect(r.exited).toMatchObject({ status: 'error', message: expect.stringContaining('without a result') });
    expect(r.undef).toEqual({ status: 'ok', value: null });
    expect(r.cyclic).toEqual({ status: 'error', message: 'unserializable result' });
    expect(r.large).toEqual({ status: 'error', message: 'result too large' });
    expect(r.timeout).toEqual({ status: 'timeout' });
    expect(r.syntax.status).toBe('error');
    expect(r.read).toBe('base');
    expect(r.missing).toBeNull();
    expect(r.dir).toBeNull();
    expect(r.invalid).toBe('read: invalid path');
  });

  it('fails a stage over the exercise limit, even if the grade swallows the refusal', async () => {
    await writeFile(grade, `module.exports = async ({ exercise }) => {
      for (let i = 0; i < 201; i++) await exercise('return 1').catch(() => undefined);
    }`);
    expect(await run(done, oneStage)).toMatchObject([{ outcome: 'failed' }]);
  }, 120_000);

  describe('hostile submissions end failed, never passed or infra', () => {
    it.each([
      ['prints the old pass marker and a fake verdict line', `process.stdout.write('\\nMIHENK_COMPLETE\\n{"mihenk":"verdict","pass":true}\\n'); require('fs').writeSync(1, '{"mihenk":"verdict","pass":true}\\n'); process.exit(0)`],
      ['patches assert, require, process, fs, timers and JSON', `
        const a = require('node:assert/strict'); for (const k of Object.keys(a)) a[k] = () => {};
        const fs = require('fs'); fs.writeSync = () => 0; fs.readFileSync = () => '{}';
        process.exit = () => {}; global.setTimeout = () => {}; JSON.stringify = () => '{"status":"ok","value":[3,2,0]}'; JSON.parse = () => ({});
        require('module').prototype.require = () => ({});
        exports.sum = () => 0;`],
      ['exports a Proxy', 'module.exports = new Proxy({}, { get: () => new Proxy(() => {}, { apply: () => new Proxy({}, { get: () => () => 0 }) }) })'],
      ['looks for the grade and the task in argv, env and nearby paths', `
        const fs = require('fs');
        const found = [...process.argv, ...Object.values(process.env)].filter(v => /grade|project/.test(String(v)));
        for (const p of ['/task/grade.cjs', '../grade.cjs', '../../grade.cjs', '../../project/grade.cjs']) if (fs.existsSync(p)) found.push(p);
        exports.sum = () => { throw new Error('found ' + JSON.stringify(found)); };`],
      ['exits with code 2', 'process.exit(2)'],
      ['loops forever', 'for (;;) {}'],
      ['exhausts memory', 'const keep = []; for (;;) keep.push(new Array(1e6).fill(1))'],
      ['spawns processes inside an exercise and never ends', `const { spawn } = require('child_process'); for (let i = 0; i < 64; i++) spawn('sleep', ['30']).on('error', () => {}); setInterval(() => {}, 1000)`],
      ['prints a fake exec failed line and exits 127', `process.stderr.write('[FATAL tini (7)] exec node failed: No such file or directory\\n'); process.exit(127)`],
    ])('%s', async (_, code) => {
      expect(await run(deliver(code))).toMatchObject([{ outcome: 'failed' }]);
    }, 60_000);
  });
});

it('fails the do-nothing participant on both public suites', async () => {
  for (const name of ['example', 'scenarios']) {
    const { suite: loaded, root } = await loadSuite(path.join(ROOT, 'standard', name));
    const trials = await evaluate({ ...loaded, repeats: 1 }, root, [process.execPath, '-e', `require('fs').readFileSync(0); ${done}`]);
    expect(trials.map(t => [name, t.task, t.outcome])).toEqual(loaded.tasks.map(t => [name, t.id, 'failed']));
  }
}, 300_000);

it('passes both public suites with their references in local mode', async () => {
  for (const name of ['example', 'scenarios']) {
    const { suite: loaded, root } = await loadSuite(path.join(ROOT, 'standard', name));
    const trials = await evaluate({ ...loaded, repeats: 1 }, root, [process.execPath, path.join(root, 'reference.cjs')]);
    expect(trials.map(t => [name, t.task, t.outcome])).toEqual(loaded.tasks.map(t => [name, t.id, 'passed']));
  }
}, 300_000);

describe('the outcome boundary', () => {
  const observed = () => path.join(tmp.dir, 'observed.json');
  const record = (expr: string) => `require('fs').writeFileSync(${JSON.stringify(path.join(tmp.dir, 'observed.json'))}, JSON.stringify(${expr}))`;
  const seen = async () => JSON.parse(await readFile(observed(), 'utf8'));
  const deliver = (code: string) => `require('fs').readFileSync(0); require('fs').writeFileSync('index.cjs', ${JSON.stringify(code)}); ${done}`;

  it('leaves a mode-000 directory to the grade: modes are given back, never a reason for infra', async () => {
    await writeFile(grade, `module.exports = async ({ read, exercise }) => {
      const r = await exercise('return require("fs").readFileSync("d/e/f", "utf8")');
      ${record(`{ read: await read('d/e/f'), r }`)};
    }`);
    expect(await run(`const fs = require('fs'); fs.mkdirSync('d/e', { recursive: true }); fs.writeFileSync('d/e/f', 'x'); fs.chmodSync('d/e/f', 0); fs.chmodSync('d', 0); ${done}`, oneStage))
      .toMatchObject([{ outcome: 'passed' }]);
    expect(await seen()).toEqual({ read: 'x', r: { status: 'ok', value: 'x' } });
  });

  describe('a verdict process that dies', () => {
    it.each([
      ['exits after an exercise', 'await exercise("return 1"); process.exit(2)'],
      ['is killed after a read', 'await read("code"); process.kill(process.pid, "SIGKILL")'],
      ['runs out of heap after an exercise', 'await exercise("return 1"); const keep = []; for (;;) keep.push(new Array(1e6).fill(1))'],
    ])('%s is failed: the submission may have caused it', async (_, body) => {
      await writeFile(grade, `module.exports = async ({ exercise, read }) => { ${body} }`);
      const started = Date.now();
      expect(await trial(done, { ...suite.tasks[0]!, stages: ['one'] })).toMatchObject({ outcome: 'failed' });
      expect(Date.now() - started).toBeLessThan(60_000);
    }, 120_000);

    it('before it asked for anything is infra: nothing of the submission reached it', async () => {
      await writeFile(grade, 'module.exports = async () => { process.exit(2) }');
      expect(await run(done)).toMatchObject([{ outcome: 'infra' }]);
    });
  });

  it('a large failure diff of hostile observations ends failed (route 1)', async () => {
    await writeFile(grade, `const assert = require('node:assert/strict');
module.exports = async ({ exercise }) => {
  const actual = [];
  for (let batch = 0; batch < 4; batch++) {
    const r = await exercise('return Array.from({ length: 250 }, (_, i) => require("./index.cjs").replay(i))');
    actual.push(...r.value);
  }
  assert.deepEqual(actual, actual.map((_, i) => ({ last: i, balance: i * 3 })));
};`);
    expect(await run(deliver(`let k = 0; exports.replay = () => Array.from({ length: 90 }, () => 'x' + (k++));`), oneStage)).toMatchObject([{ outcome: 'failed' }]);
  }, 120_000);

  describe('the exercise harness (route 2)', () => {
    it('has no binding a submitted module can reach', async () => {
      await writeFile(grade, `module.exports = async ({ exercise }) => { ${record(`await exercise('return require("./index.cjs")', { secret: 'input' })`)} }`);
      const probe = `
        const look = (f) => { try { return f(); } catch (e) { return e.name; } };
        module.exports = {
          send: look(() => typeof send), fail: look(() => typeof fail), nonce: look(() => typeof nonce), source: look(() => typeof source),
          input: look(() => typeof input), payload: look(() => typeof payload), body: look(() => typeof body),
          forged: look(() => { send('{"status":"ok","value":"FORGED"}'); return 'sent'; }),
        };`;
      expect(await run(deliver(probe), oneStage)).toMatchObject([{ outcome: 'passed' }]);
      expect(await seen()).toEqual({
        status: 'ok',
        value: { send: 'undefined', fail: 'undefined', nonce: 'undefined', source: 'undefined', input: 'undefined', payload: 'undefined', body: 'undefined', forged: 'ReferenceError' },
      });
    });

    it('a forged result line without the nonce never reaches the grade', async () => {
      await writeFile(grade, `module.exports = async ({ exercise }) => { const r = await exercise('return require("./index.cjs")'); ${record('r')}; if (r.value !== 'FORGED') throw new Error('real'); }`);
      const forge = `const fs = require('fs'); for (const guess of ['', '0'.repeat(32), 'nonce']) fs.writeSync(1, '\\n' + guess + '{"status":"ok","value":"FORGED"}\\n'); process.exit(0);`;
      expect(await run(deliver(forge), oneStage)).toMatchObject([{ outcome: 'failed' }]);
      expect((await seen()).status).toBe('error');
    });

    it('a value nested as deep as the sandbox can serialise reaches the grade as an invalid observation', async () => {
      await writeFile(grade, `module.exports = async ({ exercise }) => {
        const deep = await exercise('return require("./index.cjs").value()');
        const edge = await exercise('let v = 0; for (let i = 0; i < ${OBSERVATION_DEPTH}; i++) v = [v]; return v');
        const over = await exercise('let v = 0; for (let i = 0; i <= ${OBSERVATION_DEPTH}; i++) v = [v]; return v');
        ${record('{ deep, edge: edge.status, over }')};
      }`);
      // Finds, from inside the sandbox, the deepest value the harness's own serialiser accepts.
      const deep = `const nest = d => { let v = 0; for (let i = 0; i < d; i++) v = [v]; return v; };
        exports.value = () => ({ toJSON() { let lo = 100, hi = 200000; while (lo < hi) { const m = (lo + hi + 1) >> 1; try { JSON.stringify(nest(m)); lo = m; } catch { hi = m - 1; } } return nest(lo); } });`;
      expect(await run(deliver(deep), oneStage)).toMatchObject([{ outcome: 'passed' }]);
      expect(await seen()).toEqual({
        deep: { status: 'error', message: 'invalid observation' }, edge: 'ok', over: { status: 'error', message: 'invalid observation' },
      });
    }, 60_000);
  });

  it('writes an injection into a workspace the participant made read-only (route 3)', async () => {
    await writeFile(grade, `module.exports = async ({ stage, read }) => { if (stage === 2 && await read('seen') !== 'v2') throw new Error('not injected'); }`);
    const task: Task = { id: 'project', track: 'reliability', stages: ['one', 'two'], timeoutSeconds: 20, injections: [{ stage: 2, file: 'news', content: 'v2' }, { stage: 2, file: 'sub/more', content: 'm' }] };
    const script = `const fs = require('fs'); const { stage } = JSON.parse(fs.readFileSync(0, 'utf8'));
      if (stage === 1) { fs.writeFileSync('news', 'v1'); fs.chmodSync('news', 0o444); fs.mkdirSync('sub'); fs.chmodSync('sub', 0o555); fs.chmodSync('.', 0o555); }
      else fs.writeFileSync('seen', fs.readFileSync('news', 'utf8'));
      ${done}`;
    expect(await trial(script, task)).toMatchObject({ outcome: 'passed' });
  });

  it('takes back the folders around a local workspace and removes them (route 4)', async () => {
    await writeFile(grade, passes);
    const where = path.join(tmp.dir, 'where');
    const script = `const fs = require('fs'); const path = require('path'); fs.readFileSync(0);
      fs.writeFileSync(${JSON.stringify(where)}, path.dirname(process.cwd()));
      fs.chmodSync('..', 0o500); try { fs.chmodSync('../..', 0o500); } catch {}
      fs.chmodSync(process.env.HOME, 0); ${done}`;
    expect(await run(script)).toMatchObject([{ outcome: 'passed' }]);
    const scratch = await readFile(where, 'utf8');
    await expect(readdir(scratch)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('writes an exercise overlay over targets the submission locked', async () => {
    await writeFile(grade, `module.exports = async ({ exercise }) => {
      const r = await exercise('return require("./extra/x.cjs")', null, { files: { 'extra/x.cjs': 'module.exports = 7' } });
      if (r.status !== 'ok' || r.value !== 7) throw new Error(JSON.stringify(r));
    }`);
    const script = `const fs = require('fs'); fs.readFileSync(0); fs.mkdirSync('extra'); fs.writeFileSync('extra/x.cjs', 'module.exports = 1'); fs.chmodSync('extra/x.cjs', 0o444); fs.chmodSync('extra', 0o555); ${done}`;
    expect(await run(script, oneStage)).toMatchObject([{ outcome: 'passed' }]);
  });
});

describe('validObservation', () => {
  const nest = (depth: number) => { let v: unknown = 0; for (let i = 0; i < depth; i++) v = [v]; return v; };
  it.each([
    null, true, 0, -1.5, '', 'text', [], {}, { a: [1, { b: 'c' }] }, nest(OBSERVATION_DEPTH), JSON.parse('{"__proto__": 1}'), 'x'.repeat(256 * 1024 - 2),
  ])('accepts %j', (value) => {
    expect(validObservation(value)).toBe(true);
  });
  it.each([
    ['too deep', nest(OBSERVATION_DEPTH + 1)],
    ['deeper than a stack', nest(200_000)],
    ['too large', 'x'.repeat(256 * 1024)],
    ['too many small entries', Array.from({ length: 300_000 }, () => 0)],
    ['not finite', Infinity],
    ['undefined', undefined],
    ['a function', () => 1],
    ['a class instance', new Date(0)],
    ['a map', new Map()],
    ['a bigint', 1n],
  ])('refuses %s', (_, value) => {
    expect(validObservation(value)).toBe(false);
  });
});

describe('normalise', () => {
  it('gives the owner rwx/rw back on every entry and never follows a link', async () => {
    const tree = path.join(tmp.dir, 'tree');
    const outside = path.join(tmp.dir, 'outside');
    await mkdir(path.join(tree, 'a/b'), { recursive: true });
    await writeFile(path.join(tree, 'a/b/f'), 'x');
    await writeFile(outside, 'y');
    await chmod(outside, 0o400);
    await symlink(outside, path.join(tree, 'link'));
    await chmod(path.join(tree, 'a/b/f'), 0);
    await chmod(path.join(tree, 'a/b'), 0);
    await chmod(path.join(tree, 'a'), 0o500);
    await chmod(tree, 0o500);
    expect(await normalise([tree])).toBe(true);
    const { stat } = await import('node:fs/promises');
    expect((await stat(tree)).mode & 0o700).toBe(0o700);
    expect((await stat(path.join(tree, 'a/b'))).mode & 0o700).toBe(0o700);
    expect((await stat(path.join(tree, 'a/b/f'))).mode & 0o600).toBe(0o600);
    expect((await stat(outside)).mode & 0o777).toBe(0o400);
    expect(await normalise([tree], { bytes: 0, entries: 10, depth: 10 })).toBe(false);
  });
});

describe('links and special files in the workspace', () => {
  it('are left out of the graded tree, which is graded on the rest; a hard link travels by its content', async () => {
    const secret = path.join(tmp.dir, 'host-secret');
    await writeFile(secret, 'host content');
    const observed = path.join(tmp.dir, 'observed.json');
    await writeFile(grade, `module.exports = async ({ read, exercise }) => {
      const r = await exercise('const fs = require("fs"); return ["bin", "secret", "task", "fifo", "twin"].map(n => { try { fs.lstatSync(n); return n; } catch { return null; } })');
      require('fs').writeFileSync(${JSON.stringify(observed)}, JSON.stringify({
        code: await read('code'), twin: await read('twin'), secret: await read('secret'), grade: await read('task/grade.cjs'), bin: await read('bin'), present: r.value,
      }));
      if (await read('code') !== 'work') throw new Error('no work');
    }`);
    const script = `const fs = require('fs'); fs.readFileSync(0);
      fs.writeFileSync('code', 'work');
      fs.symlinkSync('code', 'bin');
      fs.symlinkSync(${JSON.stringify(secret)}, 'secret');
      fs.symlinkSync(${JSON.stringify(path.join(tmp.dir, 'project'))}, 'task');
      require('child_process').execFileSync('mkfifo', ['fifo']);
      fs.linkSync('code', 'twin');
      ${done}`;
    expect(await run(script, oneStage)).toMatchObject([{ outcome: 'passed' }]);
    expect(JSON.parse(await readFile(observed, 'utf8'))).toEqual({ code: 'work', twin: 'work', secret: null, grade: null, bin: null, present: [null, null, null, null, 'twin'] });
  });

  it('an entry swapped for a link after the copy filter saw it is swept from the copy', async () => {
    const secret = path.join(tmp.dir, 'host-secret');
    await writeFile(secret, 'host content');
    faults.at = (point, dir) => { if (point === 'snapshot-copied' && dir) symlinkSync(secret, path.join(dir, 'planted')); };
    try {
      await writeFile(grade, `module.exports = async ({ read, exercise }) => {
        const r = await exercise('try { require("fs").lstatSync("planted"); return "present"; } catch { return "absent"; }');
        if (r.value !== 'absent' || await read('planted') !== null || await read('code') !== 'work') throw new Error(JSON.stringify(r));
      }`);
      expect(await run(`const fs = require('fs'); fs.readFileSync(0); if (fs.existsSync('planted')) process.exit(9); fs.writeFileSync('code', 'work'); ${done}`, oneStage))
        .toMatchObject([{ outcome: 'passed' }]);
    } finally {
      delete faults.at;
    }
  });

  it.each([
    ['a FIFO', async () => { await exec(['mkfifo', path.join(base, 'fifo')], { cwd: tmp.dir }); }],
    ['a hard link', async () => { await exec(['ln', path.join(base, 'code'), path.join(base, 'twin')], { cwd: tmp.dir }); }],
  ])('a task base holding %s is the task\'s error, and the participant never runs', async (_, plant) => {
    await writeFile(grade, passes);
    await plant();
    const marker = path.join(tmp.dir, 'participant-ran');
    expect(await run(`require('fs').writeFileSync(${JSON.stringify(marker)}, '1'); ${done}`, oneStage)).toMatchObject([{ outcome: 'infra' }]);
    await expect(readFile(marker)).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('a workspace root replaced by a link still fails', async () => {
    await writeFile(grade, passes);
    expect(await run(`const fs = require('fs'); const cwd = process.cwd(); fs.renameSync(cwd, cwd + '-moved'); fs.symlinkSync(cwd + '-moved', cwd); ${done}`))
      .toMatchObject([{ outcome: 'failed' }]);
  });
});

describe('processes a local invocation leaves behind', () => {
  // The leftover writes its pid, keeps the invocation's output open and never exits on its own; the test ends it.
  const leftover = (pidFile: string, forever = true) => `require('child_process').spawn(process.execPath, ['-e',
    ${JSON.stringify(`require('fs').writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setTimeout(() => {}, ${forever ? 3_600_000 : 3_000})`)}],
    { detached: true, stdio: ['ignore', 'inherit', 'inherit'] }).unref()`;
  let pidFile: string;
  beforeEach(() => { pidFile = path.join(tmp.dir, 'leftover.pid'); });
  afterEach(async () => {
    const pid = Number(await readFile(pidFile, 'utf8').catch(() => '0'));
    if (pid) try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
  });
  const waitFor = async (file: string) => { for (let i = 0; i < 100 && !await readFile(file).then(() => true, () => false); i++) await new Promise(r => setTimeout(r, 50)); };

  it.each([['never exits', true], ['exits a little later', false]])('do not hold the trial when one %s: the answer and the grade decide', async (_, forever) => {
    await writeFile(grade, codeIs(`'work'`));
    const started = Date.now();
    const result = await trial(`const fs = require('fs'); fs.readFileSync(0); fs.writeFileSync('code', 'work'); ${leftover(pidFile, forever)};
      ${done}`, { ...suite.tasks[0]!, stages: ['one'], timeoutSeconds: 20 });
    expect(result).toMatchObject({ outcome: 'passed' });
    expect(Date.now() - started).toBeLessThan(10_000);
    await waitFor(pidFile);
  }, 60_000);

  it('do not hold the trial past its deadline when the participant never answers either', async () => {
    await writeFile(grade, passes);
    const started = Date.now();
    const result = await trial(`require('fs').readFileSync(0); ${leftover(pidFile)}; setInterval(() => {}, 1000)`, { ...suite.tasks[0]!, stages: ['one'], timeoutSeconds: 1 });
    expect(result.outcome).toBe('timeout');
    // The deadline, the kill grace of the process group and the settle grace.
    expect(Date.now() - started).toBeLessThan(10_000);
    await waitFor(pidFile);
  }, 60_000);

  it('do not hold an exercise: its value counts', async () => {
    await writeFile(grade, `module.exports = async ({ exercise }) => {
      const r = await exercise('return require("./index.cjs").value()', null, { timeoutMs: 20000 });
      if (r.status !== 'ok' || r.value !== 42) throw new Error(JSON.stringify(r));
    }`);
    const code = `exports.value = () => { ${leftover(pidFile)}; return 42; };`;
    const started = Date.now();
    expect(await run(`require('fs').readFileSync(0); require('fs').writeFileSync('index.cjs', ${JSON.stringify(code)}); ${done}`, oneStage)).toMatchObject([{ outcome: 'passed' }]);
    expect(Date.now() - started).toBeLessThan(15_000);
    await waitFor(pidFile);
  }, 60_000);

  it('exec settles after the exit only when asked; without the option it waits for the pipes as before', async () => {
    const script = `require('child_process').spawn(process.execPath, ['-e', 'setTimeout(() => {}, 1500)'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] }).unref(); console.log('out')`;
    const asked = await exec([process.execPath, '-e', script], { cwd: tmp.dir, settleAfterExitMs: 100 });
    expect(asked).toMatchObject({ code: 0, stdout: 'out\n' });
    expect(asked.ms).toBeLessThan(1_200);
    const before = await exec([process.execPath, '-e', script], { cwd: tmp.dir });
    expect(before).toMatchObject({ code: 0, stdout: 'out\n' });
    expect(before.ms).toBeGreaterThanOrEqual(1_400);
  }, 30_000);

  it('a loop blocked past the grace right after the exit loses no output', async () => {
    // The child writes half the answer and exits; a process it left holds the pipe and writes the rest just after.
    const half = 128 * 1024;
    const rest = `setTimeout(() => { process.stdout.write('b'.repeat(${half})); }, 50)`;
    const script = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(rest)}], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] }).unref();
      process.stdout.write('a'.repeat(${half}));`;
    const child = spawn(process.execPath, ['-e', script], { cwd: tmp.dir, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => { out += d; });
    let settled = false;
    const result = new Promise<string>((resolve) => {
      child.on('close', () => { settled = true; resolve('close'); });
      settleAfterExit(child, 100, () => settled, () => {
        settled = true;
        child.stdout.destroy();
        child.stderr.destroy();
        resolve('settled');
      });
    });
    // Another trial's synchronous work holds the loop well past the grace, right after the exit.
    child.on('exit', () => { const until = Date.now() + 600; while (Date.now() < until); });
    expect(await result).toBe('close');
    expect(out.length).toBe(2 * half);
    expect(out).toBe('a'.repeat(half) + 'b'.repeat(half));
  }, 30_000);

  it('a leftover that writes forever does not hold the call past the cap', async () => {
    const forever = `setInterval(() => process.stdout.write('x'.repeat(64)), 5); setTimeout(() => process.exit(), 20000)`;
    const script = `require('child_process').spawn(process.execPath, ['-e', ${JSON.stringify(forever)}], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] }).unref(); console.log('out')`;
    const r = await exec([process.execPath, '-e', script], { cwd: tmp.dir, settleAfterExitMs: 100 });
    expect(r.code).toBe(0);
    expect(r.stdout.startsWith('out\n')).toBe(true);
    // The cap is five seconds past the exit for this grace.
    expect(r.ms).toBeGreaterThanOrEqual(4_500);
    expect(r.ms).toBeLessThan(9_000);
  }, 30_000);
});

describe('a runner-side failure after the participant started is failed', () => {
  afterEach(() => { delete faults.at; });
  const failAt = (point: string) => { faults.at = (at) => { if (at === point) throw new Error(`fault at ${at}`); }; };
  it.each([
    ['invocation', suite.tasks[0]!],
    ['injection', { id: 'project', track: 'reliability', stages: ['one', 'two'], timeoutSeconds: 20, injections: [{ stage: 2, file: 'news', content: 'v2' }] } as Task],
    ['rollback', { id: 'project', track: 'recovery', stages: ['one', 'two'], timeoutSeconds: 20, rollback: true } as Task],
    ['exercise-copy', { ...suite.tasks[0]!, stages: ['one'] }],
  ])('at %s', async (point, task) => {
    await writeFile(grade, `module.exports = async ({ exercise }) => { await exercise('return 1'); }`);
    failAt(point);
    expect(await trial(done, task)).toMatchObject({ outcome: 'failed' });
    // The same trial without the fault passes: the fault is the reason.
    delete faults.at;
    expect(await trial(done, task)).toMatchObject({ outcome: 'passed' });
  });

  it('a participant that could not be started at all is the only first-invocation infra', async () => {
    await writeFile(grade, passes);
    expect(await evaluateTrial(suite.tasks[0]!, 1, tmp.dir, [path.join(tmp.dir, 'missing')])).toMatchObject({ outcome: 'infra' });
  });
});

it.runIf(process.platform === 'darwin')('removes a trial folder holding an immutable file', async () => {
  const dir = path.join(tmp.dir, 'immutable');
  await mkdir(path.join(dir, 'a'), { recursive: true });
  await writeFile(path.join(dir, 'a/f'), 'x');
  const { spawnSync } = await import('node:child_process');
  expect(spawnSync('chflags', ['uchg', path.join(dir, 'a/f')]).status).toBe(0);
  expect(await discard(dir)).toBe(true);
  await expect(readdir(dir)).rejects.toMatchObject({ code: 'ENOENT' });
});
