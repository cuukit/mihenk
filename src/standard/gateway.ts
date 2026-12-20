import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import type { GatewayMeter } from './types.js';

/**
 * The inference gateway's configuration (Docker mode, `--gateway FILE`): the
 * one thing a participant can reach, forwarding only to these upstreams.
 * Credentials are named here by host environment variable, never written.
 */
export type GatewayUpstream = {
  name: string;
  baseUrl: string;
  auth: { header: string; env: string; prefix?: string };
  paths: string[];
  methods: string[];
  /** Label → JSON pointer into a JSON response body; the numbers found are summed. */
  usage?: Record<string, string>;
};
export type GatewayLimits = { requests: number; requestBytes: number; responseBytes: number };
export type GatewayConfig = { upstreams: GatewayUpstream[]; limits: GatewayLimits };
/** A checked configuration with its credentials. `secrets` is never serialised, logged or put in an identity. */
export type LoadedGateway = { readonly config: GatewayConfig; readonly hash: string; readonly secrets: ReadonlyMap<string, string> };

/** The runner-owned gateway program, mounted read-only into the gateway container. */
export const GATEWAY_SCRIPT = fileURLToPath(new URL('../../standard/gateway/gateway.cjs', import.meta.url));
export const GATEWAY_ALIAS = 'mihenk-gateway';
export const GATEWAY_PORT = 8080;

const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'];
const RESERVED_HEADERS = new Set(['host', 'content-length', 'transfer-encoding', 'connection', 'keep-alive', 'upgrade', 'te', 'trailer', 'expect', 'accept-encoding', 'cookie']);
const MAX_REQUEST_BYTES = 256 * 1024 ** 2;

function fail(what: string): never {
  throw new Error('Invalid gateway configuration: ' + what);
}

function exact(value: unknown, required: string[], optional: string[], what: string): asserts value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) fail(what + ' must be an object');
  const keys = Object.keys(value);
  for (const key of keys) if (!required.includes(key) && !optional.includes(key)) fail(`unknown key ${JSON.stringify(key)} in ${what}`);
  for (const key of required) if (!Object.hasOwn(value, key)) fail(`${what} needs ${key}`);
}

const printable = (s: unknown, max: number): s is string => typeof s === 'string' && s.length <= max && /^[\x20-\x7e]*$/.test(s);
const positive = (n: unknown, max: number): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0 && n <= max;

/**
 * Strict: unknown keys are refused. An upstream is https only; `allowInsecure`
 * (tests only, never reachable from the CLI) also admits http to a host under
 * `.test` or `localhost`.
 */
export function parseGatewayConfig(value: unknown, options: { allowInsecure?: boolean } = {}): GatewayConfig {
  exact(value, ['upstreams', 'limits'], [], 'the configuration');
  const { upstreams, limits } = value;
  if (!Array.isArray(upstreams) || upstreams.length < 1 || upstreams.length > 16) fail('upstreams must list 1 to 16 upstreams');
  const names = new Set<string>();
  const parsed = upstreams.map((up: unknown, i): GatewayUpstream => {
    const where = `upstream ${i + 1}`;
    exact(up, ['name', 'baseUrl', 'auth', 'paths', 'methods'], ['usage'], where);
    if (typeof up.name !== 'string' || !/^[a-z0-9-]{1,63}$/.test(up.name)) fail(`${where} name must match [a-z0-9-]{1,63}`);
    if (names.has(up.name)) fail(`duplicate upstream ${up.name}`);
    names.add(up.name);
    if (!printable(up.baseUrl, 2048)) fail(`${where} baseUrl must be a URL`);
    let url: URL;
    try {
      url = new URL(up.baseUrl);
    } catch {
      fail(`${where} baseUrl must be a URL`);
    }
    const local = url.hostname === 'localhost' || url.hostname.endsWith('.localhost') || url.hostname.endsWith('.test');
    if (url.protocol !== 'https:' && !(url.protocol === 'http:' && options.allowInsecure && local)) fail(`${where} baseUrl must be https`);
    if (url.username || url.password || url.search || url.hash || !url.hostname || up.baseUrl.includes('?') || up.baseUrl.includes('#')) {
      fail(`${where} baseUrl must have no credentials, query or fragment`);
    }
    exact(up.auth, ['header', 'env'], ['prefix'], `${where} auth`);
    const { header, env, prefix } = up.auth;
    if (typeof header !== 'string' || !/^[A-Za-z0-9-]{1,64}$/.test(header) || RESERVED_HEADERS.has(header.toLowerCase()) || header.toLowerCase().startsWith('proxy-')) {
      fail(`${where} auth.header must be a plain header name`);
    }
    if (typeof env !== 'string' || !/^[A-Z_][A-Z0-9_]{0,127}$/.test(env) || env.startsWith('MIHENK_')) fail(`${where} auth.env must name an environment variable`);
    if (prefix !== undefined && !printable(prefix, 64)) fail(`${where} auth.prefix must be printable text`);
    if (!Array.isArray(up.paths) || up.paths.length < 1 || up.paths.length > 32) fail(`${where} paths must list 1 to 32 prefixes`);
    for (const p of up.paths) {
      if (typeof p !== 'string' || p.length > 256 || !/^\/[A-Za-z0-9._~\-/]*$/.test(p) || p.includes('//') || p.split('/').some(s => s === '.' || s === '..')) {
        fail(`${where} paths must be plain absolute prefixes`);
      }
    }
    if (!Array.isArray(up.methods) || up.methods.length < 1 || up.methods.some(m => !METHODS.includes(m as string)) || new Set(up.methods).size !== up.methods.length) {
      fail(`${where} methods must be distinct, from ${METHODS.join(', ')}`);
    }
    let usage: Record<string, string> | undefined;
    if (up.usage !== undefined) {
      const entries = up.usage && typeof up.usage === 'object' && !Array.isArray(up.usage) ? Object.entries(up.usage) : fail(`${where} usage must be an object`);
      if (entries.length < 1 || entries.length > 16) fail(`${where} usage must name 1 to 16 labels`);
      for (const [label, ptr] of entries) {
        if (!/^[a-z0-9_-]{1,64}$/.test(label)) fail(`${where} usage labels must match [a-z0-9_-]{1,64}`);
        if (!printable(ptr, 256) || (ptr !== '' && !ptr.startsWith('/')) || /~[^01]|~$/.test(ptr)) fail(`${where} usage.${label} must be a JSON pointer`);
      }
      usage = Object.fromEntries(entries) as Record<string, string>;
    }
    return {
      name: up.name, baseUrl: up.baseUrl, auth: { header, env, ...(prefix !== undefined ? { prefix } : {}) },
      paths: [...up.paths] as string[], methods: [...up.methods] as string[], ...(usage ? { usage } : {}),
    };
  });
  // A label sums across upstreams; the same label in two upstreams is one measure.
  exact(limits, ['requests', 'requestBytes', 'responseBytes'], [], 'limits');
  if (!positive(limits.requests, 1_000_000)) fail('limits.requests must be a positive integer');
  if (!positive(limits.requestBytes, MAX_REQUEST_BYTES)) fail(`limits.requestBytes must be a positive integer up to ${MAX_REQUEST_BYTES}`);
  if (!positive(limits.responseBytes, Number.MAX_SAFE_INTEGER)) fail('limits.responseBytes must be a positive integer');
  return { upstreams: parsed, limits: { requests: limits.requests, requestBytes: limits.requestBytes, responseBytes: limits.responseBytes } };
}

let scriptHash: string | undefined;
/**
 * The environment identity of a gateway: everything that decides what it
 * forwards and how it meters (names, base URLs, auth header and prefix, paths,
 * methods, usage pointers, limits) and the gateway program itself. Never a
 * credential, nor the name of the variable that holds it.
 */
export function gatewayHash(config: GatewayConfig): string {
  scriptHash ??= createHash('sha256').update(readFileSync(GATEWAY_SCRIPT)).digest('hex');
  const upstreams = config.upstreams.map(({ auth: { env: _env, ...auth }, ...rest }) => ({ ...rest, auth }));
  return createHash('sha256').update(JSON.stringify({ upstreams, limits: config.limits, script: scriptHash })).digest('hex');
}

/** Read, check and resolve credentials before any trial. A missing credential is a usage error, never a trial outcome. */
export async function loadGateway(file: string, env: NodeJS.ProcessEnv = process.env, options: { allowInsecure?: boolean } = {}): Promise<LoadedGateway> {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(file, 'utf8'));
  } catch (error) {
    throw new Error(`Cannot read the gateway configuration ${file}: ${(error as NodeJS.ErrnoException).code ?? 'invalid JSON'}`);
  }
  return resolveGateway(parseGatewayConfig(raw, options), env);
}

export function resolveGateway(config: GatewayConfig, env: NodeJS.ProcessEnv = process.env): LoadedGateway {
  const secrets = new Map<string, string>();
  for (const { auth } of config.upstreams) {
    const value = env[auth.env];
    // Named, never shown.
    if (typeof value !== 'string' || !value) throw new Error(`The gateway credential variable ${auth.env} is not set`);
    if (!/^[\x20-\x7e]+$/.test(value)) throw new Error(`The gateway credential variable ${auth.env} holds characters a header cannot carry`);
    secrets.set(auth.env, value);
  }
  return Object.freeze({ config, hash: gatewayHash(config), secrets });
}

/** One meter line from the gateway, checked; anything else is not a measurement. */
export function parseMeter(value: unknown): GatewayMeter | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const { mihenk, requests, refused, requestBytes, responseBytes, byStatus, usage, usageUnread, ...extra } = value as Record<string, unknown>;
  const count = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
  if (mihenk !== 'meter' || Object.keys(extra).length || ![requests, refused, requestBytes, responseBytes].every(count)) return null;
  if (!byStatus || typeof byStatus !== 'object' || Array.isArray(byStatus) || Object.entries(byStatus).some(([k, v]) => !/^[1-5]\d\d$/.test(k) || !count(v))) return null;
  if (usage !== undefined && (!usage || typeof usage !== 'object' || Array.isArray(usage) ||
      Object.entries(usage).some(([k, v]) => !/^[a-z0-9_-]{1,64}$/.test(k) || !(v === null || (typeof v === 'number' && Number.isFinite(v) && v >= 0))))) return null;
  // Usage and its unread count come together: a usage figure without it could pass for complete.
  if ((usage === undefined) !== (usageUnread === undefined) || (usageUnread !== undefined && !count(usageUnread))) return null;
  return {
    requests: requests as number, refused: refused as number, requestBytes: requestBytes as number, responseBytes: responseBytes as number,
    byStatus: { ...(byStatus as Record<string, number>) },
    ...(usage !== undefined ? { usage: { ...(usage as Record<string, number | null>) }, usageUnread: usageUnread as number } : {}),
  };
}

/** The sum of two meters. A usage label measured on neither side stays null. */
export function addMeters(a: GatewayMeter, b: GatewayMeter): GatewayMeter {
  const byStatus = { ...a.byStatus };
  for (const [k, v] of Object.entries(b.byStatus)) byStatus[k] = (byStatus[k] ?? 0) + v;
  let usage: Record<string, number | null> | undefined;
  if (a.usage || b.usage) {
    usage = {};
    for (const key of new Set([...Object.keys(a.usage ?? {}), ...Object.keys(b.usage ?? {})])) {
      const x = a.usage?.[key] ?? null;
      const y = b.usage?.[key] ?? null;
      usage[key] = x === null && y === null ? null : (x ?? 0) + (y ?? 0);
    }
  }
  return {
    requests: a.requests + b.requests, refused: a.refused + b.refused,
    requestBytes: a.requestBytes + b.requestBytes, responseBytes: a.responseBytes + b.responseBytes,
    byStatus, ...(usage ? { usage, usageUnread: (a.usageUnread ?? 0) + (b.usageUnread ?? 0) } : {}),
  };
}

export const EMPTY_METER: Readonly<GatewayMeter> = Object.freeze({ requests: 0, refused: 0, requestBytes: 0, responseBytes: 0, byStatus: {} });
