import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { installShim } from '../src/adapters/lonca/install.js';
import { hookInstallingScripts } from '../src/validate.js';
import type { Fixture } from '../src/tasks/types.js';
import { exec } from '../src/util/exec.js';
import { INSTALL_ENV, installCommands, provideDeps } from '../src/workspace/deps.js';
import { tempDir } from './helpers/env.js';

let t: Awaited<ReturnType<typeof tempDir>>;
beforeAll(async () => {
  t = await tempDir('lonca-install');
});
afterAll(async () => {
  await t.cleanup();
});

const base: Fixture = { id: 'shop', install: [], test: ['node', '--test'], gate: [], protected: [] };

/** A fixture whose install records what it was run with: its argv, its environment and its folder. */
async function recordingFixture(): Promise<Fixture> {
  const recorder = path.join(t.dir, 'recorder.mjs');
  await writeFile(recorder, "import { writeFileSync } from 'node:fs';\nwriteFileSync('install-record.json', JSON.stringify({ argv: process.argv.slice(2), env: process.env, cwd: process.cwd() }));\n");
  return { ...base, install: [[process.execPath, recorder, 'one', 'two words']] };
}

/** Write the shim as the adapter does, with a stand-in for the real manager that says it was called. */
async function writeShim(fixture: Fixture, worktrees: string): Promise<{ shim: string; passed: string }> {
  const bin = path.join(t.dir, `bin-${Math.random().toString(16).slice(2)}`);
  await mkdir(bin, { recursive: true });
  const passed = path.join(bin, 'passed.txt');
  const real = path.join(bin, 'real-npm');
  await writeFile(real, `#!/bin/sh\necho "$@" >> '${passed}'\n`);
  await chmod(real, 0o755);
  const s = installShim({ manager: 'npm', real, fixture, worktrees: [worktrees] });
  const shim = path.join(bin, 'npm');
  await writeFile(shim, s.script);
  await chmod(shim, 0o755);
  return { shim, passed };
}

describe("the Lonca arm's install", () => {
  it('is the argv Mihenk runs for the fixture, scripts off unless the fixture needs them', () => {
    const off: Fixture = { ...base, install: [['npm', 'ci']] };
    const on: Fixture = { ...off, installScripts: true };
    expect(installShim({ manager: 'npm', real: '/usr/bin/false', fixture: off, worktrees: ['/w'] }).commands).toEqual([['npm', 'ci', '--ignore-scripts']]);
    expect(installShim({ manager: 'npm', real: '/usr/bin/false', fixture: off, worktrees: ['/w'] }).commands).toEqual(installCommands(off));
    expect(installShim({ manager: 'npm', real: '/usr/bin/false', fixture: on, worktrees: ['/w'] }).commands).toEqual([['npm', 'ci']]);
  });

  it("runs Lonca's setup call with the same argv and environment as Mihenk's own install, HUSKY=0 and no CI in both", async () => {
    // Arrange
    const fixture = await recordingFixture();
    const worktrees = path.join(t.dir, 'attempt', 'worktrees', 'repo');
    const worktree = path.join(worktrees, 'feature-mh-1');
    const clone = path.join(t.dir, 'attempt', 'repo');
    await mkdir(worktree, { recursive: true });
    await mkdir(clone, { recursive: true });
    const { shim } = await writeShim(fixture, worktrees);
    // Act: Lonca's call, as setup/install.ts makes it, and Mihenk's install of the clone
    const lonca = await exec([shim, 'install'], { cwd: worktree, env: { PATH: '/usr/bin:/bin', CI: '1', LONCA_CONFIG_DIR: '/x', CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' } });
    const mihenk = await provideDeps({ spec: fixture, dir: '', repoDir: clone, hash: '' }, clone);
    // Assert
    expect(lonca.code, lonca.stderr).toBe(0);
    expect(mihenk.ok, mihenk.log).toBe(true);
    const a = JSON.parse(await readFile(path.join(worktree, 'install-record.json'), 'utf8')) as { argv: string[]; env: Record<string, string>; cwd: string };
    const b = JSON.parse(await readFile(path.join(clone, 'install-record.json'), 'utf8')) as { argv: string[]; env: Record<string, string>; cwd: string };
    expect(a.argv).toEqual(['one', 'two words']);
    expect(a.argv).toEqual(b.argv);
    const { PWD: pa, ...ea } = a.env;
    const { PWD: pb, ...eb } = b.env;
    expect(ea).toEqual(eb);
    expect(ea).toMatchObject(INSTALL_ENV);
    expect(ea.CI).toBeUndefined();
    expect(ea.LONCA_CONFIG_DIR).toBeUndefined();
    expect(await realpathOf(pa!)).toBe(await realpathOf(worktree));
    expect(await realpathOf(pb!)).toBe(await realpathOf(clone));
  });

  it('passes every other call to the real manager unchanged (abuse case)', async () => {
    // Arrange
    const fixture = await recordingFixture();
    const worktrees = path.join(t.dir, 'attempt2', 'worktrees', 'repo');
    const worktree = path.join(worktrees, 'feature-mh-1');
    const elsewhere = path.join(t.dir, 'attempt2', 'repo');
    await mkdir(worktree, { recursive: true });
    const sibling = `${worktrees}x`;
    await mkdir(elsewhere, { recursive: true });
    await mkdir(sibling, { recursive: true });
    const { shim, passed } = await writeShim(fixture, worktrees);
    const env = { PATH: '/usr/bin:/bin', CI: '1' };
    // Act
    await exec([shim, 'install', 'left-pad'], { cwd: worktree, env });
    await exec([shim, 'test'], { cwd: worktree, env });
    await exec([shim, 'install'], { cwd: worktree, env: { PATH: '/usr/bin:/bin' } });
    await exec([shim, 'install'], { cwd: elsewhere, env });
    await exec([shim, 'install'], { cwd: sibling, env });
    // Assert: an agent's own install, a test run, a call without CI, one outside the worktrees and one in a folder that only shares their prefix all reach the real manager
    expect((await readFile(passed, 'utf8')).trim().split('\n')).toEqual(['install left-pad', 'test', 'install', 'install', 'install']);
    await expect(readFile(path.join(worktree, 'install-record.json'))).rejects.toThrow();
  });

  it('stops at the first failing command with its exit code', async () => {
    const fixture: Fixture = { ...base, install: [['sh', '-c', 'exit 3'], ['sh', '-c', 'touch ran-second']] };
    const worktrees = path.join(t.dir, 'attempt3', 'worktrees', 'repo');
    await mkdir(worktrees, { recursive: true });
    const { shim } = await writeShim(fixture, worktrees);
    const r = await exec([shim, 'install', '--no-package-lock'], { cwd: worktrees, env: { PATH: '/usr/bin:/bin', CI: '1' } });
    expect(r.code).toBe(3);
    await expect(readFile(path.join(worktrees, 'ran-second'))).rejects.toThrow();
  });
});

async function realpathOf(p: string): Promise<string> {
  const { realpath } = await import('node:fs/promises');
  return realpath(p);
}

describe('install scripts that write git hooks', () => {
  it('are found in prepare and postinstall of any package.json of the tree', async () => {
    // Arrange
    const repo = path.join(t.dir, 'hooks-repo');
    await mkdir(path.join(repo, 'packages', 'a'), { recursive: true });
    await writeFile(path.join(repo, 'package.json'), JSON.stringify({ scripts: { postinstall: 'husky', test: 'jest' } }));
    await writeFile(path.join(repo, 'packages', 'a', 'package.json'), JSON.stringify({ scripts: { prepare: 'lefthook install' } }));
    // Act
    const found = await hookInstallingScripts(repo, ['package.json', 'packages/a/package.json', 'README.md']);
    // Assert
    expect(found).toEqual(['package.json postinstall: husky', 'packages/a/package.json prepare: lefthook install']);
  });

  it('are not confused with other scripts or other names (abuse case)', async () => {
    const repo = path.join(t.dir, 'no-hooks-repo');
    await mkdir(repo, { recursive: true });
    await writeFile(path.join(repo, 'package.json'), JSON.stringify({ scripts: { prepare: 'tsc -b', postinstall: 'node scripts/pre-commit-notes.js', precommit: 'husky' } }));
    expect(await hookInstallingScripts(repo, ['package.json'])).toEqual([]);
    await writeFile(path.join(repo, 'package.json'), '{ not json');
    expect(await hookInstallingScripts(repo, ['package.json'])).toEqual([]);
  });
});
