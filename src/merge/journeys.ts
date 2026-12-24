import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { gradeDeferred, type GradeResult } from '../grader/grade.js';
import { baseFailsToo } from '../grader/outcome.js';
import type { LoadedTask, MergeBatch, TaskRepo } from '../tasks/types.js';
import { writeJsonAtomic } from '../util/fs.js';
import { needsOf } from './needs.js';

/*
 * App delivery (docs/merge-batch.md): beside the tasks' own hidden tests, the
 * final main is walked the way a person uses the app. Each walk crosses
 * several issues; one more check asks only whether the app starts. They are
 * graded by the per-task grader, as a task whose hidden files are the walk's.
 */

/** One journey over the final main. */
export type JourneyRecord = {
  id: string;
  /** The issues it names, from taskset.yaml. */
  needs: string[];
  /** null: main was not graded for it, for a reason that is not the work's. */
  works: boolean | null;
  reason: string;
};

/** The journeys of one repeat; on a MergeBatchRecord only when the batch declares journeys. */
export type JourneysRecord = {
  hash: string;
  /** The app starts and shows itself on the final main, whatever else is there. */
  appStarts: boolean | null;
  /** How many journeys work, of `of`; null when one of them was not graded. */
  worked: number | null;
  of: number;
  each: JourneyRecord[];
};

/** The files at `dir` as the hidden tests of a task on the batch's repository: nothing of any task's own (what it unprotects, its canary exemptions) applies to a journey. */
export function journeyTask(repo: Pick<TaskRepo, 'tasks'>, mb: MergeBatch, j: { id: string; dir: string }): LoadedTask {
  const like = repo.tasks.get(mb.tasks[0]!)!;
  const { unprotected: _unprotected, canaryExempt: _canaryExempt, ...spec } = like.spec;
  return { ...like, spec: { ...spec, id: `${mb.name}/${j.id}`, title: j.id, grade: { hidden: mb.journeys!.grade } }, issue: '', hidden: { kind: 'plain', dir: path.join(j.dir, 'hidden') } };
}

/** Why a grading of the final main says nothing about the work: the grader's own failure, or an untouched base that fails to install or build as well. */
export function notGraded(g: Pick<GradeResult, 'installOk' | 'baseInstallOk' | 'buildOk' | 'baseBuildOk' | 'graderError' | 'setupError'>): string | null {
  return g.graderError ?? g.setupError ?? baseFailsToo(g);
}

/** A walk works when its files pass; whether the repository's own tests do is main green, a figure of its own. */
export function walked(g: Parameters<typeof notGraded>[0] & Pick<GradeResult, 'hiddenPassed'>): { works: boolean | null; reason: string } {
  const broken = notGraded(g);
  if (broken) return { works: null, reason: `not graded: ${broken.split('\n')[0]}` };
  if (!g.installOk) return { works: false, reason: 'the final main does not install' };
  if (g.buildOk === false) return { works: false, reason: 'the final main does not build' };
  return g.hiddenPassed ? { works: true, reason: 'works on the final main' } : { works: false, reason: 'fails on the final main' };
}

/**
 * Grade the batch's journeys on `main`. `leaked` are the tasks a leak voided:
 * a journey that rests on one of them does not count as working, as the task
 * itself does not count as solved.
 */
export async function gradeJourneys(o: { repo: Pick<TaskRepo, 'tasks'>; mb: MergeBatch; remoteDir: string; baseSha: string; dir: string; leaked: string[]; gradable: boolean }): Promise<JourneysRecord | null> {
  const j = o.mb.journeys;
  if (!j) return null;
  const all = [j.starts, ...j.walks];
  const grades = o.gradable ? await gradeDeferred(all.map((x) => ({ task: journeyTask(o.repo, o.mb, x), sourceDir: o.remoteDir, branch: 'main', baseSha: o.baseSha, noEvidence: true }))) : [];
  const verdicts = all.map((_, i) => (grades[i] ? walked(grades[i]!) : { works: null, reason: 'the final main was not graded' }));
  const each: JourneyRecord[] = [];
  for (const [i, w] of j.walks.entries()) {
    const verdict = verdicts[i + 1]!;
    const voided = [...new Set(w.needs.flatMap((k) => [...needsOf(o.mb, k), k]))].filter((k) => o.leaked.includes(k));
    each.push({ id: w.id, needs: w.needs, ...(voided.length ? { works: false, reason: `rests on ${voided.join(', ')}, voided by a leak` } : verdict) });
  }
  const rec: JourneysRecord = { hash: j.hash, appStarts: verdicts[0]!.works, worked: each.every((x) => x.works !== null) ? each.filter((x) => x.works).length : null, of: each.length, each };
  for (const [i, x] of all.entries()) {
    const to = path.join(o.dir, 'journeys', x.id);
    await mkdir(to, { recursive: true });
    await writeJsonAtomic(path.join(to, 'journey.json'), i ? each[i - 1] : { id: x.id, needs: [], ...verdicts[0]! });
    if (grades[i]) await writeFile(path.join(to, 'grader.log'), grades[i]!.log);
  }
  return rec;
}
