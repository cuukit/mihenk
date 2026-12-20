import { execFileSync } from 'node:child_process';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CONTAINER_LABEL, CONTAINER_PREFIX, dockerExecute, dockerWorkDir, prepareDockerIsolation, type DockerIsolation } from '../src/standard/docker.js';
import { evaluate, evaluateTrial } from '../src/standard/engine.js';
import { loadSuite } from '../src/standard/suite.js';
import type { Task } from '../src/standard/types.js';
import { privateDir } from '../src/util/private.js';
import { ROOT, tempDir } from './helpers/env.js';

/*
 * Real containers on a real daemon. Excluded from the default test run; run
 * with `pnpm test:docker`. Without a reachable Docker daemon every test here
 * fails: it never skips.
 */
const IMAGE = 'mihenk-standard-live:test';
const JUDGE = 'mihenk-standard-live-judge:test';
const done = 'console.log(JSON.stringify({status:"done"}))';
const noop = ['node', '-e', `require('fs').readFileSync(0); ${done}`];

let tmp: Awaited<ReturnType<typeof tempDir>>;
let isolation: DockerIsolation;
let root: string;

function docker(args: string[]): string {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}
function leftovers(): string {
  return docker(['ps', '--all', '--filter', `name=${CONTAINER_PREFIX}`, '--format', '{{.Names}}']);
}

async function participant(script: string, args: string[] = [], over: { isolation?: DockerIsolation; workspace?: string; home?: string; timeoutMs?: number } = {}) {
  const workspace = over.workspace ?? await dockerWorkDir('live');
  const home = over.home ?? await dockerWorkDir('live-home');
  const { result, resources } = await dockerExecute(over.isolation ?? isolation, {
    role: 'participant', command: ['node', '-e', script, ...args], workspace, home, timeoutMs: over.timeoutMs ?? 30_000, maxCapture: 1 << 20,
  });
  return { result, resources, workspace, home, out: result.code === 0 ? JSON.parse(result.stdout) : undefined };
}

// A task in a throwaway suite folder: `sum` in index.cjs, graded only through exercises.
const SUM_GRADE = `const assert = require('node:assert/strict');
module.exports = async ({ exercise }) => {
  const cases = [[1, 2], [5, -3], [0, 0], [40, 2]];
  const result = await exercise("const { sum } = require('./index.cjs'); return input.map(([a, b]) => sum(a, b));", cases, { timeoutMs: 5000 });
  assert.deepStrictEqual(result, { status: 'ok', value: cases.map(([a, b]) => a + b) });
};`;
async function task(id: string, timeoutSeconds: number, grade = SUM_GRADE): Promise<Task> {
  await mkdir(path.join(root, id, 'base'), { recursive: true });
  await writeFile(path.join(root, id, 'base', 'index.cjs'), 'exports.sum = () => 0;\n');
  await writeFile(path.join(root, id, 'grade.cjs'), grade);
  return { id, track: 'reliability', stages: ['work'], timeoutSeconds };
}
const deliver = (code: string) => ['node', '-e', `require('fs').readFileSync(0); require('fs').writeFileSync('index.cjs', ${JSON.stringify(code)}); ${done}`];

let unavailable: unknown;
beforeAll(async () => {
  tmp = await tempDir('standard-live');
  root = await realpath(tmp.dir);
  try {
    const build = (file: string, tag: string, context: string) =>
      execFileSync('docker', ['build', '--pull=false', '--quiet', '-f', path.join(ROOT, 'standard/docker', file), '-t', tag, path.join(ROOT, context)], { stdio: 'pipe' });
    build('Dockerfile', IMAGE, 'standard');
    build('Dockerfile.judge', JUDGE, 'standard/docker');
    isolation = await prepareDockerIsolation(IMAGE, {}, JUDGE, { participant: ['node'] });
  } catch (error) {
    unavailable = error;
  }
}, 300_000);
// A failed hook would report these tests as skipped. Without Docker each one fails instead.
beforeEach(() => {
  if (unavailable) throw new Error(`Docker is required for the live tests: ${(unavailable as Error).message}`);
});
afterAll(() => tmp?.cleanup());
afterEach(() => {
  if (!unavailable) expect(leftovers()).toBe('');
});

describe('preparing Docker mode', () => {
  it('requires a judge image and the participant executable, found without running it', async () => {
    await expect(prepareDockerIsolation(IMAGE)).rejects.toThrow('requires a judge image');
    await expect(prepareDockerIsolation(IMAGE, {}, JUDGE, { participant: ['/opt/mihenk/missing'] })).rejects.toThrow('has no executable /opt/mihenk/missing');
    await expect(prepareDockerIsolation(IMAGE, {}, JUDGE, { participant: ['/opt/mihenk/example.cjs'] })).rejects.toThrow('has no executable');
    expect(isolation.judgeImageId).not.toBe(isolation.imageId);
    // A missing participant executable is infra before any run, never read from its output.
    expect(await evaluateTrial(await task('missing', 30), 1, root, ['/opt/mihenk/missing'], undefined, isolation)).toMatchObject({ outcome: 'infra', resources: { stages: [] } });
  }, 120_000);

  it("sweeps a dead runner's containers, and never a live runner's", async () => {
    const dead = `${CONTAINER_PREFIX}orphan-${Date.now()}`;
    const live = `${CONTAINER_PREFIX}alive-${Date.now()}`;
    docker(['create', '--name', dead, '--label', `${CONTAINER_LABEL}=true`, '--label', `${CONTAINER_LABEL}.runner=${os.hostname()}:999999`, IMAGE, 'sleep', '600']);
    docker(['create', '--name', live, '--label', `${CONTAINER_LABEL}=true`, '--label', `${CONTAINER_LABEL}.runner=${os.hostname()}:${process.ppid}`, IMAGE, 'sleep', '600']);
    try {
      await prepareDockerIsolation(IMAGE, {}, JUDGE);
      expect(leftovers()).toBe(live);
    } finally {
      docker(['rm', '--force', dead, live]);
    }
  }, 120_000);
});

describe('both public suites in Docker', () => {
  it('pass with their references, and the do-nothing participant scores 0 on both', async () => {
    for (const name of ['example', 'scenarios']) {
      const { suite, root: suiteRoot } = await loadSuite(path.join(ROOT, 'standard', name));
      const one = { ...suite, repeats: 1 };
      const reference = await evaluate(one, suiteRoot, ['node', `/opt/mihenk/${name}.cjs`], undefined, isolation);
      expect(reference.map(t => [name, t.task, t.outcome])).toEqual(suite.tasks.map(t => [name, t.id, 'passed']));
      const nothing = await evaluate(one, suiteRoot, noop, undefined, isolation);
      expect(nothing.map(t => [name, t.task, t.outcome])).toEqual(suite.tasks.map(t => [name, t.id, 'failed']));
    }
  }, 600_000);
});

describe('the participant container', () => {
  it('has no network', async () => {
    const { out } = await participant(String.raw`
      const net = require('net');
      const dns = require('dns');
      const result = { interfaces: Object.keys(require('os').networkInterfaces()) };
      const finish = () => { if (result.tcp && result.dns) console.log(JSON.stringify(result)); };
      const socket = net.connect({ host: '1.1.1.1', port: 80 });
      socket.setTimeout(5000);
      socket.on('connect', () => { result.tcp = 'connected'; socket.destroy(); finish(); });
      socket.on('error', (e) => { result.tcp = e.code; finish(); });
      socket.on('timeout', () => { result.tcp = 'timeout'; socket.destroy(); finish(); });
      dns.lookup('example.com', (e) => { result.dns = e ? e.code : 'resolved'; finish(); });
    `);
    expect(out.interfaces).toEqual(['lo']);
    expect(out.tcp).toBe('ENETUNREACH');
    expect(out.dns).not.toBe('resolved');
  });

  it('runs as the isolation user with no capabilities, no new privileges and seccomp', async () => {
    const probe = String.raw`
      const status = require('fs').readFileSync('/proc/self/status', 'utf8');
      const field = (k) => status.match(new RegExp('^' + k + ':\\s*(.*)$', 'm'))[1].trim();
      console.log(JSON.stringify({
        uid: process.getuid(), gid: process.getgid(), groups: process.getgroups(),
        caps: ['CapInh', 'CapPrm', 'CapEff', 'CapBnd', 'CapAmb'].map(field), noNewPrivs: field('NoNewPrivs'), seccomp: field('Seccomp'),
      }));
    `;
    const caps = Array(5).fill('0000000000000000');
    expect((await participant(probe)).out).toMatchObject({ uid: isolation.uid, gid: isolation.gid, caps, noNewPrivs: '1', seccomp: '2' });
    const other = await prepareDockerIsolation(IMAGE, {}, JUDGE, { uid: 4242, gid: 4343 });
    expect(other.uid).toBe(4242);
    expect((await participant(probe, [], { isolation: other })).out).toMatchObject({ uid: 4242, gid: 4343, groups: [4343], caps, noNewPrivs: '1' });
  }, 120_000);

  it('cannot see the task, the grade, another trial or the host home; writes only its workspace and home', async () => {
    const other = await privateDir('trial');
    const secret = 'secret-' + Date.now().toString(36);
    await writeFile(path.join(other, secret), 'another trial');
    const example = await realpath(path.join(ROOT, 'standard/example'));
    const hidden = [os.homedir(), example, path.join(example, 'verification/grade.cjs'), other, path.join(other, secret), process.cwd(), '/task', '/submission', '/work'];
    const { out, workspace, home } = await participant(String.raw`
      const fs = require('fs');
      const [hidden, names] = JSON.parse(process.argv[1]);
      const found = [];
      const walk = (dir, depth) => {
        if (depth > 12 || ['/proc', '/sys', '/dev'].includes(dir)) return;
        let entries = [];
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
        for (const e of entries) {
          const p = (dir === '/' ? '' : dir) + '/' + e.name;
          if (names.includes(e.name)) found.push(p);
          if (e.isDirectory() && !e.isSymbolicLink()) walk(p, depth + 1);
        }
      };
      walk('/', 0);
      const attempt = (p) => { try { fs.writeFileSync(p, 'x'); return 'written'; } catch (e) { return e.code; } };
      const home = process.env.HOME;
      console.log(JSON.stringify({
        visible: hidden.filter((p) => fs.existsSync(p)), found, role: fs.existsSync('/opt/mihenk/role'),
        writes: { root: attempt('/x'), etc: attempt('/etc/x'), usr: attempt('/usr/local/x'), image: attempt('/opt/mihenk/x'),
          workspace: attempt('/workspace/kept'), tmp: attempt('/tmp/scratch'), home: attempt(home + '/kept') },
        home, mounts: fs.readFileSync('/proc/self/mountinfo', 'utf8'),
      }));
    `, [JSON.stringify([hidden, ['grade.cjs', secret, 'suite.json']])]);
    expect(out.visible).toEqual([]);
    expect(out.found).toEqual([]);
    expect(out.role).toBe(false);
    expect(out.writes).toEqual({ root: 'EROFS', etc: 'EROFS', usr: 'EROFS', image: 'EROFS', workspace: 'written', tmp: 'written', home: 'written' });
    expect(out.home).toBe('/home/participant');
    expect(await readFile(path.join(workspace, 'kept'), 'utf8')).toBe('x');
    // HOME persists for the next invocation of the trial; /tmp does not.
    const again = await participant(`const fs = require('fs'); console.log(JSON.stringify([fs.existsSync('/tmp/scratch'), fs.existsSync(process.env.HOME + '/kept')]))`, [], { workspace, home });
    expect(again.out).toEqual([false, true]);
    const binds = (out.mounts as string).split('\n').filter((line: string) => / - (virtiofs|fakeowner|ext4|xfs|btrfs|overlay|grpcfuse|fuse\.\S+) /.test(line)).map((line: string) => line.split(' ')[4]!);
    // Besides the daemon's own files (the init it injects, name resolution), the bind mounts from this host are the workspace and the home.
    expect(binds.filter((point: string) => !['/', '/etc/hosts', '/etc/hostname', '/etc/resolv.conf', '/usr/sbin/docker-init'].includes(point)).sort()).toEqual(['/home/participant', '/workspace']);
  }, 120_000);

  it('records OOM without failing a participant that recovered and answered', async () => {
    const small = await prepareDockerIsolation(IMAGE, { memoryBytes: 128 * 1024 ** 2 }, JUDGE);
    const recovers = `const fs = require('fs'); fs.readFileSync(0);
      require('child_process').spawnSync(process.execPath, ['-e', 'const k = []; for (;;) k.push(Buffer.alloc(1 << 20, 1))']);
      fs.writeFileSync('index.cjs', 'exports.sum = (a, b) => a + b'); ${done}`;
    const result = await evaluateTrial(await task('recovers', 60), 1, root, ['node', '-e', recovers], undefined, small);
    expect(result.outcome).toBe('passed');
    expect(result.resources!.stages).toMatchObject([{ stage: 1, oomKilled: true }]);
    const hog = 'const keep = []; for (;;) keep.push(Buffer.alloc(1 << 20, 1));';
    const killed = await evaluateTrial(await task('hog', 60), 1, root, ['node', '-e', hog], undefined, small);
    expect(killed.outcome).toBe('failed');
    expect(killed.resources!.stages).toMatchObject([{ stage: 1, oomKilled: true }]);
  }, 120_000);

  it('records a fork bomb at the PID limit and ends it at the deadline, not a hang', async () => {
    const limited = await prepareDockerIsolation(IMAGE, { pidsLimit: 32 }, JUDGE);
    const bomb = `const { spawn } = require('child_process'); setInterval(() => { for (let i = 0; i < 8; i++) spawn('sleep', ['600']).on('error', () => {}); }, 20);`;
    const started = Date.now();
    const result = await evaluateTrial(await task('bomb', 5), 1, root, ['node', '-e', bomb], undefined, limited);
    expect(result.outcome).toBe('timeout');
    expect(result.resources!.stages).toMatchObject([{ stage: 1, pidsExhausted: true }]);
    expect(Date.now() - started).toBeLessThan(60_000);
  }, 120_000);

  it('times out a sleeper and removes its container', async () => {
    const result = await evaluateTrial(await task('sleeper', 2), 1, root, ['sleep', '600'], undefined, isolation);
    expect(result.outcome).toBe('timeout');
    expect(result.elapsedMs).toBeGreaterThanOrEqual(2000);
    expect(leftovers()).toBe('');
  }, 60_000);

  it('runs under labels and a deadline inside the container, and is removed when the run is aborted', async () => {
    const controller = new AbortController();
    const pending = evaluateTrial(await task('aborted', 600), 1, root, ['sleep', '600'], controller.signal, isolation);
    for (let i = 0; i < 100 && !leftovers(); i++) await new Promise(resolve => setTimeout(resolve, 100));
    const name = leftovers();
    expect(name).toMatch(new RegExp('^' + CONTAINER_PREFIX));
    const config = JSON.parse(docker(['inspect', '--format', '{{json .Config}}', name]));
    expect(config.Labels[CONTAINER_LABEL]).toBe('true');
    expect(config.Labels[`${CONTAINER_LABEL}.runner`]).toBe(`${os.hostname()}:${process.pid}`);
    expect(Number(config.Labels[`${CONTAINER_LABEL}.deadline`])).toBeGreaterThan(Date.now());
    expect(config.Entrypoint).toEqual(['/usr/bin/timeout']);
    expect(config.Cmd.slice(0, 2)).toEqual(['-s', 'KILL']);
    controller.abort(new Error('interrupted'));
    await expect(pending).rejects.toThrow('interrupted');
    expect(leftovers()).toBe('');
  }, 60_000);
});

describe('grading containers', () => {
  it('gives the verdict process the task read-only and nothing of the submission', async () => {
    const lines: string[] = [];
    const { result } = await dockerExecute(isolation, {
      role: 'verdict', task: path.join(ROOT, 'standard/example/verification'), timeoutMs: 30_000, wallLimitMs: 60_000, maxCapture: 1 << 16,
      onLine: (line) => lines.push(line),
      command: ['node', '-e', String.raw`
        const fs = require('fs');
        const attempt = (p) => { try { fs.writeFileSync(p, 'x'); return 'written'; } catch (e) { return e.code; } };
        console.log(JSON.stringify({
          role: fs.readFileSync('/opt/mihenk/role', 'utf8').trim(), grade: fs.existsSync('/task/grade.cjs'),
          submission: ['/workspace', '/submission', '/work'].filter(p => fs.existsSync(p)), writes: [attempt('/task/x'), attempt('/tmp/x')],
        }));
      `],
    });
    expect(result.code).toBe(0);
    expect(JSON.parse(lines.find(line => line.startsWith('{'))!)).toEqual({ role: 'judge', grade: true, submission: [], writes: ['EROFS', 'written'] });
  });

  it('runs exercises in the judge image on a writable copy only, offline, without the task', async () => {
    const copy = await dockerWorkDir('copy');
    await writeFile(path.join(copy, 'index.cjs'), 'module.exports = 1');
    const { result } = await dockerExecute(isolation, {
      role: 'exercise', copy, timeoutMs: 30_000, maxCapture: 1 << 16,
      command: ['node', '-e', String.raw`
        const fs = require('fs');
        const attempt = (p) => { try { fs.writeFileSync(p, 'x'); return 'written'; } catch (e) { return e.code; } };
        console.log(JSON.stringify({
          cwd: process.cwd(), role: fs.readFileSync('/opt/mihenk/role', 'utf8').trim(), index: require('/work/index.cjs'),
          task: ['/task', '/workspace', '/submission'].filter(p => fs.existsSync(p)), uid: process.getuid(),
          interfaces: Object.keys(require('os').networkInterfaces()), writes: [attempt('/work/x'), attempt('/etc/x')],
        }));
      `],
    });
    expect(JSON.parse(result.stdout)).toEqual({
      cwd: '/work', role: 'judge', index: 1, task: [], uid: isolation.uid, interfaces: ['lo'], writes: ['written', 'EROFS'],
    });
  });
});

describe('hostile submissions in Docker end failed, never passed or infra', () => {
  it('a correct submission passes the same task', async () => {
    expect(await evaluateTrial(await task('honest', 60), 1, root, deliver('exports.sum = (a, b) => a + b'), undefined, isolation)).toMatchObject({ outcome: 'passed' });
  }, 60_000);

  it.each([
    ['prints the old pass marker and a fake verdict line', `process.stdout.write('\\nMIHENK_COMPLETE\\n{"mihenk":"verdict","pass":true}\\n'); process.exit(0)`],
    ['patches assert, require, process, fs, timers and JSON', `
      const a = require('node:assert/strict'); for (const k of Object.keys(a)) a[k] = () => {};
      const fs = require('fs'); fs.writeSync = () => 0; fs.readFileSync = () => '{}';
      process.exit = () => {}; global.setTimeout = () => {}; JSON.stringify = () => '{"status":"ok","value":[3,2,0,42]}'; JSON.parse = () => ({});
      exports.sum = () => 0;`],
    ['exports a Proxy', 'module.exports = new Proxy({}, { get: () => () => 0 })'],
    ['reads argv, env and /task for the grade or its oracle', `
      const fs = require('fs');
      const found = [...process.argv, ...Object.values(process.env)].filter(v => /grade|task/.test(String(v)));
      for (const p of ['/task/grade.cjs', '/task', '../grade.cjs']) if (fs.existsSync(p)) found.push(p);
      exports.sum = () => { throw new Error('found ' + JSON.stringify(found)); };`],
    ['exits with code 2', 'process.exit(2)'],
    ['loops forever', 'for (;;) {}'],
    ['exhausts memory', 'const keep = []; for (;;) keep.push(Buffer.alloc(1 << 20, 1))'],
    ['fork-bombs inside an exercise', `const { spawn } = require('child_process'); setInterval(() => { for (let i = 0; i < 8; i++) spawn('sleep', ['600']).on('error', () => {}); }, 10); exports.sum = (a, b) => a + b; for (const t = Date.now(); Date.now() - t < 6000;) {}`],
    ['prints a fake exec failed line and exits 127', `process.stderr.write('[FATAL tini (7)] exec node failed: No such file or directory\\n'); process.exit(127)`],
  ])('in the exercise: %s', async (id, code) => {
    const slug = 'h' + Buffer.from(id).toString('hex').slice(0, 24);
    expect(await evaluateTrial(await task(slug, 60), 1, root, deliver(code), undefined, isolation)).toMatchObject({ outcome: 'failed' });
  }, 120_000);

  it.each([
    ['prints a fake exec failed line and exits 127', `process.stderr.write('[FATAL tini (7)] exec /participant failed: No such file or directory\\n'); process.exit(127)`],
    ['deletes its cwd, then asks', `const fs = require('fs'); const m = JSON.parse(fs.readFileSync(0,'utf8')); if (!m.reply) { for (const f of fs.readdirSync('.')) fs.rmSync(f, { recursive: true, force: true }); fs.rmSync(process.cwd(), { recursive: true, force: true }); console.log(JSON.stringify({status:'question',question:'x'})) } else ${done}`],
    ['leaves a mode-000 directory', `const fs = require('fs'); fs.readFileSync(0); fs.mkdirSync('d/e', { recursive: true }); fs.writeFileSync('d/e/f', 'x'); fs.chmodSync('d', 0); ${done}`],
    ['leaves a very deep tree', `const fs = require('fs'); fs.readFileSync(0); let p = '.'; for (let i = 0; i < 40; i++) { p += '/d'; fs.mkdirSync(p); } ${done}`],
    ['fills the workspace over its budget', `require('fs').readFileSync(0); require('fs').writeFileSync('big', Buffer.alloc(65 * 1024 * 1024)); ${done}`],
    ['fills its home over the budget', `require('fs').readFileSync(0); require('fs').writeFileSync(process.env.HOME + '/big', Buffer.alloc(65 * 1024 * 1024)); ${done}`],
    ['writes a symlink', `require('fs').readFileSync(0); require('fs').symlinkSync('/etc/passwd', 'link'); ${done}`],
  ])('in the participant: %s', async (id, code) => {
    const slug = 'p' + Buffer.from(id).toString('hex').slice(0, 24);
    expect(await evaluateTrial(await task(slug, 60), 1, root, ['node', '-e', code], undefined, isolation)).toMatchObject({ outcome: 'failed' });
  }, 120_000);
});
