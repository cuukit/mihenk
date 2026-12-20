'use strict';
/*
 * The inference gateway of the standard runner (Docker mode, `--gateway`).
 * Runner-owned and dependency-free: it runs on the judge image, the only
 * thing a participant on the trial's internal network can reach. It forwards
 * an allow-listed method and path of a named upstream, injects that
 * upstream's credential from its own environment, enforces the trial's
 * limits and meters everything. It never logs a header or a body.
 *
 * Control channel (the runner only, through the container's attached stdio):
 * one stdout line {"mihenk":"ready","port":N} once listening; each stdin line
 * `meter` is answered by one {"mihenk":"meter",...} line with the counts since
 * the previous one. When stdin closes, the gateway exits.
 */
const http = require('node:http');
const https = require('node:https');

const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'trailers', 'transfer-encoding', 'upgrade']);
// Anything that can carry a participant's own credential or identity upstream.
const CREDENTIAL = new Set(['authorization', 'cookie', 'x-api-key', 'api-key', 'forwarded', 'via', 'x-real-ip']);
const DROPPED_REQUEST = new Set(['host', 'content-length', 'expect', 'accept-encoding']);
const DROPPED_RESPONSE = new Set(['set-cookie', 'content-length']);
const USAGE_CAPTURE = 4 * 1024 * 1024;
const UPSTREAM_IDLE_MS = 10 * 60 * 1000;
const BODIES = { 400: '{"error":"bad request"}\n', 403: '{"error":"refused"}\n', 429: '{"error":"limit"}\n', 502: '{"error":"upstream"}\n' };

function fatal() {
  // Never the configuration or a value: only that it could not start.
  process.stderr.write('mihenk gateway: could not start\n');
  process.exit(2);
}

let config;
try {
  config = JSON.parse(process.env.MIHENK_GATEWAY_CONFIG || '');
} catch {
  fatal();
}
const upstreams = new Map();
const authHeaders = new Set();
for (const up of config.upstreams || []) {
  const secret = process.env[up.auth.env];
  if (typeof secret !== 'string' || !secret || /[\r\n\0]/.test(secret)) fatal();
  upstreams.set(up.name, { ...up, base: new URL(up.baseUrl), credential: (up.auth.prefix || '') + secret });
  authHeaders.add(up.auth.header.toLowerCase());
}
for (const up of config.upstreams || []) delete process.env[up.auth.env];
delete process.env.MIHENK_GATEWAY_CONFIG;
const limits = config.limits;
if (!upstreams.size || !limits) fatal();

// Lifetime use against the limits, and counts since the last meter read.
const used = { requests: 0, requestBytes: 0, responseBytes: 0 };
const labels = [...new Set([...upstreams.values()].flatMap(up => Object.keys(up.usage || {})))];
let meter = fresh();
function fresh() {
  const usage = Object.fromEntries(labels.map(label => [label, null]));
  // `usageUnread`: answers that could carry usage and were not read (not JSON, streamed, too large, cut or unfinished). Non-zero makes usage a lower bound.
  return { requests: 0, refused: 0, requestBytes: 0, responseBytes: 0, byStatus: {}, ...(labels.length ? { usage, usageUnread: 0 } : {}) };
}
const status = (code) => { meter.byStatus[code] = (meter.byStatus[code] || 0) + 1; };

function local(req, res, code) {
  if (code === 403 || code === 429 || code === 400) meter.refused++;
  status(code);
  if (res.headersSent) { res.destroy(); return; }
  const body = BODIES[code];
  res.writeHead(code, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), connection: 'close' });
  res.end(body, () => req.socket.destroy());
}

/** The upstream and the path under it, or null for anything that is not a plain allow-listed origin-form target. */
function route(req) {
  const target = req.url || '';
  if (!target.startsWith('/') || target.startsWith('//')) return null;
  const q = target.indexOf('?');
  const raw = q < 0 ? target : target.slice(0, q);
  const query = q < 0 ? '' : target.slice(q);
  if (/[^\x21-\x7e]|[\\#]/.test(target)) return null;
  // An encoded separator, dot or NUL could mean another path to whoever decodes it next.
  // `%25` too: nothing may decode into one of these on a second pass. `;` is a path parameter to some servers.
  if (/%(2f|5c|2e|00|25|3b)/i.test(raw) || raw.includes(';')) return null;
  const segments = raw.slice(1).split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') return null;
    try { decodeURIComponent(segment); } catch { return null; }
  }
  const up = upstreams.get(segments[0]);
  if (!up) return null;
  const rest = '/' + segments.slice(1).join('/');
  if (!up.methods.includes(req.method)) return null;
  if (!up.paths.some(p => p.endsWith('/') ? rest.startsWith(p) : rest === p || rest.startsWith(p + '/'))) return null;
  return { up, path: up.base.pathname.replace(/\/+$/, '') + rest + query };
}

function forwardHeaders(req, up) {
  const listed = new Set(String(req.headers.connection || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean));
  const out = {};
  for (const [name, value] of Object.entries(req.headers)) {
    const key = name.toLowerCase();
    if (HOP.has(key) || listed.has(key) || CREDENTIAL.has(key) || DROPPED_REQUEST.has(key) || authHeaders.has(key) || key.startsWith('proxy-') || key.startsWith('x-forwarded-')) continue;
    out[key] = value;
  }
  // Identity bodies: the byte meters and the usage pointers read what the upstream actually sent.
  out['accept-encoding'] = 'identity';
  out[up.auth.header.toLowerCase()] = up.credential;
  return out;
}

function pointer(doc, ptr) {
  if (ptr === '') return doc;
  let value = doc;
  for (const token of ptr.slice(1).split('/').map(t => t.replace(/~1/g, '/').replace(/~0/g, '~'))) {
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, token)) return undefined;
    value = value[token];
  }
  return value;
}

/** Bytes of a request or status line and its headers as they were on the wire, near enough: names, values, separators. */
function headBytes(line, rawHeaders) {
  let n = Buffer.byteLength(line) + 2;
  for (let i = 0; i < rawHeaders.length; i += 2) n += Buffer.byteLength(rawHeaders[i]) + Buffer.byteLength(rawHeaders[i + 1] || '') + 4;
  return n;
}

// Forwarded requests not settled yet: a meter read waits for them, briefly, then abandons them.
const inflight = new Set();

function handle(req, res) {
  meter.requests++;
  if (req.method === 'CONNECT' || req.headers.upgrade !== undefined) return local(req, res, 403);
  const found = route(req);
  if (!found) return local(req, res, 403);
  const { up, path } = found;
  const head = headBytes(`${req.method} ${req.url} HTTP/${req.httpVersion}`, req.rawHeaders);
  if (used.requests >= limits.requests || used.responseBytes >= limits.responseBytes || used.requestBytes + head > limits.requestBytes) return local(req, res, 429);
  used.requests++;
  used.requestBytes += head;
  meter.requestBytes += head;
  const eligible = !!(up.usage && Object.keys(up.usage).length);
  const headers = forwardHeaders(req, up);
  if (req.headers['content-length'] !== undefined) headers['content-length'] = req.headers['content-length'];
  const client = up.base.protocol === 'https:' ? https : http;
  const out = client.request({
    protocol: up.base.protocol, hostname: up.base.hostname.replace(/^\[|\]$/g, ''), port: up.base.port || undefined,
    method: req.method, path, headers, agent: false, timeout: UPSTREAM_IDLE_MS,
  });
  let sent = false;
  let answer;
  let settled = false;
  const entry = {};
  inflight.add(entry);
  // Once per request. `unread`: a complete request whose answer could carry usage that was not read.
  const settle = (unread) => {
    if (settled) return;
    settled = true;
    inflight.delete(entry);
    if (unread && eligible && sent) meter.usageUnread++;
  };
  entry.abandon = () => {
    settle(true);
    out.destroy();
    answer?.destroy();
    res.destroy();
  };
  // The request body streams through, counted as it arrives: nothing is held whole, and the limit cuts it mid-way.
  let over = false;
  req.on('data', (chunk) => {
    if (over) return;
    if (used.requestBytes + chunk.length > limits.requestBytes) {
      over = true;
      settle(false);
      out.destroy();
      req.pause();
      return local(req, res, 429);
    }
    used.requestBytes += chunk.length;
    meter.requestBytes += chunk.length;
    if (!out.write(chunk)) { req.pause(); out.once('drain', () => req.resume()); }
  });
  req.on('end', () => {
    if (over) return;
    sent = true;
    out.end();
  });
  // A participant that leaves before its request is whole: the upstream never got a complete request.
  req.on('aborted', () => { if (!sent) { settle(false); out.destroy(); } });
  req.on('error', () => { if (!sent) { settle(false); out.destroy(); } });
  out.on('timeout', () => out.destroy(new Error('idle')));
  out.on('error', () => {
    if (settled) return;
    settle(true);
    if (!res.headersSent && !res.destroyed) local(req, res, 502);
    else res.destroy();
  });
  out.on('response', (response) => {
    answer = response;
    status(response.statusCode);
    const responseHead = headBytes(`HTTP/${response.httpVersion} ${response.statusCode} ${response.statusMessage || ''}`, response.rawHeaders);
    used.responseBytes += responseHead;
    meter.responseBytes += responseHead;
    const outHeaders = {};
    const listed = new Set(String(response.headers.connection || '').toLowerCase().split(',').map(s => s.trim()).filter(Boolean));
    for (const [name, value] of Object.entries(response.headers)) {
      const key = name.toLowerCase();
      if (HOP.has(key) || listed.has(key) || DROPPED_RESPONSE.has(key)) continue;
      outHeaders[key] = value;
    }
    const alive = () => !res.destroyed && !res.writableEnded;
    if (alive()) {
      // A redirect is passed through, never followed.
      res.writeHead(response.statusCode, outHeaders);
      res.flushHeaders();
    }
    // Usage is read from the upstream's answer, whether or not the participant is still there to receive it.
    let capture = eligible && /^application\/([a-z0-9.+-]*\+)?json\b/i.test(String(response.headers['content-type'] || '')) &&
      (!response.headers['content-encoding'] || response.headers['content-encoding'] === 'identity');
    const kept = [];
    let keptSize = 0;
    let cut = false;
    // A participant that stops reading or leaves does not stop the gateway draining the answer to its end.
    res.on('close', () => response.resume());
    response.on('data', (chunk) => {
      if (cut) return;
      if (used.responseBytes + chunk.length > limits.responseBytes) {
        // The budget is spent: every later request is refused before it is forwarded.
        used.responseBytes = limits.responseBytes;
        cut = true;
        meter.refused++;
        settle(true);
        response.destroy();
        res.destroy();
        return;
      }
      used.responseBytes += chunk.length;
      meter.responseBytes += chunk.length;
      if (capture) {
        if (keptSize + chunk.length <= USAGE_CAPTURE) { kept.push(chunk); keptSize += chunk.length; }
        else { capture = false; kept.length = 0; }
      }
      // Written as it arrives: a server-sent event stream reaches the participant unbuffered.
      if (alive() && !res.write(chunk)) { response.pause(); res.once('drain', () => response.resume()); }
    });
    response.on('aborted', () => { settle(true); res.destroy(); });
    response.on('error', () => { settle(true); res.destroy(); });
    response.on('end', () => {
      if (alive()) res.end();
      if (!eligible) return settle(false);
      if (!capture) return settle(true);
      let doc;
      try { doc = JSON.parse(Buffer.concat(kept, keptSize).toString('utf8')); } catch { return settle(true); }
      for (const [label, ptr] of Object.entries(up.usage)) {
        const value = pointer(doc, ptr);
        if (typeof value === 'number' && Number.isFinite(value) && value >= 0) meter.usage[label] = (meter.usage[label] || 0) + value;
      }
      settle(false);
    });
  });
}

const server = http.createServer({ connectionsCheckingInterval: 1000, requestTimeout: 30_000, headersTimeout: 10_000, keepAliveTimeout: 5_000, maxHeaderSize: 16 * 1024 }, handle);
server.maxConnections = 64;
server.maxRequestsPerSocket = 100;
// Neither a tunnel nor a protocol switch: the socket gets a refusal and is closed.
const reject = (req, socket) => {
  meter.requests++;
  meter.refused++;
  status(403);
  socket.on('error', () => undefined);
  socket.end('HTTP/1.1 403 Forbidden\r\ncontent-type: application/json\r\nconnection: close\r\ncontent-length: ' + Buffer.byteLength(BODIES[403]) + '\r\n\r\n' + BODIES[403]);
};
server.on('connect', reject);
server.on('upgrade', reject);
server.on('clientError', (error, socket) => {
  if (socket.writable && !socket.destroyed) {
    meter.refused++;
    status(400);
    socket.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
  }
  socket.destroy();
});

// A meter read waits for forwarded requests to settle, at most this long, then abandons the rest as unread.
const SETTLE_MS = Number(process.env.MIHENK_GATEWAY_SETTLE_MS || 3000);
async function report() {
  const deadline = Date.now() + SETTLE_MS;
  while (inflight.size && Date.now() < deadline) await new Promise(r => setTimeout(r, 25));
  for (const entry of [...inflight]) entry.abandon();
  process.stdout.write(JSON.stringify({ mihenk: 'meter', ...meter }) + '\n');
  meter = fresh();
}
let input = '';
let queue = Promise.resolve();
process.stdin.setEncoding('utf8');
process.stdin.on('data', (data) => {
  input += data;
  let i;
  while ((i = input.indexOf('\n')) >= 0) {
    const line = input.slice(0, i).trim();
    input = input.slice(i + 1);
    if (line === 'meter') queue = queue.then(report);
  }
  if (input.length > 1024) input = '';
});
process.stdin.on('end', () => process.exit(0));
process.stdin.on('error', () => process.exit(0));

server.listen(Number(process.env.MIHENK_GATEWAY_PORT || 8080), process.env.MIHENK_GATEWAY_HOST || '0.0.0.0', () => {
  process.stdout.write(JSON.stringify({ mihenk: 'ready', port: server.address().port }) + '\n');
});
