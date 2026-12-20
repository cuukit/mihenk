import { randomBytes } from 'node:crypto';
import { chown, lstat, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { exec, type ExecOptions, type ExecResult } from '../util/exec.js';
import { privateDir } from '../util/private.js';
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

type DockerHost = { endpoint: string; config: string; uid: number; gid: number };
const prepared = new WeakMap<DockerIsolation, DockerHost>();
const CONTROL_MS = 15_000;
const DEFAULT_LIMITS: DockerLimits = { memoryBytes: 1024 ** 3, cpuLimit: 1, pidsLimit: 128 };

async function checked(argv: string[], opts: Partial<ExecOptions> = {}): Promise<ExecResult> {
  const result = await exec(argv, { cwd: process.cwd(), timeoutMs: CONTROL_MS, ...opts });
  if (result.code !== 0 || result.timedOut || result.aborted || result.spawnError) {
    throw new Error(`Docker control command failed: ${result.spawnError ?? result.stderr.trim() ?? result.code}`);
  }
  return result;
}

function docker(host: DockerHost, args: string[]): string[] {
  return ['docker', '--host', host.endpoint, '--config', host.config, ...args];
}

function dockerEnv(): NodeJS.ProcessEnv {
  // No Docker config proxies, context overrides or TLS credentials on create/start.
  return { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME, LANG: 'C', LC_ALL: 'C' };
}

async function control(host: DockerHost, args: string[], opts: Partial<ExecOptions> = {}) {
  return checked(docker(host, args), { env: dockerEnv(), ...opts });
}

async function inspectImage(host: DockerHost, image: string): Promise<{ id: string; platform: string }> {
  if (!image || image.startsWith('-') || /\s/.test(image)) throw new Error('Invalid Docker image reference');
  const result = await control(host, ['image', 'inspect', '--format', '{{json .}}', image]);
  const info = JSON.parse(result.stdout);
  if (!/^sha256:[a-f0-9]{64}$/.test(info.Id) || info.Os !== 'linux' || !/^[a-z0-9]+$/.test(info.Architecture) || !info.Config) {
    throw new Error('A local immutable Linux Docker image is required');
  }
  if (Object.keys(info.Config.Volumes ?? {}).length) throw new Error('Docker images must not declare volumes');
  return { id: info.Id, platform: `${info.Os}/${info.Architecture}${info.Variant ? `/${info.Variant}` : ''}` };
}

/** Resolve mutable tags before running, without pulling or starting a participant. */
export async function prepareDockerIsolation(image: string, options: Partial<DockerLimits> = {}, judgeImage = image): Promise<DockerIsolation> {
  const limits = Object.freeze({ ...DEFAULT_LIMITS, ...options });
  if (!Number.isSafeInteger(limits.memoryBytes) || limits.memoryBytes < 64 * 1024 ** 2 ||
      !Number.isFinite(limits.cpuLimit) || limits.cpuLimit < 0.01 || limits.cpuLimit > 1024 ||
      !Number.isSafeInteger(limits.pidsLimit) || limits.pidsLimit < 4 || limits.pidsLimit > 32768) {
    throw new Error('Invalid Docker resource limits');
  }
  if (!process.getuid || !process.getgid) throw new Error('Docker mode requires a POSIX host');
  // Bind mounts use paths on the local host. Never send a private fixture to a remote daemon.
  const endpoint = !process.env.DOCKER_CONTEXT && process.env.DOCKER_HOST
    ? process.env.DOCKER_HOST
    : JSON.parse((await checked(['docker', 'context', 'inspect', '--format', '{{json .Endpoints.docker.Host}}'])).stdout);
  if (typeof endpoint !== 'string' || !endpoint.startsWith('unix:///')) throw new Error('A local Unix-socket Docker daemon is required');
  const host: DockerHost = {
    endpoint, config: await privateDir('docker-config'), uid: process.getuid() || 65534, gid: process.getgid() || 65534,
  };
  const info = JSON.parse((await control(host, ['info', '--format', '{{json .}}'])).stdout);
  if (info.OSType !== 'linux' || !info.MemoryLimit || !info.SwapLimit || !info.CpuCfsPeriod || !info.CpuCfsQuota || !info.PidsLimit) {
    throw new Error('Docker daemon must support Linux memory, swap, CPU and PID limits');
  }
  if (!Array.isArray(info.SecurityOptions) || !info.SecurityOptions.some((entry: unknown) => typeof entry === 'string' && entry.includes('name=seccomp') && !entry.includes('unconfined'))) {
    throw new Error('Docker daemon must enforce seccomp');
  }
  const participant = await inspectImage(host, image);
  const judge = await inspectImage(host, judgeImage);
  if (participant.platform !== judge.platform) throw new Error('Participant and judge image platforms differ');
  if (typeof info.ServerVersion !== 'string' || !info.ServerVersion) throw new Error('Missing Docker daemon version');
  const isolation = Object.freeze({ imageId: participant.id, judgeImageId: judge.id, platform: participant.platform, dockerVersion: info.ServerVersion, uid: host.uid, gid: host.gid, limits });
  prepared.set(isolation, host);
  return isolation;
}

/** A root-operated runner still launches every workload as a non-root user. */
export async function allowDockerWork(isolation: DockerIsolation, directory: string): Promise<void> {
  const host = prepared.get(isolation);
  if (!host) throw new Error('Docker isolation was not prepared');
  if (process.getuid?.() !== 0) return;
  const stat = await lstat(directory);
  if (!stat.isFile() && !stat.isDirectory()) throw new Error('Invalid Docker workspace entry');
  await chown(directory, host.uid, host.gid);
  if (stat.isDirectory()) {
    for (const name of await readdir(directory)) await allowDockerWork(isolation, path.join(directory, name));
  }
}

async function bind(source: string, target: string, readonly = false): Promise<string> {
  const canonical = await realpath(source);
  if (/[,\r\n]/.test(canonical)) throw new Error('Docker mount paths cannot contain commas or newlines');
  return `type=bind,source=${canonical},target=${target}${readonly ? ',readonly' : ''}`;
}

const UNITS: Record<string, number> = { B: 1, kB: 1e3, MB: 1e6, GB: 1e9, TB: 1e12, KiB: 1024, MiB: 1024 ** 2, GiB: 1024 ** 3, TiB: 1024 ** 4 };
function parseSample(line: string): { cpu: number; memory: number } | undefined {
  try {
    const stat = JSON.parse(line);
    const memory = /^(\d+(?:\.\d+)?)\s*([A-Za-z]+)\s*\//.exec(stat.MemUsage);
    const cpu = /^(\d+(?:\.\d+)?)%$/.exec(stat.CPUPerc);
    if (!memory || !cpu || !UNITS[memory[2]!]) return;
    const bytes = Number(memory[1]) * UNITS[memory[2]!]!;
    const percent = Number(cpu[1]);
    if (Number.isFinite(bytes) && bytes >= 0 && Number.isFinite(percent) && percent >= 0 && bytes > 0) return { cpu: percent, memory: Math.round(bytes) };
  } catch {
    // A short-lived container or unavailable stats stream has no sample.
  }
}

type Workload = {
  command: string[];
  cwd: string;
  session?: string;
  judge?: string;
  input?: string;
  timeoutMs: number;
  signal?: AbortSignal;
  maxCapture: number;
};
type DockerResult = { result: ExecResult; resources: Omit<StageResources, 'stage' | 'invocation'> };

async function removeContainer(host: DockerHost, name: string): Promise<void> {
  // The attach process can die while the container lives. Always remove by our unique name.
  await exec(docker(host, ['container', 'rm', '--force', '--volumes', name]), { cwd: process.cwd(), env: dockerEnv(), timeoutMs: CONTROL_MS });
  const left = await control(host, ['container', 'ls', '--all', '--quiet', '--filter', `name=^/${name}$`]);
  if (left.stdout.trim()) throw new Error('Docker container cleanup failed');
}

/** Execute only through Docker. No engine fallback to a native participant or judge. */
export async function dockerExecute(isolation: DockerIsolation, workload: Workload): Promise<DockerResult> {
  const host = prepared.get(isolation);
  if (!host) throw new Error('Docker isolation was not prepared');
  const { command, cwd, session, judge, input, timeoutMs, signal, maxCapture } = workload;
  signal?.throwIfAborted();
  if (!command[0] || (!!judge === !!session)) throw new Error('Invalid Docker workload');
  const workdir = judge ? '/submission' : '/workspace';
  const home = judge ? '/tmp' : '/session';
  const mounts = ['--mount', await bind(cwd, workdir)];
  if (session) mounts.push('--mount', await bind(session, home));
  if (judge) mounts.push('--mount', await bind(judge, '/judge.cjs', true));
  const name = 'mihenk-standard-' + randomBytes(16).toString('hex');
  const { memoryBytes, cpuLimit, pidsLimit } = isolation.limits;
  const args = ['container', 'create', '--name', name, '--label', 'org.mihenk.standard=true',
    '--interactive', '--init', '--pull=never', '--network=none', '--read-only', '--cap-drop=ALL', '--security-opt=no-new-privileges=true',
    '--ipc=none', '--log-driver=none', '--user', `${host.uid}:${host.gid}`, '--memory', String(memoryBytes), '--memory-swap', String(memoryBytes),
    '--cpus', String(cpuLimit), '--pids-limit', String(pidsLimit), '--tmpfs', '/tmp:rw,nosuid,nodev,size=128m,mode=1777',
    '--workdir', workdir, '--env', `HOME=${home}`, '--env', 'TMPDIR=/tmp', '--env', 'TMP=/tmp', '--env', 'TEMP=/tmp',
    '--env', `PWD=${workdir}`, '--env', 'TZ=UTC', '--env', 'LANG=C', '--env', 'LC_ALL=C', ...mounts,
    `--entrypoint=${command[0]}`, judge ? isolation.judgeImageId : isolation.imageId, ...command.slice(1)];
  const start = Date.now();
  const statsAbort = new AbortController();
  let stats: Promise<ExecResult> | undefined;
  let samples = 0;
  let peakMemoryBytes: number | null = null;
  let cpuSum = 0;
  let oomKilled = false;
  try {
    const create = await exec(docker(host, args), { cwd: process.cwd(), env: dockerEnv(), signal, timeoutMs: Math.min(timeoutMs, CONTROL_MS), maxCapture });
    signal?.throwIfAborted();
    if (create.timedOut && timeoutMs <= CONTROL_MS) {
      const wallMs = Date.now() - start;
      return { result: { ...create, ms: wallMs }, resources: { wallMs, samples, peakMemoryBytes, meanCpuPercent: null, oomKilled } };
    }
    if (create.code !== 0 || create.timedOut || create.spawnError || !/^[a-f0-9]{64}$/.test(create.stdout.trim())) throw new Error(`Docker create failed: ${create.stderr}`);
    const remaining = timeoutMs - (Date.now() - start);
    if (remaining <= 0) return { result: { ...create, timedOut: true, ms: Date.now() - start }, resources: { wallMs: Date.now() - start, samples, peakMemoryBytes, meanCpuPercent: null, oomKilled } };
    const run = exec(docker(host, ['container', 'start', '--attach', '--interactive', name]), { cwd: process.cwd(), env: dockerEnv(), signal, input, timeoutMs: remaining, maxCapture });
    // Sample externally, so the workload cannot supply its own utilization figures.
    if (!judge) stats = exec(docker(host, ['container', 'stats', '--format', '{{json .}}', name]), {
      cwd: process.cwd(), env: dockerEnv(), signal: statsAbort.signal, maxCapture: 16_384,
      onStdoutLine: line => {
        const stat = parseSample(line);
        if (stat) { samples++; peakMemoryBytes = Math.max(peakMemoryBytes ?? 0, stat.memory); cpuSum += stat.cpu; }
      },
    });
    const result = await run;
    const wallMs = Date.now() - start;
    statsAbort.abort();
    if (stats) await stats;
    signal?.throwIfAborted();
    const state = JSON.parse((await control(host, ['container', 'inspect', '--format', '{{json .State}}', name])).stdout);
    oomKilled = state.OOMKilled === true;
    if (!result.timedOut && (result.spawnError || state.Status !== 'exited' || state.Error || state.ExitCode !== result.code)) {
      throw new Error(`Docker start failed: ${result.stderr}`);
    }
    return { result: { ...result, ms: wallMs }, resources: { wallMs, samples, peakMemoryBytes, meanCpuPercent: samples ? cpuSum / samples : null, oomKilled } };
  } finally {
    statsAbort.abort();
    // Do not pass an aborted participant signal to cleanup.
    try { await removeContainer(host, name); } finally { if (stats) await stats; }
  }
}
