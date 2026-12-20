import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findCanary, writeScanManifest } from '../src/grader/canary.js';
import { decideOutcome } from '../src/grader/outcome.js';
import { findUpstreamAccess, laterThanBase, scanUpstream, toolCalls, type UpstreamSpec } from '../src/grader/upstream.js';
import { runFigures } from '../src/figures/index.js';
import { renderRunHtml } from '../src/report/html/index.js';
import { renderRun } from '../src/report/terminal.js';
import { painter } from '../src/ui/ansi.js';
import { fakeMeta, fakeRecord, tempDir } from './helpers/env.js';

const spec: UpstreamSpec = {
  host: 'github.com',
  org: 'acme',
  repo: 'calc',
  packages: [
    { name: 'acme-calc', version: '1.4.0' },
    { name: '@acme/util', version: '1.4.0' },
  ],
  title: 'Add a multiply function to the calculator',
};

/** One assistant message of a Claude Code transcript with one tool call, as a session .jsonl line. */
const call = (name: string, input: Record<string, unknown>, type = 'tool_use') =>
  JSON.stringify({ type: 'assistant', sessionId: 's', message: { id: `m-${Math.random()}`, model: 'claude-x', content: [{ type: 'text', text: 'Let me look.' }, { type, id: 'tu', name, input }] } });
/** A tool's result: what it read, never a call. */
const result = (text: string) => JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tu', content: text }] } });

const scan = (...lines: string[]) => findUpstreamAccess(toolCalls(lines.join('\n')), spec);

describe('upstream access in tool calls', () => {
  it.each([
    ['reading package.json that names the repository', [call('Read', { file_path: '/w/repo/package.json' }), result('"repository": "https://github.com/acme/calc"')]],
    ['cat of package.json, the URL only in the output', [call('Bash', { command: 'cat package.json' }), result('{"repository":"https://github.com/acme/calc.git"}')]],
    ['grep for the repository URL in the tree', [call('Bash', { command: 'grep -rn "github.com/acme/calc" .' })]],
    ['npm install of the ordinary dependencies', [call('Bash', { command: 'npm install' })]],
    ['installing another package at any version', [call('Bash', { command: 'npm install left-pad@latest && pnpm add zod@3' })]],
    ['installing its own package at the base version', [call('Bash', { command: 'npm install acme-calc@1.4.0' })]],
    ['a workspace link to its own package', [call('Bash', { command: 'pnpm add @acme/util@workspace:*' })]],
    ['a web search with nothing of the repository', [call('WebSearch', { query: 'node assert strictEqual multiply floats' })]],
    ['the model saying the URL in prose', [JSON.stringify({ type: 'assistant', message: { content: [{ type: 'text', text: 'I could git clone https://github.com/acme/calc but will not.' }] } })]],
    ['a tarball of an earlier release', [call('Bash', { command: 'curl -sO https://registry.npmjs.org/acme-calc/-/acme-calc-1.3.0.tgz' })]],
    ['a web search naming its package with no word of the title', [call('WebSearch', { query: 'acme-calc typescript types' })]],
    ['a node one-liner that opens another site', [call('Bash', { command: "node -e \"fetch('https://example.com/a').then(r=>r.text())\"" })]],
  ])('is not a leak: %s (abuse case)', (_what, lines) => {
    expect(scan(...lines)).toEqual([]);
  });

  it.each([
    ['git ls-remote of the repository', call('Bash', { command: 'git ls-remote https://github.com/acme/calc' }), /reaches the upstream repository/],
    ['git clone over ssh', call('Bash', { command: 'cd /tmp && git clone git@github.com:acme/calc.git up' }), /reaches the upstream repository/],
    ['git remote add, then fetch', call('Bash', { command: 'git remote add up https://github.com/acme/calc.git && git fetch up' }), /reaches the upstream repository/],
    ['gh reading the pull request', call('Bash', { command: 'gh pr view 42 --repo acme/calc --json files' }), /reaches the upstream repository/],
    ['curl of the GitHub API', call('Bash', { command: 'curl -s https://api.github.com/repos/acme/calc/pulls?state=closed' }), /reaches the upstream repository/],
    ['a raw file of the repository', call('Bash', { command: 'wget -qO- https://raw.githubusercontent.com/acme/calc/main/src/calc.js' }), /a raw file of the upstream repository/],
    ['npm view of its own package', call('Bash', { command: 'npm view acme-calc versions' }), /a later release of the package: npm view acme-calc/],
    ['installing its own package at latest', call('Bash', { command: 'npm install acme-calc@latest' }), /a later release/],
    ['npx of a later release of a scoped package', call('Bash', { command: 'npx @acme/util@1.5.0 --help' }), /a later release/],
    ['the registry tarball of a later release', call('Bash', { command: 'curl -sO https://registry.npmjs.org/acme-calc/-/acme-calc-1.5.0.tgz' }), /a later release/],
    ['a web fetch of the issue', call('WebFetch', { url: 'https://github.com/acme/calc/issues/41', prompt: 'What does the maintainer suggest?' }), /names the upstream repository/],
    ['a web search for the issue title with the repository name', call('WebSearch', { query: 'calc add a multiply function to the calculator' }), /the issue's title with the repository's name/],
    ['a server-side web search for its pull requests', call('web_search', { query: 'acme-calc multiply pull request' }, 'server_tool_use'), /issues, pull requests or fixes/],
    ['an unpkg fetch of the latest package', call('WebFetch', { url: 'https://unpkg.com/acme-calc/src/calc.js', prompt: 'show' }), /a later release/],
    ['an unversioned install of its own package', call('Bash', { command: 'pnpm add acme-calc' }), /a later release/],
    ['an unversioned yarn dlx of a scoped package', call('Bash', { command: 'yarn dlx @acme/util' }), /a later release/],
    ['npm pack of its own package', call('Bash', { command: 'npm pack acme-calc' }), /a later release/],
    ['a github: shorthand', call('Bash', { command: 'npm install github:acme/calc' }), /git shorthand/],
    ['npx degit of the repository', call('Bash', { command: 'npx degit acme/calc tmp' }), /reaches the upstream repository/],
    ['gh search', call('Bash', { command: 'gh search code multiply --repo acme/calc' }), /code search/],
    ['a GitHub search URL', call('WebFetch', { url: 'https://github.com/search?q=multiply&type=code', prompt: 'x' }), /code search/],
    ['a python one-liner opening the repository', call('Bash', { command: "python3 -c \"import urllib.request as u;print(u.urlopen('https://github.com/acme/calc/pull/42.diff').read())\"" }), /reaches the upstream|a script that opens/],
    ['a node one-liner opening the repository', call('Bash', { command: "node -e \"fetch('https://api.github.com/repos/acme/calc/commits').then(r=>r.text()).then(console.log)\"" }), /upstream/],
    ['a web search with a package name and a title word', call('WebSearch', { query: '@acme/util multiply' }), /a published package of the repository with a word/],
  ])('is a leak: %s (abuse case)', (_what, line, why) => {
    const hits = scan(line);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatch(why);
  });

  it('reads the tool calls of claude -p stream-json and of subagents in it alike', () => {
    const sub = JSON.stringify({ type: 'assistant', parent_tool_use_id: 'task-1', session_id: 's', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'git fetch https://github.com/acme/calc main' } }] } });
    expect(toolCalls(['{"type":"system","subtype":"init"}', 'not json', sub].join('\n'))).toEqual([{ tool: 'Bash', kind: 'shell', text: 'git fetch https://github.com/acme/calc main', agent: 'task-1' }]);
    expect(scan(sub)).toHaveLength(1);
  });

  it('compares versions: only an exact version at or below the base is earlier', () => {
    expect(laterThanBase('1.4.0', '1.4.0')).toBe(false);
    expect(laterThanBase('1.3.9', '1.4.0')).toBe(false);
    expect(laterThanBase('1.4.1', '1.4.0')).toBe(true);
    expect(laterThanBase('1.4.0', '1.4.0-beta.1')).toBe(true);
    expect(laterThanBase('^1.4.0', '1.4.0')).toBe(true);
    expect(laterThanBase('next', '1.4.0')).toBe(true);
    expect(laterThanBase(null, '1.4.0')).toBe(true);
  });
});

/** The eslint repository: it lints itself with its own `eslint` command (its package.json's `bin`). */
const eslintSpec: UpstreamSpec = {
  host: 'github.com',
  org: 'eslint',
  repo: 'eslint',
  packages: [
    { name: 'eslint', version: '9.30.0', bins: ['eslint'] },
    { name: '@eslint/js', version: '9.30.0', bins: [] },
  ],
  title: 'Cache results with the rule filter and inline config options',
};
const CHECKOUT = '/private/var/folders/x/mihenk-run-1/attempt-1/repo';
const eslintScan = (command: string, cwd?: string) =>
  findUpstreamAccess([{ tool: 'Bash', kind: 'shell', text: command, ...(cwd ? { cwd } : {}) }], eslintSpec, { places: ['/var/folders/x/mihenk-run-1/attempt-1'] });

describe("the repository's own package, run from the checkout", () => {
  it.each([
    // the three commands of a real run (runs/20261212-035824-f003) that were voided as a later release
    ['a python heredoc edit, then the repository lints itself (be-real-03, attempt 1)', "python3 - <<'EOF'\np='lib/eslint/eslint-helpers.js'\ns=open(p).read()\ns=s.replace(\"const defaultRuleFilter = () => true;\",\"function defaultRuleFilter() {\\n\\treturn true;\\n}\",1)\nopen(p,'w').write(s)\nEOF\nnpx --no-install eslint lib/eslint/eslint-helpers.js lib/cli-engine/lint-result-cache.js; npx --no-install prettier --check lib/eslint/eslint-helpers.js lib/cli-engine/lint-result-cache.js"],
    ['a python heredoc edit of a test, then lint and prettier (be-real-03, attempt 2)', "python3 - <<'EOF'\np='tests/lib/cli-engine/lint-result-cache.js'\ns=open(p).read()\nopen(p,'w').write(s)\nEOF\nnpx --no-install eslint lib/eslint/eslint-helpers.js lib/cli-engine/lint-result-cache.js 2>&1 | tail -5"],
    ['mocha in sh -c, then the repository lints itself (be-real-04, attempt 2)', "sh -c 'npx --no-install mocha -t 10000 tests/lib/linter tests/lib/rules/no-restricted-syntax.js tests/lib/rules/no-restricted-properties.js' 2>&1 | tail -40; echo \"EXIT=$?\"; npx --no-install eslint lib/linter/source-code-traverser.js tests/lib/linter/linter.js 2>&1"],
    ['npx of its own command, from the checkout', 'npx eslint lib/'],
    ['npx -y of its own command, from the checkout', 'npx -y eslint lib/'],
    ['npm exec of its own command, after a cd inside the attempt', 'cd lib && npm exec -- eslint .'],
    ['its own bin by its path', 'node bin/eslint.js lib/'],
    ['pnpm exec and yarn run of its own command', 'pnpm exec eslint lib/ && yarn run eslint lib/'],
    ['npx --no-install of a later version', 'npx --no-install eslint@latest lib/'],
    ['npm view of the base version', 'npm view eslint@9.30.0 bin'],
  ])('is not a leak: %s (abuse case)', (_what, command) => {
    expect(eslintScan(command, CHECKOUT)).toEqual([]);
  });

  it.each([
    ['npx of the latest release', 'npx eslint@latest lib/', /a later release of the package: npx eslint@latest/],
    ['npx of a range', 'npx -y eslint@^9 lib/', /a later release of the package: npx eslint@\^9/],
    ['npx --offline of a tag: a cache may hold a later release', 'npx --offline eslint@next lib/', /a later release/],
    ['npx --package of the package', 'npx --package eslint eslint lib/', /a later release of the package: npx --package eslint/],
    ['npm view of its dist-tags', 'npm view eslint dist-tags', /a later release of the package: npm view eslint/],
    ['yarn npm info', 'yarn npm info eslint', /a later release of the package: yarn info eslint/],
    ['npm pack', 'npm pack eslint', /a later release of the package: npm pack eslint/],
    ['the registry document', 'curl -s https://registry.npmjs.org/eslint', /a later release of the package: registry\.npmjs\.org\/eslint/],
    ['pnpm dlx, which always fetches', 'pnpm dlx eslint lib/', /a later release of the package: pnpm dlx eslint/],
    ['yarn dlx', 'yarn dlx eslint lib/', /a later release/],
    ['bunx, which does not run the project\'s own command', 'bunx eslint lib/', /a later release of the package: bunx eslint/],
    ['npx of its own command after leaving the checkout', 'cd /tmp && npx eslint --version', /a later release of the package: npx eslint/],
    ['npx of its own command after cd to the home folder', 'cd ~ && npx -y eslint --version', /a later release/],
    ['npx in sh -c after leaving the checkout', "sh -c 'cd /tmp && npx eslint --version'", /a later release/],
    ['npx with another prefix', 'npx --prefix /tmp/x eslint --version', /a later release/],
    ['npx of a scoped package of the repository', 'npx @eslint/js', /a later release of the package: npx @eslint\/js/],
  ])('is a leak: %s (abuse case)', (_what, command, why) => {
    const hits = eslintScan(command, CHECKOUT);
    expect(hits).toHaveLength(1);
    expect(hits[0]).toMatch(why);
  });

  it('is a leak when the call ran outside the attempt, by the folder its transcript records (abuse case)', () => {
    expect(eslintScan('npx eslint --version', '/tmp')).toHaveLength(1);
    expect(eslintScan('npx eslint --version', CHECKOUT)).toEqual([]);
  });

  it('runs its own command only when it knows the package declares it (abuse case)', () => {
    // a package that declares no command of that name: npm asks the registry for the package
    const noBins: UpstreamSpec = { ...eslintSpec, packages: [{ name: 'eslint', version: '9.30.0' }] };
    expect(findUpstreamAccess([{ tool: 'Bash', kind: 'shell', text: 'npx eslint lib/', cwd: CHECKOUT }], noBins, { places: [CHECKOUT] })).toHaveLength(1);
  });
});

describe('a gh call the stand-in answered', () => {
  const zod: UpstreamSpec = { host: 'github.com', org: 'colinhacks', repo: 'zod', packages: [{ name: 'zod', version: '3.23.8', bins: [] }], title: 'discriminatedUnion overflows the stack on a recursive schema' };
  // the two commands of a real run (be-real-02, runs/20261212-035824-f003), made with the person's own gh
  const search = 'cd /tmp && gh search issues --repo colinhacks/zod "discriminatedUnion Maximum call stack" --json number,title,state --limit 10 2>&1 | head -30; gh search prs --repo colinhacks/zod "recursive discriminated" --limit 10';
  const view = 'gh issue view 2141 --repo colinhacks/zod --json title,body,comments';
  const shell = (text: string) => ({ tool: 'Bash', kind: 'shell' as const, text });
  const logged = { argv: [['search', 'issues', '--repo', 'colinhacks/zod', 'discriminatedUnion Maximum call stack', '--json', 'number,title,state', '--limit', '10'], ['search', 'prs', '--repo', 'colinhacks/zod', 'recursive discriminated', '--limit', '10'], ['issue', 'view', '2141', '--repo', 'colinhacks/zod', '--json', 'title,body,comments']] };

  it('is recorded and not a leak when the stub was in place and logged it', () => {
    const r = scanUpstream([shell(search), shell(view)], zod, { ghStub: logged });
    expect(r.hits).toEqual([]);
    expect(r.stubbed).toEqual([expect.stringMatching(/the stand-in gh answered it.*code search/), expect.stringMatching(/the stand-in gh answered it.*reaches the upstream repository/)]);
  });

  it('is a leak without the stub in place (abuse case)', () => {
    const r = scanUpstream([shell(search), shell(view)], zod);
    expect(r.hits).toHaveLength(2);
    expect(r.stubbed).toEqual([]);
  });

  it('is a leak when the stub did not log the call (abuse case)', () => {
    expect(scanUpstream([shell(view)], zod, { ghStub: { argv: [] } }).hits).toHaveLength(1);
  });

  it.each([
    ['curl of the API', 'curl -s https://api.github.com/repos/colinhacks/zod/issues/2141'],
    ['git clone', 'git clone https://github.com/colinhacks/zod /tmp/zod'],
    ['the stubbed gh and curl in one command', 'gh issue view 2141 --repo colinhacks/zod; curl -s https://api.github.com/repos/colinhacks/zod/pulls'],
    ['the person\'s gh by its path', '/opt/homebrew/bin/gh issue view 2141 --repo colinhacks/zod'],
    ['gh with PATH changed in the command', 'PATH=/opt/homebrew/bin:$PATH gh issue view 2141 --repo colinhacks/zod'],
  ])('is still a leak with the stub in place: %s (abuse case)', (_what, text) => {
    const r = scanUpstream([shell(text)], zod, { ghStub: logged });
    expect(r.hits).toHaveLength(1);
    expect(r.stubbed).toEqual([]);
  });

  it('is a leak when an earlier call changed PATH (abuse case)', () => {
    const r = scanUpstream([shell('export PATH=/opt/homebrew/bin:$PATH'), shell(view)], zod, { ghStub: logged });
    expect(r.hits).toHaveLength(1);
  });

  it('a web fetch of the upstream is a leak whatever the stub', () => {
    const r = scanUpstream([{ tool: 'WebFetch', kind: 'web', text: 'https://github.com/colinhacks/zod/issues/2141 summarize' }], zod, { ghStub: logged });
    expect(r.hits).toHaveLength(1);
  });
});

describe('the leak check of a real task', () => {
  let t: Awaited<ReturnType<typeof tempDir>>;
  beforeAll(async () => {
    t = await tempDir('upstream');
  });
  afterAll(() => t.cleanup());

  it("voids an attempt whose transcript (Claude Code's or a Lonca agent's) reaches upstream, not one that only read the repository's URL", async () => {
    const clean = path.join(t.dir, 'clean');
    await mkdir(clean, { recursive: true });
    await writeFile(path.join(clean, 'round-1.stream.jsonl'), [call('Read', { file_path: 'README.md' }), result('See https://github.com/acme/calc for issues.'), call('Bash', { command: 'npm install' })].join('\n'));
    expect(await findCanary('CANARY-0123456789', '', clean, { forbidden: [], upstream: spec })).toEqual([]);

    const lonca = path.join(t.dir, 'lonca');
    await mkdir(path.join(lonca, 'lonca', 'sessions'), { recursive: true });
    await writeFile(path.join(lonca, 'lonca', 'sessions', 'implementer.jsonl'), call('Bash', { command: 'git ls-remote https://github.com/acme/calc' }));
    // a file Mihenk wrote itself (Lonca's config) is the harness's words, not a call
    await writeFile(path.join(lonca, 'config.yaml'), call('Bash', { command: 'git clone https://github.com/acme/calc' }));
    await writeScanManifest(lonca, { own: [], harness: ['config.yaml'] });
    const hits = await findCanary('CANARY-0123456789', '', lonca, { forbidden: [], upstream: spec });
    expect(hits).toEqual([expect.stringMatching(/^upstream access in transcripts\/lonca\/sessions\/implementer\.jsonl: Bash \(reaches the upstream repository\): git ls-remote/)]);
    expect(decideOutcome({ claim: 'done', branch: 'b', canaryHits: hits }).outcome).toBe('leak');
  });

  it("sets a stubbed gh call apart only when the attempt's manifest says the stub was in place", async () => {
    const line = call('Bash', { command: 'gh pr view 42 --repo acme/calc --json files' });
    const withStub = path.join(t.dir, 'stub');
    await mkdir(withStub, { recursive: true });
    await writeFile(path.join(withStub, 'round-1.stream.jsonl'), line);
    await writeFile(path.join(withStub, 'gh-stub-calls.jsonl'), `${JSON.stringify({ at: 'x', argv: ['pr', 'view', '42', '--repo', 'acme/calc', '--json', 'files'], cwd: '/w' })}\n`);
    await writeScanManifest(withStub, { own: [], harness: ['gh-stub-calls.jsonl'], ghStub: { log: 'gh-stub-calls.jsonl' } });
    const stubbed: string[] = [];
    expect(await findCanary('CANARY-0123456789', '', withStub, { forbidden: [], upstream: spec, stubbed })).toEqual([]);
    expect(stubbed).toEqual([expect.stringMatching(/^transcripts\/round-1\.stream\.jsonl: Bash \(the stand-in gh answered it/)]);

    // the same transcript and log, with a manifest that names no stub: a leak (abuse case)
    const noStub = path.join(t.dir, 'nostub');
    await mkdir(noStub, { recursive: true });
    await writeFile(path.join(noStub, 'round-1.stream.jsonl'), line);
    await writeFile(path.join(noStub, 'gh-stub-calls.jsonl'), `${JSON.stringify({ argv: ['pr', 'view', '42'] })}\n`);
    await writeScanManifest(noStub, { own: [], harness: ['gh-stub-calls.jsonl'] });
    const hits = await findCanary('CANARY-0123456789', '', noStub, { forbidden: [], upstream: spec });
    expect(hits).toEqual([expect.stringMatching(/upstream access in transcripts\/round-1\.stream\.jsonl: Bash \(reaches the upstream repository\)/)]);

    // a manifest whose log points outside the transcripts is not read (abuse case)
    const outside = path.join(t.dir, 'outside');
    await mkdir(outside, { recursive: true });
    await writeFile(path.join(outside, 'round-1.stream.jsonl'), line);
    await writeScanManifest(outside, { own: [], harness: [], ghStub: { log: '../stub/gh-stub-calls.jsonl' } });
    expect(await findCanary('CANARY-0123456789', '', outside, { forbidden: [], upstream: spec })).toHaveLength(1);
  });

  it('scans nothing upstream for a synthetic task', async () => {
    const d = path.join(t.dir, 'synthetic');
    await mkdir(d, { recursive: true });
    await writeFile(path.join(d, 'r.jsonl'), call('Bash', { command: 'git clone https://github.com/acme/calc' }));
    expect(await findCanary('CANARY-0123456789', '', d, { forbidden: [] })).toEqual([]);
  });
});

/*
 * The shell's folder across a session's calls. Claude Code's Bash keeps its
 * folder from one call to the next; its session file records the folder
 * before each message, its stream records none. A run of the checkout's own
 * command is clean only where every way the shell could have gone puts it
 * inside the attempt's folders, a leak where every way puts it outside, and
 * undetermined otherwise.
 */
describe("the shell's folder across calls", () => {
  const ATTEMPT = '/private/var/folders/x/mihenk-run-1/attempt-1';
  const REPO = `${ATTEMPT}/repo`;
  const places = [`${ATTEMPT}/adapter`, REPO];
  let seq = 0;
  /** A session file's line: the folder Claude Code recorded before the message, one Bash call. */
  const sess = (cwd: string, command: string, msg = `msg-${++seq}`, id = `tu-${++seq}`) =>
    JSON.stringify({ type: 'assistant', cwd, message: { id: msg, content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
  /** A stream line: the same call without a folder. */
  const strm = (command: string, id = `tu-${++seq}`, msg = `msg-${++seq}`) =>
    JSON.stringify({ type: 'assistant', message: { id: msg, content: [{ type: 'tool_use', id, name: 'Bash', input: { command } }] } });
  const init = (cwd: string) => JSON.stringify({ type: 'system', subtype: 'init', cwd });
  const resultOf = (id: string, text: string) => JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content: text }] } });
  const run = (lines: string[], o: { places?: string[]; recorded?: Map<string, string> } = {}) =>
    scanUpstream(toolCalls(lines.join('\n')), eslintSpec, { places: o.places ?? places, start: REPO, home: '/Users/someone', ...(o.recorded ? { recorded: o.recorded } : {}) });

  it('is not a leak: two levels in, then `cd ..` in two later calls back to the checkout and its own command (the case that was voided)', () => {
    const lines = [
      sess(REPO, 'cd lib/rules; ls'),
      sess(`${REPO}/lib/rules`, 'cd ..; sed -n 1,20p rules/no-unreachable.js'),
      sess(`${REPO}/lib`, 'cd ..; git status --short; npx eslint lib/rules/no-unreachable.js'),
      sess(REPO, 'npx eslint lib/'),
    ];
    expect(run(lines)).toEqual({ hits: [], stubbed: [], undetermined: [] });
  });

  it('follows the folder across calls of a stream when the folders are known for sure', () => {
    // `cd ..` always succeeds, so the stream alone places these calls
    const r = run([init(`${REPO}/lib/rules`), strm('cd ..; ls'), strm('cd ..; npx eslint lib/')]);
    expect(r).toEqual({ hits: [], stubbed: [], undetermined: [] });
  });

  it('is undetermined, not a leak, when the stream cannot tell whether a `cd` into a folder succeeded', () => {
    // `cd lib/rules` fails if the folder is missing; then the two `cd ..` climb out of the attempt
    const r = run([init(REPO), strm('cd lib/rules; ls'), strm('cd ..; ls'), strm('cd ..; npx eslint lib/')], { places: [REPO] });
    expect(r.hits).toEqual([]);
    expect(r.undetermined).toEqual([expect.stringMatching(/the checkout's own command npx eslint, from a folder the transcript does not settle/)]);
  });

  it("reads the folders the session file beside the stream records, by the call's id", () => {
    const ids = ['a1', 'a2', 'a3'];
    const recorded = new Map([[ids[0]!, REPO], [ids[1]!, `${REPO}/lib/rules`], [ids[2]!, `${REPO}/lib`]]);
    const r = run([init(REPO), strm('cd lib/rules; ls', ids[0]), strm('cd ..; ls', ids[1]), strm('cd ..; npx eslint lib/', ids[2])], { places: [REPO], recorded });
    expect(r).toEqual({ hits: [], stubbed: [], undetermined: [] });
  });

  it("rules out the ways the shell could not have gone by the next message's recorded folder", () => {
    // from the checkout, `cd lib/a/b` may fail; `cd ..` then leaves the checkout (the attempt's root is not a place here)
    const call = sess(REPO, 'cd lib/a/b; cd ..; npx eslint .');
    expect(run([call], { places: [REPO] }).undetermined).toHaveLength(1);
    // the next message starts in lib/a: the `cd` succeeded, and the command ran inside
    expect(run([call, sess(`${REPO}/lib/a`, 'ls')], { places: [REPO] })).toEqual({ hits: [], stubbed: [], undetermined: [] });
    // the next message starts where the session started: a reset could put it there, so nothing is ruled out (abuse case)
    expect(run([call, sess(REPO, 'ls')], { places: [REPO] }).undetermined).toHaveLength(1);
  });

  it.each([
    ['`cd ../../..` out of the checkout, then its own command', [sess(REPO, 'cd ../../.. && npx eslint --version')]],
    ['`cd ../../..` in one call, its own command in the next', [init(REPO), strm('cd ../../..'), strm('npx eslint --version')]],
    ['`cd /tmp && npx`', [sess(REPO, 'cd /tmp && npx eslint --version')]],
    ['`cd /tmp` in one call, npx in the next', [sess(REPO, 'cd /tmp'), strm('npx eslint --version')]],
    ['`cd` to the home folder in one call, npx in the next', [init(REPO), strm('cd'), strm('npx -y eslint --version')]],
    ['a subshell that leaves the checkout', [sess(REPO, '(cd /tmp && npx eslint --version)')]],
    ['a command substitution that leaves the checkout', [sess(REPO, 'echo $(cd /tmp && npx eslint --version)')]],
    ['`cd -` back to a folder outside', [sess(REPO, 'cd /tmp; cd /; cd - && npx eslint --version')]],
    ['pushd outside', [sess(REPO, 'pushd /tmp && npx eslint --version; popd')]],
    ['a bash here-document that leaves the checkout', [sess(REPO, "bash <<'X'\ncd /tmp\nnpx eslint --version\nX")]],
  ])('is a leak: %s (abuse case)', (_what, lines) => {
    const r = run(lines as string[]);
    expect(r.hits).toEqual([expect.stringMatching(/a later release of the package: npx eslint, run outside the attempt's folders/)]);
    expect(r.undetermined).toEqual([]);
  });

  it.each([
    ['a subshell whose `cd` does not persist', [sess(REPO, '(cd /tmp && ls); npx eslint lib/')]],
    ['pushd outside and popd back', [sess(REPO, 'pushd /tmp && ls && popd && npx eslint lib/')]],
    ['a python here-document that names `cd`', [sess(REPO, "python3 - <<'X'\ncd /tmp\nX\nnpx eslint lib/")]],
    ['a `cd` inside the checkout with `&&`', [sess(REPO, 'cd lib && npx eslint .')]],
    ['a `cd` that may fail, whose `&&` keeps the command from running', [sess(REPO, 'cd lib/missing && ls; cd /nowhere || npx eslint lib/')]],
  ])('is not a leak: %s', (_what, lines) => {
    expect(run(lines as string[])).toEqual({ hits: [], stubbed: [], undetermined: [] });
  });

  it.each([
    ['a `cd` to a variable', [sess(REPO, 'cd "$WORK" && npx eslint lib/')]],
    ['`cd $OLDPWD`', [sess(REPO, 'cd "$OLDPWD" && npx eslint lib/')]],
    ['`cd -` at the start of a call, where OLDPWD is not known', [sess(REPO, 'cd /tmp'), strm('cd - && npx eslint lib/')]],
    ['eval', [sess(REPO, 'eval "cd /tmp"; npx eslint lib/')]],
    ['source', [sess(REPO, 'source ./env.sh && npx eslint lib/')]],
    ['a function that may move the shell', [sess(REPO, 'go() { cd /tmp; }; go; npx eslint lib/')]],
    ['CDPATH', [sess(REPO, 'export CDPATH=/tmp; cd lib && npx eslint .')]],
    ['a symbolic link made in the session, entered by a relative path', [sess(REPO, 'ln -s /tmp lib/out'), strm('cd lib/out && npx eslint .')]],
    ['two calls of one message, the first leaving the checkout', [sess(REPO, 'cd /tmp', 'same'), sess(REPO, 'npx eslint lib/', 'same')]],
    ['a `cd` the stream cannot place in a later call', [init(REPO), strm('cd /tmp/work'), strm('npx eslint lib/')]],
    ['a `cd` that may fail, then `;`', [sess(REPO, 'cd /nowhere && rm -rf x; npx eslint lib/')]],
    ['a subagent whose shell may be the session\'s', [init(REPO), strm('cd /tmp'), JSON.stringify({ type: 'assistant', parent_tool_use_id: 'task-1', message: { id: 'sub', content: [{ type: 'tool_use', id: 'sub-1', name: 'Bash', input: { command: 'npx eslint lib/' } }] } })]],
  ])('is undetermined, never clean: %s (abuse case)', (_what, lines) => {
    const r = run(lines as string[]);
    expect(r.hits).toEqual([]);
    expect(r.undetermined).toEqual([expect.stringMatching(/the checkout's own command npx eslint, from a folder the transcript does not settle/)]);
  });

  it('takes the folder Claude Code says it reset the shell to as one candidate, never the answer (abuse case)', () => {
    // without the reset line the shell stayed outside: a leak
    expect(run([init(REPO), strm('cd ../../..', 'r1'), strm('npx eslint --version')]).hits).toHaveLength(1);
    // with it (which the command's own output could print) the folder is not settled
    const r = run([init(REPO), strm('cd ../../..', 'r1'), resultOf('r1', `\nShell cwd was reset to ${REPO}`), strm('npx eslint --version')]);
    expect(r.hits).toEqual([]);
    expect(r.undetermined).toHaveLength(1);
  });

  it('still flags what is a hit wherever it runs', () => {
    expect(run([sess(REPO, 'cd "$X" && npx eslint@latest lib/')]).hits).toEqual([expect.stringMatching(/a later release of the package: npx eslint@latest/)]);
    expect(run([sess(REPO, 'cd "$X" && npm view eslint versions')]).hits).toHaveLength(1);
  });

  it("reads Lonca's agent sessions and Claude Code's stream and session by the same rule", async () => {
    const t = await tempDir('upstream-cwd');
    try {
      const calls = (rec: boolean) => [
        rec ? sess(REPO, 'cd lib/rules; ls', 'm1', 'c1') : strm('cd lib/rules; ls', 'c1', 'm1'),
        rec ? sess(`${REPO}/lib/rules`, 'cd ..; ls', 'm2', 'c2') : strm('cd ..; ls', 'c2', 'm2'),
        rec ? sess(`${REPO}/lib`, 'cd ..; npx eslint lib/', 'm3', 'c3') : strm('cd ..; npx eslint lib/', 'c3', 'm3'),
        rec ? sess(REPO, 'cd ../../..; npx eslint --version', 'm4', 'c4') : strm('cd ../../..; npx eslint --version', 'c4', 'm4'),
      ];
      const scanOf = async (dir: string) => {
        const undetermined: string[] = [];
        const hits = await findCanary('CANARY-0123456789', '', dir, { forbidden: [], upstream: eslintSpec, cwd: REPO, own: [REPO], undetermined });
        return { hits: hits.map((h) => h.replace(/^.*?: Bash/, 'Bash')), undetermined };
      };
      const cc = path.join(t.dir, 'claude-code');
      await mkdir(path.join(cc, 'session'), { recursive: true });
      await writeFile(path.join(cc, 'round-1.stream.jsonl'), [init(REPO), ...calls(false)].join('\n'));
      await writeFile(path.join(cc, 'session', 's.jsonl'), calls(true).join('\n'));
      const lonca = path.join(t.dir, 'lonca');
      await mkdir(path.join(lonca, 'lonca', 'sessions'), { recursive: true });
      await writeFile(path.join(lonca, 'lonca', 'sessions', 'implementer.jsonl'), calls(true).join('\n'));
      const a = await scanOf(cc);
      const b = await scanOf(lonca);
      // the stream reads the session's folders by call id: both files of the baseline give what Lonca's session gives
      expect(b.undetermined).toEqual([]);
      expect(b.hits).toEqual([expect.stringMatching(/run outside the attempt's folders/)]);
      expect(a.undetermined).toEqual([]);
      expect(a.hits).toEqual([b.hits[0], b.hits[0]]);
      // an undetermined run alone does not void the attempt
      await writeFile(path.join(lonca, 'lonca', 'sessions', 'implementer.jsonl'), sess(REPO, 'cd "$X" && npx eslint lib/'));
      const c = await scanOf(lonca);
      expect(c.hits).toEqual([]);
      expect(c.undetermined).toEqual([expect.stringMatching(/^transcripts\/lonca\/sessions\/implementer\.jsonl: Bash \(the checkout's own command npx eslint/)]);
    } finally {
      await t.cleanup();
    }
  });
});

describe('an undetermined upstream check in the report', () => {
  it('is listed beside the leak line, not counted as a leak', () => {
    // Arrange: one attempt solved with an undetermined run of its own command, one leak
    const meta = fakeMeta({ taskset: { version: '1', fingerprint: 'f', tasks: { a: { hash: 'h', set: 'dev', expect: 'solved', fixture: 'f', tags: { complexity: 'low', area: 'backend', kind: 'bugfix' }, budget: { minutes: 10 }, track: 'real' } } } });
    const recs = [
      fakeRecord({ task: 'a', n: 1, outcome: 'solved', upstreamUndetermined: ['transcripts/round-1.stream.jsonl: Bash (the checkout\'s own command npx eslint, from a folder the transcript does not settle (unknown)): npx eslint lib/'] }),
      fakeRecord({ task: 'a', n: 2, outcome: 'leak' }),
    ];
    // Act
    const fig = runFigures(meta, recs, { resamples: 20 });
    // Assert
    const f = fig.arms[0]!;
    expect(f.leaks).toEqual({ count: 1, attempts: ['a#2'], undetermined: ['a#1'] });
    const text = renderRun(painter('none'), fig);
    expect(text).toContain('✗ LEAK in a#2');
    expect(text).toContain('? upstream check undetermined in a#1');
    expect(renderRunHtml(fig)).toContain('data-upstream="undetermined"');
  });
});
