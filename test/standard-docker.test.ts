import { chmod, mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { DockerFailure, dockerExecute, parseSample, prepareDockerIsolation, type DockerIsolation } from '../src/standard/docker.js';
import { evaluateTrial } from '../src/standard/engine.js';
import type { Task } from '../src/standard/types.js';
import { tempDir } from './helpers/env.js';

/*
 * A fake Docker client: it answers every subcommand the runner uses from
 * scenario.json next to it, records each call in calls.jsonl, and keeps
 * per-container state in containers/<name>/. It never runs a workload.
 */
const FAKE = String.raw`
const fs = require('fs');
const path = require('path');
const dir = __dirname;
const scenario = JSON.parse(fs.readFileSync(path.join(dir, 'scenario.json'), 'utf8'));
let args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify(args) + '\n');
while (args[0] === '--host' || args[0] === '--config') args = args.slice(2);
const write = (text) => fs.writeSync(1, text);
const done = (text = '') => { write(text); process.exit(0); };
const fail = (message, code = 1) => { fs.writeSync(2, message + '\n'); process.exit(code); };
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const box = (name) => path.join(dir, 'containers', name);
const has = (name, file) => fs.existsSync(path.join(box(name), file));
const put = (name, file, text) => fs.writeFileSync(path.join(box(name), file), String(text));
if (scenario.daemonDown && args[0] !== 'context') fail('Cannot connect to the Docker daemon at unix:///fake/docker.sock. Is the docker daemon running?');
const [group, action] = args;
const defaults = {
  probe: { stdout: 'v22.0.0' },
  participant: { stdout: '{"status":"done"}' },
  judge: { stdout: '\nMIHENK_COMPLETE\n' },
};
if (group === 'context') done('"' + (scenario.endpoint ?? 'unix:///fake/docker.sock') + '"\n');
if (group === 'info') done(JSON.stringify({
  OSType: 'linux', MemoryLimit: true, SwapLimit: true, CpuCfsPeriod: true, CpuCfsQuota: true, PidsLimit: true,
  SecurityOptions: scenario.noSeccomp ? ['name=seccomp,profile=unconfined'] : ['name=seccomp,profile=builtin'], ServerVersion: '99.0.0-fake',
}));
if (group === 'image') {
  const ref = args.at(-1);
  if ((scenario.missing ?? []).includes(ref)) fail('Error: No such image: ' + ref);
  const id = ref.startsWith('sha256:') ? ref : 'sha256:' + require('crypto').createHash('sha256').update(ref).digest('hex');
  done(JSON.stringify({ Id: id, Os: 'linux', Architecture: 'arm64', Config: {} }));
}
if (group !== 'container') fail('unknown command ' + group);
const name = args.at(-1);
if (action === 'create') {
  if (scenario.createFails) fail('Error response from daemon: invalid mount config for type "bind"');
  const created = args[args.indexOf('--name') + 1];
  const workdir = args[args.indexOf('--workdir') + 1];
  fs.mkdirSync(box(created), { recursive: true });
  put(created, 'role', workdir === '/workspace' ? 'participant' : workdir === '/submission' ? 'judge' : 'probe');
  done('f'.repeat(64) + '\n');
}
if (action === 'start') {
  const role = fs.readFileSync(path.join(box(name), 'role'), 'utf8');
  put(name, 'input', fs.readFileSync(0, 'utf8'));
  const run = { ...defaults[role], ...(scenario[role] ?? {}) };
  const end = (code) => { put(name, 'exit', code); process.exit(code); };
  if (run.mode === 'hang') {
    for (;;) {
      if (has(name, 'killed') || has(name, 'removed')) end(137);
      sleep(20);
    }
  }
  if (run.mode === 'oom') { put(name, 'oom', '1'); end(137); }
  if (run.stdout) write(run.stdout);
  if (run.stderr) fs.writeSync(2, run.stderr);
  end(run.exit ?? 0);
}
if (action === 'stats') {
  const stats = scenario.stats ?? { CPUPerc: '50.00%', MemUsage: '10MiB / 1GiB', PIDs: '5' };
  for (;;) {
    if (has(name, 'removed')) process.exit(1);
    const sample = has(name, 'exit') ? { CPUPerc: '0.00%', MemUsage: '0B / 0B', PIDs: '0' } : stats;
    write('\x1b[H' + JSON.stringify({ Name: name, ...sample }) + '\x1b[K\n\x1b[K\n\x1b[J');
    sleep(20);
  }
}
if (action === 'inspect') {
  if (has(name, 'removed') || !fs.existsSync(box(name))) fail('Error: No such container: ' + name);
  if (scenario.inspectFails) fail('Error response from daemon: inspect failed');
  const exited = has(name, 'exit');
  done(JSON.stringify({
    Status: exited ? 'exited' : 'running', ExitCode: exited ? Number(fs.readFileSync(path.join(box(name), 'exit'), 'utf8')) : 0,
    OOMKilled: has(name, 'oom'), Error: scenario.stateError ?? '',
  }));
}
if (action === 'kill') { put(name, 'killed', '1'); done(name + '\n'); }
if (action === 'rm') {
  if (scenario.rmFails) fail('Error response from daemon: removal failed');
  if (fs.existsSync(box(name))) put(name, 'removed', '1');
  done(name + '\n');
}
if (action === 'ls') {
  const filter = args[args.indexOf('--filter') + 1].replace(/^name=\^\//, '').replace(/\$$/, '');
  done(fs.existsSync(box(filter)) && !has(filter, 'removed') ? 'f'.repeat(12) + '\n' : '');
}
fail('unknown container command ' + action);
`;

let tmp: Awaited<ReturnType<typeof tempDir>>;
let fake: string;
let root: string;
let marker: string;
const task: Task = { id: 'project', track: 'autonomy', stages: ['one', 'two'], timeoutSeconds: 10 };
const scenario = (value: object) => writeFile(path.join(tmp.dir, 'fake', 'scenario.json'), JSON.stringify(value));
const calls = async () => (await readFile(path.join(tmp.dir, 'fake', 'calls.jsonl'), 'utf8')).trim().split('\n').map(line => {
  const args: string[] = JSON.parse(line);
  while (args[0] === '--host' || args[0] === '--config') args.splice(0, 2);
  return args;
});
const creates = async () => (await calls()).filter(args => args[1] === 'create');
const created = (args: string[]) => args[args.indexOf('--name') + 1]!;
const removed = async () => (await calls()).filter(args => args[1] === 'rm').map(args => args.at(-1)!);
const prepare = (settings: { judge?: string; limits?: object } = {}) =>
  prepareDockerIsolation('participant:latest', settings.limits ?? {}, settings.judge ?? 'judge:latest', { docker: fake });
// A command that would leave a mark if it ever ran on this host.
const hostCommand = () => [process.execPath, '-e', `require('fs').writeFileSync(${JSON.stringify(marker)}, 'ran on the host'); console.log('{"status":"done"}')`];
const leftMark = async () => readFile(marker).then(() => true, () => false);

beforeEach(async () => {
  tmp = await tempDir('standard-docker');
  vi.stubEnv('DOCKER_HOST', '');
  vi.stubEnv('DOCKER_CONTEXT', '');
  await mkdir(path.join(tmp.dir, 'fake', 'containers'), { recursive: true });
  await writeFile(path.join(tmp.dir, 'fake', 'fake.cjs'), FAKE);
  fake = path.join(tmp.dir, 'fake', 'docker');
  await writeFile(fake, `#!/bin/sh\nexec "${process.execPath}" "${path.join(tmp.dir, 'fake', 'fake.cjs')}" "$@"\n`);
  await chmod(fake, 0o755);
  await scenario({});
  root = path.join(tmp.dir, 'suite');
  await mkdir(path.join(root, 'project', 'base'), { recursive: true });
  await writeFile(path.join(root, 'project', 'base', 'code'), 'base');
  await writeFile(path.join(root, 'project', 'grade.cjs'), 'module.exports = true');
  marker = path.join(tmp.dir, 'marker');
});
afterEach(async () => {
  vi.unstubAllEnvs();
  await tmp.cleanup();
});

describe('prepareDockerIsolation', () => {
  it('resolves tags to image IDs, records the identity and probes the judge for node', async () => {
    const isolation = await prepare({ limits: { pidsLimit: 64 } });
    expect(isolation).toMatchObject({
      imageId: expect.stringMatching(/^sha256:[a-f0-9]{64}$/), judgeImageId: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
      platform: 'linux/arm64', dockerVersion: '99.0.0-fake', uid: expect.any(Number), gid: expect.any(Number),
      limits: { memoryBytes: 1024 ** 3, cpuLimit: 1, pidsLimit: 64 },
    });
    expect(isolation.imageId).not.toBe(isolation.judgeImageId);
    expect(isolation.uid).toBeGreaterThan(0);
    expect(Object.isFrozen(isolation)).toBe(true);
    const [probe] = await creates();
    expect(probe).toContain(isolation.judgeImageId);
    expect(probe).toContain('--entrypoint=node');
    expect(await removed()).toEqual([created(probe!)]);
  });

  it.each([
    [{ daemonDown: true }, /daemon is not reachable/],
    [{ missing: ['participant:latest'] }, /participant:latest is not available locally/],
    [{ missing: ['judge:latest'] }, /judge:latest is not available locally/],
    [{ noSeccomp: true }, /seccomp/],
    [{ endpoint: 'tcp://10.0.0.1:2375' }, /local Unix-socket/],
    [{ probe: { stderr: '[FATAL tini (7)] exec node failed: No such file or directory\n', exit: 127 } }, /judge image must provide node/],
    [{ probe: { stdout: 'nothing', exit: 0 } }, /judge image must provide node/],
    [{ createFails: true }, /judge image must provide node.*could not create/],
  ])('refuses %j', async (value, message) => {
    await scenario(value);
    await expect(prepare()).rejects.toThrow(DockerFailure);
    await expect(prepare()).rejects.toThrow(message);
  });

  it('refuses a missing client, invalid limits and a remote endpoint', async () => {
    await expect(prepareDockerIsolation('x', {}, 'x', { docker: path.join(tmp.dir, 'missing-docker') })).rejects.toThrow(/Docker is not available/);
    for (const limits of [{ memoryBytes: 1024 }, { cpuLimit: 0 }, { pidsLimit: 2 }, { pidsLimit: 1.5 }]) {
      await expect(prepare({ limits })).rejects.toThrow('Invalid Docker resource limits');
    }
    await expect(prepareDockerIsolation('x', {}, 'x', { docker: fake, uid: 0 })).rejects.toThrow('Invalid Docker uid');
    vi.stubEnv('DOCKER_HOST', 'tcp://10.0.0.1:2375');
    await expect(prepare()).rejects.toThrow(/local Unix-socket/);
  });
});

describe('a trial in Docker', () => {
  let isolation: DockerIsolation;
  beforeEach(async () => {
    isolation = await prepare({ limits: { pidsLimit: 64, memoryBytes: 256 * 1024 ** 2, cpuLimit: 0.5 } });
  });
  const trial = (signal?: AbortSignal, t = task) => evaluateTrial(t, 1, root, ['/opt/participant/run', '--flag'], signal, isolation);

  it('runs the participant and the judge in separate locked-down containers', async () => {
    const result = await trial();
    expect(result).toMatchObject({ outcome: 'passed', help: 0, clarifications: 0 });
    const all = await creates();
    const runs = all.slice(1);
    const participants = runs.filter(args => args.includes('/workspace'));
    const judges = runs.filter(args => args.includes('/submission'));
    expect(participants).toHaveLength(2);
    expect(judges).toHaveLength(2);
    for (const args of runs) {
      for (const flag of ['--init', '--interactive', '--pull=never', '--network=none', '--read-only', '--cap-drop=ALL',
        '--security-opt=no-new-privileges=true', '--ipc=none', '--log-driver=none']) expect(args).toContain(flag);
      const value = (flag: string) => args[args.indexOf(flag) + 1];
      expect(value('--user')).toBe(`${isolation.uid}:${isolation.gid}`);
      expect(value('--memory')).toBe(String(256 * 1024 ** 2));
      expect(value('--memory-swap')).toBe(String(256 * 1024 ** 2));
      expect(value('--cpus')).toBe('0.5');
      expect(value('--pids-limit')).toBe('64');
      expect(args.filter((_, i) => args[i - 1] === '--tmpfs').some(t => t.startsWith('/tmp:') && /size=\d+m/.test(t))).toBe(true);
      // Only fixed variables: nothing of the host environment.
      expect(args.filter((_, i) => args[i - 1] === '--env').map(e => e.split('=')[0]).sort())
        .toEqual(['HOME', 'LANG', 'LC_ALL', 'PWD', 'TEMP', 'TMP', 'TMPDIR', 'TZ']);
      expect(args.join(' ')).not.toMatch(/docker\.sock|--privileged|--volume|\s-v\s|--network=host|--env-file/);
      expect(args.join(' ')).not.toContain(process.env.HOME!);
    }
    for (const args of participants) {
      const mounts = args.filter((_, i) => args[i - 1] === '--mount');
      expect(mounts).toHaveLength(1);
      expect(mounts[0]).toMatch(/^type=bind,source=.+,target=\/workspace$/);
      expect(mounts[0]).not.toContain(root);
      expect(args).toContain(isolation.imageId);
      expect(args).toContain('--entrypoint=/opt/participant/run');
      expect(args.slice(-2)).toEqual([isolation.imageId, '--flag']);
      const home = args.filter((_, i) => args[i - 1] === '--tmpfs').find(t => t.startsWith('/home/participant:'));
      expect(home).toContain(`uid=${isolation.uid},gid=${isolation.gid},mode=0700`);
    }
    for (const [index, args] of judges.entries()) {
      const mounts = args.filter((_, i) => args[i - 1] === '--mount');
      expect(mounts.sort()).toEqual([
        expect.stringMatching(/^type=bind,source=.+,target=\/submission,readonly$/),
        `type=bind,source=${path.join(await realpath(root), 'project')},target=/task,readonly`,
      ].sort());
      expect(args).toContain(isolation.judgeImageId);
      expect(args).toContain('--entrypoint=node');
      expect(args.slice(-2)).toEqual(['/task/grade.cjs', String(index + 1)]);
    }
    // The request reaches the participant on stdin, the task's answers never do.
    const inputs = await Promise.all(participants.map(args => readFile(path.join(tmp.dir, 'fake', 'containers', created(args), 'input'), 'utf8')));
    expect(inputs.map(input => JSON.parse(input))).toMatchObject([{ stage: 1, stages: 2, issue: 'one' }, { stage: 2, issue: 'two' }]);
    expect((await removed()).sort()).toEqual(all.map(created).sort());
    expect(result.resources!.stages).toHaveLength(2);
    expect(result.resources!.stages[0]).toMatchObject({ stage: 1, invocation: 1, oomKilled: false, pidsExhausted: false });
    const sampled = result.resources!.stages.filter(s => s.samples > 0);
    for (const s of sampled) expect(s).toMatchObject({ peakMemoryBytes: 10 * 1024 ** 2, meanCpuPercent: 50 });
  });

  it('records null resources when nothing was sampled', async () => {
    await scenario({ stats: { CPUPerc: '0.00%', MemUsage: '0B / 0B', PIDs: '0' } });
    const result = await trial();
    expect(result.outcome).toBe('passed');
    for (const s of result.resources!.stages) expect(s).toMatchObject({ samples: 0, peakMemoryBytes: null, meanCpuPercent: null });
  });

  it('numbers every invocation of a stage, questions included', async () => {
    await scenario({ participant: { stdout: '{"status":"question","question":"other"}' } });
    const result = await trial(undefined, { ...task, stages: ['one'] });
    expect(result).toMatchObject({ outcome: 'failed', help: 8 });
    expect(result.resources!.stages.map(s => s.invocation)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  it.each([
    ['the daemon is down', { daemonDown: true }],
    ['create fails', { createFails: true }],
    ['the participant executable is missing in the image', { participant: { stderr: '[FATAL tini (7)] exec /opt/participant/run failed: No such file or directory\n', exit: 127 } }],
    ['the container state cannot be read', { inspectFails: true }],
    ['the container reports an error', { stateError: 'OCI runtime create failed' }],
    ['the container cannot be removed', { rmFails: true }],
    ['the judge cannot finish', { judge: { exit: 2 } }],
  ])('is infra, never a host run, when %s', async (_, value) => {
    await scenario(value);
    const result = await evaluateTrial(task, 1, root, hostCommand(), undefined, isolation);
    expect(result.outcome).toBe('infra');
    expect(await leftMark()).toBe(false);
    if (!('rmFails' in value)) expect((await removed()).sort()).toEqual((await creates()).map(created).sort());
  }, 60_000);

  it('fails on the judge verdict', async () => {
    await scenario({ judge: { exit: 1 } });
    expect(await trial()).toMatchObject({ outcome: 'failed' });
  });

  it('times out a participant at the trial deadline and removes its container', async () => {
    await scenario({ participant: { mode: 'hang' } });
    const result = await trial(undefined, { ...task, timeoutSeconds: 0.5 });
    expect(result.outcome).toBe('timeout');
    expect(result.elapsedMs).toBeGreaterThanOrEqual(500);
    expect((await removed()).sort()).toEqual((await creates()).map(created).sort());
  });

  it('fails an OOM-killed participant and records it', async () => {
    await scenario({ participant: { mode: 'oom' } });
    const result = await trial();
    expect(result.outcome).toBe('failed');
    expect(result.resources!.stages).toMatchObject([{ stage: 1, oomKilled: true }]);
  });

  it('stops and fails a participant at the PID limit', async () => {
    await scenario({ participant: { mode: 'hang' }, stats: { CPUPerc: '90.00%', MemUsage: '20MiB / 1GiB', PIDs: '64' } });
    const result = await trial();
    expect(result.outcome).toBe('failed');
    expect(result.resources!.stages).toMatchObject([{ stage: 1, pidsExhausted: true, oomKilled: false }]);
    expect((await calls()).some(args => args[1] === 'kill')).toBe(true);
    expect((await removed()).sort()).toEqual((await creates()).map(created).sort());
  });

  it('removes the container when the run is aborted mid-invocation', async () => {
    await scenario({ participant: { mode: 'hang' } });
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('interrupted')), 500);
    await expect(trial(controller.signal)).rejects.toThrow('interrupted');
    const names = (await creates()).map(created);
    expect(names.length).toBeGreaterThanOrEqual(2);
    expect((await removed()).sort()).toEqual(names.sort());
  });

  it('never runs an unprepared isolation', async () => {
    const forged = { ...isolation };
    await expect(dockerExecute(forged, { role: 'participant', command: ['x'], workspace: root, timeoutMs: 1000, maxCapture: 10 })).rejects.toThrow('not prepared');
    expect(await evaluateTrial(task, 1, root, hostCommand(), undefined, forged)).toMatchObject({ outcome: 'infra' });
    expect(await leftMark()).toBe(false);
  });

  it('never gives the participant the task directory, and the judge always gets it', async () => {
    await expect(dockerExecute(isolation, { role: 'participant', command: ['x'], workspace: root, task: root, timeoutMs: 1000, maxCapture: 10 })).rejects.toThrow('never gets the task directory');
    await expect(dockerExecute(isolation, { role: 'judge', command: ['node'], workspace: root, timeoutMs: 1000, maxCapture: 10 })).rejects.toThrow('needs the task directory');
  });
});

describe('parseSample', () => {
  it('reads a redrawn stats line', () => {
    expect(parseSample('\x1b[J\x1b[H{"CPUPerc":"12.50%","MemUsage":"1.5GiB / 2GiB","PIDs":"7"}\x1b[K')).toEqual({ cpu: 12.5, memory: 1.5 * 1024 ** 3, pids: 7 });
  });
  it('has no memory or CPU for a container that does not run', () => {
    expect(parseSample('{"CPUPerc":"0.00%","MemUsage":"0B / 0B","PIDs":"0"}')).toEqual({ pids: 0 });
  });
  it.each(['', '\x1b[K', 'garbage', '{"CPUPerc":"x","MemUsage":"1Zb / 2","PIDs":"-1"}'])('ignores %j', (line) => {
    const sample = parseSample(line);
    expect(sample?.memory).toBeUndefined();
    expect(sample?.pids).toBeUndefined();
  });
});
