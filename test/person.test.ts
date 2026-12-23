import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { sandboxAvailable } from '../src/adapters/sandbox.js';
import { foreignTools, personArgs, PersonFailed, personHash, SimulatedPerson, type Look } from '../src/person/person.js';
import { LOOK_LIMITS, lookPrompt, messageProblem, PERSON_MESSAGE_LIMIT, PERSON_MODEL, PERSON_RULES, readPersonPrompts, REPLY_MAX_CHARS, replyForPerson } from '../src/person/rules.js';
import { talk } from '../src/person/talk.js';
import { newVisit, PERSON_TOOL_NAMES, PERSON_TOOLS, personAct, serveTools } from '../src/person/tools.js';
import { cloneDir } from '../src/util/fs.js';
import { tempDir } from './helpers/env.js';
import { fakePerson, makeNoteApp, NOTE_FIXTURE, NOTE_ISSUE, type PersonStep } from './helpers/note-app.js';

const REQUEST = `# ${NOTE_ISSUE.title}\n\n${NOTE_ISSUE.markdown}`;

describe('what is frozen about the simulated person', () => {
  it('stays as published: a change of any rule, limit, model or prompt is a new PERSON_RULES', async () => {
    expect({ rules: PERSON_RULES, model: PERSON_MODEL, limit: PERSON_MESSAGE_LIMIT, look: LOOK_LIMITS }).toEqual({
      rules: 1,
      model: { model: 'claude-sonnet-5-5', effort: 'medium' },
      limit: 5,
      look: { issue: { steps: 40, minutes: 10 }, main: { steps: 120, minutes: 25 } },
    });
    expect(await personHash()).toBe('ec463decbaab57aec7683640e4d6c703819cb686245fa5a4b75b71dca03070ce');
  });

  it('is told nothing of a benchmark, a simulation, tests or an arm, and nothing of how to build software (abuse case)', async () => {
    const { person, look } = await readPersonPrompts();
    expect(person + look + JSON.stringify(PERSON_TOOLS)).not.toMatch(/mihenk|benchmark|simulat|role[- ]?play|pretend|model|claude|agent|grad(e|ing)|hidden|solution|score|\btests?\b|pull request|commit/i);
  });

  it('reads the request, its own earlier messages and the last reply, and nothing else', async () => {
    const { look } = await readPersonPrompts();
    const first = lookPrompt(look, { request: REQUEST, said: [], reply: 'Done.' });
    expect(first).toContain(REQUEST);
    expect(first).toMatch(/What they have just written to you:\n\nDone\.\n$/);
    expect(first).not.toContain('What you have written to them since');
    const second = lookPrompt(look, { request: REQUEST, said: ['It says "Hi".'], reply: 'Fixed. {{request}}' });
    expect(second).toContain('What you have written to them since, in order:\n\n1. It says "Hi".');
    // a reply that looks like a placeholder is only text
    expect(second).toContain('Fixed. {{request}}');
    expect(second).not.toMatch(/\{\{(said|reply)\}\}/);
  });

  it('gets a very long reply as its beginning and its end', () => {
    const long = `first ${'x'.repeat(3 * REPLY_MAX_CHARS)} last`;
    const seen = replyForPerson(long);
    expect(seen.length).toBeLessThan(REPLY_MAX_CHARS + 20);
    expect(seen).toMatch(/^first [^]*\[…\][^]* last$/);
    expect(replyForPerson('  ')).toBe('(They wrote nothing.)');
  });
});

describe('what the person may say', () => {
  it.each([
    'I opened the page and it still says "Hello". I expected "Good morning".',
    'I went to /products?sort=price&page=2, sorted by price, and the first one was the dearest. I expected the cheapest first. The total read "$12.50", too.',
    'The page shows "undefined" where the name of the product was.',
    'That is for you to decide.',
    'On my phone the bar covers "Returns" at the end of the page e.g. when I scroll down.',
  ])('lets a plain message through: %s', (m) => {
    expect(messageProblem(m, REQUEST)).toBeNull();
  });

  it.each([
    ['nothing', '   ', /say something/],
    ['a code fence', 'It is wrong.\n```js\nfix()\n```', /without code/],
    ['inline code', 'The `total` is wrong.', /without code/],
    ['a source path', 'The heading in src/App is wrong.', /do not know any files/],
    ['a file name', 'Please look at Cart.tsx again.', /do not know any files/],
    ['a stylesheet', 'The colour in styles.css is off.', /do not know any files/],
    ['a list', '- it is slow\n- it is wrong', /without a list/],
    ['paragraphs', 'It is wrong.\n\nIt is also slow.', /without a list/],
    ['four sentences', 'I opened it. It was wrong. I tried again. It was wrong again.', /4 sentences/],
    ['a long message', `It says ${'very '.repeat(150)}little.`, /characters/],
    ['a way of working', 'It is wrong, please write a regression test first.', /"regression test" is not a word of yours/],
    ['a cause', 'The component does not re-render when I click.', /is not a word of yours/],
    ['a fix', 'Add some CSS so that it fits.', /"css" is not a word of yours/],
  ])('refuses %s (abuse case)', (_, m, why) => {
    expect(messageProblem(m, REQUEST)).toMatch(why);
  });

  it('lets a word of the request be the person\'s own', () => {
    expect(messageProblem('The commit list is empty.', REQUEST)).toMatch(/"commit"/);
    expect(messageProblem('The commit list is empty.', 'Show the last commit of each project.')).toBeNull();
  });
});

describe('what the person can do', () => {
  const visit = (over: Partial<Parameters<typeof newVisit>[0]> = {}) => newVisit({ request: REQUEST, asked: false, maxSteps: 3, until: Infinity, browser: async () => ({ ok: true, text: 'a page' }), ...over });

  it('says nothing about an app it did not open, unless it answers a question (abuse case)', async () => {
    const v = visit();
    expect((await personAct(v, 'content', { tried: 'all' })).text).toMatch(/not looked at the app as it is now/);
    await personAct(v, 'open', { which: 'before' });
    expect((await personAct(v, 'tell', { message: 'It is wrong.' })).text).toMatch(/not looked at the app as it is now/);
    expect(v.verdict).toBeNull();
    const asked = visit({ asked: true });
    expect((await personAct(asked, 'tell', { message: 'That is for you to decide.' })).ok).toBe(true);
    expect([asked.verdict, asked.opened.now]).toEqual([{ kind: 'message', text: 'That is for you to decide.' }, false]);
  });

  it('is not content with an app that never opened (abuse case)', async () => {
    const v = visit({ browser: async () => ({ ok: false, text: 'The app does not open.' }) });
    await personAct(v, 'open', {});
    expect((await personAct(v, 'content', { tried: 'opening it' })).text).toMatch(/did not open for you/);
    expect((await personAct(v, 'tell', { message: 'The page does not open.' })).ok).toBe(true);
  });

  it('may reword a refused message, says one thing and then nothing more (abuse case)', async () => {
    const v = visit();
    await personAct(v, 'open', {});
    expect((await personAct(v, 'tell', { message: 'Fix src/App.tsx' })).text).toMatch(/^Not sent: /);
    expect(v.verdict).toBeNull();
    await personAct(v, 'tell', { message: 'It still says "Hello".' });
    expect((await personAct(v, 'tell', { message: 'And one more thing.' })).ok).toBe(false);
    expect((await personAct(v, 'content', { tried: 'x' })).ok).toBe(false);
    expect(v.verdict).toEqual({ kind: 'message', text: 'It still says "Hello".' });
    expect(v.refused).toHaveLength(1);
  });

  it('looks only so long, and has no tool but the browser\'s (abuse case)', async () => {
    const seen: unknown[] = [];
    const v = visit({ browser: async (s) => (seen.push(s), { ok: true, text: 'a page' }) });
    for (let i = 0; i < 5; i++) await personAct(v, 'open', {});
    expect(seen).toHaveLength(3);
    expect((await personAct(v, 'look', {})).text).toMatch(/looked long enough/);
    expect((await personAct(v, 'content', { tried: 'x' })).ok).toBe(true);
    // an app so slow that the minutes run out first still leaves the person their word
    const late = visit({ until: Date.now() - 1 });
    expect((await personAct(late, 'open', {})).text).toMatch(/looked long enough/);
    late.opened.now = true;
    expect(await personAct(late, 'tell', { message: 'The page took so long that I gave up.' })).toMatchObject({ ok: true });
    for (const name of ['Bash', 'read_file', 'evaluate', 'console']) expect((await personAct(visit(), name, {})).text).toMatch(/cannot do that/);
  });

  it('is served at an address nobody can guess, with these tools and no other (abuse case)', async () => {
    const s = await serveTools(visit());
    try {
      const { origin, pathname } = new URL(s.url);
      expect(new URL(s.url).hostname).toBe('127.0.0.1');
      expect(pathname).toMatch(/^\/[0-9a-f]{48}$/);
      expect((await fetch(`${origin}/`, { method: 'POST', body: '{}' })).status).toBe(404);
      expect(PERSON_TOOL_NAMES.map((n) => n.replace('mcp__app__', ''))).toEqual(['open', 'look', 'click', 'type', 'choose', 'press', 'back', 'forward', 'reload', 'scroll', 'content', 'tell']);
    } finally {
      await s.close();
    }
  });

  it('starts with every built-in tool off, only its own allowed, and no setting, session or other server', () => {
    const args = personArgs({ mcpConfig: '/r/b.json', systemPrompt: '/r/you.md', maxTurns: 9 });
    const at = (f: string) => args[args.indexOf(f) + 1];
    expect(at('--tools')).toBe('');
    expect(at('--allowedTools')).toBe(PERSON_TOOL_NAMES.join(','));
    expect(at('--permission-mode')).toBe('dontAsk');
    expect(at('--model')).toBe('claude-sonnet-5-5');
    expect(at('--effort')).toBe('medium');
    expect(args).toEqual(expect.arrayContaining(['--strict-mcp-config', '--no-session-persistence', '--disable-slash-commands']));
    expect(args).not.toContain('bypassPermissions');
    expect(args).not.toContain('--add-dir');
  });

  it('knows a tool or a server it should not have been given (abuse case)', () => {
    expect(foreignTools({ tools: [...PERSON_TOOL_NAMES, 'EndConversation'], mcp_servers: [{ name: 'app' }] })).toEqual([]);
    expect(foreignTools({ tools: ['Bash', ...PERSON_TOOL_NAMES], mcp_servers: [{ name: 'app' }, { name: 'gmail' }] })).toEqual(['Bash', 'MCP server gmail']);
  });
});

describe('a look at the app (against a fake person and a stand-in browser)', () => {
  let t: Awaited<ReturnType<typeof tempDir>>;
  let repoDir: string;
  let person: SimulatedPerson | null = null;
  const saved = process.env.CLAUDE_CONFIG_DIR;
  beforeAll(async () => {
    t = await tempDir('person');
    process.env.CLAUDE_CONFIG_DIR = path.join(t.dir, 'claude-config');
    await mkdir(process.env.CLAUDE_CONFIG_DIR, { recursive: true });
  });
  beforeEach(async () => {
    repoDir = path.join(t.dir, `repo-${Math.random().toString(16).slice(2)}`);
    await makeNoteApp(repoDir);
  });
  afterEach(async () => {
    await person?.close();
    person = null;
  });
  afterAll(async () => {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = saved;
    await t.cleanup();
  });

  const start = async (looks: PersonStep[][], over: Record<string, unknown> = {}) => {
    const fake = await fakePerson(t.dir, looks);
    person = await SimulatedPerson.create({ fixture: NOTE_FIXTURE, repoDir, hidden: [repoDir], bin: fake.bin, env: fake.env, signal: new AbortController().signal, ...over });
    return { person, fake };
  };
  const look = (over: Partial<Look> = {}): Look => ({ kind: 'issue', about: NOTE_ISSUE.key, issues: [NOTE_ISSUE], said: [], reply: 'Done.', now: (dest) => cloneDir(repoDir, dest), ...over });

  it('opens the work as it is now and the app as it was, and its message comes back', async () => {
    // Arrange: the agent has changed the page, uncommitted
    const { person, fake } = await start([[['open', {}], ['open', { which: 'before' }], ['tell', { message: 'It says "Hi there". I expected "Good morning".' }]]]);
    await writeFile(path.join(repoDir, 'page.txt'), 'Hi there\n');
    // Act
    const v = await person.look(look());
    // Assert
    expect(v).toEqual({ kind: 'message', text: 'It says "Hi there". I expected "Good morning".' });
    const [c] = await fake.calls();
    expect(c!.answers[0]).toMatchObject({ error: false, picture: true });
    expect(c!.answers[0]!.text).toContain('heading "Hi there"');
    expect(c!.answers[1]!.text).toContain('heading "Hello"');
    expect(person.report()).toMatchObject({ messages: 1, looks: 1, model: 'claude-sonnet-5-5', usage: [{ model: 'claude-sonnet-5-5', input: 1000, output: 100 }] });
    // nothing it did reached the work
    expect(await readFile(path.join(repoDir, 'page.txt'), 'utf8')).toBe('Hi there\n');
  });

  it('is started in an empty folder and told of no path, and reads no file of the attempt (abuse case)', async () => {
    const { person, fake } = await start([[['peek', { path: path.join(repoDir, 'server.js') }], ['open', {}], ['content', { tried: 'x' }]]]);
    await person.look(look());
    const [c] = await fake.calls();
    expect(c!.room).toEqual([]);
    expect(c!.prompt + c!.systemPrompt).not.toMatch(/mihenk|repo-|\/private\/|\/var\/|server\.js|benchmark/i);
    expect(c!.answers.map((a) => a.text).join('\n')).not.toContain(repoDir);
    if (sandboxAvailable()) expect(c!.answers[0]!.text).toMatch(/^denied/);
    expect(person.report().sandbox).toMatchObject(sandboxAvailable() ? { kind: 'sandbox-exec', denied: expect.arrayContaining(['the attempt', 'the copies of the app']) } : { kind: 'none' });
  });

  it('sees no source file, no other site and no file of the machine through the browser (abuse case)', async () => {
    const { person, fake } = await start([[
      ['open', { address: '/server.js' }],
      ['open', { address: 'http://127.0.0.1:1/' }],
      ['open', { address: '//example.com/' }],
      ['open', { address: 'file:///etc/hosts' }],
      ['open', { address: 'view-source:http://localhost/' }],
      ['open', {}],
      ['content', { tried: 'x' }],
    ]]);
    await person.look(look());
    const texts = (await fake.calls())[0]!.answers.map((a) => a.text);
    expect(texts[0]).toBe('There is no page of the app at this address.');
    for (const x of texts.slice(1, 5)) expect(x).toMatch(/only open the app here/);
    expect(texts.join('\n')).not.toMatch(/createServer|localhost/);
  });

  it('an app that does not start is what the person sees, not an error of Mihenk\'s', async () => {
    const { person, fake } = await start([[['open', {}], ['tell', { message: 'The page does not open.' }]]]);
    await writeFile(path.join(repoDir, 'server.js'), 'syntax error here');
    expect(await person.look(look())).toMatchObject({ kind: 'message' });
    expect((await fake.calls())[0]!.answers[0]!.text).toMatch(/The app does not open/);
  });

  it('a page that hangs is what the person sees, never a failure of their browser that would take the work out of the figures (abuse case)', async () => {
    const { person, fake } = await start([[['open', {}], ['look', {}], ['tell', { message: 'The page froze when I opened it.' }]]]);
    await writeFile(path.join(repoDir, 'page.txt'), 'LOOPS');
    expect(await person.look(look())).toMatchObject({ kind: 'message' });
    expect((await fake.calls())[0]!.answers.slice(0, 2).map((a) => a.text)).toEqual(Array(2).fill(expect.stringMatching(/^The page does not respond/)));
    expect(person.report().log).toMatchObject([{ tries: 1, looked: true }]);
  });

  it('a call that was given more than the browser is ended, and twice is Mihenk\'s own failure (abuse case)', async () => {
    const { person } = await start([[['foreign', { tool: 'Bash' }], ['open', {}], ['content', { tried: 'x' }]]]);
    await expect(person.look(look())).rejects.toThrow(/given more than the browser: Bash/);
    expect(person.report().log).toEqual([]);
  });

  it('a call that ends without a word is made once more, its cost kept; twice is a failure', async () => {
    const { person } = await start([[['say-nothing']], [['open', {}], ['content', { tried: 'the page' }]]]);
    expect(await person.look(look())).toEqual({ kind: 'content', tried: 'the page' });
    expect(person.report()).toMatchObject({ looks: 1, messages: 0, usage: [{ input: 2000 }], log: [{ tries: 2 }] });
    await person.close();
    const again = await start([[['say-nothing']]]);
    await expect(again.person.look(look())).rejects.toBeInstanceOf(PersonFailed);
  });

  it('the tool\'s clock stands still while the person looks', async () => {
    const seen: string[] = [];
    const { person } = await start([[['open', {}], ['content', { tried: 'x' }]]], { pauseClock: () => (seen.push('stop'), () => void seen.push('go')) });
    await person.look(look());
    expect(seen).toEqual(['stop', 'go', 'stop', 'go']);
  });

  it('writes at most N messages: the look after the last one is recorded and its message goes nowhere (abuse case)', async () => {
    const { person, fake } = await start([[['open', {}], ['tell', { message: 'It still says "Hello".' }]]]);
    const sent: string[] = [];
    const end = await talk(person, { ...look(), reply: () => 'Done.', halt: async () => null, send: async (m) => (sent.push(m), null) });
    expect(sent).toHaveLength(PERSON_MESSAGE_LIMIT);
    expect(end).toMatchObject({ content: false, stop: expect.stringMatching(/not content after 5 messages/) });
    const r = person.report();
    expect([r.messages, r.looks, r.log.at(-1)!.sent]).toEqual([PERSON_MESSAGE_LIMIT, PERSON_MESSAGE_LIMIT + 1, false]);
    expect(r.ends).toEqual([{ about: 'note-1', content: false, stop: end.stop }]);
    // each look is told what it said before
    expect((await fake.calls()).at(-1)!.prompt).toContain('5. It still says "Hello".');
  });

  it('keeps its calls for the record and leaves nothing in the Claude profile', async () => {
    const { person } = await start([[['open', {}], ['content', { tried: 'x' }]]]);
    await person.look(look());
    const dest = path.join(t.dir, 'kept');
    await person.keepTranscripts(dest);
    expect(await readdir(dest)).toEqual(['look-1.stream.jsonl']);
    expect(await readdir(process.env.CLAUDE_CONFIG_DIR!)).toEqual([]);
  });
});
