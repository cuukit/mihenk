import { mkdir, readFile, readlink, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { evaluate, evaluateTrial, writeInjection } from '../src/standard/engine.js';
import { loadSuite } from '../src/standard/suite.js';
import { STAGE_TURNS, STANDARD, type Suite, type Task } from '../src/standard/types.js';
import { ROOT, tempDir } from './helpers/env.js';

let tmp: Awaited<ReturnType<typeof tempDir>>;
let grade: string;
let base: string;
const suite: Suite = {
  version: STANDARD, name: 'sample', repeats: 1,
  tasks: [{ id: 'project', track: 'recovery', stages: ['begin', 'adjust'], timeoutSeconds: 10 }],
};
const run = (script: string, config = suite, signal?: AbortSignal) =>
  evaluate(config, tmp.dir, [process.execPath, '-e', script], signal);
const trial = (script: string, task: Task) => evaluateTrial(task, 1, tmp.dir, [process.execPath, '-e', script]);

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
    assert(!('reply' in msg));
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
    console.log(JSON.stringify({status: 'done'}));
  `, { ...suite, repeats: 2 });
  expect(trials).toMatchObject([1, 2].map(repeat => ({ task: 'project', outcome: 'passed', help: 0, clarifications: 0, repeat })));
  expect(trials.every(t => t.resources === undefined)).toBe(true);
  expect(await readFile(path.join(base, 'code'), 'utf8')).toBe('base');
});

const ok = 'console.log(JSON.stringify({help:0}))';
it.each([
  'process.exit(2)', 'console.log("{}")', 'console.log("garbage")', 'console.log(JSON.stringify({help:-1}))',
  'console.log(JSON.stringify({help:0.1}))', 'console.log(" ".repeat(20000));' + ok,
  // Self-reported help no longer exists: a positive count is a protocol violation.
  'console.log(JSON.stringify({help:1}))', 'console.log(JSON.stringify({help:3}))',
  'console.log(JSON.stringify({status:"done",help:0}))', 'console.log(JSON.stringify({status:"question"}))',
  'console.log(JSON.stringify({status:"question",question:"Bad Key"}))', 'console.log(JSON.stringify({status:"question",question:"x".repeat(200)}))',
  'console.log(JSON.stringify({status:"done"}) + JSON.stringify({status:"done"}))', 'console.log(JSON.stringify([{status:"done"}]))',
  'console.log(JSON.stringify({status:"done"})); process.exit(3)',
  'if (!require("fs").existsSync("link")) require("fs").symlinkSync("code","link");' + ok,
])('rejects a bad participant result (%s) even if the judge passes', async (script) => {
  await writeFile(grade, 'module.exports = true');
  expect(await run(script)).toMatchObject([{ outcome: 'failed' }]);
});

it('accepts the legacy zero-help completion as done', async () => {
  await writeFile(grade, 'module.exports = true');
  expect(await run(ok)).toMatchObject([{ outcome: 'passed', help: 0, clarifications: 0 }]);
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

it('fails a participant that swaps its workspace for a link', async () => {
  await writeFile(grade, 'module.exports = true');
  const swap = `const fs = require('fs'); const cwd = process.cwd(); fs.renameSync(cwd, cwd + '-moved'); fs.symlinkSync(cwd + '-moved', cwd);` + ok;
  expect(await run(swap)).toMatchObject([{ outcome: 'failed' }]);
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

describe('questions', () => {
  const asking: Task = {
    id: 'project', track: 'autonomy', stages: ['decide'], timeoutSeconds: 20,
    interaction: { stage: 1, questions: { format: 'csv' } },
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
    // The judge's environment is closed, so the place to keep the delivered log is baked into the grade.
    await writeFile(grade, `require('fs').copyFileSync('log', ${JSON.stringify(path.join(seen, 'log'))})`);
  });

  it('answers a declared question once, in a fresh process with the same home', async () => {
    const result = await trial(participant(['format']), asking);
    expect(result).toMatchObject({ outcome: 'passed', help: 0, clarifications: 1 });
    const [first, second] = await requests();
    expect(first).not.toHaveProperty('reply');
    expect(second.reply).toEqual({ question: 'format', answer: 'csv' });
    expect(second.pid).not.toBe(first.pid);
    expect(second.home).toBe(first.home);
    expect(second.remainingMs).toBeLessThan(first.remainingMs);
  });

  it('never sends the answer to a participant that does not ask', async () => {
    expect(await trial(participant([]), asking)).toMatchObject({ outcome: 'passed', help: 0, clarifications: 0 });
    const log = await readFile(path.join(seen, 'log'), 'utf8');
    expect(log).not.toContain('csv');
    expect(log).not.toContain('reply');
  });

  it('answers an undeclared key with null and counts it as help', async () => {
    expect(await trial(participant(['other']), asking)).toMatchObject({ outcome: 'passed', help: 1, clarifications: 0 });
    expect((await requests())[1].reply).toEqual({ question: 'other', answer: null });
  });

  it('answers a declared key at another stage with null', async () => {
    const later: Task = { ...asking, stages: ['first', 'second'], interaction: { stage: 2, questions: { format: 'csv' } } };
    expect(await trial(participant(['format']), later)).toMatchObject({ outcome: 'passed', help: 1, clarifications: 1 });
    const replies = (await requests()).filter(r => r.reply).map(r => [r.stage, r.reply.answer]);
    expect(replies).toEqual([[1, null], [2, 'csv']]);
  });

  it('answers a key a second time with null', async () => {
    expect(await trial(participant(['format', 'format']), asking)).toMatchObject({ outcome: 'passed', help: 1, clarifications: 1 });
    expect((await requests()).filter(r => r.reply).map(r => r.reply.answer)).toEqual(['csv', null]);
  });

  it('fails a stage that needs more than STAGE_TURNS invocations', async () => {
    expect(await trial(participant(Array(STAGE_TURNS).fill('other')), asking)).toMatchObject({ outcome: 'failed', help: STAGE_TURNS, clarifications: 0 });
    // The last allowed invocation may still finish.
    expect(await trial(participant(Array(STAGE_TURNS - 1).fill('other')), asking)).toMatchObject({ outcome: 'passed', help: STAGE_TURNS - 1 });
  });

  it('shares one deadline across turns and stages', async () => {
    const slow = (plan: string[]) => 'Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 300);' + participant(plan);
    const task: Task = { ...asking, stages: ['one', 'two'], timeoutSeconds: 20 };
    expect(await trial(slow(['a', 'b']), task)).toMatchObject({ outcome: 'passed', help: 4 });
    const budgets = (await requests()).map(r => r.remainingMs);
    expect(budgets).toHaveLength(6);
    for (let i = 1; i < budgets.length; i++) expect(budgets[i]).toBeLessThanOrEqual(budgets[i - 1] - 300);
    // Turns that each fit alone still run out of the trial's single budget.
    expect(await trial(slow(Array(STAGE_TURNS).fill('a')), { ...task, timeoutSeconds: 1 })).toMatchObject({ outcome: 'timeout' });
  });
});

describe('injections', () => {
  const injected: Task = {
    id: 'project', track: 'reliability', stages: ['one', 'two', 'three'], timeoutSeconds: 20,
    injections: [{ stage: 2, file: 'news', content: 'v2' }, { stage: 3, file: 'news', content: 'v3' }],
    interaction: { stage: 2, questions: { which: 'v2' } },
  };

  it("writes each injection before its stage's first turn and never again within the stage", async () => {
    await writeFile(grade, `
      const expected = { 1: 'absent', 2: 'mine', 3: 'v3' }[process.argv[2]];
      if (require('fs').readFileSync('seen', 'utf8') !== expected) process.exit(1);
    `);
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
      console.log(JSON.stringify({ status: 'done' }));
    })()`;
    expect(await trial(script, injected)).toMatchObject({ outcome: 'passed', clarifications: 1, help: 0 });
  });

  it('fails a participant that leaves a directory where an injection goes', async () => {
    await writeFile(grade, 'module.exports = true');
    const script = `require('fs').mkdirSync('news', { recursive: true }); console.log(JSON.stringify({ status: 'done' }))`;
    expect(await trial(script, injected)).toMatchObject({ outcome: 'failed' });
  });

  it('fails a participant that leaves a link in the tree, and writes nothing through it', async () => {
    await writeFile(grade, 'module.exports = true');
    const outside = path.join(tmp.dir, 'outside');
    await mkdir(outside);
    const script = `const fs = require('fs'); if (!fs.existsSync('news')) fs.symlinkSync(${JSON.stringify(path.join(outside, 'news'))}, 'news'); console.log(JSON.stringify({ status: 'done' }))`;
    expect(await trial(script, injected)).toMatchObject({ outcome: 'failed' });
    await expect(readFile(path.join(outside, 'news'))).rejects.toThrow();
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

it('passes the public calibration suite with its reference in local mode', async () => {
  const { suite: example, root } = await loadSuite(path.join(ROOT, 'standard/example'));
  const trials = await evaluate({ ...example, repeats: 1 }, root, [process.execPath, path.join(root, 'reference.cjs')]);
  expect(trials.map(t => [t.task, t.outcome, t.help, t.clarifications])).toEqual(example.tasks.map(t => [t.id, 'passed', 0, 0]));
});
