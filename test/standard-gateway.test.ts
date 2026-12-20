import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { addMeters, GATEWAY_SCRIPT, gatewayHash, parseGatewayConfig, parseMeter, resolveGateway, type GatewayConfig } from '../src/standard/gateway.js';

/*
 * The gateway program as a plain local server against a local fake upstream:
 * no Docker. What it forwards, what it strips and injects, its limits and its
 * meter are its own; the network around it is tested live.
 */

type Seen = { method: string; url: string; headers: http.IncomingHttpHeaders; body: string };
let upstream: http.Server;
let upstreamPort: number;
let seen: Seen[];
let release: (() => void) | undefined;
let gateway: ChildProcess | undefined;
let secret: string;

beforeEach(async () => {
  seen = [];
  secret = randomBytes(24).toString('hex');
  upstream = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      seen.push({ method: req.method!, url: req.url!, headers: req.headers, body: Buffer.concat(chunks).toString() });
      if (req.url === '/base/v1/stream') {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.write('data: first\n\n');
        release = () => res.end('data: second\n\n');
        return;
      }
      if (req.url === '/base/v1/redirect') {
        res.writeHead(302, { location: 'http://elsewhere.example.test/v1/echo', 'set-cookie': 'a=b' });
        return res.end();
      }
      if (req.url === '/base/v1/big') return res.end('x'.repeat(1000));
      if (req.url === '/base/v1/slow') {
        // A JSON answer in two parts: the usage arrives only after the test releases it.
        res.writeHead(200, { 'content-type': 'application/json' });
        res.write('{"usage":{"input_tokens":');
        release = () => res.end('4,"output_tokens":2}}');
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'session=1' });
      res.end(JSON.stringify({ ok: true, usage: { input_tokens: 3, output_tokens: 5 } }));
    });
  });
  await new Promise<void>(r => upstream.listen(0, '127.0.0.1', r));
  upstreamPort = (upstream.address() as net.AddressInfo).port;
});
afterEach(async () => {
  gateway?.kill('SIGKILL');
  gateway = undefined;
  release?.();
  release = undefined;
  upstream.closeAllConnections();
  await new Promise(r => upstream.close(r));
});

function config(limits: Partial<GatewayConfig['limits']> = {}): GatewayConfig {
  return {
    upstreams: [
      {
        name: 'api', baseUrl: `http://127.0.0.1:${upstreamPort}/base`, auth: { header: 'x-api-key', env: 'TEST_GATEWAY_SECRET', prefix: 'Key ' },
        paths: ['/v1/echo', '/v1/stream', '/v1/redirect', '/v1/big', '/v1/slow'], methods: ['POST'],
        usage: { input: '/usage/input_tokens', output: '/usage/output_tokens', missing: '/nope' },
      },
      { name: 'other', baseUrl: `http://127.0.0.1:${upstreamPort}/other`, auth: { header: 'authorization', env: 'TEST_GATEWAY_OTHER' }, paths: ['/v2/'], methods: ['GET'] },
    ],
    limits: { requests: 100, requestBytes: 1 << 20, responseBytes: 1 << 20, ...limits },
  };
}

type Gateway = { port: number; lines: string[]; meter(): Promise<any> };
async function start(c: GatewayConfig = config(), env: Record<string, string | undefined> = {}): Promise<Gateway> {
  const child = spawn(process.execPath, [GATEWAY_SCRIPT], {
    env: {
      PATH: process.env.PATH, MIHENK_GATEWAY_CONFIG: JSON.stringify(c), MIHENK_GATEWAY_PORT: '0', MIHENK_GATEWAY_HOST: '127.0.0.1',
      TEST_GATEWAY_SECRET: secret, TEST_GATEWAY_OTHER: 'other-' + secret, ...env,
    },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  gateway = child;
  const lines: string[] = [];
  const waiters: ((line: string) => void)[] = [];
  let buffer = '';
  child.stdout!.setEncoding('utf8').on('data', (d: string) => {
    buffer += d;
    let i: number;
    while ((i = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, i);
      buffer = buffer.slice(i + 1);
      lines.push(line);
      waiters.shift()?.(line);
    }
  });
  const next = () => new Promise<string>(r => waiters.push(r));
  const ready = JSON.parse(await next());
  expect(ready.mihenk).toBe('ready');
  return {
    port: ready.port, lines,
    async meter() {
      const line = next();
      child.stdin!.write('meter\n');
      return JSON.parse(await line);
    },
  };
}

type Reply = { status: number; headers: http.IncomingHttpHeaders; body: string };
function call(port: number, method: string, path: string, body?: string, headers: Record<string, string> = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, method, path, headers, agent: false }, (res) => {
      let text = '';
      res.setEncoding('utf8').on('data', d => text += d).on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: text }));
      res.on('error', reject);
    });
    req.on('error', reject);
    req.end(body);
  });
}
/** Bytes as written, for request targets an HTTP client would not send. */
function raw(port: number, text: string): Promise<string> {
  return new Promise((resolve) => {
    const socket = net.connect(port, '127.0.0.1', () => socket.write(text));
    let out = '';
    socket.setEncoding('utf8').on('data', d => out += d);
    socket.on('close', () => resolve(out));
    socket.on('error', () => resolve(out));
    setTimeout(() => socket.destroy(), 5000).unref();
  });
}

describe('the gateway program', () => {
  it('forwards only a named upstream, an allow-listed path prefix and method, and refuses everything else with a fixed 403', async () => {
    const g = await start();
    expect((await call(g.port, 'POST', '/api/v1/echo?x=1', '{}')).status).toBe(200);
    expect((await call(g.port, 'POST', '/api/v1/echo/sub', '{}')).status).toBe(200);
    expect((await call(g.port, 'GET', '/other/v2/models')).status).toBe(200);
    expect(seen.map(s => `${s.method} ${s.url}`)).toEqual(['POST /base/v1/echo?x=1', 'POST /base/v1/echo/sub', 'GET /other/v2/models']);
    const refused = [
      ['GET', '/api/v1/echo'], ['PUT', '/api/v1/echo'], ['POST', '/api/v1/echoes'], ['POST', '/api/v2/echo'], ['POST', '/api'],
      ['POST', '/nope/v1/echo'], ['POST', '/other/v1/echo'], ['GET', '/other/v2'], ['GET', '/'], ['GET', '/meter'],
      ['POST', '/api/v1/../v1/echo'], ['POST', '/api/v1/./echo'], ['POST', '/api/v1/%2e%2e/v1/echo'], ['POST', '/api%2fv1/echo'],
      ['POST', '/api/v1%2Fecho'], ['POST', '/api/v1%5cecho'], ['POST', '//api/v1/echo'], ['POST', '/api//v1/echo'], ['POST', '/api/v1/echo/'],
      ['POST', '/api/v1/echo%00'], ['POST', '/API/v1/echo'], ['POST', '/api/v1/..;/admin'], ['POST', '/api/v1/echo;x=1'],
      ['POST', '/api/v1/%252e%252e/echo'], ['POST', '/api/v1/echo%252f..'], ['POST', '/api/v1/echo%3bx'],
    ];
    for (const [method, path] of refused) {
      const reply = await call(g.port, method!, path!, method === 'POST' ? '{}' : undefined);
      expect([path, reply.status, reply.body]).toEqual([path, 403, '{"error":"refused"}\n']);
    }
    for (const text of [
      `POST http://127.0.0.1:${upstreamPort}/base/v1/echo HTTP/1.1\r\nHost: x\r\ncontent-length: 0\r\n\r\n`,
      `CONNECT 127.0.0.1:${upstreamPort} HTTP/1.1\r\nHost: 127.0.0.1\r\n\r\n`,
      'GET /api/v1/echo HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n',
      'POST /api/v1/echo HTTP/1.1\r\nHost: x\r\nConnection: Upgrade\r\nUpgrade: websocket\r\ncontent-length: 0\r\n\r\n',
      'POST /api/v1/a\\..\\echo HTTP/1.1\r\nHost: x\r\ncontent-length: 0\r\n\r\n',
    ]) {
      expect((await raw(g.port, text)).split('\r\n')[0]).toMatch(/^HTTP\/1\.1 (403|400)/);
    }
    // Only the three allowed requests ever reached the upstream.
    expect(seen).toHaveLength(3);
  });

  it('injects the credential from its own environment and strips the participant\'s credentials and hop-by-hop headers', async () => {
    const g = await start();
    const reply = await call(g.port, 'POST', '/api/v1/echo', '{"q":1}', {
      authorization: 'Bearer participant', 'x-api-key': 'participant', cookie: 'a=b', 'proxy-authorization': 'p', 'x-forwarded-for': '1.2.3.4',
      forwarded: 'for=x', connection: 'keep-alive, x-drop', 'x-drop': 'gone', 'x-kept': 'kept', 'content-type': 'application/json',
    });
    expect(reply.status).toBe(200);
    expect(reply.headers['set-cookie']).toBeUndefined();
    const headers = seen[0]!.headers;
    expect(headers['x-api-key']).toBe('Key ' + secret);
    for (const name of ['authorization', 'cookie', 'proxy-authorization', 'x-forwarded-for', 'forwarded', 'x-drop']) expect(headers[name]).toBeUndefined();
    expect(headers['x-kept']).toBe('kept');
    expect(headers['accept-encoding']).toBe('identity');
    expect(seen[0]!.body).toBe('{"q":1}');
    // Another upstream's own header gets that upstream's credential, and the participant's value is gone.
    await call(g.port, 'GET', '/other/v2/x', undefined, { authorization: 'Bearer participant', 'x-api-key': 'participant' });
    expect(seen[1]!.headers.authorization).toBe('other-' + secret);
    expect(seen[1]!.headers['x-api-key']).toBeUndefined();
    // Never in what it prints.
    expect(g.lines.join('\n')).not.toContain(secret);
    expect(JSON.stringify(await g.meter())).not.toContain(secret);
  });

  it('streams a server-sent event as it arrives', async () => {
    const g = await start();
    const first = await new Promise<string>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: g.port, method: 'POST', path: '/api/v1/stream', agent: false }, (res) => {
        expect(res.headers['content-type']).toBe('text/event-stream');
        res.setEncoding('utf8').once('data', (d: string) => resolve(d));
      });
      req.on('error', reject);
      req.end('{}');
    });
    // The upstream has not finished: the first event came through on its own.
    expect(first).toBe('data: first\n\n');
    expect(release).toBeTypeOf('function');
  });

  it('passes a redirect through and never follows it', async () => {
    const g = await start();
    const reply = await call(g.port, 'POST', '/api/v1/redirect', '{}');
    expect(reply.status).toBe(302);
    expect(reply.headers['set-cookie']).toBeUndefined();
    await new Promise(r => setTimeout(r, 100));
    expect(seen.map(s => s.url)).toEqual(['/base/v1/redirect']);
  });

  it('meters requests, refusals, bytes, statuses and usage pointers, and resets at each read', async () => {
    const g = await start();
    await call(g.port, 'POST', '/api/v1/echo', '12345');
    await call(g.port, 'POST', '/api/v1/echo', '678');
    await call(g.port, 'GET', '/nowhere');
    const body = JSON.stringify({ ok: true, usage: { input_tokens: 3, output_tokens: 5 } });
    const first = parseMeter(await g.meter())!;
    expect(first).toMatchObject({ requests: 3, refused: 1, byStatus: { 200: 2, 403: 1 }, usage: { input: 6, output: 10, missing: null }, usageUnread: 0 });
    // Request line and headers count with the body; status line and headers with the answer. The refused request counts in neither.
    expect(first.requestBytes).toBeGreaterThan(8 + 2 * '/api/v1/echo'.length);
    expect(first.requestBytes).toBeLessThan(8 + 2 * 200);
    expect(first.responseBytes).toBeGreaterThan(2 * body.length + 2 * 'HTTP/1.1 200 OK'.length);
    expect(parseMeter(await g.meter())).toEqual({ requests: 0, refused: 0, requestBytes: 0, responseBytes: 0, byStatus: {}, usage: { input: null, output: null, missing: null }, usageUnread: 0 });
    // Not JSON: its usage could not be read, so the sums become a lower bound.
    await call(g.port, 'POST', '/api/v1/big', '');
    const second = parseMeter(await g.meter())!;
    expect(second).toMatchObject({ requests: 1, usage: { input: null }, usageUnread: 1 });
    expect(second.responseBytes).toBeGreaterThan(1000);
    expect(addMeters(first, second)).toMatchObject({ requests: 4, byStatus: { 200: 3, 403: 1 }, usage: { input: 6, missing: null }, usageUnread: 1 });
  });

  it('reads usage to the end of the upstream answer when the participant closes early', async () => {
    const g = await start();
    await new Promise<void>((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port: g.port, method: 'POST', path: '/api/v1/slow', agent: false }, (res) => {
        res.once('data', () => { req.destroy(); resolve(); });
      });
      req.on('error', () => undefined);
      req.end('{}');
      setTimeout(() => reject(new Error('no first part')), 5000).unref();
    });
    await new Promise(r => setTimeout(r, 100));
    release!();
    expect(await g.meter()).toMatchObject({ usage: { input: 4, output: 2 }, usageUnread: 0 });
  });

  it('counts a streamed answer as unread usage, never as complete', async () => {
    const g = await start();
    const done = call(g.port, 'POST', '/api/v1/stream', '{}');
    await new Promise(r => setTimeout(r, 100));
    release!();
    await done;
    expect(await g.meter()).toMatchObject({ requests: 1, usage: { input: null }, usageUnread: 1 });
  });

  it('waits briefly for a request in flight at a meter read, then abandons it as unread', async () => {
    const g = await start(config(), { MIHENK_GATEWAY_SETTLE_MS: '300' });
    const pending = call(g.port, 'POST', '/api/v1/slow', '{}').catch(() => 'cut');
    await new Promise(r => setTimeout(r, 100));
    const meter = await g.meter();
    expect(meter).toMatchObject({ requests: 1, usage: { input: null }, usageUnread: 1 });
    expect(await pending).toBe('cut');
    gateway!.kill('SIGKILL');
    // An answer that settles within the wait is read in full.
    const g2 = await start(config(), { MIHENK_GATEWAY_SETTLE_MS: '3000' });
    const finishing = call(g2.port, 'POST', '/api/v1/slow', '{}');
    await new Promise(r => setTimeout(r, 100));
    const reading = g2.meter();
    setTimeout(() => release!(), 200);
    expect(await reading).toMatchObject({ usage: { input: 4, output: 2 }, usageUnread: 0 });
    await finishing;
  });

  it('answers past the request limit with a fixed 429, counted as refused', async () => {
    const g = await start(config({ requests: 2 }));
    expect((await call(g.port, 'POST', '/api/v1/echo', '{}')).status).toBe(200);
    expect((await call(g.port, 'POST', '/api/v1/echo', '{}')).status).toBe(200);
    const over = await call(g.port, 'POST', '/api/v1/echo', '{}');
    expect([over.status, over.body]).toEqual([429, '{"error":"limit"}\n']);
    expect(seen).toHaveLength(2);
    expect(await g.meter()).toMatchObject({ requests: 3, refused: 1, byStatus: { 200: 2, 429: 1 } });
  });

  it('refuses a body past the request byte limit without forwarding it', async () => {
    const g = await start(config({ requestBytes: 1000 }));
    expect((await call(g.port, 'POST', '/api/v1/echo', 'a'.repeat(600))).status).toBe(200);
    const over = await call(g.port, 'POST', '/api/v1/echo', 'a'.repeat(600)).catch(() => ({ status: 0 }));
    expect([0, 429]).toContain(over.status);
    expect(seen).toHaveLength(1);
    const meter = await g.meter();
    expect(meter.refused).toBe(1);
    expect(meter.requestBytes).toBeLessThanOrEqual(1000);
    expect(meter.requestBytes).toBeGreaterThan(600);
  });

  it('counts headers against the request byte limit', async () => {
    const g = await start(config({ requestBytes: 1000 }));
    expect((await call(g.port, 'POST', '/api/v1/echo', '', { 'x-pad': 'p'.repeat(2000) })).status).toBe(429);
    expect(seen).toHaveLength(0);
  });

  it('streams a request body through and cuts it at the limit without holding it whole', async () => {
    const g = await start(config({ requestBytes: 64 * 1024 }));
    const over = await call(g.port, 'POST', '/api/v1/echo', 'b'.repeat(4 * 1024 * 1024)).catch(() => ({ status: 0 }));
    expect([0, 429]).toContain(over.status);
    const meter = await g.meter();
    expect(meter.requestBytes).toBeLessThanOrEqual(64 * 1024);
    expect(meter.refused).toBe(1);
  });

  it('cuts a response at the response byte limit and refuses later requests', async () => {
    const g = await start(config({ responseBytes: 1500 }));
    expect((await call(g.port, 'POST', '/api/v1/big', '')).status).toBe(200);
    const cut = await call(g.port, 'POST', '/api/v1/big', '').catch(() => undefined);
    expect(cut?.body.length ?? 0).toBeLessThan(1000);
    expect((await call(g.port, 'POST', '/api/v1/big', '')).status).toBe(429);
    const meter = await g.meter();
    expect(meter.responseBytes).toBeLessThanOrEqual(1500);
    expect(meter.refused).toBe(2);
  });

  it('answers a malformed request locally and stays up', async () => {
    const g = await start();
    expect(await raw(g.port, 'NOT HTTP AT ALL\r\n\r\n')).toMatch(/^HTTP\/1\.1 400/);
    expect((await call(g.port, 'POST', '/api/v1/echo', '{}')).status).toBe(200);
  });

  it('refuses to start without its credential and says nothing about values', async () => {
    const child = spawn(process.execPath, [GATEWAY_SCRIPT], {
      env: { PATH: process.env.PATH, MIHENK_GATEWAY_CONFIG: JSON.stringify(config()), MIHENK_GATEWAY_PORT: '0', TEST_GATEWAY_OTHER: secret },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    let out = '';
    child.stdout.on('data', d => out += d);
    child.stderr.on('data', d => out += d);
    const code = await new Promise(r => child.on('close', r));
    expect(code).toBe(2);
    expect(out).toBe('mihenk gateway: could not start\n');
  });

  it('exits when its control channel closes', async () => {
    await start();
    const child = gateway!;
    child.stdin!.end();
    expect(await new Promise(r => child.on('close', r))).toBe(0);
  });
});

describe('gateway configuration', () => {
  const valid = () => ({
    upstreams: [{ name: 'api', baseUrl: 'https://upstream.example.test/v1', auth: { header: 'x-api-key', env: 'UPSTREAM_KEY' }, paths: ['/v1/messages'], methods: ['POST'] }],
    limits: { requests: 10, requestBytes: 1000, responseBytes: 1000 },
  });
  const change = (edit: (c: any) => void) => {
    const c: any = valid();
    edit(c);
    return c;
  };

  it('accepts a valid file', () => {
    expect(parseGatewayConfig(valid())).toEqual(valid());
  });

  it.each<[string, (c: any) => void, RegExp]>([
    ['an unknown top-level key', c => { c.extra = 1; }, /unknown key "extra"/],
    ['an unknown upstream key', c => { c.upstreams[0].follow = true; }, /unknown key "follow"/],
    ['an unknown auth key', c => { c.upstreams[0].auth.value = 'x'; }, /unknown key "value"/],
    ['an unknown limit', c => { c.limits.seconds = 1; }, /unknown key "seconds"/],
    ['no upstreams', c => { c.upstreams = []; }, /1 to 16/],
    ['an uppercase name', c => { c.upstreams[0].name = 'API'; }, /name/],
    ['a duplicate name', c => { c.upstreams.push({ ...c.upstreams[0] }); }, /duplicate/],
    ['http', c => { c.upstreams[0].baseUrl = 'http://upstream.example.test'; }, /https/],
    ['credentials in the URL', c => { c.upstreams[0].baseUrl = 'https://u:p@upstream.example.test'; }, /credentials/],
    ['a query in the URL', c => { c.upstreams[0].baseUrl = 'https://upstream.example.test/?a=1'; }, /query/],
    ['a reserved auth header', c => { c.upstreams[0].auth.header = 'Host'; }, /header/],
    ['a lowercase env name', c => { c.upstreams[0].auth.env = 'key'; }, /env/],
    ['a runner env name', c => { c.upstreams[0].auth.env = 'MIHENK_GATEWAY_CONFIG'; }, /env/],
    ['a control character in the prefix', c => { c.upstreams[0].auth.prefix = 'Bearer\n'; }, /prefix/],
    ['a relative path', c => { c.upstreams[0].paths = ['v1']; }, /paths/],
    ['a dot-dot path', c => { c.upstreams[0].paths = ['/v1/../admin']; }, /paths/],
    ['an encoded path', c => { c.upstreams[0].paths = ['/v1%2fx']; }, /paths/],
    ['a double slash', c => { c.upstreams[0].paths = ['//x']; }, /paths/],
    ['CONNECT', c => { c.upstreams[0].methods = ['CONNECT']; }, /methods/],
    ['duplicate methods', c => { c.upstreams[0].methods = ['POST', 'POST']; }, /methods/],
    ['a bad usage pointer', c => { c.upstreams[0].usage = { tokens: 'usage.tokens' }; }, /pointer/],
    ['a zero limit', c => { c.limits.requests = 0; }, /requests/],
    ['a huge request byte limit', c => { c.limits.requestBytes = 2 ** 40; }, /requestBytes/],
  ])('refuses %s', (_, edit, message) => {
    expect(() => parseGatewayConfig(change(edit))).toThrow(message);
  });

  it('admits http only to a .test or localhost host, and only with the test-only flag', () => {
    const insecure = change(c => { c.upstreams[0].baseUrl = 'http://upstream.example.test:9000'; });
    expect(() => parseGatewayConfig(insecure)).toThrow(/https/);
    expect(parseGatewayConfig(insecure, { allowInsecure: true }).upstreams[0]!.baseUrl).toBe('http://upstream.example.test:9000');
    expect(() => parseGatewayConfig(change(c => { c.upstreams[0].baseUrl = 'http://upstream.example.com'; }), { allowInsecure: true })).toThrow(/https/);
  });

  it('names a missing or unusable credential variable without its value', () => {
    const c = parseGatewayConfig(valid());
    expect(() => resolveGateway(c, {})).toThrow('The gateway credential variable UPSTREAM_KEY is not set');
    const value = 'abc\ndef';
    try {
      resolveGateway(c, { UPSTREAM_KEY: value });
      expect.unreachable();
    } catch (error) {
      expect((error as Error).message).toMatch(/UPSTREAM_KEY holds characters/);
      expect((error as Error).message).not.toContain('abc');
    }
    const loaded = resolveGateway(c, { UPSTREAM_KEY: 'secret-value' });
    expect(JSON.stringify(loaded)).not.toContain('secret-value');
    expect(loaded.secrets.get('UPSTREAM_KEY')).toBe('secret-value');
  });

  it('hashes what decides forwarding and metering, never the credential or its variable name', () => {
    const base = gatewayHash(parseGatewayConfig(valid()));
    expect(base).toMatch(/^[a-f0-9]{64}$/);
    expect(gatewayHash(parseGatewayConfig(change(c => { c.upstreams[0].auth.env = 'OTHER_KEY'; })))).toBe(base);
    expect(resolveGateway(parseGatewayConfig(valid()), { UPSTREAM_KEY: 'one' }).hash).toBe(resolveGateway(parseGatewayConfig(valid()), { UPSTREAM_KEY: 'two' }).hash);
    for (const edit of [
      (c: any) => { c.upstreams[0].paths = ['/v1/other']; }, (c: any) => { c.limits.requests = 11; },
      (c: any) => { c.upstreams[0].baseUrl = 'https://other.example.test'; }, (c: any) => { c.upstreams[0].methods = ['GET']; },
      (c: any) => { c.upstreams[0].auth.prefix = 'Bearer '; }, (c: any) => { c.upstreams[0].usage = { tokens: '/usage' }; },
    ]) expect(gatewayHash(parseGatewayConfig(change(edit)))).not.toBe(base);
  });

  it('reads a meter line strictly', () => {
    const line = { mihenk: 'meter', requests: 1, refused: 0, requestBytes: 2, responseBytes: 3, byStatus: { 200: 1 } };
    expect(parseMeter(line)).toEqual({ requests: 1, refused: 0, requestBytes: 2, responseBytes: 3, byStatus: { 200: 1 } });
    expect(parseMeter({ ...line, extra: 1 })).toBeNull();
    expect(parseMeter({ ...line, requests: -1 })).toBeNull();
    expect(parseMeter({ ...line, byStatus: { abc: 1 } })).toBeNull();
    expect(parseMeter({ ...line, mihenk: 'ready' })).toBeNull();
  });
});
