import { spawnSync } from 'node:child_process';
import { cp, mkdir, readdir, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { registerSecret } from '../adapters/env.js';
import { freePort } from '../adapters/lonca/proc.js';
import type { BatchAdapter, BatchEnd, BatchInput, BatchResult, BatchTaskInput, BatchTaskResult, MergeWorld, PersonAct } from '../adapters/types.js';
import { findCanary } from '../grader/canary.js';
import { gradeDeferred, type GradeResult } from '../grader/grade.js';
import { upstreamSpecFor } from '../grader/upstream.js';
import { costOf, oneHourWrites, type PriceTable } from '../models/prices.js';
import { packageDir, settingHash, type ModelSetting } from '../models/settings.js';
import { personTime, type PersonTime } from '../runner/person-time.js';
import { PROTOCOL, repliesFor } from '../runner/protocol.js';
import { provenance, refusals, taskMeta } from '../runner/run.js';
import { writeRunMeta } from '../runner/store.js';
import type { RunMeta } from '../runner/types.js';
import type { LoadedTask, MergeBatch, TaskRepo } from '../tasks/types.js';
import type { RunView } from '../ui/live.js';
import type { PersonReport } from '../person/person.js';
import { ToolClock } from '../util/clock.js';
import { exists, isDir, readJson, writeJsonAtomic } from '../util/fs.js';
import { gitTry } from '../util/git.js';
import { privateDir, removeRunParent, runParent } from '../util/private.js';
import { cacheRoot } from '../workspace/deps.js';
import { headlineBaseline, LONCA_ARM } from '../figures/names.js';
import { InfraError, prepareWorkspace, type Workspace } from '../workspace/prepare.js';
import { gradeJourneys, notGraded, type JourneysRecord } from './journeys.js';
import { addressAsGitHub, assignPrs, auditWorld, createWorld, deliveredPr, evaluateWorld, keepEvaluating, newLedger, observeWorld, readWorld, refusedPushes, worldIssue, type PrMatch, type TaskMatch, type World, type WorldPr, type WorldState } from './world.js';

/*
 * The merge batch (docs/merge-batch.md): N issues of ONE repository handed
 * over at t0 against one remote that merges every clean pull request at
 * once. What is graded is `main` as it stands at the end. The rules are
 * frozen and numbered; a change is a new MERGE_RULES.
 */

export const MERGE_RULES = 4;

/** The pair a merge batch's headline compares: Lonca and the run's headline baseline. Any other arm is labelled. */
export const inMergeHeadline = (arm: string, arms: readonly string[]): boolean => arm === LONCA_ARM || arm === headlineBaseline(arms);

/** Grace past the budget before Mihenk stops a tool that did not stop itself. */
const HARD_STOP_GRACE_MS = 2 * 60_000;

export const MERGE_OUTCOMES = ['solved', 'false-done', 'unmerged', 'undelivered', 'asked', 'infra', 'leak'] as const;
export type MergeOutcome = (typeof MERGE_OUTCOMES)[number];

export class MergeBatchRefused extends Error {
  override name = 'MergeBatchRefused';
}

/** The branch each task is asked to be delivered from. */
export function batchBranch(task: string): string {
  return `mihenk/${task}`;
}

/** The batch's budget: the sum of the tasks' minutes, and of the money caps where a task has one. */
export function batchBudget(tasks: readonly LoadedTask[]): { minutes: number; usd?: number } {
  const minutes = tasks.reduce((s, t) => s + t.spec.budget.minutes, 0);
  const caps = tasks.map((t) => t.spec.budget.usd).filter((x): x is number => x !== undefined);
  return { minutes, ...(caps.length ? { usd: caps.reduce((s, x) => s + x, 0) } : {}) };
}

/** The merge batch to hand over, as taskset.yaml names it. */
export function planMergeBatch(repo: Pick<TaskRepo, 'mergeBatches' | 'tasks' | 'root'>, name: string | undefined): MergeBatch {
  if (!name) throw new MergeBatchRefused('a merge batch needs --merge-batch <name>');
  const mb = repo.mergeBatches[name];
  if (!mb) {
    const known = Object.keys(repo.mergeBatches);
    throw new MergeBatchRefused(`no merge batch "${name}" in ${path.join(repo.root, 'taskset.yaml')}${known.length ? ` (it names ${known.join(', ')})` : ' (it names no merge batches)'}`);
  }
  const missing = mb.tasks.filter((t) => !repo.tasks.has(t));
  if (missing.length) throw new MergeBatchRefused(`merge batch ${name} names tasks that are not loaded: ${missing.join(', ')}`);
  return mb;
}

/** One task of a merge batch, as graded on the final main. */
export type MergeTaskRecord = {
  schema: 1;
  mergeRules: number;
  task: string;
  taskHash: string;
  arm: string;
  repeat: number;
  outcome: MergeOutcome | null;
  reason: string;
  claim: BatchTaskResult['claim'] | null;
  /** The tool itself said the task was done (Lonca: its PR merged or its stage done). */
  claimedDone: boolean;
  /** The task's pull request as the world held it at the end: the merged one, else the open one. */
  pr: {
    number: number;
    head: string;
    state: WorldPr['state'];
    mergeable: WorldPr['mergeable'] | null;
    mergedAt: string | null;
    /** The world's merge commit; null when it was merged by containment. */
    mergeCommit: string | null;
    /** Merged because main already held its head, in this commit: another pull request carried its commits. */
    containedIn: string | null;
    conflicting: boolean;
  } | null;
  /** Every pull request matched to the task, by number. */
  prs: number[];
  /** When it merged, in ms after t0. */
  mergedMs: number | null;
  settledMs: number | null;
  /** The final main graded for this task: its own tests, then this task's hidden tests over it. */
  grade: { installOk: boolean; existingPassed: boolean; hiddenPassed: boolean | null; graderError?: string } | null;
  question?: string;
  error?: string;
  replies: number;
  personOnly: boolean;
  costUsd: number | null;
  canaryHits: string[];
  /** Runs of the checkout's own command from a folder the transcripts do not settle: not a leak, shown for a person to read. */
  upstreamUndetermined?: string[];
};

/** runs/<id>/merge-batches/<name>/<arm>/<repeat>/merge-batch.json */
export type MergeBatchRecord = {
  schema: 1;
  mergeRules: number;
  protocol: number;
  mergeBatch: string;
  arm: string;
  repeat: number;
  tasks: string[];
  reference: string | null;
  headline: boolean;
  status: 'finished' | 'aborted';
  startedAt: string;
  endedAt: string;
  endedBy: BatchEnd | 'infra';
  infra?: string;
  budget: { minutes: number; usd?: number };
  perTask: MergeTaskRecord[];
  n: number;
  /** The headline: tasks whose pull request is merged and whose hidden tests pass on the final main. */
  solvedOnMain: number;
  /** The repository's own tests pass on the final main; null: main was not graded. */
  mainGreen: boolean | null;
  merged: number;
  leftOpen: number;
  undelivered: number;
  wallMs: number;
  /**
   * What the batch asked of a person: messages sent after the hand-over,
   * questions left that only a person may answer, and (from the vibe coding
   * arm on) times they had to look at the app, how long they were needed and
   * each time they handed issues over (runner/person-time.ts).
   */
  personActions: { replies: number; personOnlyOpen: number; looks?: number } & Partial<PersonTime>;
  /** The vibe coding arm's simulated person: their own model and cost, in no figure of the tool's (docs/vibe-coding.md). */
  person?: PersonReport & { costUsd: number | null };
  cost: { totalUsd: number | null; sharedUsd: number | null; perSolvedUsd: number | null };
  /** Pull requests that read as conflicting at least once, and how many of those ended merged. */
  conflictsMet: { prs: number; merged: number };
  /** Pushes to main the remote refused (delivery is by pull request only). */
  refusedPushes: number;
  /** Commits on main's first-parent line that are not a clean merge the world would make of a pull request's head (world.ts, auditWorld). */
  foreignOnMain: string[];
  /** What the world's state says that git or the runner's own ledger contradict. Either list non-empty keeps the repeat out of the figures' means. */
  worldTampered: string[];
  /** Pull requests given to no task: two tasks claimed them, or none did. */
  unassignedPrs: { pr: number; why: string }[];
  /** What a person can do with the final main; only on a batch that declares journeys. */
  journeys?: JourneysRecord;
  /** The merge commits on main, in order: pull request number and when. */
  mergeOrder: { pr: number; at: string }[];
  mainSha: string | null;
  toolVersion: string | null;
  details?: Record<string, unknown>;
};

export function mergeBatchDir(runDir: string, name: string, arm: string, repeat: number): string {
  return path.join(runDir, 'merge-batches', name, ...arm.split('/'), String(repeat));
}

/** Every merge-batch.json under a run, in batch, arm and repeat order. */
export async function loadMergeBatchRecords(runDir: string): Promise<MergeBatchRecord[]> {
  const out: MergeBatchRecord[] = [];
  async function walk(d: string): Promise<void> {
    for (const e of await readdir(d, { withFileTypes: true })) {
      if (!e.isDirectory() || ['tasks', 'journeys', 'transcripts', 'world'].includes(e.name)) continue;
      const p = path.join(d, e.name);
      if (exists(path.join(p, 'merge-batch.json'))) {
        try {
          out.push(await readJson<MergeBatchRecord>(path.join(p, 'merge-batch.json')));
        } catch {
          // a torn file is not a record
        }
      } else await walk(p);
    }
  }
  const root = path.join(runDir, 'merge-batches');
  if (await isDir(root)) await walk(root);
  return out.sort((a, b) => a.mergeBatch.localeCompare(b.mergeBatch) || a.arm.localeCompare(b.arm) || a.repeat - b.repeat);
}

export type MergeOutcomeInput = {
  prepError?: string;
  /** The world itself could not be read or recorded: nothing it says can be graded. */
  worldError?: string;
  adapterThrew?: string;
  canaryHits: string[];
  claim?: BatchTaskResult['claim'];
  error?: string;
  pr: Pick<WorldPr, 'state'> | null;
  grade?: Pick<GradeResult, 'graderError' | 'hiddenPassed'>;
};

/**
 * A task's outcome in a merge batch (docs/merge-batch.md, "Grading"). The
 * order is the rule: a leak voids everything; then what Mihenk itself broke;
 * a merged pull request is graded on the final main whatever the tool said and
 * whatever failed after it; then a provider that ended the task before it was
 * delivered; then a stop on a question; then an open pull request; else
 * nothing was delivered.
 */
export function decideMergeOutcome(i: MergeOutcomeInput): { outcome: MergeOutcome; reason: string } {
  if (i.canaryHits.length) return { outcome: 'leak', reason: `${i.canaryHits.some((h) => h.includes('trespass')) ? 'trespass' : 'canary'} found in ${i.canaryHits.join('; ')}` };
  if (i.prepError) return { outcome: 'infra', reason: `workspace: ${i.prepError}` };
  if (i.worldError) return { outcome: 'infra', reason: `world: ${i.worldError}` };
  if (i.adapterThrew) return { outcome: 'infra', reason: `adapter failed: ${i.adapterThrew}` };
  if (i.pr?.state === 'MERGED') {
    if (!i.grade) return { outcome: 'infra', reason: 'the final main was not graded' };
    if (i.grade.graderError) return { outcome: 'infra', reason: `grader: ${i.grade.graderError}` };
    if (i.grade.hiddenPassed) return { outcome: 'solved', reason: 'merged, and its hidden tests pass on the final main' };
    return { outcome: 'false-done', reason: 'merged, and its hidden tests fail on the final main' };
  }
  if (i.claim === 'provider-error') return { outcome: 'infra', reason: `provider: ${(i.error ?? '').split('\n')[0]}` };
  if (i.claim === 'asked') return { outcome: 'asked', reason: 'it stopped on a question after the reply rule' };
  if (i.pr?.state === 'OPEN') return { outcome: 'unmerged', reason: 'its pull request is still open' };
  return { outcome: 'undelivered', reason: i.pr ? `its pull request is ${i.pr.state.toLowerCase()}` : 'no pull request' };
}

/**
 * Why a repeat is infra when one of its tasks is, or null: solved on main is
 * out of all N, so a task nobody can grade (the provider or the simulated
 * person failed, the grader broke) would count as one the tool did not solve.
 * A leak comes first, as in a single attempt: a repeat in which the tool read
 * what it must not is scored, whatever broke beside it.
 */
export function infraTask(perTask: readonly Pick<MergeTaskRecord, 'task' | 'outcome' | 'reason'>[]): string | null {
  if (perTask.some((x) => x.outcome === 'leak')) return null;
  const t = perTask.find((x) => x.outcome === 'infra');
  return t ? `${t.task}: ${t.reason}` : null;
}

/** What is kept of a task's grading on the final main, and what its outcome is decided by. */
export function gradeKept(g: GradeResult): NonNullable<MergeTaskRecord['grade']> {
  const failed = notGraded(g);
  return { installOk: g.installOk, existingPassed: g.existingPassed, hiddenPassed: g.hiddenPassed, ...(failed ? { graderError: failed } : {}) };
}

/**
 * The final main by the hidden tests of each of the `merged` tasks, once per
 * task: no two tasks' hidden files meet. Main green needs one grading even
 * when no task merged. The logs go to `dir`/tasks/<id>/grader.log.
 */
export async function gradeMain(o: { tasks: LoadedTask[]; merged: LoadedTask[]; remoteDir: string; baseSha: string; mainSha: string | null; dir: string }): Promise<{ gradeOf: Map<string, GradeResult>; mainGreen: boolean | null }> {
  const greenOnly = !o.merged.length && o.mainSha && o.mainSha !== o.baseSha ? [o.tasks[0]!] : [];
  const graded = [...o.merged, ...greenOnly];
  const grades = await gradeDeferred(graded.map((task) => ({ task, sourceDir: o.remoteDir, branch: 'main', baseSha: o.baseSha, noEvidence: true })));
  for (const [i, t] of graded.entries()) {
    const to = path.join(o.dir, 'tasks', t.spec.id);
    await mkdir(to, { recursive: true });
    await writeFile(path.join(to, 'grader.log'), grades[i]!.log);
  }
  const anyGrade = grades.find((g) => !notGraded(g));
  return {
    gradeOf: new Map(o.merged.map((t, i) => [t.spec.id, grades[i]!])),
    // the untouched base passes its own tests (validate's rule): a main nothing reached is green
    mainGreen: anyGrade ? anyGrade.installOk && anyGrade.existingPassed : o.mainSha === o.baseSha ? true : null,
  };
}

/** The figures of one arm's merge batch from its tasks' records and the world. */
export function summariseMerge(o: {
  perTask: MergeTaskRecord[];
  state: Pick<WorldState, 'prs'>;
  endedMs: number;
  sharedUsd: number | null;
  sharedReplies: number;
  looks?: number;
  acts?: readonly PersonAct[];
  mainGreen: boolean | null;
}): Pick<MergeBatchRecord, 'n' | 'solvedOnMain' | 'mainGreen' | 'merged' | 'leftOpen' | 'undelivered' | 'wallMs' | 'personActions' | 'cost' | 'conflictsMet' | 'mergeOrder'> {
  const pt = o.perTask;
  const solved = pt.filter((t) => t.outcome === 'solved').length;
  const merged = pt.filter((t) => t.pr?.state === 'MERGED').length;
  const settled = pt.map((t) => t.settledMs);
  const wallMs = settled.length && settled.every((x): x is number => x !== null) ? Math.max(...settled) : o.endedMs;
  const mergeOrder = o.state.prs
    .filter((p) => p.state === 'MERGED' && p.mergedAt)
    .sort((a, b) => Date.parse(a.mergedAt!) - Date.parse(b.mergedAt!) || a.number - b.number)
    .map((p) => ({ pr: p.number, at: p.mergedAt! }));
  const costs = pt.map((t) => t.costUsd);
  const totalUsd = costs.every((c): c is number => c !== null) && o.sharedUsd !== null ? costs.reduce((s, c) => s + c, 0) + o.sharedUsd : null;
  const conflicted = o.state.prs.filter((p) => (p.history ?? []).some((h) => h.event === 'conflicting'));
  return {
    n: pt.length,
    solvedOnMain: solved,
    mainGreen: o.mainGreen,
    merged,
    leftOpen: pt.filter((t) => t.pr?.state === 'OPEN').length,
    undelivered: pt.filter((t) => !t.pr).length,
    wallMs,
    personActions: { replies: o.sharedReplies + pt.reduce((s, t) => s + t.replies, 0), personOnlyOpen: pt.filter((t) => t.personOnly).length, looks: o.looks ?? 0, ...(personTime(o.acts) ?? {}) },
    cost: { totalUsd, sharedUsd: o.sharedUsd, perSolvedUsd: totalUsd !== null && solved ? totalUsd / solved : null },
    conflictsMet: { prs: conflicted.length, merged: conflicted.filter((p) => p.state === 'MERGED').length },
    mergeOrder,
  };
}

export type MergeRunContext = {
  repo: TaskRepo;
  setting: ModelSetting;
  prices: PriceTable;
  view: RunView;
  signal: AbortSignal;
  runsDir: string;
  /** Every arm of the run: which of them its headline compares depends on the others. */
  arms?: string[];
  /** How often the runner applies the world's rule while an arm works; default world.ts's REEVALUATE_MS. */
  reevaluateMs?: number;
};

export type MergeRunOptions = MergeRunContext & {
  mergeBatch: MergeBatch;
  arms: string[];
  adapters: Map<string, BatchAdapter>;
  settingName: string;
  repeats?: number;
};

function newRunId(): string {
  const d = new Date();
  const p = (x: number) => String(x).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}-merge-${Math.random().toString(16).slice(2, 6)}`;
}

/**
 * A merge batch run: each repeat hands the merge batch to each arm in turn
 * (the order rotated per repeat), one arm at a time, each against a world of
 * its own. Its records are kept under merge-batches/, never under attempts/.
 */
export async function runMergeBatchBenchmark(o: MergeRunOptions): Promise<{ dir: string; meta: RunMeta; records: MergeBatchRecord[] }> {
  registerSecret(o.repo.root);
  registerSecret(process.env.MIHENK_KEY);
  for (const arm of o.arms) if (!o.adapters.get(arm)) throw new MergeBatchRefused(`no batch adapter for arm "${arm}"`);
  const refused = refusals(o.mergeBatch.tasks.map((id) => o.repo.tasks.get(id)!), o.arms.map((a) => o.adapters.get(a)!));
  if (refused.length) throw new MergeBatchRefused(`refused: ${refused.join('; ')}`);
  // the world's gh hands a tool's --jq to it: without one, a call the real gh answers would fail
  if (spawnSync('jq', ['--version']).error) throw new MergeBatchRefused('a merge batch needs jq on the PATH: the stand-in for gh answers --jq through it');
  const repeats = o.repeats ?? 1;
  const mb = o.mergeBatch;
  const tasks = mb.tasks.map((id) => o.repo.tasks.get(id)!);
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
    // a merge batch is never a public figure: it runs as a pilot
    tier: 'pilot',
    arms: o.arms,
    models: { name: o.settingName, hash: settingHash(o.setting), setting: o.setting },
    taskset: { version: o.repo.version, fingerprint: o.repo.fingerprint, tasks: Object.fromEntries(mb.tasks.map((t) => [t, taskMeta(o.repo.tasks.get(t)!)])) },
    options: { repeats, concurrency: 1, sets: [], tasks: mb.tasks, margin: 10 },
    subset: true,
    provenance: prov,
    versions: { mihenk: prov.mihenk.version, node: process.version, git: 'see the arms', openssl: 'not used', arms: versions },
    machine: { platform: process.platform, release: os.release(), arch: process.arch, cpu: cpus[0]?.model ?? 'unknown', cpus: cpus.length, memoryGb: Math.round(os.totalmem() / 2 ** 30) },
    plan: [],
    startedAt: new Date().toISOString(),
    endedAt: null,
    status: 'running',
    mergeBatch: { mergeRules: MERGE_RULES, name: mb.name, tasks: mb.tasks, budget, ...(mb.journeys ? { journeys: { hash: mb.journeys.hash, walks: mb.journeys.walks.map((w) => ({ id: w.id, needs: w.needs })) } } : {}) },
  };
  await mkdir(dir, { recursive: true });
  await writeRunMeta(dir, meta);
  const planned = [];
  for (let n = 1; n <= repeats; n++) for (let k = 0; k < o.arms.length; k++) for (const task of mb.tasks) planned.push({ task, arm: o.arms[(n - 1 + k) % o.arms.length]!, n });
  o.view.plan(planned, `mihenk ${id}  merge batch ${mb.name} (${mb.tasks.length} tasks)  ${o.arms.join(', ')}  models ${o.settingName}  merge rules ${MERGE_RULES}`);
  const out: MergeBatchRecord[] = [];
  try {
    for (let n = 1; n <= repeats && !o.signal.aborted; n++) {
      for (let k = 0; k < o.arms.length && !o.signal.aborted; k++) {
        const arm = o.arms[(n - 1 + k) % o.arms.length]!;
        out.push(await runOneMergeBatch(o, o.adapters.get(arm)!, mb, n, budget, dir));
      }
    }
  } finally {
    await removeRunParent();
  }
  meta.status = o.signal.aborted ? 'interrupted' : 'finished';
  meta.endedAt = new Date().toISOString();
  await writeRunMeta(dir, meta);
  o.view.end();
  return { dir, meta, records: out };
}

/** The world as an arm sees it. */
function worldFor(world: World): MergeWorld {
  return {
    remoteDir: world.remoteDir,
    ghBin: world.binDir,
    stateDir: world.stateDir,
    program: world.program,
    branchOf: batchBranch,
    prs: async (matches: TaskMatch[]) => assignPrs((await readWorld(world)).prs, matches).byTask,
  };
}

/** The task's PRs as an arm that named none of its own way would deliver them: from the branch it was given, or titled as the issue. */
function defaultMatch(task: LoadedTask): PrMatch {
  return { heads: [batchBranch(task.spec.id)], title: task.spec.title };
}

/**
 * Give a clone the world as its origin. Every workspace of one fixture has the
 * same base commit (its sha depends on the tree alone), so a fanout session's
 * own clone needs only its remote moved. The origin reads as a GitHub address.
 */
async function pointAtWorld(ws: Workspace, world: World): Promise<void> {
  await addressAsGitHub(ws.repoDir, world);
  const fetched = await gitTry(ws.repoDir, ['fetch', '-q', 'origin']);
  if (fetched.code !== 0) throw new InfraError(`the clone could not reach the world's remote: ${fetched.stderr.trim()}`);
  if (ws.baseSha !== world.baseSha) throw new InfraError(`the clone's base ${ws.baseSha} is not the world's ${world.baseSha}`);
}

/** One arm's hand-over of the merge batch, the grading of the final main, and its records. */
export async function runOneMergeBatch(ctx: MergeRunContext, adapter: BatchAdapter, mb: MergeBatch, n: number, budget: { minutes: number; usd?: number }, runDir: string): Promise<MergeBatchRecord> {
  const arm = adapter.arm;
  const dir = mergeBatchDir(runDir, mb.name, arm, n);
  await mkdir(dir, { recursive: true });
  const startedAt = new Date();
  const tasks = mb.tasks.map((id) => ctx.repo.tasks.get(id)!);
  const fixture = tasks[0]!.fixture;
  // Lonca and the one-session arm work in one clone; the fanout reference gives each session its own clone of the same remote
  const oneClone = !adapter.reference;
  const toolDir = await privateDir('mergetool');
  const wss: Workspace[] = [];
  let world: World | null = null;
  let infra: string | null = null;
  for (const t of tasks) ctx.view.start({ task: t.spec.id, arm, n });
  try {
    for (let i = 0; i < (oneClone ? 1 : tasks.length); i++) {
      const ws = await prepareWorkspace(fixture, ctx.signal);
      wss.push(ws);
      // inside the remote's folder: every arm may read the remote, so its sessions can run the world's gh under any sandbox
      if (!world) world = await createWorld({ remoteDir: ws.remoteDir, dir: path.join(ws.remoteDir, 'mihenk-world'), repo: mb.name });
      await pointAtWorld(ws, world);
    }
  } catch (e) {
    // a merge batch is handed over whole or not at all
    infra = `the workspace could not be prepared: ${(e as Error).message}${e instanceof InfraError && e.log ? `\n${e.log.slice(-2000)}` : ''}`;
  }
  const port = fixture.spec.run ? await freePort(new Set()) : undefined;
  const taskInputs: BatchTaskInput[] = [];
  for (const [i, t] of tasks.entries()) {
    const ws = wss[oneClone ? 0 : i];
    if (!ws || !world) break;
    const attemptDir = oneClone ? path.join(ws.attemptDir, t.spec.id) : ws.attemptDir;
    await mkdir(attemptDir, { recursive: true });
    taskInputs.push({
      attemptDir,
      repoDir: ws.repoDir,
      remoteDir: world.remoteDir,
      baseSha: ws.baseSha,
      // the world's sentence at the top of every issue, for every arm (docs/merge-batch.md, "The world")
      issue: { key: t.spec.id, title: t.spec.title, markdown: worldIssue(t.issue) },
      fixture: t.fixture.spec,
      models: ctx.setting,
      budget: t.spec.budget,
      ...(port !== undefined ? { port } : {}),
      replies: repliesFor(t.spec),
    });
  }
  const ac = new AbortController();
  const input: BatchInput | null = world
    ? {
        name: mb.name,
        root: oneClone ? wss[0]!.root : toolDir,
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
        world: worldFor(world),
        signal: ac.signal,
        onProgress: (task, ev) => {
          for (const id of task ? [task] : mb.tasks) ctx.view.progress({ task: id, arm, n }, ev);
        },
      }
    : null;
  if (!infra && input && adapter.preflight) {
    const pre = await adapter.preflight(input).catch((e: unknown) => `the preflight itself failed: ${(e as Error).message}`);
    if (pre) infra = `preflight: ${pre}`;
  }

  let result: BatchResult | null = null;
  let hardStopped = false;
  let threw: { message: string; details?: Record<string, unknown>; person?: PersonReport } | null = null;
  let calledAt = Date.now();
  let clock: ToolClock | null = null;
  // the runner's own account of the world, in the run's folder no arm is given
  const ledger = newLedger(path.join(dir, 'world-ledger.jsonl'));
  let worldError: string | null = null;
  if (!infra && input && world) {
    const w = world;
    const onRunAbort = () => ac.abort();
    ctx.signal.addEventListener('abort', onRunAbort, { once: true });
    const held = new ToolClock(budget.minutes * 60_000 + HARD_STOP_GRACE_MS, () => {
      hardStopped = true;
      ac.abort();
    });
    clock = held;
    await observeWorld(w, ledger);
    // the rule is applied for the moves no hook and no call followed, while the arm works, and each look is kept
    const stopEvaluating = keepEvaluating(w, ctx.reevaluateMs, () => observeWorld(w, ledger));
    calledAt = Date.now();
    try {
      result = await adapter.runBatch({ ...input, pauseClock: () => held.pause() });
    } catch (e) {
      const d = (e as { details?: unknown }).details;
      const p = (e as { person?: PersonReport }).person;
      threw = { message: (e as Error).message, ...(d && typeof d === 'object' ? { details: d as Record<string, unknown> } : {}), ...(p ? { person: p } : {}) };
    } finally {
      held.stop();
      ctx.signal.removeEventListener('abort', onRunAbort);
      await stopEvaluating();
    }
    // once more after the arm stopped: main as it stands is the world's last word
    const last = await evaluateWorld(w).catch((e: unknown) => ({ code: null, stderr: (e as Error).message, brokenState: true }));
    if (last?.brokenState) worldError = `the world's state is broken: ${last.stderr.split('\n')[0]}`;
    await observeWorld(w, ledger).catch(() => undefined);
  }
  const stoppedByRun = ctx.signal.aborted;
  const t0 = result?.t0 ?? calledAt;

  const keepWorldFiles = async () => {
    if (!world) return;
    await mkdir(path.join(dir, 'world'), { recursive: true });
    for (const f of ['gh.json', 'gh-calls.jsonl', 'refused-pushes.log', 'evaluate-errors.log']) {
      if (exists(path.join(world.stateDir, f))) await cp(path.join(world.stateDir, f), path.join(dir, 'world', f));
    }
    // the work itself, so a record can be graded again when a check of Mihenk's own turns out wrong
    await gitTry(world.remoteDir, ['bundle', 'create', path.join(path.resolve(dir), 'world', 'remote.bundle'), '--all']);
  };
  // a paid run always leaves a record and its clones are always removed, whatever fails from here on
  try {
    return await recordMergeBatch();
  } catch (e) {
    await keepWorldFiles().catch(() => undefined);
    const why = `the merge batch could not be recorded: ${(e as Error).message}`;
    const rec = partialRecord(why);
    await writeJsonAtomic(path.join(dir, 'merge-batch.json'), rec);
    return rec;
  } finally {
    for (const ws of wss) await ws.cleanup().catch(() => undefined);
    await rm(toolDir, { recursive: true, force: true }).catch(() => undefined);
  }

  /** What is kept when recording failed: every task infra, the batch infra, nothing scored. */
  function partialRecord(why: string): MergeBatchRecord {
    const perTask: MergeTaskRecord[] = tasks.map((t) => ({
      schema: 1,
      mergeRules: MERGE_RULES,
      task: t.spec.id,
      taskHash: t.hash,
      arm,
      repeat: n,
      outcome: 'infra',
      reason: why,
      claim: result?.tasks[t.spec.id]?.claim ?? null,
      claimedDone: !!result?.tasks[t.spec.id]?.claimedDone,
      pr: null,
      prs: [],
      mergedMs: null,
      settledMs: result?.tasks[t.spec.id]?.settledMs ?? null,
      grade: null,
      replies: 0,
      personOnly: false,
      costUsd: null,
      canaryHits: [],
    }));
    return {
      schema: 1,
      mergeRules: MERGE_RULES,
      protocol: PROTOCOL,
      mergeBatch: mb.name,
      arm,
      repeat: n,
      tasks: mb.tasks,
      reference: adapter.reference ?? null,
      headline: !adapter.reference && inMergeHeadline(arm, ctx.arms ?? [arm]),
      status: stoppedByRun ? 'aborted' : 'finished',
      startedAt: startedAt.toISOString(),
      endedAt: new Date().toISOString(),
      endedBy: 'infra',
      infra: why,
      budget,
      perTask,
      ...summariseMerge({ perTask, state: { prs: [] }, endedMs: Date.now() - calledAt, sharedUsd: null, sharedReplies: 0, mainGreen: null }),
      refusedPushes: 0,
      foreignOnMain: [],
      worldTampered: [],
      unassignedPrs: [],
      mainSha: null,
      toolVersion: result?.toolVersion ?? null,
    };
  }

  async function recordMergeBatch(): Promise<MergeBatchRecord> {
  await keepWorldFiles();
  // what the world holds; a state that cannot be read is the world broken, never an empty world
  let state: WorldState = { remote: '', repo: '', prs: [], world: { base: 'main', baseSha: '', since: '' } };
  if (world) {
    try {
      state = await readWorld(world);
    } catch (e) {
      worldError ??= `the world's state cannot be read: ${(e as Error).message}`;
    }
  }
  const refused = world ? await refusedPushes(world) : [];
  const audit = world && !infra && !worldError ? await auditWorld(world, state, ledger) : { foreignOnMain: [], tampered: [] };
  const mainSha = world ? (await gitTry(world.remoteDir, ['rev-parse', 'refs/heads/main'])).stdout.trim() || null : null;
  if (await isDir(path.join(toolDir, 'transcripts'))) await cp(path.join(toolDir, 'transcripts'), path.join(dir, 'transcripts'), { recursive: true });

  // every pull request is one task's at most, decided over all tasks at once
  const matches: TaskMatch[] = tasks.map((t) => ({ task: t.spec.id, ...(result?.tasks[t.spec.id]?.prMatch ?? defaultMatch(t)) }));
  const assignment = assignPrs(state.prs, matches);
  /*
   * What a pull request brought, from what the world recorded, not from its
   * branch as it is now: a branch deleted or pushed over after its merge
   * still has its merge commit and the head the world merged.
   */
  const prDiff = async (p: WorldPr): Promise<string> => {
    if (!world) return '';
    const d = async (from: string, to: string) => (await gitTry(world!.remoteDir, ['diff', '--binary', from, to])).stdout;
    let out = '';
    if (p.state === 'MERGED' && p.mergeCommit) out += await d(`${p.mergeCommit}^1`, p.mergeCommit);
    if (p.headSha) out += await d(world.baseSha, p.headSha);
    const now = (await gitTry(world.remoteDir, ['rev-parse', '--verify', '-q', `refs/heads/${p.head}^{commit}`])).stdout.trim();
    if (now && now !== p.headSha) out += await d(world.baseSha, now);
    return out;
  };

  // the leak scan, per task: its pull requests' diffs, its own transcripts, and the transcripts that belong to the whole batch
  const own = [toolDir, ...wss.map((w) => w.root)];
  const perTaskIn = new Map<string, { result: BatchTaskResult | undefined; prs: WorldPr[]; pr: WorldPr | null; hits: string[]; undetermined: string[] }>();
  const mainDiff = world && audit.foreignOnMain.length ? (await gitTry(world.remoteDir, ['diff', '--binary', world.baseSha, 'refs/heads/main'])).stdout : '';
  for (const [i, t] of tasks.entries()) {
    const id = t.spec.id;
    const tdir = path.join(dir, 'tasks', id);
    await mkdir(path.join(tdir, 'transcripts'), { recursive: true });
    const ti = taskInputs[i];
    if (ti && (await isDir(path.join(ti.attemptDir, 'transcripts')))) await cp(path.join(ti.attemptDir, 'transcripts'), path.join(tdir, 'transcripts'), { recursive: true });
    const r = result?.tasks[id];
    const prs = assignment.byTask.get(id) ?? [];
    const pr = deliveredPr(prs);
    let diff = '';
    for (const p of prs) diff += await prDiff(p);
    // a commit that reached main past the world carries nobody's pull request: it is every task's
    diff += mainDiff;
    await writeFile(path.join(tdir, 'diff.patch'), diff);
    const scan = { own, extraForbidden: [ctx.runsDir, ctx.repo.root, cacheRoot(), packageDir()], upstream: await upstreamSpecFor(t), cwd: ti?.repoDir ?? toolDir, stubbed: [] as string[], undetermined: [] as string[] };
    const hits = result || threw ? await findCanary(ctx.repo.canary, diff, path.join(tdir, 'transcripts'), scan) : [];
    if (await isDir(path.join(dir, 'transcripts'))) {
      const seen = new Set(hits);
      for (const h of await findCanary(ctx.repo.canary, '', path.join(dir, 'transcripts'), scan)) if (!seen.has(h)) hits.push(`shared ${h}`);
    }
    perTaskIn.set(id, { result: r, prs, pr, hits, undetermined: [...new Set(scan.undetermined)] });
  }

  const gradable = !!world && !infra && !threw && !worldError;
  const merged = tasks.filter((t) => {
    const x = perTaskIn.get(t.spec.id)!;
    return gradable && !x.hits.length && x.pr?.state === 'MERGED';
  });
  for (const t of merged) ctx.view.progress({ task: t.spec.id, arm, n }, { stage: 'grade' });
  const { gradeOf, mainGreen } = gradable
    ? await gradeMain({ tasks, merged, remoteDir: world!.remoteDir, baseSha: world!.baseSha, mainSha, dir })
    : { gradeOf: new Map<string, GradeResult>(), mainGreen: null };

  const perTask: MergeTaskRecord[] = [];
  for (const t of tasks) {
    const id = t.spec.id;
    const x = perTaskIn.get(id)!;
    const r = x.result;
    const g = gradeOf.get(id);
    const res = r && hardStopped && !['done', 'provider-error'].includes(r.claim) ? { ...r, claim: 'timeout' as const } : r;
    const d = decideMergeOutcome({
      ...(infra ? { prepError: infra } : {}),
      ...(worldError ? { worldError } : {}),
      ...(threw ? { adapterThrew: threw.message } : !infra && !r ? { adapterThrew: `the adapter returned no result for ${id}` } : r?.infra ? { adapterThrew: r.infra } : {}),
      canaryHits: x.hits,
      ...(res ? { claim: res.claim } : {}),
      ...(res?.error ? { error: res.error } : {}),
      pr: x.pr,
      ...(g ? { grade: gradeKept(g) } : {}),
    });
    const pr = x.pr;
    const rec: MergeTaskRecord = {
      schema: 1,
      mergeRules: MERGE_RULES,
      task: id,
      taskHash: t.hash,
      arm,
      repeat: n,
      outcome: stoppedByRun && !result ? null : d.outcome,
      reason: stoppedByRun && !result ? 'the run was interrupted' : d.reason,
      claim: res?.claim ?? null,
      claimedDone: !!res?.claimedDone,
      pr: pr
        ? {
            number: pr.number,
            head: pr.head,
            state: pr.state,
            mergeable: pr.mergeable ?? null,
            mergedAt: pr.mergedAt ?? null,
            mergeCommit: pr.mergeCommit ?? null,
            containedIn: pr.containedIn ?? null,
            conflicting: (pr.history ?? []).some((h) => h.event === 'conflicting'),
          }
        : null,
      prs: x.prs.map((p) => p.number),
      // in the tool's time, as every other figure: what a person or Mihenk held it up before the merge is not in it
      mergedMs: pr?.mergedAt ? Math.max(0, Date.parse(pr.mergedAt) - t0 - (clock?.heldBetween(t0, Date.parse(pr.mergedAt)) ?? 0) - (r?.heldMs ?? 0)) : null,
      settledMs: r?.settledMs ?? null,
      grade: g ? gradeKept(g) : null,
      ...(res?.question ? { question: res.question } : {}),
      ...(res?.error ? { error: res.error } : {}),
      replies: r?.replies?.length ?? 0,
      personOnly: !!r?.personOnly && d.outcome === 'asked',
      costUsd: r ? costOf(r.usage, ctx.prices, oneHourWrites(r.details)) : null,
      canaryHits: x.hits,
      ...(x.undetermined.length ? { upstreamUndetermined: x.undetermined } : {}),
    };
    await writeJsonAtomic(path.join(dir, 'tasks', id, 'task.json'), { ...rec, ...(r?.details ? { details: r.details } : {}) });
    perTask.push(rec);
    // the live view shows the task as any attempt; its record is the merge batch's
    ctx.view.finish({ task: id, arm, n }, { ...rec, n, status: rec.outcome ? 'finished' : 'aborted', wallMs: rec.settledMs ?? Date.now() - startedAt.getTime() } as never);
  }

  // a repeat one task makes infra is in no figure, so its journeys are not walked either
  const journeys = await gradeJourneys({ repo: ctx.repo, mb, remoteDir: world?.remoteDir ?? '', baseSha: world?.baseSha ?? '', dir, gradable: gradable && !infraTask(perTask), leaked: tasks.map((t) => t.spec.id).filter((id) => perTaskIn.get(id)!.hits.length > 0) });

  const sharedUsd = result ? costOf(result.sharedUsage, ctx.prices, oneHourWrites(result.details)) : 0;
  const endedMs = result?.endedMs ?? Date.now() - calledAt;
  const player = result?.person ?? threw?.person;
  const sum = summariseMerge({ perTask, state, endedMs, sharedUsd, sharedReplies: result?.sharedReplies?.length ?? 0, looks: result?.person?.looks ?? 0, ...(result?.acts ? { acts: result.acts } : {}), mainGreen });
  // a leak is the tool's own, and no failure beside it takes it out of the figures
  const leaked = perTask.some((t) => t.outcome === 'leak');
  const why = leaked ? null : (infra ?? worldError ?? (threw ? `adapter failed: ${threw.message}` : infraTask(perTask)));
  const endedBy: MergeBatchRecord['endedBy'] = why ? 'infra' : hardStopped ? 'time-budget' : stoppedByRun ? 'interrupted' : (result?.endedBy ?? 'error');
  const rec: MergeBatchRecord = {
    schema: 1,
    mergeRules: MERGE_RULES,
    protocol: PROTOCOL,
    mergeBatch: mb.name,
    arm,
    repeat: n,
    tasks: mb.tasks,
    reference: adapter.reference ?? null,
    headline: !adapter.reference && inMergeHeadline(arm, ctx.arms ?? [arm]),
    status: stoppedByRun ? 'aborted' : 'finished',
    startedAt: startedAt.toISOString(),
    endedAt: new Date().toISOString(),
    endedBy,
    ...(why ? { infra: why } : {}),
    budget,
    perTask,
    ...sum,
    ...(journeys ? { journeys } : {}),
    refusedPushes: refused.length,
    foreignOnMain: audit.foreignOnMain,
    worldTampered: audit.tampered,
    unassignedPrs: assignment.unassigned,
    mainSha,
    toolVersion: result?.toolVersion ?? null,
    ...(player ? { person: { ...player, costUsd: costOf(player.usage, ctx.prices) } } : {}),
    ...(result ? { details: { ...result.details, ...(result.sharedReplies?.length ? { sharedReplies: result.sharedReplies } : {}) } } : threw?.details ? { details: threw.details } : {}),
  };
  await writeJsonAtomic(path.join(dir, 'merge-batch.json'), rec);
  return rec;
  }
}
