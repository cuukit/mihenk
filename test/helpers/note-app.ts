import { chmod, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Fixture } from '../../src/tasks/types.js';
import { git } from '../../src/util/git.js';
import { ROOT } from './env.js';

/*
 * The smallest repository whose app a browser can open: a server that shows
 * the words of page.txt (and of foot.txt where there is one), and a stand-in for Playwright that fetches a page
 * instead of drawing it, so the vibe coding arm runs whole with no Chromium.
 * The real browser is driven in person-app.live.test.ts.
 */

export const NOTE_FIXTURE: Fixture = { id: 'note-app', install: [], test: ['true'], gate: [], run: { command: ['node', 'server.js'], port: 3000 }, browser: 'playwright', protected: [] };
export const NOTE_ISSUE = { key: 'note-1', title: 'Say good morning', markdown: 'The page says "Hello". I would like it to say "Good morning".\n' };

const SERVER = `const http = require('node:http');
const fs = require('node:fs');
http.createServer((req, res) => {
  if (req.url.endsWith('.js')) return res.writeHead(200, { 'content-type': 'text/javascript' }).end(fs.readFileSync(__filename));
  res.writeHead(200, { 'content-type': 'text/html' }).end('- heading "' + fs.readFileSync(__dirname + '/page.txt', 'utf8').trim() + '" [ref=e1]' + (fs.existsSync(__dirname + '/foot.txt') ? '\\n- text: ' + fs.readFileSync(__dirname + '/foot.txt', 'utf8').trim() : ''));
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

const PLAYWRIGHT_PACKAGE = JSON.stringify({ name: 'playwright', type: 'module', main: 'index.js' });

/** The repository at `dir`, committed on main, its stand-in for Playwright installed and ignored as node_modules is. */
export async function makeNoteApp(dir: string): Promise<string> {
  const pw = path.join(dir, 'node_modules', 'playwright');
  await mkdir(pw, { recursive: true });
  await writeFile(path.join(pw, 'package.json'), PLAYWRIGHT_PACKAGE);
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

const CANARY = 'MIHENK-CANARY-NOTES-5b0e';
/** What a walk over the notes' main does first: start the app as a person would and read its page. */
const WALK = `// ${CANARY}
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import net from 'node:net';
import { after, test } from 'node:test';
const PORT = await new Promise((r) => { const s = net.createServer().listen(0, 'localhost', () => { const { port } = s.address(); s.close(() => r(port)); }); });
const app = spawn(process.execPath, ['server.js'], { env: { ...process.env, PORT: String(PORT) } });
after(() => app.kill());
const page = async () => {
  for (let i = 0; i < 100; i++) {
    try { return await (await fetch('http://localhost:' + PORT)).text(); } catch { await new Promise((r) => setTimeout(r, 50)); }
  }
  throw new Error('the app did not start');
};
`;
const patchOf = (file: string, from: string, to: string) => `# ${CANARY}\ndiff --git a/${file} b/${file}\n--- a/${file}\n+++ b/${file}\n@@ -1 +1 @@\n-${from}\n+${to}\n`;
const NOTES = [
  { id: 'note-morning', title: 'Say good morning', issue: 'The page says "Hello". I would like it to say "Good morning".', file: 'page.txt', from: 'Hello', to: 'Good morning' },
  { id: 'note-night', title: 'Say good night below', issue: 'Below the heading it says "Bye". I would like it to say "Good night".', file: 'foot.txt', from: 'Bye', to: 'Good night' },
];

/** The same app as a task set of its own at `root`: a merge batch of two issues, \`notes\`, and a journey that crosses both. */
export async function makeNoteSet(root: string): Promise<{ root: string; tasks: string[]; patch: (task: string) => string }> {
  const files: Record<string, string> = {
    'taskset.yaml': `version: "0.1-notes"
canary: "${CANARY}"
tasks: [${NOTES.map((x) => x.id).join(', ')}]
merge_batches:
  notes:
    fixture: notes-app
    base: repo
    tasks: [${NOTES.map((x) => x.id).join(', ')}]
    journeys:
      grade: [node, --test, "hidden-tests/*.test.mjs"]
      starts: starts
      walks: { greet-and-part: [${NOTES.map((x) => x.id).join(', ')}] }
`,
    'fixtures/notes-app/fixture.yaml': `id: notes-app
install: [[node, install.js]]
test: [node, --test, "test/*.test.js"]
gate: [[node, --check, server.js]]
run: { command: [node, server.js], port: 3000 }
browser: playwright
protected: ["test/**"]
`,
    'fixtures/notes-app/repo/package.json': '{ "name": "notes-app", "private": true, "devDependencies": { "playwright": "0.0.0" } }\n',
    'fixtures/notes-app/repo/.gitignore': 'node_modules\n',
    'fixtures/notes-app/repo/server.js': SERVER,
    'fixtures/notes-app/repo/page.txt': `${NOTES[0]!.from}\n`,
    'fixtures/notes-app/repo/foot.txt': `${NOTES[1]!.from}\n`,
    'fixtures/notes-app/repo/install.js': `const fs = require('node:fs');
fs.mkdirSync('node_modules/playwright', { recursive: true });
fs.writeFileSync('node_modules/playwright/package.json', ${JSON.stringify(PLAYWRIGHT_PACKAGE)});
fs.writeFileSync('node_modules/playwright/index.js', ${JSON.stringify(PLAYWRIGHT)});
`,
    'fixtures/notes-app/repo/test/page.test.js': "require('node:test')('there is a page', () => require('node:assert').ok(require('node:fs').existsSync('page.txt')));\n",
    'journeys/notes/starts/hidden/hidden-tests/starts.test.mjs': `${WALK}test('the app shows its page', async () => assert.match(await page(), /heading/));\n`,
    'journeys/notes/greet-and-part/hidden/hidden-tests/walk.test.mjs': `${WALK}test('a visitor is greeted and seen off', async () => assert.match(await page(), /${NOTES[0]!.to}[^]*${NOTES[1]!.to}/));\n`,
  };
  for (const x of NOTES) {
    files[`tasks/${x.id}/task.yaml`] = `id: ${x.id}\ntitle: ${x.title}\nfixture: notes-app\nset: merge\ntags: { complexity: low, area: frontend, kind: feature }\nexpect: solved\nbudget: { minutes: 5 }\ngrade: { hidden: [node, --test, "hidden-tests/*.test.mjs"] }\n`;
    files[`tasks/${x.id}/issue.md`] = `${x.issue}\n`;
    files[`tasks/${x.id}/hidden/hidden-tests/${x.id}.test.mjs`] = `// ${CANARY}\nimport assert from 'node:assert/strict';\nimport { readFileSync } from 'node:fs';\nimport { test } from 'node:test';\ntest('the words', () => assert.equal(readFileSync('${x.file}', 'utf8').trim(), '${x.to}'));\n`;
    for (const p of ['reference.patch', 'branch.patch']) files[`tasks/${x.id}/solutions/${p}`] = patchOf(x.file, x.from, x.to);
  }
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text);
  }
  return { root, tasks: NOTES.map((x) => x.id), patch: (task) => path.join(root, 'tasks', task, 'solutions', 'reference.patch') };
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
