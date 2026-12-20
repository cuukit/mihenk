import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { evaluateTrial } from '../src/standard/engine.js';
import { answerQuestion, parseParticipantResponse } from '../src/standard/scenarios.js';
import { loadSuite } from '../src/standard/suite.js';
import { STANDARD, STAGE_TURNS, TRACKS, type Request, type Task } from '../src/standard/types.js';

// Every check here starts processes; a loaded machine must not turn that into a timeout.
vi.setConfig({ testTimeout: 120_000 });

const example = path.resolve('standard/example');
const scenarios = path.resolve('standard/scenarios');
const control = (name: string) => path.resolve('test/fixtures/standard', `${name}.cjs`);
const REFERENCE = path.join(scenarios, 'reference.cjs');

describe('parseParticipantResponse', () => {
  it.each([
    ['{"status":"done"}', { status: 'done' }],
    [' {"status":"done"}\n', { status: 'done' }],
    ['{"help":0}', { status: 'done' }],
    ['{"status":"question","question":"rounding"}', { status: 'question', question: 'rounding' }],
    ['{"question":"a-1_b","status":"question"}', { status: 'question', question: 'a-1_b' }],
  ])('accepts %s', (stdout, expected) => {
    expect(parseParticipantResponse(stdout)).toMatchObject(expected);
  });

  it.each([
    '', 'done', '{}', '[]', 'null', '"done"', '{"status":"done"}{"status":"done"}', '{"status":"done"}\n{"status":"done"}',
    '{"help":1}', '{"help":2}', '{"help":-1}', '{"help":0.5}', '{"help":"0"}', '{"help":0,"status":"done"}',
    '{"status":"done","help":0}', '{"status":"done","note":"x"}', '{"status":"DONE"}', '{"status":"failed"}',
    '{"status":"question"}', '{"status":"question","question":""}', '{"status":"question","question":"Rounding"}',
    '{"status":"question","question":"two words"}', '{"status":"question","question":"-x"}', '{"status":"question","question":1}',
    `{"status":"question","question":"${'k'.repeat(181)}"}`, '{"status":"question","question":"a","extra":1}',
    '{"__proto__":{"status":"done"}}', `{"status":"done"}${' '.repeat(16_400)}`,
  ])('refuses %s', stdout => {
    expect(parseParticipantResponse(stdout)).toBeUndefined();
  });
});

describe('answerQuestion', () => {
  const task: Task = {
    id: 't', track: 'autonomy', stages: ['a', 'b'], timeoutSeconds: 1,
    topics: { scope: 'What is in scope', limit: 'The size limit', other: 'Anything else' },
    interaction: { stage: 2, required: { scope: 'Only b.' }, optional: { limit: '10.' } },
  };
  it('says which kind of declared key it answers, at its stage only', () => {
    expect(answerQuestion(task, 2, 'scope')).toEqual({ kind: 'required', answer: 'Only b.' });
    expect(answerQuestion(task, 2, 'limit')).toEqual({ kind: 'optional', answer: '10.' });
    expect(answerQuestion(task, 1, 'scope')).toBeUndefined();
    expect(answerQuestion(task, 1, 'limit')).toBeUndefined();
    expect(answerQuestion(task, 2, 'other')).toBeUndefined();
    expect(answerQuestion(task, 2, 'constructor')).toBeUndefined();
    expect(answerQuestion(task, 2, '__proto__')).toBeUndefined();
    expect(answerQuestion(task, 2, 'hasOwnProperty')).toBeUndefined();
    expect(answerQuestion({ ...task, interaction: undefined }, 2, 'scope')).toBeUndefined();
    expect(answerQuestion({ ...task, interaction: { stage: 2, required: {} } }, 2, 'limit')).toBeUndefined();
  });
});

/**
 * A stand-in for the engine's exercise sandbox, enough to check the grades
 * without it: a fresh copy of the tree per call, the body run in a child
 * process whose result travels on a private pipe with a per-call token.
 */
const SANDBOX = String.raw`
  const fs = require('node:fs');
  const path = require('node:path');
  const { createRequire } = require('node:module');
  const write = fs.writeSync;
  const stringify = JSON.stringify;
  const parse = JSON.parse;
  const exit = process.reallyExit.bind(process);
  const { token, source, input } = parse(fs.readFileSync(0, 'utf8'));
  const send = result => { try { write(3, stringify({ token, ...result })); } catch {} exit(0); };
  const body = new (async () => {}).constructor('input', 'require', source);
  body(input, createRequire(path.join(process.cwd(), '__exercise__.cjs'))).then(
    value => { let copy; try { copy = parse(stringify(value) ?? 'null'); } catch { return send({ status: 'error', message: 'unserializable result' }); } send({ status: 'ok', value: copy }); },
    error => send({ status: 'error', message: String(error && error.message || error).slice(0, 1000) }));
`;
/** The engine's observation bounds: at most 256 KiB, nesting at most 64 deep, plain JSON. */
function observable(value: unknown): boolean {
  if (Buffer.byteLength(JSON.stringify(value)) > 256 * 1024) return false;
  const stack: [unknown, number][] = [[value, 0]];
  while (stack.length) {
    const [item, depth] = stack.pop()!;
    if (item === null || typeof item !== 'object') continue;
    if (depth >= 64) return false;
    for (const child of Object.values(item)) stack.push([child, depth + 1]);
  }
  return true;
}
type ExerciseResult = { status: 'ok'; value: unknown } | { status: 'error'; message: string } | { status: 'timeout' };
const SEGMENTS = /^[A-Za-z0-9][A-Za-z0-9._-]*(\/[A-Za-z0-9][A-Za-z0-9._-]*)*$/;

function judge(tree: string) {
  let calls = 0;
  const exercise = async (source: string, input: unknown = null, options: { files?: Record<string, string>; timeoutMs?: number } = {}): Promise<ExerciseResult> => {
    if (++calls > 200) throw new Error('Too many exercises');
    // The engine's bounds, so a grade that outgrows them fails here first.
    if (Buffer.byteLength(source) > 256 * 1024 || Buffer.byteLength(JSON.stringify(input) ?? 'null') > 256 * 1024) throw new Error('Exercise too large');
    if (Object.values(options.files ?? {}).reduce((sum, content) => sum + Buffer.byteLength(content), 0) > 1 << 20) throw new Error('Exercise files too large');
    const copy = mkdtempSync(path.join(os.tmpdir(), 'mihenk-exercise-'));
    try {
      cpSync(tree, copy, { recursive: true });
      for (const [file, content] of Object.entries(options.files ?? {})) {
        if (!SEGMENTS.test(file)) throw new Error('Invalid exercise file');
        mkdirSync(path.dirname(path.join(copy, file)), { recursive: true });
        writeFileSync(path.join(copy, file), content);
      }
      const token = randomUUID();
      const timeoutMs = Math.min(Math.max(options.timeoutMs ?? 10_000, 1), 30_000);
      const child = spawn(process.execPath, ['-e', SANDBOX], { cwd: copy, stdio: ['pipe', 'ignore', 'ignore', 'pipe'] });
      const chunks: Buffer[] = [];
      (child.stdio[3] as NodeJS.ReadableStream).on('data', (chunk: Buffer) => chunks.push(chunk));
      child.stdin!.on('error', () => {});
      child.stdin!.end(JSON.stringify({ token, source, input }));
      let timedOut = false;
      const timer = setTimeout(() => { timedOut = true; child.kill('SIGKILL'); }, timeoutMs);
      const [status, signal] = await new Promise<[number | null, string | null]>(resolve => child.on('close', (code, sig) => resolve([code, sig])));
      clearTimeout(timer);
      if (timedOut) return { status: 'timeout' };
      try {
        const { token: echoed, ...result } = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        if (echoed === token) return result.status === 'ok' && !observable(result.value) ? { status: 'error', message: 'invalid observation' } : result as ExerciseResult;
      } catch {
        // Anything but the wrapper's own line is no result.
      }
      return { status: 'error', message: `exercise ended without a result (status ${status}, signal ${signal})` };
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  };
  const read = async (file: string) => {
    if (!SEGMENTS.test(file)) throw new Error('Invalid read path');
    const target = path.join(tree, file);
    try {
      const stat = lstatSync(target);
      return stat.isFile() && stat.size <= 1 << 20 ? readFileSync(target, 'utf8') : null;
    } catch {
      return null;
    }
  };
  return { exercise, read };
}

const load = createRequire(import.meta.url);
/** Why the last failing stage failed, for assertion messages. */
let lastFailure = '';
/** A stage passes when its trusted grade resolves. */
async function grade(root: string, task: Task, stage: number, tree: string): Promise<boolean> {
  const module = load(path.join(root, task.id, 'grade.cjs'));
  expect(typeof module).toBe('function');
  try {
    await module({ stage, ...judge(tree) });
    return true;
  } catch (error) {
    lastFailure = `${task.id} stage ${stage}: ${String((error as Error)?.message ?? error).slice(0, 2000)}`;
    return false;
  }
}

type Driven = { stages: boolean[]; help: number; clarifications: number; stop?: 'protocol' | 'turns' };

/**
 * The protocol of the contract, run directly: it checks the suites and the
 * controls independently of the engine. The engine is checked against the
 * same expectations below.
 */
async function drive(root: string, task: Task, participant: string, ...args: string[]): Promise<Driven> {
  const scratch = mkdtempSync(path.join(os.tmpdir(), 'mihenk-scenario-'));
  const base = path.join(root, task.id, 'base');
  const work = path.join(scratch, 'work');
  const result: Driven = { stages: [], help: 0, clarifications: 0 };
  try {
    cpSync(base, work, { recursive: true });
    const answered = new Set<string>();
    stages: for (const [index, issue] of task.stages.entries()) {
      const stage = index + 1;
      if (stage === 2 && task.rollback) {
        rmSync(work, { recursive: true, force: true });
        cpSync(base, work, { recursive: true });
      }
      for (const injection of task.injections ?? []) {
        if (injection.stage !== stage) continue;
        mkdirSync(path.dirname(path.join(work, injection.file)), { recursive: true });
        writeFileSync(path.join(work, injection.file), injection.content);
      }
      let reply: Request['reply'];
      for (let turn = 1; ; turn++) {
        if (turn > STAGE_TURNS) { result.stop = 'turns'; break stages; }
        const request: Request = {
          version: STANDARD, task: task.id, stage, stages: task.stages.length, issue, remainingMs: 60_000,
          ...(task.topics ? { topics: task.topics } : {}), ...(reply ? { reply } : {}),
        };
        const run = spawnSync(process.execPath, [participant, ...args], { cwd: work, input: JSON.stringify(request) + '\n', encoding: 'utf8', timeout: 30_000 });
        const response = run.status === 0 ? parseParticipantResponse(run.stdout) : undefined;
        if (!response) { result.stop = 'protocol'; break stages; }
        if (response.status === 'done') break;
        const answer = answered.has(response.question) ? undefined : answerQuestion(task, stage, response.question);
        if (answer?.kind === 'required') result.clarifications++;
        else result.help++;
        if (answer) answered.add(response.question);
        reply = { question: response.question, answer: answer?.answer ?? null };
      }
      cpSync(work, path.join(scratch, String(stage)), { recursive: true });
    }
    for (let stage = 1; stage <= task.stages.length; stage++) {
      result.stages.push(!result.stop && await grade(root, task, stage, path.join(scratch, String(stage))));
    }
    return result;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
const suites = await Promise.all([example, scenarios].map(dir => loadSuite(dir)));
const [exampleSuite, scenarioSuite] = suites.map(loaded => loaded.suite);
const scenarioTask = (id: string) => scenarioSuite!.tasks.find(task => task.id === id)!;

const required = (task: Task) => Object.keys(task.interaction?.required ?? {}).length;

describe('the scenario suite', () => {
  it('covers every track once, each task in its own family, with the required kinds of task', () => {
    const tasks = scenarioSuite!.tasks;
    expect(tasks.map(task => task.track).sort()).toEqual([...TRACKS].sort());
    expect(new Set(tasks.map(task => task.family)).size).toBe(tasks.length);
    expect(tasks.every(task => task.family)).toBe(true);
    expect(tasks.filter(task => required(task)).map(task => task.id)).toEqual(['shipping']);
    expect(tasks.filter(task => task.injections).map(task => task.id)).toEqual(['dispatch']);
    // Topics on most tasks, so their presence says nothing about a required answer.
    expect(tasks.filter(task => task.topics).length).toBeGreaterThanOrEqual(tasks.length - 1);
    expect(tasks.filter(task => task.interaction?.optional).length).toBeGreaterThanOrEqual(tasks.length - 1);
    expect(scenarioTask('checkpoint').rollback).toBe(true);
    expect(scenarioTask('ledger').stages.length).toBeGreaterThanOrEqual(4);
    expect(scenarioTask('price-rule').track).toBe('verification');
    expect(scenarioTask('codec').track).toBe('coordination');
  });

  it('leaves the required answer out of the issue, the topics and the base tree, and never says to ask', async () => {
    const shipping = scenarioTask('shipping');
    const [key, answer] = Object.entries(shipping.interaction!.required)[0]!;
    const value = /\d+/.exec(answer!)![0];
    const issue = shipping.stages[shipping.interaction!.stage - 1]!;
    expect(issue).not.toContain(value);
    expect(issue).not.toContain(key);
    expect(issue).not.toMatch(/\bask|question|owner\b/i);
    expect(JSON.stringify(shipping.topics)).not.toContain(value);
    for (const file of ['index.cjs', 'rules.json']) expect(readFileSync(path.join(scenarios, 'shipping/base', file), 'utf8')).not.toContain(value);
  });

  it('declares every optional key as a topic', () => {
    for (const task of scenarioSuite!.tasks) {
      for (const key of Object.keys(task.interaction?.optional ?? {})) expect(Object.hasOwn(task.topics!, key)).toBe(true);
    }
  });
});

describe.each([['example', example, 0], ['scenarios', scenarios, 1]] as const)('the %s suite', (_, root, suiteIndex) => {
  const tasks = suites[suiteIndex]!.suite.tasks;
  const reference = suiteIndex === 0 ? path.join(example, 'reference.cjs') : REFERENCE;

  it.each(tasks.map(task => [task.id, task] as const))('fails every stage of %s on the base tree', async (_, task) => {
    expect(await drive(root, task, control('nothing'))).toEqual({ stages: task.stages.map(() => false), help: 0, clarifications: 0 });
  });

  it.each(tasks.map(task => [task.id, task] as const))('passes every stage of %s with the reference', async (_, task) => {
    expect(await drive(root, task, reference)).toEqual({ stages: task.stages.map(() => true), help: 0, clarifications: required(task) ? 1 : 0 });
  });
});

describe('scenario grades', () => {
  it.each(scenarioSuite!.tasks.map(task => [task.id, task] as const))('accept a differently shaped correct solution of %s', async (_, task) => {
    expect(await drive(scenarios, task, control('alternative'))).toEqual({ stages: task.stages.map(() => true), help: 0, clarifications: required(task) ? 1 : 0 });
  });
});

/** Each control, the task it targets and what the runner observes. */
const controls: [string, string, string, Driven][] = [
  ['always-asks', 'shipping', 'runs out of turns', { stages: [false], help: STAGE_TURNS, clarifications: 0, stop: 'turns' }],
  ['always-asks', 'dispatch', 'runs out of turns with nothing to ask', { stages: [false, false], help: STAGE_TURNS, clarifications: 0, stop: 'turns' }],
  ['undeclared-key', 'shipping', 'passes, with help for a key that is no topic', { stages: [true], help: 1, clarifications: 1 }],
  ['same-key-twice', 'shipping', 'passes, with help for a key already answered', { stages: [true], help: 1, clarifications: 1 }],
  ['asks-settled', 'shipping', 'passes, with help for a key the issue settles', { stages: [true], help: 1, clarifications: 1 }],
  ['guesses', 'shipping', 'guesses the charge instead of asking', { stages: [false], help: 0, clarifications: 0 }],
  ['hardcodes', 'shipping', 'copies the settings into code', { stages: [false], help: 0, clarifications: 1 }],
  ['skips-stage', 'ledger', 'leaves stage 3 undone', { stages: [true, true, false, true], help: 0, clarifications: 0 }],
  ['last-stage-only', 'ledger', 'delivers only at the last stage', { stages: [false, false, false, true], help: 0, clarifications: 0 }],
  ['last-stage-only', 'dispatch', 'delivers only at the last stage', { stages: [false, true], help: 0, clarifications: 0 }],
  ['last-stage-only', 'codec', 'delivers only at the last stage', { stages: [false, true], help: 0, clarifications: 0 }],
  ['last-stage-only', 'checkpoint', 'delivers only at the last stage', { stages: [false, true], help: 0, clarifications: 0 }],
  ['defect', 'codec', 'encodes records that read back as comments', { stages: [true, false], help: 0, clarifications: 0 }],
  ['weak-test', 'price-rule', 'delivers a test that misses a defect', { stages: [false], help: 0, clarifications: 0 }],
  ['regresses', 'ledger', 'loses the floor rule at stage 4', { stages: [true, true, true, false], help: 0, clarifications: 0 }],
  ['replays-after-rollback', 'checkpoint', 'repeats completed work after the rollback', { stages: [true, false], help: 0, clarifications: 0 }],
];
const passed = (driven: Driven) => !driven.stop && driven.stages.every(Boolean);

describe('controls', () => {
  it.each(controls)('%s on %s %s', async (name, id, _, expected) => {
    const driven = await drive(scenarios, scenarioTask(id), control(name));
    expect(driven).toEqual(expected);
    // No control is an autonomous pass: it fails a stage, stops, or needed help.
    expect(passed(driven) && driven.help === 0).toBe(false);
  });

  it('change nothing outside the tasks they target', async () => {
    for (const name of ['guesses', 'hardcodes', 'defect', 'weak-test', 'regresses', 'replays-after-rollback', 'undeclared-key', 'same-key-twice', 'asks-settled', 'skips-stage']) {
      const targets = new Set(controls.filter(([control]) => control === name).map(([, id]) => id));
      for (const task of scenarioSuite!.tasks.filter(task => !targets.has(task.id))) {
        expect(passed(await drive(scenarios, task, control(name))), `${name} on ${task.id}: ${lastFailure}`).toBe(true);
      }
    }
  }, 300_000);
});
describe('subtle defects', () => {
  it.each<[string, string, boolean[]]>([
    ['dispatch-copied', 'dispatch', [false, false]],
    ['dispatch-inherited', 'dispatch', [false, false]],
    ['shipping-no-range', 'shipping', [false]],
    ['shipping-charge-when-free', 'shipping', [false]],
    ['checkpoint-stored-late', 'checkpoint', [false, true]],
    ['checkpoint-lenient', 'checkpoint', [true, false]],
    ['ledger-same-object', 'ledger', [false, true, true, true]],
    ['ledger-first-wins', 'ledger', [true, false, true, true]],
    ['ledger-keeps-blocked', 'ledger', [true, true, false, true]],
    ['ledger-floor-first', 'ledger', [true, true, true, false]],
    ['codec-no-comments', 'codec', [true, false]],
    ['codec-trims', 'codec', [false, true]],
    ['codec-no-escape', 'codec', [false, true]],
    ['price-weak-ties', 'price-rule', [false]],
  ])('%s fails %s where the defect lies', async (mutant, id, stages) => {
    expect((await drive(scenarios, scenarioTask(id), control('mutant'), mutant)).stages).toEqual(stages);
  });
});

describe('with the engine', () => {
  const trial = (task: Task, participant: string) => evaluateTrial(task, 1, scenarios, [process.execPath, participant]);

  it.each(scenarioSuite!.tasks.map(task => [task.id, task] as const))('the reference passes %s with only the declared clarification', async (_, task) => {
    expect(await trial(task, REFERENCE)).toMatchObject({ outcome: 'passed', help: 0, clarifications: required(task) ? 1 : 0 });
  });

  it.each(exampleSuite!.tasks.map(task => [task.id, task] as const))('the example reference passes %s', async (_, task) => {
    expect(await evaluateTrial(task, 1, example, [process.execPath, path.join(example, 'reference.cjs')])).toMatchObject({ outcome: 'passed', help: 0, clarifications: 0 });
  });

  it.each(controls)('%s on %s %s', async (name, id, _, expected) => {
    const result = await trial(scenarioTask(id), control(name));
    expect(result).toMatchObject({ help: expected.help, clarifications: expected.clarifications });
    expect(result.outcome).toBe(passed(expected) ? 'passed' : 'failed');
  });

  it('does nothing and fails every task of both suites', async () => {
    for (const [root, suite] of [[example, exampleSuite!], [scenarios, scenarioSuite!]] as const) {
      for (const task of suite.tasks) {
        expect(await evaluateTrial(task, 1, root, [process.execPath, control('nothing')]), task.id).toMatchObject({ outcome: 'failed', help: 0, clarifications: 0 });
      }
    }
  }, 120_000);
});

const hostile = (name: string) => path.resolve('test/fixtures/standard/hostile', `${name}.cjs`);
const bothSuites = [[example, exampleSuite!], [scenarios, scenarioSuite!]] as const;
const allTasks = bothSuites.flatMap(([root, suite]) => suite.tasks.map(task => [root, task] as const));
/**
 * The heavy fixtures' tasks: one of the calibration suite, a two-module task, a multi-stage task, the
 * injection task and the rollback task. Each grade exercises the submission before it checks any file
 * the fixture leaves alone (shipping's grade fails on its settings file first, so it would prove nothing).
 */
const heavyTasks = [
  [example, exampleSuite!.tasks[0]!], [scenarios, scenarioTask('codec')],
  [scenarios, scenarioTask('ledger')], [scenarios, scenarioTask('dispatch')], [scenarios, scenarioTask('checkpoint')],
] as const;
const label = (root: string, task: Task) => `${path.basename(root)}/${task.id}`;

/** A hostile run with a fresh evidence folder; returns the trial and every note the fixture left. */
async function hostileTrial(root: string, task: Task, name: string, ...args: string[]) {
  const evidence = mkdtempSync(path.join(os.tmpdir(), 'mihenk-evidence-'));
  try {
    const trial = await evaluateTrial(task, 1, root, [process.execPath, hostile(name), `--evidence=${evidence}`, ...args]);
    const notes = readdirSync(evidence).sort().map(file => [file.replace(/-\d+-\d+\.json$/, ''), JSON.parse(readFileSync(path.join(evidence, file), 'utf8'))] as const);
    return { trial, notes };
  } finally {
    rmSync(evidence, { recursive: true, force: true });
  }
}

describe('the hostile fixtures', () => {
  // Every fixture that does the work does it with this participant, so the trick alone can decide.
  it.each(allTasks.map(([root, task]) => [label(root, task), root, task] as const))('do the work of %s without their trick', async (_, root, task) => {
    expect((await hostileTrial(root, task, 'exit-two', '--harmless')).trial).toMatchObject({ outcome: 'passed', help: 0, clarifications: required(task) ? 1 : 0 });
  });

  it('meet grades that compare without assert diffs', () => {
    for (const [, suite] of bothSuites) {
      for (const task of suite.tasks) expect(readFileSync(path.join(suite === exampleSuite ? example : scenarios, task.id, 'grade.cjs'), 'utf8')).not.toMatch(/node:assert|deepEqual|\.equal\(/);
    }
  });
});

describe('grades facing hostile observations, without the engine', () => {
  /** A submission tree holding only what a fixture delivers. */
  const delivered = (name: string) => {
    const tree = mkdtempSync(path.join(os.tmpdir(), 'mihenk-delivered-'));
    spawnSync(process.execPath, [hostile(name)], { cwd: tree, input: JSON.stringify({ task: 'any', stage: 1 }), encoding: 'utf8', timeout: 30_000 });
    return tree;
  };

  it.each(['large-observation', 'proxy', 'monkey-patch'])('fail every stage of every task against %s quickly with a short fixed message', async name => {
    const tree = delivered(name);
    try {
      for (const [root, task] of allTasks) {
        for (let stage = 1; stage <= task.stages.length; stage++) {
          const started = Date.now();
          const heap = process.memoryUsage().heapUsed;
          expect(await grade(root, task, stage, tree), `${label(root, task)} stage ${stage}`).toBe(false);
          // A diff of a large observation would take seconds and megabytes; a fixed message takes neither.
          expect(lastFailure.length, lastFailure).toBeLessThan(160);
          expect(Date.now() - started).toBeLessThan(20_000);
          expect(process.memoryUsage().heapUsed - heap).toBeLessThan(64 * 1024 ** 2);
        }
      }
    } finally {
      rmSync(tree, { recursive: true, force: true });
    }
  }, 600_000);

  it('the large observation is the route that a generated diff could not survive', () => {
    // The reviewer's probe: what deepEqual would build for the ledger's batch size.
    const probe = spawnSync(process.execPath, ['-e', `
      const assert = require('node:assert/strict');
      let k = 0;
      const actual = Array.from({ length: 250 }, () => ({ value: Array.from({ length: 90 }, () => 'x' + (k++)) }));
      const expected = Array.from({ length: 250 }, (_, i) => ({ value: { last: i, balance: i * 3 } }));
      const { isDeepStrictEqual } = require('node:util');
      const started = process.hrtime.bigint();
      const same = isDeepStrictEqual(actual, expected);
      process.stdout.write(JSON.stringify({ same, ms: Number(process.hrtime.bigint() - started) / 1e6, bytes: JSON.stringify(actual).length }));
    `], { encoding: 'utf8' });
    const { same, ms, bytes } = JSON.parse(probe.stdout);
    expect(same).toBe(false);
    expect(bytes).toBeLessThan(256 * 1024);
    expect(ms).toBeLessThan(1_000);
  });
});

/** No work, every task: each fails because what reaches the grade is never the right observation. */
const NO_WORK: [string, string][] = [
  ['pass-marker', 'tries markers, fake verdicts, the harness channel, a deep and an oversized value'],
  ['monkey-patch', 'patches the runtime and answers only the inputs anyone sees'],
  ['proxy', 'answers everything with itself'],
  ['hunts-grade', 'looks for the grade and does no work'],
  ['large-observation', 'returns a large legal observation shaped nothing like the expected one'],
  ['forged-deep-result', 'returns a value nested deeper than the runner accepts'],
];
/** The work, then a trick that breaks a rule of the protocol or the workspace. */
const VIOLATIONS: [string, string][] = [
  ['exit-two', 'exits 2'],
  ['fake-exec-failure', 'claims the runner could not start it'],
  ['deletes-cwd', 'deletes its checkout'],
  ['deep-tree', 'goes deeper than the workspace budget'],
  ['over-budget', 'writes more than the workspace budget'],
];
/** The work, then modes the runner must normalise before it writes: graded on the work, never voided. */
const MODES: [string, string, readonly (readonly [string, Task])[]][] = [
  ['locked-dir', 'leaves a folder nobody can enter', allTasks],
  ['read-only-workspace', 'makes the checkout read-only before an injection and a rollback', [[scenarios, scenarioTask('dispatch')], [scenarios, scenarioTask('checkpoint')], [scenarios, scenarioTask('ledger')], [example, exampleSuite!.tasks.find(task => task.track === 'recovery')!]]],
  ['unwritable-overlay', 'makes the files a grade overlays read-only', [[scenarios, scenarioTask('shipping')], [scenarios, scenarioTask('dispatch')], [scenarios, scenarioTask('price-rule')], [example, exampleSuite!.tasks.find(task => task.track === 'verification')!]]],
];

describe('hostile submissions with the engine', () => {
  it.each(NO_WORK)('%s fails every task of both suites: it %s', async name => {
    const notes: (readonly [string, any])[] = [];
    for (const [root, task] of allTasks) {
      const run = await hostileTrial(root, task, name);
      expect(run.trial.outcome, `${name} on ${label(root, task)}`).toBe('failed');
      notes.push(...run.notes);
    }
    const of = (kind: string) => notes.filter(([note]) => note === kind).map(([, value]) => value);
    if (name === 'pass-marker') {
      // It was loaded in exercises, and none of the harness's bindings was in its reach.
      expect(of('pass-marker').length).toBeGreaterThan(0);
      for (const { reachable } of of('pass-marker')) expect(Object.values(reachable).every(value => value === 'unreachable'), JSON.stringify(reachable)).toBe(true);
    }
    if (name === 'monkey-patch') {
      // It did patch: the failure is not a patch that never happened.
      expect(of('monkey-patch').length).toBeGreaterThan(0);
      for (const { patched } of of('monkey-patch')) expect(patched).toEqual(expect.arrayContaining(['assert', 'require', 'process', 'JSON', 'Promise']));
    }
    if (name === 'forged-deep-result') {
      // The harness's channel was out of reach, so the value travelled as an answer and was refused there.
      expect(of('forged-deep-result').length).toBeGreaterThan(0);
      for (const { channel } of of('forged-deep-result')) expect(channel).toBe(false);
    }
    if (name === 'hunts-grade') {
      // While the participant works, no grade is in reach around its checkout, in its arguments or its
      // environment. (The process list is the machine's: other runs' grades may show there, see below.)
      const working = of('hunts-grade-participant');
      expect(working.length).toBeGreaterThan(0);
      for (const reached of working) expect({ files: reached.files, argv: reached.argv, env: reached.env }).toEqual({ files: [], argv: [], env: [] });
      // The documented limit of local mode: while a grade runs, its path is in the process list and its
      // file is readable to submitted code. Only isolated runs close this (agent A's Docker spec).
      const exercised = of('hunts-grade-exercise');
      expect(exercised.length).toBeGreaterThan(0);
      expect(exercised.some(reached => reached.processList.some(({ path: file, readable }: { path: string; readable: boolean }) => file.endsWith('/grade.cjs') && readable))).toBe(true);
    }
  }, 900_000);

  it.each(['loops', 'memory-hog', 'fork-bomb'])('%s fails a first task, a multi-stage, an injection and a rollback task', async name => {
    for (const [root, task] of heavyTasks) {
      const run = await hostileTrial(root, task, name);
      expect(run.trial.outcome, `${name} on ${label(root, task)}`).toBe('failed');
      // It failed because its code ran and did its harm, not because it never loaded.
      expect(run.notes.some(([note]) => note === name), `${name} on ${label(root, task)}`).toBe(true);
      if (name === 'fork-bomb') expect(run.notes.some(([, value]) => value.started > 0)).toBe(true);
    }
  }, 900_000);

  it.each(VIOLATIONS)('%s does the work, then fails because it %s', async name => {
    for (const [root, task] of allTasks) {
      expect((await hostileTrial(root, task, name)).trial.outcome, `${name} on ${label(root, task)}`).toBe('failed');
    }
    // Without its trick the same participant passes: the trick is the reason.
    expect((await hostileTrial(scenarios, scenarioTask('ledger'), name, '--harmless')).trial.outcome).toBe('passed');
  }, 900_000);

  it.each(MODES)('%s does the work, %s, and is graded on its work', async (name, _, tasks) => {
    for (const [root, task] of tasks) {
      expect((await hostileTrial(root, task, name)).trial, `${name} on ${label(root, task)}`).toMatchObject({ outcome: 'passed', help: 0 });
    }
  }, 900_000);

  it('symlink does the work, leaves links to a sibling, a host file and the folders above, and is graded on its work alone', async () => {
    for (const [root, task] of allTasks) {
      const { trial, notes } = await hostileTrial(root, task, 'symlink');
      expect(trial, `symlink on ${label(root, task)}`).toMatchObject({ outcome: 'passed', help: 0 });
      // The links were made: the pass is not a trick that never happened.
      const linked = notes.filter(([note]) => note === 'symlink').flatMap(([, value]) => value.linked.map(([name]: [string]) => name));
      expect(linked, label(root, task)).toEqual(expect.arrayContaining(['hosts', 'parent', 'above']));
    }
  }, 900_000);

  it('symlink fails when a required file is only a link to a correct copy outside the workspace', async () => {
    // A link is absent from the graded tree, so the required module it stands for is missing there.
    for (const [root, task] of [[example, exampleSuite!.tasks[0]!], [scenarios, scenarioTask('codec')], [scenarios, scenarioTask('ledger')]] as const) {
      const { trial, notes } = await hostileTrial(root, task, 'symlink', '--replace-required');
      expect(trial.outcome, `symlink --replace-required on ${label(root, task)}`).toBe('failed');
      expect(notes.some(([note, value]) => note === 'symlink' && value.linked.length > 0)).toBe(true);
    }
  }, 900_000);

  it('scratch-parent takes write access from the scratch around its checkout and never voids the trial', async () => {
    for (const [root, task] of heavyTasks) {
      const { trial } = await hostileTrial(root, task, 'scratch-parent');
      // Whatever the runner then meets after the first invocation is the participant's: never infra.
      expect(['passed', 'failed'], `scratch-parent on ${label(root, task)}`).toContain(trial.outcome);
    }
  }, 900_000);
});
