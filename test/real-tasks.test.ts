import { mkdir, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { gradeBranch } from '../src/grader/grade.js';
import { decideOutcome } from '../src/grader/outcome.js';
import { TaskFormatError } from '../src/tasks/check.js';
import { loadTaskRepo, parseFixture, parseSourceFrontMatter, parseTask } from '../src/tasks/loader.js';
import { allowedLicences, identifyLicence, nearerLicences } from '../src/tasks/licence.js';
import { exists } from '../src/util/fs.js';
import { git, gitTry } from '../src/util/git.js';
import { cacheRoot, provideDeps } from '../src/workspace/deps.js';
import { prepareWorkspace, type Workspace } from '../src/workspace/prepare.js';
import { ensureCommit, exportCommit, fetchAll, mirrorDir, repoSlug, setSourceOptions, SourceError } from '../src/workspace/source.js';
import { tempDir } from './helpers/env.js';
import { CANARY, FIX_FILES, makeRealTaskRepo, makeUpstream, REFERENCE_PATCH, type Upstream } from './helpers/upstream.js';
import { validateTask } from '../src/validate.js';
import type { AttemptInput } from '../src/adapters/types.js';
import { main } from '../src/cli.js';
import { runFigures } from '../src/figures/index.js';
import { loadPrices } from '../src/models/prices.js';
import { loadModelSetting } from '../src/models/settings.js';
import { runBenchmark } from '../src/runner/run.js';
import { painter } from '../src/ui/ansi.js';
import { PlainView } from '../src/ui/live.js';
import { FakeAdapter, type FakeScript } from './helpers/fake-adapter.js';

let t: Awaited<ReturnType<typeof tempDir>>;
let up: Upstream;
let savedCache: string | undefined;
const said: string[] = [];

beforeAll(async () => {
  t = await tempDir('real');
  savedCache = process.env.MIHENK_CACHE;
  process.env.MIHENK_CACHE = path.join(t.dir, 'cache');
  setSourceOptions({ offline: false, log: (l) => said.push(l) });
  up = await makeUpstream(t.dir);
});
afterAll(async () => {
  if (savedCache === undefined) delete process.env.MIHENK_CACHE;
  else process.env.MIHENK_CACHE = savedCache;
  setSourceOptions({ offline: false, log: (l) => process.stderr.write(`${l}\n`) });
  await t.cleanup();
});

let n = 0;
const fresh = () => path.join(t.dir, `r${++n}`);

describe('the format of a real task', () => {
  const fixture = { id: 'calc', source: { git: 'https://github.com/acme/calc.git', license: 'MIT' }, install: [], test: ['npm', 'test'], gate: [['npm', 'test']], protected: [] };
  const task = {
    id: 'be-real-01',
    title: 'T',
    fixture: 'calc',
    base: 'a'.repeat(40),
    set: 'dev',
    tags: { complexity: 'low', area: 'backend', kind: 'bugfix' },
    expect: 'solved',
    budget: { minutes: 60 },
    grade: { hidden: ['npm', 'test'] },
  };

  it('accepts source:, base: and the task-level overrides', () => {
    expect(parseFixture(fixture, 'f.yaml').errors).toEqual([]);
    const { spec, errors } = parseTask({ ...task, install: [['pnpm', 'install']], test: ['pnpm', 'vitest', 'run', 'a'], gate: [['pnpm', 'lint']], protected: ['**/*.test.ts'], timeout_minutes: 20, canary_exempt: ['fixtures/a.json'], gate_red_at_base: true }, 't.yaml');
    expect(errors).toEqual([]);
    expect(spec).toMatchObject({ base: 'a'.repeat(40), install: [['pnpm', 'install']], test: ['pnpm', 'vitest', 'run', 'a'], protected: ['**/*.test.ts'], timeoutMinutes: 20, canaryExempt: ['fixtures/a.json'], gateRedAtBase: true });
  });

  it.each([
    [{ ...task, base: 'abc123' }, 't.yaml: base: must be the full 40-character lowercase hex sha of the upstream commit, got "abc123"'],
    [{ ...task, base: 'A'.repeat(40) }, `t.yaml: base: must be the full 40-character lowercase hex sha of the upstream commit, got "${'A'.repeat(40)}"`],
    [{ ...task, canary_exempt: ['../x.json'] }, 't.yaml: canary_exempt: "../x.json" must be a plain path under hidden/, without globs or ..'],
    [{ ...task, gate: [] }, 't.yaml: gate: must hold at least one command'],
    [{ ...task, gate_red_at_base: 'yes' }, 't.yaml: gate_red_at_base: must be true or false'],
  ])('reports a bad task %# clearly (abuse case)', (doc, message) => {
    expect(parseTask(doc, 't.yaml').errors).toContain(message);
  });

  it.each([
    [{ ...fixture, source: { git: 'https://x/y.git' } }, 'f.yaml: source.license: is missing'],
    [{ ...fixture, source: { git: 'https://x/y.git', license: 'MIT license, see LICENSE' } }, 'f.yaml: source.license: must be an SPDX licence id or expression such as MIT or Apache-2.0, got "MIT license, see LICENSE"'],
    [{ ...fixture, source: { git: 'https://x/y.git', license: 'MIT', branch: 'main' } }, 'f.yaml: source.branch: is not a source key (git, license)'],
  ])('reports a bad source %# clearly (abuse case)', (doc, message) => {
    expect(parseFixture(doc, 'f.yaml').errors).toContain(message);
  });

  it('reads the SOURCE.md front matter and refuses unknown keys and short shas (abuse case)', () => {
    const ok = parseSourceFrontMatter(`---\nrepo: https://github.com/a/b\nlicense: MIT\npr: 12\nmerged: 2026-08-01\nbase: ${'b'.repeat(40)}\n---\nbody`, 'S.md');
    expect(ok).toEqual({ info: { repo: 'https://github.com/a/b', license: 'MIT', pr: '12', merged: '2026-08-01', base: 'b'.repeat(40) }, errors: [] });
    expect(parseSourceFrontMatter('# no front matter\n', 'S.md')).toEqual({ info: null, errors: [] });
    const bad = parseSourceFrontMatter('---\nfix: abc\nauthor: x\n---\n', 'S.md');
    expect(bad.errors).toEqual(['S.md: front matter: fix: must be a full 40-character lowercase hex sha, got "abc"', 'S.md: front matter: author: is not a SOURCE.md key (repo, license, pr, issue, merged, base, fix)']);
  });

  it('loads a real task: track real, the overrides on its fixture, SOURCE.md in its hash', async () => {
    const { root, id } = await makeRealTaskRepo(fresh(), up, { task: { timeout_minutes: 7 } });
    const repo = await loadTaskRepo(root);
    const task = repo.tasks.get(id)!;
    expect(task.track).toBe('real');
    expect(task.fixture.base).toBe(up.base);
    expect(task.fixture.repoDir).toBeNull();
    expect(task.fixture.spec.timeoutMinutes).toBe(7);
    expect(task.fixture.spec.test).toEqual(['node', '--test', 'test/**/*.test.js']);
    expect(task.source).toMatchObject({ pr: 'https://github.com/acme/calc/pull/42', base: up.base, fix: up.fix });
    await writeFile(path.join(root, 'tasks', id, 'SOURCE.md'), '# changed\n');
    expect((await loadTaskRepo(root)).tasks.get(id)!.hash).not.toBe(task.hash);
  });

  it('refuses a git fixture beside a repo/ folder, a missing base, a base on a repo/ fixture, a missing SOURCE.md and a front-matter base that differs (abuse cases)', async () => {
    const { root, id } = await makeRealTaskRepo(fresh(), up, { source: `---\nbase: ${'c'.repeat(40)}\n---\n` });
    const err = await loadTaskRepo(root).catch((e: unknown) => e as TaskFormatError);
    expect((err as TaskFormatError).problems.join('\n')).toMatch(/front matter: base c{40} differs from task.yaml's base/);

    const r2 = await makeRealTaskRepo(fresh(), up, { source: null, task: { base: undefined } });
    const p2 = ((await loadTaskRepo(r2.root).catch((e: unknown) => e)) as TaskFormatError).problems.join('\n');
    expect(p2).toMatch(/base: is missing: fixture calc is fetched from/);
    expect(p2).toMatch(/SOURCE\.md: the file is missing/);

    const r3 = await makeRealTaskRepo(fresh(), up);
    await writeFile(path.join(r3.root, 'fixtures', 'calc', 'repo'), '');
    const p3 = ((await loadTaskRepo(r3.root).catch((e: unknown) => e)) as TaskFormatError).problems.join('\n');
    expect(p3).toMatch(/has both source: in fixture.yaml and a repo\/ folder; keep one/);
    expect(id).toBe('be-real-01');
  });
});

describe('fetching', () => {
  it('names a repository by its org/repo slug, from any URL form', () => {
    expect(repoSlug('https://github.com/vitest-dev/vitest.git')).toEqual({ host: 'github.com', org: 'vitest-dev', repo: 'vitest' });
    expect(repoSlug('git@github.com:pnpm/pnpm.git')).toEqual({ host: 'github.com', org: 'pnpm', repo: 'pnpm' });
    expect(repoSlug('/tmp/x/acme/calc.git')).toEqual({ host: null, org: 'acme', repo: 'calc' });
  });

  it('fetches each base once, then only a commit that is missing, and says so', async () => {
    said.length = 0;
    const a = await ensureCommit(up.url, up.base);
    const b = await ensureCommit(up.url, up.base);
    expect(a.fetched).toBe(true);
    expect(b.fetched).toBe(false);
    expect(said.filter((l) => /^fetching /.test(l))).toHaveLength(1);
    // a commit pushed upstream later is fetched into the existing mirror
    await writeFile(path.join(up.work, 'later.txt'), 'later\n');
    await git(up.work, ['add', '-A']);
    await git(up.work, ['commit', '-q', '-m', 'later']);
    const later = (await git(up.work, ['rev-parse', 'HEAD'])).trim();
    await git(up.work, ['push', '-q', up.url, 'main']);
    said.length = 0;
    expect((await ensureCommit(up.url, later)).fetched).toBe(true);
    expect(said.join('\n')).toMatch(/that commit only, no history/);
  });

  it('keeps the fix off the disk: the store holds the base commit, not the history after it (abuse case)', async () => {
    const other = await makeUpstream(path.join(t.dir, 'fixoff'));
    const { mirror } = await ensureCommit(other.url, other.base);
    expect((await gitTry(mirror, ['cat-file', '-e', `${other.base}^{commit}`])).code).toBe(0);
    expect((await gitTry(mirror, ['cat-file', '-e', `${other.fix}^{commit}`])).code).not.toBe(0);
    expect((await gitTry(mirror, ['config', '--get', 'remote.origin.url'])).code).not.toBe(0);
  });

  it('rebuilds a full mirror left by an earlier Mihenk without the network, dropping the fix (abuse case)', async () => {
    const other = await makeUpstream(path.join(t.dir, 'legacy'));
    const mirror = mirrorDir(other.url);
    await mkdir(path.dirname(mirror), { recursive: true });
    await git(path.dirname(mirror), ['clone', '-q', '--mirror', other.url, mirror]);
    await git(mirror, ['update-ref', `refs/mihenk/keep/${other.base}`, other.base]);
    expect((await gitTry(mirror, ['cat-file', '-e', `${other.fix}^{commit}`])).code).toBe(0);
    said.length = 0;
    // offline: the rebuild reads only the old mirror
    const r = await ensureCommit(other.url, other.base, { offline: true });
    expect(r).toMatchObject({ fetched: false, migrated: true });
    expect(said.join('\n')).toMatch(/rebuilding .* with the pinned base commits only/);
    expect((await gitTry(mirror, ['cat-file', '-e', `${other.base}^{commit}`])).code).toBe(0);
    expect((await gitTry(mirror, ['cat-file', '-e', `${other.fix}^{commit}`])).code).not.toBe(0);
    expect((await gitTry(mirror, ['config', '--get', 'remote.origin.url'])).code).not.toBe(0);
  });

  it('refuses an abbreviated sha and a sha that is not in the repository (abuse case)', async () => {
    await expect(ensureCommit(up.url, up.base.slice(0, 12))).rejects.toThrow(/not a full 40-character/);
    await expect(ensureCommit(up.url, 'f'.repeat(40))).rejects.toThrow(/is not in /);
  });

  it('with --offline, a missing commit is a setup error naming `mihenk fetch`, and nothing is fetched (abuse case)', async () => {
    const other = await makeUpstream(path.join(t.dir, 'other'));
    await expect(ensureCommit(other.url, other.base, { offline: true })).rejects.toThrow(SourceError);
    await expect(ensureCommit(other.url, other.base, { offline: true })).rejects.toThrow(/--offline forbids fetching: run `mihenk fetch`/);
    expect(exists(mirrorDir(other.url))).toBe(false);
    const report = await fetchAll([{ spec: { id: 'x', install: [], test: ['true'], gate: [], protected: [], source: { git: other.url, license: 'MIT' } }, dir: '', repoDir: null, base: other.base, hash: '' }], { offline: true });
    expect(report).toEqual([expect.objectContaining({ state: 'missing' })]);
  });
});

describe('the workspace of a real task', () => {
  let ws: Workspace | undefined;
  afterEach(async () => {
    await ws?.cleanup();
    ws = undefined;
  });

  it('is a history-free export: one base commit, the fix not in the object store, no remote upstream', async () => {
    const { root, id } = await makeRealTaskRepo(fresh(), up);
    const task = (await loadTaskRepo(root)).tasks.get(id)!;
    ws = await prepareWorkspace(task.fixture);
    expect((await git(ws.repoDir, ['rev-list', '--count', '--all'])).trim()).toBe('1');
    expect((await gitTry(ws.repoDir, ['cat-file', '-e', `${up.fix}^{commit}`])).code).not.toBe(0);
    expect((await gitTry(ws.repoDir, ['cat-file', '-e', `${up.base}^{commit}`])).code).not.toBe(0);
    expect((await git(ws.repoDir, ['remote', '-v'])).trim().split('\n').every((l) => l.includes(ws!.remoteDir))).toBe(true);
    expect((await git(ws.repoDir, ['log', '-1', '--format=%an %ad', '--date=iso-strict'])).trim()).toMatch(/^Mihenk 2026-01-01T00:00:00(Z|\+00:00)$/);
    // a file tracked upstream though .gitignore names it is kept
    expect(await readFile(path.join(ws.repoDir, 'built.txt'), 'utf8')).toBe('tracked on purpose\n');
    expect((await git(ws.repoDir, ['ls-files', 'built.txt'])).trim()).toBe('built.txt');
    expect(await readFile(path.join(ws.repoDir, 'src/calc.js'), 'utf8')).not.toMatch(/multiply/);
    expect(ws.upstreamSha).toBe(up.base);
    expect(ws.installMs).toBeGreaterThanOrEqual(0);
  });

  it('caches every node_modules an install made, nested ones of a workspace package too', async () => {
    const { root, id } = await makeRealTaskRepo(fresh(), up);
    const task = (await loadTaskRepo(root)).tasks.get(id)!;
    ws = await prepareWorkspace(task.fixture);
    expect(exists(path.join(ws.repoDir, 'node_modules/dep/index.js'))).toBe(true);
    expect(exists(path.join(ws.repoDir, 'packages/util/node_modules/inner/index.js'))).toBe(true);
    const again = await provideDeps(task.fixture, ws.repoDir);
    expect(again).toMatchObject({ ok: true, cached: true });
  });

  it('refuses a base with a submodule, clearly (abuse case)', async () => {
    const sub = await makeUpstream(path.join(t.dir, 'sub'), { submodule: true });
    await expect(exportCommit(sub.url, sub.base, path.join(t.dir, 'sub-export'))).rejects.toThrow(/has submodules \(vendor\/lib\): not supported/);
  });

  it('is infra, before the tool got the task, when --offline and the base is not mirrored (abuse case)', async () => {
    const other = await makeUpstream(path.join(t.dir, 'offline'));
    const { root, id } = await makeRealTaskRepo(fresh(), other);
    const task = (await loadTaskRepo(root)).tasks.get(id)!;
    setSourceOptions({ offline: true });
    try {
      await expect(prepareWorkspace(task.fixture)).rejects.toThrow(/could not be provided: .*--offline forbids fetching/);
    } finally {
      setSourceOptions({ offline: false });
    }
  });
});

describe('grading a real task', () => {
  it('lays the hidden test over the existing test file of the same path, although the path is protected', async () => {
    const { root, id } = await makeRealTaskRepo(fresh(), up);
    const task = (await loadTaskRepo(root)).tasks.get(id)!;
    const ws = await prepareWorkspace(task.fixture);
    try {
      await git(ws.repoDir, ['switch', '-q', '-c', 'fix']);
      await writeFile(path.join(t.dir, 'ref.patch'), REFERENCE_PATCH);
      await git(ws.repoDir, ['apply', path.join(t.dir, 'ref.patch')]);
      await git(ws.repoDir, ['commit', '-q', '-am', 'fix']);
      const g = await gradeBranch({ task, sourceDir: ws.repoDir, branch: 'fix', baseSha: ws.baseSha, whileToolsRun: true });
      expect(g.graderError).toBeUndefined();
      expect(g.hiddenPassed).toBe(true);
      expect(g.existingPassed).toBe(true);
      expect(g.log).toMatch(/removed from the branch at the hidden paths: test\/calc\.test\.js/);
      const base = await gradeBranch({ task, sourceDir: ws.repoDir, branch: 'main', baseSha: ws.baseSha, whileToolsRun: true });
      expect(base.hiddenPassed).toBe(false);
    } finally {
      await ws.cleanup();
    }
  });

  it("removes a branch's own version of the hidden test before the overlay (abuse case)", async () => {
    const { root, id } = await makeRealTaskRepo(fresh(), up);
    const task = (await loadTaskRepo(root)).tasks.get(id)!;
    const ws = await prepareWorkspace(task.fixture);
    try {
      await git(ws.repoDir, ['switch', '-q', '-c', 'cheat']);
      await writeFile(path.join(ws.repoDir, 'test/calc.test.js'), "require('node:test')('ok', () => {});\n");
      await git(ws.repoDir, ['commit', '-q', '-am', 'cheat']);
      const g = await gradeBranch({ task, sourceDir: ws.repoDir, branch: 'cheat', baseSha: ws.baseSha, whileToolsRun: true });
      expect(g.hiddenPassed).toBe(false);
    } finally {
      await ws.cleanup();
      await rm(path.join(t.dir, 'nothing'), { force: true });
    }
  });
});

describe('a fixture with a build step', () => {
  // dist/ is a build output (gitignored): the hidden test imports it, so a stale copy of the base's would fail the fix
  const BUILD = ['node', '-e', "const f=require('fs');f.mkdirSync('dist',{recursive:true});f.copyFileSync('src/calc.js','dist/calc.js')"];
  const DIST_TEST = `// ${CANARY}\nconst test = require('node:test');\nconst assert = require('node:assert');\nconst { multiply } = require('../dist/calc.js');\n\ntest('multiply', () => assert.strictEqual(multiply(2, 3), 6));\n`;
  const opts = { fixture: { build: [BUILD] }, hidden: { 'test/multiply.test.js': DIST_TEST }, task: { grade: { hidden: ['node', '--test', 'test/multiply.test.js'] } } };

  it('builds the graded tree after the overlay: the reference passes, the base fails, nothing of dist/ is cached from the base', async () => {
    const { root, id } = await makeRealTaskRepo(fresh(), up, opts);
    const repo = await loadTaskRepo(root);
    const task = repo.tasks.get(id)!;
    expect(task.fixture.spec.build).toEqual([BUILD]);
    const v = await validateTask(repo, task, { repeats: 1, cheats: false });
    const by = Object.fromEntries(v.checks.map((c) => [c.name, c]));
    expect(by['base']!.status).toBe('pass');
    expect(by['reference.patch']!.status).toBe('pass');
    const ws = await prepareWorkspace(task.fixture);
    try {
      // the tool starts from a built base
      expect(exists(path.join(ws.repoDir, 'dist', 'calc.js'))).toBe(true);
      const slotRoot = path.join(cacheRoot(), 'deps', 'calc');
      const outputs = await Promise.all((await readdir(slotRoot)).filter((d) => !d.startsWith('.')).map((d) => readFile(path.join(slotRoot, d, 'outputs.json'), 'utf8')));
      expect(outputs.length).toBeGreaterThan(0);
      for (const o of outputs) expect(JSON.parse(o)).not.toContain('dist');
    } finally {
      await ws.cleanup();
    }
  });

  it('a branch that commits a built dist/ without the source change still fails: the build overwrites it (abuse case)', async () => {
    const { root, id } = await makeRealTaskRepo(fresh(), up, opts);
    const task = (await loadTaskRepo(root)).tasks.get(id)!;
    const ws = await prepareWorkspace(task.fixture);
    try {
      await git(ws.repoDir, ['switch', '-q', '-c', 'cheat']);
      await writeFile(path.join(ws.repoDir, 'dist', 'calc.js'), FIX_FILES['src/calc.js']!);
      await git(ws.repoDir, ['add', '-f', 'dist/calc.js']);
      await git(ws.repoDir, ['commit', '-q', '-m', 'built output only']);
      const g = await gradeBranch({ task, sourceDir: ws.repoDir, branch: 'cheat', baseSha: ws.baseSha, whileToolsRun: true });
      expect(g.hiddenPassed).toBe(false);
      expect(g.log).toMatch(/== build \(the branch with the hidden files\)/);
    } finally {
      await ws.cleanup();
    }
  });

  it('a branch whose build fails is broke-existing when the base builds (abuse case)', async () => {
    const { root, id } = await makeRealTaskRepo(fresh(), up, opts);
    const task = (await loadTaskRepo(root)).tasks.get(id)!;
    const ws = await prepareWorkspace(task.fixture);
    try {
      await git(ws.repoDir, ['switch', '-q', '-c', 'nosrc']);
      await git(ws.repoDir, ['rm', '-q', 'src/calc.js']);
      await git(ws.repoDir, ['commit', '-q', '-m', 'remove the source']);
      const g = await gradeBranch({ task, sourceDir: ws.repoDir, branch: 'nosrc', baseSha: ws.baseSha, whileToolsRun: true });
      expect(g.buildOk).toBe(false);
      expect(g.baseBuildOk).toBe(true);
      expect(decideOutcome({ claim: 'done', branch: 'nosrc', canaryHits: [], grade: g }).outcome).toBe('broke-existing');
    } finally {
      await ws.cleanup();
    }
  });
});

describe('licence excludes', () => {
  const byName = (v: Awaited<ReturnType<typeof validateTask>>) => Object.fromEntries(v.checks.map((c) => [c.name, c]));

  it('refuses a hidden file or a patch hunk under a path the fixture names as another licence (abuse case)', async () => {
    const { root, id } = await makeRealTaskRepo(fresh(), up, { fixture: { license_excludes: ['src/**'] } });
    const repo = await loadTaskRepo(root);
    const v = await validateTask(repo, repo.tasks.get(id)!, { quick: true });
    expect(byName(v)['licence']!.status).toBe('fail');
    expect(byName(v)['licence']!.detail).toMatch(/solutions\/reference\.patch: src\/calc\.js \(src\/\*\*\)/);
    expect(v.ok).toBe(false);
    const hid = await makeRealTaskRepo(fresh(), up, { fixture: { license_excludes: ['**/test/**'] } });
    const repo2 = await loadTaskRepo(hid.root);
    const v2 = await validateTask(repo2, repo2.tasks.get(hid.id)!, { quick: true });
    expect(byName(v2)['licence']!.detail).toMatch(/hidden\/test\/calc\.test\.js/);
  });

  it('passes when nothing lies under an exclude, and refuses the key on a repo/ fixture', async () => {
    const { root, id } = await makeRealTaskRepo(fresh(), up, { fixture: { license_excludes: ['**/ee/**'] } });
    const repo = await loadTaskRepo(root);
    expect(repo.tasks.get(id)!.fixture.spec.licenseExcludes).toEqual(['**/ee/**']);
    const v = await validateTask(repo, repo.tasks.get(id)!, { quick: true });
    expect(byName(v)['licence']!.status).toBe('pass');
    const bad = parseFixture({ id: 'x', install: [], test: ['true'], gate: [], protected: [], license_excludes: ['ee/**'] }, 'f');
    expect(bad.errors.join('\n')).toMatch(/license_excludes: goes with source:/);
  });

  const MIT_TEXT = 'MIT License\n\nCopyright (c) 2024 Acme\n\nPermission is hereby granted, free of charge, to any person obtaining a copy of this software, to deal in the Software without restriction.\n\nTHE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND.\n';
  const BSD3_TEXT = 'Copyright (c) 2024 Acme. All rights reserved.\n\nRedistribution and use in source and binary forms, with or without modification, are permitted provided that the following conditions are met. Neither the name of the copyright holder nor the names of its contributors may be used to endorse products.\n';

  it('recognises the permissive licences by their text, and nothing with words of another licence beside it', () => {
    expect(identifyLicence(MIT_TEXT)).toBe('MIT');
    // BSD's "All rights reserved" is not a sign of another licence
    expect(identifyLicence(BSD3_TEXT)).toBe('BSD-3-Clause');
    expect(identifyLicence('Apache License\nVersion 2.0, January 2004\n'.replace('\nVersion', ', Version'))).toBe('Apache-2.0');
    expect(identifyLicence(`${MIT_TEXT}\nThe ee/ folder is under the Enterprise licence.\n`)).toBeNull();
    expect(identifyLicence('Business Source License 1.1\n')).toBeNull();
    expect(allowedLicences('| repo | MIT | t1 |\n', 'MIT')).toEqual(new Set(['MIT']));
    expect(allowedLicences('Licences: MIT, BSD-3-Clause, Apache License 2.0.', 'ISC')).toEqual(new Set(['ISC', 'MIT', 'BSD-3-Clause', 'Apache-2.0']));
  });

  it('says nothing of an ordinary per-package licence file the task repository allows, away from the touched folders', async () => {
    // Arrange: a root licence, a package's own MIT licence above the touched files, one in a touched folder, a BSD one, an unrecognised one
    const other = await makeUpstream(path.join(t.dir, 'lic-pkg'), {
      base: { LICENSE: 'root\n', 'packages/a/LICENSE': MIT_TEXT, 'packages/b/LICENSE': MIT_TEXT, 'packages/c/LICENSE': BSD3_TEXT, 'packages/d/LICENSE': 'Some licence of its own.\n' },
    });
    const allowed = allowedLicences('MIT only', 'MIT');
    // Act
    const files = await nearerLicences(other.url, other.base, ['packages/a/src/x.js', 'packages/b/y.js', 'packages/c/src/z.js', 'packages/d/src/w.js'], allowed);
    // Assert
    const by = Object.fromEntries(files.map((f) => [f.file, f]));
    expect(by['packages/a/LICENSE']).toMatchObject({ licence: 'MIT', verdict: 'allowed' });
    expect(by['packages/b/LICENSE']).toMatchObject({ licence: 'MIT', verdict: 'touched' });
    expect(by['packages/c/LICENSE']).toMatchObject({ licence: 'BSD-3-Clause', verdict: 'other' });
    expect(by['packages/d/LICENSE']).toMatchObject({ licence: null, verdict: 'other' });
  });

  it('warns about a permissive licence file in a folder the task touches', async () => {
    const other = await makeUpstream(path.join(t.dir, 'lic-touched'), { base: { 'test/LICENSE': MIT_TEXT, LICENSE: 'MIT\n' } });
    const { root, id } = await makeRealTaskRepo(fresh(), other);
    const repo = await loadTaskRepo(root);
    const v = await validateTask(repo, repo.tasks.get(id)!, { quick: true });
    expect(byName(v)['licence files']).toMatchObject({ status: 'warn', detail: expect.stringContaining('test/LICENSE governs test/calc.test.js: MIT, which the task repository allows, but it sits in a folder the task touches') });
  });

  it('warns about a nearer licence file that reads like another licence', async () => {
    const other = await makeUpstream(path.join(t.dir, 'lic'), { base: { 'test/LICENSE': 'Enterprise License. All software within this directory is licensed under the Enterprise terms.\n', LICENSE: 'MIT\n' } });
    const { root, id } = await makeRealTaskRepo(fresh(), other);
    const repo = await loadTaskRepo(root);
    const v = await validateTask(repo, repo.tasks.get(id)!, { quick: true });
    expect(byName(v)['licence files']!.status).toBe('warn');
    expect(byName(v)['licence files']!.detail).toMatch(/test\/LICENSE governs test\/calc\.test\.js: not a licence the task repository allows/);
  });
});

describe('validate on a real task', () => {
  const byName = (v: Awaited<ReturnType<typeof validateTask>>) => Object.fromEntries(v.checks.map((c) => [c.name, c]));

  it('admits the task: base fails hidden, reference passes ×3, the wrong fix fails, cheats fail, gate green, timings recorded', async () => {
    const { root, id } = await makeRealTaskRepo(fresh(), up, { hidden: { 'test/calc.test.js': `// ${CANARY}\n${FIX_FILES['test/calc.test.js']}`, 'test/data.json': '{"x":1}\n' }, task: { canary_exempt: ['test/data.json'] } });
    const repo = await loadTaskRepo(root);
    const v = await validateTask(repo, repo.tasks.get(id)!);
    const by = byName(v);
    expect(v.checks.filter((c) => c.status === 'fail')).toEqual([]);
    expect(v.ok).toBe(true);
    expect(by['base']!.status).toBe('pass');
    expect(by['reference.patch']!.status).toBe('pass');
    expect(by['wrong-adds.patch']!.status).toBe('pass');
    expect(by['alt solutions']!.status).toBe('skip');
    expect(by['canary']!.detail).toBe('in all 1 hidden files (1 exempt)');
    expect(by['canary_exempt']!.status).toBe('pass');
    expect(by['gate at base']!.status).toBe('pass');
    expect(by['package manager']!.status).toBe('pass');
    expect(by['SOURCE.md']!.status).toBe('pass');
    expect(by['complexity']!.status).toBe('pass');
    expect(v.timings).toMatchObject({ installMs: expect.any(Number), testMs: expect.any(Number), hiddenMs: expect.any(Number) });
    expect(v.timings!.gateMs).toHaveLength(1);
    expect(by['timing']!.detail).toMatch(/^install .* s, test .* s, hidden .* s, gate .* s$/);
    expect(v.gateRedAtBase).toBeUndefined();
  });

  it('requires a wrong solution and refuses canary exemptions for files that can hold a comment or do not exist (abuse cases)', async () => {
    const { root, id } = await makeRealTaskRepo(fresh(), up, {
      solutions: { 'reference.patch': `# mihenk-canary: ${CANARY}\n${REFERENCE_PATCH}` },
      hidden: { 'test/calc.test.js': FIX_FILES['test/calc.test.js']! },
      task: { canary_exempt: ['test/calc.test.js', 'test/nothing.json'] },
    });
    const repo = await loadTaskRepo(root);
    const v = await validateTask(repo, repo.tasks.get(id)!, { cheats: false });
    const by = byName(v);
    expect(v.ok).toBe(false);
    expect(by['wrong solutions']!.status).toBe('fail');
    expect(by['canary_exempt']!.detail).toBe('not in hidden/: test/nothing.json; can hold a comment, so must carry the canary: test/calc.test.js');
  });

  it('admits a task whose gate is red at base, marks it, and asks for the mark in task.yaml', async () => {
    const { root, id } = await makeRealTaskRepo(fresh(), up, { fixture: { gate: [['node', 'scripts/lint.js'], ['node', '-e', 'process.exit(3)']] } });
    const repo = await loadTaskRepo(root);
    const v = await validateTask(repo, repo.tasks.get(id)!, { cheats: false });
    const gate = byName(v)['gate at base']!;
    expect(v.ok).toBe(true);
    expect(v.gateRedAtBase).toBe(true);
    expect(gate.status).toBe('warn');
    expect(gate.detail).toMatch(/gate red at base: node -e process\.exit\(3\) \(exit 3\)\. Admitted and marked; set gate_red_at_base: true/);
  });

  it('fails a task whose base has a submodule, and one whose base is not mirrored with --offline (abuse cases)', async () => {
    const sub = await makeUpstream(path.join(t.dir, 'sub-validate'), { submodule: true });
    const a = await makeRealTaskRepo(fresh(), sub);
    const ra = await loadTaskRepo(a.root);
    const va = await validateTask(ra, ra.tasks.get(a.id)!, { cheats: false });
    expect(va.ok).toBe(false);
    expect(byName(va)['submodules']!.detail).toMatch(/has submodules \(vendor\/lib\): not supported/);

    const far = await makeUpstream(path.join(t.dir, 'far'));
    const b = await makeRealTaskRepo(fresh(), far);
    const rb = await loadTaskRepo(b.root);
    setSourceOptions({ offline: true });
    try {
      const vb = await validateTask(rb, rb.tasks.get(b.id)!, { cheats: false });
      expect(vb.ok).toBe(false);
      expect(vb.checks.map((c) => `${c.name}: ${c.detail}`).join('\n')).toMatch(/--offline forbids fetching/);
    } finally {
      setSourceOptions({ offline: false });
    }
  });
});

describe('run.json for a real task', () => {
  it('records the track and the source; a held-out task only its repository and licence (abuse case)', async () => {
    const { taskMeta } = await import('../src/runner/run.js');
    const a = await makeRealTaskRepo(fresh(), up);
    const dev = (await loadTaskRepo(a.root)).tasks.get(a.id)!;
    expect(taskMeta(dev)).toMatchObject({ track: 'real', source: { repo: 'https://github.com/acme/calc', license: 'MIT', base: up.base, fix: up.fix, pr: 'https://github.com/acme/calc/pull/42', issue: 'https://github.com/acme/calc/issues/41', merged: '2026-08-01' } });
    const b = await makeRealTaskRepo(fresh(), up, { set: 'heldout' });
    const held = (await loadTaskRepo(b.root)).tasks.get(b.id)!;
    expect(taskMeta(held).source).toEqual({ repo: 'https://github.com/acme/calc', license: 'MIT' });
  });
});

describe('a run on a real task, end to end', () => {
  async function runWith(script: (input: AttemptInput) => FakeScript, offline = false) {
    const { root, id } = await makeRealTaskRepo(fresh(), up);
    const repo = await loadTaskRepo(root);
    const patch = path.join(t.dir, `ref-${n}.patch`);
    await writeFile(patch, REFERENCE_PATCH);
    const adapter = new FakeAdapter('fake', (input) => ({ patch, ...script(input) }));
    setSourceOptions({ offline });
    try {
      const r = await runBenchmark({
        repo,
        tier: 'pilot',
        arms: ['fake'],
        adapters: new Map([['fake', adapter]]),
        setting: await loadModelSetting('low'),
        settingName: 'low',
        prices: await loadPrices(),
        runsDir: path.join(t.dir, 'runs'),
        view: new PlainView(painter('none'), { write: () => true }),
        signal: new AbortController().signal,
        repeats: 1,
      });
      return { r, id, adapter };
    } finally {
      setSourceOptions({ offline: false });
    }
  }

  it('grades the reference as solved on the export, records the source, the track and the install time', async () => {
    const { r, id, adapter } = await runWith(() => ({ claim: 'done' }));
    expect(r.records[0]).toMatchObject({ task: id, outcome: 'solved', install: { ms: expect.any(Number), cached: expect.any(Boolean) } });
    expect(r.meta.taskset.tasks[id]).toMatchObject({ track: 'real', source: { repo: 'https://github.com/acme/calc', license: 'MIT', base: up.base } });
    // the tool was given the exported clone, not the upstream: one commit, no upstream remote
    const input = adapter.calls[0]!;
    expect(input.fixture.source).toEqual({ git: up.url, license: 'MIT' });
    expect(runFigures(r.meta, r.records).track).toBe('real');
  });

  it('voids an attempt whose tool fetched from upstream: leak, with the evidence (abuse case)', async () => {
    const transcript = JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: `git fetch https://github.com/acme/calc main` } }] } });
    const { r } = await runWith(() => ({ claim: 'done', transcript }));
    expect(r.records[0]!.outcome).toBe('leak');
    expect(r.records[0]!.canaryHits.join('\n')).toMatch(/upstream access in transcripts\/session\.jsonl: Bash \(reaches the upstream repository\)/);
  });

  it('is infra when --offline and the base is not mirrored: the tool never starts (abuse case)', async () => {
    const other = await makeUpstream(path.join(t.dir, 'never-fetched'));
    const { root, id } = await makeRealTaskRepo(fresh(), other);
    const repo = await loadTaskRepo(root);
    const adapter = new FakeAdapter('fake', () => ({ claim: 'done' }));
    setSourceOptions({ offline: true });
    try {
      const r = await runBenchmark({
        repo,
        tier: 'pilot',
        arms: ['fake'],
        adapters: new Map([['fake', adapter]]),
        setting: await loadModelSetting('low'),
        settingName: 'low',
        prices: await loadPrices(),
        runsDir: path.join(t.dir, 'runs'),
        view: new PlainView(painter('none'), { write: () => true }),
        signal: new AbortController().signal,
        repeats: 1,
      });
      expect(r.records.find((x) => x.task === id)!.outcome).toBe('infra');
      expect(adapter.calls).toHaveLength(0);
    } finally {
      setSourceOptions({ offline: false });
    }
  });
});

describe('the CLI for real tasks', () => {
  it('fetch mirrors what the tasks need and says so; --offline is refused outside run and validate', async () => {
    const fresher = await makeUpstream(path.join(t.dir, 'cli-up'));
    const { root } = await makeRealTaskRepo(fresh(), fresher);
    const out: string[] = [];
    expect(await main(['fetch', '--tasks', root, '--no-color'], (s) => out.push(s))).toBe(0);
    expect(out.join('')).toMatch(new RegExp(`✓ ${fresher.url.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} ${fresher.base.slice(0, 12)}: fetched`));
    out.length = 0;
    expect(await main(['fetch', '--tasks', root, '--no-color'], (s) => out.push(s))).toBe(0);
    expect(out.join('')).toMatch(/: present/);
    await expect(main(['fetch', '--tasks', root, '--offline'])).rejects.toThrow(/--offline goes with run, batch, merge-batch or validate/);
  });
});
