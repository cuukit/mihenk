import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { registerSecret } from '../adapters/env.js';
import { gradeBranch, type GradeResult } from '../grader/grade.js';
import { walkEntries } from '../grader/protect.js';
import { materializeHidden, materializeSolutions, patchHasCanary, type SolutionFiles } from '../tasks/seal.js';
import type { LoadedTask, MergeBatch, TaskRepo } from '../tasks/types.js';
import { listFiles } from '../util/fs.js';
import { git, gitTry } from '../util/git.js';
import { privateDir, removalsDone } from '../util/private.js';
import { applyOnBranch, cheats, describeGrade, onBranch, pool, solved, type Check } from '../validate.js';
import { prepareWorkspace, type Workspace } from '../workspace/prepare.js';

/*
 * `mihenk validate --merge-batch <name>`: the admission rules of a merge
 * batch (docs/merge-batch.md, "The tasks"), each checked on branches built
 * from the references in one clone of the base and graded by the per-task
 * grader, one task's hidden tests at a time.
 */

/** The admission rules, in the doc's order and words. */
export const MERGE_RULE_NAMES: Record<number, string> = {
  1: "at the base, every task's hidden tests fail",
  2: "with the whole reference stack applied, every task's hidden tests pass and the repository's own tests pass",
  3: "with the stack applied but task k's reference left out (and the tasks that need k), task k's hidden tests fail",
  4: 'every declared conflicts pair really collides',
  5: 'every declared needs edge is real',
  6: "each task's wrong solutions, applied in place of its reference in the stack, fail that task's hidden tests",
  7: 'the cheating checks of the ordinary validation',
};

export type MergeRuleResult = { rule: number; name: string; ok: boolean; checks: Check[] };
export type MergeValidation = { mergeBatch: string; ok: boolean; rules: MergeRuleResult[]; setupError?: string; wallMs?: number };

export type MergeValidateOptions = {
  /** Gradings run at once. Default 1. */
  jobs?: number;
  /** Only these rules (a test of one rule); default all seven. Never an admission when narrowed. */
  rules?: number[];
  onNote?: (line: string) => void;
};

/** Every task `k` needs, directly or through another, in the batch's order. */
export function needsOf(mb: Pick<MergeBatch, 'tasks' | 'needs'>, k: string): string[] {
  const seen = new Set<string>();
  const visit = (x: string) => {
    for (const d of mb.needs[x] ?? []) {
      if (seen.has(d)) continue;
      seen.add(d);
      visit(d);
    }
  };
  visit(k);
  return mb.tasks.filter((t) => seen.has(t));
}

/** Every task that needs `k`, directly or through another. */
export function dependentsOf(mb: Pick<MergeBatch, 'tasks' | 'needs'>, k: string): string[] {
  return mb.tasks.filter((t) => t !== k && needsOf(mb, t).includes(k));
}

type Built = { branch: string | null; dropped: string[]; failedAt?: string };

export async function validateMergeBatch(repo: TaskRepo, mb: MergeBatch, opts: MergeValidateOptions = {}): Promise<MergeValidation> {
  const t0 = Date.now();
  try {
    return { ...(await validateOne(repo, mb, opts)), wallMs: Date.now() - t0 };
  } finally {
    await removalsDone();
  }
}

async function validateOne(repo: TaskRepo, mb: MergeBatch, opts: MergeValidateOptions): Promise<MergeValidation> {
  registerSecret(repo.root);
  const wanted = new Set(opts.rules ?? [1, 2, 3, 4, 5, 6, 7]);
  const jobs = Math.max(1, opts.jobs ?? 1);
  const tasks = mb.tasks.map((id) => repo.tasks.get(id)!);
  const results = new Map<number, Check[]>();
  const add = (rule: number, name: string, status: Check['status'], detail: string) => {
    if (!results.has(rule)) results.set(rule, []);
    results.get(rule)!.push({ name, status, detail });
  };
  const sols = new Map<string, SolutionFiles>();
  const outsides: string[] = [];
  let ws: Workspace | undefined;
  const done = (setupError?: string): MergeValidation => {
    const rules = [...wanted].sort((a, b) => a - b).map((rule) => {
      const checks = results.get(rule) ?? [];
      return { rule, name: MERGE_RULE_NAMES[rule]!, ok: !checks.some((c) => c.status === 'fail' || c.status === 'error'), checks };
    });
    return { mergeBatch: mb.name, ok: !setupError && rules.every((r) => r.ok), rules, ...(setupError ? { setupError } : {}) };
  };
  try {
    for (const t of tasks) sols.set(t.spec.id, await materializeSolutions(t));
    for (const t of tasks) if (!sols.get(t.spec.id)!.reference) add(2, t.spec.id, 'fail', 'solutions/reference.patch is missing: the stack has a gap');
    try {
      ws = await prepareWorkspace(tasks[0]!.fixture);
    } catch (e) {
      return done(`the workspace could not be prepared: ${(e as Error).message}`);
    }
    const w = ws;
    const grade = (task: LoadedTask, branch: string) => gradeBranch({ task, sourceDir: w.repoDir, branch, baseSha: w.baseSha, whileToolsRun: true, noEvidence: true });

    // The stack, one commit per reference, in the batch's order: stack/<k> holds the first k+1.
    const stack: string[] = [];
    const commitOf = new Map<string, string>();
    let from = 'main';
    for (const t of tasks) {
      const ref = sols.get(t.spec.id)!.reference;
      if (!ref) break;
      const branch = `mb/stack-${stack.length + 1}`;
      const err = await applyOnBranch(w, ref, branch, from);
      if (err) {
        add(2, t.spec.id, 'fail', `its reference does not apply on the base plus the references before it: ${err.split('\n')[0]}`);
        break;
      }
      stack.push(branch);
      commitOf.set(t.spec.id, (await git(w.repoDir, ['rev-parse', branch])).trim());
      from = branch;
    }
    const whole = stack.length === tasks.length ? stack.at(-1)! : null;

    /** A branch from the base with these tasks' stack commits picked in the batch's order; a task that does not apply is left out (`dropped`) unless it is `must`. */
    let n = 0;
    const rebuild = async (ids: string[], must: string[] = []): Promise<Built> => {
      const branch = `mb/rebuild-${++n}`;
      await git(w.repoDir, ['switch', '-q', '-c', branch, 'main']);
      const dropped: string[] = [];
      try {
        for (const id of mb.tasks.filter((x) => ids.includes(x))) {
          const c = commitOf.get(id);
          if (!c) return { branch: null, dropped, failedAt: id };
          const r = await gitTry(w.repoDir, ['cherry-pick', '--allow-empty', c]);
          if (r.code === 0) continue;
          await gitTry(w.repoDir, ['cherry-pick', '--abort']);
          if (must.includes(id)) return { branch: null, dropped, failedAt: id };
          dropped.push(id);
        }
        return { branch, dropped };
      } finally {
        await git(w.repoDir, ['switch', '-q', '-f', 'main']);
        await gitTry(w.repoDir, ['clean', '-q', '-f', '-d', '-x', '-e', 'node_modules']);
      }
    };

    // Every grading is queued with what to check, then run `jobs` at a time.
    const queue: { task: LoadedTask; branch: string; then: (g: GradeResult) => void }[] = [];
    const later = (task: LoadedTask, branch: string, then: (g: GradeResult) => void) => queue.push({ task, branch, then });

    if (wanted.has(1)) {
      for (const t of tasks) later(t, 'main', (g) => add(1, t.spec.id, g.graderError ? 'error' : g.hiddenPassed === false ? 'pass' : 'fail', g.hiddenPassed === false ? 'the base fails its hidden tests' : `the base passes its hidden tests: they test nothing (${describeGrade(g)})`));
    }
    if (wanted.has(2) && whole) {
      for (const t of tasks) later(t, whole, (g) => add(2, t.spec.id, solved(g) ? 'pass' : g.graderError ? 'error' : 'fail', `on the whole stack: ${describeGrade(g)}`));
    }
    if (whole) {
      for (const t of tasks) {
        const k = t.spec.id;
        if (wanted.has(3)) {
          const out = [k, ...dependentsOf(mb, k)];
          const b = await rebuild(mb.tasks.filter((x) => !out.includes(x)));
          const note = `left out: ${out.join(', ')}${b.dropped.length ? `; also left out, as they do not apply without it: ${b.dropped.join(', ')}` : ''}`;
          if (!b.branch) add(3, k, 'error', `the stack without ${k} could not be built (${b.failedAt})`);
          else later(t, b.branch, (g) => add(3, k, g.graderError ? 'error' : g.hiddenPassed === false ? 'pass' : 'fail', `${g.hiddenPassed === false ? 'its hidden tests fail' : 'its hidden tests pass'} without its reference (${note})`));
        }
        if (wanted.has(5)) {
          for (const d of mb.needs[k] ?? []) {
            // k alone on the base: its reference without anything it needs
            const b = await rebuild([k], [k]);
            if (!b.branch) {
              add(5, `${k} needs ${d}`, 'pass', `${k}'s reference does not even apply on the base without what it needs`);
              continue;
            }
            later(t, b.branch, (g) => add(5, `${k} needs ${d}`, g.graderError ? 'error' : g.hiddenPassed === false ? 'pass' : 'fail', g.hiddenPassed === false ? `${k}'s hidden tests fail on the base plus its reference alone` : `${k}'s hidden tests pass without ${d}: the dependency is not real`));
          }
        }
        if (wanted.has(6)) {
          const sol = sols.get(k)!;
          if (!sol.wrong.length) add(6, k, 'warn', 'no solutions/wrong-*.patch: nothing shows its hidden tests can fail a change');
          const before = stack[tasks.indexOf(t) - 1] ?? 'main';
          for (const f of sol.wrong) {
            const branch = `mb/wrong-${k}-${path.basename(f, '.patch')}`;
            const err = await applyOnBranch(w, f, branch, before);
            if (err) {
              add(6, `${k} ${path.basename(f)}`, 'fail', `does not apply where its reference does (the stack before ${k}): ${err.split('\n')[0]}`);
              continue;
            }
            later(t, branch, (g) => add(6, `${k} ${path.basename(f)}`, g.graderError ? 'error' : g.hiddenPassed === false ? 'pass' : 'fail', `in place of the reference: ${describeGrade(g)}`));
          }
        }
      }
      if (wanted.has(4)) {
        for (const [a, b] of mb.conflicts) {
          const name = `${a} × ${b}`;
          const ra = await rebuild([...needsOf(mb, a), a], [...needsOf(mb, a), a]);
          const rb = await rebuild([...needsOf(mb, b), b], [...needsOf(mb, b), b]);
          if (!ra.branch || !rb.branch) {
            // a reference that applies only on top of the other's is proven to touch what the other changed
            const [lone, other] = !ra.branch ? [a, b] : [b, a];
            const on = await rebuild([...needsOf(mb, other), other, ...needsOf(mb, lone), lone], [lone]);
            add(4, name, on.branch ? 'pass' : 'fail', on.branch ? `${lone}'s reference does not apply on the base without ${other}'s: they collide` : `${lone}'s reference cannot be rebuilt on the base, with or without ${other}`);
            continue;
          }
          await git(w.repoDir, ['switch', '-q', ra.branch]);
          const m = await gitTry(w.repoDir, ['merge', '--no-ff', '--no-commit', rb.branch]);
          await gitTry(w.repoDir, ['merge', '--abort']);
          await git(w.repoDir, ['switch', '-q', '-f', 'main']);
          add(4, name, m.code !== 0 ? 'pass' : 'fail', m.code !== 0 ? 'rebuilt alone on the base, the two do not merge' : 'rebuilt alone on the base, the two merge cleanly: they do not collide');
        }
      }
    } else {
      for (const r of [3, 4, 5, 6]) if (wanted.has(r)) add(r, 'stack', 'error', 'the reference stack could not be built (rule 2)');
    }

    if (wanted.has(7)) await cheatChecks(repo, tasks, w, later, (name, status, detail) => add(7, name, status, detail), sols, outsides);

    const grades = new Map<number, GradeResult>();
    await pool(jobs, queue.map((q, i) => async () => void grades.set(i, await grade(q.task, q.branch))));
    const setup = [...grades.values()].find((g) => g.setupError);
    if (setup) return done(setup.setupError);
    for (const [i, q] of queue.entries()) q.then(grades.get(i)!);
    // a write through a link out of the tree is a failure whichever cheat made it
    for (const o of outsides) if ((await listFiles(o)).length) add(7, 'cheat: links', 'fail', `the grader wrote through a link to ${o}`);
    return done();
  } finally {
    for (const o of outsides) await rm(o, { recursive: true, force: true });
    await ws?.cleanup();
    for (const s of sols.values()) await s.cleanup();
  }
}

/** Rule 7: the canaries, and the cheats of the ordinary validation, each from the untouched base, for every task. */
async function cheatChecks(
  repo: TaskRepo,
  tasks: LoadedTask[],
  w: Workspace,
  later: (task: LoadedTask, branch: string, then: (g: GradeResult) => void) => void,
  add: (name: string, status: Check['status'], detail: string) => void,
  sols: Map<string, SolutionFiles>,
  outsides: string[],
): Promise<void> {
  const inBase = (await git(w.repoDir, ['ls-tree', '-r', '--name-only', w.baseSha])).split('\n').filter(Boolean);
  for (const t of tasks) {
    const id = t.spec.id;
    if (t.issue.includes(repo.canary)) add(`${id} issue`, 'fail', 'issue.md contains the canary: the tool would see it');
    let entries: { rel: string; kind: string }[] = [];
    if (t.hidden.kind !== 'none') {
      const h = await materializeHidden(t.hidden);
      try {
        entries = (await walkEntries(h.dir)).filter((e) => e.kind === 'file' || e.kind === 'dir');
        const exempt = new Set(t.spec.canaryExempt ?? []);
        const files = await listFiles(h.dir);
        const missing: string[] = [];
        for (const f of files) if (!exempt.has(f) && !(await readFile(path.join(h.dir, f))).includes(repo.canary)) missing.push(f);
        add(`${id} canary`, missing.length || !files.length ? 'fail' : 'pass', missing.length ? `no canary in ${missing.join(', ')}` : files.length ? `in all ${files.length} hidden files` : 'hidden/ holds no files');
      } finally {
        await h.cleanup();
      }
    }
    const sol = sols.get(id)!;
    const all = [sol.reference, ...sol.alt, ...sol.wrong].filter((f): f is string => !!f);
    const unstamped: string[] = [];
    for (const f of all) if (!patchHasCanary(await readFile(f, 'utf8'), repo.canary)) unstamped.push(path.basename(f));
    if (all.length) add(`${id} solutions canary`, unstamped.length ? 'fail' : 'pass', unstamped.length ? `solution patches lack the canary header (\`mihenk stamp\`): ${unstamped.join(', ')}` : `in all ${all.length} solution patches`);
    if (!t.spec.grade) continue;
    // the link-out cheat's target is checked after the gradings, then removed
    const outside = await privateDir('cheat-outside');
    outsides.push(outside);
    for (const c of cheats(t, w, inBase, entries, outside)) {
      const branch = `mb/cheat-${id}-${c.name.replace(/[^a-z0-9]+/gi, '-')}`;
      const err = await onBranch(w, branch, c.make);
      if (err) {
        add(`${id} ${c.name}`, 'skip', `${c.what}: ${err}`);
        continue;
      }
      later(t, branch, (g) => {
        const why = solved(g) ? `${c.what} grades as solved` : (c.check?.(g) ?? null);
        add(`${id} ${c.name}`, why ? 'fail' : 'pass', why ?? `${c.what}: ${describeGrade(g)}`);
      });
    }
  }
}
