import { createHash } from 'node:crypto';
import { cpus, release } from 'node:os';
import { readFile, writeFile } from 'node:fs/promises';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { prepareDockerIsolation, type DockerIsolation, type DockerLimits } from './docker.js';
import { evaluateTrial } from './engine.js';
import { score, lift, operationalMetrics, operationalDelta } from './scoring.js';
import { label, loadSuite, type LoadedSuite } from './suite.js';
import { STANDARD, type Run, type Task } from './types.js';

const help = `mihenk standard (1.0 candidate)
  check DIR -- <reference executable and arguments>
  run DIR --model ID --environment ID --participant NAME --out FILE -- <executable and arguments>
  pair DIR --model ID --environment ID --baseline A --participant B --out FILE -- <command A> ::: <command B>
  score DIR FILE
  lift DIR FILE-A FILE-B
For check, run or pair, use --docker-image IMAGE [--judge-image IMAGE]
  [--memory-mib N] [--cpus N] [--pids N] to isolate executions.
The default Docker limits are 1024 MiB, one CPU and 128 PIDs.
In Docker mode, executable and script paths refer to the image.
In local mode, use absolute script paths and only run trusted commands and suites.
The working directory is a fresh checkout. No result is official.\n`;

const unchanged = async (set: LoadedSuite) => {
  if ((await loadSuite(set.root)).suiteHash !== set.suiteHash) throw new Error('Suite changed during evaluation');
};

function report(set: LoadedSuite, runs: Run[], runtime: RuntimeIdentity) {
  if (!Array.isArray(runs) || runs.length < 1 || runs.length > 2) throw new Error('Expected one or two participants');
  const results = runs.map(run => {
    if (run.suiteHash !== set.suiteHash) throw new Error('Suite fingerprint mismatch');
    const { participant, modelId, environmentId } = run;
    const mihenkScore = score(set.suite, run);
    if (run.trials.some(trial => (trial.resources !== undefined) !== (runtime.execution.mode === 'docker'))) {
      throw new Error('Trial resource evidence does not match runtime mode');
    }
    return { participant, modelId, environmentId, mihenkScore, operationalMetrics: operationalMetrics(run) };
  });
  const [a, b] = runs;
  return {
    standard: STANDARD, suite: set.suite.name, suiteHash: set.suiteHash,
    status: 'experimental', publishable: false, results,
    ...(a && b ? {
      harnessLift: { baseline: a.participant, participant: b.participant, ...lift(set.suite, a, b) },
      operationalDelta: operationalDelta(results[0]!.operationalMetrics, results[1]!.operationalMetrics),
    } : {}),
  };
}

function executionIdentity(isolation?: DockerIsolation) {
  if (!isolation) return { mode: 'trusted-local' as const };
  const { imageId, judgeImageId, limits, platform, dockerVersion } = isolation;
  return { mode: 'docker' as const, imageId, judgeImageId, limits, platform, dockerVersion };
}

async function runtimeIdentity(isolation?: DockerIsolation) {
  const hash = createHash('sha256');
  const ext = import.meta.url.endsWith('.ts') ? '.ts' : '.js';
  for (const name of ['cli', 'types', 'suite', 'engine', 'scenarios', 'docker', 'scoring', '../figures/stats', '../util/exec', '../util/procs', '../util/private', '../util/tmp']) {
    hash.update(name);
    hash.update(createHash('sha256').update(await readFile(new URL(name + ext, import.meta.url))).digest());
  }
  return {
    engine: hash.digest('hex'), node: process.version, platform: process.platform, os: release(),
    arch: process.arch, cpu: cpus()[0]?.model ?? null, cpus: cpus().length,
    execution: executionIdentity(isolation),
  };
}

type RuntimeIdentity = Awaited<ReturnType<typeof runtimeIdentity>>;

function exactFields(value: unknown, fields: string[]) {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    isDeepStrictEqual(Object.keys(value).sort(), [...fields].sort());
}

function validateRuntime(runtime: any): asserts runtime is RuntimeIdentity {
  const hostFields = ['node', 'platform', 'os', 'arch'];
  if (!exactFields(runtime, ['engine', 'cpu', 'cpus', 'execution', ...hostFields]) ||
    !/^[a-f0-9]{64}$/.test(runtime.engine) ||
    hostFields.some(field => typeof runtime[field] !== 'string' || !runtime[field]) ||
    !(runtime.cpu === null || typeof runtime.cpu === 'string') ||
    !Number.isSafeInteger(runtime.cpus) || runtime.cpus < 1) throw new Error('Invalid runtime identity');
  const e = runtime.execution;
  if (e?.mode === 'trusted-local' && exactFields(e, ['mode'])) return;
  if (e?.mode !== 'docker' || !exactFields(e, ['mode', 'imageId', 'judgeImageId', 'limits', 'platform', 'dockerVersion']) ||
    ![e.imageId, e.judgeImageId].every(id => typeof id === 'string' && /^sha256:[a-f0-9]{64}$/.test(id)) ||
    typeof e.platform !== 'string' || !e.platform || typeof e.dockerVersion !== 'string' || !e.dockerVersion ||
    !exactFields(e.limits, ['memoryBytes', 'cpuLimit', 'pidsLimit']) ||
    !Number.isSafeInteger(e.limits.memoryBytes) || e.limits.memoryBytes <= 0 ||
    !Number.isFinite(e.limits.cpuLimit) || e.limits.cpuLimit <= 0 ||
    !Number.isSafeInteger(e.limits.pidsLimit) || e.limits.pidsLimit <= 0) throw new Error('Invalid isolation identity');
}

async function readRuns(file: string) {
  const data = JSON.parse(await readFile(file, 'utf8'));
  if (!Array.isArray(data.runs)) throw new Error('Missing run records');
  validateRuntime(data.runtime);
  return { runs: data.runs as Run[], runtime: data.runtime };
}

export function order(taskIndex: number, repeat: number): number[] {
  return (taskIndex + repeat) % 2 ? [0, 1] : [1, 0];
}

async function check(task: Task, root: string, command: string[], signal: AbortSignal, isolation?: DockerIsolation) {
  const noop = [isolation ? 'node' : process.execPath, '-e', 'process.stdin.resume(); console.log(JSON.stringify({status:"done"}))'];
  const base = await evaluateTrial(task, 1, root, noop, signal, isolation);
  if (base.outcome !== 'failed') throw new Error(`Base must fail on ${task.id}, got ${base.outcome}`);
  const reference = await evaluateTrial(task, 1, root, command, signal, isolation);
  if (reference.outcome !== 'passed' || reference.help || (reference.clarifications ?? 0) !== Number(!!task.interaction)) {
    throw new Error(`Reference must pass with the prescribed clarification count on ${task.id}, got ${reference.outcome}`);
  }
}

const isolationOptions = {
  'docker-image': { type: 'string' },
  'judge-image': { type: 'string' },
  'memory-mib': { type: 'string' },
  cpus: { type: 'string' },
  pids: { type: 'string' },
} as const;

async function prepare(v: Partial<Record<keyof typeof isolationOptions, string>>) {
  if (!v['docker-image']) {
    if (Object.keys(isolationOptions).some(key => v[key as keyof typeof isolationOptions] !== undefined)) {
      throw new Error('Docker settings require --docker-image');
    }
    return undefined;
  }
  const limits: Partial<DockerLimits> = {};
  for (const flag of ['memory-mib', 'cpus', 'pids'] as const) {
    const raw = v[flag];
    if (raw === undefined) continue;
    if (!(flag === 'cpus' ? /^\d+(?:\.\d+)?$/ : /^\d+$/).test(raw) || !Number.isFinite(Number(raw)) || Number(raw) <= 0) {
      throw new Error('Invalid --' + flag);
    }
    if (flag === 'memory-mib') limits.memoryBytes = Number(raw) * 1024 * 1024;
    if (flag === 'cpus') limits.cpuLimit = Number(raw);
    if (flag === 'pids') limits.pidsLimit = Number(raw);
  }
  return prepareDockerIsolation(v['docker-image'], limits, v['judge-image']);
}

async function unchangedRuntime(initial: RuntimeIdentity, isolation?: DockerIsolation) {
  const finalIsolation = isolation
    ? await prepareDockerIsolation(isolation.imageId, isolation.limits, isolation.judgeImageId)
    : undefined;
  const final = await runtimeIdentity(finalIsolation);
  if (!isDeepStrictEqual(final, initial)) throw new Error('Runtime changed during evaluation');
  return final;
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
    if (data.some(d => !isDeepStrictEqual(runtime, d.runtime))) throw new Error('Runtime mismatch');
    print({ ...report(set, data.flatMap(d => d.runs), runtime), runtime });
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
      const { values } = parseArgs({ args: rest.slice(0, split), options: isolationOptions });
      const isolation = await prepare(values);
      const initial = await runtimeIdentity(isolation);
      for (const task of suite.tasks) await check(task, root, argv, ac.signal, isolation);
      await unchanged(set);
      const runtime = await unchangedRuntime(initial, isolation);
      print({ suiteHash, checked: suite.tasks.length, publishable: false, runtime });
      return 0;
    }
    if (action !== 'run' && action !== 'pair') throw new Error(help);
    const { values: v } = parseArgs({ args: rest.slice(0, split), options: {
      model: { type: 'string' }, environment: { type: 'string' }, out: { type: 'string' },
      participant: { type: 'string' }, baseline: { type: 'string' },
      ...isolationOptions,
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
    const isolation = await prepare(v);
    const build = await runtimeIdentity(isolation);
    const startedAt = new Date().toISOString();
    for (let repeat = 1; repeat <= suite.repeats; repeat++) {
      for (const [i, task] of suite.tasks.entries()) {
        for (const slot of pair ? order(i, repeat) : [0]) {
          const trial = await evaluateTrial(task, repeat, root, commands[slot]!, ac.signal, isolation);
          runs[slot]!.trials.push(trial);
          if (trial.outcome === 'infra') throw new Error(`Infrastructure failure on task ${i + 1}, repeat ${repeat}. No score issued.`);
        }
      }
    }
    await unchanged(set);
    const runtime = await unchangedRuntime(build, isolation);
    const result = { ...report(set, runs, runtime), runtime };
    await writeFile(v.out, JSON.stringify({ startedAt, endedAt: new Date().toISOString(), runtime, runs, report: result }, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
    print(result);
    return 0;
  } finally {
    process.removeListener('SIGINT', abort);
  }
}
