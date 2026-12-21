import { createHash } from 'node:crypto';
import { cpus, release } from 'node:os';
import { open, readdir, readFile, stat, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual, parseArgs } from 'node:util';
import { prepareDockerIsolation, type DockerIsolation, type DockerLimits } from './docker.js';
import { evaluateTrial } from './engine.js';
import { loadGateway, type LoadedGateway } from './gateway.js';
import { checkComplete, checkRevision, incompatibility, lift, operationalDelta, operationalMetrics, score } from './scoring.js';
import {
  describeRecord, generateKeys, loadSigningKey, loadTrustedKeys, recordDir, recordReason, recordStatus, reserveRecordDir, runnerSource, verifyRecord, writeRecord,
  RECORD_MARKER, type RecordCheck, type SigningKey, type TrustedKey,
} from './record.js';
import { label, loadSuite, type LoadedSuite } from './suite.js';
import { REVISION, STANDARD, type ParticipantPayload, type Run, type Task } from './types.js';

const help = `mihenk standard (1.0 candidate, method revision ${REVISION}, experimental)
  check DIR -- <reference executable and arguments>
  run DIR --model ID --environment ID --participant NAME --out FILE [--sign-key KEY] -- <executable and arguments>
  pair DIR --model ID --environment ID --baseline A --participant B --out FILE [--sign-key KEY] -- <command A> ::: <command B>
        (the reference A and the participant B alternate first by task and repeat)
  score DIR FILE [--public-key PUB | --trusted-keys KEYS]
  lift DIR FILE-A FILE-B [--public-key PUB | --trusted-keys KEYS]
                                (Harness Lift of B against the reference A)
  verify FILE [--public-key PUB | --trusted-keys KEYS]
                                check a run file against its record FILE.record/
  keygen DIR                    an ed25519 key pair for --sign-key (private key 0600)
  power ...                     (designs that detect a difference: power --help)
Every run and pair writes a record beside its result file (FILE.record/):
  a manifest of hashes over everything the score depends on, signed with
  --sign-key (an ed25519 private key in PEM, owner-only). verify exits 0 only
  when the record is intact and signed by a trusted key; 1 when it FAILED, 3
  when it is intact but not verified, 4 when the file has no record (a run
  stripped of its record looks the same). score exits 1 on a FAILED record;
  with --public-key or --trusted-keys, 3 on any record not verified, and lift
  and a pair refuse it. A signature shows the record was not altered after
  signing; it does not show the run was honest (docs/standard.md, Run records).
Local mode (the default) runs commands as host processes. It isolates
  nothing: use it only for trusted commands and suites, with absolute paths.
Docker mode: add --docker-image IMAGE --judge-image IMAGE [--memory-mib N]
  [--cpus N] [--pids N] to check, run or pair; pair also takes
  --baseline-image IMAGE for the reference (default: --docker-image).
  Containers have no network, so a participant cannot reach a model unless
  --gateway FILE is given: the participant then reaches only a runner-owned
  gateway at $MIHENK_GATEWAY_URL that forwards allow-listed requests to the
  file's upstreams with credentials read from the named host variables, within
  its limits, and meters them (docs/standard.md, Gateway). Paths in the command
  refer to the participant image. Default limits: 1024 MiB, one CPU, 128 PIDs.
The working directory is a fresh checkout. --out never overwrites a file; an
attempt that stops early is kept there as a void attempt, with its reason.
Runs of another method revision, and void attempts, are never scored. No
result is official or publishable.\n`;

const unchanged = async (set: LoadedSuite) => {
  if ((await loadSuite(set.root)).suiteHash !== set.suiteHash) throw new Error('Suite changed during evaluation');
};

/** `records[i]` is the record check of the file that holds `runs[i]`; none for the report saved inside a run file, which predates its record. */
function report(set: LoadedSuite, runs: Run[], runtime: RuntimeIdentity, records?: RecordCheck[]) {
  if (!Array.isArray(runs) || runs.length < 1 || runs.length > 2) throw new Error('Expected one or two participants');
  if (records && records.length !== runs.length) throw new Error('Expected one record check per run');
  const results = runs.map((run, i) => {
    checkRevision(run);
    if (run.suiteHash !== set.suiteHash) throw new Error('Suite fingerprint mismatch');
    checkComplete(run);
    const { participant, modelId, environmentId, payload } = run;
    const mihenkScore = score(set.suite, run);
    if (run.trials.some(trial => (trial.resources !== undefined) !== (runtime.execution.mode !== 'trusted-local') ||
        (trial.resources?.gateway !== undefined) !== (runtime.execution.mode === 'docker-gateway'))) {
      throw new Error('Trial resource evidence does not match runtime mode');
    }
    return { participant, modelId, environmentId, payload, ...(records ? { record: recordStatus(records[i]!) } : {}), mihenkScore, operationalMetrics: operationalMetrics(set.suite, run) };
  });
  const reasons = ['experimental candidate', ...new Set((records ?? []).map(recordReason).filter((r): r is string => r !== null))];
  const [a, b] = runs;
  const mode = runtime.execution.mode;
  return {
    standard: STANDARD, revision: REVISION, mode,
    isolation: mode === 'docker'
      ? 'Docker: participant, verdict and exercises in separate containers without network; offline participants only'
      : mode === 'docker-gateway'
        ? 'Docker with a gateway: participant, verdict and exercises in separate containers; the participant reaches only the metered gateway, verdict and exercises no network; upstream answers are not reproducible'
        : 'Local: runs isolate nothing, trusted scripts only; not comparable with isolated (Docker) runs',
    suite: set.suite.name, suiteHash: set.suiteHash,
    status: 'experimental', publishable: false, unpublishable: reasons, results,
    ...(a && b ? {
      harnessLift: { baseline: a.participant, participant: b.participant, ...lift(set.suite, a, b) },
      operationalDelta: operationalDelta(results[0]!.operationalMetrics, results[1]!.operationalMetrics),
    } : {}),
  };
}

/** Where a run happened, never what ran: the participant image is in the payload, so two images can be compared. */
function executionIdentity(isolation?: DockerIsolation) {
  if (!isolation) return { mode: 'trusted-local' as const };
  const { judgeImageId, limits, platform, dockerVersion, uid, gid, gateway } = isolation;
  const { memoryBytes, cpuLimit, pidsLimit } = limits;
  const docker = { judgeImageId, limits: { memoryBytes, cpuLimit, pidsLimit }, platform, dockerVersion, uid, gid };
  // A gateway run is another environment: never compared with an offline one, nor with another gateway configuration.
  if (gateway) return { mode: 'docker-gateway' as const, ...docker, gateway };
  return { mode: 'docker' as const, ...docker };
}

/** Every module of the runner, so a file added to it cannot escape the build hash. */
async function engineFiles() {
  const ext = import.meta.url.endsWith('.ts') ? '.ts' : '.js';
  const out: URL[] = [new URL('../figures/stats' + ext, import.meta.url)];
  for (const dir of ['./', '../util/']) {
    const base = new URL(dir, import.meta.url);
    for (const name of (await readdir(base)).sort()) {
      if (name.endsWith(ext) && !name.endsWith('.d.ts')) out.push(new URL(name, base));
    }
  }
  return out;
}

export async function runtimeIdentity(isolation?: DockerIsolation) {
  const hash = createHash('sha256');
  const root = new URL('../', import.meta.url).pathname;
  for (const file of await engineFiles()) {
    hash.update(path.relative(root, file.pathname));
    hash.update(createHash('sha256').update(await readFile(file)).digest());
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
  const dockerFields = ['mode', 'judgeImageId', 'limits', 'platform', 'dockerVersion', 'uid', 'gid'];
  const shape = e?.mode === 'docker' ? exactFields(e, dockerFields)
    : e?.mode === 'docker-gateway' && exactFields(e, [...dockerFields, 'gateway']) && typeof e.gateway === 'string' && /^[a-f0-9]{64}$/.test(e.gateway);
  if (!shape ||
    !Number.isSafeInteger(e.uid) || e.uid < 0 || !Number.isSafeInteger(e.gid) || e.gid < 0 ||
    typeof e.judgeImageId !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(e.judgeImageId) ||
    typeof e.platform !== 'string' || !e.platform || typeof e.dockerVersion !== 'string' || !e.dockerVersion ||
    !exactFields(e.limits, ['memoryBytes', 'cpuLimit', 'pidsLimit']) ||
    !Number.isSafeInteger(e.limits.memoryBytes) || e.limits.memoryBytes <= 0 ||
    !Number.isFinite(e.limits.cpuLimit) || e.limits.cpuLimit <= 0 ||
    !Number.isSafeInteger(e.limits.pidsLimit) || e.limits.pidsLimit <= 0) throw new Error('Invalid isolation identity');
}

/** Parse the exact bytes the record check read, so what is scored is what was checked. */
function readRuns(bytes: Buffer) {
  let data;
  try { data = JSON.parse(bytes.toString('utf8')); } catch { throw new Error('The run file is not valid JSON'); }
  if (!data || typeof data !== 'object' || !Array.isArray(data.runs) || !data.runs.length) throw new Error('Missing run records');
  // The revision decides how everything else is read, so it is checked first.
  for (const run of data.runs) checkRevision(run);
  for (const run of data.runs) checkComplete(run);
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
  'baseline-image': { type: 'string' },
  'memory-mib': { type: 'string' },
  cpus: { type: 'string' },
  pids: { type: 'string' },
  gateway: { type: 'string' },
} as const;

/** One isolation per slot (one, or two for a pair), sharing one environment identity. Each probes its slot's command in its image. */
async function prepare(v: Partial<Record<keyof typeof isolationOptions, string>>, commands: string[][]): Promise<{ isolations: (DockerIsolation | undefined)[]; gateway?: LoadedGateway }> {
  const slots = commands.length;
  if (!v['docker-image']) {
    if (Object.keys(isolationOptions).some(key => v[key as keyof typeof isolationOptions] !== undefined)) {
      throw new Error('Docker settings require --docker-image');
    }
    return { isolations: Array(slots).fill(undefined) };
  }
  // The verdict never runs in an image the participant chose.
  if (!v['judge-image']) throw new Error('Docker mode requires --judge-image');
  if (slots === 1 && v['baseline-image'] !== undefined) throw new Error('--baseline-image applies to pair only');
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
  // Before any container or trial: a credential that is not set refuses the run here.
  const gateway = v.gateway !== undefined ? await loadGateway(v.gateway) : undefined;
  const images = slots === 2 ? [v['baseline-image'] ?? v['docker-image'], v['docker-image']] : [v['docker-image']];
  const isolations: DockerIsolation[] = [];
  for (const [slot, image] of images.entries()) {
    isolations.push(await prepareDockerIsolation(image!, limits, v['judge-image'], { participant: commands[slot], ...(gateway ? { gateway } : {}) }));
  }
  if (isolations.some(i => !isDeepStrictEqual(executionIdentity(i), executionIdentity(isolations[0])))) {
    throw new Error('The participant images need the same environment (platform, judge, limits, daemon, user)');
  }
  return { isolations, ...(gateway ? { gateway } : {}) };
}

async function sha256File(file: string) {
  return createHash('sha256').update(await readFile(file)).digest('hex');
}

/** What runs, as opposed to where: in Docker the image; locally the command and every absolute file it names. */
export async function participantPayload(argv: string[], isolation?: DockerIsolation): Promise<ParticipantPayload> {
  if (isolation) return { argv: [...argv], files: {}, imageId: isolation.imageId };
  const files: Record<string, string> = {};
  for (const arg of argv) {
    if (!path.isAbsolute(arg) || Object.hasOwn(files, arg)) continue;
    const info = await stat(arg).catch(() => undefined);
    if (info?.isFile()) files[arg] = await sha256File(arg);
  }
  return { argv: [...argv], files, imageId: null };
}

/** Resolve the images and the daemon again, and hash the participant files again: a run whose runtime or payload moved under it is void. */
async function unchangedRuntime(initial: RuntimeIdentity, payloads: ParticipantPayload[], commands: string[][], isolations: (DockerIsolation | undefined)[], gateway?: LoadedGateway) {
  const again: (DockerIsolation | undefined)[] = [];
  for (const isolation of isolations) {
    again.push(isolation ? await prepareDockerIsolation(isolation.imageId, { ...isolation.limits }, isolation.judgeImageId, { participant: commands[again.length], ...(gateway ? { gateway } : {}) }) : undefined);
  }
  const final = await runtimeIdentity(again[0]);
  const changed = runtimeDifferences(initial, final);
  for (const [slot, isolation] of again.entries()) {
    if (!isDeepStrictEqual(await participantPayload(commands[slot]!, isolation), payloads[slot])) changed.push(`participant ${slot + 1} payload differs`);
  }
  if (changed.length) throw new Error('Runtime changed during evaluation (' + changed.join('; ') + '). No score issued.');
  return final;
}

/** Create the result file before any trial, so a run never overwrites one and never runs for nothing. */
async function reserve(file: string): Promise<FileHandle> {
  try {
    return await open(file, 'wx', 0o600);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Refusing to overwrite ' + file + ': choose a new --out file');
    throw e;
  }
}

const keyOptions = { 'public-key': { type: 'string' }, 'trusted-keys': { type: 'string' } } as const;

/** The trusted set from --public-key or --trusted-keys, or undefined when neither is given. */
async function trustedKeys(v: { 'public-key'?: string; 'trusted-keys'?: string }): Promise<TrustedKey[] | undefined> {
  if (v['public-key'] !== undefined && v['trusted-keys'] !== undefined) throw new Error('Use --public-key or --trusted-keys, not both');
  if (v['public-key'] !== undefined) return loadTrustedKeys(v['public-key'], true);
  if (v['trusted-keys'] !== undefined) return loadTrustedKeys(v['trusted-keys'], false);
  return undefined;
}

/** Exit codes of verify: only a verified record exits 0. */
const VERIFY_EXIT = { verified: 0, failed: 1, 'intact-unsigned': 3, 'no-record': 4 } as const;

/** A file with its record marker and folder removed looks exactly like a run from before records: "no record" carries no assurance. */
const NO_RECORD = 'not verified: this file carries no record; a run stripped of its record looks the same';

function verifyText(file: string, check: RecordCheck) {
  const head = check.verdict === 'verified' ? 'verified' : check.verdict === 'failed' ? 'FAILED' : check.verdict === 'no-record' ? 'no record' : describeRecord(check);
  const lines = [`Record of ${file}: ${head}`];
  if (check.verdict === 'verified') lines.push(`  signed by trusted key id ${check.keyId}`);
  if (check.verdict === 'no-record') lines.push(`  ${NO_RECORD} (no ${path.basename(recordDir(file))} folder)`);
  for (const problem of check.problems) lines.push('  - ' + problem);
  for (const note of check.notes) lines.push('  note: ' + note);
  return lines.join('\n') + '\n';
}

export async function standardMain(args: string[], write: (s: string) => unknown): Promise<number> {
  const [action, dir, ...rest] = args;
  if (!action || action === '--help') { write(help); return 0; }
  if (action === 'power') return (await import('./power/command.js')).powerMain(args.slice(1), write);
  if (!dir) throw new Error(help);
  if (action === 'keygen') {
    if (rest.length) throw new Error(help);
    const keys = await generateKeys(dir);
    write(`Key pair written; key id ${keys.keyId}\n  private key (keep it owner-only): ${keys.privateKey}\n  public key: ${keys.publicKey}\n`);
    return 0;
  }
  if (action === 'verify') {
    const { values } = parseArgs({ args: rest, options: keyOptions });
    const check = await verifyRecord(dir, await trustedKeys(values));
    write(verifyText(dir, check));
    return VERIFY_EXIT[check.verdict];
  }
  const set = await loadSuite(dir);
  const { suite, root, suiteHash } = set;
  const print = (value: unknown) => write(JSON.stringify(value, null, 2) + '\n');
  if (action === 'score' || action === 'lift') {
    const { values, positionals: files } = parseArgs({ args: rest, options: keyOptions, allowPositionals: true });
    if (files.length !== (action === 'score' ? 1 : 2)) throw new Error(help);
    const trusted = await trustedKeys(values);
    const checks: RecordCheck[] = [];
    for (const file of files) {
      const check = await verifyRecord(file, trusted);
      if (!check.bytes) throw new Error(`Cannot score ${file}: ${check.problems.join('; ')}`);
      checks.push(check);
    }
    const data = checks.map(check => readRuns(check.bytes!));
    if (action === 'lift' && data.some(d => d.runs.length !== 1)) throw new Error('Use two single runs for lift');
    const runs = data.flatMap(d => d.runs);
    const records = data.flatMap((d, i) => d.runs.map(() => checks[i]!));
    // Keys given are a demand for verification: then anything short of verified does not count as checked.
    const demanded = trusted !== undefined;
    const short = files.flatMap((file, i) => {
      const check = checks[i]!;
      if (check.verdict === 'failed') return [`${file}: ${describeRecord(check)}`];
      if (demanded && check.verdict !== 'verified') return [`${file}: ${check.verdict === 'no-record' ? NO_RECORD : describeRecord(check)}`];
      return [];
    });
    // A paired figure stands on both records: one that failed, or was not verified when verification was asked for, is compared with nothing.
    if (runs.length === 2 && short.length) {
      throw new Error((demanded ? 'Refusing paired figures: not every record verified against the keys given. ' : 'Refusing paired figures: the record check FAILED. ') + short.join(' | '));
    }
    const runtime = data[0]!.runtime;
    if (runtime.engine !== (await runtimeIdentity()).engine) throw new Error('Use the original engine build to score this run');
    if (action === 'lift') {
      const reasons = [...incompatibility(runs[0]!, runs[1]!), ...runtimeDifferences(runtime, data[1]!.runtime)];
      if (reasons.length) throw new Error('Runtime mismatch, no Harness Lift: ' + reasons.join('; '));
    }
    // A single run is still scored, but a failed or (with keys) unverified record cannot exit as success.
    const alert = short.length ? { recordAlert: (checks[0]!.verdict === 'failed' ? 'RECORD FAILED: ' : 'RECORD NOT VERIFIED: ') + short.join(' | ') } : {};
    print({ ...alert, ...report(set, runs, runtime, records), runtime });
    return !short.length ? 0 : checks[0]!.verdict === 'failed' ? 1 : 3;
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
      const { isolations: [isolation], gateway } = await prepare(values, [argv]);
      const initial = await runtimeIdentity(isolation);
      for (const task of suite.tasks) await check(task, root, argv, ac.signal, isolation);
      await unchanged(set);
      const runtime = await unchangedRuntime(initial, [await participantPayload(argv, isolation)], [argv], [isolation], gateway);
      print({ suiteHash, revision: REVISION, checked: suite.tasks.length, status: 'experimental', publishable: false, runtime });
      return 0;
    }
    if (action !== 'run' && action !== 'pair') throw new Error(help);
    const { values: v } = parseArgs({ args: rest.slice(0, split), options: {
      model: { type: 'string' }, environment: { type: 'string' }, out: { type: 'string' },
      participant: { type: 'string' }, baseline: { type: 'string' }, 'sign-key': { type: 'string' },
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
    // Before anything runs: a key that cannot sign refuses the run here.
    const signingKey: SigningKey | undefined = v['sign-key'] !== undefined ? await loadSigningKey(v['sign-key']) : undefined;
    const { isolations, gateway } = await prepare(v, commands);
    const payloads = await Promise.all(commands.map((command, slot) => participantPayload(command, isolations[slot])));
    const runs = participants.map((participant, slot) => ({
      version: STANDARD, revision: REVISION, suiteHash, participant, modelId, environmentId, payload: payloads[slot]!, trials: [] as Run['trials'],
    }));
    const build = await runtimeIdentity(isolations[0]);
    const source = await runnerSource(build.engine);
    const releaseRecord = await reserveRecordDir(v.out);
    let out: FileHandle;
    try {
      out = await reserve(v.out);
    } catch (error) {
      await releaseRecord();
      throw error;
    }
    const startedAt = new Date().toISOString();
    /** The run file and then its record, from the exact bytes written. */
    let saved = false;
    const save = async (value: Record<string, unknown>) => {
      saved = true;
      const bytes = Buffer.from(JSON.stringify({ ...value, record: RECORD_MARKER }, null, 2) + '\n', 'utf8');
      await out.writeFile(bytes);
      await out.sync();
      await writeRecord(v.out!, bytes, source, signingKey);
    };
    try {
      for (let repeat = 1; repeat <= suite.repeats; repeat++) {
        for (const [i, task] of suite.tasks.entries()) {
          for (const slot of pair ? order(i, repeat) : [0]) {
            const trial = await evaluateTrial(task, repeat, root, commands[slot]!, ac.signal, isolations[slot]);
            runs[slot]!.trials.push(trial);
            if (trial.outcome === 'infra') throw new Error(`Infrastructure failure on task ${i + 1}, repeat ${repeat}`);
          }
        }
      }
      await unchanged(set);
      const runtime = await unchangedRuntime(build, payloads, commands, isolations, gateway);
      const complete: Run[] = runs.map(run => ({ ...run, status: 'complete' }));
      // The saved report predates its own record, so it names none; score recomputes it with the record's status.
      const kept = { ...report(set, complete, runtime), runtime };
      await save({ status: 'complete', startedAt, endedAt: new Date().toISOString(), runtime, runs: complete, report: kept });
      const check = await verifyRecord(v.out);
      print({ ...report(set, complete, runtime, complete.map(() => check)), runtime });
      return check.verdict === 'failed' ? 1 : 0;
    } catch (error) {
      // Written once: a failure while writing the record leaves the run file as it is, and its record check then fails.
      if (saved) throw error;
      // The attempt stays on record: an evaluator cannot drop a run it does not like and try again unseen.
      const voidReason = error instanceof Error ? error.message : String(error);
      const voided: Run[] = runs.map(run => ({ ...run, status: 'void', voidReason }));
      await save({ status: 'void', voidReason, startedAt, endedAt: new Date().toISOString(), runtime: build, runs: voided });
      throw new Error(`${voidReason}. No score issued; the void attempt is recorded in ${v.out}`);
    } finally {
      await out.close();
    }
  } finally {
    process.removeListener('SIGINT', abort);
  }
}
