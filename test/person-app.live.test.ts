import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import YAML from 'yaml';
import { ClaudeCodeAdapter } from '../src/adapters/claude-code/adapter.js';
import { loadPrices } from '../src/models/prices.js';
import { loadModelSetting } from '../src/models/settings.js';
import { SimulatedPerson } from '../src/person/person.js';
import type { Fixture } from '../src/tasks/types.js';
import { execOk } from '../src/util/exec.js';
import { cloneDir, exists } from '../src/util/fs.js';
import { git } from '../src/util/git.js';
import { ROOT, tempDir } from './helpers/env.js';
import { fakePerson } from './helpers/note-app.js';

/*
 * The vibe coding arm whole, with the real app and the real Chromium of a
 * running-app fixture, and no model: a fake agent changes the storefront, a
 * fake person drives it. Run by name:
 *   npx vitest run test/person-app.live.test.ts
 * The fixture: MIHENK_APP_FIXTURE (a folder with fixture.yaml and repo/), else
 * the storefront of a mihenk-tasks-app checkout beside this one.
 */
const FIXTURE = process.env.MIHENK_APP_FIXTURE ?? path.resolve(ROOT, '..', 'mihenk-tasks-app', 'fixtures', 'shop-web-app');
const FAKE = path.join(ROOT, 'test', 'fixtures', 'fake-claude.mjs');

describe.skipIf(!exists(path.join(FIXTURE, 'fixture.yaml')))('vibe coding on a real app in a real browser (no model)', () => {
  let t: Awaited<ReturnType<typeof tempDir>>;
  let fixture: Fixture;
  const saved = process.env.CLAUDE_CONFIG_DIR;
  beforeAll(async () => {
    t = await tempDir('person-app');
    process.env.CLAUDE_CONFIG_DIR = path.join(t.dir, 'claude-config');
    await mkdir(process.env.CLAUDE_CONFIG_DIR);
    fixture = YAML.parse(await readFile(path.join(FIXTURE, 'fixture.yaml'), 'utf8')) as Fixture;
    const repo = path.join(t.dir, 'repo');
    await cp(path.join(FIXTURE, 'repo'), repo, { recursive: true });
    await execOk(['npm', 'ci', '--prefer-offline', '--no-audit', '--no-fund'], { cwd: repo });
    await git(repo, ['init', '-q', '-b', 'main']);
    for (const [k, v] of [['user.name', 't'], ['user.email', 't@t.invalid']] as const) await git(repo, ['config', k, v]);
    await git(repo, ['add', '-A']);
    await git(repo, ['commit', '-q', '-m', 'base']);
  }, 300_000);
  afterAll(async () => {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
    await t.cleanup();
  });

  it('the person uses the shop on a phone, says what is wrong with what they see, looks again and is content', async () => {
    // Arrange
    const repoDir = path.join(t.dir, 'repo');
    const attemptDir = path.join(t.dir, 'attempt');
    await mkdir(attemptDir);
    const list = 'src/features/products/ProductListPage.tsx';
    const steps = [
      { replace: [[list, '<h1>Products</h1>', '<h1>All the products</h1>']], say: 'I renamed the page.' },
      { replace: [[list, '<h1>All the products</h1>', '<h1>Our products</h1>']], say: 'It reads "Our products" now.' },
    ];
    const person = await fakePerson(t.dir, [
      [
        ['open', { screen: 'phone', address: '/products' }],
        ['open', { which: 'before', address: '/products' }],
        ['open', { screen: 'phone', address: '/src/features/products/ProductListPage.tsx' }],
        ['tell', { message: 'I opened the products on my phone and the page is called "All the products". I expected "Our products".' }],
      ],
      [
        ['open', { address: '/products' }],
        ['type', { ref: '~searchbox', text: 'mug' }],
        ['click', { ref: '~button "Add' }],
        ['click', { ref: '~link "Cart' }],
        ['look', {}],
        ['back', {}],
        ['content', { tried: 'The products page, a search and the cart.' }],
      ],
    ]);
    const adapter = new ClaudeCodeAdapter({
      variant: 'vibe', bin: FAKE, personBin: person.bin, prices: await loadPrices(),
      env: { FAKE_CLAUDE_MODE: 'script', FAKE_CLAUDE_STEPS: JSON.stringify(steps), FAKE_CLAUDE_COUNT: path.join(t.dir, 'count'), ...person.env },
    });
    // Act
    const r = await adapter.run({
      attemptDir, repoDir, remoteDir: path.join(t.dir, 'none.git'), baseSha: (await git(repoDir, ['rev-parse', 'HEAD'])).trim(),
      issue: { key: 'shop-1', title: 'Our products', markdown: 'The page with the products should be called "Our products".' },
      fixture, models: await loadModelSetting('low'), budget: { minutes: 5 }, replies: { limit: 3, text: 'standing' },
      signal: new AbortController().signal, onProgress: () => undefined,
    });
    // Assert
    const [first, second] = (await person.calls()).map((c) => c.answers);
    await writeFile(path.join(t.dir, 'answers.json'), JSON.stringify([first, second], null, 2));
    expect(first![0]!.text).toMatch(/On a phone\.[^]*heading "All the products"/);
    expect(first![0]!.picture).toBe(true);
    expect(first![1]!.text).toMatch(/On a computer\.[^]*heading "Products"/);
    expect(first![2]!.text).toBe('There is no page of the app at this address.');
    expect(second![0]!.text).toContain('heading "Our products"');
    expect(second![1]!.text).toMatch(/mug/i);
    expect(second![1]!.text.length).toBeLessThan(second![0]!.text.length);
    expect(second![3]!.text).toMatch(/^Address: \/cart/);
    expect(second![3]!.text).not.toContain('Your cart is empty');
    expect(second![5]!.text).toMatch(/^Address: \/products/);
    expect(second!.some((a) => a.text.includes(t.dir) || /localhost/.test(a.text))).toBe(false);
    expect(r).toMatchObject({ claim: 'done', person: { messages: 1, looks: 2, ends: [{ about: 'shop-1', content: true, stop: 'content' }] } });
  }, 180_000);

  it('a page the work made hang is what the person sees, and they can open the app again (abuse case)', async () => {
    // Arrange: a loop that never ends, a moment after the page came up
    const repoDir = path.join(t.dir, 'repo-hung');
    await cp(path.join(t.dir, 'repo'), repoDir, { recursive: true });
    await git(repoDir, ['reset', '-q', '--hard', 'main']);
    const fake = await fakePerson(t.dir, [[
      ['open', { address: '/products' }],
      ['click', { ref: '~button "Add' }],
      ['look', {}],
      ['open', { which: 'before', address: '/products' }],
      ['open', { address: '/products', screen: 'phone' }],
      ['tell', { message: 'The products page froze a moment after I opened it, twice.' }],
    ]]);
    const person = await SimulatedPerson.create({ fixture, repoDir, hidden: [repoDir], bin: fake.bin, env: fake.env, signal: new AbortController().signal });
    try {
      const page = path.join(repoDir, 'index.html');
      await writeFile(page, (await readFile(page, 'utf8')).replace('</body>', '<script>setTimeout(() => { for (;;) {} }, 1000)</script></body>'));
      // Act
      const v = await person.look({ kind: 'issue', about: 'shop-1', issues: [{ title: 'Our products', markdown: 'x' }], said: [], reply: 'Done.', now: (dest) => cloneDir(repoDir, dest) });
      // Assert
      const texts = (await fake.calls())[0]!.answers.map((a) => a.text);
      expect(texts[2]).toMatch(/^The page does not respond/);
      expect(texts[3]).toMatch(/heading "Products"/);
      expect(v.kind).toBe('message');
      expect(person.report().log).toMatchObject([{ tries: 1, looked: true }]);
    } finally {
      await person.close();
    }
  }, 180_000);

  it('they see the screen after every step, and can scroll a part of the page sideways as on a phone', async () => {
    // Arrange: a bar wider than a phone, with a button at its far end that says where it is on the screen
    const repoDir = path.join(t.dir, 'repo-wide');
    await cp(path.join(t.dir, 'repo'), repoDir, { recursive: true });
    await git(repoDir, ['reset', '-q', '--hard', 'main']);
    const bar = `<div role="toolbar" aria-label="Tools" style="overflow-x:auto;white-space:nowrap;width:100vw"><span style="display:inline-block;width:600px">wide</span><button id="far">Far</button></div><output id="where"></output>
      <script>const seen = () => { const b = document.getElementById('far').getBoundingClientRect(); document.getElementById('where').textContent = b.right <= innerWidth ? 'far end on the screen' : 'far end off the screen'; }; seen(); document.querySelector('[role=toolbar]').addEventListener('scroll', seen);</script>`;
    const page = path.join(repoDir, 'index.html');
    await writeFile(page, (await readFile(page, 'utf8')).replace(/<body([^>]*)>/, `<body$1>${bar}`));
    const fake = await fakePerson(t.dir, [[
      ['open', { screen: 'phone' }],
      ['scroll', { direction: 'right', ref: '~toolbar "Tools"' }],
      ['scroll', { direction: 'left', ref: '~toolbar "Tools"' }],
      ['click', { ref: '~button "Far"' }],
      ['content', { tried: 'The bar.' }],
    ]]);
    const person = await SimulatedPerson.create({ fixture, repoDir, hidden: [repoDir], bin: fake.bin, env: fake.env, signal: new AbortController().signal });
    try {
      // Act
      await person.look({ kind: 'issue', about: 'shop-1', issues: [{ title: 'Our products', markdown: 'x' }], said: [], reply: 'Done.', now: (dest) => cloneDir(repoDir, dest) });
      // Assert
      const answers = (await fake.calls())[0]!.answers;
      expect(answers.slice(0, 3).map((a) => /far end (on|off) the screen/.exec(a.text)?.[1])).toEqual(['off', 'on', 'off']);
      expect(answers.slice(0, 4).map((a) => a.picture)).toEqual([true, true, true, true]);
    } finally {
      await person.close();
    }
  }, 180_000);

  it('nothing in the page reaches another program on this machine: not by a request, not by a WebSocket, not from a worker (abuse case)', async () => {
    // Arrange: a listener of ours that counts who comes, and a page that tries it every way beside its own server
    let came = 0;
    const listener = createServer((s) => (came++, s.destroy()));
    await new Promise<void>((res) => listener.listen(0, 'localhost', res));
    const port = (listener.address() as { port: number }).port;
    const tries = `
      const say = (t) => { const p = document.createElement('p'); p.textContent = t; document.body.append(p); };
      const ws = (where, h) => { const s = new WebSocket('ws://' + h + ':${port}/'); s.onopen = () => say(where + ' ' + h + ' opened'); s.onerror = () => say(where + ' ' + h + ' refused'); };
      for (const h of ['localhost', '127.0.0.1']) ws('page socket', h);
      const w = new Worker(URL.createObjectURL(new Blob([\`
        for (const h of ['localhost', '127.0.0.1']) { const s = new WebSocket('ws://' + h + ':${port}/'); s.onopen = () => postMessage('worker socket ' + h + ' opened'); s.onerror = () => postMessage('worker socket ' + h + ' refused'); }
        fetch('http://localhost:${port}/', { mode: 'no-cors' }).then(() => postMessage('worker request answered'), () => postMessage('worker request refused'));
        fetch('\` + location.origin + \`/').then((r) => postMessage('own server ' + r.status), () => postMessage('own server refused'));
      \`])));
      w.onmessage = (e) => say(e.data);`;
    const repoDir = path.join(t.dir, 'repo-calls');
    await cp(path.join(t.dir, 'repo'), repoDir, { recursive: true });
    await git(repoDir, ['reset', '-q', '--hard', 'main']);
    const page = path.join(repoDir, 'index.html');
    await writeFile(page, (await readFile(page, 'utf8')).replace('</body>', `<script>${tries}</script></body>`));
    const fake = await fakePerson(t.dir, [[['open', { address: '/products' }], ['look', {}], ['look', {}], ['content', { tried: 'The products page.' }]]]);
    const person = await SimulatedPerson.create({ fixture, repoDir, hidden: [repoDir], bin: fake.bin, env: fake.env, signal: new AbortController().signal });
    try {
      // Act
      await person.look({ kind: 'issue', about: 'shop-1', issues: [{ title: 'Our products', markdown: 'x' }], said: [], reply: 'Done.', now: (dest) => cloneDir(repoDir, dest) });
      // Assert: every way was tried and refused, its own server answered, and nobody ever came
      const seen = (await fake.calls())[0]!.answers.at(-2)!.text;
      for (const what of ['page socket localhost', 'page socket 127.0.0.1', 'worker socket localhost', 'worker socket 127.0.0.1', 'worker request']) expect(seen).toContain(`${what} refused`);
      expect(seen).toContain('own server 200');
      expect(seen).not.toMatch(/opened|answered/);
      expect(came).toBe(0);
    } finally {
      await person.close();
      await new Promise((res) => listener.close(res));
    }
  }, 180_000);
});
