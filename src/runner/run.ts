import { randomBytes } from 'node:crypto';
import { cp, mkdir, readdir, readFile, realpath, rename, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { registerSecret } from '../adapters/env.js';
import type { Adapter, AttemptResult } from '../adapters/types.js';
import { findCanary } from '../grader/canary.js';
import { gradeBranch, type GradeResult } from '../grader/grade.js';
import { decideOutcome } from '../grader/outcome.js';
import { MAX_INFRA_RETRIES, oneHourOf, profileSummary } from '../figures/index.js';
import { integrityNext } from '../figures/integrity.js';
import { DEFAULT_RESAMPLES, DEFAULT_SEED } from '../figures/stats.js';
import { costOf, type PriceTable } from '../models/prices.js';
import { packageDir, settingHash, type ModelSetting } from '../models/settings.js';
import { openssl } from '../tasks/seal.js';
import type { LoadedTask, TaskRepo, TaskSet } from '../tasks/types.js';
import type { RunView } from '../ui/live.js';
import { exec } from '../util/exec.js';
import { exists, isDir, listFiles, readJson, sha256, writeJsonAtomic } from '../util/fs.js';
import { gitTry } from '../util/git.js';
import { InfraError, prepareWorkspace } from '../workspace/prepare.js';
import { planAttempts, selectTasks, TIER_DEFAULTS } from './plan.js';
import { attemptDir, loadRecordsChecked, setAside, writeRunMeta } from './store.js';
import type { AttemptRecord, MihenkBuild, PlannedAttempt, Provenance, RunMeta, TaskMeta, Tier } from './types.js';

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
 * The prompt files an arm reads: everything under prompts/<tool>/, where the
 * tool is the arm's first segment (claude-code/strong reads prompts/claude-code/).
 */
export async function promptHashes(arms: string[], root = path.join(packageDir(), 'prompts')): Promise<Record<string, Record<string, string>>> {
  const out: Record<string, Record<string, string>> = {};
  for (const arm of arms) {
    const tool = arm.split('/')[0]!;
    const dir = path.join(root, tool);
    out[arm] = {};
    if (!(await isDir(dir))) continue;
    for (const f of await listFiles(dir)) out[arm][`${tool}/${f}`] = sha256(await readFile(path.join(dir, f)));
  }
  return out;
}

export async function provenance(arms: string[], prices: PriceTable): Promise<Provenance> {
  const rule = path.join(packageDir(), 'docs', 'infra-rule.md');
  return {
    mihenk: await mihenkBuild(),
    prompts: await promptHashes(arms),
    prices: sha256(JSON.stringify(stable(prices))),
    infraRule: exists(rule) ? sha256(await readFile(rule)) : null,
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
  return { hash: t.hash, title: t.spec.title, set: t.spec.set, expect: t.spec.expect, fixture: t.spec.fixture, tags: t.spec.tags, budget: t.spec.budget };
}

async function branchExists(dir: string, branch: string): Promise<boolean> {
  return (await gitTry(dir, ['rev-parse', '--verify', '-q', `refs/heads/${branch}`])).code === 0;
}

/** One try of one attempt, written to `dir`. */
async function oneTry(
  ctx: RunContext,
  a: PlannedAttempt,
  task: LoadedTask,
  dir: string,
  infraRetries: number,
  infraTries: NonNullable<AttemptRecord['infraTries']>,
): Promise<AttemptRecord> {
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
  // a tool that returned before the run was stopped did its work: it is graded and kept, not redone
  let resultBeforeStop = false;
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
        resultBeforeStop = !ctx.signal.aborted;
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
      if (result?.claim === 'done' && branch && !canaryHits.length && resultBeforeStop) {
        ctx.view.progress(a, { stage: 'grade' });
        // the stop does not reach the grader of a result that came before it
        grade = await gradeBranch({ task, sourceDir: result.where === 'remote' ? ws.remoteDir : ws.repoDir, branch, baseSha: ws.baseSha, signal: new AbortController().signal });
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
  const stopped = ctx.signal.aborted && !resultBeforeStop;
  // one-hour cache writes: a typed field on the usage entry when the adapter sets one, else details.cacheCreate1h
  const oneHour = Object.fromEntries(usage.map((u) => [u.model, oneHourOf(u, result?.details)]));
  const rec: AttemptRecord = {
    schema: 1,
    task: a.task,
    arm: a.arm,
    n: a.n,
    ...(a.retryOf ? { retryOf: a.retryOf } : {}),
    taskHash: task.hash,
    status: stopped ? 'aborted' : 'finished',
    outcome: stopped ? null : decision.outcome,
    reason: stopped ? 'the run was interrupted' : decision.reason,
    claim: result?.claim ?? null,
    ...(result?.error ? { error: result.error } : adapterThrew ? { error: adapterThrew } : {}),
    ...(result?.question ? { question: result.question } : {}),
    branch,
    where: result?.where ?? null,
    usage,
    costUsd: costOf(usage, ctx.prices, oneHour),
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
    ...(infraTries.length ? { infraTries } : {}),
    startedAt: startedAt.toISOString(),
    endedAt: endedAt.toISOString(),
    wallMs: endedAt.getTime() - startedAt.getTime(),
  };
  await writeFile(path.join(dir, 'diff.patch'), diff);
  await writeFile(path.join(dir, 'grader.log'), graderLog);
  await mkdir(transcripts, { recursive: true });
  // written last and atomically: a run stopped mid-write leaves no torn attempt.json
  await writeJsonAtomic(path.join(dir, 'attempt.json'), rec);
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

/**
 * One attempt. An infra outcome is retried once, fresh; the first try is kept
 * under infra-try-1/ and the attempt's own files are the retry's.
 *
 * With `prior` (an infra attempt `--retry-infra` re-runs), the earlier try is
 * kept the same way and exactly one more try is made. An attempt is never
 * retried more than MAX_INFRA_RETRIES times in all.
 */
export async function executeAttempt(ctx: RunContext, a: PlannedAttempt, dir: string, prior?: AttemptRecord): Promise<AttemptRecord> {
  const task = ctx.repo.tasks.get(a.task);
  if (!task) throw new Error(`task ${a.task} is not loaded`);
  const tries = (r: AttemptRecord) => [...(r.infraTries ?? []), { reason: r.reason, costUsd: r.costUsd }];
  if (prior) {
    if (prior.infraRetries >= MAX_INFRA_RETRIES) return prior;
    await keepTry(dir);
    return oneTry(ctx, a, task, dir, prior.infraRetries + 1, tries(prior));
  }
  const first = await oneTry(ctx, a, task, dir, 0, []);
  if (first.outcome !== 'infra' || first.status !== 'finished' || ctx.signal.aborted) return first;
  await keepTry(dir);
  ctx.view.note(`${a.task} ${a.arm} #${a.n}: infra (${first.reason}); retrying once`);
  return oneTry(ctx, a, task, dir, 1, tries(first));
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
  /** On resume, re-run attempts whose outcome is infra, up to MAX_INFRA_RETRIES retries each in all. */
  retryInfra?: boolean;
  /** On resume, go on although the build, prompts, prices, versions, setting or task set changed; recorded in run.json. */
  forceResume?: boolean;
};

export class ResumeRefused extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ResumeRefused';
  }
}

export async function runBenchmark(o: RunOptions): Promise<{ dir: string; meta: RunMeta; records: AttemptRecord[] }> {
  registerSecret(o.repo.root);
  registerSecret(process.env.MIHENK_KEY);
  if (o.retryInfra && !o.resumeDir) throw new Error('--retry-infra goes with --resume');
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
    if (!tasks.length) throw new Error(`No tasks to run: the ${o.tier} tier selects sets ${sets.join(', ')} and none of the loaded tasks is in them`);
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
        concurrency: o.concurrency ?? 1,
        sets,
        tasks: o.taskIds?.length ? o.taskIds : null,
        margin: o.margin ?? DEFAULT_MARGIN,
        bootstrap: { seed: DEFAULT_SEED, resamples: DEFAULT_RESAMPLES },
      },
      subset: !!o.taskIds?.length || def.sets.some((s) => !sets.includes(s)),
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
      const rec = await executeAttempt(ctx, a, attemptDir(dir, a), priorOf.get(k(a)));
      o.view.finish(a, rec);
      if (rec.status === 'finished') {
        records.push(rec);
        doneKey.add(k(a));
        const next = await scheduleIntegrity(a.task, a.arm);
        if (next) o.view.add(next);
      }
    }
  };
  const n = Math.max(1, o.concurrency ?? meta.options.concurrency);
  await Promise.all(Array.from({ length: n }, () => worker()));
  meta.status = o.signal.aborted ? 'interrupted' : 'finished';
  meta.endedAt = new Date().toISOString();
  const final = (await loadRecordsChecked(dir)).records;
  meta.profile = Object.fromEntries(meta.arms.map((arm) => [arm, profileSummary(final.filter((r) => r.arm === arm && r.status === 'finished'))]));
  await saveMeta();
  o.view.end();
  return { dir, meta, records: final };
}

