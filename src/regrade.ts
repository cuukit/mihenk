import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gradeBranch, type GradeResult } from './grader/grade.js';
import { decideOutcome, type Decision } from './grader/outcome.js';
import type { AttemptRecord, RunMeta, TaskMeta } from './runner/types.js';
import type { LoadedTask, TaskRepo } from './tasks/types.js';
import { writeJsonAtomic } from './util/fs.js';
import { git, gitTry } from './util/git.js';
import { applyOnBranch } from './validate.js';
import { prepareWorkspace } from './workspace/prepare.js';

/**
 * A second grading of work that is already recorded, for when a check of the
 * task turned out wrong. The tools do not work again: what they delivered is
 * graded by the corrected task. `attempt.json` stays as it was written, and
 * `regrade.json` beside it says what the new grading found and why there is one.
 * A merge batch's final main is graded again by merge/regrade.ts.
 */
export type Regrade = {
  schema: 1;
  task: string;
  arm: string;
  n: number;
  was: { outcome: AttemptRecord['outcome']; reason: string; taskHash: string };
  outcome: Decision['outcome'];
  reason: string;
  taskHash: string;
  /** The revision of the task repository the attempt was given, and the version it is graded by now. */
  from: string;
  taskset: string;
  why: string;
  gradedAt: string;
};

export type RegradeOptions = {
  repo: TaskRepo;
  run: { dir: string; meta: RunMeta; records: AttemptRecord[] };
  tasks: string[];
  /** The revision of the task repository the run was made with. */
  was: string;
  why: string;
  onDone?: (r: Regrade) => void;
  onKept?: (a: AttemptRecord, why: string) => void;
  grade?: typeof gradeDelivered;
};

/** Why the attempt has nothing a corrected check could judge otherwise, or null. */
function settled(a: AttemptRecord): string | null {
  if (a.status !== 'finished') return 'it was not finished';
  if (a.canaryHits.length) return 'it is a leak, whatever its tests say';
  if (!a.grader || a.claim !== 'done') return 'its work was never graded';
  return null;
}

/** A correction may touch only how the work is judged: what the tools were given must be what it was. */
export async function assertSameQuestion(root: string, was: string, task: LoadedTask, given: Pick<TaskMeta, 'title' | 'fixture' | 'budget'>): Promise<void> {
  const id = task.spec.id;
  const { budget } = given;
  if ((await gitTry(root, ['rev-parse', '--verify', '-q', `${was}^{commit}`])).code !== 0) throw new Error(`the task repository has no revision "${was}"`);
  const changed = (await git(root, ['diff', '--name-only', was, '--', `tasks/${id}/issue.md`, `fixtures/${task.spec.fixture}`])).split('\n').filter(Boolean);
  if (changed.length) throw new Error(`${id}: ${changed[0]} is not what the tools were given at ${was}; run the task again instead`);
  if (given.fixture !== task.spec.fixture) throw new Error(`${id}: its repository is not the run's; run the task again instead`);
  if (given.title !== undefined && given.title !== task.spec.title) throw new Error(`${id}: its title is not what the tools were given; run the task again instead`);
  if (budget.minutes !== task.spec.budget.minutes || budget.usd !== task.spec.budget.usd) throw new Error(`${id}: its budget is not the run's; run the task again instead`);
}

/** The recorded work on a fresh copy of the base, graded as a run grades it. */
export async function gradeDelivered(task: LoadedTask, patch: string): Promise<GradeResult> {
  const ws = await prepareWorkspace(task.fixture);
  try {
    const failed = await applyOnBranch(ws, patch, 'delivered');
    if (failed) throw new Error(`the recorded work does not apply: ${failed}`);
    return await gradeBranch({ task, sourceDir: ws.repoDir, branch: 'delivered', baseSha: ws.baseSha });
  } finally {
    await ws.cleanup();
  }
}

/**
 * Every attempt at the named tasks, of every arm, solved ones too: a corrected
 * check is the same for all of them, whichever way it moves a result.
 */
export async function regradeRun(o: RegradeOptions): Promise<Regrade[]> {
  if (o.run.meta.status !== 'finished') throw new Error(`run ${o.run.meta.id} is not finished`);
  if (!o.why.trim()) throw new Error('say why the check was wrong');
  for (const id of o.tasks) {
    if (!o.run.meta.taskset.tasks[id]) throw new Error(`run ${o.run.meta.id} has no task ${id}`);
    await assertSameQuestion(o.repo.root, o.was, o.repo.tasks.get(id)!, o.run.meta.taskset.tasks[id]!);
  }
  const from = (await git(o.repo.root, ['rev-parse', `${o.was}^{commit}`])).trim();
  const done: Regrade[] = [];
  for (const id of o.tasks) {
    const task = o.repo.tasks.get(id)!;
    for (const a of o.run.records.filter((r) => r.task === id)) {
      const why = settled(a);
      if (why) {
        o.onKept?.(a, why);
        continue;
      }
      const dir = path.join(o.run.dir, 'attempts', a.task, a.arm, String(a.n));
      const g = await (o.grade ?? gradeDelivered)(task, path.join(dir, 'diff.patch'));
      const decision = decideOutcome({
        claim: a.claim!,
        branch: a.branch,
        canaryHits: a.canaryHits,
        grade: {
          graderError: g.graderError ?? g.setupError,
          installOk: g.installOk,
          baseInstallOk: g.baseInstallOk,
          ...(g.buildOk !== undefined ? { buildOk: g.buildOk, baseBuildOk: g.baseBuildOk } : {}),
          existingPassed: g.existingPassed,
          hiddenPassed: g.hiddenPassed,
          ...(g.dependencies ? { dependencies: g.dependencies } : {}),
        },
      });
      if (decision.outcome === 'infra') throw new Error(`${id} (${a.arm}, repeat ${a.n}) could not be graded again: ${decision.reason}`);
      const r: Regrade = {
        schema: 1, task: id, arm: a.arm, n: a.n,
        was: { outcome: a.outcome, reason: a.reason, taskHash: a.taskHash },
        outcome: decision.outcome, reason: decision.reason, taskHash: task.hash,
        from, taskset: o.repo.version, why: o.why.trim(), gradedAt: new Date().toISOString(),
      };
      await writeFile(path.join(dir, 'regrade.log'), g.log);
      await writeJsonAtomic(path.join(dir, 'regrade.json'), r);
      done.push(r);
      o.onDone?.(r);
    }
  }
  return done;
}

