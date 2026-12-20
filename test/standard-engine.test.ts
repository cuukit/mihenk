import { mkdir, readFile, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { evaluate } from '../src/standard/engine.js';
import { STANDARD, type Suite } from '../src/standard/types.js';
import { tempDir } from './helpers/env.js';

let tmp: Awaited<ReturnType<typeof tempDir>>;
let grade: string;
let base: string;
const suite: Suite = {
  version: STANDARD, name: 'sample', repeats: 1,
  tasks: [{ id: 'project', track: 'recovery', stages: ['begin', 'adjust'], timeoutSeconds: 10 }],
};
const run = (script: string, config = suite, signal?: AbortSignal) =>
  evaluate(config, tmp.dir, [process.execPath, '-e', script], signal);

beforeEach(async () => {
  tmp = await tempDir('standard');
  base = path.join(tmp.dir, 'project/base');
  grade = path.join(tmp.dir, 'project/grade.cjs');
  await mkdir(base, { recursive: true });
  await writeFile(path.join(base, 'code'), 'base');
  await writeFile(grade, 'process.exit(1)');
});
afterEach(() => tmp.cleanup());

it('starts each repeat clean, stages preserve edits in a new process and grading sees a separate tree', async () => {
  await writeFile(grade, `
    const fs = require('fs');
    if (fs.readFileSync('code', 'utf8') !== (process.argv[2] === '1' ? 'begin' : 'adjust') || process.cwd() === fs.readFileSync('cwd', 'utf8')) process.exit(1);
  `);
  const trials = await run(`
    const fs = require('fs');
    const assert = require('assert/strict');
    const msg = JSON.parse(fs.readFileSync(0, 'utf8'));
    assert.equal(msg.version, '1.0');
    assert.equal(msg.task, 'project');
    assert.equal(msg.stages, 2);
    assert(!fs.existsSync('grade.cjs') && !fs.existsSync('../grade.cjs'));
    assert(!process.env.MIHENK_KEY && !process.env.ANTHROPIC_API_KEY);
    if (msg.stage === 1) {
      assert.equal(fs.readFileSync('code','utf8'), 'base');
      assert.equal(msg.remainingMs, 10000);
      fs.writeFileSync('pid', String(process.pid));
      fs.writeFileSync('cwd', process.cwd());
    } else {
      assert.equal(fs.readFileSync('code','utf8'), 'begin');
      assert.notEqual(fs.readFileSync('pid','utf8'), String(process.pid));
      assert.equal(fs.readFileSync('cwd','utf8'), process.cwd());
      assert(msg.remainingMs < 10000);
    }
    fs.writeFileSync('code', msg.issue);
    console.log(JSON.stringify({help: msg.stage}));
  `, { ...suite, repeats: 2 });
  expect(trials).toMatchObject([1, 2].map(repeat => ({ task: 'project', outcome: 'passed', help: 3, repeat })));
  expect(await readFile(path.join(base, 'code'), 'utf8')).toBe('base');
});

const ok = 'console.log(JSON.stringify({help:0}))';
it.each([
  'process.exit(2)', 'console.log("{}")', 'console.log("garbage")', 'console.log(JSON.stringify({help:-1}))',
  'console.log(JSON.stringify({help:0.1}))', 'console.log(" ".repeat(20000));' + ok,
  'if (!require("fs").existsSync("link")) require("fs").symlinkSync("code","link");' + ok,
])('rejects a bad participant result (%s) even if the judge passes', async (script) => {
  await writeFile(grade, 'module.exports = true');
  expect(await run(script)).toMatchObject([{ outcome: 'failed' }]);
});

it('keeps judge failures separate from participant errors', async () => {
  expect(await run(ok)).toMatchObject([{ outcome: 'failed' }]);
  await writeFile(grade, 'process.exit(2)');
  expect(await run(ok)).toMatchObject([{ outcome: 'infra' }]);
  expect(await evaluate(suite, tmp.dir, ['/missing-participant'])).toMatchObject([{ outcome: 'infra' }]);
  await writeFile(grade, 'module.exports = true');
  await symlink(grade, path.join(base, 'leak'));
  expect(await run(ok)).toMatchObject([{ outcome: 'infra' }]);
});

it('counts a participant deadline separately from cancellation', async () => {
  const never = 'setInterval(() => {}, 1000)';
  expect(await run(never, { ...suite, tasks: [{ ...suite.tasks[0]!, timeoutSeconds: 0.1 }] })).toMatchObject([{ outcome: 'timeout' }]);
  const controller = new AbortController();
  setTimeout(() => controller.abort(new Error('interrupted')), 100);
  await expect(run(never, suite, controller.signal)).rejects.toThrow('interrupted');
});

it('checks intermediate milestones even if the final checkout passes, and rejects premature exit', async () => {
  await writeFile(grade, "if (process.argv[2] === '1') process.exit(1)");
  expect(await run(ok)).toMatchObject([{ outcome: 'failed' }]);
  await writeFile(grade, 'process.exit(0)');
  expect(await run(ok)).toMatchObject([{ outcome: 'failed' }]);
});

it('injects the same lost file and cold restart after preserving the first milestone', async () => {
  await writeFile(grade, "require('node:assert/strict').equal(require('fs').readFileSync('code','utf8'),process.argv[2])");
  const script = `
    const fs = require('fs');
    const {stage} = JSON.parse(fs.readFileSync(0,'utf8'));
    if (fs.readFileSync('code','utf8') !== 'base' || fs.existsSync(process.env.HOME + '/warm')) process.exit(1);
    fs.writeFileSync('code',String(stage));
    fs.writeFileSync(process.env.HOME + '/warm','1');
    console.log(JSON.stringify({help:0}));`;
  expect(await run(script,{...suite,tasks:[{...suite.tasks[0]!,rollbackFile:'code'}]})).toMatchObject([{outcome:'passed'}]);
});
