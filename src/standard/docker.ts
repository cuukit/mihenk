import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { chown, lstat, mkdir, mkdtemp, readdir, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { exec, type ExecResult } from '../util/exec.js';
import { privateDir, registerSensitive } from '../util/private.js';
import type { StageResources } from './types.js';

export type DockerLimits = { memoryBytes: number; cpuLimit: number; pidsLimit: number };
export type DockerIsolation = {
  readonly imageId: string;
  readonly judgeImageId: string;
  readonly platform: string;
  readonly uid: number;
  readonly gid: number;
  readonly dockerVersion: string;
  readonly limits: Readonly<DockerLimits>;
};
/** For tests and unusual hosts: another Docker client executable, another non-root workload identity. */
export type DockerSettings = { docker?: string; uid?: number; gid?: number };

/** Anything Docker itself failed to do. Never the participant's result. */
export class DockerFailure extends Error {}

/** Every container this runner makes has a name with this prefix. */
export const CONTAINER_PREFIX = 'mihenk-standard-';
/** Where the judge finds the task directory (grade.cjs and what it reads), read-only. */
export const JUDGE_TASK_DIR = '/task';
export const PARTICIPANT_WORKDIR = '/workspace';
export const JUDGE_WORKDIR = '/submission';
export const PARTICIPANT_HOME = '/home/participant';

type DockerHost = { binary: string; endpoint: string; config: string; uid: number; gid: number };
const prepared = new WeakMap<DockerIsolation, DockerHost>();
const CONTROL_MS = 15_000;
const PROBE_MS = 60_000;
const CONTROL_CAPTURE = 256 * 1024;
const STATS_CAPTURE = 64 * 1024;
const DEFAULT_LIMITS: DockerLimits = { memoryBytes: 1024 ** 3, cpuLimit: 1, pidsLimit: 128 };

function dockerEnv(): NodeJS.ProcessEnv {
  // No Docker context, proxy or TLS settings of the launcher reach create/start: the endpoint and an empty config are explicit.
  return { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME, LANG: 'C', LC_ALL: 'C' };
}

function describe(result: ExecResult): string {
  if (result.spawnError) return `could not start the Docker client: ${result.spawnError}`;
  if (result.timedOut) return 'the Docker client timed out';
  if (result.aborted) return 'aborted';
  return (result.stderr.trim() || result.stdout.trim() || `exit ${result.code ?? result.signal}`).slice(0, 2000);
}

type RunOptions = { signal?: AbortSignal; input?: string; timeoutMs?: number; maxCapture?: number; onStdoutLine?: (line: string) => void };
function run(host: DockerHost, args: string[], opts: RunOptions = {}): Promise<ExecResult> {
  return exec([host.binary, '--host', host.endpoint, '--config', host.config, ...args], {
    cwd: host.config, env: dockerEnv(), timeoutMs: CONTROL_MS, maxCapture: CONTROL_CAPTURE, ...opts,
  });
}

async function control(host: DockerHost, args: string[], what: string): Promise<ExecResult> {
  const result = await run(host, args);
  if (result.code !== 0 || result.timedOut || result.aborted || result.spawnError) throw new DockerFailure(`${what}: ${describe(result)}`);
  return result;
}

function json(text: string, what: string): any {
  try {
    return JSON.parse(text);
  } catch {
    throw new DockerFailure(`${what}: unreadable answer from Docker`);
  }
}

async function inspectImage(host: DockerHost, image: string): Promise<{ id: string; platform: string }> {
  if (!image || image.startsWith('-') || /[\s\0]/.test(image)) throw new DockerFailure('Invalid Docker image reference');
  const info = json((await control(host, ['image', 'inspect', '--format', '{{json .}}', image], `Docker image ${image} is not available locally`)).stdout, 'Docker image inspect');
  if (!/^sha256:[a-f0-9]{64}$/.test(info?.Id) || info.Os !== 'linux' || !/^[a-z0-9]+$/.test(info.Architecture) || !info.Config) {
    throw new DockerFailure('A local immutable Linux Docker image is required');
  }
  if (Object.keys(info.Config.Volumes ?? {}).length) throw new DockerFailure('Docker images must not declare volumes');
  return { id: info.Id, platform: `${info.Os}/${info.Architecture}${info.Variant ? `/${info.Variant}` : ''}` };
}

function identity(value: number | undefined, fallback: number, field: string): number {
  const id = value ?? fallback;
  // Root inside the container is never used, also when the runner itself is root.
  if (!Number.isSafeInteger(id) || id < 1 || id > 2 ** 31 - 2) throw new DockerFailure(`Invalid Docker ${field}`);
  return id;
}

/** Resolve mutable tags to image IDs before running, without pulling, and check the daemon can enforce every limit. */
export async function prepareDockerIsolation(image: string, options: Partial<DockerLimits> = {}, judgeImage = image, settings: DockerSettings = {}): Promise<DockerIsolation> {
  const limits = Object.freeze({ ...DEFAULT_LIMITS, ...options });
  if (!Number.isSafeInteger(limits.memoryBytes) || limits.memoryBytes < 64 * 1024 ** 2 ||
      !Number.isFinite(limits.cpuLimit) || limits.cpuLimit < 0.01 || limits.cpuLimit > 1024 ||
      !Number.isSafeInteger(limits.pidsLimit) || limits.pidsLimit < 8 || limits.pidsLimit > 32768) {
    throw new DockerFailure('Invalid Docker resource limits');
  }
  if (!process.getuid || !process.getgid) throw new DockerFailure('Docker mode requires a POSIX host');
  const binary = settings.docker ?? 'docker';
  const root = process.getuid() === 0;
  const uid = identity(settings.uid, root ? 65534 : process.getuid(), 'uid');
  const gid = identity(settings.gid, root ? 65534 : process.getgid() || 65534, 'gid');
  // Bind mounts name paths on this host. Never send a private fixture to a remote daemon.
  let endpoint: unknown = !process.env.DOCKER_CONTEXT ? process.env.DOCKER_HOST : undefined;
  if (!endpoint) {
    const context = await exec([binary, 'context', 'inspect', '--format', '{{json .Endpoints.docker.Host}}'], { cwd: process.cwd(), timeoutMs: CONTROL_MS, maxCapture: CONTROL_CAPTURE });
    if (context.code !== 0 || context.timedOut || context.spawnError) throw new DockerFailure(`Docker is not available: ${describe(context)}`);
    endpoint = json(context.stdout, 'Docker context');
  }
  if (typeof endpoint !== 'string' || !endpoint.startsWith('unix:///')) throw new DockerFailure('A local Unix-socket Docker daemon is required');
  const host: DockerHost = { binary, endpoint, config: await privateDir('docker-config'), uid, gid };
  const info = json((await control(host, ['info', '--format', '{{json .}}'], 'The Docker daemon is not reachable')).stdout, 'Docker info');
  if (info?.OSType !== 'linux' || !info.MemoryLimit || !info.SwapLimit || !info.CpuCfsPeriod || !info.CpuCfsQuota || !info.PidsLimit) {
    throw new DockerFailure('Docker daemon must support Linux memory, swap, CPU and PID limits');
  }
  if (!Array.isArray(info.SecurityOptions) || !info.SecurityOptions.some((entry: unknown) => typeof entry === 'string' && entry.includes('name=seccomp') && !entry.includes('unconfined'))) {
    throw new DockerFailure('Docker daemon must enforce seccomp');
  }
  if (typeof info.ServerVersion !== 'string' || !info.ServerVersion) throw new DockerFailure('Missing Docker daemon version');
  const participant = await inspectImage(host, image);
  const judge = await inspectImage(host, judgeImage);
  if (participant.platform !== judge.platform) throw new DockerFailure('Participant and judge image platforms differ');
  // The judge runs `node` from its image. Find out now, not as a failed grade.
  let probe: DockerResult;
  try {
    probe = await runContainer(host, limits, {
      image: judge.id, command: ['node', '-e', 'process.stdout.write(process.version)'], workdir: '/tmp', home: '/tmp',
      mounts: [], timeoutMs: PROBE_MS, maxCapture: CONTROL_CAPTURE, sample: false,
    });
  } catch (error) {
    throw new DockerFailure(`The judge image must provide node on its PATH: ${(error as Error).message}`);
  }
  if (probe.result.timedOut || probe.result.code !== 0 || !/^v\d+\./.test(probe.result.stdout)) {
    throw new DockerFailure(`The judge image must provide node on its PATH: ${describe(probe.result)}`);
  }
  const isolation: DockerIsolation = Object.freeze({
    imageId: participant.id, judgeImageId: judge.id, platform: participant.platform, dockerVersion: info.ServerVersion, uid, gid, limits,
  });
  prepared.set(isolation, host);
  return isolation;
}

let workParent: Promise<string> | undefined;

/**
 * A fresh folder for a container's workspace or a judge's snapshot. The run's
 * own parent has no read bit (util/private.ts), which a file-sharing daemon
 * (Docker Desktop) cannot traverse; these get an owner-only parent of their
 * own. No container sees a host path, so nothing inside can look for siblings.
 */
export async function dockerWorkDir(prefix: string): Promise<string> {
  workParent ??= mkdtemp(path.join(realpathSync(os.tmpdir()), 'mihenk-docker-')).then((dir) => {
    registerSensitive(dir);
    return dir;
  });
  const dir = path.join(await workParent, `${prefix}-${randomBytes(16).toString('hex')}`);
  await mkdir(dir, { mode: 0o700 });
  return dir;
}

/** A root-operated runner still launches every workload as a non-root user, who must own the workspace. */
export async function allowDockerWork(isolation: DockerIsolation, directory: string): Promise<void> {
  const host = prepared.get(isolation);
  if (!host) throw new DockerFailure('Docker isolation was not prepared');
  if (process.getuid?.() !== 0) return;
  const stat = await lstat(directory);
  if (!stat.isFile() && !stat.isDirectory()) throw new DockerFailure('Invalid Docker workspace entry');
  await chown(directory, host.uid, host.gid);
  if (stat.isDirectory()) {
    for (const name of await readdir(directory)) await allowDockerWork(isolation, path.join(directory, name));
  }
}

async function bind(source: string, target: string, readonly: boolean): Promise<string> {
  const canonical = await realpath(source);
  if (/[,"\r\n\0]/.test(canonical)) throw new DockerFailure('Docker mount paths cannot contain commas, quotes or newlines');
  return `type=bind,source=${canonical},target=${target}${readonly ? ',readonly' : ''}`;
}

const UNITS: Record<string, number> = { B: 1, kB: 1e3, KB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3, TiB: 1024 ** 4 };
// The streaming stats client redraws with terminal escapes even without a terminal.
const ESCAPES = /\x1b\[[0-9;?]*[A-Za-z]/g;

export type Sample = { cpu?: number; memory?: number; pids?: number };
/** One `docker stats` line: memory and CPU only while the container runs (memory above zero), PIDs always. */
export function parseSample(line: string): Sample | undefined {
  const text = line.replace(ESCAPES, '').trim();
  if (!text.startsWith('{')) return;
  let stat: any;
  try {
    stat = JSON.parse(text);
  } catch {
    return;
  }
  const out: Sample = {};
  if (typeof stat?.PIDs === 'string' && /^\d{1,9}$/.test(stat.PIDs)) out.pids = Number(stat.PIDs);
  const memory = /^(\d+(?:\.\d+)?)\s*([A-Za-z]+)\s*\//.exec(typeof stat?.MemUsage === 'string' ? stat.MemUsage : '');
  const cpu = /^(\d+(?:\.\d+)?)%$/.exec(typeof stat?.CPUPerc === 'string' ? stat.CPUPerc : '');
  if (memory && cpu && UNITS[memory[2]!]) {
    const bytes = Math.round(Number(memory[1]) * UNITS[memory[2]!]!);
    const percent = Number(cpu[1]);
    if (Number.isSafeInteger(bytes) && bytes > 0 && Number.isFinite(percent) && percent >= 0) Object.assign(out, { memory: bytes, cpu: percent });
  }
  return out;
}

export type DockerUsage = Omit<StageResources, 'stage' | 'invocation'>;
export type DockerResult = { result: ExecResult; resources: DockerUsage };
type ContainerSpec = {
  image: string;
  command: string[];
  workdir: string;
  home: string;
  /** Values for --mount. */
  mounts: string[];
  /** A private tmpfs HOME owned by the workload user. */
  homeTmpfs?: boolean;
  input?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  maxCapture: number;
  sample: boolean;
};

async function removeContainer(host: DockerHost, name: string): Promise<void> {
  // The attach client can die while the container lives. Always remove by our unique name, never with the caller's signal.
  for (let attempt = 0; attempt < 2; attempt++) {
    await run(host, ['container', 'rm', '--force', '--volumes', name]);
    const left = await control(host, ['container', 'ls', '--all', '--quiet', '--filter', `name=^/${name}$`], 'Docker container cleanup could not be checked');
    if (!left.stdout.trim()) return;
  }
  throw new DockerFailure(`Docker container ${name} could not be removed`);
}

function createArgs(host: DockerHost, limits: DockerLimits, name: string, spec: ContainerSpec): string[] {
  const [entrypoint, ...args] = spec.command;
  if (!entrypoint || entrypoint.startsWith('-') || spec.command.some(arg => arg.includes('\0'))) throw new DockerFailure('Invalid Docker command');
  const tmpfs = ['--tmpfs', '/tmp:rw,nosuid,nodev,size=256m,mode=1777'];
  if (spec.homeTmpfs) tmpfs.push('--tmpfs', `${spec.home}:rw,nosuid,nodev,size=64m,uid=${host.uid},gid=${host.gid},mode=0700`);
  return ['container', 'create', '--name', name, '--label', 'org.mihenk.standard=true',
    '--interactive', '--init', '--pull=never', '--network=none', '--read-only', '--cap-drop=ALL',
    '--security-opt=no-new-privileges=true', '--ipc=none', '--log-driver=none', '--user', `${host.uid}:${host.gid}`,
    '--memory', String(limits.memoryBytes), '--memory-swap', String(limits.memoryBytes),
    '--cpus', String(limits.cpuLimit), '--pids-limit', String(limits.pidsLimit), ...tmpfs,
    '--workdir', spec.workdir, '--env', `HOME=${spec.home}`, '--env', 'TMPDIR=/tmp', '--env', 'TMP=/tmp', '--env', 'TEMP=/tmp',
    '--env', `PWD=${spec.workdir}`, '--env', 'TZ=UTC', '--env', 'LANG=C', '--env', 'LC_ALL=C',
    ...spec.mounts.flatMap(mount => ['--mount', mount]),
    `--entrypoint=${entrypoint}`, spec.image, ...args];
}

async function runContainer(host: DockerHost, limits: DockerLimits, spec: ContainerSpec): Promise<DockerResult> {
  const { signal } = spec;
  signal?.throwIfAborted();
  const name = CONTAINER_PREFIX + randomBytes(16).toString('hex');
  const args = createArgs(host, limits, name, spec);
  const statsAbort = new AbortController();
  let stats: Promise<ExecResult> | undefined;
  let kill: Promise<ExecResult> | undefined;
  let samples = 0;
  let peakMemoryBytes: number | null = null;
  let cpuSum = 0;
  let pidsExhausted = false;
  const usage = (wallMs: number, oomKilled: boolean): DockerUsage => ({
    wallMs, peakMemoryBytes, meanCpuPercent: samples ? cpuSum / samples : null, samples, oomKilled, pidsExhausted,
  });
  const body = async (): Promise<DockerResult> => {
    const create = await run(host, args, { signal });
    signal?.throwIfAborted();
    if (create.code !== 0 || create.timedOut || create.spawnError || !/^[a-f0-9]{64}$/.test(create.stdout.trim())) {
      throw new DockerFailure(`Docker could not create the container: ${describe(create)}`);
    }
    // The deadline covers the workload only, from start to exit.
    const started = Date.now();
    const attach = run(host, ['container', 'start', '--attach', '--interactive', name], {
      signal, input: spec.input, timeoutMs: spec.timeoutMs, maxCapture: spec.maxCapture,
    });
    // Sampled from outside, so the workload cannot supply its own figures.
    if (spec.sample) stats = run(host, ['container', 'stats', '--format', '{{json .}}', name], {
      signal: statsAbort.signal, timeoutMs: 0, maxCapture: STATS_CAPTURE,
      onStdoutLine: (line) => {
        const sample = parseSample(line);
        if (!sample) return;
        if (sample.memory !== undefined && sample.cpu !== undefined) {
          samples++;
          peakMemoryBytes = Math.max(peakMemoryBytes ?? 0, sample.memory);
          cpuSum += sample.cpu;
        }
        // At the PID limit every fork fails. A workload that keeps retrying would only end at its deadline.
        if (!pidsExhausted && sample.pids !== undefined && sample.pids >= limits.pidsLimit) {
          pidsExhausted = true;
          kill = run(host, ['container', 'kill', name]);
        }
      },
    });
    const result = await attach;
    const wallMs = Date.now() - started;
    statsAbort.abort();
    await stats;
    await kill;
    signal?.throwIfAborted();
    if (result.spawnError) throw new DockerFailure(`Docker could not start the container: ${describe(result)}`);
    if (result.timedOut) return { result: { ...result, ms: wallMs }, resources: usage(wallMs, false) };
    const state = json((await control(host, ['container', 'inspect', '--format', '{{json .State}}', name], 'Docker could not inspect the container')).stdout, 'Docker container state');
    if (state?.Status !== 'exited' || state.Error || !Number.isSafeInteger(state.ExitCode) || state.ExitCode !== result.code) {
      throw new DockerFailure(`Docker could not run the container: ${state?.Error || describe(result)}`);
    }
    // This is how --init reports a command it cannot execute. The workload never ran.
    if (state.ExitCode === 127 && /^\[FATAL tini \(\d+\)\] exec .* failed/m.test(result.stderr)) {
      throw new DockerFailure(`The image cannot run ${spec.command[0]}: ${result.stderr.trim().slice(0, 500)}`);
    }
    return { result: { ...result, code: state.ExitCode, ms: wallMs }, resources: usage(wallMs, state.OOMKilled === true) };
  };
  let value: DockerResult | undefined;
  let error: unknown;
  let failed = false;
  try {
    value = await body();
  } catch (caught) {
    failed = true;
    error = caught;
  }
  statsAbort.abort();
  await stats;
  await kill;
  const cleanup = await removeContainer(host, name).then(() => undefined, (caught: unknown) => caught ?? new DockerFailure('Docker cleanup failed'));
  if (failed) throw error;
  if (cleanup) throw cleanup;
  return value!;
}

export type DockerWorkload = {
  role: 'participant' | 'judge';
  /** A path or a name on PATH inside the image, never on this host. */
  command: string[];
  /** Participant: the checkout, writable. Judge: the stage snapshot, read-only. */
  workspace: string;
  /** Judge only: the task directory, read-only at JUDGE_TASK_DIR. */
  task?: string;
  input?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  maxCapture: number;
};

/**
 * Execute only through Docker: there is no path to a host process here. A
 * failure of Docker itself throws a DockerFailure (or the abort reason); the
 * container is removed in every case.
 */
export async function dockerExecute(isolation: DockerIsolation, workload: DockerWorkload): Promise<DockerResult> {
  const host = prepared.get(isolation);
  if (!host) throw new DockerFailure('Docker isolation was not prepared');
  const { role, command, workspace, task, input, timeoutMs, signal, maxCapture } = workload;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new DockerFailure('Invalid Docker deadline');
  if (role === 'participant') {
    if (task) throw new DockerFailure('The participant never gets the task directory');
    return runContainer(host, isolation.limits, {
      image: isolation.imageId, command, workdir: PARTICIPANT_WORKDIR, home: PARTICIPANT_HOME, homeTmpfs: true,
      mounts: [await bind(workspace, PARTICIPANT_WORKDIR, false)], input, timeoutMs, signal, maxCapture, sample: true,
    });
  }
  if (!task) throw new DockerFailure('The judge needs the task directory');
  return runContainer(host, isolation.limits, {
    image: isolation.judgeImageId, command, workdir: JUDGE_WORKDIR, home: '/tmp',
    mounts: [await bind(workspace, JUDGE_WORKDIR, true), await bind(task, JUDGE_TASK_DIR, true)],
    input, timeoutMs, signal, maxCapture, sample: false,
  });
}
