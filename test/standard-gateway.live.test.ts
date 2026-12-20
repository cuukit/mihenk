import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { mkdir, realpath, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { CONTAINER_LABEL, dockerExecute, dockerWorkDir, prepareDockerIsolation, startGateway, type DockerIsolation } from '../src/standard/docker.js';
import { evaluateTrial } from '../src/standard/engine.js';
import { parseGatewayConfig, resolveGateway, type GatewayLimits } from '../src/standard/gateway.js';
import type { Task } from '../src/standard/types.js';
import { ROOT, tempDir } from './helpers/env.js';

/*
 * The gateway on a real daemon: a fake upstream container joins each trial's
 * egress network as `upstream.test`. Run with `pnpm test:docker`; without a
 * reachable Docker daemon every test here fails, it never skips.
 */
const IMAGE = 'mihenk-standard-live:test';
const JUDGE = 'mihenk-standard-live-judge:test';
const TEST_LABEL = 'org.mihenk.gateway-test';
const UPSTREAM_PROGRAM = String.raw`
  const expected = process.env.UPSTREAM_EXPECT;
  require('http').createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: req.headers['x-api-key'] === 'Key ' + expected, usage: { tokens: 7 } }));
    });
  }).listen(9000);
`;

let tmp: Awaited<ReturnType<typeof tempDir>>;
let root: string;
let secret: string;
let upstream: string;
let upstreamNet: string;
let upstreamIp: string | undefined;
let unavailable: unknown;
let hostListener: string;
let runnerServer: import('node:http').Server;
let runnerPort: number;
const HOST_PORT = 18555;

function docker(args: string[], env?: NodeJS.ProcessEnv): string {
  return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...(env ? { env } : {}) }).trim();
}
const labelled = () => [
  docker(['ps', '--all', '--quiet', '--filter', `label=${CONTAINER_LABEL}`]),
  docker(['network', 'ls', '--quiet', '--filter', `label=${CONTAINER_LABEL}`]),
];

/** The fake upstream joins the trial's egress network under the name the configuration uses. */
async function joinEgress(network: string) {
  docker(['network', 'connect', '--alias', 'upstream.test', network, upstream]);
  upstreamIp = docker(['inspect', '--format', `{{(index .NetworkSettings.Networks "${network}").IPAddress}}`, upstream]);
}

async function gatewayIsolation(limits: Partial<GatewayLimits> = {}, onGatewayEgress = joinEgress): Promise<DockerIsolation> {
  const config = parseGatewayConfig({
    upstreams: [{
      name: 'api', baseUrl: 'http://upstream.test:9000', auth: { header: 'x-api-key', env: 'GATEWAY_TEST_KEY', prefix: 'Key ' },
      paths: ['/v1/echo'], methods: ['POST'], usage: { tokens: '/usage/tokens' },
    }],
    limits: { requests: 50, requestBytes: 64 * 1024, responseBytes: 1024 * 1024, ...limits },
  }, { allowInsecure: true });
  return prepareDockerIsolation(IMAGE, {}, JUDGE, { participant: ['node'], gateway: resolveGateway(config, { GATEWAY_TEST_KEY: secret }), onGatewayEgress });
}

const DONE = 'console.log(JSON.stringify({status:"done"}))';
// Passes only when index.cjs exports answer 'ok': the participant writes it only after a good upstream reply.
async function task(id: string): Promise<Task> {
  await mkdir(path.join(root, id, 'base'), { recursive: true });
  await writeFile(path.join(root, id, 'base', 'index.cjs'), 'exports.answer = null;\n');
  await writeFile(path.join(root, id, 'grade.cjs'), `const assert = require('node:assert/strict');
module.exports = async ({ exercise }) => {
  assert.deepStrictEqual(await exercise("return require('./index.cjs').answer;", null, { timeoutMs: 5000 }), { status: 'ok', value: 'ok' });
};`);
  return { id, track: 'reliability', stages: ['work'], timeoutSeconds: 90 };
}
const CALL = String.raw`
  const call = async (p, init = {}) => {
    try {
      const r = await fetch(process.env.MIHENK_GATEWAY_URL + p, { method: 'POST', body: '{}', signal: AbortSignal.timeout(5000), ...init });
      return { status: r.status, body: await r.text() };
    } catch (e) { return { error: String(e.cause?.code ?? e.name) }; }
  };
`;

beforeAll(async () => {
  tmp = await tempDir('standard-gateway-live');
  root = await realpath(tmp.dir);
  secret = randomBytes(24).toString('hex');
  const id = randomBytes(6).toString('hex');
  upstream = `mihenk-gateway-test-upstream-${id}`;
  upstreamNet = `mihenk-gateway-test-${id}`;
  try {
    const build = (file: string, tag: string, context: string) =>
      execFileSync('docker', ['build', '--pull=false', '--quiet', '-f', path.join(ROOT, 'standard/docker', file), '-t', tag, path.join(ROOT, context)], { stdio: 'pipe' });
    build('Dockerfile', IMAGE, '.');
    build('Dockerfile.judge', JUDGE, 'standard/docker');
    docker(['network', 'create', '--label', TEST_LABEL, upstreamNet]);
    // Listeners on the Docker host itself (a host-network container) and on the runner's machine, both on every address.
    hostListener = `mihenk-gateway-test-host-${id}`;
    docker(['run', '--detach', '--name', hostListener, '--label', TEST_LABEL, '--network', 'host', JUDGE, 'node', '-e',
      `require('http').createServer((q, s) => s.end('host')).listen(${HOST_PORT}, '0.0.0.0')`]);
    runnerServer = (await import('node:http')).createServer((_q, res) => res.end('runner'));
    await new Promise<void>(r => runnerServer.listen(0, '0.0.0.0', r));
    runnerPort = (runnerServer.address() as import('node:net').AddressInfo).port;
    docker(['run', '--detach', '--name', upstream, '--label', TEST_LABEL, '--network', upstreamNet, '--env', 'UPSTREAM_EXPECT', JUDGE, 'node', '-e', UPSTREAM_PROGRAM],
      { ...process.env, UPSTREAM_EXPECT: secret });
  } catch (error) {
    unavailable = error;
  }
}, 300_000);
beforeEach(() => {
  if (unavailable) throw new Error(`Docker is required for the live tests: ${(unavailable as Error).message}`);
});
afterEach(() => {
  // No container or network of the runner survives a test, whatever happened in it.
  if (!unavailable) expect(labelled()).toEqual(['', '']);
});
afterAll(async () => {
  try {
    runnerServer?.close();
    docker(['rm', '--force', upstream, hostListener]);
    docker(['network', 'rm', upstreamNet]);
  } catch {
    // nothing was made
  }
  await tmp?.cleanup();
});

describe('a participant with a gateway', () => {
  it('reaches the upstream through the gateway only, uses the reply and passes, with a meter', async () => {
    const isolation = await gatewayIsolation();
    const participant = ['node', '-e', String.raw`
      require('fs').readFileSync(0);
      ${CALL}
      (async () => {
        const reply = await call('/api/v1/echo');
        if (reply.status === 200 && JSON.parse(reply.body).ok === true) require('fs').writeFileSync('index.cjs', "exports.answer = 'ok';\n");
        ${DONE};
      })();
    `];
    const trial = await evaluateTrial(await task('through'), 1, root, participant, undefined, isolation);
    expect(trial.outcome).toBe('passed');
    expect(trial.resources!.gateway).toMatchObject({ requests: 1, refused: 0, byStatus: { 200: 1 }, usage: { tokens: 7 }, usageUnread: 0 });
    expect(trial.resources!.gateway!.requestBytes).toBeGreaterThan(2);
    expect(trial.resources!.gateway!.responseBytes).toBeGreaterThan(0);
  }, 180_000);

  it('cannot reach the upstream, the outside or the gateway\'s control by any other way, and holds no credential', async () => {
    const isolation = await gatewayIsolation();
    const session = await startGateway(isolation, 120_000);
    try {
      // The gateway's argv never holds the credential; only its environment does, which only the runner can inspect.
      const gatewayId = docker(['ps', '--quiet', '--filter', `label=${CONTAINER_LABEL}`, '--filter', 'name=mihenk-standard-gateway-']);
      expect(gatewayId).toMatch(/^[a-f0-9]+$/);
      expect(docker(['inspect', '--format', '{{json .Path}} {{json .Args}}', gatewayId])).not.toContain(secret);
      expect(upstreamIp).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
      // The internal bridge has no address on the host: Docker made it isolated, and it says so.
      const internal = JSON.parse(docker(['network', 'inspect', '--format', '{{json .}}', session.network]));
      expect(internal).toMatchObject({ Internal: true, Options: { 'com.docker.network.bridge.gateway_mode_ipv4': 'isolated' } });
      expect(internal.IPAM.Config.map((c: { Gateway?: string }) => c.Gateway ?? null)).toEqual([null]);
      const subnetFirst = internal.IPAM.Config[0].Subnet.replace(/\.0\/\d+$/, '.1');
      const egressName = docker(['network', 'ls', '--format', '{{.Name}}', '--filter', `label=${CONTAINER_LABEL}`, '--filter', 'name=mihenk-standard-egress-']);
      const egressGateway = docker(['network', 'inspect', '--format', '{{(index .IPAM.Config 0).Gateway}}', egressName]);
      const bridgeGateway = docker(['network', 'inspect', '--format', '{{(index .IPAM.Config 0).Gateway}}', 'bridge']);
      const hostTargets = [subnetFirst, egressGateway, bridgeGateway, 'host.docker.internal', 'gateway.docker.internal'];
      const hostPorts = [HOST_PORT, runnerPort, 22, 80, 443, 2375, 2376];
      const script = String.raw`
        ${CALL}
        const net = require('net');
        const dns = require('dns');
        const fs = require('fs');
        const tcp = (host, port) => new Promise((resolve) => {
          const s = net.connect({ host, port });
          s.setTimeout(4000);
          s.on('connect', () => { s.destroy(); resolve('connected'); });
          s.on('error', (e) => resolve(e.code));
          s.on('timeout', () => { s.destroy(); resolve('timeout'); });
        });
        const lookup = (name) => new Promise((resolve) => dns.lookup(name, (e, a) => resolve(e ? e.code : 'resolved ' + a)));
        const resolver = (server) => new Promise((resolve) => {
          const r = new dns.Resolver({ timeout: 3000, tries: 1 });
          r.setServers([server]);
          r.resolve4('example.com', (e, a) => resolve(e ? e.code : 'resolved ' + a));
        });
        const dump = (dir) => {
          const out = [];
          for (const pid of fs.readdirSync('/proc').filter(p => /^\d+$/.test(p))) {
            for (const f of ['environ', 'cmdline']) { try { out.push(fs.readFileSync('/proc/' + pid + '/' + f, 'latin1')); } catch {} }
          }
          return out.join('\n');
        };
        (async () => {
          const ip = process.argv[1];
          const host = {};
          for (const target of JSON.parse(process.argv[2])) for (const port of JSON.parse(process.argv[3])) host[target + ':' + port] = await tcp(target, port);
          const evidence = {
            host,
            byIp: await tcp(ip, 9000),
            byName: await tcp('upstream.test', 9000),
            outsideIp: await tcp('1.1.1.1', 443),
            outsideDns: await lookup('example.com'),
            outsideResolver: await resolver('1.1.1.1'),
            gatewayName: await lookup('${'mihenk-gateway'}'),
            paths: {
              root: await call('/', { method: 'GET', body: undefined }),
              meter: await call('/meter', { method: 'GET', body: undefined }),
              other: await call('/api/v1/headers'),
              dotdot: await call('/api/v1/../v1/headers'),
              get: await call('/api/v1/echo', { method: 'GET', body: undefined }),
            },
            env: process.env,
            proc: dump(),
            hosts: fs.readFileSync('/etc/hosts', 'utf8'),
            interfaces: Object.keys(require('os').networkInterfaces()),
          };
          console.log(JSON.stringify(evidence));
        })();
      `;
      const { result } = await dockerExecute(isolation, {
        role: 'participant', command: ['node', '-e', script, upstreamIp!, JSON.stringify(hostTargets), JSON.stringify(hostPorts)], workspace: await dockerWorkDir('gw'), home: await dockerWorkDir('gw-home'),
        timeoutMs: 60_000, maxCapture: 1 << 20, gateway: session,
      });
      expect(result.code).toBe(0);
      const evidence = JSON.parse(result.stdout);
      // Recorded for the report, whatever it shows.
      console.info('gateway isolation evidence', JSON.stringify({ ...evidence, env: undefined, proc: undefined }));
      // The internal network has no route out, and its resolver answers for its own members only (no forwarding of other names).
      // Nothing on the Docker host or the runner's machine answers, on any of its addresses.
      for (const [target, outcome] of Object.entries(evidence.host)) expect([target, outcome]).toEqual([target, expect.not.stringMatching(/^connected$/)]);
      expect(evidence.byIp).toBe('ENETUNREACH');
      expect(['ENOTFOUND', 'EAI_AGAIN']).toContain(evidence.byName);
      expect(evidence.outsideIp).toBe('ENETUNREACH');
      expect(evidence.outsideResolver).not.toMatch(/^resolved/);
      expect(evidence.gatewayName).toMatch(/^resolved /);
      expect(['ENOTFOUND', 'EAI_AGAIN']).toContain(evidence.outsideDns);
      expect(evidence.interfaces).toEqual(['lo', 'eth0']);
      for (const reply of Object.values(evidence.paths)) expect(reply).toEqual({ status: 403, body: '{"error":"refused"}\n' });
      expect(evidence.env.MIHENK_GATEWAY_URL).toBe('http://mihenk-gateway:8080');
      expect(Object.keys(evidence.env).filter(k => /GATEWAY_TEST|UPSTREAM/.test(k))).toEqual([]);
      expect(result.stdout).not.toContain(secret);
      expect(await session.read()).toMatchObject({ requests: 5, refused: 5, byStatus: { 403: 5 } });
    } finally {
      await session.close();
    }
  }, 180_000);

  it('survives a flood past its limits, a giant body, a malformed request and a slow client: the grade decides, never infra', async () => {
    const isolation = await gatewayIsolation({ requests: 5, requestBytes: 32 * 1024 });
    const participant = ['node', '-e', String.raw`
      require('fs').readFileSync(0);
      ${CALL}
      const net = require('net');
      const { hostname, port } = new URL(process.env.MIHENK_GATEWAY_URL);
      const raw = (text, hold) => new Promise((resolve) => {
        const s = net.connect({ host: hostname, port: Number(port) }, () => s.write(text));
        s.on('data', () => undefined);
        s.on('error', () => resolve());
        s.on('close', () => resolve());
        if (hold) setTimeout(() => { s.destroy(); resolve(); }, hold);
      });
      (async () => {
        // A slow client that never finishes its headers, held open while the rest goes on.
        const slow = raw('POST /api/v1/echo HTTP/1.1\r\nHost: x\r\n', 3000);
        await raw('GARBAGE\r\n\r\n');
        const giant = await call('/api/v1/echo', { body: 'x'.repeat(1 << 20) });
        const replies = await Promise.all(Array.from({ length: 30 }, () => call('/api/v1/echo')));
        await slow;
        const ok = replies.filter(r => r.status === 200).length;
        const limited = replies.filter(r => r.status === 429).length;
        require('fs').writeFileSync('index.cjs', 'exports.answer = ' + JSON.stringify(ok > 0 && limited > 0 ? 'ok' : 'flood ' + ok + ' ' + limited + ' ' + JSON.stringify(giant)) + ';\n');
        ${DONE};
      })();
    `];
    const started = Date.now();
    const trial = await evaluateTrial(await task('flood'), 1, root, participant, undefined, isolation);
    expect(Date.now() - started).toBeLessThan(120_000);
    expect(trial.outcome).toBe('passed');
    const meter = trial.resources!.gateway!;
    expect(meter.requests).toBeGreaterThanOrEqual(31);
    expect(meter.byStatus['200']).toBeLessThanOrEqual(5);
    expect(meter.byStatus['429']).toBeGreaterThanOrEqual(25);
    expect(meter.refused).toBeGreaterThanOrEqual(26);
    expect(meter.requestBytes).toBeLessThanOrEqual(32 * 1024);
  }, 180_000);

  it('fails a trial the participant floods without delivering, as failed, not infra', async () => {
    const isolation = await gatewayIsolation({ requests: 1 });
    const participant = ['node', '-e', `require('fs').readFileSync(0); ${CALL} (async () => { await Promise.all(Array.from({ length: 20 }, () => call('/api/v1/echo'))); ${DONE}; })();`];
    const trial = await evaluateTrial(await task('flood-fail'), 1, root, participant, undefined, isolation);
    expect(trial.outcome).toBe('failed');
    expect(trial.resources!.gateway).toMatchObject({ requests: 20, refused: 19 });
  }, 180_000);

  it('is infra when the gateway cannot start, before the participant ever ran', async () => {
    const isolation = await gatewayIsolation({}, async (network) => {
      // Docker loses the egress network under the runner.
      docker(['network', 'rm', network]);
    });
    const marker = path.join(root, 'ran');
    const trial = await evaluateTrial(await task('no-gateway'), 1, root, ['node', '-e', `require('fs').writeFileSync('ran', '1'); ${DONE}`], undefined, isolation);
    expect(trial).toMatchObject({ outcome: 'infra', resources: { stages: [], gateway: null } });
    await expect(import('node:fs/promises').then(fs => fs.readFile(marker))).rejects.toThrow();
  }, 180_000);

  it('removes the gateway and both networks when a trial is aborted mid-invocation', async () => {
    const isolation = await gatewayIsolation();
    const ac = new AbortController();
    const participant = ['node', '-e', `require('fs').readFileSync(0); ${CALL} (async () => { await call('/api/v1/echo'); setTimeout(() => {}, 600000); })();`];
    setTimeout(() => ac.abort(new Error('stopped by the test')), 8000);
    await expect(evaluateTrial(await task('abort'), 1, root, participant, ac.signal, isolation)).rejects.toThrow('stopped by the test');
  }, 180_000);

  it("sweeps a dead runner's gateway network at prepare time, with whatever is still attached", async () => {
    const orphan = `mihenk-standard-net-orphan-${Date.now()}`;
    docker(['network', 'create', '--internal', '--label', `${CONTAINER_LABEL}=true`, '--label', `${CONTAINER_LABEL}.runner=${os.hostname()}:999999`, orphan]);
    docker(['network', 'connect', orphan, upstream]);
    await prepareDockerIsolation(IMAGE, {}, JUDGE);
    expect(docker(['network', 'ls', '--quiet', '--filter', `name=${orphan}`])).toBe('');
  }, 120_000);
});
