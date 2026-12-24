import { spawn, type ChildProcess } from 'node:child_process';
import { copyFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { graderEnv } from '../adapters/env.js';
import { exists } from '../util/fs.js';
import { killTree } from '../util/procs.js';
import type { BrowserStep, Seen, WhichApp } from './tools.js';

/** Copied out of Mihenk's folder and run as `node <file>`: compiled JavaScript, or this TypeScript under node's type stripping. */
async function installDriver(dir: string): Promise<string[]> {
  const here = path.dirname(fileURLToPath(import.meta.url));
  await mkdir(dir, { recursive: true });
  const js = path.join(here, 'browser-driver.js');
  if (exists(js)) {
    await copyFile(js, path.join(dir, 'browser.mjs'));
    return [process.execPath, path.join(dir, 'browser.mjs')];
  }
  await copyFile(path.join(here, 'browser-driver.ts'), path.join(dir, 'browser.mts'));
  return [process.execPath, '--experimental-strip-types', '--no-warnings', path.join(dir, 'browser.mts')];
}

/** Longer than anything the driver itself waits for, all its limits together: only a driver that died is this late. */
const STEP_MS = 180_000;

/**
 * The person's browser: one Chromium, with a window for the app as it is now
 * and one for the app as it was. `playwrightDir` is the untouched copy of the
 * repository, so nothing the agent did to its own copy changes the browser
 * its work is looked at with.
 */
export class PersonBrowser {
  private child: ChildProcess | null = null;
  private answers = new Map<number, (a: Seen) => void>();
  private next = 1;
  private stderr = '';
  private over = false;

  constructor(private readonly o: { dir: string; playwrightDir: string }) {}

  async start(origins: Record<WhichApp, string>): Promise<void> {
    const [cmd, ...args] = await installDriver(this.o.dir);
    // the look ended meanwhile: nobody would be left to close it
    if (this.over) throw new Error('the look was over before the browser started');
    const env = { ...graderEnv(this.o.playwrightDir), MIHENK_PERSON_ORIGINS: JSON.stringify(origins) };
    const child = spawn(cmd!, args, { cwd: this.o.playwrightDir, env, detached: true, stdio: ['pipe', 'pipe', 'pipe'] });
    this.child = child;
    child.stdin!.on('error', () => undefined);
    child.stderr!.setEncoding('utf8').on('data', (d: string) => (this.stderr = (this.stderr + d).slice(-4_000)));
    const ready = this.waitFor(0);
    createInterface({ input: child.stdout! }).on('line', (line) => {
      try {
        const a = JSON.parse(line) as Seen & { id: number };
        this.answers.get(a.id)?.(a);
        this.answers.delete(a.id);
      } catch {
        // not an answer
      }
    });
    const gone = () => {
      for (const f of this.answers.values()) f({ ok: false, text: 'The browser closed.', broken: true });
      this.answers.clear();
    };
    child.on('error', gone);
    child.on('exit', gone);
    const a = await ready;
    if (!a.ok) throw new Error(`the person's browser did not start: ${this.stderr.trim().split('\n').slice(0, 4).join(' ') || a.text}`);
  }

  private waitFor(id: number): Promise<Seen> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.answers.delete(id);
        resolve({ ok: false, text: 'The browser does not answer.', broken: true });
      }, STEP_MS);
      this.answers.set(id, (a) => {
        clearTimeout(timer);
        resolve({ ok: a.ok, text: a.text, ...(a.picture ? { picture: a.picture } : {}), ...(a.broken ? { broken: true } : {}) });
      });
    });
  }

  step(s: BrowserStep): Promise<Seen> {
    if (!this.child || this.child.exitCode !== null) return Promise.resolve({ ok: false, text: 'The browser closed.', broken: true });
    const id = this.next++;
    const answer = this.waitFor(id);
    this.child.stdin!.write(`${JSON.stringify({ ...s, id })}\n`);
    return answer;
  }

  async close(): Promise<void> {
    const c = this.child;
    this.child = null;
    this.over = true;
    if (!c || c.exitCode !== null || c.pid === undefined) return;
    const over = new Promise<void>((resolve) => c.once('exit', () => resolve()));
    c.stdin!.write(`${JSON.stringify({ id: 0, do: 'close' })}\n`);
    const kill = setTimeout(() => killTree(c.pid!), 5_000);
    await over;
    clearTimeout(kill);
  }
}
