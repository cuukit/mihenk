import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/*
 * Mihenk's process ending before its `finally` blocks: what it started must
 * end with it. Tried on a real process, since a signal handler can only be
 * seen from outside; `exec` and what it needs are compiled for it.
 */

let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(path.join(os.tmpdir(), 'mihenk-ending-'));
  await writeFile(path.join(dir, 'package.json'), '{"type":"module"}');
  for (const f of ['ending', 'exec', 'procs']) {
    const src = await readFile(new URL(`../src/util/${f}.ts`, import.meta.url), 'utf8');
    await writeFile(path.join(dir, `${f}.js`), ts.transpileModule(src, { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText);
  }
});

afterAll(async () => rm(dir, { recursive: true, force: true }));

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function until<T>(what: () => Promise<T | undefined> | T | undefined, ms = 10_000): Promise<T | undefined> {
  for (const end = Date.now() + ms; Date.now() < end; await new Promise((r) => setTimeout(r, 50))) {
    const v = await what();
    if (v) return v;
  }
  return undefined;
}

/** A process that runs, through `exec`, a command with a child in a group of its own; `before` is its own code. */
async function started(name: string, before = '', child = ''): Promise<{ main: ReturnType<typeof spawn>; pids: number[]; ended: Promise<NodeJS.Signals | number | null> }> {
  const pidFile = path.join(dir, `${name}.pids`);
  const app = `const {spawn}=require('child_process');${child}
    const c=spawn(process.execPath,['-e',${JSON.stringify(`${child}setInterval(()=>{},1000)`)}],{detached:true,stdio:'ignore'});
    setTimeout(()=>require('fs').writeFileSync(${JSON.stringify(pidFile)},process.pid+' '+c.pid),300);setInterval(()=>{},1000)`;
  const main = path.join(dir, `${name}.mjs`);
  await writeFile(main, `import { exec } from './exec.js';\n${before}\nawait exec([process.execPath, '-e', ${JSON.stringify(app)}], { cwd: ${JSON.stringify(dir)} });\n`);
  const p = spawn(process.execPath, [main], { stdio: 'ignore' });
  const ended = new Promise<NodeJS.Signals | number | null>((r) => p.on('exit', (code, sig) => r(sig ?? code)));
  const text = await until(() => readFile(pidFile, 'utf8').catch(() => undefined));
  return { main: p, pids: text!.split(' ').map(Number), ended };
}

describe('a process that ends early', () => {
  it.each(['SIGTERM', 'SIGINT', 'SIGHUP'] as const)('takes what it started along on %s, and still ends by that signal', async (sig) => {
    const s = await started(sig);
    expect(s.pids.every(alive)).toBe(true);
    s.main.kill(sig);
    expect(await s.ended).toBe(sig);
    expect(await until(() => !s.pids.some(alive))).toBe(true);
  });

  it('does so on process.exit, the way of a second Ctrl-C', async () => {
    const s = await started('exit', `process.on('SIGINT', () => process.exit(130));`);
    s.main.kill('SIGINT');
    expect(await s.ended).toBe(130);
    expect(await until(() => !s.pids.some(alive))).toBe(true);
  });

  it('ends one that ignores SIGTERM too', async () => {
    const s = await started('deaf', '', `process.on('SIGTERM',()=>{});`);
    s.main.kill('SIGTERM');
    expect(await s.ended).toBe('SIGTERM');
    expect(await until(() => !s.pids.some(alive))).toBe(true);
  });

  it('leaves them running when somebody handles the signal and stops gracefully', async () => {
    const s = await started('graceful', `process.on('SIGINT', () => {});`);
    s.main.kill('SIGINT');
    await new Promise((r) => setTimeout(r, 700));
    expect(s.main.exitCode).toBeNull();
    expect(s.pids.every(alive)).toBe(true);
    s.main.kill('SIGTERM');
    expect(await s.ended).toBe('SIGTERM');
    expect(await until(() => !s.pids.some(alive))).toBe(true);
  });
});
