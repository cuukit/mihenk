import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findCanary, writeScanManifest } from '../src/grader/canary.js';
import { decideOutcome } from '../src/grader/outcome.js';
import { findUpstreamAccess, laterThanBase, scanUpstream, toolCalls, type UpstreamSpec } from '../src/grader/upstream.js';
import { tempDir } from './helpers/env.js';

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
    expect(toolCalls(['{"type":"system","subtype":"init"}', 'not json', sub].join('\n'))).toEqual([{ tool: 'Bash', kind: 'shell', text: 'git fetch https://github.com/acme/calc main' }]);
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
