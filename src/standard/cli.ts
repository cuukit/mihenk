import { createHash } from 'node:crypto';
import { cpus, release } from 'node:os';
import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { evaluateTrial } from './engine.js';
import { score, lift } from './scoring.js';
import { label, loadSuite, type LoadedSuite } from './suite.js';
import { STANDARD, type Run, type Task } from './types.js';

const help = `mihenk standard (1.0 candidate, trusted local runs only)
  check DIR -- <reference executable and arguments>
  run DIR --model ID --environment ID --participant NAME --out FILE -- <executable and arguments>
  pair DIR --model ID --environment ID --baseline A --participant B --out FILE -- <command A> ::: <command B>
  score DIR FILE
  lift DIR FILE-A FILE-B
Use absolute paths for scripts. The working directory is a fresh checkout.
Only run trusted commands and suites. No local score is an official result.\n`;

const unchanged = async (set: LoadedSuite) => {
  if ((await loadSuite(set.root)).suiteHash !== set.suiteHash) throw new Error('Suite changed during evaluation');
};

function report(set: LoadedSuite, runs: Run[]) {
  if (!Array.isArray(runs) || runs.length < 1 || runs.length > 2) throw new Error('Expected one or two participants');
  const results = runs.map(run => {
    if (run.suiteHash !== set.suiteHash) throw new Error('Suite fingerprint mismatch');
    const { participant, modelId, environmentId } = run;
    return { participant, modelId, environmentId, mihenkScore: score(set.suite, run) };
  });
  const [a, b] = runs;
  return {
    standard: STANDARD, suite: set.suite.name, suiteHash: set.suiteHash,
    status: 'experimental', publishable: false, results,
    ...(a && b ? { harnessLift: { baseline: a.participant, participant: b.participant, ...lift(set.suite, a, b) } } : {}),
  };
}

async function runtimeIdentity() {
  const hash = createHash('sha256');
  const ext = import.meta.url.endsWith('.ts') ? '.ts' : '.js';
  for (const name of ['cli', 'types', 'suite', 'engine', 'scoring', '../figures/stats', '../util/exec', '../util/procs', '../util/private', '../util/tmp']) {
    hash.update(createHash('sha256').update(await readFile(new URL(name + ext, import.meta.url))).digest());
  }
  return { engine: hash.digest('hex'), node: process.version, platform: process.platform, os: release(), arch: process.arch, cpu: cpus()[0]?.model, cpus: cpus().length };
}

async function readRuns(file: string) {
  const data = JSON.parse(await readFile(file, 'utf8'));
  if (!Array.isArray(data.runs)) throw new Error('Missing run records');
  if (!data.runtime?.engine) throw new Error('Missing engine identity');
  return { runs: data.runs as Run[], runtime: data.runtime };
}

export function order(taskIndex: number, repeat: number): number[] {
  return (taskIndex + repeat) % 2 ? [0, 1] : [1, 0];
}

async function check(task: Task, root: string, command: string[], signal: AbortSignal) {
  const noop = [process.execPath, '-e', 'process.stdin.resume(); console.log(JSON.stringify({help:0}))'];
  const base = await evaluateTrial(task, 1, root, noop, signal);
  if (base.outcome !== 'failed') throw new Error(`Base must fail on ${task.id}, got ${base.outcome}`);
  const reference = await evaluateTrial(task, 1, root, command, signal);
  if (reference.outcome !== 'passed' || reference.help) throw new Error(`Reference must pass unaided on ${task.id}, got ${reference.outcome}`);
}

export async function standardMain(args: string[], write: (s: string) => unknown): Promise<number> {
  const [action, dir, ...rest] = args;
  if (!action || action === '--help') { write(help); return 0; }
  if (!dir) throw new Error(help);
  const set = await loadSuite(dir);
  const { suite, root, suiteHash } = set;
  const print = (value: unknown) => write(JSON.stringify(value, null, 2) + '\n');
  if (action === 'score' || action === 'lift') {
    if (rest.length !== (action === 'score' ? 1 : 2)) throw new Error(help);
    const data = await Promise.all(rest.map(readRuns));
    if (action === 'lift' && data.some(d => d.runs.length !== 1)) throw new Error('Use two single runs for lift');
    const runtime = data[0]!.runtime;
    if (runtime.engine !== (await runtimeIdentity()).engine) throw new Error('Use the original engine build to score this run');
    if (data.some(d => Object.keys(runtime).some(k => runtime[k] !== d.runtime[k]))) throw new Error('Runtime mismatch');
    print({ ...report(set, data.flatMap(d => d.runs)), runtime });
    return 0;
  }
  const split = rest.indexOf('--');
  if (split < 0 || !rest[split + 1]) throw new Error(help);
  const argv = rest.slice(split + 1);
  const ac = new AbortController();
  const abort = () => ac.abort();
  process.once('SIGINT', abort);
  try {
    if (action === 'check') {
      if (split) throw new Error(help);
      for (const task of suite.tasks) await check(task, root, argv, ac.signal);
      await unchanged(set);
      print({ suiteHash, checked: suite.tasks.length, publishable: false });
      return 0;
    }
    if (action !== 'run' && action !== 'pair') throw new Error(help);
    const { values: v } = parseArgs({ args: rest.slice(0, split), options: {
      model: { type: 'string' }, environment: { type: 'string' }, out: { type: 'string' },
      participant: { type: 'string' }, baseline: { type: 'string' },
    } });
    const pair = action === 'pair';
    if (!v.out || (!pair && v.baseline !== undefined)) throw new Error(help);
    const separator = argv.indexOf(':::');
    if (pair && (separator < 1 || separator !== argv.lastIndexOf(':::') || !argv[separator + 1])) throw new Error(help);
    const commands = pair ? [argv.slice(0, separator), argv.slice(separator + 1)] : [argv];
    const participants = pair ? [label(v.baseline, 'baseline'), label(v.participant, 'participant')] : [label(v.participant, 'participant')];
    if (participants[0] === participants[1]) throw new Error('Use distinct participant labels');
    const modelId = label(v.model, 'model');
    const environmentId = label(v.environment, 'environment');
    const runs: Run[] = participants.map(participant => ({ version: STANDARD, suiteHash, participant, modelId, environmentId, trials: [] }));
    const build = await runtimeIdentity();
    const startedAt = new Date().toISOString();
    for (let repeat = 1; repeat <= suite.repeats; repeat++) {
      for (const [i, task] of suite.tasks.entries()) {
        for (const slot of pair ? order(i, repeat) : [0]) {
          const trial = await evaluateTrial(task, repeat, root, commands[slot]!, ac.signal);
          runs[slot]!.trials.push(trial);
          if (trial.outcome === 'infra') throw new Error(`Infrastructure failure on task ${i + 1}, repeat ${repeat}. No score issued.`);
        }
      }
    }
    await unchanged(set);
    const runtime = await runtimeIdentity();
    if (runtime.engine !== build.engine) throw new Error('Engine changed during evaluation');
    const result = { ...report(set, runs), runtime };
    await writeFile(v.out, JSON.stringify({ startedAt, endedAt: new Date().toISOString(), runtime, runs, report: result }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    print(result);
    return 0;
  } finally {
    process.removeListener('SIGINT', abort);
  }
}
