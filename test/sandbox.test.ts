import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sandboxAvailable, sandboxed, sandboxProfile } from '../src/adapters/sandbox.js';
import { exec } from '../src/util/exec.js';
import { tempDir } from './helpers/env.js';

let t: Awaited<ReturnType<typeof tempDir>>;
beforeAll(async () => {
  t = await tempDir('sandbox');
});
afterAll(async () => {
  await t.cleanup();
});

describe('the read-isolation profile', () => {
  it('denies first and allows the attempt\'s own folders after, in both spellings of a path', () => {
    const text = sandboxProfile({ denyRead: [{ label: 'runs', path: '/var/x/runs' }], allowRead: ['/var/x/runs/attempt-a'] });
    const lines = text.trim().split('\n');
    expect(lines.slice(0, 2)).toEqual(['(version 1)', '(allow default)']);
    expect(lines.findIndex((l) => l.startsWith('(deny'))).toBeLessThan(lines.findIndex((l) => l.startsWith('(allow file-read')));
    expect(text).toContain('(deny file-read* (subpath "/var/x/runs"))');
  });

  it('quotes a path so it cannot end the rule (abuse case)', () => {
    const text = sandboxProfile({ denyRead: [{ label: 'x', path: '/tmp/a") (allow file-read* (subpath "/' }], allowRead: [] });
    expect(text).not.toMatch(/\(allow file-read\* \(subpath "\/"\)\)/);
    expect(text).toContain('\\"');
  });
});

describe.skipIf(!sandboxAvailable())('a child process under sandbox-exec', () => {
  it('cannot read a file in a denied folder, other attempts\' included, but reads its own folder inside it (abuse case)', async () => {
    // Arrange: a run parent holding this attempt and another one, and a tasks root
    const parent = path.join(t.dir, 'run-parent');
    const own = path.join(parent, 'attempt-own');
    const other = path.join(parent, 'attempt-other');
    const tasks = path.join(t.dir, 'tasks');
    for (const d of [own, other, tasks]) await mkdir(d, { recursive: true });
    await writeFile(path.join(own, 'mine.txt'), 'mine\n');
    await writeFile(path.join(other, 'theirs.txt'), 'theirs\n');
    await writeFile(path.join(tasks, 'hidden.test.js'), 'hidden\n');
    const iso = { denyRead: [{ label: 'tasks', path: tasks }, { label: 'other attempts', path: parent }] };
    // Act
    const run = async (file: string) => {
      const { argv, report } = await sandboxed(['/bin/cat', file], iso, [own]);
      expect(report).toEqual({ kind: 'sandbox-exec', denied: ['tasks', 'other attempts'] });
      return exec(argv, { cwd: own, timeoutMs: 30_000 });
    };
    // Assert
    expect((await run(path.join(own, 'mine.txt'))).stdout).toBe('mine\n');
    for (const f of [path.join(other, 'theirs.txt'), path.join(tasks, 'hidden.test.js')]) {
      const r = await run(f);
      expect(r.code).not.toBe(0);
      expect(r.stderr).toMatch(/Operation not permitted/);
    }
    // a relative path from the own folder is denied all the same
    const rel = await sandboxed(['/bin/cat', '../attempt-other/theirs.txt'], iso, [own]);
    expect((await exec(rel.argv, { cwd: own, timeoutMs: 30_000 })).code).not.toBe(0);
  });

  it('cannot write where it is kept from writing, and writes everywhere else as before (abuse case)', async () => {
    const [work, own] = [path.join(t.dir, 'the-work'), path.join(t.dir, 'the-copy')];
    for (const d of [work, own]) await mkdir(d, { recursive: true });
    const write = async (file: string) => {
      const { argv } = await sandboxed(['/usr/bin/touch', file], { denyRead: [], denyWrite: [{ label: 'the work', path: work }] }, [own]);
      return (await exec(argv, { cwd: own, timeoutMs: 30_000 })).code;
    };
    expect(await write(path.join(own, 'x'))).toBe(0);
    expect(await write(path.join(work, 'x'))).not.toBe(0);
    expect(await write('../the-work/x')).not.toBe(0);
  });

  it('starts a node script in its own folder, though the folder above it is denied, and still cannot list that folder (abuse case)', async () => {
    // Arrange: node's loader lstats every folder above the script, the denied run parent included
    const parent = path.join(t.dir, 'run-parent-node');
    const own = path.join(parent, 'attempt-own');
    await mkdir(path.join(parent, 'attempt-other'), { recursive: true });
    await mkdir(own, { recursive: true });
    await writeFile(path.join(own, 'x.js'), 'console.log("ran")\n');
    const iso = { denyRead: [{ label: 'other attempts', path: parent }] };
    // Act
    const node = await sandboxed([process.execPath, path.join(own, 'x.js')], iso, [own]);
    const ran = await exec(node.argv, { cwd: own, timeoutMs: 30_000 });
    const ls = await sandboxed(['/bin/ls', parent], iso, [own]);
    const listed = await exec(ls.argv, { cwd: own, timeoutMs: 30_000 });
    // Assert
    expect(ran.stdout).toBe('ran\n');
    expect(listed.code).not.toBe(0);
    expect(listed.stdout).not.toMatch(/attempt-other/);
  });

  it('allows metadata only on the folders between a denied root and an allowed folder, never above the root', () => {
    const text = sandboxProfile({ denyRead: [{ label: 'runs', path: '/nonexistent/x/runs' }], allowRead: ['/nonexistent/x/runs/a/b'] });
    expect(text).toContain('(allow file-read-metadata (literal "/nonexistent/x/runs"))');
    expect(text).toContain('(allow file-read-metadata (literal "/nonexistent/x/runs/a"))');
    expect(text).not.toContain('(literal "/nonexistent/x")');
    expect(text).not.toMatch(/allow file-read\* \(subpath "\/nonexistent\/x\/runs"\)/);
  });

  it('wraps nothing when no isolation is asked for, and says so', async () => {
    expect(await sandboxed(['/bin/true'], undefined, [])).toEqual({ argv: ['/bin/true'], report: { kind: 'none', reason: 'the runner asked for no isolation' } });
  });
});
