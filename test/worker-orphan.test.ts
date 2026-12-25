import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const alive = (pid: number): boolean => { try { process.kill(pid, 0); return true; } catch { return false; } };
const until = async (ok: () => boolean, ms: number): Promise<boolean> => {
  for (const end = Date.now() + ms; Date.now() < end && !ok(); ) await new Promise((r) => setTimeout(r, 50));
  return ok();
};

/** The real Vitest with this suite's real setup file, on one test that outlives what the runner is given. */
describe('a test worker whose runner was killed', () => {
  let dir: string;
  const started: number[] = [];

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), 'mihenk-orphan-')));
    mkdirSync(join(dir, 'test'));
    writeFileSync(join(dir, 'vitest.config.mjs'), `export default { test: { globals: true, maxWorkers: 1, minWorkers: 1, setupFiles: [${JSON.stringify(resolve('test/helpers/setup.ts'))}] } };\n`);
    writeFileSync(join(dir, 'test/long.test.mjs'), `import { spawn } from 'node:child_process';
import { writeFileSync } from 'node:fs';
it('takes its time', async () => {
  const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { detached: true, stdio: 'ignore' });
  writeFileSync(${JSON.stringify(join(dir, 'pids.json'))}, JSON.stringify({ worker: process.pid, child: child.pid }));
  await new Promise((r) => setTimeout(r, 20_000));
}, 30_000);\n`);
  });

  afterEach(() => {
    for (const pid of started.splice(0)) try { process.kill(pid, 'SIGKILL'); } catch { /* gone, as it should be */ }
    rmSync(dir, { recursive: true, force: true });
  });

  it('ends with what it started, and does not run on until the memory is full', async () => {
    const runner = spawn(process.execPath, [resolve('node_modules/vitest/vitest.mjs'), 'run', '--root', dir, '--config', join(dir, 'vitest.config.mjs')], { stdio: 'ignore' });
    started.push(runner.pid!);
    expect(await until(() => existsSync(join(dir, 'pids.json')), 30_000)).toBe(true);
    await new Promise((r) => setTimeout(r, 200));
    const { worker, child } = JSON.parse(readFileSync(join(dir, 'pids.json'), 'utf8')) as { worker: number; child: number };
    started.push(worker, child);
    expect([alive(worker), alive(child)]).toEqual([true, true]);

    process.kill(runner.pid!, 'SIGKILL');

    expect(await until(() => !alive(worker) && !alive(child), 8_000)).toBe(true);
  });
});
