import { execFile } from 'node:child_process';
import { constants } from 'node:fs';
import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign, verify, type KeyObject } from 'node:crypto';
import { lstat, mkdir, open, readdir, realpath, rmdir, unlink } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

/**
 * A run record: a manifest beside a run file that binds everything a score is
 * computed from, optionally signed. It makes later edits detectable; it does
 * not show that the run itself was honest (docs/standard.md, Run records).
 */
export const RECORD_FORMAT = 'mihenk-standard-record' as const;
export const SIGNATURE_FORMAT = 'mihenk-standard-signature' as const;
export const RECORD_VERSION = 1 as const;
export const MANIFEST_FILE = 'manifest.json';
export const SIGNATURE_FILE = 'signature.json';
/** Read limit for every record file: far above any real run, low enough that a planted giant file cannot exhaust memory. */
const MAX_BYTES = 256 * 1024 * 1024;
const HEX64 = /^[a-f0-9]{64}$/;

export const recordDir = (runFile: string) => runFile + '.record';

/**
 * Canonical JSON: object keys sorted by UTF-16 code units, no whitespace,
 * strings and numbers in ECMAScript's JSON form, encoded as UTF-8. These are
 * the rules of RFC 8785 for the values Mihenk writes (no conformance suite
 * has been run against it). Anything that is not plain JSON is refused.
 */
export function canonical(value: unknown): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new Error('Canonical JSON has no non-finite numbers');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  const proto = value && typeof value === 'object' ? Object.getPrototypeOf(value) : undefined;
  if (proto === Object.prototype || proto === null) {
    const record = value as Record<string, unknown>;
    return '{' + Object.keys(record).sort().map(key => {
      if (record[key] === undefined) throw new Error('Canonical JSON has no undefined values');
      return JSON.stringify(key) + ':' + canonical(record[key]);
    }).join(',') + '}';
  }
  throw new Error('Canonical JSON accepts plain JSON values only');
}

export const sha256 = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');

/** The genesis link: a chain belongs to one record, so entries cannot be spliced in from another. */
const genesis = (recordId: string) => sha256('mihenk-standard-record-chain\n' + recordId);
/** What a signature covers: the manifest hash, under a label of its own so the signature means nothing elsewhere. */
const signedMessage = (manifestSha256: string) => Buffer.from('mihenk-standard-record-v1\n' + manifestSha256, 'utf8');

export type ChainEntry = {
  index: number; run: number; participant: string; task: string; repeat: number; outcome: string;
  /** sha256 of the trial's canonical JSON. */
  trial: string;
  prev: string;
  /** sha256 of this entry's canonical JSON without `hash`. */
  hash: string;
};
export type RunnerSource = { engine: string; commit: string | null; dirty: boolean | null };
export type Manifest = {
  format: typeof RECORD_FORMAT; version: typeof RECORD_VERSION; recordId: string;
  standard: string; revision: number; status: string; suiteHash: string;
  startedAt: string; endedAt: string;
  /** sha256 of the run file's canonical `runtime`: the environment identity and the engine build. */
  environment: string;
  runner: RunnerSource;
  files: { name: 'run'; bytes: number; sha256: string }[];
  trials: ChainEntry[];
  signer: { algorithm: 'ed25519'; keyId: string } | null;
};
export type SignatureFile = {
  format: typeof SIGNATURE_FORMAT; version: typeof RECORD_VERSION; algorithm: 'ed25519';
  keyId: string; publicKey: string; manifestSha256: string; signature: string;
};

/** The key id is the sha256 of the public key's DER (SubjectPublicKeyInfo). */
export const keyIdOf = (key: KeyObject) => sha256(key.export({ type: 'spki', format: 'der' }));

/** A run file's marker: a run written with a record says so, so a deleted record folder is a failure, not an old run. */
export const RECORD_MARKER = { format: RECORD_FORMAT, version: RECORD_VERSION } as const;

// ---------------------------------------------------------------- keys

export type SigningKey = { privateKey: KeyObject; publicKeyPem: string; keyId: string };
export type TrustedKey = { keyId: string; key: KeyObject };

/** Read the signing key from its file. Its content never appears in an error, a report or a record. */
export async function loadSigningKey(file: string): Promise<SigningKey> {
  // One open handle, not followed through a link: what is checked is what is read.
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch((e: NodeJS.ErrnoException) => {
    throw new Error(e.code === 'ELOOP' || e.code === 'EMLINK'
      ? 'The signing key ' + file + ' is a symbolic link; links are not followed'
      : 'Cannot read the signing key file ' + file);
  });
  let pem: Buffer;
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error('The signing key ' + file + ' is not a regular file');
    if (typeof process.getuid === 'function' && info.uid !== process.getuid()) throw new Error('The signing key ' + file + ' is not owned by the user running the benchmark');
    if (info.mode & 0o077) {
      throw new Error(`The signing key ${file} is readable or writable by others (mode ${(info.mode & 0o777).toString(8)}); restrict it to its owner (chmod 600)`);
    }
    pem = await handle.readFile();
  } finally {
    await handle.close();
  }
  let privateKey: KeyObject;
  try {
    privateKey = createPrivateKey({ key: pem, format: 'pem' });
  } catch {
    throw new Error('The signing key ' + file + ' is not a private key in PEM form');
  }
  if (privateKey.asymmetricKeyType !== 'ed25519') throw new Error('The signing key ' + file + ' is not an ed25519 key');
  const publicKey = createPublicKey(privateKey);
  return { privateKey, publicKeyPem: publicKey.export({ type: 'spki', format: 'pem' }).toString(), keyId: keyIdOf(publicKey) };
}

const PEM_BLOCK = /-----BEGIN ([A-Z ]+)-----\r?\n([A-Za-z0-9+/=\r\n]+?)-----END \1-----/g;

/**
 * Trusted public keys from a file of PEM blocks: `--public-key` takes one,
 * `--trusted-keys` one or more. Only `PUBLIC KEY` blocks of ed25519 keys and
 * whitespace are accepted, so a private key passed by mistake is refused.
 */
export async function loadTrustedKeys(file: string, one: boolean): Promise<TrustedKey[]> {
  const text = (await readRegular(file)).bytes?.toString('utf8');
  if (text === undefined) throw new Error('Cannot read the key file ' + file + ' (a regular file is required; links are not followed)');
  const keys: TrustedKey[] = [];
  let rest = text;
  for (const match of text.matchAll(PEM_BLOCK)) {
    if (match[1] !== 'PUBLIC KEY') throw new Error(`The key file ${file} holds a ${match[1]} block; only public keys are accepted`);
    let key: KeyObject;
    try { key = createPublicKey({ key: match[0], format: 'pem' }); } catch { throw new Error('The key file ' + file + ' holds an unreadable public key'); }
    if (key.asymmetricKeyType !== 'ed25519') throw new Error('The key file ' + file + ' holds a key that is not ed25519');
    keys.push({ keyId: keyIdOf(key), key });
    rest = rest.replace(match[0], '');
  }
  if (rest.trim()) throw new Error('The key file ' + file + ' holds something other than PEM public keys');
  if (!keys.length) throw new Error('The key file ' + file + ' holds no public key');
  if (one && keys.length !== 1) throw new Error('--public-key takes exactly one key; use --trusted-keys for several');
  return keys;
}

/** A new ed25519 key pair in DIR: the private key owner-only (0600), never overwriting either file. */
export async function generateKeys(dir: string) {
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const privateFile = path.join(dir, 'signing-key.pem');
  const publicFile = path.join(dir, 'signing-key.pub.pem');
  for (const file of [privateFile, publicFile]) {
    if (await lstat(file).then(() => true, () => false)) throw new Error('Refusing to overwrite ' + file);
  }
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const write = async (file: string, content: string, mode: number) => {
    const handle = await open(file, 'wx', mode);
    try { await handle.writeFile(content); await handle.chmod(mode); } finally { await handle.close(); }
  };
  await write(privateFile, privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), 0o600);
  try {
    await write(publicFile, publicKey.export({ type: 'spki', format: 'pem' }).toString(), 0o644);
  } catch (error) {
    await unlink(privateFile).catch(() => undefined);
    throw error;
  }
  return { keyId: keyIdOf(publicKey), privateKey: privateFile, publicKey: publicFile };
}

// ---------------------------------------------------------------- runner source

/** The commit of the runner's own checkout, when it is one; never the commit of a repository that merely contains it. */
export async function runnerSource(engine: string): Promise<RunnerSource> {
  const root = path.resolve(new URL('../../', import.meta.url).pathname);
  const git = (args: string[]) => promisify(execFile)('git', ['-C', root, ...args], { timeout: 10_000 }).then(r => r.stdout.trim(), () => null);
  const top = await git(['rev-parse', '--show-toplevel']);
  if (!top || await realpath(top).catch(() => null) !== await realpath(root).catch(() => null)) return { engine, commit: null, dirty: null };
  const commit = await git(['rev-parse', 'HEAD']);
  const status = commit ? await git(['status', '--porcelain', '--untracked-files=no']) : null;
  return { engine, commit: commit && /^[a-f0-9]{40,64}$/.test(commit) ? commit : null, dirty: status === null ? null : status !== '' };
}

// ---------------------------------------------------------------- writing

/** Reserve the record folder before any trial, so a run never writes into one that exists. */
export async function reserveRecordDir(runFile: string) {
  try {
    await mkdir(recordDir(runFile), { mode: 0o700 });
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new Error('Refusing to overwrite ' + recordDir(runFile) + ': choose a new --out file');
    throw e;
  }
  return () => rmdir(recordDir(runFile)).catch(() => undefined);
}

type RunData = { status?: unknown; startedAt?: unknown; endedAt?: unknown; runtime?: unknown; runs?: unknown; record?: unknown };

/** One chain entry per trial, in file order: runs in order, each run's trials in order. */
function trialList(data: RunData) {
  const runs = Array.isArray(data.runs) ? data.runs : [];
  const out: { run: number; participant: string; task: string; repeat: number; outcome: string; trial: string }[] = [];
  for (const [run, r] of runs.entries()) {
    if (!isObject(r)) continue;
    const trials = Array.isArray(r.trials) ? r.trials : [];
    for (const t of trials) {
      const field = (name: string) => t && typeof t === 'object' ? t[name] : undefined;
      out.push({
        run, participant: String(r.participant), task: String(field('task')), repeat: Number(field('repeat')),
        outcome: String(field('outcome')), trial: sha256(canonical(t)),
      });
    }
  }
  return out;
}

function chain(recordId: string, data: RunData): ChainEntry[] {
  let prev = genesis(recordId);
  return trialList(data).map((t, index) => {
    const entry = { index, ...t, prev };
    prev = sha256(canonical(entry));
    return { ...entry, hash: prev };
  });
}

const runField = (data: RunData, field: 'revision' | 'suiteHash' | 'version') => {
  const runs = Array.isArray(data.runs) ? data.runs : [];
  const values = [...new Set(runs.map((r: Record<string, unknown>) => r?.[field]))];
  return values.length === 1 ? values[0] : values;
};

/**
 * Write the manifest (and the signature) for a run file that was just
 * written, from the exact bytes written, into the folder reserved for it.
 */
export async function writeRecord(runFile: string, bytes: Uint8Array, runner: RunnerSource, key?: SigningKey) {
  const data = JSON.parse(Buffer.from(bytes).toString('utf8')) as RunData;
  const recordId = randomBytes(16).toString('hex');
  const manifest: Manifest = {
    format: RECORD_FORMAT, version: RECORD_VERSION, recordId,
    standard: String(runField(data, 'version')), revision: runField(data, 'revision') as number, status: String(data.status),
    suiteHash: String(runField(data, 'suiteHash')),
    startedAt: String(data.startedAt), endedAt: String(data.endedAt),
    environment: sha256(canonical(data.runtime)), runner,
    files: [{ name: 'run', bytes: bytes.length, sha256: sha256(bytes) }],
    trials: chain(recordId, data),
    signer: key ? { algorithm: 'ed25519', keyId: key.keyId } : null,
  };
  const manifestText = canonical(manifest) + '\n';
  const dir = recordDir(runFile);
  const write = async (name: string, content: string) => {
    const handle = await open(path.join(dir, name), 'wx', 0o600);
    try { await handle.writeFile(content); } finally { await handle.close(); }
  };
  await write(MANIFEST_FILE, manifestText);
  if (key) {
    const manifestSha256 = sha256(canonical(manifest));
    const signature: SignatureFile = {
      format: SIGNATURE_FORMAT, version: RECORD_VERSION, algorithm: 'ed25519', keyId: key.keyId, publicKey: key.publicKeyPem,
      manifestSha256, signature: sign(null, signedMessage(manifestSha256), key.privateKey).toString('base64'),
    };
    await write(SIGNATURE_FILE, canonical(signature) + '\n');
  }
}

// ---------------------------------------------------------------- reading

/** Read a regular file without following a link at its last component, and without blocking on a FIFO. */
export async function readRegular(file: string): Promise<{ bytes?: Buffer; problem?: string }> {
  let handle;
  try {
    handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return { problem: 'is missing' };
    if (code === 'ELOOP' || code === 'EMLINK') return { problem: 'is a symbolic link; links are not followed' };
    return { problem: 'cannot be read (' + (code ?? 'error') + ')' };
  }
  try {
    const info = await handle.stat();
    if (!info.isFile()) return { problem: 'is not a regular file' };
    if (info.size > MAX_BYTES) return { problem: 'is larger than ' + MAX_BYTES + ' bytes' };
    return { bytes: await handle.readFile() };
  } finally {
    await handle.close();
  }
}

export type Verdict = 'verified' | 'intact-unsigned' | 'failed' | 'no-record';
export type RecordCheck = {
  verdict: Verdict;
  /** What differs, in a fixed order; empty unless the verdict is `failed`. */
  problems: string[];
  /** Facts that are not failures, such as a signature that was not checked against a trusted key. */
  notes: string[];
  keyId: string | null;
  /** The run file's bytes as checked, so a caller scores exactly what was verified. Absent when it could not be read. */
  bytes?: Buffer;
};

const isObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const exact = (v: unknown, keys: string[]): v is Record<string, unknown> =>
  isObject(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const str = (v: unknown) => typeof v === 'string';
const int = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

function validManifest(m: unknown): m is Manifest {
  if (!exact(m, ['format', 'version', 'recordId', 'standard', 'revision', 'status', 'suiteHash', 'startedAt', 'endedAt', 'environment', 'runner', 'files', 'trials', 'signer'])) return false;
  if (m.format !== RECORD_FORMAT || m.version !== RECORD_VERSION || !str(m.recordId) || !/^[a-f0-9]{32}$/.test(m.recordId as string)) return false;
  if (!str(m.standard) || !int(m.revision) || !str(m.status) || !str(m.suiteHash) || !str(m.startedAt) || !str(m.endedAt)) return false;
  if (!str(m.environment) || !HEX64.test(m.environment as string)) return false;
  const r = m.runner;
  if (!exact(r, ['engine', 'commit', 'dirty']) || !str(r.engine) || !(r.commit === null || str(r.commit)) || !(r.dirty === null || typeof r.dirty === 'boolean')) return false;
  if (!Array.isArray(m.files) || m.files.length !== 1 || !m.files.every(f => exact(f, ['name', 'bytes', 'sha256']) && f.name === 'run' && int(f.bytes) && str(f.sha256) && HEX64.test(f.sha256 as string))) return false;
  if (!Array.isArray(m.trials) || !m.trials.every(e => exact(e, ['index', 'run', 'participant', 'task', 'repeat', 'outcome', 'trial', 'prev', 'hash']) &&
    int(e.index) && int(e.run) && str(e.participant) && str(e.task) && typeof e.repeat === 'number' && str(e.outcome) &&
    [e.trial, e.prev, e.hash].every(h => str(h) && HEX64.test(h as string)))) return false;
  const s = m.signer;
  return s === null || (exact(s, ['algorithm', 'keyId']) && s.algorithm === 'ed25519' && str(s.keyId) && HEX64.test(s.keyId as string));
}

function validSignature(s: unknown): s is SignatureFile {
  return exact(s, ['format', 'version', 'algorithm', 'keyId', 'publicKey', 'manifestSha256', 'signature']) &&
    s.format === SIGNATURE_FORMAT && s.version === RECORD_VERSION && s.algorithm === 'ed25519' &&
    str(s.keyId) && HEX64.test(s.keyId as string) && str(s.publicKey) && str(s.manifestSha256) && HEX64.test(s.manifestSha256 as string) &&
    str(s.signature) && /^[A-Za-z0-9+/]+={0,2}$/.test(s.signature as string);
}

/** Parse a record file that must be canonical JSON plus one newline: any whitespace, line-ending or key-order change fails. */
function parseCanonical(name: string, bytes: Buffer, problems: string[]): unknown {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch {
    problems.push(`${name} is not valid JSON (truncated or corrupt)`);
    return undefined;
  }
  let expected: string;
  try { expected = canonical(value) + '\n'; } catch { expected = ''; }
  if (!Buffer.from(expected, 'utf8').equals(bytes)) {
    problems.push(`${name} is not in canonical form (whitespace, line endings, encoding or key order changed)`);
  }
  return value;
}

type Listed = { run: number; participant: string; task: string; repeat: number; trial: string };
const describe = (e: Listed, position: number) => `trial ${position + 1} (run ${e.run + 1} ${JSON.stringify(e.participant)}, task ${e.task}, repeat ${e.repeat})`;

/** Name every trial that is edited, missing, unlisted or moved, comparing the record's list with the run file's. */
function compareTrials(recorded: Listed[], found: Listed[]): string[] {
  if (recorded.length === found.length && recorded.every((e, i) => e.trial === found[i]!.trial)) return [];
  const out: string[] = [];
  if (recorded.length !== found.length) out.push(`the run file has ${found.length} trials; the record lists ${recorded.length}`);
  const counts = (list: Listed[]) => list.reduce((m, e) => m.set(e.trial, (m.get(e.trial) ?? 0) + 1), new Map<string, number>());
  const inRecord = counts(recorded);
  const inFile = counts(found);
  const sameSlot = (a: Listed, b: Listed) => a.run === b.run && a.task === b.task && a.repeat === b.repeat;
  // An edit, or a trial swapped in from another run, keeps its slot: same position, run, task and repeat, other content.
  const edited = new Set<number>();
  for (const [i, e] of found.entries()) {
    const at = recorded[i];
    if (at && at.trial !== e.trial && sameSlot(at, e) && !inRecord.has(e.trial) && !inFile.has(at.trial)) {
      out.push(`${describe(e, i)} differs from the record (edited or replaced)`);
      edited.add(i);
    }
  }
  const keep = (list: Listed[], other: Map<string, number>, missing: (e: Listed, i: number) => string) => {
    const budget = new Map(other);
    const kept: { e: Listed; i: number }[] = [];
    for (const [i, e] of list.entries()) {
      if (edited.has(i)) continue;
      if (budget.get(e.trial)) {
        budget.set(e.trial, budget.get(e.trial)! - 1);
        kept.push({ e, i });
      } else {
        out.push(missing(e, i));
      }
    }
    return kept;
  };
  const keptRecorded = keep(recorded, inFile, (e, i) => `missing: recorded ${describe(e, i)} is not in the run file`);
  const keptFound = keep(found, inRecord, (e, i) => `unlisted: ${describe(e, i)} is not in the record (added or edited)`);
  for (const [k, { e, i }] of keptFound.entries()) {
    const was = keptRecorded[k]!;
    if (was.e.trial !== e.trial) out.push(`reordered: position ${i + 1} holds ${describe(e, i).replace(/^trial \d+ /, '')}; the record has ${describe(was.e, was.i).replace(/^trial \d+ /, '')} there`);
  }
  return out;
}

/**
 * Check a run file against its record: every hash, the chain, the manifest
 * hash and the signature. Deterministic: the same files give the same result.
 * With trusted keys, `verified` needs a valid signature by one of them;
 * without, a consistent record is at most `intact-unsigned`.
 */
export async function verifyRecord(runFile: string, trusted?: TrustedKey[]): Promise<RecordCheck> {
  const problems: string[] = [];
  const notes: string[] = [];
  const result = (bytes?: Buffer, keyId: string | null = null, verdict?: Verdict): RecordCheck =>
    ({ verdict: problems.length ? 'failed' : verdict ?? 'intact-unsigned', problems, notes, keyId, ...(bytes ? { bytes } : {}) });

  const run = await readRegular(runFile);
  if (!run.bytes) {
    problems.push('the run file ' + run.problem);
    return result();
  }
  let data: RunData | undefined;
  try { data = JSON.parse(run.bytes.toString('utf8')); } catch { /* reported below, against the record */ }
  const marked = isObject(data) && Object.hasOwn(data, 'record');

  const dir = recordDir(runFile);
  const dirInfo = await lstat(dir).catch((e: NodeJS.ErrnoException) => e.code === 'ENOENT' ? null : e);
  if (dirInfo === null) {
    if (marked) {
      problems.push('the run file says it was written with a record, but the record folder ' + path.basename(dir) + ' is missing');
      return result(run.bytes);
    }
    if (!isObject(data)) problems.push('the run file is not valid JSON');
    return { ...result(run.bytes), verdict: problems.length ? 'failed' : 'no-record' };
  }
  if (dirInfo instanceof Error || dirInfo.isSymbolicLink() || !dirInfo.isDirectory()) {
    problems.push('the record folder ' + path.basename(dir) + (dirInfo instanceof Error ? ' cannot be read' : dirInfo.isSymbolicLink() ? ' is a symbolic link; links are not followed' : ' is not a directory'));
    return result(run.bytes);
  }
  if (isObject(data) && !(marked && isObject(data.record) && data.record.format === RECORD_FORMAT && data.record.version === RECORD_VERSION)) {
    problems.push('the run file does not carry the record marker the runner writes');
  }

  const names = (await readdir(dir)).sort();
  for (const name of names) {
    if (name !== MANIFEST_FILE && name !== SIGNATURE_FILE) problems.push(`unlisted file in the record folder: ${name}`);
  }

  const manifestRead = await readRegular(path.join(dir, MANIFEST_FILE));
  if (!manifestRead.bytes) {
    problems.push(MANIFEST_FILE + ' ' + manifestRead.problem);
    return result(run.bytes);
  }
  const manifest = parseCanonical(MANIFEST_FILE, manifestRead.bytes, problems);
  if (manifest === undefined) return result(run.bytes);
  if (!validManifest(manifest)) {
    problems.push(MANIFEST_FILE + ' does not have the record format (missing, unknown or invalid fields)');
    return result(run.bytes);
  }
  const manifestSha256 = sha256(canonical(manifest));

  // The manifest's own chain: each entry hashes to its recorded hash and links to the one before.
  let prev = genesis(manifest.recordId);
  for (const [i, entry] of manifest.trials.entries()) {
    const { hash, ...body } = entry;
    if (entry.index !== i) problems.push(`${MANIFEST_FILE}: chain entry ${i + 1} has index ${entry.index + 1}`);
    if (entry.prev !== prev) problems.push(`${MANIFEST_FILE}: chain entry ${i + 1} does not link to the entry before it (removed, inserted or reordered)`);
    if (sha256(canonical(body)) !== hash) problems.push(`${MANIFEST_FILE}: chain entry ${i + 1} does not match its own hash`);
    prev = hash;
  }

  // The run file against the record.
  const file = manifest.files[0]!;
  const found = sha256(run.bytes);
  if (found !== file.sha256) {
    problems.push(`the run file differs from the record: sha256 ${found}, recorded ${file.sha256}` +
      (run.bytes.length !== file.bytes ? ` (${run.bytes.length} bytes, recorded ${file.bytes})` : ''));
  }
  if (!isObject(data)) {
    problems.push('the run file is not valid JSON');
  } else {
    problems.push(...compareTrials(manifest.trials, trialList(data)));
    const compare = (what: string, recorded: unknown, actual: unknown) => {
      if (canonical(recorded ?? null) !== canonical(actual ?? null)) problems.push(`the record's ${what} ${JSON.stringify(recorded)} does not match the run file's ${JSON.stringify(actual ?? null)}`);
    };
    compare('method revision', manifest.revision, runField(data, 'revision'));
    compare('standard version', manifest.standard, runField(data, 'version'));
    compare('suite fingerprint', manifest.suiteHash, runField(data, 'suiteHash'));
    compare('status', manifest.status, data.status);
    compare('start time', manifest.startedAt, data.startedAt);
    compare('end time', manifest.endedAt, data.endedAt);
    let environment: string | null = null;
    try { environment = sha256(canonical(data.runtime)); } catch { /* not plain JSON: differs */ }
    if (environment !== manifest.environment) problems.push('the record\'s environment identity does not match the run file\'s runtime');
    const engine = isObject(data.runtime) ? data.runtime.engine : undefined;
    if (engine !== manifest.runner.engine) problems.push('the record\'s runner build does not match the run file\'s engine build');
  }

  // The signature.
  if (!names.includes(SIGNATURE_FILE)) {
    if (manifest.signer) problems.push(`the manifest declares a signer (key id ${manifest.signer.keyId}) but ${SIGNATURE_FILE} is missing`);
    else notes.push('unsigned record');
    return result(run.bytes);
  }
  if (!manifest.signer) problems.push(`${SIGNATURE_FILE} is present but the manifest declares no signer`);
  const sigRead = await readRegular(path.join(dir, SIGNATURE_FILE));
  if (!sigRead.bytes) {
    problems.push(SIGNATURE_FILE + ' ' + sigRead.problem);
    return result(run.bytes);
  }
  const sig = parseCanonical(SIGNATURE_FILE, sigRead.bytes, problems);
  if (sig === undefined) return result(run.bytes);
  if (!validSignature(sig)) {
    problems.push(SIGNATURE_FILE + ' does not have the signature format');
    return result(run.bytes);
  }
  let publicKey: KeyObject | undefined;
  try { publicKey = createPublicKey({ key: sig.publicKey, format: 'pem' }); } catch { /* reported below */ }
  if (!publicKey || publicKey.asymmetricKeyType !== 'ed25519') {
    problems.push(SIGNATURE_FILE + ' does not hold an ed25519 public key');
    return result(run.bytes, sig.keyId);
  }
  if (keyIdOf(publicKey) !== sig.keyId) problems.push(`${SIGNATURE_FILE}: the key id does not match its public key`);
  if (manifest.signer && manifest.signer.keyId !== sig.keyId) {
    problems.push(`the signature is by key id ${sig.keyId}; the manifest declares key id ${manifest.signer.keyId}`);
  }
  if (sig.manifestSha256 !== manifestSha256) {
    problems.push(`the signature covers another manifest (sha256 ${sig.manifestSha256}; this manifest is ${manifestSha256})`);
  }
  // With trusted keys the signature is checked with the caller's own key, never with the one the record carries.
  const trustedKey = trusted?.find(k => k.keyId === sig.keyId)?.key;
  if (!verify(null, signedMessage(sig.manifestSha256), trustedKey ?? publicKey, Buffer.from(sig.signature, 'base64'))) {
    problems.push(trustedKey ? 'the signature is invalid for the trusted key its key id names' : 'the signature is invalid for its public key');
  }
  if (!trusted) {
    notes.push(`signed by key id ${sig.keyId}, not checked against a trusted key`);
    return result(run.bytes, sig.keyId);
  }
  if (!trustedKey) problems.push(`signed by an untrusted key (key id ${sig.keyId})`);
  return result(run.bytes, sig.keyId, 'verified');
}

/** One line for a person: the verdict and why. */
export function describeRecord(check: RecordCheck): string {
  if (check.verdict === 'verified') return `verified (signed by trusted key id ${check.keyId})`;
  if (check.verdict === 'no-record') return 'no record';
  if (check.verdict === 'failed') return 'FAILED: ' + check.problems.join('; ');
  return check.keyId ? `intact, signed by key ${check.keyId} that was not checked against a trusted key` : 'intact, no signature';
}

/** The record status a report carries for a run. */
export function recordStatus(check: RecordCheck) {
  return {
    status: check.verdict, summary: describeRecord(check), keyId: check.keyId,
    ...(check.verdict === 'failed' ? { problems: check.problems } : {}),
  };
}
export type RecordStatus = ReturnType<typeof recordStatus>;

/** Why a result with this record is not publishable, beyond the candidate's own status. */
export function recordReason(check: RecordCheck): string | null {
  if (check.verdict === 'verified') return null;
  if (check.verdict === 'no-record') return 'no record';
  if (check.verdict === 'failed') return 'record failed verification';
  return check.keyId ? 'record signer not checked against a trusted key' : 'unsigned record';
}
