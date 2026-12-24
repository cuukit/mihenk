import { randomBytes } from 'node:crypto';
import { cp, mkdir, readdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { registerSecret } from '../adapters/env.js';
import { freePort } from '../adapters/lonca/proc.js';
import type { Adapter, AttemptInput, AttemptResult } from '../adapters/types.js';
import type { PersonReport } from '../person/person.js';
import { findCanary } from '../grader/canary.js';
import { upstreamSpecFor } from '../grader/upstream.js';
import { gradeDeferred, type GradeInput, type GradeResult } from '../grader/grade.js';
import { INFRA_RULE_VERSION } from '../grader/infra.js';
import { decideOutcome } from '../grader/outcome.js';
import { MAX_INFRA_RETRIES, profileSummary } from '../figures/index.js';
import { integrityNext } from '../figures/integrity.js';
import { DEFAULT_RESAMPLES, DEFAULT_SEED } from '../figures/stats.js';
import { costOf, oneHourWrites, type PriceTable } from '../models/prices.js';
import { packageDir, settingHash, type ModelSetting } from '../models/settings.js';
import { openssl } from '../tasks/seal.js';
import { isHeldOut, type LoadedTask, type TaskRepo, type TaskSet } from '../tasks/types.js';
import type { RunView } from '../ui/live.js';
import { ToolClock } from '../util/clock.js';
import { exec } from '../util/exec.js';
import { exists, isDir, listFiles, readJson, sha256, writeJsonAtomic } from '../util/fs.js';
import { gitTry } from '../util/git.js';
import { removeRunParent, runParent, toolStarted } from '../util/private.js';
import { mihenkVersion } from '../util/version.js';
import { cacheRoot } from '../workspace/deps.js';
import { InfraError, prepareWorkspace, type Workspace } from '../workspace/prepare.js';
import { capsOf, matchBudget } from './budget.js';
import { personTime } from './person-time.js';
import { planAttempts, selectTasks, TIER_DEFAULTS } from './plan.js';
import { PROTOCOL, protocolHash, protocolOf, repliesFor } from './protocol.js';
import { attemptDir, loadRecordsChecked, setAside, writeRunMeta } from './store.js';
import type { AttemptRecord, MihenkBuild, PlannedAttempt, Provenance, RunMeta, TaskMeta, TaskSource, Tier } from './types.js';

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
  /** Where runs are stored: a place no tool may name. */
  runsDir: string;
  /** Per arm, the money cap per complexity tier that `--match-budget` set; absent: the task's own budget. */
  sharedBudgetUsd?: number;
  budgetCaps?: Record<string, Partial<Record<string, number | null>>>;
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

/**
 * Mihenk's own build: the commit and whether the checkout had uncommitted
 * changes (hashed, so two dirty builds on one commit differ), or only the
 * package version when it is not a git checkout of its own.
 */
export async function mihenkBuild(dir = packageDir()): Promise<MihenkBuild> {
  const version = await mihenkVersion();
  const top = await gitTry(dir, ['rev-parse', '--show-toplevel']);
  const real = (p: string) => realpath(p).catch(() => p);
  if (top.code !== 0 || (await real(top.stdout.trim())) !== (await real(dir))) return { version, sha: null, dirty: null, diffHash: null };
  const sha = (await gitTry(dir, ['rev-parse', 'HEAD'])).stdout.trim() || null;
  const status = (await gitTry(dir, ['status', '--porcelain', '--untracked-files=all'])).stdout;
  if (!status.trim()) return { version, sha, dirty: false, diffHash: null };
  const parts = [(await gitTry(dir, ['diff', 'HEAD', '--binary'])).stdout, status];
  for (const line of status.split('\n')) {
    if (!line.startsWith('?? ')) continue;
    const f = path.join(dir, line.slice(3));
    parts.push(await readFile(f).then((b) => sha256(b), () => 'unreadable'));
  }
  return { version, sha, dirty: true, diffHash: sha256(parts.join('\0')) };
}

/** A key order that does not depend on how the object was built. */
function stable(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(stable);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, stable((v as Record<string, unknown>)[k])]));
  return v;
}

/**
 * Prompt files only a merge batch reads (docs/merge-batch.md): left out of a
 * per-task run's hashes, so that adding or changing one does not make the
 * per-task runs since incomparable with the ones before it.
 */
export const BATCH_ONLY_PROMPTS = new Set(['claude-code/merge-batch.md']);

/** The arm whose attempts also read the simulated person's files (prompts/person/): hashed for it alone, so no other arm's runs differ by them. */
const PERSON_ARM = 'claude-code/vibe';

/**
 * The prompt files an arm reads: everything under prompts/<tool>/, where the
 * tool is the arm's first segment (claude-code and claude-code/prompted read prompts/claude-code/).
 * The vibe coding arm reads the simulated person's too. A merge batch run (`batch`) hashes the batch-only prompts too.
 */
export async function promptHashes(arms: string[], root = path.join(packageDir(), 'prompts'), o: { batch?: boolean } = {}): Promise<Record<string, Record<string, string>>> {
  const out: Record<string, Record<string, string>> = {};
  for (const arm of arms) {
    out[arm] = {};
    for (const tool of [arm.split('/')[0]!, ...(arm === PERSON_ARM ? ['person'] : [])]) {
      const dir = path.join(root, tool);
      if (!(await isDir(dir))) continue;
      for (const f of await listFiles(dir)) {
        const key = `${tool}/${f}`;
        if (BATCH_ONLY_PROMPTS.has(key) && !o.batch) continue;
        out[arm][key] = sha256(await readFile(path.join(dir, f)));
      }
    }
  }
  return out;
}

export async function provenance(arms: string[], prices: PriceTable, o: { batch?: boolean } = {}): Promise<Provenance> {
  const rule = path.join(packageDir(), 'docs', 'infra-rule.md');
  return {
    mihenk: await mihenkBuild(),
    prompts: await promptHashes(arms, undefined, o),
    prices: sha256(JSON.stringify(stable(prices))),
    infraRule: exists(rule) ? sha256(await readFile(rule)) : null,
    infraRuleVersion: INFRA_RULE_VERSION,
    protocol: PROTOCOL,
    protocolHash: protocolHash(),
  };
}

type Versions = RunMeta['versions'];

async function currentVersions(arms: string[], adapters: Map<string, Adapter>): Promise<Versions> {
  const armVersions: Record<string, Record<string, string>> = {};
  for (const arm of arms) armVersions[arm] = await adapters.get(arm)!.versions();
  return {
    mihenk: await mihenkVersion(),
    node: process.version,
    git: await toolVersion(['git', '--version']),
    openssl: await openssl().then((b) => toolVersion([b, 'version']), () => 'unavailable'),
    arms: armVersions,
  };
}

function buildName(b: MihenkBuild): string {
  if (!b.sha) return `version ${b.version} (not a git checkout)`;
  return `${b.sha.slice(0, 12)}${b.dirty ? ` with uncommitted changes ${b.diffHash?.slice(0, 8) ?? ''}` : ''}`;
}

/**
 * What changed between the start of a run and now, in words. A resume across
 * any of these would mix two different measurements in one run.
 */
export function resumeDifferences(meta: RunMeta, now: { fingerprint: string; settingHash: string; versions: Versions; provenance: Provenance }): string[] {
  const out: string[] = [];
  if (meta.taskset.fingerprint !== now.fingerprint) {
    out.push(`the task set changed (fingerprint ${meta.taskset.fingerprint.slice(0, 12)} → ${now.fingerprint.slice(0, 12)})`);
  }
  if (meta.models.hash !== now.settingHash) out.push(`the model setting "${meta.models.name}" changed`);
  const was = meta.provenance;
  if (!was) {
    out.push('the run recorded no Mihenk build, prompt or price hashes when it started');
  } else {
    const bw = was.mihenk;
    const bn = now.provenance.mihenk;
    if (bw.sha !== bn.sha || bw.diffHash !== bn.diffHash || (!bw.sha && bw.version !== bn.version)) out.push(`the Mihenk build changed (${buildName(bw)} → ${buildName(bn)})`);
    const arms = new Set([...Object.keys(was.prompts), ...Object.keys(now.provenance.prompts)]);
    for (const arm of arms) {
      const a = was.prompts[arm] ?? {};
      const b = now.provenance.prompts[arm] ?? {};
      for (const f of [...new Set([...Object.keys(a), ...Object.keys(b)])].sort()) {
        if (a[f] !== b[f]) out.push(`the prompt ${f} ${!a[f] ? 'was added' : !b[f] ? 'was removed' : 'changed'}`);
      }
    }
    if (was.prices !== now.provenance.prices) out.push('the price table changed');
    if (protocolOf(meta) !== (now.provenance.protocol ?? 1)) out.push(`the protocol changed (${protocolOf(meta)} → ${now.provenance.protocol ?? 1})`);
    else if (was.protocolHash !== now.provenance.protocolHash) out.push("the protocol's standing reply, reply limit or repository facts changed");
    // the rule decides which failures are infra; two versions in one run would count them two ways
    if (was.infraRuleVersion !== now.provenance.infraRuleVersion) {
      out.push(`the infra rule changed (version ${was.infraRuleVersion ?? 'not recorded'} → ${now.provenance.infraRuleVersion ?? 'not recorded'})`);
    }
  }
  const v = meta.versions;
  for (const k of ['node', 'git', 'openssl'] as const) if (v[k] !== now.versions[k]) out.push(`${k} changed (${v[k]} → ${now.versions[k]})`);
  for (const arm of meta.arms) {
    const a = v.arms[arm] ?? {};
    const b = now.versions.arms[arm] ?? {};
    const show = (x: Record<string, string>) => Object.entries(x).map(([k, s]) => `${k} ${s}`).join(', ') || 'none';
    if (JSON.stringify(stable(a)) !== JSON.stringify(stable(b))) out.push(`the ${arm} versions changed (${show(a)} → ${show(b)})`);
  }
  return out;
}

export function taskMeta(t: LoadedTask): TaskMeta {
  return {
    hash: t.hash,
    title: t.spec.title,
    set: t.spec.set,
    expect: t.spec.expect,
    fixture: t.spec.fixture,
    tags: t.spec.tags,
    budget: t.spec.budget,
    track: t.track,
    ...(t.fixture.spec.source ? { source: taskSource(t) } : {}),
    ...(t.spec.gateRedAtBase ? { gateRedAtBase: true } : {}),
    ...(t.fixture.spec.browser ? { browser: true as const } : {}),
    ...(t.spec.heldout ? { heldout: true } : {}),
    sealed: isSealed(t),
  };
}

/** No plain hidden test and no plain solution of the task lies readable on disk. */
export function isSealed(t: LoadedTask): boolean {
  const s = t.solutions;
  return t.hidden.kind !== 'plain' && s.reference === null && !s.alt.length && !s.wrong.length;
}

export class FullTierRefused extends Error {
  override name = 'FullTierRefused';
}

/**
 * The full tier is the one a public figure can come from: it runs sealed
 * tasks only, on a dedicated Claude profile (docs/fairness.md). The pilot
 * runs either, and its report flags what the full tier would refuse.
 */
export function fullTierProblems(tasks: LoadedTask[], adapters: Adapter[]): string[] {
  const out: string[] = [];
  const plain = tasks.filter((t) => !isSealed(t)).map((t) => t.spec.id);
  if (plain.length) out.push(`plain (unsealed) tasks: ${plain.join(', ')}; seal them with \`mihenk seal\``);
  const personal = adapters.filter((a) => a.claudeProfileKind?.() === 'personal').map((a) => a.arm);
  if (personal.length) out.push(`${personal.join(', ')} would run on the person's own Claude profile; set MIHENK_CLAUDE_CONFIG_DIR to a dedicated one`);
  return out;
}

/**
 * Where a real task comes from, as run.json records it: the repository and
 * its licence always; the base, the fix, the PR, the issue and the merge date
 * only outside the held-out set, whose tasks are never named in a report.
 */
export function taskSource(t: LoadedTask): TaskSource {
  const src = t.fixture.spec.source!;
  const fm = t.source ?? {};
  const out: TaskSource = { repo: fm.repo ?? src.git.replace(/\.git$/, ''), license: src.license };
  if (isHeldOut(t.spec)) return out;
  return {
    ...out,
    base: t.fixture.base!,
    ...(fm.fix ? { fix: fm.fix } : {}),
    ...(fm.pr ? { pr: fm.pr } : {}),
    ...(fm.issue ? { issue: fm.issue } : {}),
    ...(fm.merged ? { merged: fm.merged } : {}),
  };
}

async function branchExists(dir: string, branch: string): Promise<boolean> {
  return (await gitTry(dir, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`])).code === 0;
}

/** One try of one attempt, up to the moment its tool stopped: what the grader and the record need. */
export type ToolTry = {
  a: PlannedAttempt;
  task: LoadedTask;
  dir: string;
  infraRetries: number;
  infraTries: NonNullable<AttemptRecord['infraTries']>;
  startedAt: Date;
  graderLog: string;
  prepError?: string;
  preflightError?: string;
  adapterThrew?: string;
  /** What an adapter that threw had recorded (an error's `details`), kept so the record says what it saw. */
  thrownDetails?: Record<string, unknown>;
  /** The simulated person of an attempt whose adapter threw: they were paid for all the same. */
  thrownPerson?: PersonReport;
  toolMs?: number;
  result?: AttemptResult;
  diff: string;
  branch: string | null;
  canaryHits: string[];
  upstreamStubbed: string[];
  upstreamUndetermined: string[];
  /** A tool that returned before the run was stopped did its work: it is graded and kept, not redone. */
  resultBeforeStop: boolean;
  ws?: Workspace;
  port?: number;
  budget: { minutes: number; usd?: number };
};

/** Shared caps can only lower task budgets. Historical matches replace the task cap on participating arms. */
export function budgetFor(ctx: Pick<RunContext, 'budgetCaps' | 'sharedBudgetUsd'>, arm: string, task: LoadedTask): { minutes: number; usd?: number } {
  const own = task.spec.budget;
  if (ctx.sharedBudgetUsd !== undefined) return { ...own, usd: Math.min(ctx.sharedBudgetUsd, own.usd ?? Infinity) };
  const caps = ctx.budgetCaps?.[arm];
  if (!caps) return own;
  const cap = caps[task.spec.tags.complexity];
  // a tier with nothing to match keeps the task's own budget
  return cap === null || cap === undefined ? own : { ...own, usd: cap };
}

/**
 * The tool's part of one try: a fresh workspace, the adapter, the branch and
 * its diff, the canary and trespass scan. Nothing is graded here: the grader
 * runs only once every tool of the batch has exited (see `runBatches`). The
 * workspace is kept for the grader; `finishTry` removes it.
 */
async function toolPhase(ctx: RunContext, j: Job, task: LoadedTask): Promise<ToolTry> {
  const a = j.a;
  const t: ToolTry = {
    a,
    task,
    dir: j.dir,
    infraRetries: j.infraRetries,
    infraTries: j.infraTries,
    startedAt: new Date(),
    graderLog: '',
    diff: '',
    branch: null,
    canaryHits: [],
    upstreamStubbed: [],
    upstreamUndetermined: [],
    resultBeforeStop: false,
    ...(j.port !== undefined ? { port: j.port } : {}),
    budget: budgetFor(ctx, a.arm, task),
  };
  await mkdir(t.dir, { recursive: true });
  ctx.view.progress(a, { stage: 'prepare' });
  try {
    t.ws = await prepareWorkspace(task.fixture, ctx.signal);
  } catch (e) {
    t.prepError = (e as Error).message;
    t.graderLog += `== workspace preparation failed\n${t.prepError}\n${e instanceof InfraError ? e.log : ''}\n`;
    return t;
  }
  const ws = t.ws;
  let hardStopped = false;
  try {
    t.graderLog += `== workspace: base ${ws.baseSha}${ws.upstreamSha ? ` (exported from upstream ${ws.upstreamSha})` : ''}${ws.installCached ? ', dependencies from cache' : ''}, install ${ws.installMs} ms\n${ws.installLog}`;
    const adapter = ctx.adapters.get(a.arm);
    if (!adapter) throw new Error(`no adapter for arm ${a.arm}`);
    const input: AttemptInput = {
      attemptDir: ws.attemptDir,
      repoDir: ws.repoDir,
      remoteDir: ws.remoteDir,
      baseSha: ws.baseSha,
      issue: { key: a.task, title: task.spec.title, markdown: task.issue },
      fixture: task.fixture.spec,
      models: ctx.setting,
      budget: t.budget,
      ...(t.port !== undefined ? { port: t.port } : {}),
      replies: repliesFor(task.spec),
      // every attempt's and grader's folder is below the run's parent; the attempt's own are allowed again by the adapter
      isolation: {
        denyRead: [
          { label: 'tasks', path: ctx.repo.root },
          { label: 'cache', path: cacheRoot() },
          { label: 'runs', path: ctx.runsDir },
          { label: 'other attempts', path: runParent() },
        ],
      },
      signal: ctx.signal,
      onProgress: (ev) => ctx.view.progress(a, ev),
    };
    const pre = adapter.preflight ? await adapter.preflight(input).catch((e: unknown) => `the preflight itself failed: ${(e as Error).message}`) : null;
    if (pre) {
      t.preflightError = pre;
      t.graderLog += `== preflight failed: the tool cannot start here (infra, before the task)\n${pre}\n`;
      return t;
    }
    const ac = new AbortController();
    const onRunAbort = () => ac.abort();
    ctx.signal.addEventListener('abort', onRunAbort, { once: true });
    const clock = new ToolClock(t.budget.minutes * 60_000 + HARD_STOP_GRACE_MS, () => {
      hardStopped = true;
      ac.abort();
    });
    // marked here as well as in the adapters: the grader never starts while this tool works, whatever the adapter does
    const release = toolStarted();
    const start = performance.now();
    try {
      t.result = await adapter.run({ ...input, signal: ac.signal, pauseClock: () => clock.pause(), offClock: (from, to) => clock.hold(from, to) });
      t.resultBeforeStop = !ctx.signal.aborted;
    } catch (e) {
      t.adapterThrew = (e as Error).message;
      const d = (e as { details?: unknown }).details;
      if (d && typeof d === 'object') t.thrownDetails = d as Record<string, unknown>;
      const p = (e as { person?: PersonReport }).person;
      if (p) t.thrownPerson = p;
    } finally {
      t.toolMs = Math.max(0, performance.now() - start - clock.pausedMs());
      release();
      clock.stop();
      ctx.signal.removeEventListener('abort', onRunAbort);
    }
    if (t.result && hardStopped && t.result.claim !== 'provider-error') t.result = { ...t.result, claim: 'timeout' };
    await collectTry(ctx, t, ws);
  } catch (e) {
    t.adapterThrew ??= `mihenk: ${(e as Error).message}`;
  }
  return t;
}

/**
 * After the tool stopped: its transcripts kept in the attempt's folder, the
 * reported branch and its diff, and the canary, trespass and upstream scan.
 */
async function collectTry(ctx: RunContext, t: ToolTry, ws: Workspace): Promise<void> {
  const transcripts = path.join(t.dir, 'transcripts');
  if (await isDir(path.join(ws.attemptDir, 'transcripts'))) await cp(path.join(ws.attemptDir, 'transcripts'), transcripts, { recursive: true });
  const result = t.result;
  if (result?.branch) {
    const source = result.where === 'remote' ? ws.remoteDir : ws.repoDir;
    if (await branchExists(source, result.branch)) {
      t.branch = result.branch;
      t.diff = (await gitTry(source, ['diff', '--binary', ws.baseSha, t.branch])).stdout;
    } else {
      t.graderLog += `== the reported branch ${result.branch} does not exist in the ${result.where}\n`;
    }
  }
  // the attempt's own folder is exempt; every other place Mihenk keeps is not the tool's business
  const scan = {
    own: [ws.root],
    extraForbidden: [ctx.runsDir, ctx.repo.root, cacheRoot(), packageDir()],
    upstream: await upstreamSpecFor(t.task),
    cwd: ws.repoDir,
    stubbed: t.upstreamStubbed,
    undetermined: t.upstreamUndetermined,
  };
  t.canaryHits = await findCanary(ctx.repo.canary, t.diff, transcripts, scan);
}

function gradeJob(t: ToolTry): GradeInput | null {
  if (!t.ws || !t.branch || t.result?.claim !== 'done' || !t.resultBeforeStop || t.canaryHits.length) return null;
  // the stop does not reach the grader of a result that came before it
  return { task: t.task, sourceDir: t.result.where === 'remote' ? t.ws.remoteDir : t.ws.repoDir, branch: t.branch, baseSha: t.ws.baseSha, signal: new AbortController().signal };
}

/** The outcome and the record of a try, written to its folder; the workspace goes. */
async function finishTry(ctx: RunContext, t: ToolTry, grade: GradeResult | undefined): Promise<AttemptRecord> {
  await t.ws?.cleanup();
  const { a, result } = t;
  const graderLog = t.graderLog + (grade?.log ?? '');
  const decision = decideOutcome({
    prepError: t.prepError,
    preflightError: t.preflightError,
    adapterThrew: t.adapterThrew ?? result?.infra,
    claim: result?.claim,
    error: result?.error,
    branch: t.branch,
    canaryHits: t.canaryHits,
    grade: grade
      ? {
          graderError: grade.graderError ?? grade.setupError,
          installOk: grade.installOk,
          baseInstallOk: grade.baseInstallOk,
          ...(grade.buildOk !== undefined ? { buildOk: grade.buildOk, baseBuildOk: grade.baseBuildOk } : {}),
          existingPassed: grade.existingPassed,
          hiddenPassed: grade.hiddenPassed,
          ...(grade.dependencies ? { dependencies: grade.dependencies } : {}),
        }
      : undefined,
  });
  const usage = result?.usage ?? [];
  const needed = personTime(result?.acts);
  const person = result?.person ?? t.thrownPerson;
  const endedAt = new Date();
  const stopped = ctx.signal.aborted && !t.resultBeforeStop;
  const rec: AttemptRecord = {
    schema: 1,
    task: a.task,
    arm: a.arm,
    n: a.n,
    ...(a.retryOf ? { retryOf: a.retryOf } : {}),
    taskHash: t.task.hash,
    status: stopped ? 'aborted' : 'finished',
    outcome: stopped ? null : decision.outcome,
    reason: stopped ? 'the run was interrupted' : decision.reason,
    claim: result?.claim ?? null,
    ...(result?.error ? { error: result.error } : t.adapterThrew ? { error: t.adapterThrew } : {}),
    ...(result?.question ? { question: result.question } : {}),
    ...(result?.replies?.length ? { replies: result.replies } : {}),
    branch: t.branch,
    where: result?.where ?? null,
    usage,
    // the typed one-hour cache writes on each usage entry win; details.cacheCreate1h is the older fallback
    costUsd: costOf(usage, ctx.prices, oneHourWrites(result?.details)),
    ...(person ? { person: { ...person, costUsd: costOf(person.usage, ctx.prices) } } : {}),
    ...(needed ? { neededMs: needed.neededMs } : {}),
    turns: result?.turns ?? null,
    toolVersion: result?.toolVersion ?? null,
    ...(t.port !== undefined ? { port: t.port } : {}),
    ...(t.budget.usd !== undefined ? { budgetUsd: t.budget.usd } : {}),
    ...(result?.details ? { details: result.details } : t.thrownDetails ? { details: t.thrownDetails } : {}),
    ...(t.ws ? { install: { ms: t.ws.installMs, cached: t.ws.installCached } } : {}),
    grader: grade
      ? {
          installOk: grade.installOk,
          ...(grade.baseInstallOk !== undefined ? { baseInstallOk: grade.baseInstallOk } : {}),
          ...(grade.buildOk !== undefined ? { buildOk: grade.buildOk } : {}),
          ...(grade.baseBuildOk !== undefined ? { baseBuildOk: grade.baseBuildOk } : {}),
          existingPassed: grade.existingPassed,
          hiddenPassed: grade.hiddenPassed,
          existingExit: grade.existingExit,
          hiddenExit: grade.hiddenExit,
          ...(grade.graderError || grade.setupError ? { graderError: grade.graderError ?? grade.setupError } : {}),
          ...(grade.dependencies ? { dependencies: grade.dependencies } : {}),
          ...(grade.evidence ? { evidence: grade.evidence } : {}),
        }
      : null,
    canaryHits: t.canaryHits,
    ...(t.upstreamStubbed.length ? { upstreamStubbed: t.upstreamStubbed } : {}),
    ...(t.upstreamUndetermined.length ? { upstreamUndetermined: [...new Set(t.upstreamUndetermined)] } : {}),
    infraRetries: t.infraRetries,
    ...(t.infraTries.length ? { infraTries: t.infraTries } : {}),
    startedAt: t.startedAt.toISOString(),
    endedAt: endedAt.toISOString(),
    ...(t.toolMs !== undefined ? { toolMs: t.toolMs } : {}),
    wallMs: endedAt.getTime() - t.startedAt.getTime(),
  };
  const transcripts = path.join(t.dir, 'transcripts');
  await writeFile(path.join(t.dir, 'diff.patch'), t.diff);
  await writeFile(path.join(t.dir, 'grader.log'), graderLog);
  await mkdir(transcripts, { recursive: true });
  // written last and atomically: a run stopped mid-write leaves no torn attempt.json
  await writeJsonAtomic(path.join(t.dir, 'attempt.json'), rec);
  return rec;
}

/** Move the attempt's own files under the next free infra-try-<k>/, keeping earlier tries where they are. */
async function keepTry(dir: string): Promise<void> {
  let k = 1;
  while (exists(path.join(dir, `infra-try-${k}`))) k++;
  const keep = path.join(dir, `infra-try-${k}`);
  await mkdir(keep);
  for (const e of await readdir(dir)) if (!e.startsWith('infra-try-')) await rename(path.join(dir, e), path.join(keep, e));
}

const triesOf = (r: AttemptRecord) => [...(r.infraTries ?? []), { reason: r.reason, costUsd: r.costUsd, ...(r.person ? { personCostUsd: r.person.costUsd } : {}) }];

/**
 * One try waiting to run. A first try whose outcome is infra is retried once,
 * fresh: the first try is kept under infra-try-1/ and the attempt's own files
 * are the retry's. A try made for `--retry-infra` (with an earlier infra
 * record) is exactly one more try, never retried again in the same run.
 */
type Job = {
  a: PlannedAttempt;
  dir: string;
  infraRetries: number;
  infraTries: NonNullable<AttemptRecord['infraTries']>;
  retryOnInfra: boolean;
  /** The earlier record of an attempt `--retry-infra` re-runs: its files are kept before the new try. */
  prior?: AttemptRecord;
  /** A retry in this run: the view already shows the attempt. */
  isRetry?: boolean;
  port?: number;
};

export function firstJob(a: PlannedAttempt, dir: string, prior?: AttemptRecord): Job {
  return prior
    ? { a, dir, infraRetries: prior.infraRetries + 1, infraTries: triesOf(prior), retryOnInfra: false, prior }
    : { a, dir, infraRetries: 0, infraTries: [], retryOnInfra: true };
}

/**
 * Run the jobs in batches of up to `concurrency`: every tool of a batch works
 * at once, the batch waits until all of them have exited, then the batch is
 * graded, one branch at a time. So no grader folder (and no decrypted hidden
 * test) exists while any tool process of the run is working. Each concurrent
 * attempt whose fixture runs an app gets a port of its own.
 */
async function runBatches(
  ctx: RunContext,
  jobs: Job[],
  concurrency: number,
  onRecord: (j: Job, rec: AttemptRecord) => Promise<Job[]>,
): Promise<void> {
  while (jobs.length && !ctx.signal.aborted) {
    const batch = jobs.splice(0, concurrency);
    const ports = new Set<number>();
    for (const j of batch) {
      const task = ctx.repo.tasks.get(j.a.task);
      if (!task) throw new Error(`task ${j.a.task} is not loaded`);
      if (!j.isRetry) ctx.view.start(j.a);
      if (j.prior) await keepTry(j.dir);
      delete j.port;
      if (task.fixture.spec.run) {
        j.port = await freePort(ports);
        ports.add(j.port);
      }
    }
    const tries = await Promise.all(batch.map((j) => toolPhase(ctx, j, ctx.repo.tasks.get(j.a.task)!)));
    const toGrade = tries.map(gradeJob);
    for (const [i, g] of toGrade.entries()) if (g) ctx.view.progress(tries[i]!.a, { stage: 'grade' });
    const grades = await gradeDeferred(toGrade.filter((g): g is GradeInput => g !== null));
    let k = 0;
    const next: Job[] = [];
    for (const [i, t] of tries.entries()) {
      const rec = await finishTry(ctx, t, toGrade[i] ? grades[k++] : undefined);
      const j = batch[i]!;
      if (j.retryOnInfra && rec.outcome === 'infra' && rec.status === 'finished' && !ctx.signal.aborted) {
        await keepTry(j.dir);
        ctx.view.note(`${j.a.task} ${j.a.arm} #${j.a.n}: infra (${rec.reason}); retrying once`);
        next.push({ a: j.a, dir: j.dir, infraRetries: 1, infraTries: triesOf(rec), retryOnInfra: false, isRetry: true });
        continue;
      }
      next.push(...(await onRecord(j, rec)));
    }
    // retries and integrity follow-ups go first, so an attempt's tries stay close in time
    jobs.unshift(...next);
  }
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
  sharedBudgetUsd?: number;
  repeats?: number;
  concurrency?: number;
  /** δ for comparisons against this run, declared now (default 10 points). */
  margin?: number;
  sets?: TaskSet[];
  taskIds?: string[];
  /** Resume this run directory instead of starting a new one. */
  resumeDir?: string;
  /** On resume, re-run attempts whose outcome is infra, up to MAX_INFRA_RETRIES retries each in all. */
  retryInfra?: boolean;
  /** On resume, go on although the build, prompts, prices, versions, setting or task set changed; recorded in run.json. */
  forceResume?: boolean;
  /** `--match-budget`: an earlier run and its arm whose median cost per complexity tier caps the arms that honour a matched budget. */
  matchBudget?: { meta: RunMeta; records: AttemptRecord[]; arm: string };
};

export class ResumeRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ResumeRefused';
  }
}

/** A run made under an earlier protocol is refused for `--resume`, whatever `--force-resume` says. */
export function assertResumable(meta: RunMeta): void {
  // a merge batch is handed over whole at t0: there is no attempt to pick up again
  if (meta.mergeBatch) throw new ResumeRefused(`refused to resume ${meta.id}: it is a merge batch run (docs/merge-batch.md); start a new one instead`);
  const p = protocolOf(meta);
  if (p !== PROTOCOL) {
    throw new ResumeRefused(`refused to resume ${meta.id}: it was made under protocol ${p} and Mihenk now runs protocol ${PROTOCOL} (docs/protocol.md); start a new run instead`);
  }
}

/** An arm that does not exist on a chosen task's fixture: refused before anything is spent, never skipped, so no run compares arms on different tasks. */
export class ArmRefused extends Error {
  constructor(reasons: string[]) {
    super(`refused: ${reasons.join('; ')}`);
    this.name = 'ArmRefused';
  }
}

/** Why an arm cannot run on these tasks, one line per arm and fixture. */
export function refusals(tasks: LoadedTask[], adapters: { refuses?(fixture: LoadedTask['fixture']['spec']): string | null }[]): string[] {
  const fixtures = new Map(tasks.map((t) => [t.fixture.spec.id, t.fixture.spec]));
  return adapters.flatMap((a) =>
    [...fixtures.values()].flatMap((f) => {
      const why = a.refuses?.(f);
      return why ? [`${why} (tasks: ${tasks.filter((t) => t.fixture.spec.id === f.id).map((t) => t.spec.id).join(', ')})`] : [];
    }),
  );
}

export async function runBenchmark(o: RunOptions): Promise<{ dir: string; meta: RunMeta; records: AttemptRecord[] }> {
  registerSecret(o.repo.root);
  registerSecret(process.env.MIHENK_KEY);
  if (o.retryInfra && !o.resumeDir) throw new Error('--retry-infra goes with --resume');
  // a run's fingerprint covers the whole listed set: a set with unwritten tasks has none
  if (o.repo.unwritten?.length) throw new Error(`the task set is not complete (no folder for ${o.repo.unwritten.join(', ')}): a run needs every listed task written`);
  // the caps are fixed when a run starts; a resume keeps the ones it recorded
  if (o.sharedBudgetUsd !== undefined) {
    if (o.resumeDir || o.matchBudget) throw new Error('--shared-budget-usd cannot be combined with --resume or --match-budget');
    if (!Number.isFinite(o.sharedBudgetUsd) || o.sharedBudgetUsd <= 0) throw new Error('--shared-budget-usd must be a positive USD amount');
  }
  if (o.matchBudget && o.resumeDir) throw new Error('--match-budget goes with a new run, not with --resume: the run keeps the caps it started with');
  let meta: RunMeta;
  let dir: string;
  const resume: NonNullable<RunMeta['resumes']>[number] = { at: new Date().toISOString() };
  if (o.resumeDir) {
    dir = o.resumeDir;
    try {
      meta = await readJson<RunMeta>(path.join(dir, 'run.json'));
    } catch (e) {
      throw new ResumeRefused(`refused to resume: ${path.join(dir, 'run.json')} cannot be read (${(e as Error).message})`);
    }
    // a run of an earlier protocol has arms and rules that no longer run: it is never resumed, forced or not
    assertResumable(meta);
    const shared = meta.options.sharedBudgetUsd;
    if (shared !== undefined && (!Number.isFinite(shared) || shared <= 0 || meta.budget?.match)) {
      throw new ResumeRefused('refused to resume a run with an invalid or conflicting shared USD budget');
    }
    // versions are read again: a tool updated between the start and the resume would mix two measurements
    const diffs = resumeDifferences(meta, {
      fingerprint: o.repo.fingerprint,
      settingHash: settingHash(o.setting),
      versions: await currentVersions(meta.arms, o.adapters),
      provenance: await provenance(meta.arms, o.prices),
    });
    if (diffs.length && !o.forceResume) {
      throw new ResumeRefused(`refused to resume ${meta.id}: ${diffs.join('; ')}. Pass --force-resume to go on anyway; the report will say the run was resumed across a change.`);
    }
    if (diffs.length) resume.forced = diffs;
    meta.status = 'running';
    meta.resumedAt = [...(meta.resumedAt ?? []), resume.at];
    meta.resumes = [...(meta.resumes ?? []), resume];
  } else {
    const def = TIER_DEFAULTS[o.tier];
    const sets = o.sets?.length ? o.sets : def.sets;
    const repeats = o.repeats ?? def.repeats;
    const tasks = selectTasks(o.repo, sets, o.taskIds ?? null);
    const refused = refusals(tasks.map((t) => o.repo.tasks.get(t)!), o.arms.map((a) => o.adapters.get(a)).filter((a): a is Adapter => !!a));
    if (refused.length) throw new ArmRefused(refused);
    if (!tasks.length) throw new Error(`No tasks to run: the ${o.tier} tier selects sets ${sets.join(', ')} and none of the loaded tasks is in them`);
    if (o.tier === 'full') {
      const problems = fullTierProblems(tasks.map((t) => o.repo.tasks.get(t)!), o.arms.map((a) => o.adapters.get(a)).filter((a): a is Adapter => !!a));
      if (problems.length) throw new FullTierRefused(`refused the full tier: ${problems.join('; ')}. The pilot tier runs them, flagged.`);
    }
    const honours = Object.fromEntries(o.arms.flatMap((arm) => {
      const m = o.adapters.get(arm)?.budgetMatching;
      return m ? [[arm, m.unmatched]] : [];
    }));
    const match = o.matchBudget
      ? matchBudget(o.matchBudget, o.matchBudget.arm, {
          fingerprint: o.repo.fingerprint,
          version: o.repo.version,
          settingName: o.settingName,
          settingHash: settingHash(o.setting),
          arms: Object.keys(honours),
          prices: o.prices,
        })
      : null;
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
      options: {
        repeats,
        ...(o.sharedBudgetUsd !== undefined ? { sharedBudgetUsd: o.sharedBudgetUsd } : {}),
        concurrency: o.concurrency ?? 1,
        sets,
        tasks: o.taskIds?.length ? o.taskIds : null,
        margin: o.margin ?? DEFAULT_MARGIN,
        bootstrap: { seed: DEFAULT_SEED, resamples: DEFAULT_RESAMPLES },
      },
      subset: !!o.taskIds?.length || def.sets.some((s) => !sets.includes(s)),
      budget: { honours, match },
      provenance: await provenance(o.arms, o.prices),
      versions: await currentVersions(o.arms, o.adapters),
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
  // run.json is rewritten from several workers; one write at a time
  let metaWrites = Promise.resolve();
  const saveMeta = () => (metaWrites = metaWrites.then(() => writeRunMeta(dir, meta)));
  await saveMeta();

  const loaded = await loadRecordsChecked(dir);
  for (const t of loaded.torn) o.view.note(`torn attempt file ${path.relative(dir, t)}: set aside and redone`);
  const records = loaded.records.filter((r) => r.status === 'finished');
  const k = (a: { task: string; arm: string; n: number }) => `${a.task}\0${a.arm}\0${a.n}`;
  const doneKey = new Set(records.map(k));
  const queue: PlannedAttempt[] = [];
  const priorOf = new Map<string, AttemptRecord>();
  const retried: string[] = [];
  for (const a of meta.plan) {
    const done = records.find((r) => k(r) === k(a));
    if (done && o.retryInfra && done.outcome === 'infra') {
      const name = `${a.task} ${a.arm} #${a.n}`;
      if (done.infraRetries >= MAX_INFRA_RETRIES) {
        o.view.note(`${name}: infra after ${done.infraRetries} retries, the most allowed; it stays infra and the run stays incomplete`);
        continue;
      }
      priorOf.set(k(a), done);
      records.splice(records.indexOf(done), 1);
      doneKey.delete(k(a));
      retried.push(name);
      queue.push(a);
      continue;
    }
    if (done) continue;
    await setAside(attemptDir(dir, a));
    queue.push(a);
  }
  if (retried.length) {
    resume.retriedInfra = retried;
    await saveMeta();
  }

  const jobs: Job[] = queue.map((a) => firstJob(a, attemptDir(dir, a), priorOf.get(k(a))));
  const scheduleIntegrity = async (task: string, arm: string): Promise<PlannedAttempt | null> => {
    if (meta.tier !== 'integrity') return null;
    const mine = records.filter((r) => r.task === task && r.arm === arm);
    const pending = jobs.some((q) => q.a.task === task && q.a.arm === arm);
    if (pending) return null;
    const next = integrityNext(mine);
    if (next === null || next === 1) return null;
    const a: PlannedAttempt = { task, arm, n: next, retryOf: 1 };
    if (!meta.plan.some((p) => p.task === task && p.arm === arm && p.n === next)) meta.plan.push(a);
    if (doneKey.has(`${task}\0${arm}\0${next}`)) return null;
    jobs.push(firstJob(a, attemptDir(dir, a)));
    await saveMeta();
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
    jobs.map((j) => j.a),
    `mihenk ${meta.id}  ${meta.tier}  ${meta.arms.join(', ')}  models ${meta.models.name}  task set ${meta.taskset.version} (${meta.taskset.fingerprint.slice(0, 12)})`,
  );
  const ctx: RunContext = {
    repo: o.repo,
    adapters: o.adapters,
    setting: o.setting,
    prices: o.prices,
    view: o.view,
    signal: o.signal,
    runsDir: o.runsDir,
    sharedBudgetUsd: meta.options.sharedBudgetUsd,
    ...(meta.budget?.match ? { budgetCaps: capsOf(meta.budget.match) } : {}),
  };
  const n = Math.max(1, o.concurrency ?? meta.options.concurrency);
  try {
    await runBatches(ctx, jobs, n, async (j, rec) => {
      o.view.finish(j.a, rec);
      if (rec.status !== 'finished') return [];
      records.push(rec);
      doneKey.add(k(rec));
      const before = jobs.length;
      const next = await scheduleIntegrity(rec.task, rec.arm);
      if (!next) return [];
      o.view.add(next);
      // scheduleIntegrity queued it at the end; it runs next instead
      return jobs.splice(before, jobs.length - before);
    });
  } finally {
    // every attempt's and grader's folder goes with the run's parent, also when the run was stopped
    await removeRunParent();
  }
  meta.status = o.signal.aborted ? 'interrupted' : 'finished';
  meta.endedAt = new Date().toISOString();
  const final = (await loadRecordsChecked(dir)).records;
  meta.profile = Object.fromEntries(meta.arms.map((arm) => [arm, profileSummary(final.filter((r) => r.arm === arm && r.status === 'finished'))]));
  await saveMeta();
  o.view.end();
  return { dir, meta, records: final };
}

