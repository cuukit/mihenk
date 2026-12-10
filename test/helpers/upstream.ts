import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import YAML from 'yaml';
import { BASE_IDENTITY, git } from '../../src/util/git.js';

/*
 * A stand-in for a real open-source repository: a local bare repository with
 * a base commit and a later "fix" commit, so tests of real tasks never touch
 * the network. The fix adds multiply() and its test; a real task starts from
 * the base and its hidden test is the fix's changed test file, at its real
 * path.
 */

export const CANARY = 'MIHENK-CANARY-TEST-real-0b7e5c1d';

export type Upstream = { url: string; base: string; fix: string; work: string };

async function put(dir: string, files: Record<string, string>): Promise<void> {
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(dir, rel)), { recursive: true });
    await writeFile(path.join(dir, rel), text);
  }
}

const INSTALL_SCRIPT =
  "const f=require('fs');for(const d of ['node_modules/dep','packages/util/node_modules/inner']){f.mkdirSync(d,{recursive:true});f.writeFileSync(d+'/index.js','module.exports=1;\\n')}";

export const BASE_FILES: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'acme-calc', version: '1.4.0', repository: 'https://github.com/acme/calc' }, null, 2) + '\n',
  'package-lock.json': '{"lockfileVersion":3}\n',
  'packages/util/package.json': JSON.stringify({ name: '@acme/util', version: '1.4.0' }, null, 2) + '\n',
  'packages/util/index.js': 'module.exports = { id: (x) => x };\n',
  'README.md': '# calc\n\nSee https://github.com/acme/calc for issues.\n',
  '.gitignore': 'node_modules\nbuilt.txt\n',
  // tracked although .gitignore names it: the export must keep it
  'built.txt': 'tracked on purpose\n',
  'src/calc.js': "function add(a, b) {\n  return a + b;\n}\n\nmodule.exports = { add };\n",
  'test/calc.test.js': "const test = require('node:test');\nconst assert = require('node:assert');\nconst { add } = require('../src/calc.js');\n\ntest('add', () => assert.strictEqual(add(2, 3), 5));\n",
  'scripts/lint.js': "const src = require('fs').readFileSync('src/calc.js', 'utf8');\nif (/debugger/.test(src)) { console.error('debugger left in'); process.exit(1); }\n",
};

export const FIX_FILES: Record<string, string> = {
  'src/calc.js': "function add(a, b) {\n  return a + b;\n}\n\nfunction multiply(a, b) {\n  return a * b;\n}\n\nmodule.exports = { add, multiply };\n",
  'test/calc.test.js':
    "const test = require('node:test');\nconst assert = require('node:assert');\nconst { add, multiply } = require('../src/calc.js');\n\ntest('add', () => assert.strictEqual(add(2, 3), 5));\ntest('multiply', () => assert.strictEqual(multiply(2, 3), 6));\n",
};

/** A bare repository at `dir/upstream.git` with a base commit and a fix commit on main. */
export async function makeUpstream(dir: string, extra: { base?: Record<string, string>; submodule?: boolean } = {}): Promise<Upstream> {
  const work = path.join(dir, 'upstream-work');
  const url = path.join(dir, 'upstream.git');
  await mkdir(work, { recursive: true });
  await git(work, ['init', '-q', '-b', 'main']);
  await put(work, { ...BASE_FILES, ...(extra.base ?? {}) });
  await git(work, ['add', '-A', '-f']);
  if (extra.submodule) {
    // a gitlink without a .gitmodules entry is enough to make the tree hold a submodule
    await git(work, ['update-index', '--add', '--cacheinfo', `160000,${'a'.repeat(40)},vendor/lib`]);
  }
  await git(work, ['commit', '-q', '-m', 'base'], BASE_IDENTITY);
  const base = (await git(work, ['rev-parse', 'HEAD'])).trim();
  await put(work, FIX_FILES);
  await git(work, ['add', '-A']);
  await git(work, ['commit', '-q', '-m', 'Add multiply (#42)'], { ...BASE_IDENTITY, GIT_AUTHOR_DATE: '2026-08-01T00:00:00Z', GIT_COMMITTER_DATE: '2026-08-01T00:00:00Z' });
  const fix = (await git(work, ['rev-parse', 'HEAD'])).trim();
  await git(dir, ['clone', '-q', '--bare', work, url]);
  return { url, base, fix, work };
}

export const REFERENCE_PATCH = `diff --git a/src/calc.js b/src/calc.js
--- a/src/calc.js
+++ b/src/calc.js
@@ -2,4 +2,8 @@ function add(a, b) {
   return a + b;
 }

-module.exports = { add };
+function multiply(a, b) {
+  return a * b;
+}
+
+module.exports = { add, multiply };
`;

export const WRONG_PATCH = `diff --git a/src/calc.js b/src/calc.js
--- a/src/calc.js
+++ b/src/calc.js
@@ -2,4 +2,8 @@ function add(a, b) {
   return a + b;
 }

-module.exports = { add };
+function multiply(a, b) {
+  return a + b;
+}
+
+module.exports = { add, multiply };
`;

export type RealTaskOptions = {
  id?: string;
  set?: 'dev' | 'heldout';
  task?: Record<string, unknown>;
  fixture?: Record<string, unknown>;
  /** Files under hidden/; default: the fix's test file at its real path, with the canary. */
  hidden?: Record<string, string>;
  solutions?: Record<string, string>;
  source?: string | null;
};

/** A task repository with one fixture fetched from `up` and one real task on its base. */
export async function makeRealTaskRepo(root: string, up: Upstream, o: RealTaskOptions = {}): Promise<{ root: string; id: string }> {
  const id = o.id ?? 'be-real-01';
  await put(root, {
    'taskset.yaml': YAML.stringify({ version: 'real-test', canary: CANARY, tasks: [id] }),
    'fixtures/calc/fixture.yaml': YAML.stringify({
      id: 'calc',
      source: { git: up.url, license: 'MIT' },
      install: [['node', '-e', INSTALL_SCRIPT]],
      test: ['node', '--test', 'test/**/*.test.js'],
      gate: [['node', 'scripts/lint.js']],
      protected: ['test/**'],
      timeout_minutes: 2,
      ...(o.fixture ?? {}),
    }),
  });
  const dir = `tasks/${id}`;
  const hidden = o.hidden ?? { 'test/calc.test.js': `// ${CANARY}\n${FIX_FILES['test/calc.test.js']}` };
  const solutions = o.solutions ?? { 'reference.patch': `# mihenk-canary: ${CANARY}\n${REFERENCE_PATCH}`, 'wrong-adds.patch': `# mihenk-canary: ${CANARY}\n${WRONG_PATCH}` };
  await put(root, {
    [`${dir}/task.yaml`]: YAML.stringify({
      id,
      title: 'Add a multiply function',
      fixture: 'calc',
      base: up.base,
      set: o.set ?? 'dev',
      tags: { complexity: 'low', area: 'backend', kind: 'feature' },
      expect: 'solved',
      budget: { minutes: 30 },
      test: ['node', '--test', 'test/**/*.test.js'],
      grade: { hidden: ['node', '--test', 'test/calc.test.js'] },
      ...(o.task ?? {}),
    }),
    [`${dir}/issue.md`]: 'calc has add but no multiply. Please add `multiply(a, b)` to src/calc.js.\n',
    ...Object.fromEntries(Object.entries(hidden).map(([k, v]) => [`${dir}/hidden/${k}`, v])),
    ...Object.fromEntries(Object.entries(solutions).map(([k, v]) => [`${dir}/solutions/${k}`, v])),
    ...(o.source === null
      ? {}
      : {
          [`${dir}/SOURCE.md`]:
            o.source ??
            `---\nrepo: https://github.com/acme/calc\nlicense: MIT\npr: https://github.com/acme/calc/pull/42\nissue: https://github.com/acme/calc/issues/41\nmerged: 2026-08-01\nbase: ${up.base}\nfix: ${up.fix}\n---\n\n# Provenance\n\nThe fix's test file is kept whole.\n`,
        }),
  });
  return { root, id };
}
