import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { findCanary, writeScanManifest } from '../src/grader/canary.js';
import { decideOutcome } from '../src/grader/outcome.js';
import { findUpstreamAccess, laterThanBase, toolCalls, type UpstreamSpec } from '../src/grader/upstream.js';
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

  it('scans nothing upstream for a synthetic task', async () => {
    const d = path.join(t.dir, 'synthetic');
    await mkdir(d, { recursive: true });
    await writeFile(path.join(d, 'r.jsonl'), call('Bash', { command: 'git clone https://github.com/acme/calc' }));
    expect(await findCanary('CANARY-0123456789', '', d, { forbidden: [] })).toEqual([]);
  });
});
