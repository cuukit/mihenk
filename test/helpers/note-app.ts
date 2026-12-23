import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Fixture } from '../../src/tasks/types.js';
import { git } from '../../src/util/git.js';
import { ROOT } from './env.js';

/*
 * The smallest repository whose app a browser can open: a server that shows
 * the words of page.txt, and a stand-in for Playwright that fetches a page
 * instead of drawing it, so the vibe coding arm runs whole with no Chromium.
 * The real browser is driven in person-app.live.test.ts.
 */

export const NOTE_FIXTURE: Fixture = { id: 'note-app', install: [], test: ['true'], gate: [], run: { command: ['node', 'server.js'], port: 3000 }, browser: 'playwright', protected: [] };
export const NOTE_ISSUE = { key: 'note-1', title: 'Say good morning', markdown: 'The page says "Hello". I would like it to say "Good morning".\n' };

const SERVER = `const http = require('node:http');
const fs = require('node:fs');
http.createServer((req, res) => {
  if (req.url.endsWith('.js')) return res.writeHead(200, { 'content-type': 'text/javascript' }).end(fs.readFileSync(__filename));
  res.writeHead(200, { 'content-type': 'text/html' }).end('- heading "' + fs.readFileSync(__dirname + '/page.txt', 'utf8').trim() + '" [ref=e1]');
}).listen(Number(process.env.PORT), 'localhost');
`;

const PLAYWRIGHT = `import { EventEmitter } from 'node:events';
class Page extends EventEmitter {
  constructor(route) { super(); this.route = route; this.at = 'about:blank'; this.text = ''; this.frame = {}; }
  setDefaultTimeout() {}
  mainFrame() { return this.frame; }
  url() { return this.at; }
  async title() { return 'Note'; }
  async goto(href) {
    let refused = false;
    await this.route({ request: () => ({ url: () => href }), continue: async () => {}, abort: async () => { refused = true; } });
    if (refused) throw new Error('net::ERR_BLOCKED_BY_CLIENT');
    let r;
    try { r = await fetch(href); } catch { throw new Error('net::ERR_CONNECTION_REFUSED at ' + href); }
    this.at = href;
    this.text = await r.text();
    this.emit('response', { request: () => ({ isNavigationRequest: () => true }), frame: () => this.frame, status: () => r.status, headers: () => Object.fromEntries(r.headers) });
  }
  async reload() { return this.goto(this.at); }
  async waitForLoadState() {}
  async waitForTimeout() {}
  async evaluate() { return { y: 0, h: 800, all: 800 }; }
  async ariaSnapshot() { if (this.text.includes('LOOPS')) throw new Error('locator.ariaSnapshot: Timeout 8000ms exceeded.'); return this.text; }
  async screenshot() { return Buffer.from('picture'); }
  locator() { return { click: async () => {}, fill: async () => {}, press: async () => {}, selectOption: async () => {} }; }
}
export const chromium = {
  async launch() {
    return {
      async newContext() {
        const c = new EventEmitter();
        let handler = async (r) => r.continue();
        c.route = async (_, h) => { handler = h; };
        c.newPage = async () => new Page((r) => handler(r));
        c.storageState = async () => ({});
        c.close = async () => {};
        return c;
      },
      isConnected: () => true,
      async close() {},
    };
  },
};
`;

/** The repository at `dir`, committed on main, its stand-in for Playwright installed and ignored as node_modules is. */
export async function makeNoteApp(dir: string): Promise<string> {
  const pw = path.join(dir, 'node_modules', 'playwright');
  await mkdir(pw, { recursive: true });
  await writeFile(path.join(pw, 'package.json'), JSON.stringify({ name: 'playwright', type: 'module', main: 'index.js' }));
  await writeFile(path.join(pw, 'index.js'), PLAYWRIGHT);
  await writeFile(path.join(dir, 'package.json'), '{"name":"note-app","private":true}\n');
  await writeFile(path.join(dir, '.gitignore'), 'node_modules\n');
  await writeFile(path.join(dir, 'server.js'), SERVER);
  await writeFile(path.join(dir, 'page.txt'), 'Hello\n');
  await git(dir, ['init', '-q', '-b', 'main']);
  await git(dir, ['config', 'user.name', 't']);
  await git(dir, ['config', 'user.email', 't@t.invalid']);
  await git(dir, ['add', '-A']);
  await git(dir, ['commit', '-q', '-m', 'base']);
  return (await git(dir, ['rev-parse', 'HEAD'])).trim();
}

export type PersonStep = [string, Record<string, unknown>?];
export type PersonCall = {
  args: string[];
  prompt: string;
  cwd: string;
  room: string[];
  systemPrompt: string;
  env: Record<string, string>;
  tools: string[];
  answers: { tool: string; args?: Record<string, unknown>; text: string; error?: boolean; picture?: boolean }[];
};

/** The fake person's binary, its script and its log. */
export async function fakePerson(dir: string, looks: PersonStep[][]): Promise<{ bin: string; env: Record<string, string>; calls(): Promise<PersonCall[]> }> {
  const bin = path.join(ROOT, 'test', 'fixtures', 'fake-person.mjs');
  await chmod(bin, 0o755);
  const log = path.join(dir, `person-${Math.random().toString(16).slice(2)}.jsonl`);
  return {
    bin,
    env: { FAKE_PERSON_SCRIPT: JSON.stringify(looks), FAKE_PERSON_LOG: log },
    calls: async () => (await readFile(log, 'utf8').catch(() => '')).split('\n').filter(Boolean).map((l) => JSON.parse(l) as PersonCall),
  };
}
