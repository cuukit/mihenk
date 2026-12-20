import { chmod, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CONTAINER_LABEL, CONTAINER_PREFIX, DockerFailure, dockerExecute, dockerWorkDir, gatewayCapable, parseSample, prepareDockerIsolation, startGateway, type DockerIsolation } from '../src/standard/docker.js';
import { parseGatewayConfig, resolveGateway } from '../src/standard/gateway.js';
import { evaluateTrial } from '../src/standard/engine.js';
import type { Task } from '../src/standard/types.js';
import { tempDir } from './helpers/env.js';

/*
 * A fake Docker client: it answers every subcommand the runner uses from
 * scenario.json next to it, records each call in calls.jsonl, and keeps
 * per-container state in containers/<name>/. The participant never runs: its
 * answer is canned. The trusted judge-image workloads (the node probe, the
 * verdict process, exercises) run on this host with their mount targets
 * mapped to the mount sources, so the real transport is exercised, unless the
 * scenario cans them too.
 */
const FAKE = String.raw`
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const dir = __dirname;
const scenario = JSON.parse(fs.readFileSync(path.join(dir, 'scenario.json'), 'utf8'));
let args = process.argv.slice(2);
fs.appendFileSync(path.join(dir, 'calls.jsonl'), JSON.stringify(args) + '\n');
while (args[0] === '--host' || args[0] === '--config') args = args.slice(2);
const write = (text) => fs.writeSync(1, text);
const done = (text = '') => { write(text); process.exit(0); };
const fail = (message, code = 1) => { fs.writeSync(2, message + '\n'); process.exit(code); };
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const boxes = path.join(dir, 'containers');
const box = (name) => path.join(boxes, name);
const has = (name, file) => fs.existsSync(path.join(box(name), file));
const get = (name, file) => fs.readFileSync(path.join(box(name), file), 'utf8');
const put = (name, file, text) => fs.writeFileSync(path.join(box(name), file), String(text));
const idOf = (name) => crypto.createHash('sha256').update(name).digest('hex');
// A container by name or by (a prefix of) its id.
const find = (ref) => fs.readdirSync(boxes).find(name => name === ref || idOf(name).startsWith(ref));
const live = () => fs.readdirSync(boxes).filter(name => !has(name, 'removed'));
const labels = (name) => has(name, 'labels') ? JSON.parse(get(name, 'labels')) : {};
const executables = scenario.executables ?? ['/usr/bin/timeout', '/usr/local/bin/node', '/opt/participant/run'];
if (scenario.daemonDown && args[0] !== 'context') fail('Cannot connect to the Docker daemon at unix:///fake/docker.sock. Is the docker daemon running?');
const [group, action] = args;
if (group === 'context') done('"' + (scenario.endpoint ?? 'unix:///fake/docker.sock') + '"\n');
if (group === 'info') done(JSON.stringify({
  OSType: 'linux', MemoryLimit: true, SwapLimit: true, CpuCfsPeriod: true, CpuCfsQuota: true, PidsLimit: true,
  SecurityOptions: scenario.noSeccomp ? ['name=seccomp,profile=unconfined'] : ['name=seccomp,profile=builtin'], ServerVersion: scenario.serverVersion ?? '99.0.0-fake',
}));
if (group === 'image') {
  const ref = args.at(-1);
  if ((scenario.missing ?? []).includes(ref)) fail('Error: No such image: ' + ref);
  const id = ref.startsWith('sha256:') ? ref : 'sha256:' + idOf(ref);
  const arch = (scenario.architectures ?? {})[ref] ?? 'arm64';
  done(JSON.stringify({ Id: id, Os: 'linux', Architecture: arch, Config: { Env: ['PATH=/usr/local/bin:/usr/bin:/bin'] } }));
}
if (group !== 'container') fail('unknown command ' + group);
const value = (flag) => args[args.indexOf(flag) + 1];
const values = (flag) => args.filter((_, i) => args[i - 1] === flag);
if (action === 'create') {
  if (scenario.createFails) fail('Error response from daemon: invalid mount config for type "bind"');
  const name = value('--name');
  fs.mkdirSync(box(name), { recursive: true });
  put(name, 'labels', JSON.stringify(Object.fromEntries(values('--label').map(l => [l.slice(0, l.indexOf('=')), l.slice(l.indexOf('=') + 1)]))));
  const entry = args.find(a => a.startsWith('--entrypoint=')).slice('--entrypoint='.length);
  const image = args.find(a => a.startsWith('sha256:'));
  let command = [entry, ...args.slice(args.indexOf(image) + 1)];
  if (command[0] === '/usr/bin/timeout') command = command.slice(4);
  const workdir = args.includes('--workdir') ? value('--workdir') : '';
  const mounts = values('--mount').map(m => Object.fromEntries(m.split(',').map(kv => kv.split('='))));
  const role = entry === '/mihenk-never-started' ? 'never' : workdir === '/workspace' ? 'participant' : workdir === '/work' ? 'exercise'
    : mounts.some(m => m.target === '/task') ? 'verdict' : 'probe';
  put(name, 'spec', JSON.stringify({ role, command, workdir, mounts }));
  done(idOf(name) + '\n');
}
if (action === 'cp') {
  const [name, file] = args.at(-2).split(':');
  if (!find(name) || has(find(name), 'removed')) fail('Error: No such container: ' + name);
  const plain = (scenario.plain ?? []).includes(file);
  if (!executables.includes(file) && !plain) fail('Error: Could not find the file ' + file + ' in container ' + name);
  const header = Buffer.alloc(1024);
  header.write(path.basename(file), 0, 'latin1');
  header.write((plain ? '0000644' : '0000755') + '\0', 100, 'latin1');
  header.write('0', 156, 'latin1');
  fs.writeSync(1, header);
  process.exit(0);
}
if (action === 'start') {
  const name = args.at(-1);
  const spec = JSON.parse(get(name, 'spec'));
  const end = (code) => { put(name, 'exit', code); process.exit(code); };
  const canned = scenario[spec.role] ?? (spec.role === 'participant' ? { stdout: '{"status":"done"}' } : undefined);
  if (canned) {
    put(name, 'input', fs.readFileSync(0, 'utf8'));
    if (canned.mode === 'hang') {
      for (;;) {
        if (has(name, 'removed')) end(137);
        sleep(20);
      }
    }
    if (canned.oom) put(name, 'oom', '1');
    if (canned.stdout) write(canned.stdout);
    if (canned.stderr) fs.writeSync(2, canned.stderr);
    end(canned.exit ?? 0);
  }
  // A trusted judge-image workload: run it here, every mount target mapped to its source.
  const map = (text) => spec.mounts.reduce((t, m) => t === m.target || t.startsWith(m.target + '/') ? m.source + t.slice(m.target.length) : t, text);
  const scratch = path.join(box(name), 'tmp');
  fs.mkdirSync(scratch);
  const cwd = spec.workdir === '/tmp' ? scratch : map(spec.workdir);
  const [command, ...rest] = spec.command;
  const result = spawnSync(command === 'node' ? process.execPath : command, rest.map(map), {
    cwd, stdio: 'inherit', env: { PATH: process.env.PATH, HOME: scratch, TMPDIR: scratch },
  });
  end(result.status ?? 137);
}
if (action === 'stats') {
  const name = args.at(-1);
  const stats = scenario.stats ?? { CPUPerc: '50.00%', MemUsage: '10MiB / 1GiB', PIDs: '5' };
  for (;;) {
    if (has(name, 'removed')) process.exit(1);
    const sample = has(name, 'exit') ? { CPUPerc: '0.00%', MemUsage: '0B / 0B', PIDs: '0' } : stats;
    write('\x1b[H' + JSON.stringify({ Name: name, ...sample }) + '\x1b[K\n\x1b[K\n\x1b[J');
    sleep(20);
  }
}
if (action === 'inspect') {
  const name = args.at(-1);
  if (!find(name) || has(name, 'removed')) fail('Error: No such container: ' + name);
  if (scenario.inspectFails) fail('Error response from daemon: inspect failed');
  const exited = has(name, 'exit');
  done(JSON.stringify({
    Status: exited ? 'exited' : 'running', ExitCode: exited ? Number(get(name, 'exit')) : 0,
    OOMKilled: has(name, 'oom'), Error: scenario.stateError ?? '',
  }));
}
if (action === 'kill') { put(args.at(-1), 'killed', '1'); done(args.at(-1) + '\n'); }
if (action === 'rm') {
  if (scenario.rmFails) fail('Error response from daemon: removal failed');
  for (const ref of args.slice(2).filter(a => !a.startsWith('-'))) {
    const name = find(ref);
    if (name) put(name, 'removed', '1');
  }
  done();
}
if (action === 'ls') {
  const filter = value('--filter');
  let names = live();
  if (filter.startsWith('name=')) names = names.filter(n => n === filter.replace(/^name=\^\//, '').replace(/\$$/, ''));
  else if (filter.startsWith('label=')) {
    const [key, wanted] = filter.slice(6).split('=');
    names = names.filter(n => key in labels(n) && (wanted === undefined || labels(n)[key] === wanted));
  }
  if (args.includes('--quiet')) done(names.map(n => idOf(n).slice(0, 12) + '\n').join(''));
  done(names.map(n => [idOf(n).slice(0, 12), labels(n)['org.mihenk.standard.runner'] ?? '', labels(n)['org.mihenk.standard.deadline'] ?? ''].join('\t') + '\n').join(''));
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
const value = (args: string[], flag: string) => args[args.indexOf(flag) + 1];
const values = (args: string[], flag: string) => args.filter((_, i) => args[i - 1] === flag);
const spec = async (args: string[]) => JSON.parse(await readFile(path.join(tmp.dir, 'fake', 'containers', created(args), 'spec'), 'utf8'));
const byRole = async (role: string) => {
  const out: string[][] = [];
  for (const args of await creates()) if ((await spec(args)).role === role) out.push(args);
  return out;
};
const leftovers = async () => {
  const dir = path.join(tmp.dir, 'fake', 'containers');
  const names = await readdir(dir);
  const left = [];
  for (const name of names) if (!await readFile(path.join(dir, name, 'removed')).then(() => true, () => false)) left.push(name);
  return left;
};
const prepare = (settings: { judge?: string; limits?: object; participant?: string[] } = {}) =>
  prepareDockerIsolation('participant:latest', settings.limits ?? {}, settings.judge ?? 'judge:latest', { docker: fake, participant: settings.participant });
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
  // Every stage reads the checkout and exercises it once, through the real transport.
  await writeFile(path.join(root, 'project', 'grade.cjs'), `module.exports = async ({ read, exercise }) => {
    if (await read('code') !== 'base') throw new Error('read');
    const r = await exercise('return require("fs").readFileSync("code", "utf8") + input', '!');
    if (r.status !== 'ok' || r.value !== 'base!') throw new Error('exercise ' + JSON.stringify(r));
  };`);
  marker = path.join(tmp.dir, 'marker');
});
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await tmp.cleanup();
});

describe('prepareDockerIsolation', () => {
  it('resolves tags to image IDs, records the identity, finds timeout without running it and probes the judge for node', async () => {
    const isolation = await prepare({ limits: { pidsLimit: 64 } });
    expect(isolation).toMatchObject({
      imageId: expect.stringMatching(/^sha256:[a-f0-9]{64}$/), judgeImageId: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
      platform: 'linux/arm64', dockerVersion: '99.0.0-fake', uid: expect.any(Number), gid: expect.any(Number),
      limits: { memoryBytes: 1024 ** 3, cpuLimit: 1, pidsLimit: 64 },
    });
    expect(isolation.imageId).not.toBe(isolation.judgeImageId);
    expect(isolation.uid).toBeGreaterThan(0);
    expect(Object.isFrozen(isolation)).toBe(true);
    // Executables are looked up in never-started containers, by copying the file's header out.
    const never = await byRole('never');
    expect(never.map(args => args.at(-1))).toEqual([isolation.imageId, isolation.judgeImageId]);
    const copies = (await calls()).filter(args => args[1] === 'cp');
    expect(copies.every(args => args[2] === '-L' && args.at(-1) === '-')).toBe(true);
    expect((await calls()).some(args => args[1] === 'start' && never.some(n => args.at(-1) === created(n)))).toBe(false);
    const [probe] = await byRole('probe');
    expect(probe).toContain(isolation.judgeImageId);
    expect(probe).toContain('--entrypoint=/usr/bin/timeout');
    expect((await spec(probe!)).command[0]).toBe('node');
    expect(await leftovers()).toEqual([]);
  });

  it('requires a judge image', async () => {
    await expect(prepareDockerIsolation('participant:latest', {}, undefined, { docker: fake })).rejects.toThrow('requires a judge image (--judge-image)');
    await expect(prepareDockerIsolation('participant:latest', {}, '', { docker: fake })).rejects.toThrow('requires a judge image');
  });

  it.each([
    [{ daemonDown: true }, /daemon is not reachable/],
    [{ missing: ['participant:latest'] }, /participant:latest is not available locally/],
    [{ missing: ['judge:latest'] }, /judge:latest is not available locally/],
    [{ noSeccomp: true }, /seccomp/],
    [{ endpoint: 'tcp://10.0.0.1:2375' }, /local Unix-socket/],
    [{ architectures: { 'judge:latest': 'amd64' } }, /platforms differ/],
    [{ probe: { stderr: '[FATAL tini (7)] exec node failed: No such file or directory\n', exit: 127 } }, /judge image must provide node/],
    [{ probe: { stdout: 'nothing', exit: 0 } }, /judge image must provide node/],
    [{ probe: { mode: 'hang' } }, /judge image must provide node/],
    [{ createFails: true }, /could not create/],
  ])('refuses %j', async (value, message) => {
    await scenario(value);
    const error = await prepare().catch(e => e);
    expect(error).toBeInstanceOf(DockerFailure);
    expect(error.message).toMatch(message);
    expect(await leftovers()).toEqual([]);
  }, 120_000);

  it('refuses a participant command the participant image does not have, before any run', async () => {
    await scenario({ plain: ['/opt/participant/plain'] });
    for (const participant of [['/opt/participant/missing'], ['/opt/participant/plain'], ['relative/run'], ['']]) {
      await expect(prepare({ participant })).rejects.toThrow(`The participant image has no executable ${participant[0]}`);
    }
    await expect(prepare({ participant: ['/opt/participant/run', '--flag'] })).resolves.toBeDefined();
    // A bare name is looked up on the image's PATH.
    await expect(prepare({ participant: ['node', 'x.cjs'] })).resolves.toBeDefined();
    expect((await calls()).some(args => args[1] === 'start' && args.at(-1)!.includes('participant'))).toBe(false);
  });

  it('runs a workload directly when the image has no timeout of its own', async () => {
    await scenario({ executables: ['/usr/local/bin/node'] });
    await prepare();
    const [probe] = await byRole('probe');
    expect(probe).toContain('--entrypoint=node');
  });

  it("sweeps dead runners', expired and unlabelled containers, and never a live runner's", async () => {
    const containers = path.join(tmp.dir, 'fake', 'containers');
    const make = async (name: string, labels: Record<string, string>) => {
      await mkdir(path.join(containers, name));
      await writeFile(path.join(containers, name, 'labels'), JSON.stringify({ [CONTAINER_LABEL]: 'true', ...labels }));
    };
    const runner = `${CONTAINER_LABEL}.runner`;
    const deadline = `${CONTAINER_LABEL}.deadline`;
    const future = String(Date.now() + 3_600_000);
    await make('dead', { [runner]: `${os.hostname()}:999999`, [deadline]: future });
    await make('expired', { [runner]: 'elsewhere:1', [deadline]: String(Date.now() - 3_600_000) });
    await make('unlabelled', {});
    await make('live', { [runner]: `${os.hostname()}:${process.ppid}`, [deadline]: future });
    await make('foreign', { [runner]: 'elsewhere:1', [deadline]: future });
    await prepare();
    expect((await leftovers()).sort()).toEqual(['foreign', 'live']);
  });

  it('refuses a missing client, invalid limits and identities, and a remote endpoint', async () => {
    await expect(prepareDockerIsolation('x', {}, 'x', { docker: path.join(tmp.dir, 'missing-docker') })).rejects.toThrow(/Docker is not available/);
    for (const limits of [{ memoryBytes: 1024 }, { cpuLimit: 0 }, { pidsLimit: 2 }, { pidsLimit: 1.5 }]) {
      await expect(prepare({ limits })).rejects.toThrow('Invalid Docker resource limits');
    }
    await expect(prepareDockerIsolation('x', {}, 'x', { docker: fake, uid: 0 })).rejects.toThrow('Invalid Docker uid');
    await expect(prepareDockerIsolation('x', {}, 'x', { docker: fake, gid: -1 })).rejects.toThrow('Invalid Docker gid');
    await expect(prepareDockerIsolation('-x', {}, 'x', { docker: fake })).rejects.toThrow('Invalid Docker image reference');
    vi.stubEnv('DOCKER_HOST', 'tcp://10.0.0.1:2375');
    await expect(prepare()).rejects.toThrow(/local Unix-socket/);
  });
});

describe('the gateway on an old engine', () => {
  const gateway = () => resolveGateway(parseGatewayConfig({
    upstreams: [{ name: 'api', baseUrl: 'https://upstream.example.test', auth: { header: 'x-api-key', env: 'K' }, paths: ['/v1'], methods: ['POST'] }],
    limits: { requests: 1, requestBytes: 1, responseBytes: 1 },
  }), { K: 'v' });

  it.each([['23.0.11', false], ['25.0.5', false], ['26.1.4', false], ['27.5.1', false], ['28.0.0', true], ['28.3.1', true], ['29.7.2', true], ['nightly', false]] as const)(
    'engine %s can run a gateway: %s', (version, capable) => expect(gatewayCapable(version)).toBe(capable));

  it('refuses --gateway on an engine that cannot isolate its network, and still prepares without it', async () => {
    await scenario({ serverVersion: '27.5.1' });
    await expect(prepareDockerIsolation('participant:latest', {}, 'judge:latest', { docker: fake, gateway: gateway() }))
      .rejects.toThrow(/--gateway needs Docker Engine 28\.0\.0 or newer .*this daemon is 27\.5\.1/);
    expect(await prepareDockerIsolation('participant:latest', {}, 'judge:latest', { docker: fake })).toMatchObject({ dockerVersion: '27.5.1' });
    await scenario({ serverVersion: '28.0.1' });
    expect(await prepareDockerIsolation('participant:latest', {}, 'judge:latest', { docker: fake, gateway: gateway() })).toMatchObject({ gateway: gateway().hash });
  });
});

describe('a trial in Docker', () => {
  let isolation: DockerIsolation;
  beforeEach(async () => {
    isolation = await prepare({ limits: { pidsLimit: 64, memoryBytes: 256 * 1024 ** 2, cpuLimit: 0.5 } });
  });
  const trial = (signal?: AbortSignal, t = task) => evaluateTrial(t, 1, root, ['/opt/participant/run', '--flag'], signal, isolation);

  it('runs the participant, the verdict process and each exercise in separate locked-down containers', async () => {
    const result = await trial();
    expect(result).toMatchObject({ outcome: 'passed', help: 0, clarifications: 0 });
    const participants = await byRole('participant');
    const verdicts = await byRole('verdict');
    const exercises = await byRole('exercise');
    expect([participants.length, verdicts.length, exercises.length]).toEqual([2, 2, 2]);
    for (const args of [...participants, ...verdicts, ...exercises]) {
      for (const flag of ['--init', '--interactive', '--pull=never', '--network=none', '--read-only', '--cap-drop=ALL',
        '--security-opt=no-new-privileges=true', '--ipc=none', '--log-driver=none']) expect(args).toContain(flag);
      expect(value(args, '--user')).toBe(`${isolation.uid}:${isolation.gid}`);
      expect(value(args, '--memory')).toBe(String(256 * 1024 ** 2));
      expect(value(args, '--memory-swap')).toBe(String(256 * 1024 ** 2));
      expect(value(args, '--cpus')).toBe('0.5');
      expect(value(args, '--pids-limit')).toBe('64');
      expect(values(args, '--tmpfs')).toEqual([expect.stringMatching(/^\/tmp:.*size=\d+m/)]);
      // Only fixed variables: nothing of the host environment.
      expect(values(args, '--env').map(e => e.split('=')[0]).sort()).toEqual(['HOME', 'LANG', 'LC_ALL', 'PWD', 'TEMP', 'TMP', 'TMPDIR', 'TZ']);
      expect(args.join(' ')).not.toMatch(/docker\.sock|--privileged|--volume|\s-v\s|--network=host|--env-file/);
      expect(args.join(' ')).not.toContain(process.env.HOME!);
      // Labels for the sweep, and a deadline inside the container for a runner that dies.
      const labels = values(args, '--label');
      expect(labels).toContain(`${CONTAINER_LABEL}=true`);
      expect(labels).toContain(`${CONTAINER_LABEL}.runner=${os.hostname()}:${process.pid}`);
      expect(Number(labels.find(l => l.startsWith(`${CONTAINER_LABEL}.deadline=`))!.split('=')[1])).toBeGreaterThan(Date.now());
      expect(args).toContain('--entrypoint=/usr/bin/timeout');
      const image = args.findIndex(a => a.startsWith('sha256:'));
      expect(args.slice(image + 1, image + 3)).toEqual(['-s', 'KILL']);
      expect(created(args)).toMatch(new RegExp('^' + CONTAINER_PREFIX));
    }
    const realRoot = await realpath(root);
    const homes: string[] = [];
    for (const args of participants) {
      const mounts = values(args, '--mount');
      expect(mounts).toEqual([
        expect.stringMatching(/^type=bind,source=[^,]+,target=\/workspace$/),
        expect.stringMatching(/^type=bind,source=[^,]+,target=\/home\/participant$/),
      ]);
      expect(mounts.join()).not.toContain(realRoot);
      homes.push(mounts[1]!);
      expect(args).toContain(isolation.imageId);
      expect(args).not.toContain(isolation.judgeImageId);
      expect(args.slice(-2)).toEqual(['/opt/participant/run', '--flag']);
      expect(value(args, '--workdir')).toBe('/workspace');
      expect(values(args, '--env')).toContain('HOME=/home/participant');
    }
    // One home for the trial: it persists across stages when no recovery boundary lies between.
    expect(homes[0]).toBe(homes[1]);
    for (const args of verdicts) {
      expect(values(args, '--mount')).toEqual([`type=bind,source=${path.join(realRoot, 'project')},target=/task,readonly`]);
      expect(args).toContain(isolation.judgeImageId);
      expect(args).not.toContain(isolation.imageId);
    }
    const workspace = values(participants[0]!, '--mount')[0]!;
    for (const args of exercises) {
      const mounts = values(args, '--mount');
      expect(mounts).toEqual([expect.stringMatching(/^type=bind,source=[^,]+,target=\/work$/)]);
      // A copy, never the participant's workspace, and nothing of the task.
      expect(mounts[0]!.split(',')[1]).not.toBe(workspace.split(',')[1]);
      expect(mounts[0]).not.toContain(realRoot);
      expect(args).toContain(isolation.judgeImageId);
    }
    // The request reaches the participant on stdin, the task's answers never do.
    const inputs = await Promise.all(participants.map(args => readFile(path.join(tmp.dir, 'fake', 'containers', created(args), 'input'), 'utf8')));
    expect(inputs.map(input => JSON.parse(input))).toMatchObject([{ stage: 1, stages: 2, issue: 'one' }, { stage: 2, issue: 'two' }]);
    expect(await leftovers()).toEqual([]);
    expect(result.resources!.stages).toHaveLength(2);
    expect(result.resources!.stages[0]).toMatchObject({ stage: 1, invocation: 1, oomKilled: false, pidsExhausted: false });
    for (const s of result.resources!.stages.filter(s => s.samples > 0)) expect(s).toMatchObject({ peakMemoryBytes: 10 * 1024 ** 2, meanCpuPercent: 50 });
  }, 60_000);

  it('without a gateway: no network is made, nothing names a gateway, and no gateway can be started or passed in', async () => {
    const result = await trial();
    expect('gateway' in isolation).toBe(false);
    expect(Object.keys(result.resources!)).toEqual(['stages']);
    for (const args of await creates()) {
      expect(args).toContain('--network=none');
      expect(args.join(' ')).not.toMatch(/GATEWAY|--network-alias/);
    }
    // The prepare-time sweep only lists networks; nothing creates one.
    expect((await calls()).filter(args => args[0] === 'network').map(args => args[1])).toEqual(['ls']);
    await expect(startGateway(isolation, 1000)).rejects.toThrow(/no gateway/);
    const forged = { network: 'host', url: 'http://x', read: async () => null, close: async () => undefined };
    await expect(dockerExecute(isolation, {
      role: 'participant', command: ['/opt/participant/run'], workspace: await dockerWorkDir('w'), home: await dockerWorkDir('h'), timeoutMs: 1000, maxCapture: 1000, gateway: forged,
    })).rejects.toThrow(/own gateway session/);
    expect((await creates()).filter(args => !args.includes('--network=none'))).toEqual([]);
  }, 60_000);

  it('starts a cold home at a recovery boundary', async () => {
    expect(await trial(undefined, { ...task, track: 'recovery' })).toMatchObject({ outcome: 'passed' });
    const homes = (await byRole('participant')).map(args => values(args, '--mount')[1]);
    expect(homes[0]).not.toBe(homes[1]);
  }, 60_000);

  it('records null resources when nothing was sampled', async () => {
    await scenario({ stats: { CPUPerc: '0.00%', MemUsage: '0B / 0B', PIDs: '0' } });
    const result = await trial();
    expect(result.outcome).toBe('passed');
    for (const s of result.resources!.stages) expect(s).toMatchObject({ samples: 0, peakMemoryBytes: null, meanCpuPercent: null });
  }, 60_000);

  it('numbers every invocation of a stage, questions included', async () => {
    await scenario({ participant: { stdout: '{"status":"question","question":"other"}' } });
    const result = await trial(undefined, { ...task, stages: ['one'] });
    expect(result).toMatchObject({ outcome: 'failed', help: 8 });
    expect(result.resources!.stages.map(s => s.invocation)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  }, 60_000);

  it.each([
    ['the daemon is down', { daemonDown: true }],
    ['create fails', { createFails: true }],
    ['the participant executable is missing in the image', { executables: ['/usr/bin/timeout', '/usr/local/bin/node'] }],
    ['the container state cannot be read', { inspectFails: true }],
    ['the container reports an error', { stateError: 'OCI runtime create failed' }],
    ['the verdict process cannot finish', { verdict: { exit: 2 } }],
    ['the verdict process breaks the protocol', { verdict: { stdout: '\n{"mihenk":"verdict","pass":"yes"}\n' } }],
  ])('is infra, never a host run, when %s', async (_, value) => {
    await scenario(value);
    const result = await evaluateTrial(task, 1, root, hostCommand(), undefined, isolation);
    expect(result.outcome).toBe('infra');
    expect(await leftMark()).toBe(false);
    expect(await leftovers()).toEqual([]);
    if ('executables' in value) expect(await byRole('participant')).toEqual([]);
  }, 60_000);

  it.each([
    ['exits 127 with a line that looks like the runner failed', { stderr: '[FATAL tini (7)] exec /opt/participant/run failed: No such file or directory\n', exit: 127 }],
    ['exits 2', { exit: 2 }],
    ['prints a verdict line of the judge protocol', { stdout: '\n{"mihenk":"verdict","pass":true}\nMIHENK_COMPLETE\n' }],
  ])('fails, never infra, a participant that %s', async (_, participant) => {
    await scenario({ participant });
    expect(await trial()).toMatchObject({ outcome: 'failed' });
  }, 60_000);

  it('keeps the outcome when a container cannot be removed now, and says so', async () => {
    const said = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    await writeFile(path.join(root, 'project', 'grade.cjs'), 'module.exports = async () => {}');
    await scenario({ rmFails: true });
    expect(await trial()).toMatchObject({ outcome: 'passed' });
    expect(said.mock.calls.some(([text]) => /could not be removed now; a later sweep removes it/.test(String(text)))).toBe(true);
  }, 60_000);

  it('fails on the verdict', async () => {
    await writeFile(path.join(root, 'project', 'grade.cjs'), 'module.exports = async () => { throw new Error("wrong") }');
    expect(await trial()).toMatchObject({ outcome: 'failed' });
    expect(await leftovers()).toEqual([]);
  }, 60_000);

  it('times out a participant at the trial deadline and removes its container', async () => {
    await scenario({ participant: { mode: 'hang' } });
    const result = await trial(undefined, { ...task, timeoutSeconds: 0.5 });
    expect(result.outcome).toBe('timeout');
    expect(result.elapsedMs).toBeGreaterThanOrEqual(500);
    expect(await leftovers()).toEqual([]);
  });

  it('records OOM: a participant that never answers fails, one that recovered and answered passes', async () => {
    await scenario({ participant: { oom: true, exit: 137 } });
    const killed = await trial();
    expect(killed.outcome).toBe('failed');
    expect(killed.resources!.stages).toMatchObject([{ stage: 1, oomKilled: true }]);
    await scenario({ participant: { oom: true, stdout: '{"status":"done"}' } });
    const recovered = await trial();
    expect(recovered.outcome).toBe('passed');
    expect(recovered.resources!.stages).toMatchObject([{ stage: 1, oomKilled: true }, { stage: 2, oomKilled: true }]);
  }, 60_000);

  it('records the PID limit without stopping the container itself', async () => {
    await scenario({ participant: { mode: 'hang' }, stats: { CPUPerc: '90.00%', MemUsage: '20MiB / 1GiB', PIDs: '64' } });
    const result = await trial(undefined, { ...task, timeoutSeconds: 1 });
    expect(result.outcome).toBe('timeout');
    expect(result.resources!.stages).toMatchObject([{ stage: 1, pidsExhausted: true, oomKilled: false }]);
    expect((await calls()).some(args => args[1] === 'kill')).toBe(false);
    expect(await leftovers()).toEqual([]);
  });

  it('removes the container when the run is aborted mid-invocation', async () => {
    await scenario({ participant: { mode: 'hang' } });
    const controller = new AbortController();
    setTimeout(() => controller.abort(new Error('interrupted')), 500);
    await expect(trial(controller.signal)).rejects.toThrow('interrupted');
    expect(await byRole('participant')).toHaveLength(1);
    expect(await leftovers()).toEqual([]);
  });

  it('never runs an unprepared isolation', async () => {
    const forged = { ...isolation };
    const workspace = await dockerWorkDir('forged');
    await expect(dockerExecute(forged, { role: 'participant', command: ['x'], workspace, home: workspace, timeoutMs: 1000, maxCapture: 10 })).rejects.toThrow('not prepared');
    expect(await evaluateTrial(task, 1, root, hostCommand(), undefined, forged)).toMatchObject({ outcome: 'infra' });
    expect(await leftMark()).toBe(false);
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
