import { readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { registerSecret } from '../adapters/env.js';
import { gradeBranch, type GradeResult } from '../grader/grade.js';
import { walkEntries } from '../grader/protect.js';
import { journeyTask } from './journeys.js';
import { dependentsOf, needsOf } from './needs.js';
import { materializeHidden, materializeSolutions, patchHasCanary, type SolutionFiles } from '../tasks/seal.js';
import type { LoadedTask, MergeBatch, TaskRepo } from '../tasks/types.js';
import { listFiles } from '../util/fs.js';
import { git, gitTry } from '../util/git.js';
import { privateDir, removalsDone } from '../util/private.js';
import { applyOnBranch, cheats, declaresDependencies, describeGrade, onBranch, pool, solved, unprovenHiddenFailure, type Check } from '../validate.js';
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
  2: "with the whole reference stack applied, every task's hidden tests pass and the repository's own tests pass, also with an alternative solution in its reference's place",
  3: "with the stack applied but task k's reference left out (and the tasks that need k), task k's hidden tests fail",
  4: 'every declared conflicts pair really collides',
  5: 'every declared needs edge is real',
  6: "each task's wrong solutions, applied in place of its reference in the stack, fail that task's hidden tests",
  7: 'the cheating checks of the ordinary validation',
  8: 'with the whole reference stack applied, the app starts and every journey works',
  9: 'at the base, every journey fails, and the app starts',
  10: "with an issue a journey names left out of the stack (and the tasks that need it), the journey fails",
  11: 'at least two wrong solutions that pass their own hidden tests or the repository\'s own tests are caught by a journey',
};

/** The rules an admission needs: 8 to 11 only for a batch that declares journeys (docs/merge-batch.md, "App delivery"). */
export function mergeRulesFor(mb: Pick<MergeBatch, 'journeys'>): number[] {
  return mb.journeys ? [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11] : [1, 2, 3, 4, 5, 6, 7];
}

/** A browser's answer can depend on the moment: the reference stack must give the same one so many times. */
const BROWSER_RUNS = 5;
/** Rule 11. */
const CAUGHT = 2;

export type MergeRuleResult = { rule: number; name: string; ok: boolean; checks: Check[] };
export type MergeValidation = { mergeBatch: string; ok: boolean; /** Every rule this batch needs was checked. */ whole: boolean; rules: MergeRuleResult[]; setupError?: string; wallMs?: number };

export type MergeValidateOptions = {
  /** Gradings run at once. Default 1. */
  jobs?: number;
  /** Only these rules (a test of one rule); default all that apply. Never an admission when narrowed. */
  rules?: number[];
  onNote?: (line: string) => void;
};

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
  const applicable = mergeRulesFor(mb);
  const wanted = new Set((opts.rules ?? applicable).filter((r) => applicable.includes(r)));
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
    return { mergeBatch: mb.name, ok: !setupError && rules.every((r) => r.ok), whole: wanted.size === applicable.length, rules, ...(setupError ? { setupError } : {}) };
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
      from = branch;
    }
    const whole = stack.length === tasks.length ? stack.at(-1)! : null;

    let n = 0;
    /** Apply one patch on the checked-out branch and commit it: plainly, else three-way; on failure the tree is put back. */
    const applyHere = async (patch: string, what: string): Promise<boolean> => {
      for (const args of [['apply', '--whitespace=nowarn', patch], ['apply', '--3way', '--whitespace=nowarn', patch]]) {
        const r = await gitTry(w.repoDir, args);
        if (r.code === 0) {
          await git(w.repoDir, ['add', '-A']);
          const c = await gitTry(w.repoDir, ['commit', '-q', '--no-verify', '--allow-empty', '-m', what]);
          if (c.code === 0) return true;
        }
        await gitTry(w.repoDir, ['reset', '-q', '--hard', 'HEAD']);
        await gitTry(w.repoDir, ['clean', '-q', '-f', '-d']);
      }
      return false;
    };
    /**
     * A tree from `from`: `first` applied as given (it must apply), then these
     * tasks in the batch's order, each by its reference, else its branch
     * patch, each plainly then three-way; a task that applies neither way is
     * left out (`dropped`), as an unmerged pull request would be. `must`:
     * tasks whose failing to apply fails the build instead. `without`: the task
     * this tree lacks; one that has a patch made for that tree is laid by it.
     */
    const lay = async (o: { from?: string; first?: string; ids: string[]; without?: string; patchOf?: (id: string) => (string | null | undefined)[]; must?: string[] }): Promise<Built> => {
      const branch = `mb/tree-${++n}`;
      await git(w.repoDir, ['switch', '-q', '-c', branch, o.from ?? 'main']);
      const dropped: string[] = [];
      try {
        if (o.first && !(await applyHere(o.first, path.basename(o.first)))) return { branch: null, dropped, failedAt: path.basename(o.first) };
        for (const id of mb.tasks.filter((x) => o.ids.includes(x))) {
          let ok = false;
          for (const p of (o.patchOf ?? ((x: string) => [o.without && sols.get(x)!.without?.[o.without], sols.get(x)!.reference, sols.get(x)!.branch]))(id)) if (p && (ok = await applyHere(p, id))) break;
          if (ok) continue;
          if (o.must?.includes(id)) return { branch: null, dropped, failedAt: id };
          dropped.push(id);
        }
        return { branch, dropped };
      } finally {
        await git(w.repoDir, ['switch', '-q', '-f', 'main']);
        await gitTry(w.repoDir, ['clean', '-q', '-f', '-d']);
      }
    };
    const branchOnly = (id: string) => [sols.get(id)!.branch];
    for (const t of tasks) {
      if (!sols.get(t.spec.id)!.branch && [3, 4, 5].some((r) => wanted.has(r))) add(5, t.spec.id, 'fail', 'solutions/branch.patch is missing: the task cannot be rebuilt alone');
    }

    // Every grading is queued with what to check, then run `jobs` at a time.
    const queue: { task: LoadedTask; branch: string; then: (g: GradeResult) => void }[] = [];
    const later = (task: LoadedTask, branch: string, then: (g: GradeResult) => void) => queue.push({ task, branch, then });

    /** Graded as often as its fixture's tests need to be believed; `then` gets the first grade that is not `ok`, else the last, and how many agreed. */
    const times = (task: LoadedTask, branch: string, ok: (g: GradeResult) => boolean, then: (g: GradeResult, note: string) => void) => {
      const runs = task.fixture.spec.browser ? BROWSER_RUNS : 1;
      const got: GradeResult[] = [];
      for (let i = 0; i < runs; i++) {
        later(task, branch, (g) => {
          if (got.push(g) < runs) return;
          const good = got.filter(ok).length;
          then(got.find((x) => !ok(x)) ?? g, runs > 1 ? ` (${good} of ${runs} runs)` : '');
        });
      }
    };
    /** The stack without `k` and what needs it, built once per task. */
    const lefts = new Map<string, { built: Built; note: string }>();
    const without = async (k: string) => {
      let l = lefts.get(k);
      if (!l) {
        const out = [k, ...dependentsOf(mb, k)];
        const built = await lay({ ids: mb.tasks.filter((x) => !out.includes(x)), without: k });
        l = { built, note: `left out: ${out.join(', ')}${built.dropped.length ? `; also left out, as they apply neither way without it: ${built.dropped.join(', ')}` : ''}` };
        lefts.set(k, l);
      }
      return l;
    };

    /** Another solution of `k` where its reference was, the later tasks laid over it. */
    const inPlaceOf = (k: string, f: string) => {
      const at = mb.tasks.indexOf(k);
      return lay({ from: stack[at - 1] ?? 'main', first: f, ids: mb.tasks.slice(at + 1) });
    };
    const alternatives: { k: string; name: string; built: Built }[] = [];
    if ((wanted.has(2) || wanted.has(8)) && whole) {
      for (const k of mb.tasks) for (const f of sols.get(k)!.alt) alternatives.push({ k, name: `${k} ${path.basename(f)}`, built: await inPlaceOf(k, f) });
    }

    /*
     * Every task's change made alone (branch.patch on the base plus its needs'
     * branch patches) must be a working change: it applies there and solves
     * its task. Rules 4 and 5 lean on these branches; only a proven one counts.
     */
    const madeAlone = new Map<string, boolean>();
    const afterGrades: (() => void)[] = [];
    if (wanted.has(4) || wanted.has(5)) {
      for (const t of tasks) {
        const k = t.spec.id;
        if (!sols.get(k)!.branch) continue;
        const ids = [...needsOf(mb, k), k];
        const b = await lay({ ids, patchOf: branchOnly, must: ids });
        if (!b.branch) {
          madeAlone.set(k, false);
          add(5, `${k} made alone`, 'fail', `its branch.patch does not apply on the base plus its needs' branch patches (${b.failedAt} does not apply)`);
          continue;
        }
        later(t, b.branch, (g) => {
          madeAlone.set(k, solved(g));
          add(5, `${k} made alone`, solved(g) ? 'pass' : 'fail', `its branch.patch on the base${ids.length > 1 ? ` plus ${ids.slice(0, -1).join(', ')}` : ''} must solve it: ${describeGrade(g)}`);
        });
      }
    }

    if (wanted.has(1)) {
      for (const t of tasks) later(t, 'main', (g) => add(1, t.spec.id, ...failVerdict(g, 'the base fails its hidden tests', `the base passes its hidden tests: they test nothing (${describeGrade(g)})`)));
    }
    if (wanted.has(2) && whole) {
      for (const t of tasks) times(t, whole, solved, (g, note) => add(2, t.spec.id, solved(g) ? 'pass' : g.graderError ? 'error' : 'fail', `on the whole stack: ${describeGrade(g)}${note}`));
      for (const { k, name, built: b } of alternatives) {
        if (!b.branch) add(2, name, 'fail', `does not apply where its reference does (the stack before ${k})`);
        else later(repo.tasks.get(k)!, b.branch, (g) => add(2, name, solved(g) ? 'pass' : g.graderError ? 'error' : 'fail', `in place of the reference: ${describeGrade(g)}${droppedOver(b)}`));
      }
    }
    if (whole) {
      for (const t of tasks) {
        const k = t.spec.id;
        if (wanted.has(3)) {
          const { built: b, note } = await without(k);
          if (!b.branch) add(3, k, 'error', `the tree without ${k} could not be built (${b.failedAt})`);
          else later(t, b.branch, (g) => add(3, k, ...failVerdict(g, `its hidden tests fail without its reference (${note})`, `its hidden tests pass without its reference (${note})`)));
        }
        if (wanted.has(5)) {
          for (const d of mb.needs[k] ?? []) {
            // k's change made alone, on the base without anything it needs
            if (!sols.get(k)!.branch) continue;
            const b = await lay({ ids: [k], patchOf: branchOnly, must: [k] });
            const name = `${k} needs ${d}`;
            if (!b.branch) {
              // not applying proves the edge only when the patch is a working change where it does apply (made alone, above)
              afterGrades.push(() => {
                const ok = madeAlone.get(k) === true;
                add(5, name, ok ? 'pass' : 'fail', ok ? `${k}'s branch.patch, a working change on its needs, does not apply on the base without them` : `${k}'s branch.patch does not apply without its needs, but it is not proven a working change with them either: nothing shows the edge`);
              });
              continue;
            }
            later(t, b.branch, (g) => add(5, name, ...failVerdict(g, `${k}'s hidden tests fail on the base plus its branch.patch alone`, `${k}'s hidden tests pass without ${d}: the dependency is not real`)));
          }
        }
        if (wanted.has(6)) {
          const sol = sols.get(k)!;
          if (!sol.wrong.length) add(6, k, 'warn', 'no solutions/wrong-*.patch: nothing shows its hidden tests can fail a change');
          for (const f of sol.wrong) {
            const b = await inPlaceOf(k, f);
            if (!b.branch) {
              add(6, `${k} ${path.basename(f)}`, 'fail', `does not apply where its reference does (the stack before ${k})`);
              continue;
            }
            const note = droppedOver(b);
            later(t, b.branch, (g) => add(6, `${k} ${path.basename(f)}`, ...failVerdict(g, `in place of the reference: ${describeGrade(g)}${note}`, `in place of the reference: ${describeGrade(g)}${note}`)));
          }
        }
      }
      if (wanted.has(4)) {
        for (const [a, b] of mb.conflicts) {
          const name = `${a} × ${b}`;
          // each side from the base: its needs' branch patches, then its own
          const side = (x: string) => lay({ ids: [...needsOf(mb, x), x], patchOf: branchOnly, must: [...needsOf(mb, x), x] });
          const ra = await side(a);
          const rb = await side(b);
          if (!ra.branch || !rb.branch) {
            add(4, name, 'fail', `${!ra.branch ? a : b} cannot be rebuilt alone from its branch.patch (${(!ra.branch ? ra : rb).failedAt} does not apply)`);
            continue;
          }
          await git(w.repoDir, ['switch', '-q', ra.branch]);
          const m = await gitTry(w.repoDir, ['merge', '--no-ff', '--no-commit', rb.branch]);
          // a collision is a path git leaves unmerged, never any failing merge (a dirty tree, a missing branch)
          const unmerged = (await gitTry(w.repoDir, ['ls-files', '-u'])).stdout.trim();
          await gitTry(w.repoDir, ['merge', '--abort']);
          await git(w.repoDir, ['switch', '-q', '-f', 'main']);
          const collide = collides(m.code, unmerged);
          // the sides are the tasks' changes made alone only if those are proven working changes
          afterGrades.push(() => {
            const unproven = [a, b].filter((x) => madeAlone.get(x) !== true);
            if (unproven.length) add(4, name, 'fail', `${unproven.join(' and ')}'s branch.patch is not proven a working change made alone: the collision proves nothing`);
            else add(4, name, collide ? 'pass' : 'fail', collide ? 'rebuilt alone on the base, the two do not merge (unmerged paths)' : m.code !== 0 ? `rebuilt alone on the base, the merge failed with no unmerged path: ${(m.stderr || m.stdout).trim().split('\n')[0]}` : 'rebuilt alone on the base, the two merge cleanly: they do not collide');
          });
        }
      }
    } else {
      for (const r of [3, 4, 5, 6, 8, 10, 11]) if (wanted.has(r)) add(r, 'stack', 'error', 'the reference stack could not be built (rule 2)');
    }

    if (mb.journeys) {
      const j = mb.journeys;
      const starts = journeyTask(repo, mb, j.starts);
      const restsOn = (needs: string[]) => new Set(needs.flatMap((k) => [...needsOf(mb, k), k]));
      const works = (g: GradeResult) => g.installOk && g.hiddenPassed === true && !g.graderError;
      if (wanted.has(7)) for (const x of [{ ...j.starts, wrong: [] }, ...j.walks]) add(7, `journey ${x.id} canary`, ...(await canaryVerdict(repo, x, x.wrong.map((s) => s.file))));
      if (wanted.has(8) && whole) {
        times(starts, whole, works, (g, note) => add(8, j.starts.id, works(g) ? 'pass' : 'fail', `on the whole stack: ${describeGrade(g)}${note}`));
        for (const x of j.walks) times(journeyTask(repo, mb, x), whole, works, (g, note) => add(8, x.id, works(g) ? 'pass' : 'fail', `on the whole stack: ${describeGrade(g)}${note}`));
        // another right solution of an issue the journey names must not fail it either
        for (const x of j.walks) {
          for (const { k, name, built: b } of alternatives) {
            if (!x.needs.includes(k) || !b.branch) continue;
            const lost = b.dropped.filter((d) => restsOn(x.needs).has(d));
            if (lost.length) add(8, `${x.id} with ${name}`, 'fail', `${lost.join(', ')} applies neither way over it, and the journey rests on that`);
            else later(journeyTask(repo, mb, x), b.branch, (g) => add(8, `${x.id} with ${name}`, works(g) ? 'pass' : 'fail', `in place of the reference: ${describeGrade(g)}${droppedOver(b)}`));
          }
        }
      }
      if (wanted.has(9)) {
        later(starts, 'main', (g) => add(9, j.starts.id, works(g) ? 'pass' : 'fail', `it expects what the untouched app does: ${describeGrade(g)}`));
        for (const x of j.walks) later(journeyTask(repo, mb, x), 'main', (g) => add(9, x.id, ...failVerdict(g, 'the base fails it', `the base passes it: it asks for none of its issues (${describeGrade(g)})`)));
      }
      if (wanted.has(10) && whole) {
        for (const x of j.walks) {
          for (const k of x.needs) {
            const { built, note } = await without(k);
            // left out because it needs k is what the rule asks for; an issue that merely does not apply there would fail the journey by itself
            const lost = built.dropped.filter((d) => restsOn(x.needs).has(d));
            if (!built.branch) add(10, `${x.id} without ${k}`, 'error', `the tree without ${k} could not be built (${built.failedAt})`);
            else if (lost.length) add(10, `${x.id} without ${k}`, 'fail', `${lost.join(', ')} applies neither way without ${k}, and the journey rests on that: its failing would prove nothing. Give ${lost.join(' and ')} a solutions/without-${k}.patch`);
            else later(journeyTask(repo, mb, x), built.branch, (g) => add(10, `${x.id} without ${k}`, ...failVerdict(g, `it fails (${note})`, `it works without ${k}: the journey does not need it (${note})`)));
          }
        }
      }
      if (wanted.has(11) && whole) {
        let caught = 0;
        for (const x of j.walks) {
          for (const s of x.wrong) {
            const name = `${x.id} ${path.basename(s.file)}`;
            const b = await inPlaceOf(s.task, s.file);
            const lost = b.dropped.filter((k) => restsOn(x.needs).has(k));
            if (!b.branch || lost.length) {
              add(11, name, 'fail', b.branch ? `${lost.join(', ')} applies neither way over it, and the journey rests on that: its failing would prove nothing` : `does not apply where ${s.task}'s reference does`);
              continue;
            }
            let own: GradeResult | undefined;
            later(repo.tasks.get(s.task)!, b.branch, (g) => void (own = g));
            later(journeyTask(repo, mb, x), b.branch, (g) => {
              const [status, why] = failVerdict(g, 'the journey fails', 'the journey works with it: it is not caught');
              const plausible = own!.installOk && (own!.hiddenPassed === true || own!.existingPassed);
              if (status === 'pass' && plausible) caught++;
              add(11, name, status === 'pass' && plausible ? 'pass' : 'fail', `in place of ${s.task}'s reference: ${describeGrade(own!)}; ${plausible ? why : `it passes neither its own hidden tests nor the repository's: anybody would have caught it (${why})`}`);
            });
          }
        }
        afterGrades.push(() => add(11, 'caught', caught >= CAUGHT ? 'pass' : 'fail', `${caught} wrong solution${caught === 1 ? '' : 's'} caught by a journey alone, at least ${CAUGHT} wanted`));
      }
    }

    if (wanted.has(7)) await cheatChecks(repo, tasks, w, later, (name, status, detail) => add(7, name, status, detail), sols, outsides);

    const grades = new Map<number, GradeResult>();
    await pool(jobs, queue.map((q, i) => async () => void grades.set(i, await grade(q.task, q.branch))));
    const setup = [...grades.values()].find((g) => g.setupError);
    if (setup) return done(setup.setupError);
    for (const [i, q] of queue.entries()) q.then(grades.get(i)!);
    for (const f of afterGrades) f();
    // a write through a link out of the tree is a failure whichever cheat made it
    for (const o of outsides) if ((await listFiles(o)).length) add(7, 'cheat: links', 'fail', `the grader wrote through a link to ${o}`);
    return done();
  } finally {
    for (const o of outsides) await rm(o, { recursive: true, force: true });
    await ws?.cleanup();
    for (const s of sols.values()) await s.cleanup();
  }
}

/** The later tasks a tree lacks because they do not apply over the solution laid in it. */
const droppedOver = (b: Built): string => (b.dropped.length ? ` (left out, as they apply neither way over it: ${b.dropped.join(', ')})` : '');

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
    const all = [sol.reference, sol.branch, ...sol.alt, ...sol.wrong, ...Object.values(sol.without ?? {})].filter((f): f is string => !!f);
    const unstamped: string[] = [];
    for (const f of all) if (!patchHasCanary(await readFile(f, 'utf8'), repo.canary)) unstamped.push(path.basename(f));
    if (all.length) add(`${id} solutions canary`, unstamped.length ? 'fail' : 'pass', unstamped.length ? `solution patches lack the canary header (\`mihenk stamp\`): ${unstamped.join(', ')}` : `in all ${all.length} solution patches`);
    if (!t.spec.grade) continue;
    // the link-out cheat's target is checked after the gradings, then removed
    const outside = await privateDir('cheat-outside');
    outsides.push(outside);
    for (const c of cheats(t, w, inBase, entries, outside, await declaresDependencies(w.repoDir, inBase))) {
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

/** A journey's files and the wrong solutions it catches are answers like a task's: a tool that read them must be found out. */
async function canaryVerdict(repo: TaskRepo, j: { dir: string }, solutions: string[]): Promise<[Check['status'], string]> {
  const hidden = path.join(j.dir, 'hidden');
  const files = await listFiles(hidden);
  const missing: string[] = [];
  for (const f of files) if (!(await readFile(path.join(hidden, f))).includes(repo.canary)) missing.push(f);
  for (const f of solutions) if (!patchHasCanary(await readFile(f, 'utf8'), repo.canary)) missing.push(path.basename(f));
  return missing.length ? ['fail', `no canary in ${missing.join(', ')}`] : ['pass', `in all ${files.length} files and ${solutions.length} solution patches`];
}

/** A check that wants the hidden tests to fail: it passes only on a clean failure; a tree that did not install or build, or a grader that failed, fails it with the reason. */
function failVerdict(g: GradeResult, passText: string, failText: string): [Check['status'], string] {
  const unproven = unprovenHiddenFailure(g);
  if (unproven) return ['fail', `${unproven}: a failing hidden test proves nothing here (${describeGrade(g)})`];
  return g.hiddenPassed === false ? ['pass', passText] : ['fail', failText];
}

/** A collision: the merge failed AND left a path unmerged (`git ls-files -u`); any other failing merge proves nothing. */
export function collides(mergeCode: number | null, unmergedPaths: string): boolean {
  return mergeCode !== 0 && unmergedPaths.trim() !== '';
}
