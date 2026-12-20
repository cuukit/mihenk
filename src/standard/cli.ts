import { createHash } from 'node:crypto';
import { cpus, release } from 'node:os';
import { open, readFile, rm, type FileHandle } from 'node:fs/promises';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { prepareDockerIsolation, type DockerIsolation, type DockerLimits } from './docker.js';
import { evaluateTrial } from './engine.js';
import { checkRevision, incompatibility, lift, operationalDelta, operationalMetrics, score } from './scoring.js';
import { label, loadSuite, type LoadedSuite } from './suite.js';
import { REVISION, STANDARD, type Run, type Task } from './types.js';

const help = `mihenk standard (1.0 candidate, method revision ${REVISION}, experimental)
  check DIR -- <reference executable and arguments>
  run DIR --model ID --environment ID --participant NAME --out FILE -- <executable and arguments>
  pair DIR --model ID --environment ID --baseline A --participant B --out FILE -- <command A> ::: <command B>
  score DIR FILE
  lift DIR FILE-A FILE-B        (Harness Lift of B against the reference A)
Local mode (the default) runs commands as host processes with no filesystem
  or network boundary: use it only for trusted commands and suites, with
  absolute script paths.
Docker mode: add --docker-image IMAGE [--judge-image IMAGE] [--memory-mib N]
  [--cpus N] [--pids N] to check, run or pair. Containers have no network, so
  a participant cannot reach a model: it is for offline participants only.
  Paths in the command refer to the image. Default limits: 1024 MiB, one
  CPU, 128 PIDs.
The working directory is a fresh checkout. --out never overwrites a file.
Runs of another method revision are refused. No result is official or
publishable.\n`;

const unchanged = async (set: LoadedSuite) => {
  if ((await loadSuite(set.root)).suiteHash !== set.suiteHash) throw new Error('Suite changed during evaluation');
};

function report(set: LoadedSuite, runs: Run[], runtime: RuntimeIdentity) {
  if (!Array.isArray(runs) || runs.length < 1 || runs.length > 2) throw new Error('Expected one or two participants');
  const results = runs.map(run => {
    checkRevision(run);
    if (run.suiteHash !== set.suiteHash) throw new Error('Suite fingerprint mismatch');
    const { participant, modelId, environmentId } = run;
    const mihenkScore = score(set.suite, run);
    if (run.trials.some(trial => (trial.resources !== undefined) !== (runtime.execution.mode === 'docker'))) {
      throw new Error('Trial resource evidence does not match runtime mode');
    }
    return { participant, modelId, environmentId, mihenkScore, operationalMetrics: operationalMetrics(set.suite, run) };
  });
  const [a, b] = runs;
  return {
    standard: STANDARD, revision: REVISION, suite: set.suite.name, suiteHash: set.suiteHash,
    status: 'experimental', publishable: false, results,
    ...(a && b ? {
      harnessLift: { baseline: a.participant, participant: b.participant, ...lift(set.suite, a, b) },
      operationalDelta: operationalDelta(results[0]!.operationalMetrics, results[1]!.operationalMetrics),
    } : {}),
  };
}

function executionIdentity(isolation?: DockerIsolation) {
  if (!isolation) return { mode: 'trusted-local' as const };
  const { imageId, judgeImageId, limits, platform, dockerVersion, uid, gid } = isolation;
  const { memoryBytes, cpuLimit, pidsLimit } = limits;
  return { mode: 'docker' as const, imageId, judgeImageId, limits: { memoryBytes, cpuLimit, pidsLimit }, platform, dockerVersion, uid, gid };
}

export async function runtimeIdentity(isolation?: DockerIsolation) {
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
  if (e?.mode !== 'docker' || !exactFields(e, ['mode', 'imageId', 'judgeImageId', 'limits', 'platform', 'dockerVersion', 'uid', 'gid']) ||
    !Number.isSafeInteger(e.uid) || e.uid < 0 || !Number.isSafeInteger(e.gid) || e.gid < 0 ||
    ![e.imageId, e.judgeImageId].every(id => typeof id === 'string' && /^sha256:[a-f0-9]{64}$/.test(id)) ||
    typeof e.platform !== 'string' || !e.platform || typeof e.dockerVersion !== 'string' || !e.dockerVersion ||
    !exactFields(e.limits, ['memoryBytes', 'cpuLimit', 'pidsLimit']) ||
    !Number.isSafeInteger(e.limits.memoryBytes) || e.limits.memoryBytes <= 0 ||
    !Number.isFinite(e.limits.cpuLimit) || e.limits.cpuLimit <= 0 ||
    !Number.isSafeInteger(e.limits.pidsLimit) || e.limits.pidsLimit <= 0) throw new Error('Invalid isolation identity');
}

async function readRuns(file: string) {
  const data = JSON.parse(await readFile(file, 'utf8'));
  if (!data || typeof data !== 'object' || !Array.isArray(data.runs) || !data.runs.length) throw new Error('Missing run records');
  // The revision decides how everything else is read, so it is checked first.
  for (const run of data.runs) checkRevision(run);
  validateRuntime(data.runtime);
  return { runs: data.runs as Run[], runtime: data.runtime as RuntimeIdentity };
}

/** Name what differs between two runtimes, field by field. */
function runtimeDifferences(a: RuntimeIdentity, b: RuntimeIdentity): string[] {
  const out: string[] = [];
  for (const key of Object.keys(a) as (keyof RuntimeIdentity)[]) {
    if (key === 'execution') continue;
    if (!isDeepStrictEqual(a[key], b[key])) out.push('runtime ' + key + ' differs');
  }
  const x = a.execution as Record<string, unknown>;
  const y = b.execution as Record<string, unknown>;
  for (const key of [...new Set([...Object.keys(x), ...Object.keys(y)])].sort()) {
    if (!isDeepStrictEqual(x[key], y[key])) out.push('execution ' + key + ' differs');
  }
  return out;
}

export function order(taskIndex: number, repeat: number): number[] {
  return (taskIndex + repeat) % 2 ? [0, 1] : [1, 0];
}

async function check(task: Task, root: string, command: string[], signal: AbortSignal, isolation?: DockerIsolation) {
  const noop = [isolation ? 'node' : process.execPath, '-e', 'process.stdin.resume(); console.log(JSON.stringify({status:"done"}))'];
  const base = await evaluateTrial(task, 1, root, noop, signal, isolation);
  if (base.outcome !== 'failed') throw new Error(`Base must fail on ${task.id}, got ${base.outcome}`);
  const reference = await evaluateTrial(task, 1, root, command, signal, isolation);
  if (reference.outcome !== 'passed' || reference.help) {
    throw new Error(`Reference must pass without help on ${task.id}, got ${reference.outcome} with help ${reference.help}`);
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

/** Resolve the images and the daemon again: a run whose runtime moved under it is refused. */
async function unchangedRuntime(initial: RuntimeIdentity, isolation?: DockerIsolation) {
  const finalIsolation = isolation
    ? await prepareDockerIsolation(isolation.imageId, { ...isolation.limits }, isolation.judgeImageId)
    : undefined;
  const final = await runtimeIdentity(finalIsolation);
  const changed = runtimeDifferences(initial, final);
  if (changed.length) throw new Error('Runtime changed during evaluation (' + changed.join('; ') + '). No score issued.');
  return final;
}

/** Create the result file before any trial, so a run never overwrites one and never runs for nothing. */
async function reserve(file: string): Promise<{ handle: FileHandle; release: (keep: boolean) => Promise<void> }> {
  let handle: FileHandle;
  try {
    handle = await open(file, 'wx', 0o600);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Refusing to overwrite ' + file + ': choose a new --out file');
    throw e;
  }
  return {
    handle,
    release: async (keep) => {
      await handle.close();
      if (!keep) await rm(file, { force: true });
    },
  };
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
    const runs = data.flatMap(d => d.runs);
    if (action === 'lift') {
      const reasons = [...incompatibility(runs[0]!, runs[1]!), ...runtimeDifferences(runtime, data[1]!.runtime)];
      if (reasons.length) throw new Error('Runtime mismatch, no Harness Lift: ' + reasons.join('; '));
    }
    print({ ...report(set, runs, runtime), runtime });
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
      print({ suiteHash, revision: REVISION, checked: suite.tasks.length, status: 'experimental', publishable: false, runtime });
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
    const runs: Run[] = participants.map(participant => ({ version: STANDARD, revision: REVISION, suiteHash, participant, modelId, environmentId, trials: [] }));
    const isolation = await prepare(v);
    const build = await runtimeIdentity(isolation);
    const out = await reserve(v.out);
    let kept = false;
    try {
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
      await out.handle.writeFile(JSON.stringify({ startedAt, endedAt: new Date().toISOString(), runtime, runs, report: result }, null, 2) + '\n');
      kept = true;
      print(result);
      return 0;
    } finally {
      await out.release(kept);
    }
  } finally {
    process.removeListener('SIGINT', abort);
  }
}
