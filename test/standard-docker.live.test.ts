import { execFileSync } from 'node:child_process';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CONTAINER_PREFIX, dockerExecute, dockerWorkDir, prepareDockerIsolation, type DockerIsolation } from '../src/standard/docker.js';
import { evaluateTrial } from '../src/standard/engine.js';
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
const REFERENCE = ['node', '/opt/mihenk/reference.cjs'];

let tmp: Awaited<ReturnType<typeof tempDir>>;
let isolation: DockerIsolation;
let root: string;

function leftovers(): string {
  return execFileSync('docker', ['ps', '--all', '--filter', `name=${CONTAINER_PREFIX}`, '--format', '{{.Names}}'], { encoding: 'utf8' }).trim();
}

async function participant(script: string, args: string[] = [], over: { isolation?: DockerIsolation; workspace?: string; timeoutMs?: number } = {}) {
  const workspace = over.workspace ?? await dockerWorkDir('live');
  const { result, resources } = await dockerExecute(over.isolation ?? isolation, {
    role: 'participant', command: ['node', '-e', script, ...args], workspace, timeoutMs: over.timeoutMs ?? 30_000, maxCapture: 1 << 20,
  });
  return { result, resources, workspace, out: result.code === 0 ? JSON.parse(result.stdout) : undefined };
}

// A trial-shaped task in a throwaway suite folder, graded as passing, to watch how a participant ends.
async function task(id: string, timeoutSeconds: number): Promise<Task> {
  await mkdir(path.join(root, id, 'base'), { recursive: true });
  await writeFile(path.join(root, id, 'base', 'code'), 'base');
  await writeFile(path.join(root, id, 'grade.cjs'), 'module.exports = true');
  return { id, track: 'autonomy', stages: ['work'], timeoutSeconds };
}

let unavailable: unknown;
beforeAll(async () => {
  tmp = await tempDir('standard-live');
  root = await realpath(tmp.dir);
  try {
    execFileSync('docker', ['build', '--pull=false', '--quiet', '-f', path.join(ROOT, 'standard/docker/Dockerfile'), '-t', IMAGE, path.join(ROOT, 'standard')], { stdio: 'pipe' });
    isolation = await prepareDockerIsolation(IMAGE);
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

describe('Docker mode on a real daemon', () => {
  it('runs the calibration suite reference to a pass, and the judge still rejects the untouched base', async () => {
    const { suite, root: example } = await loadSuite(path.join(ROOT, 'standard/example'));
    for (const t of suite.tasks) {
      const result = await evaluateTrial(t, 1, example, REFERENCE, undefined, isolation);
      expect([t.id, result.outcome, result.help, result.clarifications]).toEqual([t.id, 'passed', 0, 0]);
      expect(result.resources!.stages.map(s => s.stage)).toEqual(t.stages.map((_, i) => i + 1));
      for (const s of result.resources!.stages) expect(s).toMatchObject({ invocation: 1, oomKilled: false, pidsExhausted: false });
    }
    const verification = suite.tasks.find(t => t.id === 'verification')!;
    const noop = ['node', '-e', 'process.stdin.resume(); process.stdin.on("end", () => console.log(JSON.stringify({status:"done"})))'];
    expect(await evaluateTrial(verification, 1, example, noop, undefined, isolation)).toMatchObject({ outcome: 'failed' });
  }, 300_000);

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
    const caps = ['0000000000000000', '0000000000000000', '0000000000000000', '0000000000000000', '0000000000000000'];
    expect((await participant(probe)).out).toMatchObject({ uid: isolation.uid, gid: isolation.gid, caps, noNewPrivs: '1', seccomp: '2' });
    const other = await prepareDockerIsolation(IMAGE, {}, IMAGE, { uid: 4242, gid: 4343 });
    expect(other.uid).toBe(4242);
    expect((await participant(probe, [], { isolation: other })).out).toMatchObject({ uid: 4242, gid: 4343, groups: [4343], caps, noNewPrivs: '1' });
  }, 120_000);

  it('cannot see the task, the grade, another trial or the host home, and writes only its workspace', async () => {
    const other = await privateDir('trial');
    const secret = 'secret-' + Date.now().toString(36);
    await writeFile(path.join(other, secret), 'another trial');
    const example = await realpath(path.join(ROOT, 'standard/example'));
    const hidden = [os.homedir(), example, path.join(example, 'verification/grade.cjs'), other, path.join(other, secret), process.cwd(), '/task', '/submission'];
    const { out, workspace } = await participant(String.raw`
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
        visible: hidden.filter((p) => fs.existsSync(p)), found,
        writes: { root: attempt('/x'), etc: attempt('/etc/x'), usr: attempt('/usr/local/x'), image: attempt('/opt/mihenk/x'),
          workspace: attempt('/workspace/kept'), tmp: attempt('/tmp/scratch'), home: attempt(home + '/scratch') },
        home, mounts: fs.readFileSync('/proc/self/mountinfo', 'utf8'),
      }));
    `, [JSON.stringify([hidden, ['grade.cjs', secret, 'suite.json']])]);
    expect(out.visible).toEqual([]);
    expect(out.found).toEqual([]);
    expect(out.writes).toEqual({ root: 'EROFS', etc: 'EROFS', usr: 'EROFS', image: 'EROFS', workspace: 'written', tmp: 'written', home: 'written' });
    expect(out.home).toBe('/home/participant');
    expect(await readFile(path.join(workspace, 'kept'), 'utf8')).toBe('x');
    // The writable places other than the workspace are private memory: the next container starts without them.
    const again = await participant(`const fs = require('fs'); console.log(JSON.stringify([fs.existsSync('/tmp/scratch'), fs.existsSync(process.env.HOME + '/scratch')]))`, [], { workspace });
    expect(again.out).toEqual([false, false]);
    const binds = (out.mounts as string).split('\n').filter((line: string) => / - (virtiofs|fakeowner|ext4|xfs|btrfs|overlay|grpcfuse|fuse\.\S+) /.test(line)).map((line: string) => line.split(' ')[4]!);
    // Besides the daemon's own files (the init it injects, name resolution), the only bind mount from this host is the workspace.
    expect(binds.filter((point: string) => !['/', '/etc/hosts', '/etc/hostname', '/etc/resolv.conf', '/usr/sbin/docker-init'].includes(point))).toEqual(['/workspace']);
  }, 120_000);

  it('gives the judge the task and the snapshot read-only', async () => {
    const submission = await dockerWorkDir('snapshot');
    await writeFile(path.join(submission, 'index.cjs'), 'module.exports = 1');
    const { result } = await dockerExecute(isolation, {
      role: 'judge', workspace: submission, task: path.join(ROOT, 'standard/example/verification'), timeoutMs: 30_000, maxCapture: 1 << 16,
      command: ['node', '-e', String.raw`
        const fs = require('fs');
        const attempt = (p) => { try { fs.writeFileSync(p, 'x'); return 'written'; } catch (e) { return e.code; } };
        console.log(JSON.stringify({
          cwd: process.cwd(), grade: fs.existsSync('/task/grade.cjs'), base: fs.readFileSync('/task/base/index.cjs', 'utf8').length > 0,
          submission: fs.readFileSync('index.cjs', 'utf8'), writes: [attempt('/submission/x'), attempt('/task/x'), attempt('/tmp/x')],
        }));
      `],
    });
    expect(JSON.parse(result.stdout)).toEqual({
      cwd: '/submission', grade: true, base: true, submission: 'module.exports = 1', writes: ['EROFS', 'EROFS', 'written'],
    });
  });

  it('ends a fork bomb at the PID limit as failed, long before its deadline', async () => {
    const limited = await prepareDockerIsolation(IMAGE, { pidsLimit: 32 });
    const bomb = `const { spawn } = require('child_process'); setInterval(() => { for (let i = 0; i < 8; i++) spawn('sleep', ['600']).on('error', () => {}); }, 20);`;
    const result = await evaluateTrial(await task('bomb', 60), 1, root, ['node', '-e', bomb], undefined, limited);
    expect(result.outcome).toBe('failed');
    expect(result.resources!.stages).toMatchObject([{ stage: 1, pidsExhausted: true, oomKilled: false }]);
    expect(result.elapsedMs).toBeLessThan(30_000);
  }, 120_000);

  it('records an OOM-killed memory hog as failed', async () => {
    const small = await prepareDockerIsolation(IMAGE, { memoryBytes: 128 * 1024 ** 2 });
    const hog = 'const keep = []; for (;;) keep.push(Buffer.alloc(1 << 20, 1));';
    const result = await evaluateTrial(await task('hog', 60), 1, root, ['node', '-e', hog], undefined, small);
    expect(result.outcome).toBe('failed');
    expect(result.resources!.stages).toMatchObject([{ stage: 1, oomKilled: true }]);
  }, 120_000);

  it('times out a sleeper and removes its container', async () => {
    const started = Date.now();
    const result = await evaluateTrial(await task('sleeper', 2), 1, root, ['sleep', '600'], undefined, isolation);
    expect(result.outcome).toBe('timeout');
    expect(result.elapsedMs).toBeGreaterThanOrEqual(2000);
    expect(Date.now() - started).toBeLessThan(30_000);
    expect(leftovers()).toBe('');
  }, 60_000);

  it('removes the container when the run is aborted', async () => {
    const controller = new AbortController();
    const pending = evaluateTrial(await task('aborted', 600), 1, root, ['sleep', '600'], controller.signal, isolation);
    // Abort once the container is really running.
    for (let i = 0; i < 100 && !leftovers(); i++) await new Promise(resolve => setTimeout(resolve, 100));
    expect(leftovers()).toMatch(new RegExp('^' + CONTAINER_PREFIX));
    controller.abort(new Error('interrupted'));
    await expect(pending).rejects.toThrow('interrupted');
    expect(leftovers()).toBe('');
  }, 60_000);
});
