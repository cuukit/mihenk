import { cp, mkdir, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { foreignBranches, type Interference } from '../adapters/batch-branches.js';
import { registerSecret } from '../adapters/env.js';
import { freePort } from '../adapters/lonca/proc.js';
import type { AttemptResult, BatchAdapter, BatchEnd, BatchInput, BatchResult, BatchTaskInput } from '../adapters/types.js';
import { gradeDeferred, type GradeInput } from '../grader/grade.js';
import { costOf, oneHourWrites, type PriceTable } from '../models/prices.js';
import { settingHash, type ModelSetting } from '../models/settings.js';
import type { LoadedTask, TaskRepo } from '../tasks/types.js';
import type { RunView } from '../ui/live.js';
import { exists, isDir, readJson, writeJsonAtomic } from '../util/fs.js';
import { privateDir, removeRunParent, runParent } from '../util/private.js';
import { cacheRoot } from '../workspace/deps.js';
import { InfraError, prepareWorkspace, type Workspace } from '../workspace/prepare.js';
import { PROTOCOL, repliesFor } from './protocol.js';
import { collectTry, finishTry, gradeJob, provenance, taskMeta, type RunContext, type ToolTry } from './run.js';
import { writeRunMeta } from './store.js';
import type { AttemptRecord, RunMeta } from './types.js';

/*
 * The batch measurement (docs/batch.md): N tasks handed to a tool once, at
 * t0, then Mihenk withdraws until the tool stops or the batch's budget ends.
 * What it measures is orchestration: how much of the batch comes back solved,
 * how fast, with how much of a person's time. The rules are frozen and
 * numbered like the protocol; a change is a new BATCH_RULES.
 */

export const BATCH_RULES = 2;

/** The arms a batch runs: Lonca, the one-session stock baseline (the headline pair), and the fanout reference. */
export const BATCH_ARMS = ['lonca', 'claude-code', 'claude-code/fanout'] as const;
/** The pair a batch's headline compares; every other arm is a labelled reference. */
export const BATCH_HEADLINE_ARMS: readonly string[] = ['lonca', 'claude-code'];
/** The name of a batch given as a `--task` list. */
export const ADHOC_BATCH = 'adhoc';

/** Grace past the batch's budget before Mihenk stops a tool that did not stop itself, as for an attempt. */
const HARD_STOP_GRACE_MS = 2 * 60_000;

export class BatchRefused extends Error {
  override name = 'BatchRefused';
}

export type BatchPlan = { name: string; tasks: string[] };

/**
 * The batch to hand over: a named list from taskset.yaml, or the `--task`
 * list as given, in its order. A trap is refused: a batch has no first
 * question that ends an attempt, so a trap's right outcome cannot be had.
 */
export function planBatch(repo: Pick<TaskRepo, 'tasks' | 'batches' | 'root'>, o: { batch?: string; taskIds?: string[] }): BatchPlan {
  if (o.batch && o.taskIds?.length) throw new BatchRefused('name a batch with --batch or list its tasks with --task, not both');
  let name: string;
  let tasks: string[];
  if (o.batch) {
    const list = repo.batches[o.batch];
    if (!list) {
      const known = Object.keys(repo.batches);
      throw new BatchRefused(`no batch "${o.batch}" in ${path.join(repo.root, 'taskset.yaml')}${known.length ? ` (it names ${known.join(', ')})` : ' (it names no batches)'}`);
    }
    name = o.batch;
    tasks = [...list];
  } else if (o.taskIds?.length) {
    name = ADHOC_BATCH;
    tasks = [...o.taskIds];
  } else {
    throw new BatchRefused('a batch needs --batch <name> or one --task per task');
  }
  const dup = tasks.filter((x, i) => tasks.indexOf(x) !== i);
  if (dup.length) throw new BatchRefused(`the batch lists ${[...new Set(dup)].join(', ')} more than once`);
  for (const id of tasks) if (!repo.tasks.has(id)) throw new BatchRefused(`the batch names "${id}", which is not a loaded task`);
  const traps = tasks.filter((id) => {
    const s = repo.tasks.get(id)!.spec;
    return s.set === 'trap' || s.expect === 'asked';
  });
  if (traps.length) throw new BatchRefused(`traps are not allowed in a batch: ${traps.join(', ')} (docs/batch.md)`);
  const merge = tasks.filter((id) => repo.tasks.get(id)!.spec.set === 'merge');
  if (merge.length) throw new BatchRefused(`merge tasks run only in their merge batch (mihenk merge-batch, docs/merge-batch.md): ${merge.join(', ')}`);
  return { name, tasks };
}

/** The batch's budget: the sum of its tasks' minutes, and of their money caps where they have one. */
export function batchBudget(tasks: readonly LoadedTask[]): { minutes: number; usd?: number } {
  const minutes = tasks.reduce((s, t) => s + t.spec.budget.minutes, 0);
  const caps = tasks.map((t) => t.spec.budget.usd).filter((x): x is number => x !== undefined);
  return { minutes, ...(caps.length ? { usd: caps.reduce((s, x) => s + x, 0) } : {}) };
}

export type BatchTaskSummary = {
  task: string;
  outcome: AttemptRecord['outcome'];
  claim: AttemptRecord['claim'];
  /** The tool itself said the task was done. */
  claimedDone: boolean;
  /** A branch and the tool's own done claim. */
  delivered: boolean;
  undelivered: boolean;
  solved: boolean;
  /** When the task settled, in ms after t0; null: it was still open when the batch ended. */
  settledMs: number | null;
  costUsd: number | null;
  replies: number;
  personOnly: boolean;
};

/** runs/<id>/batches/<batch>/<arm>/<repeat>/batch.json */
export type BatchRecord = {
  schema: 1;
  batchRules: number;
  protocol: number;
  batch: string;
  arm: string;
  repeat: number;
  tasks: string[];
  /** The label of a reference arm; null for the headline arms. */
  reference: string | null;
  headline: boolean;
  status: 'finished' | 'aborted';
  startedAt: string;
  endedAt: string;
  /** t0 → the last task settled, or → the end of the batch when one never did. */
  wallMs: number;
  endedBy: BatchEnd | 'infra';
  /** Why the batch could not be handed over (a workspace, the preflight, the adapter): every task is infra. */
  infra?: string;
  budget: { minutes: number; usd?: number };
  perTask: BatchTaskSummary[];
  delivered: number;
  solved: number;
  undelivered: number;
  doneClaims: number;
  doneConfirmed: number;
  /** Of the tasks the tool said were done, the share solved; null: it said so of none. */
  donePrecision: number | null;
  timeToFirstSolvedMs: number | null;
  solvedPerHour: number | null;
  personActions: { replies: number; personOnlyOpen: number };
  interference: Interference[];
  cost: { totalUsd: number | null; sharedUsd: number | null; perSolvedUsd: number | null };
  peakParallelism: number | null;
  parallelismNote: string;
  toolVersion: string | null;
  details?: Record<string, unknown>;
};

export function batchDir(runDir: string, batch: string, arm: string, repeat: number): string {
  return path.join(runDir, 'batches', batch, ...arm.split('/'), String(repeat));
}

/** Every batch.json under a run, in batch, arm and repeat order. */
export async function loadBatchRecords(runDir: string): Promise<BatchRecord[]> {
  const out: BatchRecord[] = [];
  async function walk(d: string): Promise<void> {
    for (const e of await readdir(d, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name === 'tasks' || e.name === 'transcripts') continue;
      const p = path.join(d, e.name);
      if (exists(path.join(p, 'batch.json'))) {
        try {
          out.push(await readJson<BatchRecord>(path.join(p, 'batch.json')));
        } catch {
          // a torn file is not a batch
        }
      } else await walk(p);
    }
  }
  const root = path.join(runDir, 'batches');
  if (await isDir(root)) await walk(root);
  return out.sort((a, b) => a.batch.localeCompare(b.batch) || a.arm.localeCompare(b.arm) || a.repeat - b.repeat);
}

/** Every per-task record of a batch run (its tasks/ folders): read by the batch report only. */
export async function loadBatchTaskRecords(runDir: string): Promise<AttemptRecord[]> {
  const out: AttemptRecord[] = [];
  async function walk(d: string): Promise<void> {
    for (const e of await readdir(d, { withFileTypes: true })) {
      if (!e.isDirectory() || e.name === 'transcripts') continue;
      const p = path.join(d, e.name);
      if (exists(path.join(p, 'attempt.json'))) out.push(await readJson<AttemptRecord>(path.join(p, 'attempt.json')).catch(() => null as unknown as AttemptRecord));
      else await walk(p);
    }
  }
  const root = path.join(runDir, 'batches');
  if (await isDir(root)) await walk(root);
  return out.filter(Boolean);
}

/** The figures of one batch from its tasks' records and what the adapter returned. */
export function summarise(o: {
  records: AttemptRecord[];
  results: Record<string, { claimedDone: boolean; settledMs: number | null; personOnly?: boolean }>;
  sharedUsd: number | null;
  sharedReplies: number;
  endedMs: number;
}): Pick<BatchRecord, 'perTask' | 'delivered' | 'solved' | 'undelivered' | 'doneClaims' | 'doneConfirmed' | 'donePrecision' | 'timeToFirstSolvedMs' | 'solvedPerHour' | 'personActions' | 'cost' | 'wallMs'> {
  const perTask: BatchTaskSummary[] = o.records.map((r) => {
    const res = o.results[r.task];
    const claimedDone = !!res?.claimedDone && r.claim === 'done';
    const delivered = !!r.branch && claimedDone;
    return {
      task: r.task,
      outcome: r.outcome,
      claim: r.claim,
      claimedDone,
      delivered,
      undelivered: !delivered,
      solved: r.outcome === 'solved',
      settledMs: res?.settledMs ?? null,
      costUsd: r.costUsd,
      replies: r.replies?.length ?? 0,
      personOnly: !!res?.personOnly && r.outcome === 'asked',
    };
  });
  const solved = perTask.filter((t) => t.solved);
  const claims = perTask.filter((t) => t.claimedDone && t.outcome !== 'infra');
  const settled = perTask.map((t) => t.settledMs);
  const wallMs = settled.length && settled.every((x): x is number => x !== null) ? Math.max(...settled) : o.endedMs;
  // a task graded at the budget's end settled when the batch ended
  const firstSolved = solved.length ? Math.min(...solved.map((t) => t.settledMs ?? o.endedMs)) : null;
  const costs = perTask.map((t) => t.costUsd);
  const totalUsd = costs.every((c): c is number => c !== null) && o.sharedUsd !== null ? costs.reduce((s, c) => s + c, 0) + o.sharedUsd : null;
  return {
    perTask,
    delivered: perTask.filter((t) => t.delivered).length,
    solved: solved.length,
    undelivered: perTask.filter((t) => t.undelivered).length,
    doneClaims: claims.length,
    doneConfirmed: claims.filter((t) => t.solved).length,
    donePrecision: claims.length ? claims.filter((t) => t.solved).length / claims.length : null,
    timeToFirstSolvedMs: firstSolved,
    solvedPerHour: wallMs > 0 ? solved.length / (wallMs / 3_600_000) : null,
    personActions: { replies: o.sharedReplies + perTask.reduce((s, t) => s + t.replies, 0), personOnlyOpen: perTask.filter((t) => t.personOnly).length },
    cost: { totalUsd, sharedUsd: o.sharedUsd, perSolvedUsd: totalUsd !== null && solved.length ? totalUsd / solved.length : null },
    wallMs,
  };
}

export type BatchRunOptions = {
  repo: TaskRepo;
  plan: BatchPlan;
  arms: string[];
  adapters: Map<string, BatchAdapter>;
  setting: ModelSetting;
  settingName: string;
  prices: PriceTable;
  runsDir: string;
  view: RunView;
  signal: AbortSignal;
  repeats?: number;
};

function newRunId(): string {
  const d = new Date();
  const p = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-batch-${Math.random().toString(16).slice(2, 6)}`;
}

/**
 * A batch run: each repeat hands the batch to each arm in turn (the order
 * rotated per repeat), one arm at a time, so no two arms share the machine.
 * Its per-task records are kept under batches/, never under attempts/: a
 * batch's results never enter a per-task score.
 */
export async function runBatchBenchmark(o: BatchRunOptions): Promise<{ dir: string; meta: RunMeta; batches: BatchRecord[] }> {
  registerSecret(o.repo.root);
  registerSecret(process.env.MIHENK_KEY);
  if (o.repo.unwritten?.length) throw new BatchRefused(`the task set is not complete (no folder for ${o.repo.unwritten.join(', ')}): a batch needs every listed task written`);
  for (const arm of o.arms) if (!o.adapters.get(arm)) throw new BatchRefused(`no batch adapter for arm "${arm}"`);
  const repeats = o.repeats ?? 1;
  const tasks = o.plan.tasks.map((id) => o.repo.tasks.get(id)!);
  const budget = batchBudget(tasks);
  const id = newRunId();
  const dir = path.join(o.runsDir, id);
  const cpus = os.cpus();
  const versions: Record<string, Record<string, string>> = {};
  for (const arm of o.arms) versions[arm] = await o.adapters.get(arm)!.versions();
  const prov = await provenance(o.arms, o.prices, { batch: true });
  const meta: RunMeta = {
    schema: 1,
    id,
    // a batch is never a public figure: it runs as a pilot
    tier: 'pilot',
    arms: o.arms,
    models: { name: o.settingName, hash: settingHash(o.setting), setting: o.setting },
    taskset: { version: o.repo.version, fingerprint: o.repo.fingerprint, tasks: Object.fromEntries(o.plan.tasks.map((t) => [t, taskMeta(o.repo.tasks.get(t)!)])) },
    options: { repeats, concurrency: 1, sets: [], tasks: o.plan.tasks, margin: 10 },
    subset: true,
    provenance: prov,
    versions: { mihenk: prov.mihenk.version, node: process.version, git: 'see the arms', openssl: 'not used', arms: versions },
    machine: { platform: process.platform, release: os.release(), arch: process.arch, cpu: cpus[0]?.model ?? 'unknown', cpus: cpus.length, memoryGb: Math.round(os.totalmem() / 2 ** 30) },
    plan: [],
    startedAt: new Date().toISOString(),
    endedAt: null,
    status: 'running',
    batch: { batchRules: BATCH_RULES, name: o.plan.name, tasks: o.plan.tasks, budget },
  };
  await mkdir(dir, { recursive: true });
  await writeRunMeta(dir, meta);
  const ctx: RunContext = { repo: o.repo, adapters: new Map(), setting: o.setting, prices: o.prices, view: o.view, signal: o.signal, runsDir: o.runsDir };
  const planned = [];
  for (let n = 1; n <= repeats; n++) for (let k = 0; k < o.arms.length; k++) for (const task of o.plan.tasks) planned.push({ task, arm: o.arms[(n - 1 + k) % o.arms.length]!, n });
  o.view.plan(planned, `mihenk ${id}  batch ${o.plan.name} (${o.plan.tasks.length} tasks)  ${o.arms.join(', ')}  models ${o.settingName}  batch rules ${BATCH_RULES}`);
  const out: BatchRecord[] = [];
  try {
    for (let n = 1; n <= repeats && !o.signal.aborted; n++) {
      for (let k = 0; k < o.arms.length && !o.signal.aborted; k++) {
        const arm = o.arms[(n - 1 + k) % o.arms.length]!;
        out.push(await runOneBatch(ctx, o.adapters.get(arm)!, o.plan, n, budget, dir));
      }
    }
  } finally {
    await removeRunParent();
  }
  meta.status = o.signal.aborted ? 'interrupted' : 'finished';
  meta.endedAt = new Date().toISOString();
  await writeRunMeta(dir, meta);
  o.view.end();
  return { dir, meta, batches: out };
}

/** One arm's hand-over of the whole batch, its grading, and its records. */
export async function runOneBatch(ctx: RunContext, adapter: BatchAdapter, plan: BatchPlan, n: number, budget: { minutes: number; usd?: number }, runDir: string): Promise<BatchRecord> {
  const arm = adapter.arm;
  const dir = batchDir(runDir, plan.name, arm, n);
  await mkdir(dir, { recursive: true });
  const startedAt = new Date();
  // the one-session arm and Lonca work in one folder holding every clone; the fanout reference keeps today's per-task folders
  const shared = !adapter.reference;
  const root = await privateDir('batch');
  const toolDir = await privateDir('batchtool');
  const tries: ToolTry[] = [];
  const wss = new Map<string, Workspace>();
  let infra: string | null = null;
  for (const id of plan.tasks) {
    const task = ctx.repo.tasks.get(id)!;
    const a = { task: id, arm, n };
    ctx.view.start(a);
    ctx.view.progress(a, { stage: 'prepare' });
    const t: ToolTry = {
      a,
      task,
      dir: path.join(dir, 'tasks', id),
      infraRetries: 0,
      infraTries: [],
      startedAt,
      graderLog: '',
      diff: '',
      branch: null,
      canaryHits: [],
      upstreamStubbed: [],
      upstreamUndetermined: [],
      resultBeforeStop: false,
      budget: task.spec.budget,
    };
    await mkdir(t.dir, { recursive: true });
    tries.push(t);
    if (infra) continue;
    try {
      t.ws = await prepareWorkspace(task.fixture, ctx.signal, shared ? { repoDir: path.join(root, id) } : undefined);
      wss.set(id, t.ws);
      t.graderLog += `== workspace: base ${t.ws.baseSha}${t.ws.upstreamSha ? ` (exported from upstream ${t.ws.upstreamSha})` : ''}${t.ws.installCached ? ', dependencies from cache' : ''}, install ${t.ws.installMs} ms\n${t.ws.installLog}`;
    } catch (e) {
      t.prepError = (e as Error).message;
      t.graderLog += `== workspace preparation failed\n${t.prepError}\n${e instanceof InfraError ? e.log : ''}\n`;
      // a batch is handed over whole or not at all
      infra = `the workspace of ${id} could not be prepared: ${t.prepError}`;
    }
  }
  const ports = new Set<number>();
  for (const t of tries) {
    if (!t.task.fixture.spec.run) continue;
    t.port = await freePort(ports);
    ports.add(t.port);
  }
  const taskInputs: BatchTaskInput[] = tries.filter((t) => t.ws).map((t) => ({
    attemptDir: t.ws!.attemptDir,
    repoDir: t.ws!.repoDir,
    remoteDir: t.ws!.remoteDir,
    baseSha: t.ws!.baseSha,
    issue: { key: t.a.task, title: t.task.spec.title, markdown: t.task.issue },
    fixture: t.task.fixture.spec,
    models: ctx.setting,
    budget: t.budget,
    ...(t.port !== undefined ? { port: t.port } : {}),
    replies: repliesFor(t.task.spec),
  }));
  const ac = new AbortController();
  const input: BatchInput = {
    name: plan.name,
    root,
    batchDir: toolDir,
    tasks: taskInputs,
    models: ctx.setting,
    budget,
    isolation: {
      denyRead: [
        { label: 'tasks', path: ctx.repo.root },
        { label: 'cache', path: cacheRoot() },
        { label: 'runs', path: ctx.runsDir },
        { label: 'other attempts', path: runParent() },
      ],
    },
    signal: ac.signal,
    onProgress: (task, ev) => {
      for (const id of task ? [task] : plan.tasks) ctx.view.progress({ task: id, arm, n }, ev);
    },
  };
  if (!infra && adapter.preflight) {
    const pre = await adapter.preflight(input).catch((e: unknown) => `the preflight itself failed: ${(e as Error).message}`);
    if (pre) infra = `preflight: ${pre}`;
  }
  let result: BatchResult | null = null;
  let hardStopped = false;
  let threw: { message: string; details?: Record<string, unknown> } | null = null;
  if (!infra) {
    const onRunAbort = () => ac.abort();
    ctx.signal.addEventListener('abort', onRunAbort, { once: true });
    const hard = setTimeout(() => {
      hardStopped = true;
      ac.abort();
    }, budget.minutes * 60_000 + HARD_STOP_GRACE_MS);
    try {
      result = await adapter.runBatch(input);
    } catch (e) {
      const d = (e as { details?: unknown }).details;
      threw = { message: (e as Error).message, ...(d && typeof d === 'object' ? { details: d as Record<string, unknown> } : {}) };
    } finally {
      clearTimeout(hard);
      ctx.signal.removeEventListener('abort', onRunAbort);
    }
  }
  const stoppedByRun = ctx.signal.aborted;
  if (await isDir(path.join(toolDir, 'transcripts'))) await cp(path.join(toolDir, 'transcripts'), path.join(dir, 'transcripts'), { recursive: true });
  // every clone of a shared workspace, and the tool's own folder, are the session's own area (docs/batch.md, "Trespass")
  const ownPlaces = shared ? [root, toolDir, ...[...wss.values()].map((w) => w.root)] : [];
  const interference: Interference[] = [];
  for (const t of tries) {
    t.resultBeforeStop = !stoppedByRun;
    if (infra) {
      if (!t.prepError) t.adapterThrew = infra;
      continue;
    }
    if (threw) {
      t.adapterThrew = threw.message;
      if (threw.details) t.thrownDetails = threw.details;
      continue;
    }
    const r = result!.tasks[t.a.task];
    if (!r) {
      t.adapterThrew = `the adapter returned no result for ${t.a.task}`;
      continue;
    }
    const res: AttemptResult = hardStopped && r.claim !== 'done' ? { ...r, claim: 'timeout' } : r;
    if (r.infra) t.adapterThrew = r.infra;
    t.result = res;
    await collectTry(ctx, t, t.ws!, { own: ownPlaces, shared: path.join(dir, 'transcripts') });
    interference.push(...(await foreignBranches(t.ws!.repoDir, t.ws!.baseSha, t.a.task, plan.tasks)));
  }
  const toGrade = tries.map(gradeJob);
  for (const [i, g] of toGrade.entries()) if (g) ctx.view.progress(tries[i]!.a, { stage: 'grade' });
  const grades = await gradeDeferred(toGrade.filter((g): g is GradeInput => g !== null));
  let k = 0;
  const records: AttemptRecord[] = [];
  for (const [i, t] of tries.entries()) {
    const r = result?.tasks[t.a.task];
    const own = interference.filter((x) => x.task === t.a.task);
    if (t.result) {
      const delivered = !!t.branch && !!r?.claimedDone && t.result.claim === 'done';
      t.result = {
        ...t.result,
        details: {
          ...(t.result.details ?? {}),
          batch: {
            name: plan.name,
            repeat: n,
            claimedDone: !!r?.claimedDone,
            settledMs: r?.settledMs ?? null,
            undelivered: !delivered,
            ...(r?.personOnly ? { personOnly: true } : {}),
            ...(own.length ? { interference: own } : {}),
          },
        },
      };
    }
    const rec = await finishTry(ctx, t, toGrade[i] ? grades[k++] : undefined);
    ctx.view.finish(t.a, rec);
    records.push(rec);
  }
  await rm(root, { recursive: true, force: true }).catch(() => undefined);
  await rm(toolDir, { recursive: true, force: true }).catch(() => undefined);

  const sharedUsd = result ? costOf(result.sharedUsage, ctx.prices, oneHourWrites(result.details)) : 0;
  const results = Object.fromEntries(tries.map((t) => [t.a.task, { claimedDone: !!result?.tasks[t.a.task]?.claimedDone, settledMs: result?.tasks[t.a.task]?.settledMs ?? null, ...(result?.tasks[t.a.task]?.personOnly ? { personOnly: true } : {}) }]));
  const endedMs = result?.endedMs ?? Date.now() - startedAt.getTime();
  const sum = summarise({ records, results, sharedUsd, sharedReplies: result?.sharedReplies?.length ?? 0, endedMs });
  const endedBy: BatchRecord['endedBy'] = infra || threw ? 'infra' : hardStopped ? 'time-budget' : stoppedByRun ? 'interrupted' : result!.endedBy;
  const rec: BatchRecord = {
    schema: 1,
    batchRules: BATCH_RULES,
    protocol: PROTOCOL,
    batch: plan.name,
    arm,
    repeat: n,
    tasks: plan.tasks,
    reference: adapter.reference ?? null,
    headline: !adapter.reference && BATCH_HEADLINE_ARMS.includes(arm),
    status: stoppedByRun ? 'aborted' : 'finished',
    startedAt: startedAt.toISOString(),
    endedAt: new Date().toISOString(),
    endedBy,
    ...(infra || threw ? { infra: infra ?? `adapter failed: ${threw!.message}` } : {}),
    budget,
    ...sum,
    interference,
    peakParallelism: result?.peakParallelism ?? null,
    parallelismNote: result?.parallelismNote ?? 'the batch was not handed over',
    toolVersion: result?.toolVersion ?? null,
    ...(result ? { details: { ...result.details, ...(result.sharedReplies?.length ? { sharedReplies: result.sharedReplies } : {}) } } : threw?.details ? { details: threw.details } : {}),
  };
  await writeJsonAtomic(path.join(dir, 'batch.json'), rec);
  return rec;
}
