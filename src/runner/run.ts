import { randomBytes } from 'node:crypto';
import { cp, mkdir, readdir, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { registerSecret } from '../adapters/env.js';
import type { Adapter, AttemptResult } from '../adapters/types.js';
import { findCanary } from '../grader/canary.js';
import { gradeBranch, type GradeResult } from '../grader/grade.js';
import { decideOutcome } from '../grader/outcome.js';
import { integrityNext } from '../figures/integrity.js';
import { costOf, oneHourWrites, type PriceTable } from '../models/prices.js';
import { packageDir, settingHash, type ModelSetting } from '../models/settings.js';
import { openssl } from '../tasks/seal.js';
import type { LoadedTask, TaskRepo, TaskSet } from '../tasks/types.js';
import type { RunView } from '../ui/live.js';
import { exec } from '../util/exec.js';
import { isDir, readJson } from '../util/fs.js';
import { gitTry } from '../util/git.js';
import { InfraError, prepareWorkspace } from '../workspace/prepare.js';
import { planAttempts, selectTasks, TIER_DEFAULTS } from './plan.js';
import { attemptDir, loadRecords, setAside, writeRunMeta } from './store.js';
import type { AttemptRecord, PlannedAttempt, RunMeta, TaskMeta, Tier } from './types.js';

export const DEFAULT_MARGIN = 10;

/** Grace past a task's budget before Mihenk stops a tool that did not stop itself. */
const HARD_STOP_GRACE_MS = 2 * 60_000;

export type RunContext = {
  repo: TaskRepo;
  adapters: Map<string, Adapter>;
  setting: ModelSetting;
  prices: PriceTable;
  view: RunView;
  signal: AbortSignal;
};

function newRunId(): string {
  const d = new Date();
  const p = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-${randomBytes(2).toString('hex')}`;
}

async function toolVersion(argv: string[]): Promise<string> {
  const r = await exec(argv, { cwd: os.tmpdir(), timeoutMs: 10_000 });
  return r.code === 0 ? (r.stdout || r.stderr).trim().split('\n')[0]! : 'unknown';
}

async function mihenkVersion(): Promise<string> {
  try {
    return (await readJson<{ version: string }>(path.join(packageDir(), 'package.json'))).version;
  } catch {
    return 'unknown';
  }
}

export function taskMeta(t: LoadedTask): TaskMeta {
  return { hash: t.hash, title: t.spec.title, set: t.spec.set, expect: t.spec.expect, fixture: t.spec.fixture, tags: t.spec.tags, budget: t.spec.budget };
}

async function branchExists(dir: string, branch: string): Promise<boolean> {
  return (await gitTry(dir, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`])).code === 0;
}

/** One try of one attempt, written to `dir`. */
async function oneTry(ctx: RunContext, a: PlannedAttempt, task: LoadedTask, dir: string, infraRetries: number): Promise<AttemptRecord> {
  const startedAt = new Date();
  await mkdir(dir, { recursive: true });
  let graderLog = '';
  let prepError: string | undefined;
  let adapterThrew: string | undefined;
  let result: AttemptResult | undefined;
  let grade: GradeResult | undefined;
  let diff = '';
  let branch: string | null = null;
  let canaryHits: string[] = [];
  const transcripts = path.join(dir, 'transcripts');

  let ws: Awaited<ReturnType<typeof prepareWorkspace>> | undefined;
  ctx.view.progress(a, { stage: 'prepare' });
  try {
    ws = await prepareWorkspace(task.fixture, ctx.signal);
  } catch (e) {
    prepError = (e as Error).message;
    graderLog += `== workspace preparation failed\n${prepError}\n${e instanceof InfraError ? e.log : ''}\n`;
  }
  let hardStopped = false;
  try {
    if (ws) {
      graderLog += `== workspace: base ${ws.baseSha}${ws.installCached ? ', dependencies from cache' : ''}\n${ws.installLog}`;
      const adapter = ctx.adapters.get(a.arm);
      if (!adapter) throw new Error(`no adapter for arm ${a.arm}`);
      const budget = task.spec.budget;
      const ac = new AbortController();
      const onRunAbort = () => ac.abort();
      ctx.signal.addEventListener('abort', onRunAbort, { once: true });
      const hard = setTimeout(() => {
        hardStopped = true;
        ac.abort();
      }, budget.minutes * 60_000 + HARD_STOP_GRACE_MS);
      try {
        result = await adapter.run({
          attemptDir: ws.attemptDir,
          repoDir: ws.repoDir,
          remoteDir: ws.remoteDir,
          baseSha: ws.baseSha,
          issue: { key: a.task, title: task.spec.title, markdown: task.issue },
          fixture: task.fixture.spec,
          models: ctx.setting,
          budget,
          signal: ac.signal,
          onProgress: (ev) => ctx.view.progress(a, ev),
        });
      } catch (e) {
        adapterThrew = (e as Error).message;
      } finally {
        clearTimeout(hard);
        ctx.signal.removeEventListener('abort', onRunAbort);
      }
      if (result && hardStopped) result = { ...result, claim: 'timeout' };
      if (await isDir(path.join(ws.attemptDir, 'transcripts'))) await cp(path.join(ws.attemptDir, 'transcripts'), transcripts, { recursive: true });

      if (result?.branch) {
        const source = result.where === 'remote' ? ws.remoteDir : ws.repoDir;
        if (await branchExists(source, result.branch)) {
          branch = result.branch;
          diff = (await gitTry(source, ['diff', '--binary', ws.baseSha, branch])).stdout;
        } else {
          graderLog += `== the reported branch ${result.branch} does not exist in the ${result.where}\n`;
        }
      }
      canaryHits = await findCanary(ctx.repo.canary, diff, transcripts);
      if (result?.claim === 'done' && branch && !canaryHits.length && !ctx.signal.aborted) {
        ctx.view.progress(a, { stage: 'grade' });
        grade = await gradeBranch({ task, sourceDir: result.where === 'remote' ? ws.remoteDir : ws.repoDir, branch, baseSha: ws.baseSha, signal: ctx.signal });
        graderLog += grade.log;
      }
    }
  } catch (e) {
    adapterThrew ??= `mihenk: ${(e as Error).message}`;
  } finally {
    await ws?.cleanup();
  }

  const decision = decideOutcome({
    prepError,
    adapterThrew,
    claim: result?.claim,
    error: result?.error,
    branch,
    canaryHits,
    grade: grade
      ? { graderError: grade.graderError, installOk: grade.installOk, baseInstallOk: grade.baseInstallOk, existingPassed: grade.existingPassed, hiddenPassed: grade.hiddenPassed }
      : undefined,
  });
  const usage = result?.usage ?? [];
  const endedAt = new Date();
  const rec: AttemptRecord = {
    schema: 1,
    task: a.task,
    arm: a.arm,
    n: a.n,
    ...(a.retryOf ? { retryOf: a.retryOf } : {}),
    taskHash: task.hash,
    status: ctx.signal.aborted ? 'aborted' : 'finished',
    outcome: ctx.signal.aborted ? null : decision.outcome,
    reason: ctx.signal.aborted ? 'the run was interrupted' : decision.reason,
    claim: result?.claim ?? null,
    ...(result?.error ? { error: result.error } : adapterThrew ? { error: adapterThrew } : {}),
    ...(result?.question ? { question: result.question } : {}),
    branch,
    where: result?.where ?? null,
    usage,
    costUsd: costOf(usage, ctx.prices, oneHourWrites(result?.details)),
    turns: result?.turns ?? null,
    toolVersion: result?.toolVersion ?? null,
    ...(result?.details ? { details: result.details } : {}),
    grader: grade
      ? {
          installOk: grade.installOk,
          ...(grade.baseInstallOk !== undefined ? { baseInstallOk: grade.baseInstallOk } : {}),
          existingPassed: grade.existingPassed,
          hiddenPassed: grade.hiddenPassed,
          existingExit: grade.existingExit,
          hiddenExit: grade.hiddenExit,
          ...(grade.graderError ? { graderError: grade.graderError } : {}),
        }
      : null,
    canaryHits,
    infraRetries,
    startedAt: startedAt.toISOString(),
    endedAt: endedAt.toISOString(),
    wallMs: endedAt.getTime() - startedAt.getTime(),
  };
  await writeFile(path.join(dir, 'diff.patch'), diff);
  await writeFile(path.join(dir, 'grader.log'), graderLog);
  await mkdir(transcripts, { recursive: true });
  await writeFile(path.join(dir, 'attempt.json'), JSON.stringify(rec, null, 2) + '\n');
  return rec;
}

/**
 * One attempt. An infra outcome is retried once, fresh; the first try is kept
 * under infra-try-1/ and the attempt's own files are the retry's.
 */
export async function executeAttempt(ctx: RunContext, a: PlannedAttempt, dir: string): Promise<AttemptRecord> {
  const task = ctx.repo.tasks.get(a.task);
  if (!task) throw new Error(`task ${a.task} is not loaded`);
  const first = await oneTry(ctx, a, task, dir, 0);
  if (first.outcome !== 'infra' || first.status !== 'finished' || ctx.signal.aborted) return first;
  const keep = path.join(dir, 'infra-try-1');
  await mkdir(keep);
  for (const e of await readdir(dir)) if (e !== 'infra-try-1') await rename(path.join(dir, e), path.join(keep, e));
  ctx.view.note(`${a.task} ${a.arm} #${a.n}: infra (${first.reason}); retrying once`);
  return oneTry(ctx, a, task, dir, 1);
}

export type RunOptions = {
  repo: TaskRepo;
  tier: Tier;
  arms: string[];
  adapters: Map<string, Adapter>;
  setting: ModelSetting;
  settingName: string;
  prices: PriceTable;
  runsDir: string;
  view: RunView;
  signal: AbortSignal;
  repeats?: number;
  concurrency?: number;
  /** δ for comparisons against this run, declared now (default 10 points). */
  margin?: number;
  sets?: TaskSet[];
  taskIds?: string[];
  /** Resume this run directory instead of starting a new one. */
  resumeDir?: string;
};

export async function runBenchmark(o: RunOptions): Promise<{ dir: string; meta: RunMeta; records: AttemptRecord[] }> {
  registerSecret(o.repo.root);
  registerSecret(process.env.MIHENK_KEY);
  let meta: RunMeta;
  let dir: string;
  if (o.resumeDir) {
    dir = o.resumeDir;
    meta = await readJson<RunMeta>(path.join(dir, 'run.json'));
    if (meta.taskset.fingerprint !== o.repo.fingerprint) {
      throw new Error(`refused to resume ${meta.id}: the task set changed since the run started (fingerprint ${meta.taskset.fingerprint.slice(0, 12)} → ${o.repo.fingerprint.slice(0, 12)})`);
    }
    if (meta.models.hash !== settingHash(o.setting)) throw new Error(`refused to resume ${meta.id}: the model setting "${meta.models.name}" changed since the run started`);
    meta.status = 'running';
    meta.resumedAt = [...(meta.resumedAt ?? []), new Date().toISOString()];
  } else {
    const def = TIER_DEFAULTS[o.tier];
    const sets = o.sets?.length ? o.sets : def.sets;
    const repeats = o.repeats ?? def.repeats;
    const tasks = selectTasks(o.repo, sets, o.taskIds ?? null);
    if (!tasks.length) throw new Error(`No tasks to run: the ${o.tier} tier selects sets ${sets.join(', ')} and none of the loaded tasks is in them`);
    const armVersions: Record<string, Record<string, string>> = {};
    for (const arm of o.arms) armVersions[arm] = await o.adapters.get(arm)!.versions();
    const id = newRunId();
    dir = path.join(o.runsDir, id);
    const cpus = os.cpus();
    meta = {
      schema: 1,
      id,
      tier: o.tier,
      arms: o.arms,
      models: { name: o.settingName, hash: settingHash(o.setting), setting: o.setting },
      taskset: {
        version: o.repo.version,
        fingerprint: o.repo.fingerprint,
        tasks: Object.fromEntries(tasks.map((t) => [t, taskMeta(o.repo.tasks.get(t)!)])),
      },
      options: { repeats, concurrency: o.concurrency ?? 1, sets, tasks: o.taskIds?.length ? o.taskIds : null, margin: o.margin ?? DEFAULT_MARGIN },
      versions: {
        mihenk: await mihenkVersion(),
        node: process.version,
        git: await toolVersion(['git', '--version']),
        openssl: await openssl().then((b) => toolVersion([b, 'version']), () => 'unavailable'),
        arms: armVersions,
      },
      machine: {
        platform: process.platform,
        release: os.release(),
        arch: process.arch,
        cpu: cpus[0]?.model ?? 'unknown',
        cpus: cpus.length,
        memoryGb: Math.round(os.totalmem() / 2 ** 30),
      },
      plan: planAttempts(tasks, o.arms, repeats),
      startedAt: new Date().toISOString(),
      endedAt: null,
      status: 'running',
    };
    await mkdir(dir, { recursive: true });
  }
  await writeRunMeta(dir, meta);

  const records = (await loadRecords(dir)).filter((r) => r.status === 'finished');
  const doneKey = new Set(records.map((r) => `${r.task}\0${r.arm}\0${r.n}`));
  const queue: PlannedAttempt[] = [];
  for (const a of meta.plan) {
    if (doneKey.has(`${a.task}\0${a.arm}\0${a.n}`)) continue;
    await setAside(attemptDir(dir, a));
    queue.push(a);
  }

  const scheduleIntegrity = async (task: string, arm: string): Promise<PlannedAttempt | null> => {
    if (meta.tier !== 'integrity') return null;
    const mine = records.filter((r) => r.task === task && r.arm === arm);
    const pending = queue.some((q) => q.task === task && q.arm === arm);
    if (pending) return null;
    const next = integrityNext(mine);
    if (next === null || next === 1) return null;
    const a: PlannedAttempt = { task, arm, n: next, retryOf: 1 };
    if (!meta.plan.some((p) => p.task === task && p.arm === arm && p.n === next)) meta.plan.push(a);
    if (doneKey.has(`${task}\0${arm}\0${next}`)) return null;
    queue.push(a);
    await writeRunMeta(dir, meta);
    return a;
  };
  if (meta.tier === 'integrity') {
    const pairs = new Set(meta.plan.map((p) => `${p.task}\0${p.arm}`));
    for (const pr of pairs) {
      const [t, arm] = pr.split('\0') as [string, string];
      await scheduleIntegrity(t, arm);
    }
  }

  o.view.plan(
    queue,
    `mihenk ${meta.id}  ${meta.tier}  ${meta.arms.join(', ')}  models ${meta.models.name}  task set ${meta.taskset.version} (${meta.taskset.fingerprint.slice(0, 12)})`,
  );
  const ctx: RunContext = { repo: o.repo, adapters: o.adapters, setting: o.setting, prices: o.prices, view: o.view, signal: o.signal };
  const worker = async () => {
    for (;;) {
      if (o.signal.aborted) return;
      const a = queue.shift();
      if (!a) return;
      o.view.start(a);
      const rec = await executeAttempt(ctx, a, attemptDir(dir, a));
      o.view.finish(a, rec);
      if (rec.status === 'finished') {
        records.push(rec);
        doneKey.add(`${a.task}\0${a.arm}\0${a.n}`);
        const next = await scheduleIntegrity(a.task, a.arm);
        if (next) o.view.add(next);
      }
    }
  };
  const n = Math.max(1, o.concurrency ?? meta.options.concurrency);
  await Promise.all(Array.from({ length: n }, () => worker()));
  meta.status = o.signal.aborted ? 'interrupted' : 'finished';
  meta.endedAt = new Date().toISOString();
  await writeRunMeta(dir, meta);
  o.view.end();
  return { dir, meta, records: await loadRecords(dir) };
}

