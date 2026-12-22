import { chmod, lstat, mkdir, readdir, readFile, symlink, utimes, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { exec } from '../src/util/exec.js';
import { exists, sha256 } from '../src/util/fs.js';
import { shareSlots, treeDigest } from '../src/workspace/deps.js';
import { shareWithSiblings } from '../src/workspace/share.js';
import { tempDir } from './helpers/env.js';

const clones = process.platform === 'darwin';
let dir: string;
let cleanup: () => Promise<void>;

beforeEach(async () => {
  const t = await tempDir('deps-share');
  dir = t.dir;
  cleanup = t.cleanup;
});
afterEach(async () => cleanup());

async function tree(name: string, files: Record<string, string>): Promise<string> {
  const root = path.join(dir, name);
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text);
  }
  return root;
}

/** The bytes only this file holds, as APFS tells it (getattrlist, ATTR_CMNEXT_PRIVATESIZE): 0 when every block is shared. */
async function privateBytes(file: string): Promise<number> {
  const script = `my $f = $ARGV[0]; my $a = pack('SSLLLLL', 5, 0, 0, 0, 0, 0, 8); my $b = "\\0" x 12; syscall(220, $f, $a, $b, 12, 0x21) == 0 or die "$!"; print unpack('x4q', $b);`;
  const r = await exec(['/usr/bin/perl', '-e', script, file], { cwd: dir, timeoutMs: 10_000 });
  if (r.code !== 0) throw new Error(r.stderr);
  return Number(r.stdout);
}

describe.runIf(clones)('shareWithSiblings', () => {
  it('frees the room of an equal file, not only on paper', async () => {
    const text = 'x'.repeat(200_000);
    const old = await tree('old', { 'f.js': text });
    const now = await tree('now', { 'f.js': text });
    await exec(['sync'], { cwd: dir, timeoutMs: 10_000 });
    expect(await privateBytes(path.join(now, 'f.js'))).toBeGreaterThan(0);

    await shareWithSiblings(now, [old]);

    expect(await privateBytes(path.join(now, 'f.js'))).toBe(0);
  });

  it('shares more files than one process clones', async () => {
    const files = Object.fromEntries(Array.from({ length: 950 }, (_, k) => [`d${k % 7}/f${k}.js`, `file ${k}`]));
    const old = await tree('old', files);
    const now = await tree('now', files);

    expect((await shareWithSiblings(now, [old])).files).toBe(950);
    expect(await treeDigest(now)).toBe(await treeDigest(old));
  });

  it('shares equal files at the same path and nothing else', async () => {
    const old = await tree('old', { 'node_modules/a/i.js': 'same bytes', 'node_modules/b/i.js': 'v1 bytes', 'node_modules/gone.js': 'x' });
    const now = await tree('now', { 'node_modules/a/i.js': 'same bytes', 'node_modules/b/i.js': 'v2 bytes', 'node_modules/c.js': 'same bytes' });
    const before = await treeDigest(now);

    expect(await shareWithSiblings(now, [old])).toEqual({ files: 1, bytes: 10 });
    expect(await treeDigest(now)).toBe(before);
    expect(await readdir(path.join(now, 'node_modules/a'))).toEqual(['i.js']);
    expect(await readdir(path.join(now, 'node_modules/b'))).toEqual(['i.js']);
  });

  it("keeps the file's own mode and time, also when the sibling's is read-only", async () => {
    const old = await tree('old', { 'bin.js': 'run me' });
    const now = await tree('now', { 'bin.js': 'run me' });
    await chmod(path.join(old, 'bin.js'), 0o444);
    await chmod(path.join(now, 'bin.js'), 0o755);
    await utimes(path.join(now, 'bin.js'), 1000, 2000);

    expect((await shareWithSiblings(now, [old])).files).toBe(1);

    const st = await lstat(path.join(now, 'bin.js'));
    expect(st.mode & 0o777).toBe(0o755);
    expect(st.mtimeMs).toBe(2_000_000);
  });

  it('takes the next sibling when the first one differs', async () => {
    const a = await tree('a', { 'f.js': 'other' });
    const b = await tree('b', { 'f.js': 'equal' });
    const now = await tree('now', { 'f.js': 'equal' });

    expect((await shareWithSiblings(now, [a, b])).files).toBe(1);
  });

  it('abuse case: a write to one version never reaches another', async () => {
    const old = await tree('old', { 'f.js': 'equal' });
    const now = await tree('now', { 'f.js': 'equal' });
    await shareWithSiblings(now, [old]);

    await writeFile(path.join(old, 'f.js'), 'PWNED');

    expect(await readFile(path.join(now, 'f.js'), 'utf8')).toBe('equal');
    expect((await lstat(path.join(now, 'f.js'))).ino).not.toBe((await lstat(path.join(old, 'f.js'))).ino);
  });

  it("abuse case: a link in the sibling is not read as the file", async () => {
    const old = await tree('old', { 'real.js': 'equal' });
    await symlink('real.js', path.join(old, 'f.js'));
    const now = await tree('now', { 'f.js': 'equal' });

    expect((await shareWithSiblings(now, [old])).files).toBe(0);
  });
});

describe.runIf(clones)('shareSlots', () => {
  let saved: string | undefined;
  beforeEach(() => {
    saved = process.env.MIHENK_CACHE;
    process.env.MIHENK_CACHE = path.join(dir, 'cache');
  });
  afterEach(async () => {
    if (saved === undefined) delete process.env.MIHENK_CACHE;
    else process.env.MIHENK_CACHE = saved;
  });

  async function slot(fixture: string, letter: string, files: Record<string, string>): Promise<string> {
    const rel = path.join('cache', 'deps', fixture, letter.repeat(64));
    await tree(path.join(rel, 'tree'), files);
    const list = '["node_modules"]\n';
    await writeFile(path.join(dir, rel, 'outputs.json'), list);
    await writeFile(path.join(dir, rel, 'digest'), `${sha256(`${await treeDigest(path.join(dir, rel, 'tree'))}\0${list}`)}\n`);
    return path.join(dir, rel);
  }

  it('shares each version with those before it, per repository, and leaves the slots read-only', async () => {
    await slot('one', 'a', { 'node_modules/f.js': 'equal' });
    const b = await slot('one', 'b', { 'node_modules/f.js': 'equal' });
    await slot('two', 'a', { 'node_modules/f.js': 'equal' });

    const r = await shareSlots();

    expect(r.map((s) => [s.slot, s.files])).toEqual([['one/aaaaaaaaaaaa', 0], ['one/bbbbbbbbbbbb', 1], ['two/aaaaaaaaaaaa', 0]]);
    expect((await lstat(path.join(b, 'tree/node_modules/f.js'))).mode & 0o222).toBe(0);
    await chmod(path.join(b, 'tree/node_modules'), 0o755);
    await chmod(path.join(b, 'tree'), 0o755);
    await chmod(b, 0o755);
  });

  it('abuse case: a version whose content was changed is left alone and lends nothing', async () => {
    const a = await slot('one', 'a', { 'node_modules/f.js': 'equal' });
    await writeFile(path.join(a, 'tree/node_modules/f.js'), 'PWNED');
    await slot('one', 'b', { 'node_modules/f.js': 'PWNED' });

    const r = await shareSlots();

    expect(r[0]!.skipped).toContain('content digest');
    expect(r[1]).toMatchObject({ files: 0 });
  });

  it('has nothing to do where there is no cache', async () => {
    expect(exists(path.join(dir, 'cache'))).toBe(false);
    expect(await shareSlots()).toEqual([]);
  });
});
