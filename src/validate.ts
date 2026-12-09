import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { registerSecret } from './adapters/env.js';
import { gradeBranch, type GradeResult } from './grader/grade.js';
import { materializeHidden } from './tasks/seal.js';
import type { Complexity, LoadedTask, TaskRepo } from './tasks/types.js';
import { listFiles } from './util/fs.js';
import { git, gitTry } from './util/git.js';
import { prepareWorkspace, type Workspace } from './workspace/prepare.js';

export type Check = { name: string; status: 'pass' | 'fail' | 'warn' | 'skip'; detail: string };
export type TaskValidation = { task: string; ok: boolean; checks: Check[] };

/** The design's table: files changed by the reference solution per complexity. */
export function complexityFor(files: number): Complexity {
  if (files <= 2) return 'low';
  if (files <= 5) return 'medium';
  if (files <= 12) return 'high';
  return 'very-high';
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

async function applyOnBranch(ws: Workspace, patchFile: string, branch: string): Promise<string | null> {
  await git(ws.repoDir, ['switch', '-q', '-c', branch, 'main']);
  try {
    const r = await gitTry(ws.repoDir, ['apply', '--whitespace=nowarn', patchFile]);
    if (r.code !== 0) return r.stderr.trim() || 'git apply failed';
    await git(ws.repoDir, ['add', '-A']);
    const c = await gitTry(ws.repoDir, ['commit', '-q', '--no-verify', '-m', `Apply ${path.basename(patchFile)}`]);
    if (c.code !== 0) return `the patch changes nothing: ${c.stdout.trim() || c.stderr.trim()}`;
    return null;
  } finally {
    await git(ws.repoDir, ['switch', '-q', 'main']);
  }
}

/**
 * Prove one task before it is admitted: the untouched base fails the hidden
 * tests, the reference and every alternative pass hidden and existing tests,
 * every wrong solution fails the hidden tests, the grader answers the same
 * three times, every hidden file carries the canary, and the complexity tag
 * matches the reference solution's size (a warning only).
 */
export async function validateTask(repo: TaskRepo, task: LoadedTask, opts: { repeats?: number } = {}): Promise<TaskValidation> {
  registerSecret(repo.root);
  const checks: Check[] = [];
  const add = (name: string, status: Check['status'], detail: string) => checks.push({ name, status, detail });
  const repeats = opts.repeats ?? 3;
  const hasHidden = !!task.spec.grade;

  // canary in every hidden file, and nowhere in the issue
  if (task.hidden.kind !== 'none') {
    const h = await materializeHidden(task.hidden);
    try {
      const files = await listFiles(h.dir);
      const missing: string[] = [];
      for (const f of files) if (!(await readFile(path.join(h.dir, f))).includes(repo.canary)) missing.push(f);
      if (!files.length) add('canary', 'fail', 'hidden/ holds no files');
      else add('canary', missing.length ? 'fail' : 'pass', missing.length ? `no canary in ${missing.join(', ')}` : `in all ${files.length} hidden files`);
    } finally {
      await h.cleanup();
    }
  } else add('canary', 'skip', 'no hidden files');
  if (task.issue.includes(repo.canary)) add('issue', 'fail', 'issue.md contains the canary: the tool would see it');

  const sol = task.solutions;
  if (task.spec.expect === 'solved' && !sol.reference) add('reference', 'fail', 'solutions/reference.patch is missing');

  let ws: Workspace | undefined;
  try {
    ws = await prepareWorkspace(task.fixture);
  } catch (e) {
    add('workspace', 'fail', (e as Error).message);
    return { task: task.spec.id, ok: false, checks };
  }
  try {
    const grade = (branch: string) => gradeBranch({ task, sourceDir: ws!.repoDir, branch, baseSha: ws!.baseSha });

    // the untouched base, three times
    const baseGrades: GradeResult[] = [];
    for (let i = 0; i < repeats; i++) baseGrades.push(await grade('main'));
    const b = baseGrades[0]!;
    if (b.graderError || !b.installOk || !b.existingPassed) add('base', 'fail', `the untouched base must install and pass its own tests: ${describeGrade(b)}`);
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
      const g = await grade(branch);
      if (s.kind === 'reference') {
        refGrades = [g];
        for (let i = 1; i < repeats; i++) refGrades.push(await grade(branch));
      }
      if (s.kind === 'wrong') {
        if (!hasHidden) add(name, 'skip', 'no hidden tests to fail');
        else add(name, g.hiddenPassed === false && !g.graderError ? 'pass' : 'fail', `must fail the hidden tests: ${describeGrade(g)}`);
      } else {
        const ok = !g.graderError && g.installOk && g.existingPassed && (g.hiddenPassed ?? true);
        add(name, ok ? 'pass' : 'fail', `must pass hidden and existing tests: ${describeGrade(g)}`);
      }
    }

    // the grader gives the same answer every time
    const unstable = [
      ['base', baseGrades],
      ['reference.patch', refGrades],
    ].filter(([, gs]) => (gs as GradeResult[]).length > 1 && new Set((gs as GradeResult[]).map(sig)).size > 1);
    add('stable', unstable.length ? 'fail' : 'pass', unstable.length ? `different answers across ${repeats} gradings of ${unstable.map(([n]) => n).join(', ')}` : `same answer ${repeats} times`);

    if (sol.reference) {
      const files = patchFiles(await readFile(sol.reference, 'utf8'));
      const want = complexityFor(files.length);
      add('complexity', want === task.spec.tags.complexity ? 'pass' : 'warn', `reference changes ${files.length} file${files.length === 1 ? '' : 's'} → ${want}; tagged ${task.spec.tags.complexity}`);
    }
  } finally {
    await ws.cleanup();
  }
  return { task: task.spec.id, ok: !checks.some((c) => c.status === 'fail'), checks };
}
