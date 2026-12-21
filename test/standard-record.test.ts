import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, sign } from 'node:crypto';
import { chmod, cp, mkdir, readdir, readFile, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli.js';
import { evaluateTrial } from '../src/standard/engine.js';
import { canonical, keyIdOf, loadTrustedKeys, sha256, verifyRecord, type Manifest, type SignatureFile } from '../src/standard/record.js';
import type { Task, Trial } from '../src/standard/types.js';
import { tempDir } from './helpers/env.js';

// Trials are scripted: these tests are about the record around them, not the engine.
vi.mock('../src/standard/engine.js', async (actual) => {
  const real = await actual<typeof import('../src/standard/engine.js')>();
  return { ...real, evaluateTrial: vi.fn(real.evaluateTrial) };
});
let elapsed = 0;
const scripted = async (task: Task, repeat: number): Promise<Trial> =>
  ({ task: task.id, repeat, outcome: 'passed', help: 0, clarifications: 0, elapsedMs: ++elapsed });
beforeEach(() => { vi.mocked(evaluateTrial).mockImplementation(scripted); });

const example = path.resolve('standard/example');
const participant = [process.execPath, path.join(example, 'reference.cjs')];

async function standard(...args: string[]) {
  let out = '';
  const code = await main(['standard', ...args], s => out += s);
  return { code, out };
}
async function run(out: string, ...flags: string[]) {
  const { out: text } = await standard('run', example, '--participant', path.basename(out, '.json'), '--model', 'm', '--environment', 'e', '--out', out, ...flags, '--', ...participant);
  return JSON.parse(text);
}

let t: Awaited<ReturnType<typeof tempDir>>;
let keyA: string; let pubA: string; let keyB: string; let pubB: string;
/** Two signed runs of the same suite, kept as originals; each test works on copies. */
let signedA: string; let signedB: string; let unsigned: string;

beforeAll(async () => {
  vi.mocked(evaluateTrial).mockImplementation(scripted);
  t = await tempDir('standard-record');
  for (const name of ['a', 'b']) {
    const { out } = await standard('keygen', path.join(t.dir, 'keys-' + name));
    expect(out).toMatch(/key id [a-f0-9]{64}/);
  }
  keyA = path.join(t.dir, 'keys-a', 'signing-key.pem'); pubA = path.join(t.dir, 'keys-a', 'signing-key.pub.pem');
  keyB = path.join(t.dir, 'keys-b', 'signing-key.pem'); pubB = path.join(t.dir, 'keys-b', 'signing-key.pub.pem');
  await mkdir(path.join(t.dir, 'originals'));
  signedA = path.join(t.dir, 'originals', 'a.json');
  signedB = path.join(t.dir, 'originals', 'b.json');
  unsigned = path.join(t.dir, 'originals', 'u.json');
  await run(signedA, '--sign-key', keyA);
  await run(signedB, '--sign-key', keyA);
  await run(unsigned);
});
afterAll(async () => { await t.cleanup(); });

let n = 0;
/** A copy of a run file and its record folder, in a folder of its own. */
async function copy(file: string) {
  const dir = path.join(t.dir, 'case-' + ++n);
  await mkdir(dir);
  const to = path.join(dir, path.basename(file));
  await cp(file, to);
  await cp(file + '.record', to + '.record', { recursive: true });
  return to;
}
const trustA = () => loadTrustedKeys(pubA, true);
async function failed(file: string, ...reasons: RegExp[]) {
  const check = await verifyRecord(file, await trustA());
  expect(check.verdict).toBe('failed');
  for (const reason of reasons) expect(check.problems.join('\n')).toMatch(reason);
  return check;
}
const manifestOf = async (file: string) => JSON.parse(await readFile(file + '.record/manifest.json', 'utf8')) as Manifest;
const signatureOf = async (file: string) => JSON.parse(await readFile(file + '.record/signature.json', 'utf8')) as SignatureFile;
const writeCanonical = (file: string, value: unknown) => writeFile(file, canonical(value) + '\n');
/** Edit the run file as JSON and write it back in the runner's own layout. */
async function editRun(file: string, edit: (data: any) => void) {
  const data = JSON.parse(await readFile(file, 'utf8'));
  edit(data);
  await writeFile(file, JSON.stringify(data, null, 2) + '\n');
}

describe('a run record as written', () => {
  it('verifies against the signer, is intact without a trusted key, and binds what the score depends on', async () => {
    const trusted = await verifyRecord(signedA, await trustA());
    expect(trusted).toMatchObject({ verdict: 'verified', problems: [] });
    const open = await verifyRecord(signedA);
    expect(open.verdict).toBe('intact-unsigned');
    expect(open.notes.join()).toMatch(/signed by key id [a-f0-9]{64}, not checked against a trusted key/);
    const plain = await verifyRecord(unsigned, await trustA());
    expect(plain).toMatchObject({ verdict: 'intact-unsigned', notes: ['unsigned record'], keyId: null });

    const data = JSON.parse(await readFile(signedA, 'utf8'));
    const m = await manifestOf(signedA);
    expect(m).toMatchObject({
      format: 'mihenk-standard-record', version: 1, revision: data.runs[0].revision, suiteHash: data.runs[0].suiteHash,
      status: 'complete', startedAt: data.startedAt, endedAt: data.endedAt, environment: sha256(canonical(data.runtime)),
      runner: { engine: data.runtime.engine }, files: [{ name: 'run', sha256: sha256(await readFile(signedA)) }],
      signer: { algorithm: 'ed25519', keyId: trusted.keyId },
    });
    expect(m.trials).toHaveLength(18);
    expect(m.trials.map(e => e.trial)).toEqual(data.runs[0].trials.map((x: Trial) => sha256(canonical(x))));
    expect(m.trials.slice(1).every((e, i) => e.prev === m.trials[i]!.hash)).toBe(true);
    expect(data.record).toEqual({ format: 'mihenk-standard-record', version: 1 });
  });

  it('keeps the private key out of every output and file, and the record files owner-only', async () => {
    const secret = (await readFile(keyA, 'utf8')).split('\n')[1]!;
    for (const file of [signedA, signedA + '.record/manifest.json', signedA + '.record/signature.json']) {
      expect(await readFile(file, 'utf8')).not.toContain(secret);
      expect((await stat(file)).mode & 0o777).toBe(0o600);
    }
    expect((await stat(signedA + '.record')).mode & 0o777).toBe(0o700);
    expect((await stat(keyA)).mode & 0o777).toBe(0o600);
  });

  it('gives the same result on every verification of the same files', async () => {
    const one = await verifyRecord(signedA, await trustA());
    const two = await verifyRecord(signedA, await trustA());
    expect(two).toEqual(one);
    const bad = await copy(signedA);
    await editRun(bad, d => { d.runs[0].trials.splice(2, 1); d.runs[0].trials.push({ ...d.runs[0].trials[0], elapsedMs: 999 }); });
    const first = await verifyRecord(bad, await trustA());
    expect(await verifyRecord(bad, await trustA())).toEqual(first);
    expect((await standard('verify', bad)).out).toBe((await standard('verify', bad)).out);
  });
});

describe('abuse cases: each fails verification with its reason', () => {
  it('one byte of a trial result edited', async () => {
    const file = await copy(signedA);
    const text = await readFile(file, 'utf8');
    const data = JSON.parse(text);
    const third = data.runs[0].trials[2] as Trial;
    const before = `"elapsedMs": ${third.elapsedMs}\n`;
    const at = text.indexOf(before, text.indexOf(`"task": "${third.task}"`, text.indexOf(`"repeat": ${third.repeat}`) - 200));
    expect(at).toBeGreaterThan(0);
    // One byte: the last digit, same length.
    const digit = at + before.length - 2;
    await writeFile(file, text.slice(0, digit) + String((Number(text[digit]) + 1) % 10) + text.slice(digit + 1));
    expect((await readFile(file)).length).toBe(Buffer.byteLength(text));
    await failed(file, /the run file differs from the record: sha256 [a-f0-9]{64}, recorded [a-f0-9]{64}$/m, /trial 3 \(run 1 "a", task \S+, repeat 1\) differs from the record/);
  });

  it('the evidence kept beside the trials edited (the saved report; a standard run keeps no other log)', async () => {
    const file = await copy(signedA);
    await editRun(file, d => { d.report.publishable = true; });
    const check = await failed(file, /the run file differs from the record/);
    expect(check.problems.join()).not.toMatch(/trial/);
  });

  it('a trial deleted', async () => {
    const file = await copy(signedA);
    await editRun(file, d => d.runs[0].trials.splice(4, 1));
    await failed(file, /the run file has 17 trials; the record lists 18/, /missing: recorded trial 5 \(run 1 "a", task \S+, repeat 1\) is not in the run file/);
  });

  it('a trial added', async () => {
    const file = await copy(signedA);
    await editRun(file, d => d.runs[0].trials.push({ ...d.runs[0].trials[0], repeat: 4 }));
    await failed(file, /the run file has 19 trials; the record lists 18/, /unlisted: trial 19 \(run 1 "a", task \S+, repeat 4\) is not in the record/);
  });

  it('two trials reordered', async () => {
    const file = await copy(signedA);
    await editRun(file, d => { const t = d.runs[0].trials; [t[1], t[6]] = [t[6], t[1]]; });
    const check = await failed(file, /reordered: position 2 holds/, /reordered: position 7 holds/);
    expect(check.problems.join()).not.toMatch(/missing|unlisted/);
  });

  it('a trial swapped in from another run of the same suite', async () => {
    const file = await copy(signedA);
    const other = JSON.parse(await readFile(signedB, 'utf8'));
    const mine = JSON.parse(await readFile(file, 'utf8'));
    // Same slot, other content: a swap between identical trials changes nothing a score reads.
    expect(other.runs[0].trials[1]).toMatchObject({ task: mine.runs[0].trials[1].task, repeat: mine.runs[0].trials[1].repeat });
    expect(other.runs[0].trials[1]).not.toEqual(mine.runs[0].trials[1]);
    await editRun(file, d => { d.runs[0].trials[1] = other.runs[0].trials[1]; });
    await failed(file, /trial 2 \(run 1 "a", task \S+, repeat 1\) differs from the record \(edited or replaced\)/);
  });

  it('the manifest truncated', async () => {
    const file = await copy(signedA);
    const manifest = file + '.record/manifest.json';
    const bytes = await readFile(manifest);
    await writeFile(manifest, bytes.subarray(0, bytes.length >> 1));
    await failed(file, /manifest.json is not valid JSON \(truncated or corrupt\)/);
  });

  it('the suite fingerprint changed in the manifest', async () => {
    const file = await copy(signedA);
    await writeCanonical(file + '.record/manifest.json', { ...await manifestOf(file), suiteHash: 'f'.repeat(64) });
    await failed(file, /the record's suite fingerprint "f{64}" does not match the run file's "[a-f0-9]{64}"/, /the signature covers another manifest/);
  });

  it('the method revision changed in the manifest', async () => {
    const file = await copy(unsigned);
    await writeCanonical(file + '.record/manifest.json', { ...await manifestOf(file), revision: 3 });
    await failed(file, /the record's method revision 3 does not match the run file's 2/);
  });

  it('a valid signed record replayed onto another run\'s files', async () => {
    const file = await copy(signedB);
    await rm(file + '.record', { recursive: true });
    await cp(signedA + '.record', file + '.record', { recursive: true });
    // The record itself is still validly signed by the trusted key: only its binding to these files fails.
    await failed(file, /the run file differs from the record/, /differs from the record \(edited or replaced\)|the record's start time/);
  });

  it('a signature made by a different key', async () => {
    const file = await copy(signedA);
    const pem = (await readFile(keyB, 'utf8'));
    const { createPrivateKey, createPublicKey } = await import('node:crypto');
    const b = createPrivateKey(pem);
    const sig = await signatureOf(file);
    const forged: SignatureFile = {
      ...sig, keyId: keyIdOf(createPublicKey(b)), publicKey: createPublicKey(b).export({ type: 'spki', format: 'pem' }).toString(),
      signature: sign(null, Buffer.from('mihenk-standard-record-v1\n' + sig.manifestSha256), b).toString('base64'),
    };
    await writeCanonical(file + '.record/signature.json', forged);
    await failed(file, /the signature is by key id [a-f0-9]{64}; the manifest declares key id [a-f0-9]{64}/, /signed by an untrusted key/);
    // The signature bytes of B under A's public key: invalid.
    await writeCanonical(file + '.record/signature.json', { ...sig, signature: forged.signature });
    await failed(file, /the signature is invalid for the trusted key its key id names/);
    expect((await verifyRecord(file)).problems.join()).toMatch(/the signature is invalid for its public key/);
    // A whole record re-signed by B, signer included: consistent, but B is not trusted.
    const resigned = await copy(signedA);
    const m = { ...await manifestOf(resigned), signer: { algorithm: 'ed25519' as const, keyId: forged.keyId } };
    await writeCanonical(resigned + '.record/manifest.json', m);
    const h = sha256(canonical(m));
    await writeCanonical(resigned + '.record/signature.json', { ...forged, manifestSha256: h, signature: sign(null, Buffer.from('mihenk-standard-record-v1\n' + h), b).toString('base64') });
    await failed(resigned, /signed by an untrusted key \(key id [a-f0-9]{64}\)/);
    expect((await verifyRecord(resigned)).verdict).toBe('intact-unsigned');
  });

  it('a signature.json whose public key was swapped but whose key id still names the trusted key', async () => {
    const file = await copy(signedA);
    const { createPrivateKey, createPublicKey } = await import('node:crypto');
    const b = createPrivateKey(await readFile(keyB, 'utf8'));
    const sig = await signatureOf(file);
    await writeCanonical(file + '.record/signature.json', {
      ...sig, publicKey: createPublicKey(b).export({ type: 'spki', format: 'pem' }).toString(),
      signature: sign(null, Buffer.from('mihenk-standard-record-v1\n' + sig.manifestSha256), b).toString('base64'),
    });
    await failed(file, /the key id does not match its public key/, /the signature is invalid for the trusted key its key id names/);
  });

  it('a trusted-keys file without the signer', async () => {
    const file = await copy(signedA);
    const both = path.join(t.dir, 'both.pem');
    await writeFile(both, (await readFile(pubB, 'utf8')) + (await readFile(pubA, 'utf8')));
    expect((await verifyRecord(file, await loadTrustedKeys(pubB, false))).problems.join()).toMatch(/signed by an untrusted key/);
    expect((await verifyRecord(file, await loadTrustedKeys(both, false))).verdict).toBe('verified');
  });

  it('a manifest that declares a signer with its signature file missing', async () => {
    const file = await copy(signedA);
    await rm(file + '.record/signature.json');
    await failed(file, /the manifest declares a signer \(key id [a-f0-9]{64}\) but signature.json is missing/);
    // And the converse: a signature beside a manifest that declares none.
    const plain = await copy(unsigned);
    await cp(signedA + '.record/signature.json', plain + '.record/signature.json');
    await failed(plain, /signature.json is present but the manifest declares no signer/);
  });

  it('links and non-regular files where record files are expected, never followed', async () => {
    const linked = await copy(signedA);
    await rename(linked, linked + '.real');
    await symlink(linked + '.real', linked);
    await failed(linked, /the run file is a symbolic link; links are not followed/);

    const manifest = await copy(signedA);
    await rename(manifest + '.record/manifest.json', manifest + '.manifest');
    await symlink(manifest + '.manifest', manifest + '.record/manifest.json');
    await failed(manifest, /manifest.json is a symbolic link; links are not followed/);

    const folder = await copy(signedA);
    await rename(folder + '.record', folder + '.elsewhere');
    await symlink(folder + '.elsewhere', folder + '.record');
    await failed(folder, /the record folder a.json.record is a symbolic link/);

    const fifo = await copy(signedA);
    await rm(fifo + '.record/signature.json');
    execFileSync('mkfifo', [fifo + '.record/signature.json']);
    await failed(fifo, /signature.json is not a regular file/);
  });

  it('an extra unlisted file in the record folder', async () => {
    const file = await copy(signedA);
    await writeFile(file + '.record/signature-2.json', '{}');
    const check = await failed(file, /unlisted file in the record folder: signature-2.json/);
    expect(check.problems).toHaveLength(1);
  });

  it('a CRLF or whitespace change in a JSON file', async () => {
    const run = await copy(signedA);
    await writeFile(run, (await readFile(run, 'utf8')).replace(/\n/g, '\r\n'));
    const check = await failed(run, /the run file differs from the record/);
    expect(check.problems.join()).not.toMatch(/trial/);
    const manifest = await copy(signedA);
    await writeFile(manifest + '.record/manifest.json', JSON.stringify(await manifestOf(manifest), null, 1) + '\n');
    await failed(manifest, /manifest.json is not in canonical form/);
    const sig = await copy(signedA);
    await writeFile(sig + '.record/signature.json', (await readFile(sig + '.record/signature.json', 'utf8')).replace('\n', '\r\n'));
    await failed(sig, /signature.json is not in canonical form/);
  });

  it('a deleted record folder is a failure, not an old run', async () => {
    const file = await copy(signedA);
    await rm(file + '.record', { recursive: true });
    await failed(file, /written with a record, but the record folder a.json.record is missing/);
  });
});

describe('commands that print or compute from a run', () => {
  it('verify prints a verdict and exits 0 only when verified: 1 failed, 3 intact, 4 no record', async () => {
    let r = await standard('verify', signedA, '--public-key', pubA);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/: verified\n  signed by trusted key id [a-f0-9]{64}\n$/);
    r = await standard('verify', unsigned, '--public-key', pubA);
    expect(r).toMatchObject({ code: 3, out: expect.stringMatching(/: intact, no signature\n  note: unsigned record\n$/) });
    // A signature by a key nobody trusts is never headed as unsigned, nor as verified.
    r = await standard('verify', signedA);
    expect(r).toMatchObject({ code: 3, out: expect.stringMatching(/: intact, signed by key [a-f0-9]{64} that was not checked against a trusted key\n/) });
    const bad = await copy(signedA);
    await editRun(bad, d => d.runs[0].trials.splice(0, 1));
    r = await standard('verify', bad, '--trusted-keys', pubA);
    expect(r.code).toBe(1);
    expect(r.out).toMatch(/: FAILED\n  - the run file differs from the record/);
    expect(r.out).toMatch(/\n  - missing: recorded trial 1 /);
    await expect(standard('verify', signedA, '--public-key', pubA, '--trusted-keys', pubA)).rejects.toThrow(/not both/);
    await expect(standard('verify', signedA, '--public-key', keyA)).rejects.toThrow(/PRIVATE KEY block; only public keys/);
  });

  it('score states the record status, labels a run without a record and refuses paired figures from a failed record', async () => {
    const verified = await standard('score', example, signedA, '--public-key', pubA);
    const scored = JSON.parse(verified.out);
    expect(scored.results[0].record).toMatchObject({ status: 'verified', summary: expect.stringMatching(/^verified/) });
    expect(scored.unpublishable).toEqual(['experimental candidate']);
    expect(scored.publishable).toBe(false);
    const open = JSON.parse((await standard('score', example, unsigned)).out);
    expect(open.results[0].record).toMatchObject({ status: 'intact-unsigned', summary: 'intact, no signature' });
    expect(open.unpublishable).toEqual(['experimental candidate', 'unsigned record']);

    const old = path.join(t.dir, 'old.json');
    await writeFile(old, JSON.stringify((({ record: _, ...rest }) => rest)(JSON.parse(await readFile(unsigned, 'utf8')))));
    const legacy = JSON.parse((await standard('score', example, old)).out);
    expect(legacy.results[0].record).toMatchObject({ status: 'no-record', summary: 'no record' });
    expect(legacy.unpublishable).toEqual(['experimental candidate', 'no record']);
    expect(legacy.results[0].mihenkScore).toEqual(open.results[0].mihenkScore);
    expect((await standard('verify', old)).code).toBe(4);

    const bad = await copy(signedB);
    await editRun(bad, d => { d.runs[0].trials[0].elapsedMs += 1; });
    const failedScore = await standard('score', example, bad);
    expect(failedScore.code).toBe(1);
    const single = JSON.parse(failedScore.out);
    expect(single.recordAlert).toMatch(/^RECORD FAILED: .*b.json: FAILED: the run file differs/);
    expect(single.results[0].record).toMatchObject({ status: 'failed', summary: expect.stringMatching(/^FAILED: the run file differs/) });
    expect(single.unpublishable).toContain('record failed verification');
    await expect(standard('lift', example, signedA, bad)).rejects.toThrow(/Refusing paired figures: the record check FAILED\. .*b.json: FAILED: the run file differs/);
    await expect(standard('lift', example, bad, old)).rejects.toThrow(/Refusing paired figures/);
    const lifted = JSON.parse((await standard('lift', example, signedA, old)).out);
    expect(lifted.results.map((x: { record: { status: string } }) => x.record.status)).toEqual(['intact-unsigned', 'no-record']);
  });

  it('strip attack: a signed run edited, its marker removed and its folder deleted is never accepted once keys are given', async () => {
    const file = await copy(signedA);
    const honest = JSON.parse((await standard('score', example, file)).out).results[0].mihenkScore;
    await editRun(file, d => { d.runs[0].trials[0].outcome = 'failed'; delete d.record; });
    await rm(file + '.record', { recursive: true });
    const other = await copy(signedB);
    await editRun(other, d => { delete d.record; });
    await rm(other + '.record', { recursive: true });

    // Without keys it is indistinguishable from an old run, by design: "no record" carries no assurance.
    let r = await standard('verify', file);
    expect(r.code).toBe(4);
    expect(r.out).toMatch(/: no record\n  not verified: this file carries no record; a run stripped of its record looks the same/);
    r = await standard('score', example, file);
    expect(r.code).toBe(0);
    expect(JSON.parse(r.out).results[0].mihenkScore).not.toEqual(honest);

    // With keys: verify never exits 0, a single score exits non-zero with the alert, paired figures are refused.
    r = await standard('verify', file, '--public-key', pubA);
    expect(r.code).toBe(4);
    r = await standard('score', example, file, '--public-key', pubA);
    expect(r.code).toBe(3);
    expect(JSON.parse(r.out).recordAlert).toMatch(/^RECORD NOT VERIFIED: .*a.json: not verified: this file carries no record/);
    await expect(standard('lift', example, file, other, '--public-key', pubA))
      .rejects.toThrow(/Refusing paired figures: not every record verified against the keys given\. .*a.json: not verified: this file carries no record.* \| .*b.json: not verified/);
    await expect(standard('lift', example, signedA, unsigned, '--trusted-keys', pubA))
      .rejects.toThrow(/not every record verified.*u.json: intact, no signature/);
    expect((await standard('lift', example, signedA, signedB, '--public-key', pubA)).code).toBe(0);
  });

  it('refuses a pair file whose record failed, and a link given as a run file', async () => {
    const out = path.join(t.dir, 'pair.json');
    const { out: text } = await standard('pair', example, '--baseline', 'x', '--participant', 'y', '--model', 'm', '--environment', 'e', '--out', out,
      '--sign-key', keyA, '--', ...participant, ':::', ...participant);
    expect(JSON.parse(text).results.map((x: { record: { status: string } }) => x.record.status)).toEqual(['intact-unsigned', 'intact-unsigned']);
    expect((await standard('score', example, out, '--public-key', pubA)).code).toBe(0);
    await editRun(out, d => { d.runs[1].trials.reverse(); });
    await expect(standard('score', example, out)).rejects.toThrow(/Refusing paired figures: .*reordered: position 1/);
    const link = path.join(t.dir, 'link.json');
    await symlink(unsigned, link);
    await expect(standard('score', example, link)).rejects.toThrow(/the run file is a symbolic link; links are not followed/);
  });
});

describe('keys and signing options', () => {
  it('keygen writes an owner-only private key and refuses to overwrite either file', async () => {
    const dir = path.join(t.dir, 'keys-a');
    expect(await readdir(dir)).toEqual(['signing-key.pem', 'signing-key.pub.pem']);
    const before = await readFile(keyA);
    await expect(standard('keygen', dir)).rejects.toThrow(/Refusing to overwrite .*signing-key.pem/);
    expect(await readFile(keyA)).toEqual(before);
    await rm(keyA.replace('keys-a', 'keys-c'), { force: true });
    await mkdir(path.join(t.dir, 'keys-c'));
    await writeFile(path.join(t.dir, 'keys-c', 'signing-key.pub.pem'), 'kept');
    await expect(standard('keygen', path.join(t.dir, 'keys-c'))).rejects.toThrow(/Refusing to overwrite .*signing-key.pub.pem/);
    expect(await readdir(path.join(t.dir, 'keys-c'))).toEqual(['signing-key.pub.pem']);
  });

  it('refuses a signing key others can read, a key that is not ed25519, and a taken record folder, before any trial', async () => {
    const open = path.join(t.dir, 'open.pem');
    await cp(keyA, open);
    await chmod(open, 0o644);
    vi.mocked(evaluateTrial).mockClear();
    await expect(run(path.join(t.dir, 'r1.json'), '--sign-key', open)).rejects.toThrow(/readable or writable by others \(mode 644\)/);
    const linked = path.join(t.dir, 'linked.pem');
    await symlink(keyA, linked);
    await expect(run(path.join(t.dir, 'r0.json'), '--sign-key', linked)).rejects.toThrow(/is a symbolic link; links are not followed/);
    const rsa = path.join(t.dir, 'rsa.pem');
    await writeFile(rsa, generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ type: 'pkcs8', format: 'pem' }), { mode: 0o600 });
    await expect(run(path.join(t.dir, 'r2.json'), '--sign-key', rsa)).rejects.toThrow(/not an ed25519 key/);
    const garbage = path.join(t.dir, 'garbage.pem');
    await writeFile(garbage, 'not a key', { mode: 0o600 });
    await expect(run(path.join(t.dir, 'r3.json'), '--sign-key', garbage)).rejects.toThrow(/^The signing key \S+ is not a private key in PEM form$/);
    await mkdir(path.join(t.dir, 'r4.json.record'));
    await expect(run(path.join(t.dir, 'r4.json'))).rejects.toThrow(/Refusing to overwrite .*r4.json.record/);
    await expect(stat(path.join(t.dir, 'r4.json'))).rejects.toThrow();
    expect(evaluateTrial).not.toHaveBeenCalled();
  });

  it('records and signs a void attempt too', async () => {
    const out = path.join(t.dir, 'void.json');
    let calls = 0;
    vi.mocked(evaluateTrial).mockImplementation(async (task, repeat) => ({ ...await scripted(task, repeat), ...(++calls === 3 ? { outcome: 'infra' as const } : {}) }));
    await expect(run(out, '--sign-key', keyA)).rejects.toThrow(/void attempt is recorded/);
    expect(await verifyRecord(out, await trustA())).toMatchObject({ verdict: 'verified' });
    expect((await manifestOf(out)).status).toBe('void');
    expect((await manifestOf(out)).trials).toHaveLength(3);
  });
});
