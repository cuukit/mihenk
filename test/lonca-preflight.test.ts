import { chmod, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { installerProblem, loncaManager } from '../src/adapters/lonca/preflight.js';
import { packageManagerCheck } from '../src/validate.js';
import { tempDir } from './helpers/env.js';

let t: Awaited<ReturnType<typeof tempDir>>;
let repo: string;
let bin: string;

beforeEach(async () => {
  t = await tempDir('preflight');
  repo = path.join(t.dir, 'repo');
  bin = path.join(t.dir, 'bin');
  await mkdir(repo);
  await mkdir(bin);
});
afterEach(async () => {
  await t.cleanup();
});

async function fakeTool(name: string, script: string): Promise<void> {
  await writeFile(path.join(bin, name), `#!/bin/sh\n${script}\n`);
  await chmod(path.join(bin, name), 0o755);
}

const env = () => ({ PATH: `${bin}:/usr/bin:/bin`, HOME: t.dir });

describe("the check of Lonca's install step before the launch", () => {
  it('picks the manager the way Lonca does: the first lock file, npm without one, nothing without a package.json', async () => {
    expect(loncaManager(repo)).toBeNull();
    await writeFile(path.join(repo, 'package.json'), '{}');
    expect(loncaManager(repo)).toBe('npm');
    await writeFile(path.join(repo, 'yarn.lock'), '');
    expect(loncaManager(repo)).toBe('yarn');
    await writeFile(path.join(repo, 'pnpm-lock.yaml'), '');
    expect(loncaManager(repo)).toBe('pnpm');
  });

  it('passes when the manager starts', async () => {
    // Arrange
    await writeFile(path.join(repo, 'package.json'), '{}');
    await writeFile(path.join(repo, 'pnpm-lock.yaml'), '');
    await fakeTool('pnpm', 'echo 11.5.0');

    // Act / Assert
    expect(await installerProblem(repo, env())).toBeNull();
  });

  it('names a manager that cannot start, as a broken corepack shim fails (abuse case)', async () => {
    // Arrange: the shape seen on a real machine, a corepack pnpm whose cached version lost its files
    await writeFile(path.join(repo, 'package.json'), '{}');
    await writeFile(path.join(repo, 'pnpm-lock.yaml'), '');
    await fakeTool('pnpm', "echo \"Error: Cannot find module '/x/corepack/v1/pnpm/12.18.0/bin/pnpm.cjs'\" >&2; exit 1");

    // Act
    const problem = await installerProblem(repo, env());

    // Assert
    expect(problem).toMatch(/"pnpm install"/);
    expect(problem).toMatch(/Cannot find module/);
  });

  it('names a manager missing from the PATH', async () => {
    await writeFile(path.join(repo, 'package.json'), '{}');
    await writeFile(path.join(repo, 'bun.lockb'), '');
    expect(await installerProblem(repo, env())).toMatch(/"bun --version" fails/);
  });

  it('has nothing to check in a repository without a package.json', async () => {
    expect(await installerProblem(repo, env())).toBeNull();
  });
});

describe('the same check in validate', () => {
  it('warns that every Lonca attempt would be infra when the manager does not start (abuse case)', async () => {
    await writeFile(path.join(repo, 'package.json'), '{}');
    await writeFile(path.join(repo, 'pnpm-lock.yaml'), '');
    await fakeTool('pnpm', 'echo "ERR_PNPM_BAD_PM_VERSION error: this project wants pnpm 99" >&2; exit 1');
    const bad = await packageManagerCheck(repo, `${bin}:/usr/bin:/bin`);
    expect(bad.status).toBe('warn');
    expect(bad.detail).toMatch(/"pnpm --version" fails there .*ERR_PNPM_BAD_PM_VERSION.*preflight refuses every attempt/);
    await fakeTool('pnpm', 'echo 9.0.0');
    expect((await packageManagerCheck(repo, `${bin}:/usr/bin:/bin`)).status).toBe('pass');
  });
});
