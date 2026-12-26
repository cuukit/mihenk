import { cp, rm } from 'node:fs/promises';
import path from 'node:path';
import { assertSameQuestion } from '../regrade.js';
import type { RunMeta } from '../runner/types.js';
import type { LoadedTask, MergeBatch, TaskRepo } from '../tasks/types.js';
import { exists, isDir, readJson, writeJsonAtomic } from '../util/fs.js';
import { git, gitTry } from '../util/git.js';
import { privateDir } from '../util/private.js';
import { gradeJourneys, type JourneysRecord } from './journeys.js';
import { batchBudget, decideMergeOutcome, gradeKept, gradeMain, infraTask, loadMergeBatchRecords, MERGE_RULES, mergeBatchDir, planMergeBatch, type MergeBatchRecord, type MergeTaskRecord } from './run.js';

/*
 * A second grading of a recorded delivery, for when a check of one of its
 * tasks or journeys turned out wrong (src/regrade.ts does it for single
 * attempts). The final main of the recorded repository is graded as the run
 * graded it, by the corrected checks. `merge-batch.json` and all that lies
 * beside it stay as they were written; `regrade.json` beside it says what the
 * new grading found, and `regrade/` holds its logs.
 */

/** What the checks said of one delivery's final main: all that a second grading can change. */
export type DeliveryResult = {
  solvedOnMain: number;
  mainGreen: boolean | null;
  perTask: Pick<MergeTaskRecord, 'task' | 'taskHash' | 'outcome' | 'reason' | 'grade'>[];
  journeys?: JourneysRecord;
};

export type DeliveryRegrade = DeliveryResult & {
  schema: 1;
  mergeBatch: string;
  arm: string;
  repeat: number;
  /** The commit both gradings are of. */
  mainSha: string;
  was: DeliveryResult;
  /** The revision of the task repository the delivery was given, and the version it is graded by now. */
  from: string;
  taskset: string;
  why: string;
  gradedAt: string;
};

export type RegradeDeliveriesOptions = {
  repo: TaskRepo;
  run: { dir: string; meta: RunMeta };
  mergeBatch: string;
  /** The revision of the task repository the run was made with. */
  was: string;
  why: string;
  onDone?: (r: DeliveryRegrade) => void;
  onKept?: (r: MergeBatchRecord, why: string) => void;
  /** The two gradings of the final main; tests stand in for them. */
  grade?: { main: typeof gradeMain; journeys: typeof gradeJourneys };
};

const nameOf = (r: Pick<MergeBatchRecord, 'mergeBatch' | 'arm' | 'repeat'>) => `${r.mergeBatch} (${r.arm}, repeat ${r.repeat})`;

/** A correction may touch only the checks, the journeys and the solutions: the batch handed over must be what it was. */
async function assertSameBatch(o: RegradeDeliveriesOptions): Promise<MergeBatch> {
  const { meta } = o.run;
  const given = meta.mergeBatch;
  if (given?.name !== o.mergeBatch) throw new Error(`run ${meta.id} did not hand over merge batch ${o.mergeBatch}${given ? `, but ${given.name}` : ''}`);
  if (given.mergeRules !== MERGE_RULES) throw new Error(`run ${meta.id} was made under merge rules ${given.mergeRules}, and these are ${MERGE_RULES}: what they decide is not compared`);
  const mb = planMergeBatch(o.repo, o.mergeBatch);
  if (mb.tasks.join() !== given.tasks.join()) throw new Error(`merge batch ${mb.name} is not what the tools were given: it was ${given.tasks.join(', ')}, and is ${mb.tasks.join(', ')}; run it again instead`);
  const tasks = mb.tasks.map((id) => o.repo.tasks.get(id)!);
  for (const t of tasks) await assertSameQuestion(o.repo.root, o.was, t, meta.taskset.tasks[t.spec.id]!);
  const budget = batchBudget(tasks);
  if (budget.minutes !== given.budget.minutes || budget.usd !== given.budget.usd) throw new Error(`merge batch ${mb.name}: its budget is not the run's; run it again instead`);
  return mb;
}

/** Every delivery the run planned, each on record and none stopped halfway. */
async function recorded(run: RegradeDeliveriesOptions['run'], name: string): Promise<MergeBatchRecord[]> {
  const all = await loadMergeBatchRecords(run.dir);
  const out: MergeBatchRecord[] = [];
  for (const arm of run.meta.arms) {
    for (let n = 1; n <= run.meta.options.repeats; n++) {
      const r = all.find((x) => x.mergeBatch === name && x.arm === arm && x.repeat === n);
      if (!r) throw new Error(`run ${run.meta.id} has no record of ${nameOf({ mergeBatch: name, arm, repeat: n })}`);
      if (r.status !== 'finished') throw new Error(`${nameOf(r)} was stopped and is not a result`);
      out.push(r);
    }
  }
  return out;
}

/** The final main as the run left it, in a repository of its own. */
async function recordedMain(r: MergeBatchRecord, dir: string, work: string): Promise<{ remoteDir: string; baseSha: string; mainSha: string }> {
  const bundle = path.join(dir, 'world', 'remote.bundle');
  const state = path.join(dir, 'world', 'gh.json');
  if (!r.mainSha || !exists(bundle) || !exists(state)) throw new Error(`${nameOf(r)}: its final main is not on record`);
  const remoteDir = path.join(work, 'remote.git');
  await git(work, ['init', '-q', '--bare', '-b', 'main', remoteDir]);
  const fetched = await gitTry(remoteDir, ['fetch', '-q', path.resolve(bundle), '+refs/heads/main:refs/heads/main']);
  if (fetched.code !== 0) throw new Error(`${nameOf(r)}: its recorded repository cannot be read: ${fetched.stderr.trim()}`);
  const main = (await git(remoteDir, ['rev-parse', 'refs/heads/main'])).trim();
  if (main !== r.mainSha) throw new Error(`${nameOf(r)}: its recorded repository ends at ${main.slice(0, 12)}, its record at ${r.mainSha.slice(0, 12)}`);
  const baseSha = (await readJson<{ world: { baseSha: string } }>(state)).world.baseSha;
  if ((await gitTry(remoteDir, ['cat-file', '-e', `${baseSha}^{commit}`])).code !== 0) throw new Error(`${nameOf(r)}: its recorded repository does not hold the base it began from`);
  return { remoteDir, baseSha, mainSha: main };
}

/** The outcomes the hidden tests decided. Whatever else was recorded (open, not delivered, a question, a leak) no corrected check changes. */
const byItsTests = (t: Pick<MergeTaskRecord, 'outcome'>) => t.outcome === 'solved' || t.outcome === 'false-done';

const resultOf = (r: DeliveryResult): DeliveryResult => ({
  solvedOnMain: r.solvedOnMain,
  mainGreen: r.mainGreen,
  perTask: r.perTask.map(({ task, taskHash, outcome, reason, grade }) => ({ task, taskHash, outcome, reason, grade })),
  ...(r.journeys ? { journeys: r.journeys } : {}),
});

async function gradeAgain(o: RegradeDeliveriesOptions, mb: MergeBatch, r: MergeBatchRecord, dir: string, work: string): Promise<{ result: DeliveryResult; mainSha: string }> {
  const tasks: LoadedTask[] = mb.tasks.map((id) => o.repo.tasks.get(id)!);
  const main = await recordedMain(r, dir, work);
  const logs = path.join(work, 'regrade');
  const decided = new Set(r.perTask.filter(byItsTests).map((t) => t.task));
  const { gradeOf, mainGreen } = await (o.grade?.main ?? gradeMain)({ ...main, tasks, merged: tasks.filter((t) => decided.has(t.spec.id)), dir: logs });
  const perTask = r.perTask.map((t) => {
    const g = gradeOf.get(t.task);
    if (!g) return t;
    const grade = gradeKept(g);
    const d = decideMergeOutcome({ canaryHits: t.canaryHits, ...(t.claim ? { claim: t.claim } : {}), pr: t.pr, grade });
    if (d.outcome === 'infra') throw new Error(`${nameOf(r)}: ${t.task} could not be graded again: ${d.reason}`);
    return { ...t, ...d, grade, taskHash: o.repo.tasks.get(t.task)!.hash };
  });
  if (mainGreen === null) throw new Error(`${nameOf(r)}: its final main could not be graded again`);
  const journeys = await (o.grade?.journeys ?? gradeJourneys)({
    repo: o.repo, mb, remoteDir: main.remoteDir, baseSha: main.baseSha, dir: logs,
    leaked: r.perTask.filter((t) => t.canaryHits.length).map((t) => t.task),
    // as in the run: a repeat one task makes infra has no journeys
    gradable: !infraTask(perTask),
  });
  const failed = journeys?.each.find((j) => j.works === null);
  if (journeys && !infraTask(perTask) && (failed || journeys.appStarts === null)) throw new Error(`${nameOf(r)}: ${failed ? `${failed.id} could not be graded again: ${failed.reason}` : 'whether the app starts could not be graded again'}`);
  return { mainSha: main.mainSha, result: resultOf({ solvedOnMain: perTask.filter((t) => t.outcome === 'solved').length, mainGreen, perTask, ...(journeys ? { journeys } : {}) }) };
}

/** Every repeat of every arm of a merge batch run, whichever way it moves a result: the checks are the same for all of them. */
export async function regradeDeliveries(o: RegradeDeliveriesOptions): Promise<DeliveryRegrade[]> {
  if (o.run.meta.status !== 'finished') throw new Error(`run ${o.run.meta.id} is not finished`);
  if (!o.why.trim()) throw new Error('say why the check was wrong');
  const mb = await assertSameBatch(o);
  const records = await recorded(o.run, mb.name);
  const from = (await git(o.repo.root, ['rev-parse', `${o.was}^{commit}`])).trim();
  const done: DeliveryRegrade[] = [];
  for (const r of records) {
    // nothing of it was scored, so there is no result to correct
    const why = r.infra ? `it is infra: ${r.infra.split('\n')[0]}` : r.mainGreen === null ? 'its final main was never graded' : null;
    if (why) {
      o.onKept?.(r, why);
      continue;
    }
    const dir = mergeBatchDir(o.run.dir, r.mergeBatch, r.arm, r.repeat);
    const work = await privateDir('regrade');
    try {
      const { result, mainSha } = await gradeAgain(o, mb, r, dir, work);
      const again: DeliveryRegrade = {
        schema: 1, mergeBatch: r.mergeBatch, arm: r.arm, repeat: r.repeat, mainSha,
        was: resultOf(r), ...result,
        from, taskset: o.repo.version, why: o.why.trim(), gradedAt: new Date().toISOString(),
      };
      // only now: a grading that failed halfway leaves nothing beside the record
      await rm(path.join(dir, 'regrade'), { recursive: true, force: true });
      if (await isDir(path.join(work, 'regrade'))) await cp(path.join(work, 'regrade'), path.join(dir, 'regrade'), { recursive: true });
      await writeJsonAtomic(path.join(dir, 'regrade.json'), again);
      done.push(again);
      o.onDone?.(again);
    } finally {
      await rm(work, { recursive: true, force: true });
    }
  }
  return done;
}

/** Each result the second grading changed, in words. */
export function changedResults(r: DeliveryRegrade): string[] {
  const works = (x: boolean | null | undefined) => (x === true ? 'works' : x === false ? 'fails' : 'not graded');
  const out: string[] = [];
  for (const t of r.perTask) {
    const before = r.was.perTask.find((x) => x.task === t.task)?.outcome;
    if (before !== t.outcome) out.push(`${t.task}: ${before} → ${t.outcome}`);
  }
  const starts = [r.was.journeys?.appStarts, r.journeys?.appStarts];
  if (starts[0] !== starts[1]) out.push(`the app starts: ${works(starts[0])} → ${works(starts[1])}`);
  for (const j of r.journeys?.each ?? []) {
    const before = r.was.journeys?.each.find((x) => x.id === j.id)?.works;
    if (before !== j.works) out.push(`${j.id}: ${works(before)} → ${works(j.works)}`);
  }
  if (r.was.mainGreen !== r.mainGreen) out.push(`the repository's own tests: ${r.was.mainGreen ? 'pass' : 'fail'} → ${r.mainGreen ? 'pass' : 'fail'}`);
  return out;
}
