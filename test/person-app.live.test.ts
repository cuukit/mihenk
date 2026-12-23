import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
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
});
