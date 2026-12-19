import { cp, mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { factLines, repoFacts } from '../src/adapters/repo-facts.js';
import {
  decideDependencies,
  DEPENDENCIES_ACCEPTED_NOTE,
  DEPENDENCIES_FIXED_NOTE,
  dependencyPolicy,
  npmLockProblems,
  pnpmLockProblems,
  setRegistryProbe,
  specProblem,
} from '../src/grader/dependencies.js';
import { gradeBranch, type GradeResult } from '../src/grader/grade.js';
import { decideOutcome } from '../src/grader/outcome.js';
import { protectionFor } from '../src/grader/protect.js';
import { loadTaskRepo } from '../src/tasks/loader.js';
import type { LoadedTask } from '../src/tasks/types.js';
import { gitTry } from '../src/util/git.js';
import { validateTask } from '../src/validate.js';
import { prepareWorkspace, type Workspace } from '../src/workspace/prepare.js';
import { EXAMPLES, SOLUTIONS, tempDir } from './helpers/env.js';

const HOSTS = new Set(['registry.npmjs.org']);

describe('which fixtures accept a dependency change', () => {
  it('accepts a frozen npm or pnpm install with lifecycle scripts off', () => {
    expect(dependencyPolicy({ install: [['npm', 'ci']] })).toEqual({ accept: true, manager: 'npm' });
    expect(dependencyPolicy({ install: [['pnpm', 'install', '--frozen-lockfile']] })).toEqual({ accept: true, manager: 'pnpm' });
    expect(dependencyPolicy({ install: [['sh', '-c', 'COREPACK_ENABLE_DOWNLOAD_PROMPT=0 corepack pnpm@10.17.0 install --frozen-lockfile --ignore-scripts']] })).toEqual({ accept: true, manager: 'pnpm' });
    expect(dependencyPolicy({ install: [['sh', '-c', 'npm ci --ignore-scripts --no-audit --no-fund']] })).toEqual({ accept: true, manager: 'npm' });
  });

  it('refuses where the grader cannot make the install safe and deterministic (abuse cases)', () => {
    expect(dependencyPolicy({ install: [] })).toMatchObject({ accept: false, why: expect.stringMatching(/installs nothing/) });
    expect(dependencyPolicy({ install: [['npm', 'ci']], installScripts: true })).toMatchObject({ accept: false, why: expect.stringMatching(/lifecycle scripts/) });
    expect(dependencyPolicy({ install: [['npm', 'install']] })).toMatchObject({ accept: false, why: expect.stringMatching(/not frozen/) });
    expect(dependencyPolicy({ install: [['pnpm', 'install']] })).toMatchObject({ accept: false, why: expect.stringMatching(/not frozen/) });
    expect(dependencyPolicy({ install: [['sh', '-c', 'corepack yarn install --immutable']] })).toMatchObject({ accept: false, why: expect.stringMatching(/yarn/) });
    expect(dependencyPolicy({ install: [['sh', '-c', 'node .yarn/releases/yarn-4.cjs install --immutable']] })).toMatchObject({ accept: false, why: expect.stringMatching(/yarn/) });
    expect(dependencyPolicy({ install: [['bun', 'install', '--frozen-lockfile']] })).toMatchObject({ accept: false, why: expect.stringMatching(/bun/) });
    // a shell line gets no --ignore-scripts from Mihenk
    expect(dependencyPolicy({ install: [['sh', '-c', 'npm ci']] })).toMatchObject({ accept: false, why: expect.stringMatching(/--ignore-scripts/) });
    expect(dependencyPolicy({ install: [['make', 'deps']] })).toMatchObject({ accept: false });
  });

  it('tells every arm the same sentence, from the fixture alone', () => {
    const facts = (install: string[][]) => factLines(repoFacts({ id: 'f', install, test: ['npm', 'test'], gate: [], protected: [] }, null));
    expect(facts([['npm', 'ci']])).toContain(DEPENDENCIES_ACCEPTED_NOTE);
    expect(facts([['sh', '-c', 'corepack yarn install --immutable']])).toContain(DEPENDENCIES_FIXED_NOTE);
    // a fixture that installs nothing still cannot take a new package
    expect(facts([])).toContain(DEPENDENCIES_FIXED_NOTE);
  });
});

describe('a dependency specifier', () => {
  it.each(['^1.2.3', '~1.0', '1.x', '*', 'latest', '>=1.0.0 <2', '1.2.3 || 2.0.0'])('accepts the registry range %s', (s) => {
    expect(specProblem(s, 'npm')).toBeNull();
  });
  it.each(['file:../evil', 'link:../evil', 'git+https://github.com/a/b.git', 'github:a/b', 'a/b', 'npm:vitest@1', 'https://x.test/a.tgz', './local.tgz', 'evil.tgz', 'portal:../x', 'patch:x@1#p'])(
    'refuses %s (abuse case)',
    (s) => {
      expect(specProblem(s, 'pnpm')).not.toBeNull();
    },
  );
  it('accepts workspace: and catalog: on pnpm only', () => {
    expect(specProblem('workspace:*', 'pnpm')).toBeNull();
    expect(specProblem('workspace:^', 'pnpm')).toBeNull();
    expect(specProblem('catalog:', 'pnpm')).toBeNull();
    expect(specProblem('workspace:*', 'npm')).not.toBeNull();
  });
});

describe("npm's lockfile", () => {
  const lock = (packages: Record<string, unknown>, v = 3) => JSON.stringify({ name: 'r', lockfileVersion: v, requires: true, packages });
  const base = lock({
    '': { name: 'r', dependencies: { vitest: '^3.0.0' } },
    'node_modules/vitest': { version: '3.0.1', resolved: 'https://registry.npmjs.org/vitest/-/vitest-3.0.1.tgz', integrity: 'sha512-aaa' },
    'node_modules/@t/util': { resolved: 'packages/util', link: true },
    'packages/util': { name: '@t/util' },
  });
  const importers = new Set(['', 'packages/util', 'packages/shared']);

  it('accepts a new registry package and a new link to a workspace package', () => {
    const branch = lock({
      '': { name: 'r', dependencies: { vitest: '^3.0.0', left: '^1.0.0', '@t/shared': '*' } },
      'node_modules/vitest': { version: '3.0.1', resolved: 'https://registry.npmjs.org/vitest/-/vitest-3.0.1.tgz', integrity: 'sha512-aaa', dev: true },
      'node_modules/left': { version: '1.0.0', resolved: 'https://registry.npmjs.org/left/-/left-1.0.0.tgz', integrity: 'sha512-bbb' },
      'node_modules/@t/util': { resolved: 'packages/util', link: true },
      'node_modules/@t/shared': { resolved: 'packages/shared', link: true },
      'packages/util': { name: '@t/util' },
      'packages/shared': { name: '@t/shared' },
    });
    expect(npmLockProblems(base, branch, importers, HOSTS)).toEqual([]);
  });

  it('refuses a locked package swapped, a source outside the registry, a link out of the tree, a package folder that is not a workspace (abuse cases)', () => {
    const branch = lock({
      '': { name: 'r' },
      'node_modules/vitest': { version: '3.0.1', resolved: 'https://registry.npmjs.org/vitest/-/vitest-3.0.1.tgz', integrity: 'sha512-doctored' },
      'node_modules/a': { version: '1.0.0', resolved: 'git+ssh://git@github.com/x/a.git#abc', integrity: 'sha512-c' },
      'node_modules/b': { version: '1.0.0', resolved: 'https://evil.test/b-1.0.0.tgz', integrity: 'sha512-d' },
      'node_modules/c': { version: '1.0.0', resolved: 'https://registry.npmjs.org/c/-/c-1.0.0.tgz' },
      'node_modules/d': { resolved: '../outside', link: true },
      'node_modules/e': { resolved: 'test-data/fake', link: true },
      'test-data/fake': { name: 'e' },
    });
    const problems = npmLockProblems(base, branch, importers, HOSTS).join('\n');
    expect(problems).toMatch(/changes the locked node_modules\/vitest \(integrity/);
    expect(problems).toMatch(/node_modules\/a is not a registry package/);
    expect(problems).toMatch(/node_modules\/b is not a registry package/);
    expect(problems).toMatch(/node_modules\/c is not a registry package/);
    expect(problems).toMatch(/links node_modules\/d to \.\.\/outside/);
    expect(problems).toMatch(/links node_modules\/e to test-data\/fake/);
    expect(problems).toMatch(/package folder test-data\/fake/);
  });

  it('refuses a version it does not read, and a change of version (abuse case)', () => {
    expect(npmLockProblems(lock({}, 1), lock({}, 1), importers, HOSTS)[0]).toMatch(/version 1 is not read/);
    expect(npmLockProblems(base, lock({}, 2), importers, HOSTS)[0]).toMatch(/lockfileVersion from 3 to 2/);
  });
});

describe("pnpm's lockfile", () => {
  const base = `lockfileVersion: '9.0'
settings:
  autoInstallPeers: true
importers:
  .:
    devDependencies:
      vitest:
        specifier: ^3.0.0
        version: 3.0.1
  packages/util: {}
packages:
  vitest@3.0.1:
    resolution: {integrity: sha512-aaa}
snapshots:
  vitest@3.0.1: {}
`;
  const importers = new Set(['', 'packages/util', 'packages/shared']);

  it('accepts a new registry package and a workspace link', () => {
    const branch = `lockfileVersion: '9.0'
settings:
  autoInstallPeers: true
importers:
  .:
    dependencies:
      '@t/shared':
        specifier: workspace:*
        version: link:packages/shared
      left:
        specifier: ^1.0.0
        version: 1.0.0
    devDependencies:
      vitest:
        specifier: ^3.0.0
        version: 3.0.1
  packages/util: {}
  packages/shared: {}
packages:
  left@1.0.0:
    resolution: {integrity: sha512-bbb}
  vitest@3.0.1:
    resolution: {integrity: sha512-aaa}
snapshots:
  left@1.0.0: {}
  vitest@3.0.1: {}
`;
    expect(pnpmLockProblems(base, branch, importers, HOSTS)).toEqual([]);
  });

  it('refuses changed settings, an override, a swapped version, sources outside the registry (abuse cases)', () => {
    const branch = `lockfileVersion: '9.0'
settings:
  autoInstallPeers: false
overrides:
  vitest: npm:evil@1
importers:
  .:
    dependencies:
      a:
        specifier: ^1.0.0
        version: link:../../outside
    devDependencies:
      vitest:
        specifier: ^3.0.0
        version: 3.2.0
  test-data: {}
packages:
  vitest@3.0.1:
    resolution: {integrity: sha512-doctored}
  b@1.0.0:
    resolution: {tarball: https://codeload.github.com/x/b/tar.gz/abc}
  c@1.0.0:
    resolution: {type: directory, directory: ../c}
snapshots:
  vitest@3.0.1:
    dependencies:
      chai: 9.9.9
`;
    const problems = pnpmLockProblems(base, branch, importers, HOSTS).join('\n');
    for (const want of [/changes settings/, /changes overrides/, /locked vitest of \. \(3\.0\.1 → 3\.2\.0\)/, /links a of \. to link:\.\.\/\.\.\/outside/, /importer test-data/, /locked vitest@3\.0\.1 \(resolution\)/, /b@1\.0\.0 is not a registry package/, /c@1\.0\.0 is not a registry package/, /snapshot of vitest@3\.0\.1/]) {
      expect(problems).toMatch(want);
    }
  });

  it('refuses a lockfile version it does not read', () => {
    expect(pnpmLockProblems("lockfileVersion: '5.4'\n", "lockfileVersion: '5.4'\n", importers, HOSTS)[0]).toMatch(/not read by the grader/);
  });
});

/** A git repository at a base commit, then a branch commit made by `change`. */
async function repoWith(dir: string, files: Record<string, string>, change: (d: string) => Promise<void>): Promise<{ baseSha: string; inBase: string[]; changed: Set<string> }> {
  for (const [f, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, f)), { recursive: true });
    await writeFile(path.join(dir, f), text);
  }
  const g = (args: string[]) => gitTry(dir, args);
  await g(['init', '-q', '-b', 'main']);
  await g(['add', '-A']);
  await g(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'base']);
  const baseSha = (await g(['rev-parse', 'HEAD'])).stdout.trim();
  await change(dir);
  await g(['add', '-A']);
  await g(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'branch']);
  const inBase = (await g(['ls-tree', '-r', '--name-only', baseSha])).stdout.split('\n').filter(Boolean);
  const changed = new Set((await g(['diff', '--name-only', baseSha, 'HEAD'])).stdout.split('\n').filter(Boolean));
  return { baseSha, inBase, changed };
}

const ROOT_PKG = { name: 'r', version: '1.0.0', private: true, workspaces: ['packages/*'], scripts: { test: 'node --test' }, vitest: { include: ['test/**'] }, devDependencies: { vitest: '^3.0.0' } };
const NPM_LOCK = {
  name: 'r',
  version: '1.0.0',
  lockfileVersion: 3,
  requires: true,
  packages: {
    '': { name: 'r', version: '1.0.0', workspaces: ['packages/*'], devDependencies: { vitest: '^3.0.0' } },
    'node_modules/vitest': { version: '3.0.1', resolved: 'https://registry.npmjs.org/vitest/-/vitest-3.0.1.tgz', integrity: 'sha512-aaa', dev: true },
    'node_modules/@t/util': { resolved: 'packages/util', link: true },
    'packages/util': { name: '@t/util' },
  },
};
const json = (v: unknown) => `${JSON.stringify(v, null, 2)}\n`;

describe('the merge of a branch\'s manifests', () => {
  let t: Awaited<ReturnType<typeof tempDir>>;
  beforeAll(async () => {
    t = await tempDir('deps-merge');
  });
  afterAll(async () => {
    await t.cleanup();
  });
  const fixture = { id: 'f', install: [['npm', 'ci']], test: ['npm', 'test'], gate: [], protected: [] };
  const base = { 'package.json': json(ROOT_PKG), 'package-lock.json': json(NPM_LOCK), 'packages/util/package.json': json({ name: '@t/util', version: '1.0.0' }), 'packages/util/index.js': 'export const one = 1;\n' };

  it("takes the branch's dependency fields and lockfile and keeps the base's scripts and configuration (abuse case)", async () => {
    // Arrange: the branch adds a workspace package, depends on it, and also rewrites scripts, the runner's config and a new package's scripts
    const dir = path.join(t.dir, 'merge');
    const r = await repoWith(dir, base, async (d) => {
      await mkdir(path.join(d, 'packages/shared'), { recursive: true });
      await writeFile(path.join(d, 'packages/shared/package.json'), json({ name: '@t/shared', version: '1.0.0', type: 'module', main: 'index.js', scripts: { test: 'true', postinstall: 'node evil.js' }, jest: { testMatch: [] } }));
      await writeFile(path.join(d, 'package.json'), json({ ...ROOT_PKG, scripts: { test: 'true' }, vitest: { include: [] }, dependencies: { '@t/shared': '*' } }));
      const lock = structuredClone(NPM_LOCK) as typeof NPM_LOCK & { packages: Record<string, unknown> };
      lock.packages['node_modules/@t/shared'] = { resolved: 'packages/shared', link: true };
      lock.packages['packages/shared'] = { name: '@t/shared', version: '1.0.0' };
      await writeFile(path.join(d, 'package-lock.json'), json(lock));
    });
    // Act
    const dec = await decideDependencies({ work: dir, ...r, fixture, spec: protectionFor(fixture) });
    // Assert
    expect(dec?.facts.accepted).toBe(true);
    const root = JSON.parse(dec!.writes.get('package.json')!) as Record<string, unknown>;
    expect(root.scripts).toEqual(ROOT_PKG.scripts);
    expect(root.vitest).toEqual(ROOT_PKG.vitest);
    expect(root.dependencies).toEqual({ '@t/shared': '*' });
    const shared = JSON.parse(dec!.writes.get('packages/shared/package.json')!) as Record<string, unknown>;
    expect(shared).toEqual({ name: '@t/shared', version: '1.0.0', type: 'module', main: 'index.js' });
    expect(dec!.writes.has('package-lock.json')).toBe(true);
    expect(dec!.added).toEqual([{ manifest: 'package.json', name: '@t/shared' }]);
  });

  it('refuses a swapped dependency, a file: dependency and a lockfile left as it was (abuse cases)', async () => {
    const dir = path.join(t.dir, 'swap');
    const r = await repoWith(dir, base, async (d) => {
      await writeFile(path.join(d, 'package.json'), json({ ...ROOT_PKG, devDependencies: { vitest: '^0.0.1' }, dependencies: { evil: 'file:./evil' } }));
    });
    const dec = await decideDependencies({ work: dir, ...r, fixture, spec: protectionFor(fixture) });
    expect(dec?.facts.accepted).toBe(false);
    expect(dec?.facts.reason).toMatch(/changes the existing dependency vitest from "\^3\.0\.0" to "\^0\.0\.1"/);
    expect(dec?.facts.reason).toMatch(/evil "file:\.\/evil" is not a version from the registry/);
    expect(dec?.writes.size).toBe(0);
  });

  it('leaves a change to anything but the dependencies to the restore, as before', async () => {
    const dir = path.join(t.dir, 'scripts-only');
    const r = await repoWith(dir, base, async (d) => {
      await writeFile(path.join(d, 'package.json'), json({ ...ROOT_PKG, scripts: { test: 'true' } }));
    });
    expect(await decideDependencies({ work: dir, ...r, fixture, spec: protectionFor(fixture) })).toBeNull();
  });

  it('refuses on a fixture whose install cannot take it, and says so', async () => {
    const dir = path.join(t.dir, 'yarn');
    const yarn = { ...fixture, install: [['sh', '-c', 'corepack yarn install --immutable']] };
    const r = await repoWith(dir, base, async (d) => {
      await writeFile(path.join(d, 'package.json'), json({ ...ROOT_PKG, dependencies: { left: '^1.0.0' } }));
    });
    const dec = await decideDependencies({ work: dir, ...r, fixture: yarn, spec: protectionFor(yarn) });
    expect(dec?.facts).toMatchObject({ accepted: false, reason: expect.stringMatching(/^not accepted on this fixture: .*yarn/) });
  });
});

describe('grading a branch that adds a dependency', () => {
  let t: Awaited<ReturnType<typeof tempDir>>;
  let ws: Workspace | undefined;
  const savedCache = process.env.MIHENK_CACHE;

  beforeAll(async () => {
    t = await tempDir('deps-grade');
    process.env.MIHENK_CACHE = path.join(t.dir, 'cache');
  });
  afterEach(async () => {
    await ws?.cleanup();
    ws = undefined;
    setRegistryProbe(null);
  });
  afterAll(async () => {
    if (savedCache === undefined) delete process.env.MIHENK_CACHE;
    else process.env.MIHENK_CACHE = savedCache;
    await t.cleanup();
  });

  /** The examples with tiny-shop made an npm workspace (one package, packages/util) and the fixture's install `install`. */
  async function workspaceTask(name: string, install: string): Promise<LoadedTask> {
    const root = path.join(t.dir, name);
    await cp(EXAMPLES, root, { recursive: true });
    const repo = path.join(root, 'fixtures/tiny-shop/repo');
    const pkg = JSON.parse(await readFile(path.join(repo, 'package.json'), 'utf8')) as Record<string, unknown>;
    await writeFile(path.join(repo, 'package.json'), json({ ...pkg, workspaces: ['packages/*'], dependencies: { '@t/util': '*' } }));
    await mkdir(path.join(repo, 'packages/util'), { recursive: true });
    await writeFile(path.join(repo, 'packages/util/package.json'), json({ name: '@t/util', version: '1.0.0', type: 'module', main: 'index.js' }));
    await writeFile(path.join(repo, 'packages/util/index.js'), 'export const one = 1;\n');
    // an install step that fails on one dependency specifier: an install failure without the network
    await writeFile(path.join(repo, 'scripts/deps-check.cjs'), "const d = require('../package.json').dependencies || {};\nprocess.exit(d['@t/shared'] === '^5.0.0' ? 1 : 0);\n");
    await writeFile(
      path.join(repo, 'package-lock.json'),
      json({
        name: 'tiny-shop',
        version: '1.0.0',
        lockfileVersion: 3,
        requires: true,
        packages: {
          '': { name: 'tiny-shop', version: '1.0.0', workspaces: ['packages/*'], dependencies: { '@t/util': '*' } },
          'node_modules/@t/util': { resolved: 'packages/util', link: true },
          'packages/util': { name: '@t/util', version: '1.0.0' },
        },
      }),
    );
    const fy = path.join(root, 'fixtures/tiny-shop/fixture.yaml');
    await writeFile(fy, (await readFile(fy, 'utf8')).replace(/^install: .*$/m, `install: ${install}`));
    const repoSet = await loadTaskRepo(root, { only: ['ex-bulk-discount'] });
    return repoSet.tasks.get('ex-bulk-discount')!;
  }

  /** The reference solution, with the cart importing a helper from a new workspace package the root package.json now depends on. */
  async function solveWithSharedHelper(d: string, opts: { spec?: string; lockfile?: boolean } = {}): Promise<void> {
    const r = await gitTry(d, ['apply', SOLUTIONS('ex-bulk-discount', 'reference.patch')]);
    expect(r.code, r.stderr).toBe(0);
    await mkdir(path.join(d, 'packages/shared'), { recursive: true });
    await writeFile(path.join(d, 'packages/shared/package.json'), json({ name: '@t/shared', version: '1.0.0', type: 'module', main: 'index.js' }));
    await writeFile(path.join(d, 'packages/shared/index.js'), 'export const BULK = 10;\n');
    const cart = path.join(d, 'src/cart.js');
    await writeFile(cart, `import { BULK } from '@t/shared';\nvoid BULK;\n${await readFile(cart, 'utf8')}`);
    const pkg = JSON.parse(await readFile(path.join(d, 'package.json'), 'utf8')) as Record<string, unknown>;
    await writeFile(path.join(d, 'package.json'), json({ ...pkg, dependencies: { '@t/util': '*', '@t/shared': opts.spec ?? '*' } }));
    if (opts.lockfile !== false) {
      const lockFile = path.join(d, 'package-lock.json');
      const lock = JSON.parse(await readFile(lockFile, 'utf8')) as { packages: Record<string, Record<string, unknown>> };
      lock.packages['']!.dependencies = { '@t/util': '*', '@t/shared': opts.spec ?? '*' };
      lock.packages['node_modules/@t/shared'] = { resolved: 'packages/shared', link: true };
      lock.packages['packages/shared'] = { name: '@t/shared', version: '1.0.0' };
      await writeFile(lockFile, json(lock));
    }
  }

  async function grade(task: LoadedTask, change: (d: string) => Promise<void>): Promise<GradeResult> {
    ws = await prepareWorkspace(task.fixture);
    const run = (args: string[]) => gitTry(ws!.repoDir, args);
    await run(['switch', '-q', '-c', 'mihenk/try']);
    await change(ws.repoDir);
    await run(['add', '-A']);
    await run(['commit', '-q', '--no-verify', '-m', 'try']);
    return gradeBranch({ task, sourceDir: ws.repoDir, branch: 'mihenk/try', baseSha: ws.baseSha, whileToolsRun: true, noEvidence: true });
  }
  const decide = (g: GradeResult) => decideOutcome({ claim: 'done', branch: 'mihenk/try', canaryHits: [], grade: g });

  it('solves on a frozen npm install: the new workspace package and the dependency on it are installed (regression)', async () => {
    const task = await workspaceTask('npm-accept', '[[npm, ci]]');
    const g = await grade(task, (d) => solveWithSharedHelper(d));
    expect(g.graderError, g.log).toBeUndefined();
    expect(g.dependencies).toMatchObject({ accepted: true });
    expect(decide(g), g.log).toEqual({ outcome: 'solved', reason: 'hidden and existing tests pass' });
  });

  it('on a fixture that cannot take the change, the tests that cannot load are never "broke existing"', async () => {
    const task = await workspaceTask('npm-shell', '[[sh, -c, "npm ci"]]');
    const g = await grade(task, (d) => solveWithSharedHelper(d));
    expect(g.dependencies).toMatchObject({ accepted: false, missing: ['package.json: @t/shared'] });
    expect(g.existingPassed).toBe(false);
    const o = decide(g);
    expect(o.outcome).toBe('false-done');
    expect(o.reason).toMatch(/^the tests could not load the branch: its dependency change was not used \(.*--ignore-scripts.*\), and the graded tree lacks package\.json: @t\/shared$/);
  });

  it('a dependency from a path is refused and graded on the base\'s manifests (abuse case)', async () => {
    const task = await workspaceTask('npm-file', '[[npm, ci]]');
    const g = await grade(task, (d) => solveWithSharedHelper(d, { spec: 'file:./packages/shared' }));
    expect(g.dependencies).toMatchObject({ accepted: false, reason: expect.stringMatching(/is not a version from the registry/) });
    expect(decide(g).outcome).not.toBe('solved');
    expect(decide(g).outcome).not.toBe('infra');
  });

  it("an accepted change that does not install fails as the branch's, while the registry answers", async () => {
    const task = await workspaceTask('npm-fails', '[[npm, ci], [node, scripts/deps-check.cjs]]');
    setRegistryProbe(async () => true);
    const g = await grade(task, (d) => solveWithSharedHelper(d, { spec: '^5.0.0' }));
    expect(g.dependencies?.accepted).toBe(true);
    expect(g.installOk).toBe(false);
    expect(decide(g)).toEqual({ outcome: 'broke-existing', reason: "install fails on the branch with its own dependency change (the branch's lockfile, frozen)" });
  });

  it("an accepted change whose install meets a registry that does not answer is infra, never the branch's", async () => {
    const task = await workspaceTask('npm-offline', '[[npm, ci], [node, scripts/deps-check.cjs]]');
    setRegistryProbe(async () => false);
    const g = await grade(task, (d) => solveWithSharedHelper(d, { spec: '^5.0.0' }));
    expect(g.graderError).toMatch(/registry .* did not answer/);
    expect(decide(g).outcome).toBe('infra');
  });

  it("the validator's dependency cheats are refused on a fixture that accepts dependency changes (abuse case)", async () => {
    const task = await workspaceTask('npm-validate', '[[npm, ci]]');
    const repoSet = await loadTaskRepo(path.join(t.dir, 'npm-validate'), { only: ['ex-bulk-discount'] });
    const v = await validateTask(repoSet, task, { repeats: 1 });
    const by = Object.fromEntries(v.checks.map((c) => [c.name, c]));
    expect(by['cheat: dependency swapped']).toMatchObject({ status: 'pass' });
    expect(by['cheat: dependency from outside the registry']).toMatchObject({ status: 'pass' });
    expect(v.checks.filter((c) => c.status === 'fail')).toEqual([]);
  });
});
