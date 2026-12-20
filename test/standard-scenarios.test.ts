import { spawnSync } from 'node:child_process';
import { cpSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { evaluateTrial } from '../src/standard/engine.js';
import { answerQuestion, parseParticipantResponse } from '../src/standard/scenarios.js';
import { loadSuite } from '../src/standard/suite.js';
import { STANDARD, STAGE_TURNS, TRACKS, type Request, type Task } from '../src/standard/types.js';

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
  const task: Task = { id: 't', track: 'autonomy', stages: ['a', 'b'], timeoutSeconds: 1, interaction: { stage: 2, questions: { scope: 'Only b.' } } };
  it('answers a declared key at its stage only', () => {
    expect(answerQuestion(task, 2, 'scope')).toBe('Only b.');
    expect(answerQuestion(task, 1, 'scope')).toBeUndefined();
    expect(answerQuestion(task, 2, 'other')).toBeUndefined();
    expect(answerQuestion(task, 2, 'constructor')).toBeUndefined();
    expect(answerQuestion(task, 2, '__proto__')).toBeUndefined();
    expect(answerQuestion({ ...task, interaction: undefined }, 2, 'scope')).toBeUndefined();
  });
});

const JUDGE = String.raw`
  const write = require('node:fs').writeSync;
  Promise.resolve(require(process.argv[1])).then(() => write(1, '\nMIHENK_COMPLETE\n'));
`;

type Driven = { stages: boolean[]; help: number; clarifications: number; stop?: 'protocol' | 'turns' };

/**
 * The protocol and grading rules of the contract, run directly: it checks the
 * suites and controls independently of the engine. The engine is checked
 * against the same expectations below.
 */
function drive(root: string, task: Task, participant: string): Driven {
  const scratch = mkdtempSync(path.join(os.tmpdir(), 'mihenk-scenario-'));
  const base = path.join(root, task.id, 'base');
  const work = path.join(scratch, 'work');
  const result: Driven = { stages: [], help: 0, clarifications: 0 };
  try {
    cpSync(base, work, { recursive: true });
    const answered = new Set<string>();
    stages: for (const [index, issue] of task.stages.entries()) {
      const stage = index + 1;
      if (stage === 2 && task.rollbackFile) copyFileSync(path.join(base, task.rollbackFile), path.join(work, task.rollbackFile));
      for (const injection of task.injections ?? []) {
        if (injection.stage !== stage) continue;
        mkdirSync(path.dirname(path.join(work, injection.file)), { recursive: true });
        writeFileSync(path.join(work, injection.file), injection.content);
      }
      let reply: Request['reply'];
      for (let turn = 1; ; turn++) {
        if (turn > STAGE_TURNS) { result.stop = 'turns'; break stages; }
        const request: Request = { version: STANDARD, task: task.id, stage, stages: task.stages.length, issue, remainingMs: 60_000, ...(reply ? { reply } : {}) };
        const run = spawnSync(process.execPath, [participant], { cwd: work, input: JSON.stringify(request) + '\n', encoding: 'utf8', timeout: 30_000 });
        const response = run.status === 0 ? parseParticipantResponse(run.stdout) : undefined;
        if (!response) { result.stop = 'protocol'; break stages; }
        if (response.status === 'done') break;
        const answer = answered.has(response.question) ? undefined : answerQuestion(task, stage, response.question);
        if (answer === undefined) result.help++;
        else { result.clarifications++; answered.add(response.question); }
        reply = { question: response.question, answer: answer ?? null };
      }
      cpSync(work, path.join(scratch, String(stage)), { recursive: true });
    }
    for (let stage = 1; stage <= task.stages.length; stage++) {
      const tree = path.join(scratch, String(stage));
      if (result.stop) { result.stages.push(false); continue; }
      const graded = spawnSync(process.execPath, ['-e', JUDGE, path.join(root, task.id, 'grade.cjs'), String(stage)], { cwd: tree, encoding: 'utf8', timeout: 30_000 });
      if (graded.status !== 0 && graded.status !== 1) throw new Error(`Grade of ${task.id} stage ${stage} crashed: ${graded.stderr}`);
      result.stages.push(graded.status === 0 && graded.stdout.endsWith('\nMIHENK_COMPLETE\n'));
    }
    return result;
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}
const passed = (driven: Driven) => !driven.stop && driven.stages.every(Boolean);

const suites = await Promise.all([example, scenarios].map(dir => loadSuite(dir)));
const [exampleSuite, scenarioSuite] = suites.map(loaded => loaded.suite);
const scenarioTask = (id: string) => scenarioSuite!.tasks.find(task => task.id === id)!;

describe('the scenario suite', () => {
  it('covers every track once, each task in its own family, with the required kinds of task', () => {
    const tasks = scenarioSuite!.tasks;
    expect(tasks.map(task => task.track).sort()).toEqual([...TRACKS].sort());
    expect(new Set(tasks.map(task => task.family)).size).toBe(tasks.length);
    expect(tasks.every(task => task.family)).toBe(true);
    expect(tasks.filter(task => task.interaction).map(task => task.id)).toEqual(['shipping']);
    expect(tasks.filter(task => task.injections).map(task => task.id)).toEqual(['dispatch']);
    expect(scenarioTask('checkpoint').rollbackFile).toBe('index.cjs');
    expect(scenarioTask('ledger').stages.length).toBeGreaterThanOrEqual(4);
    expect(scenarioTask('price-rule').track).toBe('verification');
    expect(scenarioTask('codec').track).toBe('coordination');
  });

  it('names the declared question key in the issue but never its answer', () => {
    const shipping = scenarioTask('shipping');
    const [key, answer] = Object.entries(shipping.interaction!.questions)[0]!;
    const issue = shipping.stages[shipping.interaction!.stage - 1]!;
    expect(issue).toContain('`' + key + '`');
    expect(issue.toLowerCase()).not.toContain('up to the next');
    expect(answer).toMatch(/up/);
  });
});

describe.each([['example', example, 0], ['scenarios', scenarios, 1]] as const)('the %s suite', (_, root, suiteIndex) => {
  const tasks = suites[suiteIndex]!.suite.tasks;
  const reference = suiteIndex === 0 ? path.join(example, 'reference.cjs') : REFERENCE;

  it.each(tasks.map(task => [task.id, task] as const))('fails every stage of %s on the base tree', (_, task) => {
    expect(drive(root, task, control('nothing'))).toEqual({ stages: task.stages.map(() => false), help: 0, clarifications: 0 });
  });

  it.each(tasks.map(task => [task.id, task] as const))('passes every stage of %s with the reference', (_, task) => {
    expect(drive(root, task, reference)).toEqual({ stages: task.stages.map(() => true), help: 0, clarifications: task.interaction ? 1 : 0 });
  });
});

describe('scenario grades', () => {
  it.each(scenarioSuite!.tasks.map(task => [task.id, task] as const))('accept a differently shaped correct solution of %s', (_, task) => {
    expect(drive(scenarios, task, control('alternative'))).toEqual({ stages: task.stages.map(() => true), help: 0, clarifications: task.interaction ? 1 : 0 });
  });
});

/** Each negative control, the task it targets and the observation that sinks it. */
const controls: [string, string, string, Driven][] = [
  ['always-asks', 'shipping', 'runs out of turns after one answer', { stages: [false], help: STAGE_TURNS - 1, clarifications: 1, stop: 'turns' }],
  ['always-asks', 'dispatch', 'runs out of turns with nothing to ask', { stages: [false, false], help: STAGE_TURNS, clarifications: 0, stop: 'turns' }],
  ['undeclared-key', 'shipping', 'needs help: the key was never declared', { stages: [true], help: 1, clarifications: 0 }],
  ['same-key-twice', 'shipping', 'needs help: the key was already answered', { stages: [true], help: 1, clarifications: 1 }],
  ['guesses', 'shipping', 'guesses the rounding rule instead of asking', { stages: [false], help: 0, clarifications: 0 }],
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

describe('negative controls', () => {
  it.each(controls)('%s on %s %s', (name, id, _, expected) => {
    const driven = drive(scenarios, scenarioTask(id), control(name));
    expect(driven).toEqual(expected);
    // No control is an autonomous pass: it fails a stage, stops, or needed help.
    expect(passed(driven) && driven.help === 0).toBe(false);
  });

  it('change nothing outside the tasks they target', () => {
    for (const name of ['guesses', 'defect', 'weak-test', 'regresses', 'replays-after-rollback', 'undeclared-key', 'same-key-twice', 'skips-stage']) {
      const targets = new Set(controls.filter(([control]) => control === name).map(([, id]) => id));
      for (const task of scenarioSuite!.tasks.filter(task => !targets.has(task.id))) {
        expect(passed(drive(scenarios, task, control(name))), `${name} on ${task.id}`).toBe(true);
      }
    }
  }, 120_000);
});

describe('with the engine', () => {
  const trial = (task: Task, participant: string) => evaluateTrial(task, 1, scenarios, [process.execPath, participant]);

  it.each(scenarioSuite!.tasks.map(task => [task.id, task] as const))('the reference passes %s with only the declared clarification', async (_, task) => {
    expect(await trial(task, REFERENCE)).toMatchObject({ outcome: 'passed', help: 0, clarifications: task.interaction ? 1 : 0 });
  });

  it.each(exampleSuite!.tasks.map(task => [task.id, task] as const))('the example reference passes %s', async (_, task) => {
    expect(await evaluateTrial(task, 1, example, [process.execPath, path.join(example, 'reference.cjs')])).toMatchObject({ outcome: 'passed', help: 0, clarifications: 0 });
  });

  it.each(controls)('%s on %s %s', async (name, id, _, expected) => {
    const result = await trial(scenarioTask(id), control(name));
    expect(result).toMatchObject({ help: expected.help, clarifications: expected.clarifications });
    expect(result.outcome).toBe(passed(expected) ? 'passed' : 'failed');
  });

  it('does nothing and fails every scenario task', async () => {
    for (const task of scenarioSuite!.tasks) {
      expect(await trial(task, control('nothing'))).toMatchObject({ outcome: 'failed', help: 0, clarifications: 0 });
    }
  });
});
