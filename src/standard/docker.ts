import { spawn, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { realpathSync } from 'node:fs';
import { chown, lstat, mkdir, mkdtemp, readdir, realpath } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { exec, type ExecResult } from '../util/exec.js';
import { privateDir, registerSensitive } from '../util/private.js';
import { killTree, ProcSet } from '../util/procs.js';
import type { StageResources } from './types.js';

export type DockerLimits = { memoryBytes: number; cpuLimit: number; pidsLimit: number };
export type DockerIsolation = {
  /** The participant image: part of the participant payload, not of the environment. */
  readonly imageId: string;
  readonly judgeImageId: string;
  readonly platform: string;
  readonly uid: number;
  readonly gid: number;
  readonly dockerVersion: string;
  readonly limits: Readonly<DockerLimits>;
};
/**
 * `participant`: the participant argv, probed in the participant image before
 * any run. `docker`, `uid`, `gid`: another client executable (tests) or another
 * non-root workload identity.
 */
export type DockerSettings = { docker?: string; uid?: number; gid?: number; participant?: string[] };

/** Anything Docker itself failed to do. Never the participant's result. */
export class DockerFailure extends Error {}

/** Every container this runner makes has a name with this prefix and the labels below. */
export const CONTAINER_PREFIX = 'mihenk-standard-';
export const CONTAINER_LABEL = 'org.mihenk.standard';
const RUNNER_LABEL = 'org.mihenk.standard.runner';
const DEADLINE_LABEL = 'org.mihenk.standard.deadline';
/** Where the verdict process finds the task directory, read-only. */
export const JUDGE_TASK_DIR = '/task';
export const PARTICIPANT_WORKDIR = '/workspace';
export const PARTICIPANT_HOME = '/home/participant';
export const EXERCISE_WORKDIR = '/work';

type Images = { participant: string; judge: string; timeout: { participant: string | null; judge: string | null }; path: string[] };
type DockerHost = { binary: string; endpoint: string; config: string; uid: number; gid: number; images: Images };
const prepared = new WeakMap<DockerIsolation, DockerHost>();
const CONTROL_MS = 15_000;
const PROBE_MS = 60_000;
const CONTROL_CAPTURE = 256 * 1024;
const STATS_CAPTURE = 64 * 1024;
/** Extra seconds the in-container deadline gives beyond the runner's own. */
const DEADLINE_GRACE_S = 30;
const DEFAULT_LIMITS: DockerLimits = { memoryBytes: 1024 ** 3, cpuLimit: 1, pidsLimit: 128 };
const RUNNER = `${os.hostname()}:${process.pid}`;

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

export type Talk = {
  /** Write one line to stdin. */
  send(line: string): void;
  /** Close stdin. */
  end(): void;
  /** Stop and restart the deadline clock, e.g. while the other side waits on us. */
  pause(): void;
  resume(): void;
  done: Promise<ExecResult>;
};
export type TalkOptions = {
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  maxCapture: number;
  onLine?: (line: string, talk: Talk) => void;
  track?: boolean;
  /** As in `exec`: settle this long after the child exits even if a leftover still holds its pipes. */
  settleAfterExitMs?: number;
};

/**
 * A child with a conversation: stdin stays open until `end`, every stdout line
 * goes to `onLine`, and the deadline clock can pause. Its own process group;
 * a timeout or an abort kills the whole tree.
 */
export function talk(argv: string[], opts: TalkOptions): Talk {
  const [cmd, ...args] = argv;
  if (!cmd) throw new Error('talk: empty command');
  const started = Date.now();
  let stdout = '';
  let stderr = '';
  let buffer = '';
  let timedOut = false;
  let aborted = opts.signal?.aborted ?? false;
  let settle!: (r: ExecResult) => void;
  const done = new Promise<ExecResult>((resolve) => { settle = resolve; });
  const tail = (s: string) => s.length > opts.maxCapture ? s.slice(s.length - opts.maxCapture) : s;
  const noop: Talk = { send() {}, end() {}, pause() {}, resume() {}, done };
  if (aborted) {
    settle({ code: null, signal: null, stdout, stderr, timedOut, aborted, ms: 0 });
    return noop;
  }
  let child: ReturnType<typeof spawn>;
  try {
    child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
  } catch (error) {
    settle({ code: null, signal: null, stdout, stderr, timedOut, aborted, spawnError: (error as Error).message, ms: 0 });
    return noop;
  }
  const tracked = new ProcSet();
  const poll = opts.track && child.pid ? setInterval(() => tracked.snapshot(child.pid!), 2_000) : undefined;
  poll?.unref();
  let remaining = opts.timeoutMs && opts.timeoutMs > 0 ? opts.timeoutMs : undefined;
  let timer: NodeJS.Timeout | undefined;
  let since = 0;
  const kill = () => { if (child.pid) killTree(child.pid, tracked); };
  const arm = () => {
    if (remaining === undefined || timer) return;
    since = Date.now();
    timer = setTimeout(() => { timedOut = true; kill(); }, Math.max(0, remaining));
  };
  const disarm = () => {
    if (!timer) return;
    clearTimeout(timer);
    timer = undefined;
    remaining! -= Date.now() - since;
  };
  const onAbort = () => { aborted = true; kill(); };
  opts.signal?.addEventListener('abort', onAbort, { once: true });
  let settled = false;
  let grace: NodeJS.Timeout | undefined;
  const finish = (r: Pick<ExecResult, 'code' | 'signal' | 'spawnError'>) => {
    if (settled) return;
    settled = true;
    if (grace) clearTimeout(grace);
    disarm();
    if (poll) clearInterval(poll);
    if (opts.track && child.pid) kill();
    opts.signal?.removeEventListener('abort', onAbort);
    if (buffer && opts.onLine) opts.onLine(buffer, handle);
    settle({ ...r, stdout, stderr, timedOut, aborted, ms: Date.now() - started });
  };
  const handle: Talk = {
    send(line) { if (!settled && child.stdin?.writable) child.stdin.write(line.endsWith('\n') ? line : line + '\n'); },
    end() { if (!settled) child.stdin?.end(); },
    pause: disarm,
    resume: arm,
    done,
  };
  child.stdout!.setEncoding('utf8');
  child.stderr!.setEncoding('utf8');
  child.stdout!.on('data', (d: string) => {
    stdout = tail(stdout + d);
    if (!opts.onLine) return;
    buffer += d;
    let i: number;
    while ((i = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      opts.onLine(line, handle);
    }
    // A line without an end is bounded too.
    if (buffer.length > opts.maxCapture) buffer = buffer.slice(buffer.length - opts.maxCapture);
  });
  child.stderr!.on('data', (d: string) => { stderr = tail(stderr + d); });
  child.stdin!.on('error', () => {
    // the child may exit before reading its input
  });
  child.on('error', (error) => finish({ code: null, signal: null, spawnError: error.message }));
  child.on('close', (code, signal) => finish({ code, signal }));
  if (opts.settleAfterExitMs !== undefined) {
    const after = opts.settleAfterExitMs;
    child.on('exit', (code, signal) => {
      grace = setTimeout(() => {
        child.stdout!.destroy();
        child.stderr!.destroy();
        finish({ code, signal });
      }, after);
    });
  }
  arm();
  return handle;
}

type RunOptions = { signal?: AbortSignal; input?: string; timeoutMs?: number; maxCapture?: number; onStdoutLine?: (line: string) => void };
function run(host: Pick<DockerHost, 'binary' | 'endpoint' | 'config'>, args: string[], opts: RunOptions = {}): Promise<ExecResult> {
  return exec([host.binary, '--host', host.endpoint, '--config', host.config, ...args], {
    cwd: host.config, env: dockerEnv(), timeoutMs: CONTROL_MS, maxCapture: CONTROL_CAPTURE, ...opts,
  });
}

async function control(host: Pick<DockerHost, 'binary' | 'endpoint' | 'config'>, args: string[], what: string): Promise<ExecResult> {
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

type ImageInfo = { id: string; platform: string; path: string[] };
async function inspectImage(host: Pick<DockerHost, 'binary' | 'endpoint' | 'config'>, image: string): Promise<ImageInfo> {
  if (!image || image.startsWith('-') || /[\s\0]/.test(image)) throw new DockerFailure('Invalid Docker image reference');
  const info = json((await control(host, ['image', 'inspect', '--format', '{{json .}}', image], `Docker image ${image} is not available locally`)).stdout, 'Docker image inspect');
  if (!/^sha256:[a-f0-9]{64}$/.test(info?.Id) || info.Os !== 'linux' || !/^[a-z0-9]+$/.test(info.Architecture) || !info.Config) {
    throw new DockerFailure('A local immutable Linux Docker image is required');
  }
  if (Object.keys(info.Config.Volumes ?? {}).length) throw new DockerFailure('Docker images must not declare volumes');
  const env: unknown[] = Array.isArray(info.Config.Env) ? info.Config.Env : [];
  const pathVar = env.find((e): e is string => typeof e === 'string' && e.startsWith('PATH='));
  const dirs = (pathVar ? pathVar.slice(5) : '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin').split(':').filter(d => d.startsWith('/'));
  return { id: info.Id, platform: `${info.Os}/${info.Architecture}${info.Variant ? `/${info.Variant}` : ''}`, path: dirs };
}

/** The first `bytes` of a command's stdout, then the command is stopped. */
function head(argv: string[], bytes: number): Promise<{ code: number | null; data: Buffer }> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    let size = 0;
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(argv[0]!, argv.slice(1), { env: dockerEnv(), stdio: ['ignore', 'pipe', 'ignore'] });
    } catch {
      resolve({ code: null, data: Buffer.alloc(0) });
      return;
    }
    const timer = setTimeout(() => child.kill('SIGKILL'), PROBE_MS);
    let enough = false;
    child.stdout!.on('data', (d: Buffer) => {
      if (enough) return;
      chunks.push(d);
      size += d.length;
      if (size >= bytes) { enough = true; child.kill('SIGKILL'); }
    });
    child.on('error', () => undefined);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: enough ? 0 : code, data: Buffer.concat(chunks).subarray(0, bytes) });
    });
  });
}

/**
 * Whether `command` names an executable regular file in the image, looked up
 * without running anything from the image: a never-started container's file
 * is read as a tar header (`docker cp`, links followed).
 */
async function findExecutable(host: Pick<DockerHost, 'binary' | 'endpoint' | 'config'>, image: ImageInfo, command: string): Promise<string | null> {
  if (!command || command.includes('\0')) return null;
  const candidates = command.includes('/') ? (command.startsWith('/') ? [command] : []) : image.path.map(dir => path.posix.join(dir, command));
  if (!candidates.length) return null;
  const name = CONTAINER_PREFIX + 'probe-' + randomBytes(12).toString('hex');
  const create = await run(host, ['container', 'create', '--name', name, '--label', `${CONTAINER_LABEL}=true`, '--label', `${RUNNER_LABEL}=${RUNNER}`,
    '--pull=never', '--network=none', '--entrypoint=/mihenk-never-started', image.id]);
  try {
    if (create.code !== 0) throw new DockerFailure(`Docker could not create a probe container: ${describe(create)}`);
    for (const candidate of candidates) {
      const { code, data } = await head([host.binary, '--host', host.endpoint, '--config', host.config, 'container', 'cp', '-L', `${name}:${candidate}`, '-'], 512);
      if (code !== 0 || data.length < 512) continue;
      const mode = parseInt(data.subarray(100, 108).toString('latin1').replace(/\0.*$/, '').trim() || '0', 8);
      const type = String.fromCharCode(data[156]!);
      if ((type === '0' || type === '\0') && mode & 0o111) return candidate;
    }
    return null;
  } finally {
    await run(host, ['container', 'rm', '--force', name]).catch(() => undefined);
  }
}

function identity(value: number | undefined, fallback: number, field: string): number {
  const id = value ?? fallback;
  // Root inside the container is never used, also when the runner itself is root.
  if (!Number.isSafeInteger(id) || id < 1 || id > 2 ** 31 - 2) throw new DockerFailure(`Invalid Docker ${field}`);
  return id;
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Remove labelled containers left behind: those of a runner on this host that
 * is gone, and anyone's whose in-label deadline passed. Never one of a live runner.
 */
export async function sweepContainers(host: Pick<DockerHost, 'binary' | 'endpoint' | 'config'>): Promise<number> {
  const list = await run(host, ['container', 'ls', '--all', '--filter', `label=${CONTAINER_LABEL}`, '--format',
    `{{.ID}}\t{{.Label "${RUNNER_LABEL}"}}\t{{.Label "${DEADLINE_LABEL}"}}`]);
  if (list.code !== 0) return 0;
  const stale: string[] = [];
  for (const line of list.stdout.split('\n')) {
    const [id, runner = '', deadline = ''] = line.split('\t');
    if (!id || !/^[a-f0-9]+$/.test(id)) continue;
    const [hostName, pid] = runner.split(':');
    const gone = hostName === os.hostname() && /^\d+$/.test(pid ?? '') && Number(pid) !== process.pid && !alive(Number(pid));
    const expired = /^\d+$/.test(deadline) && Number(deadline) + DEADLINE_GRACE_S * 1000 < Date.now();
    if (gone || expired || runner === '') stale.push(id);
  }
  if (stale.length) await run(host, ['container', 'rm', '--force', '--volumes', ...stale]);
  return stale.length;
}

let exitHook: { binary: string; endpoint: string } | undefined;
/** At exit, synchronously remove this runner's containers: an abort or a crash between create and cleanup leaves none. */
function hookExit(host: DockerHost): void {
  if (exitHook) return;
  exitHook = { binary: host.binary, endpoint: host.endpoint };
  process.on('exit', () => {
    const { binary, endpoint } = exitHook!;
    const list = spawnSync(binary, ['--host', endpoint, 'container', 'ls', '--all', '--quiet', '--filter', `label=${RUNNER_LABEL}=${RUNNER}`], { encoding: 'utf8', env: dockerEnv(), timeout: CONTROL_MS });
    const ids = (list.stdout ?? '').split('\n').filter(id => /^[a-f0-9]+$/.test(id));
    if (ids.length) spawnSync(binary, ['--host', endpoint, 'container', 'rm', '--force', '--volumes', ...ids], { env: dockerEnv(), timeout: CONTROL_MS });
  });
}

/**
 * Resolve both images to IDs before running, without pulling; check the
 * daemon enforces every limit; probe the judge image for node and, when the
 * participant argv is given, the participant image for its executable.
 */
export async function prepareDockerIsolation(image: string, options: Partial<DockerLimits> = {}, judgeImage?: string, settings: DockerSettings = {}): Promise<DockerIsolation> {
  if (!judgeImage) throw new DockerFailure('Docker mode requires a judge image (--judge-image)');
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
  const base = { binary, endpoint, config: await privateDir('docker-config') };
  const info = json((await control(base, ['info', '--format', '{{json .}}'], 'The Docker daemon is not reachable')).stdout, 'Docker info');
  if (info?.OSType !== 'linux' || !info.MemoryLimit || !info.SwapLimit || !info.CpuCfsPeriod || !info.CpuCfsQuota || !info.PidsLimit) {
    throw new DockerFailure('Docker daemon must support Linux memory, swap, CPU and PID limits');
  }
  if (!Array.isArray(info.SecurityOptions) || !info.SecurityOptions.some((entry: unknown) => typeof entry === 'string' && entry.includes('name=seccomp') && !entry.includes('unconfined'))) {
    throw new DockerFailure('Docker daemon must enforce seccomp');
  }
  if (typeof info.ServerVersion !== 'string' || !info.ServerVersion) throw new DockerFailure('Missing Docker daemon version');
  await sweepContainers(base);
  const participant = await inspectImage(base, image);
  const judge = await inspectImage(base, judgeImage);
  if (participant.platform !== judge.platform) throw new DockerFailure('Participant and judge image platforms differ');
  const host: DockerHost = {
    ...base, uid, gid,
    images: {
      participant: participant.id, judge: judge.id, path: participant.path,
      timeout: { participant: await findExecutable(base, participant, 'timeout'), judge: await findExecutable(base, judge, 'timeout') },
    },
  };
  hookExit(host);
  if (settings.participant) {
    const command = settings.participant[0] ?? '';
    if (!await findExecutable(base, participant, command)) throw new DockerFailure(`The participant image has no executable ${command}`);
  }
  // The verdict process and the exercises run `node` from the judge image (trusted): run it to know.
  let probe: DockerResult;
  try {
    probe = await runContainer(host, limits, {
      image: judge.id, timeout: host.images.timeout.judge, command: ['node', '-e', 'process.stdout.write(process.version)'], workdir: '/tmp', home: '/tmp',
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

const probedCommands = new WeakMap<DockerIsolation, Map<string, boolean>>();
/** Whether the participant image has the command's executable. Probed once per isolation and command, before its first trial. */
export async function participantCommandExists(isolation: DockerIsolation, command: string[]): Promise<boolean> {
  const host = prepared.get(isolation);
  if (!host) throw new DockerFailure('Docker isolation was not prepared');
  const cache = probedCommands.get(isolation) ?? new Map<string, boolean>();
  probedCommands.set(isolation, cache);
  const name = command[0] ?? '';
  if (!cache.has(name)) {
    cache.set(name, !!await findExecutable(host, { id: host.images.participant, platform: isolation.platform, path: host.images.path }, name));
  }
  return cache.get(name)!;
}

let workParent: Promise<string> | undefined;

/**
 * A fresh folder for a container's workspace, home or exercise copy. The
 * run's own parent has no read bit (util/private.ts), which a file-sharing
 * daemon (Docker Desktop) cannot traverse; these get an owner-only parent of
 * their own. No container sees a host path, so nothing inside can look for siblings.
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

/** A root-operated runner still launches every workload as a non-root user, who must own its writable mounts. */
export async function allowDockerWork(isolation: DockerIsolation, directory: string): Promise<void> {
  const host = prepared.get(isolation);
  if (!host) throw new DockerFailure('Docker isolation was not prepared');
  if (process.getuid?.() !== 0) return;
  const stat = await lstat(directory);
  if (stat.isSymbolicLink()) return;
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
  /** The image's `timeout` executable, for a deadline inside the container; null when it has none. */
  timeout: string | null;
  command: string[];
  workdir: string;
  home: string;
  /** Values for --mount. */
  mounts: string[];
  input?: string;
  /** A conversation instead of one input: stdin stays open, every stdout line arrives here. */
  onLine?: (line: string, talk: Talk) => void;
  timeoutMs: number;
  /** The in-container deadline's base when the runner's clock can pause (a conversation); default timeoutMs. */
  wallLimitMs?: number;
  signal?: AbortSignal;
  maxCapture: number;
  sample: boolean;
};

/** Never throws: a container that cannot be removed now is logged, carries its labels and goes in a later sweep. */
async function removeContainer(host: DockerHost, name: string): Promise<void> {
  // The attach client can die while the container lives. Always remove by our unique name, never with the caller's signal.
  for (let attempt = 0; attempt < 2; attempt++) {
    await run(host, ['container', 'rm', '--force', '--volumes', name]).catch(() => undefined);
    const left = await run(host, ['container', 'ls', '--all', '--quiet', '--filter', `name=^/${name}$`]).catch(() => undefined);
    if (left && left.code === 0 && !left.stdout.trim()) return;
  }
  process.stderr.write(`mihenk: Docker container ${name} could not be removed now; a later sweep removes it\n`);
}

function createArgs(host: DockerHost, limits: DockerLimits, name: string, spec: ContainerSpec): string[] {
  if (!spec.command[0] || spec.command[0].startsWith('-') || spec.command.some(arg => arg.includes('\0'))) throw new DockerFailure('Invalid Docker command');
  const seconds = Math.ceil((spec.wallLimitMs ?? spec.timeoutMs) / 1000) + DEADLINE_GRACE_S;
  // A deadline inside the container: a hard-killed runner leaves nothing running for long.
  const [entrypoint, ...args] = spec.timeout ? [spec.timeout, '-s', 'KILL', String(seconds), ...spec.command] : spec.command;
  return ['container', 'create', '--name', name,
    '--label', `${CONTAINER_LABEL}=true`, '--label', `${RUNNER_LABEL}=${RUNNER}`, '--label', `${DEADLINE_LABEL}=${Date.now() + seconds * 1000}`,
    '--interactive', '--init', '--pull=never', '--network=none', '--read-only', '--cap-drop=ALL',
    '--security-opt=no-new-privileges=true', '--ipc=none', '--log-driver=none', '--user', `${host.uid}:${host.gid}`,
    '--memory', String(limits.memoryBytes), '--memory-swap', String(limits.memoryBytes),
    '--cpus', String(limits.cpuLimit), '--pids-limit', String(limits.pidsLimit),
    '--tmpfs', '/tmp:rw,nosuid,nodev,size=256m,mode=1777',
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
    const attach = talk([host.binary, '--host', host.endpoint, '--config', host.config, 'container', 'start', '--attach', '--interactive', name], {
      cwd: host.config, env: dockerEnv(), signal, timeoutMs: spec.timeoutMs, maxCapture: spec.maxCapture, onLine: spec.onLine,
    });
    if (!spec.onLine) {
      if (spec.input !== undefined) attach.send(spec.input);
      attach.end();
    }
    // Sampled from outside, so the workload cannot supply its own figures. Recorded, never acted on.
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
        if (sample.pids !== undefined && sample.pids >= limits.pidsLimit) pidsExhausted = true;
      },
    });
    const result = await attach.done;
    const wallMs = Date.now() - started;
    statsAbort.abort();
    await stats;
    signal?.throwIfAborted();
    if (result.spawnError) throw new DockerFailure(`Docker could not start the container: ${describe(result)}`);
    if (result.timedOut) return { result: { ...result, ms: wallMs }, resources: usage(wallMs, false) };
    const state = json((await control(host, ['container', 'inspect', '--format', '{{json .State}}', name], 'Docker could not inspect the container')).stdout, 'Docker container state');
    // A runtime error (the daemon could not start the process) is Docker's. Any exit of the workload, whatever its code or output, is the workload's.
    if (state?.Status !== 'exited' || state.Error || !Number.isSafeInteger(state.ExitCode)) {
      throw new DockerFailure(`Docker could not run the container: ${state?.Error || describe(result)}`);
    }
    return { result: { ...result, code: state.ExitCode, ms: wallMs }, resources: usage(wallMs, state.OOMKilled === true) };
  };
  try {
    return await body();
  } finally {
    statsAbort.abort();
    await stats;
    await removeContainer(host, name);
  }
}

export type DockerWorkload =
  /** The participant: its checkout writable at /workspace and its home writable at /home/participant. */
  | { role: 'participant'; command: string[]; workspace: string; home: string; input?: string; timeoutMs: number; signal?: AbortSignal; maxCapture: number }
  /** The verdict process: judge image, the task directory read-only at /task, nothing of the submission. */
  | { role: 'verdict'; command: string[]; task: string; onLine: (line: string, talk: Talk) => void; timeoutMs: number; wallLimitMs: number; signal?: AbortSignal; maxCapture: number }
  /** An exercise: judge image, only a fresh copy of the submission writable at /work. */
  | { role: 'exercise'; command: string[]; copy: string; input?: string; timeoutMs: number; signal?: AbortSignal; maxCapture: number };

/**
 * Execute only through Docker: there is no path to a host process here. A
 * failure of Docker itself throws a DockerFailure (or the abort reason); the
 * container is removed in every case.
 */
export async function dockerExecute(isolation: DockerIsolation, workload: DockerWorkload): Promise<DockerResult> {
  const host = prepared.get(isolation);
  if (!host) throw new DockerFailure('Docker isolation was not prepared');
  const { timeoutMs, signal, maxCapture } = workload;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) throw new DockerFailure('Invalid Docker deadline');
  if (workload.role === 'participant') {
    return runContainer(host, isolation.limits, {
      image: host.images.participant, timeout: host.images.timeout.participant, command: workload.command,
      workdir: PARTICIPANT_WORKDIR, home: PARTICIPANT_HOME,
      mounts: [await bind(workload.workspace, PARTICIPANT_WORKDIR, false), await bind(workload.home, PARTICIPANT_HOME, false)],
      input: workload.input, timeoutMs, signal, maxCapture, sample: true,
    });
  }
  if (workload.role === 'verdict') {
    return runContainer(host, isolation.limits, {
      image: host.images.judge, timeout: host.images.timeout.judge, command: workload.command, workdir: '/tmp', home: '/tmp',
      mounts: [await bind(workload.task, JUDGE_TASK_DIR, true)], onLine: workload.onLine, timeoutMs, wallLimitMs: workload.wallLimitMs, signal, maxCapture, sample: false,
    });
  }
  return runContainer(host, isolation.limits, {
    image: host.images.judge, timeout: host.images.timeout.judge, command: workload.command, workdir: EXERCISE_WORKDIR, home: '/tmp',
    mounts: [await bind(workload.copy, EXERCISE_WORKDIR, false)], input: workload.input, timeoutMs, signal, maxCapture, sample: false,
  });
}
