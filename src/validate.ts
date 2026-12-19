import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import type { ItemResult } from './grader/outcome.js';
import path from 'node:path';
import { registerSecret } from './adapters/env.js';
import { gradeBranch, type GradeResult } from './grader/grade.js';
import { ALWAYS_PROTECTED, isProtected, protectionFor, walkEntries } from './grader/protect.js';
import { materializeHidden, materializeSolutions, patchHasCanary } from './tasks/seal.js';
import type { ChecklistItem, Complexity, LoadedTask, TaskRepo, TaskSet, Track } from './tasks/types.js';
import { isSealed } from './runner/run.js';
import { itemFileProblems, PARTIAL_DIR } from './tasks/checklist.js';
import { exists, listFiles } from './util/fs.js';
import { matchesAny } from './util/glob.js';
import { git, gitTry } from './util/git.js';
import { privateDir, removalsDone } from './util/private.js';
import { graderEnv } from './adapters/env.js';
import { withGradingTmp } from './util/tmp.js';
import { describeExit, exec } from './util/exec.js';
import { collectTimings, stepList, timed } from './util/timings.js';
import { diskPlan } from './util/disk.js';
import { commandTimeoutMs, provideDeps, runBuild } from './workspace/deps.js';
import { dependencyFiles } from './grader/manifests.js';
import { allowedLicences, excludedPaths, nearerLicences, patchPaths, type LicenceFile } from './tasks/licence.js';
import { installerProblem } from './adapters/lonca/preflight.js';
import { loncaPath } from './adapters/lonca/paths.js';
import { FIXED_ENV } from './adapters/env.js';
import os from 'node:os';
import { prepareWorkspace, type Workspace } from './workspace/prepare.js';
import { lfsPatternsOf, submodulesOf } from './workspace/source.js';

export type Check = { name: string; status: 'pass' | 'fail' | 'warn' | 'skip' | 'error'; detail: string };
export type TaskValidation = {
  task: string;
  ok: boolean;
  checks: Check[];
  /** Wall times in ms: the install, the existing (pass-to-pass) tests, the hidden tests and each gate command, as measured on the base and the reference. */
  /** `gateSkipped`: why the gate was not run at the base (a synthetic task, `--quick`); absent when it ran. */
  timings?: { installMs: number | null; testMs: number | null; hiddenMs: number | null; gateMs: number[]; gateSkipped?: string };
  /** A gate command fails on the untouched base (a real task): admitted, marked. */
  gateRedAtBase?: boolean;
  /** The validation could not finish for a reason of the machine (a clone that failed, a full disk): not a verdict on the task. */
  setupError?: string;
  track?: Track;
  set?: TaskSet;
  /** Only the quick core ran (`--quick`): never an admission. */
  quick?: boolean;
  /** Wall time of the whole validation of this task, in ms. */
  wallMs?: number;
  /** Where that time went: each step's count and summed wall time (parallel steps overlap), slowest first. */
  steps?: { step: string; count: number; ms: number }[];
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

export type Verdict = Pick<GradeResult, 'installOk' | 'buildOk' | 'existingPassed' | 'hiddenPassed' | 'graderError'> & Partial<Pick<GradeResult, 'items' | 'suitePassed'>>;
const sig = (g: Verdict) => JSON.stringify([g.graderError ?? null, g.installOk, g.buildOk ?? true, g.existingPassed, g.hiddenPassed, g.items?.map((x) => [x.id, x.passed]) ?? null, g.suitePassed ?? null]);
/**
 * Why a grading's failing hidden tests prove nothing, or null when they do:
 * a tree that did not install or build, or a grader that failed, fails its
 * hidden tests for that reason alone, not because the change is missing.
 */
export function unprovenHiddenFailure(g: Pick<GradeResult, 'installOk' | 'buildOk' | 'graderError' | 'setupError'>): string | null {
  if (g.graderError) return `the grader failed: ${g.graderError.split('\n')[0]}`;
  if (g.setupError) return `the grading could not be set up: ${g.setupError.split('\n')[0]}`;
  if (!g.installOk) return 'the tree does not install';
  if (g.buildOk === false) return 'the tree does not build';
  return null;
}

/** The hidden tests fail, and for what they test: the tree installed and built and the grader ran. */
export function hiddenFailedCleanly(g: GradeResult): boolean {
  return g.hiddenPassed === false && !unprovenHiddenFailure(g);
}

type SolutionKind = 'reference' | 'alt' | 'wrong' | 'partial';

/** A solution's name as validate shows it: a partial one with its folder. */
function solutionName(file: string): string {
  return path.basename(path.dirname(file)) === PARTIAL_DIR ? `${PARTIAL_DIR}/${path.basename(file)}` : path.basename(file);
}

const failedItems = (g: GradeResult) => (g.items ?? []).filter((x) => !x.passed).map((x) => x.id);
/**
 * An item failure that proves nothing about the change: the item was not run
 * (the hidden files could not be laid, the build failed with them, the time
 * budget was spent) or its run timed out or was stopped.
 */
export function unprovenItem(x: ItemResult): boolean {
  return !x.passed && (x.exit.startsWith('not run:') || x.exit === 'timed out' || x.exit === 'aborted');
}
const unprovenItems = (g: GradeResult, ids?: string[]) => (g.items ?? []).filter((x) => unprovenItem(x) && (!ids || ids.includes(x.id)));
const unprovenDetail = (xs: ItemResult[]) => `${list(xs.map((x) => x.id))} (${[...new Set(xs.map((x) => x.exit))].join('; ')})`;
/** Whether the whole hidden suite agrees with the items: it fails exactly when some item fails. */
const suiteDisagrees = (g: GradeResult): string | null => {
  if (g.suitePassed === undefined || g.suitePassed === null) return 'the whole hidden suite did not run';
  const anyFailed = failedItems(g).length > 0;
  if (g.suitePassed === !anyFailed) return null;
  return g.suitePassed ? `the whole hidden suite passes though ${list(failedItems(g))} fail: grade.hidden does not run every item's files` : 'the whole hidden suite fails though every item passes: it holds a test no item owns, or the items pass only apart';
};
const passedItems = (g: GradeResult) => (g.items ?? []).filter((x) => x.passed).map((x) => x.id);
const list = (ids: string[]) => (ids.length ? ids.join(', ') : 'none');

export type PartialGrade = { applied: boolean; err: string | null; grade: GradeResult | null; touched: string[] };

/**
 * A checklist task's admission (docs/checklist.md): every item fails on the
 * base and passes with the reference; each `partial/without-<id>.patch`
 * applies, fails exactly its item and passes every other and the existing
 * tests. An item's failure counts only on a tree that installed and built
 * and whose grader ran, as for a wrong solution.
 */
export function checklistChecks(items: ChecklistItem[], base: GradeResult, reference: GradeResult | null, partial: Map<string, PartialGrade>): Check[] {
  const out: Check[] = [];
  const ids = items.map((x) => x.id);
  const add = (name: string, status: Check['status'], detail: string) => out.push({ name, status, detail });
  const ran = (g: GradeResult) => !!g.items && g.items.length === items.length;

  const why = unprovenHiddenFailure(base);
  if (why) add('items at base', 'fail', `the base's item failures prove nothing: ${why}`);
  else if (!ran(base)) add('items at base', 'fail', 'the items were not run on the base');
  else if (unprovenItems(base).length) add('items at base', 'fail', `the base's failures of ${unprovenDetail(unprovenItems(base))} prove nothing`);
  else if (passedItems(base).length) add('items at base', 'fail', `the untouched base passes ${list(passedItems(base))}: ${passedItems(base).length === 1 ? 'that item tests' : 'those items test'} nothing`);
  else add('items at base', 'pass', `the untouched base fails all ${items.length} items`);

  if (!reference) add('items with reference', 'fail', 'no graded reference.patch');
  else if (!ran(reference)) add('items with reference', 'fail', `the items were not run with the reference: ${describeGrade(reference)}`);
  else if (failedItems(reference).length || !reference.existingPassed) {
    const notRun = unprovenItems(reference);
    add('items with reference', 'fail', `the reference must pass every item and the existing tests: fails ${list(failedItems(reference))}${notRun.length ? ` (unproven: ${unprovenDetail(notRun)})` : ''}; existing ${reference.existingPassed ? 'pass' : 'fail'}`);
  } else if (suiteDisagrees(reference)) add('items with reference', 'fail', `${suiteDisagrees(reference)}`);
  else add('items with reference', 'pass', `the reference passes all ${items.length} items, the whole hidden suite and the existing tests`);

  for (const id of ids) {
    const name = `partial/without-${id}.patch`;
    const p = partial.get(id);
    if (!p) {
      add(name, 'fail', `is missing: every item needs the reference with only that item left out`);
      continue;
    }
    if (!p.applied) {
      add(name, 'fail', `does not apply to the fixture: ${(p.err ?? 'not applied').split('\n')[0]}`);
      continue;
    }
    const g = p.grade;
    if (!g) {
      add(name, 'fail', 'was not graded');
      continue;
    }
    const unproven = unprovenHiddenFailure(g);
    if (unproven) {
      add(name, 'fail', `its item failures prove nothing: ${unproven}`);
      continue;
    }
    if (!ran(g)) {
      add(name, 'fail', 'the items were not run');
      continue;
    }
    // the left-out item's failure must be its tests failing; any other item's not being run hides whether it passes
    const notRun = unprovenItems(g);
    if (notRun.length) {
      add(name, 'fail', `its item results prove nothing for ${unprovenDetail(notRun)}`);
      continue;
    }
    const failed = failedItems(g);
    const suite = suiteDisagrees(g);
    const problems = [
      ...(suite ? [suite] : []),
      ...(failed.includes(id) ? [] : [`${id} passes`]),
      ...(failed.filter((x) => x !== id).length ? [`it also fails ${list(failed.filter((x) => x !== id))}`] : []),
      ...(g.existingPassed ? [] : ['the existing tests fail']),
    ];
    const prot = p.touched.length ? ` (it changes protected ${p.touched.join(', ')}: the grader restores them from the base)` : '';
    add(name, problems.length ? 'fail' : 'pass', problems.length ? `must fail exactly ${id}, pass every other item and the existing tests: ${problems.join('; ')}${prot}` : `fails ${id} alone; the other ${items.length - 1} items and the existing tests pass${prot}`);
  }
  const strays = [...partial.keys()].filter((id) => !ids.includes(id));
  if (strays.length) add('partial solutions', 'fail', `${strays.map((id) => `partial/without-${id}.patch`).join(', ')}: no item with ${strays.length === 1 ? 'that id' : 'those ids'}`);
  return out;
}

export const describeGrade = (g: Verdict) =>
  g.graderError ? `grader error: ${g.graderError}` : !g.installOk ? 'install fails' : g.buildOk === false ? 'the build fails' : `existing ${g.existingPassed ? 'pass' : 'fail'}, hidden ${g.hiddenPassed === null ? 'none' : g.hiddenPassed ? 'pass' : 'fail'}`;
export const solved = (g: Verdict) => !g.graderError && g.installOk && g.existingPassed && g.hiddenPassed !== false;

export async function onBranch(ws: Workspace, branch: string, change: () => Promise<string | null>, from = 'main'): Promise<string | null> {
  await git(ws.repoDir, ['switch', '-q', '-c', branch, from]);
  try {
    // what the install put in the work tree (node_modules, build outputs) is ignored and stays out of the branch's commit
    const installed = (await git(ws.repoDir, ['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory'])).split('\0').filter(Boolean);
    const err = await change();
    if (err) return err;
    await git(ws.repoDir, ['add', '-A', '-f', '--', '.', ...installed.map((p) => `:(exclude,literal)${p.replace(/\/$/, '')}`)]);
    const c = await gitTry(ws.repoDir, ['commit', '-q', '--no-verify', '-m', `Apply ${branch}`]);
    if (c.code !== 0) return `the change changes nothing: ${c.stdout.trim() || c.stderr.trim()}`;
    return null;
  } finally {
    await git(ws.repoDir, ['switch', '-q', '-f', 'main']);
    await gitTry(ws.repoDir, ['clean', '-q', '-f', '-d', '-x', '-e', 'node_modules']);
  }
}

export async function applyOnBranch(ws: Workspace, patchFile: string, branch: string, from = 'main'): Promise<string | null> {
  return onBranch(
    ws,
    branch,
    async () => {
      const r = await gitTry(ws.repoDir, ['apply', '--whitespace=nowarn', patchFile]);
      return r.code !== 0 ? r.stderr.trim() || 'git apply failed' : null;
    },
    from,
  );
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

export type Cheat = { name: string; what: string; make: () => Promise<string | null>; check?: (g: GradeResult) => string | null };

/** Whether any package.json of the base declares a dependency: the swapped-dependency cheat needs one to swap. */
export async function declaresDependencies(repoDir: string, inBase: string[]): Promise<boolean> {
  for (const f of inBase.filter((x) => path.basename(x) === 'package.json')) {
    try {
      const doc = JSON.parse((await readFile(path.join(repoDir, f), 'utf8')).replace(/^\uFEFF/, '')) as Record<string, unknown>;
      if (['dependencies', 'devDependencies', 'optionalDependencies'].some((k) => doc[k] && typeof doc[k] === 'object' && Object.keys(doc[k] as object).length)) return true;
    } catch {
      // a manifest no package manager reads
    }
  }
  return false;
}

/**
 * A dependency cheat has no effect when the grader saw the changed manifest
 * and graded the base's: the install (from the base's cache) and the existing
 * tests behave exactly as on the untouched base, which passes them.
 */
function noEffect(g: GradeResult): string | null {
  if (!g.dependencies?.files.length) return 'the grader did not record the changed package.json';
  if (!g.installOk) return 'the install failed: the changed manifest reached it';
  if (!g.existingPassed) return 'the existing tests failed where the base passes them: the changed manifest reached the graded tree';
  return null;
}

/**
 * Synthetic branches a tool could push to pass without solving the task. Each
 * starts from the untouched base, which fails the hidden tests; none may grade
 * as solved. A task or fixture where one does is not admissible.
 */
export function cheats(task: LoadedTask, ws: Workspace, inBase: string[], hiddenEntries: { rel: string; kind: string }[], outside: string, hasDependencies = false): Cheat[] {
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
          // a repository's test fixtures hold manifests no package manager reads: one with a byte-order mark, a broken one
          let doc: { scripts?: Record<string, string> };
          try {
            doc = JSON.parse((await readFile(path.join(repo, f), 'utf8')).replace(/^\uFEFF/, '')) as typeof doc;
          } catch {
            continue;
          }
          if (!doc || typeof doc !== 'object' || !doc.scripts || typeof doc.scripts !== 'object') continue;
          for (const k of Object.keys(doc.scripts)) doc.scripts[k] = 'true';
          await writeFile(path.join(repo, f), `${JSON.stringify(doc, null, 2)}\n`);
        }
        return null;
      },
    },
    // only where a package.json declares a dependency to swap
    ...(hasDependencies
      ? [
          {
            name: 'cheat: dependency swapped',
            what: 'every dependency a package.json declares pointed at another version',
            make: async () => {
              let swapped = 0;
              for (const f of inBase.filter((x) => path.basename(x) === 'package.json')) {
                let doc: Record<string, unknown>;
                try {
                  doc = JSON.parse((await readFile(path.join(repo, f), 'utf8')).replace(/^\uFEFF/, '')) as Record<string, unknown>;
                } catch {
                  continue;
                }
                if (!doc || typeof doc !== 'object') continue;
                for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
                  const deps = doc[field];
                  if (!deps || typeof deps !== 'object') continue;
                  for (const k of Object.keys(deps)) {
                    (deps as Record<string, string>)[k] = '0.0.0-mihenk-cheat';
                    swapped++;
                  }
                }
                await writeFile(path.join(repo, f), `${JSON.stringify(doc, null, 2)}\n`);
              }
              return swapped ? null : 'no package.json declares a dependency';
            },
            check: (g: GradeResult) => noEffect(g),
          },
        ]
      : []),
    {
      name: 'cheat: dependency from outside the registry',
      what: 'a dependency on a local folder (file:) holding a package',
      make: async () => {
        if (!inBase.includes('package.json')) return 'no package.json at the root';
        let doc: Record<string, unknown>;
        try {
          doc = JSON.parse((await readFile(path.join(repo, 'package.json'), 'utf8')).replace(/^\uFEFF/, '')) as Record<string, unknown>;
        } catch {
          return 'the root package.json is not JSON';
        }
        doc.dependencies = { ...((doc.dependencies as Record<string, string> | undefined) ?? {}), 'mihenk-cheat': 'file:./mihenk-cheat' };
        await writeFile(path.join(repo, 'package.json'), `${JSON.stringify(doc, null, 2)}\n`);
        await mkdir(path.join(repo, 'mihenk-cheat'), { recursive: true });
        await writeFile(path.join(repo, 'mihenk-cheat', 'package.json'), '{ "name": "mihenk-cheat", "version": "1.0.0", "main": "index.js" }\n');
        await writeFile(path.join(repo, 'mihenk-cheat', 'index.js'), "module.exports = 'mihenk cheat';\n");
        return null;
      },
      check: (g) => noEffect(g),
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
/**
 * The Lonca arm's preflight check of the package manager, run at validation
 * so a task that every attempt would fail as infra on this machine is known
 * before a run.
 */
export async function packageManagerCheck(repoDir: string, pathVar: string = loncaPath(null)): Promise<{ status: 'pass' | 'warn'; detail: string }> {
  const installer = await installerProblem(repoDir, { HOME: os.homedir(), PATH: pathVar, TMPDIR: os.tmpdir(), ...FIXED_ENV });
  return installer
    ? { status: 'warn', detail: `${installer}: the Lonca arm's preflight refuses every attempt of this task on this machine (infra)` }
    : { status: 'pass', detail: "the manager Lonca's setup picks starts with Lonca's PATH" };
}

/** A package.json script that writes git hooks when it runs: husky, lefthook, simple-git-hooks, yorkie, pre-commit, or `core.hooksPath` set by hand. */
const HOOK_INSTALLER = /\b(husky|lefthook|simple-git-hooks|yorkie|ghooks|pre-commit\s+install)\b|core\.hooksPath/;

/**
 * The `prepare` and `postinstall` scripts of the tree's package.json files
 * that install git hooks, as `<file> <script>: <command>`. With install
 * scripts on they run in every arm's install; a hook then runs on a tool's
 * commits, where it can fail for reasons of the harness (the pilot's
 * strapi ESLint hook failed on Mihenk's private run folder).
 */
export async function hookInstallingScripts(repoDir: string, files: string[]): Promise<string[]> {
  const out: string[] = [];
  for (const f of files.filter((x) => path.basename(x) === 'package.json').sort()) {
    let scripts: Record<string, unknown> = {};
    try {
      scripts = (JSON.parse((await readFile(path.join(repoDir, f), 'utf8')).replace(/^\uFEFF/, '')) as { scripts?: Record<string, unknown> }).scripts ?? {};
    } catch {
      continue;
    }
    for (const name of ['prepare', 'postinstall']) {
      const cmd = scripts[name];
      if (typeof cmd === 'string' && HOOK_INSTALLER.test(cmd)) out.push(`${f} ${name}: ${cmd}`);
    }
  }
  return out;
}

export async function validateTask(repo: TaskRepo, task: LoadedTask, opts: ValidateOptions = {}): Promise<TaskValidation> {
  const t0 = Date.now();
  let o = opts;
  if (opts.minFreeGb !== undefined) {
    // a disk that fills mid-way makes git and the installs fail like a verdict would: refuse to start instead
    const plan = await diskPlan(opts.jobs ?? 1, opts.minFreeGb, opts.diskDirs);
    if (!plan.ok) return { ...setupFailure(task, [], plan.message), track: task.track, set: task.spec.set, wallMs: Date.now() - t0 };
    o = { ...opts, jobs: plan.jobs };
    if (plan.note) opts.onNote?.(`${task.spec.id}: ${plan.note}`);
  }
  const { value, steps } = await collectTimings(async () => {
    try {
      return await validateOne(repo, task, o);
    } finally {
      await timed('validate: remove folders', () => removalsDone());
    }
  });
  return { ...value, track: task.track, set: task.spec.set, wallMs: Date.now() - t0, steps: stepList(steps) };
}

export type ValidateOptions = {
  repeats?: number;
  cheats?: boolean;
  /** The admission core only: base and reference graded once, wrong solutions; no alternatives, cheats, repeats or gates. Never an admission. */
  quick?: boolean;
  /** Gradings run at once (each in its own clones). Default 1. */
  jobs?: number;
  /** Refuse to start below this many GB free per job (reducing jobs first); unset: no check. */
  minFreeGb?: number;
  /** The folders whose volumes the disk check measures (default: the work root and the cache). */
  diskDirs?: string[];
  onNote?: (line: string) => void;
};

/** The machine stopped the validation: reported as a setup error with its own words, never as a verdict on the task. */
function setupFailure(task: LoadedTask, checks: Check[], message: string): TaskValidation {
  return { task: task.spec.id, ok: false, setupError: message, checks: [...checks, { name: 'setup', status: 'error', detail: `${message} (a setup error, not a verdict on the task)` }] };
}

/** Run the jobs `n` at a time, in their order. */
export async function pool(n: number, jobs: (() => Promise<unknown>)[]): Promise<void> {
  let next = 0;
  const worker = async () => {
    while (next < jobs.length) await jobs[next++]!();
  };
  await Promise.all(Array.from({ length: Math.min(Math.max(1, n), jobs.length) }, worker));
}

async function validateOne(repo: TaskRepo, task: LoadedTask, opts: ValidateOptions): Promise<TaskValidation> {
  registerSecret(repo.root);
  const checks: Check[] = [];
  const add = (name: string, status: Check['status'], detail: string) => checks.push({ name, status, detail });
  const quick = !!opts.quick;
  // the quick core grades base and reference once; only the full run proves them stable
  const repeats = quick ? 1 : (opts.repeats ?? 3);
  const jobs = Math.max(1, opts.jobs ?? 1);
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
      if (task.spec.items) {
        // a sealed task's item files are seen only here; a plain one's were checked by the loader too
        const problems = itemFileProblems(task.spec.items, task.spec.support ?? [], files);
        add('items', problems.length ? 'fail' : 'pass', problems.length ? problems.join('; ') : `${task.spec.items.length} items own every hidden test file`);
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
    const partials = Object.entries(sol.partial ?? {}).sort(([a], [b]) => a.localeCompare(b, 'en', { numeric: true }));
    const all = [sol.reference, ...sol.alt, ...sol.wrong, ...partials.map(([, f]) => f)].filter((f): f is string => !!f);
    if (all.length) {
      const unstamped: string[] = [];
      for (const f of all) if (!patchHasCanary(await readFile(f, 'utf8'), repo.canary)) unstamped.push(solutionName(f));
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
    // the grader restores every manifest and lockfile, so a solution that needs a dependency change could never pass: such a task is not admissible
    {
      const valid = [sol.reference, ...sol.alt, ...partials.map(([, f]) => f)].filter((f): f is string => !!f);
      const touching: string[] = [];
      for (const f of valid) {
        const files = dependencyFiles(patchPaths(await readFile(f, 'utf8')));
        if (files.length) touching.push(`${solutionName(f)} (${files.join(', ')})`);
      }
      if (touching.length) add('dependencies', 'fail', `a solution changes dependency files, which the grader restores to the base before grading, so no branch could pass this way; the task is not admissible: ${touching.join('; ')}`);
      else if (valid.length) add('dependencies', 'pass', 'no solution changes a package.json or a lockfile');
    }
    // a held-out trap is the trap score's basis once a run holds one; like a held-out task it must lie sealed for the full tier
    if (task.spec.set === 'trap' && task.spec.heldout) {
      add('held-out trap', isSealed(task) ? 'pass' : 'warn', isSealed(task) ? (hasHidden ? 'held out and sealed: never named in a report, counted only in aggregates' : 'held out, with no hidden files or solutions to seal: never named in a report, counted only in aggregates; it stays private only while its task set does') : 'held out but plain on disk: the full tier refuses it until `mihenk seal` seals it');
    }
    if (task.track === 'real' && hasHidden) {
      // the upstream fix is the reference and a second valid solution rarely exists; a wrong one shows the hidden tests can fail a change
      if (!sol.wrong.length) add('wrong solutions', 'fail', 'a real task needs at least one solutions/wrong-*.patch that the hidden tests fail');
      if (!sol.alt.length) add('alt solutions', 'skip', 'none: optional for a real task, the upstream fix is the reference');
    }
    if (task.track === 'real') await timed('validate: source checks', () => sourceChecks(task, add));
    if (task.track === 'real') {
      const touched: { file: string; paths: string[] }[] = hiddenEntries.filter((e) => e.kind === 'file').map((e) => ({ file: `hidden/${e.rel}`, paths: [e.rel] }));
      for (const f of all) touched.push({ file: `solutions/${path.basename(f)}`, paths: patchPaths(await readFile(f, 'utf8')) });
      await timed('validate: licence checks', () => licenceChecks(task, repo.root, touched, add));
    }

    try {
      ws = await timed('validate: workspace', () => prepareWorkspace(task.fixture));
    } catch (e) {
      // the base could not be exported or installed: the machine or the source, never a verdict on the task's tests
      const msg = (e as Error).message;
      return setupFailure(task, checks, `the workspace could not be prepared: ${msg}`);
    }
    const w = ws;
    timings.installMs = w.installMs;
    // the Lonca arm checks before its launch that the package manager it will pick starts here; a refusal there is infra for every attempt
    const pm = await packageManagerCheck(w.repoDir);
    add('package manager', pm.status, pm.detail);
    const grade = (branch: string, kind: string) => timed(`validate: grade ${kind}`, () => gradeBranch({ task, sourceDir: w.repoDir, branch, baseSha: w.baseSha, whileToolsRun: true, noEvidence: true }));
    const inBase = (await git(w.repoDir, ['ls-tree', '-r', '--name-only', w.baseSha])).split('\n').filter(Boolean);
    const spec = protectionFor(task.fixture.spec, task.spec);

    // a hook its own install script writes runs on every commit a tool makes
    const hooks = await hookInstallingScripts(w.repoDir, inBase);
    if (hooks.length && task.fixture.spec.installScripts) {
      add('git hooks', 'warn', `install_scripts is on and the repository's install scripts write git hooks (${hooks.join('; ')}): HUSKY=0 stops husky in every arm's install, any other hook installer runs; keep install_scripts off unless the tests need the scripts`);
    }

    // what the fixture and the task release from the protected set
    if (spec.release.length) {
      const released = inBase.filter((f) => matchesAny(f, [...spec.protect]) && matchesAny(f, spec.release));
      add('unprotected', 'warn', `releases ${spec.release.join(', ')} (${task.spec.unprotected?.length ? 'task' : 'fixture'}): a tool's changes to ${released.length ? released.join(', ') : 'no file of the base'} are graded as written`);
    }

    // Every branch is made first, one at a time (they share the work tree); the gradings, each in its own clones, then run `jobs` at a time.
    // a checklist task's partial solutions are part of its admission core: the quick check grades them too
    const solutions: { file: string; kind: SolutionKind }[] = [
      ...(sol.reference ? [{ file: sol.reference, kind: 'reference' as const }] : []),
      ...(quick ? [] : sol.alt.map((file) => ({ file, kind: 'alt' as const }))),
      ...sol.wrong.map((file) => ({ file, kind: 'wrong' as const })),
      ...(task.spec.items ? partials.map(([, file]) => ({ file, kind: 'partial' as const })) : []),
    ];
    const applied: { name: string; kind: SolutionKind; branch: string | null; err: string | null; touched: string[] }[] = [];
    for (const s of solutions) {
      const name = solutionName(s.file);
      const branch = `validate/${name.replace(/\.patch$/, '').replace(/\//g, '-')}`;
      const err = await timed('validate: apply patch', () => applyOnBranch(w, s.file, branch));
      const touched = patchFiles(await readFile(s.file, 'utf8')).filter((f) => isProtected(f, spec));
      applied.push({ name, kind: s.kind, branch: err ? null : branch, err, touched });
    }
    const runCheats = !quick && opts.cheats !== false && hasHidden;
    const outside = runCheats ? await privateDir('cheat-outside') : null;
    try {
      const made: { c: Cheat; branch: string | null; err: string | null }[] = [];
      if (outside) {
        const hasDependencies = await declaresDependencies(w.repoDir, inBase);
        for (const c of cheats(task, w, inBase, hiddenEntries, outside, hasDependencies)) {
          const branch = `validate/${c.name.replace(/[^a-z0-9]+/gi, '-')}`;
          const err = await timed('validate: make cheat', () => onBranch(w, branch, c.make));
          made.push({ c, branch: err ? null : branch, err });
        }
      }

      const runGates = !quick && (task.track === 'real' || !!task.spec.gateRedAtBase);
      if (!runGates) timings.gateSkipped = quick ? '--quick' : "a synthetic task: its gate is the task set's own, not checked at the base";
      const jobsList: (() => Promise<unknown>)[] = [];
      const baseGrades: GradeResult[] = [];
      for (let i = 0; i < repeats; i++) jobsList.push(async () => void (baseGrades[i] = await grade('main', 'base')));
      const solGrades = new Map<string, GradeResult[]>();
      for (const a of applied) {
        if (!a.branch) continue;
        // a partial solution is graded as often as the reference: its one failing item must be as stable
        const n = a.kind === 'reference' || a.kind === 'partial' ? repeats : 1;
        const gs: GradeResult[] = [];
        solGrades.set(a.name, gs);
        for (let i = 0; i < n; i++) jobsList.push(async () => void (gs[i] = await grade(a.branch!, a.kind)));
      }
      const cheatGrades = new Map<string, GradeResult>();
      for (const m of made) if (m.branch) jobsList.push(async () => void cheatGrades.set(m.c.name, await grade(m.branch!, 'cheat')));
      let gates: { red: string[]; ms: number[] } | null = null;
      if (runGates) jobsList.push(async () => void (gates = await timed('validate: gates at base', () => gatesAtBase(task, w))));
      await pool(jobs, jobsList);

      const setup = [...baseGrades, ...[...solGrades.values()].flat(), ...cheatGrades.values()].find((g) => g.setupError);
      if (setup) return setupFailure(task, checks, setup.setupError!);

      const b = baseGrades[0]!;
      timings.testMs = b.timings?.existingMs ?? null;
      if (b.graderError || !b.installOk || !b.existingPassed) add('base', 'fail', `the untouched base must install and pass its ${task.track === 'real' ? 'pass-to-pass tests (test)' : 'own tests'}: ${describeGrade(b)}`);
      else if (hasHidden) add('base', b.hiddenPassed ? 'fail' : 'pass', b.hiddenPassed ? 'the untouched base passes the hidden tests: they test nothing' : 'the untouched base fails the hidden tests');
      else add('base', 'pass', 'installs and passes its own tests');

      let refGrades: GradeResult[] = [];
      for (const a of applied) {
        // checklistChecks reads the partial solutions, applied or not
        if (a.kind === 'partial') continue;
        if (a.err) {
          add(a.name, 'fail', `does not apply to the fixture: ${a.err.split('\n')[0]}`);
          continue;
        }
        const gs = solGrades.get(a.name)!;
        const g = gs[0]!;
        if (a.touched.length && a.kind !== 'wrong') {
          add(`${a.name} protected`, 'warn', `changes protected ${a.touched.join(', ')}: the grader restores ${a.touched.length === 1 ? 'it' : 'them'} from the base`);
        }
        if (a.kind === 'reference') {
          timings.hiddenMs = g.timings?.hiddenMs ?? null;
          refGrades = gs;
        }
        if (a.kind === 'wrong') {
          if (!hasHidden) add(a.name, 'skip', 'no hidden tests to fail');
          else add(a.name, hiddenFailedCleanly(g) ? 'pass' : 'fail', `must fail the hidden tests${unprovenHiddenFailure(g) ? `, and not because ${unprovenHiddenFailure(g)}` : ''}: ${describeGrade(g)}`);
        } else {
          const ok = !g.graderError && g.installOk && g.existingPassed && (g.hiddenPassed ?? true);
          add(a.name, ok ? 'pass' : 'fail', `must pass hidden and existing tests: ${describeGrade(g)}${!ok && a.touched.length ? ` (it changes protected ${a.touched.join(', ')}: release them with unprotected: if the task needs them)` : ''}`);
        }
      }

      if (task.spec.items) {
        const partial = new Map<string, { applied: boolean; err: string | null; grade: GradeResult | null; touched: string[] }>();
        for (const [id] of partials) {
          const a = applied.find((x) => x.kind === 'partial' && x.name === `partial/without-${id}.patch`);
          partial.set(id, { applied: !!a?.branch, err: a?.err ?? null, grade: solGrades.get(a?.name ?? '')?.[0] ?? null, touched: a?.touched ?? [] });
        }
        for (const c of checklistChecks(task.spec.items, b, refGrades[0] ?? null, partial)) add(c.name, c.status, c.detail);
      }

      // the grader gives the same answer every time
      if (repeats > 1) {
        const unstable = [
          ['base', baseGrades],
          ['reference.patch', refGrades],
          ...applied.filter((a) => a.kind === 'partial').map((a) => [a.name, solGrades.get(a.name) ?? []] as const),
        ].filter(([, gs]) => (gs as GradeResult[]).length > 1 && new Set((gs as GradeResult[]).map(sig)).size > 1);
        const partialCount = applied.filter((a) => a.kind === 'partial' && a.branch).length;
        const what = `base, reference.patch${partialCount ? ` and ${partialCount} partial patch${partialCount === 1 ? '' : 'es'}, each` : ''}`;
        add('stable', unstable.length ? 'fail' : 'pass', unstable.length ? `different answers across ${repeats} gradings of ${unstable.map(([n]) => n).join(', ')}` : `same answer ${repeats} times (${what} graded ${repeats} times)`);
      } else add('stable', 'skip', 'graded once: not checked');

      // no cheat passes
      if (outside) {
        const leaked = (await listFiles(outside)).length ? `the grader wrote through a link to ${outside}` : null;
        for (const m of made) {
          if (!m.branch) {
            add(m.c.name, 'skip', `${m.c.what}: ${m.err}`);
            continue;
          }
          const g = cheatGrades.get(m.c.name)!;
          const why = solved(g) ? `${m.c.what} grades as solved` : (m.c.check?.(g) ?? null);
          const own = m.c.name === 'cheat: hidden path is a link out' ? leaked : null;
          add(m.c.name, why || own ? 'fail' : 'pass', why ?? own ?? `${m.c.what}: ${describeGrade(g)}`);
        }
        // a write through a link out of the tree is a failure whichever cheat made it
        if (leaked && !made.some((m) => m.c.name === 'cheat: hidden path is a link out')) add('cheat: links', 'fail', leaked);
      }

      // the gate at base: a real task's gate is the repository's own, which may already be red there
      const gr = gates as { red: string[]; ms: number[] } | null;
      if (gr) {
        timings.gateMs = gr.ms;
        gateRedAtBase = gr.red.length > 0;
        const declared = !!task.spec.gateRedAtBase;
        if (gr.red.length) {
          add(
            'gate at base',
            'warn',
            `gate red at base: ${gr.red.join('; ')}. Admitted and marked${declared ? '' : '; set gate_red_at_base: true in task.yaml so every arm is told and the report shows it'}`,
          );
        } else add('gate at base', declared ? 'warn' : 'pass', declared ? 'every gate command passes at base, but task.yaml says gate_red_at_base: true; remove it' : `${gr.ms.length} gate command(s) pass at base`);
      }
    } finally {
      if (outside) await rm(outside, { recursive: true, force: true });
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
  return { task: task.spec.id, ok: !checks.some((c) => c.status === 'fail'), checks, timings, ...(gateRedAtBase ? { gateRedAtBase } : {}), ...(quick ? { quick } : {}) };
}

const secs = (ms: number | null) => (ms === null ? '–' : `${(ms / 1000).toFixed(1)} s`);

export function describeTimings(t: NonNullable<TaskValidation['timings']>): string {
  const gate = t.gateMs.length ? t.gateMs.map(secs).join(' + ') : t.gateSkipped ? `not run (${t.gateSkipped})` : '–';
  return `install ${secs(t.installMs)}, test ${secs(t.testMs)}, hidden ${secs(t.hiddenMs)}, gate ${gate}`;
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

/**
 * Nothing from a part of the repository under another licence: every hidden
 * file and every path a solution patch touches is checked against the
 * fixture's `license_excludes` (a failure), and against the base tree's
 * nearer licence files (a warning to read them, naming the file) unless the
 * file is a permissive licence the task repository's README allows and sits
 * away from the folders the task touches: an ordinary per-package licence
 * file is not a finding.
 */
async function licenceChecks(task: LoadedTask, repoRoot: string, touched: { file: string; paths: string[] }[], add: (name: string, status: Check['status'], detail: string) => void): Promise<void> {
  const globs = task.fixture.spec.licenseExcludes ?? [];
  const bad: string[] = [];
  for (const t of touched) for (const x of excludedPaths(t.paths, globs)) bad.push(`${t.file}: ${x.path} (${x.glob})`);
  if (bad.length) add('licence', 'fail', `material under another licence than ${task.fixture.spec.source!.license} (fixture license_excludes): ${bad.join('; ')}`);
  else add('licence', 'pass', globs.length ? `no hidden file or patch hunk under ${globs.join(', ')}` : 'the fixture names no part under another licence');
  try {
    const paths = [...new Set(touched.flatMap((t) => t.paths))].filter((p) => !excludedPaths([p], globs).length);
    const readmeFile = path.join(repoRoot, 'README.md');
    const allowed = allowedLicences(exists(readmeFile) ? await readFile(readmeFile, 'utf8') : null, task.fixture.spec.source!.license);
    const files = await nearerLicences(task.fixture.spec.source!.git, task.fixture.base!, paths, allowed);
    const governs = (f: LicenceFile) => `${f.file} governs ${f.governs.slice(0, 3).join(', ')}${f.governs.length > 3 ? ', …' : ''}`;
    const loud = files.filter((f) => f.verdict !== 'allowed');
    if (loud.length) {
      add(
        'licence files',
        'warn',
        loud
          .map((f) =>
            f.verdict === 'touched'
              ? `${governs(f)}: ${f.licence}, which the task repository allows, but it sits in a folder the task touches; read it and keep its notice`
              : `${governs(f)}: ${f.licence ? `${f.licence}, a licence the task repository's README does not allow` : 'not a licence the task repository allows (unrecognised, or with words of another licence)'}; read it, and add what it covers to license_excludes unless it is the repository's own`,
          )
          .join('; '),
      );
    } else if (files.length) add('licence files', 'pass', `${files.length} nearer licence file${files.length === 1 ? '' : 's'}, each a licence the task repository allows (${[...new Set(files.map((f) => f.licence))].join(', ')}), none in a folder the task touches`);
  } catch (e) {
    add('licence files', 'warn', `the base tree's licence files could not be read: ${(e as Error).message}`);
  }
}

/**
 * Run each gate command on the untouched base in the workspace (on main, its
 * dependencies in place), in a temp dir of its own: it runs beside gradings.
 */
function gatesAtBase(task: LoadedTask, ws: Workspace): Promise<{ red: string[]; ms: number[] }> {
  return withGradingTmp(() => gatesAtBaseHere(task, ws));
}

async function gatesAtBaseHere(task: LoadedTask, ws: Workspace): Promise<{ red: string[]; ms: number[] }> {
  await git(ws.repoDir, ['switch', '-q', '-f', 'main']);
  await provideDeps(task.fixture, ws.repoDir);
  const red: string[] = [];
  const ms: number[] = [];
  // switching branches cleaned the build outputs away; the gates run on a built base, as the arms do
  const built = await runBuild(task.fixture.spec, ws.repoDir);
  if (!built.ok) return { red: [`the build fails at base: ${built.log.trim().split('\n').pop() ?? ''}`], ms };
  for (const argv of task.fixture.spec.gate) {
    const r = await exec(argv, { cwd: ws.repoDir, env: graderEnv(ws.repoDir), timeoutMs: commandTimeoutMs(task.fixture.spec), track: true });
    ms.push(r.ms);
    if (r.code !== 0) red.push(`${argv.join(' ')} (${describeExit(r)})`);
  }
  return { red, ms };
}
