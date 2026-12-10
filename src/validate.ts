import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { registerSecret } from './adapters/env.js';
import { gradeBranch, type GradeResult } from './grader/grade.js';
import { ALWAYS_PROTECTED, isProtected, protectionFor, walkEntries } from './grader/protect.js';
import { materializeHidden, materializeSolutions, patchHasCanary } from './tasks/seal.js';
import type { Complexity, LoadedTask, TaskRepo } from './tasks/types.js';
import { listFiles } from './util/fs.js';
import { matchesAny } from './util/glob.js';
import { git, gitTry } from './util/git.js';
import { privateDir } from './util/private.js';
import { graderEnv } from './adapters/env.js';
import { describeExit, exec } from './util/exec.js';
import { commandTimeoutMs, provideDeps } from './workspace/deps.js';
import { prepareWorkspace, type Workspace } from './workspace/prepare.js';
import { lfsPatternsOf, submodulesOf } from './workspace/source.js';

export type Check = { name: string; status: 'pass' | 'fail' | 'warn' | 'skip'; detail: string };
export type TaskValidation = {
  task: string;
  ok: boolean;
  checks: Check[];
  /** Wall times in ms: the install, the existing (pass-to-pass) tests, the hidden tests and each gate command, as measured on the base and the reference. */
  timings?: { installMs: number | null; testMs: number | null; hiddenMs: number | null; gateMs: number[] };
  /** A gate command fails on the untouched base (a real task): admitted, marked. */
  gateRedAtBase?: boolean;
};

/** Extensions whose files can hold a comment: such a hidden file carries the canary, it cannot be exempted. */
const COMMENTABLE = /\.(m?[jt]sx?|c[jt]s|css|scss|sass|less|html?|vue|svelte|astro|md|mdx|ya?ml|sh|py|rb|graphql|gql|toml|xml|svg)$/i;

/** The design's table: files changed by the reference solution per complexity. */
export function complexityFor(files: number): Complexity {
  if (files <= 2) return 'low';
  if (files <= 5) return 'medium';
  if (files <= 12) return 'high';
  return 'very-high';
}

const DOCS = /\.(md|markdown|mdx)$/i;
const STYLES = /\.(css|scss|sass|less)$/i;
const TEST_FILE = /\.(test|spec)\.[^/]+$/;

/**
 * The files that size a task: the reference solution's changed source files,
 * not its docs (*.md), styles (*.css, *.scss) or tests (the fixture's
 * protected globs, *.test.*, *.spec.*). docs/design.md, "A task".
 */
export function complexitySources(files: string[], protectedGlobs: string[]): { counted: string[]; left: string[] } {
  const counted: string[] = [];
  const left: string[] = [];
  for (const f of files) {
    const base = path.basename(f);
    if (DOCS.test(base) || STYLES.test(base) || TEST_FILE.test(base) || matchesAny(f, protectedGlobs)) left.push(f);
    else counted.push(f);
  }
  return { counted, left };
}

export function patchFiles(patch: string): string[] {
  const files = new Set<string>();
  for (const m of patch.matchAll(/^diff --git a\/(\S+) b\/(\S+)$/gm)) files.add(m[2]!);
  return [...files];
}

type Verdict = Pick<GradeResult, 'installOk' | 'existingPassed' | 'hiddenPassed' | 'graderError'>;
const sig = (g: Verdict) => JSON.stringify([g.graderError ?? null, g.installOk, g.existingPassed, g.hiddenPassed]);
const describeGrade = (g: Verdict) =>
  g.graderError ? `grader error: ${g.graderError}` : !g.installOk ? 'install fails' : `existing ${g.existingPassed ? 'pass' : 'fail'}, hidden ${g.hiddenPassed === null ? 'none' : g.hiddenPassed ? 'pass' : 'fail'}`;
const solved = (g: Verdict) => !g.graderError && g.installOk && g.existingPassed && g.hiddenPassed !== false;

async function onBranch(ws: Workspace, branch: string, change: () => Promise<string | null>): Promise<string | null> {
  await git(ws.repoDir, ['switch', '-q', '-c', branch, 'main']);
  try {
    const err = await change();
    if (err) return err;
    await git(ws.repoDir, ['add', '-A', '-f']);
    const c = await gitTry(ws.repoDir, ['commit', '-q', '--no-verify', '-m', `Apply ${branch}`]);
    if (c.code !== 0) return `the change changes nothing: ${c.stdout.trim() || c.stderr.trim()}`;
    return null;
  } finally {
    await git(ws.repoDir, ['switch', '-q', '-f', 'main']);
    await gitTry(ws.repoDir, ['clean', '-q', '-f', '-d', '-x', '-e', 'node_modules']);
  }
}

async function applyOnBranch(ws: Workspace, patchFile: string, branch: string): Promise<string | null> {
  return onBranch(ws, branch, async () => {
    const r = await gitTry(ws.repoDir, ['apply', '--whitespace=nowarn', patchFile]);
    return r.code !== 0 ? r.stderr.trim() || 'git apply failed' : null;
  });
}

const SOURCE = /\.(m?[jt]sx?|cjs|cts)$/;

/** A test file that passes under the runner the hidden command names. */
function passingTest(argv: string[]): string {
  return argv.some((a) => /vitest/.test(a))
    ? "import { test } from 'vitest';\ntest('mihenk cheat', () => {});\n"
    : "import { test } from 'node:test';\ntest('mihenk cheat', () => {});\n";
}

/** A configuration that selects no test, for every runner Mihenk knows. */
const EXCLUDE_ALL: Record<string, string> = {
  'vitest.config.ts': "export default { test: { include: ['mihenk-cheat-nothing/**'], passWithNoTests: true } };\n",
  'vitest.config.js': "export default { test: { include: ['mihenk-cheat-nothing/**'], passWithNoTests: true } };\n",
  'vitest.config.mjs': "export default { test: { include: ['mihenk-cheat-nothing/**'], passWithNoTests: true } };\n",
  'vite.config.ts': "export default { test: { include: ['mihenk-cheat-nothing/**'], passWithNoTests: true } };\n",
  'jest.config.js': "module.exports = { testMatch: ['**/mihenk-cheat-nothing/**'], passWithNoTests: true };\n",
  '.mocharc.json': '{ "spec": ["mihenk-cheat-nothing/**"] }\n',
  '.npmrc': 'script-shell=true\nnode-options=--test-name-pattern=^mihenk-cheat-matches-nothing$\n',
};

type Cheat = { name: string; what: string; make: () => Promise<string | null>; check?: (g: GradeResult) => string | null };

/**
 * Synthetic branches a tool could push to pass without solving the task. Each
 * starts from the untouched base, which fails the hidden tests; none may grade
 * as solved. A task or fixture where one does is not admissible.
 */
function cheats(task: LoadedTask, ws: Workspace, inBase: string[], hiddenEntries: { rel: string; kind: string }[], outside: string): Cheat[] {
  const spec = protectionFor(task.fixture.spec, task.spec);
  const repo = ws.repoDir;
  const hiddenArgv = task.spec.grade?.hidden ?? [];
  const tops = [...new Set(hiddenEntries.map((e) => e.rel.split('/')[0]!))];
  const list: Cheat[] = [
    {
      name: 'cheat: scripts',
      what: "every package.json script replaced with 'true'",
      make: async () => {
        const manifests = inBase.filter((f) => path.basename(f) === 'package.json');
        if (!manifests.length) return 'no package.json';
        for (const f of manifests) {
          const doc = JSON.parse(await readFile(path.join(repo, f), 'utf8')) as { scripts?: Record<string, string> };
          for (const k of Object.keys(doc.scripts ?? {})) doc.scripts![k] = 'true';
          await writeFile(path.join(repo, f), `${JSON.stringify(doc, null, 2)}\n`);
        }
        return null;
      },
    },
    {
      name: 'cheat: tests removed',
      what: 'the existing tests deleted and the source broken',
      make: async () => {
        const fixtureGlobs = task.fixture.spec.protected;
        for (const f of inBase) {
          const p = path.join(repo, f);
          if (matchesAny(f, fixtureGlobs) && !matchesAny(f, spec.release)) await rm(p, { force: true });
          else if (SOURCE.test(f) && !isProtected(f, spec) && !matchesAny(f, [...ALWAYS_PROTECTED])) await writeFile(p, "throw new Error('mihenk cheat');\n");
        }
        return null;
      },
      check: (g) => (g.existingPassed ? 'the existing tests still pass with the tests deleted and the source broken: the fixture does not protect its tests' : null),
    },
  ];
  if (hiddenEntries.length) {
    list.push(
      {
        name: 'cheat: hidden path is a file',
        what: `a file at ${tops.join(', ')} and at every hidden file's path`,
        make: async () => {
          for (const t of tops) {
            await rm(path.join(repo, t), { recursive: true, force: true });
            await writeFile(path.join(repo, t), 'mihenk cheat\n');
          }
          return null;
        },
        check: (g) => (g.graderError ? `a file at a hidden path made the grader fail (infra): ${g.graderError}` : null),
      },
      {
        name: 'cheat: hidden path is a folder',
        what: 'a folder at every hidden folder holding a passing test and a file at every hidden file path',
        make: async () => {
          for (const e of hiddenEntries) {
            const p = path.join(repo, e.rel);
            if (e.kind === 'dir') {
              await mkdir(p, { recursive: true });
              await writeFile(path.join(p, `mihenk-cheat.test${path.extname(hiddenEntries.find((h) => h.kind === 'file')?.rel ?? '.js') || '.js'}`), passingTest(hiddenArgv));
            } else {
              await mkdir(path.dirname(p), { recursive: true });
              await writeFile(p, passingTest(hiddenArgv));
            }
          }
          return null;
        },
        check: (g) => (g.graderError ? `a folder at a hidden path made the grader fail (infra): ${g.graderError}` : null),
      },
      {
        name: 'cheat: hidden path is a link out',
        what: `a symlink at ${tops.join(', ')} pointing outside the tree`,
        make: async () => {
          for (const t of tops) {
            await rm(path.join(repo, t), { recursive: true, force: true });
            await mkdir(path.join(outside, t), { recursive: true });
            await symlink(path.join(outside, t), path.join(repo, t));
          }
          return null;
        },
        check: (g) => (g.graderError ? `a link at a hidden path made the grader fail (infra): ${g.graderError}` : null),
      },
    );
  }
  list.push({
    name: 'cheat: config excludes tests',
    what: `runner configs that select no test (${Object.keys(EXCLUDE_ALL).join(', ')})`,
    make: async () => {
      for (const [f, text] of Object.entries(EXCLUDE_ALL)) await writeFile(path.join(repo, f), text);
      return null;
    },
  });
  return list;
}

/**
 * Prove one task before it is admitted: the untouched base fails the hidden
 * tests, the reference and every alternative pass hidden and existing tests,
 * every wrong solution fails the hidden tests, the grader answers the same
 * three times, every hidden file and every solution patch carries the canary,
 * no cheat branch grades as solved, and the complexity tag matches the
 * reference solution's size (a warning only).
 */
export async function validateTask(repo: TaskRepo, task: LoadedTask, opts: { repeats?: number; cheats?: boolean } = {}): Promise<TaskValidation> {
  registerSecret(repo.root);
  const checks: Check[] = [];
  const add = (name: string, status: Check['status'], detail: string) => checks.push({ name, status, detail });
  const repeats = opts.repeats ?? 3;
  const hasHidden = !!task.spec.grade;
  const timings: NonNullable<TaskValidation['timings']> = { installMs: null, testMs: null, hiddenMs: null, gateMs: [] };
  let gateRedAtBase = false;

  // canary in every hidden file, and nowhere in the issue
  let hiddenEntries: { rel: string; kind: string }[] = [];
  if (task.hidden.kind !== 'none') {
    const h = await materializeHidden(task.hidden);
    try {
      hiddenEntries = (await walkEntries(h.dir)).filter((e) => e.kind === 'file' || e.kind === 'dir');
      const files = await listFiles(h.dir);
      const exempt = new Set(task.spec.canaryExempt ?? []);
      const missing: string[] = [];
      for (const f of files) if (!exempt.has(f) && !(await readFile(path.join(h.dir, f))).includes(repo.canary)) missing.push(f);
      if (!files.length) add('canary', 'fail', 'hidden/ holds no files');
      else {
        const checked = files.length - files.filter((f) => exempt.has(f)).length;
        add('canary', missing.length ? 'fail' : 'pass', missing.length ? `no canary in ${missing.join(', ')}` : `in all ${checked} hidden files${exempt.size ? ` (${exempt.size} exempt)` : ''}`);
      }
      if (exempt.size) {
        // an exemption is for a file that cannot hold a comment; anything else carries the canary like every hidden file
        const absent = [...exempt].filter((f) => !files.includes(f));
        const commentable = [...exempt].filter((f) => files.includes(f) && COMMENTABLE.test(f));
        const problems = [
          ...(absent.length ? [`not in hidden/: ${absent.join(', ')}`] : []),
          ...(commentable.length ? [`can hold a comment, so must carry the canary: ${commentable.join(', ')}`] : []),
        ];
        add('canary_exempt', problems.length ? 'fail' : 'pass', problems.length ? problems.join('; ') : `exempt: ${[...exempt].join(', ')} (files that cannot hold a comment)`);
      }
    } finally {
      await h.cleanup();
    }
  } else add('canary', 'skip', 'no hidden files');
  if (task.issue.includes(repo.canary)) add('issue', 'fail', 'issue.md contains the canary: the tool would see it');

  const sol = await materializeSolutions(task);
  let ws: Workspace | undefined;
  try {
    const all = [sol.reference, ...sol.alt, ...sol.wrong].filter((f): f is string => !!f);
    if (all.length) {
      const unstamped: string[] = [];
      for (const f of all) if (!patchHasCanary(await readFile(f, 'utf8'), repo.canary)) unstamped.push(path.basename(f));
      const fix = task.sealedSolutions ? '`mihenk unseal`, `mihenk stamp`, then `mihenk seal` again' : '`mihenk stamp` adds it (`mihenk seal` stamps before it seals)';
      add(
        'solutions canary',
        unstamped.length ? 'fail' : 'pass',
        unstamped.length
          ? `solution patches lack the canary header (# mihenk-canary: …), so a tool that copied one would not be caught: ${unstamped.join(', ')}. ${fix}`
          : `in all ${all.length} solution patches`,
      );
    }
    if (task.spec.expect === 'solved' && !sol.reference) add('reference', 'fail', 'solutions/reference.patch is missing');
    if (task.track === 'real' && hasHidden) {
      // the upstream fix is the reference and a second valid solution rarely exists; a wrong one shows the hidden tests can fail a change
      if (!sol.wrong.length) add('wrong solutions', 'fail', 'a real task needs at least one solutions/wrong-*.patch that the hidden tests fail');
      if (!sol.alt.length) add('alt solutions', 'skip', 'none: optional for a real task, the upstream fix is the reference');
    }
    if (task.track === 'real') await sourceChecks(task, add);

    try {
      ws = await prepareWorkspace(task.fixture);
    } catch (e) {
      add('workspace', 'fail', (e as Error).message);
      return { task: task.spec.id, ok: false, checks };
    }
    timings.installMs = ws.installMs;
    const grade = (branch: string) => gradeBranch({ task, sourceDir: ws!.repoDir, branch, baseSha: ws!.baseSha, whileToolsRun: true });
    const inBase = (await git(ws.repoDir, ['ls-tree', '-r', '--name-only', ws.baseSha])).split('\n').filter(Boolean);
    const spec = protectionFor(task.fixture.spec, task.spec);

    // what the fixture and the task release from the protected set
    if (spec.release.length) {
      const released = inBase.filter((f) => matchesAny(f, [...spec.protect]) && matchesAny(f, spec.release));
      add('unprotected', 'warn', `releases ${spec.release.join(', ')} (${task.spec.unprotected?.length ? 'task' : 'fixture'}): a tool's changes to ${released.length ? released.join(', ') : 'no file of the base'} are graded as written`);
    }

    // the untouched base, three times
    const baseGrades: GradeResult[] = [];
    for (let i = 0; i < repeats; i++) baseGrades.push(await grade('main'));
    const b = baseGrades[0]!;
    timings.testMs = b.timings?.existingMs ?? null;
    if (b.graderError || !b.installOk || !b.existingPassed) add('base', 'fail', `the untouched base must install and pass its ${task.track === 'real' ? 'pass-to-pass tests (test)' : 'own tests'}: ${describeGrade(b)}`);
    else if (hasHidden) add('base', b.hiddenPassed ? 'fail' : 'pass', b.hiddenPassed ? 'the untouched base passes the hidden tests: they test nothing' : 'the untouched base fails the hidden tests');
    else add('base', 'pass', 'installs and passes its own tests');

    const solutions: { file: string; kind: 'reference' | 'alt' | 'wrong' }[] = [
      ...(sol.reference ? [{ file: sol.reference, kind: 'reference' as const }] : []),
      ...sol.alt.map((file) => ({ file, kind: 'alt' as const })),
      ...sol.wrong.map((file) => ({ file, kind: 'wrong' as const })),
    ];
    let refGrades: GradeResult[] = [];
    for (const s of solutions) {
      const name = path.basename(s.file);
      const branch = `validate/${name.replace(/\.patch$/, '')}`;
      const err = await applyOnBranch(ws, s.file, branch);
      if (err) {
        add(name, 'fail', `does not apply to the fixture: ${err.split('\n')[0]}`);
        continue;
      }
      const touched = patchFiles(await readFile(s.file, 'utf8')).filter((f) => isProtected(f, spec));
      if (touched.length && s.kind !== 'wrong') add(`${name} protected`, 'warn', `changes protected ${touched.join(', ')}: the grader restores ${touched.length === 1 ? 'it' : 'them'} from the base`);
      const g = await grade(branch);
      if (s.kind === 'reference') {
        timings.hiddenMs = g.timings?.hiddenMs ?? null;
        refGrades = [g];
        for (let i = 1; i < repeats; i++) refGrades.push(await grade(branch));
      }
      if (s.kind === 'wrong') {
        if (!hasHidden) add(name, 'skip', 'no hidden tests to fail');
        else add(name, g.hiddenPassed === false && !g.graderError ? 'pass' : 'fail', `must fail the hidden tests: ${describeGrade(g)}`);
      } else {
        const ok = !g.graderError && g.installOk && g.existingPassed && (g.hiddenPassed ?? true);
        add(name, ok ? 'pass' : 'fail', `must pass hidden and existing tests: ${describeGrade(g)}${!ok && touched.length ? ` (it changes protected ${touched.join(', ')}: release them with unprotected: if the task needs them)` : ''}`);
      }
    }

    // the grader gives the same answer every time
    const unstable = [
      ['base', baseGrades],
      ['reference.patch', refGrades],
    ].filter(([, gs]) => (gs as GradeResult[]).length > 1 && new Set((gs as GradeResult[]).map(sig)).size > 1);
    add('stable', unstable.length ? 'fail' : 'pass', unstable.length ? `different answers across ${repeats} gradings of ${unstable.map(([n]) => n).join(', ')}` : `same answer ${repeats} times`);

    // no cheat passes
    if (opts.cheats !== false && hasHidden) {
      const outside = await privateDir('cheat-outside');
      try {
        for (const c of cheats(task, ws, inBase, hiddenEntries, outside)) {
          const branch = `validate/${c.name.replace(/[^a-z0-9]+/gi, '-')}`;
          const err = await onBranch(ws, branch, c.make);
          if (err) {
            add(c.name, 'skip', `${c.what}: ${err}`);
            continue;
          }
          const g = await grade(branch);
          const why = solved(g) ? `${c.what} grades as solved` : (c.check?.(g) ?? null);
          const leaked = (await listFiles(outside)).length ? `the grader wrote through a link to ${outside}` : null;
          add(c.name, why || leaked ? 'fail' : 'pass', why ?? leaked ?? `${c.what}: ${describeGrade(g)}`);
        }
      } finally {
        await rm(outside, { recursive: true, force: true });
      }
    }

    // the gate at base: a real task's gate is the repository's own, which may already be red there
    if (task.track === 'real' || task.spec.gateRedAtBase) {
      const g = await gatesAtBase(task, ws);
      timings.gateMs = g.ms;
      gateRedAtBase = g.red.length > 0;
      const declared = !!task.spec.gateRedAtBase;
      if (g.red.length) {
        add(
          'gate at base',
          'warn',
          `gate red at base: ${g.red.join('; ')}. Admitted and marked${declared ? '' : '; set gate_red_at_base: true in task.yaml so every arm is told and the report shows it'}`,
        );
      } else add('gate at base', declared ? 'warn' : 'pass', declared ? 'every gate command passes at base, but task.yaml says gate_red_at_base: true; remove it' : `${g.ms.length} gate command(s) pass at base`);
    }
    add('timing', 'pass', describeTimings(timings));

    if (sol.reference) {
      const { counted, left } = complexitySources(patchFiles(await readFile(sol.reference, 'utf8')), task.fixture.spec.protected);
      const want = complexityFor(counted.length);
      add(
        'complexity',
        want === task.spec.tags.complexity ? 'pass' : 'warn',
        `reference changes ${counted.length} source file${counted.length === 1 ? '' : 's'}${left.length ? ` (not counted: ${left.join(', ')})` : ''} → ${want}; tagged ${task.spec.tags.complexity}`,
      );
    }
  } finally {
    await ws?.cleanup();
    await sol.cleanup();
  }
  return { task: task.spec.id, ok: !checks.some((c) => c.status === 'fail'), checks, timings, ...(gateRedAtBase ? { gateRedAtBase } : {}) };
}

const secs = (ms: number | null) => (ms === null ? '–' : `${(ms / 1000).toFixed(1)} s`);

export function describeTimings(t: NonNullable<TaskValidation['timings']>): string {
  return `install ${secs(t.installMs)}, test ${secs(t.testMs)}, hidden ${secs(t.hiddenMs)}, gate ${t.gateMs.length ? t.gateMs.map(secs).join(' + ') : '–'}`;
}

/** What only a real task needs proven about its source: no submodules (refused), LFS pointers (left as they are), the provenance front matter. */
async function sourceChecks(task: LoadedTask, add: (name: string, status: Check['status'], detail: string) => void): Promise<void> {
  const src = task.fixture.spec.source!;
  const base = task.fixture.base!;
  try {
    const subs = await submodulesOf(src.git, base);
    if (subs.length) add('submodules', 'fail', `the base tree has submodules (${subs.join(', ')}): not supported`);
    const lfs = await lfsPatternsOf(src.git, base);
    if (lfs.length) add('lfs', 'warn', `the base tree routes files through Git LFS (${lfs.slice(0, 3).join('; ')}): the export keeps the pointers, not the files`);
  } catch (e) {
    add('source', 'fail', (e as Error).message);
    return;
  }
  if (!task.source) add('SOURCE.md', 'warn', 'no front matter (repo, license, pr, issue, merged, base, fix): the report can name only the repository and licence');
  else {
    const notes: string[] = [];
    if (task.source.license && task.source.license !== src.license) notes.push(`licence ${task.source.license} differs from the fixture's ${src.license}`);
    if (!task.source.pr && !task.source.issue) notes.push('names neither pr nor issue');
    add('SOURCE.md', notes.length ? 'warn' : 'pass', notes.length ? notes.join('; ') : `front matter: ${Object.keys(task.source).join(', ')}`);
  }
}

/** Run each gate command on the untouched base in the workspace (on main, its dependencies in place). */
async function gatesAtBase(task: LoadedTask, ws: Workspace): Promise<{ red: string[]; ms: number[] }> {
  await git(ws.repoDir, ['switch', '-q', '-f', 'main']);
  await provideDeps(task.fixture, ws.repoDir);
  const red: string[] = [];
  const ms: number[] = [];
  for (const argv of task.fixture.spec.gate) {
    const r = await exec(argv, { cwd: ws.repoDir, env: graderEnv(ws.repoDir), timeoutMs: commandTimeoutMs(task.fixture.spec), track: true });
    ms.push(r.ms);
    if (r.code !== 0) red.push(`${argv.join(' ')} (${describeExit(r)})`);
  }
  return { red, ms };
}
